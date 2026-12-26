import { useState, type FormEvent } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Button, Input, InputGroup } from "@cloudflare/kumo"
import { CheckIcon } from "@/components/icons"
import { DraftGuard } from "@/components/draft-guard"
import { api } from "@/lib/api"
import { toast } from "@/lib/toast"

export function PublicHostEditor({ serverId, value, addressRevision, inheritedPreview, compact = false }: {
  serverId: string
  value?: string | null
  addressRevision: string
  inheritedPreview?: string | null
  compact?: boolean
}) {
  return <PublicHostEditorForm key={serverId} serverId={serverId} value={value} addressRevision={addressRevision} inheritedPreview={inheritedPreview} compact={compact} />
}

function PublicHostEditorForm({ serverId, value, addressRevision, inheritedPreview, compact }: {
  serverId: string
  value?: string | null
  addressRevision: string
  inheritedPreview?: string | null
  compact: boolean
}) {
  const [draft, setDraft] = useState<{address: string; revision: string}>()
  const address = draft?.address ?? value ?? ""
  const changed = address.trim() !== (value ?? "")
  const stale = changed && draft?.revision !== addressRevision
  const setAddress = (next: string) => setDraft(next === (value ?? "") ? undefined : { address: next, revision: draft?.revision ?? addressRevision })
  const queryClient = useQueryClient()
  const save = useMutation({
    mutationFn: () => api.setServerPublicAddress(serverId, address.trim() || null, addressRevision),
    onSuccess: (server) => {
      setDraft(undefined)
      queryClient.setQueryData(["server", serverId], server)
      void queryClient.invalidateQueries({ queryKey: ["servers"] })
      void queryClient.invalidateQueries({ queryKey: ["gate"] })
      toast.success("Advertised connection address saved")
    },
    onError: (error) => {
      toast.error(error.message)
      void queryClient.invalidateQueries({ queryKey: ["server",serverId] })
    },
  })
  function submit(event: FormEvent) {
    event.preventDefault()
    if (changed && !stale && !save.isPending) save.mutate()
  }
  const description = `Use a hostname, IPv4 or bracketed IPv6 address such as [2001:db8::1]:25570. A host without a port means 25565. Leave blank to inherit ${inheritedPreview ?? "the global server address and this server’s real port"}.`
  const preview = <>
    {changed && <DraftGuard />}
    <p className="text-sm text-kumo-subtle">{description}</p>
    <p className="text-sm wrap-anywhere">{address.trim() ? "Custom" : "Inherited"} · {address.trim() || inheritedPreview || "No global address"}</p>
    {address && <Button size="sm" variant="ghost" className="self-start" disabled={save.isPending} onClick={() => setAddress("")}>Use inherited address</Button>}
    {stale && <p role="alert" className="text-sm text-kumo-warning">Advertised address changed. Current value is {value || inheritedPreview || "unset"}. Compare it with your draft before saving.</p>}
    {changed && <div className="flex flex-wrap gap-2">
      <Button size="sm" disabled={save.isPending} onClick={() => setDraft(undefined)}>Discard draft</Button>
      {stale && <Button size="sm" onClick={() => setDraft({address, revision:addressRevision})}>Keep my address</Button>}
    </div>}
  </>
  if (compact) return <form onSubmit={submit} className="flex flex-col gap-2">
    <InputGroup label="Advertised connection address" disabled={save.isPending}>
      <InputGroup.Input placeholder={inheritedPreview ?? "play.example.com:25570"} value={address} onChange={(event) => setAddress(event.target.value)} />
      <InputGroup.Addon align="end">
        <InputGroup.Button type="submit" shape="square" icon={CheckIcon} aria-label="Save advertised connection address" loading={save.isPending} disabled={!changed || stale} />
      </InputGroup.Addon>
    </InputGroup>
    {preview}
  </form>
  return <form onSubmit={submit} className="flex flex-col gap-3 sm:flex-row sm:items-start">
    <div className="flex-1"><Input label="Advertised connection address" placeholder="play.example.com:25570" value={address} disabled={save.isPending} onChange={(event) => setAddress(event.target.value)} description={`${description} Advertised ports may be external NAT, SRV, or proxy mappings.`} />{preview}</div>
    <Button type="submit" className="sm:mt-7" loading={save.isPending} disabled={!changed || stale}>Save address</Button>
  </form>
}
