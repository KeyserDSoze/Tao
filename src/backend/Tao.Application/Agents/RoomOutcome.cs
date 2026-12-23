using Tao.Domain.Agents;

namespace Tao.Application.Agents;

/// <summary>Why the room stopped: nothing (it did the whole pass), the budget, the round cap, convergence, or an error.</summary>
public enum RoomStop { None, Budget, Rounds, Converged, Error }

/// <summary>Every idea is only proposed for now; accepting, adapting or rejecting belong to a later design.</summary>
public enum IdeaStatus { Proposed }

/// <param name="VerdictBy">
/// Who decided: the decider's id, the verifier's id when its check overrode the decider, or <c>tao</c> when a structural
/// rule did (a merge into an idea that is not shown). Null while nobody has decided.
/// </param>
public sealed record RoomIdea(string Id, string AgentId, string Text, string Why, string Risk, IReadOnlyList<string> Refs,
    IdeaStatus Status, bool? Verified, IdeaVerdict? Verdict, string? VerdictReason, string? VerdictBy, int? Rank,
    string? MergedInto, int Round);

/// <summary>A message of the trace: why an agent said what it said, with the references that support it.</summary>
public sealed record TraceMessage(AgentMessageKind Kind, string Text, IReadOnlyList<string> Refs, string? Target,
    string? Why, string? Risk, bool? Supported, IdeaVerdict? Verdict, int? Rank);

public sealed record RoomTraceEntry(string AgentId, string AgentName, AgentFunction Function, int Round,
    IReadOnlyList<TraceMessage> Messages);

/// <summary>What the run cost and what Tao refused on the way: nothing is cut in silence.</summary>
public sealed record RoomCounts(int Calls, long Tokens, int EvidenceDiscards, int SanitizationDiscards, int SchemaDiscards);

/// <summary>Tells the client which of its own cards a reference such as <c>c1</c> stands for. No card content.</summary>
public sealed record RoomCardRef(string Ref, string Key);

/// <summary>
/// AI output, labeled as such, never stored and never executed. <see cref="Ideas"/> are ordered: shown first, then not yet
/// decided, then merged, then dropped. A partial outcome (<see cref="StoppedBy"/> budget or error) keeps what was paid for.
/// </summary>
public sealed record RoomOutcome(IReadOnlyList<RoomIdea> Ideas, IReadOnlyList<RoomTraceEntry> Trace, RoomCounts Counts,
    IReadOnlyList<RoomCardRef> Cards, string Model, DateTimeOffset GeneratedAt, RoomStop StoppedBy, string? ErrorCode,
    AssistantUsageSnapshot Usage)
{
    public string Label => "AI";
    public bool Partial => StoppedBy is RoomStop.Budget or RoomStop.Error;
    public int CardsSent => Cards.Count;
}
