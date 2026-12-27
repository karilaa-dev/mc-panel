import { useLiveUpdates } from "@/hooks/use-panel-updates"
import { copyText } from "@/lib/clipboard"
import { lazy, Suspense, useEffect, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { Link } from "react-router-dom"
import { Button, Input, LinkButton, Select } from "@cloudflare/kumo"
import {
  AlertTriangleFilledIcon,
  CopyIcon,
  CpuIcon,
  CubeIcon,
  DatabaseIcon,
  MemoryIcon,
  PlusIcon,
  RefreshIcon,
  Terminal2Icon,
} from "@/components/icons"
import { api } from "@/lib/api"
import { incidentDestination, incidentTitle, needsImmediateAction } from "@/lib/activity"
import { serverKindLabel } from "@/lib/server-kind"
import type { IncidentDto, ServerSummaryDto } from "@/lib/contracts"
import { EmptyState, QueryFeedback, SectionSkeleton, Skeleton } from "@/components/feedback"
import { Page } from "@/components/page"
import { Section, StatTile } from "@/components/section"
import { ServerAvatar } from "@/components/server-avatar"
import { StatusBadge } from "@/components/status-badge"

import { uptime, kindDescription, serverRam } from "@/lib/server-display"

const HostActivityChart = lazy(() =>
  import("@/components/host-activity-chart").then((module) => ({ default: module.HostActivityChart }))
)

function DeferredChart({ samples }: { samples: Array<{ time: string; cpu: number | null; memory: number | null }> }) {
  const mount = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined")
  useEffect(() => {
    if (visible || !mount.current) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setVisible(true)
      },
      { rootMargin: "180px" }
    )
    observer.observe(mount.current)
    return () => observer.disconnect()
  }, [visible])
  return (
    <div ref={mount} className="min-h-[260px]">
      {visible && <HostActivityChart samples={samples} />}
    </div>
  )
}

const gigabytes = (value: number) =>
  new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value / 1024 ** 3)
const usage = (used: number, total: number) => `${gigabytes(used)} / ${gigabytes(total)} GiB`
const orderItems = Object.entries({
  name: "Name",
  state: "Status",
  type: "Software",
  players: "Most online",
  ram: "Most RAM used",
  port: "Port",
}).map(([value, label]) => ({ value, label: "Sort by " + label }))
const priority = (a: IncidentDto, b: IncidentDto) =>
  Number(needsImmediateAction(b.code)) - Number(needsImmediateAction(a.code)) ||
  Date.parse(b.openedAt) - Date.parse(a.openedAt)

function IssueLinks({ open, serverId }: { open: IncidentDto[]; serverId?: string }) {
  if (!open.length) return null
  const first = open[0]
  const fix = incidentDestination(first)
  const urgent = open.filter((i) => needsImmediateAction(i.code)).length
  return (
    <div className="mt-1 grid gap-0.5 text-sm wrap-anywhere">
      {urgent > 0 && <strong className="text-kumo-danger">Act now · {urgent}</strong>}
      {fix ? (
        <Link className="inline-flex min-h-7 w-fit items-center text-kumo-link underline" to={fix.to}>
          {incidentTitle(first.code)}
        </Link>
      ) : (
        <span>{incidentTitle(first.code)}</span>
      )}
      <Link
        className="inline-flex min-h-7 w-fit items-center text-kumo-danger underline"
        to={serverId ? `/activity?server=${serverId}` : "/activity"}
      >
        {serverId ? `${open.length} open ${open.length === 1 ? "issue" : "issues"}` : "Review open panel incidents"}
      </Link>
    </div>
  )
}

function needsAttention(server: ServerSummaryDto) {
  return server.state === "Crashed" || server.state === "Error" || server.restartRequired || server.recoveryRequired
}

function ServerRow({ server, incidents }: { server: ServerSummaryDto; incidents: IncidentDto[] }) {
  const href = `/servers/${server.id}`
  return (
    <tr>
      <th scope="row" className="roster-identity font-normal">
        <div className="flex min-w-0 items-center gap-3">
          <ServerAvatar server={server} className="size-9" />
          <div className="min-w-0">
            <h3 className="text-base font-semibold [overflow-wrap:anywhere] text-kumo-strong">
              <Link
                to={href}
                className="rounded-xs hover:underline focus-visible:outline-2 focus-visible:outline-kumo-brand"
              >
                {server.name}
              </Link>
            </h3>
            <p className="text-sm [overflow-wrap:anywhere] text-kumo-subtle">{kindDescription(server)}</p>
          </div>
        </div>
      </th>
      <td className="roster-status">
        <StatusBadge state={server.state} />
        {server.recoveryRequired && <p className="text-sm text-kumo-danger">Recovery required</p>}
        <IssueLinks open={incidents} serverId={server.id} />
        {server.restartRequired && (
          <p className="mt-1 flex items-center gap-1.5 text-xs font-medium text-kumo-warning">
            <RefreshIcon size={14} className="shrink-0" aria-hidden="true" />
            Restart required
          </p>
        )}
      </td>
      <td className="roster-address">
        <span className="sr-only">Join address </span>
        {server.resolvedConnectionAddress ? (
          <button
            type="button"
            className="flex max-w-full cursor-pointer items-center gap-1 text-left text-kumo-link hover:underline"
            aria-label={`Copy join address ${server.resolvedConnectionAddress}`}
            onClick={(event) =>
              void copyText(
                server.resolvedConnectionAddress!,
                "Join address copied",
                event.currentTarget.firstElementChild as HTMLElement
              )
            }
          >
            <span className="font-mono text-[0.9em] wrap-anywhere select-all">{server.resolvedConnectionAddress}</span>
            <CopyIcon className="shrink-0" size={15} />
          </button>
        ) : (
          <span className="text-kumo-subtle">Unavailable</span>
        )}
      </td>
      <td className="roster-online">
        <span className="roster-label">{server.kind === "Gate" ? "Connections" : "Players"}</span>
        {server.playerCountKnown === false ? (
          "Unavailable"
        ) : server.kind === "Gate" ? (
          <>
            {server.playerCount}
            <span className="roster-wide-label"> connections</span>
          </>
        ) : (
          `${server.playerCount} / ${server.maxPlayersKnown === false ? "—" : server.maxPlayers}${server.kind === "Velocity" ? " displayed" : ""}`
        )}
      </td>
      <td className="roster-memory">
        <span className="roster-label">Server RAM</span>
        {serverRam(server)}
      </td>
      <td className="roster-uptime">
        <span className="roster-label">Uptime</span>
        {server.state === "Running" && server.runtimeMetricsKnown !== false ? uptime(server.uptimeSeconds) : "—"}
      </td>
      <td className="roster-action">
        <LinkButton
          href={`${href}/console`}
          size="sm"
          variant="secondary"
          icon={Terminal2Icon}
          aria-label={`Open console for ${server.name}`}
        >
          Console
        </LinkButton>
      </td>
    </tr>
  )
}

export function DashboardPage() {
  const serversQuery = useQuery({ queryKey: ["servers"], queryFn: api.servers })
  const live = useLiveUpdates()
  const incidentQuery = useQuery({ queryKey: ["incidents"], queryFn: api.incidents, refetchInterval: live ? 30_000 : 15_000 })
  const hostQuery = useQuery({
    queryKey: ["host"],
    queryFn: api.host,
    refetchInterval: live ? false : 10_000,
  })
  const { data: servers, isLoading: serversLoading } = serversQuery
  const { data: host, isLoading: hostLoading } = hostQuery
  const running = servers?.filter((server) => server.state === "Running").length ?? 0
  const [attentionOnly, setAttentionOnly] = useState(false)
  const [filter, setFilter] = useState("")
  const [sortBy, setSortBy] = useState("name")
  const [state, setState] = useState("")
  const [kind, setKind] = useState("")
  const selected = !!(filter || kind || state)
  const stateItems = [
    { value: "all", label: "All states" },
    ...Array.from(new Set([...(servers ?? []).map((s) => s.state), ...(state ? [state] : [])]))
      .sort()
      .map((value) => ({ value, label: value })),
  ]
  const kindItems = [
    { value: "all", label: "All software" },
    ...Array.from(new Set([...(servers ?? []).map((s) => s.kind), ...(kind ? [kind] : [])]))
      .sort()
      .map((value) => ({ value, label: serverKindLabel(value as ServerSummaryDto["kind"]) })),
  ]
  const open = [
    ...new Map(
      incidentQuery.data
        ?.filter((issue) => !issue.resolvedAt)
        .map((issue) => [`${issue.serverId}/${issue.code}`, issue])
    ).values(),
  ].sort(priority)
  const issues = new Map<string, IncidentDto[]>()
  for (const issue of open) {
    const id = issue.serverId ?? ""
    if (!issues.has(id)) issues.set(id, [])
    issues.get(id)!.push(issue)
  }
  const attention = servers?.filter((s) => needsAttention(s) || issues.has(s.id)) ?? []
  const visibleServers = (attentionOnly ? attention : servers)?.filter(
    (s) =>
      (!kind || s.kind === kind) &&
      (!state || s.state === state) &&
      [
        s.name,
        s.port,
        s.resolvedConnectionAddress,
        s.kind,
        s.version,
        s.state,
        s.restartRequired ? "restart required" : "",
      ]
        .join(" ")
        .toLowerCase()
        .includes(filter.trim().toLowerCase())
  )
  visibleServers?.sort((a, b) => {
    if (sortBy === "players")
      return (b.playerCountKnown === false ? -1 : b.playerCount) - (a.playerCountKnown === false ? -1 : a.playerCount)
    if (sortBy === "ram")
      return (
        (b.runtimeMetricsKnown === false ? -1 : b.memoryUsedMb) -
        (a.runtimeMetricsKnown === false ? -1 : a.memoryUsedMb)
      )
    if (sortBy === "port") return a.port - b.port
    if (sortBy === "state") return a.state.localeCompare(b.state)
    if (sortBy === "type") return a.kind.localeCompare(b.kind)
    return a.name.localeCompare(b.name, undefined, { numeric: true })
  })

  return (
    <Page
      title="Dashboard"
      actions={
        servers?.length === 0 ? undefined : (
          <LinkButton href="/create" variant="primary" icon={PlusIcon}>
            Create server
          </LinkButton>
        )
      }
    >
      <section aria-labelledby="servers-heading" className="@container flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-baseline gap-x-3">
            <h2 id="servers-heading" className="text-lg font-semibold text-kumo-strong">
              Servers
            </h2>
            {servers && servers.length > 0 && (
              <span className="text-sm text-kumo-subtle">
                {running} of {servers.length} running
              </span>
            )}
          </div>
          {(attention.length > 0 || attentionOnly) && (
            <Button
              size="sm"
              variant={attentionOnly ? "primary" : "secondary"}
              icon={AlertTriangleFilledIcon}
              aria-pressed={attentionOnly}
              onClick={() => setAttentionOnly(!attentionOnly)}
            >
              Needs attention ({attention.length})
            </Button>
          )}
        </div>
        <QueryFeedback query={serversQuery} />
        <QueryFeedback query={incidentQuery} title="Couldn’t check open incidents" />
        <IssueLinks open={issues.get("") ?? []} />
        {servers && servers.length > 0 && (
          <div className="grid min-w-0 items-end gap-2 @md:grid-cols-3 @4xl:grid-cols-[minmax(12rem,1fr)_9rem_10rem_12rem]">
            <div className="min-w-0 @md:col-span-3 @4xl:col-span-1 [&>*]:w-full">
              <Input
                type="search"
                className="w-full"
                aria-label="Filter servers"
                placeholder="Name, port or address"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </div>
            <Select
              aria-label="Filter by state"
              className="w-full min-w-0"
              items={stateItems}
              value={state || "all"}
              onValueChange={(v) => setState(v === "all" ? "" : (v ?? ""))}
            />
            <Select
              aria-label="Filter by software"
              className="w-full min-w-0"
              items={kindItems}
              value={kind || "all"}
              onValueChange={(v) => setKind(v === "all" ? "" : (v ?? ""))}
            />
            <Select
              aria-label="Sort servers by"
              className="w-full min-w-0"
              items={orderItems}
              value={sortBy}
              onValueChange={(v) => v && setSortBy(v)}
            />
          </div>
        )}
        {selected && servers && servers.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <span role="status" className="text-sm text-kumo-subtle">
              Showing {visibleServers?.length ?? 0} of {servers.length}
            </span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setFilter("")
                setKind("")
                setState("")
              }}
            >
              Clear filters
            </Button>
          </div>
        )}
        {serversQuery.isError && !servers ? null : serversLoading ? (
          <SectionSkeleton rows={3} header={false} />
        ) : visibleServers?.length ? (
          <div className="rounded-xl bg-kumo-base ring ring-kumo-line">
            <table aria-labelledby="servers-heading" className="server-roster">
              <thead>
                <tr>
                  <th scope="col">Server</th>
                  <th scope="col">Status</th>
                  <th scope="col">Join address</th>
                  <th scope="col">Online</th>
                  <th scope="col">Server RAM</th>
                  <th scope="col">Uptime</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {visibleServers.map((server) => (
                  <ServerRow key={server.id} server={server} incidents={issues.get(server.id) ?? []} />
                ))}
              </tbody>
            </table>
          </div>
        ) : selected ? (
          <EmptyState title="No matching servers" />
        ) : attentionOnly ? (
          <EmptyState
            title="No servers need attention"
            action={
              <Button size="sm" onClick={() => setAttentionOnly(false)}>
                Show all servers
              </Button>
            }
          />
        ) : (
          <EmptyState
            icon={<CubeIcon />}
            title="No servers yet"
            description="Create a Minecraft server or a proxy to get started."
            action={
              <LinkButton href="/create" variant="primary" icon={PlusIcon}>
                Create your first server
              </LinkButton>
            }
          />
        )}
      </section>
      <section aria-labelledby="host-heading" className="flex flex-col gap-3">
        <h2 id="host-heading" className="text-lg font-semibold text-kumo-strong">
          Host
        </h2>
        <div className="flex flex-col gap-4">
          <div aria-label="Host metrics" role="group" className="grid gap-3 @2xl:grid-cols-3">
            {hostQuery.isError && !host ? (
              <div className="col-span-full">
                <QueryFeedback query={hostQuery} />
              </div>
            ) : hostLoading ? (
              Array.from({ length: 3 }, (_, index) => <Skeleton key={index} className="h-[7.5rem]" />)
            ) : (
              <>
                <StatTile
                  label="Host CPU"
                  value={host?.cpuKnown === false ? "Unavailable" : `${host?.cpuPercent.toFixed(0) ?? 0}%`}
                  icon={CpuIcon}
                  progress={host?.cpuPercent ?? 0}
                />
                <StatTile
                  label="Host memory"
                  value={host?.memoryTotalBytes ? usage(host.memoryUsedBytes, host.memoryTotalBytes) : "Unavailable"}
                  icon={MemoryIcon}
                  progress={((host?.memoryUsedBytes ?? 0) / Math.max(host?.memoryTotalBytes ?? 1, 1)) * 100}
                />
                <StatTile
                  label="Panel disk"
                  value={host?.diskTotalBytes ? usage(host.diskUsedBytes, host.diskTotalBytes) : "Unavailable"}
                  icon={DatabaseIcon}
                  progress={((host?.diskUsedBytes ?? 0) / Math.max(host?.diskTotalBytes ?? 1, 1)) * 100}
                />
              </>
            )}
          </div>
          {host && <QueryFeedback query={hostQuery} />}
          <Section
            title="Host activity"
            description="CPU and memory over the last 15 minutes. History is kept in memory and resets when the panel restarts."
          >
            {host && (
              <p className="mb-2 text-sm text-kumo-subtle">
                Updated {new Date(host.sampleTime).toLocaleTimeString()} · {host.samples.length} samples
                {host.samples.some((s) => s.cpu != null) &&
                  ` · Peak CPU ${Math.max(...host.samples.map((s) => s.cpu ?? 0)).toFixed(1)}%`}
                {host.samples.some((s) => s.memory != null) &&
                  ` · Peak memory ${Math.max(...host.samples.map((s) => s.memory ?? 0)).toFixed(1)}%`}
                {host.samples.some((s) => s.cpu == null || s.memory == null) && " · Some readings unavailable"}
              </p>
            )}
            <Suspense fallback={<Skeleton className="h-[260px]" />}>
              {hostLoading ? <Skeleton className="h-[260px]" /> : <DeferredChart samples={host?.samples ?? []} />}
            </Suspense>
          </Section>
        </div>
      </section>
    </Page>
  )
}
