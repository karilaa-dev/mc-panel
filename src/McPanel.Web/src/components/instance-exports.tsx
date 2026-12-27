import { jobPhase } from "@/lib/job-lifecycle"
import { useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Badge, Button, Checkbox, LinkButton } from "@cloudflare/kumo"
import { PackageIcon } from "@/components/icons"
import { api } from "@/lib/api"
import { formatBytes, formatDate } from "@/lib/format"
import type { ExportRecord } from "@/lib/contracts"
import { ArchiveReview, type ArchiveIntent } from "./archive-review"
import { ConfirmDialog } from "./modal"
import { serverKindLabel } from "@/lib/server-kind"
import { toast } from "@/lib/toast"
import { SegmentedControl } from "@/components/controls"
import { QueryFeedback, Skeleton } from "@/components/feedback"
import { Section } from "@/components/section"
import { ServerAvatar } from "@/components/server-avatar"

export function InstanceExports() {
  const client = useQueryClient()
  const servers = useQuery({ queryKey: ["servers"], queryFn: api.servers })
  const jobs = useQuery({
    queryKey: ["jobs"],
    queryFn: api.jobs,
    refetchInterval: (query) => (query.state.data?.some((job) => jobPhase(job.state) === "active") ? 3000 : 20000),
  })
  const inventory = useQuery({
    queryKey: ["exports"],
    queryFn: api.exports,
    refetchInterval: (query) =>
      query.state.data?.some((e) => e.checkState === "Queued" || e.checkState === "Running") ? 3000 : 20000,
  })
  const [target, setTarget] = useState<ArchiveIntent>()
  const [removing, setRemoving] = useState<ExportRecord>()
  const [filter, setFilter] = useState<"available" | "missing">("available")
  const [limit, setLimit] = useState(10)
  const [scope, setScope] = useState<"all" | "selected">("all")
  const [selected, setSelected] = useState<string[]>([])
  const selectedIds = selected.filter((id) => servers.data?.some((server) => server.id === id))
  const count = scope === "all" ? (servers.data?.length ?? 0) : selectedIds.length
  const exports = jobs.data?.filter((job) => job.type === "InstancesExport") ?? []
  const ids = scope === "all" ? (servers.data ?? []).map((row) => row.id) : selectedIds
  const refresh = async () => {
    await client.invalidateQueries({ queryKey: ["exports"] })
    void client.invalidateQueries({ queryKey: ["jobs"] })
  }
  const cleanup = useMutation({
    mutationFn: api.deleteExport,
    onSuccess: () => {
      setRemoving(undefined)
      toast.success("Export deleted")
      void refresh()
    },
  })
  const check = useMutation({
    mutationFn: api.verifyExport,
    onSuccess: () => {
      toast.message("Archive verification queued")
      void refresh()
    },
  })
  const active = exports.filter((job) => jobPhase(job.state) === "active")
  const busy = active.length > 0
  const catalog = (inventory.data ?? []).filter((record) => (record.size == null) === (filter === "missing"))
  const unavailable =
    servers.data?.filter(
      (s) =>
        ids.includes(s.id) &&
        (s.activeJobId || s.recoveryRequired || (s.state && s.state !== "Running" && s.state !== "Stopped"))
    ) ?? []

  return (
    <Section
      title="Instance exports"
      description="Export worlds, server files, mods, instance settings, and schedules in one ZIP."
      footer={
        <div className="flex w-full justify-end">
          <Button
            variant="primary"
            icon={PackageIcon}
            loading={busy}
            disabled={count === 0 || servers.isLoading || servers.isError || jobs.isLoading || jobs.isError}
            onClick={() => setTarget({ operation: "InstancesExport", serverIds: ids })}
          >
            {busy
              ? "Export in progress"
              : scope === "all"
                ? "Export all instances"
                : `Export ${count} selected ${count === 1 ? "instance" : "instances"}`}
          </Button>
        </div>
      }
    >
      <p className="text-sm text-kumo-subtle">
        Panel accounts, panel settings, older backups, and Java installations are excluded. Gate connections to
        unselected managed instances are omitted.
      </p>
      <ArchiveReview target={target} onChange={setTarget} />
      <QueryFeedback query={servers} />
      <QueryFeedback query={jobs} />
      {servers.isLoading ? (
        <Skeleton className="h-16" />
      ) : (
        servers.data && (
          <div className="flex flex-col gap-3">
            <SegmentedControl
              aria-label="Instances to export"
              value={scope}
              onValueChange={(values) => values[0] && setScope(values[0])}
              options={[
                { value: "all", label: "All instances" },
                { value: "selected", label: "Choose instances" },
              ]}
            />
            {scope === "all" && (
              <p className="text-sm text-kumo-subtle">
                {count} {count === 1 ? "instance" : "instances"} will be included.
              </p>
            )}
            {scope === "selected" && (
              <fieldset className="flex flex-col gap-2">
                <legend className="sr-only">Select instances</legend>
                <ul className="flex max-h-72 flex-col divide-y divide-kumo-hairline overflow-y-auto rounded-lg ring ring-kumo-hairline">
                  {servers.data.map((server) => (
                    <li key={server.id}>
                      <label className="flex cursor-pointer items-center gap-3 px-3 py-2.5 hover:bg-kumo-tint">
                        <Checkbox
                          aria-labelledby={`export-name-${server.id}`}
                          aria-describedby={`export-kind-${server.id}`}
                          checked={selectedIds.includes(server.id)}
                          onCheckedChange={(checked) =>
                            setSelected((ids) =>
                              checked
                                ? [...ids.filter((id) => id !== server.id), server.id]
                                : ids.filter((id) => id !== server.id)
                            )
                          }
                        />
                        <ServerAvatar server={server} className="size-6" />
                        <span className="flex min-w-0 flex-col">
                          <span
                            id={`export-name-${server.id}`}
                            className="truncate text-sm font-medium text-kumo-default"
                          >
                            {server.name}
                          </span>
                          <span id={`export-kind-${server.id}`} className="text-xs text-kumo-subtle">
                            {serverKindLabel(server.kind)} · {server.version}
                          </span>
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              </fieldset>
            )}
            {servers.data.length === 0 && (
              <p className="text-sm text-kumo-subtle">Create or import an instance before exporting.</p>
            )}
          </div>
        )
      )}
      {unavailable.length > 0 && (
        <p role="status" className="text-sm wrap-anywhere text-kumo-danger">
          Finish other work before export ·{" "}
          {unavailable
            .map(
              (server) =>
                `${server.name} (${server.recoveryRequired ? "recovery required" : (server.activeAction ?? server.state)})`
            )
            .join(", ")}
        </p>
      )}
      {active.map((job) => (
        <LinkButton key={job.id} href={`/activity?job=${job.id}`}>
          Export · {job.state} · {job.progress}%
        </LinkButton>
      ))}
      <div className="flex flex-col gap-3 border-t border-kumo-line pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-medium">Saved exports</h3>
          <Button size="sm" variant="ghost" onClick={() => void inventory.refetch()} loading={inventory.isFetching}>
            Refresh exports
          </Button>
        </div>
        <p className="text-sm text-kumo-subtle">
          Exports stay here until removed. Verification checks each file in a temporary directory and needs space for
          the expanded archive.
        </p>
        <SegmentedControl
          aria-label="Export availability"
          value={filter}
          onValueChange={(values) => {
            if (values[0]) {
              setFilter(values[0])
              setLimit(10)
            }
          }}
          options={[
            { value: "available", label: "Available" },
            { value: "missing", label: "Missing / removed" },
          ]}
        />
        <QueryFeedback query={inventory} title="Could not load saved exports" />
        {inventory.isLoading ? (
          <Skeleton className="h-16" />
        ) : catalog.length ? (
          <ul className="divide-y divide-kumo-line">
            {catalog.slice(0, limit).map((record) => {
              const checking = record.checkState === "Running" || record.checkState === "Queued"
              const missing = record.size == null
              const recreate =
                record.serverIds.length > 0 &&
                record.serverIds.every((id) => servers.data?.some((server) => server.id === id))
              return (
                <li key={record.id} className="grid min-w-0 gap-2 py-3 text-sm">
                  <p className="font-medium wrap-anywhere">{record.names.join(", ") || "Unknown selection"}</p>
                  <p className="text-kumo-subtle">
                    {formatDate(record.createdAt)} ·{" "}
                    {record.size == null ? "File unavailable" : formatBytes(record.size)}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    {missing ? (
                      recreate ? (
                        <Button
                          size="sm"
                          onClick={() =>
                            setTarget({
                              operation: record.type === "InstancesExport" ? "InstancesExport" : "ServerExport",
                              serverIds: record.serverIds,
                            })
                          }
                        >
                          Regenerate from current files
                        </Button>
                      ) : (
                        <span>Original selection unavailable</span>
                      )
                    ) : (
                      <>
                        <Badge variant={record.verifiedAt ? "success" : "neutral"}>
                          {record.verifiedAt
                            ? `Verified ${formatDate(record.verifiedAt)}`
                            : checking
                              ? "Verifying"
                              : record.checkState === "Failed"
                                ? "Verification failed"
                                : "Unverified"}
                        </Badge>
                        <LinkButton size="sm" href={api.exportDownloadUrl(record.id)} download>
                          Download {record.type === "InstancesExport" ? "instance" : "server"} export
                        </LinkButton>
                        <Button
                          size="sm"
                          disabled={check.isPending || checking}
                          onClick={() => check.mutate(record.id)}
                        >
                          Verify
                        </Button>
                        <Button
                          size="sm"
                          disabled={checking || cleanup.isPending}
                          variant="secondary-destructive"
                          onClick={() => {
                            cleanup.reset()
                            setRemoving(record)
                          }}
                        >
                          Delete
                        </Button>
                      </>
                    )}
                    {record.checkJobId && (
                      <LinkButton size="sm" variant="ghost" href={`/activity?job=${record.checkJobId}`}>
                        Verification log
                      </LinkButton>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        ) : (
          !inventory.isError && (
            <p className="text-sm text-kumo-subtle">
              {filter === "available" ? "No saved exports." : "No missing exports."}
            </p>
          )
        )}
        {catalog.length > limit && (
          <Button size="sm" onClick={() => setLimit((l) => l + 10)}>
            Show more
          </Button>
        )}
        {check.error && (
          <p role="alert" className="text-sm text-kumo-danger">
            {check.error.message}
          </p>
        )}
        <ConfirmDialog
          open={!!removing}
          onOpenChange={(open) => {
            if (!open) setRemoving(undefined)
          }}
          tone="danger"
          pending={cleanup.isPending}
          closeOnConfirm={false}
          title="Delete this export?"
          description={`${removing?.names.join(", ")} · ${formatDate(removing?.createdAt)} · ${formatBytes(removing?.size ?? 0)}. The retained backups are separate. The archive cannot be recovered from the job log.`}
          confirmLabel="Delete export"
          onConfirm={() => removing && cleanup.mutate(removing.id)}
        >
          {cleanup.error && <p role="alert">{cleanup.error.message}</p>}
        </ConfirmDialog>
      </div>
    </Section>
  )
}
