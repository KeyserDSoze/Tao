using System.Net;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Npgsql;
using Tao.Application.Conversations;
using Tao.Domain.Conversations;
using Tao.Infrastructure;
using Xunit;

namespace Tao.Integration.Tests;

/// <summary>
/// The persisted chat through the real API (middleware, JWT-shaped fixture identity, restricted RLS role, real consent
/// ledger and sealed storage). Every text is synthetic.
/// </summary>
public sealed class ApiConversationTests
{
    private static readonly string[] SummaryKeys = ["createdAt", "id", "messageCount", "title", "updatedAt"];

    [Fact]
    public async Task EveryPathNeedsTheConsentExceptTheDeletionsAndNoOtherConsentIsEnough()
    {
        using var environment = new TemporaryEnvironment(Settings());
        using var host = Host();
        using var http = host.CreateClient();
        var tenant = "api-conv-consent-" + Guid.NewGuid().ToString("N");
        var anyId = Guid.NewGuid();

        foreach (var (method, path) in new[] { (HttpMethod.Get, "/api/v1/conversations"), (HttpMethod.Post, "/api/v1/conversations"),
                     (HttpMethod.Get, $"/api/v1/conversations/{anyId}"), (HttpMethod.Delete, $"/api/v1/conversations/{anyId}"),
                     (HttpMethod.Delete, "/api/v1/conversations") })
        {
            using var anonymous = await http.SendAsync(new HttpRequestMessage(method, path)
                { Content = method == HttpMethod.Post ? JsonContent.Create(new { }) : null });
            Assert.Equal(HttpStatusCode.Unauthorized, anonymous.StatusCode);
        }

        async Task AssertDeniedAsync()
        {
            foreach (var (method, path, body) in new (HttpMethod, string, object?)[]
            {
                (HttpMethod.Get, "/api/v1/conversations", null),
                (HttpMethod.Post, "/api/v1/conversations", new { title = "x" }),
                (HttpMethod.Get, $"/api/v1/conversations/{anyId}", null),
                (HttpMethod.Patch, $"/api/v1/conversations/{anyId}", new { title = "x" }),
                (HttpMethod.Post, $"/api/v1/conversations/{anyId}/messages", new { role = "user", provenance = "user", text = "ciao" })
            })
            {
                using var denied = await Send(http, method, path, tenant, body);
                Assert.Equal(HttpStatusCode.Forbidden, denied.StatusCode);
                AssertPrivate(denied);
                using var json = await Json(denied);
                Assert.Equal("conversations_consent_required", json.RootElement.GetProperty("error").GetString());
            }
        }

        await AssertDeniedAsync();
        // Neither the notes, the briefing, the room, nor the same purpose under another source authorizes the chat.
        foreach (var (source, purpose) in new[] { ("manual", "memory.capture"), ("assistant", "assistant.briefing"),
                     ("assistant", "assistant.agents"), ("manual", "assistant.conversations") })
        {
            using var grant = await Grant(http, tenant, source, purpose);
            Assert.Equal(HttpStatusCode.Created, grant.StatusCode);
        }
        await AssertDeniedAsync();
        // Another user's grant is not mine.
        using (await Grant(http, tenant, "assistant", "assistant.conversations", subject: "bob")) { }
        await AssertDeniedAsync();

        // Deleting is always possible: no consent, and not even a conversation, is needed.
        foreach (var path in new[] { $"/api/v1/conversations/{anyId}", "/api/v1/conversations" })
        {
            using var response = await Send(http, HttpMethod.Delete, path, tenant);
            Assert.Equal(HttpStatusCode.NoContent, response.StatusCode);
            AssertPrivate(response);
        }

        using (var grant = await Grant(http, tenant, "assistant", "assistant.conversations"))
            Assert.Equal(HttpStatusCode.Created, grant.StatusCode);
        using var created = await Send(http, HttpMethod.Post, "/api/v1/conversations", tenant, new { title = "Ora si" });
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        using var list = await Send(http, HttpMethod.Get, "/api/v1/conversations", tenant);
        Assert.Equal(HttpStatusCode.OK, list.StatusCode);
    }

    [Fact]
    public async Task AConversationIsCreatedFilledListedRenamedAndDeletedWithTheShapesOfTheContract()
    {
        using var environment = new TemporaryEnvironment(Settings());
        using var host = Host();
        using var http = host.CreateClient();
        var tenant = "api-conv-flow-" + Guid.NewGuid().ToString("N");
        using (await Grant(http, tenant, "assistant", "assistant.conversations")) { }

        Guid id;
        using (var created = await Send(http, HttpMethod.Post, "/api/v1/conversations", tenant, new { title = "  Piano della settimana  " }))
        {
            Assert.Equal(HttpStatusCode.Created, created.StatusCode);
            AssertPrivate(created);
            using var json = await Json(created);
            Assert.Equal(SummaryKeys, json.RootElement.EnumerateObject().Select(p => p.Name).Order());
            Assert.Equal(("Piano della settimana", 0), (json.RootElement.GetProperty("title").GetString(), json.RootElement.GetProperty("messageCount").GetInt32()));
            id = json.RootElement.GetProperty("id").GetGuid();
            Assert.True(json.RootElement.GetProperty("createdAt").GetDateTimeOffset() <= DateTimeOffset.UtcNow.AddMinutes(1));
        }
        // No title, or an empty body: the default one.
        using (var untitled = await Send(http, HttpMethod.Post, "/api/v1/conversations", tenant, new { }))
        {
            Assert.Equal(HttpStatusCode.Created, untitled.StatusCode);
            using var json = await Json(untitled);
            Assert.Equal("Conversazione", json.RootElement.GetProperty("title").GetString());
        }

        using (var user = await Send(http, HttpMethod.Post, $"/api/v1/conversations/{id}/messages", tenant,
            new { role = "user", provenance = "user", text = "Cosa devo fare oggi?\nE domani?" }))
        {
            Assert.Equal(HttpStatusCode.Created, user.StatusCode);
            AssertPrivate(user);
            using var json = await Json(user);
            Assert.Equal(["createdAt", "id", "provenance", "role", "seq", "text"], json.RootElement.EnumerateObject().Select(p => p.Name).Order());
            Assert.Equal((1, "user", "user"), (json.RootElement.GetProperty("seq").GetInt32(), json.RootElement.GetProperty("role").GetString(),
                json.RootElement.GetProperty("provenance").GetString()));
        }
        using (var agent = await Send(http, HttpMethod.Post, $"/api/v1/conversations/{id}/messages", tenant,
            new { role = "assistant", provenance = "agent", agentId = "devils-advocate", text = "Una proposta: dire di no." }))
        {
            Assert.Equal(HttpStatusCode.Created, agent.StatusCode);
            using var json = await Json(agent);
            Assert.Equal(["agentId", "createdAt", "id", "provenance", "role", "seq", "text"], json.RootElement.EnumerateObject().Select(p => p.Name).Order());
            Assert.Equal(2, json.RootElement.GetProperty("seq").GetInt32());
        }
        using (var ai = await Send(http, HttpMethod.Post, $"/api/v1/conversations/{id}/messages", tenant,
            new { role = "assistant", provenance = "ai", text = "Ecco il piano." }))
            Assert.Equal(HttpStatusCode.Created, ai.StatusCode);

        using (var detail = await Send(http, HttpMethod.Get, $"/api/v1/conversations/{id}", tenant))
        {
            Assert.Equal(HttpStatusCode.OK, detail.StatusCode);
            AssertPrivate(detail);
            using var json = await Json(detail);
            Assert.Equal(["conversation", "messages", "next"], json.RootElement.EnumerateObject().Select(p => p.Name).Order());
            Assert.Equal(JsonValueKind.Null, json.RootElement.GetProperty("next").ValueKind);
            Assert.Equal(SummaryKeys, json.RootElement.GetProperty("conversation").EnumerateObject().Select(p => p.Name).Order());
            Assert.Equal(3, json.RootElement.GetProperty("conversation").GetProperty("messageCount").GetInt32());
            var lines = json.RootElement.GetProperty("messages").EnumerateArray().ToArray();
            Assert.Equal([1, 2, 3], lines.Select(l => l.GetProperty("seq").GetInt32()));
            Assert.Equal(["Cosa devo fare oggi?\nE domani?", "Una proposta: dire di no.", "Ecco il piano."], lines.Select(l => l.GetProperty("text").GetString()));
            Assert.Equal(["devils-advocate"], lines.Where(l => l.TryGetProperty("agentId", out _)).Select(l => l.GetProperty("agentId").GetString()));
        }
        using (var page = await Send(http, HttpMethod.Get, $"/api/v1/conversations/{id}?limit=2", tenant))
        {
            using var json = await Json(page);
            Assert.Equal([2, 3], json.RootElement.GetProperty("messages").EnumerateArray().Select(l => l.GetProperty("seq").GetInt32()));
            var next = json.RootElement.GetProperty("next").GetString()!;
            using var older = await Send(http, HttpMethod.Get, $"/api/v1/conversations/{id}?limit=2&before={Uri.EscapeDataString(next)}", tenant);
            using var olderJson = await Json(older);
            Assert.Equal([1], olderJson.RootElement.GetProperty("messages").EnumerateArray().Select(l => l.GetProperty("seq").GetInt32()));
            Assert.Equal(JsonValueKind.Null, olderJson.RootElement.GetProperty("next").ValueKind);
        }

        // The conversation that just had a line is the first of the list; the list is paged with an opaque cursor.
        using (var list = await Send(http, HttpMethod.Get, "/api/v1/conversations?limit=1", tenant))
        {
            Assert.Equal(HttpStatusCode.OK, list.StatusCode);
            using var json = await Json(list);
            Assert.Equal(["items", "next"], json.RootElement.EnumerateObject().Select(p => p.Name).Order());
            var item = Assert.Single(json.RootElement.GetProperty("items").EnumerateArray());
            Assert.Equal(id, item.GetProperty("id").GetGuid());
            Assert.Equal(SummaryKeys, item.EnumerateObject().Select(p => p.Name).Order());
            var next = json.RootElement.GetProperty("next").GetString()!;
            using var second = await Send(http, HttpMethod.Get, "/api/v1/conversations?limit=1&before=" + Uri.EscapeDataString(next), tenant);
            using var secondJson = await Json(second);
            Assert.Equal("Conversazione", Assert.Single(secondJson.RootElement.GetProperty("items").EnumerateArray()).GetProperty("title").GetString());
            Assert.Equal(JsonValueKind.Null, secondJson.RootElement.GetProperty("next").ValueKind);
        }

        using (var renamed = await Send(http, HttpMethod.Patch, $"/api/v1/conversations/{id}", tenant, new { title = " Rinominata " }))
        {
            Assert.Equal(HttpStatusCode.OK, renamed.StatusCode);
            AssertPrivate(renamed);
            using var json = await Json(renamed);
            Assert.Equal(SummaryKeys, json.RootElement.EnumerateObject().Select(p => p.Name).Order());
            Assert.Equal(("Rinominata", 3), (json.RootElement.GetProperty("title").GetString(), json.RootElement.GetProperty("messageCount").GetInt32()));
        }

        foreach (var expected in new[] { HttpStatusCode.NoContent, HttpStatusCode.NoContent })
        {
            using var deleted = await Send(http, HttpMethod.Delete, $"/api/v1/conversations/{id}", tenant);
            Assert.Equal(expected, deleted.StatusCode);
            AssertPrivate(deleted);
        }
        using (var gone = await Send(http, HttpMethod.Get, $"/api/v1/conversations/{id}", tenant))
            Assert.Equal(HttpStatusCode.NotFound, gone.StatusCode);
        using (var all = await Send(http, HttpMethod.Delete, "/api/v1/conversations", tenant))
            Assert.Equal(HttpStatusCode.NoContent, all.StatusCode);
        using (var empty = await Send(http, HttpMethod.Get, "/api/v1/conversations", tenant))
        {
            using var json = await Json(empty);
            Assert.Equal(0, json.RootElement.GetProperty("items").GetArrayLength());
            Assert.Equal(JsonValueKind.Null, json.RootElement.GetProperty("next").ValueKind);
        }
    }

    [Fact]
    public async Task TheRequestsHaveStableErrorCodesAndNeverEchoTheirContent()
    {
        using var environment = new TemporaryEnvironment(Settings());
        using var host = Host();
        using var http = host.CreateClient();
        var tenant = "api-conv-err-" + Guid.NewGuid().ToString("N");
        using (await Grant(http, tenant, "assistant", "assistant.conversations")) { }
        Guid id;
        using (var created = await Send(http, HttpMethod.Post, "/api/v1/conversations", tenant, new { title = "x" }))
        {
            using var json = await Json(created);
            id = json.RootElement.GetProperty("id").GetGuid();
        }

        async Task<(HttpStatusCode, string?)> Call(HttpMethod method, string path, object? body = null)
        {
            using var response = await Send(http, method, path, tenant, body);
            AssertPrivate(response);
            var text = await response.Content.ReadAsStringAsync();
            Assert.DoesNotContain("SEGRETO", text);
            if (text.Length == 0) return (response.StatusCode, null);
            using var json = JsonDocument.Parse(text);
            return (response.StatusCode, json.RootElement.TryGetProperty("error", out var error) ? error.GetString() : null);
        }

        var lines = $"/api/v1/conversations/{id}/messages";
        var bad = HttpStatusCode.BadRequest;
        Assert.Equal((bad, "invalid_message"), await Call(HttpMethod.Post, lines, new { role = "user", provenance = "user", text = "SEGRETO" + new string('a', 4000) }));
        Assert.Equal((bad, "invalid_message"), await Call(HttpMethod.Post, lines, new { role = "user", provenance = "user", text = "" }));
        Assert.Equal((bad, "invalid_message"), await Call(HttpMethod.Post, lines, new { role = "user", provenance = "user", text = "  \n " }));
        Assert.Equal((bad, "invalid_message"), await Call(HttpMethod.Post, lines, new { role = "user", provenance = "user" }));
        Assert.Equal((bad, "invalid_message"), await Call(HttpMethod.Post, lines, new { role = "user", provenance = "ai", text = "SEGRETO" }));
        Assert.Equal((bad, "invalid_message"), await Call(HttpMethod.Post, lines, new { role = "assistant", provenance = "user", text = "SEGRETO" }));
        Assert.Equal((bad, "invalid_message"), await Call(HttpMethod.Post, lines, new { role = "system", provenance = "ai", text = "SEGRETO" }));
        Assert.Equal((bad, "invalid_message"), await Call(HttpMethod.Post, lines, new { text = "SEGRETO" }));
        Assert.Equal((bad, "invalid_message"), await Call(HttpMethod.Post, lines, new { role = "assistant", provenance = "agent", agentId = "No Spaces", text = "SEGRETO" }));
        Assert.Equal((bad, "invalid_message"), await Call(HttpMethod.Post, lines, new { role = "assistant", provenance = "ai", text = "SEGRETO\u202Etxt" }));
        Assert.Equal((bad, "invalid_message"), await Call(HttpMethod.Post, lines, new { role = "assistant", provenance = "ai", text = "SEGRETO\0nul" }));
        Assert.Equal((bad, "invalid_title"), await Call(HttpMethod.Post, "/api/v1/conversations", new { title = new string('t', 81) }));
        Assert.Equal((bad, "invalid_title"), await Call(HttpMethod.Post, "/api/v1/conversations", new { title = "due\nrighe" }));
        Assert.Equal((bad, "invalid_title"), await Call(HttpMethod.Patch, $"/api/v1/conversations/{id}", new { title = "" }));
        Assert.Equal((bad, "invalid_title"), await Call(HttpMethod.Patch, $"/api/v1/conversations/{id}", new { }));
        Assert.Equal((bad, "invalid_title"), await Call(HttpMethod.Patch, $"/api/v1/conversations/{id}", new { title = new string('t', 81) }));
        foreach (var query in new[] { "limit=0", "limit=101", "limit=-1", "limit=abc", "limit=1.5", "before=nope", "before=l1.nope", "limit=" })
        {
            Assert.Equal((bad, "invalid_page"), await Call(HttpMethod.Get, "/api/v1/conversations?" + query));
            Assert.Equal((bad, "invalid_page"), await Call(HttpMethod.Get, $"/api/v1/conversations/{id}?{query}"));
        }
        var notFound = (HttpStatusCode.NotFound, "conversation_not_found");
        Assert.Equal(notFound, await Call(HttpMethod.Get, $"/api/v1/conversations/{Guid.NewGuid()}"));
        Assert.Equal(notFound, await Call(HttpMethod.Get, "/api/v1/conversations/not-a-guid"));
        Assert.Equal(notFound, await Call(HttpMethod.Patch, $"/api/v1/conversations/{Guid.NewGuid()}", new { title = "x" }));
        Assert.Equal(notFound, await Call(HttpMethod.Post, $"/api/v1/conversations/{Guid.NewGuid()}/messages", new { role = "user", provenance = "user", text = "ciao" }));
        Assert.Equal(notFound, await Call(HttpMethod.Post, "/api/v1/conversations/not-a-guid/messages", new { role = "user", provenance = "user", text = "ciao" }));

        // Nothing was stored by any of the refused lines.
        using var detail = await Send(http, HttpMethod.Get, $"/api/v1/conversations/{id}", tenant);
        using var json2 = await Json(detail);
        Assert.Equal(0, json2.RootElement.GetProperty("messages").GetArrayLength());
        // The longest valid line is accepted as it is.
        Assert.Equal((HttpStatusCode.Created, null), await Call(HttpMethod.Post, lines, new { role = "user", provenance = "user", text = new string('a', 4000) }));
        // A malformed or wrongly typed body is refused by the framework before any handler (still private).
        using var typed = await Send(http, HttpMethod.Post, lines, tenant, new { role = 5, provenance = "user", text = "x" });
        Assert.Equal(HttpStatusCode.BadRequest, typed.StatusCode);
        AssertPrivate(typed);
    }

    [Fact]
    public async Task TheLimitsOfTheContractAnswer409WithTheirOwnCodes()
    {
        using var environment = new TemporaryEnvironment(Settings());
        using var host = Host();
        using var http = host.CreateClient();
        var tenant = "api-conv-limit-" + Guid.NewGuid().ToString("N");
        using (await Grant(http, tenant, "assistant", "assistant.conversations")) { }
        await using var db = NpgsqlDataSource.Create(Environment.GetEnvironmentVariable("TAO_TEST_APP_DB")!);
        var store = new PostgresConversationStore(db, TestEnvelopeCrypto.Create());

        // 500 lines: the last one fits, the next does not.
        var conversation = await store.CreateAsync(tenant, "alice", "Piena", default);
        for (var i = 1; i < ConversationRules.MaxMessagesPerConversation; i++)
            await store.AddMessageAsync(tenant, "alice", conversation.Id, new(MessageRole.User, MessageProvenance.User, null, "riga " + i), default);
        var line = new { role = "user", provenance = "user", text = "ultima" };
        using (var last = await Send(http, HttpMethod.Post, $"/api/v1/conversations/{conversation.Id}/messages", tenant, line))
        {
            Assert.Equal(HttpStatusCode.Created, last.StatusCode);
            using var json = await Json(last);
            Assert.Equal(500, json.RootElement.GetProperty("seq").GetInt32());
        }
        using (var over = await Send(http, HttpMethod.Post, $"/api/v1/conversations/{conversation.Id}/messages", tenant, line))
        {
            Assert.Equal(HttpStatusCode.Conflict, over.StatusCode);
            AssertPrivate(over);
            using var json = await Json(over);
            Assert.Equal("conversation_full", json.RootElement.GetProperty("error").GetString());
        }

        // 50 conversations: the 50th is created, the 51st is refused until one is deleted.
        for (var i = 2; i < ConversationRules.MaxConversationsPerActor; i++) await store.CreateAsync(tenant, "alice", "c" + i, default);
        using (var fiftieth = await Send(http, HttpMethod.Post, "/api/v1/conversations", tenant, new { title = "cinquantesima" }))
            Assert.Equal(HttpStatusCode.Created, fiftieth.StatusCode);
        using (var over = await Send(http, HttpMethod.Post, "/api/v1/conversations", tenant, new { title = "di troppo" }))
        {
            Assert.Equal(HttpStatusCode.Conflict, over.StatusCode);
            AssertPrivate(over);
            using var json = await Json(over);
            Assert.Equal("conversation_limit", json.RootElement.GetProperty("error").GetString());
        }
        // Another user is not affected, and a deletion makes room.
        using (await Grant(http, tenant, "assistant", "assistant.conversations", subject: "bob")) { }
        using (var bobs = await Send(http, HttpMethod.Post, "/api/v1/conversations", tenant, new { }, subject: "bob"))
            Assert.Equal(HttpStatusCode.Created, bobs.StatusCode);
        using (var deleted = await Send(http, HttpMethod.Delete, $"/api/v1/conversations/{conversation.Id}", tenant))
            Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        using (var again = await Send(http, HttpMethod.Post, "/api/v1/conversations", tenant, new { title = "ora si" }))
            Assert.Equal(HttpStatusCode.Created, again.StatusCode);
    }

    [Fact]
    public async Task AnotherUserOrTenantGetsA404ThatLooksLikeAnUnknownConversationAndCannotChangeIt()
    {
        using var environment = new TemporaryEnvironment(Settings());
        using var host = Host();
        using var http = host.CreateClient();
        var tenant = "api-conv-actor-" + Guid.NewGuid().ToString("N");
        var otherTenant = "other-" + tenant;
        foreach (var (t, s) in new[] { (tenant, "alice"), (tenant, "bob"), (otherTenant, "alice") })
            using (await Grant(http, t, "assistant", "assistant.conversations", subject: s)) { }

        Guid id;
        using (var created = await Send(http, HttpMethod.Post, "/api/v1/conversations", tenant, new { title = "Mia" }))
        {
            using var json = await Json(created);
            id = json.RootElement.GetProperty("id").GetGuid();
        }
        using (await Send(http, HttpMethod.Post, $"/api/v1/conversations/{id}/messages", tenant, new { role = "user", provenance = "user", text = "riga mia" })) { }

        async Task<(HttpStatusCode Status, string Body)> Call(HttpMethod method, string path, string t, string subject, object? body = null)
        {
            using var response = await Send(http, method, path, t, body, subject);
            AssertPrivate(response);
            return (response.StatusCode, await response.Content.ReadAsStringAsync());
        }

        var ghost = Guid.NewGuid();
        foreach (var (stranger, strangerTenant) in new[] { ("bob", tenant), ("alice", otherTenant) })
        {
            foreach (var (method, suffix, body) in new (HttpMethod, string, object?)[]
            {
                (HttpMethod.Get, "", null), (HttpMethod.Patch, "", new { title = "Rubata" }),
                (HttpMethod.Post, "/messages", new { role = "user", provenance = "user", text = "intruso" })
            })
            {
                // The answer for my conversation is byte for byte the one for a conversation that does not exist.
                var mine = await Call(method, $"/api/v1/conversations/{id}{suffix}", strangerTenant, stranger, body);
                var unknown = await Call(method, $"/api/v1/conversations/{ghost}{suffix}", strangerTenant, stranger, body);
                Assert.Equal((HttpStatusCode.NotFound, "{\"error\":\"conversation_not_found\"}"), mine);
                Assert.Equal(unknown, mine);
            }
            // Deleting is idempotent for everybody and, for a stranger, touches nothing.
            Assert.Equal(HttpStatusCode.NoContent, (await Call(HttpMethod.Delete, $"/api/v1/conversations/{id}", strangerTenant, stranger)).Status);
            var list = await Call(HttpMethod.Get, "/api/v1/conversations", strangerTenant, stranger);
            Assert.DoesNotContain(id.ToString(), list.Body);
        }

        // The tenant and the subject are the token's: nothing in the body, the query or other headers selects them.
        using (var spoof = new HttpRequestMessage(HttpMethod.Post, $"/api/v1/conversations/{id}/messages?tenantId={tenant}&owner=alice&sub=alice")
        {
            Content = JsonContent.Create(new { role = "user", provenance = "user", text = "spoof", tenantId = tenant, tenant_id = tenant, ownerSubject = "alice", sub = "alice", owner_sub = "alice" })
        })
        {
            spoof.Headers.Add("X-Test-Tenant", tenant);
            spoof.Headers.Add("X-Test-Subject", "bob");
            spoof.Headers.Add("X-Tenant-Id", tenant);
            spoof.Headers.Add("X-Owner", "alice");
            spoof.Headers.Add("X-Subject", "alice");
            using var response = await http.SendAsync(spoof);
            Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
        }
        // A conversation created by bob with a body that names alice belongs to bob.
        using (var bobsOwn = await Send(http, HttpMethod.Post, "/api/v1/conversations", tenant, new { title = "Di Bob", ownerSubject = "alice", tenantId = tenant }, "bob"))
            Assert.Equal(HttpStatusCode.Created, bobsOwn.StatusCode);
        var aliceList = await Call(HttpMethod.Get, "/api/v1/conversations", tenant, "alice");
        Assert.DoesNotContain("Di Bob", aliceList.Body);

        // Alice's conversation is intact: title, one line, nothing of the intruders.
        var intact = await Call(HttpMethod.Get, $"/api/v1/conversations/{id}", tenant, "alice");
        Assert.Equal(HttpStatusCode.OK, intact.Status);
        using var json2 = JsonDocument.Parse(intact.Body);
        Assert.Equal("Mia", json2.RootElement.GetProperty("conversation").GetProperty("title").GetString());
        Assert.Equal(["riga mia"], json2.RootElement.GetProperty("messages").EnumerateArray().Select(l => l.GetProperty("text").GetString()));
    }

    [Fact]
    public async Task EveryResponseOfThePersistedChatIsPrivateAndTheBodyIsBounded()
    {
        using var environment = new TemporaryEnvironment(Settings());
        using var host = Host();
        using var http = host.CreateClient();
        var tenant = "api-conv-cache-" + Guid.NewGuid().ToString("N");
        using (var denied = await Send(http, HttpMethod.Get, "/api/v1/conversations", tenant)) AssertPrivate(denied);
        using (var anonymous = await http.GetAsync("/api/v1/conversations"))
        {
            Assert.Equal(HttpStatusCode.Unauthorized, anonymous.StatusCode);
            AssertPrivate(anonymous);
        }
        using (await Grant(http, tenant, "assistant", "assistant.conversations")) { }
        Guid id;
        using (var created = await Send(http, HttpMethod.Post, "/api/v1/conversations", tenant, new { }))
        {
            AssertPrivate(created);
            using var json = await Json(created);
            id = json.RootElement.GetProperty("id").GetGuid();
        }

        // A body over the budget, a body of another type and one that is not an object never reach the handler.
        var path = $"/api/v1/conversations/{id}/messages";
        using (var big = await Send(http, HttpMethod.Post, path, tenant, new { role = "user", provenance = "user", text = new string('a', 70_000) }))
        {
            Assert.Equal(HttpStatusCode.RequestEntityTooLarge, big.StatusCode);
            AssertPrivate(big);
        }
        foreach (var method in new[] { HttpMethod.Post, HttpMethod.Patch })
        {
            using var request = new HttpRequestMessage(method, method == HttpMethod.Post ? path : $"/api/v1/conversations/{id}")
                { Content = new StringContent("title=x", Encoding.UTF8, "text/plain") };
            request.Headers.Add("X-Test-Tenant", tenant);
            request.Headers.Add("X-Test-Subject", "alice");
            using var response = await http.SendAsync(request);
            Assert.Equal(HttpStatusCode.UnsupportedMediaType, response.StatusCode);
            AssertPrivate(response);
        }
        using (var notAnObject = await Send(http, HttpMethod.Post, path, tenant, new[] { 1, 2, 3 }))
        {
            Assert.Equal(HttpStatusCode.BadRequest, notAnObject.StatusCode);
            AssertPrivate(notAnObject);
        }
        // Nothing was written by the refused requests.
        using var detail = await Send(http, HttpMethod.Get, $"/api/v1/conversations/{id}", tenant);
        AssertPrivate(detail);
        using var detailJson = await Json(detail);
        Assert.Equal(0, detailJson.RootElement.GetProperty("messages").GetArrayLength());
    }

    [Fact]
    public async Task NothingOfAConversationReachesTheLogs()
    {
        using var environment = new TemporaryEnvironment(Settings());
        var logs = new CapturedLogs();
        using var host = Host(logs);
        using var http = host.CreateClient();
        var tenant = "api-conv-logs-" + Guid.NewGuid().ToString("N");
        using (await Grant(http, tenant, "assistant", "assistant.conversations")) { }

        Guid id;
        using (var created = await Send(http, HttpMethod.Post, "/api/v1/conversations", tenant, new { title = "TITOLO-RISERVATO-QWX" }))
        {
            using var json = await Json(created);
            id = json.RootElement.GetProperty("id").GetGuid();
        }
        var lines = $"/api/v1/conversations/{id}/messages";
        using (await Send(http, HttpMethod.Post, lines, tenant, new { role = "user", provenance = "user", text = "TESTO-RISERVATO-QWX" })) { }
        // Refused and failing requests, with the secret in every place it could be echoed.
        using (await Send(http, HttpMethod.Post, lines, tenant, new { role = "user", provenance = "ai", text = "TESTO-RISERVATO-QWX" })) { }
        using (await Send(http, HttpMethod.Post, lines, tenant, new { role = "user", provenance = "user", text = "TESTO-RISERVATO-QWX\u202E" })) { }
        using (await Send(http, HttpMethod.Post, lines, tenant, new { role = 7, provenance = "user", text = "TESTO-RISERVATO-QWX" })) { }
        using (await Send(http, HttpMethod.Patch, $"/api/v1/conversations/{id}", tenant, new { title = "TITOLO-RISERVATO-QWX" + new string('x', 90) })) { }
        using (await Send(http, HttpMethod.Post, $"/api/v1/conversations/{Guid.NewGuid()}/messages", tenant, new { role = "user", provenance = "user", text = "TESTO-RISERVATO-QWX" })) { }
        using (await Send(http, HttpMethod.Get, $"/api/v1/conversations?before=TESTO-RISERVATO-QWX", tenant)) { }
        using (await Send(http, HttpMethod.Get, $"/api/v1/conversations/{id}", tenant)) { }
        using (await Send(http, HttpMethod.Post, lines, tenant, new { role = "user", provenance = "user", text = "TESTO-RISERVATO-QWX" }, "bob")) { }

        Assert.NotEmpty(logs.Entries);
        Assert.DoesNotContain(logs.Entries, entry => entry.Contains("RISERVATO-QWX", StringComparison.Ordinal));
    }

    [Fact]
    public async Task TheReceiptOfTheErasureCountsConversationsAndTheExportCarriesThemDecrypted()
    {
        using var environment = new TemporaryEnvironment(Settings());
        using var host = Host();
        using var http = host.CreateClient();
        var tenant = "api-conv-privacy-" + Guid.NewGuid().ToString("N");
        using (await Grant(http, tenant, "assistant", "assistant.conversations")) { }
        for (var i = 0; i < 2; i++)
        {
            using var created = await Send(http, HttpMethod.Post, "/api/v1/conversations", tenant, new { title = "Titolo " + i });
            using var json = await Json(created);
            using (await Send(http, HttpMethod.Post, $"/api/v1/conversations/{json.RootElement.GetProperty("id").GetGuid()}/messages", tenant,
                new { role = "user", provenance = "user", text = "Parola dell'utente " + i })) { }
        }

        using (var export = await Send(http, HttpMethod.Get, "/api/v1/privacy/export", tenant))
        {
            Assert.Equal(HttpStatusCode.OK, export.StatusCode);
            AssertPrivate(export);
            using var json = await Json(export);
            Assert.Equal(["Titolo 0", "Titolo 1"], json.RootElement.GetProperty("conversations").EnumerateArray().Select(c => c.GetProperty("title").GetString()));
            Assert.Equal(["Parola dell'utente 0", "Parola dell'utente 1"],
                json.RootElement.GetProperty("conversationMessages").EnumerateArray().Select(m => m.GetProperty("text").GetString()).Order());
        }
        using (var erase = await Send(http, HttpMethod.Post, "/api/v1/privacy/erase", tenant, new { confirmation = "ERASE_MY_DATA" }))
        {
            Assert.Equal(HttpStatusCode.OK, erase.StatusCode);
            using var json = await Json(erase);
            Assert.Equal(2, json.RootElement.GetProperty("deletedConversations").GetInt32());
        }
        using (var after = await Send(http, HttpMethod.Get, "/api/v1/privacy/export", tenant))
        {
            using var json = await Json(after);
            Assert.Equal(0, json.RootElement.GetProperty("conversations").GetArrayLength());
            Assert.Equal(0, json.RootElement.GetProperty("conversationMessages").GetArrayLength());
        }
    }

    [Fact]
    public async Task RevokingTheConsentThroughTheApiDeletesEveryConversationOfThatUserOnly()
    {
        using var environment = new TemporaryEnvironment(Settings());
        using var host = Host();
        using var http = host.CreateClient();
        var tenant = "api-conv-revoke-" + Guid.NewGuid().ToString("N");
        Guid aliceGrant;
        using (var grant = await Grant(http, tenant, "assistant", "assistant.conversations"))
        {
            using var json = await Json(grant);
            aliceGrant = json.RootElement.GetProperty("id").GetGuid();
        }
        using (await Grant(http, tenant, "assistant", "assistant.conversations", subject: "bob")) { }
        foreach (var subject in new[] { "alice", "bob" })
        {
            using var created = await Send(http, HttpMethod.Post, "/api/v1/conversations", tenant, new { title = "di " + subject }, subject);
            using var json = await Json(created);
            using (await Send(http, HttpMethod.Post, $"/api/v1/conversations/{json.RootElement.GetProperty("id").GetGuid()}/messages", tenant,
                new { role = "user", provenance = "user", text = "ciao" }, subject)) { }
        }

        using (var revoked = await Send(http, HttpMethod.Delete, $"/api/v1/consents/{aliceGrant}", tenant))
            Assert.Equal(HttpStatusCode.NoContent, revoked.StatusCode);
        using (var after = await Send(http, HttpMethod.Get, "/api/v1/conversations", tenant))
            Assert.Equal(HttpStatusCode.Forbidden, after.StatusCode);
        await using var admin = NpgsqlDataSource.Create(Environment.GetEnvironmentVariable("TAO_TEST_DB")!);
        await using var count = admin.CreateCommand(
            "SELECT (SELECT count(*) FROM conversations WHERE tenant_id = @t AND owner_sub = 'alice'), (SELECT count(*) FROM conversation_messages WHERE tenant_id = @t AND owner_sub = 'alice'), (SELECT count(*) FROM conversations WHERE tenant_id = @t AND owner_sub = 'bob')");
        count.Parameters.AddWithValue("t", tenant);
        await using var reader = await count.ExecuteReaderAsync();
        Assert.True(await reader.ReadAsync());
        Assert.Equal((0L, 0L, 1L), (reader.GetInt64(0), reader.GetInt64(1), reader.GetInt64(2)));
        using (var bobs = await Send(http, HttpMethod.Get, "/api/v1/conversations", tenant, subject: "bob"))
            Assert.Equal(HttpStatusCode.OK, bobs.StatusCode);
    }

    private static void AssertPrivate(HttpResponseMessage response)
    {
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        Assert.Equal("nosniff", Assert.Single(response.Headers.GetValues("X-Content-Type-Options")));
        Assert.Equal("no-referrer", Assert.Single(response.Headers.GetValues("Referrer-Policy")));
    }

    private static Task<HttpResponseMessage> Grant(HttpClient http, string tenant, string source, string purpose, string subject = "alice") =>
        Send(http, HttpMethod.Post, "/api/v1/consents", tenant, new
        {
            source, purpose, policyVersion = "conversations-v1", expiresAt = DateTimeOffset.UtcNow.AddDays(30), accepted = true
        }, subject);

    private static async Task<HttpResponseMessage> Send(HttpClient http, HttpMethod method, string url, string tenant,
        object? body = null, string subject = "alice")
    {
        using var request = new HttpRequestMessage(method, url) { Content = body is null ? null : JsonContent.Create(body) };
        request.Headers.Add("X-Test-Tenant", tenant);
        request.Headers.Add("X-Test-Subject", subject);
        return await http.SendAsync(request);
    }

    private static async Task<JsonDocument> Json(HttpResponseMessage response) =>
        JsonDocument.Parse(await response.Content.ReadAsStreamAsync());

    private static Dictionary<string, string?> Settings()
    {
        var migration = Environment.GetEnvironmentVariable("TAO_TEST_DB");
        var runtime = Environment.GetEnvironmentVariable("TAO_TEST_APP_DB");
        var retention = Environment.GetEnvironmentVariable("TAO_TEST_RETENTION_DB");
        var keyRing = Environment.GetEnvironmentVariable("TAO_TEST_KEYRING_FILE");
        Assert.False(string.IsNullOrWhiteSpace(migration));
        Assert.False(string.IsNullOrWhiteSpace(runtime));
        Assert.False(string.IsNullOrWhiteSpace(retention));
        Assert.False(string.IsNullOrWhiteSpace(keyRing));
        return new Dictionary<string, string?>
        {
            ["Database__ConnectionString"] = runtime,
            ["Database__MigrationConnectionString"] = migration,
            ["Database__RetentionConnectionString"] = retention,
            ["Crypto__KeyRingPath"] = keyRing,
            ["Auth__Issuer"] = "http://localhost:8081/realms/tao",
            ["Auth__Audience"] = "tao-api",
            ["Embeddings__Provider"] = "none",
            ["Tao__PublicBaseUrl"] = "https://tao.example.test",
            ["RateLimit__RequestsPerMinute"] = "1000",
            ["RateLimit__TenantRequestsPerMinute"] = "10000",
            ["Reminders__Dispatch"] = "false"
        };
    }

    private static WebApplicationFactory<Program> Host(CapturedLogs? logs = null) =>
        new WebApplicationFactory<Program>().WithWebHostBuilder(b =>
        {
            b.UseEnvironment("Development");
            if (logs is not null)
                b.ConfigureLogging(logging =>
                {
                    logging.SetMinimumLevel(LogLevel.Trace);
                    logging.AddProvider(new CapturingProvider(logs));
                });
            b.ConfigureTestServices(s => s.AddAuthentication(opt =>
                {
                    opt.DefaultAuthenticateScheme = Fixture.SchemeName;
                    opt.DefaultChallengeScheme = Fixture.SchemeName;
                })
                .AddScheme<AuthenticationSchemeOptions, Fixture>(Fixture.SchemeName, _ => { }));
        });

    private sealed class CapturedLogs
    {
        private readonly object _gate = new();
        private readonly List<string> _entries = [];
        public IReadOnlyList<string> Entries { get { lock (_gate) return _entries.ToArray(); } }
        public void Add(string entry) { lock (_gate) _entries.Add(entry); }
    }

    private sealed class CapturingProvider(CapturedLogs logs) : ILoggerProvider
    {
        public ILogger CreateLogger(string categoryName) => new Capture(logs, categoryName);
        public void Dispose() { }

        private sealed class Capture(CapturedLogs logs, string category) : ILogger
        {
            public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
            public bool IsEnabled(LogLevel logLevel) => true;

            public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
                Func<TState, Exception?, string> formatter)
            {
                var values = state is IEnumerable<KeyValuePair<string, object?>> pairs
                    ? string.Join(" ", pairs.Select(p => $"{p.Key}={p.Value}")) : "";
                logs.Add($"{category} {logLevel} {formatter(state, exception)} {values} {exception}");
            }
        }
    }

    private sealed class TemporaryEnvironment : IDisposable
    {
        private readonly Dictionary<string, string?> _old = [];

        public TemporaryEnvironment(IReadOnlyDictionary<string, string?> values)
        {
            foreach (var (key, value) in values)
            {
                _old[key] = Environment.GetEnvironmentVariable(key);
                Environment.SetEnvironmentVariable(key, value);
            }
        }

        public void Dispose()
        {
            foreach (var (key, value) in _old) Environment.SetEnvironmentVariable(key, value);
        }
    }

    private sealed class Fixture(IOptionsMonitor<AuthenticationSchemeOptions> options, ILoggerFactory logger, UrlEncoder encoder)
        : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
    {
        public const string SchemeName = "ConversationFixture";

        protected override Task<AuthenticateResult> HandleAuthenticateAsync()
        {
            var tenant = Request.Headers["X-Test-Tenant"].ToString();
            var subject = Request.Headers["X-Test-Subject"].ToString();
            if (string.IsNullOrWhiteSpace(tenant) || string.IsNullOrWhiteSpace(subject))
                return Task.FromResult(AuthenticateResult.NoResult());
            var identity = new ClaimsIdentity([new Claim("tenant_id", tenant), new Claim("sub", subject)], SchemeName);
            return Task.FromResult(AuthenticateResult.Success(new AuthenticationTicket(new ClaimsPrincipal(identity), SchemeName)));
        }
    }
}
