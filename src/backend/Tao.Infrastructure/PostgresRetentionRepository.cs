using Npgsql;

namespace Tao.Infrastructure;

/// <summary>
/// Narrowly privileged retention job. It must connect as a separate
/// non-owner, non-BYPASSRLS role with EXECUTE on one fixed SQL function
/// and NO direct access to memory/consent rows.
/// </summary>
public sealed class PostgresRetentionRepository(NpgsqlDataSource workerDb)
{
    public async Task<int> PurgeBatchAsync(int batchSize, CancellationToken ct) =>
        await PurgeAsync("SELECT public.tao_purge_expired_memories(@batch)", batchSize, ct);

    /// <summary>Expired triage decisions, pending OAuth authorizations and action audit rows.</summary>
    public async Task<int> PurgeWorkStateBatchAsync(int batchSize, CancellationToken ct) =>
        await PurgeAsync("SELECT public.tao_purge_expired_work_state(@batch)", batchSize, ct);

    /// <summary>
    /// Conversations whose last line is older than <paramref name="retentionDays"/>, with their lines. The window is an
    /// argument of the function, not a constant of it.
    /// </summary>
    public async Task<int> PurgeStaleConversationsBatchAsync(int batchSize, int retentionDays, CancellationToken ct)
    {
        if (retentionDays is < 1 or > 3650)
            throw new ArgumentOutOfRangeException(nameof(retentionDays));
        return await PurgeAsync("SELECT public.tao_purge_stale_conversations(@batch, @days)", batchSize, ct,
            ("days", retentionDays));
    }

    /// <summary>
    /// Agent lines older than <paramref name="lineDays"/> and agents unused for <paramref name="idleDays"/> (their line goes with
    /// them); returns the rows removed in this batch. Both windows are arguments of the function, not constants of it.
    /// </summary>
    public async Task<int> PurgeStaleAgentsBatchAsync(int batchSize, int idleDays, int lineDays, CancellationToken ct)
    {
        if (idleDays is < 1 or > 3650) throw new ArgumentOutOfRangeException(nameof(idleDays));
        if (lineDays is < 1 or > 3650) throw new ArgumentOutOfRangeException(nameof(lineDays));
        return await PurgeAsync("SELECT public.tao_purge_stale_agents(@batch, @idle, @lineDays)", batchSize, ct,
            ("idle", idleDays), ("lineDays", lineDays));
    }

    /// <summary>Lines of the MCP access history past their expiry (180 days by default).</summary>
    public async Task<int> PurgeMcpAuditBatchAsync(int batchSize, CancellationToken ct) =>
        await PurgeAsync("SELECT public.tao_purge_expired_mcp_audit(@batch)", batchSize, ct);

    private async Task<int> PurgeAsync(string sql, int batchSize, CancellationToken ct,
        params (string Name, object Value)[] extra)
    {
        if (batchSize is < 1 or > 500)
            throw new ArgumentOutOfRangeException(nameof(batchSize));

        await using var command = workerDb.CreateCommand(sql);
        command.Parameters.AddWithValue("batch", batchSize);
        foreach (var parameter in extra) command.Parameters.AddWithValue(parameter.Name, parameter.Value);
        return (int)(await command.ExecuteScalarAsync(ct)
            ?? throw new InvalidOperationException("Retention purge returned no result."));
    }

    /// <summary>
    /// The login must execute every worker function of the registry (purges and the reminder claim) and nothing
    /// else: no personal-table access, no ownership, no SUPERUSER or BYPASSRLS.
    /// </summary>
    public static async Task VerifyWorkerRoleAsync(NpgsqlDataSource workerDb,
        CancellationToken ct = default)
    {
        PersonalTableRegistry.EnsureCoherent();
        await using var command = workerDb.CreateCommand("""
            SELECT r.rolsuper, r.rolbypassrls,
                   bool_or(has_table_privilege(r.oid, c.oid, 'SELECT')
                        OR has_table_privilege(r.oid, c.oid, 'INSERT')
                        OR has_table_privilege(r.oid, c.oid, 'UPDATE')
                        OR has_table_privilege(r.oid, c.oid, 'DELETE')),
                   bool_or(pg_has_role(r.oid, c.relowner, 'MEMBER')),
                   (SELECT array_agg(f.signature ORDER BY f.signature) FROM unnest(@functions) AS f(signature)
                    WHERE to_regprocedure('public.' || f.signature) IS NULL
                       OR NOT has_function_privilege(r.oid, to_regprocedure('public.' || f.signature), 'EXECUTE')),
                   count(c.oid)
            FROM pg_roles r
            CROSS JOIN pg_class c
            WHERE r.rolname = current_user
              AND c.relnamespace = 'public'::regnamespace AND c.relname = ANY(@tables)
            GROUP BY r.oid, r.rolsuper, r.rolbypassrls
            """);
        command.Parameters.AddWithValue("tables", PostgresRuntimeGuard.PersonalTables.ToArray());
        command.Parameters.AddWithValue("functions",
            PersonalTableRegistry.WorkerFunctions.Select(f => f.Signature).ToArray());
        await using var reader = await command.ExecuteReaderAsync(ct);
        if (!await reader.ReadAsync(ct) ||
            reader.GetBoolean(0) || reader.GetBoolean(1) ||
            reader.GetBoolean(2) || reader.GetBoolean(3) ||
            reader.GetInt64(5) != PostgresRuntimeGuard.PersonalTables.Count)
            throw new InvalidOperationException(
                "Retention login must have EXECUTE on the bounded worker functions " +
                "but no personal-table access, ownership, SUPERUSER or BYPASSRLS.");
        if (!reader.IsDBNull(4))
            throw new InvalidOperationException(
                "Retention login lacks EXECUTE on the worker functions (or they are missing): " +
                string.Join(", ", reader.GetFieldValue<string[]>(4)) + ".");
    }
}
