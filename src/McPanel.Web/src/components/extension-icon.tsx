import { useState } from "react"
import { cn } from "@cloudflare/kumo"
import { PackageIcon } from "@/components/icons"
import { extensionIconSources } from "@/lib/extension-icon"
import type { ModFileDto } from "@/lib/contracts"

const sizes = {
  sm: { box: "size-8 rounded-md", glyph: 18 },
  md: { box: "size-10 rounded-lg", glyph: 20 },
} as const

/**
 * A mod or plugin's icon in a fixed square. The image is contain-fit, so a wide or tall logo is
 * shown whole inside the square instead of cropped. A source that fails to load gives way to the
 * next, and the package glyph stands in when none is left, so the box never changes size.
 */
export function ExtensionIcon({ serverId, file, kind, size = "sm" }: {
  serverId: string
  file: ModFileDto
  kind: "mod" | "plugin"
  size?: keyof typeof sizes
}) {
  const sources = extensionIconSources(serverId, file, kind)
  const key = sources.join("\n")
  const [failed, setFailed] = useState<{ key: string; count: number }>({ key, count: 0 })
  const skipped = failed.key === key ? failed.count : 0
  const source = sources[skipped]
  const { box, glyph } = sizes[size]
  return (
    <span data-slot="extension-icon" data-source={source ? (source === file.modrinth?.iconUrl ? "modrinth" : "jar") : "fallback"} aria-hidden="true"
      className={cn("flex shrink-0 items-center justify-center overflow-hidden bg-kumo-recessed text-kumo-subtle ring ring-kumo-hairline", box)}>
      {source
        ? <img key={source} className="size-full object-contain" src={source} alt="" loading="lazy" decoding="async" onError={() => setFailed({ key, count: skipped + 1 })} />
        : <PackageIcon size={glyph} />}
    </span>
  )
}
