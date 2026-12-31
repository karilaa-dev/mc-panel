import type { ReactNode } from "react"
import { uptime, gib, processLimitMb } from "@/lib/server-display"
import { Link } from "react-router-dom"
import { useQuery } from "@tanstack/react-query"
import { cn } from "@cloudflare/kumo"
import { ArrowRightIcon, CopyIcon, CpuIcon, ExternalLinkIcon, HistoryIcon, MemoryIcon, Terminal2Icon, UsersIcon } from "@/components/icons"
import { ConsoleCommand } from "@/components/console-command"
import { QueryFeedback, Skeleton } from "@/components/feedback"
import { ServerAvatar } from "@/components/server-avatar"
import { StatusBadge } from "@/components/status-badge"
import { api } from "@/lib/api"
import type { ConsoleEventDto, ServerSummaryDto } from "@/lib/contracts"
import { serverKindLabel } from "@/lib/server-kind"
import { sanitizeTerminalText } from "@/lib/terminal-sanitize"
import { isConsoleError } from "@/lib/terminal-format"
import { copyText } from "@/lib/clipboard"
import valley from "@/assets/valley.png"
import faces from "@/assets/players.png"

type ServerProps = { server: ServerSummaryDto }
const panel = "flex min-w-0 flex-col rounded-2xl bg-kumo-base px-4 py-4 ring ring-kumo-line @3xl:px-5"
const link = "inline-flex shrink-0 items-center gap-1.5 text-sm font-medium text-kumo-link hover:underline"

function JoinAddress({ address }: { address: string }) {
  return (
    <button
      type="button"
      title="Copy join address"
      aria-label={`Copy join address ${address}`}
      className="mt-4 flex max-w-full cursor-pointer items-center gap-3 rounded-lg bg-slate-950/55 px-3 py-2 font-mono text-[13px] text-white ring ring-white/25 hover:bg-slate-950/80"
      onClick={(event) =>
        void copyText(address, "Join address copied", event.currentTarget.firstElementChild as HTMLElement)
      }
    >
      <span className="truncate select-text">{address}</span>
      <CopyIcon size={16} className="shrink-0" />
    </button>
  )
}

export function WorldBanner({ server, secondary = false }: ServerProps & { secondary?: boolean }) {
  const Title = secondary ? "p" : "h1"
  return (
    <div className="relative isolate flex min-h-44 flex-col items-start justify-center overflow-hidden rounded-2xl bg-slate-950 px-5 py-6 text-white @2xl:min-h-48 @3xl:min-h-[clamp(12rem,22cqw,16rem)] @3xl:px-8">
      <img
        src={valley}
        alt=""
        className="absolute inset-0 -z-20 size-full object-cover object-[77%_center] [image-rendering:pixelated]"
      />
      <div className="absolute inset-0 -z-10 bg-linear-to-r from-[#080f21]/95 via-[#0d1429]/50 to-transparent @2xl:via-30% @2xl:to-65%" />
      <div className="flex max-w-full flex-wrap items-center gap-x-4 gap-y-2">
        {server.iconRevision && <ServerAvatar server={server} className="size-10" />}
        <Title className="max-w-full text-[1.75rem] leading-tight font-semibold text-balance [overflow-wrap:anywhere] text-shadow-md text-shadow-slate-950/75 @2xl:text-4xl @5xl:text-[2.625rem]">
          {server.name}
        </Title>
        <span className="rounded-full bg-slate-950/70" data-mode="dark" style={{ colorScheme: "dark" }}>
          <StatusBadge state={server.state} />
        </span>
      </div>
      <p className="mt-1.5 text-sm font-medium [overflow-wrap:anywhere] text-slate-100">
        {serverKindLabel(server.kind)} {server.version}
        {server.kind !== "Gate" && server.javaMajor ? `   ·   Java ${server.javaMajor}` : null}
      </p>
      {server.resolvedConnectionAddress ? (
        <JoinAddress address={server.resolvedConnectionAddress} />
      ) : secondary || server.recoveryRequired ? null : (
        <a
          href="#connection"
          className="mt-4 inline-flex items-center gap-2 rounded-lg bg-slate-950/60 px-3 py-2 text-sm font-medium text-white ring ring-white/25 hover:underline"
        >
          Set join address <ArrowRightIcon size={16} />
        </a>
      )}
    </div>
  )
}

type Readings = NonNullable<ServerSummaryDto["samples"]>

function gapBetween(samples: Readings, i: number) {
  const prev = samples[i - 1]?.time
  const time = samples[i].time
  return !!(prev && time && Date.parse(time) - Date.parse(prev) > 12_500)
}

function Sparkline({
  samples,
  metric,
  color,
}: {
  samples: Readings
  metric: "players" | "cpu" | "memoryMb"
  color: string
}) {
  const values = samples.map((x) =>
    metric === "players"
      ? x.playerCountKnown === false
        ? null
        : x.players
      : x.runtimeMetricsKnown === false
        ? null
        : x[metric]
  )
  if (values.length < 2 || !values.some((v) => v != null)) return null
  const max = Math.max(1, ...values.map((v) => v ?? 0))
  const end = Date.parse(samples.at(-1)?.time ?? "")
  const path = values
    .map((v, i) => {
      if (v == null) return ""
      const time = Date.parse(samples[i].time ?? "")
      const x = Number.isFinite(end - time) ? Math.max(0, 1 - (end - time) / 180000) : i / (values.length - 1)
      const move = values[i - 1] == null || gapBetween(samples, i) ? "M" : "L"
      return `${move}${(x * 80).toFixed(2)} ${(29 - (v / max) * 26).toFixed(2)}`
    })
    .join(" ")
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 80 32"
      preserveAspectRatio="none"
      className={cn("hidden h-8 w-20 min-w-9 @min-[10rem]/metric:block", color)}
    >
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
        d={path}
      />
    </svg>
  )
}

function Metric({
  label,
  icon,
  value,
  suffix,
  children,
}: {
  label: string
  icon: ReactNode
  value: string | number
  suffix?: string
  children?: ReactNode
}) {
  return (
    <div className="@container/metric flex min-w-0 flex-col gap-2 border-kumo-line px-4 even:border-l @3xl:not-first:border-l @4xl:px-6">
      <dt className="flex items-center gap-2 text-sm text-kumo-subtle">
        {icon}
        {label}
      </dt>
      <dd className="flex min-h-8 items-center justify-between gap-2 tabular-nums">
        <span className="shrink-0 text-xl leading-tight font-semibold text-kumo-strong @min-[10rem]/metric:text-2xl">
          {value}
          {suffix && <span className="text-sm font-normal text-kumo-subtle">{suffix}</span>}
        </span>
        {children}
      </dd>
    </div>
  )
}

export function ServerMetrics({ server }: ServerProps) {
  const running = server.state === "Running"
  const samples = server.samples ?? []
  const gate = server.kind === "Gate"
  const limit = processLimitMb(server)
  const used = server.memoryUsedMb
  const available = server.runtimeMetricsKnown !== false
  const measured = samples.filter((x) => x.runtimeMetricsKnown !== false)
  const latest = samples.at(-1)?.time
  const gaps = samples.some(
    (x, i) => x.playerCountKnown === false || x.runtimeMetricsKnown === false || gapBetween(samples, i)
  )
  return (
    <dl
      aria-label="Server metrics"
      className="grid grid-cols-2 gap-y-4 rounded-2xl bg-kumo-base py-4 ring ring-kumo-line @3xl:grid-cols-[.9fr_1fr_1fr_1.15fr] @3xl:py-5"
    >
      <Metric
        label="Uptime"
        icon={<HistoryIcon size={18} />}
        value={running && available ? uptime(server.uptimeSeconds) : "—"}
      />
      <Metric
        label={gate ? "Connections" : "Players"}
        icon={<UsersIcon size={18} />}
        value={server.playerCountKnown === false ? "—" : server.playerCount}
        suffix={gate ? undefined : ` / ${server.maxPlayersKnown === false ? "—" : server.maxPlayers}`}
      >
        <Sparkline samples={samples} metric="players" color="text-kumo-success" />
      </Metric>
      <Metric label="CPU" icon={<CpuIcon size={18} />} value={available ? `${server.cpuPercent.toFixed(0)}%` : "—"}>
        <Sparkline samples={samples} metric="cpu" color="text-kumo-link" />
      </Metric>
      <Metric
        label="Memory"
        icon={<MemoryIcon size={18} />}
        value={!available ? "—" : limit != null || used < 1024 ? Math.round(used) : (used / 1024).toFixed(1)}
        suffix={!available ? undefined : limit != null ? ` / ${limit} MiB` : used < 1024 ? " MiB" : " GiB"}
      >
        <Sparkline samples={samples} metric="memoryMb" color="text-violet-600 dark:text-violet-400" />
      </Metric>
      {(running || server.playerCountKnown === false || samples.length > 0) && (
        <div className="col-span-full px-4 text-sm text-kumo-subtle">
          <dt className="sr-only">Metric availability</dt>
          <dd className="grid gap-1">
            {running && !available && (
              <p>
                CPU, process memory and uptime unavailable.
                {server.runtimeSampleTime &&
                  ` Last runtime report ${new Date(server.runtimeSampleTime).toLocaleTimeString()}.`}
              </p>
            )}
            {server.playerCountKnown === false ? (
              <p>{gate ? "Connection" : "Player"} count unavailable.</p>
            ) : (
              !gate && server.maxPlayersKnown === false && <p>Player limit unavailable.</p>
            )}
            {running && (
              <p>
                {limit != null
                  ? `Process budget ${limit} MiB · ${server.memoryEnforced ? "Enforced" : "Enforcement unconfirmed"}`
                  : server.kind === "Calcite"
                    ? `Live limit unavailable · Saved limit ${server.memoryMb} MiB`
                    : `Memory shows process use · Java heap limit ${gib(server.maximumHeapMemoryMb ?? server.memoryMb)}`}
                {server.kind === "Calcite" && limit != null && limit !== server.memoryMb &&
                  ` · After restart ${server.memoryMb} MiB`}
                {server.kind === "Velocity" && " · Capacity shown to players only"}
              </p>
            )}
            {samples.length > 0 ? (
              <p>
                {running ? "Recent activity" : "Last activity before shutdown"} · 3-minute window · {samples.length}{" "}
                {samples.length === 1 ? "sample" : "samples"}
                {latest && ` · Last sample ${new Date(latest).toLocaleTimeString()}`}
                {measured.length > 0 &&
                  ` · Peak CPU ${Math.max(...measured.map((x) => x.cpu)).toFixed(1)}% · Peak process memory ${Math.round(Math.max(...measured.map((x) => x.memoryMb)))} MiB`}
                {gaps && " · Gaps mark missing readings"}
              </p>
            ) : (
              running &&
              available &&
              server.runtimeSampleTime && (
                <p>Runtime updated {new Date(server.runtimeSampleTime).toLocaleTimeString()}</p>
              )
            )}
          </dd>
        </div>
      )}
    </dl>
  )
}

const logClock = new Intl.DateTimeFormat([], {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
})

function LogRow({ event }: { event: ConsoleEventDto }) {
  const line = sanitizeTerminalText(event.text).replace(
    /^\[\d\d:\d\d:\d\d(?: [^\]]+)?\]\s*(?:\[[^\]]+\/\w+\])?:?\s*/,
    ""
  )
  return (
    <li className="flex gap-3 leading-7">
      <time dateTime={event.timestamp} className="shrink-0 text-kumo-subtle">
        {logClock.format(new Date(event.timestamp))}
      </time>
      <span
        title={line}
        className={cn(
          "truncate",
          isConsoleError(event)
            ? "text-kumo-danger"
            : /^warn/i.test(event.level)
              ? "text-(--log-warning)"
              : event.stream === "system" && "text-(--log-info)"
        )}
      >
        {line}
      </span>
    </li>
  )
}

export function ConsolePreview({ server, stale }: ServerProps & { stale?: boolean }) {
  const query = useQuery({
    queryKey: ["console-preview", server.id],
    queryFn: ({ signal }) => api.recentConsole(server.id, signal),
    refetchInterval: ["Stopped", "Crashed", "Error"].includes(server.state) ? false : 15_000,
  })
  return (
    <section aria-label="Console preview" className={panel}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-kumo-line pb-3">
        <h2 className="flex items-center gap-2 text-lg font-semibold text-kumo-strong">
          <Terminal2Icon size={20} className="text-kumo-subtle" />
          Console
        </h2>
        <Link className={link} to={`/servers/${server.id}/console`}>
          Open console <ExternalLinkIcon size={16} />
        </Link>
      </div>
      <div className="flex min-h-28 flex-1 flex-col pt-3 @3xl:min-h-44">
        <QueryFeedback query={query} title="Console unavailable" />
        {query.isPending ? (
          <Skeleton className="h-24" />
        ) : query.data?.length ? (
          <ol className="font-mono text-[13px]">
            {query.data.map((event) => (
              <LogRow key={event.sequence} event={event} />
            ))}
          </ol>
        ) : (
          !query.isError && <p className="my-auto text-sm text-kumo-subtle">No console output yet.</p>
        )}
      </div>
      <ConsoleCommand key={server.id} server={server} stale={stale} compact />
    </section>
  )
}

export function OnlinePlayers({ server }: ServerProps) {
  const hasPlayers = server.state === "Running" && server.playerCountKnown !== false && server.playerCount > 0
  const query = useQuery({
    queryKey: ["players", server.id],
    queryFn: ({ signal }) => api.players(server.id, signal),
    enabled: hasPlayers,
    refetchInterval: 20_000,
  })
  const online = hasPlayers ? query.data?.filter((player) => player.online).slice(0, 5) : []
  return (
    <section aria-label="Online players" className={panel}>
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold text-kumo-strong">Online players</h2>
        {!server.recoveryRequired && (
          <Link className={link} to={`/servers/${server.id}/players`}>
            View all <ArrowRightIcon size={16} />
          </Link>
        )}
      </div>
      {hasPlayers && <QueryFeedback query={query} title="Players unavailable" />}
      {hasPlayers && query.isPending ? (
        <Skeleton className="mt-3 h-24" />
      ) : online?.length ? (
        <ul className="divide-y divide-kumo-hairline">
          {online.map((player) => {
            const face = Array.from(player.name).reduce((sum, c) => sum + c.charCodeAt(0), 0) % 8
            return (
              <li key={player.uuid ?? player.name} className="flex min-h-12 items-center gap-3 text-sm">
                <span
                  aria-hidden="true"
                  className="size-7 shrink-0 rounded-md bg-size-[800%_100%] [image-rendering:pixelated]"
                  style={{ backgroundImage: `url(${faces})`, backgroundPositionX: `${(face * 100) / 7}%` }}
                />
                <span className="truncate font-medium">{player.name}</span>
                <span className="ml-auto flex items-center gap-2 text-kumo-subtle">
                  {player.operator ? "Operator" : "Online"}
                  <i className="size-2 rounded-full bg-kumo-success" />
                </span>
              </li>
            )
          })}
        </ul>
      ) : (
        (!hasPlayers || !query.isError) && (
          <p className="my-auto py-4 text-sm text-kumo-subtle">
            {server.playerCountKnown === false
              ? "Player count unavailable."
              : server.playerCount > 0 && hasPlayers
                ? "The player list is still syncing."
                : "No players online."}
          </p>
        )
      )}
    </section>
  )
}
