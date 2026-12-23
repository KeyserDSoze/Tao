using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Npgsql;
using Tao.Application;
using Tao.Application.Conversations;
using Tao.Domain;
using Tao.Domain.Conversations;
using Tao.Infrastructure;
using Xunit;

namespace Tao.Integration.Tests;

/// <summary>
/// Persisted conversations on real PostgreSQL with the restricted FORCE-RLS API role and the narrow worker role:
/// sealing at rest, actor isolation, limits, atomic numbering, paging, export, erasure, revocation and retention.
/// All texts are synthetic.
/// </summary>
public sealed class ConversationPersistenceTests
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
        // The concurrent tests start dozens of operations at once; a small pool keeps them within the server's connection slots
        // (the surplus waits for a free connection, which is also how a busy API behaves).
        var app = NpgsqlDataSource.Create(new NpgsqlConnectionStringBuilder(appCs!) { MaxPoolSize = 20 }.ConnectionString);
        await PostgresRuntimeGuard.VerifyAsync(app);
        var worker = NpgsqlDataSource.Create(workerCs!);
        await PostgresRetentionRepository.VerifyWorkerRoleAsync(worker);
        return new Databases(admin, app, worker);
    }

    private static string Tenant() => "conv-" + Guid.NewGuid().ToString("N");

    private static Task GrantAsync(Databases db, string tenant, string owner, string purpose = ConsentGrant.AssistantConversations,
        string source = "assistant")
    {
        var now = DateTimeOffset.UtcNow;
        return new PostgresConsentRepository(db.App).GrantAsync(
            ConsentGrant.Issue(tenant, owner, source, purpose, "conversations-v1", now, now.AddDays(30)), default);
    }

    private static ConversationMessageDraft User(string text) => new(MessageRole.User, MessageProvenance.User, null, text);

    private static ConversationMessageDraft Reply(string text, MessageProvenance by = MessageProvenance.Ai, string? agent = null) =>
        new(MessageRole.Assistant, by, agent, text);

    private static async Task<long> CountAsync(Databases db, string table, string tenant, string? owner = null)
    {
        await using var count = db.Admin.CreateCommand(
            $"SELECT count(*) FROM {table} WHERE tenant_id = @tenant AND (@owner::text IS NULL OR owner_sub = @owner)");
        count.Parameters.AddWithValue("tenant", tenant);
        count.Parameters.AddWithValue("owner", (object?)owner ?? DBNull.Value);
        return (long)(await count.ExecuteScalarAsync())!;
    }

    private static async Task AgeAsync(Databases db, Guid conversation, int days)
    {
        await using var age = db.Admin.CreateCommand(
            "UPDATE conversations SET updated_at = now() - make_interval(days => @days) WHERE id = @id");
        age.Parameters.AddWithValue("days", days);
        age.Parameters.AddWithValue("id", conversation);
        Assert.Equal(1, await age.ExecuteNonQueryAsync());
    }

    [Fact]
    public async Task ConversationsAreSealedAtRestAndEveryEnvelopeIsBoundToItsRowOwnerTenantAndPurpose()
    {
        await using var db = await DatabasesAsync();
        var crypto = TestEnvelopeCrypto.Create();
        var store = new PostgresConversationStore(db.App, crypto);
        var tenant = Tenant();
        await GrantAsync(db, tenant, "alice");

        var conversation = await store.CreateAsync(tenant, "alice", "Piano riservato Zanzibar", default);
        var first = (await store.AddMessageAsync(tenant, "alice", conversation.Id, User("Devo licenziare Gianfranco Bellomo"), default))!;
        var second = (await store.AddMessageAsync(tenant, "alice", conversation.Id, Reply("Ne parliamo domattina, Gianfranco"), default))!;

        // On disk there is no clear text, in any column of either table.
        await using (var raw = db.Admin.CreateCommand("""
            SELECT (SELECT string_agg(c::text, ' ') FROM conversations c WHERE c.tenant_id = @tenant),
                   (SELECT string_agg(m::text, ' ') FROM conversation_messages m WHERE m.tenant_id = @tenant),
                   (SELECT sealed_title FROM conversations WHERE id = @conversation),
                   (SELECT sealed_text FROM conversation_messages WHERE id = @first)
            """))
        {
            raw.Parameters.AddWithValue("tenant", tenant);
            raw.Parameters.AddWithValue("conversation", conversation.Id);
            raw.Parameters.AddWithValue("first", first.Id);
            await using var reader = await raw.ExecuteReaderAsync();
            Assert.True(await reader.ReadAsync());
            var rows = (string)reader.GetValue(0) + (string)reader.GetValue(1);
            foreach (var secret in new[] { "Zanzibar", "licenziare", "Bellomo", "Gianfranco", "domattina", "Piano riservato" })
                Assert.DoesNotContain(secret, rows, StringComparison.OrdinalIgnoreCase);
            Assert.False(reader.GetFieldValue<byte[]>(2).AsSpan().IndexOf("Zanzibar"u8) >= 0);
            Assert.False(reader.GetFieldValue<byte[]>(3).AsSpan().IndexOf("Bellomo"u8) >= 0);
        }

        // The right scope opens the envelope; any other does not.
        byte[] Envelope(string table, string column, Guid id)
        {
            using var read = db.Admin.CreateCommand($"SELECT {column} FROM {table} WHERE id = @id");
            read.Parameters.AddWithValue("id", id);
            return (byte[])read.ExecuteScalar()!;
        }

        var sealedText = Envelope("conversation_messages", "sealed_text", first.Id);
        var sealedTitle = Envelope("conversations", "sealed_title", conversation.Id);
        var goodText = new EncryptionScope(tenant, "alice", "conversation.message", first.Id.ToString("D"));
        Assert.Equal("Devo licenziare Gianfranco Bellomo", Encoding.UTF8.GetString(crypto.Open(sealedText, goodText)));
        Assert.Equal("Piano riservato Zanzibar", Encoding.UTF8.GetString(crypto.Open(sealedTitle,
            new EncryptionScope(tenant, "alice", "conversation.title", conversation.Id.ToString("D")))));
        foreach (var wrong in new[]
        {
            goodText with { OwnerSubject = "bob" },
            goodText with { TenantId = tenant + "-other" },
            goodText with { Purpose = "conversation.title" },
            goodText with { Purpose = "reminder.text" },
            goodText with { RecordId = second.Id.ToString("D") },
            goodText with { RecordId = conversation.Id.ToString("D") }
        })
            Assert.ThrowsAny<CryptographicException>(() => crypto.Open(sealedText, wrong));
        // The title envelope is not a line and a line is not a title.
        Assert.ThrowsAny<CryptographicException>(() => crypto.Open(sealedTitle, goodText with { RecordId = conversation.Id.ToString("D") }));

        // An envelope copied onto another row of the same actor does not open either.
        await using (var swap = db.Admin.CreateCommand(
            "UPDATE conversation_messages SET sealed_text = (SELECT sealed_text FROM conversation_messages WHERE id = @from) WHERE id = @to"))
        {
            swap.Parameters.AddWithValue("from", first.Id);
            swap.Parameters.AddWithValue("to", second.Id);
            Assert.Equal(1, await swap.ExecuteNonQueryAsync());
        }
        await Assert.ThrowsAnyAsync<CryptographicException>(() => store.GetAsync(tenant, "alice", conversation.Id, 100, null, default));
    }

    [Fact]
    public async Task AnotherUserOrTenantCannotReadWriteRenameOrDeleteMyConversationEvenWithItsId()
    {
        await using var db = await DatabasesAsync();
        var store = new PostgresConversationStore(db.App, TestEnvelopeCrypto.Create());
        var tenant = Tenant();
        var otherTenant = tenant + "-other";
        await GrantAsync(db, tenant, "alice");
        await GrantAsync(db, tenant, "bob");
        await GrantAsync(db, otherTenant, "alice");

        var mine = await store.CreateAsync(tenant, "alice", "Mia", default);
        await store.AddMessageAsync(tenant, "alice", mine.Id, User("riga di alice"), default);
        var bobs = await store.CreateAsync(tenant, "bob", "Sua", default);

        foreach (var (stranger, strangerTenant) in new[] { ("bob", tenant), ("alice", otherTenant) })
        {
            Assert.Null(await store.GetAsync(strangerTenant, stranger, mine.Id, 100, null, default));
            Assert.Null(await store.AddMessageAsync(strangerTenant, stranger, mine.Id, User("intruso"), default));
            Assert.Null(await store.RenameAsync(strangerTenant, stranger, mine.Id, "Rubata", default));
            Assert.False(await store.DeleteAsync(strangerTenant, stranger, mine.Id, default));
            Assert.DoesNotContain(mine.Id, (await store.ListAsync(strangerTenant, stranger, 100, null, default)).Items.Select(c => c.Id));
        }
        // Deleting "everything" removes only the caller's own.
        Assert.Equal(0, await store.DeleteAllAsync(otherTenant, "alice", default));

        var kept = (await store.GetAsync(tenant, "alice", mine.Id, 100, null, default))!;
        Assert.Equal("Mia", kept.Conversation.Title);
        Assert.Equal(["riga di alice"], kept.Messages.Select(m => m.Text));
        Assert.Equal(bobs.Id, Assert.Single((await store.ListAsync(tenant, "bob", 100, null, default)).Items).Id);
        Assert.Equal(1, await store.DeleteAllAsync(tenant, "bob", default));
        Assert.Single((await store.ListAsync(tenant, "alice", 100, null, default)).Items);

        // The database refuses it as well, below the application: through the API role, scoped to bob, with the real
        // tables. A row cannot be written on behalf of another actor, nor point at another actor's conversation.
        await using (var actor = await PostgresActorScope.OpenAsync(db.App, tenant, "bob", default))
        {
            await using var visible = new NpgsqlCommand("SELECT count(*) FROM conversations WHERE id = @id", actor.Connection, actor.Transaction);
            visible.Parameters.AddWithValue("id", mine.Id);
            Assert.Equal(0L, await visible.ExecuteScalarAsync());
            await using var update = new NpgsqlCommand("UPDATE conversations SET message_count = 0 WHERE id = @id", actor.Connection, actor.Transaction);
            update.Parameters.AddWithValue("id", mine.Id);
            Assert.Equal(0, await update.ExecuteNonQueryAsync());
            await using var delete = new NpgsqlCommand("DELETE FROM conversation_messages WHERE conversation_id = @id", actor.Connection, actor.Transaction);
            delete.Parameters.AddWithValue("id", mine.Id);
            Assert.Equal(0, await delete.ExecuteNonQueryAsync());
        }

        const string InsertLine = """
            INSERT INTO conversation_messages (id, conversation_id, tenant_id, owner_sub, seq, role, provenance, sealed_text)
            VALUES (gen_random_uuid(), @conversation, @tenant, @owner, 99, 'user', 'user', '\x00')
            """;
        async Task<string> TryInsertAsync(string actorTenant, string actorOwner, Guid conversation, string rowTenant, string rowOwner)
        {
            await using var actor = await PostgresActorScope.OpenAsync(db.App, actorTenant, actorOwner, default);
            await using var insert = new NpgsqlCommand(InsertLine, actor.Connection, actor.Transaction);
            insert.Parameters.AddWithValue("conversation", conversation);
            insert.Parameters.AddWithValue("tenant", rowTenant);
            insert.Parameters.AddWithValue("owner", rowOwner);
            var error = await Assert.ThrowsAsync<PostgresException>(() => insert.ExecuteNonQueryAsync());
            return error.SqlState!;
        }

        // A row stamped with someone else's tenant or owner fails the policy; a row stamped with one's own identity
        // that points at someone else's conversation fails the composite foreign key (which ignores row security).
        Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, await TryInsertAsync(tenant, "bob", mine.Id, tenant, "alice"));
        Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, await TryInsertAsync(tenant, "bob", mine.Id, otherTenant, "bob"));
        Assert.Equal(PostgresErrorCodes.ForeignKeyViolation, await TryInsertAsync(tenant, "bob", mine.Id, tenant, "bob"));
        Assert.Single((await store.GetAsync(tenant, "alice", mine.Id, 100, null, default))!.Messages);
    }

    [Fact]
    public async Task WritesNeedTheConsentOfThisPurposeAndSourceForThisUser()
    {
        await using var db = await DatabasesAsync();
        var store = new PostgresConversationStore(db.App, TestEnvelopeCrypto.Create());
        var tenant = Tenant();

        await Assert.ThrowsAsync<ConsentRequiredException>(() => store.CreateAsync(tenant, "alice", "x", default));
        // None of the other consents, the same purpose under another source, or another user's grant authorizes it.
        await GrantAsync(db, tenant, "alice", ConsentGrant.MemoryCapture, "manual");
        await GrantAsync(db, tenant, "alice", ConsentGrant.AssistantAgents);
        await GrantAsync(db, tenant, "alice", ConsentGrant.AssistantBriefing);
        await GrantAsync(db, tenant, "alice", ConsentGrant.AssistantConversations, "manual");
        await GrantAsync(db, tenant, "bob");
        await Assert.ThrowsAsync<ConsentRequiredException>(() => store.CreateAsync(tenant, "alice", "x", default));
        Assert.Equal(0, await CountAsync(db, "conversations", tenant, "alice"));

        await GrantAsync(db, tenant, "alice");
        var conversation = await store.CreateAsync(tenant, "alice", "x", default);
        Assert.NotNull(await store.AddMessageAsync(tenant, "alice", conversation.Id, User("ok"), default));
        // Carol has no consent of her own: alice's grant is not hers (and the conversation is not either).
        await Assert.ThrowsAsync<ConsentRequiredException>(() => store.AddMessageAsync(tenant, "carol", conversation.Id, User("no"), default));
    }

    [Fact]
    public async Task LinesAreNumberedInOrderAndALimitIsNeverExceededEvenWhenManyAreAddedAtOnce()
    {
        await using var db = await DatabasesAsync();
        var store = new PostgresConversationStore(db.App, TestEnvelopeCrypto.Create());
        var tenant = Tenant();
        await GrantAsync(db, tenant, "alice");

        // Thirty lines at once: every number from 1 to 30 exactly once, the count agrees.
        var conversation = await store.CreateAsync(tenant, "alice", "Corsa", default);
        var added = await Task.WhenAll(Enumerable.Range(0, 30).Select(i =>
            store.AddMessageAsync(tenant, "alice", conversation.Id, User("riga " + i), default)));
        Assert.Equal(Enumerable.Range(1, 30), added.Select(m => m!.Seq).Order());
        var detail = (await store.GetAsync(tenant, "alice", conversation.Id, 100, null, default))!;
        Assert.Equal(30, detail.Conversation.MessageCount);
        Assert.Equal(Enumerable.Range(1, 30), detail.Messages.Select(m => m.Seq));
        Assert.Equal(Enumerable.Range(0, 30).Select(i => "riga " + i).Order(), detail.Messages.Select(m => m.Text).Order());
        Assert.Equal(detail.Messages.OrderBy(m => m.Seq).Select(m => m.CreatedAt), detail.Messages.OrderBy(m => m.CreatedAt).Select(m => m.CreatedAt));

        // Near the limit: of twenty simultaneous lines only those that fit are stored; the rest are told the conversation is full.
        var nearly = await store.CreateAsync(tenant, "alice", "Quasi piena", default);
        for (var i = 1; i <= ConversationRules.MaxMessagesPerConversation - 5; i++)
            await store.AddMessageAsync(tenant, "alice", nearly.Id, User("riga " + i), default);
        var outcomes = await Task.WhenAll(Enumerable.Range(0, 20).Select(async i =>
        {
            try { return (int?)(await store.AddMessageAsync(tenant, "alice", nearly.Id, User("corsa " + i), default))!.Seq; }
            catch (ConversationFullException) { return null; }
        }));
        Assert.Equal(5, outcomes.Count(o => o is not null));
        Assert.Equal(15, outcomes.Count(o => o is null));
        Assert.Equal(Enumerable.Range(496, 5), outcomes.Where(o => o is not null).Select(o => o!.Value).Order());
        Assert.Equal(500L, await CountAsync(db, "conversation_messages", tenant, "alice") - 30);
        await Assert.ThrowsAsync<ConversationFullException>(() => store.AddMessageAsync(tenant, "alice", nearly.Id, User("una di troppo"), default));
        Assert.Equal(500, (await store.GetAsync(tenant, "alice", nearly.Id, 1, null, default))!.Conversation.MessageCount);

        // The database holds the same line (a counter outside 0..500 or a repeated number is refused below the application).
        await using (var tooMany = db.Admin.CreateCommand("UPDATE conversations SET message_count = 501 WHERE id = @id"))
        {
            tooMany.Parameters.AddWithValue("id", nearly.Id);
            Assert.Equal("23514", (await Assert.ThrowsAsync<PostgresException>(() => tooMany.ExecuteNonQueryAsync())).SqlState);
        }
        await using (var repeated = db.Admin.CreateCommand("UPDATE conversation_messages SET seq = 1 WHERE conversation_id = @id AND seq = 2"))
        {
            repeated.Parameters.AddWithValue("id", nearly.Id);
            Assert.Equal("23505", (await Assert.ThrowsAsync<PostgresException>(() => repeated.ExecuteNonQueryAsync())).SqlState);
        }
    }

    [Fact]
    public async Task AnActorKeepsAtMostFiftyConversationsEvenWhenTheyAreCreatedAtOnce()
    {
        await using var db = await DatabasesAsync();
        var store = new PostgresConversationStore(db.App, TestEnvelopeCrypto.Create());
        var tenant = Tenant();
        await GrantAsync(db, tenant, "alice");
        await GrantAsync(db, tenant, "bob");

        var outcomes = await Task.WhenAll(Enumerable.Range(0, 60).Select(async i =>
        {
            try { return await store.CreateAsync(tenant, "alice", "c" + i, default); }
            catch (ConversationLimitException) { return null; }
        }));
        Assert.Equal(50, outcomes.Count(o => o is not null));
        Assert.Equal(50L, await CountAsync(db, "conversations", tenant, "alice"));
        await Assert.ThrowsAsync<ConversationLimitException>(() => store.CreateAsync(tenant, "alice", "51", default));

        // The limit is per user: bob is not affected, and deleting one makes room for one.
        await store.CreateAsync(tenant, "bob", "mia", default);
        Assert.True(await store.DeleteAsync(tenant, "alice", outcomes.First(o => o is not null)!.Id, default));
        await store.CreateAsync(tenant, "alice", "di nuovo", default);
        await Assert.ThrowsAsync<ConversationLimitException>(() => store.CreateAsync(tenant, "alice", "ancora", default));
    }

    [Fact]
    public async Task ConversationsAndLinesAreWalkedPageByPageWithOpaqueCursorsAndNothingIsRepeatedOrMissed()
    {
        await using var db = await DatabasesAsync();
        var store = new PostgresConversationStore(db.App, TestEnvelopeCrypto.Create());
        var tenant = Tenant();
        await GrantAsync(db, tenant, "alice");

        var ids = new List<Guid>();
        for (var i = 0; i < 7; i++) ids.Add((await store.CreateAsync(tenant, "alice", "c" + i, default)).Id);
        // The most recently active first: a line in the oldest conversation brings it to the front.
        await store.AddMessageAsync(tenant, "alice", ids[0], User("sveglia"), default);
        var expected = new[] { ids[0] }.Concat(Enumerable.Reverse(ids.Skip(1))).ToList();
        Assert.Equal(expected, (await store.ListAsync(tenant, "alice", 100, null, default)).Items.Select(c => c.Id));

        var walked = new List<Guid>();
        string? next = null;
        var pages = 0;
        do
        {
            ConversationListCursor? cursor = null;
            Assert.True(next is null || ConversationListCursor.TryDecode(next, out cursor));
            var page = await store.ListAsync(tenant, "alice", 3, cursor, default);
            walked.AddRange(page.Items.Select(c => c.Id));
            next = page.Next;
            pages++;
        } while (next is not null);
        Assert.Equal(expected, walked);
        Assert.Equal(3, pages);

        // The same instant on several conversations: the id breaks the tie and still nothing repeats or goes missing.
        await using (var tie = db.Admin.CreateCommand("UPDATE conversations SET updated_at = date_trunc('second', now()) - interval '1 day' WHERE tenant_id = @tenant AND owner_sub = 'alice'"))
        {
            tie.Parameters.AddWithValue("tenant", tenant);
            Assert.Equal(7, await tie.ExecuteNonQueryAsync());
        }
        var all = (await store.ListAsync(tenant, "alice", 100, null, default)).Items.Select(c => c.Id).ToList();
        Assert.Equal(7, all.Distinct().Count());
        var tied = new List<Guid>();
        ConversationListCursor? position = null;
        while (true)
        {
            var page = await store.ListAsync(tenant, "alice", 1, position, default);
            tied.AddRange(page.Items.Select(c => c.Id));
            if (page.Next is null) break;
            Assert.True(ConversationListCursor.TryDecode(page.Next, out position));
        }
        Assert.Equal(all, tied);

        // The lines: seven of them, newest page first, each page in chronological order.
        var conversation = ids[3];
        for (var i = 1; i <= 7; i++) await store.AddMessageAsync(tenant, "alice", conversation, User("riga " + i), default);
        var last = (await store.GetAsync(tenant, "alice", conversation, 3, null, default))!;
        Assert.Equal([5, 6, 7], last.Messages.Select(m => m.Seq));
        Assert.True(MessageCursor.TryDecode(last.Next, out var older));
        var middle = (await store.GetAsync(tenant, "alice", conversation, 3, older, default))!;
        Assert.Equal([2, 3, 4], middle.Messages.Select(m => m.Seq));
        Assert.True(MessageCursor.TryDecode(middle.Next, out var oldest));
        var first = (await store.GetAsync(tenant, "alice", conversation, 3, oldest, default))!;
        Assert.Equal([1], first.Messages.Select(m => m.Seq));
        Assert.Null(first.Next);
        Assert.Equal(7, first.Conversation.MessageCount);
        // Exactly one page of lines has no "older": the cursor is only there when something is left.
        Assert.Null((await store.GetAsync(tenant, "alice", conversation, 7, null, default))!.Next);
        Assert.NotNull((await store.GetAsync(tenant, "alice", conversation, 6, null, default))!.Next);
    }

    [Fact]
    public async Task LinesKeepTheirRoleProvenanceAndAgentAndTheDatabaseHoldsTheCoherence()
    {
        await using var db = await DatabasesAsync();
        var store = new PostgresConversationStore(db.App, TestEnvelopeCrypto.Create());
        var tenant = Tenant();
        await GrantAsync(db, tenant, "alice");
        var conversation = await store.CreateAsync(tenant, "alice", "Stanza", default);

        await store.AddMessageAsync(tenant, "alice", conversation.Id, User("Cosa faccio con il preventivo?"), default);
        await store.AddMessageAsync(tenant, "alice", conversation.Id, Reply("Ecco il piano.", MessageProvenance.Script), default);
        await store.AddMessageAsync(tenant, "alice", conversation.Id, Reply("Una proposta.", MessageProvenance.Agent, "devils-advocate"), default);
        await store.AddMessageAsync(tenant, "alice", conversation.Id, Reply("Risposta del modello.\nSu due righe\tcon tab."), default);

        var lines = (await store.GetAsync(tenant, "alice", conversation.Id, 100, null, default))!.Messages;
        Assert.Equal([(MessageRole.User, MessageProvenance.User, (string?)null), (MessageRole.Assistant, MessageProvenance.Script, null),
            (MessageRole.Assistant, MessageProvenance.Agent, "devils-advocate"), (MessageRole.Assistant, MessageProvenance.Ai, null)],
            lines.Select(m => (m.Role, m.Provenance, m.AgentId)));
        Assert.Equal("Risposta del modello.\nSu due righe\tcon tab.", lines[3].Text);

        // A role that disagrees with the provenance is refused by the schema too.
        await using var incoherent = db.Admin.CreateCommand("UPDATE conversation_messages SET role = 'assistant' WHERE conversation_id = @id AND seq = 1");
        incoherent.Parameters.AddWithValue("id", conversation.Id);
        Assert.Equal("ck_conversation_message_role", (await Assert.ThrowsAsync<PostgresException>(() => incoherent.ExecuteNonQueryAsync())).ConstraintName);
    }

    [Fact]
    public async Task RenamingChangesTheTitleAndNeverMovesTheTimeOfTheLastLine()
    {
        await using var db = await DatabasesAsync();
        var store = new PostgresConversationStore(db.App, TestEnvelopeCrypto.Create());
        var tenant = Tenant();
        await GrantAsync(db, tenant, "alice");
        var conversation = await store.CreateAsync(tenant, "alice", "Vecchio", default);
        await store.AddMessageAsync(tenant, "alice", conversation.Id, User("ciao"), default);
        await AgeAsync(db, conversation.Id, 80);

        var renamed = (await store.RenameAsync(tenant, "alice", conversation.Id, "Nuovo titolo", default))!;
        Assert.Equal(("Nuovo titolo", 1), (renamed.Title, renamed.MessageCount));
        Assert.Equal("Nuovo titolo", Assert.Single((await store.ListAsync(tenant, "alice", 10, null, default)).Items).Title);
        await using var age = db.Admin.CreateCommand("SELECT extract(day FROM now() - updated_at)::int FROM conversations WHERE id = @id");
        age.Parameters.AddWithValue("id", conversation.Id);
        Assert.Equal(80, (int)(await age.ExecuteScalarAsync())!);
        Assert.Equal(renamed.UpdatedAt, (await store.ListAsync(tenant, "alice", 10, null, default)).Items[0].UpdatedAt);
    }

    [Fact]
    public async Task ExportListsTheConversationsDecryptedAndErasureRemovesThemAndCountsThem()
    {
        await using var db = await DatabasesAsync();
        var crypto = TestEnvelopeCrypto.Create();
        var store = new PostgresConversationStore(db.App, crypto);
        var data = new PostgresPersonalDataService(db.App, crypto);
        var tenant = Tenant();
        var otherTenant = tenant + "-other";
        foreach (var (t, o) in new[] { (tenant, "alice"), (tenant, "bob"), (otherTenant, "alice") }) await GrantAsync(db, t, o);

        var one = await store.CreateAsync(tenant, "alice", "Prima chiacchierata", default);
        var two = await store.CreateAsync(tenant, "alice", "Seconda", default);
        await store.AddMessageAsync(tenant, "alice", one.Id, User("Ciao Tao, sono Alice"), default);
        await store.AddMessageAsync(tenant, "alice", one.Id, Reply("Ciao Alice", MessageProvenance.Script), default);
        await store.AddMessageAsync(tenant, "alice", two.Id, Reply("Una voce", MessageProvenance.Agent, "evidence-verifier"), default);
        await store.AddMessageAsync(tenant, "bob", (await store.CreateAsync(tenant, "bob", "Di Bob", default)).Id, User("segreto di bob"), default);
        await store.AddMessageAsync(otherTenant, "alice", (await store.CreateAsync(otherTenant, "alice", "Altrove", default)).Id, User("segreto altrove"), default);

        async Task<JsonDocument> ExportAsync(string t, string subject)
        {
            await using var output = new MemoryStream();
            await data.WriteExportAsync(t, subject, output, default);
            return JsonDocument.Parse(output.ToArray());
        }

        using (var export = await ExportAsync(tenant, "alice"))
        {
            var conversations = export.RootElement.GetProperty("conversations").EnumerateArray().ToArray();
            Assert.Equal(["Prima chiacchierata", "Seconda"], conversations.Select(c => c.GetProperty("title").GetString()));
            Assert.Equal([2, 1], conversations.Select(c => c.GetProperty("messageCount").GetInt32()));
            Assert.Equal([one.Id, two.Id], conversations.Select(c => c.GetProperty("id").GetGuid()));
            var lines = export.RootElement.GetProperty("conversationMessages").EnumerateArray().ToArray();
            Assert.Equal(3, lines.Length);
            var byText = lines.ToDictionary(l => l.GetProperty("text").GetString()!);
            Assert.Equal(("user", "user", 1, one.Id), (byText["Ciao Tao, sono Alice"].GetProperty("role").GetString(),
                byText["Ciao Tao, sono Alice"].GetProperty("provenance").GetString(), byText["Ciao Tao, sono Alice"].GetProperty("seq").GetInt32(),
                byText["Ciao Tao, sono Alice"].GetProperty("conversationId").GetGuid()));
            Assert.Equal("evidence-verifier", byText["Una voce"].GetProperty("agentId").GetString());
            Assert.Equal(JsonValueKind.Null, byText["Ciao Alice"].GetProperty("agentId").ValueKind);
            // Nothing of the other user or the other tenant, and no envelope.
            var text = export.RootElement.GetRawText();
            Assert.DoesNotContain("segreto", text);
            Assert.DoesNotContain("Di Bob", text);
            Assert.DoesNotContain("sealed_", text, StringComparison.OrdinalIgnoreCase);
        }
        using (var theirs = await ExportAsync(otherTenant, "alice"))
        {
            Assert.Equal(["Altrove"], theirs.RootElement.GetProperty("conversations").EnumerateArray().Select(c => c.GetProperty("title").GetString()));
            Assert.DoesNotContain("Prima", theirs.RootElement.GetRawText());
        }
        using (var empty = await ExportAsync(tenant, "carol"))
        {
            Assert.Equal(0, empty.RootElement.GetProperty("conversations").GetArrayLength());
            Assert.Equal(0, empty.RootElement.GetProperty("conversationMessages").GetArrayLength());
        }

        // Erasure removes every conversation and line of the actor, counts the conversations, and touches nobody else.
        var erased = await data.EraseAsync(tenant, "alice", default);
        Assert.Equal(2, erased.DeletedConversations);
        Assert.Equal((0L, 0L), (await CountAsync(db, "conversations", tenant, "alice"), await CountAsync(db, "conversation_messages", tenant, "alice")));
        Assert.Equal((1L, 1L), (await CountAsync(db, "conversations", tenant, "bob"), await CountAsync(db, "conversation_messages", tenant, "bob")));
        Assert.Equal((1L, 1L), (await CountAsync(db, "conversations", otherTenant), await CountAsync(db, "conversation_messages", otherTenant)));
        Assert.Equal(0, (await data.EraseAsync(tenant, "alice", default)).DeletedConversations);
    }

    [Fact]
    public async Task RetentionPurgesStaleConversationsWithTheirLinesAndOnlyThem()
    {
        await using var db = await DatabasesAsync();
        var store = new PostgresConversationStore(db.App, TestEnvelopeCrypto.Create());
        var retention = new PostgresRetentionRepository(db.Worker);
        var tenant = Tenant();
        var otherTenant = tenant + "-other";
        await GrantAsync(db, tenant, "alice");
        await GrantAsync(db, otherTenant, "carol");
        while (await retention.PurgeStaleConversationsBatchAsync(500, ConversationRules.RetentionDays, default) > 0) { }

        async Task<Guid> ConversationAsync(string t, string owner, string title, int lines)
        {
            var created = await store.CreateAsync(t, owner, title, default);
            for (var i = 0; i < lines; i++) await store.AddMessageAsync(t, owner, created.Id, User(title + " " + i), default);
            return created.Id;
        }

        var stale = await ConversationAsync(tenant, "alice", "vecchia", 3);
        var recent = await ConversationAsync(tenant, "alice", "recente", 2);
        var alone = await ConversationAsync(otherTenant, "carol", "altrui", 1);
        await AgeAsync(db, stale, 91);
        await AgeAsync(db, recent, 89);
        await AgeAsync(db, alone, 400);

        // Before the purge an expired conversation is already gone for the user: not listed, not readable, not writable.
        Assert.Equal([recent], (await store.ListAsync(tenant, "alice", 100, null, default)).Items.Select(c => c.Id));
        Assert.Null(await store.GetAsync(tenant, "alice", stale, 100, null, default));
        Assert.Null(await store.AddMessageAsync(tenant, "alice", stale, User("tardi"), default));
        Assert.Null(await store.RenameAsync(tenant, "alice", stale, "tardi", default));
        Assert.Equal((2L, 5L), (await CountAsync(db, "conversations", tenant, "alice"), await CountAsync(db, "conversation_messages", tenant, "alice")));

        // The retention role reaches the rows only through the function.
        await using (var direct = db.Worker.CreateCommand("SELECT count(*) FROM conversations"))
            Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, (await Assert.ThrowsAsync<PostgresException>(() => direct.ExecuteNonQueryAsync())).SqlState);
        await using (var direct = db.Worker.CreateCommand("DELETE FROM conversation_messages"))
            Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, (await Assert.ThrowsAsync<PostgresException>(() => direct.ExecuteNonQueryAsync())).SqlState);

        var purged = await retention.PurgeStaleConversationsBatchAsync(500, 90, default);
        Assert.True(purged >= 2);
        Assert.Equal((1L, 2L), (await CountAsync(db, "conversations", tenant), await CountAsync(db, "conversation_messages", tenant)));
        Assert.Equal((0L, 0L), (await CountAsync(db, "conversations", otherTenant), await CountAsync(db, "conversation_messages", otherTenant)));
        Assert.Equal(recent, Assert.Single((await store.ListAsync(tenant, "alice", 100, null, default)).Items).Id);
        Assert.Equal(0, await retention.PurgeStaleConversationsBatchAsync(500, 90, default));

        // The window is an argument: a shorter one takes the 89-day-old conversation too, a longer one keeps what is left.
        Assert.Equal(0, await retention.PurgeStaleConversationsBatchAsync(500, 365, default));
        Assert.Equal(1L, await CountAsync(db, "conversations", tenant));
        Assert.True(await retention.PurgeStaleConversationsBatchAsync(500, 30, default) >= 1);
        Assert.Equal((0L, 0L), (await CountAsync(db, "conversations", tenant), await CountAsync(db, "conversation_messages", tenant)));
    }

    [Fact]
    public async Task ThePurgeRefusesNonsenseAndRespectsTheBatchSize()
    {
        await using var db = await DatabasesAsync();
        var retention = new PostgresRetentionRepository(db.Worker);
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() => retention.PurgeStaleConversationsBatchAsync(500, 0, default));
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() => retention.PurgeStaleConversationsBatchAsync(500, 3651, default));
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() => retention.PurgeStaleConversationsBatchAsync(0, 90, default));
        foreach (var arguments in new[] { "0, 90", "501, 90", "10, 0", "10, -5", "10, 3651", "NULL, 90", "10, NULL" })
        {
            await using var direct = db.Worker.CreateCommand($"SELECT public.tao_purge_stale_conversations({arguments})");
            Assert.Equal("22023", (await Assert.ThrowsAsync<PostgresException>(() => direct.ExecuteScalarAsync())).SqlState);
        }

        var store = new PostgresConversationStore(db.App, TestEnvelopeCrypto.Create());
        var tenant = Tenant();
        await GrantAsync(db, tenant, "alice");
        // Whatever else is stale in the shared database goes first; then this test's four go in batches of two.
        while (await retention.PurgeStaleConversationsBatchAsync(500, 90, default) > 0) { }
        foreach (var title in new[] { "a", "b", "c", "d" })
            await AgeAsync(db, (await store.CreateAsync(tenant, "alice", title, default)).Id, 200);
        var first = await retention.PurgeStaleConversationsBatchAsync(2, 90, default);
        var second = await retention.PurgeStaleConversationsBatchAsync(2, 90, default);
        var third = await retention.PurgeStaleConversationsBatchAsync(2, 90, default);
        Assert.Equal((2, 2, 0), (first, second, third));
        Assert.Equal(0L, await CountAsync(db, "conversations", tenant));
    }

    [Fact]
    public async Task AnExpiredConversationDoesNotCountAgainstTheLimitOfFifty()
    {
        await using var db = await DatabasesAsync();
        var store = new PostgresConversationStore(db.App, TestEnvelopeCrypto.Create());
        var tenant = Tenant();
        await GrantAsync(db, tenant, "alice");
        var ids = new List<Guid>();
        for (var i = 0; i < ConversationRules.MaxConversationsPerActor; i++) ids.Add((await store.CreateAsync(tenant, "alice", "c" + i, default)).Id);
        await Assert.ThrowsAsync<ConversationLimitException>(() => store.CreateAsync(tenant, "alice", "di troppo", default));

        await AgeAsync(db, ids[0], 91);
        Assert.NotNull(await store.CreateAsync(tenant, "alice", "ora c'e posto", default));
        await Assert.ThrowsAsync<ConversationLimitException>(() => store.CreateAsync(tenant, "alice", "ma non due", default));
    }

    [Fact]
    public async Task RevokingTheConsentDeletesEveryConversationInTheSameStepAndNothingElse()
    {
        await using var db = await DatabasesAsync();
        var store = new PostgresConversationStore(db.App, TestEnvelopeCrypto.Create());
        var consents = new PostgresConsentRepository(db.App);
        var tenant = Tenant();
        var now = DateTimeOffset.UtcNow;

        async Task<Guid> GrantedAsync(string owner, string purpose = ConsentGrant.AssistantConversations, string source = "assistant")
        {
            var grant = ConsentGrant.Issue(tenant, owner, source, purpose, "conversations-v1", now, now.AddDays(30));
            await consents.GrantAsync(grant, default);
            return grant.Id;
        }

        async Task FillAsync(string owner)
        {
            for (var c = 0; c < 3; c++)
            {
                var created = await store.CreateAsync(tenant, owner, "c" + c, default);
                for (var l = 0; l < 2; l++) await store.AddMessageAsync(tenant, owner, created.Id, User("riga"), default);
            }
        }

        var aliceGrant = await GrantedAsync("alice");
        await GrantedAsync("bob");
        var memoryGrant = await GrantedAsync("alice", ConsentGrant.MemoryCapture, "manual");
        var agentsGrant = await GrantedAsync("alice", ConsentGrant.AssistantAgents);
        var otherSourceGrant = await GrantedAsync("alice", ConsentGrant.AssistantConversations, "manual");
        await FillAsync("alice");
        await FillAsync("bob");

        // Other consents, and the same purpose under a source nothing reads, are not this consent: nothing is deleted.
        foreach (var unrelated in new[] { memoryGrant, agentsGrant, otherSourceGrant })
            Assert.True(await consents.RevokeAsync(tenant, "alice", unrelated, DateTimeOffset.UtcNow, default));
        Assert.Equal((3L, 6L), (await CountAsync(db, "conversations", tenant, "alice"), await CountAsync(db, "conversation_messages", tenant, "alice")));

        // A renewal supersedes the old grant: it is not a revocation, the conversations stay.
        await GrantedAsync("alice");
        Assert.Equal(3L, await CountAsync(db, "conversations", tenant, "alice"));

        // Revoking the (superseded) handle withdraws the purpose: everything of alice goes, nothing of bob.
        Assert.True(await consents.RevokeAsync(tenant, "alice", aliceGrant, DateTimeOffset.UtcNow, default));
        Assert.Equal((0L, 0L), (await CountAsync(db, "conversations", tenant, "alice"), await CountAsync(db, "conversation_messages", tenant, "alice")));
        Assert.Equal((3L, 6L), (await CountAsync(db, "conversations", tenant, "bob"), await CountAsync(db, "conversation_messages", tenant, "bob")));
        await Assert.ThrowsAsync<ConsentRequiredException>(() => store.CreateAsync(tenant, "alice", "dopo", default));

        // The grant after a revocation starts from nothing: no conversation comes back.
        await GrantedAsync("alice");
        Assert.Empty((await store.ListAsync(tenant, "alice", 100, null, default)).Items);
    }

    [Fact]
    public async Task AConversationOrALineWrittenWhileTheConsentIsRevokedNeverSurvivesTheRevocation()
    {
        await using var db = await DatabasesAsync();
        var store = new PostgresConversationStore(db.App, TestEnvelopeCrypto.Create());
        var consents = new PostgresConsentRepository(db.App);

        for (var round = 0; round < 12; round++)
        {
            var tenant = Tenant();
            var now = DateTimeOffset.UtcNow;
            var grant = ConsentGrant.Issue(tenant, "alice", "assistant", ConsentGrant.AssistantConversations, "v1", now, now.AddDays(1));
            await consents.GrantAsync(grant, default);
            var conversation = await store.CreateAsync(tenant, "alice", "corsa", default);

            // Lines in the existing conversation and brand new conversations, all at the same time as the revocation.
            var writers = Enumerable.Range(0, 6).Select(async i =>
            {
                try
                {
                    await store.AddMessageAsync(tenant, "alice", conversation.Id, User("riga " + i), default);
                    await store.CreateAsync(tenant, "alice", "nuova " + i, default);
                }
                catch (ConsentRequiredException) { }
            }).ToArray();
            var revoke = consents.RevokeAsync(tenant, "alice", grant.Id, DateTimeOffset.UtcNow, default);
            await Task.WhenAll(writers.Append(revoke));

            // Whichever came first, the end state is the same: the consent is gone and so is everything it covered.
            Assert.Equal((0L, 0L), (await CountAsync(db, "conversations", tenant), await CountAsync(db, "conversation_messages", tenant)));
        }
    }

    [Fact]
    public async Task DeletingNeverNeedsTheConsentAndIsIdempotent()
    {
        await using var db = await DatabasesAsync();
        var store = new PostgresConversationStore(db.App, TestEnvelopeCrypto.Create());
        var tenant = Tenant();
        await GrantAsync(db, tenant, "alice");
        var one = await store.CreateAsync(tenant, "alice", "uno", default);
        var two = await store.CreateAsync(tenant, "alice", "due", default);
        await store.AddMessageAsync(tenant, "alice", one.Id, User("x"), default);

        // The grant lapses (the user withdrew it elsewhere, or it expired): the data can still be deleted.
        await using (var lapse = db.Admin.CreateCommand("UPDATE consent_grants SET revoked_at = now() WHERE tenant_id = @tenant"))
        {
            lapse.Parameters.AddWithValue("tenant", tenant);
            await lapse.ExecuteNonQueryAsync();
        }
        Assert.True(await store.DeleteAsync(tenant, "alice", one.Id, default));
        Assert.False(await store.DeleteAsync(tenant, "alice", one.Id, default));
        Assert.False(await store.DeleteAsync(tenant, "alice", Guid.NewGuid(), default));
        Assert.Equal(1, await store.DeleteAllAsync(tenant, "alice", default));
        Assert.Equal(0, await store.DeleteAllAsync(tenant, "alice", default));
        Assert.Equal((0L, 0L), (await CountAsync(db, "conversations", tenant), await CountAsync(db, "conversation_messages", tenant)));
        Assert.NotEqual(Guid.Empty, two.Id);
    }
}
