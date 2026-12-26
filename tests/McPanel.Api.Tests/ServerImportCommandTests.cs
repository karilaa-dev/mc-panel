using System.IO.Compression;
using System.Text.Json;
using McPanel.Api.Data;
using McPanel.Api.Services;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Tests;

[Collection(ApiIntegrationCollection.Name)]
public sealed class ServerImportCommandTests : IAsyncLifetime
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "mcpanel-import-command-" + Guid.NewGuid().ToString("N"));
    private TextWriter _originalOut = null!;
    private TextWriter _originalError = null!;

    public Task InitializeAsync()
    {
        Directory.CreateDirectory(_root);
        Environment.SetEnvironmentVariable("MCPANEL_DATA_DIR", Path.Combine(_root, "data"));
        Environment.SetEnvironmentVariable("MCPANEL_CONFIG_DIR", Path.Combine(_root, "config"));
        Environment.SetEnvironmentVariable("MCPANEL_IMPORT_READY_FILE", null);
        Environment.SetEnvironmentVariable("MCPANEL_IMPORT_CONTINUE_FILE", null);
        _originalOut = Console.Out;
        _originalError = Console.Error;
        return Task.CompletedTask;
    }

    public Task DisposeAsync()
    {
        Console.SetOut(_originalOut);
        Console.SetError(_originalError);
        Environment.SetEnvironmentVariable("MCPANEL_DATA_DIR", null);
        Environment.SetEnvironmentVariable("MCPANEL_CONFIG_DIR", null);
        Environment.SetEnvironmentVariable("MCPANEL_IMPORT_READY_FILE", null);
        Environment.SetEnvironmentVariable("MCPANEL_IMPORT_CONTINUE_FILE", null);
        if (Directory.Exists(_root)) Directory.Delete(_root, true);
        return Task.CompletedTask;
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    [InlineData(true, true)]
    public async Task Staging_reports_status_before_copying_and_keeps_json_mode_quiet(bool json, bool archiveSource)
    {
        var source = CreateSource();
        if (archiveSource)
        {
            var archive = Path.Combine(_root, "server.zip");
            ZipFile.CreateFromDirectory(source, archive);
            source = archive;
        }
        var destination = Path.Combine(_root, "staging");
        var output = new StringWriter();
        var progress = new StageProgressWriter(destination);
        Console.SetOut(output);
        Console.SetError(progress);
        string[] args = json
            ? ["--mcpanel-import-stage", source, destination, "--json"]
            : ["--mcpanel-import-stage", source, destination];

        Assert.Equal(0, await ServerImportCommand.RunStageAsync(args));
        Assert.True(File.Exists(Path.Combine(destination, "server.jar")));
        Assert.Empty(output.ToString());
        if (json) Assert.Empty(progress.ToString());
        else Assert.True(progress.ReportedBeforeCopy, "No status was shown before staging the server files.");
    }

    private sealed class StageProgressWriter(string destination) : StringWriter
    {
        public bool ReportedBeforeCopy { get; private set; }

        public override void WriteLine(string? value)
        {
            if (!Directory.Exists(destination) && !string.IsNullOrWhiteSpace(value))
                ReportedBeforeCopy = true;
            base.WriteLine(value);
        }
    }

    [Fact]
    public async Task Json_dry_run_returns_resolved_settings_without_registering_a_server()
    {
        var source = CreateSource();
        var output = new StringWriter();
        Console.SetOut(output);

        var exitCode = await ServerImportCommand.RunImportAsync([
            "--mcpanel-import-server", source,
            "--name", "Dry run world",
            "--kind", "vanilla",
            "--version", "1.20.4",
            "--launch-target", "server.jar",
            "--java-runtime", TestSupport.JavaExecutable,
            "--memory-mb", "2048",
            "--accept-eula",
            "--dry-run",
            "--json"
        ]);

        Assert.Equal(0, exitCode);
        using var document = JsonDocument.Parse(output.ToString());
        Assert.True(document.RootElement.GetProperty("ok").GetBoolean());
        Assert.True(document.RootElement.GetProperty("dryRun").GetBoolean());
        Assert.Equal(25578, document.RootElement.GetProperty("resolved").GetProperty("port").GetInt32());
        Assert.True(Directory.Exists(source));

        var database = Path.Combine(_root, "data", "state.db");
        var options = new DbContextOptionsBuilder<StateDbContext>().UseSqlite($"Data Source={database}").Options;
        await using var db = new StateDbContext(options);
        Assert.Empty(await db.Servers.AsNoTracking().ToListAsync());
        Assert.Empty(await db.JavaRuntimes.AsNoTracking().ToListAsync());
    }

    [Fact]
    public async Task Json_non_interactive_failure_uses_the_usage_exit_code()
    {
        var source = CreateSource();
        var output = new StringWriter();
        Console.SetOut(output);

        var exitCode = await ServerImportCommand.RunImportAsync([
            "--mcpanel-import-server", source,
            "--name", "Missing settings",
            "--json"
        ]);

        Assert.Equal((int)ServerImportFailureKind.Usage, exitCode);
        using var document = JsonDocument.Parse(output.ToString());
        Assert.False(document.RootElement.GetProperty("ok").GetBoolean());
        Assert.Equal("IMPORT_OPTION_REQUIRED", document.RootElement.GetProperty("code").GetString());
    }

    [Fact]
    public async Task Numeric_undefined_server_kind_is_rejected()
    {
        var source = CreateSource();
        var output = new StringWriter();
        Console.SetOut(output);

        var exitCode = await ServerImportCommand.RunImportAsync([
            "--mcpanel-import-server", source,
            "--kind", "99",
            "--json"
        ]);

        Assert.Equal((int)ServerImportFailureKind.Usage, exitCode);
        using var document = JsonDocument.Parse(output.ToString());
        Assert.False(document.RootElement.GetProperty("ok").GetBoolean());
        Assert.Equal("IMPORT_KIND_INVALID", document.RootElement.GetProperty("code").GetString());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Coordinated_import_waits_for_the_privileged_commit_window(bool json)
    {
        var source = CreateSource();
        var ready = Path.Combine(_root, "import-ready");
        var proceed = Path.Combine(_root, "import-continue");
        Environment.SetEnvironmentVariable("MCPANEL_IMPORT_READY_FILE", ready);
        Environment.SetEnvironmentVariable("MCPANEL_IMPORT_CONTINUE_FILE", proceed);
        var output = new StringWriter();
        Console.SetOut(output);

        var progress = new StringWriter();
        Console.SetError(progress);
        var import = ServerImportCommand.RunImportAsync([
            "--mcpanel-import-server", source,
            "--name", "Coordinated world",
            "--non-interactive",
            "--kind", "vanilla",
            "--version", "1.20.4",
            "--launch-target", "server.jar",
            "--java-runtime", TestSupport.JavaExecutable,
            "--memory-mb", "2048",
            "--accept-eula",
            ..(json ? new[] { "--json" } : Array.Empty<string>())
        ]);
        await WaitForFileAsync(ready);

        var database = Path.Combine(_root, "data", "state.db");
        var options = new DbContextOptionsBuilder<StateDbContext>().UseSqlite($"Data Source={database}").Options;
        await using (var beforeCommit = new StateDbContext(options))
            Assert.Empty(await beforeCommit.Servers.AsNoTracking().ToListAsync());

        string? waitingStatus = null;
        if (!json)
        {
            // Hold the real commit handoff open long enough to observe a heartbeat.
            await Task.Delay(TimeSpan.FromSeconds(6));
            waitingStatus = progress.ToString();
        }
        await File.WriteAllTextAsync(proceed, "continue");
        Assert.Equal(0, await import);
        if (json)
        {
            Assert.Empty(progress.ToString());
            using var result = JsonDocument.Parse(output.ToString());
            Assert.True(result.RootElement.GetProperty("ok").GetBoolean());
        }
        else
        {
            Assert.Contains("Preparing to register the server...", waitingStatus);
            Assert.Contains("s elapsed.", waitingStatus);
            Assert.Contains("Inspecting server files", progress.ToString());
            Assert.Contains("Discovering Java runtimes", progress.ToString());
            Assert.Contains("Validating server settings", progress.ToString());
            Assert.Contains("Imported Coordinated world", output.ToString());
        }
        await using var afterCommit = new StateDbContext(options);
        Assert.Single(await afterCommit.Servers.AsNoTracking().ToListAsync());
    }

    private static async Task WaitForFileAsync(string path)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (!File.Exists(path)) await Task.Delay(25, timeout.Token);
    }

    private string CreateSource()
    {
        var source = Path.Combine(_root, "staged-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(source);
        File.WriteAllText(Path.Combine(source, "server.properties"), "server-port=25578\n");
        using var archive = ZipFile.Open(Path.Combine(source, "server.jar"), ZipArchiveMode.Create);
        var manifest = archive.CreateEntry("META-INF/MANIFEST.MF");
        using var writer = new StreamWriter(manifest.Open());
        writer.Write("Manifest-Version: 1.0\r\nMain-Class: example.Main\r\n");
        return source;
    }
}
