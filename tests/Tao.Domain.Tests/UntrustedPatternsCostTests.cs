using System.Diagnostics;
using Tao.Domain.Agents;
using Xunit;

namespace Tao.Domain.Tests;

public sealed class UntrustedPatternsCostTests
{
    public static TheoryData<string> Crafted => new()
    {
        string.Concat(Enumerable.Repeat("x[.]y[.]", 4000)),
        string.Concat(Enumerable.Repeat("a.b", 10000)),
        string.Concat(Enumerable.Repeat("a-", 15000)) + "!",
        string.Concat(Enumerable.Repeat("a1.", 10000)),
        new string('a', 30000),
        string.Concat(Enumerable.Repeat("1.2.3.", 5000)),
    };

    [Theory]
    [MemberData(nameof(Crafted))]
    public void CraftedLongTextCannotMakeTheScanExpensive(string text)
    {
        var clock = Stopwatch.StartNew();
        _ = UntrustedPatterns.Redact(text);
        _ = UntrustedPatterns.ContainsOutboundReference(text);
        Assert.True(clock.Elapsed < TimeSpan.FromSeconds(1), $"took {clock.Elapsed} on {text.Length} characters");
    }
}
