using Npgsql;
using Tao.Application;
using Tao.Domain;
using Tao.Infrastructure;
using Xunit;

namespace Tao.Integration.Tests;

/// <summary>Migration 0009: the consent ledger accepts the room's purpose and nothing it does not know.</summary>
public sealed class AgentsConsentPersistenceTests
{
    private static async Task<(NpgsqlDataSource Admin, NpgsqlDataSource App)> OpenAsync()
    {
        var admin = NpgsqlDataSource.Create(Environment.GetEnvironmentVariable("TAO_TEST_DB")!);
        await new PostgresMigrator(admin, "tao_app").MigrateAsync();
        var app = NpgsqlDataSource.Create(Environment.GetEnvironmentVariable("TAO_TEST_APP_DB")!);
        await PostgresRuntimeGuard.VerifyAsync(app);
        return (admin, app);
    }

    [Fact]
    public async Task TheLedgerAcceptsTheAgentsPurposeAndRejectsAnUnknownOne()
    {
        var (admin, app) = await OpenAsync();
        await using var _ = admin;
        await using var __ = app;
        var consents = new PostgresConsentRepository(app);
        var tenant = "agents-consent-" + Guid.NewGuid().ToString("N");
        var now = DateTimeOffset.UtcNow;

        var grant = await consents.GrantAsync(ConsentGrant.Issue(tenant, "alice", "assistant",
            ConsentGrant.AssistantAgents, "agents-v1", now, now.AddDays(30)), default);
        Assert.Equal("assistant.agents", grant.Purpose);
        await consents.EnsureActiveAsync(tenant, "alice", "assistant", ConsentGrant.AssistantAgents, default);

        // The database refuses a purpose this release does not know, even if the domain were bypassed.
        await using var insert = admin.CreateCommand("""
            INSERT INTO consent_grants(id, tenant_id, owner_sub, source, purpose, policy_version, granted_at, expires_at)
            VALUES (@id, @tenant, 'alice', 'assistant', 'assistant.everything', 'agents-v1', now(), now() + interval '1 day')
            """);
        insert.Parameters.AddWithValue("id", Guid.NewGuid());
        insert.Parameters.AddWithValue("tenant", tenant);
        var violation = await Assert.ThrowsAsync<PostgresException>(() => insert.ExecuteNonQueryAsync());
        Assert.Equal(PostgresErrorCodes.CheckViolation, violation.SqlState);
        Assert.Equal("ck_consent_purpose", violation.ConstraintName);

        // The older purposes still pass.
        foreach (var purpose in new[] { "memory.capture", "assistant.briefing", "speech.browser", "mcp.access", "notifications.push" })
        {
            await using var old = admin.CreateCommand("""
                INSERT INTO consent_grants(id, tenant_id, owner_sub, source, purpose, policy_version, granted_at, expires_at)
                VALUES (@id, @tenant, @owner, 'assistant', @purpose, 'v1', now(), now() + interval '1 day')
                """);
            old.Parameters.AddWithValue("id", Guid.NewGuid());
            old.Parameters.AddWithValue("tenant", tenant);
            old.Parameters.AddWithValue("owner", "owner-" + purpose);
            old.Parameters.AddWithValue("purpose", purpose);
            Assert.Equal(1, await old.ExecuteNonQueryAsync());
        }
    }

    [Fact]
    public async Task OtherConsentsDoNotAuthorizeTheRoomAndTheRoomDoesNotAuthorizeThem()
    {
        var (admin, app) = await OpenAsync();
        await using var _ = admin;
        await using var __ = app;
        var consents = new PostgresConsentRepository(app);
        var tenant = "agents-consent-" + Guid.NewGuid().ToString("N");
        var now = DateTimeOffset.UtcNow;

        foreach (var purpose in new[] { ConsentGrant.AssistantBriefing, ConsentGrant.MemoryCapture })
            await consents.GrantAsync(ConsentGrant.Issue(tenant, "alice", "assistant", purpose, "v1",
                now, now.AddDays(30)), default);
        await Assert.ThrowsAsync<ConsentRequiredException>(() =>
            consents.EnsureActiveAsync(tenant, "alice", "assistant", ConsentGrant.AssistantAgents, default));

        await consents.GrantAsync(ConsentGrant.Issue(tenant, "bob", "assistant", ConsentGrant.AssistantAgents,
            "agents-v1", now, now.AddDays(30)), default);
        await Assert.ThrowsAsync<ConsentRequiredException>(() =>
            consents.EnsureActiveAsync(tenant, "bob", "assistant", ConsentGrant.AssistantBriefing, default));
        // Another actor's grant is not visible to alice.
        await Assert.ThrowsAsync<ConsentRequiredException>(() =>
            consents.EnsureActiveAsync(tenant, "alice", "assistant", ConsentGrant.AssistantAgents, default));
    }
}
