import { copyText } from "@/lib/clipboard"
import { isTerminalJob } from "@/lib/job-lifecycle"
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react"
import { HubConnectionBuilder, LogLevel } from "@microsoft/signalr"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Link, useParams } from "react-router-dom"
import { Badge, Button, DropdownMenu, InputGroup, Switch } from "@cloudflare/kumo"
import { CopyIcon, DotsIcon, SearchIcon, TrashIcon } from "@/components/icons"
import { api } from "@/lib/api"
import { isConsoleError } from "@/lib/terminal-format"
import { toast } from "@/lib/toast"
import type { ConsoleEventDto, HostStatusDto, JobDto, ServerSummaryDto } from "@/lib/contracts"
import { QueryFeedback, Skeleton } from "@/components/feedback"
import { Modal } from "@/components/modal"
import { ConsoleCommand } from "@/components/console-command"
import type { TerminalHandle } from "@/components/terminal-view"

const consolePhaseLabels = {
  connecting: "Connecting",
  catchingUp: "Catching up",
  live: "Live",
  reconnecting: "Reconnecting",
  closed: "Disconnected",
}
type ConsolePhase = keyof typeof consolePhaseLabels

const TerminalView = lazy(() =>
  import("@/components/terminal-view").then((module) => ({ default: module.TerminalView }))
)

const initialConnectionRetryDelays = [0, 2_000, 5_000, 10_000] as const

export function ConsolePage() {
  const { serverId = "" } = useParams()
  return <ConsoleSession key={serverId} serverId={serverId} />
}

function ConsoleSession({ serverId }: { serverId: string }) {
  const queryClient = useQueryClient()
  const [connectionPhase, setConnectionPhase] = useState<ConsolePhase>("connecting")
  const server = useQuery({
    queryKey: ["server", serverId],
    queryFn: ({ signal }) => api.server(serverId, signal),
    refetchInterval: connectionPhase === "live" ? 30_000 : 5_000,
  })
  const terminalRef = useRef<TerminalHandle | undefined>(undefined)
  const events = useRef<ConsoleEventDto[]>([])
  const sequenceRef = useRef(0)
  const filterRef = useRef(false)
  const retryHistory = useRef<() => void>(() => undefined)
  const [search, setSearch] = useState("")
  const [noMatch, setNoMatch] = useState(false)
  const [incomplete, setIncomplete] = useState(false)
  const [pruned, setPruned] = useState(false)
  const [older, setOlder] = useState(false)
  const [errorsOnly, setErrorsOnly] = useState(false)
  const [manualCopy, setManualCopy] = useState("")

  const repaint = useCallback((prepend = false) => {
    const terminal = terminalRef.current
    if (!terminal) return
    const visible = filterRef.current ? events.current.filter(isConsoleError) : events.current
    terminal.replace(visible, prepend)
  }, [])

  const writeEvents = useCallback(
    (batch: ConsoleEventDto[], prepend = false) => {
      const lines = events.current
      const last = lines.at(-1)?.sequence ?? 0
      const incoming = batch.filter((event) => event.serverId === serverId).sort((a, b) => a.sequence - b.sequence)
      if (!incoming.length) return
      if (incoming[0].sequence <= last) {
        // Delayed history or a repeated live batch can overlap the displayed range.
        const merged = new Map(lines.map((line) => [line.sequence, line]))
        for (const line of incoming) merged.set(line.sequence, line)
        if (merged.size === lines.length) return
        events.current = [...merged.values()].sort((a, b) => a.sequence - b.sequence).slice(-10_000)
        repaint(prepend)
      } else {
        for (const line of incoming) {
          if (line.sequence === lines.at(-1)?.sequence) continue
          lines.push(line)
          if (!filterRef.current || isConsoleError(line)) terminalRef.current?.write(line)
        }
        if (lines.length > 10_000) lines.splice(0, lines.length - 10_000)
      }
      if (events.current.length >= 10_000) setOlder(false)
    },
    [serverId, repaint]
  )

  const loadOlder = useMutation({
    mutationFn: (before: number) => api.earlierConsole(serverId, before),
    onSuccess: (batch, before) => {
      if (events.current[0]?.sequence !== before) return
      writeEvents(batch, true)
      setOlder(batch.length === 2_000 && batch[0].sequence > 1 && events.current.length < 10_000)
    },
    onError: (error) => toast.error(error.message),
  })

  useEffect(() => {
    let phase: ConsolePhase = "connecting"
    // Each disconnect invalidates any backlog request still completing for the old connection.
    let generation = 0
    const closed = () => phase === "closed"
    const transition = (next: ConsolePhase) => {
      phase = next
      setConnectionPhase(next)
    }
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let releaseRetryDelay: (() => void) | undefined
    let stopRequested = false
    const bufferedLiveEvents: ConsoleEventDto[] = []
    const connection = new HubConnectionBuilder()
      .withUrl("/hubs/panel")
      .withAutomaticReconnect([0, 2_000, 5_000, 10_000])
      .configureLogging(LogLevel.Warning)
      .build()
    const stopConnection = () => {
      if (stopRequested) return Promise.resolve()
      stopRequested = true
      return connection.stop()
    }
    const cancelRetryDelay = () => {
      if (retryTimer !== undefined) clearTimeout(retryTimer)
      retryTimer = undefined
      const release = releaseRetryDelay
      releaseRetryDelay = undefined
      release?.()
    }
    const waitForRetry = (attempt: number) => {
      const delay = initialConnectionRetryDelays[Math.min(attempt, initialConnectionRetryDelays.length - 1)]
      if (closed() || delay === 0) return Promise.resolve()
      return new Promise<void>((resolve) => {
        const finish = () => {
          retryTimer = undefined
          releaseRetryDelay = undefined
          resolve()
        }
        releaseRetryDelay = finish
        retryTimer = setTimeout(finish, delay)
      })
    }
    const startWithRetry = async () => {
      let attempt = 0
      while (!closed()) {
        await waitForRetry(attempt)
        if (closed()) return false
        try {
          await connection.start()
          return !closed()
        } catch {
          attempt += 1
        }
      }
      return false
    }
    let historyFailed = false
    const catchUp = async (attempt: number) => {
      try {
        let more = true
        while (more && !closed() && attempt === generation) {
          const after = sequenceRef.current
          const batch = await api.consoleBacklog(serverId, after)
          if (closed() || attempt !== generation) return
          if (after && !batch.some((line) => line.sequence === after)) setPruned(true)
          if (!after) setOlder(batch.length === 2_000 && batch[0].sequence > 1)
          const newest = batch.at(-1)?.sequence ?? after
          writeEvents(batch.filter((line) => line.sequence > after))
          sequenceRef.current = Math.max(after, newest)
          more = after > 0 && batch.length === 2_000 && newest > after
        }
        historyFailed = false
        setIncomplete(false)
      } catch {
        if (closed() || attempt !== generation) return
        historyFailed = true
        setIncomplete(true)
      }
    }
    const receive = (batch: ConsoleEventDto[]) => {
      writeEvents(batch)
      // After a failed read keep the last confirmed cursor. A later retry can fill in
      // missing history even if live output has already advanced beyond that cursor.
      if (!historyFailed) {
        for (const line of batch)
          if (line.serverId === serverId) sequenceRef.current = Math.max(sequenceRef.current, line.sequence)
      }
    }
    const finishCatchUp = async () => {
      const attempt = ++generation
      transition("catchingUp")
      await catchUp(attempt)
      if (closed() || generation !== attempt) return
      receive(bufferedLiveEvents.splice(0))
      transition("live")
    }
    retryHistory.current = () => {
      if (phase === "live") void finishCatchUp()
    }
    connection.on("ConsoleBatch", (batch: ConsoleEventDto[]) => {
      if (closed()) return
      if (phase === "live") receive(batch)
      else {
        for (const line of batch) if (line.serverId === serverId) bufferedLiveEvents.push(line)
        if (bufferedLiveEvents.length > 10_000) bufferedLiveEvents.splice(0, bufferedLiveEvents.length - 10_000)
      }
    })
    connection.on("ServerStateChanged", () => {
      if (closed()) return
      void queryClient.invalidateQueries({ queryKey: ["server", serverId] })
      void queryClient.invalidateQueries({ queryKey: ["servers"] })
    })
    connection.on("MetricsUpdated", (metrics: { host: HostStatusDto; servers: ServerSummaryDto[] }) => {
      if (closed()) return
      queryClient.setQueryData(["host"], metrics.host)
      queryClient.setQueryData(["servers"], metrics.servers)
      const currentServer = metrics.servers.find((item) => item.id === serverId)
      // The roster omits detail-only fields. Keep the banner and charts stable between detail polls.
      if (currentServer)
        queryClient.setQueryData<ServerSummaryDto>(["server", serverId], (detail) => ({
          ...currentServer,
          javaMajor: detail?.javaMajor,
          samples: detail?.samples,
        }))
    })
    connection.on("JobUpdated", (job: JobDto) => {
      if (closed() || !isTerminalJob(job.state)) return
      void queryClient.invalidateQueries({ queryKey: ["server", serverId] })
      void queryClient.invalidateQueries({ queryKey: ["servers"] })
    })
    connection.on("SessionRevoked", () => {
      if (closed()) return
      transition("closed")
      cancelRetryDelay()
      void (async () => {
        await stopConnection().catch(() => undefined)
        window.dispatchEvent(new Event("mcpanel-session-expired"))
      })()
    })
    connection.onreconnecting(() => {
      if (closed()) return
      generation++
      transition("reconnecting")
    })
    connection.onclose(() => {
      if (closed()) return
      generation++
      transition("reconnecting")
      void (async () => {
        if (await startWithRetry()) await finishCatchUp()
      })()
    })
    connection.onreconnected(() => {
      if (!closed()) void finishCatchUp()
    })
    void (async () => {
      await catchUp(generation)
      if (closed()) return
      if (await startWithRetry()) await finishCatchUp()
    })()
    return () => {
      phase = "closed"
      cancelRetryDelay()
      void stopConnection().catch(() => undefined)
    }
  }, [queryClient, serverId, writeEvents])

  const onTerminalReady = useCallback((terminal: TerminalHandle) => {
    terminalRef.current = terminal
    for (const line of events.current) if (!filterRef.current || isConsoleError(line)) terminal.write(line)
  }, [])

  const isGate = server.data?.kind === "Gate"
  const find = (backwards = false) => {
    const result = terminalRef.current?.search(search, backwards)
    setNoMatch(Boolean(search) && !result)
  }
  function copy(scope: "selection" | "visible") {
    const text = terminalRef.current?.text(scope)
    if (!text) {
      toast.message(
        scope === "selection" ? "Select some output first or copy visible lines." : "No visible output to copy."
      )
      return
    }
    void copyText(text, "Console output copied", () => setManualCopy(text))
  }
  const status =
    connectionPhase === "live" && incomplete ? "Connected · History incomplete" : consolePhaseLabels[connectionPhase]
  return (
    <div className="console-workspace mx-auto flex w-full max-w-[1400px] min-w-0 flex-1 flex-col gap-2 p-3 sm:px-6 sm:py-4 lg:px-10">
      <h1 className="sr-only">Console</h1>
      <QueryFeedback query={server} />
      <section
        aria-labelledby="output-title"
        className="flex min-h-0 flex-1 flex-col gap-2 rounded-xl bg-kumo-base p-3 ring ring-kumo-line"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <h2 id="output-title" className="text-base font-semibold text-kumo-strong">
            {isGate ? "Gate output" : "Server output"}
          </h2>
          <div className="flex flex-wrap items-center gap-2" role="status">
            {older && (
              <Button
                size="sm"
                variant="ghost"
                loading={loadOlder.isPending}
                onClick={() => loadOlder.mutate(events.current[0].sequence)}
              >
                Load older
              </Button>
            )}
            <Badge variant={connectionPhase === "live" && !incomplete ? "success" : "warning"} appearance="dot">
              {status}
            </Badge>
            {incomplete && (
              <Button size="sm" disabled={connectionPhase !== "live"} onClick={() => retryHistory.current()}>
                Retry history
              </Button>
            )}
          </div>
        </div>
        {pruned && (
          <p role="status" className="text-sm text-kumo-warning">
            Some earlier output is no longer retained.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <InputGroup className="min-w-28 flex-1 sm:max-w-md" size="sm">
            <InputGroup.Addon>
              <SearchIcon className="text-kumo-subtle" />
            </InputGroup.Addon>
            <InputGroup.Input
              aria-label="Search console"
              placeholder="Search output"
              value={search}
              onChange={(event) => {
                setSearch(event.target.value)
                setNoMatch(false)
                if (!event.target.value) terminalRef.current?.search("")
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return
                if (event.key === "Enter" && search) {
                  event.preventDefault()
                  find(event.shiftKey)
                }
              }}
            />
            {search && (
              <InputGroup.Addon align="end">
                <InputGroup.Button aria-label="Previous match" onClick={() => find(true)}>
                  ↑
                </InputGroup.Button>
                <InputGroup.Button aria-label="Next match" onClick={() => find()}>
                  ↓
                </InputGroup.Button>
                <InputGroup.Button
                  aria-label="Clear search"
                  onClick={() => {
                    setSearch("")
                    setNoMatch(false)
                    terminalRef.current?.search("")
                  }}
                >
                  ×
                </InputGroup.Button>
              </InputGroup.Addon>
            )}
          </InputGroup>
          <label className="flex cursor-pointer items-center gap-1.5 text-sm text-kumo-default">
            <Switch
              size="sm"
              aria-label="Errors only"
              checked={errorsOnly}
              onCheckedChange={(value) => {
                filterRef.current = value
                setErrorsOnly(value)
                setNoMatch(false)
                repaint()
              }}
            />
            Errors only
          </label>
          <DropdownMenu>
            <DropdownMenu.Trigger
              render={<Button size="sm" shape="square" variant="ghost" icon={DotsIcon} aria-label="Console actions" />}
            />
            <DropdownMenu.Content align="end">
              <DropdownMenu.Item icon={CopyIcon} onClick={() => copy("selection")}>
                Copy selection
              </DropdownMenu.Item>
              <DropdownMenu.Item icon={CopyIcon} onClick={() => copy("visible")}>
                Copy visible lines
              </DropdownMenu.Item>
              <DropdownMenu.Item
                icon={TrashIcon}
                onClick={() => {
                  terminalRef.current?.clear()
                  events.current = []
                  setOlder(false)
                  setNoMatch(false)
                }}
              >
                Clear view
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu>
          {noMatch && (
            <span className="text-sm text-kumo-subtle" role="status">
              No match in the displayed output
            </span>
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-hidden rounded-lg border border-kumo-line p-2">
          <Suspense fallback={<Skeleton className="h-full" />}>
            <TerminalView
              onReady={onTerminalReady}
              label={
                isGate
                  ? "Gate proxy console output"
                  : server.data?.kind === "Velocity"
                    ? "Velocity proxy console output"
                    : "Minecraft server console output"
              }
            />
          </Suspense>
        </div>
      </section>
      {server.data?.recoveryRequired ? (
        <p role="status" className="text-sm text-kumo-subtle">
          Read-only during recovery.{" "}
          <Link className="text-kumo-link underline" to={`/servers/${serverId}`}>
            Review the lock
          </Link>
        </p>
      ) : (
        <ConsoleCommand key={serverId} server={server.data} stale={server.isError} />
      )}
      <Modal
        open={!!manualCopy}
        onOpenChange={(open) => {
          if (!open) setManualCopy("")
        }}
        title="Copy console output"
        description="Use your device’s copy command for the selected text."
      >
        <textarea
          readOnly
          autoFocus
          aria-label="Selected console output"
          className="min-h-40 rounded-lg bg-kumo-recessed p-3 font-mono text-sm"
          value={manualCopy}
          onFocus={(e) => e.currentTarget.select()}
        />
      </Modal>
    </div>
  )
}
