using Tao.Domain.Agents;

namespace Tao.Application;

/// <summary>
/// What of a card may be shown to another AI (the daily plan's model, an MCP client): a title, the name of the other
/// party and a short preview, every one through the single redaction rule (<see cref="UntrustedPatterns"/>) and capped
/// in length. Links, addresses, bank details, IPs, provider identifiers and the card key are never part of it. One place,
/// so the plan and the MCP server cannot drift apart.
/// </summary>
internal static class CardMinimization
{
    public const int MaxTitleLength = 200;
    public const int MaxPersonLength = 80;
    public const int MaxLocalPartLength = 60;
    public const int MaxPreviewLength = 140;
    public const int MaxAccountNameLength = 80;

    public static string Title(string? title) => Clip(UntrustedPatterns.Redact(title ?? ""), MaxTitleLength);

    public static string Preview(string? detail) =>
        string.IsNullOrWhiteSpace(detail) ? "" : Clip(UntrustedPatterns.Redact(detail), MaxPreviewLength);

    /// <summary>Names only: a bare e-mail address is reduced to its local part, any other address is redacted.</summary>
    public static string Person(string? counterpart)
    {
        if (string.IsNullOrWhiteSpace(counterpart)) return "";
        var text = counterpart.Trim();
        return !text.Contains(' ') && text.Contains('@')
            ? Clip(UntrustedPatterns.Redact(text[..text.IndexOf('@')]), MaxLocalPartLength)
            : Clip(UntrustedPatterns.Redact(text), MaxPersonLength);
    }

    /// <summary>The label of a connected account: it is often the address itself, so it goes through the rule too.</summary>
    public static string AccountName(string? name) =>
        string.IsNullOrWhiteSpace(name) ? "" : Clip(UntrustedPatterns.Redact(name), MaxAccountNameLength);

    public static string Clip(string text, int max)
    {
        var clean = string.Join(' ', text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        return clean.Length <= max ? clean : clean[..(max - 1)].TrimEnd() + "…";
    }
}
