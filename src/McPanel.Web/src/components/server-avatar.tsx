import { cn } from "@cloudflare/kumo"
import { Avatar } from "@cloudflare/kumo/primitives/avatar"
import { ShareIcon } from "@/components/icons"
import grass from "@/assets/block0.png"
import amethyst from "@/assets/block1.png"
import diamond from "@/assets/block2.png"
import magma from "@/assets/block3.png"
import { api } from "@/lib/api"
import type { ServerSummaryDto } from "@/lib/contracts"

const worldIcons = [grass, amethyst, diamond, magma]

export function ServerAvatar({
  server,
  className,
}: {
  server: Pick<ServerSummaryDto, "id" | "name" | "iconRevision"> & { kind?: ServerSummaryDto["kind"] }
  className?: string
}) {
  const proxy = server.kind === "Gate" || server.kind === "Velocity"
  const icon =
    worldIcons[Array.from(server.id).reduce((hash, c) => (hash * 31 + c.charCodeAt(0)) % worldIcons.length, 0)]
  return (
    <Avatar.Root
      data-slot="avatar"
      data-shape="square"
      className={cn(
        "relative inline-flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-[20%] text-kumo-subtle select-none",
        (proxy || server.iconRevision) && "bg-kumo-recessed ring ring-kumo-hairline",
        className
      )}
    >
      {server.iconRevision && (
        <Avatar.Image
          data-slot="avatar-image"
          src={api.serverIconUrl(server.id, server.iconRevision)}
          alt={`${server.name} icon`}
          className="size-full rounded-[inherit] object-cover [image-rendering:pixelated]"
        />
      )}
      <Avatar.Fallback
        data-slot="avatar-fallback"
        delay={server.iconRevision ? 400 : undefined}
        className="flex size-full items-center justify-center rounded-[inherit]"
      >
        {proxy ? (
          <ShareIcon aria-hidden="true" className="size-[58%]" />
        ) : (
          <img alt="" src={icon} className="size-full object-contain" />
        )}
      </Avatar.Fallback>
    </Avatar.Root>
  )
}
