using System.Net;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.Configuration;
using Npgsql;
using Tao.Api;
using Tao.Infrastructure;
using Xunit;

namespace Tao.Integration.Tests;

/// <summary>
/// B2: schema changes need the migration identity; the API container does not have to hold it. A one-shot
/// "migrate" run applies the schema, the API only checks that it is current. Each test works on its own
/// scratch database of the disposable server.
/// </summary>
[Collection("push-settings")]
public sealed class MigrationIdentityTests
{
    [Fact]
    public async Task MigrateOnlyAppliesTheSchemaAndTheRuntimeRoleOnlyChecksIt()
    {
        await using var scratch = await ScratchDatabase.CreateAsync();

        var notYet = await Assert.ThrowsAsync<InvalidOperationException>(
            () => PostgresMigrator.VerifyAppliedAsync(scratch.Runtime));
        Assert.Contains("migrat", notYet.Message, StringComparison.OrdinalIgnoreCase);

        await DatabaseStartup.MigrateOnlyAsync(scratch.Configuration());
        await PostgresMigrator.VerifyAppliedAsync(scratch.Runtime);
        // A second run (every `docker compose up`) changes nothing and still succeeds.
        await DatabaseStartup.MigrateOnlyAsync(scratch.Configuration());
        await PostgresMigrator.VerifyAppliedAsync(scratch.Runtime);
        await PostgresRuntimeGuard.VerifyAsync(scratch.Runtime);

        // The runtime role can read the migration ledger but not change it or the schema.
        await using (var write = scratch.Runtime.CreateCommand("DELETE FROM tao_schema_migrations"))
            Assert.Equal("42501", (await Assert.ThrowsAsync<PostgresException>(() => write.ExecuteNonQueryAsync())).SqlState);
        await using (var ddl = scratch.Runtime.CreateCommand("CREATE TABLE public.tao_nope (id int)"))
            Assert.Equal("42501", (await Assert.ThrowsAsync<PostgresException>(() => ddl.ExecuteNonQueryAsync())).SqlState);
    }

    [Fact]
    public async Task APendingOrAlteredMigrationIsReportedByName()
    {
        await using var scratch = await ScratchDatabase.CreateAsync();
        await DatabaseStartup.MigrateOnlyAsync(scratch.Configuration());

        string last;
        await using (var latest = scratch.Admin.CreateCommand("SELECT max(version) FROM tao_schema_migrations"))
            last = (string)(await latest.ExecuteScalarAsync())!;
        await using (var altered = scratch.Admin.CreateCommand(
            "UPDATE tao_schema_migrations SET checksum = 'X' WHERE version = @v"))
        {
            altered.Parameters.AddWithValue("v", last);
            await altered.ExecuteNonQueryAsync();
        }
        var drift = await Assert.ThrowsAsync<InvalidOperationException>(
            () => PostgresMigrator.VerifyAppliedAsync(scratch.Runtime));
        Assert.Contains(last, drift.Message);
        Assert.Contains("changed", drift.Message);

        await using (var removed = scratch.Admin.CreateCommand(
            "DELETE FROM tao_schema_migrations WHERE version = @v"))
        {
            removed.Parameters.AddWithValue("v", last);
            await removed.ExecuteNonQueryAsync();
        }
        var pending = await Assert.ThrowsAsync<InvalidOperationException>(
            () => PostgresMigrator.VerifyAppliedAsync(scratch.Runtime));
        Assert.Contains(last, pending.Message);
        Assert.Contains("not up to date", pending.Message);
    }

    [Fact]
    public async Task MigrateOnlyNeedsTheMigrationIdentityAndDistinctRoles()
    {
        await using var scratch = await ScratchDatabase.CreateAsync();
        var noMigration = scratch.Values();
        noMigration.Remove("Database:MigrationConnectionString");
        await Assert.ThrowsAsync<InvalidOperationException>(() => DatabaseStartup.MigrateOnlyAsync(Build(noMigration)));

        var same = scratch.Values();
        same["Database:MigrationConnectionString"] = same["Database:ConnectionString"];
        await Assert.ThrowsAsync<InvalidOperationException>(() => DatabaseStartup.MigrateOnlyAsync(Build(same)));

        Assert.True(DatabaseStartup.IsMigrateOnly(["--migrate-only"]));
        Assert.False(DatabaseStartup.IsMigrateOnly(["--urls", "http://+:8080"]));
    }

    [Fact]
    public async Task TheApiStartsWithoutTheMigrationConnectionOnceTheSchemaIsCurrent()
    {
        await using var scratch = await ScratchDatabase.CreateAsync();
        await DatabaseStartup.MigrateOnlyAsync(scratch.Configuration());

        var variables = ApiVariables(scratch);
        variables.Remove("Database__MigrationConnectionString");
        using var environment = new TemporaryEnvironment(variables, unset: ["Database__MigrationConnectionString"]);
        using var host = new WebApplicationFactory<Program>().WithWebHostBuilder(b => b.UseEnvironment("Development"));
        using var http = host.CreateClient();
        using var health = await http.GetAsync("/health");
        Assert.Equal(HttpStatusCode.OK, health.StatusCode);
    }

    [Fact]
    public async Task TheApiWithoutTheMigrationConnectionRefusesAStaleSchemaWithAClearMessage()
    {
        await using var scratch = await ScratchDatabase.CreateAsync();
        // Nothing migrated yet: the API must not migrate by itself and must say what to run.
        var variables = ApiVariables(scratch);
        variables.Remove("Database__MigrationConnectionString");
        using var environment = new TemporaryEnvironment(variables, unset: ["Database__MigrationConnectionString"]);
        using var host = new WebApplicationFactory<Program>().WithWebHostBuilder(b => b.UseEnvironment("Development"));
        var failure = Assert.Throws<InvalidOperationException>(() => host.CreateClient());
        Assert.Contains("--migrate-only", failure.Message);
        await using var tables = scratch.Admin.CreateCommand("SELECT to_regclass('public.memory_entries')::text");
        Assert.True((await tables.ExecuteScalarAsync()) is null or DBNull);
    }

    [Fact]
    public async Task TheApiWithTheMigrationConnectionStillMigratesAtStartup()
    {
        await using var scratch = await ScratchDatabase.CreateAsync();
        using var environment = new TemporaryEnvironment(ApiVariables(scratch));
        using var host = new WebApplicationFactory<Program>().WithWebHostBuilder(b => b.UseEnvironment("Development"));
        using var http = host.CreateClient();
        using var health = await http.GetAsync("/health");
        Assert.Equal(HttpStatusCode.OK, health.StatusCode);
        await PostgresMigrator.VerifyAppliedAsync(scratch.Runtime);
    }

    private static IConfiguration Build(Dictionary<string, string?> values) =>
        new ConfigurationBuilder().AddInMemoryCollection(values).Build();

    private static Dictionary<string, string?> ApiVariables(ScratchDatabase scratch) => new()
    {
        ["Database__ConnectionString"] = scratch.RuntimeConnection,
        ["Database__MigrationConnectionString"] = scratch.AdminConnection,
        ["Database__RetentionConnectionString"] = scratch.RetentionConnection,
        ["Crypto__KeyRingPath"] = Environment.GetEnvironmentVariable("TAO_TEST_KEYRING_FILE"),
        ["Auth__Issuer"] = "http://localhost:8081/realms/tao",
        ["Auth__Audience"] = "tao-api",
        ["Embeddings__Provider"] = "none",
        ["Reminders__Dispatch"] = "false"
    };

    private sealed class ScratchDatabase : IAsyncDisposable
    {
        private readonly string _name;
        private readonly NpgsqlDataSource _server;

        private ScratchDatabase(string name, NpgsqlDataSource server)
        {
            _name = name;
            _server = server;
            AdminConnection = For("TAO_TEST_DB");
            RuntimeConnection = For("TAO_TEST_APP_DB");
            RetentionConnection = For("TAO_TEST_RETENTION_DB");
            Admin = NpgsqlDataSource.Create(AdminConnection);
            Runtime = NpgsqlDataSource.Create(RuntimeConnection);
        }

        public string AdminConnection { get; }
        public string RuntimeConnection { get; }
        public string RetentionConnection { get; }
        public NpgsqlDataSource Admin { get; }
        public NpgsqlDataSource Runtime { get; }

        public static async Task<ScratchDatabase> CreateAsync()
        {
            var server = NpgsqlDataSource.Create(new NpgsqlConnectionStringBuilder(
                Environment.GetEnvironmentVariable("TAO_TEST_DB")!) { Pooling = false }.ConnectionString);
            var name = "tao_mig_" + Guid.NewGuid().ToString("N");
            await using (var create = server.CreateCommand($"CREATE DATABASE \"{name}\""))
                await create.ExecuteNonQueryAsync();
            return new ScratchDatabase(name, server);
        }

        private string For(string variable)
        {
            var value = Environment.GetEnvironmentVariable(variable);
            Assert.False(string.IsNullOrWhiteSpace(value));
            return new NpgsqlConnectionStringBuilder(value) { Database = _name, Pooling = false }.ConnectionString;
        }

        public Dictionary<string, string?> Values() => new()
        {
            ["Database:ConnectionString"] = RuntimeConnection,
            ["Database:MigrationConnectionString"] = AdminConnection,
            ["Database:RetentionConnectionString"] = RetentionConnection
        };

        public async ValueTask DisposeAsync()
        {
            await Admin.DisposeAsync();
            await Runtime.DisposeAsync();
            await using (var drop = _server.CreateCommand($"DROP DATABASE IF EXISTS \"{_name}\" WITH (FORCE)"))
                await drop.ExecuteNonQueryAsync();
            await _server.DisposeAsync();
        }

        public IConfiguration Configuration() => Build(Values());
    }

    private sealed class TemporaryEnvironment : IDisposable
    {
        private readonly Dictionary<string, string?> _old = [];

        public TemporaryEnvironment(IReadOnlyDictionary<string, string?> values, IEnumerable<string>? unset = null)
        {
            foreach (var (key, value) in values)
                Set(key, value);
            foreach (var key in unset ?? []) Set(key, null);
        }

        private void Set(string key, string? value)
        {
            if (!_old.ContainsKey(key)) _old[key] = Environment.GetEnvironmentVariable(key);
            Environment.SetEnvironmentVariable(key, value);
        }

        public void Dispose()
        {
            foreach (var (key, value) in _old)
                Environment.SetEnvironmentVariable(key, value);
        }
    }
}
