import { Checkbox } from "@cloudflare/kumo"
import type { ExtensionPlanDto } from "@/lib/contracts"
import { formatBytes } from "@/lib/format"

export function ExtensionPlan({
  plan,
  approved,
  allow,
  locked,
}: {
  plan: ExtensionPlanDto
  approved: boolean
  allow: (value: boolean) => void
  locked: boolean
}) {
  return (
    <section
      className="flex min-w-0 flex-col gap-3 rounded-lg bg-kumo-elevated p-4 text-sm ring ring-kumo-hairline"
      aria-label="Resolved installation plan"
    >
      <div className="flex flex-wrap items-center justify-between gap-1">
        <h3 className="text-base font-medium">Installation plan</h3>
        <span className="text-kumo-subtle">
          {plan.platform} {plan.gameVersion} · {formatBytes(plan.files.reduce((sum, item) => sum + item.size, 0))} to
          download
        </span>
      </div>
      <ul className="grid divide-y divide-kumo-line wrap-anywhere">
        {plan.files.map((item, index) => (
          <li className="grid grid-cols-[4rem_minmax(0,1fr)] gap-2 py-2" key={index}>
            <span className={item.warning ? "font-medium text-kumo-danger" : "font-medium"}>{item.action}</span>
            <div className="grid min-w-0 gap-0.5">
              <span>
                {item.name} {item.version ?? item.versionId}
              </span>
              {item.fileName && <span className="font-mono text-sm text-kumo-subtle">{item.fileName}</span>}
              {item.warning && <p className="text-kumo-danger">{item.warning}</p>}
            </div>
          </li>
        ))}
      </ul>
      <p>
        {plan.restartRequired
          ? "Restart the server after installation to load these changes."
          : "Changes take effect on the next start."}
      </p>
      {plan.needsOverride && (
        <label className="flex cursor-pointer items-start gap-2">
          <Checkbox
            aria-label="Accept unmet requirements"
            checked={approved}
            disabled={locked}
            onCheckedChange={(value) => allow(value === true)}
            className="mt-0.5 shrink-0"
          />
          <span>I’ll handle the skipped requirements myself. The server may fail to start until they’re met.</span>
        </label>
      )}
    </section>
  )
}
