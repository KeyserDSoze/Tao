using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Logging.Abstractions;
using Npgsql;
using Tao.Api;
using Tao.Application;
using Tao.Infrastructure;
using Xunit;

namespace Tao.Integration.Tests;

/// <summary>
/// The history of what other AIs read through the MCP server (<c>mcp_access_audit</c>) on real PostgreSQL with the
/// restricted FORCE-RLS API role and the narrow worker role: it carries no content, an actor sees only its own lines,
/// the API role can add and read lines but not change them, and the worker purges what has expired.
/// </summary>
public sealed class McpAccessAuditTests
{
    private sealed record Databases(NpgsqlDataSource Admin, NpgsqlDataSource App, NpgsqlDataSource Worker) : IAsyncDisposable
    {
        public async ValueTask DisposeAsync()
        {
            await Admin.DisposeAsync();
            await App.DisposeAsync();
            await Worker.DisposeAsync();
        }
    }

    private static async Task<Databases> DatabasesAsync()
    {
        var adminCs = Environment.GetEnvironmentVariable("TAO_TEST_DB");
        var appCs = Environment.GetEnvironmentVariable("TAO_TEST_APP_DB");
        var workerCs = Environment.GetEnvironmentVariable("TAO_TEST_RETENTION_DB");
        Assert.False(string.IsNullOrWhiteSpace(adminCs));
        Assert.False(string.IsNullOrWhiteSpace(appCs));
        Assert.False(string.IsNullOrWhiteSpace(workerCs));
        var admin = NpgsqlDataSource.Create(adminCs!);
        await new PostgresMigrator(admin, "tao_app", "tao_retention").MigrateAsync();
        var app = NpgsqlDataSource.Create(appCs!);
        await PostgresRuntimeGuard.VerifyAsync(app);
        var worker = NpgsqlDataSource.Create(workerCs!);
        await PostgresRetentionRepository.VerifyWorkerRoleAsync(worker);
        return new Databases(admin, app, worker);
    }

    private static string Tenant(string prefix) => prefix + "-" + Guid.NewGuid().ToString("N");

    private static async Task<List<McpAccessEntry>> AllAsync(IMcpAccessAudit audit, string tenant, string owner)
    {
        var all = new List<McpAccessEntry>();
        McpAccessCursor? cursor = null;
        while (true)
        {
            var page = await audit.PageAsync(tenant, owner, McpAccessHistory.MaxPageSize, cursor, default);
            all.AddRange(page.Items);
            if (page.NextCursor is null) return all;
            Assert.True(McpAccessCursor.TryDecode(page.NextCursor, out cursor));
        }
    }

    private static async Task<long> CountAsync(NpgsqlDataSource admin, string tenant, string? owner = null)
    {
        await using var count = admin.CreateCommand(
            "SELECT count(*) FROM mcp_access_audit WHERE tenant_id = @tenant AND (@owner::text IS NULL OR owner_sub = @owner)");
        count.Parameters.AddWithValue("tenant", tenant);
        count.Parameters.AddWithValue("owner", (object?)owner ?? DBNull.Value);
        return (long)(await count.ExecuteScalarAsync())!;
    }

    [Fact]
    public async Task LinesAreActorScopedAppendOnlyForTheApiRoleAndCarryNoContentColumns()
    {
        await using var db = await DatabasesAsync();
        var audit = new PostgresMcpAccessAudit(db.App, new McpAccessAuditOptions());
        var tenant = Tenant("mcp-audit");

        await audit.RecordAsync(tenant, "alice", "get_today", "claude-desktop", 12, McpAccessOutcome.Ok, default);
        await audit.RecordAsync(tenant, "alice", "get_today", "", 0, McpAccessOutcome.ConsentRequired, default);
        await audit.RecordAsync(tenant, "bob", "list_connections", "other-client", 1, McpAccessOutcome.Ok, default);
        await audit.RecordAsync(tenant + "-other", "alice", "get_recap", "third", 3, McpAccessOutcome.Error, default);

        var alice = await AllAsync(audit, tenant, "alice");
        Assert.Equal([("get_today", "", 0, "consent_required"), ("get_today", "claude-desktop", 12, "ok")],
            alice.Select(e => (e.Tool, e.ClientId, e.Items, e.Outcome)));
        Assert.All(alice, e => Assert.True(Math.Abs((DateTimeOffset.UtcNow - e.At).TotalMinutes) < 5));
        Assert.Equal([("list_connections", "other-client")],
            (await AllAsync(audit, tenant, "bob")).Select(e => (e.Tool, e.ClientId)));
        Assert.Equal(["get_recap"], (await AllAsync(audit, tenant + "-other", "alice")).Select(e => e.Tool));
        Assert.Empty(await AllAsync(audit, tenant, "mallory"));

        // The table has no place for a content: exactly these columns, no sealed one, no text of the answer.
        await using (var columns = db.Admin.CreateCommand(
            "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'mcp_access_audit' ORDER BY 1"))
        await using (var reader = await columns.ExecuteReaderAsync())
        {
            var names = new List<string>();
            while (await reader.ReadAsync()) names.Add(reader.GetString(0));
            Assert.Equal(["client_id", "expires_at", "id", "item_count", "occurred_at", "outcome", "owner_sub", "tenant_id", "tool"],
                names);
        }

        // The API role reads nothing without an actor, cannot write for another actor, and cannot rewrite a line.
        await using (var bare = db.App.CreateCommand("SELECT count(*) FROM mcp_access_audit"))
            Assert.Equal(0L, (long)(await bare.ExecuteScalarAsync())!);
        await using (var forged = await ActorScopeAsync(db.App, tenant, "alice"))
        {
            await using var insert = new NpgsqlCommand("""
                INSERT INTO mcp_access_audit (id, tenant_id, owner_sub, tool, client_id, item_count, outcome, expires_at)
                VALUES (gen_random_uuid(), @tenant, 'bob', 'get_today', '', 0, 'ok', now() + interval '1 day')
                """, forged.Connection, forged.Transaction);
            insert.Parameters.AddWithValue("tenant", tenant);
            Assert.Equal("42501", (await Assert.ThrowsAsync<PostgresException>(() => insert.ExecuteNonQueryAsync())).SqlState);
        }
        foreach (var sql in new[]
        {
            "UPDATE mcp_access_audit SET outcome = 'ok'",
            "UPDATE mcp_access_audit SET item_count = 0 WHERE owner_sub = 'alice'",
            "TRUNCATE mcp_access_audit"
        })
        {
            await using var attempt = db.App.CreateCommand(sql);
            Assert.Equal("42501", (await Assert.ThrowsAsync<PostgresException>(() => attempt.ExecuteNonQueryAsync())).SqlState);
        }
        Assert.Equal(2, (await AllAsync(audit, tenant, "alice")).Count);

        // A delete is bound to the actor like everything else: it reaches no line without a scope, nor a line of another actor.
        await using (var bareDelete = db.App.CreateCommand("DELETE FROM mcp_access_audit"))
            Assert.Equal(0, await bareDelete.ExecuteNonQueryAsync());
        await using (var asAlice = await ActorScopeAsync(db.App, tenant, "alice"))
        {
            await using var foreign = new NpgsqlCommand(
                "DELETE FROM mcp_access_audit WHERE tenant_id = @tenant AND owner_sub = 'bob'", asAlice.Connection, asAlice.Transaction);
            foreign.Parameters.AddWithValue("tenant", tenant);
            Assert.Equal(0, await foreign.ExecuteNonQueryAsync());
        }
        Assert.Single(await AllAsync(audit, tenant, "bob"));
        Assert.Equal(2, (await AllAsync(audit, tenant, "alice")).Count);
    }

    [Fact]
    public async Task TheDatabaseRefusesLinesThatCouldHoldAContentOrABrokenOutcome()
    {
        await using var db = await DatabasesAsync();
        var audit = new PostgresMcpAccessAudit(db.App, new McpAccessAuditOptions());
        var tenant = Tenant("mcp-audit-check");

        foreach (var (tool, client, items, outcome) in new (string, string, int, string)[]
        {
            ("get_today", "", 1, "the whole text of the mail"),
            ("Get Today", "", 1, "ok"),
            ("get_today", "two words", 1, "ok"),
            ("get_today", "line\nbreak", 1, "ok"),
            ("get_today", new string('x', 129), 1, "ok"),
            ("get_today", "", -1, "ok"),
            (new string('t', 65), "", 1, "ok")
        })
            Assert.Equal("23514", (await Assert.ThrowsAsync<PostgresException>(() =>
                audit.RecordAsync(tenant, "alice", tool, client, items, outcome, default))).SqlState);
        Assert.Equal(0, await CountAsync(db.Admin, tenant));
    }

    [Fact]
    public async Task APageIsNewestFirstWithAKeysetCursorThatNeverRepeatsOrSkips()
    {
        await using var db = await DatabasesAsync();
        var audit = new PostgresMcpAccessAudit(db.App, new McpAccessAuditOptions());
        var history = new McpAccessHistory(audit);
        var tenant = Tenant("mcp-audit-page");
        for (var i = 0; i < 7; i++)
            await audit.RecordAsync(tenant, "alice", "get_today", "client", i, McpAccessOutcome.Ok, default);
        await audit.RecordAsync(tenant, "bob", "get_today", "client", 99, McpAccessOutcome.Ok, default);

        var first = await history.PageAsync(tenant, "alice", 3, null, default);
        var second = await history.PageAsync(tenant, "alice", 3, first.NextCursor, default);
        var third = await history.PageAsync(tenant, "alice", 3, second.NextCursor, default);

        Assert.Equal([3, 3, 1], new[] { first.Items.Count, second.Items.Count, third.Items.Count });
        Assert.NotNull(first.NextCursor);
        Assert.NotNull(second.NextCursor);
        Assert.Null(third.NextCursor);
        var all = first.Items.Concat(second.Items).Concat(third.Items).ToList();
        Assert.Equal(7, all.Select(e => e.Id).Distinct().Count());
        Assert.Equal(all.OrderByDescending(e => e.At).ThenByDescending(e => e.Id).Select(e => e.Id), all.Select(e => e.Id));
        Assert.DoesNotContain(all, e => e.Items == 99);
    }

    [Fact]
    public async Task ExportListsTheUsersOwnAccessHistoryAndErasureRemovesIt()
    {
        await using var db = await DatabasesAsync();
        var audit = new PostgresMcpAccessAudit(db.App, new McpAccessAuditOptions());
        var data = new PostgresPersonalDataService(db.App, TestEnvelopeCrypto.Create());
        var tenant = Tenant("mcp-audit-export");
        await audit.RecordAsync(tenant, "alice", "get_today", "claude-desktop", 12, McpAccessOutcome.Ok, default);
        await audit.RecordAsync(tenant, "alice", "get_recap", "claude-desktop", 0, McpAccessOutcome.ConsentRequired, default);
        await audit.RecordAsync(tenant, "bob", "list_connections", "bobs-client", 1, McpAccessOutcome.Ok, default);
        await audit.RecordAsync(tenant + "-other", "alice", "get_today", "elsewhere", 5, McpAccessOutcome.Ok, default);

        await using (var output = new MemoryStream())
        {
            await data.WriteExportAsync(tenant, "alice", output, default);
            var text = Encoding.UTF8.GetString(output.ToArray());
            Assert.DoesNotContain("bobs-client", text);
            Assert.DoesNotContain("elsewhere", text);
            using var json = JsonDocument.Parse(text);
            var lines = json.RootElement.GetProperty("mcpAccessAudit").EnumerateArray().ToList();
            Assert.Equal(["get_today", "get_recap"], lines.Select(l => l.GetProperty("tool").GetString()));
            var first = lines[0];
            Assert.Equal(["clientId", "expiresAt", "id", "itemCount", "occurredAt", "outcome", "tool"],
                first.EnumerateObject().Select(p => p.Name).Order());
            Assert.Equal(("claude-desktop", 12, "ok"),
                (first.GetProperty("clientId").GetString(), first.GetProperty("itemCount").GetInt32(), first.GetProperty("outcome").GetString()));
            Assert.True(first.GetProperty("expiresAt").GetDateTimeOffset() > DateTimeOffset.UtcNow.AddDays(179));
        }

        var receipt = await data.EraseAsync(tenant, "alice", default);
        Assert.True(receipt.DeletedWorkState >= 2);
        Assert.Empty(await AllAsync(audit, tenant, "alice"));
        Assert.Single(await AllAsync(audit, tenant, "bob"));
        Assert.Single(await AllAsync(audit, tenant + "-other", "alice"));
    }

    [Fact]
    public async Task RetentionPurgesExpiredLinesAcrossActorsWithoutTableAccessAndHonoursTheConfiguredWindow()
    {
        await using var db = await DatabasesAsync();
        var repository = new PostgresRetentionRepository(db.Worker);
        while (await repository.PurgeMcpAuditBatchAsync(500, default) > 0) { }
        var audit = new PostgresMcpAccessAudit(db.App, new McpAccessAuditOptions());
        var tenant = Tenant("mcp-audit-ret");
        await audit.RecordAsync(tenant, "alice", "get_today", "c", 1, McpAccessOutcome.Ok, default);
        await audit.RecordAsync(tenant, "alice", "get_today", "c", 2, McpAccessOutcome.Ok, default);
        await audit.RecordAsync(tenant, "bob", "get_today", "c", 3, McpAccessOutcome.Ok, default);

        // The window is the one configured: 180 days by default, 30 when the deployment asks for it.
        await using (var window = db.Admin.CreateCommand(
            "SELECT min(expires_at - occurred_at), max(expires_at - occurred_at) FROM mcp_access_audit WHERE tenant_id = @tenant"))
        {
            window.Parameters.AddWithValue("tenant", tenant);
            await using var reader = await window.ExecuteReaderAsync();
            Assert.True(await reader.ReadAsync());
            Assert.Equal(TimeSpan.FromDays(180), reader.GetFieldValue<TimeSpan>(0));
            Assert.Equal(TimeSpan.FromDays(180), reader.GetFieldValue<TimeSpan>(1));
        }
        var short30 = new PostgresMcpAccessAudit(db.App, new McpAccessAuditOptions(30));
        await short30.RecordAsync(tenant, "carol", "get_today", "c", 1, McpAccessOutcome.Ok, default);
        await using (var window = db.Admin.CreateCommand(
            "SELECT expires_at - occurred_at FROM mcp_access_audit WHERE tenant_id = @tenant AND owner_sub = 'carol'"))
        {
            window.Parameters.AddWithValue("tenant", tenant);
            Assert.Equal(TimeSpan.FromDays(30), (TimeSpan)(await window.ExecuteScalarAsync())!);
        }

        await using (var age = db.Admin.CreateCommand(
            "UPDATE mcp_access_audit SET expires_at = now() - interval '1 second' WHERE tenant_id = @tenant AND owner_sub = 'alice'"))
        {
            age.Parameters.AddWithValue("tenant", tenant);
            Assert.Equal(2, await age.ExecuteNonQueryAsync());
        }

        Assert.Equal(2, await repository.PurgeMcpAuditBatchAsync(500, default));
        Assert.Equal(0, await repository.PurgeMcpAuditBatchAsync(500, default));
        Assert.Empty(await AllAsync(audit, tenant, "alice"));
        Assert.Single(await AllAsync(audit, tenant, "bob"));
        Assert.Single(await AllAsync(audit, tenant, "carol"));
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() => repository.PurgeMcpAuditBatchAsync(0, default));
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() => repository.PurgeMcpAuditBatchAsync(501, default));

        // The worker reaches the lines only through the function; the API role cannot run it.
        await using (var read = db.Worker.CreateCommand("SELECT count(*) FROM mcp_access_audit"))
            Assert.Equal("42501", (await Assert.ThrowsAsync<PostgresException>(() => read.ExecuteScalarAsync())).SqlState);
        await using (var forbidden = db.App.CreateCommand("SELECT public.tao_purge_expired_mcp_audit(10)"))
            Assert.Equal("42501", (await Assert.ThrowsAsync<PostgresException>(() => forbidden.ExecuteScalarAsync())).SqlState);
    }

    [Fact]
    public async Task TheRetentionSweepOfTheApiRemovesExpiredLinesOnItsOwn()
    {
        await using var db = await DatabasesAsync();
        var audit = new PostgresMcpAccessAudit(db.App, new McpAccessAuditOptions());
        var tenant = Tenant("mcp-audit-sweep");
        await audit.RecordAsync(tenant, "alice", "get_today", "c", 1, McpAccessOutcome.Ok, default);
        await audit.RecordAsync(tenant, "bob", "get_today", "c", 1, McpAccessOutcome.Ok, default);
        await using (var age = db.Admin.CreateCommand(
            "UPDATE mcp_access_audit SET expires_at = now() - interval '1 second' WHERE tenant_id = @tenant AND owner_sub = 'alice'"))
        {
            age.Parameters.AddWithValue("tenant", tenant);
            Assert.Equal(1, await age.ExecuteNonQueryAsync());
        }

        using var sweep = new RetentionSweepService(db.Worker, NullLogger<RetentionSweepService>.Instance);
        await sweep.StartAsync(default);
        try
        {
            var deadline = DateTimeOffset.UtcNow.AddSeconds(15);
            while (await CountAsync(db.Admin, tenant, "alice") > 0 && DateTimeOffset.UtcNow < deadline)
                await Task.Delay(50);
        }
        finally { await sweep.StopAsync(default); }

        Assert.Equal(0, await CountAsync(db.Admin, tenant, "alice"));
        Assert.Equal(1, await CountAsync(db.Admin, tenant, "bob"));
    }

    private static async Task<PostgresActorScope> ActorScopeAsync(NpgsqlDataSource db, string tenant, string owner) =>
        await PostgresActorScope.OpenAsync(db, tenant, owner, default);
}
