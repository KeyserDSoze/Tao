using System.Security.Claims;
using Tao.Application;
using Tao.Application.Agents;
using Tao.Domain.Agents;

namespace Tao.Api;

/// <summary>What the client may say: the card by its key, the window, the time zone and the language. Never card content.</summary>
public sealed record RoomCommand(string? Key, DateTimeOffset? From, DateTimeOffset? To, string? TimeZone, string? Language);

/// <summary>
/// The room of agents (a spike): <c>POST /api/v1/agents/room</c> deliberates on one card of the user's day and
/// <c>GET /api/v1/agents/room/estimate</c> tells the expected cost first. Tenant and subject come from the validated
/// token only; the card is looked up server side; the consent is the dedicated <c>assistant.agents</c>.
/// </summary>
public static class AgentEndpoints
{
    public static IServiceCollection AddTaoAgents(this IServiceCollection services)
    {
        // The seam where routing by tier or effort will plug in; today every tier is the one configured model.
        services.AddScoped<IAgentModelResolver, SingleModelResolver>();
        services.AddSingleton(DeliberationRoom.Minimal());
        services.AddSingleton(RoomBudget.Default);
        services.AddScoped<DeliberationEngine>();
        services.AddScoped<RoomService>();
        return services;
    }

    public static void MapTaoAgents(this IEndpointRouteBuilder app)
    {
        var agents = app.MapGroup("/api/v1/agents").RequireAuthorization();
        agents.MapPost("/room", (RoomCommand input, RoomService service, TimeProvider time, ClaimsPrincipal user,
            CancellationToken ct) => Run(user, async (tenant, subject) =>
            Request(input.Key, input.From, input.To, input.TimeZone, input.Language, time) is not { } request
                ? Problem(input.TimeZone, input.Language)
                : Results.Ok(await service.RunAsync(tenant, subject, request, ct))));
        agents.MapGet("/room/estimate", (string? key, DateTimeOffset? from, DateTimeOffset? to, string? timeZone,
            string? language, RoomService service, TimeProvider time, ClaimsPrincipal user, CancellationToken ct) =>
            Run(user, async (tenant, subject) =>
            Request(key, from, to, timeZone, language, time) is not { } request
                ? Problem(timeZone, language)
                : Results.Ok(await service.PreviewAsync(tenant, subject, request, ct))));
    }

    private static RoomRequest? Request(string? key, DateTimeOffset? from, DateTimeOffset? to, string? timeZone, string? code,
        TimeProvider time)
    {
        if (!TryTimeZone(timeZone, out var zone) || AssistantLanguages.Find(code) is not { } language) return null;
        var start = from ?? time.GetUtcNow().AddHours(-12);
        return new RoomRequest(key ?? "", start, to ?? start.AddHours(36), zone, language);
    }

    private static IResult Problem(string? timeZone, string? language) =>
        Results.BadRequest(new { error = TryTimeZone(timeZone, out _) ? "invalid_language" : "invalid_time_zone" });

    // Same rule as the daily briefing's; to be shared once the connector endpoints settle.
    internal static bool TryTimeZone(string? id, out TimeZoneInfo zone)
    {
        zone = TimeZoneInfo.Utc;
        if (string.IsNullOrEmpty(id)) return true;
        return id.Length <= 64 && id.All(c => char.IsAsciiLetterOrDigit(c) || c is '/' or '_' or '-' or '+') &&
            TimeZoneInfo.TryFindSystemTimeZoneById(id, out zone!);
    }

    /// <summary>Stable, content-free error codes; the words of the provider and of the model are never echoed.</summary>
    private static async Task<IResult> Run(ClaimsPrincipal user, Func<string, string, Task<IResult>> action)
    {
        if (ApiIdentity.Of(user) is not { } identity) return Results.Forbid();
        try { return await action(identity.Tenant, identity.Subject); }
        catch (AssistantNotConfiguredException)
        {
            return Results.Json(new { error = "assistant_not_configured" }, statusCode: StatusCodes.Status409Conflict);
        }
        catch (ConsentRequiredException)
        {
            return Results.Json(new { error = "agents_consent_required" }, statusCode: StatusCodes.Status403Forbidden);
        }
        catch (AssistantBudgetExceededException)
        {
            return Results.Json(new { error = "assistant_budget_exceeded" }, statusCode: StatusCodes.Status429TooManyRequests);
        }
        catch (AssistantUnavailableException e)
        {
            return Results.Json(new { error = e.Code }, statusCode: StatusCodes.Status502BadGateway);
        }
        catch (RoomCardNotFoundException)
        {
            return Results.NotFound(new { error = "card_not_found" });
        }
        catch (ArgumentException e) when (e.Message is "invalid_item" or "invalid_window")
        {
            return Results.BadRequest(new { error = e.Message });
        }
    }
}
