using Tao.Application;
using Tao.Application.Conversations;
using Tao.Domain;
using Tao.Domain.Conversations;
using Xunit;

namespace Tao.Domain.Tests;

/// <summary>The use cases of the persisted chat with an in-memory store: validation first, consent on every call but the deletions.</summary>
public sealed class ConversationServiceTests
{
    private sealed class Guard : IConsentGuard
    {
        public bool Active { get; set; } = true;
        public List<(string Tenant, string Owner, string Source, string Purpose)> Asked { get; } = [];

        public Task EnsureActiveAsync(string tenantId, string ownerSubject, string source, string purpose, CancellationToken ct)
        {
            Asked.Add((tenantId, ownerSubject, source, purpose));
            return Active ? Task.CompletedTask : throw new ConsentRequiredException();
        }
    }

    private sealed class Store : IConversationStore
    {
        public List<string> Calls { get; } = [];
        public int? LastLimit { get; private set; }
        public object? LastCursor { get; private set; }

        private static readonly ConversationSummary Summary = new(Guid.NewGuid(), "t", DateTimeOffset.UnixEpoch, DateTimeOffset.UnixEpoch, 0);

        public Task<ConversationSummary> CreateAsync(string tenantId, string ownerSubject, string title, CancellationToken ct)
        {
            Calls.Add("create:" + title);
            return Task.FromResult(Summary with { Title = title });
        }

        public Task<ConversationPage> ListAsync(string tenantId, string ownerSubject, int limit, ConversationListCursor? before, CancellationToken ct)
        {
            Calls.Add("list");
            (LastLimit, LastCursor) = (limit, before);
            return Task.FromResult(new ConversationPage([], null));
        }

        public Task<ConversationDetail?> GetAsync(string tenantId, string ownerSubject, Guid id, int limit, MessageCursor? before, CancellationToken ct)
        {
            Calls.Add("get");
            (LastLimit, LastCursor) = (limit, before);
            return Task.FromResult<ConversationDetail?>(null);
        }

        public Task<ConversationSummary?> RenameAsync(string tenantId, string ownerSubject, Guid id, string title, CancellationToken ct)
        {
            Calls.Add("rename:" + title);
            return Task.FromResult<ConversationSummary?>(Summary with { Title = title });
        }

        public Task<StoredMessage?> AddMessageAsync(string tenantId, string ownerSubject, Guid id, ConversationMessageDraft draft, CancellationToken ct)
        {
            Calls.Add("add:" + draft.Text);
            return Task.FromResult<StoredMessage?>(null);
        }

        public Task<bool> DeleteAsync(string tenantId, string ownerSubject, Guid id, CancellationToken ct)
        {
            Calls.Add("delete");
            return Task.FromResult(false);
        }

        public Task<int> DeleteAllAsync(string tenantId, string ownerSubject, CancellationToken ct)
        {
            Calls.Add("delete-all");
            return Task.FromResult(0);
        }
    }

    private static (ConversationService Service, Guard Guard, Store Store) Build(bool consent = true)
    {
        var guard = new Guard { Active = consent };
        var store = new Store();
        return (new ConversationService(store, guard), guard, store);
    }

    [Fact]
    public async Task EveryCallButTheDeletionsAsksForTheConsentOfThisPurposeAndSource()
    {
        var (service, guard, store) = Build();
        await service.CreateAsync("t", "alice", "Idee", default);
        await service.ListAsync("t", "alice", null, null, default);
        await service.GetAsync("t", "alice", Guid.NewGuid(), null, null, default);
        await service.RenameAsync("t", "alice", Guid.NewGuid(), "Nuovo", default);
        await service.AddMessageAsync("t", "alice", Guid.NewGuid(), "user", "user", null, "ciao", default);
        Assert.Equal(5, guard.Asked.Count);
        Assert.All(guard.Asked, a => Assert.Equal(("t", "alice", "assistant", "assistant.conversations"), a));

        await service.DeleteAsync("t", "alice", Guid.NewGuid(), default);
        await service.DeleteAllAsync("t", "alice", default);
        Assert.Equal(5, guard.Asked.Count);
        Assert.Equal(7, store.Calls.Count);
    }

    [Fact]
    public async Task WithoutTheConsentNothingReachesTheStoreButDeletionsStillWork()
    {
        var (service, guard, store) = Build(consent: false);
        await Assert.ThrowsAsync<ConsentRequiredException>(() => service.CreateAsync("t", "alice", null, default));
        await Assert.ThrowsAsync<ConsentRequiredException>(() => service.ListAsync("t", "alice", null, null, default));
        await Assert.ThrowsAsync<ConsentRequiredException>(() => service.GetAsync("t", "alice", Guid.NewGuid(), null, null, default));
        await Assert.ThrowsAsync<ConsentRequiredException>(() => service.RenameAsync("t", "alice", Guid.NewGuid(), "x", default));
        await Assert.ThrowsAsync<ConsentRequiredException>(() =>
            service.AddMessageAsync("t", "alice", Guid.NewGuid(), "user", "user", null, "ciao", default));
        Assert.Empty(store.Calls);

        await service.DeleteAsync("t", "alice", Guid.NewGuid(), default);
        await service.DeleteAllAsync("t", "alice", default);
        Assert.Equal(["delete", "delete-all"], store.Calls);
        Assert.Equal(5, guard.Asked.Count);
    }

    [Fact]
    public async Task InvalidInputIsRefusedBeforeTheConsentAndTheStore()
    {
        var (service, guard, store) = Build();
        Assert.Equal("invalid_title", (await Assert.ThrowsAsync<ArgumentException>(() => service.CreateAsync("t", "alice", new string('x', 81), default))).Message);
        Assert.Equal("invalid_title", (await Assert.ThrowsAsync<ArgumentException>(() => service.RenameAsync("t", "alice", Guid.NewGuid(), " ", default))).Message);
        Assert.Equal("invalid_message", (await Assert.ThrowsAsync<ArgumentException>(() =>
            service.AddMessageAsync("t", "alice", Guid.NewGuid(), "user", "ai", null, "ciao", default))).Message);
        Assert.Equal("invalid_message", (await Assert.ThrowsAsync<ArgumentException>(() =>
            service.AddMessageAsync("t", "alice", Guid.NewGuid(), "user", "user", null, "a\u202Eb", default))).Message);
        Assert.Empty(guard.Asked);
        Assert.Empty(store.Calls);
    }

    [Fact]
    public async Task AMissingTitleBecomesTheDefaultOneAndTheTitleIsTrimmed()
    {
        var (service, _, _) = Build();
        Assert.Equal("Conversazione", (await service.CreateAsync("t", "alice", null, default)).Title);
        Assert.Equal("Idee", (await service.CreateAsync("t", "alice", "  Idee  ", default)).Title);
        Assert.Equal("Nuovo", (await service.RenameAsync("t", "alice", Guid.NewGuid(), " Nuovo ", default))!.Title);
    }

    [Fact]
    public async Task PagesAreBoundedWithTheDefaultsOfTheContractAndTheCursorsAreNotInterchangeable()
    {
        var (service, guard, store) = Build();
        await service.ListAsync("t", "alice", null, null, default);
        Assert.Equal(20, store.LastLimit);
        await service.GetAsync("t", "alice", Guid.NewGuid(), null, null, default);
        Assert.Equal(100, store.LastLimit);
        await service.ListAsync("t", "alice", 1, null, default);
        Assert.Equal(1, store.LastLimit);
        await service.ListAsync("t", "alice", 100, null, default);
        Assert.Equal(100, store.LastLimit);
        var asked = guard.Asked.Count;

        foreach (var limit in new[] { 0, -1, 101, int.MaxValue })
        {
            Assert.Equal("invalid_page", (await Assert.ThrowsAsync<ArgumentException>(() => service.ListAsync("t", "alice", limit, null, default))).Message);
            Assert.Equal("invalid_page", (await Assert.ThrowsAsync<ArgumentException>(() => service.GetAsync("t", "alice", Guid.NewGuid(), limit, null, default))).Message);
        }

        var listCursor = new ConversationListCursor(new DateTimeOffset(2026, 12, 1, 10, 0, 0, TimeSpan.Zero), Guid.NewGuid()).Encode();
        var messageCursor = new MessageCursor(42).Encode();
        await service.ListAsync("t", "alice", null, listCursor, default);
        Assert.IsType<ConversationListCursor>(store.LastCursor);
        await service.GetAsync("t", "alice", Guid.NewGuid(), null, messageCursor, default);
        Assert.Equal(new MessageCursor(42), store.LastCursor);
        asked = guard.Asked.Count;
        foreach (var bad in new[] { "", "x", messageCursor, listCursor + "=", listCursor.ToUpperInvariant(), "m1.", "l1." + new string('A', 70) })
            await Assert.ThrowsAsync<ArgumentException>(() => service.ListAsync("t", "alice", null, bad, default));
        foreach (var bad in new[] { "", "x", listCursor, messageCursor + "=", "m1.AAAAAAAAAAAAAA" })
            await Assert.ThrowsAsync<ArgumentException>(() => service.GetAsync("t", "alice", Guid.NewGuid(), null, bad, default));
        Assert.Equal(asked, guard.Asked.Count);
    }

    [Fact]
    public void CursorsRoundTripAndRefuseNonCanonicalForms()
    {
        var at = new DateTimeOffset(2026, 12, 23, 8, 30, 0, TimeSpan.Zero).AddTicks(10);
        var id = Guid.NewGuid();
        var list = new ConversationListCursor(at, id);
        Assert.True(ConversationListCursor.TryDecode(list.Encode(), out var decoded));
        Assert.Equal(list, decoded);
        Assert.StartsWith("l1.", list.Encode());
        Assert.False(ConversationListCursor.TryDecode(new ConsentPageCursor(at, id).Encode(), out _));
        Assert.False(ConversationListCursor.TryDecode(new MemoryPageCursor(at, id).Encode(), out _));

        foreach (var seq in new[] { 2, 11, 500 })
        {
            var cursor = new MessageCursor(seq);
            Assert.True(MessageCursor.TryDecode(cursor.Encode(), out var back));
            Assert.Equal(cursor, back);
            Assert.StartsWith("m1.", cursor.Encode());
        }
        // A position below the second line or past the limit leads nowhere and is not a cursor.
        Assert.False(MessageCursor.TryDecode(new MessageCursor(1).Encode(), out _));
        Assert.False(MessageCursor.TryDecode(new MessageCursor(501).Encode(), out _));
        Assert.False(MessageCursor.TryDecode(new MessageCursor(-3).Encode(), out _));
        Assert.False(MessageCursor.TryDecode(null, out _));
    }
}
