using System.IO.Compression;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using McPanel.Api.Configuration;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;
using Tomlyn;
using Tomlyn.Model;

namespace McPanel.Api.Services;

public sealed record VelocityRouting(
    IReadOnlyList<KeyValuePair<string, string>> Servers, IReadOnlyList<string> Try,
    IReadOnlyList<KeyValuePair<string, IReadOnlyList<string>>> ForcedHosts);

/// <summary>
/// Targeted, comment-preserving edits to the subset of velocity.toml the panel manages:
/// root keys, the [servers] table (including its try list), and [forced-hosts].
/// Everything else in the file is kept byte for byte so operator edits survive.
/// </summary>
public static partial class VelocityToml
{
    public const string FileName = "velocity.toml";
    public const string DefaultSecretFile = "forwarding.secret";
    public static readonly string[] ForwardingModes = ["NONE", "LEGACY", "BUNGEEGUARD", "MODERN"];

    /// <summary>Reads the configuration template shipped inside the Velocity JAR.</summary>
    public static async Task<string> ReadBundledDefaultAsync(string jarPath, CancellationToken cancellationToken)
    {
        using var archive = ZipFile.OpenRead(jarPath);
        var entry = archive.GetEntry("default-velocity.toml")
            ?? throw new PanelException(502, "INSTALL_DOWNLOAD_REJECTED", "The Velocity JAR does not contain its default configuration.");
        if (entry.Length is <= 0 or > 1024 * 1024)
            throw new PanelException(502, "INSTALL_DOWNLOAD_REJECTED", "The Velocity default configuration has an unexpected size.");
        await using var stream = entry.Open();
        using var reader = new StreamReader(stream, new UTF8Encoding(false, true));
        return await reader.ReadToEndAsync(cancellationToken);
    }

    /// <summary>
    /// Velocity's defaults with the panel's listener port. The template's sample lobby,
    /// factions and minigames backends point at addresses that do not exist, so they are
    /// removed; an empty server list only produces a startup warning in Velocity.
    /// </summary>
    public static string PrepareInitial(string template, int port)
    {
        var original = Parse(template);
        var text = SetRootValue(template, "bind", Quote($"0.0.0.0:{port}"));
        text = WriteRouting(text, new VelocityRouting([], [], []));
        var routing = ReadRouting(text);
        if (routing.Servers.Count != 0 || routing.Try.Count != 0 || routing.ForcedHosts.Count != 0 || BindPort(text) != port) throw UnsafeLayout();
        VerifyUnmanagedUnchanged(original, Parse(text));
        return text;
    }

    public static TomlTable Parse(string text)
    {
        try { return TomlSerializer.Deserialize<TomlTable>(text) ?? new TomlTable(); }
        catch (TomlException) { throw Unsupported("velocity.toml is not valid TOML."); }
    }

    public static string? RootString(string text, string key) => Parse(text).TryGetValue(key, out var value) ? value as string : null;
    public static bool? RootBoolean(string text, string key) => Parse(text).TryGetValue(key, out var value) ? value as bool? : null;
    public static long? RootInteger(string text, string key) => Parse(text).TryGetValue(key, out var value) ? value as long? : null;

    public static int? BindPort(string text)
    {
        var bind = RootString(text, "bind");
        var colon = bind?.LastIndexOf(':') ?? -1;
        return colon >= 0 && int.TryParse(bind![(colon + 1)..], out var port) && port is >= 1 and <= 65535 ? port : null;
    }

    public static string SetBindPort(string text, int port)
    {
        var bind = RootString(text, "bind");
        var colon = bind?.LastIndexOf(':') ?? -1;
        var host = colon > 0 ? bind![..colon] : "0.0.0.0";
        return SetRootValue(text, "bind", Quote($"{host}:{port}"));
    }

    public static VelocityRouting ReadRouting(string text)
    {
        var model = Parse(text);
        var servers = new List<KeyValuePair<string, string>>();
        IReadOnlyList<string> attempt = [];
        if (model.TryGetValue("servers", out var serversValue))
        {
            if (serversValue is not TomlTable table) throw Unsupported("[servers] must be a table.");
            foreach (var (key, value) in table)
            {
                if (key.Equals("try", StringComparison.OrdinalIgnoreCase)) attempt = Names(value, "[servers] try");
                else if (value is string address) servers.Add(new(key, address));
                else throw Unsupported($"Server '{key}' in [servers] must be a quoted address.");
            }
        }
        var forced = new List<KeyValuePair<string, IReadOnlyList<string>>>();
        if (model.TryGetValue("forced-hosts", out var forcedValue))
        {
            if (forcedValue is not TomlTable table) throw Unsupported("[forced-hosts] must be a table.");
            foreach (var (key, value) in table) forced.Add(new(key, Names(value, $"Forced host '{key}'")));
        }
        return new VelocityRouting(servers, attempt, forced);
    }

    private static IReadOnlyList<string> Names(object? value, string label) =>
        value is TomlArray array && array.All(x => x is string)
            ? array.Cast<string>().ToList()
            : throw Unsupported($"{label} must be a list of server names.");

    public static string WriteRouting(string text, VelocityRouting routing)
    {
        var servers = new List<string>();
        foreach (var (name, address) in routing.Servers) servers.Add($"{Key(name)} = {Quote(address)}");
        servers.Add("");
        servers.Add("# In what order we should try servers when a player logs in or is kicked from a server.");
        servers.Add($"try = [{string.Join(", ", routing.Try.Select(Quote))}]");
        var forced = routing.ForcedHosts.Select(x => $"{Quote(x.Key)} = [{string.Join(", ", x.Value.Select(Quote))}]").ToList();
        text = ReplaceTable(text, "servers", servers);
        return ReplaceTable(text, "forced-hosts", forced);
    }

    /// <summary>
    /// Applies every managed edit to <paramref name="text"/> and proves the result: the managed values read back
    /// as requested and every other parsed TOML value is identical to the original. Nothing is written by this
    /// method, so a rejected layout leaves the file untouched.
    /// </summary>
    public static string ApplyManaged(string text, VelocityRouting routing, string mode, bool onlineMode, int port)
    {
        var original = Parse(text);
        _ = ReadRouting(text);
        var updated = WriteRouting(text, routing);
        updated = SetRootValue(updated, "player-info-forwarding-mode", Quote(mode));
        updated = SetRootValue(updated, "online-mode", onlineMode ? "true" : "false");
        updated = SetBindPort(updated, port);
        Verify(updated, routing, mode, onlineMode, port);
        VerifyUnmanagedUnchanged(original, Parse(updated));
        return updated;
    }

    /// <summary>Re-reads an edited file with a full TOML parser and rejects any edit that did not land as intended.</summary>
    public static void Verify(string text, VelocityRouting expected, string mode, bool onlineMode, int port)
    {
        var actual = ReadRouting(text);
        var matches = actual.Servers.SequenceEqual(expected.Servers) && actual.Try.SequenceEqual(expected.Try) &&
            actual.ForcedHosts.Count == expected.ForcedHosts.Count &&
            actual.ForcedHosts.Zip(expected.ForcedHosts).All(x => x.First.Key == x.Second.Key && x.First.Value.SequenceEqual(x.Second.Value)) &&
            string.Equals(RootString(text, "player-info-forwarding-mode"), mode, StringComparison.OrdinalIgnoreCase) &&
            RootBoolean(text, "online-mode") == onlineMode && BindPort(text) == port;
        if (!matches) throw UnsafeLayout();
    }

    // The panel owns these root keys and root tables; any other parsed difference means a line edit touched
    // content it does not own, so the whole edit is rejected.
    private static readonly string[] ManagedRootKeys = ["bind", "player-info-forwarding-mode", "online-mode", "servers", "forced-hosts"];

    internal static void VerifyUnmanagedUnchanged(TomlTable before, TomlTable after)
    {
        var keys = before.Keys.Concat(after.Keys).Distinct(StringComparer.Ordinal).Where(x => !ManagedRootKeys.Contains(x, StringComparer.Ordinal));
        foreach (var key in keys)
        {
            var present = before.TryGetValue(key, out var left);
            if (present != after.TryGetValue(key, out var right) || !ValueEquals(left, right)) throw UnsafeLayout();
        }
    }

    private static bool ValueEquals(object? left, object? right)
    {
        if (left is IDictionary<string, object?> leftTable)
        {
            if (right is not IDictionary<string, object?> rightTable || leftTable.Count != rightTable.Count) return false;
            foreach (var (key, value) in leftTable)
                if (!rightTable.TryGetValue(key, out var other) || !ValueEquals(value, other)) return false;
            return true;
        }
        if (left is System.Collections.IEnumerable leftList and not string)
        {
            if (right is not System.Collections.IEnumerable rightList || right is string) return false;
            var a = leftList.Cast<object?>().ToList();
            var b = rightList.Cast<object?>().ToList();
            return a.Count == b.Count && a.Zip(b).All(x => ValueEquals(x.First, x.Second));
        }
        return Equals(left, right);
    }

    private static PanelException UnsafeLayout() => Unsupported("velocity.toml uses a layout MC Panel cannot edit safely.");

    public static string SetRootValue(string text, string key, string tomlValue)
    {
        var lines = SplitLines(text);
        var layout = Scan(lines);
        var end = FirstHeader(lines, layout, 0);
        var replacement = $"{key} = {tomlValue}";
        for (var index = 0; index < end; index++)
            if (layout[index].TopLevel && AssignmentKey(lines[index]) == key)
            {
                if (layout[index].EndsOpen) throw Unsupported($"The root '{key}' value must stay on one line.");
                lines[index] = replacement;
                return JoinLines(lines, text);
            }
        var insertAt = 0;
        for (var index = 0; index < end; index++)
            if (layout[index].TopLevel && !layout[index].EndsOpen && AssignmentKey(lines[index]) == "config-version") { insertAt = index + 1; break; }
        lines.Insert(insertAt, replacement);
        return JoinLines(lines, text);
    }

    public static string Quote(string value)
    {
        var builder = new StringBuilder("\"");
        foreach (var character in value)
            builder.Append(character switch
            {
                '"' => "\\\"", '\\' => "\\\\", '\n' => "\\n", '\r' => "\\r", '\t' => "\\t",
                _ when char.IsControl(character) => $"\\u{(int)character:X4}",
                _ => character.ToString()
            });
        return builder.Append('"').ToString();
    }

    private static string Key(string name) => BareKeyRegex().IsMatch(name) ? name : Quote(name);

    private static string ReplaceTable(string text, string table, IReadOnlyList<string> entries)
    {
        var lines = SplitLines(text);
        var layout = Scan(lines);
        if (FindTable(lines, layout, table) is not { } range)
        {
            if (lines.Count > 0 && lines[^1].Length > 0) lines.Add("");
            lines.Add($"[{table}]");
            lines.AddRange(entries);
            return JoinLines(lines, text);
        }
        // Keep the explanatory comment block directly under the header and the comment block that introduces
        // the next table, then regenerate the entries between them.
        var keep = range.Start + 1;
        while (keep < range.End && IsComment(lines[keep])) keep++;
        var followed = range.End < lines.Count;
        var tail = range.End;
        if (followed)
            while (tail > keep && IsComment(lines[tail - 1])) tail--;
        lines.RemoveRange(keep, tail - keep);
        lines.InsertRange(keep, followed ? [.. entries, ""] : entries);
        return JoinLines(lines, text);
    }

    private static bool IsComment(string line) => line.TrimStart().StartsWith('#');

    private sealed record TableRange(int Start, int End);

    private static TableRange? FindTable(List<string> lines, LineLayout[] layout, string table)
    {
        for (var index = 0; index < lines.Count; index++)
            if (layout[index].Header && HeaderName(lines[index]) == table) return new TableRange(index, FirstHeader(lines, layout, index + 1));
        return null;
    }

    // Any top-level line that opens with '[' is a table or array-of-tables header.
    private static int FirstHeader(List<string> lines, LineLayout[] layout, int from)
    {
        for (var index = from; index < lines.Count; index++)
            if (layout[index].Header) return index;
        return lines.Count;
    }

    /// <param name="TopLevel">The line starts outside any multi-line string, array or inline table.</param>
    /// <param name="Header">A top-level line that is a [table] or [[array-of-tables]] header.</param>
    /// <param name="EndsOpen">A multi-line string, array or inline table is still open at the end of the line.</param>
    private readonly record struct LineLayout(bool TopLevel, bool Header, bool EndsOpen);

    private enum StringState { None, Basic, Literal, MultiBasic, MultiLiteral }

    /// <summary>
    /// Lexes the file just far enough to know which lines begin at the top level: quoted strings (including
    /// multi-line """ and ''' strings), comments, and bracket/brace nesting for multi-line values.
    /// </summary>
    private static LineLayout[] Scan(List<string> lines)
    {
        var layout = new LineLayout[lines.Count];
        var state = StringState.None;
        var depth = 0;
        for (var row = 0; row < lines.Count; row++)
        {
            var line = lines[row];
            var topLevel = state == StringState.None && depth == 0;
            var header = topLevel && line.TrimStart().StartsWith('[');
            if (header)
            {
                layout[row] = new LineLayout(true, true, false);
                continue;
            }
            for (var index = 0; index < line.Length; index++)
            {
                var character = line[index];
                switch (state)
                {
                    case StringState.Basic:
                        if (character == '\\') index++;
                        else if (character == '"') state = StringState.None;
                        continue;
                    case StringState.Literal:
                        if (character == '\'') state = StringState.None;
                        continue;
                    case StringState.MultiBasic:
                        if (character == '\\') index++;
                        else if (string.CompareOrdinal(line, index, "\"\"\"", 0, 3) == 0)
                        {
                            // Up to two extra quotes may close the string as part of its content.
                            index += 2;
                            while (index + 1 < line.Length && line[index + 1] == '"') index++;
                            state = StringState.None;
                        }
                        continue;
                    case StringState.MultiLiteral:
                        if (string.CompareOrdinal(line, index, "'''", 0, 3) == 0)
                        {
                            index += 2;
                            while (index + 1 < line.Length && line[index + 1] == '\'') index++;
                            state = StringState.None;
                        }
                        continue;
                }
                if (character == '#') break;
                if (string.CompareOrdinal(line, index, "\"\"\"", 0, 3) == 0) { state = StringState.MultiBasic; index += 2; }
                else if (string.CompareOrdinal(line, index, "'''", 0, 3) == 0) { state = StringState.MultiLiteral; index += 2; }
                else if (character == '"') state = StringState.Basic;
                else if (character == '\'') state = StringState.Literal;
                else if (character is '[' or '{') depth++;
                else if (character is ']' or '}') depth = Math.Max(0, depth - 1);
            }
            // Single-line strings cannot span lines; an unterminated one is a parse error the full parser reports.
            if (state is StringState.Basic or StringState.Literal) state = StringState.None;
            layout[row] = new LineLayout(topLevel, false, state != StringState.None || depth > 0);
        }
        return layout;
    }

    private static string? HeaderName(string line)
    {
        var match = HeaderRegex().Match(line);
        if (!match.Success) return null;
        var name = match.Groups["name"].Value.Trim();
        return name.Length > 1 && name[0] == '"' && name[^1] == '"' ? name[1..^1] : name;
    }

    private static string? AssignmentKey(string line)
    {
        var match = AssignmentRegex().Match(line);
        if (!match.Success) return null;
        var key = match.Groups["key"].Value;
        return key.Length > 1 && key[0] is '"' or '\'' ? key[1..^1] : key;
    }

    private static PanelException Unsupported(string message) =>
        new(409, "VELOCITY_CONFIG_UNSUPPORTED", $"{message} Edit velocity.toml from Files to correct it.");

    private static List<string> SplitLines(string text) => text.Replace("\r\n", "\n", StringComparison.Ordinal).Split('\n').ToList();

    private static string JoinLines(List<string> lines, string original) =>
        string.Join(original.Contains("\r\n", StringComparison.Ordinal) ? "\r\n" : "\n", lines);

    [GeneratedRegex(@"^\s*\[(?!\[)(?<name>[^\[\]#]+)\]\s*(#.*)?$")]
    private static partial Regex HeaderRegex();
    [GeneratedRegex(@"^\s*(?<key>[A-Za-z0-9_-]+|""[^""\r\n]*""|'[^'\r\n]*')\s*=")]
    private static partial Regex AssignmentRegex();
    [GeneratedRegex("^[A-Za-z0-9_-]+$")]
    private static partial Regex BareKeyRegex();
}


public sealed partial class VelocityProxyService(
    PanelPaths paths,
    IDbContextFactory<StateDbContext> stateFactory,
    AsyncKeyedLock keyedLock,
    IServerProcessStatus processStatus,
    InstancePermissionService permissions)
{
    private const int MaxConfigBytes = 1024 * 1024;
    private const int MaxSecretBytes = 64 * 1024;
    private static readonly SafePathResolver Resolver = new();

    public async Task<VelocityConfigurationDto> GetAsync(Guid serverId, CancellationToken cancellationToken)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var server = await RequireVelocityAsync(db, serverId, tracking: false, cancellationToken);
        var bytes = await ReadConfigAsync(serverId, cancellationToken);
        return await ToDtoAsync(db, server, bytes, cancellationToken);
    }

    public async Task<IReadOnlyList<GateBackendCheckDto>> CheckBackendsAsync(
        Guid serverId, UpdateVelocityConfigurationRequest request, CancellationToken token)
    {
        if (request is null || request.Servers is null || request.Try is null || request.ForcedHosts is null)
            throw PanelProblems.Validation("A complete routing draft is required.");
        var routing = NormalizeRouting(request);
        var mode = request.ForwardingMode?.ToUpperInvariant() switch
        {
            "MODERN" => GateForwardingMode.Velocity,
            "BUNGEEGUARD" => GateForwardingMode.BungeeGuard,
            "LEGACY" => GateForwardingMode.Legacy,
            "NONE" => GateForwardingMode.None,
            _ => throw PanelProblems.Validation("Choose a valid forwarding mode.")
        };
        await using var db = await stateFactory.CreateDbContextAsync(token);
        _ = await RequireVelocityAsync(db, serverId, tracking: false, token);
        var config = await ReadConfigAsync(serverId, token);
        if (Revision(config) != request.ExpectedRevision)
            throw PanelProblems.Conflict("CONFIGURATION_CHANGED", "velocity.toml changed. Refresh and review the draft.");
        var secret = "";
        if (mode is GateForwardingMode.Velocity or GateForwardingMode.BungeeGuard)
        {
            var root = paths.Instance(serverId);
            var path = ResolveSecret(root, Decode(config));
            if (HasSecret(path)) secret = (await ReadSecretAsync(root, path, token)).Trim();
        }
        // Velocity implements the same four identity protocols as Gate Classic.
        var profile = new GateSettingsEntity
        {
            ServerId = serverId,
            Mode = GateMode.Classic,
            ClassicForwardingMode = mode,
            ClassicConfigJson = GateConfigurationService.SerializeClassic(GateConfigurationService.DefaultClassic() with { OnlineMode = request.OnlineMode })
        };
        var ports = routing.Servers.Select(item => LocalPort(item.Value)).OfType<int>().Distinct().ToArray();
        var local = await db.Servers.AsNoTracking().Where(server => server.Kind != ServerKind.Gate &&
            server.Kind != ServerKind.Velocity && ports.Contains(server.Port)).ToListAsync(token);
        var checks = (await new GateBackendCompatibilityService(paths, secret).CheckAsync(profile, local, token)).ToList();
        foreach (var entry in routing.Servers)
            if (LocalPort(entry.Value) is not { } port || !local.Any(server => server.Port == port))
                checks.Add(GateBackendCompatibilityService.External(profile, Guid.Empty, entry.Key, "Velocity"));
        return checks;
    }

    public async Task<VelocityConfigurationDto> UpdateAsync(Guid serverId, UpdateVelocityConfigurationRequest request, CancellationToken cancellationToken)
    {
        if (request is null || string.IsNullOrWhiteSpace(request.ExpectedRevision) || request.Servers is null || request.Try is null || request.ForcedHosts is null || request.ForwardingMode is null)
            throw PanelProblems.Validation("A complete Velocity configuration is required.");
        if (request.Port is < 1024 or > 65535) throw PanelProblems.Validation("The listener port must be between 1024 and 65535.");
        var mode = request.ForwardingMode.Trim().ToUpperInvariant();
        if (!VelocityToml.ForwardingModes.Contains(mode)) throw PanelProblems.Validation("Choose NONE, LEGACY, BUNGEEGUARD, or MODERN player forwarding.");
        var routing = NormalizeRouting(request);

        using var serverLock = await keyedLock.AcquireAsync(serverId, cancellationToken);
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var server = await RequireVelocityAsync(db, serverId, tracking: true, cancellationToken);
        if (!ServerLifecycle.IsStable(server.State, processStatus.IsRunning(serverId)))
            throw PanelProblems.Conflict("SERVER_BUSY", "The proxy configuration cannot be changed in its current state.");
        var original = await ReadConfigAsync(serverId, cancellationToken);
        if (!CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(Revision(original)), Encoding.ASCII.GetBytes(request.ExpectedRevision.Trim().ToLowerInvariant())))
            throw new PanelException(409, "CONFIGURATION_CHANGED", "velocity.toml changed after it was loaded. Reload the page and try again.");
        if (request.Port != server.Port && await db.Servers.AnyAsync(x => x.Id != serverId && x.Port == request.Port, cancellationToken))
            throw PanelProblems.Conflict("PORT_IN_USE", "The selected port is already assigned to another server.");

        var text = Decode(original);
        var updated = VelocityToml.ApplyManaged(text, routing, mode, request.OnlineMode, request.Port);
        var configChanged = !string.Equals(text, updated, StringComparison.Ordinal);
        var portChanged = server.Port != request.Port;
        var root = paths.Instance(serverId);
        // Resolved before anything is written, so an unsafe forwarding-secret-file rejects the whole save.
        var secret = mode is "MODERN" or "BUNGEEGUARD" && ResolveSecret(root, updated) is { } resolved && !HasSecret(resolved) ? resolved : null;
        await CommitAsync(db, serverId, configChanged ? updated : null, secret, () =>
        {
            server.Port = request.Port;
            server.RestartRequired |= server.State == ServerState.Running && (configChanged || secret is not null || portChanged);
            server.UpdatedAt = DateTimeOffset.UtcNow;
        }, cancellationToken);
        var savedBytes = configChanged ? Encoding.UTF8.GetBytes(updated) : original;
        return await ToDtoAsync(db, server, savedBytes, CancellationToken.None);
    }

    /// <summary>
    /// Commits configuration and secret changes with their database metadata. Activated files are restored
    /// if permission normalization or the database write fails. Returns the new secret when one was written.
    /// </summary>
    private async Task<string?> CommitAsync(StateDbContext db, Guid serverId, string? config, string? secret, Action applyEntity, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var root = paths.Instance(serverId);
        var file = ConfigPath(serverId);
        var nonce = Guid.NewGuid().ToString("N");
        var temporary = Path.Combine(root, $".velocity.toml.{nonce}.tmp");
        var rollback = Path.Combine(root, $".velocity.toml.{nonce}.rollback");
        // Normalization may run over the whole instance, including the rollback copy, so its mode is restored explicitly.
        UnixFileMode? priorMode = config is not null && !OperatingSystem.IsWindows() ? File.GetUnixFileMode(file) : null;
        // Keep the previous inode readable across replacement without creating a second secret in Files.
        using var priorSecret = secret is not null && File.Exists(secret)
            ? new FileStream(secret, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete)
            : null;
        UnixFileMode? priorSecretMode = priorSecret is not null && !OperatingSystem.IsWindows()
            ? File.GetUnixFileMode(priorSecret.SafeFileHandle) : null;
        string? generated = null;
        var activated = false;
        var committed = false;
        try
        {
            if (config is not null) await File.WriteAllTextAsync(temporary, config, new UTF8Encoding(false), cancellationToken);
            if (secret is not null)
                generated = await WriteSecretAsync(root, secret, cancellationToken);
            if (config is not null)
            {
                cancellationToken.ThrowIfCancellationRequested();
                File.Replace(temporary, file, rollback);
                activated = true;
            }

            // The new files are live. Finish the matching permission and database updates even if the request is cancelled.
            var changed = new List<string>();
            if (config is not null) changed.Add(file);
            if (secret is not null) changed.Add(secret);
            if (changed.Count > 0) await permissions.NormalizeMutationsAsync(serverId, changed, CancellationToken.None);
            applyEntity();
            await db.SaveChangesAsync(CancellationToken.None);
            committed = true;
        }
        finally
        {
            if (!committed)
            {
                if (activated)
                {
                    if (!File.Exists(rollback)) throw new IOException("The prior velocity.toml rollback file is missing.");
                    File.Replace(rollback, file, null);
                    if (priorMode is { } mode && !OperatingSystem.IsWindows()) File.SetUnixFileMode(file, mode);
                }
                if (generated is not null)
                {
                    if (priorSecret is null) { if (File.Exists(secret!)) File.Delete(secret!); }
                    else
                    {
                        await using (var output = new FileStream(secret!, FileMode.Truncate, FileAccess.Write, FileShare.None))
                            await priorSecret.CopyToAsync(output, CancellationToken.None);
                        if (priorSecretMode is { } mode && !OperatingSystem.IsWindows()) File.SetUnixFileMode(secret!, mode);
                    }
                }
            }
            if (File.Exists(temporary)) File.Delete(temporary);
            if (File.Exists(rollback)) File.Delete(rollback);
        }
        return generated;
    }

    public async Task<VelocitySecretDto> RevealSecretAsync(Guid serverId, CancellationToken cancellationToken)
    {
        using var serverLock = await keyedLock.AcquireAsync(serverId, cancellationToken);
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        _ = await RequireVelocityAsync(db, serverId, tracking: false, cancellationToken);
        var root = paths.Instance(serverId);
        var path = ResolveSecret(root, Decode(await ReadConfigAsync(serverId, cancellationToken)));
        var secret = HasSecret(path) ? (await ReadSecretAsync(root, path, cancellationToken)).Trim() : "";
        if (secret.Length == 0) throw new PanelException(404, "VELOCITY_SECRET_NOT_FOUND", "This proxy has no forwarding secret yet. Generate one first.");
        return new VelocitySecretDto(secret);
    }

    public async Task<VelocitySecretDto> GenerateSecretAsync(Guid serverId, CancellationToken cancellationToken, bool confirmReplace = false)
    {
        using var serverLock = await keyedLock.AcquireAsync(serverId, cancellationToken);
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var server = await RequireVelocityAsync(db, serverId, tracking: true, cancellationToken);
        if (!ServerLifecycle.IsStable(server.State, processStatus.IsRunning(serverId)))
            throw PanelProblems.Conflict("SERVER_BUSY", "The forwarding secret cannot be changed in the proxy's current state.");
        var root = paths.Instance(serverId);
        var path = ResolveSecret(root, Decode(await ReadConfigAsync(serverId, cancellationToken)));
        if (!confirmReplace && HasSecret(path)) throw PanelProblems.Conflict("SECRET_EXISTS", "A forwarding secret is already configured. Refresh and confirm replacement.");
        var secret = await CommitAsync(db, serverId, null, path, () =>
        {
            server.RestartRequired |= server.State == ServerState.Running;
            server.UpdatedAt = DateTimeOffset.UtcNow;
        }, cancellationToken);
        return new VelocitySecretDto(secret!);
    }

    /// <summary>
    /// Which files may hold this proxy's forwarding secret. With a readable, valid velocity.toml these are the
    /// default forwarding.secret plus the in-instance file named by forwarding-secret-file. When velocity.toml is
    /// missing, oversized, linked, invalid, or names a path that cannot be confined, the
    /// scope fails closed: every path except velocity.toml is protected. This never throws, so Files can still
    /// open, replace or upload velocity.toml to repair it.
    /// </summary>
    public static VelocitySecretScope SecretScope(string instanceRoot, string? absolutePathRoot = null)
    {
        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(instanceRoot));
        var secrets = new List<string> { Path.Combine(root, VelocityToml.DefaultSecretFile) };
        if (TryReadConfigText(root) is not { } text) return new VelocitySecretScope(root, false, secrets);
        string? configured;
        try { configured = VelocityToml.RootString(text, "forwarding-secret-file"); }
        catch (PanelException) { return new VelocitySecretScope(root, false, secrets); }
        if (string.IsNullOrWhiteSpace(configured)) configured = VelocityToml.DefaultSecretFile;
        // Check the original path before normalization: a parent traversal can cross a symbolic link.
        if (HasParentSegment(configured)) return new VelocitySecretScope(root, false, secrets);
        try
        {
            if (Path.IsPathRooted(configured))
            {
                if (!Path.IsPathFullyQualified(configured)) return new VelocitySecretScope(root, false, secrets);
                // Exports inspect staged files, but absolute paths refer to the instance location.
                configured = Path.GetRelativePath(absolutePathRoot ?? root, configured);
            }
            var candidate = Resolver.Resolve(root, configured);
            if (InstanceSecretCandidate(root, configured) is not null && !secrets.Contains(candidate, StringComparer.Ordinal))
                secrets.Add(candidate);
        }
        catch (Exception error) when (error is PanelException or ArgumentException or IOException or UnauthorizedAccessException)
        {
            return new VelocitySecretScope(root, false, secrets);
        }
        return new VelocitySecretScope(root, true, secrets);
    }

    /// <summary>The proxy's show-max-players, or null when velocity.toml is unreadable, invalid or out of range.</summary>
    public static int? ShowMaxPlayers(string instanceRoot)
    {
        if (TryReadConfigText(instanceRoot) is not { } text) return null;
        try { return VelocityToml.RootInteger(text, "show-max-players") is { } shown and >= 0 and <= int.MaxValue ? (int)shown : null; }
        catch (PanelException) { return null; }
    }

    /// <summary>
    /// Writes a new random secret that is owner-only from the moment it exists. The temporary file is created
    /// with mode 0600 next to the target, renamed into place, and removed if anything fails.
    /// </summary>
    internal static async Task<string> WriteSecretAsync(string instanceRoot, string path, CancellationToken cancellationToken)
    {
        // Velocity accepts any non-empty UTF-8 secret; 32 random bytes match the Gate secret strength.
        var secret = Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();
        var target = ConfinedPath(instanceRoot, path);
        var directory = Path.GetDirectoryName(target)!;
        Directory.CreateDirectory(directory);
        // Re-check after creating parents: none of them, nor the target, may be a link.
        target = ConfinedPath(instanceRoot, target);
        if (Directory.Exists(target)) throw VelocitySecretUnsupported("forwarding-secret-file names a directory.");
        var temporary = Path.Combine(directory, $".{Path.GetFileName(target)}.{Guid.NewGuid():N}.tmp");
        try
        {
            var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None };
            if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
            await using (var stream = new FileStream(temporary, options))
            {
                await stream.WriteAsync(new UTF8Encoding(false).GetBytes(secret), cancellationToken);
                await stream.FlushAsync(cancellationToken);
            }
            File.Move(temporary, target, true);
        }
        finally { if (File.Exists(temporary)) File.Delete(temporary); }
        return secret;
    }

    private async Task<VelocityConfigurationDto> ToDtoAsync(StateDbContext db, ServerEntity server, byte[] bytes, CancellationToken cancellationToken)
    {
        var text = Decode(bytes);
        var routing = VelocityToml.ReadRouting(text);
        var mode = (VelocityToml.RootString(text, "player-info-forwarding-mode") ?? "NONE").ToUpperInvariant();
        var onlineMode = VelocityToml.RootBoolean(text, "online-mode") ?? true;
        var others = await db.Servers.AsNoTracking().Where(x => x.Id != server.Id && x.Kind != ServerKind.Gate && x.Kind != ServerKind.Velocity)
            .Select(x => new { x.Id, x.Name, x.Port }).ToListAsync(cancellationToken);
        var warnings = new List<string>();
        var backends = routing.Servers.Select(entry =>
        {
            var local = LocalPort(entry.Value);
            var match = local is { } port ? others.FirstOrDefault(x => x.Port == port) : null;
            if (local is not null && match is null)
                warnings.Add($"Backend '{entry.Key}' points at {entry.Value}, which no panel server uses.");
            return new VelocityBackendDto(entry.Key, entry.Value, match?.Id, match?.Name);
        }).ToList();
        var hasSecret = false;
        try { hasSecret = HasSecret(ResolveSecret(paths.Instance(server.Id), text)); }
        catch (PanelException exception) when (exception.Code == "VELOCITY_CONFIG_UNSUPPORTED")
        { warnings.Add("To manage the forwarding secret, set forwarding-secret-file to a relative file path inside the proxy directory with no symbolic links."); }
        if (routing.Servers.Count == 0) warnings.Add("Add at least one backend so players have a server to join.");
        else if (routing.Try.Count == 0 && routing.ForcedHosts.Count == 0) warnings.Add("Choose a default backend or a forced host, or Velocity has nowhere to send players.");
        warnings.Add(ForwardingGuidance(mode, onlineMode));
        if (mode is "MODERN" or "BUNGEEGUARD" && !hasSecret) warnings.Add("Generate a forwarding secret before starting the proxy.");
        if (VelocityToml.BindPort(text) is { } bind && bind != server.Port)
            warnings.Add($"velocity.toml binds port {bind}; the panel launches Velocity on port {server.Port}.");
        return new VelocityConfigurationDto(server.Id, Revision(bytes), server.Port, backends, routing.Try,
            routing.ForcedHosts.Select(x => new VelocityForcedHostDto(x.Key, x.Value)).ToList(),
            mode, onlineMode, hasSecret, server.RestartRequired, warnings);
    }

    internal static string ForwardingGuidance(string mode, bool onlineMode)
    {
        var proxyOnline = onlineMode ? "true" : "false";
        return mode switch
        {
            "NONE" => "Without player forwarding, backends must run with online-mode=false and every player gets an offline-mode UUID.",
            "MODERN" => "Modern forwarding needs each Paper backend to set online-mode=false in server.properties, keep settings.bungeecord=false in spigot.yml, " +
                $"and in config/paper-global.yml set proxies.velocity.enabled=true, proxies.velocity.online-mode={proxyOnline} to match this proxy, " +
                "and proxies.velocity.secret to this proxy's secret.",
            "BUNGEEGUARD" => "BungeeGuard forwarding needs settings.bungeecord=true in each backend's spigot.yml, online-mode=false in server.properties, " +
                "and the BungeeGuard plugin on each backend configured with this proxy's secret.",
            _ => "Legacy forwarding needs settings.bungeecord=true in each backend's spigot.yml and online-mode=false in server.properties.",
        };
    }

    private static VelocityRouting NormalizeRouting(UpdateVelocityConfigurationRequest request)
    {
        if (request.Servers.Count > 256 || request.ForcedHosts.Count > 256) throw PanelProblems.Validation("Velocity supports at most 256 backends and forced hosts here.");
        var servers = new List<KeyValuePair<string, string>>();
        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (var entry in request.Servers)
        {
            var name = entry?.Name?.Trim() ?? "";
            if (!ServerNameRegex().IsMatch(name)) throw PanelProblems.Validation("Backend names must be 1 to 64 letters, numbers, '.', '-' or '_'.");
            if (name.Equals("try", StringComparison.OrdinalIgnoreCase))
                throw PanelProblems.Validation("Velocity reserves the backend name 'try' for connection order.");
            if (!names.Add(name)) throw PanelProblems.Validation($"Backend name '{name}' is used more than once.");
            servers.Add(new(name, NormalizeAddress(entry!.Address)));
        }
        var attempt = request.Try.Select(x => x?.Trim() ?? "").ToList();
        if (attempt.Distinct(StringComparer.Ordinal).Count() != attempt.Count) throw PanelProblems.Validation("The connection order lists a backend more than once.");
        if (attempt.FirstOrDefault(x => !names.Contains(x)) is { } missing) throw PanelProblems.Validation($"The connection order references unknown backend '{missing}'.");
        var hosts = new HashSet<string>(StringComparer.Ordinal);
        var forced = new List<KeyValuePair<string, IReadOnlyList<string>>>();
        foreach (var entry in request.ForcedHosts)
        {
            var host = GateConfigurationService.NormalizeHost(entry?.Hostname)
                ?? throw PanelProblems.Validation("Each forced host needs a hostname.");
            if (!hosts.Add(host)) throw PanelProblems.Validation($"Forced host '{host}' is listed more than once.");
            var targets = (entry!.Servers ?? []).Select(x => x?.Trim() ?? "").Distinct(StringComparer.Ordinal).ToList();
            if (targets.Count == 0) throw PanelProblems.Validation($"Forced host '{host}' needs at least one backend.");
            if (targets.FirstOrDefault(x => !names.Contains(x)) is { } unknown) throw PanelProblems.Validation($"Forced host '{host}' references unknown backend '{unknown}'.");
            forced.Add(new(host, targets));
        }
        return new VelocityRouting(servers, attempt, forced);
    }

    internal static string NormalizeAddress(string? input)
    {
        var parsed = GateConfigurationService.ParseAdvertisedAddress(input)
            ?? throw PanelProblems.Validation("Each backend needs an address.");
        var host = IPAddress.TryParse(parsed.Host, out var ip) && ip.AddressFamily == AddressFamily.InterNetworkV6 ? $"[{parsed.Host}]" : parsed.Host;
        return $"{host}:{parsed.EffectivePort}";
    }

    private static int? LocalPort(string address)
    {
        try
        {
            var parsed = GateConfigurationService.ParseAdvertisedAddress(address);
            if (parsed is null) return null;
            var loopback = parsed.Host.Equals("localhost", StringComparison.OrdinalIgnoreCase) || IPAddress.TryParse(parsed.Host, out var ip) && IPAddress.IsLoopback(ip);
            return loopback ? parsed.EffectivePort : null;
        }
        catch (PanelException) { return null; }
    }

    /// <summary>
    /// The secret file Velocity will read. Velocity resolves forwarding-secret-file against its working directory
    /// and also accepts absolute paths, so anything outside the instance, through a link, or onto velocity.toml
    /// or a directory is rejected rather than silently managing a different file than the proxy uses.
    /// </summary>
    internal static string ResolveSecret(string instanceRoot, string configText)
    {
        var configured = VelocityToml.RootString(configText, "forwarding-secret-file");
        if (string.IsNullOrWhiteSpace(configured)) configured = VelocityToml.DefaultSecretFile;
        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(instanceRoot));
        if (InstanceSecretCandidate(root, configured) is not { } candidate)
            throw VelocitySecretUnsupported("forwarding-secret-file must be a file path inside the proxy directory.");
        var path = ConfinedPath(root, candidate);
        if (Directory.Exists(path)) throw VelocitySecretUnsupported("forwarding-secret-file names a directory.");
        return path;
    }

    private static bool HasParentSegment(string path) =>
        path.Split([Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar]).Contains("..");

    private static string? InstanceSecretCandidate(string root, string configured)
    {
        if (string.IsNullOrWhiteSpace(configured) || configured.IndexOf('\0') >= 0 || Path.IsPathRooted(configured) || HasParentSegment(configured)) return null;
        var candidate = Path.GetFullPath(Path.Combine(root, configured));
        if (!candidate.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.Ordinal)) return null;
        return candidate.Equals(Path.Combine(root, VelocityToml.FileName), StringComparison.Ordinal) ? null : candidate;
    }

    // Applies the Files path rules: inside the instance, and no symbolic link on the path or at the target.
    private static string ConfinedPath(string root, string fullPath)
    {
        try { return Resolver.Resolve(root, Path.GetRelativePath(Path.GetFullPath(root), fullPath)); }
        catch (PanelException) { throw VelocitySecretUnsupported("forwarding-secret-file must not pass through a symbolic link or leave the proxy directory."); }
    }

    private static bool HasSecret(string path)
    {
        var info = new FileInfo(path);
        return info.Exists && info.LinkTarget is null && info.Length > 0;
    }

    private static async Task<string> ReadSecretAsync(string root, string path, CancellationToken cancellationToken)
    {
        path = ConfinedPath(root, path);
        if (new FileInfo(path).Length > MaxSecretBytes) throw VelocitySecretUnsupported("The forwarding secret file is too large.");
        return await File.ReadAllTextAsync(path, new UTF8Encoding(false), cancellationToken);
    }

    private static PanelException VelocitySecretUnsupported(string message) =>
        new(409, "VELOCITY_CONFIG_UNSUPPORTED", $"{message} Edit velocity.toml from Files to correct it.");

    private static string? TryReadConfigText(string instanceRoot)
    {
        try
        {
            var file = Resolver.Resolve(instanceRoot, VelocityToml.FileName);
            var info = new FileInfo(file);
            if (!info.Exists || info.Length > MaxConfigBytes) return null;
            return new UTF8Encoding(false, true).GetString(File.ReadAllBytes(file)).TrimStart('﻿');
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or PanelException or DecoderFallbackException) { return null; }
    }

    private string ConfigPath(Guid serverId)
    {
        try { return Resolver.Resolve(paths.Instance(serverId), VelocityToml.FileName); }
        catch (PanelException) { throw new PanelException(409, "VELOCITY_CONFIG_UNSUPPORTED", "velocity.toml must be a regular file, not a symbolic link."); }
    }

    private async Task<byte[]> ReadConfigAsync(Guid serverId, CancellationToken cancellationToken)
    {
        var file = ConfigPath(serverId);
        if (!File.Exists(file)) throw new PanelException(404, "VELOCITY_CONFIG_MISSING", "velocity.toml is missing. Start the proxy once or restore the file from a backup.");
        if (new FileInfo(file).Length > MaxConfigBytes) throw new PanelException(409, "VELOCITY_CONFIG_UNSUPPORTED", "velocity.toml is larger than 1 MiB.");
        return await File.ReadAllBytesAsync(file, cancellationToken);
    }

    private static string Decode(byte[] bytes)
    {
        try { return new UTF8Encoding(false, true).GetString(bytes).TrimStart('﻿'); }
        catch (DecoderFallbackException) { throw new PanelException(409, "VELOCITY_CONFIG_UNSUPPORTED", "velocity.toml is not valid UTF-8 text."); }
    }

    private static string Revision(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();

    private static async Task<ServerEntity> RequireVelocityAsync(StateDbContext db, Guid serverId, bool tracking, CancellationToken cancellationToken)
    {
        var query = tracking ? db.Servers : db.Servers.AsNoTracking();
        var server = await query.SingleOrDefaultAsync(x => x.Id == serverId, cancellationToken) ?? throw PanelProblems.NotFound("Server");
        if (server.Kind != ServerKind.Velocity)
            throw new PanelException(404, "VELOCITY_PAGE_UNAVAILABLE", "This configuration is only available for Velocity proxies.");
        return server;
    }

    [GeneratedRegex("^[A-Za-z0-9_.-]{1,64}$")]
    private static partial Regex ServerNameRegex();
}

/// <summary>
/// The forwarding-secret files of one Velocity instance, as seen by Files and permission normalization.
/// <paramref name="ConfigTrusted"/> is false when the configuration or the secret path cannot be classified safely. The
/// configured secret file is then unknown, so only velocity.toml is reachable from Files and every other
/// regular file is kept without group access.
/// </summary>
public sealed record VelocitySecretScope(string Root, bool ConfigTrusted, IReadOnlyList<string> SecretPaths)
{
    private static StringComparison Comparison => OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;

    public string ConfigPath => Path.Combine(Root, VelocityToml.FileName);

    /// <summary>Whether Files must refuse <paramref name="path"/>.</summary>
    public bool IsProtected(string path)
    {
        var candidate = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
        if (ConfigTrusted) return SecretPaths.Any(secret => candidate.Equals(secret, Comparison));
        return !candidate.Equals(Root, Comparison) && !candidate.Equals(ConfigPath, Comparison);
    }

    /// <summary>Whether moving or deleting <paramref name="path"/> would move or delete a protected file with it.</summary>
    public bool ContainsProtected(string path)
    {
        var candidate = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
        if (!ConfigTrusted && candidate.Equals(Root, Comparison)) return true;
        var prefix = candidate + Path.DirectorySeparatorChar;
        return SecretPaths.Any(secret => secret.StartsWith(prefix, Comparison));
    }

    /// <summary>Whether a regular file must be exactly owner read/write.</summary>
    public bool IsSecretFile(string path) => SecretPaths.Contains(Path.GetFullPath(path), StringComparer.FromComparison(Comparison));
}
