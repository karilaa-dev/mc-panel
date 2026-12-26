import { type ReactNode } from "react"
import { Input, Label } from "@cloudflare/kumo"
import { MEMORY_MIN_MB, MEMORY_STEP_MB } from "@/lib/memory-allocation"
import { Slider } from "@/components/controls"

import { gib } from "@/lib/server-display"

export function MemoryField({
  valueMb,
  limitMb,
  onChange,
  description,
  disabled,
}: {
  valueMb: number
  limitMb: number
  onChange: (value: number) => void
  description: ReactNode
  disabled?: boolean
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-3">
        <Label>{`Java heap size: ${gib(valueMb)}`}</Label>
        <span className="text-sm text-kumo-subtle tabular-nums">
          {gib(MEMORY_MIN_MB)} – {gib(limitMb)}
        </span>
      </div>
      {limitMb > MEMORY_MIN_MB ? (
        <Slider
          aria-label="Java heap size"
          aria-valuetext={gib(valueMb)}
          min={MEMORY_MIN_MB}
          max={limitMb}
          step={MEMORY_STEP_MB}
          value={valueMb}
          disabled={disabled}
          onValueChange={onChange}
        />
      ) : (
        <Input aria-label="Java heap size" value={gib(valueMb)} disabled readOnly />
      )}
      <p className="text-sm text-pretty text-kumo-subtle">{description}</p>
    </div>
  )
}
