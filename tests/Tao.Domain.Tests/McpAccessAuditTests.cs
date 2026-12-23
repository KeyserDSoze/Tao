using System.Text.Json;
using System.Text.Json.Nodes;
using Tao.Application;
using Xunit;

namespace Tao.Domain.Tests;

/// <summary>
/// Every call to an MCP tool leaves one line in the user's access history, whatever its outcome and without any content;
/// an access that cannot be recorded does not happen (the answer is withheld).
/// </summary>
public sealed class McpAccessAuditTests
{
    private static readonly McpCaller Alice = new("tenant-1", "alice", "claude-desktop");
    private const string Call = """{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"cards","arguments":{"q":"ARGUMENT-SECRET"}}}""";

    private static JsonElement Parse(string json) => JsonDocument.Parse(json).RootElement.Clone();

    private static async Task<JsonObject?> Run(McpServer server, string json, McpCaller? caller = null) =>
        await server.HandleAsync(Parse(json), caller ?? Alice, default);

    private static (McpServer Server, McpAccessAuditFake Audit, CardsTool Tool, Consent Consent) Create(
        Exception? toolFails = null, bool refuse = false, McpToolResult? result = null)
    {
        var audit = new McpAccessAuditFake();
        var tool = new CardsTool { Throw = toolFails, Result = result };
        var consent = new Consent { Refuse = refuse };
        return (new McpServer([tool], consent, audit), audit, tool, consent);
    }

    [Fact]
    public async Task ACallLeavesOneLineWithTheToolTheClientTheCountAndTheOutcomeAndNoContent()
    {
        var (server, audit, tool, _) = Create();

        var reply = await Run(server, Call);

        Assert.False(reply!["result"]!["isError"]!.GetValue<bool>());
        Assert.Equal(1, tool.Runs);
        var row = Assert.Single(audit.Rows);
        Assert.Equal(("tenant-1", "alice", "cards", "claude-desktop", 3, "ok"), row);
        // The row has no place for a content: not the argument, not a word of the answer.
        Assert.DoesNotContain("ARGUMENT-SECRET", row.ToString());
        Assert.DoesNotContain("SECRET-CARD", row.ToString());
    }

    [Fact]
    public async Task ARefusalForMissingConsentIsRecordedToo()
    {
        var (server, audit, tool, consent) = Create(refuse: true);

        var reply = await Run(server, Call);

        Assert.True(reply!["result"]!["isError"]!.GetValue<bool>());
        Assert.StartsWith("consent_required", reply["result"]!["content"]![0]!["text"]!.GetValue<string>());
        Assert.Equal(0, tool.Runs);
        Assert.Equal(1, consent.Checks);
        Assert.Equal([("tenant-1", "alice", "cards", "claude-desktop", 0, "consent_required")], audit.Rows);
    }

    [Fact]
    public async Task BadArgumentsAndUnexpectedFailuresAreRecordedAsErrorsWithoutTheirMessage()
    {
        var (bad, badAudit, _, _) = Create(new ArgumentException("invalid_q"));
        var (broken, brokenAudit, _, _) = Create(new InvalidOperationException("password=hunter2 at db-host-7"));

        Assert.True((await Run(bad, Call))!["result"]!["isError"]!.GetValue<bool>());
        Assert.True((await Run(broken, Call))!["result"]!["isError"]!.GetValue<bool>());

        Assert.Equal([("tenant-1", "alice", "cards", "claude-desktop", 0, "error")], badAudit.Rows);
        Assert.Equal([("tenant-1", "alice", "cards", "claude-desktop", 0, "error")], brokenAudit.Rows);
        Assert.DoesNotContain("hunter2", string.Join(' ', brokenAudit.Rows));
    }

    [Fact]
    public async Task AToolThatAnswersWithAnErrorIsRecordedAsAnErrorWithNoItems()
    {
        var (server, audit, _, _) = Create(result: new McpToolResult("nothing today", null, IsError: true, Items: 4));

        await Run(server, Call);

        Assert.Equal([("tenant-1", "alice", "cards", "claude-desktop", 0, "error")], audit.Rows);
    }

    [Fact]
    public async Task AnAccessThatCannotBeRecordedDoesNotHappenTheAnswerIsWithheld()
    {
        var (server, audit, tool, _) = Create();
        audit.Fail = new InvalidOperationException("database is down");

        var reply = await Run(server, Call);

        Assert.True(reply!["result"]!["isError"]!.GetValue<bool>());
        Assert.Equal("tool_failed", reply["result"]!["content"]![0]!["text"]!.GetValue<string>());
        Assert.DoesNotContain("SECRET-CARD", reply.ToJsonString());
        Assert.Null(reply["result"]!["structuredContent"]);
        Assert.Equal(1, tool.Runs);

        var (refused, refusedAudit, _, _) = Create(refuse: true);
        refusedAudit.Fail = new InvalidOperationException("database is down");
        var refusal = await Run(refused, Call);
        Assert.Equal("tool_failed", refusal!["result"]!["content"]![0]!["text"]!.GetValue<string>());

        var (invalid, invalidAudit, _, _) = Create(new ArgumentException("invalid_q"));
        invalidAudit.Fail = new InvalidOperationException("database is down");
        var bad = await Run(invalid, Call);
        Assert.Equal("tool_failed", bad!["result"]!["content"]![0]!["text"]!.GetValue<string>());
    }

    [Fact]
    public async Task OnlyCallsToAKnownToolAreAuditedNotTheProtocolHandshakeNorMalformedRequests()
    {
        var (server, audit, tool, consent) = Create();

        await Run(server, """{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}""");
        await Run(server, """{"jsonrpc":"2.0","id":2,"method":"ping"}""");
        await Run(server, """{"jsonrpc":"2.0","id":3,"method":"tools/list"}""");
        await Run(server, """{"jsonrpc":"2.0","method":"notifications/initialized"}""");
        await Run(server, """{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"delete_everything"}}""");
        await Run(server, """{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{}}""");
        await Run(server, """{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"cards","arguments":[1]}}""");

        Assert.Empty(audit.Rows);
        Assert.Equal(0, tool.Runs);
        Assert.Equal(0, consent.Checks);
    }

    [Fact]
    public async Task TheClientIsRecordedAsTheTokenCarriesItAndNeverFromTheRequest()
    {
        var (server, audit, _, _) = Create();
        var body = """{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"cards","arguments":{"client_id":"forged","azp":"forged"},"_meta":{"clientId":"forged"}}}""";

        await Run(server, body, new McpCaller("tenant-1", "alice", "from-the-token"));
        await Run(server, body, new McpCaller("tenant-1", "alice"));
        await Run(server, body, new McpCaller("tenant-1", "alice", "bad\nclient\u0000id"));
        await Run(server, body, new McpCaller("tenant-1", "alice", new string('x', 300)));

        Assert.Equal(["from-the-token", "", "", new string('x', McpClientId.MaxLength)], audit.Rows.Select(r => r.ClientId));
    }

    [Fact]
    public async Task EachLineBelongsToTheActorOfTheTokenOnly()
    {
        var (server, audit, _, _) = Create();

        await Run(server, Call, new McpCaller("tenant-1", "alice", "c"));
        await Run(server, Call, new McpCaller("tenant-2", "bob", "c"));

        Assert.Equal([("tenant-1", "alice"), ("tenant-2", "bob")], audit.Rows.Select(r => (r.Tenant, r.Subject)));
    }

    [Theory]
    [InlineData(null, "")]
    [InlineData("", "")]
    [InlineData("tao-mcp", "tao-mcp")]
    [InlineData("https://client.example/metadata.json", "https://client.example/metadata.json")]
    [InlineData("has space", "")]
    [InlineData("new\nline", "")]
    [InlineData("accentàto", "")]
    public void AClientIdentifierIsVisibleAsciiOrUnknown(string? raw, string expected) =>
        Assert.Equal(expected, McpClientId.Normalize(raw));

    [Fact]
    public void ACursorRoundTripsAndOnlyACanonicalOneIsAccepted()
    {
        var cursor = new McpAccessCursor(new DateTimeOffset(2026, 12, 23, 8, 0, 0, TimeSpan.Zero), Guid.NewGuid());
        Assert.True(McpAccessCursor.TryDecode(cursor.Encode(), out var back));
        Assert.Equal(cursor, back);
        Assert.False(McpAccessCursor.TryDecode(null, out _));
        Assert.False(McpAccessCursor.TryDecode("", out _));
        Assert.False(McpAccessCursor.TryDecode("c1." + cursor.Encode()[3..], out _));
        Assert.False(McpAccessCursor.TryDecode(new MemoryPageCursor(cursor.At, cursor.Id).Encode(), out _));
        Assert.False(McpAccessCursor.TryDecode(cursor.Encode() + "x", out _));
    }

    [Theory]
    [InlineData(0)]
    [InlineData(-1)]
    [InlineData(51)]
    public async Task AHistoryPageHasBoundsCheckedBeforeAnyRead(int limit)
    {
        var history = new McpAccessHistory(new McpAccessAuditFake());
        await Assert.ThrowsAsync<ArgumentException>(() => history.PageAsync("t", "alice", limit, null, default));
        await Assert.ThrowsAsync<ArgumentException>(() => history.PageAsync("t", "alice", 10, "not-a-cursor", default));
        await history.PageAsync("t", "alice", 50, null, default);
        await history.PageAsync("t", "alice", null, null, default);
    }

    [Fact]
    public void TheRetentionOfTheHistoryDefaultsToHalfAYearAndStaysWithinBounds()
    {
        Assert.Equal(180, new McpAccessAuditOptions().RetentionDays);
        Assert.Equal(180, McpAccessAuditOptions.FromConfiguration(null).RetentionDays);
        Assert.Equal(365, McpAccessAuditOptions.FromConfiguration("365").RetentionDays);
        Assert.Throws<ArgumentOutOfRangeException>(() => McpAccessAuditOptions.FromConfiguration("29"));
        Assert.Throws<ArgumentOutOfRangeException>(() => McpAccessAuditOptions.FromConfiguration("1096"));
        Assert.Throws<InvalidOperationException>(() => McpAccessAuditOptions.FromConfiguration("soon"));
        Assert.Throws<InvalidOperationException>(() => McpAccessAuditOptions.FromConfiguration("-5"));
    }

    private sealed class Consent : IConsentGuard
    {
        public bool Refuse { get; init; }
        public int Checks { get; private set; }

        public Task EnsureActiveAsync(string tenantId, string ownerSubject, string source, string purpose, CancellationToken ct)
        {
            Checks++;
            return Refuse ? Task.FromException(new ConsentRequiredException()) : Task.CompletedTask;
        }
    }

    private sealed class CardsTool : IMcpTool
    {
        public int Runs { get; private set; }
        public Exception? Throw { get; init; }
        public McpToolResult? Result { get; init; }
        public string Name => "cards";
        public string Title => "Cards";
        public string Description => "Three cards.";
        public JsonObject InputSchema => new() { ["type"] = "object" };

        public Task<McpToolResult> CallAsync(JsonElement arguments, McpCaller caller, CancellationToken ct)
        {
            Runs++;
            if (Throw is not null) throw Throw;
            return Task.FromResult(Result ?? new McpToolResult("SECRET-CARD one, SECRET-CARD two, SECRET-CARD three",
                new JsonObject { ["cards"] = "SECRET-CARD" }, Items: 3));
        }
    }
}
