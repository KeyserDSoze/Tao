using System.Diagnostics;
using Tao.Domain.Agents;
using Xunit;

namespace Tao.Domain.Tests;

public sealed class UntrustedPatternsCostTests
{
    // Texts that contain no reference at all: a scan that gives up (a timeout) would show as a changed text.
    private static string[] BenignTexts() =>
    [
        string.Concat(Enumerable.Repeat("x[.]y[.]", 4000)),
        string.Concat(Enumerable.Repeat("x[.]y(dot)", 3000)),
        string.Concat(Enumerable.Repeat("a.b", 10000)),
        string.Concat(Enumerable.Repeat("a-", 15000)) + "!",
        string.Concat(Enumerable.Repeat("a1.", 10000)),
        new string('a', 30000),
        string.Concat(Enumerable.Repeat("1.2.3.", 5000)),
        string.Concat(Enumerable.Repeat("a(at)b", 5000)),
        string.Concat(Enumerable.Repeat("a@", 5000)),
        string.Concat(Enumerable.Repeat("[at]", 5000)),
        string.Concat(Enumerable.Repeat("(dot)", 5000)),
        string.Concat(Enumerable.Repeat("a(dot)", 4000)),
        string.Concat(Enumerable.Repeat("x\u3002y", 4000)),
        string.Concat(Enumerable.Repeat("www", 4000)),
        string.Concat(Enumerable.Repeat("http:/", 4000)),
        string.Concat(Enumerable.Repeat(new string('a', 63) + "-", 200)),
        string.Concat(Enumerable.Repeat(new string('a', 62) + ".", 200)),
        string.Concat(Enumerable.Repeat("a.", 5000)),
        string.Concat(Enumerable.Repeat("tel: ", 3000)),
        string.Concat(Enumerable.Repeat("x.y ", 250_000)),
    ];

    public static TheoryData<string> Benign => new(BenignTexts());

    // Texts that do contain references, in shapes that are expensive for a loose pattern.
    private static string[] DenseTexts() =>
    [
        string.Concat(Enumerable.Repeat("a(at)b.", 3000)),
        string.Concat(Enumerable.Repeat("example.", 3000)),
        string.Concat(Enumerable.Repeat("co.", 3000)),
        string.Concat(Enumerable.Repeat("1.2.3.4 ", 1000)),
        string.Concat(Enumerable.Repeat("IT60 ", 1000)),
        string.Concat(Enumerable.Repeat("www.", 3000)),
        string.Concat(Enumerable.Repeat("http://a ", 1000)),
        string.Concat(Enumerable.Repeat("x.com/", 1500)),
        string.Concat(Enumerable.Repeat("x.ninja/", 1500)),
        new string('\u200B', 30000) + "evil.com",
        string.Concat(Enumerable.Repeat("ｅｖｉｌ．ｃｏｍ", 3000)),
    ];

    public static TheoryData<string> Crafted => new(BenignTexts().Concat(DenseTexts()));

    [Theory]
    [MemberData(nameof(Crafted))]
    public void CraftedLongTextCannotMakeTheScanExpensive(string text)
    {
        var clock = Stopwatch.StartNew();
        _ = UntrustedPatterns.Redact(text);
        _ = UntrustedPatterns.RemoveOutboundReferences(text);
        _ = UntrustedPatterns.ContainsOutboundReference(text);
        Assert.True(clock.Elapsed < TimeSpan.FromSeconds(1), $"took {clock.Elapsed} on {text.Length} characters");
    }

    [Theory]
    [MemberData(nameof(Benign))]
    public void ABenignCraftedTextIsNeverMistakenForAScanThatGaveUp(string text)
    {
        var bounded = text[..Math.Min(text.Length, UntrustedPatterns.MaxScanLength)];
        Assert.Equal(bounded, UntrustedPatterns.Redact(text));
        Assert.Equal(bounded.Trim(), UntrustedPatterns.RemoveOutboundReferences(text));
        Assert.Equal(text.Length > UntrustedPatterns.MaxScanLength, UntrustedPatterns.ContainsOutboundReference(text));
    }
}
