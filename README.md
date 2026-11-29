# MC Panel

MC Panel manages Minecraft servers from a web browser. It supports Vanilla,
Paper, Fabric, Forge, NeoForge, custom executable JARs, Modrinth packs, and PaperMC Velocity and Minekube Gate proxies. The
panel handles installs, Java selection, console access, files, players,
backups, schedules, mods, and plugins.

For proxy setup, see [Velocity proxies](deploy/VELOCITY.md) and [Gate setup](deploy/GATE.md).

It runs Java processes directly under systemd. Docker is not required. MC
Panel finds Java runtimes already installed on the host but does not install
Java itself.

> MC Panel is for a trusted private network. Its built-in web server uses
> HTTP. Do not expose the panel port to the Internet. Read
> [SECURITY.md](SECURITY.md) before installing it.

## Requirements

- Debian 12+ or Ubuntu 22.04+ with systemd 247 or newer and cgroup v2
- An x86-64 or ARM64 processor
- `curl`, GNU `tar`, and `sha256sum`
- Root access, or a regular account with `sudo` access
- A 64-bit Java runtime supported by each Minecraft version you plan to run

The default installer downloads a self-contained application from GitHub. The
.NET 10 SDK and Node.js 22 or newer are needed only for source builds.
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
Custom JAR. A regular server also has a Software page for changing its core,
Minecraft version, loader or build, Java runtime, or launch JAR while stopped.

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
Add `--dry-run` to inspect and validate without registering the server. Add
`--json` for one machine-readable result; it also enables non-interactive
mode.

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
| `/etc/mcpanel` | Root-owned, generally readable service configuration (no secrets) |
| `/var/lib/mcpanel` | Databases, server instances, logs, and backups |

See [deploy/README.md](deploy/README.md) for Java discovery, service commands,
updates, backups, and recovery.

## Local development

The [state machine inventory](STATE-MACHINES.md) maps server, job, recovery and browser transitions to their implementations and regression tests.

Start a repo-local instance on port 8080:

```bash
./start-local.sh
```

The script prints the local-network URL; the application logs a setup token if needed. It stores its data in
`.mcpanel-local`. To erase only that development data and start again, run:

```bash
./reset-and-start-local.sh
```

Run the checks with:

```bash
npm ci --prefix src/McPanel.Web
npm run typecheck --prefix src/McPanel.Web
npm run lint --prefix src/McPanel.Web
npm test --prefix src/McPanel.Web
npm run build --prefix src/McPanel.Web
dotnet test McPanel.slnx --configuration Release
```

The API notes are in [src/McPanel.Api/CONTRACT.md](src/McPanel.Api/CONTRACT.md).

### Minecraft memory

The Java heap size slider sets both the initial and maximum heap: choosing 4096 MiB launches Java with
`-Xms4096M -Xmx4096M`. MC Panel does not calculate an additional JVM overhead
budget, impose a Minecraft process memory cap, throttle memory, or disable swap.
Native Java memory and filesystem cache can make measured server usage exceed
the selected heap size. Host memory limits still apply. Existing heap selections
are preserved; legacy total-memory settings are ignored for Minecraft launches.
The dashboard and server overview show **Server RAM** in the same way as
`docker stats` on Linux. MC Panel subtracts inactive file cache from the
server's cgroup memory usage, falling back to the server process's resident
memory when cgroup accounting is unavailable. Java servers show usage alone.
Gate proxies also show their configured process memory limit.

If you update while a server or proxy is running, the existing runtime keeps
reporting RAM with its previous calculation, including inactive file cache on
cgroup hosts. The runtime restarts automatically once all servers and proxies
are stopped. The new RAM calculation takes effect after that restart.

Updating from the previous memory policy requires stopping running workloads
first. The updater checks for `minecraft-heap-only` runtime support before
replacing the panel and preserves the working installation if the old runtime
still has active workloads. Once idle, it can update and restart the runtime.
