using System.Text.Json;
using System.Text.Json.Nodes;
using Tao.Application;
using Tao.Domain;
using Xunit;

namespace Tao.Domain.Tests;

/// <summary>
/// What leaves Tao through the MCP server reaches another party's AI, so it follows the same rule as the daily plan:
/// title, times, a reduced counterpart, state and kind, plus a short preview; never a link, an address, a bank detail,
/// an IP, the provider's identifiers or the card key. Everything that does go out passes through the one redaction rule.
/// </summary>
public sealed class McpMinimizationTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 23, 8, 0, 0, TimeSpan.Zero);
    private static readonly Guid AccountId = Guid.Parse("11111111-2222-3333-4444-555555555555");
    private static readonly McpCaller Alice = new("tenant-1", "alice");
    private const string ZeroWidthSpace = "\u200B";

    private static readonly string[] Forbidden =
    [
        "http", "https", "://", "@", "(at)", "evil", "example.test", "pay.", "10.0.0.1", "IT60", "0542811101", "teams.",
        "AAMkAGI2", "secret-id", "mailto", "microsoft:", "L|T1", "11111111", "work.example", "boss"
    ];

    private static IReadOnlyList<WorkItem> DirtyCards() =>
    [
        new(ConnectorProviders.Microsoft, AccountId, WorkItemKind.Mail, "AAMkAGI2-secret-id",
            "Fattura da saldare su https://pay.evil.test/x?t=1 entro domani",
            Detail: "Bonifico a IT60X0542811101000000123456, scrivi a boss(at)evil[.]com o vai su evil.com/login, server 10.0.0.1:8080",
            Counterpart: "Mario Rossi <mario@example.test>", Unread: true, Important: true,
            WebLink: "https://outlook.example.test/mail/AAMkAGI2-secret-id"),
        new(ConnectorProviders.Microsoft, AccountId, WorkItemKind.Chat, "19:secret-id@thread.v2",
            "Messaggio dal gruppo", Detail: "ciao, guarda www.evil.com/promo", Counterpart: "Anna",
            WebLink: "https://teams.example.test/l/message/19:abcd"),
        new(ConnectorProviders.Microsoft, AccountId, WorkItemKind.Event, "ev-1", "Riunione ACME",
            Counterpart: "organizer@example.test", StartsAt: Now.AddHours(2), EndsAt: Now.AddHours(3)),
        new(ConnectorProviders.Microsoft, AccountId, WorkItemKind.Task, "L|T1", "evil" + ZeroWidthSpace + ".com/login ｅｖｉｌ．ｃｏｍ/x",
            DueAt: Now.AddHours(1), Counterpart: "www.evil.com/login@x.test"),
        new(ConnectorProviders.Microsoft, AccountId, WorkItemKind.Mail, "long-1", new string('T', 500),
            Detail: new string('d', 1000), Counterpart: new string('C', 500))
    ];

    private static (GetTodayTool Today, ListConnectionsTool Connections) Tools(IReadOnlyList<WorkItem>? cards = null)
    {
        var clock = new FixedClock();
        var connectors = new ConnectorService([new ScriptedProvider(cards ?? DirtyCards())], new OneAccountStore(), clock,
            new ConnectorSettings(new Uri("https://tao.example.test/connections/callback")));
        return (new GetTodayTool(new TodayService(connectors, new NoTriage(), clock), clock),
            new ListConnectionsTool(connectors));
    }

    private static IEnumerable<string> Strings(JsonNode? node) => node switch
    {
        JsonObject o => o.SelectMany(p => new[] { p.Key }.Concat(Strings(p.Value))),
        JsonArray a => a.SelectMany(Strings),
        JsonValue v when v.TryGetValue<string>(out var s) => [s],
        _ => []
    };

    private static void AssertNothingOutboundLeaves(McpToolResult result)
    {
        var everything = new[] { result.Text }.Concat(Strings(result.Structured)).ToList();
        foreach (var text in everything)
        foreach (var word in Forbidden)
            Assert.False(text.Contains(word, StringComparison.OrdinalIgnoreCase), $"'{word}' leaked in: {text}");
    }

    [Fact]
    public async Task TheDayReachesAnotherAiWithoutLinksAddressesBankDetailsIpsOrProviderIdentifiers()
    {
        var (today, _) = Tools();
        var result = await today.CallAsync(default, Alice, default);

        Assert.False(result.IsError);
        AssertNothingOutboundLeaves(result);
        var items = result.Structured!["items"]!.AsArray();
        Assert.Equal(5, items.Count);
        Assert.Equal(5, result.Items);
    }

    [Fact]
    public async Task OnlyTheMinimizedFieldsOfACardAreReturned()
    {
        var (today, _) = Tools();
        var result = await today.CallAsync(default, Alice, default);

        var allowed = new[]
        {
            "ref", "kind", "title", "counterpart", "preview", "startsAt", "endsAt", "dueAt", "important", "unread",
            "priority", "decision"
        }.Order().ToArray();
        foreach (var item in result.Structured!["items"]!.AsArray())
            Assert.Equal(allowed, item!.AsObject().Select(p => p.Key).Order().ToArray());
        // The reference is only a position in this answer, never the card key nor the provider's identifier.
        Assert.Equal(["c1", "c2", "c3", "c4", "c5"],
            result.Structured["items"]!.AsArray().Select(i => i!["ref"]!.GetValue<string>()).Order());
    }

    [Fact]
    public async Task WhatIsUsefulToTheOtherAiSurvivesTheRedaction()
    {
        var (today, _) = Tools();
        var result = await today.CallAsync(default, Alice, default);

        var items = result.Structured!["items"]!.AsArray().Select(i => i!.AsObject()).ToList();
        var meeting = items.Single(i => i["kind"]!.GetValue<string>() == "event");
        Assert.Equal("Riunione ACME", meeting["title"]!.GetValue<string>());
        Assert.Equal("organizer", meeting["counterpart"]!.GetValue<string>());
        Assert.Equal("2026-12-23T10:00:00Z", meeting["startsAt"]!.GetValue<string>());
        Assert.Equal("2026-12-23T11:00:00Z", meeting["endsAt"]!.GetValue<string>());

        var invoice = items.Single(i => i["title"]!.GetValue<string>().StartsWith("Fattura", StringComparison.Ordinal));
        Assert.Equal("Fattura da saldare su [link] entro domani", invoice["title"]!.GetValue<string>());
        Assert.Equal("Mario Rossi <[email]>", invoice["counterpart"]!.GetValue<string>());
        Assert.Contains("[iban]", invoice["preview"]!.GetValue<string>());
        Assert.True(invoice["important"]!.GetValue<bool>());
        Assert.True(invoice["unread"]!.GetValue<bool>());
        Assert.Equal("mail", invoice["kind"]!.GetValue<string>());
        Assert.Contains("Fattura da saldare su [link] entro domani | Mario Rossi <[email]>", result.Text);
    }

    [Fact]
    public async Task EveryFieldIsCappedInLength()
    {
        var (today, _) = Tools();
        var result = await today.CallAsync(default, Alice, default);

        var bulky = result.Structured!["items"]!.AsArray().Select(i => i!.AsObject())
            .Single(i => i["title"]!.GetValue<string>().StartsWith("TTTT", StringComparison.Ordinal));
        Assert.True(bulky["title"]!.GetValue<string>().Length <= 200);
        Assert.True(bulky["counterpart"]!.GetValue<string>().Length <= 80);
        Assert.True(bulky["preview"]!.GetValue<string>().Length <= 140);
    }

    [Fact]
    public async Task ConnectedAccountsShowNeitherTheirAddressNorTheirInternalId()
    {
        var (today, connections) = Tools();
        var day = await today.CallAsync(default, Alice, default);
        foreach (var account in day.Structured!["accounts"]!.AsArray())
            Assert.Equal(["displayName", "provider", "status"], account!.AsObject().Select(p => p.Key).Order());

        var result = await connections.CallAsync(default, Alice, default);
        AssertNothingOutboundLeaves(result);
        var accounts = result.Structured!["accounts"]!.AsArray();
        var only = Assert.Single(accounts)!.AsObject();
        Assert.Equal(["connectedAt", "displayName", "provider"], only.Select(p => p.Key).Order());
        Assert.Equal("Alice ([email])", only["displayName"]!.GetValue<string>());
        Assert.Equal(1, result.Items);
    }

    [Fact]
    public async Task ToolsThatReturnCountsOrACatalogReportHowManyItemsLeft()
    {
        var clock = new FixedClock();
        var connectors = new ConnectorService([new ScriptedProvider(DirtyCards())], new OneAccountStore(), clock,
            new ConnectorSettings(new Uri("https://tao.example.test/connections/callback")));
        var recap = await new GetRecapTool(new TodayService(connectors, new NoTriage(), clock))
            .CallAsync(JsonDocument.Parse("""{"days":2}""").RootElement, Alice, default);
        Assert.Equal(2, recap.Items);
        var catalog = await new ListIntegrationsTool().CallAsync(default, Alice, default);
        Assert.Equal(IntegrationCatalog.Entries.Count, catalog.Items);
    }

    private sealed class FixedClock : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => Now;
    }

    private sealed class ScriptedProvider(IReadOnlyList<WorkItem> cards) : IConnectorProvider
    {
        public string Id => ConnectorProviders.Microsoft;
        public string DisplayName => "Microsoft 365";
        public bool IsConfigured => true;
        public IReadOnlyList<string> Capabilities => [];
        public Uri BuildAuthorizationUri(string state, string codeChallenge, Uri redirectUri) => redirectUri;
        public Task<OAuthTokens> ExchangeCodeAsync(string code, string codeVerifier, Uri redirectUri, CancellationToken ct) =>
            throw new NotSupportedException();
        public Task<OAuthTokens> RefreshAsync(string refreshToken, CancellationToken ct) => throw new NotSupportedException();
        public Task<ConnectedIdentity> GetIdentityAsync(string accessToken, CancellationToken ct) =>
            throw new NotSupportedException();
        public Task CompleteTaskAsync(string accessToken, string externalTaskId, CancellationToken ct) => Task.CompletedTask;
        public Task RevokeAsync(OAuthTokens tokens, CancellationToken ct) => Task.CompletedTask;

        public Task<IReadOnlyList<WorkItem>> GetWorkItemsAsync(Guid accountId, ConnectedIdentity identity,
            string accessToken, DateTimeOffset from, DateTimeOffset to, IReadOnlySet<string> capabilities,
            CancellationToken ct) =>
            Task.FromResult<IReadOnlyList<WorkItem>>(cards.Select(c => c with { AccountId = accountId }).ToArray());
    }

    private sealed class OneAccountStore : IConnectorStore
    {
        private readonly ConnectorCredentials _credentials = new(
            new OAuthTokens("access", "refresh", Now.AddHours(1), []),
            new ConnectedIdentity("work-1", "Alice (alice@work.example)", "alice@work.example"));

        public Task SaveAuthorizationAsync(string t, string o, string p, byte[] h, string v, DateTimeOffset e,
            CancellationToken ct) => Task.CompletedTask;
        public Task<PendingAuthorization?> ConsumeAuthorizationAsync(string t, string o, byte[] h, CancellationToken ct) =>
            Task.FromResult<PendingAuthorization?>(null);
        public Task<ConnectorAccountSummary> UpsertAccountAsync(string t, string o, string p, ConnectorCredentials c,
            CancellationToken ct) => throw new NotSupportedException();
        public Task<IReadOnlyList<ConnectorAccountSummary>> ListAccountsAsync(string t, string o, CancellationToken ct) =>
            Task.FromResult<IReadOnlyList<ConnectorAccountSummary>>(
                [new(AccountId, ConnectorProviders.Microsoft, "Alice (alice@work.example)", "alice@work.example", Now, [])]);
        public Task<RemovedConnectorAccount?> DeleteAccountAsync(string t, string o, Guid id, CancellationToken ct) =>
            Task.FromResult<RemovedConnectorAccount?>(null);
        public Task<ConnectorCredentials?> UseCredentialsAsync(string t, string o, Guid id,
            Func<ConnectorCredentials, CancellationToken, Task<ConnectorCredentials>> refresh, CancellationToken ct) =>
            Task.FromResult<ConnectorCredentials?>(_credentials);
    }

    private sealed class NoTriage : ITriageStore
    {
        public Task<IReadOnlyDictionary<string, TriageRecord>> GetAsync(string t, string o,
            IReadOnlyCollection<string> keys, CancellationToken ct) =>
            Task.FromResult<IReadOnlyDictionary<string, TriageRecord>>(new Dictionary<string, TriageRecord>());
        public Task SaveAsync(string t, string o, string key, TriageRecord record, CancellationToken ct) => Task.CompletedTask;
        public Task<TriageUndoOutcome> RemoveAsync(string t, string o, string key, CancellationToken ct) =>
            Task.FromResult(TriageUndoOutcome.NotFound);
        public Task AuditAsync(string t, string o, Guid a, string action, string outcome, CancellationToken ct) =>
            Task.CompletedTask;
        public Task<IReadOnlyList<TriageRecord>> RecentAsync(string t, string o, DateTimeOffset since, CancellationToken ct) =>
            Task.FromResult<IReadOnlyList<TriageRecord>>([]);
    }
}
