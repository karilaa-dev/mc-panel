import { useRef, useState, type FormEvent } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { InputGroup } from "@cloudflare/kumo"
import { ArrowUpIcon, ChevronRightIcon, SendIcon, Terminal2Icon } from "@/components/icons"
import { api } from "@/lib/api"
import type { ServerSummaryDto } from "@/lib/contracts"
import { toast } from "@/lib/toast"

export function ConsoleCommand({ server, compact = false }: { server?: ServerSummaryDto; compact?: boolean }) {
  const queryClient = useQueryClient()
  const commandHistoryRef = useRef<string[]>([])
  const historyIndexRef = useRef(0)
  const [command, setCommand] = useState("")
  const sendCommand = useMutation({
    mutationFn: ({ id, value }: { id: string; value: string }) => api.command(id, value),
    onSuccess: (_, { id, value }) => {
      commandHistoryRef.current = [...commandHistoryRef.current.filter((item) => item !== value), value].slice(-50)
      historyIndexRef.current = commandHistoryRef.current.length
      setCommand("")
      void queryClient.invalidateQueries({ queryKey: ["console-preview", id] })
    },
    onError: (error) => toast.error(error.message),
  })

  function submit(event: FormEvent) {
    event.preventDefault()
    const value = command.trim()
    if (sendCommand.isPending || server?.kind === "Gate" || server?.state !== "Running" || !value || value.length > 4096 || /[\r\n]/.test(value)) return
    sendCommand.mutate({ id: server.id, value })
  }

  function moveHistory(direction: -1 | 1) {
    const history = commandHistoryRef.current
    historyIndexRef.current = Math.max(0, Math.min(history.length, historyIndexRef.current + direction))
    setCommand(history[historyIndexRef.current] ?? "")
  }

  const isGate = server?.kind === "Gate"
  const canSendCommand = !isGate && server?.state === "Running"
  const commandHint = !server
    ? "Commands are unavailable while the server state loads."
    : canSendCommand
      ? undefined
      : "Start the server before sending console commands."

  if (isGate) return null
  const commandExample = server?.kind === "Velocity" ? "Enter a Velocity command, such as glist" : "Enter a Minecraft command without /"
  return <form className={compact ? "mt-auto pt-3" : undefined} onSubmit={submit}>
    <InputGroup disabled={sendCommand.isPending || !canSendCommand}>
      <InputGroup.Addon>{compact ? <ChevronRightIcon className="text-kumo-link" /> : <Terminal2Icon className="text-kumo-subtle" />}</InputGroup.Addon>
      <InputGroup.Input
        aria-label="Console command"
        className="font-mono"
        placeholder={!canSendCommand ? "Start the server to send commands" : compact ? "Type a command…" : commandExample}
        value={command}
        maxLength={4096}
        title={commandHint}
        onChange={(event) => setCommand(event.target.value.replace(/[\r\n]/g, ""))}
        onKeyDown={(event) => {
          if (event.key === "ArrowUp") { event.preventDefault(); moveHistory(-1) }
          if (event.key === "ArrowDown") { event.preventDefault(); moveHistory(1) }
        }}
      />
      <InputGroup.Addon align="end">
        <InputGroup.Button type="submit" shape="square" aria-label="Send command" disabled={!canSendCommand || !command.trim() || sendCommand.isPending} loading={sendCommand.isPending} variant={compact ? "primary" : undefined} icon={compact ? ArrowUpIcon : SendIcon} />
      </InputGroup.Addon>
    </InputGroup>
  </form>
}
