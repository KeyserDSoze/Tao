using System.Net;
using System.Security.Cryptography;
using Npgsql;
using Tao.Application;
using Tao.Domain;
using Tao.Infrastructure;
using Tao.Infrastructure.Outbound;
using Tao.Infrastructure.Push;
using Xunit;

namespace Tao.Integration.Tests;

/// <summary>What the push service answers decides whether a reminder is retried or let go (B7).</summary>
[Collection("push-settings")]
public sealed class WebPushSenderOutcomeTests
{
    private sealed class Handler(Func<HttpResponseMessage> respond) : HttpMessageHandler
    {
        public int Calls;
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Calls++;
            return Task.FromResult(respond());
        }
    }

    private sealed class Throwing(Exception error) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct) => throw error;
    }

    private static async Task<(NpgsqlDataSource Admin, NpgsqlDataSource App, VapidKeyProvider Vapid)> RigAsync()
    {
        var adminCs = Environment.GetEnvironmentVariable("TAO_TEST_DB");
        var appCs = Environment.GetEnvironmentVariable("TAO_TEST_APP_DB");
        Assert.False(string.IsNullOrWhiteSpace(adminCs));
        Assert.False(string.IsNullOrWhiteSpace(appCs));
        var admin = NpgsqlDataSource.Create(adminCs!);
        await new PostgresMigrator(admin, "tao_app", "tao_retention").MigrateAsync();
        var app = NpgsqlDataSource.Create(appCs!);
        await using (var reset = admin.CreateCommand("DELETE FROM push_settings"))
            await reset.ExecuteNonQueryAsync();
        return (admin, app, new VapidKeyProvider(app, TestEnvelopeCrypto.Create()));
    }

    private static PushSubscription Device(string endpoint = "https://fcm.googleapis.com/fcm/send/abc")
    {
        using var browser = ECDiffieHellman.Create(ECCurve.NamedCurves.nistP256);
        var parameters = browser.ExportParameters(false);
        byte[] key = [0x04, .. parameters.Q.X!, .. parameters.Q.Y!];
        return new PushSubscription(Guid.NewGuid(), endpoint, PushSubscriptionRules.Encode(key),
            PushSubscriptionRules.Encode(RandomNumberGenerator.GetBytes(16)), DateTimeOffset.UtcNow, 0);
    }

    private static Task<PushResult> Send(WebPushSender sender, PushSubscription device) =>
        sender.SendAsync(device, "{\"body\":\"x\"}"u8.ToArray(), default);

    [Fact]
    public async Task OnlyTheServicesTroubleIsTemporaryEveryOtherRefusalIsFinal()
    {
        var (admin, app, vapid) = await RigAsync();
        await using var _ = admin;
        await using var __ = app;
        var options = new PushOptions("mailto:ops@example.test");

        foreach (var (status, expected) in new (HttpStatusCode, PushResult)[]
        {
            (HttpStatusCode.Created, PushResult.Sent),
            (HttpStatusCode.NotFound, PushResult.Gone),
            (HttpStatusCode.Gone, PushResult.Gone),
            (HttpStatusCode.TooManyRequests, PushResult.Failed),
            (HttpStatusCode.RequestTimeout, PushResult.Failed),
            (HttpStatusCode.InternalServerError, PushResult.Failed),
            (HttpStatusCode.BadGateway, PushResult.Failed),
            (HttpStatusCode.ServiceUnavailable, PushResult.Failed),
            (HttpStatusCode.BadRequest, PushResult.Rejected),
            (HttpStatusCode.Unauthorized, PushResult.Rejected),
            (HttpStatusCode.Forbidden, PushResult.Rejected),
            (HttpStatusCode.RequestEntityTooLarge, PushResult.Rejected)
        })
        {
            var handler = new Handler(() => new HttpResponseMessage(status));
            var sender = new WebPushSender(vapid, new OutboundClient(handler), options, TimeProvider.System);
            Assert.True(expected == await Send(sender, Device()), $"HTTP {(int)status} should be {expected}");
            Assert.Equal(1, handler.Calls);
        }
    }

    [Fact]
    public async Task ANetworkFailureOrATimeoutIsTemporaryAndAMalformedSubscriptionIsFinal()
    {
        var (admin, app, vapid) = await RigAsync();
        await using var _ = admin;
        await using var __ = app;
        var options = new PushOptions("mailto:ops@example.test");
        WebPushSender With(HttpMessageHandler handler, TimeSpan? timeout = null) =>
            new(vapid, new OutboundClient(handler, timeout), options, TimeProvider.System);

        Assert.Equal(PushResult.Failed, await Send(With(new Throwing(new HttpRequestException("connection refused"))), Device()));
        Assert.Equal(PushResult.Failed, await Send(With(new Throwing(new TaskCanceledException())), Device()));
        Assert.Equal(PushResult.Failed, await Send(
            With(new Throwing(new HttpRequestException("dns", new OutboundBlockedException("address_not_allowed")))), Device()));

        // Never reaches the network: the endpoint is not a known push service.
        var never = new Handler(() => new HttpResponseMessage(HttpStatusCode.Created));
        Assert.Equal(PushResult.Rejected, await Send(With(never), Device("https://evil.example.test/push")));
        Assert.Equal(0, never.Calls);
    }
}
