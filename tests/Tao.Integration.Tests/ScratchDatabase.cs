using Microsoft.Extensions.Configuration;
using Npgsql;
using Tao.Infrastructure;
using Xunit;

namespace Tao.Integration.Tests;

/// <summary>
/// A throw-away database on the disposable test server with the three logins of the shared one (owner, API role,
/// retention role). Roles are cluster-wide but privileges are per database, so a test can change grants here
/// without touching the shared database.
/// </summary>
internal sealed class ScratchDatabase : IAsyncDisposable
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
        Retention = NpgsqlDataSource.Create(RetentionConnection);
        RuntimeRole = new NpgsqlConnectionStringBuilder(RuntimeConnection).Username!;
        RetentionRole = new NpgsqlConnectionStringBuilder(RetentionConnection).Username!;
    }

    public string AdminConnection { get; }
    public string RuntimeConnection { get; }
    public string RetentionConnection { get; }
    public NpgsqlDataSource Admin { get; }
    public NpgsqlDataSource Runtime { get; }
    public NpgsqlDataSource Retention { get; }
    public string RuntimeRole { get; }
    public string RetentionRole { get; }

    public static async Task<ScratchDatabase> CreateAsync()
    {
        var server = NpgsqlDataSource.Create(new NpgsqlConnectionStringBuilder(
            Environment.GetEnvironmentVariable("TAO_TEST_DB")!) { Pooling = false }.ConnectionString);
        var name = "tao_mig_" + Guid.NewGuid().ToString("N");
        await using (var create = server.CreateCommand($"CREATE DATABASE \"{name}\""))
            await create.ExecuteNonQueryAsync();
        return new ScratchDatabase(name, server);
    }

    /// <summary>A scratch database with every migration applied and both roles granted, as a deployment has it.</summary>
    public static async Task<ScratchDatabase> MigratedAsync()
    {
        var scratch = await CreateAsync();
        try
        {
            await new PostgresMigrator(scratch.Admin, scratch.RuntimeRole, scratch.RetentionRole).MigrateAsync();
            return scratch;
        }
        catch
        {
            await scratch.DisposeAsync();
            throw;
        }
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

    public IConfiguration Configuration() => new ConfigurationBuilder().AddInMemoryCollection(Values()).Build();

    public async ValueTask DisposeAsync()
    {
        await Admin.DisposeAsync();
        await Runtime.DisposeAsync();
        await Retention.DisposeAsync();
        await using (var drop = _server.CreateCommand($"DROP DATABASE IF EXISTS \"{_name}\" WITH (FORCE)"))
            await drop.ExecuteNonQueryAsync();
        await _server.DisposeAsync();
    }
}
