using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using McPanel.Api.Services;
using Microsoft.Extensions.Logging.Abstractions;

namespace McPanel.Api.Tests;

public class JavaRegistrationTests
{
    [Fact]
    public async Task Manual_registrations_are_only_removable_when_unused()
    {
        var root = Path.Combine(Path.GetTempPath(), "mc-java-" + Guid.NewGuid().ToString("N"));
        try
        {
            var (_, paths) = TestSupport.CreatePaths(root);
            paths.EnsureCreated();
            var factory = TestDbFactory<StateDbContext>.State(paths.StateDatabase);
            await using var db = factory.CreateDbContext();
            await db.Database.EnsureCreatedAsync();
            var java = new JavaDiscoveryService(factory, NullLogger<JavaDiscoveryService>.Instance);
            db.JavaRuntimes.Add(new() { Id = "manual", Path = Path.Combine(root, "missing"), Version = "21", Vendor = "OpenJDK", Architecture = "x64", IsCustom = true, Major = 21 });
            var user = new ServerEntity { Id = Guid.NewGuid(), JavaRuntimeId = "manual", Name = "Survival", Version = "1.21", Port = 25565 };
            db.Servers.Add(user);
            await db.SaveChangesAsync();
            var runtime = Assert.Single(await java.GetAsync(default));
            Assert.False(runtime.Available);
            Assert.Equal(user.Id, Assert.Single(runtime.ServerIds!));
            var conflict = await Assert.ThrowsAsync<PanelException>(() => java.RemoveManualAsync("manual", default));
            Assert.Equal("JAVA_IN_USE", conflict.Code);
            db.Servers.Remove(user);
            await db.SaveChangesAsync();
            await java.RemoveManualAsync("manual", default);
            Assert.Empty(await java.GetAsync(default));
        }
        finally { if (Directory.Exists(root)) Directory.Delete(root, true); }
    }
}
