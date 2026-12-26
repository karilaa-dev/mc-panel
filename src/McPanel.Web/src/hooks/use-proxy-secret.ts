import { useEffect, useRef, useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { api } from "@/lib/api"
import { copyText } from "@/lib/clipboard"
import { toast } from "@/lib/toast"

export function useProxySecret(serverId: string, kind: "velocity" | "bungeeguard" | "native") {
  const client = useQueryClient()
  const [secret, setSecret] = useState<string>()
  const [changed, setChanged] = useState(false)
  const sequence = useRef(0)
  const key = kind === "native" ? "velocity" : "gate"
  function hide() {
    sequence.current++
    setSecret(undefined)
  }
  useEffect(() => {
    if (!secret) return
    const timeout = window.setTimeout(hide, 30000)
    return () => window.clearTimeout(timeout)
  }, [secret])
  useEffect(() => {
    const cancel = () => {
      sequence.current += 1
    }
    const onVisibility = () => {
      if (document.hidden) hide()
    }
    document.addEventListener("visibilitychange", onVisibility)
    window.addEventListener("pagehide", hide)
    return () => {
      cancel()
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("pagehide", hide)
    }
  }, [])

  // Resolve to void. A mutation result may be retained long after its editor closes.
  const action = useMutation({
    mutationFn: async (intent: "reveal" | "generate" | "replace") => {
      const current = ++sequence.current
      const result =
        kind === "native"
          ? intent === "reveal"
            ? await api.revealVelocitySecret(serverId)
            : await api.generateVelocitySecret(serverId, intent === "replace")
          : intent === "reveal"
            ? await api.revealGateSecret(serverId, kind)
            : await api.generateGateSecret(serverId, kind, intent === "replace")
      if (sequence.current === current && !document.hidden) setSecret(result.secret)
    },
    onSuccess: (_, intent) => {
      if (intent === "reveal") return
      setChanged(true)
      for (const queryKey of [[key, serverId], ["server", serverId], ["servers"], [`${key}-backend-checks`, serverId]])
        void client.invalidateQueries({ queryKey })
      toast.success("Forwarding secret generated")
    },
    onError: (error) => {
      toast.error(error.message)
      void client.invalidateQueries({ queryKey: [key, serverId] })
    },
  })
  async function copy(button: HTMLElement) {
    const input = button.closest("[data-secret]")?.querySelector("input")
    const current = sequence.current
    if (secret && input && (await copyText(secret, "Secret copied", input)) && sequence.current === current) hide()
  }
  return {
    secret,
    copy,
    changed,
    pending: action.isPending,
    show: () => (secret ? hide() : action.mutate("reveal")),
    generate: (replace: boolean) => action.mutate(replace ? "replace" : "generate"),
  }
}
