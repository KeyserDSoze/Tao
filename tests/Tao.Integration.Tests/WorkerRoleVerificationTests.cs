using Npgsql;
using Tao.Infrastructure;
using Xunit;

namespace Tao.Integration.Tests;

/// <summary>
/// Startup checks of the two restricted roles are derived from the registry: the retention role must be able to
/// execute every worker function (not just two of them) and the API role none of them.
/// </summary>
public sealed class WorkerRoleVerificationTests
{
    private static string Quoted(string identifier) => new NpgsqlCommandBuilder().QuoteIdentifier(identifier);

    private static async Task ExecuteAsync(NpgsqlDataSource db, string sql)
    {
        await using var command = db.CreateCommand(sql);
        await command.ExecuteNonQueryAsync();
    }

    [Fact]
    public async Task TheRetentionRoleNeedsExecuteOnEveryWorkerFunctionOfTheRegistry()
    {
        await using var db = await ScratchDatabase.MigratedAsync();
        await PostgresRetentionRepository.VerifyWorkerRoleAsync(db.Retention);

        foreach (var function in PersonalTableRegistry.WorkerFunctions)
        {
            var target = $"FUNCTION public.{function.Signature}";
            await ExecuteAsync(db.Admin, $"REVOKE EXECUTE ON {target} FROM {Quoted(db.RetentionRole)}");
            var refused = await Assert.ThrowsAsync<InvalidOperationException>(
                () => PostgresRetentionRepository.VerifyWorkerRoleAsync(db.Retention));
            Assert.Contains(function.Signature, refused.Message);

            await ExecuteAsync(db.Admin, $"GRANT EXECUTE ON {target} TO {Quoted(db.RetentionRole)}");
            await PostgresRetentionRepository.VerifyWorkerRoleAsync(db.Retention);
        }
    }

    [Fact]
    public async Task AMissingWorkerFunctionIsAClearStartupErrorNotADatabaseError()
    {
        await using var db = await ScratchDatabase.MigratedAsync();
        foreach (var function in PersonalTableRegistry.WorkerFunctions)
        {
            await ExecuteAsync(db.Admin, $"ALTER FUNCTION public.{function.Signature} RENAME TO {function.Name}_gone");
            var refused = await Assert.ThrowsAsync<InvalidOperationException>(
                () => PostgresRetentionRepository.VerifyWorkerRoleAsync(db.Retention));
            Assert.Contains(function.Signature, refused.Message);
            await ExecuteAsync(db.Admin,
                $"ALTER FUNCTION public.{function.Name}_gone({function.Arguments}) RENAME TO {function.Name}");
        }
        await PostgresRetentionRepository.VerifyWorkerRoleAsync(db.Retention);
    }

    [Fact]
    public async Task TheRetentionRoleIsRefusedWhenItCanReadAnyPersonalTable()
    {
        await using var db = await ScratchDatabase.MigratedAsync();
        foreach (var table in PersonalTableRegistry.PersonalTableNames)
        {
            await ExecuteAsync(db.Admin, $"GRANT SELECT ON public.{table} TO {Quoted(db.RetentionRole)}");
            await Assert.ThrowsAsync<InvalidOperationException>(
                () => PostgresRetentionRepository.VerifyWorkerRoleAsync(db.Retention));
            await ExecuteAsync(db.Admin, $"REVOKE SELECT ON public.{table} FROM {Quoted(db.RetentionRole)}");
        }
        await PostgresRetentionRepository.VerifyWorkerRoleAsync(db.Retention);
    }

    [Fact]
    public async Task TheApiRoleIsRefusedWhenItCanExecuteAnyWorkerFunction()
    {
        await using var db = await ScratchDatabase.MigratedAsync();
        await PostgresRuntimeGuard.VerifyAsync(db.Runtime);

        foreach (var function in PersonalTableRegistry.WorkerFunctions)
        {
            var target = $"FUNCTION public.{function.Signature}";
            await ExecuteAsync(db.Admin, $"GRANT EXECUTE ON {target} TO {Quoted(db.RuntimeRole)}");
            var refused = await Assert.ThrowsAsync<InvalidOperationException>(
                () => PostgresRuntimeGuard.VerifyAsync(db.Runtime));
            Assert.Contains(function.Signature, refused.Message);
            await ExecuteAsync(db.Admin, $"REVOKE EXECUTE ON {target} FROM {Quoted(db.RuntimeRole)}");
        }
        await PostgresRuntimeGuard.VerifyAsync(db.Runtime);
    }
}
