using Npgsql;

namespace Tao.Infrastructure;

/// <summary>
/// Runtime role gate: no owner/BYPASSRLS/SUPERUSER, FORCE RLS on all personal-data
/// tables, no TRUNCATE (RLS does not filter TRUNCATE) and no EXECUTE on the cross-actor
/// worker functions, which belong to the retention role alone.
/// </summary>
public static class PostgresRuntimeGuard
{
    /// <summary>Every actor-scoped table that holds personal data or derived state (derived from the registry).</summary>
    public static IReadOnlyList<string> PersonalTables => PersonalTableRegistry.PersonalTableNames;

    public static async Task VerifyAsync(NpgsqlDataSource runtime, CancellationToken ct = default)
    {
        PersonalTableRegistry.EnsureCoherent();
        await using var command = runtime.CreateCommand("""
            SELECT r.rolsuper, r.rolbypassrls,
              bool_or(pg_has_role(r.oid, c.relowner, 'MEMBER')),
              bool_and(c.relrowsecurity AND c.relforcerowsecurity),
              bool_or(has_table_privilege(r.oid, c.oid, 'TRUNCATE')),
              count(c.oid),
              (SELECT array_agg(f.signature ORDER BY f.signature) FROM unnest(@functions) AS f(signature)
               WHERE to_regprocedure('public.' || f.signature) IS NOT NULL
                 AND has_function_privilege(r.oid, to_regprocedure('public.' || f.signature), 'EXECUTE'))
            FROM pg_roles r
            CROSS JOIN pg_class c
            WHERE r.rolname = current_user
              AND c.relnamespace = 'public'::regnamespace AND c.relname = ANY(@tables)
            GROUP BY r.oid, r.rolsuper, r.rolbypassrls
            """);
        command.Parameters.AddWithValue("tables", PersonalTables.ToArray());
        command.Parameters.AddWithValue("functions",
            PersonalTableRegistry.WorkerFunctions.Select(f => f.Signature).ToArray());
        await using var reader = await command.ExecuteReaderAsync(ct);
        if (!await reader.ReadAsync(ct) ||
            reader.GetBoolean(0) || reader.GetBoolean(1) || reader.GetBoolean(2) ||
            !reader.GetBoolean(3) || reader.GetBoolean(4) ||
            reader.GetInt64(5) != PersonalTables.Count)
            throw new InvalidOperationException(
                "The data role requires non-owner, non-superuser privileges without BYPASSRLS " +
                "or TRUNCATE, and FORCE RLS on all personal tables.");
        if (!reader.IsDBNull(6))
            throw new InvalidOperationException(
                "The data role must not execute the retention worker functions: " +
                string.Join(", ", reader.GetFieldValue<string[]>(6)) + ".");
    }
}
