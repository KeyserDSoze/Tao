using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Npgsql;
using Tao.Application;
using Tao.Application.Agents;
using Tao.Domain;
using Tao.Domain.Agents;
using Tao.Infrastructure;
using Xunit;

namespace Tao.Integration.Tests;

/// <summary>
/// The persistent roster on real PostgreSQL with the restricted FORCE-RLS API role and the narrow worker role: sealing at
/// rest, actor isolation, the cap, claims and freshness, export, erasure, revocation and retention. All texts are synthetic.
/// </summary>
public sealed class AgentRosterPersistenceTests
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
        var app = NpgsqlDataSource.Create(new NpgsqlConnectionStringBuilder(appCs!) { MaxPoolSize = 20 }.ConnectionString);
        await PostgresRuntimeGuard.VerifyAsync(app);
        var worker = NpgsqlDataSource.Create(workerCs!);
        await PostgresRetentionRepository.VerifyWorkerRoleAsync(worker);
        return new Databases(admin, app, worker);
    }

    private static string Tenant() => "roster-" + Guid.NewGuid().ToString("N");

    private static Task GrantAsync(Databases db, string tenant, string owner, string purpose = ConsentGrant.AssistantRoster,
        string source = "assistant")
    {
        var now = DateTimeOffset.UtcNow;
        return new PostgresConsentRepository(db.App).GrantAsync(
            ConsentGrant.Issue(tenant, owner, source, purpose, "roster-v1", now, now.AddDays(30)), default);
    }

    private static RosterRules.Subject Card(string id, WorkItemKind kind = WorkItemKind.Task) =>
        RosterRules.ValidateSubject(WorkItemKey.Format(ConnectorProviders.Microsoft,
            Guid.Parse("11111111-2222-3333-4444-555555555555"), kind, id));

    private static string SeedOf(int n) => n.ToString("x16");

    private static async Task<long> CountAsync(Databases db, string table, string tenant, string? owner = null)
    {
        await using var count = db.Admin.CreateCommand(
            $"SELECT count(*) FROM {table} WHERE tenant_id = @tenant AND (@owner::text IS NULL OR owner_sub = @owner)");
        count.Parameters.AddWithValue("tenant", tenant);
        count.Parameters.AddWithValue("owner", (object?)owner ?? DBNull.Value);
        return (long)(await count.ExecuteScalarAsync())!;
    }

    private static async Task ExecuteAsync(Databases db, string sql, params (string Name, object Value)[] parameters)
    {
        await using var command = db.Admin.CreateCommand(sql);
        foreach (var (name, value) in parameters) command.Parameters.AddWithValue(name, value);
        await command.ExecuteNonQueryAsync();
    }

    [Fact]
    public async Task TheKeyOfTheCardAndTheLineAreSealedAtRestAndEveryEnvelopeIsBoundToItsRowOwnerTenantAndPurpose()
    {
        await using var db = await DatabasesAsync();
        var crypto = TestEnvelopeCrypto.Create();
        var store = new PostgresAgentRosterStore(db.App, crypto);
        var tenant = Tenant();
        await GrantAsync(db, tenant, "alice");

        var card = Card("contratto-zanzibar", WorkItemKind.Mail);
        var (agent, created) = await store.CreateAsync(tenant, "alice", SeedOf(0xabc), card, default);
        Assert.True(created);
        Assert.Equal((SeedOf(0xabc), WorkItemKind.Mail, card.Key), (agent.Seed, agent.Kind, agent.Key));
        var claim = await store.ClaimLineAsync(tenant, "alice", agent.Id, default);
        Assert.Equal(LineClaimOutcome.Claimed, claim.Outcome);
        await store.SaveLineAsync(tenant, "alice", agent.Id, "Il contratto Bellomo scade venerdì", default);

        // On disk there is no clear text, in any column of either table; the seed and the kind are the only clear columns.
        await using (var raw = db.Admin.CreateCommand("""
            SELECT (SELECT string_agg(a::text, ' ') FROM agents a WHERE a.tenant_id = @tenant),
                   (SELECT string_agg(l::text, ' ') FROM agent_lines l WHERE l.tenant_id = @tenant),
                   (SELECT sealed_subject FROM agents WHERE id = @agent),
                   (SELECT sealed_text FROM agent_lines WHERE agent_id = @agent)
            """))
        {
            raw.Parameters.AddWithValue("tenant", tenant);
            raw.Parameters.AddWithValue("agent", agent.Id);
            await using var reader = await raw.ExecuteReaderAsync();
            Assert.True(await reader.ReadAsync());
            var rows = (string)reader.GetValue(0) + (string)reader.GetValue(1);
            foreach (var secret in new[] { "zanzibar", "Bellomo", "contratto", "scade", "11111111222233334444555555555555" })
                Assert.DoesNotContain(secret, rows, StringComparison.OrdinalIgnoreCase);
            Assert.False(reader.GetFieldValue<byte[]>(2).AsSpan().IndexOf("zanzibar"u8) >= 0);
            Assert.False(reader.GetFieldValue<byte[]>(3).AsSpan().IndexOf("Bellomo"u8) >= 0);
        }

        byte[] Envelope(string table, string column, string idColumn)
        {
            using var read = db.Admin.CreateCommand($"SELECT {column} FROM {table} WHERE {idColumn} = @id");
            read.Parameters.AddWithValue("id", agent.Id);
            return (byte[])read.ExecuteScalar()!;
        }

        var sealedSubject = Envelope("agents", "sealed_subject", "id");
        var sealedLine = Envelope("agent_lines", "sealed_text", "agent_id");
        var goodSubject = new EncryptionScope(tenant, "alice", "agent.subject", agent.Id.ToString("D"));
        var goodLine = new EncryptionScope(tenant, "alice", "agent.line", agent.Id.ToString("D"));
        Assert.Equal(card.Key, Encoding.UTF8.GetString(crypto.Open(sealedSubject, goodSubject)));
        Assert.Equal("Il contratto Bellomo scade venerdì", Encoding.UTF8.GetString(crypto.Open(sealedLine, goodLine)));
        foreach (var wrong in new[]
        {
            goodSubject with { OwnerSubject = "bob" },
            goodSubject with { TenantId = tenant + "-other" },
            goodSubject with { Purpose = "agent.line" },
            goodSubject with { Purpose = "conversation.title" },
            goodSubject with { RecordId = Guid.NewGuid().ToString("D") }
        })
            Assert.ThrowsAny<CryptographicException>(() => crypto.Open(sealedSubject, wrong));
        // The subject is not a line and a line is not a subject.
        Assert.ThrowsAny<CryptographicException>(() => crypto.Open(sealedLine, goodSubject));
        Assert.ThrowsAny<CryptographicException>(() => crypto.Open(sealedSubject, goodLine));
    }

    [Fact]
    public async Task AnotherUserOrTenantCannotSeeWriteClaimOrDeleteMyAgentEvenWithItsId()
    {
        await using var db = await DatabasesAsync();
        var store = new PostgresAgentRosterStore(db.App, TestEnvelopeCrypto.Create());
        var tenant = Tenant();
        var otherTenant = tenant + "-other";
        foreach (var (t, o) in new[] { (tenant, "alice"), (tenant, "bob"), (otherTenant, "alice") }) await GrantAsync(db, t, o);

        var (mine, _) = await store.CreateAsync(tenant, "alice", SeedOf(1), Card("mia"), default);
        await store.ClaimLineAsync(tenant, "alice", mine.Id, default);
        await store.SaveLineAsync(tenant, "alice", mine.Id, "riga di alice", default);
        var (bobs, _) = await store.CreateAsync(tenant, "bob", SeedOf(2), Card("sua"), default);
        // An agent of alice's that has no line yet: a line pointing at it must be stopped by the foreign key, not by the primary key.
        var (bare, _) = await store.CreateAsync(tenant, "alice", SeedOf(5), Card("senza-riga"), default);

        foreach (var (stranger, strangerTenant) in new[] { ("bob", tenant), ("alice", otherTenant) })
        {
            Assert.DoesNotContain(mine.Id, (await store.ListAsync(strangerTenant, stranger, default)).Select(a => a.Id));
            Assert.Equal(LineClaimOutcome.NotFound, (await store.ClaimLineAsync(strangerTenant, stranger, mine.Id, default)).Outcome);
            Assert.Null(await store.SaveLineAsync(strangerTenant, stranger, mine.Id, "intruso", default));
            Assert.False(await store.DeleteAsync(strangerTenant, stranger, mine.Id, default));
        }
        Assert.Equal(0, await store.DeleteAllAsync(otherTenant, "alice", default));
        // Another user's card is just another card: the same key is a different agent for bob.
        var (bobsSame, bobsCreated) = await store.CreateAsync(tenant, "bob", SeedOf(3), Card("mia"), default);
        Assert.True(bobsCreated);
        Assert.NotEqual(mine.Id, bobsSame.Id);

        var kept = (await store.ListAsync(tenant, "alice", default)).Single(a => a.Id == mine.Id);
        Assert.Equal(("riga di alice", mine.Id), (kept.Line!.Text, kept.Id));
        Assert.Equal([bobs.Id, bobsSame.Id], (await store.ListAsync(tenant, "bob", default)).Select(a => a.Id));
        Assert.Equal(2, await store.DeleteAllAsync(tenant, "bob", default));
        Assert.Equal(2, (await store.ListAsync(tenant, "alice", default)).Count);

        // The database refuses it as well, below the application: through the API role, scoped to bob, with the real tables.
        await using (var actor = await PostgresActorScope.OpenAsync(db.App, tenant, "bob", default))
        {
            await using var visible = new NpgsqlCommand("SELECT count(*) FROM agents WHERE id = @id", actor.Connection, actor.Transaction);
            visible.Parameters.AddWithValue("id", mine.Id);
            Assert.Equal(0L, await visible.ExecuteScalarAsync());
            await using var update = new NpgsqlCommand("UPDATE agents SET seed = '0000000000000000' WHERE id = @id", actor.Connection, actor.Transaction);
            update.Parameters.AddWithValue("id", mine.Id);
            Assert.Equal(0, await update.ExecuteNonQueryAsync());
            await using var delete = new NpgsqlCommand("DELETE FROM agent_lines WHERE agent_id = @id", actor.Connection, actor.Transaction);
            delete.Parameters.AddWithValue("id", mine.Id);
            Assert.Equal(0, await delete.ExecuteNonQueryAsync());
        }

        const string InsertLine = """
            INSERT INTO agent_lines (agent_id, tenant_id, owner_sub, sealed_text) VALUES (@agent, @tenant, @owner, '\x00')
            """;
        async Task<string> TryInsertAsync(string actorTenant, string actorOwner, Guid agent, string rowTenant, string rowOwner)
        {
            await using var actor = await PostgresActorScope.OpenAsync(db.App, actorTenant, actorOwner, default);
            await using var insert = new NpgsqlCommand(InsertLine, actor.Connection, actor.Transaction);
            insert.Parameters.AddWithValue("agent", agent);
            insert.Parameters.AddWithValue("tenant", rowTenant);
            insert.Parameters.AddWithValue("owner", rowOwner);
            var error = await Assert.ThrowsAsync<PostgresException>(() => insert.ExecuteNonQueryAsync());
            return error.SqlState!;
        }

        // A row stamped with someone else's tenant or owner fails the policy; one stamped with one's own identity that points
        // at someone else's agent fails the composite foreign key (which ignores row security).
        Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, await TryInsertAsync(tenant, "bob", bare.Id, tenant, "alice"));
        Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, await TryInsertAsync(tenant, "bob", bare.Id, otherTenant, "bob"));
        Assert.Equal(PostgresErrorCodes.ForeignKeyViolation, await TryInsertAsync(tenant, "bob", bare.Id, tenant, "bob"));
        Assert.Equal(0L, await CountAsync(db, "agent_lines", tenant, "bob"));
        Assert.Equal("riga di alice", (await store.ListAsync(tenant, "alice", default)).Single(a => a.Id == mine.Id).Line!.Text);
    }

    [Fact]
    public async Task WritesNeedTheRosterConsentForThisUserAndTheRuntimeRoleCannotEvenReadWithoutAScope()
    {
        await using var db = await DatabasesAsync();
        var store = new PostgresAgentRosterStore(db.App, TestEnvelopeCrypto.Create());
        var tenant = Tenant();

        await Assert.ThrowsAsync<ConsentRequiredException>(() => store.CreateAsync(tenant, "alice", SeedOf(1), Card("a"), default));
        // None of the other consents, the same purpose under another source, or another user's grant authorizes it.
        await GrantAsync(db, tenant, "alice", ConsentGrant.AssistantAgents);
        await GrantAsync(db, tenant, "alice", ConsentGrant.AssistantConversations);
        await GrantAsync(db, tenant, "alice", ConsentGrant.AssistantBriefing);
        await GrantAsync(db, tenant, "alice", ConsentGrant.AssistantRoster, "manual");
        await GrantAsync(db, tenant, "bob");
        await Assert.ThrowsAsync<ConsentRequiredException>(() => store.CreateAsync(tenant, "alice", SeedOf(1), Card("a"), default));
        Assert.Equal(0, await CountAsync(db, "agents", tenant, "alice"));

        await GrantAsync(db, tenant, "alice");
        var (agent, _) = await store.CreateAsync(tenant, "alice", SeedOf(1), Card("a"), default);
        Assert.Equal(LineClaimOutcome.Claimed, (await store.ClaimLineAsync(tenant, "alice", agent.Id, default)).Outcome);
        Assert.NotNull(await store.SaveLineAsync(tenant, "alice", agent.Id, "ok", default));
        // Carol has no consent of her own: alice's grant is not hers.
        await Assert.ThrowsAsync<ConsentRequiredException>(() => store.ClaimLineAsync(tenant, "carol", agent.Id, default));
        await Assert.ThrowsAsync<ConsentRequiredException>(() => store.SaveLineAsync(tenant, "carol", agent.Id, "no", default));

        // Without a scope the API role sees nothing at all (FORCE RLS), and the retention role has no table access.
        await using (var bare = db.App.CreateCommand("SELECT count(*) FROM agents"))
            Assert.Equal(0L, await bare.ExecuteScalarAsync());
        await using (var direct = db.Worker.CreateCommand("SELECT count(*) FROM agents"))
            Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, (await Assert.ThrowsAsync<PostgresException>(() => direct.ExecuteNonQueryAsync())).SqlState);
        await using (var direct = db.Worker.CreateCommand("DELETE FROM agent_lines"))
            Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, (await Assert.ThrowsAsync<PostgresException>(() => direct.ExecuteNonQueryAsync())).SqlState);
    }

    [Fact]
    public async Task AnActorKeepsAtMostFiveAgentsEvenWhenTheyAreCreatedAtOnceAndTheSameCardGivesTheSameAgent()
    {
        await using var db = await DatabasesAsync();
        var store = new PostgresAgentRosterStore(db.App, TestEnvelopeCrypto.Create());
        var tenant = Tenant();
        await GrantAsync(db, tenant, "alice");

        var attempts = await Task.WhenAll(Enumerable.Range(1, 12).Select(async n =>
        {
            try { return (await store.CreateAsync(tenant, "alice", SeedOf(n), Card("c" + n), default)).Created; }
            catch (AgentLimitException) { return false; }
        }));
        Assert.Equal(RosterRules.MaxAgents, attempts.Count(created => created));
        Assert.Equal(5L, await CountAsync(db, "agents", tenant, "alice"));

        // The same card, even in a race, is one agent: the seed of the later request is ignored.
        var list = await store.ListAsync(tenant, "alice", default);
        var one = list[0];
        var sameCard = RosterRules.ValidateSubject(one.Key);
        var again = await Task.WhenAll(Enumerable.Range(0, 4).Select(i => store.CreateAsync(tenant, "alice", SeedOf(900 + i), sameCard, default)));
        Assert.All(again, a => Assert.Equal((false, one.Id, one.Seed), (a.Created, a.Agent.Id, a.Agent.Seed)));
        Assert.Equal(5L, await CountAsync(db, "agents", tenant, "alice"));

        // Dismissing one frees a place; another actor's cap is its own.
        Assert.True(await store.DeleteAsync(tenant, "alice", one.Id, default));
        Assert.True((await store.CreateAsync(tenant, "alice", SeedOf(500), Card("nuova"), default)).Created);
        await GrantAsync(db, tenant, "bob");
        Assert.True((await store.CreateAsync(tenant, "bob", SeedOf(501), Card("c1"), default)).Created);
    }

    [Fact]
    public async Task OneRequestAtATimeWritesTheLineAndOnlyOneLineADayIsWritten()
    {
        await using var db = await DatabasesAsync();
        var store = new PostgresAgentRosterStore(db.App, TestEnvelopeCrypto.Create());
        var tenant = Tenant();
        await GrantAsync(db, tenant, "alice");
        var (agent, _) = await store.CreateAsync(tenant, "alice", SeedOf(1), Card("a"), default);

        // Many requests at once: exactly one gets the claim, the others find it busy and do not write.
        var claims = await Task.WhenAll(Enumerable.Range(0, 10).Select(_ => store.ClaimLineAsync(tenant, "alice", agent.Id, default)));
        Assert.Equal(1, claims.Count(c => c.Outcome == LineClaimOutcome.Claimed));
        Assert.Equal(9, claims.Count(c => c.Outcome == LineClaimOutcome.Busy));

        // The claim is released by a failed request, and then another can take it.
        await store.ReleaseLineClaimAsync(tenant, "alice", agent.Id, default);
        Assert.Equal(LineClaimOutcome.Claimed, (await store.ClaimLineAsync(tenant, "alice", agent.Id, default)).Outcome);

        // A claim that nobody released expires by itself after a couple of minutes.
        await ExecuteAsync(db, "UPDATE agents SET line_claimed_at = now() - interval '3 minutes' WHERE id = @id", ("id", agent.Id));
        Assert.Equal(LineClaimOutcome.Claimed, (await store.ClaimLineAsync(tenant, "alice", agent.Id, default)).Outcome);

        var saved = (await store.SaveLineAsync(tenant, "alice", agent.Id, "prima riga", default))!;
        Assert.Equal("prima riga", saved.Line!.Text);
        // Written today: fresh, no second claim, the claim itself is gone.
        var fresh = await store.ClaimLineAsync(tenant, "alice", agent.Id, default);
        Assert.Equal((LineClaimOutcome.Fresh, "prima riga"), (fresh.Outcome, fresh.Agent!.Line!.Text));
        await using (var claimed = db.Admin.CreateCommand("SELECT line_claimed_at FROM agents WHERE id = @id"))
        {
            claimed.Parameters.AddWithValue("id", agent.Id);
            Assert.Equal(DBNull.Value, await claimed.ExecuteScalarAsync());
        }

        // Yesterday's line is stale for freshness but alive for display, and a new claim replaces it (one row per agent).
        await ExecuteAsync(db, "UPDATE agent_lines SET created_at = (date_trunc('day', now() AT TIME ZONE 'UTC') - interval '1 minute') AT TIME ZONE 'UTC' WHERE agent_id = @id", ("id", agent.Id));
        Assert.Equal("prima riga", Assert.Single(await store.ListAsync(tenant, "alice", default)).Line!.Text);
        Assert.Equal(LineClaimOutcome.Claimed, (await store.ClaimLineAsync(tenant, "alice", agent.Id, default)).Outcome);
        var next = (await store.SaveLineAsync(tenant, "alice", agent.Id, "seconda riga", default))!;
        Assert.Equal("seconda riga", next.Line!.Text);
        Assert.True(next.UpdatedAt >= saved.UpdatedAt);
        Assert.Equal(1L, await CountAsync(db, "agent_lines", tenant, "alice"));

        // Nothing to write on an agent that is not there: no claim, no save.
        Assert.Equal(LineClaimOutcome.NotFound, (await store.ClaimLineAsync(tenant, "alice", Guid.NewGuid(), default)).Outcome);
        Assert.Null(await store.SaveLineAsync(tenant, "alice", Guid.NewGuid(), "x", default));
    }

    [Fact]
    public async Task ALineOlderThanThirtyDaysAndAnAgentIdleForNinetyDoNotExistForTheUserBeforeThePurgeToo()
    {
        await using var db = await DatabasesAsync();
        var store = new PostgresAgentRosterStore(db.App, TestEnvelopeCrypto.Create());
        var tenant = Tenant();
        await GrantAsync(db, tenant, "alice");
        var (old, _) = await store.CreateAsync(tenant, "alice", SeedOf(1), Card("vecchio"), default);
        var (quiet, _) = await store.CreateAsync(tenant, "alice", SeedOf(2), Card("quieto"), default);
        var (young, _) = await store.CreateAsync(tenant, "alice", SeedOf(3), Card("giovane"), default);
        foreach (var agent in new[] { old, quiet, young })
        {
            await store.ClaimLineAsync(tenant, "alice", agent.Id, default);
            await store.SaveLineAsync(tenant, "alice", agent.Id, "riga di " + agent.Seed, default);
        }
        await ExecuteAsync(db, "UPDATE agent_lines SET created_at = now() - interval '31 days' WHERE agent_id = @id", ("id", quiet.Id));
        await ExecuteAsync(db, "UPDATE agents SET updated_at = now() - interval '91 days' WHERE id = @id", ("id", old.Id));
        await ExecuteAsync(db, "UPDATE agent_lines SET created_at = now() - interval '29 days' WHERE agent_id = @id", ("id", young.Id));

        var list = await store.ListAsync(tenant, "alice", default);
        Assert.Equal([quiet.Id, young.Id], list.Select(a => a.Id));
        Assert.Null(list[0].Line);
        Assert.Equal("riga di " + young.Seed, list[1].Line!.Text);
        Assert.Equal(LineClaimOutcome.NotFound, (await store.ClaimLineAsync(tenant, "alice", old.Id, default)).Outcome);
        Assert.Null(await store.SaveLineAsync(tenant, "alice", old.Id, "tardi", default));
        // An expired agent does not count against the cap of five: two live ones and three new ones make five, a sixth is refused.
        for (var n = 0; n < 3; n++) await store.CreateAsync(tenant, "alice", SeedOf(10 + n), Card("extra" + n), default);
        await Assert.ThrowsAsync<AgentLimitException>(() => store.CreateAsync(tenant, "alice", SeedOf(20), Card("di-troppo"), default));
        Assert.Equal(6L, await CountAsync(db, "agents", tenant, "alice"));
        Assert.Equal(5, (await store.ListAsync(tenant, "alice", default)).Count);
    }

    [Fact]
    public async Task ExportListsTheAgentsAndTheirLinesDecryptedAndErasureRemovesThemAndCountsThem()
    {
        await using var db = await DatabasesAsync();
        var crypto = TestEnvelopeCrypto.Create();
        var store = new PostgresAgentRosterStore(db.App, crypto);
        var data = new PostgresPersonalDataService(db.App, crypto);
        var tenant = Tenant();
        var otherTenant = tenant + "-other";
        foreach (var (t, o) in new[] { (tenant, "alice"), (tenant, "bob"), (otherTenant, "alice") }) await GrantAsync(db, t, o);

        var first = Card("prima", WorkItemKind.Event);
        var second = Card("seconda", WorkItemKind.Task);
        var (one, _) = await store.CreateAsync(tenant, "alice", SeedOf(1), first, default);
        var (two, _) = await store.CreateAsync(tenant, "alice", SeedOf(2), second, default);
        await store.ClaimLineAsync(tenant, "alice", one.Id, default);
        await store.SaveLineAsync(tenant, "alice", one.Id, "Una riga per Alice", default);
        var (bobs, _) = await store.CreateAsync(tenant, "bob", SeedOf(3), Card("di-bob"), default);
        await store.ClaimLineAsync(tenant, "bob", bobs.Id, default);
        await store.SaveLineAsync(tenant, "bob", bobs.Id, "segreto di bob", default);
        var (elsewhere, _) = await store.CreateAsync(otherTenant, "alice", SeedOf(4), Card("altrove"), default);
        await store.ClaimLineAsync(otherTenant, "alice", elsewhere.Id, default);
        await store.SaveLineAsync(otherTenant, "alice", elsewhere.Id, "segreto altrove", default);

        async Task<JsonDocument> ExportAsync(string t, string subject)
        {
            await using var output = new MemoryStream();
            await data.WriteExportAsync(t, subject, output, default);
            return JsonDocument.Parse(output.ToArray());
        }

        using (var export = await ExportAsync(tenant, "alice"))
        {
            var agents = export.RootElement.GetProperty("agents").EnumerateArray().ToArray();
            Assert.Equal([one.Id, two.Id], agents.Select(a => a.GetProperty("id").GetGuid()));
            Assert.Equal([SeedOf(1), SeedOf(2)], agents.Select(a => a.GetProperty("seed").GetString()));
            Assert.Equal(["event", "task"], agents.Select(a => a.GetProperty("kind").GetString()));
            Assert.Equal([first.Key, second.Key], agents.Select(a => a.GetProperty("key").GetString()));
            var lines = export.RootElement.GetProperty("agentLines").EnumerateArray().ToArray();
            var line = Assert.Single(lines);
            Assert.Equal((one.Id, "Una riga per Alice"), (line.GetProperty("agentId").GetGuid(), line.GetProperty("text").GetString()));
            // Nothing of the other user or the other tenant, and no envelope.
            var text = export.RootElement.GetRawText();
            Assert.DoesNotContain("segreto", text);
            Assert.DoesNotContain("sealed_", text, StringComparison.OrdinalIgnoreCase);
        }
        using (var theirs = await ExportAsync(otherTenant, "alice"))
            Assert.Equal(["segreto altrove"], theirs.RootElement.GetProperty("agentLines").EnumerateArray().Select(l => l.GetProperty("text").GetString()));
        using (var empty = await ExportAsync(tenant, "carol"))
        {
            Assert.Equal(0, empty.RootElement.GetProperty("agents").GetArrayLength());
            Assert.Equal(0, empty.RootElement.GetProperty("agentLines").GetArrayLength());
        }

        // Erasure removes every agent and line of the actor, counts the agents, and touches nobody else.
        var erased = await data.EraseAsync(tenant, "alice", default);
        Assert.Equal(2, erased.DeletedAgents);
        Assert.Equal((0L, 0L), (await CountAsync(db, "agents", tenant, "alice"), await CountAsync(db, "agent_lines", tenant, "alice")));
        Assert.Equal((1L, 1L), (await CountAsync(db, "agents", tenant, "bob"), await CountAsync(db, "agent_lines", tenant, "bob")));
        Assert.Equal((1L, 1L), (await CountAsync(db, "agents", otherTenant), await CountAsync(db, "agent_lines", otherTenant)));
        Assert.Equal(0, (await data.EraseAsync(tenant, "alice", default)).DeletedAgents);
    }

    [Fact]
    public async Task RetentionPurgesOldLinesAndIdleAgentsAndOnlyThem()
    {
        await using var db = await DatabasesAsync();
        var store = new PostgresAgentRosterStore(db.App, TestEnvelopeCrypto.Create());
        var retention = new PostgresRetentionRepository(db.Worker);
        var tenant = Tenant();
        var otherTenant = tenant + "-other";
        await GrantAsync(db, tenant, "alice");
        await GrantAsync(db, otherTenant, "carol");
        while (await retention.PurgeStaleAgentsBatchAsync(500, RosterRules.IdleRetentionDays, RosterRules.LineRetentionDays, default) > 0) { }

        async Task<Guid> AgentAsync(string t, string owner, string card)
        {
            var (agent, _) = await store.CreateAsync(t, owner, SeedOf(Math.Abs(card.GetHashCode())), Card(card), default);
            await store.ClaimLineAsync(t, owner, agent.Id, default);
            await store.SaveLineAsync(t, owner, agent.Id, "riga " + card, default);
            return agent.Id;
        }

        var idle = await AgentAsync(tenant, "alice", "inattivo");
        var oldLine = await AgentAsync(tenant, "alice", "rigavecchia");
        var recent = await AgentAsync(tenant, "alice", "recente");
        var foreign = await AgentAsync(otherTenant, "carol", "altrui");
        await ExecuteAsync(db, "UPDATE agents SET updated_at = now() - interval '91 days' WHERE id = @id", ("id", idle));
        await ExecuteAsync(db, "UPDATE agent_lines SET created_at = now() - interval '31 days' WHERE agent_id = @id", ("id", oldLine));
        await ExecuteAsync(db, "UPDATE agent_lines SET created_at = now() - interval '29 days' WHERE agent_id = @id", ("id", recent));
        await ExecuteAsync(db, "UPDATE agents SET updated_at = now() - interval '400 days' WHERE id = @id", ("id", foreign));
        await ExecuteAsync(db, "UPDATE agent_lines SET created_at = now() - interval '400 days' WHERE agent_id = @id", ("id", foreign));
        Assert.Equal((3L, 3L), (await CountAsync(db, "agents", tenant, "alice"), await CountAsync(db, "agent_lines", tenant, "alice")));
        Assert.Equal((1L, 1L), (await CountAsync(db, "agents", otherTenant), await CountAsync(db, "agent_lines", otherTenant)));

        // The retention role reaches the rows only through the function.
        var purged = await retention.PurgeStaleAgentsBatchAsync(500, 90, 30, default);
        Assert.True(purged >= 4);   // the idle agent and its line, the old line, the other tenant's agent and line
        Assert.Equal((2L, 1L), (await CountAsync(db, "agents", tenant, "alice"), await CountAsync(db, "agent_lines", tenant, "alice")));
        Assert.Equal((0L, 0L), (await CountAsync(db, "agents", otherTenant), await CountAsync(db, "agent_lines", otherTenant)));
        var left = await store.ListAsync(tenant, "alice", default);
        Assert.Equal(new[] { oldLine, recent }.Order(), left.Select(a => a.Id).Order());
        Assert.Null(left.Single(a => a.Id == oldLine).Line);
        Assert.Equal("riga recente", left.Single(a => a.Id == recent).Line!.Text);
        Assert.Equal(0, await retention.PurgeStaleAgentsBatchAsync(500, 90, 30, default));

        // The windows are arguments: longer ones keep what is left, shorter ones take the 29-day line and the quiet agents.
        Assert.Equal(0, await retention.PurgeStaleAgentsBatchAsync(500, 365, 365, default));
        Assert.Equal(2L, await CountAsync(db, "agents", tenant, "alice"));
        await ExecuteAsync(db, "UPDATE agents SET updated_at = now() - interval '10 days' WHERE tenant_id = @tenant", ("tenant", tenant));
        Assert.True(await retention.PurgeStaleAgentsBatchAsync(500, 5, 20, default) >= 2);
        Assert.Equal((0L, 0L), (await CountAsync(db, "agents", tenant), await CountAsync(db, "agent_lines", tenant)));
    }

    [Fact]
    public async Task ThePurgeRefusesNonsenseAndRespectsTheBatchSize()
    {
        await using var db = await DatabasesAsync();
        var retention = new PostgresRetentionRepository(db.Worker);
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() => retention.PurgeStaleAgentsBatchAsync(0, 90, 30, default));
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() => retention.PurgeStaleAgentsBatchAsync(501, 90, 30, default));
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() => retention.PurgeStaleAgentsBatchAsync(10, 0, 30, default));
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() => retention.PurgeStaleAgentsBatchAsync(10, 90, 3651, default));
        // The function itself refuses what the repository would not have sent.
        await using var raw = db.Worker.CreateCommand("SELECT public.tao_purge_stale_agents(10, 0, 30)");
        Assert.Equal("22023", (await Assert.ThrowsAsync<PostgresException>(() => raw.ExecuteScalarAsync())).SqlState);
        while (await retention.PurgeStaleAgentsBatchAsync(500, 90, 30, default) > 0) { }

        var store = new PostgresAgentRosterStore(db.App, TestEnvelopeCrypto.Create());
        var tenant = Tenant();
        await GrantAsync(db, tenant, "alice");
        for (var n = 0; n < 5; n++) await store.CreateAsync(tenant, "alice", SeedOf(n), Card("c" + n), default);
        await ExecuteAsync(db, "UPDATE agents SET updated_at = now() - interval '200 days' WHERE tenant_id = @tenant", ("tenant", tenant));
        Assert.Equal(2, await retention.PurgeStaleAgentsBatchAsync(2, 90, 30, default));
        Assert.Equal(3L, await CountAsync(db, "agents", tenant));
        while (await retention.PurgeStaleAgentsBatchAsync(500, 90, 30, default) > 0) { }
        Assert.Equal(0L, await CountAsync(db, "agents", tenant));
    }

    [Fact]
    public async Task RevokingTheConsentDeletesEveryAgentAndLineInTheSameStepAndNothingElse()
    {
        await using var db = await DatabasesAsync();
        var store = new PostgresAgentRosterStore(db.App, TestEnvelopeCrypto.Create());
        var conversations = new PostgresConversationStore(db.App, TestEnvelopeCrypto.Create());
        var consents = new PostgresConsentRepository(db.App);
        var tenant = Tenant();
        var now = DateTimeOffset.UtcNow;

        async Task<Guid> GrantedAsync(string owner, string purpose = ConsentGrant.AssistantRoster, string source = "assistant")
        {
            var grant = ConsentGrant.Issue(tenant, owner, source, purpose, "roster-v1", now, now.AddDays(30));
            await consents.GrantAsync(grant, default);
            return grant.Id;
        }

        async Task FillAsync(string owner)
        {
            for (var c = 0; c < 3; c++)
            {
                var (agent, _) = await store.CreateAsync(tenant, owner, SeedOf(c + 1), Card(owner + c), default);
                await store.ClaimLineAsync(tenant, owner, agent.Id, default);
                await store.SaveLineAsync(tenant, owner, agent.Id, "riga", default);
            }
        }

        var aliceGrant = await GrantedAsync("alice");
        await GrantedAsync("bob");
        var conversationsGrant = await GrantedAsync("alice", ConsentGrant.AssistantConversations);
        var agentsGrant = await GrantedAsync("alice", ConsentGrant.AssistantAgents);
        var otherSourceGrant = await GrantedAsync("alice", ConsentGrant.AssistantRoster, "manual");
        await FillAsync("alice");
        await FillAsync("bob");
        await conversations.CreateAsync(tenant, "alice", "una conversazione", default);

        // Other consents, and the same purpose under a source nothing reads, are not this consent: nothing is deleted.
        foreach (var unrelated in new[] { agentsGrant, otherSourceGrant })
            Assert.True(await consents.RevokeAsync(tenant, "alice", unrelated, DateTimeOffset.UtcNow, default));
        Assert.Equal((3L, 3L), (await CountAsync(db, "agents", tenant, "alice"), await CountAsync(db, "agent_lines", tenant, "alice")));

        // A renewal supersedes the old grant: it is not a revocation, the agents stay.
        await GrantedAsync("alice");
        Assert.Equal(3L, await CountAsync(db, "agents", tenant, "alice"));

        // Revoking the conversations consent deletes the conversations, not the agents (and the other way round).
        Assert.True(await consents.RevokeAsync(tenant, "alice", conversationsGrant, DateTimeOffset.UtcNow, default));
        Assert.Equal(0L, await CountAsync(db, "conversations", tenant, "alice"));
        Assert.Equal(3L, await CountAsync(db, "agents", tenant, "alice"));

        // Revoking the (superseded) handle withdraws the purpose: everything of alice goes, nothing of bob.
        Assert.True(await consents.RevokeAsync(tenant, "alice", aliceGrant, DateTimeOffset.UtcNow, default));
        Assert.Equal((0L, 0L), (await CountAsync(db, "agents", tenant, "alice"), await CountAsync(db, "agent_lines", tenant, "alice")));
        Assert.Equal((3L, 3L), (await CountAsync(db, "agents", tenant, "bob"), await CountAsync(db, "agent_lines", tenant, "bob")));
        await Assert.ThrowsAsync<ConsentRequiredException>(() => store.CreateAsync(tenant, "alice", SeedOf(9), Card("dopo"), default));

        // The grant after a revocation starts from nothing: no agent comes back.
        await GrantedAsync("alice");
        Assert.Empty(await store.ListAsync(tenant, "alice", default));
    }

    [Fact]
    public async Task AnAgentOrALineWrittenWhileTheConsentIsRevokedNeverSurvivesTheRevocation()
    {
        await using var db = await DatabasesAsync();
        var store = new PostgresAgentRosterStore(db.App, TestEnvelopeCrypto.Create());
        var consents = new PostgresConsentRepository(db.App);

        for (var round = 0; round < 12; round++)
        {
            var tenant = Tenant();
            var now = DateTimeOffset.UtcNow;
            var grant = ConsentGrant.Issue(tenant, "alice", "assistant", ConsentGrant.AssistantRoster, "v1", now, now.AddDays(1));
            await consents.GrantAsync(grant, default);
            var (agent, _) = await store.CreateAsync(tenant, "alice", SeedOf(1), Card("corsa"), default);

            // A line for the existing agent and brand new agents, all at the same time as the revocation.
            var writers = Enumerable.Range(0, 4).Select(async i =>
            {
                try
                {
                    await store.ClaimLineAsync(tenant, "alice", agent.Id, default);
                    await store.SaveLineAsync(tenant, "alice", agent.Id, "riga " + i, default);
                    await store.CreateAsync(tenant, "alice", SeedOf(10 + i), Card("nuovo" + i), default);
                }
                catch (ConsentRequiredException) { }
            }).ToArray();
            var revoke = consents.RevokeAsync(tenant, "alice", grant.Id, DateTimeOffset.UtcNow, default);
            await Task.WhenAll(writers.Append(revoke));

            // Whichever came first, the end state is the same: the consent is gone and so is everything it covered.
            Assert.Equal((0L, 0L), (await CountAsync(db, "agents", tenant), await CountAsync(db, "agent_lines", tenant)));
        }
    }

    [Fact]
    public async Task DismissingNeverNeedsTheConsentAndIsIdempotent()
    {
        await using var db = await DatabasesAsync();
        var store = new PostgresAgentRosterStore(db.App, TestEnvelopeCrypto.Create());
        var tenant = Tenant();
        await GrantAsync(db, tenant, "alice");
        var (one, _) = await store.CreateAsync(tenant, "alice", SeedOf(1), Card("uno"), default);
        var (two, _) = await store.CreateAsync(tenant, "alice", SeedOf(2), Card("due"), default);
        await store.ClaimLineAsync(tenant, "alice", one.Id, default);
        await store.SaveLineAsync(tenant, "alice", one.Id, "x", default);

        // The grant lapses (the user withdrew it elsewhere, or it expired): the data can still be deleted.
        await ExecuteAsync(db, "UPDATE consent_grants SET revoked_at = now() WHERE tenant_id = @tenant", ("tenant", tenant));
        Assert.True(await store.DeleteAsync(tenant, "alice", one.Id, default));
        Assert.False(await store.DeleteAsync(tenant, "alice", one.Id, default));
        Assert.Equal(0L, await CountAsync(db, "agent_lines", tenant, "alice"));
        Assert.Equal(1, await store.DeleteAllAsync(tenant, "alice", default));
        Assert.Equal(0, await store.DeleteAllAsync(tenant, "alice", default));
        Assert.Equal(0L, await CountAsync(db, "agents", tenant, "alice"));
        Assert.NotEqual(one.Id, two.Id);
    }

    [Fact]
    public async Task TheSeedAndTheKindAreCheckedByTheDatabaseAsWell()
    {
        await using var db = await DatabasesAsync();
        var tenant = Tenant();
        async Task<string> TryAsync(string seed, string kind)
        {
            await using var insert = db.Admin.CreateCommand("""
                INSERT INTO agents (id, tenant_id, owner_sub, seed, subject_kind, sealed_subject) VALUES (gen_random_uuid(), @tenant, 'alice', @seed, @kind, '\x00')
                """);
            insert.Parameters.AddWithValue("tenant", tenant);
            insert.Parameters.AddWithValue("seed", seed);
            insert.Parameters.AddWithValue("kind", kind);
            return (await Assert.ThrowsAsync<PostgresException>(() => insert.ExecuteNonQueryAsync())).SqlState!;
        }
        Assert.Equal(PostgresErrorCodes.CheckViolation, await TryAsync("ABCDEF0123456789", "task"));
        Assert.Equal(PostgresErrorCodes.CheckViolation, await TryAsync("0123456789abcde", "task"));
        Assert.Equal(PostgresErrorCodes.CheckViolation, await TryAsync("0123456789abcdef", "memo"));
    }

}
