import { useMutation, useQueryClient } from "@tanstack/react-query"
import { api } from "@/lib/api"
import type { PluginInstallResultDto } from "@/lib/contracts"
import { toast } from "@/lib/toast"

export type PluginFileSource = { kind: "upload"; file: File } | { kind: "files"; path: string }

function pluginName(result: PluginInstallResultDto) {
  const declaration = result.plugin.mods[0]
  return declaration?.name || declaration?.id || result.fileName
}

/**
 * Installs a local plugin JAR, either uploaded from this device or copied from the server's Files.
 * Both sources leave the original in place. Success refreshes the inventory, Files and the server's
 * Restart required flag together.
 */
export function usePluginFileInstall(serverId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (source: PluginFileSource) => source.kind === "upload"
      ? api.uploadPlugin(serverId, source.file)
      : api.installPluginFromFiles(serverId, source.path),
    onSuccess: (result) => {
      const name = pluginName(result)
      if (result.alreadyInstalled) toast.info(`${name} is already installed`, { description: `plugins/${result.fileName} has identical contents.` })
      else toast.success(`${name} installed`, {
        description: result.restartRequired
          ? `Copied to plugins/${result.fileName}. Restart the server to load it.`
          : `Copied to plugins/${result.fileName}. It loads on the next start.`,
      })
    },
    onError: (error) => toast.error(error.message),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["plugins", serverId] })
      void queryClient.invalidateQueries({ queryKey: ["files", serverId] })
      void queryClient.invalidateQueries({ queryKey: ["server", serverId] })
      void queryClient.invalidateQueries({ queryKey: ["servers"] })
    },
  })
}
