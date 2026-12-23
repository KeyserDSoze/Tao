using System.Text.Json;
using Tao.Application;
using Tao.Application.Agents;
using Tao.Domain.Agents;
using Xunit;
using static Tao.Domain.Tests.RoomFixtures;

namespace Tao.Domain.Tests;

/// <summary>The metabolism of the room: an estimate before the run, a hard budget during it, honest partial outcomes.</summary>
public sealed class AgentRoomBudgetTests
{
    [Fact]
    public void TheBudgetIsValidated()
    {
        Assert.Equal((12, 24_000L, 1), (RoomBudget.Default.MaxCalls, RoomBudget.Default.MaxTokens, RoomBudget.Default.MaxRounds));
        Assert.Throws<ArgumentException>(() => new RoomBudget(0, 10_000, 1));
        Assert.Throws<ArgumentException>(() => new RoomBudget(5, 10, 1));
        Assert.Throws<ArgumentException>(() => new RoomBudget(5, 10_000, 0));
        Assert.Throws<ArgumentException>(() => new RoomBudget(5, 10_000, RoomBudget.MaxRoundsLimit + 1));
        Assert.Throws<ArgumentException>(() => new RoomBudget(RoomBudget.MaxCallsLimit + 1, 10_000, 1));
    }

    [Fact]
    public void TheEstimateComesFromTheRosterAndTheRoundsBeforeAnyCall()
    {
        var one = RoomEstimator.Estimate(DeliberationRoom.Minimal(), RoomBudget.Default, Cards(), AssistantLanguages.Default,
            new AssistantBudget(20, 200_000, 700));
        Assert.Equal((5, 1, 5), (one.Calls, one.Rounds, one.Agents));
        Assert.True(one.Tokens > 1000);

        var three = RoomEstimator.Estimate(DeliberationRoom.Minimal(), new RoomBudget(30, 100_000, 3), Cards(),
            AssistantLanguages.Default, new AssistantBudget(20, 200_000, 700));
        Assert.Equal((15, 3), (three.Calls, three.Rounds));
        Assert.True(three.Tokens > one.Tokens * 2);

        // The call cap bounds the estimate too.
        var capped = RoomEstimator.Estimate(DeliberationRoom.Minimal(), new RoomBudget(3, 100_000, 3), Cards(),
            AssistantLanguages.Default, new AssistantBudget(20, 200_000, 700));
        Assert.Equal(3, capped.Calls);
        Assert.True(capped.Tokens < three.Tokens);

        // A smaller answer cap lowers it.
        var terse = RoomEstimator.Estimate(DeliberationRoom.Minimal(), RoomBudget.Default, Cards(), AssistantLanguages.Default,
            new AssistantBudget(20, 200_000, 100));
        Assert.True(terse.Tokens < one.Tokens);
    }

    [Fact]
    public void TheDefaultRunBudgetCoversTheWorstCaseOfAFullDeck()
    {
        var full = Enumerable.Range(1, 1 + RoomCards.MaxContextCards).Select(i =>
            Item(WorkItemKind.Mail, "m" + i, new string('t', 400), new string('p', 400), new string('w', 200),
                starts: Now.AddHours(i), due: Now.AddHours(i + 1), important: true)).ToArray();
        var estimate = RoomEstimator.Estimate(DeliberationRoom.Minimal(), RoomBudget.Default, Cards(full),
            AssistantLanguages.Default, new AssistantBudget(20, 200_000, 700));
        Assert.Equal(5, estimate.Calls);
        Assert.True(estimate.Tokens <= RoomBudget.Default.MaxTokens, $"{estimate.Tokens} > {RoomBudget.Default.MaxTokens}");
        Assert.True(estimate.Tokens <= 200_000 / 4, "one room should not eat more than a quarter of the daily tokens");
    }

    [Theory]
    [InlineData(1)]
    [InlineData(2)]
    [InlineData(3)]
    public async Task TheEstimateIsNeverBelowWhatTheRunReallySpends(int rounds)
    {
        var budget = new RoomBudget(40, 400_000, rounds);
        var model = new ScriptedRoomModel
        {
            // The busiest well-behaved room: every round brings fresh ideas.
            Reply = call => call.Function == AgentFunction.Proposer
                ? Json(new { ideas = Enumerable.Range(1, 4).Select(n => new { text = $"Idea {n} of round {call.Data.GetProperty("round").GetInt32()}.", why = new string('w', 150), risk = new string('r', 100), refs = new[] { "c1", "c2" } }) })
                : WellBehaved(call)
        };
        var run = Run(budget: budget);
        var outcome = await Engine(model).RunAsync(run, default);
        var estimate = RoomEstimator.Estimate(run.Room, budget, run.Cards, run.Language, new AssistantBudget(50, 1_000_000, 700));

        Assert.True(estimate.Calls >= outcome.Counts.Calls, $"{estimate.Calls} < {outcome.Counts.Calls}");
        Assert.True(estimate.Tokens >= outcome.Counts.Tokens, $"{estimate.Tokens} < {outcome.Counts.Tokens}");
    }

    [Fact]
    public async Task TheRunBudgetStopsTheRoomWithAPartialOutcomeAndNoCallBeyondTheCap()
    {
        var model = new ScriptedRoomModel();
        var usage = new RoomUsage();
        var outcome = await Engine(model, usage).RunAsync(Run(budget: new RoomBudget(3, 100_000, 1)), default);

        Assert.Equal(3, model.Calls.Count);
        Assert.Equal((RoomStop.Budget, true, 3), (outcome.StoppedBy, outcome.Partial, outcome.Counts.Calls));
        Assert.Equal(3, usage.ReserveSuccesses);
        // The ideas of the proposer survive but nobody decided on them: they are not shown as chosen.
        Assert.Equal(2, outcome.Ideas.Count);
        Assert.All(outcome.Ideas, i => Assert.Null(i.Verdict));
        Assert.All(outcome.Ideas, i => Assert.Null(i.VerdictBy));
        Assert.All(outcome.Ideas, i => Assert.Equal(IdeaStatus.Proposed, i.Status));
        Assert.Equal("AI", outcome.Label);
    }

    [Fact]
    public async Task TheDailyCallBudgetEndingMidRunGivesAPartialOutcomeNeverMoreCalls()
    {
        var model = new ScriptedRoomModel();
        var usage = new RoomUsage();
        // Two calls left today: the proposer and one reviewer fit, the rest do not.
        usage.Seed(Tenant, Owner, Day, calls: 18, tokens: 0);
        var outcome = await Engine(model, usage, new AssistantBudget(20, 1_000_000, 700)).RunAsync(Run(), default);

        Assert.Equal(2, model.Calls.Count);
        Assert.Equal(2, usage.ReserveSuccesses);
        Assert.True(usage.ReserveAttempts > usage.ReserveSuccesses);
        Assert.Equal((RoomStop.Budget, true, 2), (outcome.StoppedBy, outcome.Partial, outcome.Counts.Calls));
        Assert.Equal(20, outcome.Usage.Calls);
        Assert.Equal(20, outcome.Usage.CallsLimit);
        Assert.NotEmpty(outcome.Trace);
    }

    [Fact]
    public async Task AnExhaustedDailyBudgetBeforeTheFirstCallIsAnErrorNotAnOutcome()
    {
        var model = new ScriptedRoomModel();
        var usage = new RoomUsage();
        usage.Seed(Tenant, Owner, Day, calls: 20, tokens: 0);
        await Assert.ThrowsAsync<AssistantBudgetExceededException>(() =>
            Engine(model, usage, new AssistantBudget(20, 1_000_000, 700)).RunAsync(Run(), default));
        Assert.Empty(model.Calls);

        usage.Seed(Tenant, Owner, Day, calls: 0, tokens: 1_000_000);
        await Assert.ThrowsAsync<AssistantBudgetExceededException>(() =>
            Engine(model, usage, new AssistantBudget(20, 1_000_000, 700)).RunAsync(Run(), default));
        Assert.Empty(model.Calls);
    }

    [Fact]
    public async Task TheDailyTokenBudgetEndingMidRunStopsTheRoom()
    {
        var model = new ScriptedRoomModel { Prompt = 3_000, Completion = 1_000 };
        var usage = new RoomUsage();
        var outcome = await Engine(model, usage, new AssistantBudget(50, 6_000, 700)).RunAsync(Run(), default);
        // After the second call 8000 tokens are spent, over 6000: nothing else starts.
        Assert.True(model.Calls.Count < 5);
        Assert.Equal(RoomStop.Budget, outcome.StoppedBy);
        Assert.True(outcome.Partial);
    }

    [Fact]
    public async Task ARunTokenCapKeepsProjectedSpendUnderTheCap()
    {
        var model = new ScriptedRoomModel { Prompt = 900, Completion = 300 };
        var outcome = await Engine(model).RunAsync(Run(budget: new RoomBudget(12, 4_000, 1)), default);
        Assert.Equal(RoomStop.Budget, outcome.StoppedBy);
        Assert.True(outcome.Counts.Tokens <= 4_000);
        Assert.True(model.Calls.Count < 5);
    }

    [Fact]
    public async Task EveryCallReservesOneCallAndAddsItsTokensAfterwards()
    {
        var model = new ScriptedRoomModel { Prompt = 700, Completion = 300 };
        var usage = new RoomUsage();
        var outcome = await Engine(model, usage).RunAsync(Run(), default);

        Assert.Equal(5, usage.ReserveSuccesses);
        Assert.Equal(5, usage.TokenAdds.Count);
        Assert.All(usage.TokenAdds, t => Assert.Equal(1_000, t));
        Assert.Equal(5_000, outcome.Counts.Tokens);
        Assert.Equal((5, 5_000L), (outcome.Usage.Calls, outcome.Usage.Tokens));
    }

    [Fact]
    public async Task WhenTheProviderReportsNoUsageTokensAreEstimatedFromTheText()
    {
        var model = new ScriptedRoomModel();
        var outcome = await Engine(model).RunAsync(Run(), default);
        var chars = model.Calls.Sum(c => c.System.Length + c.User.Length);
        Assert.True(outcome.Counts.Tokens >= chars / 4 / 2);
        Assert.True(outcome.Counts.Tokens > 0);
    }

    [Fact]
    public async Task TheOperatorsAnswerCapAppliesToEveryAgent()
    {
        var model = new ScriptedRoomModel();
        await Engine(model, budget: new AssistantBudget(50, 1_000_000, 150)).RunAsync(Run(), default);
        Assert.All(model.Calls, c => Assert.True(c.MaxOutputTokens <= 150));
        Assert.Contains(model.Calls, c => c.MaxOutputTokens == 150);
    }

    [Fact]
    public async Task AFailureAfterTheFirstReplyGivesAPartialOutcomeWithAStableCodeAndNoProviderContent()
    {
        var model = new ScriptedRoomModel
        {
            Fail = call => call.Function == AgentFunction.Verifier
                ? new InvalidOperationException("provider said: secret upstream detail sk-123") : null
        };
        var usage = new RoomUsage();
        var outcome = await Engine(model, usage).RunAsync(Run(), default);

        Assert.Equal((RoomStop.Error, true, "model_error"), (outcome.StoppedBy, outcome.Partial, outcome.ErrorCode));
        Assert.DoesNotContain("secret upstream", JsonSerializer.Serialize(outcome));
        Assert.DoesNotContain(model.Calls, c => c.Function == AgentFunction.Decider);
        // A failed call still counts as a call, but adds no tokens.
        Assert.Equal(4, usage.ReserveSuccesses);
        Assert.Equal(3, usage.TokenAdds.Count);
        Assert.Equal(2, outcome.Ideas.Count);
    }

    [Fact]
    public async Task AProviderCodeIsKeptAndAFailureOfTheFirstCallIsAnException()
    {
        var model = new ScriptedRoomModel { Fail = _ => new AssistantUnavailableException("model_rate_limited") };
        var error = await Assert.ThrowsAsync<AssistantUnavailableException>(() => Engine(model).RunAsync(Run(), default));
        Assert.Equal("model_rate_limited", error.Code);

        var later = new ScriptedRoomModel
        {
            Fail = call => call.Function == AgentFunction.Decider ? new AssistantUnavailableException("model_unreachable") : null
        };
        var outcome = await Engine(later).RunAsync(Run(), default);
        Assert.Equal("model_unreachable", outcome.ErrorCode);
    }

    [Fact]
    public async Task CancellationIsNotSwallowed()
    {
        using var cts = new CancellationTokenSource();
        var model = new ScriptedRoomModel { Delay = TimeSpan.FromSeconds(5) };
        var task = Engine(model).RunAsync(Run(), cts.Token);
        cts.CancelAfter(50);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => task);
    }

    [Fact]
    public void TheUsageDayIsTheUtcDayWhateverTheTimeZoneOfTheClient()
    {
        // 23:30 UTC is already the next day in Rome: the budget row must not follow it (ADR 0107 amendment).
        Assert.Equal(new DateOnly(2026, 12, 23), RoomUsageDay.Of(new DateTimeOffset(2026, 12, 23, 23, 30, 0, TimeSpan.Zero)));
        Assert.Equal(new DateOnly(2026, 12, 23), RoomUsageDay.Of(new DateTimeOffset(2026, 12, 24, 0, 30, 0, TimeSpan.FromHours(2))));
    }
}
