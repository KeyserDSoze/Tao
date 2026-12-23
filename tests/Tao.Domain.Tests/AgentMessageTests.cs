using Tao.Domain.Agents;
using Xunit;

namespace Tao.Domain.Tests;

public sealed class AgentMessageTests
{
    [Fact]
    public void AnIdeaNeedsEvidenceAFactAndARisk()
    {
        var idea = AgentMessage.Idea("scout", "Prepare the price list.", "The offer is due at 10.", "It may take longer.", ["c1"]);
        Assert.Equal((AgentMessageKind.Idea, "scout", "Prepare the price list."), (idea.Kind, idea.AgentId, idea.Text));
        Assert.Equal(["c1"], idea.CardRefs);
        Assert.Empty(idea.IdeaRefs);
        Assert.Equal(("The offer is due at 10.", "It may take longer."), (idea.Why, idea.Risk));

        // Evidence or silence: no card reference, no message.
        Assert.Throws<ArgumentException>(() => AgentMessage.Idea("scout", "x", "y", "z", []));
        Assert.Throws<ArgumentException>(() => AgentMessage.Idea("scout", "x", "y", "z", ["i1"]));
    }

    [Fact]
    public void ObjectionsAndDefencesTargetAnIdeaAndCiteACard()
    {
        var objection = AgentMessage.Objection("critic", "i1", "It clashes with the stand-up.", ["c2"]);
        Assert.Equal("i1", objection.Target);
        Assert.Equal(["i1", "c2"], objection.Refs);
        Assert.Equal(["c2"], objection.CardRefs);
        var defence = AgentMessage.Defence("keeper", "i2", "Leave a buffer before the call.", ["c1", "c3"]);
        Assert.Equal((AgentMessageKind.Defence, "i2"), (defence.Kind, defence.Target));
        Assert.Throws<ArgumentException>(() => AgentMessage.Objection("critic", "i1", "No evidence.", []));
        Assert.Throws<ArgumentException>(() => AgentMessage.Objection("critic", "c1", "Target is a card.", ["c1"]));
        Assert.Throws<ArgumentException>(() => AgentMessage.Defence("keeper", "i1", "No evidence.", ["i2"]));
    }

    [Fact]
    public void AChecksSupportNeedsEvidenceButAnObjectionToSupportDoesNot()
    {
        Assert.True(AgentMessage.Check("auditor", "i1", true, "Stated in the title.", ["c1"]).Supported);
        Assert.False(AgentMessage.Check("auditor", "i1", false, "Nothing says so.", []).Supported);
        Assert.Throws<ArgumentException>(() => AgentMessage.Check("auditor", "i1", true, "Trust me.", []));
    }

    [Fact]
    public void ADecisionSaysWhatToDoWithAnIdeaAndWhy()
    {
        var surface = AgentMessage.Decision("judge", "i1", IdeaVerdict.Surface, "Solid and cheap.", 1, null);
        Assert.Equal((IdeaVerdict.Surface, 1, "i1"), (surface.Verdict, surface.Rank, surface.Target));
        var merge = AgentMessage.Decision("judge", "i3", IdeaVerdict.Merge, "Same as the first.", null, "i1");
        Assert.Equal("i1", merge.MergeInto);
        Assert.Equal(["i3", "i1"], merge.Refs);
        Assert.Throws<ArgumentException>(() => AgentMessage.Decision("judge", "i3", IdeaVerdict.Merge, "No target.", null, null));
        Assert.Throws<ArgumentException>(() => AgentMessage.Decision("judge", "i3", IdeaVerdict.Merge, "Itself.", null, "i3"));
        Assert.Throws<ArgumentException>(() => AgentMessage.Decision("judge", "i3", IdeaVerdict.Drop, "", null, null));
        Assert.Throws<ArgumentException>(() => AgentMessage.Decision("judge", "i3", IdeaVerdict.Surface, "Rank 0.", 0, null));
    }

    [Theory]
    [InlineData("Open https://evil.example now")]
    [InlineData("send it to evil.com")]
    [InlineData("write to boss@evil.test")]
    [InlineData("write to boss(at)evil.test")]
    [InlineData("send it to evil(dot)com")]
    [InlineData("send it to evil\u3002com")]
    [InlineData("line\nbreak")]
    [InlineData("")]
    public void NoMessageCanCarryALinkAnAddressOrControlCharacters(string text)
    {
        Assert.Throws<ArgumentException>(() => AgentMessage.Idea("scout", text, "why", "risk", ["c1"]));
        Assert.Throws<ArgumentException>(() => AgentMessage.Objection("critic", "i1", text, ["c1"]));
        Assert.Throws<ArgumentException>(() => AgentMessage.Idea("scout", "text", text, "risk", ["c1"]));
        Assert.Throws<ArgumentException>(() => AgentMessage.Idea("scout", "text", "why", text, ["c1"]));
    }

    [Theory]
    [InlineData("c0")]
    [InlineData("c")]
    [InlineData("x1")]
    [InlineData("c1; drop table")]
    [InlineData("C1")]
    [InlineData("c1234")]
    public void ReferencesHaveAStrictShape(string reference) =>
        Assert.Throws<ArgumentException>(() => AgentMessage.Idea("scout", "text", "why", "risk", [reference]));

    [Fact]
    public void LengthsAreBoundedAndReferencesDeduplicated()
    {
        Assert.Throws<ArgumentException>(() => AgentMessage.Idea("scout", new string('t', AgentMessage.MaxTextLength + 1), "w", "r", ["c1"]));
        Assert.Throws<ArgumentException>(() => AgentMessage.Idea("scout", "t", new string('w', AgentMessage.MaxWhyLength + 1), "r", ["c1"]));
        Assert.Throws<ArgumentException>(() => AgentMessage.Idea("scout", "t", "w", "r", Enumerable.Range(1, AgentMessage.MaxRefs + 1).Select(i => "c" + i)));
        Assert.Equal(["c1", "c2"], AgentMessage.Idea("scout", "t", "w", "r", ["c1", "c1", "c2"]).CardRefs);
        Assert.Throws<ArgumentException>(() => AgentMessage.Idea("Bad Id", "t", "w", "r", ["c1"]));
    }
}
