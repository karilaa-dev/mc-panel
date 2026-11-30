# HTTP and realtime API

The [state machine inventory](../../STATE-MACHINES.md) describes job outcomes, server observations, cancellation and retry behavior for clients.

The API prefix is `/api/v1`. JSON property names use camel case.

This file records the protocol rules and route groups. The request and response
types in `Contracts/Dtos.cs` and the mappings in `ApiEndpoints.cs` define the
exact fields.

## Authentication

MC Panel uses one HTTP-only, same-site cookie named `mcpanel.auth`.
`POST /auth/setup` creates the first administrator with the installer token.
The endpoint stops accepting the token after that account exists.

Every state-changing API request must send the `X-XSRF-TOKEN` returned by
`GET /auth/antiforgery`. This includes setup, login, and file uploads.

Changing the password or logging out invalidates older cookies and connected
realtime clients. Errors use `application/problem+json` and include a stable
`code` field.

## Route groups

All paths below use the `/api/v1` prefix.

| Prefix | Purpose |
| --- | --- |
| `/auth` | Setup, login, logout, password changes, and antiforgery tokens |
| `/servers` | Server creation, settings, lifecycle, console, and deletion |
| `/servers/{id}/properties` | Versioned `server.properties` editing |
| `/servers/{id}/runtime` | Java, memory, JVM arguments, and recovery settings |
| `/servers/{id}/software` | Regular-server software metadata and stopped-only core changes |
| `/servers/{id}/players` | Player actions and saved inventory access |
| `/servers/{id}/files` | Confined file listing, editing, upload, and download |
| `/servers/{id}/backups` | Backup creation, download, restore, and deletion |
| `/servers/{id}/schedules` | Timed server actions |
| `/servers/{id}/mods` | Mod inventory, Modrinth installation, and applying an indexed update (`POST /updates`) or a confirmed set of them (`POST /updates/batch`) |
| `/servers/{id}/plugins` | Paper and Velocity plugin inventory, Modrinth installation, applying an indexed update (`POST /updates`) or a confirmed set of them (`POST /updates/batch`), JAR upload (`POST /upload`) and copy from Files (`POST /files`) |
| `/servers/{id}/extension-updates` | Update counts for the server's mods or plugins, marking them seen (`POST /seen`), and an immediate check (`POST /check`) |
| `/servers/{id}/gate` | Gate configuration, updates, backends, and secrets |
| `/servers/{id}/velocity` | Velocity backends, connection order, forced hosts, forwarding, and secret |
| `/modrinth` | Project search, versions, and modpack imports |
| `/java` | Runtime discovery and custom executable validation |
| `/catalog` | Minecraft distributions, versions, and builds |
| `/server-jars/imports` | Single-use executable Custom JAR uploads |
| `/jobs` | Status for queued operations |
| `/system` | Host metrics, panel information, and global settings |

Server creation and lifecycle operations return `202 Accepted` with a durable
job. A client may give creation requests a UUID named `clientRequestId`.
Repeating the UUID returns the first server and job instead of creating another
server.

`CustomJar` is a regular server kind. A custom creation consumes one upload
token from `POST /server-jars/imports`; tokens expire after one hour. A software
change accepts either one upload token or one safe in-instance JAR path, never
both. `POST /servers/{id}/software/change` requires a stopped non-Gate server,
can create a backup before staging, and returns a durable `ChangeSoftware` job.
Manual changes preserve instance content and clear Modrinth pack linkage.

Paper and Velocity accept a local plugin JAR from `POST /servers/{id}/plugins/upload`
(one multipart `file`) or `POST /servers/{id}/plugins/files` with `{ "path" }` naming
a JAR the Files rules can read. Both copy the JAR into `plugins/` and return
`PluginInstallResultDto` synchronously instead of a job. The JAR must declare a plugin
for the server's platform (`velocity-plugin.json`, or `plugin.yml`/`paper-plugin.yml`).
An identical JAR returns `alreadyInstalled`, even under another filename. A different
JAR with the same filename (`PLUGIN_FILE_EXISTS`) or plugin ID (`PLUGIN_ALREADY_INSTALLED`) returns 409.
The Velocity secret is never a source or target (`PLUGIN_TARGET_PROTECTED`), and a
proxy whose velocity.toml needs repair returns `VELOCITY_CONFIG_REPAIR_REQUIRED`.

The panel indexes every top-level JAR in `mods/` or `plugins/` by size, modification
time and SHA-512, including files that were there before the panel or that arrive
through Files. Only new or changed content is hashed, and only content without a
cached identity is sent to Modrinth (`POST /v2/version_files`). A background check,
which needs no open browser, asks `POST /v2/version_files/update` at most once a day
for each identified file, filtered by the server's loader, its Minecraft version (not
for Velocity) and release channel (a release only follows releases; a beta also takes
releases). Checks only record what is available; nothing is installed. Each result
remembers the loader and Minecraft version it was checked for. After the server's
software changes, an older result is neither listed nor counted, cannot be applied, and
the next check runs at once with the new criteria. Each inventory entry carries
`modrinth` with its identity and any `update`; `unseen` in the extension-updates summary
counts updates not shown yet. Opening the list calls `POST /extension-updates/seen` with
`{ "updates": [{ "fileName", "versionId" }] }` for the updates it displayed. Only those
pairs are marked, so an update found after the list loaded stays unread.
An identified entry's `modrinth.iconUrl` is the project's canonical HTTPS icon (at most
512 characters, no user info), read in a batch (`GET /v2/projects`) after identification
and again after 7 days, so changed art replaces the cached answer. A completed Modrinth
install looks up its new projects, dependencies included, after its commit and outside the
server lock, so the inventory shows their icons when the job completes; a failed lookup
never fails the job. A mod entry with `hasIcon` true names a PNG or JPEG logo in its own
metadata (Fabric or Quilt `icon`, the largest plain positive size key; Forge or NeoForge
`logoFile`), served by `GET /servers/{id}/mods/icon?file=<name>.jar&v=<iconRevision>`
(at most 1 MiB, magic bytes checked, 404 otherwise). `iconRevision` changes with the
logo's bytes, so a cached response never shows other art. Catalog versions list
`installedVersions` with each installed copy's `publishedAt` and `sha512`, and each version's
`fileSha512`, the file an install on this server downloads (on Paper, the build named for
Paper, then Spigot, Bukkit or Purpur, before a primary JAR for another platform). A catalog
install may send `projectCopies: [{ "fileName", "sha512", "incomingSha512" }]`, the copies
the dialog showed; the job then replaces a copy of the project only when it is listed with
exactly that content and incoming file, and otherwise fails with `INSTALL_CHANGED` (409)
without changing anything. The selected version is an
Install with no copy, a Reinstall when every copy is that version, an Update when it is
newer than every other copy, a Downgrade when older than every other copy, and otherwise
(a tie, copies on both sides, or a missing date) a neutral Replace. The finished job
describes its change by the same rule.

Installing a Modrinth version of a project that is already installed, from the catalog
or with `POST /servers/{id}/{mods|plugins}/updates` and `{ "fileName", "versionId", "installedVersionId" }`,
replaces the installed file in place, so a project is never installed twice. The same
version already installed is left alone unless the catalog request sets `"reinstall": true`;
then the installed copy is downloaded again, verified, and swapped through the same
journaled replacement. Every replaced file must still hold the SHA-512 the index recorded
for it: the journal hashes its saved copy before anything moves, so a change that kept the
file's size and time fails the job with `UPDATE_CHANGED`, leaves the folder as it was, and
records the real content in the index. Dependencies
may be shared by other files, so they are never replaced. A catalog install whose selected
dependency, direct or transitive, is installed at another version returns
`PROJECT_ALREADY_INSTALLED` (409). An update request names the version shown and, optionally, the installed Modrinth version
shown; when a newer check changed the offer, it was checked for other software, or the file
of that name now holds another installed version, the request returns `UPDATE_CHANGED`
(409). An applied update keeps installed dependencies that it does not pin
to a version. It installs missing required dependencies, and returns
`PROJECT_ALREADY_INSTALLED` when it or one of its new dependencies pins another version of
an installed project. The update job remembers the file name, SHA-512 and version the
update was found for. Under the server lock it hashes the file's bytes and fails with
`UPDATE_CHANGED` when the file was removed or changed, or when another copy of the project
appeared. Before activation every version is checked again against the server's current
loader and Minecraft version. Replaced files are copied aside before activation, and any
failure before the commit restores them and removes the new files.

`POST /servers/{id}/{mods|plugins}/updates/batch` with
`{ "updates": [{ "fileName", "versionId", "installedVersionId" }] }` applies a confirmed
nonempty snapshot of updates; every item needs all three fields. A malformed snapshot, an
unknown server or the other extension kind fails the whole request. Otherwise the reply is
200 with `{ "results": [{ "fileName", "versionId", "job", "error" }] }`, one per item in
request order: `job` is the queued job, or `error` is `{ "code", "message" }` with the code a
single update request would have returned (`UPDATE_CHANGED`, `NOT_FOUND`, ...),
`DUPLICATE_UPDATE` for a file named again in the same snapshot (queued once), or
`PANEL_STOPPING` when shutdown interrupted admission. Once the request is read, admission of
every item continues even if the client disconnects; the queued jobs appear in Activity. The
batch's jobs run one at a time in request order: each is handed to a worker only after the
previous one ended, so each resolves its dependencies against what the earlier ones installed.
A job canceled while it waits is skipped; jobs still waiting at shutdown become `Interrupted`.

Writes that can race with another browser or filesystem change use an expected
revision. A stale revision returns a conflict instead of overwriting newer
data. File operations reject paths outside the selected server and reject
symlink escapes.

Gate is a normal server kind. Each Gate has its own listener, configuration,
backends, secrets, logs, and rollback copy.

`Velocity` is a Java server kind created with `POST /servers` (`eulaAccepted`
may be false). `/catalog` adds `velocity`, `velocityBuilds` and `velocityJava`.
`GET /servers/{id}/velocity` reads the managed parts of `velocity.toml`;
`PUT` writes them with the expected `revision` (a SHA-256 of the file) and
returns `409 CONFIGURATION_CHANGED` when the file changed, or
`409 VELOCITY_CONFIG_UNSUPPORTED` when its layout cannot be edited safely.
`POST /servers/{id}/velocity/secret/reveal` and `/secret/generate` return the
forwarding secret with `Cache-Control: no-store`, or
`409 VELOCITY_CONFIG_UNSUPPORTED` when `forwarding-secret-file` is absolute, leaves
the instance, passes through a link or names a directory or `velocity.toml`. An
absolute path inside the instance is still protected from Files and plugin installs. The
secret file is hidden from `/files`, which keeps working when `velocity.toml`
is invalid. `server.properties` endpoints return `404 VELOCITY_PAGE_UNAVAILABLE`.
`/servers/{id}/runtime` always reports `useAikarFlags: false` for Velocity and
ignores `true` on save, because the preset is never applied to a proxy. A save
clears a flag stored earlier.
Software changes cannot convert between Velocity and Minecraft cores. See
[Velocity proxies](../../deploy/VELOCITY.md).

Inventory reads return Minecraft's most recent saved file, which may lag behind
an online player. Inventory restores require that player to be offline. MC
Panel keeps the 20 newest inventory recovery snapshots per player.

## Realtime events

The authenticated SignalR hub is `/hubs/panel`. It sends these events:

- `ConsoleBatch`
- `ServerStateChanged`
- `MetricsUpdated`
- `JobUpdated`
- `SessionRevoked`

Console clients reconnect with the numeric `sequence` cursor returned by the
console API.

## Schedules

Schedules support `Once`, `Interval`, `Daily`, `Weekly`, and restricted
five-field `Cron` triggers. Actions are `Start`, `Stop`, `Restart`, `Backup`,
`InventoryBackup`, `Update`, or `Command`. Commands must fit on one line.
Velocity returns `409 ACTION_UNAVAILABLE` when a write adds an
`InventoryBackup` step. Existing steps can be removed or retained. Running a
legacy inventory step records a failed run because inventory data belongs to
the backend server. An enabled backup-only schedule may catch up once after
downtime. Overlapping runs are skipped.

## Error codes

Clients should branch on the `code` field, not the message. Common codes are
`AUTH_INVALID`, `ANTIFORGERY_FAILED`, `VALIDATION_FAILED`, `NOT_FOUND`,
`SERVER_BUSY`, `SERVER_NOT_STOPPED`, `JAVA_VERSION_INCOMPATIBLE`, `PORT_IN_USE`,
`MEMORY_LIMIT_EXCEEDED`, `INSTALL_CHECKSUM_FAILED`, `UPSTREAM_UNAVAILABLE`,
`CONFIGURATION_CHANGED`, `PATH_OUTSIDE_SERVER`, `FILE_TOO_LARGE`,
`ZIP_LIMIT_EXCEEDED`, and `OPERATION_FAILED`.

Feature-specific codes are declared next to the checks that return them. Search
for `PanelException` and `PanelProblems` when adding client behavior for one of
those failures.

## Panel backups and instance exports

`POST /api/v1/recovery` queues a panel-only backup. New backups exclude instance
files and instance records. `GET /api/v1/recovery` lists backups and exposes
`includesInstances` for legacy whole-panel archives.

`POST /api/v1/exports/instances` accepts either `{"all":true}` or
`{"all":false,"serverIds":["<instance UUID>"]}` and returns an accepted
`InstancesExport` job. An empty selection, unknown ID, or `all` together with
IDs is rejected. The set of all instances is fixed when the job is accepted.
Each selected instance must be running or stopped and free of recovery blocks
when capture begins. Jobs retain their outcome in Activity; download a completed
ZIP with `GET /api/v1/exports/{jobId}/download`.

Import collections with `--mcpanel-import-export` while the panel is stopped.
Single-instance exports and old whole-panel restore archives remain compatible.
