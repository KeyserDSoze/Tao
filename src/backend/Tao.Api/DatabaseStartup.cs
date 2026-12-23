using Npgsql;
using Tao.Infrastructure;

namespace Tao.Api;

/// <summary>
/// The three PostgreSQL identities (ADR 0098/0100): the API runs as the data role and the retention role. The
/// migration identity (schema owner, can GRANT) is optional for the API: when it is absent the schema must
/// already be current, applied by the one-shot <c>--migrate-only</c> run, so a compromised API process never
/// holds credentials that bypass RLS.
/// </summary>
public static class DatabaseStartup
{
    public const string MigrateOnlyArgument = "--migrate-only";

    public static bool IsMigrateOnly(IEnumerable<string> args) =>
        args.Contains(MigrateOnlyArgument, StringComparer.Ordinal);

    /// <summary>User names of the runtime and retention (and, when set, migration) identities; all must differ.</summary>
    public static (string Runtime, string Retention, string? Migration) Identities(
        string? runtime, string? retention, string? migration)
    {
        string? User(string? connection) => string.IsNullOrWhiteSpace(connection)
            ? null : new NpgsqlConnectionStringBuilder(connection).Username;
        var (runtimeUser, retentionUser, migrationUser) = (User(runtime), User(retention), User(migration));
        var users = new List<string?> { runtimeUser, retentionUser };
        if (migrationUser is not null) users.Add(migrationUser);
        if (users.Any(string.IsNullOrWhiteSpace) ||
            users.Distinct(StringComparer.OrdinalIgnoreCase).Count() != users.Count)
            throw new InvalidOperationException("Runtime, retention and migration PostgreSQL identities must be distinct.");
        return (runtimeUser!, retentionUser!, migrationUser);
    }

    /// <summary>
    /// One-shot run with the migration identity: applies the schema, grants the two roles, then checks both roles
    /// like the API will at startup. Exit is the caller's: any exception means the stack must not start.
    /// </summary>
    public static async Task MigrateOnlyAsync(IConfiguration configuration, CancellationToken ct = default)
    {
        string Required(string key) => configuration[key] is { } value && !string.IsNullOrWhiteSpace(value)
            ? value : throw new InvalidOperationException($"{key} is required for --migrate-only.");
        var (runtime, retention, migration) = (Required("Database:ConnectionString"),
            Required("Database:RetentionConnectionString"), Required("Database:MigrationConnectionString"));
        var identities = Identities(runtime, retention, migration);
        await using var admin = NpgsqlDataSource.Create(migration);
        await new PostgresMigrator(admin, identities.Runtime, identities.Retention).MigrateAsync(ct);
        await using var app = NpgsqlDataSource.Create(runtime);
        await using var worker = NpgsqlDataSource.Create(retention);
        await PostgresMigrator.VerifyAppliedAsync(app, ct);
        await PostgresRuntimeGuard.VerifyAsync(app, ct);
        await PostgresRetentionRepository.VerifyWorkerRoleAsync(worker, ct);
    }
}
