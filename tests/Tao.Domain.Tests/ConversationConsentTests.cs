using Tao.Domain;
using Xunit;

namespace Tao.Domain.Tests;

/// <summary>Keeping the chat has its own consent purpose: no other grant authorizes it and it authorizes nothing else.</summary>
public sealed class ConversationConsentTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 23, 8, 0, 0, TimeSpan.Zero);

    [Fact]
    public void AssistantConversationsIsASeparateConsentPurpose()
    {
        var grant = ConsentGrant.Issue("t", "alice", "assistant", ConsentGrant.AssistantConversations, "conversations-v1",
            Now, Now.AddDays(30));
        Assert.Equal("assistant.conversations", grant.Purpose);
        Assert.Equal("assistant", grant.Source);
        Assert.NotEqual(ConsentGrant.AssistantConversations, ConsentGrant.AssistantBriefing);
        Assert.NotEqual(ConsentGrant.AssistantConversations, ConsentGrant.AssistantAgents);
        Assert.True(grant.IsActiveAt(Now.AddDays(29)));
        Assert.False(grant.IsActiveAt(Now.AddDays(30)));
        Assert.Equal("assistant.conversations", ConsentGrant.Restore(grant.Id, "t", "alice", "assistant",
            "assistant.conversations", "conversations-v1", Now, Now.AddDays(30), null).Purpose);
    }

    [Theory]
    [InlineData("assistant.conversation")]
    [InlineData("assistant.conversations.write")]
    [InlineData("conversations")]
    [InlineData("Assistant.Conversations ")]
    public void NearbyPurposeNamesStayRejected(string purpose) =>
        Assert.Throws<ArgumentException>(() => ConsentGrant.Issue("t", "alice", "assistant", purpose,
            "conversations-v1", Now, Now.AddDays(30)));
}
