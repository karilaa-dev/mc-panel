import { useServerInterval } from "@/hooks/use-panel-updates"
import { useServerLifecycle } from "@/hooks/use-server-lifecycle"
import { ServerRecovery } from "@/components/server-recovery"
import { LifecycleStatus } from "@/components/lifecycle-status"
import { isTerminalJob } from "@/lib/job-lifecycle"
import { useEffect, useRef, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Link, useParams, useSearchParams } from "react-router-dom"
import { Badge, Banner, Button, DropdownMenu, LinkButton, Table } from "@cloudflare/kumo"
import {
  ArchiveIcon,
  DotsIcon,
  DownloadIcon,
  FileExportIcon,
  FolderIcon,
  HistoryIcon,
  InfoCircleFilledIcon,
  PinIcon,
  PinnedOffIcon,
  PlusIcon,
  TrashIcon,
  XIcon,
} from "@/components/icons"
import { api } from "@/lib/api"
import { removeExcludedPath } from "@/lib/backup-exclusions"
import { formatBytes, formatCount, formatDate } from "@/lib/format"
import { toast } from "@/lib/toast"
import type { BackupDto, JobDto } from "@/lib/contracts"
import { useRetained } from "@/hooks/use-retained"
import { HintButton } from "@/components/controls"
import { useBackupSettings, useSaveBackupSettings } from "@/hooks/use-save-backup-settings"
import { BackupTarget } from "@/components/backup-target"
import { ArchiveReview, type ArchiveIntent } from "@/components/archive-review"
import { BackupExclusionsModal } from "@/components/backup-exclusions-picker"
import { EmptyState, QueryFeedback, Skeleton } from "@/components/feedback"
import { ConfirmDialog } from "@/components/modal"
import { Page } from "@/components/page"
import { Section } from "@/components/section"

function BackupExclusionsSection({ serverId }: { serverId: string }) {
  const [pickerOpen, setPickerOpen] = useState(false)
  const { query: settings, excludedPaths } = useBackupSettings(serverId)
  const { mutation: remove, saving } = useSaveBackupSettings(serverId, {
    onError: (error) => toast.error(error.message),
  })

  return (
    <Section
      title="Excluded paths"
      description="Manual, scheduled, and pre-core-change backups leave these files and folders out. Server exports always include everything."
      actions={
        <Button size="sm" icon={FolderIcon} disabled={!settings.data || saving} onClick={() => setPickerOpen(true)}>
          Browse files
        </Button>
      }
    >
      <QueryFeedback query={settings} />
      {settings.isLoading ? (
        <Skeleton className="h-12" />
      ) : settings.isError && !settings.data ? null : excludedPaths.length === 0 ? (
        <EmptyState
          inset
          size="sm"
          icon={<FolderIcon />}
          title="No excluded paths"
          description="All server files are included in backups. Browse files to leave out large rebuildable data such as map renders."
        />
      ) : (
        <ul
          aria-label="Excluded backup paths"
          className="flex flex-col divide-y divide-kumo-hairline rounded-lg ring ring-kumo-hairline"
        >
          {excludedPaths.map((item) => (
            <li key={item} className="flex items-center justify-between gap-3 px-3 py-2">
              <span className="min-w-0 font-mono text-sm [overflow-wrap:anywhere] text-kumo-default">{item}</span>
              <Button
                size="xs"
                variant="ghost"
                shape="square"
                icon={<XIcon size={16} />}
                aria-label={`Remove ${item}`}
                disabled={saving}
                onClick={() =>
                  remove.mutate({
                    paths: removeExcludedPath(excludedPaths, item),
                    message: `Included ${item} in backups`,
                  })
                }
              />
            </li>
          ))}
        </ul>
      )}
      <p className="max-w-3xl text-sm text-pretty text-kumo-subtle">
        Restoring a backup keeps the live content at the paths that backup left out. You can also toggle backup
        exclusions from Properties in Files.
      </p>
      <BackupExclusionsModal
        serverId={serverId}
        open={pickerOpen}
        savedPaths={excludedPaths}
        revision={settings.data?.revision}
        onOpenChange={setPickerOpen}
      />
    </Section>
  )
}

export function BackupsPage() {
  const { serverId = "" } = useParams()
  return <ServerBackups key={serverId} serverId={serverId} />
}

function ServerBackups({ serverId }: { serverId: string }) {
  const [params, setParams] = useSearchParams()
  const source = params.get("backup")
  const [target, setTarget] = useState<ArchiveIntent>()
  const [queued, setQueued] = useState<JobDto>()
  const { query: settings } = useBackupSettings(serverId)
  const queryClient = useQueryClient()
  const server = useQuery({
    queryKey: ["server", serverId],
    queryFn: ({ signal }) => api.server(serverId, signal),
    refetchInterval: useServerInterval(),
  })
  const backups = useQuery({
    queryKey: ["backups", serverId],
    queryFn: ({ signal }) => api.backups(serverId, signal),
    refetchInterval: 20_000,
  })
  const [deleting, setDeleting] = useState<{ id: string; fileName: string }>()
  const shownDeleting = useRetained(deleting)
  const watchId = server.data?.activeJobId ?? queued?.id
  const ongoing = useQuery({
    queryKey: ["job", watchId],
    enabled: !!watchId,
    queryFn: ({ signal }) => api.job(watchId!, signal),
    refetchInterval: (q) => (isTerminalJob(q.state.data?.state) ? false : 2000),
  })
  const lifecycle = useServerLifecycle(server.data)
  const recovery = server.data?.state === "Crashed" || server.data?.recoveryRequired
  const busy = lifecycle.busy || !!server.data?.activeJobId || (!!queued && !isTerminalJob(ongoing.data?.state))
  const locked = server.isError || !!server.data?.recoveryRequired || busy
  const canCreate = !locked && (server.data?.state === "Stopped" || server.data?.state === "Running")
  const total = backups.data?.reduce((sum, copy) => sum + copy.size, 0) ?? 0
  const pinned = backups.data?.filter((copy) => copy.pinned) ?? []
  const visible = source ? backups.data?.filter((copy) => copy.id === source) : backups.data
  const [unpin, setUnpin] = useState<BackupDto>()
  const previousJob = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!ongoing.data || !isTerminalJob(ongoing.data.state) || previousJob.current === ongoing.data.id) return
    previousJob.current = ongoing.data.id
    for (const key of [
      "server",
      "backups",
      "backup-target",
      "files",
      "properties",
      "mods",
      "plugins",
      "software",
      "runtime",
    ])
      void queryClient.invalidateQueries({ queryKey: [key, serverId] })
  }, [ongoing.data, queryClient, serverId])
  const velocity = server.data?.kind === "Velocity"
  const subject = velocity ? "proxy" : "server"
  const createHint = busy
    ? "Wait for the current operation to finish."
    : locked
      ? "Check server state and resolve recovery issues first."
      : server.isLoading
        ? "Backup creation is unavailable while the server state loads."
        : canCreate
          ? undefined
          : `A backup cannot be created while the ${subject} is ${server.data?.state.toLowerCase() ?? "unavailable"}.`
  const canRestore = server.data?.state === "Stopped" && !locked && !backups.isError
  const restoreHint = locked
    ? createHint
    : backups.isError
      ? "Refresh the backup archive first."
      : server.isLoading
        ? "Restore is unavailable while the server state loads."
        : `Stop the ${subject} before restoring a backup.`
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["backups", serverId] })
  const pin = useMutation({
    mutationFn: ({ id, pinned }: { id: string; pinned: boolean }) => api.pinBackup(serverId, id, pinned),
    onSuccess: refresh,
    onError: (error) => toast.error(error.message),
  })
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteBackup(serverId, id),
    onSuccess: () => {
      toast.success("Backup deleted")
      void refresh()
    },
    onError: (error) => toast.error(error.message),
  })

  return (
    <Page
      title="Backups"
      description={
        !server.data
          ? "Backup archives for this instance."
          : velocity
            ? "Snapshot the proxy’s configuration, forwarding secret, plugins and their local data before making changes. Back up backend worlds from each server’s Backups page."
            : "Consistent world backups with automatic save-off, flush, and save-on handling."
      }
      actions={
        <>
          <HintButton
            icon={FileExportIcon}
            disabled={!canCreate}
            hint={createHint}
            onClick={() => setTarget({ operation: "ServerExport", serverIds: [serverId] })}
          >
            {velocity ? "Export proxy" : "Export server"}
          </HintButton>
          <HintButton
            variant="primary"
            icon={PlusIcon}
            disabled={!canCreate}
            hint={createHint}
            onClick={() => setTarget({ operation: "Backup", serverIds: [serverId] })}
          >
            Create backup
          </HintButton>
        </>
      }
    >
      <ArchiveReview target={target} onChange={setTarget} onQueued={setQueued} />
      <QueryFeedback query={server} title="Server state unavailable" />
      {server.data && (
        <ServerRecovery
          server={server.data}
          lifecycle={lifecycle}
          stale={server.isError || (!!queued && !isTerminalJob(ongoing.data?.state))}
          onBackups
        />
      )}
      {(lifecycle.unknown ||
        (recovery && lifecycle.jobUnavailable) ||
        (lifecycle.result?.type === "Stop" && lifecycle.result.state !== "Completed")) && (
        <LifecycleStatus lifecycle={lifecycle} serverId={serverId} />
      )}
      {watchId && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-kumo-elevated p-3 text-sm">
          <span role="status">
            {ongoing.data?.type ?? queued?.type ?? "Operation"} · {ongoing.data?.state ?? "Checking progress"}{" "}
            {ongoing.data?.state === "Running" && `${ongoing.data.progress}%`}
          </span>
          <Link to={`/activity?job=${watchId}`} className="text-kumo-link underline">
            View job
          </Link>
          {ongoing.data?.error && <p className="basis-full wrap-anywhere text-kumo-danger">{ongoing.data.error}</p>}
          <QueryFeedback query={ongoing} />
        </div>
      )}
      {backups.data && settings.data && (
        <Section
          title="Storage and retention"
          description={
            settings.data.retentionCount
              ? `Keep up to ${settings.data.retentionCount} copies for ${settings.data.retentionDays} days within ${formatBytes(settings.data.retentionBytes ?? 0)}. Pins and the newest verified copy survive automatic cleanup.`
              : undefined
          }
        >
          <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
            <span>
              {formatCount(backups.data.length, "copy", "copies")} · {formatBytes(total)}
            </span>
            <span>
              {pinned.length} pinned · {formatBytes(pinned.reduce((sum, b) => sum + b.size, 0))}
            </span>
            <span>{backups.data.filter((b) => b.cleanupCandidate).length} outside current limits</span>
          </div>
          <BackupTarget serverId={serverId} locked={locked || !server.data} proxy={velocity} />
          {pinned.length > 0 && (
            <p className="text-sm text-kumo-subtle">
              Restores pin both the original archive and a safety copy. Review these after checking the restored server.
              Unpin only the copies you can afford to lose.
            </p>
          )}
        </Section>
      )}
      {createHint && !server.isLoading && !recovery && (
        <Banner
          variant="secondary"
          icon={<InfoCircleFilledIcon />}
          title="Backups are paused"
          description={createHint}
        />
      )}
      <Section
        title="Backup archive"
        actions={
          source && (
            <Button
              size="sm"
              onClick={() => {
                const next = new URLSearchParams(params)
                next.delete("backup")
                setParams(next)
              }}
            >
              Show all backups
            </Button>
          )
        }
        description={
          velocity
            ? canRestore
              ? "A restore saves a safety copy, then replaces the proxy files and restores the recorded software settings."
              : "Stop the proxy to restore a backup. The panel saves a safety copy first."
            : canRestore
              ? "Restoring always creates a safety backup first."
              : "Stop the server to restore a backup. Restoring always creates a safety backup first."
        }
        flush
      >
        <QueryFeedback query={backups} />
        {backups.isLoading ? (
          <div className="flex flex-col gap-3 p-4">
            {Array.from({ length: 3 }, (_, index) => (
              <Skeleton key={index} className="h-10" />
            ))}
          </div>
        ) : backups.isError && !backups.data ? null : visible?.length ? (
          <Table className="record-table">
            <Table.Header>
              <Table.Row>
                <th scope="col">Created</th>
                <th scope="col">Reason</th>
                <th scope="col">Size</th>
                <th scope="col">Status</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {visible.map((backup) => (
                <Table.Row key={backup.id}>
                  <Table.Cell data-label="Created" data-field="title">
                    <div className="flex flex-col gap-1">
                      {source && <span className="font-medium wrap-anywhere">{backup.fileName}</span>}
                      {formatDate(backup.createdAt)}
                      <span className="text-sm text-kumo-subtle">
                        {backup.verifiedAt ? `Verified ${formatDate(backup.verifiedAt)}` : "No verification recorded"}
                      </span>
                    </div>
                  </Table.Cell>
                  <Table.Cell data-label="Reason">
                    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      {backup.reason}
                      {backup.retentionProtected && <Badge variant="outline">Latest verified</Badge>}
                      {backup.cleanupCandidate && <Badge variant="outline">Cleanup candidate</Badge>}
                      {backup.pinned && (
                        <Badge variant="outline" icon={<PinIcon className="size-3.5!" />}>
                          Pinned
                        </Badge>
                      )}
                      {Boolean(backup.excludedPaths?.length) && (
                        <Badge variant="outline">
                          {backup.excludedPaths?.length === 1
                            ? "1 path excluded"
                            : `${backup.excludedPaths?.length} paths excluded`}
                        </Badge>
                      )}
                    </span>
                  </Table.Cell>
                  <Table.Cell data-label="Size" className="whitespace-nowrap tabular-nums">
                    {formatBytes(backup.size)}
                  </Table.Cell>
                  <Table.Cell data-field="status">
                    <Badge
                      variant={
                        backup.state === "Completed" ? "success" : backup.state === "Failed" ? "error" : "neutral"
                      }
                      appearance="dot"
                    >
                      {backup.available === false ? "File missing" : backup.state}
                    </Badge>
                  </Table.Cell>
                  <Table.Cell data-field="actions" className="text-right">
                    <div className="flex justify-end gap-1">
                      {backup.available !== false && (
                        <LinkButton
                          variant="ghost"
                          size="sm"
                          shape="square"
                          icon={<DownloadIcon size={18} />}
                          aria-label={`Download ${backup.fileName}`}
                          href={api.backupDownloadUrl(serverId, backup.id)}
                        />
                      )}
                      <HintButton
                        size="sm"
                        icon={HistoryIcon}
                        disabled={!canRestore || backup.available === false || backup.state !== "Completed"}
                        hint={
                          backup.available === false
                            ? "The source file is missing."
                            : canRestore
                              ? undefined
                              : restoreHint
                        }
                        aria-label={`Restore ${backup.fileName}`}
                        onClick={() => setTarget({ operation: "Restore", serverIds: [serverId], backupId: backup.id })}
                      >
                        Restore
                      </HintButton>
                      <DropdownMenu>
                        <DropdownMenu.Trigger
                          render={
                            <Button
                              variant="ghost"
                              size="sm"
                              shape="square"
                              icon={<DotsIcon size={20} stroke={2} />}
                              aria-label={`More actions for ${backup.fileName}`}
                            />
                          }
                        />
                        <DropdownMenu.Content align="end">
                          <DropdownMenu.Item
                            icon={backup.pinned ? PinnedOffIcon : PinIcon}
                            disabled={pin.isPending || locked}
                            onClick={() =>
                              backup.pinned ? setUnpin(backup) : pin.mutate({ id: backup.id, pinned: true })
                            }
                          >
                            {backup.pinned ? "Unpin" : "Pin"}
                          </DropdownMenu.Item>
                          <DropdownMenu.Separator />
                          <DropdownMenu.Item
                            icon={TrashIcon}
                            variant="danger"
                            disabled={backup.pinned || locked}
                            onClick={() => setDeleting({ id: backup.id, fileName: backup.fileName })}
                          >
                            {backup.pinned ? "Unpin before deleting" : "Delete"}
                          </DropdownMenu.Item>
                        </DropdownMenu.Content>
                      </DropdownMenu>
                    </div>
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
        ) : source ? (
          <EmptyState
            inset
            size="sm"
            icon={<ArchiveIcon />}
            title="Linked backup unavailable"
            description="The archive may have been deleted or removed by retention. Show all backups to find a different copy."
          />
        ) : (
          <EmptyState
            inset
            size="sm"
            icon={<ArchiveIcon />}
            title="No backups yet"
            description={
              velocity
                ? "Create an archive to keep a copy of your current proxy setup."
                : "Create a manual backup or add one to a schedule."
            }
          />
        )}
      </Section>
      <BackupExclusionsSection serverId={serverId} />
      <ConfirmDialog
        open={!!unpin}
        onOpenChange={(open) => {
          if (!open) setUnpin(undefined)
        }}
        title="Unpin this recovery copy?"
        description={`${unpin?.fileName} becomes eligible for automatic cleanup and deletion. Check your other recovery points first.`}
        pending={pin.isPending}
        disabled={locked}
        closeOnConfirm={false}
        confirmLabel="Unpin"
        onConfirm={() => unpin && pin.mutate({ id: unpin.id, pinned: false }, { onSuccess: () => setUnpin(undefined) })}
      />
      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(open) => {
          if (!open) setDeleting(undefined)
        }}
        title="Delete this backup?"
        description={`${shownDeleting?.fileName ?? "The backup"} will be permanently removed.`}
        confirmLabel="Delete"
        tone="danger"
        pending={remove.isPending}
        disabled={locked}
        closeOnConfirm={false}
        onConfirm={() => deleting && remove.mutate(deleting.id, { onSuccess: () => setDeleting(undefined) })}
      />
    </Page>
  )
}
