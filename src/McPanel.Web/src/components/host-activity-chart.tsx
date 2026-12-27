import { useId, useMemo, useState, type KeyboardEvent, type PointerEvent } from "react"
import { Button } from "@cloudflare/kumo"
import type { HostStatusDto } from "@/lib/contracts"

type Samples = HostStatusDto["samples"]
type Series = "cpu" | "memory"
const period = 15 * 60_000
const metrics = [
  { key: "cpu", name: "CPU", color: "text-kumo-link", dash: undefined },
  { key: "memory", name: "Memory", color: "text-kumo-success", dash: "5 3" },
] as const
const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
const clock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
})
const pct = (value: number | null) => (value == null ? "Unavailable" : value.toFixed(1) + "%")
const clamp = (n: number) => Math.min(100, Math.max(0, n))

function prepare(samples: Samples) {
  const end = Date.parse(samples.at(-1)?.time ?? "")
  const start = end - period
  const points = samples
    .map((s) => ({ ...s, ms: Date.parse(s.time) }))
    .filter((s) => s.ms >= start && s.ms <= end)
    .map((s) => ({ ...s, x: ((s.ms - start) / period) * 100 }))
  function path(key: Series) {
    let last = Number.NEGATIVE_INFINITY
    const data: string[] = []
    for (const point of points) {
      const value = point[key]
      if (value == null) {
        last = Number.NEGATIVE_INFINITY
        continue
      }
      // The sampler runs every five seconds. Missing samples do not imply zero usage.
      const move = point.ms - last > 12_500 ? "M" : "L"
      data.push(move + point.x.toFixed(3) + " " + (100 - clamp(value)).toFixed(2))
      last = point.ms
    }
    return data.join(" ")
  }
  return { start, points, cpu: path("cpu"), memory: path("memory") }
}

export function HostActivityChart({ samples }: { samples: Samples }) {
  const chart = useMemo(() => prepare(samples), [samples])
  const [hidden, setHidden] = useState<Series>()
  const [cursor, setCursor] = useState<number>()
  const help = useId()
  const { points, start } = chart
  if (!points.length)
    return (
      <div className="grid min-h-56 place-items-center text-sm text-kumo-subtle">
        Waiting for the first host reading…
      </div>
    )
  const last = points.length - 1
  const index =
    cursor == null
      ? last
      : Math.max(
          0,
          points.findIndex((p) => p.ms >= cursor)
        )
  const point = points[index]
  function seek(event: PointerEvent<HTMLDivElement>) {
    if (event.type === "pointermove" && event.pointerType !== "mouse" && !event.buttons) return
    const box = event.currentTarget.getBoundingClientRect()
    const target = start + (period * clamp((100 * (event.clientX - box.left)) / box.width)) / 100
    const nearest = points.reduce((best, p) => (Math.abs(p.ms - target) < Math.abs(best.ms - target) ? p : best))
    setCursor(nearest.ms)
  }
  function step(event: KeyboardEvent<HTMLDivElement>) {
    const next = (
      {
        ArrowLeft: index - 1,
        ArrowDown: index - 1,
        ArrowRight: index + 1,
        ArrowUp: index + 1,
        PageDown: index - 12,
        PageUp: index + 12,
        Home: 0,
        End: last,
        Escape: last,
      } as Record<string, number>
    )[event.key]
    if (next === undefined) return
    event.preventDefault()
    setCursor(next >= last ? undefined : points[Math.max(0, next)].ms)
  }
  return (
    <div role="group" aria-label="Host CPU and memory over 15 minutes" className="@container/plot text-sm tabular-nums">
      <div className="mb-5 flex flex-wrap items-center gap-1">
        {metrics.map(({ key, name, color, dash }) => (
          <Button
            key={key}
            size="sm"
            variant={hidden === key ? "ghost" : "secondary"}
            aria-label={name + " series"}
            aria-pressed={hidden !== key}
            onClick={() => setHidden(hidden === key ? undefined : key)}
          >
            <svg width="16" height="6" aria-hidden="true" className={color}>
              <path d="M0 3 H16" stroke="currentColor" strokeWidth="2.5" strokeDasharray={dash} />
            </svg>
            {name} {hidden !== key && pct(point[key])}
          </Button>
        ))}
        <time className="ml-auto px-1 text-xs text-kumo-subtle" dateTime={point.time}>
          {clock.format(point.ms)}
        </time>
      </div>
      <div className="mr-4 ml-11">
        <div
          className="relative h-40 cursor-crosshair touch-pan-y rounded-xs focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:ring-offset-4 focus-visible:outline-none"
          tabIndex={0}
          role="slider"
          aria-label="Host reading"
          aria-valuemin={1}
          aria-valuemax={points.length}
          aria-valuenow={index + 1}
          aria-valuetext={`${clock.format(point.ms)}, CPU ${pct(point.cpu)}, memory ${pct(point.memory)}`}
          aria-describedby={help}
          onPointerDown={seek}
          onPointerMove={seek}
          onPointerLeave={(e) => {
            if (e.pointerType === "mouse") setCursor(undefined)
          }}
          onKeyDown={step}
          onBlur={() => setCursor(undefined)}
        >
          {[100, 75, 50, 25, 0].map((level) => (
            <div
              key={level}
              aria-hidden="true"
              className="absolute inset-x-0 border-t border-dashed border-kumo-line"
              style={{ top: 100 - level + "%" }}
            >
              <span className="absolute right-full -translate-y-1/2 pr-2 text-xs text-kumo-subtle">{level}%</span>
            </div>
          ))}
          <svg
            viewBox="0 0 100 100"
            aria-hidden="true"
            preserveAspectRatio="none"
            className="absolute inset-0 size-full overflow-visible"
          >
            {metrics.map(
              ({ key, color, dash }) =>
                hidden !== key && (
                  <path
                    key={key}
                    className={color}
                    d={chart[key]}
                    stroke="currentColor"
                    strokeDasharray={dash}
                    fill="none"
                    strokeWidth="2"
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    vectorEffect="non-scaling-stroke"
                  />
                )
            )}
          </svg>
          {cursor != null && (
            <span className="absolute inset-y-0 border-l border-kumo-control" style={{ left: point.x + "%" }} />
          )}
          {metrics.map(
            ({ key, color }) =>
              hidden !== key &&
              point[key] != null && (
                <span
                  key={key}
                  className={`absolute size-2 -translate-1/2 rounded-full bg-current ring-2 ring-kumo-base ${color}`}
                  style={{ top: 100 - clamp(point[key]) + "%", left: point.x + "%" }}
                />
              )
          )}
        </div>
        <div aria-hidden="true" className="relative mt-2 h-5 text-xs text-kumo-subtle">
          {[0, 1, 2, 3].map((n) => (
            <span
              key={n}
              className={`absolute -translate-x-1/2 ${n === 1 || n === 2 ? "hidden @xs/plot:block" : ""}`}
              style={{ left: (n * 100) / 3 + "%" }}
            >
              {time.format(start + (n * period) / 3)}
            </span>
          ))}
        </div>
      </div>
      <p id={help} className="mt-1 text-xs text-kumo-subtle">
        Touch the chart or use the arrow keys to inspect a reading. End returns to the latest.
      </p>
    </div>
  )
}
