using System.Globalization;
using System.Security.Claims;
using System.Text.Json.Serialization;
using Tao.Application;
using Tao.Application.Conversations;
using Tao.Domain.Conversations;
using Tao.Infrastructure;

namespace Tao.Api;

public sealed record CreateConversationRequest(string? Title);
public sealed record RenameConversationRequest(string? Title);
public sealed record AddMessageRequest(string? Role, string? Provenance, string? AgentId, string? Text);

public sealed record ConversationDto(Guid Id, string Title, DateTimeOffset CreatedAt, DateTimeOffset UpdatedAt, int MessageCount);

public sealed record MessageDto(Guid Id, int Seq, string Role, string Provenance,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? AgentId, string Text, DateTimeOffset CreatedAt);

/// <summary>
/// The persisted chat (<c>docs/conversations.md</c>, issue #281): text lines of the user's conversations, kept only with the
/// dedicated <c>assistant.conversations</c> consent. The tenant and the subject come from the validated token and from
/// nowhere else; a conversation of another user is a 404 like one that does not exist; error codes are stable and never
/// carry a title or a text; deleting needs no consent.
/// </summary>
public static class ConversationEndpoints
{
    public static IServiceCollection AddTaoConversations(this IServiceCollection services)
    {
        services.AddScoped<IConversationStore, PostgresConversationStore>();
        services.AddScoped<ConversationService>();
        return services;
    }

    public static void MapTaoConversations(this IEndpointRouteBuilder app)
    {
        var conversations = app.MapGroup("/api/v1/conversations").RequireAuthorization();

        conversations.MapGet("", (string? limit, string? before, ConversationService service, ClaimsPrincipal user, CancellationToken ct) =>
            Run(user, async (tenant, subject) =>
            {
                var page = await service.ListAsync(tenant, subject, Limit(limit), before, ct);
                return Results.Ok(new { items = page.Items.Select(Dto).ToArray(), next = page.Next });
            }));

        conversations.MapPost("", (CreateConversationRequest? input, ConversationService service, ClaimsPrincipal user, CancellationToken ct) =>
            Run(user, async (tenant, subject) =>
            {
                var created = await service.CreateAsync(tenant, subject, input?.Title, ct);
                return Results.Created($"/api/v1/conversations/{created.Id}", Dto(created));
            }));

        conversations.MapGet("/{id}", (string id, string? limit, string? before, ConversationService service, ClaimsPrincipal user,
            CancellationToken ct) => Run(user, async (tenant, subject) =>
            {
                if (!Guid.TryParse(id, out var conversation)) return NotFound();
                var detail = await service.GetAsync(tenant, subject, conversation, Limit(limit), before, ct);
                return detail is null ? NotFound() : Results.Ok(new
                {
                    conversation = Dto(detail.Conversation), messages = detail.Messages.Select(Dto).ToArray(), next = detail.Next
                });
            }));

        conversations.MapPatch("/{id}", (string id, RenameConversationRequest? input, ConversationService service, ClaimsPrincipal user,
            CancellationToken ct) => Run(user, async (tenant, subject) =>
            {
                if (!Guid.TryParse(id, out var conversation))
                {
                    // Still the same order of answers: a bad title is a 400 whatever the id is.
                    ConversationRules.ValidateTitle(input?.Title);
                    return NotFound();
                }
                var renamed = await service.RenameAsync(tenant, subject, conversation, input?.Title, ct);
                return renamed is null ? NotFound() : Results.Ok(Dto(renamed));
            }));

        conversations.MapPost("/{id}/messages", (string id, AddMessageRequest? input, ConversationService service, ClaimsPrincipal user,
            CancellationToken ct) => Run(user, async (tenant, subject) =>
            {
                if (!Guid.TryParse(id, out var conversation))
                {
                    ConversationRules.ValidateMessage(input?.Role, input?.Provenance, input?.AgentId, input?.Text);
                    return NotFound();
                }
                var added = await service.AddMessageAsync(tenant, subject, conversation, input?.Role, input?.Provenance, input?.AgentId,
                    input?.Text, ct);
                return added is null ? NotFound() : Results.Created($"/api/v1/conversations/{conversation}", Dto(added));
            }));

        conversations.MapDelete("/{id}", (string id, ConversationService service, ClaimsPrincipal user, CancellationToken ct) =>
            Run(user, async (tenant, subject) =>
            {
                // Idempotent: a conversation that is not there, or not the caller's, or not even an id, is a 204 as well.
                if (Guid.TryParse(id, out var conversation)) await service.DeleteAsync(tenant, subject, conversation, ct);
                return Results.NoContent();
            }));

        conversations.MapDelete("", (ConversationService service, ClaimsPrincipal user, CancellationToken ct) =>
            Run(user, async (tenant, subject) =>
            {
                await service.DeleteAllAsync(tenant, subject, ct);
                return Results.NoContent();
            }));
    }

    private static ConversationDto Dto(ConversationSummary c) => new(c.Id, c.Title, c.CreatedAt, c.UpdatedAt, c.MessageCount);

    private static MessageDto Dto(StoredMessage m) => new(m.Id, m.Seq, ConversationRules.WireName(m.Role),
        ConversationRules.WireName(m.Provenance), m.AgentId, m.Text, m.CreatedAt);

    private static IResult NotFound() =>
        Results.Json(new { error = "conversation_not_found" }, statusCode: StatusCodes.Status404NotFound);

    /// <summary>The page size as the client wrote it: absent is the default, anything that is not a plain number is an invalid page.</summary>
    private static int? Limit(string? raw) =>
        raw is null ? null
            : int.TryParse(raw, NumberStyles.None, CultureInfo.InvariantCulture, out var size) ? size : throw new ArgumentException("invalid_page");

    /// <summary>Stable, content-free error codes: neither a title nor a line of text is ever echoed.</summary>
    private static async Task<IResult> Run(ClaimsPrincipal user, Func<string, string, Task<IResult>> action)
    {
        if (ApiIdentity.Of(user) is not { } identity) return Results.Forbid();
        try { return await action(identity.Tenant, identity.Subject); }
        catch (ConsentRequiredException)
        {
            return Results.Json(new { error = "conversations_consent_required" }, statusCode: StatusCodes.Status403Forbidden);
        }
        catch (ConversationFullException)
        {
            return Results.Json(new { error = "conversation_full" }, statusCode: StatusCodes.Status409Conflict);
        }
        catch (ConversationLimitException)
        {
            return Results.Json(new { error = "conversation_limit" }, statusCode: StatusCodes.Status409Conflict);
        }
        catch (ArgumentException e) when (e.Message is "invalid_message" or "invalid_title" or "invalid_page")
        {
            return Results.BadRequest(new { error = e.Message });
        }
    }
}
