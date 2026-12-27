using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using McPanel.Api.Services;
using Microsoft.Extensions.Logging.Abstractions;

namespace McPanel.Api.Tests;

public class UpdateActivationTests
{
    [Fact]
    public void Update_review_tracks_the_selected_release_and_actual_launcher_but_ignores_live_state()
    {
        var server = new ServerEntity
        {
            Id = Guid.NewGuid(),
            Kind = ServerKind.Paper,
            Version = "1.21.7",
            Name = "Lobby",
            LaunchTarget = "bin/server.jar",
            JavaRuntimeId = "java21"
        };
        var artifact = new DownloadArtifact(new Uri("https://example.invalid/distribution.jar"), "sha256", "fixture", 50, "paper.jar");
        var plan = new InstallPlan(server.Kind, server.Version, 21, artifact, Build: "100");
        var reviewed = ServerSoftwareService.Revision(server, plan);
        server.State = ServerState.Updating;
        server.UpdatedAt = DateTimeOffset.UtcNow;
        ServerSoftwareService.CheckReview(server, reviewed, plan);
        ServerSoftwareService.CheckReview(server, null, plan); // A schedule has no interactive preview.

        var changed = Assert.Throws<PanelException>(() =>
            ServerSoftwareService.CheckReview(server, reviewed, plan with { Build = "101" }));
        Assert.Equal("SOFTWARE_CHANGED", changed.Code);
        Assert.Throws<PanelException>(() =>
            ServerSoftwareService.CheckReview(server, reviewed, plan with { Artifact = artifact with { Hash = "changed" } }));
        server.LaunchTarget = "custom.jar";
        Assert.Throws<PanelException>(() => ServerSoftwareService.CheckReview(server, reviewed, plan));
    }

    [Theory]
    [InlineData("server.jar")]
    [InlineData("paper.jar")]
    [InlineData("bin/paper.jar")]
    public void Update_replaces_the_actual_launch_target_and_can_roll_back(string target)
    {
        var root = Path.Combine(Path.GetTempPath(), "mc-update-" + Guid.NewGuid().ToString("N"));
        try
        {
            var (_, paths) = TestSupport.CreatePaths(root);
            var server = new ServerEntity { Id = Guid.NewGuid(), Name = "Paper", Version = "1.21", JavaRuntimeId = "java", Kind = ServerKind.Paper, LaunchTarget = target };
            var stage = Path.Combine(paths.Staging, "incoming");
            var dest = ProcessSupervisor.ResolveLaunchTarget(paths.Instance(server.Id), target);
            Directory.CreateDirectory(stage);
            Directory.CreateDirectory(Path.GetDirectoryName(dest)!);
            File.WriteAllText(dest, "old");
            File.WriteAllText(Path.Combine(stage, "server.jar"), "new");
            var update = ServerInstallerService.StageLaunchTarget(stage, target, new(LaunchMode.Jar, "server.jar", "678", null, null, 21, false));
            Assert.Equal(target, update.LaunchTarget);
            var transactions = new SoftwareActivationService(paths, NullLogger<SoftwareActivationService>.Instance);
            var activation = transactions.Begin(server.Id, stage, Path.Combine(paths.Staging, $"software-rollback-{server.Id:N}-{Guid.NewGuid():N}"),
                SoftwareActivationService.SoftwareMetadataSnapshot.Capture(server));
            activation.Activate();
            Assert.Equal("new", File.ReadAllText(dest));
            Assert.Contains(dest, activation.ActivatedPaths);
            activation.PrepareRollback();
            activation.Rollback();
            Assert.Equal("old", File.ReadAllText(dest));
        }
        finally { if (Directory.Exists(root)) Directory.Delete(root, true); }
    }
}
