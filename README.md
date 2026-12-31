# MC Panel

MC Panel manages Minecraft servers from a web browser. It supports Vanilla,
Paper, Calcite, Fabric, Forge, NeoForge, custom executable JARs, Modrinth packs,
and PaperMC Velocity and Minekube Gate proxies. The panel handles installs,
Java selection, console access, files, players, backups, schedules, mods,
and plugins.

For proxy setup, see [Velocity proxies](deploy/VELOCITY.md) and [Gate setup](deploy/GATE.md).

It runs Java and native processes directly under systemd. Docker is not
required. MC Panel finds Java runtimes already installed on the host but
does not install Java itself.

> MC Panel is for a trusted private network. Its built-in web server uses
> HTTP. Do not expose the panel port to the Internet. Read
> [SECURITY.md](SECURITY.md) before installing it.

## Requirements

- Debian 12+ or Ubuntu 22.04+ with systemd 247 or newer and cgroup v2
- An x86-64 or ARM64 processor
- `curl`, GNU `tar`, and `sha256sum`
- Root access, or a regular account with `sudo` access
- A compatible 64-bit Java runtime for Java-based servers and Velocity

The default installer downloads a self-contained application from GitHub. The
.NET 10 SDK and Node.js are needed only for source builds. Use Node.js 26
as in CI, or a supported 22.x (22.22.2+) or 24.x (24.15.0+) release.
Install and update use APT to install missing native runtime dependencies,
including ICU and OpenSSL, before changing the application or starting services.
No package download is needed when those dependencies are already installed.

## Install

Run the setup wizard as root or as a regular user with sudo access:

```bash
curl -fsSL https://github.com/karilaa-dev/mc-panel/releases/download/main/install | bash
```

The wizard checks the host, asks for the listen address and port, and shows a
summary before making system changes. Root does not need `sudo` installed;
other users are prompted for sudo access. It downloads the newest successful
build from `main`, verifies the manager and application against the release
manifest, and installs the global `mcpanel` command. Running the one-line
installer again offers to update an existing default installation.

Pass setup options after `bash -s --`. For example, select a release tag or
bind to one private address:

```bash
curl -fsSL https://github.com/karilaa-dev/mc-panel/releases/download/main/install \
  | bash -s -- --release v1.2.3 --listen-address 192.168.1.20 --port 6050
```

The default address is `http://0.0.0.0:6050`, which listens on every network
interface. Keep that port on a trusted private network.

Before the administrator account exists, MC Panel generates a random setup token
in memory at each startup and writes it to the service log. The installer displays
that running instance's token. Open the panel from another device on the same
network and use it to create the administrator account.

If the panel restarts before setup is complete, the previous token becomes invalid.
Read the newest startup token with:

```bash
sudo journalctl -u mcpanel -b --no-pager --grep='First-run setup token:' -n 1
```

No separate setup-token file or systemd credential is created. After the administrator
account exists, the panel generates no setup token and rejects further setup attempts.
Old token files and settings are ignored and can remain in place for rollback.

For a regular user, the installer adds the account to the `mcpanel` group. Sign out and
back in once after install or update. That group membership lets the regular
account read and edit regular server instance files without opening panel
databases, backups, Gate instances, keys, or runtime state.
Root already has access and needs no group change. The panel and Minecraft
processes run as the dedicated `mcpanel` account regardless of who installs them.

When creating a server, choose `Regular server` or `Proxy`. Regular servers can
use verified official software, a Modrinth pack, or an uploaded executable
Custom JAR. Open **Runtime** on a stopped server to change its core, Minecraft
version, loader, build, Java runtime or launch JAR.

## Calcite

Choose **Regular server → Official server core → Calcite**. Select a Minecraft
version and a stable build, or enable **Show experimental versions** for
nightlies. Accept the Minecraft EULA during creation. The panel selects the
Linux x86-64 or ARM64 archive, verifies its SHA-256 checksum, and installs
the executable and companion files under `calcite-bin/`. Calcite needs
libcurl and CA certificates on the host. It can fetch game data from Mojang
on first start. See [Calcite setup](https://calcitemc.com/docs/start).

Calcite runs without Java. On a managed installation, its memory slider
limits the whole process through cgroup v2. If you change the limit while
Calcite is running, **Overview** shows the live limit and the value that
will apply after restart. **Update** stays on the same
Minecraft version and release channel. MC Panel handles crash recovery and
updates by default. Use **Server properties** for Minecraft settings and
**Files** for `calcite.properties` and Calcite plugins.
If the panel was upgraded while other servers were running, Calcite can
start once the updated runtime takes over after those servers stop.

Back up the world before switching an existing stopped server to Calcite
in **Runtime**. Calcite uses Calx and WebAssembly plugins. Java mods and
Bukkit plugins stay on disk but do not load. For a proxy backend, see
[Calcite’s modern Velocity forwarding guide](https://calcitemc.com/docs/proxies).
The standalone `import-server` wizard handles Java installations only.

Restoring a Calcite backup restores the listener port unless you excluded
`server.properties`. When moving an instance between hosts, keep
`calcite-bin/` intact. The importer checks `calcite-bin/archive-name` and
rejects builds that cannot run on the destination CPU. To move between
x86-64 and ARM64, install the same Calcite version on the new host and
copy the world and settings while both servers are stopped.

## Day-to-day operations

- Open **Overview** for the current state, resource history and connection
  address. On tool pages, use **Show server summary** to expand the header.
  The panel remembers this choice separately on desktop and mobile.
- For a crashed server, choose **Keep stopped** before restoring files. This
  cancels pending recovery attempts. If the server is locked, its overview
  shows a recovery checklist. Stop any surviving process, inspect logs and
  Activity, and check the read-only backup history where available. Use
  **Retry recovery** to recheck interrupted work and restore staged files.
  If a file has changed since extraction, preserve it and the original copy
  for review. The panel keeps the lock in place until recovery succeeds.
- If a connection fails during a server action, use **Look up job**. When
  offered, **Retry same request** reuses the original identifier. Check
  **Activity** before starting another operation. When tab storage is
  available, the panel remembers pending server creation, lifecycle actions,
  archive requests and core changes for up to 30 minutes. After reloading,
  use **Look up job** to recover an installation without resubmitting it.
- When a reply is lost during a file change, **Check request** or **Check
  upload** looks up the acknowledgement without resending data. The API
  retains up to 4,096 write receipts in memory for up to 30 minutes. A restart
  clears them. A missing receipt leaves the outcome unknown. Check the
  destination before retrying. A console acknowledgement only confirms
  panel acceptance. Check console output to verify the command's effect.
- Edit `server.properties` in **Server properties**. You can still read
  and download the file from **Files**. Saving, replacing, deleting and
  extracting over it are blocked so that port checks and restart flags stay
  consistent. Resolve simultaneous edits before saving.
- **Delete** checks the selected file or folder, including its nested files.
  The check may take longer for a large world. If anything changes, review
  the latest contents and confirm again. API clients must first request
  `GET /api/v1/servers/{id}/files/delete-preview?path=…` and send the
  returned revision as `X-File-Revision` on the corresponding DELETE.
- ZIP extraction records a recovery plan before changing the destination.
  After a restart the panel rolls back interrupted changes on a stopped
  server or keeps the server locked for review. Keep the staging directory
  intact until recovery finishes.
- **Update** checks the reviewed launcher and release again when the job
  starts. A change to either stops the job. Failed activation rolls back
  the replaced files. Create a separate recovery point in **Backups** if
  you want a copy to keep after a successful update.
- If your session expires, signing back in on the same tab can recover
  server creation fields, runtime choices and selected property edits for
  up to 15 minutes. Review the refreshed data before saving. Passwords,
  commands, JVM argument edits, file contents and secrets are excluded.
- Use **Backups** to check exclusions, available space and verification before
  a restore. **Panel settings** lists retained exports and the status of local
  and remote recovery copies. Check the last off-host verification separately
  from the most recent local capture.
- For a one-time schedule, select the time zone first. Review the resolved
  execution time, especially when clocks change. **Run early** consumes the
  selected occurrence. It completes a one-time schedule, restarts an interval
  from the request time or keeps the following calendar date for recurring
  schedules.

## Import an existing server

Import an unpacked Minecraft server directory with the interactive wizard:

```bash
mcpanel import-server /srv/old-survival
```

The command also accepts `.zip`, `.tar`, `.tar.gz`, and `.tgz` archives. An
archive must contain `server.properties` and the server files at its root. An
archive that contains one outer directory is rejected; extract it and pass
that directory instead.

For an unattended import, provide every value that cannot come from
`server.properties`:

```bash
mcpanel import-server /srv/old-survival.tar.gz \
  --name "Survival" \
  --kind paper \
  --version 1.21.8 \
  --launch-target paper.jar \
  --java-runtime /usr/bin/java \
  --memory-mb 4096 \
  --accept-eula \
  --non-interactive
```

Fabric, Forge, and NeoForge imports also require `--loader-version`. Use
`--port` to override `server-port`, and `--jvm-args` for extra JVM arguments.
Add `--dry-run` to inspect and validate without registering the server.
Add `--json` for one machine-readable result, including the resolved settings
and warnings from a dry run. It also enables non-interactive mode.

The importer copies the source and never changes or removes it. The managed
copy starts in the stopped state with start-on-boot disabled. A real import
briefly stops the web panel while it commits the new server, but the persistent
runtime and existing Minecraft servers stay online. Old panel databases,
schedules, backup records, console history, and Gate configuration are not
restored.

## Maintenance

```bash
mcpanel update
mcpanel status
mcpanel uninstall
```

`update` defaults to the rolling `main` release. Use `--release v1.2.3` to select
a versioned release. It downloads the newest build from the selected release
and replaces the installed application and the global manager command. When that commit is
already installed, it refreshes the manager, group membership,
permissions, and systemd units. Running Minecraft servers stay online during
a normal panel update.

Developers can build and install the current checkout instead:

```bash
./mcpanel.sh update --source local
```

`uninstall` removes the services and application but keeps configuration,
worlds, databases, and backups. `purge --yes-really-purge` deletes those files
too. Back them up first.

The default installation paths are:

| Path | Contents |
| --- | --- |
| `/usr/local/bin/mcpanel` | Global system-management command |
| `/opt/mcpanel` | Application files |
| `/etc/mcpanel` | Root-owned service configuration |
| `/var/lib/mcpanel` | Databases, server instances, logs, and backups |

See [deploy/README.md](deploy/README.md) for Java discovery, service commands,
updates, backups, and recovery.

## Local development

Start a repo-local instance on port 8080:

```bash
./start-local.sh
```

The script prints the local-network URL; the application logs a setup token if needed. It stores its data in
`.mcpanel-local`. To erase only that development data and start again, run:

```bash
./reset-and-start-local.sh
```

See the [validation workflow](.github/workflows/build-release.yml) for the
complete build and test commands. To exercise the release UI with fixture
data, run the following from the checkout after installing dependencies.

```bash
npm run build --prefix src/McPanel.Web
(cd src/McPanel.Web && npx --no-install playwright install --only-shell chromium)
npm run test:browser --prefix src/McPanel.Web
```

This suite serves `dist` on a temporary loopback port. It prints the evidence
directory at the end. Set `MCPANEL_EVIDENCE_DIR` to choose the output location,
or append `-- accessibility panel-resilience` to run just those two checks.
To exercise recovery, narrow layouts and keyboard navigation on all three
browser engines, install the extra test browsers and run the focused check.

```bash
(cd src/McPanel.Web && npx --no-install playwright install firefox webkit)
MCPANEL_REPAIR_BROWSERS=chromium,firefox,webkit npm run test:browser --prefix src/McPanel.Web -- repair-flows
```

These checks use a narrow Firefox window and touch emulation in Chromium
and WebKit. Physical keyboards, mobile soft keyboards and assistive technology
still need device checks.

For a Linux smoke test with the actual API and a separate runtime process,
set `JAVA_HOME` to a JDK 17 or newer and run these commands after the web build.

```bash
dotnet publish src/McPanel.Api/McPanel.Api.csproj -c Release -p:UseAppHost=false -o artifacts/smoke
npm run test:release --prefix src/McPanel.Web -- "$PWD/artifacts/smoke"
```

The test imports a small Java process that reads standard input, creates an
administrator in a temporary database and checks setup, properties, console
commands, lifecycle jobs, write receipts, stale deletion protection,
backup verification, file restoration and Activity. It binds to
loopback and removes its temporary data on exit. The test runtime skips
systemd cgroup delegation. Real Minecraft, proxy software, external catalogs
and off-host replication need separate integration checks.

### Minecraft memory

For Java servers, the RAM slider sets the initial and maximum heap. For
example, 4096 MiB sets `-Xms4096M -Xmx4096M`. Native allocations and
filesystem cache can raise total memory use above this value. **Server RAM**
excludes inactive file cache when cgroup accounting is available. Gate and
Calcite also display their process limits.
After an update the metric changes when the runtime restarts, once all workloads stop.

Updating from the previous memory policy requires stopping running workloads
first. The updater checks for `minecraft-heap-only` runtime support before
replacing the panel and preserves the working installation if the old runtime
still has active workloads. Once idle, it can update and restart the runtime.
