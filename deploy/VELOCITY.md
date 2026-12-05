# Velocity proxies

MC Panel installs [PaperMC Velocity](https://docs.papermc.io/velocity/) 3.0 and
newer as a managed Java server. Choose **Create server → Proxy → Velocity**,
pick a version and build, a Java runtime, RAM, a name and a listener port. Velocity has no
Minecraft EULA, so none is asked for.

New proxies default to a 0.5 GiB (512 MiB) heap for a small network. Use the
RAM slider to increase it for more players or heavier plugins. For larger
networks, see [PaperMC’s heap guidance](https://docs.papermc.io/velocity/tuning/#allocate-enough-heap).

## Installation

Versions, builds and the minimum Java version come from PaperMC's Fill API
(`fill.papermc.io/v3/projects/velocity`). STABLE and RECOMMENDED builds are
offered by default; snapshot versions and BETA/ALPHA builds need **Show
experimental versions**. Versions PaperMC marks UNSUPPORTED appear only in the
experimental list. The JAR is verified against Fill's SHA-256 before activation.

The first `velocity.toml` is the template bundled in the downloaded JAR, so it
matches that Velocity version. MC Panel changes only two things: `bind` uses the
chosen port, and the template's sample `lobby`, `factions` and `minigames`
backends and their forced hosts are removed, because they point at addresses
that do not exist. A random `forwarding.secret` is created with mode 0600, so
it is never readable by the panel group, even briefly.

**Update** on the overview installs the newest stable build of the same version.
**Runtime → Change Velocity version** moves to another Velocity version. Both
replace `server.jar` only. A proxy cannot become a Minecraft server core, or the
reverse.

## Running

The panel launches `java <heap and JVM flags> -jar server.jar --port <port>`.
Velocity's official `--port` option overrides the port in `bind`, so the
panel's conflict-checked port always wins. Readiness is Velocity's
`Done (…)!` log line. A graceful stop sends `stop`, an alias of Velocity's
`shutdown`. Typing `shutdown`, `end` or `stop` (with or without `/`) in the
console also performs a supervised stop, so it is not treated as a crash.

**Runtime** sets the heap and any custom JVM arguments. It does not offer the
Aikar flags, which tune a Minecraft world workload. A flag stored by an older
panel is ignored at launch and cleared on the next save.

Player counts come from Velocity's `[connected player] … has
connected` and `has disconnected` log lines (`log-player-connections`, on by
default), and the maximum shown is `show-max-players`.

## Backups

A Velocity backup includes `velocity.toml`, the forwarding secret, plugins
and their local data, and other instance files. Create a backup before changing
the configuration, plugins or Velocity version. You can capture it while the
proxy runs. If plugins write data during operation, stop the proxy first for
a consistent copy. Back up external plugin databases separately. The
panel does not raise an hourly backup overdue incident for a proxy, but a failed
backup still raises one. Schedules with a Backup step keep running, and new
proxy schedules start without a preselected action.

Restoring needs a stopped proxy and creates a safety backup first. It replaces
the instance files and restores the recorded Velocity version and listener port.
Older backups without port metadata retain the current listener assignment. It does not change backend servers, heap size, JVM
arguments or startup options. Back up each backend server separately.

## Backends and forwarding

**Backends** edits the managed parts of `velocity.toml`:

- `[servers]`: each backend's name and address. Adding a panel server fills
  in `127.0.0.1:<its port>` and a name derived from the server name.
- `try`: the connection order. The first entry is the default. Velocity reserves
  this name, so choose a different name for each backend.
- `[forced-hosts]`: hostnames that send players straight to a backend.
- `player-info-forwarding-mode`, `online-mode` and the listener port.

Edit the remaining settings, such as `motd` or `[advanced]`, from **Files**.
The editor preserves unmanaged settings. Saving rewrites the managed entries,
so keep any comments you need outside those entries.

The editor keeps your draft if a refresh fails. If another operator saves
changes, your draft stays visible and saving is disabled. **Reload saved
configuration** discards the draft and opens the latest routes. Each save
also checks the file revision. For an unsupported TOML layout, edit the file
directly. Restart a running proxy to apply the saved routes.

`forwarding.secret`, and the file named by `forwarding-secret-file`, are hidden
from **Files**. They cannot be read, replaced, or moved or deleted together with
their directory there. Reveal, copy or regenerate the secret on **Backends**.
Choosing Modern or BungeeGuard forwarding creates a secret if one is missing.
Only the service account can read the secret file.

Use a relative `forwarding-secret-file` inside the proxy directory. If
**Backends** reports a configuration error or **Files** shows only
`velocity.toml`, repair the UTF-8 TOML and secret path before installing
plugins. Replace a linked `velocity.toml` outside the panel. When you rename
the secret file, remove the previous file after the backends use its replacement.

MC Panel does not change backend servers. For Modern forwarding, configure
each Paper backend by hand:

1. In `server.properties`, set `online-mode=false`.
2. In `spigot.yml`, keep `settings.bungeecord: false`. BungeeCord forwarding
   conflicts with Velocity modern forwarding.
3. In `config/paper-global.yml`, set `proxies.velocity.enabled: true`,
   `proxies.velocity.online-mode` to the same value as the proxy's
   `online-mode` (true unless the proxy runs in offline mode), and
   `proxies.velocity.secret` to the revealed secret.
4. Restart the backend. Restrict direct access to its port, for example by
   binding `server-ip=127.0.0.1` when it runs on the same host.

Legacy and BungeeGuard forwarding instead need `settings.bungeecord: true` in
each backend's `spigot.yml` and `online-mode=false`. BungeeGuard also needs the
BungeeGuard plugin on each backend, configured with the revealed secret.

Velocity proxies cannot be Gate backends, and Velocity does not offer Gate
servers or other proxies as backends.

## Plugins

**Plugins** lists JARs in `plugins/` using each one's `velocity-plugin.json`.
**Browse Modrinth** searches projects for the `velocity` loader. Velocity's own
version is not a Minecraft version, so results are not filtered by game version
unless you choose one.

To install a plugin, open **Plugins** and choose **Browse Modrinth** or
**Upload plugin JAR**. For a JAR already on the server, open **Files**, open
the JAR's actions menu, and choose **Install plugin (copy to plugins)**.
The original file stays in place. Restart a running proxy to load the plugin.
