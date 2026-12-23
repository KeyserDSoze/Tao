using System.Globalization;
using System.Text;
using Tao.Domain;
using Tao.Domain.Conversations;

namespace Tao.Application.Conversations;

public sealed record ConversationSummary(Guid Id, string Title, DateTimeOffset CreatedAt, DateTimeOffset UpdatedAt, int MessageCount);

public sealed record StoredMessage(Guid Id, int Seq, MessageRole Role, MessageProvenance Provenance, string? AgentId, string Text,
    DateTimeOffset CreatedAt);

/// <summary>One page of the user's conversations, the most recently active first. <see cref="Next"/> is an opaque position.</summary>
public sealed record ConversationPage(IReadOnlyList<ConversationSummary> Items, string? Next);

/// <summary>A conversation with a page of its lines in chronological order; <see cref="Next"/> leads to the older ones.</summary>
public sealed record ConversationDetail(ConversationSummary Conversation, IReadOnlyList<StoredMessage> Messages, string? Next);

/// <summary>The conversation already holds <see cref="ConversationRules.MaxMessagesPerConversation"/> lines.</summary>
public sealed class ConversationFullException() : Exception("conversation_full");

/// <summary>The user already keeps <see cref="ConversationRules.MaxConversationsPerActor"/> conversations.</summary>
public sealed class ConversationLimitException() : Exception("conversation_limit");

/// <summary>
/// A bounded keyset position in the list of conversations (last line, then id, both descending). Like the other cursors
/// it is a position only: never an actor selector, a credential or a snapshot, and not interchangeable with another list's.
/// </summary>
public sealed record ConversationListCursor(DateTimeOffset UpdatedAt, Guid Id)
{
    private const string Prefix = "l1.";

    public string Encode() => Prefix + new MemoryPageCursor(UpdatedAt, Id).Encode();

    public static bool TryDecode(string? token, out ConversationListCursor? cursor)
    {
        cursor = null;
        if (token is null || token.Length != 73 || !token.StartsWith(Prefix, StringComparison.Ordinal) ||
            !MemoryPageCursor.TryDecode(token[Prefix.Length..], out var position) || position is null)
            return false;
        cursor = new ConversationListCursor(position.OccurredAt, position.Id);
        return true;
    }
}

/// <summary>A position among the lines of a conversation: the lines whose <c>seq</c> is lower than <see cref="Seq"/>.</summary>
public sealed record MessageCursor(int Seq)
{
    private const string Prefix = "m1.";

    public string Encode() => Prefix + Convert.ToBase64String(Encoding.ASCII.GetBytes($"seq:{Seq.ToString("D6", CultureInfo.InvariantCulture)}"))
        .TrimEnd('=').Replace('+', '-').Replace('/', '_');

    public static bool TryDecode(string? token, out MessageCursor? cursor)
    {
        cursor = null;
        if (token is null || token.Length != Prefix.Length + 14 || !token.StartsWith(Prefix, StringComparison.Ordinal)) return false;
        try
        {
            var raw = Encoding.ASCII.GetString(Convert.FromBase64String(token[Prefix.Length..].Replace('-', '+').Replace('_', '/') + "=="));
            if (!raw.StartsWith("seq:", StringComparison.Ordinal) ||
                !int.TryParse(raw.AsSpan(4), NumberStyles.None, CultureInfo.InvariantCulture, out var seq) ||
                seq is < 2 or > ConversationRules.MaxMessagesPerConversation)
                return false;
            var parsed = new MessageCursor(seq);
            if (!string.Equals(parsed.Encode(), token, StringComparison.Ordinal)) return false;
            cursor = parsed;
            return true;
        }
        catch (FormatException) { return false; }
    }
}

/// <summary>
/// Actor-scoped storage of conversations: title and text are sealed at rest. Writes re-check the consent inside their own
/// transaction (a revocation cannot slip between the check and the write); deletions never need it.
/// </summary>
public interface IConversationStore
{
    /// <summary>Throws <see cref="ConsentRequiredException"/> or <see cref="ConversationLimitException"/>.</summary>
    Task<ConversationSummary> CreateAsync(string tenantId, string ownerSubject, string title, CancellationToken ct);
    Task<ConversationPage> ListAsync(string tenantId, string ownerSubject, int limit, ConversationListCursor? before, CancellationToken ct);
    /// <summary>Null when there is no such conversation of this actor (also when it belongs to someone else).</summary>
    Task<ConversationDetail?> GetAsync(string tenantId, string ownerSubject, Guid id, int limit, MessageCursor? before, CancellationToken ct);
    /// <summary>Null when there is no such conversation. Does not move the time of the last line.</summary>
    Task<ConversationSummary?> RenameAsync(string tenantId, string ownerSubject, Guid id, string title, CancellationToken ct);
    /// <summary>Null when there is no such conversation; throws <see cref="ConversationFullException"/> at the line limit.</summary>
    Task<StoredMessage?> AddMessageAsync(string tenantId, string ownerSubject, Guid id, ConversationMessageDraft draft, CancellationToken ct);
    /// <summary>Whether a conversation was deleted; asking again is not an error.</summary>
    Task<bool> DeleteAsync(string tenantId, string ownerSubject, Guid id, CancellationToken ct);
    /// <summary>How many conversations were deleted.</summary>
    Task<int> DeleteAllAsync(string tenantId, string ownerSubject, CancellationToken ct);
}

/// <summary>
/// The persisted chat (docs/conversations.md): text lines only, kept with the dedicated <c>assistant.conversations</c>
/// consent, checked at every call but the deletions. Nothing here reaches a model. The tenant and the subject are the
/// caller's validated identity; the input is validated before anything touches the store.
/// </summary>
public sealed class ConversationService(IConversationStore store, IConsentGuard consent)
{
    public async Task<ConversationSummary> CreateAsync(string tenantId, string ownerSubject, string? title, CancellationToken ct)
    {
        var valid = ConversationRules.TitleOrDefault(title);
        await RequireConsentAsync(tenantId, ownerSubject, ct);
        return await store.CreateAsync(tenantId, ownerSubject, valid, ct);
    }

    public async Task<ConversationPage> ListAsync(string tenantId, string ownerSubject, int? limit, string? before, CancellationToken ct)
    {
        var size = PageSize(limit, ConversationRules.DefaultListPageSize);
        ConversationListCursor? cursor = null;
        if (before is not null && !ConversationListCursor.TryDecode(before, out cursor)) throw new ArgumentException("invalid_page");
        await RequireConsentAsync(tenantId, ownerSubject, ct);
        return await store.ListAsync(tenantId, ownerSubject, size, cursor, ct);
    }

    public async Task<ConversationDetail?> GetAsync(string tenantId, string ownerSubject, Guid id, int? limit, string? before,
        CancellationToken ct)
    {
        var size = PageSize(limit, ConversationRules.DefaultMessagesPageSize);
        MessageCursor? cursor = null;
        if (before is not null && !MessageCursor.TryDecode(before, out cursor)) throw new ArgumentException("invalid_page");
        await RequireConsentAsync(tenantId, ownerSubject, ct);
        return await store.GetAsync(tenantId, ownerSubject, id, size, cursor, ct);
    }

    public async Task<ConversationSummary?> RenameAsync(string tenantId, string ownerSubject, Guid id, string? title, CancellationToken ct)
    {
        var valid = ConversationRules.ValidateTitle(title);
        await RequireConsentAsync(tenantId, ownerSubject, ct);
        return await store.RenameAsync(tenantId, ownerSubject, id, valid, ct);
    }

    public async Task<StoredMessage?> AddMessageAsync(string tenantId, string ownerSubject, Guid id, string? role, string? provenance,
        string? agentId, string? text, CancellationToken ct)
    {
        var draft = ConversationRules.ValidateMessage(role, provenance, agentId, text);
        await RequireConsentAsync(tenantId, ownerSubject, ct);
        return await store.AddMessageAsync(tenantId, ownerSubject, id, draft, ct);
    }

    /// <summary>One can always delete: no consent is needed, and a conversation that is not there is not an error.</summary>
    public Task<bool> DeleteAsync(string tenantId, string ownerSubject, Guid id, CancellationToken ct) =>
        store.DeleteAsync(tenantId, ownerSubject, id, ct);

    public Task<int> DeleteAllAsync(string tenantId, string ownerSubject, CancellationToken ct) =>
        store.DeleteAllAsync(tenantId, ownerSubject, ct);

    private Task RequireConsentAsync(string tenantId, string ownerSubject, CancellationToken ct) =>
        consent.EnsureActiveAsync(tenantId, ownerSubject, ConversationRules.ConsentSource, ConsentGrant.AssistantConversations, ct);

    private static int PageSize(int? requested, int fallback)
    {
        var size = requested ?? fallback;
        return size is < 1 or > ConversationRules.MaxPageSize ? throw new ArgumentException("invalid_page") : size;
    }
}
