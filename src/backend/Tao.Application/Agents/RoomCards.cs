using System.Globalization;
using Tao.Domain;
using Tao.Domain.Agents;

namespace Tao.Application.Agents;

/// <summary>
/// One card as the room may see it: minimized, redacted and bounded. The key stays on the server (it is only used to
/// tell the client which card a reference means); what an agent actually gets is <see cref="View"/>, cut to its scope.
/// </summary>
public sealed record RoomCard(string Ref, string Key, string Kind, string Title, string Starts, string Ends, string Due,
    string Who, string Preview, bool Important, bool Unread)
{
    /// <summary>The kind and the flags are always visible; every other field only if the scope allows it.</summary>
    public IReadOnlyDictionary<string, object> View(AgentDataScope scope)
    {
        var view = new Dictionary<string, object> { ["ref"] = Ref, ["kind"] = Kind };
        if (scope.HasFlag(AgentDataScope.Title)) view["title"] = Title;
        if (scope.HasFlag(AgentDataScope.Times))
        {
            if (Starts.Length > 0) view["starts"] = Starts;
            if (Ends.Length > 0) view["ends"] = Ends;
            if (Due.Length > 0) view["due"] = Due;
        }
        if (scope.HasFlag(AgentDataScope.Counterpart) && Who.Length > 0) view["who"] = Who;
        if (scope.HasFlag(AgentDataScope.Preview) && Preview.Length > 0) view["preview"] = Preview;
        view["important"] = Important;
        view["unread"] = Unread;
        return view;
    }
}

public static class RoomCards
{
    /// <summary>The user's other open commitments that give the focus card its context.</summary>
    public const int MaxContextCards = 8;
    public const int MaxTitleLength = 200;
    public const int MaxPreviewLength = 140;

    /// <summary>The focus card is <c>c1</c>; the context cards follow as <c>c2</c>…, without repeating the focus.</summary>
    public static IReadOnlyList<RoomCard> Build(TodayItem focus, IReadOnlyList<TodayItem> context, TimeZoneInfo zone,
        AssistantLanguage language)
    {
        var culture = language.Formatting();
        string Local(DateTimeOffset? value) => value is { } v
            ? TimeZoneInfo.ConvertTime(v, zone).ToString("ddd d MMM HH:mm", culture) : "";
        var items = new[] { focus }.Concat(context.Where(x => x.Key != focus.Key).DistinctBy(x => x.Key).Take(MaxContextCards));
        return items.Select((x, i) => new RoomCard(
            "c" + (i + 1).ToString(CultureInfo.InvariantCulture), x.Key, x.Item.Kind.ToString().ToLowerInvariant(),
            UntrustedText.ForPrompt(x.Item.Title, MaxTitleLength),
            Local(x.Item.StartsAt), Local(x.Item.EndsAt), Local(x.Item.DueAt),
            Person(x.Item.Counterpart), UntrustedText.ForPrompt(x.Item.Detail, MaxPreviewLength),
            x.Item.Important, x.Item.Unread)).ToArray();
    }

    /// <summary>Names only: a bare e-mail address is reduced to its local part, anything else is redacted.</summary>
    private static string Person(string? counterpart)
    {
        if (string.IsNullOrWhiteSpace(counterpart)) return "";
        var text = counterpart.Trim();
        return !text.Contains(' ') && text.Contains('@')
            ? UntrustedText.ForPrompt(text[..text.IndexOf('@')], 60)
            : UntrustedText.ForPrompt(text, 80);
    }
}
