using Tao.Domain.Conversations;
using Xunit;

namespace Tao.Domain.Tests;

/// <summary>What a stored line of chat may be: bounded, clean of control and invisible characters, coherent.</summary>
public sealed class ConversationRulesTests
{
    private static ConversationMessageDraft Valid(string text = "Ciao Tao") =>
        ConversationRules.ValidateMessage("user", "user", null, text);

    [Fact]
    public void TheLimitsAreTheOnesOfTheContract()
    {
        Assert.Equal((4000, 80, 500, 50, 90), (ConversationRules.MaxTextLength, ConversationRules.MaxTitleLength,
            ConversationRules.MaxMessagesPerConversation, ConversationRules.MaxConversationsPerActor,
            ConversationRules.RetentionDays));
        Assert.Equal((20, 100, 100), (ConversationRules.DefaultListPageSize, ConversationRules.DefaultMessagesPageSize,
            ConversationRules.MaxPageSize));
        Assert.Equal("assistant", ConversationRules.ConsentSource);
        Assert.Equal("Conversazione", ConversationRules.DefaultTitle);
    }

    [Fact]
    public void ALineOfTextKeepsItsNewlinesTabsLinksAndEveryScript()
    {
        Assert.Equal("riga uno\nriga\tdue", Valid("riga uno\nriga\tdue").Text);
        // A chat line may carry links and addresses: the user wrote it, it is not a card to be sanitized.
        const string links = "guarda https://example.org/a?b=1 e scrivi a mario@example.org, www.example.com 192.168.0.1";
        Assert.Equal(links, Valid(links).Text);
        foreach (var text in new[] { "Привет, как дела?", "你好，今天怎么样", "مرحبا بالعالم", "😀 emoji", "ñandú çà è ü" })
            Assert.Equal(text, Valid(text).Text);
        // Persian and Indic scripts, and emoji sequences, need the zero width (non-)joiner.
        Assert.Equal("می\u200Cخواهم", Valid("می\u200Cخواهم").Text);
        Assert.Equal("👩\u200D💻", Valid("👩\u200D💻").Text);
    }

    [Fact]
    public void TheTextIsBoundedAndNeverBlank()
    {
        Assert.Equal(4000, Valid(new string('a', 4000)).Text.Length);
        Assert.Equal("invalid_message", Assert.Throws<ArgumentException>(() => Valid(new string('a', 4001))).Message);
        foreach (var blank in new[] { null, "", " ", "\n\t \n" })
            Assert.Equal("invalid_message", Assert.Throws<ArgumentException>(() => Valid(blank!)).Message);
    }

    [Theory]
    [InlineData("a\0b")]
    [InlineData("a\u0007b")]
    [InlineData("a\rb")]
    [InlineData("a\u000Bb")]
    [InlineData("a\u007Fb")]
    [InlineData("a\u200Bb")]
    [InlineData("a\u2060b")]
    [InlineData("a\uFEFFb")]
    [InlineData("a\u202Eb")]
    [InlineData("a\u2066b")]
    [InlineData("a\u2028b")]
    [InlineData("a\u2029b")]
    [InlineData("a\uE000b")]
    [InlineData("a\uD800b")]
    [InlineData("a\uFFFDb")]
    [InlineData("a\U000E0041b")]
    public void ControlAndInvisibleCharactersAreRefused(string text) =>
        Assert.Equal("invalid_message", Assert.Throws<ArgumentException>(() => Valid(text)).Message);

    [Fact]
    public void RoleAndProvenanceMustAgree()
    {
        Assert.Equal((MessageRole.User, MessageProvenance.User), Pair(ConversationRules.ValidateMessage("user", "user", null, "x")));
        foreach (var provenance in new[] { "script", "ai", "agent" })
            Assert.Equal(MessageRole.Assistant, ConversationRules.ValidateMessage("assistant", provenance, null, "x").Role);
        foreach (var (role, provenance) in new[] { ("user", "script"), ("user", "ai"), ("user", "agent"),
                     ("assistant", "user"), ("User", "user"), ("system", "ai"), ("", "ai"), ("assistant", "AI"), ("assistant", "model") })
            Assert.Equal("invalid_message",
                Assert.Throws<ArgumentException>(() => ConversationRules.ValidateMessage(role, provenance, null, "x")).Message);
        Assert.Equal("invalid_message",
            Assert.Throws<ArgumentException>(() => ConversationRules.ValidateMessage(null, null, null, "x")).Message);
        static (MessageRole, MessageProvenance) Pair(ConversationMessageDraft d) => (d.Role, d.Provenance);
    }

    [Fact]
    public void AnAgentIdIsAnOptionalSlug()
    {
        Assert.Null(ConversationRules.ValidateMessage("assistant", "agent", null, "x").AgentId);
        Assert.Equal("devils-advocate", ConversationRules.ValidateMessage("assistant", "agent", "devils-advocate", "x").AgentId);
        foreach (var bad in new[] { "", "A", "Brain", "a", "1abc", "has space", "a/b", "a_b", "-a", new string('a', 42), "perché" })
            Assert.Equal("invalid_message",
                Assert.Throws<ArgumentException>(() => ConversationRules.ValidateMessage("assistant", "agent", bad, "x")).Message);
    }

    [Fact]
    public void TheTitleIsTrimmedBoundedAndOneLine()
    {
        Assert.Equal("Piano della settimana", ConversationRules.ValidateTitle("  Piano della settimana \t"));
        Assert.Equal(80, ConversationRules.ValidateTitle(new string('t', 80)).Length);
        Assert.Equal("می\u200Cخواهم", ConversationRules.ValidateTitle("می\u200Cخواهم"));
        foreach (var bad in new[] { null, "", "   ", new string('t', 81), "due\nrighe", "tab\tbed", "a\0b", "a\u202Eb", "a\u200Bb" })
            Assert.Equal("invalid_title", Assert.Throws<ArgumentException>(() => ConversationRules.ValidateTitle(bad)).Message);
    }

    [Fact]
    public void AMissingTitleBecomesTheDefaultOneButAnInvalidTitleStaysInvalid()
    {
        Assert.Equal("Conversazione", ConversationRules.TitleOrDefault(null));
        Assert.Equal("Conversazione", ConversationRules.TitleOrDefault("  "));
        Assert.Equal("Idee", ConversationRules.TitleOrDefault(" Idee "));
        Assert.Equal("invalid_title", Assert.Throws<ArgumentException>(() => ConversationRules.TitleOrDefault(new string('t', 81))).Message);
        Assert.Equal("invalid_title", Assert.Throws<ArgumentException>(() => ConversationRules.TitleOrDefault("a\nb")).Message);
    }

    [Fact]
    public void WireNamesAreTheLowercaseOnesOfTheContract()
    {
        Assert.Equal(["user", "assistant"], Enum.GetValues<MessageRole>().Select(ConversationRules.WireName));
        Assert.Equal(["user", "script", "ai", "agent"], Enum.GetValues<MessageProvenance>().Select(ConversationRules.WireName));
    }

    [Fact]
    public void AMessageWithLinksDoesNotRunATimedScan()
    {
        // The text of a chat is never scanned with the card rules (timed regular expressions, review M14):
        // a long, hostile-looking text is validated in linear time and stored as it is.
        var hostile = string.Concat(Enumerable.Repeat("http://" + new string('a', 60) + ".", 60))[..4000];
        var watch = System.Diagnostics.Stopwatch.StartNew();
        Assert.Equal(4000, Valid(hostile).Text.Length);
        Assert.True(watch.ElapsedMilliseconds < 500, $"validation took {watch.ElapsedMilliseconds} ms");
    }
}
