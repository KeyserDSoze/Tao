using Tao.Infrastructure;
using Xunit;

namespace Tao.Domain.Tests;

/// <summary>
/// Rules of the personal-table registry that need no database (the schema scan is in the integration suite) and the
/// alignment of the documents with it: the registry is the one list, the documents must not drift from it.
/// </summary>
public sealed class PersonalTableRegistryTests
{
    [Fact]
    public void TheRegistryIsCoherent()
    {
        Assert.Empty(PersonalTableRegistry.Problems());
        PersonalTableRegistry.EnsureCoherent();
    }

    [Fact]
    public void TheRuntimeGuardChecksExactlyTheTablesOfTheRegistry()
    {
        Assert.Equal(PersonalTableRegistry.Personal.Select(t => t.Name).Order(), PostgresRuntimeGuard.PersonalTables.Order());
        Assert.Equal(PersonalTableRegistry.Personal.Count, PostgresRuntimeGuard.PersonalTables.Distinct().Count());
    }

    [Fact]
    public void TheConsentRegisterIsErasedBeforeEverythingItAuthorizedAndEveryReceiptCounterIsUsed()
    {
        var order = PersonalTableRegistry.Personal.Select(t => t.Name).ToList();
        Assert.Equal("consent_grants", order[0]);
        Assert.True(order.IndexOf("consent_grants") < order.IndexOf("memory_entries"));
        Assert.Equal(Enum.GetValues<ErasureCount>().Order(),
            PersonalTableRegistry.Personal.Select(t => t.ReportedAs).Distinct().Order());
    }

    [Fact]
    public void ARestrictedExportExplainsItselfAndAFullOneDoesNot()
    {
        foreach (var table in PersonalTableRegistry.Personal)
        {
            var export = table.Export;
            if (export.Mode == ExportMode.Full) Assert.Null(export.Note);
            else Assert.False(string.IsNullOrWhiteSpace(export.Note), $"{table.Name} is not fully exported without saying why.");
            Assert.Equal(export.Mode == ExportMode.Never, export.Key is null);
        }
        Assert.Contains(PersonalTableRegistry.Personal, t => t.Export.Mode == ExportMode.Reduced);
    }

    [Fact]
    public void SealedColumnsFollowTheNamingConventionTheSchemaScanRelaxesOn()
    {
        Assert.All(PersonalTableRegistry.AllSealedColumns, c => Assert.StartsWith("sealed_", c.Column, StringComparison.Ordinal));
    }

    [Fact]
    public void EverySealingPurposeConstantIsDeclaredByExactlyOneColumn()
    {
        var constants = typeof(SealingPurposes).GetFields()
            .Where(f => f.IsLiteral).Select(f => (string)f.GetRawConstantValue()!).Order().ToList();
        Assert.Equal(constants, PersonalTableRegistry.AllSealedColumns.Select(c => c.Purpose).Order());
    }

    [Fact]
    public void ADescriptorRefusesItsOwnContradictions()
    {
        Assert.Throws<ArgumentException>(() => TableExport.Reduced("key", " ", "Class.Method"));
        Assert.Throws<ArgumentException>(() => TableExport.Never(""));
        Assert.Throws<ArgumentException>(() => TableRetention.None(""));
        Assert.Throws<ArgumentException>(() => new SystemTableDescriptor("push_settings", "", TablePrivilege.Select));
        // The names reach dynamic SQL (erasure, GRANT): only plain lower-case identifiers are accepted.
        Assert.Throws<ArgumentException>(() => new SystemTableDescriptor("x; DROP TABLE y", "reason", TablePrivilege.Select));
        Assert.Throws<ArgumentException>(() => new PersonalTableDescriptor("Memory", TableExport.Never("r"),
            TableRetention.None("r"), ErasureCount.WorkState, "Class.Method"));
        Assert.Throws<ArgumentException>(() => new PersonalTableDescriptor("t", TableExport.Never("r"),
            TableRetention.None("r"), ErasureCount.WorkState, "Class.Method", runtimeGrant: TablePrivilege.None));
        Assert.Throws<ArgumentException>(() => new WorkerFunction("tao_purge(integer); DROP", WorkerFunctionKind.Purge, ["t"]));
        Assert.Throws<ArgumentException>(() => new WorkerFunction("tao_purge(integer)", WorkerFunctionKind.Purge, []));

        var never = new PersonalTableDescriptor("secrets", TableExport.Never("never leaves the server"),
            TableRetention.None("until erasure"), ErasureCount.WorkState, "Class.Method");
        Assert.Equal(ExportMode.Never, never.Export.Mode);
        Assert.Null(never.Export.Key);
    }

    [Fact]
    public void OnlyTheConversationAndRosterTablesAreErasedWhenTheirConsentIsRevokedAndTheConsentIsOneTheDomainIssues()
    {
        var erased = PersonalTableRegistry.Personal.Where(t => t.ErasedWhenRevoked is not null).ToList();
        Assert.Equal(["agent_lines", "agents", "conversation_messages", "conversations"], erased.Select(t => t.Name).Order());
        Assert.All(erased.Where(t => t.Name.StartsWith("conversation", StringComparison.Ordinal)),
            t => Assert.Equal(new ConsentScope("assistant", "assistant.conversations"), t.ErasedWhenRevoked));
        Assert.All(erased.Where(t => t.Name.StartsWith("agent", StringComparison.Ordinal)),
            t => Assert.Equal(new ConsentScope("assistant", "assistant.roster"), t.ErasedWhenRevoked));
        // A table named for a consent the domain does not accept is a contradiction of the registry itself.
        Assert.Empty(PersonalTableRegistry.Problems());
        var now = DateTimeOffset.UtcNow;
        Assert.All(erased, t => Tao.Domain.ConsentGrant.Issue("t", "o", t.ErasedWhenRevoked!.Source, t.ErasedWhenRevoked.Purpose, "v1", now, now.AddDays(1)));
    }

    [Fact]
    public void TheConversationTablesAreSealedPurgedByTheirConversationAndCountedInTheirOwnReceiptCounter()
    {
        var conversations = PersonalTableRegistry.FindPersonal("conversations")!;
        var lines = PersonalTableRegistry.FindPersonal("conversation_messages")!;
        Assert.Equal(("conversation.title", "conversation.message"),
            (conversations.Sealed.Single().Purpose, lines.Sealed.Single().Purpose));
        Assert.Equal(PersonalTableRegistry.PurgeStaleConversations, conversations.Retention.PurgeFunction);
        Assert.Null(lines.Retention.PurgeFunction);
        Assert.Equal((ErasureCount.Conversations, ErasureCount.Conversations), (conversations.ReportedAs, lines.ReportedAs));
        // The cascade removes the lines when the conversation goes, so the conversation is erased first and counted.
        var order = PersonalTableRegistry.Personal.Select(t => t.Name).ToList();
        Assert.True(order.IndexOf("conversations") < order.IndexOf("conversation_messages"));
        // A line is inserted and deleted, never updated.
        Assert.Equal(TablePrivilege.Select | TablePrivilege.Insert | TablePrivilege.Delete, lines.RuntimeGrant);
        Assert.Equal(TablePrivilege.ReadWrite, conversations.RuntimeGrant);
        Assert.Equal("tao_purge_stale_conversations(integer, integer)", PersonalTableRegistry.PurgeStaleConversations);
    }

    [Fact]
    public void TheDocumentsNameEveryTableAndEverySealingPurposeOfTheRegistry()
    {
        var personal = PersonalTableRegistry.Personal.Select(t => t.Name).ToList();
        var everyTable = personal.Concat(PersonalTableRegistry.NonPersonal.Select(t => t.Name)).ToList();
        var purposes = PersonalTableRegistry.AllSealedColumns.Select(c => c.Purpose).ToList();

        void Mentions(string document, IEnumerable<string> names)
        {
            var text = File.ReadAllText(Path.Combine(RepositoryRoot(), "docs", document));
            Assert.Empty(names.Where(n => !text.Contains($"`{n}`", StringComparison.Ordinal))
                .Select(n => $"docs/{document} does not mention `{n}`"));
        }

        Mentions("architecture.md", everyTable);
        Mentions("privacy-data-rights.md", personal);
        Mentions("retention.md", personal);
        Mentions("envelope-encryption.md", purposes);
    }

    private static string RepositoryRoot()
    {
        for (var directory = new DirectoryInfo(AppContext.BaseDirectory); directory is not null; directory = directory.Parent)
            if (File.Exists(Path.Combine(directory.FullName, "AGENTS.md")))
                return directory.FullName;
        throw new InvalidOperationException("The repository root (AGENTS.md) was not found above the test binaries.");
    }
}
