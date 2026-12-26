using System.Text.RegularExpressions;

namespace Tao.Domain.Agents;

/// <summary>
/// What an agent of the persistent roster is (docs/agent-roster.md, ADR 0115): an opaque seed for the face, one card of the
/// user's day, and the last line it said. Pure rules: limits, validation, the wire names, the freshness of a line.
/// </summary>
public static partial class RosterRules
{
    public const string ConsentSource = "assistant";
    /// <summary>Active agents per user; creating one more is refused, not silently replaced.</summary>
    public const int MaxAgents = 5;
    public const int SeedLength = 16;
    public const int MaxLineLength = 160;
    /// <summary>A line stops existing for the user 30 days after it was written, even before the purge removes the row.</summary>
    public const int LineRetentionDays = 30;
    /// <summary>An agent nobody used (no line written, no creation) for this long is removed with its line.</summary>
    public const int IdleRetentionDays = 90;
    /// <summary>How long a request that is writing a line keeps the agent to itself.</summary>
    public const int ClaimMinutes = 2;

    public sealed record Subject(WorkItemKind Kind, string Key);

    /// <summary>The seed of the avatar: 16 lower-case hexadecimal digits. It carries nothing of the person.</summary>
    public static string ValidateSeed(string? seed) =>
        seed is { Length: SeedLength } && SeedPattern().IsMatch(seed)
            ? seed : throw new ArgumentException("invalid_seed");

    /// <summary>A card key the user's connectors could have produced; its kind is the one written in the key.</summary>
    public static Subject ValidateSubject(string? key) =>
        WorkItemKey.TryParse(key, out _, out _, out var kind, out _)
            ? new Subject(kind, key!) : throw new ArgumentException("invalid_item");

    public static string WireName(WorkItemKind kind) => kind switch
    {
        WorkItemKind.Event => "event",
        WorkItemKind.Mail => "mail",
        WorkItemKind.Task => "task",
        WorkItemKind.Chat => "chat",
        _ => throw new ArgumentOutOfRangeException(nameof(kind))
    };

    public static WorkItemKind ParseKind(string wire) => wire switch
    {
        "event" => WorkItemKind.Event,
        "mail" => WorkItemKind.Mail,
        "task" => WorkItemKind.Task,
        "chat" => WorkItemKind.Chat,
        _ => throw new ArgumentException("invalid_item")
    };

    /// <summary>Whether the line was written on the same UTC day as <paramref name="now"/>: one model call per agent per day.</summary>
    public static bool LineIsFresh(DateTimeOffset writtenAt, DateTimeOffset now) =>
        DateOnly.FromDateTime(writtenAt.UtcDateTime) == DateOnly.FromDateTime(now.UtcDateTime);

    public static bool LineIsAlive(DateTimeOffset writtenAt, DateTimeOffset now) =>
        writtenAt > now.AddDays(-LineRetentionDays);

    public static bool ClaimIsOpen(DateTimeOffset? claimedAt, DateTimeOffset now) =>
        claimedAt is { } at && at > now.AddMinutes(-ClaimMinutes);

    [GeneratedRegex(@"^[0-9a-f]{16}\z", RegexOptions.CultureInvariant)]
    private static partial Regex SeedPattern();
}
