using System.Security.Cryptography;
using Npgsql;
using Tao.Application;
using Tao.Domain;
using Tao.Infrastructure;
using Xunit;

namespace Tao.Integration.Tests;

/// <summary>
/// The shared work-state purge deletes from four tables with one fixed function. This proves that each of them is
/// purged by its own expiry, that live rows survive, and that a new table on the same function must be added here.
/// </summary>
public sealed class WorkStateRetentionTests
{
    [Fact]
    public async Task EveryWorkStateTableIsPurgedByItsOwnExpiryAndNothingElse()
    {
        var adminCs = Environment.GetEnvironmentVariable("TAO_TEST_DB");
        var appCs = Environment.GetEnvironmentVariable("TAO_TEST_APP_DB");
        var workerCs = Environment.GetEnvironmentVariable("TAO_TEST_RETENTION_DB");
        Assert.False(string.IsNullOrWhiteSpace(adminCs));
        Assert.False(string.IsNullOrWhiteSpace(appCs));
        Assert.False(string.IsNullOrWhiteSpace(workerCs));
        await using var admin = NpgsqlDataSource.Create(adminCs!);
        await new PostgresMigrator(admin, "tao_app", "tao_retention").MigrateAsync();
        await using var app = NpgsqlDataSource.Create(appCs!);
        await using var worker = NpgsqlDataSource.Create(workerCs!);
        var repository = new PostgresRetentionRepository(worker);
        while (await repository.PurgeWorkStateBatchAsync(500, default) > 0) { }

        var connectors = new PostgresConnectorStore(app, TestEnvelopeCrypto.Create());
        var triage = new PostgresTriageStore(app);
        var usage = new PostgresAssistantUsageStore(app);
        var tenant = "work-ret-" + Guid.NewGuid().ToString("N");
        var day = new DateOnly(2026, 12, 1);
        foreach (var owner in new[] { "expired", "live" })
        {
            await connectors.SaveAuthorizationAsync(tenant, owner, ConnectorProviders.Microsoft,
                SHA256.HashData(Guid.NewGuid().ToByteArray()), "verifier", DateTimeOffset.UtcNow.AddMinutes(10), default);
            await triage.SaveAsync(tenant, owner,
                WorkItemKey.Format(ConnectorProviders.Google, Guid.NewGuid(), WorkItemKind.Mail, "m"),
                new TriageRecord(TriageDecision.Done, DateTimeOffset.UtcNow, null, false), default);
            await triage.AuditAsync(tenant, owner, Guid.NewGuid(), "task.complete", "succeeded", default);
            Assert.True(await usage.TryReserveCallAsync(tenant, owner, day, 3, default));
        }

        var workStateTables = PersonalTableRegistry.Personal
            .Where(t => t.Retention.PurgeFunction == PersonalTableRegistry.PurgeExpiredWorkState)
            .Select(t => t.Name).Order().ToList();
        Assert.Equal(["assistant_usage", "connector_actions", "connector_authorizations", "triage_decisions"],
            workStateTables);

        async Task<long> CountAsync(string table, string owner)
        {
            await using var count = admin.CreateCommand(
                $"SELECT count(*) FROM {table} WHERE tenant_id = @tenant AND owner_sub = @owner");
            count.Parameters.AddWithValue("tenant", tenant);
            count.Parameters.AddWithValue("owner", owner);
            return (long)(await count.ExecuteScalarAsync())!;
        }

        foreach (var table in workStateTables)
        {
            Assert.Equal((1L, 1L), (await CountAsync(table, "expired"), await CountAsync(table, "live")));
            await using var age = admin.CreateCommand(
                $"UPDATE {table} SET expires_at = now() - interval '1 second' WHERE tenant_id = @tenant AND owner_sub = 'expired'");
            age.Parameters.AddWithValue("tenant", tenant);
            Assert.Equal(1, await age.ExecuteNonQueryAsync());
        }

        Assert.Equal(workStateTables.Count, await repository.PurgeWorkStateBatchAsync(500, default));
        foreach (var table in workStateTables)
            Assert.Equal((0L, 1L), (await CountAsync(table, "expired"), await CountAsync(table, "live")));
        Assert.Equal(0, await repository.PurgeWorkStateBatchAsync(500, default));
    }
}
