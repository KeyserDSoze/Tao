using Tao.Domain.Agents;

namespace Tao.Application.Agents;

/// <summary>The most one run may spend, whatever the daily budget of the user still allows.</summary>
public sealed record RoomBudget
{
    public const int MaxCallsLimit = 60;
    public const long MaxTokensLimit = 500_000;
    public const int MaxRoundsLimit = 3;
    public static readonly RoomBudget Default = new(12, 24_000, 1);

    public int MaxCalls { get; }
    public long MaxTokens { get; }
    public int MaxRounds { get; }

    public RoomBudget(int maxCalls, long maxTokens, int maxRounds)
    {
        if (maxCalls is < 1 or > MaxCallsLimit) throw new ArgumentException("Calls are between 1 and 60.", nameof(maxCalls));
        if (maxTokens is < 1_000 or > MaxTokensLimit) throw new ArgumentException("Tokens are between 1000 and 500000.", nameof(maxTokens));
        if (maxRounds is < 1 or > MaxRoundsLimit) throw new ArgumentException("Rounds are between 1 and 3.", nameof(maxRounds));
        MaxCalls = maxCalls;
        MaxTokens = maxTokens;
        MaxRounds = maxRounds;
    }
}

/// <summary>What a run can cost at most, shown to the user before it starts.</summary>
public sealed record RoomEstimate(int Calls, long Tokens, int Rounds, int Agents);

/// <summary>The day a call is billed to. Today it is the local day of the client, as in the daily briefing.</summary>
public static class RoomUsageDay
{
    // Kept apart on purpose: when the briefing's day changes (a client-chosen time zone lets a user reset their budget)
    // this is the one place to align.
    public static DateOnly Of(DateTimeOffset now, TimeZoneInfo zone) =>
        DateOnly.FromDateTime(TimeZoneInfo.ConvertTime(now, zone).DateTime);
}

public static class RoomEstimator
{
    private const int MaxNotesPerIdea = 2;

    /// <summary>Tokens a call can take: the prompt (counted conservatively at three characters per token) plus the answer cap.</summary>
    public static long CallTokens(int promptCharacters, int maxOutputTokens) => (promptCharacters + 2) / 3 + maxOutputTokens;

    /// <summary>
    /// An upper bound from the roster, the rounds and the cards: one call per agent per round, each with the largest
    /// prompt the protocol allows and the largest answer. Real runs spend less, and stop earlier when ideas converge.
    /// </summary>
    public static RoomEstimate Estimate(DeliberationRoom room, RoomBudget budget, IReadOnlyList<RoomCard> cards,
        AssistantLanguage language, AssistantBudget assistantBudget)
    {
        var calls = new List<long>();
        for (var round = 1; round <= budget.MaxRounds; round++)
        {
            foreach (var charter in room.Roster)
            {
                var ideas = charter.Function == AgentFunction.Decider ? room.MaxIdeas * round : room.MaxIdeas;
                var context = WorstCase(charter.Function, round, ideas);
                var user = RoomPrompts.User(charter, "Wed 23 Dec 23:59", context,
                    RoomPrompts.CardsFor(charter, cards, context));
                var system = RoomPrompts.System(charter, room, language);
                calls.Add(CallTokens(system.Length + user.Length, Math.Min(charter.MaxOutputTokens, assistantBudget.MaxOutputTokens)));
            }
        }
        var taken = calls.Take(budget.MaxCalls).ToArray();
        return new RoomEstimate(taken.Length, taken.Sum(), budget.MaxRounds, room.Roster.Count);
    }

    private static PromptContext WorstCase(AgentFunction function, int round, int ideaCount)
    {
        var text = new string('x', AgentMessage.MaxTextLength);
        var refs = Enumerable.Range(1, AgentMessage.MaxRefs).Select(n => "c" + n).ToArray();
        var ideas = Enumerable.Range(1, ideaCount).Select(n => new IdeaView("i" + n, text,
            new string('x', AgentMessage.MaxWhyLength), new string('x', AgentMessage.MaxRiskLength), refs)).ToArray();
        IReadOnlyList<NoteView> Notes() => ideas.SelectMany(i => Enumerable.Range(0, MaxNotesPerIdea)
            .Select(_ => new NoteView(i.Id, text, refs))).ToArray();
        return function switch
        {
            AgentFunction.Proposer => new PromptContext(round, [], [], [], [],
                round == 1 ? [] : ideas.Select(i => new PreviousView(i.Id, i.Text, "surface", i.Why)).ToArray()),
            AgentFunction.Decider => new PromptContext(round, ideas, Notes(), Notes(),
                ideas.Select(i => new CheckView(i.Id, true, text, refs)).ToArray(), []),
            _ => new PromptContext(round, ideas, [], [], [], [])
        };
    }
}
