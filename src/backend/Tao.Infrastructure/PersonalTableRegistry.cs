using System.Text.RegularExpressions;
using Tao.Domain;
using Tao.Domain.Agents;
using Tao.Domain.Conversations;

namespace Tao.Infrastructure;

/// <summary>Application-layer privileges the runtime (API) role receives on a table.</summary>
[Flags]
public enum TablePrivilege
{
    None = 0,
    Select = 1,
    Insert = 2,
    Update = 4,
    Delete = 8,
    ReadWrite = Select | Insert | Update | Delete
}

public enum ExportMode
{
    /// <summary>Every column that is not an internal lease or key is in the export (sealed content decrypted).</summary>
    Full,
    /// <summary>Only a documented subset is exported; <see cref="TableExport.Note"/> says what is left out and why.</summary>
    Reduced,
    /// <summary>The table never appears in the export; <see cref="TableExport.Note"/> is the reason.</summary>
    Never
}

/// <summary>Which counter of the erasure receipt the rows deleted from a table are reported in.</summary>
public enum ErasureCount { Consents, Memories, ConnectorAccounts, WorkState, Conversations, Agents }

public enum WorkerFunctionKind { Purge, Claim }

/// <summary>A consent grant, by the source and purpose it is recorded under in the ledger.</summary>
public sealed record ConsentScope(string Source, string Purpose);

/// <summary>A column that holds an AES-GCM envelope and the <c>purpose</c> it is sealed with (AAD).</summary>
public sealed record SealedColumn(string Column, string Purpose);

/// <summary>How a table is exposed in <c>GET /api/v1/privacy/export</c>.</summary>
public sealed class TableExport
{
    private TableExport(ExportMode mode, string? key, string? note, string? test)
    {
        Mode = mode;
        Key = key;
        Note = note;
        Test = test;
    }

    public ExportMode Mode { get; }
    /// <summary>The JSON property of the export document; null when the table is never exported.</summary>
    public string? Key { get; }
    public string? Note { get; }
    /// <summary><c>Class.Method</c> of the integration test that proves the export and the cross-actor isolation.</summary>
    public string? Test { get; }

    public static TableExport Full(string key, string test) =>
        new(ExportMode.Full, Required(key, nameof(key)), null, Required(test, nameof(test)));

    public static TableExport Reduced(string key, string note, string test) =>
        new(ExportMode.Reduced, Required(key, nameof(key)), Required(note, nameof(note)), Required(test, nameof(test)));

    public static TableExport Never(string reason) =>
        new(ExportMode.Never, null, Required(reason, nameof(reason)), null);

    private static string Required(string value, string name) =>
        string.IsNullOrWhiteSpace(value) ? throw new ArgumentException("A value is required.", name) : value;
}

/// <summary>When rows of a table disappear on their own.</summary>
public sealed class TableRetention
{
    private TableRetention(string? purgeFunction, string description, string? test)
    {
        PurgeFunction = purgeFunction;
        Description = description;
        Test = test;
    }

    /// <summary>Signature of the <c>SECURITY DEFINER</c> purge function (see <see cref="WorkerFunction"/>); null when none.</summary>
    public string? PurgeFunction { get; }
    /// <summary>The window (when purged) or the reason there is none. Informational: the SQL function is authoritative.</summary>
    public string Description { get; }
    public string? Test { get; }

    public static TableRetention Purged(string function, string window, string test) =>
        new(function, Text(window), Text(test));

    public static TableRetention None(string reason) => new(null, Text(reason), null);

    private static string Text(string value) =>
        string.IsNullOrWhiteSpace(value) ? throw new ArgumentException("A value is required.") : value;
}

/// <summary>
/// An actor-scoped table that holds personal data or state derived from it: columns <c>tenant_id</c> and
/// <c>owner_sub</c>, FORCE RLS, rows reachable only through <see cref="PostgresActorScope"/>.
/// </summary>
public sealed class PersonalTableDescriptor
{
    public PersonalTableDescriptor(string name, TableExport export, TableRetention retention,
        ErasureCount reportedAs, string erasureTest, IReadOnlyList<SealedColumn>? sealedColumns = null,
        TablePrivilege runtimeGrant = TablePrivilege.ReadWrite, ConsentScope? erasedWhenRevoked = null)
    {
        Name = PersonalTableRegistry.Identifier(name);
        Export = export ?? throw new ArgumentNullException(nameof(export));
        Retention = retention ?? throw new ArgumentNullException(nameof(retention));
        ReportedAs = reportedAs;
        ErasureTest = string.IsNullOrWhiteSpace(erasureTest)
            ? throw new ArgumentException("An erasure test is required.", nameof(erasureTest)) : erasureTest;
        Sealed = sealedColumns ?? [];
        RuntimeGrant = runtimeGrant == TablePrivilege.None
            ? throw new ArgumentException("The runtime role needs some privilege.", nameof(runtimeGrant)) : runtimeGrant;
        ErasedWhenRevoked = erasedWhenRevoked;
    }

    public string Name { get; }
    public TableExport Export { get; }
    public TableRetention Retention { get; }
    /// <summary>Erasure is a plain actor-scoped <c>DELETE</c>; this says in which receipt counter it is reported.</summary>
    public ErasureCount ReportedAs { get; }
    public string ErasureTest { get; }
    public IReadOnlyList<SealedColumn> Sealed { get; }
    public TablePrivilege RuntimeGrant { get; }
    /// <summary>
    /// When set, revoking this consent deletes the actor's rows of the table in the same transaction (the data exists
    /// only because of that consent). Renewing a grant is not a revocation and keeps them.
    /// </summary>
    public ConsentScope? ErasedWhenRevoked { get; }
}

/// <summary>A table that is not personal data (no tenant or owner column), declared so that the schema scan knows it.</summary>
public sealed class SystemTableDescriptor
{
    public SystemTableDescriptor(string name, string reason, TablePrivilege runtimeGrant,
        IReadOnlyList<SealedColumn>? sealedColumns = null)
    {
        Name = PersonalTableRegistry.Identifier(name);
        Reason = string.IsNullOrWhiteSpace(reason)
            ? throw new ArgumentException("The reason why the table is not personal data is required.", nameof(reason))
            : reason;
        RuntimeGrant = runtimeGrant;
        Sealed = sealedColumns ?? [];
    }

    public string Name { get; }
    public string Reason { get; }
    public TablePrivilege RuntimeGrant { get; }
    public IReadOnlyList<SealedColumn> Sealed { get; }
}

/// <summary>
/// A fixed-body <c>SECURITY DEFINER</c> function the retention/worker role (and nobody else) may execute.
/// It is the only way that role reaches personal rows, across actors.
/// </summary>
public sealed partial class WorkerFunction
{
    public WorkerFunction(string signature, WorkerFunctionKind kind, IReadOnlyList<string> tables)
    {
        if (!SignaturePattern().IsMatch(signature))
            throw new ArgumentException($"Not a valid function signature: {signature}", nameof(signature));
        Signature = signature;
        Kind = kind;
        Tables = tables.Count == 0 ? throw new ArgumentException("A function touches at least one table.", nameof(tables)) : tables;
    }

    /// <summary>Name and argument types, e.g. <c>tao_purge_expired_memories(integer)</c>.</summary>
    public string Signature { get; }
    public string Name => Signature[..Signature.IndexOf('(')];
    /// <summary>The argument types, e.g. <c>integer, integer</c>.</summary>
    public string Arguments => Signature[(Signature.IndexOf('(') + 1)..^1];
    public WorkerFunctionKind Kind { get; }
    /// <summary>The personal tables the function reads or deletes from (checked against its source by the schema test).</summary>
    public IReadOnlyList<string> Tables { get; }

    [GeneratedRegex(@"^tao_[a-z_]+\((integer|uuid|text)(, (integer|uuid|text))*\)$")]
    private static partial Regex SignaturePattern();
}

/// <summary>
/// The single list of the tables of the PostgreSQL schema and how each one is exported, erased, expired, granted
/// and sealed. <see cref="PostgresRuntimeGuard.PersonalTables"/>, the migrator's GRANTs, the retention role's
/// EXECUTE grants, the erasure steps and the worker-role checks derive from it; the schema scan
/// (<c>PersonalTableSchemaTests</c>) fails when the real schema and this list diverge.
/// Adding a personal table: see "Aggiungere una tabella personale" in docs/architecture.md.
/// </summary>
public static partial class PersonalTableRegistry
{
    private const string PersonalData =
        "PersonalDataTests.ExportIsCompleteTenantScopedAndErasureIsAtomicAndIdempotent";
    private const string Connectors =
        "ConnectorPersistenceTests.ExportNeverContainsTokensAndErasureRemovesEveryConnectorRow";
    private const string Usage = "ConnectorPersistenceTests.AssistantUsageIsAtomicScopedExportedErasedAndExpires";
    private const string Settings = "SettingsPersistenceTests.SettingsAreSealedActorScopedExportedAndErased";
    private const string Notifications =
        "ReminderPersistenceTests.ExportListsTheRemindersAndDevicesButNeverTheKeysAndErasureRemovesThem";
    private const string MemoryRetention =
        "RetentionTests.DedicatedWorkerPurgesExpiredAcrossTenantsButCannotReadPersonalData";
    private const string WorkStateRetention =
        "ConnectorPersistenceTests.RetentionWorkerPurgesExpiredWorkStateWithoutTableAccess";
    private const string WorkStateTablesRetention =
        "WorkStateRetentionTests.EveryWorkStateTableIsPurgedByItsOwnExpiryAndNothingElse";
    private const string NotificationRetention =
        "ReminderPersistenceTests.RetentionRemovesFinishedOneOffRemindersAndDeadSubscriptionsOnly";
    private const string ConversationExport =
        "ConversationPersistenceTests.ExportListsTheConversationsDecryptedAndErasureRemovesThemAndCountsThem";
    private const string ConversationRetention =
        "ConversationPersistenceTests.RetentionPurgesStaleConversationsWithTheirLinesAndOnlyThem";

    private const string RosterExport =
        "AgentRosterPersistenceTests.ExportListsTheAgentsAndTheirLinesDecryptedAndErasureRemovesThemAndCountsThem";
    private const string RosterRetention =
        "AgentRosterPersistenceTests.RetentionPurgesOldLinesAndIdleAgentsAndOnlyThem";

    private const int ConversationRetentionDays = ConversationRules.RetentionDays;
    private static readonly ConsentScope ConversationConsent =
        new(ConversationRules.ConsentSource, ConsentGrant.AssistantConversations);
    private static readonly ConsentScope RosterConsent = new(RosterRules.ConsentSource, ConsentGrant.AssistantRoster);
    private const string McpAudit = "McpAccessAuditTests.ExportListsTheUsersOwnAccessHistoryAndErasureRemovesIt";
    private const string McpAuditRetention =
        "McpAccessAuditTests.RetentionPurgesExpiredLinesAcrossActorsWithoutTableAccessAndHonoursTheConfiguredWindow";

    public const string PurgeExpiredMemories = "tao_purge_expired_memories(integer)";
    public const string PurgeExpiredWorkState = "tao_purge_expired_work_state(integer)";
    public const string PurgeStaleNotifications = "tao_purge_stale_notifications(integer)";
    public const string ClaimDueReminders = "tao_claim_due_reminders(integer, integer)";
    public const string PurgeStaleConversations = "tao_purge_stale_conversations(integer, integer)";
    public const string PurgeExpiredMcpAudit = "tao_purge_expired_mcp_audit(integer)";
    public const string PurgeStaleAgents = "tao_purge_stale_agents(integer, integer, integer)";

    /// <summary>
    /// Every actor-scoped table. The order is the erasure order: the consent register goes first, so that no write
    /// authorized by an older grant can follow the erasure of the data it covered.
    /// </summary>
    public static readonly IReadOnlyList<PersonalTableDescriptor> Personal =
    [
        new("consent_grants",
            TableExport.Full("consentGrants", PersonalData),
            TableRetention.None("kept as the register of the user's choices until erasure"),
            ErasureCount.Consents, PersonalData),
        new("memory_entries",
            TableExport.Full("memoryEntries", PersonalData),
            TableRetention.Purged(PurgeExpiredMemories,
                "30 days from received_at (server time); an idempotent retry does not extend it", MemoryRetention),
            ErasureCount.Memories, PersonalData,
            [new("sealed_payload", SealingPurposes.MemoryPayload)]),
        new("connector_accounts",
            TableExport.Reduced("connectorAccounts",
                "identity and scopes only: the OAuth tokens stay sealed and are never exported", Connectors),
            TableRetention.None("until the account is disconnected or the data erased (no inactivity purge yet)"),
            ErasureCount.ConnectorAccounts, Connectors,
            [new("sealed_credentials", SealingPurposes.ConnectorCredentials)]),
        new("connector_authorizations",
            TableExport.Reduced("pendingConnectorAuthorizations",
                "provider and expiry only: the sealed PKCE verifier is never exported", Connectors),
            TableRetention.Purged(PurgeExpiredWorkState,
                "10 minutes from the start of the link flow; consumed at first use", WorkStateTablesRetention),
            ErasureCount.WorkState, Connectors,
            [new("sealed_verifier", SealingPurposes.ConnectorAuthorization)]),
        new("triage_decisions",
            TableExport.Full("triageDecisions", Connectors),
            TableRetention.Purged(PurgeExpiredWorkState, "30 days from the last decision on the card", WorkStateRetention),
            ErasureCount.WorkState, Connectors),
        new("connector_actions",
            TableExport.Full("connectorActions", Connectors),
            TableRetention.Purged(PurgeExpiredWorkState, "180 days from the request of the action", WorkStateTablesRetention),
            ErasureCount.WorkState, Connectors),
        new("user_settings",
            TableExport.Full("settings", Settings),
            TableRetention.None("until erasure"),
            ErasureCount.WorkState, Settings,
            [new("sealed_settings", SealingPurposes.UserSettings)]),
        new("assistant_usage",
            TableExport.Full("assistantUsage", Usage),
            TableRetention.Purged(PurgeExpiredWorkState, "35 days (counts and tokens only, never text)", Usage),
            ErasureCount.WorkState, Usage),
        new("reminders",
            TableExport.Full("reminders", Notifications),
            TableRetention.Purged(PurgeStaleNotifications,
                "finished one-off reminders 30 days after creation; recurring and pending ones until erasure",
                NotificationRetention),
            ErasureCount.WorkState, Notifications,
            [new("sealed_text", SealingPurposes.ReminderText)]),
        new("push_subscriptions",
            TableExport.Reduced("pushSubscriptions",
                "the push service host and the dates only: the endpoint is a capability and the keys stay sealed",
                Notifications),
            TableRetention.Purged(PurgeStaleNotifications,
                "5 consecutive failures, or 120 days without a success", NotificationRetention),
            ErasureCount.WorkState, Notifications,
            [new("sealed_subscription", SealingPurposes.PushSubscription)]),
        // The conversations go first: deleting one removes its lines (ON DELETE CASCADE), so the receipt counts the
        // conversations and the second step finds nothing left. Revoking the consent deletes both in one transaction.
        new("conversations",
            TableExport.Full("conversations", ConversationExport),
            TableRetention.Purged(PurgeStaleConversations,
                $"{ConversationRetentionDays} days after the last line (the window is an argument of the purge function); "
                    + "the lines go with the conversation", ConversationRetention),
            ErasureCount.Conversations, ConversationExport,
            [new("sealed_title", SealingPurposes.ConversationTitle)],
            erasedWhenRevoked: ConversationConsent),
        new("conversation_messages",
            TableExport.Full("conversationMessages", ConversationExport),
            TableRetention.None("removed with their conversation (ON DELETE CASCADE) when it is deleted or purged"),
            ErasureCount.Conversations, ConversationExport,
            [new("sealed_text", SealingPurposes.ConversationMessage)],
            // A line is never edited: the application inserts and deletes it.
            TablePrivilege.Select | TablePrivilege.Insert | TablePrivilege.Delete,
            erasedWhenRevoked: ConversationConsent),
        // The agents go first: deleting one removes its line (ON DELETE CASCADE), so the receipt counts the agents and the
        // second step finds nothing left. Revoking the consent deletes both in one transaction.
        new("agents",
            TableExport.Full("agents", RosterExport),
            TableRetention.Purged(PurgeStaleAgents,
                $"{RosterRules.IdleRetentionDays} days without use (creation, or a line written); the line goes with the agent "
                    + "(the window is an argument of the purge function)", RosterRetention),
            ErasureCount.Agents, RosterExport,
            [new("sealed_subject", SealingPurposes.AgentSubject)],
            erasedWhenRevoked: RosterConsent),
        new("agent_lines",
            TableExport.Full("agentLines", RosterExport),
            TableRetention.Purged(PurgeStaleAgents,
                $"{RosterRules.LineRetentionDays} days after it was written (the window is an argument of the purge function); "
                    + "also removed with its agent", RosterRetention),
            ErasureCount.Agents, RosterExport,
            [new("sealed_text", SealingPurposes.AgentLine)],
            erasedWhenRevoked: RosterConsent),
        // An audit: the API role adds and reads lines and deletes them only with the account (erasure); it never updates one.
        new("mcp_access_audit",
            TableExport.Full("mcpAccessAudit", McpAudit),
            TableRetention.Purged(PurgeExpiredMcpAudit,
                "180 days from the call by default (Mcp:AuditRetentionDays, 30 to 1095); tool, client, count and outcome only, never a content",
                McpAuditRetention),
            ErasureCount.WorkState, McpAudit,
            runtimeGrant: TablePrivilege.Select | TablePrivilege.Insert | TablePrivilege.Delete)
    ];

    /// <summary>Tables that are in the schema but are not personal data.</summary>
    public static readonly IReadOnlyList<SystemTableDescriptor> NonPersonal =
    [
        new("push_settings",
            "the server's own VAPID key, sealed: one row, no tenant or owner, not about any person",
            TablePrivilege.Select | TablePrivilege.Insert,
            [new("sealed_vapid_key", SealingPurposes.PushVapid)]),
        new("tao_schema_migrations",
            "the migration ledger (versions and checksums); read-only for the API to check that the schema is current",
            TablePrivilege.Select)
    ];

    /// <summary>The only functions the retention role may execute; the runtime role may execute none of them.</summary>
    public static readonly IReadOnlyList<WorkerFunction> WorkerFunctions =
    [
        new(PurgeExpiredMemories, WorkerFunctionKind.Purge, ["memory_entries"]),
        new(PurgeExpiredWorkState, WorkerFunctionKind.Purge,
            ["connector_authorizations", "triage_decisions", "connector_actions", "assistant_usage"]),
        new(PurgeStaleNotifications, WorkerFunctionKind.Purge, ["reminders", "push_subscriptions"]),
        new(ClaimDueReminders, WorkerFunctionKind.Claim, ["reminders"]),
        // Only the conversations are named: the lines of an expired conversation are removed by the foreign key cascade.
        new(PurgeStaleConversations, WorkerFunctionKind.Purge, ["conversations"]),
        new(PurgeExpiredMcpAudit, WorkerFunctionKind.Purge, ["mcp_access_audit"]),
        // The lines past their window, then the agents past theirs (an agent's line also goes with it, by the cascade).
        new(PurgeStaleAgents, WorkerFunctionKind.Purge, ["agents", "agent_lines"])
    ];

    public static IReadOnlyList<string> PersonalTableNames { get; } = Personal.Select(t => t.Name).ToArray();

    /// <summary>Every table of the schema with the privileges the runtime role gets on it.</summary>
    public static IEnumerable<(string Table, TablePrivilege Privileges)> RuntimeGrants =>
        Personal.Select(t => (t.Name, t.RuntimeGrant)).Concat(NonPersonal.Select(t => (t.Name, t.RuntimeGrant)));

    public static IReadOnlyList<SealedColumn> AllSealedColumns { get; } =
        Personal.SelectMany(t => t.Sealed).Concat(NonPersonal.SelectMany(t => t.Sealed)).ToArray();

    public static PersonalTableDescriptor? FindPersonal(string table) =>
        Personal.FirstOrDefault(t => string.Equals(t.Name, table, StringComparison.Ordinal));

    /// <summary>Contradictions inside the registry itself; empty when it is coherent.</summary>
    public static IReadOnlyList<string> Problems()
    {
        var problems = new List<string>();
        var names = Personal.Select(t => t.Name).Concat(NonPersonal.Select(t => t.Name)).ToList();
        problems.AddRange(names.GroupBy(n => n).Where(g => g.Count() > 1)
            .Select(g => $"Table {g.Key} is declared more than once."));
        problems.AddRange(WorkerFunctions.GroupBy(f => f.Signature).Where(g => g.Count() > 1)
            .Select(g => $"Function {g.Key} is declared more than once."));

        foreach (var function in WorkerFunctions)
        foreach (var table in function.Tables)
            if (FindPersonal(table) is null)
                problems.Add($"Function {function.Signature} lists {table}, which is not a personal table.");
        foreach (var function in WorkerFunctions.Where(f => f.Kind == WorkerFunctionKind.Purge))
        {
            var declaring = Personal.Where(t => t.Retention.PurgeFunction == function.Signature).Select(t => t.Name);
            if (!declaring.Order().SequenceEqual(function.Tables.Order()))
                problems.Add($"Purge function {function.Signature} and the retention of the tables it purges disagree.");
        }
        foreach (var table in Personal.Where(t => t.Retention.PurgeFunction is { } f))
            if (!WorkerFunctions.Any(f => f.Kind == WorkerFunctionKind.Purge && f.Signature == table.Retention.PurgeFunction))
                problems.Add($"Table {table.Name} names an unknown purge function {table.Retention.PurgeFunction}.");

        var issuedAt = DateTimeOffset.UnixEpoch;
        foreach (var table in Personal.Where(t => t.ErasedWhenRevoked is not null))
        {
            var scope = table.ErasedWhenRevoked!;
            try { ConsentGrant.Issue("t", "o", scope.Source, scope.Purpose, "v1", issuedAt, issuedAt.AddDays(1)); }
            catch (ArgumentException)
            {
                problems.Add($"Table {table.Name} is erased when {scope.Source}/{scope.Purpose} is revoked, which is not a consent the domain accepts.");
            }
        }

        problems.AddRange(Personal.Where(t => t.Export.Key is not null).GroupBy(t => t.Export.Key)
            .Where(g => g.Count() > 1).Select(g => $"Export key {g.Key} is used by more than one table."));

        var purposes = AllSealedColumns.Select(c => c.Purpose).ToList();
        problems.AddRange(purposes.GroupBy(p => p).Where(g => g.Count() > 1)
            .Select(g => $"Sealing purpose {g.Key} is used by more than one column."));
        return problems;
    }

    /// <summary>Fails fast at startup if the registry contradicts itself.</summary>
    public static void EnsureCoherent()
    {
        var problems = Problems();
        if (problems.Count > 0)
            throw new InvalidOperationException("The personal table registry is inconsistent: " + string.Join(" ", problems));
    }

    internal static string Identifier(string name) =>
        IdentifierPattern().IsMatch(name)
            ? name : throw new ArgumentException($"Not a plain lower-case SQL identifier: {name}", nameof(name));

    [GeneratedRegex("^[a-z][a-z0-9_]*$")]
    private static partial Regex IdentifierPattern();
}

/// <summary>
/// The <c>purpose</c> of every sealed column: part of the AAD of the envelope, so a ciphertext cannot be moved to
/// another use. The stores take the purpose from here and the registry declares which column it seals.
/// </summary>
public static class SealingPurposes
{
    public const string MemoryPayload = "memory.payload";
    public const string ConnectorAuthorization = "connector.authorization";
    public const string ConnectorCredentials = "connector.credentials";
    public const string UserSettings = "user.settings";
    public const string ReminderText = "reminder.text";
    public const string PushSubscription = "push.subscription";
    public const string PushVapid = "push.vapid";
    public const string ConversationTitle = "conversation.title";
    public const string ConversationMessage = "conversation.message";
    public const string AgentSubject = "agent.subject";
    public const string AgentLine = "agent.line";
}
