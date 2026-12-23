using System.Globalization;
using System.Text;

namespace Tao.Application;

/// <summary>How a call to an MCP tool ended. Stable codes, shown to the user in the access history.</summary>
public static class McpAccessOutcome
{
    public const string Ok = "ok";
    public const string ConsentRequired = "consent_required";
    public const string Error = "error";
    public static readonly IReadOnlyList<string> All = [Ok, ConsentRequired, Error];
}

/// <summary>
/// One line of the user's access history: which tool another AI called, through which client, when, how many items came
/// back and how it ended. Never a content, an argument or a text of the answer.
/// </summary>
public sealed record McpAccessEntry(Guid Id, DateTimeOffset At, string Tool, string ClientId, int Items, string Outcome);

public sealed record McpAccessPage(IReadOnlyList<McpAccessEntry> Items, string? NextCursor);

/// <summary>A versioned, bounded history position; never an actor selector or a credential.</summary>
public sealed record McpAccessCursor(DateTimeOffset At, Guid Id)
{
    private const string Prefix = "a1.";

    public string Encode() => Prefix + new MemoryPageCursor(At, Id).Encode();

    public static bool TryDecode(string? token, out McpAccessCursor? cursor)
    {
        cursor = null;
        if (token is null || token.Length != Prefix.Length + 70 ||
            !token.StartsWith(Prefix, StringComparison.Ordinal) ||
            !MemoryPageCursor.TryDecode(token[Prefix.Length..], out var position) || position is null)
            return false;
        cursor = new McpAccessCursor(position.OccurredAt, position.Id);
        return true;
    }
}

/// <summary>
/// The identifier of the MCP client that made a call, read from the validated token (<c>azp</c>, else <c>client_id</c>) and
/// never from the body or the query. It is only a label for the user's history: visible ASCII, at most 128 characters;
/// anything else is recorded as unknown (empty).
/// </summary>
public static class McpClientId
{
    public const int MaxLength = 128;

    public static string Normalize(string? value)
    {
        if (string.IsNullOrEmpty(value)) return "";
        foreach (var c in value)
            if (c is < '!' or > '~') return "";
        return value.Length <= MaxLength ? value : value[..MaxLength];
    }
}

/// <summary>
/// How long a line of the access history is kept (days from the call). A deployment may shorten or lengthen it within
/// the bounds; the retention worker removes what has expired. A change does not reach rows that were already written.
/// </summary>
public sealed record McpAccessAuditOptions(int RetentionDays = McpAccessAuditOptions.DefaultRetentionDays)
{
    public const int DefaultRetentionDays = 180;
    public const int MinRetentionDays = 30;
    public const int MaxRetentionDays = 1095;

    public int RetentionDays { get; } = RetentionDays is >= MinRetentionDays and <= MaxRetentionDays
        ? RetentionDays
        : throw new ArgumentOutOfRangeException(nameof(RetentionDays),
            $"The access history is kept between {MinRetentionDays} and {MaxRetentionDays} days.");

    public static McpAccessAuditOptions FromConfiguration(string? value) =>
        string.IsNullOrWhiteSpace(value) ? new McpAccessAuditOptions()
        : int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var days)
            ? new McpAccessAuditOptions(days)
            : throw new InvalidOperationException("Mcp:AuditRetentionDays must be a whole number of days.");
}

/// <summary>
/// The audit of MCP accesses, actor-scoped like every personal table. A row is a fact about the user's own data being read
/// by another AI; it is append-only for the runtime and carries no content.
/// </summary>
public interface IMcpAccessAudit
{
    Task RecordAsync(string tenantId, string ownerSubject, string tool, string clientId, int items, string outcome,
        CancellationToken ct);

    /// <summary>Newest first; <paramref name="limit"/> is 1 to <see cref="McpAccessHistory.MaxPageSize"/>.</summary>
    Task<McpAccessPage> PageAsync(string tenantId, string ownerSubject, int limit, McpAccessCursor? before,
        CancellationToken ct);
}

/// <summary>Validates the bounds of a history page before any read; authorization comes only from the signed actor.</summary>
public sealed class McpAccessHistory(IMcpAccessAudit audit)
{
    public const int DefaultPageSize = 25;
    public const int MaxPageSize = 50;

    public Task<McpAccessPage> PageAsync(string tenantId, string ownerSubject, int? limit, string? before,
        CancellationToken ct)
    {
        var size = limit ?? DefaultPageSize;
        if (size is < 1 or > MaxPageSize) throw new ArgumentException("Invalid access history page size.", nameof(limit));
        McpAccessCursor? cursor = null;
        if (before is not null && !McpAccessCursor.TryDecode(before, out cursor))
            throw new ArgumentException("Invalid access history cursor.", nameof(before));
        return audit.PageAsync(tenantId, ownerSubject, size, cursor, ct);
    }
}
