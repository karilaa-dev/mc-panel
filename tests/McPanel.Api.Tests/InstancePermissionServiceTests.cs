using McPanel.Api.Configuration;
using McPanel.Api.Data;
using McPanel.Api.Services;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Tests;

public sealed class InstancePermissionServiceTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "mcpanel-permission-tests-" + Guid.NewGuid().ToString("N"));

    [Fact]
    public async Task Mutation_normalization_only_changes_the_mutated_path_and_its_ancestors()
    {
        if (OperatingSystem.IsWindows()) return;
        var (service, paths, serverId) = await CreateAsync(ServerKind.Paper);
        var instance = paths.Instance(serverId);
        var changedDirectory = Path.Combine(instance, "plugins", "Changed");
        var changed = Path.Combine(changedDirectory, "config.yml");
        var untouched = Path.Combine(instance, "world", "region.mca");
        Directory.CreateDirectory(changedDirectory);
        Directory.CreateDirectory(Path.GetDirectoryName(untouched)!);
        await File.WriteAllTextAsync(changed, "changed");
        await File.WriteAllTextAsync(untouched, "untouched");
        File.SetUnixFileMode(instance, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        File.SetUnixFileMode(changedDirectory, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        File.SetUnixFileMode(changed, UnixFileMode.UserRead | UnixFileMode.UserWrite);
        File.SetUnixFileMode(untouched, UnixFileMode.UserRead | UnixFileMode.UserWrite);

        await service.NormalizeMutationAsync(serverId, changed, CancellationToken.None);

        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute |
                     UnixFileMode.GroupRead | UnixFileMode.GroupWrite | UnixFileMode.GroupExecute | UnixFileMode.SetGroup,
            File.GetUnixFileMode(instance));
        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute |
                     UnixFileMode.GroupRead | UnixFileMode.GroupWrite | UnixFileMode.GroupExecute | UnixFileMode.SetGroup,
            File.GetUnixFileMode(changedDirectory));
        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.GroupRead | UnixFileMode.GroupWrite,
            File.GetUnixFileMode(changed));
        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(untouched));
    }

    [Fact]
    public async Task Mutation_normalization_keeps_gate_paths_private()
    {
        if (OperatingSystem.IsWindows()) return;
        var (service, paths, serverId) = await CreateAsync(ServerKind.Gate);
        var instance = paths.Instance(serverId);
        var file = Path.Combine(instance, "config.yml");
        await File.WriteAllTextAsync(file, "secret");
        File.SetUnixFileMode(instance, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute |
            UnixFileMode.GroupRead | UnixFileMode.GroupWrite | UnixFileMode.GroupExecute | UnixFileMode.SetGroup);
        File.SetUnixFileMode(file, UnixFileMode.UserRead | UnixFileMode.UserWrite |
            UnixFileMode.GroupRead | UnixFileMode.GroupWrite);

        await service.NormalizeMutationAsync(serverId, file, CancellationToken.None);

        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute,
            File.GetUnixFileMode(instance));
        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(file));
    }

    [Fact]
    public async Task Missing_instance_mutation_does_not_change_the_instances_parent()
    {
        if (OperatingSystem.IsWindows()) return;
        var (service, paths, serverId) = await CreateAsync(ServerKind.Paper);
        var instance = paths.Instance(serverId);
        Directory.Delete(instance);
        var expected = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute |
                       UnixFileMode.GroupRead | UnixFileMode.GroupExecute | UnixFileMode.SetGroup;
        File.SetUnixFileMode(paths.Instances, expected);

        await service.NormalizeMutationAsync(serverId, instance, CancellationToken.None);

        Assert.Equal(expected, File.GetUnixFileMode(paths.Instances));
    }

    private async Task<(InstancePermissionService Service, PanelPaths Paths, Guid ServerId)> CreateAsync(ServerKind kind)
    {
        var (_, paths) = TestSupport.CreatePaths(_root);
        var (factory, _, serverId) = await TestSupport.CreateServerDatabasesAsync(
            paths, kind, kind == ServerKind.Gate ? "latest" : "1.21.8", "Permission test", sharedCache: false);
        return (new InstancePermissionService(paths, factory), paths, serverId);
    }

    public void Dispose() { try { TestSupport.CleanupDirectory(_root); } catch { } }
}
