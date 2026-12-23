using System.Security.Cryptography;
using System.Text;
using Npgsql;
using Tao.Application;
using Tao.Application.Conversations;
using Tao.Domain;
using Tao.Domain.Conversations;

namespace Tao.Infrastructure;

/// <summary>
/// Conversations of one actor (FORCE RLS, always inside <see cref="PostgresActorScope"/>). Title and text are sealed with an
/// AAD of tenant, owner, purpose and the id of the row; nothing is stored in clear. Every write holds the actor lock and
/// re-checks the consent in its own transaction (FOR SHARE on the grant), so a revocation, which deletes every
/// conversation under the same lock, cannot be overtaken. A conversation counts as gone once its last line is older than the
/// retention window, even before the purge removes the row.
/// </summary>
public sealed class PostgresConversationStore(NpgsqlDataSource db, IEnvelopeEncryption crypto) : IConversationStore
{
    private const string Live = "updated_at > now() - make_interval(days => @days)";
    private const string SummaryColumns = "id, sealed_title, created_at, updated_at, message_count";

    public async Task<ConversationSummary> CreateAsync(string tenantId, string ownerSubject, string title, CancellationToken ct)
    {
        var id = Guid.NewGuid();
        var sealedTitle = Seal(title, TitleScope(tenantId, ownerSubject, id));
        await using var actor = await PostgresActorScope.OpenAsync(db, tenantId, ownerSubject, ct);
        await WriteGateAsync(actor, tenantId, ownerSubject, ct);
        await using (var count = Command(actor, tenantId, ownerSubject,
            $"SELECT count(*) FROM conversations WHERE tenant_id = @tenant AND owner_sub = @owner AND {Live}"))
            if ((long)(await count.ExecuteScalarAsync(ct) ?? 0L) >= ConversationRules.MaxConversationsPerActor)
                throw new ConversationLimitException();
        DateTimeOffset createdAt, updatedAt;
        await using (var insert = Command(actor, tenantId, ownerSubject, """
            INSERT INTO conversations (id, tenant_id, owner_sub, sealed_title) VALUES (@id, @tenant, @owner, @sealed)
            RETURNING created_at, updated_at
            """))
        {
            insert.Parameters.AddWithValue("id", id);
            insert.Parameters.AddWithValue("sealed", sealedTitle);
            await using var reader = await insert.ExecuteReaderAsync(ct);
            await reader.ReadAsync(ct);
            (createdAt, updatedAt) = (reader.GetFieldValue<DateTimeOffset>(0), reader.GetFieldValue<DateTimeOffset>(1));
        }
        await actor.CommitAsync(ct);
        return new ConversationSummary(id, title, createdAt, updatedAt, 0);
    }

    public async Task<ConversationPage> ListAsync(string tenantId, string ownerSubject, int limit, ConversationListCursor? before,
        CancellationToken ct)
    {
        if (limit is < 1 or > ConversationRules.MaxPageSize) throw new ArgumentOutOfRangeException(nameof(limit));
        await using var actor = await PostgresActorScope.OpenAsync(db, tenantId, ownerSubject, ct);
        var items = new List<ConversationSummary>(limit + 1);
        await using (var command = Command(actor, tenantId, ownerSubject, $"""
            SELECT {SummaryColumns} FROM conversations
            WHERE tenant_id = @tenant AND owner_sub = @owner AND {Live}
              AND (@beforeAt::timestamptz IS NULL OR (updated_at, id) < (@beforeAt, @beforeId))
            ORDER BY updated_at DESC, id DESC LIMIT @limit
            """))
        {
            command.Parameters.AddWithValue("limit", limit + 1);
            command.Parameters.AddWithValue("beforeAt", (object?)before?.UpdatedAt ?? DBNull.Value);
            command.Parameters.AddWithValue("beforeId", before?.Id ?? Guid.Empty);
            await using var reader = await command.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct)) items.Add(ReadSummary(reader, tenantId, ownerSubject));
        }
        await actor.CommitAsync(ct);
        var more = items.Count > limit;
        if (more) items.RemoveAt(items.Count - 1);
        return new ConversationPage(items, more ? new ConversationListCursor(items[^1].UpdatedAt, items[^1].Id).Encode() : null);
    }

    public async Task<ConversationDetail?> GetAsync(string tenantId, string ownerSubject, Guid id, int limit, MessageCursor? before,
        CancellationToken ct)
    {
        if (limit is < 1 or > ConversationRules.MaxPageSize) throw new ArgumentOutOfRangeException(nameof(limit));
        await using var actor = await PostgresActorScope.OpenAsync(db, tenantId, ownerSubject, ct);
        ConversationSummary? conversation = null;
        await using (var command = Command(actor, tenantId, ownerSubject,
            $"SELECT {SummaryColumns} FROM conversations WHERE tenant_id = @tenant AND owner_sub = @owner AND id = @id AND {Live}"))
        {
            command.Parameters.AddWithValue("id", id);
            await using var reader = await command.ExecuteReaderAsync(ct);
            if (await reader.ReadAsync(ct)) conversation = ReadSummary(reader, tenantId, ownerSubject);
        }
        if (conversation is null) return null;

        var lines = new List<StoredMessage>(limit + 1);
        await using (var command = Command(actor, tenantId, ownerSubject, """
            SELECT id, seq, role, provenance, agent_id, sealed_text, created_at FROM conversation_messages
            WHERE tenant_id = @tenant AND owner_sub = @owner AND conversation_id = @id AND seq < @before
            ORDER BY seq DESC LIMIT @limit
            """))
        {
            command.Parameters.AddWithValue("id", id);
            command.Parameters.AddWithValue("before", before?.Seq ?? int.MaxValue);
            command.Parameters.AddWithValue("limit", limit + 1);
            await using var reader = await command.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct)) lines.Add(ReadMessage(reader, tenantId, ownerSubject));
        }
        await actor.CommitAsync(ct);
        var more = lines.Count > limit;
        if (more) lines.RemoveAt(lines.Count - 1);
        // The page was read newest first so that "older" is a plain keyset; it is shown in chronological order.
        lines.Reverse();
        return new ConversationDetail(conversation, lines, more ? new MessageCursor(lines[0].Seq).Encode() : null);
    }

    public async Task<ConversationSummary?> RenameAsync(string tenantId, string ownerSubject, Guid id, string title, CancellationToken ct)
    {
        var sealedTitle = Seal(title, TitleScope(tenantId, ownerSubject, id));
        await using var actor = await PostgresActorScope.OpenAsync(db, tenantId, ownerSubject, ct);
        await WriteGateAsync(actor, tenantId, ownerSubject, ct);
        ConversationSummary? renamed = null;
        // The time of the last line stays where it is: renaming must not postpone the expiry.
        await using (var update = Command(actor, tenantId, ownerSubject, $"""
            UPDATE conversations SET sealed_title = @sealed
            WHERE tenant_id = @tenant AND owner_sub = @owner AND id = @id AND {Live}
            RETURNING created_at, updated_at, message_count
            """))
        {
            update.Parameters.AddWithValue("id", id);
            update.Parameters.AddWithValue("sealed", sealedTitle);
            await using var reader = await update.ExecuteReaderAsync(ct);
            if (await reader.ReadAsync(ct))
                renamed = new ConversationSummary(id, title, reader.GetFieldValue<DateTimeOffset>(0),
                    reader.GetFieldValue<DateTimeOffset>(1), reader.GetInt32(2));
        }
        await actor.CommitAsync(ct);
        return renamed;
    }

    public async Task<StoredMessage?> AddMessageAsync(string tenantId, string ownerSubject, Guid id, ConversationMessageDraft draft,
        CancellationToken ct)
    {
        var lineId = Guid.NewGuid();
        var sealedText = Seal(draft.Text, MessageScope(tenantId, ownerSubject, lineId));
        await using var actor = await PostgresActorScope.OpenAsync(db, tenantId, ownerSubject, ct);
        await WriteGateAsync(actor, tenantId, ownerSubject, ct);

        // One atomic step takes the next sequence number: the UPDATE locks the conversation row, so two lines added at
        // the same time are numbered one after the other, and the limit is part of the condition, not a check before it.
        int seq;
        await using (var claim = Command(actor, tenantId, ownerSubject, $"""
            UPDATE conversations SET message_count = message_count + 1, updated_at = clock_timestamp()
            WHERE tenant_id = @tenant AND owner_sub = @owner AND id = @id AND {Live} AND message_count < @max
            RETURNING message_count
            """))
        {
            claim.Parameters.AddWithValue("id", id);
            claim.Parameters.AddWithValue("max", ConversationRules.MaxMessagesPerConversation);
            if (await claim.ExecuteScalarAsync(ct) is int taken) seq = taken;
            else
            {
                await using var exists = Command(actor, tenantId, ownerSubject,
                    $"SELECT 1 FROM conversations WHERE tenant_id = @tenant AND owner_sub = @owner AND id = @id AND {Live}");
                exists.Parameters.AddWithValue("id", id);
                return await exists.ExecuteScalarAsync(ct) is null ? null : throw new ConversationFullException();
            }
        }

        DateTimeOffset createdAt;
        await using (var insert = Command(actor, tenantId, ownerSubject, """
            INSERT INTO conversation_messages (id, conversation_id, tenant_id, owner_sub, seq, role, provenance, agent_id, sealed_text, created_at)
            VALUES (@line, @id, @tenant, @owner, @seq, @role, @provenance, @agent, @sealed, clock_timestamp())
            RETURNING created_at
            """))
        {
            insert.Parameters.AddWithValue("line", lineId);
            insert.Parameters.AddWithValue("id", id);
            insert.Parameters.AddWithValue("seq", seq);
            insert.Parameters.AddWithValue("role", ConversationRules.WireName(draft.Role));
            insert.Parameters.AddWithValue("provenance", ConversationRules.WireName(draft.Provenance));
            insert.Parameters.AddWithValue("agent", (object?)draft.AgentId ?? DBNull.Value);
            insert.Parameters.AddWithValue("sealed", sealedText);
            await using var reader = await insert.ExecuteReaderAsync(ct);
            await reader.ReadAsync(ct);
            createdAt = reader.GetFieldValue<DateTimeOffset>(0);
        }
        await actor.CommitAsync(ct);
        return new StoredMessage(lineId, seq, draft.Role, draft.Provenance, draft.AgentId, draft.Text, createdAt);
    }

    public async Task<bool> DeleteAsync(string tenantId, string ownerSubject, Guid id, CancellationToken ct)
    {
        await using var actor = await PostgresActorScope.OpenAsync(db, tenantId, ownerSubject, ct);
        await PostgresActorLock.AcquireAsync(actor.Connection, actor.Transaction, tenantId, ownerSubject, ct);
        int rows;
        await using (var delete = Command(actor, tenantId, ownerSubject,
            "DELETE FROM conversations WHERE tenant_id = @tenant AND owner_sub = @owner AND id = @id"))
        {
            delete.Parameters.AddWithValue("id", id);
            rows = await delete.ExecuteNonQueryAsync(ct);
        }
        await actor.CommitAsync(ct);
        return rows > 0;
    }

    public async Task<int> DeleteAllAsync(string tenantId, string ownerSubject, CancellationToken ct)
    {
        await using var actor = await PostgresActorScope.OpenAsync(db, tenantId, ownerSubject, ct);
        await PostgresActorLock.AcquireAsync(actor.Connection, actor.Transaction, tenantId, ownerSubject, ct);
        int rows;
        await using (var delete = Command(actor, tenantId, ownerSubject,
            "DELETE FROM conversations WHERE tenant_id = @tenant AND owner_sub = @owner"))
            rows = await delete.ExecuteNonQueryAsync(ct);
        await actor.CommitAsync(ct);
        return rows;
    }

    /// <summary>The actor lock, then the grant under FOR SHARE: the same order as a revocation, so they never deadlock.</summary>
    private static async Task WriteGateAsync(PostgresActorScope actor, string tenantId, string ownerSubject, CancellationToken ct)
    {
        await PostgresActorLock.AcquireAsync(actor.Connection, actor.Transaction, tenantId, ownerSubject, ct);
        await using var gate = Command(actor, tenantId, ownerSubject, """
            SELECT id FROM consent_grants
            WHERE tenant_id = @tenant AND owner_sub = @owner AND source = @source AND purpose = @purpose
              AND revoked_at IS NULL AND granted_at <= now() + interval '2 minutes' AND expires_at > now()
            LIMIT 1 FOR SHARE
            """);
        gate.Parameters.AddWithValue("source", ConversationRules.ConsentSource);
        gate.Parameters.AddWithValue("purpose", ConsentGrant.AssistantConversations);
        if (await gate.ExecuteScalarAsync(ct) is not Guid) throw new ConsentRequiredException();
    }

    private ConversationSummary ReadSummary(NpgsqlDataReader reader, string tenantId, string ownerSubject)
    {
        var id = reader.GetGuid(0);
        return new ConversationSummary(id, Open(reader.GetFieldValue<byte[]>(1), TitleScope(tenantId, ownerSubject, id)),
            reader.GetFieldValue<DateTimeOffset>(2), reader.GetFieldValue<DateTimeOffset>(3), reader.GetInt32(4));
    }

    private StoredMessage ReadMessage(NpgsqlDataReader reader, string tenantId, string ownerSubject)
    {
        var id = reader.GetGuid(0);
        return new StoredMessage(id, reader.GetInt32(1), ConversationRules.ParseRole(reader.GetString(2)),
            ConversationRules.ParseProvenance(reader.GetString(3)), reader.IsDBNull(4) ? null : reader.GetString(4),
            Open(reader.GetFieldValue<byte[]>(5), MessageScope(tenantId, ownerSubject, id)), reader.GetFieldValue<DateTimeOffset>(6));
    }

    private byte[] Seal(string text, EncryptionScope scope)
    {
        var plain = Encoding.UTF8.GetBytes(text);
        try { return crypto.Seal(plain, scope); }
        finally { CryptographicOperations.ZeroMemory(plain); }
    }

    internal static string Open(IEnvelopeEncryption crypto, byte[] envelope, EncryptionScope scope)
    {
        var plain = crypto.Open(envelope, scope);
        try { return Encoding.UTF8.GetString(plain); }
        finally { CryptographicOperations.ZeroMemory(plain); }
    }

    private string Open(byte[] envelope, EncryptionScope scope) => Open(crypto, envelope, scope);

    private static NpgsqlCommand Command(PostgresActorScope actor, string tenantId, string ownerSubject, string sql)
    {
        var command = new NpgsqlCommand(sql, actor.Connection, actor.Transaction);
        command.Parameters.AddWithValue("tenant", tenantId);
        command.Parameters.AddWithValue("owner", ownerSubject);
        if (sql.Contains("@days", StringComparison.Ordinal)) command.Parameters.AddWithValue("days", ConversationRules.RetentionDays);
        return command;
    }

    internal static EncryptionScope TitleScope(string tenantId, string ownerSubject, Guid id) =>
        new(tenantId, ownerSubject, SealingPurposes.ConversationTitle, id.ToString("D"));

    internal static EncryptionScope MessageScope(string tenantId, string ownerSubject, Guid id) =>
        new(tenantId, ownerSubject, SealingPurposes.ConversationMessage, id.ToString("D"));
}
