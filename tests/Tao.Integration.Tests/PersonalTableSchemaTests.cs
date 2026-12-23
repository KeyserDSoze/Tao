using System.Text.RegularExpressions;
using Npgsql;
using Tao.Infrastructure;
using Xunit;

namespace Tao.Integration.Tests;

/// <summary>
/// The schema is the truth, the registry is the declaration: after every migration is applied these tests read the
/// catalog of a scratch database and fail when a table, a policy, a grant, a sealed column or a SECURITY DEFINER
/// function exists on one side and not on the other (review 2026-12, A14).
/// </summary>
public sealed class PersonalTableSchemaTests : IClassFixture<PersonalTableSchemaTests.MigratedSchema>
{
    public sealed class MigratedSchema : IAsyncLifetime
    {
        internal ScratchDatabase Database { get; private set; } = null!;

        public async Task InitializeAsync() => Database = await ScratchDatabase.MigratedAsync();

        public async Task DisposeAsync() => await Database.DisposeAsync();
    }

    private readonly ScratchDatabase _db;

    public PersonalTableSchemaTests(MigratedSchema schema) => _db = schema.Database;

    private async Task<List<object?[]>> RowsAsync(string sql, params (string Name, object Value)[] parameters)
    {
        await using var command = _db.Admin.CreateCommand(sql);
        foreach (var (name, value) in parameters) command.Parameters.AddWithValue(name, value);
        await using var reader = await command.ExecuteReaderAsync();
        var rows = new List<object?[]>();
        while (await reader.ReadAsync())
        {
            var row = new object?[reader.FieldCount];
            reader.GetValues(row!);
            rows.Add(row.Select(v => v is DBNull ? null : v).ToArray());
        }
        return rows;
    }

    private async Task<List<string>> TablesAsync() =>
        (await RowsAsync("""
            SELECT c.relname FROM pg_class c
            WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') ORDER BY 1
            """)).Select(r => (string)r[0]!).ToList();

    private static IEnumerable<string> Declared =>
        PersonalTableRegistry.Personal.Select(t => t.Name).Concat(PersonalTableRegistry.NonPersonal.Select(t => t.Name));

    [Fact]
    public void TheRegistryDoesNotContradictItself() =>
        Assert.Empty(PersonalTableRegistry.Problems());

    [Fact]
    public async Task EveryTableOfTheSchemaIsDeclaredAndEveryDeclaredTableExists()
    {
        var actual = await TablesAsync();
        Assert.Empty(actual.Except(Declared).Order());
        Assert.Empty(Declared.Except(actual).Order());
    }

    [Fact]
    public async Task EveryTableWithATenantOrOwnerColumnIsPersonalAndEveryPersonalTableHasBoth()
    {
        var scoped = (await RowsAsync("""
            SELECT table_name FROM information_schema.columns
            WHERE table_schema = 'public' AND column_name IN ('tenant_id', 'owner_sub')
            GROUP BY table_name ORDER BY 1
            """)).Select(r => (string)r[0]!).ToList();
        Assert.Equal(PersonalTableRegistry.PersonalTableNames.Order(), scoped.Order());

        var both = (await RowsAsync("""
            SELECT table_name FROM information_schema.columns
            WHERE table_schema = 'public' AND column_name IN ('tenant_id', 'owner_sub')
            GROUP BY table_name HAVING count(*) = 2 ORDER BY 1
            """)).Select(r => (string)r[0]!).ToList();
        Assert.Equal(PersonalTableRegistry.PersonalTableNames.Order(), both.Order());
    }

    [Fact]
    public async Task EveryPersonalTableForcesRowLevelSecurityWithAnActorScopePolicyAndNoWiderOne()
    {
        var flags = (await RowsAsync("""
            SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, pg_get_userbyid(c.relowner)
            FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY(@tables)
            """, ("tables", PersonalTableRegistry.PersonalTableNames.ToArray())))
            .ToDictionary(r => (string)r[0]!, r => (Enabled: (bool)r[1]!, Forced: (bool)r[2]!, Owner: (string)r[3]!));
        foreach (var table in PersonalTableRegistry.PersonalTableNames)
        {
            Assert.True(flags[table].Enabled, $"{table} has no row level security.");
            Assert.True(flags[table].Forced, $"{table} does not FORCE row level security.");
        }

        var policies = (await RowsAsync("""
            SELECT tablename, policyname, permissive, roles, cmd, qual, with_check
            FROM pg_policies WHERE schemaname = 'public'
            """)).Select(r => (Table: (string)r[0]!, Name: (string)r[1]!, Permissive: (string)r[2]!,
                Roles: ((string[])r[3]!).ToList(), Cmd: (string)r[4]!, Using: (string?)r[5], Check: (string?)r[6])).ToList();

        static bool ScopedToTheActor(string? expression) =>
            expression is not null && expression.Contains("current_setting('tao.tenant_id'", StringComparison.Ordinal) &&
            expression.Contains("current_setting('tao.owner_sub'", StringComparison.Ordinal);

        foreach (var table in PersonalTableRegistry.PersonalTableNames)
        {
            var own = policies.Where(p => p.Table == table).ToList();
            Assert.Contains(own, p => p.Permissive == "PERMISSIVE" && p.Cmd == "ALL" && p.Roles.SequenceEqual(["public"]) &&
                ScopedToTheActor(p.Using) && ScopedToTheActor(p.Check));
            // Every other policy exists for the schema owner only (the SECURITY DEFINER functions run as the owner):
            // none may open rows to the API or the retention role.
            foreach (var other in own.Where(p => !p.Roles.SequenceEqual(["public"])))
                Assert.True(other.Roles.SequenceEqual([flags[table].Owner]),
                    $"Policy {other.Name} on {table} is for {string.Join(",", other.Roles)}, not only the table owner.");
            Assert.DoesNotContain(own, p => p.Permissive != "PERMISSIVE");
        }
    }

    [Fact]
    public async Task EverySealedColumnIsDeclaredWithItsPurposeAndEveryDeclaredOneExists()
    {
        var actual = (await RowsAsync("""
            SELECT table_name, column_name, data_type FROM information_schema.columns
            WHERE table_schema = 'public' AND column_name LIKE 'sealed\_%' ORDER BY 1, 2
            """)).Select(r => (Table: (string)r[0]!, Column: (string)r[1]!, Type: (string)r[2]!)).ToList();
        Assert.All(actual, c => Assert.Equal("bytea", c.Type));

        var declared = PersonalTableRegistry.Personal.SelectMany(t => t.Sealed.Select(c => (Table: t.Name, c.Column)))
            .Concat(PersonalTableRegistry.NonPersonal.SelectMany(t => t.Sealed.Select(c => (Table: t.Name, c.Column))))
            .Order().ToList();
        Assert.Equal(declared, actual.Select(c => (c.Table, c.Column)).Order().ToList());
    }

    [Fact]
    public async Task EveryPersonalTableThatExpiresRowsHasAPurgeAndEveryDeclaredPurgeIsInTheSchema()
    {
        var withExpiry = (await RowsAsync("""
            SELECT table_name FROM information_schema.columns
            WHERE table_schema = 'public' AND column_name = 'expires_at' ORDER BY 1
            """)).Select(r => (string)r[0]!).ToList();
        // consent_grants.expires_at is the validity of a grant, not a retention date: the register is kept.
        string[] validityNotRetention = ["consent_grants"];
        foreach (var table in withExpiry.Where(t => PersonalTableRegistry.FindPersonal(t) is not null)
                     .Except(validityNotRetention))
            Assert.True(PersonalTableRegistry.FindPersonal(table)!.Retention.PurgeFunction is not null,
                $"{table} has an expires_at column but declares no purge function.");
        foreach (var table in PersonalTableRegistry.Personal.Where(t => t.Retention.PurgeFunction is not null))
            Assert.NotNull(table.Retention.Test);
    }

    [Fact]
    public async Task TheWorkerFunctionsAreExactlyTheSecurityDefinerFunctionsOfTheSchema()
    {
        var functions = (await RowsAsync("""
            SELECT p.proname || '(' || oidvectortypes(p.proargtypes) || ')', p.prosecdef, p.proconfig, p.prosrc,
                   has_function_privilege(@runtime, p.oid, 'EXECUTE'),
                   has_function_privilege(@retention, p.oid, 'EXECUTE'),
                   p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0)
            FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND (p.prosecdef OR p.proname LIKE 'tao\_%')
              AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
            ORDER BY 1
            """, ("runtime", _db.RuntimeRole), ("retention", _db.RetentionRole)))
            .Select(r => (Signature: (string)r[0]!, SecurityDefiner: (bool)r[1]!, Config: (string[]?)r[2],
                Source: (string)r[3]!, Runtime: (bool)r[4]!, Retention: (bool)r[5]!, PublicRevoked: (bool)r[6]!)).ToList();

        Assert.Equal(PersonalTableRegistry.WorkerFunctions.Select(f => f.Signature).Order(),
            functions.Select(f => f.Signature).Order());
        foreach (var function in functions)
        {
            var declared = PersonalTableRegistry.WorkerFunctions.Single(f => f.Signature == function.Signature);
            Assert.True(function.SecurityDefiner, $"{function.Signature} is not SECURITY DEFINER.");
            Assert.Contains("search_path=pg_catalog, pg_temp", function.Config ?? []);
            Assert.True(function.PublicRevoked, $"{function.Signature} is executable by PUBLIC.");
            Assert.False(function.Runtime, $"{function.Signature} is executable by the API role.");
            Assert.True(function.Retention, $"{function.Signature} is not executable by the retention role.");
            // The tables the body touches are exactly the ones the registry says it touches.
            var touched = PersonalTableRegistry.PersonalTableNames
                .Where(t => Regex.IsMatch(function.Source, $@"\bpublic\.{t}\b")).Order().ToList();
            Assert.Equal(declared.Tables.Order(), touched);
        }
    }

    [Fact]
    public async Task TheGrantsOfTheRuntimeAndRetentionRolesAreExactlyTheRegistryOnes()
    {
        const string Privileges = "ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']";
        async Task<List<(string Table, string Privilege)>> GrantedAsync(string role) =>
            (await RowsAsync($"""
                SELECT c.relname, p FROM pg_class c CROSS JOIN unnest({Privileges}) AS p
                WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
                  AND has_table_privilege(@role, c.oid, p) ORDER BY 1, 2
                """, ("role", role))).Select(r => ((string)r[0]!, (string)r[1]!)).ToList();

        var expected = PersonalTableRegistry.RuntimeGrants
            .SelectMany(g => Enum.GetValues<TablePrivilege>()
                .Where(p => p != TablePrivilege.None && p != TablePrivilege.ReadWrite && g.Privileges.HasFlag(p))
                .Select(p => (g.Table, p.ToString().ToUpperInvariant())))
            .Order().ToList();
        Assert.Equal(expected, (await GrantedAsync(_db.RuntimeRole)).Order().ToList());
        // The retention role reaches personal rows only through the SECURITY DEFINER functions.
        Assert.Empty(await GrantedAsync(_db.RetentionRole));
    }
}
