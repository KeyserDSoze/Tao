using System.Text;
using Tao.Domain.Agents;

namespace Tao.Application.Agents;

public enum TextCheck { Ok, Empty, Outbound }

/// <summary>
/// Cleaning of text that crosses a trust boundary: card fields on the way to an agent, and what an agent says on the
/// way to the next one or to the user. Same semantics as the briefing's redaction plus bare domains; the patterns live
/// in <see cref="UntrustedPatterns"/>. To be unified with the briefing's own redaction once that is settled on main.
/// </summary>
public static class UntrustedText
{
    /// <summary>
    /// Output of an agent: invisible characters stripped, whitespace collapsed, bounded. A text that points outside
    /// Tao (link, address, domain, bank details) is not repaired but refused.
    /// </summary>
    public static TextCheck Check(string? raw, int max, out string clean)
    {
        clean = "";
        if (raw is null) return TextCheck.Empty;
        var tidy = Collapse(UntrustedPatterns.StripUnsafeCharacters(Fold(raw)));
        if (tidy.Length == 0) return TextCheck.Empty;
        if (UntrustedPatterns.ContainsOutboundReference(tidy)) return TextCheck.Outbound;
        clean = Clip(tidy, max);
        // Cutting a word such as "www" in front of the ellipsis must not create what the check just excluded.
        if (UntrustedPatterns.ContainsOutboundReference(clean)) clean = clean.TrimEnd('…', ' ');
        return TextCheck.Ok;
    }

    /// <summary>Card text on its way to an agent: links, addresses, domains and bank details become placeholders.</summary>
    public static string ForPrompt(string? text, int max) =>
        string.IsNullOrWhiteSpace(text) ? "" :
            Clip(UntrustedPatterns.Redact(Collapse(UntrustedPatterns.StripUnsafeCharacters(Fold(text)))), max);

    public static string Clip(string text, int max)
    {
        if (text.Length <= max) return text;
        var length = max - 1;
        if (length > 0 && char.IsHighSurrogate(text[length - 1])) length--;
        return text[..length].TrimEnd() + "…";
    }

    private static string Collapse(string text) =>
        string.Join(' ', text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));

    private static string Fold(string text)
    {
        try { return text.Normalize(NormalizationForm.FormKC); }
        catch (ArgumentException) { return text; }
    }
}
