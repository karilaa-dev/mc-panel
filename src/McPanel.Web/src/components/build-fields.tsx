import { Select } from "@cloudflare/kumo"
import type { BuildSelection, resolveBuild } from "@/lib/java-version"

export function Choice({
  label,
  value,
  choices,
  onChange,
  placeholder = "Choose a value",
  loading,
}: {
  label: string
  value: string
  choices: Array<{ value: string; label: string }>
  onChange: (value: string) => void
  placeholder?: string
  loading?: boolean
}) {
  return (
    <Select
      label={label}
      className="w-full"
      loading={loading}
      placeholder={placeholder}
      items={choices}
      value={value}
      onValueChange={(next) => next && onChange(next as string)}
    />
  )
}

export function BuildFields({
  release,
  onChange,
  creating = false,
}: {
  release: ReturnType<typeof resolveBuild>
  onChange: (patch: BuildSelection) => void
  creating?: boolean
}) {
  const controls = release.fields.map(({ key, ...field }) => {
    if (creating && key === "build" && !field.choices.length) return null
    return (
      <Choice
        key={key}
        {...field}
        value={release.values[key] ?? ""}
        onChange={(value) => onChange({ [key]: value })}
      />
    )
  })
  return creating && controls.length > 1 ? (
    <div className="grid gap-5 @xl/section:grid-cols-2">{controls}</div>
  ) : (
    controls
  )
}
