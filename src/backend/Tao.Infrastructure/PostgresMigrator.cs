using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using Npgsql;

namespace Tao.Infrastructure;

/// <summary>
/// Schema owner/migration credentials only, never the runtime API connection.
/// </summary>
public sealed class PostgresMigrator(NpgsqlDataSource db, string? runtimeRole = null, string? retentionRole = null)
{
    private static async Task<IReadOnlyList<(string Version, string Sql, string Checksum)>> ScriptsAsync(
        CancellationToken ct)
    {
        var assembly = Assembly.GetExecutingAssembly();
        var result = new List<(string, string, string)>();
        foreach (var script in assembly.GetManifestResourceNames()
            .Where(n => n.EndsWith(".sql", StringComparison.Ordinal)).OrderBy(n => n))
        {
            await using var stream = assembly.GetManifestResourceStream(script)
                ?? throw new InvalidOperationException($"Missing migration: {script}");
            using var reader = new StreamReader(stream);
            var sql = await reader.ReadToEndAsync(ct);
            // Normalize line endings so Windows and Linux checkouts hash identically.
            var checksum = Convert.ToHexString(SHA256.HashData(
                Encoding.UTF8.GetBytes(sql.Replace("\r\n", "\n"))));
            result.Add((script.Split('.')[^2], sql, checksum));
        }
        return result;
    }

    /// <summary>
    /// For an API that runs without the migration identity: every migration this build ships must be applied
    /// unchanged. Newer migrations that this build does not know are fine (a rolling upgrade). It never
    /// changes the database and needs only the read grant the migrator gave the runtime role.
    /// </summary>
    public static async Task VerifyAppliedAsync(NpgsqlDataSource runtime, CancellationToken ct = default)
    {
        const string Hint = " Run the migration step with the migration identity first " +
            "(Tao.Api --migrate-only, the `migrate` service of docker/compose.yml).";
        var applied = new Dictionary<string, string>(StringComparer.Ordinal);
        try
        {
            await using var command = runtime.CreateCommand("SELECT version, checksum FROM tao_schema_migrations");
            await using var reader = await command.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
                applied[reader.GetString(0)] = reader.GetString(1);
        }
        catch (PostgresException e) when (e.SqlState is PostgresErrorCodes.UndefinedTable or
            PostgresErrorCodes.InsufficientPrivilege)
        {
            throw new InvalidOperationException("The database schema is not up to date: the migration ledger " +
                "is missing or not readable by the API role." + Hint);
        }
        foreach (var (version, _, checksum) in await ScriptsAsync(ct))
        {
            if (!applied.TryGetValue(version, out var stored))
                throw new InvalidOperationException(
                    $"The database schema is not up to date: migration {version} has not been applied." + Hint);
            if (!string.Equals(stored, checksum, StringComparison.Ordinal))
                throw new InvalidOperationException(
                    $"Migration {version} changed after it was applied; add a new migration instead.");
        }
    }

    /// <summary>Table grants of the API role: exactly what the registry declares, table by table.</summary>
    private static string RuntimeGrantSql(string quotedRole)
    {
        var sql = new StringBuilder($"GRANT USAGE ON SCHEMA public TO {quotedRole};\n");
        foreach (var (table, privileges) in PersonalTableRegistry.RuntimeGrants)
            sql.Append("GRANT ").Append(PrivilegeList(privileges)).Append(" ON TABLE public.").Append(table)
                .Append(" TO ").Append(quotedRole).Append(";\n");
        return sql.ToString();
    }

    /// <summary>The retention role gets EXECUTE on the registry's worker functions and nothing on any table.</summary>
    private static string RetentionGrantSql(string quotedRole)
    {
        var sql = new StringBuilder($"GRANT USAGE ON SCHEMA public TO {quotedRole};\n");
        foreach (var function in PersonalTableRegistry.WorkerFunctions)
            sql.Append("GRANT EXECUTE ON FUNCTION public.").Append(function.Signature)
                .Append(" TO ").Append(quotedRole).Append(";\n");
        return sql.ToString();
    }

    private static string PrivilegeList(TablePrivilege privileges) =>
        string.Join(", ", Enum.GetValues<TablePrivilege>()
            .Where(p => p is not (TablePrivilege.None or TablePrivilege.ReadWrite) && privileges.HasFlag(p))
            .Select(p => p.ToString().ToUpperInvariant()));

    public async Task MigrateAsync(CancellationToken ct = default)
    {
        await using var conn = await db.OpenConnectionAsync(ct);
        await using var tx = await conn.BeginTransactionAsync(ct);
        await using (var gate = new NpgsqlCommand("SELECT pg_advisory_xact_lock(728185);", conn, tx))
            await gate.ExecuteNonQueryAsync(ct);
        await using (var schema = new NpgsqlCommand("""
            CREATE TABLE IF NOT EXISTS tao_schema_migrations
              (version text PRIMARY KEY, checksum text NOT NULL,
               applied_at timestamptz NOT NULL DEFAULT now());
            """, conn, tx))
            await schema.ExecuteNonQueryAsync(ct);
        foreach (var (version, sql, checksum) in await ScriptsAsync(ct))
        {
            await using var exists = new NpgsqlCommand(
                "SELECT checksum FROM tao_schema_migrations WHERE version = @version", conn, tx);
            exists.Parameters.AddWithValue("version", version);
            if (await exists.ExecuteScalarAsync(ct) is string applied)
            {
                if (!string.Equals(applied, checksum, StringComparison.Ordinal))
                    throw new InvalidOperationException(
                        $"Migration {version} changed after it was applied; add a new migration instead.");
                continue;
            }
            await using (var apply = new NpgsqlCommand(sql, conn, tx))
                await apply.ExecuteNonQueryAsync(ct);
            await using var record = new NpgsqlCommand(
                "INSERT INTO tao_schema_migrations(version, checksum) VALUES (@version, @checksum)",
                conn, tx);
            record.Parameters.AddWithValue("version", version);
            record.Parameters.AddWithValue("checksum", checksum);
            await record.ExecuteNonQueryAsync(ct);
        }

        if (!string.IsNullOrWhiteSpace(runtimeRole))
        {
            // The role must be provisioned by the database administrator. Never
            // create it implicitly with a default/static credential.
            await using var lookup = new NpgsqlCommand("""
                SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = @role
                """, conn, tx);
            lookup.Parameters.AddWithValue("role", runtimeRole);
            await using (var reader = await lookup.ExecuteReaderAsync(ct))
            {
                if (!await reader.ReadAsync(ct) ||
                    reader.GetBoolean(0) || reader.GetBoolean(1))
                    throw new InvalidOperationException(
                        "Runtime DB role is missing or has SUPERUSER/BYPASSRLS.");
            }
            var quoted = new NpgsqlCommandBuilder().QuoteIdentifier(runtimeRole);
            await using var grant = new NpgsqlCommand(RuntimeGrantSql(quoted), conn, tx);
            await grant.ExecuteNonQueryAsync(ct);
        }
        if (!string.IsNullOrWhiteSpace(retentionRole))
        {
            if (string.Equals(retentionRole, runtimeRole, StringComparison.Ordinal))
                throw new InvalidOperationException("Retention and API roles must be distinct.");
            await using var lookup = new NpgsqlCommand("""
                SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = @role
                """, conn, tx);
            lookup.Parameters.AddWithValue("role", retentionRole);
            await using (var reader = await lookup.ExecuteReaderAsync(ct))
            {
                if (!await reader.ReadAsync(ct) ||
                    reader.GetBoolean(0) || reader.GetBoolean(1))
                    throw new InvalidOperationException(
                        "Retention role is missing or has SUPERUSER/BYPASSRLS.");
            }
            var quoted = new NpgsqlCommandBuilder().QuoteIdentifier(retentionRole);
            await using var grant = new NpgsqlCommand(RetentionGrantSql(quoted), conn, tx);
            await grant.ExecuteNonQueryAsync(ct);
        }
        await tx.CommitAsync(ct);
    }
}
