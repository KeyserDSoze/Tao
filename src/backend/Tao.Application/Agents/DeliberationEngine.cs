using System.Globalization;
using Tao.Domain.Agents;

namespace Tao.Application.Agents;

/// <param name="TimeZone">Only used to write "now" for the agents; the cards already carry their local times.</param>
public sealed record RoomRun(string TenantId, string OwnerSubject, DateOnly Day, DeliberationRoom Room, RoomBudget Budget,
    IReadOnlyList<RoomCard> Cards, AssistantLanguage Language, DateTimeOffset Now, TimeZoneInfo? TimeZone = null);

/// <summary>
/// The deliberation protocol. Per round: the proposers bring ideas, the challengers and defenders (independent, so
/// concurrent up to a cap) answer them, the verifiers check the evidence, the decider decides what to show. Every reply is
/// read by a strict parser; every call reserves one call of the user's daily budget first; when a budget ends the room
/// stops and returns what it already has. Nothing is stored and nothing is executed.
/// </summary>
public sealed class DeliberationEngine
{
    private const string UnsupportedReason = "Not supported by the cards (checked by the verifier).";
    private const string OrphanMergeReason = "The idea it was merged into is not shown.";
    private const string StructuralRule = "tao";

    private readonly IAgentModelResolver _models;
    private readonly IAssistantUsageStore _usage;
    private readonly AssistantBudget _budget;
    private readonly int _maxConcurrency;

    /// <param name="maxConcurrency">How many calls of one stage may be in flight at once.</param>
    public DeliberationEngine(IAgentModelResolver models, IAssistantUsageStore usage, AssistantBudget budget,
        int maxConcurrency = 2)
    {
        _models = models;
        _usage = usage;
        _budget = budget;
        _maxConcurrency = maxConcurrency;
    }

    public Task<RoomOutcome> RunAsync(RoomRun run, CancellationToken ct) => new Session(this, run).RunAsync(ct);

    private sealed record Resolved(IdeaVerdict? Verdict, string? Reason, string? By, int? Rank, string? MergedInto);

    private sealed class IdeaState(string id, AgentMessage message, int round)
    {
        public string Id { get; } = id;
        public AgentMessage Message { get; } = message;
        public int Round { get; } = round;
        public List<AgentMessage> Objections { get; } = [];
        public List<AgentMessage> Defences { get; } = [];
        public AgentMessage? Check { get; set; }
        public AgentMessage? Decision { get; set; }
    }

    private sealed record Step(AgentCharter Charter, string System, string User, ParseScope Scope, int OutputCap);

    private sealed record StepResult(AgentCharter Charter, ParsedReply? Reply, RoomStop Stop, string? ErrorCode);

    /// <summary>Calls and tokens of one run, safe for the concurrent steps of a stage. Tokens are checked as projections.</summary>
    private sealed class Meter(RoomBudget limits)
    {
        private readonly object _gate = new();
        private int _calls;
        private long _spent;
        private long _inFlight;
        public int Calls { get { lock (_gate) return _calls; } }
        public long Tokens { get { lock (_gate) return _spent; } }

        public bool TryBegin(long projected)
        {
            lock (_gate)
            {
                if (_calls >= limits.MaxCalls || _spent + _inFlight + projected > limits.MaxTokens) return false;
                _calls++;
                _inFlight += projected;
                return true;
            }
        }

        public void Abort(long projected)
        {
            lock (_gate)
            {
                _calls--;
                _inFlight -= projected;
            }
        }

        public void End(long projected, long actual)
        {
            lock (_gate)
            {
                _inFlight -= projected;
                _spent += actual;
            }
        }
    }

    private sealed class Session(DeliberationEngine engine, RoomRun run)
    {
        private readonly DeliberationRoom _room = run.Room;
        private readonly List<IdeaState> _ideas = [];
        private readonly List<RoomTraceEntry> _trace = [];
        private readonly Meter _meter = new(run.Budget);
        private Discards _discards = Discards.None;
        private RoomStop _stop = RoomStop.None;
        private string? _errorCode;
        private int _replies;

        public async Task<RoomOutcome> RunAsync(CancellationToken ct)
        {
            var end = RoomStop.None;
            for (var round = 1; round <= run.Budget.MaxRounds && _stop == RoomStop.None; round++)
            {
                var added = await RoundAsync(round, ct);
                if (_stop != RoomStop.None) break;
                var resolved = Resolve();
                var surfaced = added.Count(i => resolved[i.Id].Verdict == IdeaVerdict.Surface);
                if (round == run.Budget.MaxRounds)
                {
                    end = run.Budget.MaxRounds == 1 ? RoomStop.None : surfaced > 0 ? RoomStop.Rounds : RoomStop.Converged;
                    break;
                }
                if (surfaced == 0 && (round >= 2 || added.Count == 0))
                {
                    end = RoomStop.Converged;
                    break;
                }
            }
            return await OutcomeAsync(_stop != RoomStop.None ? _stop : end, ct);
        }

        private async Task<IReadOnlyList<IdeaState>> RoundAsync(int round, CancellationToken ct)
        {
            // 1. Proposers bring ideas; in later rounds they see what became of the earlier ones.
            var previous = round == 1 ? [] : _ideas.Select(PreviousOf).ToArray();
            var proposals = _room.Of(AgentFunction.Proposer)
                .Select(c => Build(c, new PromptContext(round, [], [], [], [], previous))).ToArray();
            var results = await StageAsync(proposals, round, ct);
            var added = new List<IdeaState>();
            foreach (var message in results.SelectMany(r => r.Reply?.Messages ?? []))
            {
                if (added.Count >= _room.MaxIdeas) { _discards += new Discards(0, 0, 1); continue; }
                var idea = new IdeaState("i" + (_ideas.Count + 1).ToString(CultureInfo.InvariantCulture), message, round);
                _ideas.Add(idea);
                added.Add(idea);
            }
            if (_stop != RoomStop.None || added.Count == 0) return added;

            // 2. Challengers and defenders work on the same ideas independently of each other.
            var shown = added.Select(ViewOf).ToArray();
            var review = _room.Of(AgentFunction.Challenger).Concat(_room.Of(AgentFunction.Defender))
                .Select(c => Build(c, new PromptContext(round, shown, [], [], [], []))).ToArray();
            foreach (var message in (await StageAsync(review, round, ct)).SelectMany(r => r.Reply?.Messages ?? []))
            {
                var idea = _ideas.Find(i => i.Id == message.Target);
                (message.Kind == AgentMessageKind.Objection ? idea?.Objections : idea?.Defences)?.Add(message);
            }
            if (_stop != RoomStop.None) return added;

            // 3. Verifiers check that the cited cards really say what the ideas rely on.
            var verifiers = _room.Of(AgentFunction.Verifier).Select(c => Build(c, new PromptContext(round, shown, [], [], [], []))).ToArray();
            foreach (var message in (await StageAsync(verifiers, round, ct)).SelectMany(r => r.Reply?.Messages ?? []))
            {
                var idea = _ideas.Find(i => i.Id == message.Target);
                if (idea is not null && (idea.Check is null || message.Supported == false)) idea.Check = message;
            }
            if (_stop != RoomStop.None) return added;

            // 4. The decider sees every idea still alive with what was said about it.
            var resolved = Resolve();
            var alive = _ideas.Where(i => resolved[i.Id].Verdict is null or IdeaVerdict.Surface).ToArray();
            if (alive.Length == 0) return added;
            var deciders = _room.Of(AgentFunction.Decider).Select(c => Build(c, new PromptContext(round,
                alive.Select(ViewOf).ToArray(),
                alive.SelectMany(i => i.Objections).Select(m => new NoteView(m.Target!, m.Text, m.CardRefs)).ToArray(),
                alive.SelectMany(i => i.Defences).Select(m => new NoteView(m.Target!, m.Text, m.CardRefs)).ToArray(),
                alive.Where(i => i.Check is not null).Select(i => new CheckView(i.Id, i.Check!.Supported == true, i.Check.Text, i.Check.CardRefs)).ToArray(),
                []))).ToArray();
            foreach (var message in (await StageAsync(deciders, round, ct)).SelectMany(r => r.Reply?.Messages ?? []))
                if (_ideas.Find(i => i.Id == message.Target) is { } idea) idea.Decision = message;
            return added;
        }

        private static IdeaView ViewOf(IdeaState i) => new(i.Id, i.Message.Text, i.Message.Why!, i.Message.Risk!, i.Message.CardRefs);

        private PreviousView PreviousOf(IdeaState i)
        {
            var resolved = Resolve()[i.Id];
            return new PreviousView(i.Id, i.Message.Text, resolved.Verdict?.ToString().ToLowerInvariant() ?? "undecided",
                resolved.Reason ?? "");
        }

        private Step Build(AgentCharter charter, PromptContext context)
        {
            var cards = RoomPrompts.CardsFor(charter, run.Cards, context);
            var zone = run.TimeZone ?? TimeZoneInfo.Utc;
            var now = TimeZoneInfo.ConvertTime(run.Now, zone).ToString("ddd d MMM HH:mm", run.Language.Formatting());
            var maxItems = charter.Function switch
            {
                AgentFunction.Proposer => _room.MaxIdeas,
                AgentFunction.Challenger or AgentFunction.Defender => context.Ideas.Count * 2,
                _ => context.Ideas.Count
            };
            return new Step(charter, RoomPrompts.System(charter, _room, run.Language),
                RoomPrompts.User(charter, now, context, cards),
                new ParseScope(cards.Select(c => c.Ref).ToHashSet(StringComparer.Ordinal),
                    context.Ideas.Select(i => i.Id).ToHashSet(StringComparer.Ordinal), maxItems),
                Math.Min(charter.MaxOutputTokens, engine._budget.MaxOutputTokens));
        }

        /// <summary>Runs the steps of one stage concurrently up to the cap, then folds the results in roster order.</summary>
        private async Task<IReadOnlyList<StepResult>> StageAsync(IReadOnlyList<Step> steps, int round, CancellationToken ct)
        {
            if (steps.Count == 0) return [];
            using var gate = new SemaphoreSlim(Math.Max(1, engine._maxConcurrency));
            var results = await Task.WhenAll(steps.Select(step => StepAsync(step, gate, ct)));
            foreach (var result in results)
            {
                if (result.Stop != RoomStop.None && _stop == RoomStop.None)
                {
                    _stop = result.Stop;
                    _errorCode = result.ErrorCode;
                }
                if (result.Reply is not { } reply) continue;
                _replies++;
                _discards += reply.Discards;
                _trace.Add(new RoomTraceEntry(result.Charter.Id, result.Charter.Name, result.Charter.Function, round,
                    reply.Messages.Select(Trace).ToArray()));
            }
            // Nothing was paid for or answered: there is no partial outcome to give back.
            if (_stop == RoomStop.Budget && _meter.Calls == 0) throw new AssistantBudgetExceededException();
            if (_stop == RoomStop.Error && _replies == 0) throw new AssistantUnavailableException(_errorCode ?? "model_error");
            return results;
        }

        private async Task<StepResult> StepAsync(Step step, SemaphoreSlim gate, CancellationToken ct)
        {
            await gate.WaitAsync(ct);
            try
            {
                var projected = RoomEstimator.CallTokens(step.System.Length + step.User.Length, step.OutputCap);
                if (!_meter.TryBegin(projected)) return new StepResult(step.Charter, null, RoomStop.Budget, null);
                var before = await engine._usage.GetAsync(run.TenantId, run.OwnerSubject, run.Day, ct);
                if (before.Tokens >= engine._budget.DailyTokens ||
                    !await engine._usage.TryReserveCallAsync(run.TenantId, run.OwnerSubject, run.Day, engine._budget.DailyCalls, ct))
                {
                    _meter.Abort(projected);
                    return new StepResult(step.Charter, null, RoomStop.Budget, null);
                }
                ChatCompletion completion;
                try
                {
                    completion = await engine._models.Resolve(step.Charter.ModelTier)
                        .CompleteJsonAsync([new("system", step.System), new("user", step.User)], step.OutputCap, ct);
                }
                catch (Exception e) when (e is not OperationCanceledException)
                {
                    // A failed call keeps its reserved call and adds no tokens; the provider's words are never kept.
                    _meter.End(projected, 0);
                    return new StepResult(step.Charter, null, RoomStop.Error, (e as AssistantUnavailableException)?.Code ?? "model_error");
                }
                // Providers that report no usage are estimated at about four characters per token.
                var spent = (long)(completion.PromptTokens ?? Estimate(step.System.Length + step.User.Length)) +
                    (completion.CompletionTokens ?? Estimate(completion.Json.Length));
                await engine._usage.AddTokensAsync(run.TenantId, run.OwnerSubject, run.Day, spent, ct);
                _meter.End(projected, spent);
                return new StepResult(step.Charter,
                    AgentReplyParser.Parse(step.Charter.Function, step.Charter.Id, completion.Json, step.Scope), RoomStop.None, null);
            }
            finally
            {
                gate.Release();
            }
        }

        private static int Estimate(int characters) => Math.Max(1, (characters + 3) / 4);

        private static TraceMessage Trace(AgentMessage m) =>
            new(m.Kind, m.Text, m.Refs, m.Target, m.Why, m.Risk, m.Supported, m.Verdict, m.Rank);

        /// <summary>
        /// The verdict of each idea after the guards of Tao: an idea the verifier rejects is dropped whatever the decider
        /// says, a merge into an idea that is not shown is a drop, and the shown ideas are ranked 1..n.
        /// </summary>
        private Dictionary<string, Resolved> Resolve()
        {
            var baseline = _ideas.ToDictionary(i => i.Id, i =>
                i.Check is { Supported: false } c ? new Resolved(IdeaVerdict.Drop, UnsupportedReason, c.AgentId, null, null)
                : i.Decision is { } d ? new Resolved(d.Verdict, d.Text, d.AgentId, d.Rank, d.MergeInto)
                : new Resolved(null, null, null, null, null));
            var result = new Dictionary<string, Resolved>(baseline);
            foreach (var (id, verdict) in baseline.Where(b => b.Value.Verdict == IdeaVerdict.Merge))
            {
                var root = verdict.MergedInto;
                var visited = new HashSet<string> { id };
                while (root is not null && baseline.TryGetValue(root, out var hop) && hop.Verdict == IdeaVerdict.Merge && visited.Add(root))
                    root = hop.MergedInto;
                result[id] = root is not null && baseline.TryGetValue(root, out var target) && target.Verdict == IdeaVerdict.Surface
                    ? verdict with { MergedInto = root }
                    : new Resolved(IdeaVerdict.Drop, OrphanMergeReason, StructuralRule, null, null);
            }
            var rank = 0;
            foreach (var id in _ideas.Where(i => result[i.Id].Verdict == IdeaVerdict.Surface)
                         .OrderBy(i => result[i.Id].Rank ?? int.MaxValue).ThenBy(i => int.Parse(i.Id[1..], CultureInfo.InvariantCulture))
                         .Select(i => i.Id))
                result[id] = result[id] with { Rank = ++rank };
            return result;
        }

        private async Task<RoomOutcome> OutcomeAsync(RoomStop stop, CancellationToken ct)
        {
            var resolved = Resolve();
            static int Group(IdeaVerdict? v) => v switch { IdeaVerdict.Surface => 0, null => 1, IdeaVerdict.Merge => 2, _ => 3 };
            var ideas = _ideas
                .OrderBy(i => Group(resolved[i.Id].Verdict)).ThenBy(i => resolved[i.Id].Rank ?? int.MaxValue)
                .ThenBy(i => int.Parse(i.Id[1..], CultureInfo.InvariantCulture))
                .Select(i =>
                {
                    var r = resolved[i.Id];
                    return new RoomIdea(i.Id, i.Message.AgentId, i.Message.Text, i.Message.Why!, i.Message.Risk!, i.Message.CardRefs,
                        IdeaStatus.Proposed, i.Check?.Supported, r.Verdict, r.Reason, r.By, r.Rank, r.MergedInto, i.Round);
                }).ToArray();
            var used = await engine._usage.GetAsync(run.TenantId, run.OwnerSubject, run.Day, ct);
            return new RoomOutcome(ideas, _trace.ToArray(),
                new RoomCounts(_meter.Calls, _meter.Tokens, _discards.Evidence, _discards.Sanitization, _discards.Schema),
                run.Cards.Select(c => new RoomCardRef(c.Ref, c.Key)).ToArray(),
                engine._models.Resolve(ModelTier.Default).Model, run.Now, stop, stop == RoomStop.Error ? _errorCode : null,
                new AssistantUsageSnapshot(used.Calls, engine._budget.DailyCalls, used.Tokens, engine._budget.DailyTokens));
        }
    }
}
