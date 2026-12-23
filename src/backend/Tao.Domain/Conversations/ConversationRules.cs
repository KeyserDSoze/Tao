using Tao.Domain.Agents;

namespace Tao.Domain.Conversations;

public enum MessageRole { User, Assistant }

public enum MessageProvenance { User, Script, Ai, Agent }

/// <summary>A validated line of chat as the user sees it. Text only: the payload of a widget is never a line.</summary>
public sealed record ConversationMessageDraft(MessageRole Role, MessageProvenance Provenance, string? AgentId, string Text);

/// <summary>
/// The limits and rules of the persisted chat (docs/conversations.md). Pure rules, no I/O. The text of a line is the
/// user's own: it may hold links and addresses, so it is never scanned with the rules of untrusted card text (timed
/// regular expressions have no place on this path, review M14); only control and invisible characters are refused.
/// Every failure is an <see cref="ArgumentException"/> whose message is a stable <c>invalid_*</c> code.
/// </summary>
public static class ConversationRules
{
    /// <summary>The source of the consent grant, as for the other <c>assistant.*</c> purposes.</summary>
    public const string ConsentSource = "assistant";
    public const int MaxTextLength = 4000;
    public const int MaxTitleLength = 80;
    public const int MaxMessagesPerConversation = 500;
    public const int MaxConversationsPerActor = 50;
    public const int DefaultListPageSize = 20;
    public const int DefaultMessagesPageSize = 100;
    public const int MaxPageSize = 100;
    /// <summary>
    /// A conversation expires this many days after its last line. The purge function takes the window as an argument:
    /// this is only the default the retention job and the reads pass to it.
    /// </summary>
    public const int RetentionDays = 90;
    public const string DefaultTitle = "Conversazione";

    public static ConversationMessageDraft ValidateMessage(string? role, string? provenance, string? agentId, string? text)
    {
        var parsedRole = role switch { "user" => MessageRole.User, "assistant" => MessageRole.Assistant, _ => throw Invalid("invalid_message") };
        var parsedProvenance = provenance switch
        {
            "user" => MessageProvenance.User, "script" => MessageProvenance.Script,
            "ai" => MessageProvenance.Ai, "agent" => MessageProvenance.Agent, _ => throw Invalid("invalid_message")
        };
        if ((parsedRole == MessageRole.User) != (parsedProvenance == MessageProvenance.User)) throw Invalid("invalid_message");
        if (agentId is not null && !IsSlug(agentId)) throw Invalid("invalid_message");
        if (string.IsNullOrWhiteSpace(text) || text.Length > MaxTextLength || HasUnsafeCharacters(text, allowLineBreaksAndTabs: true))
            throw Invalid("invalid_message");
        return new ConversationMessageDraft(parsedRole, parsedProvenance, agentId, text);
    }

    /// <summary>A title that must be there (a rename): trimmed, up to <see cref="MaxTitleLength"/>, one line.</summary>
    public static string ValidateTitle(string? title)
    {
        var trimmed = title?.Trim();
        if (string.IsNullOrEmpty(trimmed) || trimmed.Length > MaxTitleLength || HasUnsafeCharacters(trimmed, allowLineBreaksAndTabs: false))
            throw Invalid("invalid_title");
        return trimmed;
    }

    /// <summary>A title that may be missing (creation): absent or blank becomes <see cref="DefaultTitle"/>, anything else is validated.</summary>
    public static string TitleOrDefault(string? title) => string.IsNullOrWhiteSpace(title) ? DefaultTitle : ValidateTitle(title);

    public static string WireName(MessageRole role) => role switch
    {
        MessageRole.User => "user", MessageRole.Assistant => "assistant", _ => throw new ArgumentOutOfRangeException(nameof(role))
    };

    public static string WireName(MessageProvenance provenance) => provenance switch
    {
        MessageProvenance.User => "user", MessageProvenance.Script => "script", MessageProvenance.Ai => "ai",
        MessageProvenance.Agent => "agent", _ => throw new ArgumentOutOfRangeException(nameof(provenance))
    };

    public static MessageRole ParseRole(string wire) => wire == "user" ? MessageRole.User : MessageRole.Assistant;

    public static MessageProvenance ParseProvenance(string wire) => wire switch
    {
        "user" => MessageProvenance.User, "script" => MessageProvenance.Script, "ai" => MessageProvenance.Ai,
        _ => MessageProvenance.Agent
    };

    /// <summary>
    /// The rule of the untrusted-text scan (control, invisible, bidirectional, separator, private-use and broken
    /// characters) applied one character at a time, with the exceptions a chat needs: line breaks and tabs in a line
    /// of text, and the zero width (non-)joiner that Persian, Indic scripts and emoji sequences are written with.
    /// </summary>
    private static bool HasUnsafeCharacters(string text, bool allowLineBreaksAndTabs)
    {
        foreach (var rune in text.EnumerateRunes())
        {
            if (rune.Value is 0x200C or 0x200D) continue;
            if (allowLineBreaksAndTabs && rune.Value is '\n' or '\t') continue;
            if (UntrustedPatterns.HasUnsafeCharacters(rune.ToString())) return true;
        }
        return false;
    }

    /// <summary>The slug of a charter: 2 to 41 lowercase letters, digits and dashes, starting with a letter (checked without a regular expression).</summary>
    private static bool IsSlug(string value) =>
        value.Length is >= 2 and <= 41 && value[0] is >= 'a' and <= 'z' &&
        value.All(c => c is >= 'a' and <= 'z' or >= '0' and <= '9' or '-');

    private static ArgumentException Invalid(string code) => new(code);
}
