using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;
using Microsoft.IdentityModel.Tokens;
using Npgsql;
using Tao.Application;
using Tao.Domain;
using Xunit;

namespace Tao.Integration.Tests;

/// <summary>
/// The MCP server end to end, with real JwtBearer validation and real PostgreSQL: what another AI receives carries no
/// link, address, bank detail, IP or provider identifier, and every call to a tool, refused or not, leaves a content-free
/// line that only its owner can read, through the API token and not through the MCP one.
/// </summary>
[Collection("push-settings")]
public sealed class ApiMcpAccessTests
{
    private const string Issuer = "http://localhost:8081/realms/tao";
    private const string ApiAudience = "tao-api";
    private const string McpAudience = "tao-mcp";
    private const string HistoryPath = "/api/v1/privacy/mcp-access";
    private static readonly SymmetricSecurityKey SigningKey = new(Encoding.UTF8.GetBytes("test-signing-key-0123456789abcdef-0123456789"));

    private static readonly string[] Forbidden =
    [
        "http", "://", "@", "(at)", "evil", "example.test", "10.0.0.1", "IT60", "0542811101", "teams.",
        "AAMkAGI2", "secret-id", "mailto", "microsoft:", "L|T1", "work.example", "boss"
    ];

    [Fact]
    public async Task AnMcpClientGetsMinimizedCardsAndEveryCallLeavesAContentFreeLineItsOwnerCanRead()
    {
        using var environment = new TemporaryEnvironment(Settings());
        using var host = Host(new ScriptedProvider());
        using var http = host.CreateClient();
        var tenant = "mcp-acc-" + Guid.NewGuid().ToString("N");
        var web = Token(tenant, "alice", [ApiAudience], "tao-web");
        var mcp = Token(tenant, "alice", [McpAudience], "claude-desktop");

        using (var empty = await Send(http, web, HttpMethod.Get, HistoryPath))
        {
            Assert.Equal(HttpStatusCode.OK, empty.StatusCode);
            Assert.Equal("no-store", empty.Headers.CacheControl?.ToString());
            using var json = await Json(empty);
            Assert.Empty(json.RootElement.GetProperty("items").EnumerateArray());
        }

        // A call before the user allowed it: refused, and still on the record.
        using (var refused = await Send(http, mcp, HttpMethod.Post, "/api/v1/mcp", Call("get_today")))
            Assert.Contains("consent_required", await refused.Content.ReadAsStringAsync());

        await ConnectAccountAsync(http, web);
        using (var consent = await Send(http, web, HttpMethod.Post, "/api/v1/consents", new
        {
            source = "mcp", purpose = "mcp.access", policyVersion = "mcp-v1",
            expiresAt = DateTimeOffset.UtcNow.AddDays(30), accepted = true
        }))
            Assert.Equal(HttpStatusCode.Created, consent.StatusCode);

        string day;
        using (var response = await Send(http, mcp, HttpMethod.Post, "/api/v1/mcp", Call("get_today")))
        {
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            day = await response.Content.ReadAsStringAsync();
        }
        AssertNothingOutbound(day);
        using (var json = JsonDocument.Parse(day))
        {
            var result = json.RootElement.GetProperty("result");
            Assert.False(result.GetProperty("isError").GetBoolean());
            var items = result.GetProperty("structuredContent").GetProperty("items").EnumerateArray().ToList();
            Assert.Equal(4, items.Count);
            Assert.All(items, i => Assert.Equal(
                ["counterpart", "decision", "dueAt", "endsAt", "important", "kind", "preview", "priority", "ref", "startsAt", "title", "unread"],
                i.EnumerateObject().Select(p => p.Name).Order()));
            Assert.Contains(items, i => i.GetProperty("title").GetString() == "Fattura da saldare su [link] entro domani");
            Assert.Contains(items, i => i.GetProperty("counterpart").GetString() == "organizer");
        }
        using (var connections = await Send(http, mcp, HttpMethod.Post, "/api/v1/mcp", Call("list_connections")))
            AssertNothingOutbound(await connections.Content.ReadAsStringAsync());
        using (var bad = await Send(http, mcp, HttpMethod.Post, "/api/v1/mcp", Call("get_recap", new { days = "many" })))
            Assert.Contains("invalid_arguments", await bad.Content.ReadAsStringAsync());
        using (var unknown = await Send(http, mcp, HttpMethod.Post, "/api/v1/mcp", Call("delete_everything")))
            Assert.Contains("unknown_tool", await unknown.Content.ReadAsStringAsync());
        using (var list = await Send(http, mcp, HttpMethod.Post, "/api/v1/mcp", Rpc("tools/list")))
            Assert.Equal(HttpStatusCode.OK, list.StatusCode);

        string history;
        using (var response = await Send(http, web, HttpMethod.Get, HistoryPath))
        {
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
            history = await response.Content.ReadAsStringAsync();
        }
        using (var json = JsonDocument.Parse(history))
        {
            var lines = json.RootElement.GetProperty("items").EnumerateArray().ToList();
            // Newest first: the invalid call, the connections, the day, the refusal. The handshake and the unknown tool leave nothing.
            Assert.Equal([("get_recap", "error", 0), ("list_connections", "ok", 1), ("get_today", "ok", 4), ("get_today", "consent_required", 0)],
                lines.Select(l => (l.GetProperty("tool").GetString()!, l.GetProperty("outcome").GetString()!, l.GetProperty("itemCount").GetInt32())));
            Assert.All(lines, l =>
            {
                Assert.Equal("claude-desktop", l.GetProperty("clientId").GetString());
                Assert.Equal(["clientId", "id", "itemCount", "occurredAt", "outcome", "tool"],
                    l.EnumerateObject().Select(p => p.Name).Order());
                Assert.True(l.GetProperty("occurredAt").GetDateTimeOffset() > DateTimeOffset.UtcNow.AddMinutes(-5));
            });
            Assert.Equal(JsonValueKind.Null, json.RootElement.GetProperty("nextCursor").ValueKind);
        }
        AssertNothingOutbound(history);
        Assert.DoesNotContain("Fattura", history);
        Assert.DoesNotContain("Riunione", history);

        // What is stored is the same: a handful of facts, no text.
        await using var admin = NpgsqlDataSource.Create(Environment.GetEnvironmentVariable("TAO_TEST_DB")!);
        await using var rows = admin.CreateCommand(
            "SELECT string_agg(a::text, ' ') FROM mcp_access_audit a WHERE tenant_id = @tenant");
        rows.Parameters.AddWithValue("tenant", tenant);
        var stored = (string)(await rows.ExecuteScalarAsync())!;
        AssertNothingOutbound(stored);
        Assert.DoesNotContain("Fattura", stored);
    }

    [Fact]
    public async Task TheClientIsTheTokensAndTheHistoryIsPagedAndPrivateToItsOwner()
    {
        using var environment = new TemporaryEnvironment(Settings());
        using var host = Host(new ScriptedProvider());
        using var http = host.CreateClient();
        var tenant = "mcp-acc-" + Guid.NewGuid().ToString("N");
        var aliceWeb = Token(tenant, "alice", [ApiAudience], "tao-web");
        var aliceMcp = Token(tenant, "alice", [McpAudience], "claude-desktop");
        var bobWeb = Token(tenant, "bob", [ApiAudience], "tao-web");
        var bobMcp = Token(tenant, "bob", [McpAudience], null, clientIdClaim: "bobs-agent");
        var anonymousMcp = Token(tenant, "carol", [McpAudience], null);

        foreach (var token in new[] { aliceMcp, aliceMcp, aliceMcp, bobMcp, anonymousMcp })
            using (var call = await Send(http, token, HttpMethod.Post, "/api/v1/mcp", Call("list_integrations")))
                Assert.Equal(HttpStatusCode.OK, call.StatusCode);
        // A client cannot name itself: nothing in the request counts, only the token.
        using (var forged = await Send(http, aliceMcp, HttpMethod.Post, "/api/v1/mcp?client_id=forged&azp=forged",
            Call("list_integrations", null, new { client_id = "forged", azp = "forged", clientId = "forged" })))
            Assert.Equal(HttpStatusCode.OK, forged.StatusCode);

        var seen = new List<string>();
        string? cursor = null;
        do
        {
            using var page = await Send(http, aliceWeb, HttpMethod.Get,
                HistoryPath + "?limit=2" + (cursor is null ? "" : "&before=" + Uri.EscapeDataString(cursor)));
            Assert.Equal(HttpStatusCode.OK, page.StatusCode);
            Assert.Equal("no-store", page.Headers.CacheControl?.ToString());
            using var json = await Json(page);
            var items = json.RootElement.GetProperty("items").EnumerateArray().ToList();
            Assert.True(items.Count <= 2);
            seen.AddRange(items.Select(i => i.GetProperty("id").GetString()!));
            cursor = json.RootElement.GetProperty("nextCursor").GetString();
        } while (cursor is not null);
        Assert.Equal(4, seen.Count);
        Assert.Equal(4, seen.Distinct().Count());

        using (var bob = await Send(http, bobWeb, HttpMethod.Get, HistoryPath))
        {
            using var json = await Json(bob);
            var line = Assert.Single(json.RootElement.GetProperty("items").EnumerateArray());
            Assert.Equal("bobs-agent", line.GetProperty("clientId").GetString());
        }
        using (var carol = await Send(http, Token(tenant, "carol", [ApiAudience]), HttpMethod.Get, HistoryPath))
        {
            using var json = await Json(carol);
            Assert.Equal("", Assert.Single(json.RootElement.GetProperty("items").EnumerateArray()).GetProperty("clientId").GetString());
        }
        using (var otherTenant = await Send(http, Token(tenant + "-other", "alice", [ApiAudience]), HttpMethod.Get, HistoryPath))
        {
            using var json = await Json(otherTenant);
            Assert.Empty(json.RootElement.GetProperty("items").EnumerateArray());
        }
        using (var alice = await Send(http, aliceWeb, HttpMethod.Get, HistoryPath + "?limit=50"))
        {
            using var json = await Json(alice);
            Assert.Equal(["claude-desktop"], json.RootElement.GetProperty("items").EnumerateArray()
                .Select(i => i.GetProperty("clientId").GetString()!).Distinct());
        }

        foreach (var bad in new[] { "?limit=0", "?limit=51", "?limit=abc", "?before=nonsense", "?limit=-3" })
        {
            using var response = await Send(http, aliceWeb, HttpMethod.Get, HistoryPath + bad);
            Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
            Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
            Assert.DoesNotContain("claude-desktop", await response.Content.ReadAsStringAsync());
        }
    }

    [Fact]
    public async Task TheHistoryIsOnlyForTheApiTokenAndTheMcpPathDoesNotServeIt()
    {
        using var environment = new TemporaryEnvironment(Settings());
        using var host = Host(new ScriptedProvider());
        using var http = host.CreateClient();
        var tenant = "mcp-acc-" + Guid.NewGuid().ToString("N");
        var mcp = Token(tenant, "alice", [McpAudience], "claude-desktop");

        // An MCP client cannot read, or learn anything from, the history of its own accesses.
        using (var denied = await Send(http, mcp, HttpMethod.Get, HistoryPath))
        {
            Assert.Equal(HttpStatusCode.Forbidden, denied.StatusCode);
            Assert.Equal("no-store", denied.Headers.CacheControl?.ToString());
            Assert.Empty(await denied.Content.ReadAsStringAsync());
        }
        using (var anonymous = await Send(http, null, HttpMethod.Get, HistoryPath))
        {
            Assert.Equal(HttpStatusCode.Unauthorized, anonymous.StatusCode);
            Assert.Equal("no-store", anonymous.Headers.CacheControl?.ToString());
        }
        // The history is not under the MCP path (that one belongs to the MCP token's own protocol)...
        using (var under = await Send(http, Token(tenant, "alice", [ApiAudience]), HttpMethod.Get, "/api/v1/mcp/access"))
            Assert.Equal(HttpStatusCode.NotFound, under.StatusCode);
        // ...and it only answers GET.
        foreach (var method in new[] { HttpMethod.Post, HttpMethod.Put, HttpMethod.Delete })
        {
            using var response = await Send(http, Token(tenant, "alice", [ApiAudience]), method, HistoryPath,
                method == HttpMethod.Delete ? null : new { });
            Assert.True(response.StatusCode is HttpStatusCode.MethodNotAllowed or HttpStatusCode.NotFound, method.ToString());
        }
    }

    private static void AssertNothingOutbound(string text)
    {
        foreach (var word in Forbidden)
            Assert.False(text.Contains(word, StringComparison.OrdinalIgnoreCase), $"'{word}' leaked in: {text}");
    }

    private static async Task ConnectAccountAsync(HttpClient http, string web)
    {
        string state;
        using (var start = await Send(http, web, HttpMethod.Post, "/api/v1/connectors/microsoft/authorize", new { }))
        {
            Assert.Equal(HttpStatusCode.OK, start.StatusCode);
            using var json = await Json(start);
            state = System.Web.HttpUtility.ParseQueryString(new Uri(json.RootElement.GetProperty("authorizationUrl").GetString()!).Query)["state"]!;
        }
        using var complete = await Send(http, web, HttpMethod.Post, "/api/v1/connectors/complete", new { state, code = "code-1" });
        Assert.Equal(HttpStatusCode.OK, complete.StatusCode);
    }

    private static object Rpc(string method, object? parameters = null) =>
        parameters is null ? new { jsonrpc = "2.0", id = 1, method } : new { jsonrpc = "2.0", id = 1, method, @params = parameters };

    private static object Call(string tool, object? arguments = null, object? meta = null) =>
        Rpc("tools/call", new { name = tool, arguments = arguments ?? new { }, _meta = meta });

    private static string Token(string tenant, string subject, string[] audiences, string? authorizedParty = null,
        string? clientIdClaim = null)
    {
        var claims = new Dictionary<string, object> { ["sub"] = subject, ["tenant_id"] = tenant, ["aud"] = audiences };
        if (authorizedParty is not null) claims["azp"] = authorizedParty;
        if (clientIdClaim is not null) claims["client_id"] = clientIdClaim;
        return new JsonWebTokenHandler().CreateToken(new SecurityTokenDescriptor
        {
            Issuer = Issuer,
            Expires = DateTime.UtcNow.AddMinutes(10),
            SigningCredentials = new SigningCredentials(SigningKey, SecurityAlgorithms.HmacSha256),
            Claims = claims
        });
    }

    private static async Task<HttpResponseMessage> Send(HttpClient http, string? token, HttpMethod method, string url,
        object? body = null)
    {
        using var request = new HttpRequestMessage(method, url) { Content = body is null ? null : JsonContent.Create(body) };
        if (token is not null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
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
            ["Auth__Issuer"] = Issuer,
            ["Auth__Audience"] = ApiAudience,
            ["Embeddings__Provider"] = "none",
            ["Tao__PublicBaseUrl"] = "https://tao.example.test",
            ["RateLimit__RequestsPerMinute"] = "500",
            ["RateLimit__TenantRequestsPerMinute"] = "1000",
            ["Reminders__Dispatch"] = "false"
        };
    }

    private static WebApplicationFactory<Program> Host(ScriptedProvider provider) =>
        new WebApplicationFactory<Program>().WithWebHostBuilder(b =>
        {
            b.UseEnvironment("Development");
            b.ConfigureTestServices(services =>
            {
                services.RemoveAll<IConnectorProvider>();
                services.AddSingleton<IConnectorProvider>(provider);
                services.Configure<JwtBearerOptions>(JwtBearerDefaults.AuthenticationScheme,
                    options => options.Configuration = new OpenIdConnectConfiguration
                    {
                        Issuer = Issuer,
                        SigningKeys = { SigningKey }
                    });
            });
        });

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
            foreach (var (key, value) in _old)
                Environment.SetEnvironmentVariable(key, value);
        }
    }

    /// <summary>A provider whose cards are full of what must never reach another AI.</summary>
    private sealed class ScriptedProvider : IConnectorProvider
    {
        public string Id => ConnectorProviders.Microsoft;
        public string DisplayName => "Microsoft 365";
        public bool IsConfigured => true;
        public IReadOnlyList<string> Capabilities => ["tasks.complete"];

        public Uri BuildAuthorizationUri(string state, string codeChallenge, Uri redirectUri) =>
            new("https://login.example.test/authorize?state=" + Uri.EscapeDataString(state));

        public Task<OAuthTokens> ExchangeCodeAsync(string code, string codeVerifier, Uri redirectUri, CancellationToken ct) =>
            Task.FromResult(new OAuthTokens("access", "refresh", DateTimeOffset.UtcNow.AddHours(1), ["Tasks.ReadWrite"]));

        public Task<OAuthTokens> RefreshAsync(string refreshToken, CancellationToken ct) =>
            ExchangeCodeAsync("", "", new Uri("https://tao.example.test/"), ct);

        public Task<ConnectedIdentity> GetIdentityAsync(string accessToken, CancellationToken ct) =>
            Task.FromResult(new ConnectedIdentity("work-1", "Alice alice@work.example", "alice@work.example"));

        public Task<IReadOnlyList<WorkItem>> GetWorkItemsAsync(Guid accountId, ConnectedIdentity identity,
            string accessToken, DateTimeOffset from, DateTimeOffset to, IReadOnlySet<string> capabilities,
            CancellationToken ct)
        {
            var now = DateTimeOffset.UtcNow;
            return Task.FromResult<IReadOnlyList<WorkItem>>(
            [
                new(Id, accountId, WorkItemKind.Mail, "AAMkAGI2-secret-id", "Fattura da saldare su https://pay.evil.test/x?t=1 entro domani",
                    Detail: "Bonifico a IT60X0542811101000000123456, scrivi a boss(at)evil[.]com o vai su evil.com/login, server 10.0.0.1:8080",
                    Counterpart: "Mario Rossi <mario@example.test>", Unread: true, Important: true,
                    WebLink: "https://outlook.example.test/mail/AAMkAGI2-secret-id"),
                new(Id, accountId, WorkItemKind.Chat, "19:secret-id@thread.v2", "Messaggio dal gruppo",
                    Detail: "ciao, guarda www.evil.com/promo", Counterpart: "Anna", WebLink: "https://teams.example.test/l/message/19:abcd"),
                new(Id, accountId, WorkItemKind.Event, "ev-1", "Riunione ACME", Counterpart: "organizer@example.test",
                    StartsAt: now.AddHours(2), EndsAt: now.AddHours(3)),
                new(Id, accountId, WorkItemKind.Task, "L|T1", "Preventivo", DueAt: now.AddHours(1))
            ]);
        }

        public Task CompleteTaskAsync(string accessToken, string externalTaskId, CancellationToken ct) => Task.CompletedTask;
        public Task RevokeAsync(OAuthTokens tokens, CancellationToken ct) => Task.CompletedTask;
    }
}
