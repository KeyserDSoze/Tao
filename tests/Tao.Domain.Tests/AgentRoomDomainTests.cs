using Tao.Domain.Agents;
using Xunit;

namespace Tao.Domain.Tests;

public sealed class AgentRoomDomainTests
{
    private static AgentCharter Charter(string id, AgentFunction function, AgentDataScope scope = AgentDataScope.Title) =>
        AgentCharter.Create(id, id, function, "Do your part.", 5, scope, ModelTier.Default, 300);

    [Fact]
    public void TheBuiltInRosterIsValidAndEpistemic()
    {
        var all = BuiltInCharters.All;
        Assert.Equal([AgentFunction.Proposer, AgentFunction.Challenger, AgentFunction.Defender, AgentFunction.Verifier,
            AgentFunction.Decider], all.Select(c => c.Function));
        Assert.Equal(all.Count, all.Select(c => c.Id).Distinct().Count());
        Assert.All(all, c =>
        {
            Assert.Matches("^[a-z][a-z0-9-]{1,40}$", c.Id);
            Assert.False(UntrustedPatterns.ContainsOutboundReference(c.Mandate));
            Assert.False(UntrustedPatterns.HasUnsafeCharacters(c.Mandate));
            Assert.InRange(c.Audacity, 1, 10);
        });
        Assert.True(BuiltInCharters.Brainstormer.Audacity >= 7);
        Assert.True(BuiltInCharters.Brainstormer.Audacity > BuiltInCharters.DevilsAdvocate.Audacity);
        Assert.True(BuiltInCharters.Brainstormer.Audacity > BuiltInCharters.EvidenceVerifier.Audacity);
        // The mandates are in English; the output language is the user's choice.
        Assert.Contains("Propose", BuiltInCharters.Brainstormer.Mandate);
    }

    [Fact]
    public void TheBuiltInRosterPassesTheSameStrictCheckAsAnyCharterAUserWillWrite()
    {
        Assert.All(BuiltInCharters.All, c =>
            Assert.Equal(c, AgentCharter.Create(c.Id, c.Name, c.Function, c.Mandate, c.Audacity, c.DataScope,
                c.ModelTier, c.MaxOutputTokens)));
    }

    [Fact]
    public void EachBuiltInSeesOnlyWhatItNeeds()
    {
        Assert.Equal(AgentDataScope.All, BuiltInCharters.Brainstormer.DataScope);
        // The verifier checks facts: no counterpart names. The decider ranks: no previews.
        Assert.False(BuiltInCharters.EvidenceVerifier.CanSee(AgentDataScope.Counterpart));
        Assert.True(BuiltInCharters.EvidenceVerifier.CanSee(AgentDataScope.Preview));
        Assert.False(BuiltInCharters.TwinDecider.CanSee(AgentDataScope.Preview));
        Assert.False(BuiltInCharters.TwinDecider.CanSee(AgentDataScope.Counterpart));
        // The defender protects commitments from titles, times and people, not from message bodies.
        Assert.True(BuiltInCharters.CommitmentsDefender.CanSee(AgentDataScope.Counterpart));
        Assert.False(BuiltInCharters.CommitmentsDefender.CanSee(AgentDataScope.Preview));
        Assert.All(BuiltInCharters.All, c => Assert.True(c.CanSee(AgentDataScope.Title)));
    }

    [Fact]
    public void TheMinimalRoomHoldsTheFiveBuiltInsWithinItsScope()
    {
        var room = DeliberationRoom.Minimal();
        Assert.Equal(AgentDataScope.All, room.Scope);
        Assert.Equal(BuiltInCharters.All.Select(c => c.Id), room.Roster.Select(c => c.Id));
        Assert.Equal(DeliberationRoom.DefaultMaxIdeas, room.MaxIdeas);
        Assert.All(room.Roster, c => Assert.Equal(c.DataScope, c.DataScope & room.Scope));
    }

    [Fact]
    public void NoCharterMayExceedTheScopeOfTheRoom()
    {
        var greedy = Charter("greedy", AgentFunction.Proposer, AgentDataScope.Title | AgentDataScope.Preview);
        Assert.Throws<ArgumentException>(() => DeliberationRoom.Create(AgentDataScope.Title, 3, [greedy]));
        Assert.Equal(greedy.Id, DeliberationRoom.Create(AgentDataScope.Title | AgentDataScope.Preview, 3, [greedy]).Roster[0].Id);
    }

    [Fact]
    public void RestrictingARoomNarrowsEveryCharterAndNeverWidens()
    {
        var room = DeliberationRoom.Minimal().Restrict(AgentDataScope.Title | AgentDataScope.Times);
        Assert.Equal(AgentDataScope.Title | AgentDataScope.Times, room.Scope);
        Assert.All(room.Roster, c =>
        {
            Assert.Equal(AgentDataScope.None, c.DataScope & ~(AgentDataScope.Title | AgentDataScope.Times));
            Assert.True(c.CanSee(AgentDataScope.Title));
        });
        var wider = room.Restrict(AgentDataScope.All);
        Assert.Equal(AgentDataScope.Title | AgentDataScope.Times, wider.Scope);
        Assert.Equal(AgentDataScope.Title | AgentDataScope.Times, DeliberationRoom.Minimal(AgentDataScope.Title | AgentDataScope.Times).Scope);
    }

    [Fact]
    public void TheRosterRulesAreEnforced()
    {
        var proposer = Charter("prop", AgentFunction.Proposer);
        var decider = Charter("d1", AgentFunction.Decider);
        Assert.Throws<ArgumentException>(() => DeliberationRoom.Create(AgentDataScope.All, 3, []));
        Assert.Throws<ArgumentException>(() => DeliberationRoom.Create(AgentDataScope.All, 3, [decider]));
        Assert.Throws<ArgumentException>(() => DeliberationRoom.Create(AgentDataScope.All, 3,
            [proposer, Charter("prop", AgentFunction.Challenger)]));
        Assert.Throws<ArgumentException>(() => DeliberationRoom.Create(AgentDataScope.All, 3,
            [proposer, decider, Charter("d2", AgentFunction.Decider)]));
        Assert.Throws<ArgumentException>(() => DeliberationRoom.Create(AgentDataScope.All, 3,
            Enumerable.Range(0, DeliberationRoom.MaxRoster + 1).Select(i => Charter("prop" + i, AgentFunction.Proposer))));
        Assert.Throws<ArgumentException>(() => DeliberationRoom.Create(AgentDataScope.All, 0, [proposer]));
        Assert.Throws<ArgumentException>(() => DeliberationRoom.Create(AgentDataScope.All, DeliberationRoom.MaxIdeasLimit + 1, [proposer]));
        Assert.Throws<ArgumentException>(() => DeliberationRoom.Create(AgentDataScope.Preview, 3, [proposer]));
        Assert.Single(DeliberationRoom.Create(AgentDataScope.All, 3, [proposer]).Roster);
    }

    [Fact]
    public void ARosterIsOrderedByTheProtocolNotByTheCaller()
    {
        var room = DeliberationRoom.Create(AgentDataScope.All, 3,
        [
            Charter("zeta-decider", AgentFunction.Decider), Charter("beta-defender", AgentFunction.Defender),
            Charter("alpha-proposer", AgentFunction.Proposer), Charter("gamma-challenger", AgentFunction.Challenger)
        ]);
        Assert.Equal(["alpha-proposer", "gamma-challenger", "beta-defender", "zeta-decider"], room.Roster.Select(c => c.Id));
        Assert.Equal(["beta-defender"], room.Of(AgentFunction.Defender).Select(c => c.Id));
    }
}
