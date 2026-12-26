using System.Security.Claims;
using System.Text.Json.Serialization;
using Tao.Application;
using Tao.Application.Agents;
using Tao.Domain.Agents;
using Tao.Infrastructure;

namespace Tao.Api;

public sealed record CreateAgentRequest(string? Key, string? Seed, DateTimeOffset? From, DateTimeOffset? To);
public sealed record WriteAgentLineRequest(DateTimeOffset? From, DateTimeOffset? To, string? TimeZone, string? Language);

public sealed record AgentLineDto(string Text, DateTimeOffset At);

public sealed record AgentDto(Guid Id, string Seed, string Kind, string Key, DateTimeOffset CreatedAt, DateTimeOffset UpdatedAt,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] AgentLineDto? Line);

/// <summary>
/// The persistent roster (<c>docs/agent-roster.md</c>, issue #300): agents tied to one card of the user's day, kept only with
/// the dedicated <c>assistant.roster</c> consent. The tenant and the subject come from the validated token and from nowhere
/// else; the card is looked up on the server (the client never sends content); an agent of another user is a 404 like one
/// that does not exist; error codes are stable and never carry a card, a line or the words of the model or the provider;
/// deleting needs no consent. The Room (<c>/api/v1/agents/room</c>) is another thing and is not touched.
/// </summary>
public static class RosterEndpoints
{
    public static IServiceCollection AddTaoRoster(this IServiceCollection services)
    {
        services.AddScoped<IAgentRosterStore, PostgresAgentRosterStore>();
        services.AddScoped<RosterService>();
        return services;
    }

    public static void MapTaoRoster(this IEndpointRouteBuilder app)
    {
        var agents = app.MapGroup("/api/v1/agents").RequireAuthorization();

        agents.MapGet("", (RosterService service, ClaimsPrincipal user, CancellationToken ct) =>
            Run(user, async (tenant, subject) =>
            {
                var items = await service.ListAsync(tenant, subject, ct);
                return Results.Ok(new { items = items.Select(Dto).ToArray(), max = RosterRules.MaxAgents });
            }));

        agents.MapPost("", (CreateAgentRequest? input, RosterService service, TimeProvider time, ClaimsPrincipal user,
            CancellationToken ct) => Run(user, async (tenant, subject) =>
            {
                var (from, to) = Window(input?.From, input?.To, time);
                var (agent, created) = await service.CreateAsync(tenant, subject, new RosterCreateRequest(input?.Key, input?.Seed, from, to), ct);
                return created ? Results.Created($"/api/v1/agents/{agent.Id}", Dto(agent)) : Results.Ok(Dto(agent));
            }));

        agents.MapPost("/{id}/line", (string id, WriteAgentLineRequest? input, RosterService service, TimeProvider time,
            ClaimsPrincipal user, CancellationToken ct) => Run(user, async (tenant, subject) =>
            {
                if (!AgentEndpoints.TryTimeZone(input?.TimeZone, out var zone)) return Results.BadRequest(new { error = "invalid_time_zone" });
                if (AssistantLanguages.Find(input?.Language) is not { } language) return Results.BadRequest(new { error = "invalid_language" });
                if (!Guid.TryParse(id, out var agent)) return Results.NotFound(new { error = "agent_not_found" });
                var (from, to) = Window(input?.From, input?.To, time);
                var result = await service.WriteLineAsync(tenant, subject, agent, new RosterLineRequest(from, to, zone, language), ct);
                return Results.Ok(new { agent = Dto(result.Agent), refreshed = result.Refreshed });
            }));

        agents.MapDelete("/{id}", (string id, RosterService service, ClaimsPrincipal user, CancellationToken ct) =>
            Run(user, async (tenant, subject) =>
            {
                if (Guid.TryParse(id, out var agent)) await service.DeleteAsync(tenant, subject, agent, ct);
                return Results.NoContent();
            }));

        agents.MapDelete("", (RosterService service, ClaimsPrincipal user, CancellationToken ct) =>
            Run(user, async (tenant, subject) =>
            {
                await service.DeleteAllAsync(tenant, subject, ct);
                return Results.NoContent();
            }));
    }

    private static (DateTimeOffset From, DateTimeOffset To) Window(DateTimeOffset? from, DateTimeOffset? to, TimeProvider time)
    {
        var start = from ?? time.GetUtcNow().AddHours(-12);
        return (start, to ?? start.AddHours(36));
    }

    private static AgentDto Dto(RosterAgent agent) =>
        new(agent.Id, agent.Seed, RosterRules.WireName(agent.Kind), agent.Key, agent.CreatedAt, agent.UpdatedAt,
            agent.Line is { } line ? new AgentLineDto(line.Text, line.At) : null);

    /// <summary>Stable, content-free error codes; the words of the provider and of the model are never echoed.</summary>
    private static async Task<IResult> Run(ClaimsPrincipal user, Func<string, string, Task<IResult>> action)
    {
        if (ApiIdentity.Of(user) is not { } identity) return Results.Forbid();
        try { return await action(identity.Tenant, identity.Subject); }
        catch (ConsentRequiredException)
        {
            return Results.Json(new { error = "roster_consent_required" }, statusCode: StatusCodes.Status403Forbidden);
        }
        catch (AssistantNotConfiguredException)
        {
            return Results.Json(new { error = "assistant_not_configured" }, statusCode: StatusCodes.Status409Conflict);
        }
        catch (AssistantBudgetExceededException)
        {
            return Results.Json(new { error = "assistant_budget_exceeded" }, statusCode: StatusCodes.Status429TooManyRequests);
        }
        catch (AssistantUnavailableException e)
        {
            return Results.Json(new { error = e.Code }, statusCode: StatusCodes.Status502BadGateway);
        }
        catch (AgentLineRejectedException)
        {
            return Results.Json(new { error = "line_rejected" }, statusCode: StatusCodes.Status502BadGateway);
        }
        catch (AgentLimitException)
        {
            return Results.Json(new { error = "agent_limit" }, statusCode: StatusCodes.Status409Conflict);
        }
        catch (AgentNotFoundException)
        {
            return Results.NotFound(new { error = "agent_not_found" });
        }
        catch (RoomCardNotFoundException)
        {
            return Results.NotFound(new { error = "card_not_found" });
        }
        catch (ArgumentException e) when (e.Message is "invalid_seed" or "invalid_item" or "invalid_window")
        {
            return Results.BadRequest(new { error = e.Message });
        }
    }
}
