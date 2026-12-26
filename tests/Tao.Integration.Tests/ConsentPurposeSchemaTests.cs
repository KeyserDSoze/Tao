using System.Reflection;
using System.Text.RegularExpressions;
using Npgsql;
using Tao.Domain;
using Xunit;

namespace Tao.Integration.Tests;

/// <summary>
/// The domain's list of consent purposes and the CHECK of the ledger must say the same thing: a purpose the domain
/// accepts and the database refuses (or the other way round) is a bug that shows up only at the first grant.
/// </summary>
public sealed class ConsentPurposeSchemaTests
{
    private static IReadOnlyList<string> DomainPurposes() =>
        typeof(ConsentGrant).GetFields(BindingFlags.Public | BindingFlags.Static)
            .Where(f => f.IsLiteral && f.FieldType == typeof(string)).Select(f => (string)f.GetRawConstantValue()!)
            .Order().ToList();

    [Fact]
    public async Task TheLedgerCheckAcceptsExactlyThePurposesTheDomainAccepts()
    {
        await using var db = await ScratchDatabase.MigratedAsync();
        await using var definition = db.Admin.CreateCommand("""
            SELECT pg_get_constraintdef(oid) FROM pg_constraint
            WHERE conrelid = 'public.consent_grants'::regclass AND conname = 'ck_consent_purpose'
            """);
        var check = (string)(await definition.ExecuteScalarAsync())!;
        var inSchema = Regex.Matches(check, "'([a-z.]+)'::").Select(m => m.Groups[1].Value).Order().ToList();

        Assert.Contains("assistant.conversations", DomainPurposes());
        Assert.Contains("assistant.roster", DomainPurposes());
        Assert.Equal(DomainPurposes(), inSchema);

        var now = DateTimeOffset.UtcNow;
        foreach (var purpose in DomainPurposes())
        {
            // The domain issues it and the database stores it.
            var grant = ConsentGrant.Issue("schema-" + Guid.NewGuid().ToString("N"), "alice", "assistant", purpose, "v1", now, now.AddDays(1));
            await using var insert = db.Admin.CreateCommand("""
                INSERT INTO consent_grants(id, tenant_id, owner_sub, source, purpose, policy_version, granted_at, expires_at)
                VALUES (@id, @tenant, @owner, @source, @purpose, @version, @granted, @expires)
                """);
            insert.Parameters.AddWithValue("id", grant.Id);
            insert.Parameters.AddWithValue("tenant", grant.TenantId);
            insert.Parameters.AddWithValue("owner", grant.OwnerSubject);
            insert.Parameters.AddWithValue("source", grant.Source);
            insert.Parameters.AddWithValue("purpose", grant.Purpose);
            insert.Parameters.AddWithValue("version", grant.PolicyVersion);
            insert.Parameters.AddWithValue("granted", grant.GrantedAt);
            insert.Parameters.AddWithValue("expires", grant.ExpiresAt);
            Assert.Equal(1, await insert.ExecuteNonQueryAsync());
        }

        await using var unknown = db.Admin.CreateCommand("""
            INSERT INTO consent_grants(id, tenant_id, owner_sub, source, purpose, policy_version, granted_at, expires_at)
            VALUES (gen_random_uuid(), 't', 'alice', 'assistant', 'assistant.everything', 'v1', now(), now() + interval '1 day')
            """);
        var violation = await Assert.ThrowsAsync<PostgresException>(() => unknown.ExecuteNonQueryAsync());
        Assert.Equal("ck_consent_purpose", violation.ConstraintName);
    }
}
