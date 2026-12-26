using System.Security.Cryptography;
using System.Text;
using Npgsql;
using Tao.Application;
using Tao.Application.Agents;
using Tao.Domain;
using Tao.Domain.Agents;

namespace Tao.Infrastructure;

/// <summary>
/// The roster of one actor (FORCE RLS, always inside <see cref="PostgresActorScope"/>). The key of the card and the line are
/// sealed with an AAD of tenant, owner, purpose and the id of the row; nothing is stored in clear. Every write holds the actor
/// lock and re-checks the consent in its own transaction (FOR SHARE on the grant), so a revocation, which deletes the roster
/// under the same lock, cannot be overtaken. An agent counts as gone once nobody used it for the idle window, and a line once
/// it is older than its window, even before the purge removes the rows. Freshness and claims use the database clock.
/// </summary>
public sealed class PostgresAgentRosterStore(NpgsqlDataSource db, IEnvelopeEncryption crypto) : IAgentRosterStore
{
    private const string LiveAgent = "a.updated_at > now() - make_interval(days => @idle)";
    private const string LiveLine = "l.created_at > now() - make_interval(days => @lineDays)";

    private const string AgentWithLine = $"""
        SELECT a.id, a.seed, a.subject_kind, a.sealed_subject, a.created_at, a.updated_at, l.sealed_text, l.created_at
        FROM agents a
        LEFT JOIN agent_lines l ON l.agent_id = a.id AND l.tenant_id = a.tenant_id AND l.owner_sub = a.owner_sub AND {LiveLine}
        WHERE a.tenant_id = @tenant AND a.owner_sub = @owner AND {LiveAgent}
        """;

    public async Task<IReadOnlyList<RosterAgent>> ListAsync(string tenantId, string ownerSubject, CancellationToken ct)
    {
        await using var actor = await PostgresActorScope.OpenAsync(db, tenantId, ownerSubject, ct);
        var agents = await ReadAgentsAsync(actor, tenantId, ownerSubject, ct);
        await actor.CommitAsync(ct);
        return agents;
    }

    public async Task<(RosterAgent Agent, bool Created)> CreateAsync(string tenantId, string ownerSubject, string seed,
        RosterRules.Subject subject, CancellationToken ct)
    {
        var id = Guid.NewGuid();
        var sealedSubject = Seal(subject.Key, SubjectScope(tenantId, ownerSubject, id));
        await using var actor = await PostgresActorScope.OpenAsync(db, tenantId, ownerSubject, ct);
        await WriteGateAsync(actor, tenantId, ownerSubject, ct);

        // At most five rows: the keys are sealed, so the card is compared after opening them (under the actor lock).
        var live = await ReadAgentsAsync(actor, tenantId, ownerSubject, ct);
        if (live.FirstOrDefault(a => string.Equals(a.Key, subject.Key, StringComparison.Ordinal)) is { } there)
        {
            await actor.CommitAsync(ct);
            return (there, false);
        }
        if (live.Count >= RosterRules.MaxAgents) throw new AgentLimitException();

        DateTimeOffset createdAt, updatedAt;
        await using (var insert = Command(actor, tenantId, ownerSubject, """
            INSERT INTO agents (id, tenant_id, owner_sub, seed, subject_kind, sealed_subject, created_at, updated_at)
            VALUES (@id, @tenant, @owner, @seed, @kind, @sealed, clock_timestamp(), clock_timestamp())
            RETURNING created_at, updated_at
            """))
        {
            insert.Parameters.AddWithValue("id", id);
            insert.Parameters.AddWithValue("seed", seed);
            insert.Parameters.AddWithValue("kind", RosterRules.WireName(subject.Kind));
            insert.Parameters.AddWithValue("sealed", sealedSubject);
            await using var reader = await insert.ExecuteReaderAsync(ct);
            await reader.ReadAsync(ct);
            (createdAt, updatedAt) = (reader.GetFieldValue<DateTimeOffset>(0), reader.GetFieldValue<DateTimeOffset>(1));
        }
        await actor.CommitAsync(ct);
        return (new RosterAgent(id, seed, subject.Kind, subject.Key, createdAt, updatedAt, null), true);
    }

    public async Task<LineClaim> ClaimLineAsync(string tenantId, string ownerSubject, Guid id, CancellationToken ct)
    {
        await using var actor = await PostgresActorScope.OpenAsync(db, tenantId, ownerSubject, ct);
        await WriteGateAsync(actor, tenantId, ownerSubject, ct);

        RosterAgent? agent = null;
        DateTimeOffset? claimedAt = null;
        DateTimeOffset now = default;
        await using (var select = Command(actor, tenantId, ownerSubject, AgentWithLine + " AND a.id = @id FOR UPDATE OF a"))
        {
            select.Parameters.AddWithValue("id", id);
            await using var reader = await select.ExecuteReaderAsync(ct);
            if (await reader.ReadAsync(ct)) agent = ReadAgent(reader, tenantId, ownerSubject);
        }
        if (agent is null)
        {
            await actor.CommitAsync(ct);
            return new LineClaim(LineClaimOutcome.NotFound, null);
        }
        await using (var clock = Command(actor, tenantId, ownerSubject,
            "SELECT line_claimed_at, now() FROM agents WHERE tenant_id = @tenant AND owner_sub = @owner AND id = @id"))
        {
            clock.Parameters.AddWithValue("id", id);
            await using var reader = await clock.ExecuteReaderAsync(ct);
            await reader.ReadAsync(ct);
            claimedAt = reader.IsDBNull(0) ? null : reader.GetFieldValue<DateTimeOffset>(0);
            now = reader.GetFieldValue<DateTimeOffset>(1);
        }

        if (agent.Line is { } line && RosterRules.LineIsFresh(line.At, now))
        {
            await actor.CommitAsync(ct);
            return new LineClaim(LineClaimOutcome.Fresh, agent);
        }
        if (RosterRules.ClaimIsOpen(claimedAt, now))
        {
            await actor.CommitAsync(ct);
            return new LineClaim(LineClaimOutcome.Busy, agent);
        }
        await using (var claim = Command(actor, tenantId, ownerSubject,
            "UPDATE agents SET line_claimed_at = now() WHERE tenant_id = @tenant AND owner_sub = @owner AND id = @id"))
        {
            claim.Parameters.AddWithValue("id", id);
            await claim.ExecuteNonQueryAsync(ct);
        }
        await actor.CommitAsync(ct);
        return new LineClaim(LineClaimOutcome.Claimed, agent);
    }

    public async Task ReleaseLineClaimAsync(string tenantId, string ownerSubject, Guid id, CancellationToken ct)
    {
        await using var actor = await PostgresActorScope.OpenAsync(db, tenantId, ownerSubject, ct);
        await using (var release = Command(actor, tenantId, ownerSubject,
            "UPDATE agents SET line_claimed_at = NULL WHERE tenant_id = @tenant AND owner_sub = @owner AND id = @id"))
        {
            release.Parameters.AddWithValue("id", id);
            await release.ExecuteNonQueryAsync(ct);
        }
        await actor.CommitAsync(ct);
    }

    public async Task<RosterAgent?> SaveLineAsync(string tenantId, string ownerSubject, Guid id, string text, CancellationToken ct)
    {
        var sealedText = Seal(text, LineScope(tenantId, ownerSubject, id));
        await using var actor = await PostgresActorScope.OpenAsync(db, tenantId, ownerSubject, ct);
        await WriteGateAsync(actor, tenantId, ownerSubject, ct);

        string seed, kind;
        byte[] sealedSubject;
        DateTimeOffset createdAt, updatedAt;
        await using (var touch = Command(actor, tenantId, ownerSubject, """
            UPDATE agents AS a SET updated_at = clock_timestamp(), line_claimed_at = NULL
            WHERE a.tenant_id = @tenant AND a.owner_sub = @owner AND a.id = @id AND a.updated_at > now() - make_interval(days => @idle)
            RETURNING a.seed, a.subject_kind, a.sealed_subject, a.created_at, a.updated_at
            """))
        {
            touch.Parameters.AddWithValue("id", id);
            await using var reader = await touch.ExecuteReaderAsync(ct);
            if (!await reader.ReadAsync(ct))
            {
                await reader.CloseAsync();
                await actor.CommitAsync(ct);
                return null;
            }
            seed = reader.GetString(0);
            kind = reader.GetString(1);
            sealedSubject = reader.GetFieldValue<byte[]>(2);
            createdAt = reader.GetFieldValue<DateTimeOffset>(3);
            updatedAt = reader.GetFieldValue<DateTimeOffset>(4);
        }

        DateTimeOffset writtenAt;
        await using (var upsert = Command(actor, tenantId, ownerSubject, """
            INSERT INTO agent_lines (agent_id, tenant_id, owner_sub, sealed_text, created_at)
            VALUES (@id, @tenant, @owner, @sealed, clock_timestamp())
            ON CONFLICT (agent_id) DO UPDATE SET sealed_text = EXCLUDED.sealed_text, created_at = EXCLUDED.created_at
            RETURNING created_at
            """))
        {
            upsert.Parameters.AddWithValue("id", id);
            upsert.Parameters.AddWithValue("sealed", sealedText);
            await using var written = await upsert.ExecuteReaderAsync(ct);
            await written.ReadAsync(ct);
            writtenAt = written.GetFieldValue<DateTimeOffset>(0);
        }
        await actor.CommitAsync(ct);
        return new RosterAgent(id, seed, RosterRules.ParseKind(kind), Open(sealedSubject, SubjectScope(tenantId, ownerSubject, id)),
            createdAt, updatedAt, new RosterLine(text, writtenAt));
    }

    public async Task<bool> DeleteAsync(string tenantId, string ownerSubject, Guid id, CancellationToken ct)
    {
        await using var actor = await PostgresActorScope.OpenAsync(db, tenantId, ownerSubject, ct);
        await PostgresActorLock.AcquireAsync(actor.Connection, actor.Transaction, tenantId, ownerSubject, ct);
        int rows;
        await using (var delete = Command(actor, tenantId, ownerSubject,
            "DELETE FROM agents WHERE tenant_id = @tenant AND owner_sub = @owner AND id = @id"))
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
            "DELETE FROM agents WHERE tenant_id = @tenant AND owner_sub = @owner"))
            rows = await delete.ExecuteNonQueryAsync(ct);
        await actor.CommitAsync(ct);
        return rows;
    }

    private async Task<IReadOnlyList<RosterAgent>> ReadAgentsAsync(PostgresActorScope actor, string tenantId, string ownerSubject,
        CancellationToken ct)
    {
        var agents = new List<RosterAgent>();
        await using var command = Command(actor, tenantId, ownerSubject, AgentWithLine + " ORDER BY a.created_at, a.id");
        await using var reader = await command.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) agents.Add(ReadAgent(reader, tenantId, ownerSubject));
        return agents;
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
        gate.Parameters.AddWithValue("source", RosterRules.ConsentSource);
        gate.Parameters.AddWithValue("purpose", ConsentGrant.AssistantRoster);
        if (await gate.ExecuteScalarAsync(ct) is not Guid) throw new ConsentRequiredException();
    }

    private RosterAgent ReadAgent(NpgsqlDataReader reader, string tenantId, string ownerSubject)
    {
        var id = reader.GetGuid(0);
        var line = reader.IsDBNull(6) ? null
            : new RosterLine(Open(reader.GetFieldValue<byte[]>(6), LineScope(tenantId, ownerSubject, id)), reader.GetFieldValue<DateTimeOffset>(7));
        return new RosterAgent(id, reader.GetString(1), RosterRules.ParseKind(reader.GetString(2)),
            Open(reader.GetFieldValue<byte[]>(3), SubjectScope(tenantId, ownerSubject, id)),
            reader.GetFieldValue<DateTimeOffset>(4), reader.GetFieldValue<DateTimeOffset>(5), line);
    }

    private byte[] Seal(string text, EncryptionScope scope)
    {
        var plain = Encoding.UTF8.GetBytes(text);
        try { return crypto.Seal(plain, scope); }
        finally { CryptographicOperations.ZeroMemory(plain); }
    }

    private string Open(byte[] envelope, EncryptionScope scope) => PostgresConversationStore.Open(crypto, envelope, scope);

    private static NpgsqlCommand Command(PostgresActorScope actor, string tenantId, string ownerSubject, string sql)
    {
        var command = new NpgsqlCommand(sql, actor.Connection, actor.Transaction);
        command.Parameters.AddWithValue("tenant", tenantId);
        command.Parameters.AddWithValue("owner", ownerSubject);
        if (sql.Contains("@idle", StringComparison.Ordinal)) command.Parameters.AddWithValue("idle", RosterRules.IdleRetentionDays);
        if (sql.Contains("@lineDays", StringComparison.Ordinal)) command.Parameters.AddWithValue("lineDays", RosterRules.LineRetentionDays);
        return command;
    }

    internal static EncryptionScope SubjectScope(string tenantId, string ownerSubject, Guid id) =>
        new(tenantId, ownerSubject, SealingPurposes.AgentSubject, id.ToString("D"));

    internal static EncryptionScope LineScope(string tenantId, string ownerSubject, Guid agentId) =>
        new(tenantId, ownerSubject, SealingPurposes.AgentLine, agentId.ToString("D"));
}
