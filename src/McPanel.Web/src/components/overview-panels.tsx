import { useId, type ReactNode } from "react"
import { Link } from "react-router-dom"
import { useQuery } from "@tanstack/react-query"
import { cn } from "@cloudflare/kumo"
import { ArrowRightIcon, CopyIcon, CpuIcon, ExternalLinkIcon, HistoryIcon, MemoryIcon, Terminal2Icon, UsersIcon } from "@/components/icons"
import { ConsoleCommand } from "@/components/console-command"
import { QueryFeedback, Skeleton } from "@/components/feedback"
import { ServerAvatar } from "@/components/server-icon"
import { StatusBadge } from "@/components/status-badge"
import { api } from "@/lib/api"
import type { ConsoleEventDto, ServerSummaryDto } from "@/lib/contracts"
import { serverKindLabel } from "@/lib/server-kind"
import { sanitizeTerminalText } from "@/lib/terminal-sanitize"
import { isConsoleError } from "@/lib/terminal-format"
import { toast } from "@/lib/toast"
import valley from "@/assets/valley.png"
import faces from "@/assets/players.png"

type ServerProps = { server: ServerSummaryDto }
const panel = "flex min-w-0 flex-col rounded-2xl bg-kumo-base px-4 py-4 ring ring-kumo-line @3xl:px-5"
const link = "inline-flex shrink-0 items-center gap-1.5 text-sm font-medium text-kumo-link hover:underline"

function JoinAddress({ address }: { address: string }) {
  return <button type="button" title="Copy join address" aria-label={`Copy join address ${address}`}
    className="mt-4 flex max-w-full cursor-pointer items-center gap-3 rounded-lg bg-slate-950/55 px-3 py-2 font-mono text-[13px] text-white ring ring-white/25 hover:bg-slate-950/80"
    onClick={async (event) => {
      const label = event.currentTarget.firstElementChild!
      try {
        await navigator.clipboard.writeText(address)
        toast.success("Join address copied")
      } catch {
        // LAN HTTP origins often have no Clipboard API. Allow the native copy shortcut.
        const selection = window.getSelection()
        selection?.selectAllChildren(label)
        toast.message("Address selected. Use your device’s copy command.")
      }
    }}>
    <span className="truncate select-text">{address}</span><CopyIcon size={16} className="shrink-0" />
  </button>
}

export function WorldBanner({ server, secondary = false }: ServerProps & { secondary?: boolean }) {
  const Title = secondary ? "p" : "h1"
  return <div className="relative isolate flex min-h-44 flex-col items-start justify-center overflow-hidden rounded-2xl bg-slate-950 px-5 py-6 text-white @2xl:min-h-48 @3xl:min-h-[clamp(12rem,22cqw,16rem)] @3xl:px-8">
    <img src={valley} alt="" className="absolute inset-0 -z-20 size-full object-cover object-[77%_center] [image-rendering:pixelated]" />
    <div className="absolute inset-0 -z-10 bg-linear-to-r from-[#080f21]/95 via-[#0d1429]/50 to-transparent @2xl:via-30% @2xl:to-65%" />
    <div className="flex max-w-full flex-wrap items-center gap-x-4 gap-y-2">
      {server.iconRevision && <ServerAvatar server={server} className="size-10" />}
      <Title className="max-w-full text-[1.75rem] leading-tight font-semibold text-balance text-shadow-md text-shadow-slate-950/75 [overflow-wrap:anywhere] @2xl:text-4xl @5xl:text-[2.625rem]">{server.name}</Title>
      <span className="rounded-full bg-slate-950/70" data-mode="dark" style={{ colorScheme: "dark" }}><StatusBadge state={server.state} /></span>
    </div>
    <p className="mt-1.5 text-sm font-medium text-slate-100 [overflow-wrap:anywhere]">
      {serverKindLabel(server.kind)} {server.version}
      {server.kind !== "Gate" && server.javaMajor ? `   ·   Java ${server.javaMajor}` : null}
    </p>
    {server.resolvedConnectionAddress
      ? <JoinAddress address={server.resolvedConnectionAddress} />
      : secondary ? null : <a href="#connection" className="mt-4 inline-flex items-center gap-2 rounded-lg bg-slate-950/60 px-3 py-2 text-sm font-medium text-white ring ring-white/25 hover:underline">Set join address <ArrowRightIcon size={16} /></a>}
  </div>
}

function Sparkline({ values, color }: { values: number[]; color: string }) {
  const fill = useId()
  if (values.length < 2) return null
  const max = Math.max(1, ...values)
  const points = values.map((v, i) => `${i * 80 / (values.length - 1)},${29 - v / max * 26}`).join(" ")
  return <svg aria-hidden="true" viewBox="0 0 80 32" preserveAspectRatio="none" className={cn("hidden h-8 w-20 min-w-9 @min-[10rem]/metric:block", color)}>
    <defs><linearGradient id={fill} x2="0" y2="1">
      <stop stopColor="currentColor" stopOpacity=".24" /><stop offset="1" stopColor="currentColor" stopOpacity="0" />
    </linearGradient></defs>
    <polygon fill={`url(#${fill})`} points={`0,32 ${points} 80,32`} />
    <polyline fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" vectorEffect="non-scaling-stroke" points={points} />
  </svg>
}

function Metric({ label, icon, value, suffix, children }: {
  label: string; icon: ReactNode; value: string | number; suffix?: string; children?: ReactNode
}) {
  return <div className="@container/metric flex min-w-0 flex-col gap-2 px-4 even:border-l border-kumo-line @3xl:not-first:border-l @4xl:px-6">
    <dt className="flex items-center gap-2 text-sm text-kumo-subtle">{icon}{label}</dt>
    <dd className="flex min-h-8 items-center justify-between gap-2 tabular-nums">
      <span className="shrink-0 text-xl leading-tight font-semibold text-kumo-strong @min-[10rem]/metric:text-2xl">
        {value}{suffix && <span className="text-sm font-normal text-kumo-subtle">{suffix}</span>}
      </span>
      {children}
    </dd>
  </div>
}

function uptime(seconds: number) {
  const hours = Math.floor(seconds / 3600)
  if (hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h`
  if (hours) return `${hours}h ${Math.floor(seconds % 3600 / 60)}m`
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m`
}

export function ServerMetrics({ server }: ServerProps) {
  const running = server.state === "Running"
  const samples = running ? server.samples ?? [] : []
  const gate = server.kind === "Gate"
  const used = server.memoryUsedMb
  return <dl aria-label="Server metrics" className="grid grid-cols-2 gap-y-4 rounded-2xl bg-kumo-base py-4 ring ring-kumo-line @3xl:grid-cols-[.9fr_1fr_1fr_1.15fr] @3xl:py-5">
    <Metric label="Uptime" icon={<HistoryIcon size={18} />} value={running ? uptime(server.uptimeSeconds) : "—"} />
    <Metric label={gate ? "Connections" : "Players"} icon={<UsersIcon size={18} />} value={server.playerCount} suffix={gate ? undefined : ` / ${server.maxPlayers}`}>
      <Sparkline values={samples.map(x => x.players)} color="text-kumo-success" />
    </Metric>
    <Metric label="CPU" icon={<CpuIcon size={18} />} value={`${server.cpuPercent.toFixed(0)}%`}>
      <Sparkline values={samples.map(x => x.cpu)} color="text-kumo-link" />
    </Metric>
    {/* JVM heap settings are not a cap on the total process memory. Only Gate has a process budget. */}
    <Metric label="Memory" icon={<MemoryIcon size={18} />} value={gate || used < 1024 ? Math.round(used) : (used / 1024).toFixed(1)}
      suffix={gate ? ` / ${server.memoryMb} MiB` : used < 1024 ? " MiB" : " GiB"}>
      <Sparkline values={samples.map(x => x.memoryMb)} color="text-violet-600 dark:text-violet-400" />
    </Metric>
  </dl>
}

const logClock = new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })

function LogRow({ event }: { event: ConsoleEventDto }) {
  const line = sanitizeTerminalText(event.text).replace(/^\[\d\d:\d\d:\d\d(?: [^\]]+)?\]\s*(?:\[[^\]]+\/\w+\])?:?\s*/, "")
  return <li className="flex gap-3 leading-7">
    <time dateTime={event.timestamp} className="shrink-0 text-kumo-subtle">{logClock.format(new Date(event.timestamp))}</time>
    <span title={line} className={cn("truncate", isConsoleError(event) ? "text-kumo-danger" :
      /^warn/i.test(event.level) ? "text-(--log-warning)" : event.stream === "system" && "text-(--log-info)")}>{line}</span>
  </li>
}

export function ConsolePreview({ server }: ServerProps) {
  const query = useQuery({
    queryKey: ["console-preview", server.id], queryFn: () => api.recentConsole(server.id),
    refetchInterval: ["Stopped", "Crashed", "Error"].includes(server.state) ? false : 3_000,
  })
  return <section aria-label="Console preview" className={panel}>
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-kumo-line pb-3">
      <h2 className="flex items-center gap-2 text-lg font-semibold text-kumo-strong"><Terminal2Icon size={20} className="text-kumo-subtle" />Console</h2>
      <Link className={link} to={`/servers/${server.id}/console`}>Open console <ExternalLinkIcon size={16} /></Link>
    </div>
    <div className="flex min-h-28 flex-1 flex-col pt-3 @3xl:min-h-44">
      <QueryFeedback query={query} title="Console unavailable" />
      {query.isPending ? <Skeleton className="h-24" /> : query.data?.length
        ? <ol className="font-mono text-[13px]">{query.data.map(event => <LogRow key={event.sequence} event={event} />)}</ol>
        : !query.isError && <p className="my-auto text-sm text-kumo-subtle">No console output yet.</p>}
    </div>
    <ConsoleCommand key={server.id} server={server} compact />
  </section>
}

export function OnlinePlayers({ server }: ServerProps) {
  const hasPlayers = server.state === "Running" && server.playerCount > 0
  const query = useQuery({
    queryKey: ["players", server.id], queryFn: () => api.players(server.id), enabled: hasPlayers, refetchInterval: 5_000,
  })
  const online = hasPlayers ? query.data?.filter(player => player.online).slice(0, 5) : []
  return <section aria-label="Online players" className={panel}>
    <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-lg font-semibold text-kumo-strong">Online players</h2>
      <Link className={link} to={`/servers/${server.id}/players`}>View all <ArrowRightIcon size={16} /></Link>
    </div>
    {hasPlayers && <QueryFeedback query={query} title="Players unavailable" />}
    {hasPlayers && query.isPending ? <Skeleton className="mt-3 h-24" /> : online?.length
      ? <ul className="divide-y divide-kumo-hairline">
        {online.map(player => {
          const face = Array.from(player.name).reduce((sum, c) => sum + c.charCodeAt(0), 0) % 8
          return <li key={player.uuid ?? player.name} className="flex min-h-12 items-center gap-3 text-sm">
            <span aria-hidden="true" className="size-7 shrink-0 rounded-md bg-size-[800%_100%] [image-rendering:pixelated]"
              style={{ backgroundImage: `url(${faces})`, backgroundPositionX: `${face * 100 / 7}%` }} />
            <span className="truncate font-medium">{player.name}</span>
            <span className="ml-auto flex items-center gap-2 text-kumo-subtle">{player.operator ? "Operator" : "Online"}<i className="size-2 rounded-full bg-kumo-success" /></span>
          </li>
        })}
      </ul> : (!hasPlayers || !query.isError) && <p className="my-auto py-4 text-sm text-kumo-subtle">No players online.</p>}
  </section>
}
