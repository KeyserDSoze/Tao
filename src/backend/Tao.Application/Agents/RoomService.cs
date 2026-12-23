using Tao.Domain;
using Tao.Domain.Agents;

namespace Tao.Application.Agents;

/// <summary>
/// What the client may say: which card (by its key), the window, the time zone and the language. The content of the card
/// is never part of the request: the server finds it in the user's own snapshot of the day.
/// </summary>
public sealed record RoomRequest(string CardKey, DateTimeOffset From, DateTimeOffset To, TimeZoneInfo TimeZone,
    AssistantLanguage Language);

public sealed record RoomAgentInfo(string Id, string Name, AgentFunction Function);

/// <summary>The cost a room would have, shown before it starts. No model call has happened.</summary>
public sealed record RoomPreview(RoomEstimate Estimate, IReadOnlyList<RoomAgentInfo> Agents, int CardsSent,
    AssistantUsageSnapshot Usage, bool FitsToday, bool ConsentRequired, string Model);

/// <summary>The card is not one of the user's cards of the window (also what another user's card looks like).</summary>
public sealed class RoomCardNotFoundException() : Exception("card_not_found");

/// <summary>
/// "Stanza": a small room of AI agents that deliberate on one card of the day. Requires the separate
/// <c>assistant.agents</c> consent; what each agent sees is minimized to its own data scope; card text and every message
/// between agents are untrusted input; the outcome is advice, labeled AI, never stored and never executed.
/// </summary>
public sealed class RoomService(TodayService today, IAgentModelResolver models, IConsentGuard consent,
    IAssistantUsageStore usage, AssistantBudget assistantBudget, DeliberationRoom room, RoomBudget roomBudget,
    DeliberationEngine engine, TimeProvider time)
{
    public const string Source = "assistant";

    public async Task<RoomOutcome> RunAsync(string tenantId, string ownerSubject, RoomRequest request, CancellationToken ct)
    {
        ValidateKey(request.CardKey);
        EnsureConfigured();
        await consent.EnsureActiveAsync(tenantId, ownerSubject, Source, ConsentGrant.AssistantAgents, ct);
        var (cards, now) = await CardsAsync(tenantId, ownerSubject, request, ct);
        var day = RoomUsageDay.Of(now, request.TimeZone);
        return await engine.RunAsync(new RoomRun(tenantId, ownerSubject, day, room, roomBudget, cards, request.Language, now,
            request.TimeZone), ct);
    }

    /// <summary>The expected cost of a run, without calling the model, counting anything or requiring the consent.</summary>
    public async Task<RoomPreview> PreviewAsync(string tenantId, string ownerSubject, RoomRequest request, CancellationToken ct)
    {
        ValidateKey(request.CardKey);
        EnsureConfigured();
        var (cards, now) = await CardsAsync(tenantId, ownerSubject, request, ct);
        var estimate = RoomEstimator.Estimate(room, roomBudget, cards, request.Language, assistantBudget);
        var used = await usage.GetAsync(tenantId, ownerSubject, RoomUsageDay.Of(now, request.TimeZone), ct);
        var consentRequired = false;
        try { await consent.EnsureActiveAsync(tenantId, ownerSubject, Source, ConsentGrant.AssistantAgents, ct); }
        catch (ConsentRequiredException) { consentRequired = true; }
        return new RoomPreview(estimate, room.Roster.Select(c => new RoomAgentInfo(c.Id, c.Name, c.Function)).ToArray(),
            cards.Count, new AssistantUsageSnapshot(used.Calls, assistantBudget.DailyCalls, used.Tokens, assistantBudget.DailyTokens),
            assistantBudget.DailyCalls - used.Calls >= estimate.Calls && used.Tokens < assistantBudget.DailyTokens,
            consentRequired, models.Resolve(ModelTier.Default).Model);
    }

    private static void ValidateKey(string? key)
    {
        if (!WorkItemKey.TryParse(key, out _, out _, out _, out _)) throw new ArgumentException("invalid_item");
    }

    private void EnsureConfigured()
    {
        if (!room.Roster.Select(c => c.ModelTier).Distinct().All(t => models.Resolve(t).IsConfigured))
            throw new AssistantNotConfiguredException();
    }

    private async Task<(IReadOnlyList<RoomCard> Cards, DateTimeOffset Now)> CardsAsync(string tenantId, string ownerSubject,
        RoomRequest request, CancellationToken ct)
    {
        var snapshot = await today.GetAsync(tenantId, ownerSubject, request.From, request.To, ct);
        var now = time.GetUtcNow();
        var focus = snapshot.Items.FirstOrDefault(i => i.Key == request.CardKey) ?? throw new RoomCardNotFoundException();
        // The same "open" cards the daily briefing considers: undecided, or snoozed and due again.
        var context = snapshot.Items
            .Where(x => x.Triage is null || (x.Triage.Decision == TriageDecision.Later && x.Triage.SnoozedUntil <= now))
            .Where(x => x.Key != focus.Key)
            .ToArray();
        return (RoomCards.Build(focus, context, request.TimeZone, request.Language), now);
    }
}
