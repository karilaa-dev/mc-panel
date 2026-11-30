import { useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { api, replacementsOf } from "@/lib/api"
import type { ConfirmedExtensionReplacementDto, ExtensionReplacementDto, PluginInstallResultDto } from "@/lib/contracts"
import { toast } from "@/lib/toast"

export type PluginFileSource = { kind: "upload"; file: File } | { kind: "files"; path: string }
type PluginFileInstall = { source: PluginFileSource; replace?: ConfirmedExtensionReplacementDto[] }

function pluginName(result: PluginInstallResultDto) {
  const declaration = result.plugin.mods[0]
  return declaration?.name || declaration?.id || result.fileName
}

/**
 * Installs a local plugin JAR, either uploaded from this device or copied from the server's Files.
 * Both sources leave the original in place. Success refreshes the inventory, Files and the server's
 * Restart required flag together. A JAR that collides with a different installed copy (same plugin
 * ID or file name) opens a replace prompt instead of failing; `pendingReplacement` holds it until
 * the caller's dialog confirms or cancels. A confirmation resends the same source with the files
 * and content it showed, so a file that changed meanwhile is offered again rather than replaced.
 */
export function usePluginFileInstall(serverId: string) {
  const queryClient = useQueryClient()
  const [pendingReplacement, setPendingReplacement] = useState<{ source: PluginFileSource; replacements: ExtensionReplacementDto[] }>()
  const mutation = useMutation({
    mutationFn: ({ source, replace }: PluginFileInstall) => source.kind === "upload"
      ? api.uploadPlugin(serverId, source.file, replace)
      : api.installPluginFromFiles(serverId, source.path, replace),
    onSuccess: (result) => {
      setPendingReplacement(undefined)
      const name = pluginName(result)
      const replaced = result.replacedFiles?.length ? `Replaced ${result.replacedFiles.map((file) => `plugins/${file}`).join(", ")}. ` : ""
      if (result.alreadyInstalled) toast.info(`${name} is already installed`, { description: `plugins/${result.fileName} has identical contents.` })
      else toast.success(replaced ? `${name} replaced` : `${name} installed`, {
        description: result.restartRequired
          ? `${replaced}Copied to plugins/${result.fileName}. Restart the server to load it.`
          : `${replaced}Copied to plugins/${result.fileName}. It loads on the next start.`,
      })
    },
    onError: (error, { source }) => {
      const replacements = replacementsOf(error)
      if (replacements) {
        setPendingReplacement({ source, replacements })
        return
      }
      setPendingReplacement(undefined)
      toast.error(error.message)
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["plugins", serverId] })
      void queryClient.invalidateQueries({ queryKey: ["files", serverId] })
      void queryClient.invalidateQueries({ queryKey: ["server", serverId] })
      void queryClient.invalidateQueries({ queryKey: ["servers"] })
    },
  })
  return {
    isPending: mutation.isPending,
    mutate: (source: PluginFileSource) => mutation.mutate({ source }),
    /** The collision awaiting a decision, for ExtensionReplaceDialog. */
    pendingReplacement: pendingReplacement?.replacements,
    confirmReplacement: (replace: ConfirmedExtensionReplacementDto[]) => {
      if (pendingReplacement) mutation.mutate({ source: pendingReplacement.source, replace })
    },
    cancelReplacement: () => { if (!mutation.isPending) setPendingReplacement(undefined) },
  }
}
