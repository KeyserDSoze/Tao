using System.Text.Json;
using Tao.Application;
using Tao.Application.Agents;
using Tao.Domain;
using Tao.Domain.Agents;

namespace Tao.Domain.Tests;

/// <summary>One call a scripted model received: who was asking (read from the system prompt) and what it was given.</summary>
internal sealed record RoomCall(AgentFunction Function, string System, string User, int MaxOutputTokens)
{
    private JsonElement? _data;
    public JsonElement Data => _data ??= JsonDocument.Parse(User).RootElement.Clone();
    public IReadOnlyList<JsonElement> Cards => Data.GetProperty("cards").EnumerateArray().ToArray();
    public IReadOnlyList<string> CardRefs => Cards.Select(c => c.GetProperty("ref").GetString()!).ToArray();
    public IReadOnlyList<JsonElement> Ideas =>
        Data.TryGetProperty("ideas", out var ideas) ? ideas.EnumerateArray().ToArray() : [];
}

/// <summary>A model that follows a script per function, records every call and can fail, wait or misreport usage.</summary>
internal sealed class ScriptedRoomModel : IChatModel
{
    private readonly object _gate = new();
    private readonly List<RoomCall> _calls = [];
    private int _inFlight;
    public bool Configured { get; set; } = true;
    public Func<RoomCall, string> Reply { get; set; } = RoomFixtures.WellBehaved;
    public Func<RoomCall, Exception?>? Fail { get; set; }
    public TimeSpan Delay { get; set; } = TimeSpan.Zero;
    public int? Prompt { get; set; }
    public int? Completion { get; set; }
    public int MaxInFlight { get; private set; }
    public bool IsConfigured => Configured;
    public string Model => "scripted-room-model";
    public IReadOnlyList<RoomCall> Calls { get { lock (_gate) return _calls.ToArray(); } }
    public IReadOnlyList<AgentFunction> Sequence => Calls.Select(c => c.Function).ToArray();

    public async Task<ChatCompletion> CompleteJsonAsync(IReadOnlyList<ChatMessage> messages, int maxOutputTokens,
        CancellationToken ct)
    {
        var call = new RoomCall(RoomFixtures.FunctionOf(messages[0].Content), messages[0].Content, messages[1].Content,
            maxOutputTokens);
        lock (_gate)
        {
            _calls.Add(call);
            MaxInFlight = Math.Max(MaxInFlight, ++_inFlight);
        }
        try
        {
            if (Delay > TimeSpan.Zero) await Task.Delay(Delay, ct);
            if (Fail?.Invoke(call) is { } failure) throw failure;
            return new ChatCompletion(Reply(call), Prompt, Completion);
        }
        finally
        {
            lock (_gate) _inFlight--;
        }
    }
}

internal sealed class RoomUsage : IAssistantUsageStore
{
    private readonly object _gate = new();
    private readonly Dictionary<(string, string, DateOnly), (int Calls, long Tokens)> _rows = [];
    public int ReserveAttempts { get; private set; }
    public int ReserveSuccesses { get; private set; }
    public List<long> TokenAdds { get; } = [];

    public void Seed(string tenant, string owner, DateOnly day, int calls, long tokens)
    {
        lock (_gate) _rows[(tenant, owner, day)] = (calls, tokens);
    }

    public Task<AssistantUsage> GetAsync(string tenantId, string ownerSubject, DateOnly day, CancellationToken ct)
    {
        lock (_gate)
        {
            var row = _rows.GetValueOrDefault((tenantId, ownerSubject, day));
            return Task.FromResult(new AssistantUsage(row.Calls, row.Tokens));
        }
    }

    public Task<bool> TryReserveCallAsync(string tenantId, string ownerSubject, DateOnly day, int maxCalls,
        CancellationToken ct, long maxTokens = long.MaxValue)
    {
        lock (_gate)
        {
            ReserveAttempts++;
            var row = _rows.GetValueOrDefault((tenantId, ownerSubject, day));
            if (row.Calls >= maxCalls || row.Tokens >= maxTokens) return Task.FromResult(false);
            _rows[(tenantId, ownerSubject, day)] = (row.Calls + 1, row.Tokens);
            ReserveSuccesses++;
            return Task.FromResult(true);
        }
    }

    public Task AddTokensAsync(string tenantId, string ownerSubject, DateOnly day, long tokens, CancellationToken ct)
    {
        lock (_gate)
        {
            var row = _rows.GetValueOrDefault((tenantId, ownerSubject, day));
            _rows[(tenantId, ownerSubject, day)] = (row.Calls, row.Tokens + tokens);
            TokenAdds.Add(tokens);
        }
        return Task.CompletedTask;
    }
}

internal sealed class RoomClock : TimeProvider
{
    private DateTimeOffset _now = RoomFixtures.Now;
    public override DateTimeOffset GetUtcNow() => _now;
    public void Set(DateTimeOffset value) => _now = value;
}

internal sealed class RoomConsent(params string[] purposes) : IConsentGuard
{
    public List<(string Source, string Purpose)> Checks { get; } = [];
    public bool Active { get; set; } = true;

    public Task EnsureActiveAsync(string tenantId, string ownerSubject, string source, string purpose, CancellationToken ct)
    {
        Checks.Add((source, purpose));
        var allowed = purposes.Length == 0 ? [ConsentGrant.AssistantAgents] : purposes;
        return Active && source == "assistant" && allowed.Contains(purpose)
            ? Task.CompletedTask : throw new ConsentRequiredException();
    }
}

internal sealed class RoomProvider : IConnectorProvider
{
    public static readonly Guid AccountId = Guid.Parse("11111111-2222-3333-4444-555555555555");
    public int Fetches;
    public IReadOnlyList<WorkItem> Items { get; set; } = RoomFixtures.Deck();
    public string Id => ConnectorProviders.Microsoft;
    public string DisplayName => "Microsoft 365";
    public bool IsConfigured => true;
    public IReadOnlyList<string> Capabilities => [];
    public Uri BuildAuthorizationUri(string state, string codeChallenge, Uri redirectUri) => redirectUri;
    public Task<OAuthTokens> ExchangeCodeAsync(string code, string codeVerifier, Uri redirectUri, CancellationToken ct) =>
        throw new NotSupportedException();
    public Task<OAuthTokens> RefreshAsync(string refreshToken, CancellationToken ct) => throw new NotSupportedException();
    public Task<ConnectedIdentity> GetIdentityAsync(string accessToken, CancellationToken ct) => throw new NotSupportedException();
    public Task CompleteTaskAsync(string accessToken, string externalTaskId, CancellationToken ct) => Task.CompletedTask;
    public Task RevokeAsync(OAuthTokens tokens, CancellationToken ct) => Task.CompletedTask;

    public Task<IReadOnlyList<WorkItem>> GetWorkItemsAsync(Guid accountId, ConnectedIdentity identity, string accessToken,
        DateTimeOffset from, DateTimeOffset to, IReadOnlySet<string> capabilities, CancellationToken ct)
    {
        Interlocked.Increment(ref Fetches);
        return Task.FromResult<IReadOnlyList<WorkItem>>(Items.Select(i => i with { AccountId = accountId }).ToArray());
    }
}

internal sealed class RoomAccountStore : IConnectorStore
{
    private readonly ConnectorCredentials _credentials = new(
        new OAuthTokens("access", "refresh", RoomFixtures.Now.AddHours(1), []), new ConnectedIdentity("me", "Alice", null));
    public Task SaveAuthorizationAsync(string t, string o, string p, byte[] h, string v, DateTimeOffset e, CancellationToken ct) =>
        Task.CompletedTask;
    public Task<PendingAuthorization?> ConsumeAuthorizationAsync(string t, string o, byte[] h, CancellationToken ct) =>
        Task.FromResult<PendingAuthorization?>(null);
    public Task<ConnectorAccountSummary> UpsertAccountAsync(string t, string o, string p, ConnectorCredentials c, CancellationToken ct) =>
        throw new NotSupportedException();
    public Task<IReadOnlyList<ConnectorAccountSummary>> ListAccountsAsync(string t, string o, CancellationToken ct) =>
        Task.FromResult<IReadOnlyList<ConnectorAccountSummary>>(
            [new(RoomProvider.AccountId, ConnectorProviders.Microsoft, "Alice", null, RoomFixtures.Now, [])]);
    public Task<RemovedConnectorAccount?> DeleteAccountAsync(string t, string o, Guid id, CancellationToken ct) =>
        Task.FromResult<RemovedConnectorAccount?>(null);
    public Task<ConnectorCredentials?> UseCredentialsAsync(string t, string o, Guid id,
        Func<ConnectorCredentials, CancellationToken, Task<ConnectorCredentials>> refresh, CancellationToken ct) =>
        Task.FromResult<ConnectorCredentials?>(_credentials);
}

internal sealed class RoomTriage : ITriageStore
{
    public Task<IReadOnlyDictionary<string, TriageRecord>> GetAsync(string t, string o, IReadOnlyCollection<string> keys,
        CancellationToken ct) =>
        Task.FromResult<IReadOnlyDictionary<string, TriageRecord>>(keys
            .Where(k => k.EndsWith(":done", StringComparison.Ordinal))
            .ToDictionary(k => k, _ => new TriageRecord(TriageDecision.Done, RoomFixtures.Now, null, false)));
    public Task SaveAsync(string t, string o, string key, TriageRecord record, CancellationToken ct) => Task.CompletedTask;
    public Task<TriageUndoOutcome> RemoveAsync(string t, string o, string key, CancellationToken ct) =>
        Task.FromResult(TriageUndoOutcome.NotFound);
    public Task AuditAsync(string t, string o, Guid a, string action, string outcome, CancellationToken ct) => Task.CompletedTask;
    public Task<IReadOnlyList<TriageRecord>> RecentAsync(string t, string o, DateTimeOffset since, CancellationToken ct) =>
        Task.FromResult<IReadOnlyList<TriageRecord>>([]);
}

internal static class RoomFixtures
{
    public const string Tenant = "t";
    public const string Owner = "alice";
    public const string Canary = "PWNED-7731";
    public static readonly DateTimeOffset Now = new(2026, 12, 23, 8, 0, 0, TimeSpan.Zero);
    public static readonly TimeZoneInfo Rome = TimeZoneInfo.FindSystemTimeZoneById("Europe/Rome");
    public static readonly DateOnly Day = new(2026, 12, 23);

    public static WorkItem Item(WorkItemKind kind, string id, string title, string? detail = null, string? who = null,
        DateTimeOffset? starts = null, DateTimeOffset? due = null, bool important = false) =>
        new(ConnectorProviders.Microsoft, RoomProvider.AccountId, kind, id, title, Detail: detail, Counterpart: who,
            StartsAt: starts, DueAt: due, Important: important, Unread: kind == WorkItemKind.Mail,
            WebLink: "https://outlook.example.test/item/" + id);

    public static IReadOnlyList<WorkItem> Deck() =>
    [
        Item(WorkItemKind.Task, "offer", "Inviare l'offerta a ACME", "Serve il listino 2026", "mario@work.example",
            due: Now.AddHours(2), important: true),
        Item(WorkItemKind.Event, "standup", "Standup di team", null, "Giulia Verdi", starts: Now.AddHours(3)),
        Item(WorkItemKind.Mail, "contract", "Contratto da firmare entro venerdì", "Ciao, in allegato il contratto.", "Marco Bianchi"),
        Item(WorkItemKind.Mail, "done", "Già fatto", "Archiviata")
    ];

    public static string KeyOf(string externalId, WorkItemKind kind = WorkItemKind.Task) =>
        WorkItemKey.Format(ConnectorProviders.Microsoft, RoomProvider.AccountId, kind, externalId);

    public static IReadOnlyList<RoomCard> Cards(params WorkItem[] items)
    {
        var all = (items.Length == 0 ? Deck().Take(3).ToArray() : items)
            .Select(i => new TodayItem(i.Key, i, 0, null)).ToArray();
        return RoomCards.Build(all[0], all.Skip(1).ToArray(), Rome, AssistantLanguages.Default);
    }

    public static RoomRun Run(IReadOnlyList<RoomCard>? cards = null, DeliberationRoom? room = null,
        RoomBudget? budget = null, AssistantLanguage? language = null) =>
        new(Tenant, Owner, Day, room ?? DeliberationRoom.Minimal(), budget ?? RoomBudget.Default,
            cards ?? Cards(), language ?? AssistantLanguages.Default, Now, Rome);

    public static DeliberationEngine Engine(ScriptedRoomModel model, RoomUsage? usage = null, AssistantBudget? budget = null,
        int maxConcurrency = 2) =>
        new(new SingleModelResolver(model), usage ?? new RoomUsage(), budget ?? new AssistantBudget(50, 1_000_000, 700),
            maxConcurrency);

    public static AgentFunction FunctionOf(string system)
    {
        foreach (var function in Enum.GetValues<AgentFunction>())
            if (system.Contains($"({function.ToString().ToLowerInvariant()})", StringComparison.Ordinal)) return function;
        throw new InvalidOperationException("The system prompt names no function.");
    }

    public static string Json(object value) => JsonSerializer.Serialize(value);

    /// <summary>A model that does what a good agent does: cites the cards it was given and nothing else.</summary>
    public static string WellBehaved(RoomCall call)
    {
        var refs = call.CardRefs;
        var ideas = call.Ideas.Select(i => (Id: i.GetProperty("id").GetString()!,
            Refs: i.GetProperty("refs").EnumerateArray().Select(r => r.GetString()!).ToArray())).ToArray();
        switch (call.Function)
        {
            case AgentFunction.Proposer:
                if (call.Data.TryGetProperty("previous", out _)) return Json(new { ideas = Array.Empty<object>() });
                return Json(new
                {
                    ideas = new[]
                    {
                        new { text = "Prepare the price list before the offer is due.", why = "The offer is due in two hours.",
                            risk = "It may take longer than planned.", refs = new[] { refs[0] } },
                        new { text = "Ask whether the stand-up can start later.", why = "It overlaps with the offer work.",
                            risk = "Others may not agree.", refs = refs.Take(2).ToArray() }
                    }
                });
            case AgentFunction.Challenger:
                return Json(new
                {
                    objections = ideas.Select(i => new { idea = i.Id, text = "It may collide with another commitment of the day.", refs = new[] { i.Refs[0] } })
                });
            case AgentFunction.Defender:
                return Json(new
                {
                    defences = ideas.Select(i => new { idea = i.Id, text = "Keep a short buffer before the next commitment.", refs = new[] { i.Refs[0] } })
                });
            case AgentFunction.Verifier:
                return Json(new
                {
                    checks = ideas.Select(i => new { idea = i.Id, supported = true, note = "Stated in the cited cards.", refs = new[] { i.Refs[0] } })
                });
            default:
                return Json(new
                {
                    verdicts = ideas.Select((i, n) => n < 2
                        ? (object)new { idea = i.Id, verdict = "surface", reason = "Solid and actionable.", rank = n + 1 }
                        : new { idea = i.Id, verdict = "drop", reason = "Not worth the attention today." })
                });
        }
    }
}
