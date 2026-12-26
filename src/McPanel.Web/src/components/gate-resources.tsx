import { Badge } from "@cloudflare/kumo"
import type { GateConfigurationWriteDto, GateStatusDto } from "@/lib/contracts"
import { gateMinimum } from "@/lib/gate-validation"
import { Section } from "@/components/section"

export function GateResources({ form, gate }: { form: GateConfigurationWriteDto; gate: GateStatusDto }) {
  const c = form.classic,
    classic = form.mode === "Classic"
  const helpers = [
    classic && c.viaEnabled ? "Via · 512 MiB" : null,
    classic && c.bedrockEnabled && c.bedrockManagedEnabled
      ? `${c.bedrockManagedEngine === "java" ? "Geyser Java" : "Geyserlite"} · 768 MiB`
      : null,
  ].filter(Boolean)
  const ports = [
    `Gate TCP ${form.listenerPort}`,
    gate.controlPort ? `Control TCP ${gate.controlPort}` : null,
    classic && c.queryEnabled ? `Query UDP ${c.queryPort}` : null,
    classic && c.viaEnabled ? `Via · ${c.viaBind || "auto"}` : null,
    classic && c.bedrockEnabled ? `Geyser · ${c.bedrockGeyserListenAddress}` : null,
  ].filter(Boolean)
  return (
    <Section
      title="Resource preview"
      description={`${form.mode} needs at least ${gateMinimum(form)} MiB. Gate checks available host memory and ports again at startup.`}
      actions={<Badge variant="outline">{form.memoryMb} MiB selected</Badge>}
    >
      <div className="grid gap-2 text-sm [overflow-wrap:anywhere]">
        <p>
          {["Gate · 256 MiB", ...helpers].join(" + ")}
          {gate.hostMemoryLimitMb ? ` · host limit ${gate.hostMemoryLimitMb} MiB` : ""}
        </p>
        <p className="text-kumo-subtle">{ports.join(" · ")}</p>
        {classic && c.bedrockEnabled && c.bedrockManagedEnabled && c.bedrockManagedEngine === "java" && (
          <p>Check the Java executable and Geyser working directory on this host before enabling joins.</p>
        )}
      </div>
    </Section>
  )
}
