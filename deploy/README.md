# Debian and Ubuntu operations

The global `mcpanel` command downloads MC Panel and manages its two systemd
services. Run it as root or as a regular user with sudo access. Root does not
need sudo installed. Other users are prompted for sudo access when protected
system files change. Automation works as root or with cached or passwordless sudo.

## Host setup

MC Panel supports x86-64 and ARM64 Debian 12+ or Ubuntu 22.04+ hosts with
systemd 247 or newer and cgroup v2. Older releases are rejected before dependency
installation or service changes because their glibc cannot load the bundled SQLite
library. Release installs need `curl`, GNU `tar`, and `sha256sum`. Source
builds also need the .NET 10 SDK and Node.js 26, 24.x (24.15.0+), or
22.x (22.22.2+).
The installer checks the native .NET runtime dependencies and installs missing
packages through APT before changing the application or its services. This
includes ICU, OpenSSL, C/C++ runtimes, Kerberos, time-zone data, CA certificates,
and zlib. Package names come from the host's repositories; for example,
Ubuntu 26.04 uses `libicu78`. Existing installations with all dependencies
present do not need APT network access during updates.

Install each 64-bit Java major needed by your Minecraft servers. MC Panel
checks Mojang metadata before launch and rejects an incompatible runtime. It
looks in these locations:

- `JAVA_HOME/bin/java` and the service `PATH`
- `/usr/bin/java`
- Java homes directly below `/usr/lib/jvm`
- Java homes one or two levels below `/opt`
- An absolute path added through the Java page

The systemd unit hides `/home`, so it cannot use Java installed inside a user
home directory. Put extra runtimes under `/usr/lib/jvm` or `/opt`.

Set the Java heap in the panel and allow room for native memory when sizing the host. See [Minecraft memory](../README.md#minecraft-memory).

## Install and build

Run the interactive installer for the rolling `main` release:

```bash
curl -fsSL https://github.com/karilaa-dev/mc-panel/releases/download/main/install \
  | bash -s -- --listen-address 192.168.1.20 --port 6050
```

The bootstrap verifies the released manager before it runs. The wizard checks
the host, shows the fixed system paths, confirms the network settings, and
installs `/usr/local/bin/mcpanel`. GitHub is the default source and `main` is
the default release. Run either command below to update that rolling build:

```bash
mcpanel update
mcpanel update --release main
```

A future versioned release can use the same artifact contract:

```bash
mcpanel update --release v1.2.3
```

The default is `0.0.0.0:6050`. Restrict the panel port with the host firewall
and never forward it from a router. The installer does not change firewall,
DNS, or router settings.

To build a self-contained directory without installing it:

```bash
./mcpanel.sh build ./artifacts/mcpanel-linux-x64
./mcpanel.sh build --rid linux-arm64 ./artifacts/mcpanel-linux-arm64
```

The output directory must not already exist. Run `./mcpanel.sh help` in the
checkout for build options. Run `mcpanel help` for system-management options.

For the default system installation, print the local-source install or update
command from your checkout. Run the printed command when ready. A fresh install
uses an available port; another process can claim it before installation.

```bash
python3 tests/check_local_deployment.py plan
```

An update keeps a previously stopped panel stopped. For a local deployment,
start the installed units with `sudo systemctl start mcpanel-runtime mcpanel`
after a successful update if needed.

After deployment, supply this host's IPv4 address on the administrator's LAN.
Run with socket-owner visibility. The probe checks both services and prints
the access URL after checking readiness and the authentication endpoint.
For this host’s private HTTPS proxy, add `--https-origin https://mcpanel.home.arpa`
and trust its CA on the host. The probe checks that name on the selected interface;
administrator devices also need private DNS and CA trust.

```bash
sudo python3 -B tests/check_local_deployment.py verify 192.168.1.20
```

## Services and files

The installer creates `mcpanel.service` for the web application and
`mcpanel-runtime.service` for Minecraft and Gate processes. Both run as the
non-login `mcpanel` user.

```bash
mcpanel status
sudo systemctl status mcpanel mcpanel-runtime
sudo systemctl restart mcpanel
sudo journalctl -u mcpanel -f
sudo journalctl -u mcpanel-runtime -f
```

Stopping only `mcpanel.service` keeps managed servers running by default. The
panel setting named `Keep servers running when panel stops` controls this.
Stopping `mcpanel-runtime.service` stops every managed process.

The default paths are:

| Path | Owner | Contents |
| --- | --- | --- |
| `/usr/local/bin/mcpanel` | root | Global system-management command |
| `/opt/mcpanel` | root | Read-only application files |
| `/etc/mcpanel` | root | Readable, non-secret environment configuration |
| `/var/lib/mcpanel` | `mcpanel` | Private panel state and managed servers |

For first-run administrator setup or a new token after a restart, follow the [installation instructions](../README.md#install).

Edit `/etc/mcpanel/mcpanel.env` with `sudoedit`, preserve its installed
permissions, then restart the panel. This file sets the HTTP URL, data
directory, configuration directory and environment.

Install and update add a regular invoking account to the `mcpanel` group.
Root needs no group change. For regular users, sign out
and back in before using the new membership. Regular instance directories are
setgid and group-readable and writable, so that account can work in
`/var/lib/mcpanel/instances/<id>` without root. Gate instance trees remain
owner-only. The instances parent is mode `2750`, so group members cannot
rename, delete, or replace its child directories. Databases, keys, backups,
staging, logs, Modrinth baselines, and runtime internals remain private below
the mode-`0750` data root.

All Minecraft servers, plugins, mods, and Gate proxies run under the same Unix
account. They cannot normally write outside `/var/lib/mcpanel`, but they can
read or change sibling instances. Do not mix extensions from mutually
untrusted owners on one installation.

## Import an existing Minecraft server

The [import walkthrough](../README.md#import-an-existing-server) covers interactive
and unattended imports. Use `--dry-run` to check the source before the panel
pauses for registration. Repeat any custom installation paths and service names.

## Backups and recovery

The Backups page can snapshot and restore one server. MC Panel pauses world
saves while it copies a running server. A restore requires the server to be
stopped and creates a safety backup first.

Panel backups normally live on the same disk as the worlds. Copy important
backups elsewhere and test them.

For a full offline backup, stop both services and copy `/etc/mcpanel` and
`/var/lib/mcpanel` while preserving permissions. The first directory contains
non-secret configuration, and the data directory contains databases, keys, instances,
worlds, Gate files, logs, and panel backups.

To recover on another host, install the same or a newer trusted revision, stop
both services, restore both directories, and set the data tree owner to
`mcpanel:mcpanel` before starting the services.

## Updates and removal

This build uses state database schema **7**. It stores backup alert settings,
alert delivery attempts, job outcomes and extension batch results. The panel
makes a verified database snapshot under `schema-backups` next to the state
database before migrating an existing older schema. The console schema is
unchanged. Keep a protected copy of the complete data and configuration trees
as well, including any off-host recovery configuration.

An older panel that supports only schema 6 will reject a migrated database.
If rollback becomes necessary, use matching application and database versions.
Preserve the newer state and reconcile changes made since the snapshot before
restoring. A database snapshot does not contain world or plugin files.

```bash
mcpanel update
```

An update downloads the newest commit from the selected release. A same-version
run refreshes the unit files, group membership, and access
permissions. Otherwise, it replaces the web application while the runtime keeps active servers online.
The updater retains the previous application beside `/opt/mcpanel` in a dated
rollback directory. It restores that copy if the new panel does not stay
active. Updates preserve application configuration and data.

The normal uninstall removes the global command, application, and services. It
keeps all state and the service account:

```bash
mcpanel uninstall
```

Old setup credentials from earlier versions are preserved for rollback. Purge
removes them together with configuration and data.

Permanent removal requires an explicit confirmation flag:

```bash
mcpanel purge --yes-really-purge
```

Purge deletes every managed server, world, database, key, log, and panel
backup. Repeat any custom path and service-name options used during install.
