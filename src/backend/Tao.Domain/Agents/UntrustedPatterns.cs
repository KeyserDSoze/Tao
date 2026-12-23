using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace Tao.Domain.Agents;

/// <summary>
/// The single rule for what points outside Tao: links, e-mail addresses, bare domains, IP literals and bank details.
/// Text that comes from a card or from a model is untrusted: none of this may reach a prompt, an outcome or a plan.
/// Pure rules, no I/O; used by the daily plan (<c>DailyBriefingService</c>) and by the room alike.
/// <para>
/// What it does: folds the text first (compatibility normalization, so full-width and other look-alike forms become
/// plain ones, and drops control, invisible and bidirectional characters), then looks for schemes (also the defanged
/// <c>hxxp</c>), <c>www</c>, <c>mailto</c>/<c>tel</c>/<c>sms</c>/<c>javascript</c>/<c>data</c> references, addresses
/// (also <c>(at)</c> and <c>[at]</c>), bare domains on a closed list of top-level domains, IPv4 literals and IBANs,
/// with the dots disguised as <c>[.]</c>, <c>(.)</c>, <c>{.}</c>, <c>[dot]</c>, <c>(dot)</c> or written as the full stops
/// of other scripts. What it does not do: phone numbers, arbitrary disguises, domains on a top-level domain outside the
/// list unless a path follows, names with non-ASCII letters (IDN, homographs), lowercase IBANs, defanged IPs.
/// </para>
/// <para>
/// It is built to be cheap and to fail closed: a text is looked at up to <see cref="MaxScanLength"/> characters, every
/// repetition in the patterns is bounded and each match has a timeout. A check refuses what it cannot look at; a
/// redaction keeps only what it could look at, and nothing when a pattern times out.
/// </para>
/// </summary>
public static partial class UntrustedPatterns
{
    /// <summary>
    /// The longest text these rules scan. Every field of Tao that goes through them is far shorter; a longer text cannot
    /// be checked, so a check refuses it and a redaction keeps only this prefix. Together with bounded repetitions in the
    /// patterns and a match timeout, crafted text cannot make the scan expensive (it used to take over a minute).
    /// </summary>
    public const int MaxScanLength = 2000;
    private const int TimeoutMilliseconds = 250;

    // A dot or a disguised one: the full stops that read as a dot in a domain name (U+3002 and U+FF61 survive the
    // compatibility folding; U+FF0E, U+2024 and U+FE52 are listed too so the rule does not rest on the folding alone),
    // the bracketed forms and the spelled-out ones.
    private const string Dot = @"(?:[.\u3002\uFF0E\uFF61\u2024\uFE52]|\[\.\]|\(\.\)|\{\.\}|\[dot\]|\(dot\))";
    private const string At = @"(?:@|\(at\)|\[at\])";

    // A closed list of top-level domains keeps "9.30", "v1.2", "S.p.A." or "notes.md" from reading as a domain.
    private const string Tlds = "(?:com|net|org|info|biz|edu|gov|int|io|co|it|eu|de|fr|es|uk|us|ru|cn|su|ch|nl|be|pl|pt|se|no|dk|fi|" +
        "jp|kr|in|br|mx|ca|au|nz|za|tr|ir|ua|xyz|top|site|online|shop|store|app|dev|ai|me|tv|cc|ly|ws|tk|ml|ga|cf|gq|" +
        "link|click|live|fun|icu|vip|cloud|tech|pro|example|test|invalid|localhost|local|internal)";

    private const string Label = @"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
    private const string LongLabel = @"[a-z0-9][a-z0-9-]{0,61}[a-z0-9]";
    private const string EndOfName = @"(?![\w-])";
    private const string Port = @"(?::\d{1,5})";
    private const string Path = @"[/?#]\S*";

    // Schemes (including the defanged "hxxp"), www, mailto/javascript. "data:", "tel:" and "sms:" are also ordinary words
    // in a card ("Data: 10 maggio", "Tel: 06 123"): they count only when something follows the colon directly.
    [GeneratedRegex(@"(?:\b[a-z][a-z0-9+.-]{1,15}://|\bwww" + Dot + @"|\b(?:javascript|mailto):)\S*|\b(?:data|tel|sms):\S+",
        RegexOptions.IgnoreCase, TimeoutMilliseconds)]
    private static partial Regex Link();

    [GeneratedRegex(@"[\w.+-]{1,64}" + At + @"[\w-]{1,63}(?:" + Dot + @"[\w-]{1,63}){1,8}", RegexOptions.IgnoreCase, TimeoutMilliseconds)]
    private static partial Regex Address();

    // evil.com, sub.evil.co.uk:8080, evil.com/login. Two labels need a second-level label of two characters or more
    // ("p.es." is not a domain, "t.co/x" is); three or more labels always count ("a.b.com"). Any dotted name followed by
    // a path counts whatever its top-level domain (evil.ninja/login). A name is recognised from its last nine labels:
    // a start inside a dotted chain is allowed, so a long run of leading labels cannot hide the domain behind it.
    [GeneratedRegex(@"(?<![\w@-])(?:(?:(?:" + Label + Dot + @"){2,8}|" + LongLabel + Dot + ")" + Tlds + EndOfName + Port + @"?(?:" + Path + ")?" +
        "|" + Label + Dot + Tlds + EndOfName + "(?:" + Port + "(?:" + Path + ")?|" + Path + ")" +
        "|(?:[a-z0-9-]{1,63}" + Dot + @"){1,8}[a-z]{3,24}" + Path + ")", RegexOptions.IgnoreCase, TimeoutMilliseconds)]
    private static partial Regex BareDomain();

    [GeneratedRegex(@"(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.]*\w)(?::\d{1,5})?(?:/\S*)?", RegexOptions.None, TimeoutMilliseconds)]
    private static partial Regex IpLiteral();

    [GeneratedRegex(@"\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,4})?\b", RegexOptions.None, TimeoutMilliseconds)]
    private static partial Regex Iban();

    /// <summary>
    /// Runs every pattern a few times over a short sample, so that the first real text does not pay for the cold start
    /// (JIT and first allocations: on a small, busy host the first scan took half a second, more than the match
    /// timeout). A scan that times out here is simply repeated; nothing is returned and nothing depends on the result.
    /// Call it once while the process starts.
    /// </summary>
    public static void WarmUp()
    {
        const string sample = "Pranzo con Marco alle 9.30, v1.2 S.p.A. report.pdf; scrivi a boss(at)evil[.]com, vedi " +
            "evil.com/login, https://evil.test/x, 10.0.0.1:8080 e IT60X0542811101000000123456";
        for (var round = 0; round < 3; round++)
        {
            ContainsOutboundReference(sample);
            Redact(sample);
            RemoveOutboundReferences(sample);
        }
    }

    /// <summary>
    /// True when the text contains a link, an address, a bare domain, an IP literal or an IBAN. A text that is too long
    /// to scan, or that makes a pattern time out, counts as containing one: it is refused, never let through unchecked.
    /// </summary>
    public static bool ContainsOutboundReference(string? text)
    {
        if (string.IsNullOrEmpty(text)) return false;
        var plain = Fold(text);
        if (plain.Length > MaxScanLength) return true;
        try
        {
            return Address().IsMatch(plain) || Link().IsMatch(plain) || BareDomain().IsMatch(plain) ||
                IpLiteral().IsMatch(plain) || Iban().IsMatch(plain);
        }
        catch (RegexMatchTimeoutException)
        {
            return true;
        }
    }

    /// <summary>
    /// Replaces each reference with <c>[link]</c>, <c>[email]</c> or <c>[iban]</c>. Only the first
    /// <see cref="MaxScanLength"/> characters are kept; on a timeout nothing of the text is kept.
    /// </summary>
    public static string Redact(string text) => Replace(text, "[link]", "[email]", "[iban]", "[link]");

    /// <summary>
    /// Deletes each reference (and closes the gap), for text that comes back from a model and has to read on without
    /// it. Same bound as <see cref="Redact"/>; on a timeout nothing of the text is kept.
    /// </summary>
    public static string RemoveOutboundReferences(string text) => Collapse(Replace(text, "", "", "", ""));

    private static string Replace(string text, string link, string email, string iban, string onTimeout)
    {
        var plain = Fold(text);
        if (plain.Length > MaxScanLength)
        {
            var length = char.IsHighSurrogate(plain[MaxScanLength - 1]) ? MaxScanLength - 1 : MaxScanLength;
            plain = plain[..length];
        }
        try
        {
            plain = Address().Replace(plain, email);
            plain = Link().Replace(plain, link);
            plain = BareDomain().Replace(plain, link);
            plain = IpLiteral().Replace(plain, link);
            return Iban().Replace(plain, iban);
        }
        catch (RegexMatchTimeoutException)
        {
            return onTimeout;
        }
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

    /// <summary>
    /// The form every scan looks at: unsafe characters dropped (broken surrogates included, which compatibility folding
    /// cannot take), then compatibility folding (full-width forms and look-alike dots become plain ones), then a second
    /// drop for anything the folding itself produced, then whitespace collapsed to single spaces (so an IBAN wrapped over
    /// two lines is still one). Texts that are shown or sent on are cleaned the same way.
    /// </summary>
    public static string Fold(string text) =>
        Collapse(StripUnsafeCharacters(StripUnsafeCharacters(text).Normalize(NormalizationForm.FormKC)));

    private static string Collapse(string text) =>
        string.Join(' ', text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
}
