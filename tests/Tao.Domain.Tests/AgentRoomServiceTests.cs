using System.Text.Json;
using Tao.Application;
using Tao.Application.Agents;
using Tao.Domain;
using Tao.Domain.Agents;
using Xunit;
using static Tao.Domain.Tests.RoomFixtures;

namespace Tao.Domain.Tests;

/// <summary>The use case: consent first, the card is found server side, nothing the client says reaches the model.</summary>
public sealed class AgentRoomServiceTests
{
    private sealed record Rig(RoomService Service, ScriptedRoomModel Model, RoomConsent Consent, RoomProvider Provider,
        RoomUsage Usage, RoomClock Clock);

    private static Rig Create(ScriptedRoomModel? model = null, RoomConsent? consent = null, AssistantBudget? budget = null,
        RoomBudget? roomBudget = null)
    {
        model ??= new ScriptedRoomModel();
        consent ??= new RoomConsent();
        var clock = new RoomClock();
        var provider = new RoomProvider();
        var usage = new RoomUsage();
        var assistantBudget = budget ?? new AssistantBudget(20, 200_000, 700);
        var connectors = new ConnectorService([provider], new RoomAccountStore(), clock,
            new ConnectorSettings(new Uri("https://tao.example.test/connections/callback")));
        var today = new TodayService(connectors, new RoomTriage(), clock);
        var models = new SingleModelResolver(model);
        var engine = new DeliberationEngine(models, usage, assistantBudget);
        return new Rig(new RoomService(today, models, consent, usage, assistantBudget, DeliberationRoom.Minimal(),
            roomBudget ?? RoomBudget.Default, engine, clock), model, consent, provider, usage, clock);
    }

    private static RoomRequest Request(string? key = null, AssistantLanguage? language = null) =>
        new(key ?? KeyOf("offer"), Now.AddHours(-8), Now.AddHours(16), Rome, language ?? AssistantLanguages.Default);

    [Fact]
    public async Task WithoutTheAgentsConsentNothingIsFetchedNorSent()
    {
        var rig = Create(consent: new RoomConsent { Active = false });
        await Assert.ThrowsAsync<ConsentRequiredException>(() => rig.Service.RunAsync(Tenant, Owner, Request(), default));
        Assert.Empty(rig.Model.Calls);
        Assert.Equal(0, rig.Provider.Fetches);
        Assert.Equal(0, rig.Usage.ReserveAttempts);
        Assert.Equal([("assistant", "assistant.agents")], rig.Consent.Checks);
    }

    [Theory]
    [InlineData(ConsentGrant.AssistantBriefing)]
    [InlineData(ConsentGrant.MemoryCapture)]
    [InlineData(ConsentGrant.McpAccess)]
    public async Task AnotherPurposesConsentDoesNotAuthorizeTheRoom(string purpose)
    {
        var rig = Create(consent: new RoomConsent(purpose));
        await Assert.ThrowsAsync<ConsentRequiredException>(() => rig.Service.RunAsync(Tenant, Owner, Request(), default));
        Assert.Empty(rig.Model.Calls);
    }

    [Fact]
    public async Task AnUnconfiguredModelIsReportedBeforeConsentAndNothingIsCounted()
    {
        var rig = Create(new ScriptedRoomModel { Configured = false });
        await Assert.ThrowsAsync<AssistantNotConfiguredException>(() => rig.Service.RunAsync(Tenant, Owner, Request(), default));
        Assert.Empty(rig.Consent.Checks);
        Assert.Equal(0, rig.Usage.ReserveAttempts);
        Assert.Equal(0, rig.Provider.Fetches);
    }

    [Theory]
    [InlineData("")]
    [InlineData("not-a-key")]
    [InlineData("microsoft:zz:task:x")]
    public async Task AMalformedKeyIsRejectedBeforeAnythingHappens(string key)
    {
        var rig = Create();
        var error = await Assert.ThrowsAsync<ArgumentException>(() => rig.Service.RunAsync(Tenant, Owner, Request(key), default));
        Assert.Equal("invalid_item", error.Message);
        Assert.Empty(rig.Model.Calls);
        Assert.Equal(0, rig.Provider.Fetches);
    }

    [Fact]
    public async Task AKeyThatIsNotInTheUsersSnapshotIsNotFoundAndNothingIsSent()
    {
        var rig = Create();
        // Well formed, but not one of the actor's cards: another user's card looks exactly like this.
        var foreign = WorkItemKey.Format(ConnectorProviders.Microsoft, Guid.NewGuid(), WorkItemKind.Task, "offer");
        await Assert.ThrowsAsync<RoomCardNotFoundException>(() => rig.Service.RunAsync(Tenant, Owner, Request(foreign), default));
        await Assert.ThrowsAsync<RoomCardNotFoundException>(() => rig.Service.RunAsync(Tenant, Owner, Request(KeyOf("ghost")), default));
        Assert.Empty(rig.Model.Calls);
        Assert.Equal(0, rig.Usage.ReserveAttempts);
    }

    [Fact]
    public async Task TheCardIsTheOneTheServerFoundNotAnythingTheClientSays()
    {
        var rig = Create();
        var outcome = await rig.Service.RunAsync(Tenant, Owner, Request(), default);

        // c1 is the focus card, found by key in the snapshot; the others are open cards of the same day.
        Assert.Equal(KeyOf("offer"), outcome.Cards[0].Key);
        Assert.Equal(["c1", "c2", "c3"], outcome.Cards.Select(c => c.Ref));
        var proposer = rig.Model.Calls.Single(c => c.Function == AgentFunction.Proposer);
        Assert.Equal("Inviare l'offerta a ACME", proposer.Cards[0].GetProperty("title").GetString());
        Assert.Equal("mario", proposer.Cards[0].GetProperty("who").GetString());
        Assert.DoesNotContain("Già fatto", proposer.User);   // a card already decided is not context
        Assert.Equal(3, outcome.CardsSent);
    }

    [Fact]
    public async Task AnyDeckCardCanBeTheFocusAndTheContextIsBounded()
    {
        var rig = Create();
        rig.Provider.Items = Enumerable.Range(1, 30)
            .Select(i => Item(WorkItemKind.Mail, "m" + i, "Messaggio " + i, "Testo " + i, "Persona " + i)).ToArray();
        var outcome = await rig.Service.RunAsync(Tenant, Owner, Request(KeyOf("m17", WorkItemKind.Mail)), default);
        Assert.Equal(KeyOf("m17", WorkItemKind.Mail), outcome.Cards[0].Key);
        Assert.Equal(1 + RoomCards.MaxContextCards, outcome.Cards.Count);
        Assert.Equal(outcome.Cards.Count, outcome.Cards.Select(c => c.Key).Distinct().Count());
    }

    [Fact]
    public async Task WhatLeavesTaoIsMinimized()
    {
        var rig = Create();
        rig.Provider.Items =
        [
            Item(WorkItemKind.Task, "L|secret-id-42", "Rinnovare il dominio", "Vedi https://registrar.example/renew?token=abc123",
                "ufficio@work.example", due: Now.AddHours(1)),
            Item(WorkItemKind.Mail, "m-9f8e", "Fattura n. 118", "IBAN IT60X0542811101000000123456", "Contabilità <conta@work.example>")
        ];
        await rig.Service.RunAsync(Tenant, Owner, Request(KeyOf("L|secret-id-42")), default);

        var sent = string.Join('\n', rig.Model.Calls.Select(c => c.System + "\n" + c.User));
        Assert.DoesNotContain("@", sent);
        Assert.DoesNotContain("http", sent, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("secret-id", sent);
        Assert.DoesNotContain("IT60X", sent);
        Assert.DoesNotContain("registrar", sent);
        Assert.DoesNotContain(RoomProvider.AccountId.ToString("N"), sent);
        Assert.DoesNotContain("microsoft:", sent);
        Assert.Contains("ufficio", sent);
        Assert.Contains("[link]", sent);
        Assert.Contains("[iban]", sent);
    }

    [Fact]
    public async Task TheLanguageIsFromTheClosedListAndDatesAreGregorian()
    {
        var rig = Create();
        await rig.Service.RunAsync(Tenant, Owner, Request(language: AssistantLanguages.Find("th")), default);
        Assert.All(rig.Model.Calls, c => Assert.Contains("Write every text in Thai", c.System));
        Assert.DoesNotContain("2569", string.Join('\n', rig.Model.Calls.Select(c => c.User)));
    }

    [Fact]
    public async Task TheRoomIsBilledAgainstTheSameDailyBudgetAsTheBriefing()
    {
        var rig = Create(budget: new AssistantBudget(DailyCalls: 6, DailyTokens: 1_000_000, MaxOutputTokens: 700));
        var first = await rig.Service.RunAsync(Tenant, Owner, Request(), default);
        Assert.Equal(5, first.Usage.Calls);
        // Only one call is left today: the room cannot even start a second time... it starts, then stops.
        var second = await rig.Service.RunAsync(Tenant, Owner, Request(), default);
        Assert.Equal((RoomStop.Budget, 1), (second.StoppedBy, second.Counts.Calls));
        await Assert.ThrowsAsync<AssistantBudgetExceededException>(() => rig.Service.RunAsync(Tenant, Owner, Request(), default));
        Assert.Equal(6, rig.Model.Calls.Count);
        Assert.Equal(6, rig.Usage.ReserveSuccesses);
    }

    [Fact]
    public async Task TheBudgetDayIsTheUtcDayAndNotTheClientsLocalDay()
    {
        var rig = Create(budget: new AssistantBudget(DailyCalls: 5, DailyTokens: 1_000_000, MaxOutputTokens: 700));
        await rig.Service.RunAsync(Tenant, Owner, Request(), default);
        await Assert.ThrowsAsync<AssistantBudgetExceededException>(() => rig.Service.RunAsync(Tenant, Owner, Request(), default));
        // 23:30 UTC is already the next day in Rome, but the budget row is still today's.
        rig.Clock.Set(new DateTimeOffset(2026, 12, 23, 23, 30, 0, TimeSpan.Zero));
        await Assert.ThrowsAsync<AssistantBudgetExceededException>(() => rig.Service.RunAsync(Tenant, Owner, Request(), default));
        rig.Clock.Set(new DateTimeOffset(2026, 12, 24, 0, 30, 0, TimeSpan.Zero));
        Assert.Equal(5, (await rig.Service.RunAsync(Tenant, Owner, Request(), default)).Usage.Calls);
    }

    [Fact]
    public async Task ThePreviewTellsTheCostWithoutCallingTheModelOrCountingAnything()
    {
        var rig = Create();
        var preview = await rig.Service.PreviewAsync(Tenant, Owner, Request(), default);

        Assert.Empty(rig.Model.Calls);
        Assert.Equal(0, rig.Usage.ReserveAttempts);
        Assert.Equal((5, 1, 5), (preview.Estimate.Calls, preview.Estimate.Rounds, preview.Estimate.Agents));
        Assert.Equal(["brainstormer", "devils-advocate", "commitments-defender", "evidence-verifier", "twin-decider"],
            preview.Agents.Select(a => a.Id));
        Assert.Equal((3, "scripted-room-model", true, false), (preview.CardsSent, preview.Model, preview.FitsToday, preview.ConsentRequired));
        Assert.Equal((0, 20), (preview.Usage.Calls, preview.Usage.CallsLimit));

        // The estimate is an upper bound of the real run.
        var outcome = await rig.Service.RunAsync(Tenant, Owner, Request(), default);
        Assert.True(preview.Estimate.Calls >= outcome.Counts.Calls);
        Assert.True(preview.Estimate.Tokens >= outcome.Counts.Tokens);
    }

    [Fact]
    public async Task ThePreviewSaysWhenConsentIsMissingOrTheDayIsTooFullButNeverFetchesForNothing()
    {
        var rig = Create(consent: new RoomConsent { Active = false }, budget: new AssistantBudget(4, 200_000, 700));
        var preview = await rig.Service.PreviewAsync(Tenant, Owner, Request(), default);
        Assert.True(preview.ConsentRequired);
        Assert.False(preview.FitsToday);
        Assert.Empty(rig.Model.Calls);

        await Assert.ThrowsAsync<RoomCardNotFoundException>(() => rig.Service.PreviewAsync(Tenant, Owner, Request(KeyOf("ghost")), default));
        var off = Create(new ScriptedRoomModel { Configured = false });
        await Assert.ThrowsAsync<AssistantNotConfiguredException>(() => off.Service.PreviewAsync(Tenant, Owner, Request(), default));
    }

    [Fact]
    public async Task ARunOutcomeCanBeSerializedWithoutTheKeysOfCardsThatWereNotSent()
    {
        var rig = Create();
        var outcome = await rig.Service.RunAsync(Tenant, Owner, Request(), default);
        var json = JsonSerializer.Serialize(outcome);
        Assert.DoesNotContain(KeyOf("done"), json);
        Assert.DoesNotContain(KeyOf("done", WorkItemKind.Mail), json);
        Assert.Equal("AI", JsonDocument.Parse(json).RootElement.GetProperty("Label").GetString());
    }
}
