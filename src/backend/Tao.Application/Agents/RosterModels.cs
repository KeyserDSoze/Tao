using Tao.Domain;
using Tao.Domain.Agents;

namespace Tao.Application.Agents;

/// <summary>The last thing an agent said, and when (server time).</summary>
public sealed record RosterLine(string Text, DateTimeOffset At);

/// <summary>An agent of the persistent roster. <see cref="Key"/> is the card it works on (opened only for its owner).</summary>
public sealed record RosterAgent(Guid Id, string Seed, WorkItemKind Kind, string Key, DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt, RosterLine? Line);

public enum LineClaimOutcome
{
    /// <summary>No such agent of this actor (also another actor's).</summary>
    NotFound,
    /// <summary>The line of today (UTC) is already there: no second model call.</summary>
    Fresh,
    /// <summary>Another request is writing the line right now.</summary>
    Busy,
    /// <summary>This request may write the line; the agent is reserved for it for a couple of minutes.</summary>
    Claimed
}

public sealed record LineClaim(LineClaimOutcome Outcome, RosterAgent? Agent);

/// <summary>The user already keeps <see cref="RosterRules.MaxAgents"/> agents.</summary>
public sealed class AgentLimitException() : Exception("agent_limit");

/// <summary>No such agent of this user. Another user's agent looks exactly like one that does not exist.</summary>
public sealed class AgentNotFoundException() : Exception("agent_not_found");

/// <summary>The model's line was not usable (not the expected object, empty, or it pointed outside Tao). Nothing is stored.</summary>
public sealed class AgentLineRejectedException() : Exception("line_rejected");

/// <summary>
/// Actor-scoped storage of the roster: the card key and the line are sealed at rest. Writes re-check the consent inside
/// their own transaction (a revocation, which deletes the roster under the same lock, cannot be overtaken); deletions never
/// need it. The store decides freshness and claims with the database clock.
/// </summary>
public interface IAgentRosterStore
{
    /// <summary>The user's agents, oldest first; a line older than its retention does not exist any more.</summary>
    Task<IReadOnlyList<RosterAgent>> ListAsync(string tenantId, string ownerSubject, CancellationToken ct);

    /// <summary>
    /// Creates the agent, or returns the one that already works on that card (<c>Created</c> false). Throws
    /// <see cref="ConsentRequiredException"/> and <see cref="AgentLimitException"/>.
    /// </summary>
    Task<(RosterAgent Agent, bool Created)> CreateAsync(string tenantId, string ownerSubject, string seed,
        RosterRules.Subject subject, CancellationToken ct);

    /// <summary>Throws <see cref="ConsentRequiredException"/>.</summary>
    Task<LineClaim> ClaimLineAsync(string tenantId, string ownerSubject, Guid id, CancellationToken ct);

    /// <summary>Lets go of a claim without writing a line (the request failed). Never needs the consent.</summary>
    Task ReleaseLineClaimAsync(string tenantId, string ownerSubject, Guid id, CancellationToken ct);

    /// <summary>
    /// Replaces the line and moves the use time; null when the agent is gone. Throws <see cref="ConsentRequiredException"/>.
    /// </summary>
    Task<RosterAgent?> SaveLineAsync(string tenantId, string ownerSubject, Guid id, string text, CancellationToken ct);

    /// <summary>Whether an agent was deleted; asking again is not an error.</summary>
    Task<bool> DeleteAsync(string tenantId, string ownerSubject, Guid id, CancellationToken ct);

    /// <summary>How many agents were deleted.</summary>
    Task<int> DeleteAllAsync(string tenantId, string ownerSubject, CancellationToken ct);
}
