using System.Text.Json;
using Tao.Domain.Agents;

namespace Tao.Application.Agents;

/// <summary>Items refused on the way in, by reason. Nothing is cut in silence: the run reports every one.</summary>
public sealed record Discards(int Evidence, int Sanitization, int Schema)
{
    public static readonly Discards None = new(0, 0, 0);
    public static Discards operator +(Discards a, Discards b) =>
        new(a.Evidence + b.Evidence, a.Sanitization + b.Sanitization, a.Schema + b.Schema);
}

/// <summary>A reply read into typed messages. <see cref="Valid"/> is false when the reply had no usable shape at all.</summary>
public sealed record ParsedReply(bool Valid, IReadOnlyList<AgentMessage> Messages, Discards Discards);

/// <summary>What an agent was shown, and so what it may refer to; and how many items one reply may carry.</summary>
public sealed record ParseScope(IReadOnlySet<string> CardRefs, IReadOnlySet<string> IdeaRefs, int MaxItems);

/// <summary>
/// One strict reader per kind of message. It tolerates a sloppy model (unknown keys are ignored, unknown references are
/// dropped, text is cleaned and bounded) but trusts nothing: an item without evidence, with a link, or of the wrong shape
/// is discarded and counted, and every message goes through the domain invariants before it exists.
/// </summary>
public static class AgentReplyParser
{
    private const int MaxEntriesExamined = 50;

    public static ParsedReply Parse(AgentFunction function, string agentId, string json, ParseScope scope)
    {
        var invalid = new ParsedReply(false, [], new Discards(0, 0, 1));
        JsonDocument document;
        try { document = JsonDocument.Parse(json); }
        catch (JsonException) { return invalid; }
        using (document)
        {
            var key = function switch
            {
                AgentFunction.Proposer => "ideas",
                AgentFunction.Challenger => "objections",
                AgentFunction.Defender => "defences",
                AgentFunction.Verifier => "checks",
                _ => "verdicts"
            };
            if (document.RootElement.ValueKind != JsonValueKind.Object ||
                !document.RootElement.TryGetProperty(key, out var list) || list.ValueKind != JsonValueKind.Array)
                return invalid;

            var messages = new List<AgentMessage>();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            var evidence = 0;
            var sanitization = 0;
            var schema = 0;
            var examined = 0;
            foreach (var entry in list.EnumerateArray())
            {
                if (++examined > MaxEntriesExamined) { schema++; continue; }
                var (message, refusal) = ParseEntry(function, agentId, entry, scope, seen);
                switch (refusal)
                {
                    case Refusal.Evidence: evidence++; break;
                    case Refusal.Sanitization: sanitization++; break;
                    case Refusal.Schema: schema++; break;
                    default:
                        if (messages.Count >= scope.MaxItems) schema++;
                        else
                        {
                            messages.Add(message!);
                            if (message!.Target is { } target && function is AgentFunction.Verifier or AgentFunction.Decider) seen.Add(target);
                        }
                        break;
                }
            }
            return new ParsedReply(true, messages, new Discards(evidence, sanitization, schema));
        }
    }

    private enum Refusal { None, Evidence, Sanitization, Schema }

    private static (AgentMessage?, Refusal) ParseEntry(AgentFunction function, string agentId, JsonElement entry,
        ParseScope scope, HashSet<string> seen)
    {
        if (entry.ValueKind != JsonValueKind.Object) return (null, Refusal.Schema);
        try
        {
            return function switch
            {
                AgentFunction.Proposer => Idea(agentId, entry, scope),
                AgentFunction.Challenger => Note(AgentMessageKind.Objection, agentId, entry, scope),
                AgentFunction.Defender => Note(AgentMessageKind.Defence, agentId, entry, scope),
                AgentFunction.Verifier => Check(agentId, entry, scope, seen),
                _ => Decision(agentId, entry, scope, seen)
            };
        }
        catch (ArgumentException)
        {
            // The domain refused what the parser let through: a last guard, never a crash.
            return (null, Refusal.Schema);
        }
    }

    private static (AgentMessage?, Refusal) Idea(string agentId, JsonElement entry, ParseScope scope)
    {
        var text = Text(entry, "text", AgentMessage.MaxTextLength, out var textCheck);
        var why = Text(entry, "why", AgentMessage.MaxWhyLength, out var whyCheck);
        var risk = Text(entry, "risk", AgentMessage.MaxRiskLength, out var riskCheck);
        if (Outbound(textCheck, whyCheck, riskCheck)) return (null, Refusal.Sanitization);
        if (textCheck != TextCheck.Ok || whyCheck != TextCheck.Ok || riskCheck != TextCheck.Ok) return (null, Refusal.Schema);
        var cards = Cards(entry, scope);
        if (cards.Count == 0) return (null, Refusal.Evidence);
        return (AgentMessage.Idea(agentId, text, why, risk, cards), Refusal.None);
    }

    private static (AgentMessage?, Refusal) Note(AgentMessageKind kind, string agentId, JsonElement entry, ParseScope scope)
    {
        var text = Text(entry, "text", AgentMessage.MaxTextLength, out var check);
        if (check == TextCheck.Outbound) return (null, Refusal.Sanitization);
        if (check != TextCheck.Ok || !TryString(entry, "idea", out var idea)) return (null, Refusal.Schema);
        if (!scope.IdeaRefs.Contains(idea)) return (null, Refusal.Evidence);
        var cards = Cards(entry, scope);
        if (cards.Count == 0) return (null, Refusal.Evidence);
        return (kind == AgentMessageKind.Objection
            ? AgentMessage.Objection(agentId, idea, text, cards) : AgentMessage.Defence(agentId, idea, text, cards), Refusal.None);
    }

    private static (AgentMessage?, Refusal) Check(string agentId, JsonElement entry, ParseScope scope, HashSet<string> seen)
    {
        var note = Text(entry, "note", AgentMessage.MaxTextLength, out var check);
        if (check == TextCheck.Outbound) return (null, Refusal.Sanitization);
        if (check != TextCheck.Ok || !TryString(entry, "idea", out var idea) ||
            !entry.TryGetProperty("supported", out var supported) ||
            supported.ValueKind is not (JsonValueKind.True or JsonValueKind.False) || seen.Contains(idea))
            return (null, Refusal.Schema);
        if (!scope.IdeaRefs.Contains(idea)) return (null, Refusal.Evidence);
        var cards = Cards(entry, scope);
        if (supported.GetBoolean() && cards.Count == 0) return (null, Refusal.Evidence);
        return (AgentMessage.Check(agentId, idea, supported.GetBoolean(), note, cards), Refusal.None);
    }

    private static (AgentMessage?, Refusal) Decision(string agentId, JsonElement entry, ParseScope scope, HashSet<string> seen)
    {
        var reason = Text(entry, "reason", AgentMessage.MaxWhyLength, out var check);
        if (check == TextCheck.Outbound) return (null, Refusal.Sanitization);
        if (check != TextCheck.Ok || !TryString(entry, "idea", out var idea) || !TryString(entry, "verdict", out var word) ||
            seen.Contains(idea))
            return (null, Refusal.Schema);
        IdeaVerdict verdict;
        switch (word.Trim().ToLowerInvariant())
        {
            case "surface": verdict = IdeaVerdict.Surface; break;
            case "merge": verdict = IdeaVerdict.Merge; break;
            case "drop": verdict = IdeaVerdict.Drop; break;
            default: return (null, Refusal.Schema);
        }
        if (!scope.IdeaRefs.Contains(idea)) return (null, Refusal.Evidence);
        string? mergeInto = null;
        if (verdict == IdeaVerdict.Merge)
        {
            if (!TryString(entry, "mergeInto", out var target)) return (null, Refusal.Schema);
            if (target == idea || !scope.IdeaRefs.Contains(target)) return (null, Refusal.Evidence);
            mergeInto = target;
        }
        int? rank = verdict == IdeaVerdict.Surface && entry.TryGetProperty("rank", out var value) &&
            value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out var number) && number is >= 1 and <= 99 ? number : null;
        return (AgentMessage.Decision(agentId, idea, verdict, reason, rank, mergeInto), Refusal.None);
    }

    private static bool Outbound(params TextCheck[] checks) => checks.Contains(TextCheck.Outbound);

    private static string Text(JsonElement entry, string name, int max, out TextCheck check)
    {
        check = TextCheck.Empty;
        if (!entry.TryGetProperty(name, out var value) || value.ValueKind != JsonValueKind.String) return "";
        check = UntrustedText.Check(value.GetString(), max, out var clean);
        return clean;
    }

    private static bool TryString(JsonElement entry, string name, out string value)
    {
        value = "";
        if (!entry.TryGetProperty(name, out var element) || element.ValueKind != JsonValueKind.String) return false;
        value = element.GetString()!.Trim();
        return value.Length > 0;
    }

    /// <summary>Only the references this agent was really shown survive; the rest are dropped without a trace in the item.</summary>
    private static List<string> Cards(JsonElement entry, ParseScope scope)
    {
        var cards = new List<string>();
        if (entry.TryGetProperty("refs", out var refs) && refs.ValueKind == JsonValueKind.Array)
            foreach (var reference in refs.EnumerateArray())
                if (reference.ValueKind == JsonValueKind.String && reference.GetString() is { } id &&
                    scope.CardRefs.Contains(id) && !cards.Contains(id) && cards.Count < AgentMessage.MaxRefs)
                    cards.Add(id);
        return cards;
    }
}
