using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using McPanel.Api.Data;
using McPanel.Api.Services;
using Microsoft.Extensions.DependencyInjection;

namespace McPanel.Api.Tests;

public sealed partial class ApiValidationRegressionTests
{
    [Fact]
    public async Task Missing_process_readings_do_not_claim_a_known_zero()
    {
        await SetServerStateAsync(ServerState.Running);
        var detail = await _client!.GetFromJsonAsync<JsonElement>($"/api/v1/servers/{_serverId}");
        Assert.False(detail.GetProperty("runtimeMetricsKnown").GetBoolean());
        Assert.True(detail.GetProperty("playerCountKnown").GetBoolean());
        Assert.Equal(0, detail.GetProperty("playerCount").GetInt32());
        Assert.True(detail.GetProperty("playerSampleTime").TryGetDateTimeOffset(out _));
        Assert.False(detail.GetProperty("maxPlayersKnown").GetBoolean());
    }

    [Fact]
    public async Task Summary_stream_receives_one_sample_and_no_console_output()
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var token = deadline.Token;
        using var status = await _client!.GetAsync("/api/v1/auth/status", token);
        var cookie = status.RequestMessage!.Headers.GetValues("Cookie").Single();
        var sockets = _factory!.Server.CreateWebSocketClient();
        sockets.ConfigureRequest = request => request.Headers["Cookie"] = cookie;
        using var summary = await sockets.ConnectAsync(new Uri("ws://localhost/hubs/panel?stream=summary"), token);
        using var console = await sockets.ConnectAsync(new Uri("ws://localhost/hubs/panel"), token);
        await HandshakeAsync(summary);
        await HandshakeAsync(console);

        var service = _factory.Services.GetRequiredService<ConsoleService>();
        await service.AppendAsync(_serverId, "system", "console-only example", token);
        var ordinary = await ReceiveUntilAsync(summary, "MetricsSampled");
        var full = await ReceiveUntilAsync(console, "ConsoleBatch");

        Assert.DoesNotContain(ordinary, e => Target(e) is "ConsoleBatch" or "MetricsUpdated");
        Assert.DoesNotContain(full, e => Target(e) == "MetricsSampled");
        Assert.Contains("console-only example", full.Last().GetRawText());
        var frame = ordinary.Last().GetProperty("arguments")[0];
        Assert.Single(frame.GetProperty("host").GetProperty("samples").EnumerateArray());
        var server = Assert.Single(frame.GetProperty("servers").EnumerateArray());
        Assert.Equal(_serverId, server.GetProperty("id").GetGuid());
        Assert.False(server.TryGetProperty("samples", out _));
        Assert.False(server.TryGetProperty("name", out _));

        static string? Target(JsonElement frame) =>
            frame.TryGetProperty("target", out var target) ? target.GetString() : null;

        async Task HandshakeAsync(WebSocket socket)
        {
            await socket.SendAsync(Encoding.UTF8.GetBytes("{\"protocol\":\"json\",\"version\":1}\u001e"),
                WebSocketMessageType.Text, true, token);
            // Wait for a hub method to complete so OnConnectedAsync has joined the groups.
            var subscribe = JsonSerializer.Serialize(new
            {
                type = 1,
                invocationId = "1",
                target = "SubscribeServer",
                arguments = new[] { _serverId }
            });
            await socket.SendAsync(Encoding.UTF8.GetBytes(subscribe + "\u001e"), WebSocketMessageType.Text, true, token);
            var response = await ReceiveUntilAsync(socket, null);
            Assert.False(response.Last().TryGetProperty("error", out _));
        }

        async Task<List<JsonElement>> ReceiveUntilAsync(WebSocket socket, string? target)
        {
            var frames = new List<JsonElement>();
            var buffer = new byte[4096];
            while (true)
            {
                using var message = new MemoryStream();
                WebSocketReceiveResult received;
                do
                {
                    received = await socket.ReceiveAsync(new ArraySegment<byte>(buffer), token);
                    Assert.Equal(WebSocketMessageType.Text, received.MessageType);
                    message.Write(buffer, 0, received.Count);
                } while (!received.EndOfMessage);

                foreach (var text in Encoding.UTF8.GetString(message.ToArray()).Split('\u001e', StringSplitOptions.RemoveEmptyEntries))
                {
                    var current = JsonSerializer.Deserialize<JsonElement>(text);
                    frames.Add(current);
                    if (target is null ? current.TryGetProperty("invocationId", out _) : Target(current) == target)
                        return frames;
                }
            }
        }
    }
}
