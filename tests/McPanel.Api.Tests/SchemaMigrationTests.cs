using McPanel.Api.Data;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Tests;

public sealed class SchemaMigrationTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "mcpanel-migration-" + Guid.NewGuid().ToString("N"));
    private string FileName => Path.Combine(_root, "state.db");
    public SchemaMigrationTests() => Directory.CreateDirectory(_root);

    [Fact]
    public async Task Console_schema_compatibility_is_checked_without_touching_existing_logs()
    {
        var file = Path.Combine(_root, "console.db");
        await using (var db = new ConsoleDbContext(new DbContextOptionsBuilder<ConsoleDbContext>().UseSqlite($"Data Source={file};Pooling=False").Options))
        { await db.Database.EnsureCreatedAsync(); }
        await SchemaMigration.CheckConsoleAsync(file);
        await using (var connection = new SqliteConnection($"Data Source={file};Pooling=False"))
        { await connection.OpenAsync(); await ExecuteAsync(connection, "ALTER TABLE Lines ADD COLUMN Unexpected TEXT NOT NULL DEFAULT 'future';"); }
        var before = await File.ReadAllBytesAsync(file);
        await Assert.ThrowsAsync<InvalidDataException>(() => SchemaMigration.CheckConsoleAsync(file));
        Assert.Equal(before, await File.ReadAllBytesAsync(file));
    }

    [Fact]
    public async Task Installed_legacy_retired_fields_are_adopted_and_preserved()
    {
        await using var connection = new SqliteConnection($"Data Source={FileName};Pooling=False");
        await connection.OpenAsync(); await ExecuteAsync(connection, SchemaMigration.Script(1));
        await ExecuteAsync(connection, """
            ALTER TABLE Admins ADD COLUMN KeepServersRunningOnPanelStop INTEGER NOT NULL DEFAULT 1;
            CREATE TABLE ProxySettings (Id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, Mode TEXT NOT NULL,
              GlobalPublicHost TEXT NULL, PublicPort INTEGER NOT NULL, DefaultServerId TEXT NULL,
              ClassicForwardingMode TEXT NOT NULL, BackendSetupAcknowledgementHash TEXT NULL,
              ApiPort INTEGER NOT NULL, Revision TEXT NOT NULL, UpdatedAt INTEGER NOT NULL);
            INSERT INTO ProxySettings VALUES (1,'Lite',NULL,25565,NULL,'Velocity',NULL,25566,'preserved',1234);
            """);
        await SchemaMigration.MigrateAsync(FileName);
        Assert.Equal(SchemaMigration.CurrentVersion, await SchemaMigration.CheckAsync(FileName));
        await using var command = connection.CreateCommand(); command.CommandText = "SELECT Revision FROM ProxySettings;";
        Assert.Equal("preserved", await command.ExecuteScalarAsync());
    }

    [Fact]
    public async Task Populated_legacy_schema_is_adopted_without_losing_data_and_has_verified_backup()
    {
        await using (var connection = new SqliteConnection($"Data Source={FileName}"))
        {
            await connection.OpenAsync();
            await ExecuteAsync(connection, SchemaMigration.Script(1));
            await ExecuteAsync(connection, "INSERT INTO PanelSettings VALUES (1,1,NULL,'original',1234);");
        }
        Assert.Equal(1, await SchemaMigration.CheckAsync(FileName));
        await SchemaMigration.MigrateAsync(FileName);
        Assert.Equal(SchemaMigration.CurrentVersion, await SchemaMigration.CheckAsync(FileName));
        await using var db = new StateDbContext(new DbContextOptionsBuilder<StateDbContext>().UseSqlite($"Data Source={FileName}").Options);
        Assert.Equal("original", (await db.PanelSettings.SingleAsync()).Revision);
        Assert.Empty(await db.Incidents.ToListAsync());
        var backup = Assert.Single(Directory.GetFiles(Path.Combine(_root, "schema-backups"), "*.db"));
        Assert.Equal(1, await SchemaMigration.CheckAsync(backup));
        await SchemaMigration.MigrateAsync(FileName);
        Assert.Single(Directory.GetFiles(Path.Combine(_root, "schema-backups"), "*.db"));
    }

    [Fact]
    public async Task Unknown_or_newer_schema_is_rejected_without_changing_it()
    {
        await using (var connection = new SqliteConnection($"Data Source={FileName}"))
        {
            await connection.OpenAsync();
            await ExecuteAsync(connection, "CREATE TABLE Precious (Value TEXT); INSERT INTO Precious VALUES ('preserve');");
        }
        var before = await File.ReadAllBytesAsync(FileName);
        await Assert.ThrowsAsync<InvalidDataException>(() => SchemaMigration.MigrateAsync(FileName));
        Assert.Equal(before, await File.ReadAllBytesAsync(FileName));
    }

    [Fact]
    public async Task Gate_hostname_migration_preserves_existing_settings_and_a_version_two_backup()
    {
        var gateId = Guid.NewGuid();
        await using (var connection = new SqliteConnection($"Data Source={FileName};Pooling=False"))
        {
            await connection.OpenAsync();
            await ExecuteAsync(connection, SchemaMigration.Script(1));
            await ExecuteAsync(connection, SchemaMigration.Script(2));
            await ExecuteAsync(connection, $"""
                INSERT INTO GateSettings (ServerId, Mode, ClassicForwardingMode, ApiPort, Revision, ConfigurationDirty, UpdatedAt)
                VALUES ('{gateId.ToString().ToUpperInvariant()}', 'Lite', 'None', 18080, 'preserved', 0, 1234);
                """);
        }
        await SchemaMigration.MigrateAsync(FileName);
        await using var db = new StateDbContext(new DbContextOptionsBuilder<StateDbContext>().UseSqlite($"Data Source={FileName};Pooling=False").Options);
        var settings = await db.GateSettings.SingleAsync();
        Assert.Equal(gateId, settings.ServerId);
        Assert.Equal("preserved", settings.Revision);
        Assert.Null(settings.BackendHostnamesJson);
        Assert.False(settings.ConfigurationDirty);
        var backup = Assert.Single(Directory.GetFiles(Path.Combine(_root, "schema-backups"), "*.db"));
        Assert.Equal(2, await SchemaMigration.CheckAsync(backup));
    }

    [Fact]
    public async Task Extension_index_migration_adds_an_empty_index_and_keeps_a_version_three_backup()
    {
        var serverId = Guid.NewGuid();
        await using (var connection = new SqliteConnection($"Data Source={FileName};Pooling=False"))
        {
            await connection.OpenAsync();
            for (var version = 1; version <= 3; version++) await ExecuteAsync(connection, SchemaMigration.Script(version));
            await ExecuteAsync(connection, "CREATE TABLE __McPanelSchema (Version INTEGER NOT NULL PRIMARY KEY, AppliedAt TEXT NOT NULL); INSERT INTO __McPanelSchema VALUES (1,'x'),(2,'x'),(3,'x');");
        }
        Assert.Equal(3, await SchemaMigration.CheckAsync(FileName));
        await SchemaMigration.MigrateAsync(FileName);
        Assert.Equal(SchemaMigration.CurrentVersion, await SchemaMigration.CheckAsync(FileName));
        await using var db = new StateDbContext(new DbContextOptionsBuilder<StateDbContext>().UseSqlite($"Data Source={FileName};Pooling=False").Options);
        Assert.Empty(await db.ExtensionFiles.ToListAsync());
        db.ExtensionFiles.Add(new ExtensionFileEntity { ServerId = serverId, Folder = "mods", FileName = "a.jar", Sha512 = "abc" });
        await db.SaveChangesAsync();
        Assert.Equal("abc", (await db.ExtensionFiles.SingleAsync()).Sha512);
        var backup = Assert.Single(Directory.GetFiles(Path.Combine(_root, "schema-backups"), "*.db"));
        Assert.Equal(3, await SchemaMigration.CheckAsync(backup));
    }

    [Fact]
    public async Task Project_icon_migration_keeps_indexed_files_and_leaves_their_icons_to_be_looked_up()
    {
        var serverId = Guid.NewGuid();
        await using (var connection = new SqliteConnection($"Data Source={FileName};Pooling=False"))
        {
            await connection.OpenAsync();
            for (var version = 1; version <= 4; version++) await ExecuteAsync(connection, SchemaMigration.Script(version));
            await ExecuteAsync(connection, "CREATE TABLE __McPanelSchema (Version INTEGER NOT NULL PRIMARY KEY, AppliedAt TEXT NOT NULL); INSERT INTO __McPanelSchema VALUES (1,'x'),(2,'x'),(3,'x'),(4,'x');");
            await ExecuteAsync(connection, $"INSERT INTO ExtensionFiles (ServerId, Folder, FileName, Size, ModifiedAt, Sha512, IndexedAt, ProjectId) VALUES ('{serverId.ToString().ToUpperInvariant()}', 'mods', 'a.jar', 1, 0, 'abc', 0, 'sodium');");
        }
        Assert.Equal(4, await SchemaMigration.CheckAsync(FileName));
        await SchemaMigration.MigrateAsync(FileName);
        Assert.Equal(SchemaMigration.CurrentVersion, await SchemaMigration.CheckAsync(FileName));
        await using var db = new StateDbContext(new DbContextOptionsBuilder<StateDbContext>().UseSqlite($"Data Source={FileName};Pooling=False").Options);
        var row = await db.ExtensionFiles.SingleAsync();
        Assert.Equal("sodium", row.ProjectId);
        Assert.Null(row.ProjectIconUrl);
        Assert.Null(row.ProjectCheckedAt);
        var backup = Assert.Single(Directory.GetFiles(Path.Combine(_root, "schema-backups"), "*.db"));
        Assert.Equal(4, await SchemaMigration.CheckAsync(backup));
    }

    [Fact]
    public async Task Backup_exclusion_migration_keeps_servers_and_backups_complete()
    {
        var serverId = Guid.NewGuid();
        await using (var connection = new SqliteConnection($"Data Source={FileName};Pooling=False"))
        {
            await connection.OpenAsync();
            for (var version = 1; version <= 5; version++) await ExecuteAsync(connection, SchemaMigration.Script(version));
            await ExecuteAsync(connection, "CREATE TABLE __McPanelSchema (Version INTEGER NOT NULL PRIMARY KEY, AppliedAt TEXT NOT NULL); INSERT INTO __McPanelSchema VALUES (1,'x'),(2,'x'),(3,'x'),(4,'x'),(5,'x');");
            await ExecuteAsync(connection, $"INSERT INTO Backups (Id, ServerId, FileName, Size, CreatedAt, Reason, State) VALUES ('{Guid.NewGuid().ToString().ToUpperInvariant()}', '{serverId.ToString().ToUpperInvariant()}', 'a.zip', 1, 0, 'Manual', 'Completed');");
        }
        Assert.Equal(5, await SchemaMigration.CheckAsync(FileName));
        await SchemaMigration.MigrateAsync(FileName);
        Assert.Equal(SchemaMigration.CurrentVersion, await SchemaMigration.CheckAsync(FileName));
        await using var db = new StateDbContext(new DbContextOptionsBuilder<StateDbContext>().UseSqlite($"Data Source={FileName};Pooling=False").Options);
        // Backups taken before the migration are complete, so restoring them replaces every path.
        Assert.Null((await db.Backups.SingleAsync()).ExcludedPathsJson);
    }

    [Fact]
    public async Task Monitoring_upgrade_preserves_v6_data_and_a_readable_pre_upgrade_snapshot()
    {
        var id = Guid.NewGuid();
        var connectionString = $"Data Source={FileName};Pooling=False";
        await using (var connection = new SqliteConnection(connectionString))
        {
            await connection.OpenAsync();
            for (var version = 1; version <= 6; version++)
                await ExecuteAsync(connection, SchemaMigration.Script(version));
            await using var seed = connection.CreateCommand();
            seed.CommandText = """
                CREATE TABLE __McPanelSchema (Version INTEGER NOT NULL PRIMARY KEY, AppliedAt TEXT NOT NULL);
                INSERT INTO __McPanelSchema VALUES (1,'x'),(2,'x'),(3,'x'),(4,'x'),(5,'x'),(6,'x');
                INSERT INTO Servers (Id, Name, Kind, Version, LaunchMode, LaunchTarget, RequiredJavaMajor,
                    IsExperimental, State, Port, AddressRevision, MemoryMb, InitialMemoryMb, MemoryLimitMb,
                    JavaRuntimeId, JvmArguments, UseAikarFlags, StartOnBoot, CrashRecovery, EulaAcceptedAt,
                    RestartRequired, CrashAttempts, CreatedAt, UpdatedAt, BackupExclusionsJson)
                VALUES ($server, 'Meadow', 'Paper', '1.21.4', 'Jar', 'bin/paper.jar', 21, 0, 'Stopped', 25565,
                    'v6', 2048, 2048, 3072, $java, '', 0, 0, 0, 0, 0, 0, 0, 0, '["logs"]');
                INSERT INTO Incidents (Id, ServerId, Code, Message, OpenedAt, UpdatedAt, NotifiedAt)
                VALUES ($incident, $server, 'BACKUP_OVERDUE', 'No recent backup', 0, 0, 10);
                INSERT INTO Jobs (Id, Type, ServerId, State, Progress, CreatedAt, UpdatedAt, Message)
                VALUES ($job, 'Backup', $server, 'Completed', 100, 0, 0, 'Saved');
                """;
            seed.Parameters.AddWithValue("$server", id);
            seed.Parameters.AddWithValue("$java", Guid.NewGuid());
            seed.Parameters.AddWithValue("$incident", Guid.NewGuid());
            seed.Parameters.AddWithValue("$job", Guid.NewGuid());
            await seed.ExecuteNonQueryAsync();
        }

        Assert.Equal(6, await SchemaMigration.CheckAsync(FileName));
        await SchemaMigration.MigrateAsync(FileName);
        await SchemaMigration.MigrateAsync(FileName);
        Assert.Equal(SchemaMigration.CurrentVersion, await SchemaMigration.CheckAsync(FileName));
        await using var db = new StateDbContext(new DbContextOptionsBuilder<StateDbContext>().UseSqlite(connectionString).Options);
        var server = await db.Servers.SingleAsync();
        Assert.Equal(id, server.Id);
        Assert.Equal("bin/paper.jar", server.LaunchTarget);
        Assert.Equal("""["logs"]""", server.BackupExclusionsJson);
        Assert.Null(server.BackupTargetMinutes);
        Assert.Null(server.BackupGraceMinutes);
        var incident = await db.Incidents.SingleAsync();
        Assert.Equal(id, incident.ServerId);
        Assert.NotNull(incident.NotifiedAt);
        Assert.Null(incident.ResolvedAt);
        Assert.Equal(0, incident.NoticeFailures);
        Assert.Null(incident.NextNoticeAt);
        Assert.Null(incident.NoticeError);
        var job = await db.Jobs.SingleAsync();
        Assert.Equal(JobState.Completed, job.State);
        Assert.Equal("Saved", job.Message);
        Assert.Null(job.ErrorCode);
        Assert.Null(job.ReplacementsJson);
        Assert.Null(job.ResultBackupId);
        Assert.Empty(await db.ExtensionBatches.ToListAsync());

        var snapshot = Assert.Single(Directory.GetFiles(Path.Combine(_root, "schema-backups"), "*.db"));
        Assert.Equal(6, await SchemaMigration.CheckAsync(snapshot));
        await using var original = new SqliteConnection($"Data Source={snapshot};Mode=ReadOnly;Pooling=False");
        await original.OpenAsync();
        await using var command = original.CreateCommand();
        command.CommandText = "SELECT LaunchTarget FROM Servers WHERE Id = $id";
        command.Parameters.AddWithValue("$id", id);
        Assert.Equal("bin/paper.jar", await command.ExecuteScalarAsync());
    }

    [Fact]
    public async Task Fresh_schema_and_ef_created_current_schema_are_both_supported()
    {
        await SchemaMigration.MigrateAsync(FileName);
        Assert.Equal(SchemaMigration.CurrentVersion, await SchemaMigration.CheckAsync(FileName));
        var efFile = Path.Combine(_root, "ef.db");
        await using (var db = new StateDbContext(new DbContextOptionsBuilder<StateDbContext>().UseSqlite($"Data Source={efFile}").Options))
            await db.Database.EnsureCreatedAsync();
        await SchemaMigration.MigrateAsync(efFile);
        Assert.Equal(SchemaMigration.CurrentVersion, await SchemaMigration.CheckAsync(efFile));
    }

    private static async Task ExecuteAsync(SqliteConnection connection, string sql)
    {
        await using var command = connection.CreateCommand(); command.CommandText = sql;
        await command.ExecuteNonQueryAsync();
    }
    public void Dispose() { SqliteConnection.ClearAllPools(); Directory.Delete(_root, true); }
}
