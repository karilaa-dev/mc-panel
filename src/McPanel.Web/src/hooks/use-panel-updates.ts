import { createContext, useContext, useEffect, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import type { ServerSummaryDto } from "@/lib/contracts"
import { applyMetrics, panelEvents, type MetricsFrame } from "@/lib/panel-events"

export const LiveUpdates = createContext(false)
export const useLiveUpdates = () => useContext(LiveUpdates)

export function useServerInterval() {
  const live = useLiveUpdates()
  return (query: { state: { data?: ServerSummaryDto } }): number | false => {
    const server = query.state.data
    if (
      server?.activeJobId ||
      (server && ["Starting", "Stopping", "Installing", "Updating", "BackingUp"].includes(server.state))
    )
      return 3000
    // A healthy stream reconciles all active server queries together once per minute.
    return live ? false : server?.state === "Running" ? 10000 : 20000
  }
}

// The console owns its reconnect/catch-up protocol. All other routes share one
// visible-tab connection, with HTTP fallback until the next valid heartbeat.
export function usePanelUpdates(enabled: boolean) {
  const client = useQueryClient()
  const [live, setLive] = useState(false)
  useEffect(() => {
    if (!enabled) return
    const handlers = panelEvents(client)
    let disposed = false
    let attempt = 0
    let previouslyConnected = false
    let stop: (() => void) | undefined
    let connectionId = 0
    let retry: ReturnType<typeof setTimeout> | undefined
    let pulse: ReturnType<typeof setTimeout> | undefined
    let slow: ReturnType<typeof setInterval> | undefined

    function close() {
      connectionId++
      clearTimeout(retry)
      clearTimeout(pulse)
      clearInterval(slow)
      handlers.dispose()
      stop?.()
      stop = undefined
      if (!disposed) setLive(false)
    }

    function connect() {
      close()
      if (disposed || document.hidden || !navigator.onLine) return
      const id = connectionId
      const current = () => !disposed && connectionId === id
      const unavailable = () => {
        if (!current()) return
        close()
        const delay = [3000, 10000, 30000, 60000][Math.min(attempt++, 3)]
        retry = setTimeout(connect, delay)
      }
      void import("@microsoft/signalr")
        .then(({ HubConnectionBuilder, LogLevel }) => {
          if (!current()) return
          const socket = new HubConnectionBuilder()
            .withUrl("/hubs/panel?stream=summary")
            .configureLogging(LogLevel.None)
            .build()
          stop = () => {
            void socket.stop().catch(() => undefined)
          }
          socket.on("SessionRevoked", () => {
            if (!current()) return
            close()
            window.dispatchEvent(new Event("mcpanel-session-expired"))
          })
          socket.on("ServerStateChanged", ({ serverId }: { serverId: string }) => {
            if (current()) handlers.state(serverId)
          })
          socket.on("JobUpdated", (job) => {
            if (current()) handlers.job(job)
          })
          socket.on("MetricsSampled", (frame: MetricsFrame) => {
            if (!current()) return
            attempt = 0
            clearTimeout(pulse)
            pulse = setTimeout(unavailable, 20000)
            applyMetrics(client, frame)
            setLive(true)
          })
          socket.onclose(unavailable)
          return socket.start().then(() => {
            if (!current()) return
            pulse = setTimeout(unavailable, 20000)
            // Updating the cache with each sample resets React Query's timers.
            // Independently reconcile complete snapshots, even on a healthy stream.
            slow = setInterval(handlers.reconcile, 60000)
            if (attempt > 0 || previouslyConnected) handlers.reconcile()
            previouslyConnected = true
          })
        })
        .catch(unavailable)
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) connect()
    }
    document.addEventListener("visibilitychange", connect)
    window.addEventListener("offline", close)
    window.addEventListener("online", connect)
    window.addEventListener("pageshow", restore)
    window.addEventListener("pagehide", close)
    connect()
    return () => {
      disposed = true
      close()
      document.removeEventListener("visibilitychange", connect)
      window.removeEventListener("offline", close)
      window.removeEventListener("online", connect)
      window.removeEventListener("pageshow", restore)
      window.removeEventListener("pagehide", close)
    }
  }, [enabled, client])
  return enabled && live
}
