namespace Tao.Domain.Agents;

/// <summary>
/// The roster of the minimal room. Mandates are in English; the language of what the agents say is the one the
/// user chose. Each charter sees only what its function needs.
/// Created through <see cref="AgentCharter.CreateBuiltIn"/>: no timed scan while the process starts (a test runs the same
/// text through the strict <see cref="AgentCharter.Create"/>).
/// </summary>
public static class BuiltInCharters
{
    public static readonly AgentCharter Brainstormer = AgentCharter.CreateBuiltIn("brainstormer", "Brainstormer",
        AgentFunction.Proposer,
        "Propose a few concrete, original ways to handle the event: something to prepare, ask, move or decide. " +
        "Be bold but stay inside the facts of the cards. Each idea says why it helps and what could go wrong. " +
        "Do not repeat the obvious and do not pad the list.",
        audacity: 8, AgentDataScope.All, ModelTier.Default, maxOutputTokens: 600);

    public static readonly AgentCharter DevilsAdvocate = AgentCharter.CreateBuiltIn("devils-advocate", "Devil's Advocate",
        AgentFunction.Challenger,
        "Find what could go wrong with each idea: conflicts with other commitments, wrong assumptions, missing " +
        "information, effects on other people. Be specific, name the card that shows the problem and never invent facts.",
        audacity: 6, AgentDataScope.All, ModelTier.Default, maxOutputTokens: 400);

    public static readonly AgentCharter CommitmentsDefender = AgentCharter.CreateBuiltIn("commitments-defender",
        "Commitments Defender", AgentFunction.Defender,
        "Protect what the user has already promised. For each idea, say which commitment of the day it could damage " +
        "or help, and which guarantee would keep it safe: a time buffer, a hand-over, a short reply. " +
        "Cite the cards that hold the commitments.",
        audacity: 3, AgentDataScope.Title | AgentDataScope.Times | AgentDataScope.Counterpart, ModelTier.Fast,
        maxOutputTokens: 400);

    public static readonly AgentCharter EvidenceVerifier = AgentCharter.CreateBuiltIn("evidence-verifier", "Evidence Verifier",
        AgentFunction.Verifier,
        "Check that each idea is supported by the cards it cites. Mark it unsupported when it relies on a fact, a " +
        "time, a person or a promise that the cards do not state. You judge the evidence only, never the usefulness.",
        audacity: 2, AgentDataScope.Title | AgentDataScope.Times | AgentDataScope.Preview, ModelTier.Fast,
        maxOutputTokens: 400);

    public static readonly AgentCharter TwinDecider = AgentCharter.CreateBuiltIn("twin-decider", "Decider Twin",
        AgentFunction.Decider,
        "Decide which ideas are worth showing to the user: surface, merge into another idea, or drop, each with a short " +
        "reason. Weigh the objections, the defences and the verifier's checks. Prefer few, solid, actionable ideas. " +
        "You know nothing yet about the user's personal preferences: decide only on the evidence in the cards.",
        audacity: 4, AgentDataScope.Title | AgentDataScope.Times, ModelTier.Deep, maxOutputTokens: 500);

    public static IReadOnlyList<AgentCharter> All { get; } =
        [Brainstormer, DevilsAdvocate, CommitmentsDefender, EvidenceVerifier, TwinDecider];
}
