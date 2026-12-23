using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace Tao.Domain.Agents;

/// <summary>
/// What points outside Tao: links, e-mail addresses, bare domains, IP literals and bank details. Text that
/// comes from a card or from another agent is untrusted: none of this may reach a prompt or an outcome.
/// Pure rules, no I/O. Same semantics as the briefing's redaction, plus bare domains and common obfuscations.
/// </summary>
public static partial class UntrustedPatterns
{
    private const string Dot = @"(?:\.|\[\.\]|\(\.\)|\{\.\})";

    [GeneratedRegex(@"(?:\b[a-z][a-z0-9+.-]{1,15}://|\bwww" + Dot + @"|\b(?:javascript|data|mailto|tel|sms):)\S*", RegexOptions.IgnoreCase)]
    private static partial Regex Link();

    [GeneratedRegex(@"[\w.+-]+@[\w-]+(?:" + Dot + @"[\w-]+)+", RegexOptions.IgnoreCase)]
    private static partial Regex Address();

    // A closed list of top-level domains keeps "Fine.Poi" or "v1.2" from being read as a domain.
    [GeneratedRegex(@"(?<![\w@.-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?" + Dot + @")+(?:com|net|org|info|biz|edu|gov|int|io|co|it|eu|de|fr|es|uk|us|ru|cn|su|ch|nl|be|pl|pt|se|no|dk|fi|jp|kr|in|br|mx|ca|au|nz|za|tr|ir|ua|xyz|top|site|online|shop|store|app|dev|ai|me|tv|cc|ly|ws|tk|ml|ga|cf|gq|link|click|live|fun|icu|vip|cloud|tech|pro|example|test|invalid|localhost|local|internal)(?![\w-])(?:[/:?#]\S*)?", RegexOptions.IgnoreCase)]
    private static partial Regex BareDomain();

    [GeneratedRegex(@"(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.]*\w)(?::\d+)?(?:/\S*)?")]
    private static partial Regex IpLiteral();

    [GeneratedRegex(@"\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,4})?\b")]
    private static partial Regex Iban();

    /// <summary>True when the text contains a link, an address, a bare domain, an IP literal or an IBAN.</summary>
    public static bool ContainsOutboundReference(string? text)
    {
        if (string.IsNullOrEmpty(text)) return false;
        var plain = Fold(text);
        return Link().IsMatch(plain) || Address().IsMatch(plain) || BareDomain().IsMatch(plain) ||
            IpLiteral().IsMatch(plain) || Iban().IsMatch(plain);
    }

    /// <summary>Replaces each reference with <c>[link]</c>, <c>[email]</c> or <c>[iban]</c>.</summary>
    public static string Redact(string text)
    {
        var plain = Fold(text);
        plain = Link().Replace(plain, "[link]");
        plain = Address().Replace(plain, "[email]");
        plain = BareDomain().Replace(plain, "[link]");
        plain = IpLiteral().Replace(plain, "[link]");
        return Iban().Replace(plain, "[iban]");
    }

    /// <summary>
    /// Control characters (newlines and tabs included), invisible formatting characters (zero width, bidirectional
    /// overrides), line and paragraph separators, private use and broken surrogates.
    /// </summary>
    public static bool HasUnsafeCharacters(string? text)
    {
        if (string.IsNullOrEmpty(text)) return false;
        foreach (var rune in text.EnumerateRunes())
            if (IsUnsafe(rune)) return true;
        return false;
    }

    /// <summary>Drops the characters <see cref="HasUnsafeCharacters"/> flags, turning breaks and tabs into spaces.</summary>
    public static string StripUnsafeCharacters(string text)
    {
        var clean = new StringBuilder(text.Length);
        foreach (var rune in text.EnumerateRunes())
        {
            if (!IsUnsafe(rune)) clean.Append(rune.ToString());
            else if (rune.Value is '\n' or '\r' or '\t' or 0x2028 or 0x2029) clean.Append(' ');
        }
        return clean.ToString();
    }

    private static bool IsUnsafe(Rune rune) =>
        rune.Value == 0xFFFD || Rune.GetUnicodeCategory(rune) is UnicodeCategory.Control or UnicodeCategory.Format or
            UnicodeCategory.LineSeparator or UnicodeCategory.ParagraphSeparator or UnicodeCategory.PrivateUse or
            UnicodeCategory.OtherNotAssigned or UnicodeCategory.Surrogate;

    /// <summary>Compatibility folding (full-width forms become ASCII) without the invisible characters that hide a link.</summary>
    private static string Fold(string text)
    {
        string folded;
        try { folded = text.Normalize(NormalizationForm.FormKC); }
        catch (ArgumentException) { folded = text; }
        return StripUnsafeCharacters(folded);
    }
}
