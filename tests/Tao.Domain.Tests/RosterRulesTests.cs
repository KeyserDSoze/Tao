using Tao.Domain;
using Tao.Domain.Agents;
using Xunit;

namespace Tao.Domain.Tests;

/// <summary>What a roster agent is allowed to be: a bounded, opaque seed, a card of the user's, a short line, windows of time.</summary>
public sealed class RosterRulesTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 26, 9, 0, 0, TimeSpan.Zero);
    private static readonly string Key = WorkItemKey.Format(ConnectorProviders.Microsoft, Guid.NewGuid(), WorkItemKind.Task, "offer");

    [Fact]
    public void TheLimitsAreTheOnesOfTheContract()
    {
        Assert.Equal((5, 16, 160, 30, 90, 2), (RosterRules.MaxAgents, RosterRules.SeedLength, RosterRules.MaxLineLength,
            RosterRules.LineRetentionDays, RosterRules.IdleRetentionDays, RosterRules.ClaimMinutes));
        Assert.Equal("assistant", RosterRules.ConsentSource);
    }

    [Theory]
    [InlineData("0123456789abcdef")]
    [InlineData("ffffffffffffffff")]
    [InlineData("0000000000000000")]
    public void ASeedIsSixteenLowerCaseHexDigits(string seed) => Assert.Equal(seed, RosterRules.ValidateSeed(seed));

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("0123456789abcde")]
    [InlineData("0123456789abcdef0")]
    [InlineData("0123456789ABCDEF")]
    [InlineData("0123456789abcdeg")]
    [InlineData(" 123456789abcdef")]
    [InlineData("0123456789abcde\n")]
    [InlineData("0123456789abcd\u0664f")]
    public void AnythingElseIsNotASeed(string? seed) =>
        Assert.Equal("invalid_seed", Assert.Throws<ArgumentException>(() => RosterRules.ValidateSeed(seed)).Message);

    [Theory]
    [InlineData(WorkItemKind.Task, "task")]
    [InlineData(WorkItemKind.Event, "event")]
    [InlineData(WorkItemKind.Mail, "mail")]
    [InlineData(WorkItemKind.Chat, "chat")]
    public void TheSubjectIsACardOfTheUsersAndItsKindIsReadFromTheKey(WorkItemKind kind, string wire)
    {
        var key = WorkItemKey.Format(ConnectorProviders.Microsoft, Guid.NewGuid(), kind, "x1");
        var subject = RosterRules.ValidateSubject(key);
        Assert.Equal((kind, key), (subject.Kind, subject.Key));
        Assert.Equal(wire, RosterRules.WireName(kind));
        Assert.Equal(kind, RosterRules.ParseKind(wire));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("not-a-key")]
    [InlineData("microsoft:zz:task:x")]
    [InlineData("nobody:11111111222233334444555555555555:task:x")]
    public void AKeyThatIsNotACardKeyIsRefused(string? key) =>
        Assert.Equal("invalid_item", Assert.Throws<ArgumentException>(() => RosterRules.ValidateSubject(key)).Message);

    [Fact]
    public void AnUnknownKindOnTheWireIsRefused() =>
        Assert.Throws<ArgumentException>(() => RosterRules.ParseKind("memo"));

    [Fact]
    public void ALineIsFreshForTheRestOfTheUtcDayItWasWrittenOn()
    {
        var written = new DateTimeOffset(2026, 12, 26, 0, 0, 1, TimeSpan.Zero);
        Assert.True(RosterRules.LineIsFresh(written, new DateTimeOffset(2026, 12, 26, 23, 59, 59, TimeSpan.Zero)));
        Assert.False(RosterRules.LineIsFresh(written, new DateTimeOffset(2026, 12, 27, 0, 0, 0, TimeSpan.Zero)));
        // The day is the UTC one whatever offset the instants carry (a client time zone never buys a second line):
        // 01:00+02:00 is 23:00Z of the 25th, 23:30-01:00 is 00:30Z of the 26th, so they are on different UTC days.
        Assert.False(RosterRules.LineIsFresh(new DateTimeOffset(2026, 12, 26, 1, 0, 0, TimeSpan.FromHours(2)),
            new DateTimeOffset(2026, 12, 25, 23, 30, 0, TimeSpan.FromHours(-1))));
        Assert.True(RosterRules.LineIsFresh(new DateTimeOffset(2026, 12, 26, 1, 0, 0, TimeSpan.FromHours(2)),
            new DateTimeOffset(2026, 12, 25, 23, 30, 0, TimeSpan.Zero)));
    }

    [Fact]
    public void ALineIsAliveForThirtyDaysAndNotAMomentMore()
    {
        Assert.True(RosterRules.LineIsAlive(Now, Now.AddDays(30).AddSeconds(-1)));
        Assert.False(RosterRules.LineIsAlive(Now, Now.AddDays(30)));
        Assert.True(RosterRules.LineIsAlive(Now, Now.AddHours(-1)));
    }

    [Fact]
    public void AClaimIsOpenForTwoMinutes()
    {
        Assert.True(RosterRules.ClaimIsOpen(Now, Now.AddSeconds(119)));
        Assert.False(RosterRules.ClaimIsOpen(Now, Now.AddSeconds(120)));
        Assert.False(RosterRules.ClaimIsOpen(null, Now));
    }

    [Fact]
    public void RosterConsentIsItsOwnPurposeAndNoOtherGrantStandsInForIt()
    {
        var grant = ConsentGrant.Issue("t", "alice", RosterRules.ConsentSource, ConsentGrant.AssistantRoster, "roster-v1", Now, Now.AddDays(89));
        Assert.Equal("assistant.roster", grant.Purpose);
        Assert.NotEqual(ConsentGrant.AssistantRoster, ConsentGrant.AssistantAgents);
        Assert.NotEqual(ConsentGrant.AssistantRoster, ConsentGrant.AssistantConversations);
        Assert.NotEqual(ConsentGrant.AssistantRoster, ConsentGrant.AssistantBriefing);
        Assert.True(grant.IsActiveAt(Now.AddDays(88)));
        Assert.False(grant.IsActiveAt(Now.AddDays(89)));
        Assert.Equal("assistant.roster", ConsentGrant.Restore(grant.Id, "t", "alice", "assistant", "assistant.roster", "roster-v1",
            Now, Now.AddDays(30), null).Purpose);
    }

    [Theory]
    [InlineData("assistant.roster.write")]
    [InlineData("assistant.rosters")]
    [InlineData("roster")]
    [InlineData("Assistant.Roster ")]
    public void NearbyPurposeNamesStayRejected(string purpose) =>
        Assert.Throws<ArgumentException>(() => ConsentGrant.Issue("t", "alice", "assistant", purpose, "roster-v1", Now, Now.AddDays(30)));

    [Fact]
    public void TheWireNameOfEveryKindRoundTrips()
    {
        foreach (var kind in Enum.GetValues<WorkItemKind>())
            Assert.Equal(kind, RosterRules.ParseKind(RosterRules.WireName(kind)));
        Assert.NotEmpty(Key);
    }
}
