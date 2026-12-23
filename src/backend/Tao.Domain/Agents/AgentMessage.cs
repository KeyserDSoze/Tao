using System.Text.RegularExpressions;

namespace Tao.Domain.Agents;

public enum AgentMessageKind { Idea, Objection, Defence, Check, Decision }

/// <summary>What the decider does with an idea.</summary>
public enum IdeaVerdict { Surface, Merge, Drop }

/// <summary>
/// One typed message between agents. It can exist only if it is short, clean text (no links, addresses or control
/// characters), its references are well formed and, where it claims something, it cites a card: evidence or silence.
/// Card references are <c>c1</c>…, idea references <c>i1</c>…; whether a reference was really sent is checked where the
/// message is read.
/// </summary>
public sealed record AgentMessage
{
    public const int MaxTextLength = 240;
    public const int MaxWhyLength = 200;
    public const int MaxRiskLength = 160;
    public const int MaxRefs = 6;
    private static readonly Regex Slug = new("^[a-z][a-z0-9-]{1,40}$", RegexOptions.CultureInvariant);
    private static readonly Regex CardRef = new("^c[1-9][0-9]{0,2}$", RegexOptions.CultureInvariant);
    private static readonly Regex IdeaRef = new("^i[1-9][0-9]{0,2}$", RegexOptions.CultureInvariant);

    public AgentMessageKind Kind { get; }
    public string AgentId { get; }
    public string Text { get; }
    /// <summary>For an idea its card references; otherwise the idea it is about first, then the cards (and a merge target).</summary>
    public IReadOnlyList<string> Refs { get; }
    public string? Why { get; }
    public string? Risk { get; }
    public bool? Supported { get; }
    public IdeaVerdict? Verdict { get; }
    public int? Rank { get; }

    private AgentMessage(AgentMessageKind kind, string agentId, string text, IReadOnlyList<string> refs, string? why = null,
        string? risk = null, bool? supported = null, IdeaVerdict? verdict = null, int? rank = null)
    {
        Kind = kind;
        AgentId = agentId;
        Text = text;
        Refs = refs;
        Why = why;
        Risk = risk;
        Supported = supported;
        Verdict = verdict;
        Rank = rank;
    }

    public IReadOnlyList<string> CardRefs => Refs.Where(r => r[0] == 'c').ToArray();
    public IReadOnlyList<string> IdeaRefs => Refs.Where(r => r[0] == 'i').ToArray();
    /// <summary>The idea an objection, defence, check or decision is about.</summary>
    public string? Target => Kind == AgentMessageKind.Idea ? null : IdeaRefs.FirstOrDefault();
    public string? MergeInto => Kind == AgentMessageKind.Decision && Verdict == IdeaVerdict.Merge ? IdeaRefs.ElementAtOrDefault(1) : null;

    public static AgentMessage Idea(string agentId, string text, string why, string risk, IEnumerable<string> refs)
    {
        var cards = Cards(refs, required: true);
        return new AgentMessage(AgentMessageKind.Idea, Agent(agentId), Clean(text, MaxTextLength, nameof(text)), cards,
            why: Clean(why, MaxWhyLength, nameof(why)), risk: Clean(risk, MaxRiskLength, nameof(risk)));
    }

    public static AgentMessage Objection(string agentId, string ideaId, string text, IEnumerable<string> refs) =>
        About(AgentMessageKind.Objection, agentId, ideaId, text, refs, cardRequired: true);

    public static AgentMessage Defence(string agentId, string ideaId, string text, IEnumerable<string> refs) =>
        About(AgentMessageKind.Defence, agentId, ideaId, text, refs, cardRequired: true);

    /// <summary>A "supported" check must cite the cards that support the idea; "unsupported" may cite none.</summary>
    public static AgentMessage Check(string agentId, string ideaId, bool supported, string note, IEnumerable<string> refs)
    {
        var about = About(AgentMessageKind.Check, agentId, ideaId, note, refs, cardRequired: supported);
        return new AgentMessage(about.Kind, about.AgentId, about.Text, about.Refs, supported: supported);
    }

    public static AgentMessage Decision(string agentId, string ideaId, IdeaVerdict verdict, string reason, int? rank,
        string? mergeInto)
    {
        if (!Enum.IsDefined(verdict)) throw new ArgumentException("Unknown verdict.", nameof(verdict));
        var refs = new List<string> { Idea(ideaId, nameof(ideaId)) };
        if (verdict == IdeaVerdict.Merge)
        {
            if (mergeInto is null || mergeInto == ideaId) throw new ArgumentException("A merge needs another idea.", nameof(mergeInto));
            refs.Add(Idea(mergeInto, nameof(mergeInto)));
        }
        else if (mergeInto is not null) throw new ArgumentException("Only a merge has a target.", nameof(mergeInto));
        if (rank is < 1 or > 99) throw new ArgumentException("A rank starts at 1.", nameof(rank));
        return new AgentMessage(AgentMessageKind.Decision, Agent(agentId), Clean(reason, MaxWhyLength, nameof(reason)), refs,
            verdict: verdict, rank: rank);
    }

    private static AgentMessage About(AgentMessageKind kind, string agentId, string ideaId, string text,
        IEnumerable<string> refs, bool cardRequired)
    {
        var all = new List<string> { Idea(ideaId, nameof(ideaId)) };
        all.AddRange(Cards(refs, cardRequired));
        return new AgentMessage(kind, Agent(agentId), Clean(text, MaxTextLength, nameof(text)), all);
    }

    private static string Agent(string agentId) =>
        agentId is not null && Slug.IsMatch(agentId) ? agentId : throw new ArgumentException("Invalid agent id.", nameof(agentId));

    private static string Idea(string id, string parameter) =>
        id is not null && IdeaRef.IsMatch(id) ? id : throw new ArgumentException("An idea reference looks like i1.", parameter);

    private static List<string> Cards(IEnumerable<string> refs, bool required)
    {
        ArgumentNullException.ThrowIfNull(refs);
        var distinct = refs.Distinct(StringComparer.Ordinal).ToList();
        if (distinct.Count > MaxRefs) throw new ArgumentException("Too many references.", nameof(refs));
        if (distinct.Any(r => r is null || !CardRef.IsMatch(r)))
            throw new ArgumentException("A card reference looks like c1.", nameof(refs));
        if (required && distinct.Count == 0) throw new ArgumentException("Evidence or silence: cite at least one card.", nameof(refs));
        return distinct;
    }

    private static string Clean(string? text, int max, string parameter)
    {
        if (string.IsNullOrWhiteSpace(text) || text.Length > max || UntrustedPatterns.HasUnsafeCharacters(text) ||
            UntrustedPatterns.ContainsOutboundReference(text))
            throw new ArgumentException("Missing, oversized or unsafe text.", parameter);
        return text.Trim();
    }
}
