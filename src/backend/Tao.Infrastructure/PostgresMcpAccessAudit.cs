using Npgsql;
using Tao.Application;

namespace Tao.Infrastructure;

/// <summary>
/// The access history of the MCP server: actor-scoped (FORCE RLS) lines with no content. The API role may add and read
/// lines (and delete them only with the whole account); it cannot rewrite one. Lines expire after the configured window
/// and the retention worker purges them. Tenant and subject come from the validated token, never from the request.
/// </summary>
public sealed class PostgresMcpAccessAudit(NpgsqlDataSource db, McpAccessAuditOptions options) : IMcpAccessAudit
{
    public async Task RecordAsync(string tenantId, string ownerSubject, string tool, string clientId, int items,
        string outcome, CancellationToken ct)
    {
        await using var actor = await PostgresActorScope.OpenAsync(db, tenantId, ownerSubject, ct);
        await using var command = new NpgsqlCommand("""
            INSERT INTO mcp_access_audit (id, tenant_id, owner_sub, tool, client_id, item_count, outcome, expires_at)
            VALUES (@id, @tenant, @owner, @tool, @client, @items, @outcome, now() + make_interval(hours => @hours))
            """, actor.Connection, actor.Transaction);
        command.Parameters.AddWithValue("id", Guid.NewGuid());
        command.Parameters.AddWithValue("tenant", tenantId);
        command.Parameters.AddWithValue("owner", ownerSubject);
        command.Parameters.AddWithValue("tool", tool);
        command.Parameters.AddWithValue("client", clientId);
        command.Parameters.AddWithValue("items", items);
        command.Parameters.AddWithValue("outcome", outcome);
        // Hours, not days: a day is 23 or 25 hours across a daylight-saving change in the session's time zone.
        command.Parameters.AddWithValue("hours", options.RetentionDays * 24);
        await command.ExecuteNonQueryAsync(ct);
        await actor.CommitAsync(ct);
    }

    public async Task<McpAccessPage> PageAsync(string tenantId, string ownerSubject, int limit, McpAccessCursor? before,
        CancellationToken ct)
    {
        if (limit is < 1 or > McpAccessHistory.MaxPageSize) throw new ArgumentOutOfRangeException(nameof(limit));
        await using var actor = await PostgresActorScope.OpenAsync(db, tenantId, ownerSubject, ct);
        await using var command = new NpgsqlCommand($"""
            SELECT id, occurred_at, tool, client_id, item_count, outcome FROM mcp_access_audit
            WHERE tenant_id = @tenant AND owner_sub = @owner{(before is null ? "" : " AND (occurred_at, id) < (@beforeAt, @beforeId)")}
            ORDER BY occurred_at DESC, id DESC LIMIT @limit
            """, actor.Connection, actor.Transaction);
        command.Parameters.AddWithValue("tenant", tenantId);
        command.Parameters.AddWithValue("owner", ownerSubject);
        command.Parameters.AddWithValue("limit", limit + 1);
        if (before is not null)
        {
            command.Parameters.AddWithValue("beforeAt", before.At);
            command.Parameters.AddWithValue("beforeId", before.Id);
        }

        var lines = new List<McpAccessEntry>(limit + 1);
        await using (var reader = await command.ExecuteReaderAsync(ct))
            while (await reader.ReadAsync(ct))
                lines.Add(new McpAccessEntry(reader.GetGuid(0), reader.GetFieldValue<DateTimeOffset>(1), reader.GetString(2),
                    reader.GetString(3), reader.GetInt32(4), reader.GetString(5)));
        await actor.CommitAsync(ct);

        // The cursor is the last line of this page; a position, not a snapshot.
        var page = lines.Take(limit).ToArray();
        return new McpAccessPage(page, lines.Count > limit ? new McpAccessCursor(page[^1].At, page[^1].Id).Encode() : null);
    }
}
