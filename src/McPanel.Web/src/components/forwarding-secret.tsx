import { Button, Input } from "@cloudflare/kumo"
import { CopyIcon, KeyIcon, SparklesIcon } from "@/components/icons"
import { FieldLabel } from "@/components/controls"
import { ConfirmDialog } from "@/components/modal"
import { useProxySecret } from "@/hooks/use-proxy-secret"

export function ForwardingSecret({
  serverId,
  kind,
  hasSecret,
}: {
  serverId: string
  kind: "velocity" | "bungeeguard" | "native"
  hasSecret: boolean
}) {
  const { secret, copy, changed, pending, show, generate } = useProxySecret(serverId, kind)
  const native = kind === "native"
  const label = native ? "Forwarding" : kind === "velocity" ? "Velocity" : "BungeeGuard"
  const present = hasSecret || changed || Boolean(secret)
  return (
    <div data-secret className="flex flex-col gap-3 rounded-lg bg-kumo-elevated p-4 ring ring-kumo-hairline">
      {native ? (
        <div className="flex flex-col gap-1">
          <p className="font-medium text-kumo-default">Forwarding secret</p>
          <p className="text-sm text-kumo-subtle">
            Modern and BungeeGuard forwarding use a shared secret. If you replace it here, update the secret on each
            backend.
          </p>
        </div>
      ) : (
        <>
          <FieldLabel
            label={`${label} secret`}
            help={`Shared secret used to prove player identity to ${label}-configured backends. Keep it private and update every affected backend after rotating it.`}
          />
          <p className="-mt-1 text-sm text-kumo-subtle">
            {present
              ? "A secret is configured. Reveal it to copy into compatible backends, or generate a replacement."
              : "Generate a secret before starting Gate with this forwarding mode."}
          </p>
        </>
      )}
      {present && (
        <Input
          aria-label={`${label} secret value`}
          className="font-mono"
          type={secret ? "text" : "password"}
          readOnly
          value={secret ?? "Secret is hidden"}
        />
      )}
      {secret && <p className="text-sm text-kumo-subtle">Hidden after copying, leaving this tab or 30 seconds.</p>}
      {changed && (
        <p role="status" className="text-sm">
          {native
            ? "Update the shared value on every affected backend. Recheck settings and restart the backends before the proxy."
            : "Update this value on every affected backend. Recheck settings and restart the affected backends, then verify Gate."}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {present ? (
          <>
            <Button icon={KeyIcon} loading={pending} onClick={show}>
              {secret ? "Hide" : "Reveal"}
            </Button>
            <Button
              icon={CopyIcon}
              disabled={!secret || pending}
              onClick={(event) => void copy(event.currentTarget)}
            >
              Copy
            </Button>
            <ConfirmDialog
              trigger={
                <Button icon={SparklesIcon} disabled={pending}>
                  Generate new secret
                </Button>
              }
              title={native ? "Replace the forwarding secret?" : `Replace the existing ${label} secret?`}
              description={
                native
                  ? "Players cannot join forwarded backends until each one uses the new secret and the proxy restarts."
                  : "Connections fail until every affected backend is updated to use the newly generated secret."
              }
              confirmLabel="Generate new secret"
              tone="danger"
              onConfirm={() => generate(true)}
            />
          </>
        ) : (
          <Button icon={SparklesIcon} loading={pending} onClick={() => generate(false)}>
            Generate secret
          </Button>
        )}
      </div>
    </div>
  )
}
