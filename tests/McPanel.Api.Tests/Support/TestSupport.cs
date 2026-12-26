using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using McPanel.Api.Configuration;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Hubs;
using McPanel.Api.Infrastructure;
using McPanel.Api.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.SignalR;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace McPanel.Api.Tests;

internal sealed class TestDbFactory<T>(DbContextOptions<T> options, Func<DbContextOptions<T>, T> create)
    : IDbContextFactory<T> where T : DbContext
{
    public DbContextOptions<T> Options { get; } = options;
    public T CreateDbContext() => create(Options);
    public Task<T> CreateDbContextAsync(CancellationToken cancellationToken = default) => Task.FromResult(CreateDbContext());

    public static TestDbFactory<StateDbContext> State(string path, bool sharedCache = false) =>
        new(SqliteOptions<StateDbContext>(path, sharedCache), static o => new StateDbContext(o));

    public static TestDbFactory<ConsoleDbContext> Console(string path, bool sharedCache = false) =>
        new(SqliteOptions<ConsoleDbContext>(path, sharedCache), static o => new ConsoleDbContext(o));

    public static DbContextOptions<TDb> SqliteOptions<TDb>(string path, bool sharedCache = false) where TDb : DbContext =>
        new DbContextOptionsBuilder<TDb>()
            .UseSqlite($"Data Source={path}{(sharedCache ? ";Cache=Shared" : "")}")
            .Options;
}

internal sealed class StubHttpClientFactory(HttpMessageHandler handler) : IHttpClientFactory
{
    public HttpClient CreateClient(string name) => new(handler, disposeHandler: false);
}

internal sealed class DelegateHttpHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> send)
    : HttpMessageHandler
{
    public DelegateHttpHandler(Func<HttpRequestMessage, HttpResponseMessage> send)
        : this((request, _) => Task.FromResult(send(request))) { }

    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
        send(request, cancellationToken);
}

internal sealed class FixedProcessStatus(bool running = false) : IServerProcessStatus
{
    public bool IsRunning(Guid id) => running;
}

internal sealed class TestApplicationLifetime : IHostApplicationLifetime
{
    private readonly CancellationTokenSource _stopping = new();
    public CancellationToken ApplicationStarted => CancellationToken.None;
    public CancellationToken ApplicationStopping => _stopping.Token;
    public CancellationToken ApplicationStopped => CancellationToken.None;
    public void StopApplication() => _stopping.Cancel();

    public async Task WaitForStoppingAsync()
    {
        var stopping = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var registration = ApplicationStopping.Register(stopping.SetResult);
        await stopping.Task.WaitAsync(TimeSpan.FromSeconds(5));
    }
}

internal sealed class ManualClock(DateTimeOffset? initial = null) : TimeProvider
{
    public DateTimeOffset Now { get; set; } = initial ?? DateTimeOffset.FromUnixTimeMilliseconds(
        DateTimeOffset.Parse("2026-11-29T08:00:00Z").ToUnixTimeMilliseconds());
    public override DateTimeOffset GetUtcNow() => Now;
}

internal static class TestArchives
{
    public static void WriteTextZip(string path, params (string Path, string Content)[] entries)
    {
        if (Path.GetDirectoryName(path) is { Length: > 0 } dir) Directory.CreateDirectory(dir);
        using var archive = ZipFile.Open(path, ZipArchiveMode.Create);
        foreach (var item in entries)
        {
            using var writer = new StreamWriter(archive.CreateEntry(item.Path).Open());
            writer.Write(item.Content);
        }
    }

    public static void WriteBinaryZip(string path, params (string Path, byte[] Content)[] entries)
    {
        if (Path.GetDirectoryName(path) is { Length: > 0 } dir) Directory.CreateDirectory(dir);
        using var archive = ZipFile.Open(path, ZipArchiveMode.Create);
        foreach (var item in entries)
        {
            using var stream = archive.CreateEntry(item.Path).Open();
            stream.Write(item.Content);
        }
    }

    public static byte[] CreateTextZipBytes(params (string Path, string Content)[] entries)
    {
        using var buffer = new MemoryStream();
        using (var archive = new ZipArchive(buffer, ZipArchiveMode.Create, leaveOpen: true))
            foreach (var item in entries)
            {
                using var writer = new StreamWriter(archive.CreateEntry(item.Path).Open());
                writer.Write(item.Content);
            }
        return buffer.ToArray();
    }

    public static byte[] CreateExecutableJarBytes(
        string manifestText = "Manifest-Version: 1.0\r\nMain-Class: example.Main\r\n",
        string manifestPath = "META-INF/MANIFEST.MF") =>
        CreateTextZipBytes((manifestPath, manifestText));

    public static FormFile CreateFormFile(string fileName, params (string Path, string Content)[] entries)
    {
        var buffer = new MemoryStream(CreateTextZipBytes(entries));
        return new FormFile(buffer, 0, buffer.Length, "file", fileName);
    }

    public static string Sha512Hex(byte[] bytes) => Convert.ToHexString(SHA512.HashData(bytes)).ToLowerInvariant();
    public static string Sha512Hex(string text) => Sha512Hex(Encoding.UTF8.GetBytes(text));
}

internal static class TestSupport
{
    // Import tests need a real executable, including on developer hosts with a user-managed JDK.
    public static string JavaExecutable => Environment.GetEnvironmentVariable("JAVA_HOME") is {Length: > 0} home
        ? Path.Combine(home,"bin",OperatingSystem.IsWindows()?"java.exe":"java") : "/usr/bin/java";
    public static (PanelOptions Options, PanelPaths Paths) CreatePaths(string root, Action<PanelOptions>? configure = null)
    {
        var options = new PanelOptions
        {
            DataDirectory = Path.Combine(root, "data"),
            ConfigDirectory = Path.Combine(root, "config")
        };
        configure?.Invoke(options);
        var paths = new PanelPaths(options);
        paths.EnsureCreated();
        return (options, paths);
    }

    public static async Task<(TestDbFactory<StateDbContext> State, TestDbFactory<ConsoleDbContext> Console, Guid ServerId)>
        CreateServerDatabasesAsync(PanelPaths paths, ServerKind kind, string version = "1.21.1", string name = "Test",
            ServerState serverState = ServerState.Stopped, string javaRuntimeId = "java", bool sharedCache = true,
            Action<ServerEntity>? configure = null)
    {
        var state = TestDbFactory<StateDbContext>.State(paths.StateDatabase, sharedCache);
        var console = TestDbFactory<ConsoleDbContext>.Console(paths.ConsoleDatabase, sharedCache);
        var serverId = Guid.NewGuid();
        await using (var db = await state.CreateDbContextAsync())
        {
            await db.Database.EnsureCreatedAsync();
            var entity = new ServerEntity
            {
                Id = serverId, Name = name, Kind = kind, Version = version, JavaRuntimeId = javaRuntimeId,
                EulaAcceptedAt = DateTimeOffset.UtcNow, State = serverState
            };
            configure?.Invoke(entity);
            db.Servers.Add(entity);
            await db.SaveChangesAsync();
        }
        await using (var db = await console.CreateDbContextAsync()) await db.Database.EnsureCreatedAsync();
        Directory.CreateDirectory(paths.Instance(serverId));
        return (state, console, serverId);
    }

    public static (ServiceProvider Provider, OperationQueue Queue, ConsoleService Console) CreateQueueAndConsole(
        IDbContextFactory<StateDbContext> state, IDbContextFactory<ConsoleDbContext> consoleDb, PanelOptions options,
        IHostApplicationLifetime? lifetime = null)
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSignalR();
        var provider = services.BuildServiceProvider();
        var hub = provider.GetRequiredService<IHubContext<PanelHub>>();
        var queue = new OperationQueue(provider, state, hub, new SessionAudience(),
            lifetime ?? new TestApplicationLifetime(), NullLogger<OperationQueue>.Instance);
        var console = new ConsoleService(consoleDb, state, hub, new SessionAudience(),
            Options.Create(options), NullLogger<ConsoleService>.Instance);
        return (provider, queue, console);
    }

    public static async Task<JobDto> WaitForJobAsync(OperationQueue queue, Guid jobId, int timeoutSeconds = 15)
    {
        var deadline = DateTimeOffset.UtcNow.AddSeconds(timeoutSeconds);
        while (DateTimeOffset.UtcNow < deadline)
        {
            var job = await queue.GetAsync(jobId, CancellationToken.None);
            if (job is not null && OperationQueue.IsTerminal(job.State)) return job;
            await Task.Delay(25);
        }
        throw new TimeoutException($"Job {jobId} did not finish.");
    }

    public static async Task WaitUntilAsync(Func<bool> condition, int timeoutSeconds = 15, int delayMs = 25)
    {
        var deadline = DateTimeOffset.UtcNow.AddSeconds(timeoutSeconds);
        while (!condition())
        {
            if (DateTimeOffset.UtcNow > deadline) throw new TimeoutException("The condition was not met.");
            await Task.Delay(delayMs);
        }
    }

    public static void CleanupDirectory(string root, bool clearPools = true)
    {
        if (clearPools) SqliteConnection.ClearAllPools();
        if (Directory.Exists(root)) Directory.Delete(root, true);
    }
}
