using Tao.Domain;
using Xunit;

namespace Tao.Domain.Tests;

/// <summary>The room of agents has its own consent purpose: no other grant authorizes it.</summary>
public sealed class AgentConsentTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 23, 8, 0, 0, TimeSpan.Zero);

    [Fact]
    public void AssistantAgentsIsASeparateConsentPurposeFromTheBriefing()
    {
        var grant = ConsentGrant.Issue("t", "alice", "assistant", ConsentGrant.AssistantAgents, "agents-v1",
            Now, Now.AddDays(30));
        Assert.Equal("assistant.agents", grant.Purpose);
        Assert.Equal("assistant", grant.Source);
        Assert.NotEqual(ConsentGrant.AssistantBriefing, ConsentGrant.AssistantAgents);
        Assert.True(grant.IsActiveAt(Now.AddDays(29)));
        Assert.False(grant.IsActiveAt(Now.AddDays(30)));
        Assert.Equal("assistant.agents", ConsentGrant.Restore(grant.Id, "t", "alice", "assistant",
            "assistant.agents", "agents-v1", Now, Now.AddDays(30), null).Purpose);
    }

    [Theory]
    [InlineData("assistant.agent")]
    [InlineData("assistant.agents.write")]
    [InlineData("agents")]
    [InlineData("Assistant.Agents ")]
    public void NearbyPurposeNamesStayRejected(string purpose) =>
        Assert.Throws<ArgumentException>(() => ConsentGrant.Issue("t", "alice", "assistant", purpose,
            "agents-v1", Now, Now.AddDays(30)));
}
