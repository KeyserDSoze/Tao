using System.Reflection;
using System.Text.Json;
using Npgsql;
using Tao.Infrastructure;
using Xunit;

namespace Tao.Integration.Tests;

/// <summary>
/// The registry points to the tests that prove each table's export, erasure and retention, and the export document
/// has exactly the keys the registry declares.
/// </summary>
public sealed class PersonalTableEvidenceTests
{
    private static readonly string[] DocumentHeader = ["schemaVersion", "scope", "exportedAt", "tenantId", "subject"];

    [Fact]
    public void EveryTestNamedByTheRegistryExists()
    {
        var evidence = PersonalTableRegistry.Personal.SelectMany(t => new[]
            {
                (t.Name, "export", t.Export.Test),
                (t.Name, "erasure", t.ErasureTest),
                (t.Name, "retention", t.Retention.Test)
            })
            .Where(e => e.Item3 is not null).ToList();
        Assert.NotEmpty(evidence);
        foreach (var (table, kind, test) in evidence)
        {
            var parts = test!.Split('.');
            Assert.True(parts.Length == 2, $"{table}: '{test}' is not Class.Method.");
            var type = typeof(PersonalTableEvidenceTests).Assembly.GetType($"Tao.Integration.Tests.{parts[0]}");
            Assert.True(type is not null, $"{table}: the {kind} test class {parts[0]} does not exist.");
            var method = type!.GetMethod(parts[1], BindingFlags.Public | BindingFlags.Instance);
            Assert.True(method is not null, $"{table}: the {kind} test {test} does not exist.");
            Assert.True(method!.GetCustomAttributes<FactAttribute>(true).Any(),
                $"{table}: {test} is not a [Fact] or [Theory].");
        }
        foreach (var table in PersonalTableRegistry.Personal)
        {
            Assert.True(table.Export.Mode == ExportMode.Never || table.Export.Test is not null, table.Name);
            Assert.True(table.Retention.PurgeFunction is null || table.Retention.Test is not null, table.Name);
        }
    }

    [Fact]
    public async Task TheExportDocumentHasExactlyTheKeysTheRegistryDeclares()
    {
        var adminCs = Environment.GetEnvironmentVariable("TAO_TEST_DB");
        var appCs = Environment.GetEnvironmentVariable("TAO_TEST_APP_DB");
        Assert.False(string.IsNullOrWhiteSpace(adminCs));
        Assert.False(string.IsNullOrWhiteSpace(appCs));
        await using (var admin = NpgsqlDataSource.Create(adminCs!))
            await new PostgresMigrator(admin, "tao_app").MigrateAsync();
        await using var app = NpgsqlDataSource.Create(appCs!);
        var data = new PostgresPersonalDataService(app, TestEnvelopeCrypto.Create());

        await using var output = new MemoryStream();
        await data.WriteExportAsync("registry-" + Guid.NewGuid().ToString("N"), "nobody", output, default);
        using var json = JsonDocument.Parse(output.ToArray());
        var actual = json.RootElement.EnumerateObject().Select(p => p.Name).Except(DocumentHeader).Order().ToList();

        var declared = PersonalTableRegistry.Personal.Where(t => t.Export.Mode != ExportMode.Never)
            .Select(t => t.Export.Key!).Order().ToList();
        Assert.Equal(declared, actual);
        Assert.Equal(DocumentHeader.Order(), json.RootElement.EnumerateObject().Select(p => p.Name)
            .Where(DocumentHeader.Contains).Order());
    }
}
