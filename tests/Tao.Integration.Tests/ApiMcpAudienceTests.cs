using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;
using Microsoft.IdentityModel.Tokens;
using Xunit;

namespace Tao.Integration.Tests;

/// <summary>
/// B1: a bearer minted for MCP clients (audience <c>tao-mcp</c>) is a read-only credential. It is
/// accepted on /api/v1/mcp only; everywhere else the API answers 403. Real JwtBearer validation with
/// a static signing key: no authentication fixture is involved, so audience handling is exercised for real.
/// </summary>
[Collection("push-settings")]
public sealed class ApiMcpAudienceTests
{
    private const string Issuer = "http://localhost:8081/realms/tao";
    private const string ApiAudience = "tao-api";
    private const string McpAudience = "tao-mcp";
    private static readonly SymmetricSecurityKey SigningKey = new(Encoding.UTF8.GetBytes("test-signing-key-0123456789abcdef-0123456789"));

    [Fact]
    public async Task AnMcpOnlyTokenIsRefusedEverywhereExceptTheMcpEndpoint()
    {
        using var environment = new TemporaryEnvironment(Settings());
        using var host = Host();
        using var http = host.CreateClient();
        var tenant = "api-aud-" + Guid.NewGuid().ToString("N");
        var web = Token(tenant, "alice", ApiAudience);
        var mcp = Token(tenant, "alice", McpAudience);

        // The MCP client works on the MCP endpoint.
        using (var init = await Send(http, mcp, HttpMethod.Post, "/api/v1/mcp", Rpc("initialize", new
        {
            protocolVersion = "2025-06-18", capabilities = new { }, clientInfo = new { name = "t", version = "1" }
        })))
            Assert.Equal(HttpStatusCode.OK, init.StatusCode);
        using (var tools = await Send(http, mcp, HttpMethod.Post, "/api/v1/mcp", Rpc("tools/list")))
        {
            Assert.Equal(HttpStatusCode.OK, tools.StatusCode);
            Assert.Contains("get_today", await tools.Content.ReadAsStringAsync());
        }
        using (var denied = await Send(http, mcp, HttpMethod.Post, "/api/v1/mcp",
            Rpc("tools/call", new { name = "get_today", arguments = new { } })))
        {
            Assert.Equal(HttpStatusCode.OK, denied.StatusCode);
            Assert.Contains("consent_required", await denied.Content.ReadAsStringAsync());
        }

        // ...but it cannot grant itself consents, change settings, decide cards, erase or export.
        var consent = new
        {
            source = "mcp", purpose = "mcp.access", policyVersion = "mcp-v1",
            expiresAt = DateTimeOffset.UtcNow.AddDays(30), accepted = true
        };
        var assistant = new
        {
            source = "assistant", purpose = "assistant.briefing", policyVersion = "assistant-v1",
            expiresAt = DateTimeOffset.UtcNow.AddDays(30), accepted = true
        };
        foreach (var (method, url, body) in new (HttpMethod, string, object?)[]
        {
            (HttpMethod.Post, "/api/v1/consents", consent),
            (HttpMethod.Post, "/api/v1/consents", assistant),
            (HttpMethod.Get, "/api/v1/consents", null),
            (HttpMethod.Get, "/api/v1/consents/page", null),
            (HttpMethod.Delete, $"/api/v1/consents/{Guid.NewGuid()}", null),
            (HttpMethod.Put, "/api/v1/settings", new { tools = new { }, accounts = Array.Empty<object>(), agentMode = "read_only" }),
            (HttpMethod.Get, "/api/v1/settings", null),
            (HttpMethod.Post, "/api/v1/today/decisions", new { key = "x", decision = "done", applyToSource = true }),
            (HttpMethod.Delete, "/api/v1/today/decisions?key=x", null),
            (HttpMethod.Post, "/api/v1/today/briefing", new { }),
            (HttpMethod.Get, "/api/v1/today", null),
            (HttpMethod.Post, "/api/v1/privacy/erase", new { confirmation = "ERASE_MY_DATA" }),
            (HttpMethod.Get, "/api/v1/privacy/export", null),
            (HttpMethod.Post, "/api/v1/memories", new { }),
            (HttpMethod.Get, "/api/v1/memories", null),
            (HttpMethod.Get, "/api/v1/connectors", null),
            (HttpMethod.Post, "/api/v1/connectors/microsoft/authorize", new { }),
            (HttpMethod.Get, "/api/v1/integrations/catalog", null),
            (HttpMethod.Get, "/api/v1/assistant", null),
            (HttpMethod.Get, "/api/v1/push/subscriptions", null),
            (HttpMethod.Get, "/api/v1/reminders", null),
            (HttpMethod.Get, "/api/v1/privacy/mcp-access", null),
            (HttpMethod.Get, "/ready", null)
        })
        {
            using var response = await Send(http, mcp, method, url, body);
            Assert.True(response.StatusCode == HttpStatusCode.Forbidden, $"{method} {url} -> {(int)response.StatusCode}");
            if (url.StartsWith("/api/v1", StringComparison.Ordinal))
                Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        }

        // Nothing was granted or erased by the refused calls.
        using (var list = await Send(http, web, HttpMethod.Get, "/api/v1/consents"))
        {
            Assert.Equal(HttpStatusCode.OK, list.StatusCode);
            using var json = JsonDocument.Parse(await list.Content.ReadAsStreamAsync());
            Assert.Empty(json.RootElement.EnumerateArray());
        }
    }

    [Fact]
    public async Task WebTokensKeepWorkingEverywhereIncludingTheMcpEndpoint()
    {
        using var environment = new TemporaryEnvironment(Settings());
        using var host = Host();
        using var http = host.CreateClient();
        var tenant = "api-aud-" + Guid.NewGuid().ToString("N");
        var web = Token(tenant, "alice", ApiAudience);
        var both = Token(tenant, "bob", ApiAudience, McpAudience);

        foreach (var token in new[] { web, both })
        {
            using (var consents = await Send(http, token, HttpMethod.Get, "/api/v1/consents"))
                Assert.Equal(HttpStatusCode.OK, consents.StatusCode);
            using (var settings = await Send(http, token, HttpMethod.Get, "/api/v1/settings"))
                Assert.Equal(HttpStatusCode.OK, settings.StatusCode);
            using (var ready = await Send(http, token, HttpMethod.Get, "/ready"))
                Assert.Equal(HttpStatusCode.OK, ready.StatusCode);
            using (var mcp = await Send(http, token, HttpMethod.Post, "/api/v1/mcp", Rpc("tools/list")))
                Assert.Equal(HttpStatusCode.OK, mcp.StatusCode);
        }
        using (var grant = await Send(http, web, HttpMethod.Post, "/api/v1/consents", new
        {
            source = "mcp", purpose = "mcp.access", policyVersion = "mcp-v1",
            expiresAt = DateTimeOffset.UtcNow.AddDays(30), accepted = true
        }))
            Assert.Equal(HttpStatusCode.Created, grant.StatusCode);
    }

    [Fact]
    public async Task TokensForAnotherAudienceOrWithoutSignatureAreStillRejected()
    {
        using var environment = new TemporaryEnvironment(Settings());
        using var host = Host();
        using var http = host.CreateClient();
        var tenant = "api-aud-" + Guid.NewGuid().ToString("N");

        using (var foreign = await Send(http, Token(tenant, "alice", "somebody-else"), HttpMethod.Post, "/api/v1/mcp", Rpc("ping")))
            Assert.Equal(HttpStatusCode.Unauthorized, foreign.StatusCode);
        using (var other = await Send(http, Token(tenant, "alice", "somebody-else"), HttpMethod.Get, "/api/v1/consents"))
            Assert.Equal(HttpStatusCode.Unauthorized, other.StatusCode);
        using (var anonymous = await Send(http, null, HttpMethod.Post, "/api/v1/mcp", Rpc("ping")))
            Assert.Equal(HttpStatusCode.Unauthorized, anonymous.StatusCode);
    }

    [Fact]
    public void TheMcpAudienceMustDifferFromTheApiAudience()
    {
        var settings = Settings();
        settings["Auth__McpAudience"] = ApiAudience;
        using var environment = new TemporaryEnvironment(settings);
        using var host = Host();
        Assert.Throws<InvalidOperationException>(() => host.CreateClient());
    }

    private static object Rpc(string method, object? parameters = null) =>
        parameters is null ? new { jsonrpc = "2.0", id = 1, method } : new { jsonrpc = "2.0", id = 1, method, @params = parameters };

    private static string Token(string tenant, string subject, params string[] audiences) =>
        new JsonWebTokenHandler().CreateToken(new SecurityTokenDescriptor
        {
            Issuer = Issuer,
            Expires = DateTime.UtcNow.AddMinutes(10),
            SigningCredentials = new SigningCredentials(SigningKey, SecurityAlgorithms.HmacSha256),
            Claims = new Dictionary<string, object>
            {
                ["sub"] = subject, ["tenant_id"] = tenant, ["aud"] = audiences
            }
        });

    private static async Task<HttpResponseMessage> Send(HttpClient http, string? token, HttpMethod method, string url,
        object? body = null)
    {
        using var request = new HttpRequestMessage(method, url) { Content = body is null ? null : JsonContent.Create(body) };
        if (token is not null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        return await http.SendAsync(request);
    }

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

    private static WebApplicationFactory<Program> Host() => new WebApplicationFactory<Program>().WithWebHostBuilder(b =>
    {
        b.UseEnvironment("Development");
        b.ConfigureTestServices(services => services.Configure<JwtBearerOptions>(JwtBearerDefaults.AuthenticationScheme,
            options => options.Configuration = new OpenIdConnectConfiguration
            {
                Issuer = Issuer,
                SigningKeys = { SigningKey }
            }));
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
}
