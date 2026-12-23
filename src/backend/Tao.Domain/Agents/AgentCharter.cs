using System.Text.RegularExpressions;

namespace Tao.Domain.Agents;

/// <summary>What an agent does in the room, by what it contributes to the reasoning, not by a company department.</summary>
public enum AgentFunction { Proposer, Challenger, Defender, Verifier, Decider }

/// <summary>Which model class an agent asks for; the router that maps a tier to a model is a seam in the application.</summary>
public enum ModelTier { Fast, Default, Deep }

/// <summary>The fields of a card an agent may see. The kind and the important/unread flags are always visible.</summary>
[Flags]
public enum AgentDataScope
{
    None = 0,
    Title = 1,
    Times = 2,
    Counterpart = 4,
    Preview = 8,
    All = Title | Times | Counterpart | Preview
}

/// <summary>
/// The mandate of one agent. It is data that one day an agent may write, so it is validated like untrusted
/// input: a slug, short clean text with no links, addresses or control characters, bounded numbers. Its data
/// scope can be narrowed and never widened, and a room refuses a charter that asks for more than the room has.
/// </summary>
public sealed record AgentCharter
{
    public const int MaxNameLength = 60;
    public const int MaxMandateLength = 1200;
    public const int MinOutputTokens = 64;
    public const int MaxOutputTokensLimit = 2000;
    private static readonly Regex Slug = new("^[a-z][a-z0-9-]{1,40}$", RegexOptions.CultureInvariant);

    public string Id { get; }
    public string Name { get; }
    public AgentFunction Function { get; }
    public string Mandate { get; }
    /// <summary>1 (prudent) to 10 (reckless): the temperature and the style of the agent's calls.</summary>
    public int Audacity { get; }
    public AgentDataScope DataScope { get; }
    public ModelTier ModelTier { get; }
    public int MaxOutputTokens { get; }

    private AgentCharter(string id, string name, AgentFunction function, string mandate, int audacity,
        AgentDataScope dataScope, ModelTier modelTier, int maxOutputTokens)
    {
        Id = id;
        Name = name;
        Function = function;
        Mandate = mandate;
        Audacity = audacity;
        DataScope = dataScope;
        ModelTier = modelTier;
        MaxOutputTokens = maxOutputTokens;
    }

    /// <summary>Audacity 1 → 0.2 and 10 → 0.92: prudent voices stay close to the facts, bold ones wander.</summary>
    public double Temperature => Math.Round(0.2 + (Audacity - 1) * 0.08, 2);

    public string StyleHint => Audacity switch
    {
        <= 3 => "prudent: stay close to the facts and the obvious, avoid speculation",
        <= 6 => "balanced: practical, with an occasional fresh angle",
        <= 8 => "bold: look for unusual angles and trade-offs others would skip",
        _ => "very bold: question the assumptions, but never invent facts"
    };

    public bool CanSee(AgentDataScope field) => field != AgentDataScope.None && (DataScope & field) == field;

    /// <summary>Narrows the scope to what <paramref name="limit"/> allows; it can never widen it.</summary>
    public AgentCharter Restrict(AgentDataScope limit) =>
        new(Id, Name, Function, Mandate, Audacity, DataScope & limit, ModelTier, MaxOutputTokens);

    /// <param name="ceiling">The scope of the room the charter will sit in; the charter may not ask for more.</param>
    public static AgentCharter Create(string id, string name, AgentFunction function, string mandate, int audacity,
        AgentDataScope dataScope, ModelTier modelTier, int maxOutputTokens, AgentDataScope? ceiling = null) =>
        Build(id, name, function, mandate, audacity, dataScope, modelTier, maxOutputTokens, ceiling, scanReferences: true);

    /// <summary>
    /// For the mandates written in the source (<see cref="BuiltInCharters"/>): the same checks, except the scan for
    /// links and addresses, which is a timed regular-expression match. A built-in is created while the process
    /// starts, where a cold, starved host can make a match time out, and a timeout counts as "unsafe": the process
    /// would not start. That the built-in text is clean is a test (it goes through <see cref="Create"/>), not a
    /// startup race.
    /// </summary>
    internal static AgentCharter CreateBuiltIn(string id, string name, AgentFunction function, string mandate, int audacity,
        AgentDataScope dataScope, ModelTier modelTier, int maxOutputTokens) =>
        Build(id, name, function, mandate, audacity, dataScope, modelTier, maxOutputTokens, ceiling: null, scanReferences: false);

    private static AgentCharter Build(string id, string name, AgentFunction function, string mandate, int audacity,
        AgentDataScope dataScope, ModelTier modelTier, int maxOutputTokens, AgentDataScope? ceiling, bool scanReferences)
    {
        if (id is null || !Slug.IsMatch(id))
            throw new ArgumentException("The id must be a slug of 2 to 41 lowercase letters, digits and dashes.", nameof(id));
        name = Text(name, MaxNameLength, nameof(name), scanReferences);
        mandate = Text(mandate, MaxMandateLength, nameof(mandate), scanReferences);
        if (!Enum.IsDefined(function)) throw new ArgumentException("Unknown function.", nameof(function));
        if (!Enum.IsDefined(modelTier)) throw new ArgumentException("Unknown model tier.", nameof(modelTier));
        if (audacity is < 1 or > 10) throw new ArgumentException("Audacity is between 1 and 10.", nameof(audacity));
        if ((dataScope & ~AgentDataScope.All) != 0)
            throw new ArgumentException("Unknown data scope.", nameof(dataScope));
        if (maxOutputTokens is < MinOutputTokens or > MaxOutputTokensLimit)
            throw new ArgumentException("The answer size is out of range.", nameof(maxOutputTokens));
        if (ceiling is { } room && (dataScope & ~room) != 0)
            throw new ArgumentException("A charter cannot see more than its room.", nameof(dataScope));
        return new AgentCharter(id, name, function, mandate, audacity, dataScope, modelTier, maxOutputTokens);
    }

    private static string Text(string? value, int max, string parameter, bool scanReferences)
    {
        if (string.IsNullOrWhiteSpace(value) || value.Length > max || UntrustedPatterns.HasUnsafeCharacters(value) ||
            (scanReferences && UntrustedPatterns.ContainsOutboundReference(value)))
            throw new ArgumentException("Missing, oversized or unsafe text.", parameter);
        return value.Trim();
    }
}
