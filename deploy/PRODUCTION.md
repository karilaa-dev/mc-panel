# Production operations

This release targets one trusted administrator on a private host. Restrict the
panel port to the private LAN or VPN.

## Private HTTPS

Use `Caddyfile.private` with an internal DNS name and Caddy's internal CA. Install
the CA root on the administrator's devices. Add the adapted values from
`production.env.example` to `/etc/mcpanel/mcpanel.env`. Keep the existing credentials
and data paths. Restart the panel after changing environment settings.

Only explicitly listed proxy addresses may supply forwarded client addresses or
HTTPS scheme. Caddy connects to loopback; port 6050 remains bound to `0.0.0.0`, but
`RequireHttps=true` rejects direct HTTP API/UI requests. Health probes remain
available over HTTP. Secure, HttpOnly, SameSite cookies are required in this mode.
Use an allowed host matching the private DNS name. Restrict proxy ingress to the
private LAN/VPN in the host firewall. These settings follow Microsoft's
[proxy guidance](https://learn.microsoft.com/en-us/aspnet/core/host-and-deploy/proxy-load-balancer?view=aspnetcore-10.0).

Check `/health/live` for process liveness and `/health/ready` for database schema
and runtime compatibility. The readiness response reports panel and runtime
versions separately. Minecraft readiness requires startup confirmation; time
alive alone is insufficient.

## Panel backups and remote copies

Open **Panel settings > Backups** for two separate exports:

- **Panel backups** contain panel settings, the administrator account, shared icons,
  encryption keys, Java runtime registrations, and administrative history. They exclude
  instance files, instance registrations, player records, schedules, and console logs.
- **Instance exports** contain all instances or a selected set in one ZIP, including
  current worlds, server files, mods, launch settings, player records, schedules,
  and selected Gate proxies with their keys. Managed Gate backend relationships
  are included only when both instances are selected. External backends are retained.
  Panel accounts and settings, old backups, and Java installations are excluded.

New panel archives use the `panel-settings` manifest kind. Older `panel` archives
still restore with their included instances and are labeled as legacy backups in
the UI. Existing archives are preserved. New instance collections use `instances`;
older single-instance `server` exports remain supported.

Remote copies are optional. "Off-host" means storing a copy on another machine
so it survives loss of this host. Without a configured destination, no remote
backup overdue incident is raised.

Mount storage from a different machine at `Panel__ReplicationDirectory` using
NFS or SMB. The directory must already exist, be writable by `mcpanel`, and be
reported as a network filesystem. A local directory, bind mount, or another local
disk is rejected. Protect the destination with access controls, encrypted disks,
and a private VPN or encrypted transport. Panel backups contain credentials and
Data Protection keys; instance exports can include proxy keys and plugin
credentials. Keep both private.

Use a systemd mount with explicit dependencies on `mcpanel.service`. Ensure a
failed mount cannot silently fall back to a local directory. The panel performs
one capture when overdue, every 30 minutes by default. The Backups tab shows
saved bundles and remote-copy verification. Activity shows
backup jobs and failures. When a remote destination is configured, no verified
copy from the last hour creates an incident. Automatic remote replication covers
panel backups only; export and store instance data separately.

Local retention uses age, count, and byte limits, retaining the latest verified
copy and explicitly pinned backups. Restore pins its selected source and safety
copy; unpin these after verifying recovery. Pinned copies may exceed the budget.
Remote retention is controlled at the destination and must preserve a verified
copy. Server exports are deliberate downloads and remain under `data/exports`;
remove old exports during planned maintenance after preserving required copies.

Configure an HTTPS webhook URL in the root-managed file named by
`Panel__AlertWebhookFile`, readable by the service account. Alerts include a stable
incident ID, status, server ID, message, and timestamp. Delivery is retried and
tracked; recipients should deduplicate on incident ID plus status. Resolved
incidents produce recovery notifications.

## Restore onto a clean host

1. Obtain a compatible immutable release, the off-host ZIP, and its independently
   recorded SHA-256. Verify the downloaded ZIP against that digest. Install Java
   versions required by the servers. Keep the panel stopped during recovery.
2. Run the release binary with `--mcpanel-restore-bundle BUNDLE NEW_DATA NEW_CONFIG`.
   Both destination paths must be absent. Extraction checks version, file hashes,
   sizes, paths, and available space before activating the result. Existing data
   is never overwritten.
3. For new panel-only backups, import an instance export into the restored panel
   while it is stopped:

   ```sh
   MCPANEL_DATA_DIR=/path/to/restored-data MCPANEL_CONFIG_DIR=/path/to/restored-config \
     /opt/mcpanel/McPanel.Api --mcpanel-import-export /path/to/instances.zip
   ```

   Run with the panel service account and readable archive permissions. Import
   rejects conflicting IDs, names, or ports before moving any instance files.
   Imported instances are stopped; autostart, crash recovery, and schedules are
   disabled. Gate configuration is regenerated from imported relationships.
4. Review the restored configuration for host-specific paths, Java executables,
   IP addresses, proxy names, and mount locations. Restore file ownership to the
   panel service account. Install using these recovered data/config directories.
   Recovered sessions are revoked; autostart, crash recovery, and schedules are
   disabled until reviewed. The administrator password is retained.
5. Verify readiness, select Java runtimes, start each server, and check world
   progress, modpack metadata, Gate routing, and authentication. Enable the
   desired schedules and automatic recovery. Capture and verify a new off-host
   panel backup and a separate instance export before declaring recovery complete.

For a legacy single-server export, use the same import command. To preserve
managed Gate relationships in an instance export, select both the proxy and
its backends.

## Account recovery and incidents

Run `mcpanel reset-admin` from a local terminal with sudo access. The manager stops
the panel, requests a hidden password, updates only the administrator hash and
session stamp, records the reset, and restarts the panel. Workloads in the runtime
continue running. Custom installations can invoke `--mcpanel-reset-admin` as root
with their data/config environment after stopping their panel unit.

Use Activity to check the final result or cancel a pending job. A running
backup also supports cancellation. If a server requires recovery, preserve its
staging journals, software rollback directories and backup files. Repair the
underlying storage problem before choosing **Retry recovery**.

Audit records include authentication requests, commands, file changes, restores,
deletions, and configuration mutations, with actor, route, outcome, time, and
correlation ID. Console commands are retained, including their arguments.
Authentication request bodies and file contents are excluded. Default audit
retention is 90 days; protect the host journal as the fallback when database
writes fail.

## Upgrade and rollback

Pin an immutable release with `--release vX.Y.Z`. The default release is `main`.
Protect version tags, enable immutable releases and require approval for the
`production-release` environment.

Check for pre-migration snapshots in `data/schema-backups`. If preflight
reports an incompatible runtime, stop the workloads and retry. Preserve the
databases when investigating a rejected migration.

To roll back, stop the panel and run the current binary with
`--mcpanel-prepare-rollback` using the installation data/config environment.
Resolve any recovery-required servers first. Preserve the current installation,
restore the previous binaries from the dated sibling directory and start the
panel. Leave the databases in place to preserve newer world progress, and
retain the pre-migration snapshots for manual repair.

## Operational acceptance run

Tag the candidate with its release notes and acceptance record. Configure a
required reviewer on the `production-release` environment. When the tag
workflow finishes packaging, download its release artifact for the soak host's
architecture. From the tagged checkout, run
`sudo python3 tests/production-soak.py --candidate /path/to/mcpanel-COMMIT-RID.tar.gz --hours 24 --evidence /var/tmp/mcpanel-soak-UNIQUE`.
The host needs a stopped, EULA-accepted Vanilla server as a source.

After the run, set the `production-release` environment variable
`MCPANEL_STABLE_SOAK_RESULT` to the contents of `result.json` before approving
publication. The job checks the duration, successful cycles and exact candidate
archive digest and publishes the report with the release. Tag builds retain
their candidates for seven days. The protected release reviewer also verifies a
clean-host recovery from an off-host copy no more than an hour old, a disk-full
drill, and a live-workload upgrade from the intended prior release. Keep Java installers and matching release assets with the backups
for offline recovery.
