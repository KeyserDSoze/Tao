using Tao.Application;

namespace Tao.Domain.Tests;

/// <summary>In-memory stand-in for the access audit: keeps what would be written and can be told to fail.</summary>
internal sealed class McpAccessAuditFake : IMcpAccessAudit
{
    public List<(string Tenant, string Subject, string Tool, string ClientId, int Items, string Outcome)> Rows { get; } = [];
    public Exception? Fail { get; set; }

    public Task RecordAsync(string tenantId, string ownerSubject, string tool, string clientId, int items, string outcome,
        CancellationToken ct)
    {
        if (Fail is not null) return Task.FromException(Fail);
        Rows.Add((tenantId, ownerSubject, tool, clientId, items, outcome));
        return Task.CompletedTask;
    }

    public Task<McpAccessPage> PageAsync(string tenantId, string ownerSubject, int limit, McpAccessCursor? before,
        CancellationToken ct) => Task.FromResult(new McpAccessPage([], null));
}
