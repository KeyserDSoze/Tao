namespace Tao.Domain.Agents;

/// <summary>
/// The definition of a room: who sits in it (in protocol order), how much of a card the room may show and how
/// many ideas one proposer round may bring. Pure rules, no I/O.
/// </summary>
public sealed record DeliberationRoom
{
    public const int MaxRoster = 8;
    public const int DefaultMaxIdeas = 4;
    public const int MaxIdeasLimit = 8;

    public AgentDataScope Scope { get; }
    public int MaxIdeas { get; }
    /// <summary>In protocol order: proposers, challengers, defenders, verifiers, the decider; stable inside a function.</summary>
    public IReadOnlyList<AgentCharter> Roster { get; }

    private DeliberationRoom(AgentDataScope scope, int maxIdeas, IReadOnlyList<AgentCharter> roster)
    {
        Scope = scope;
        MaxIdeas = maxIdeas;
        Roster = roster;
    }

    public IEnumerable<AgentCharter> Of(AgentFunction function) => Roster.Where(c => c.Function == function);

    public static DeliberationRoom Create(AgentDataScope scope, int maxIdeas, IEnumerable<AgentCharter> roster)
    {
        ArgumentNullException.ThrowIfNull(roster);
        if ((scope & ~AgentDataScope.All) != 0 || !scope.HasFlag(AgentDataScope.Title))
            throw new ArgumentException("A room shows at least the title and nothing outside the known fields.", nameof(scope));
        if (maxIdeas is < 1 or > MaxIdeasLimit) throw new ArgumentException("Ideas per round is out of range.", nameof(maxIdeas));
        var charters = roster.ToArray();
        if (charters.Length is 0 or > MaxRoster) throw new ArgumentException("A room has 1 to 8 agents.", nameof(roster));
        if (charters.Select(c => c.Id).Distinct(StringComparer.Ordinal).Count() != charters.Length)
            throw new ArgumentException("Agent ids are unique inside a room.", nameof(roster));
        if (!charters.Any(c => c.Function == AgentFunction.Proposer))
            throw new ArgumentException("A room needs at least one proposer.", nameof(roster));
        if (charters.Count(c => c.Function == AgentFunction.Decider) > 1)
            throw new ArgumentException("A room has at most one decider.", nameof(roster));
        if (charters.Any(c => (c.DataScope & ~scope) != 0))
            throw new ArgumentException("An agent cannot see more than its room.", nameof(roster));
        return new DeliberationRoom(scope, maxIdeas,
            charters.Select((c, i) => (c, i)).OrderBy(x => x.c.Function).ThenBy(x => x.i).Select(x => x.c).ToArray());
    }

    /// <summary>The minimal room: the five built-in voices, each narrowed to what the room shows.</summary>
    public static DeliberationRoom Minimal(AgentDataScope? scope = null)
    {
        var shown = scope ?? AgentDataScope.All;
        return Create(shown, DefaultMaxIdeas, BuiltInCharters.All.Select(c => c.Restrict(shown)));
    }

    /// <summary>A room that shows at most <paramref name="limit"/>; every agent is narrowed with it. It never widens.</summary>
    public DeliberationRoom Restrict(AgentDataScope limit)
    {
        var narrowed = Scope & limit;
        return Create(narrowed, MaxIdeas, Roster.Select(c => c.Restrict(narrowed)));
    }
}
