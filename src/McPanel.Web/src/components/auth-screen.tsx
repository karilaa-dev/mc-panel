import { useEffect,useState } from "react"
import { useForm } from "react-hook-form"
import { zodResolver } from "@hookform/resolvers/zod"
import { z } from "zod"
import { Banner, Button, Input, LayerCard } from "@cloudflare/kumo"
import { PasswordInput } from "@/components/controls"
import { AlertCircleFilledIcon } from "@/components/icons"
import { api } from "@/lib/api"
import type { AuthStatusDto } from "@/lib/contracts"

const login = z.object({
  token: z.string(),
  username: z.string().trim().min(1, "Enter your username."),
  password: z.string().min(1,"Enter your password."),
})
const setupSchema = login.extend({
  token: z.string().trim().min(1, "Enter the one-time token."),
  username: z.string().trim().regex(/^[a-zA-Z0-9_.-]{3,32}$/, "Use 3–32 letters, numbers, dots, underscores or hyphens."),
  password: z.string().min(12, "Use at least 12 characters.").max(256,"Use at most 256 characters."),
})
type Values = z.infer<typeof login>

export function AuthScreen({status, expired, onSignedIn}: {status: AuthStatusDto; expired?: boolean; onSignedIn?: () => Promise<void>}) {
  const [problem, setProblem] = useState<string>()
  const { register, handleSubmit, formState: { errors, isSubmitting } } = useForm<Values>({
    resolver: zodResolver(status.setupRequired ? setupSchema : login),
    defaultValues: { token: "", username: "admin", password: "" },
  })
  const setup = status.setupRequired
  useEffect(()=>{document.title=setup?"Set up MC Panel":"Sign in · MC Panel"},[setup])

  async function submit(values: Values) {
    setProblem(undefined)
    try {
      if (setup) await api.setup({ token: values.token ?? "", username: values.username, password: values.password })
      else await api.login({ username: values.username, password: values.password })
      if (onSignedIn) await onSignedIn()
      else window.location.reload()
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Sign in failed.")
    }
  }

  return (
    <main className="flex min-h-svh items-center justify-center bg-kumo-canvas p-4 sm:p-8">
      <div className="flex w-full max-w-sm flex-col gap-6">
        <div className="flex flex-col items-center gap-3 text-center">
          <img src="/mcpanel.svg" alt="" className="size-12" />
          <div className="flex flex-col gap-1">
            <h1 className="text-2xl font-semibold tracking-tight text-kumo-strong">{setup ? "Set up MC Panel" : "Welcome back"}</h1>
            <p className="text-base text-kumo-subtle">{setup ? "Create the single administrator account for this host." : "Sign in to manage your Minecraft servers."}</p>
          </div>
        </div>
        <LayerCard className="p-6">
          <form className="flex flex-col gap-5" onSubmit={handleSubmit(submit)} noValidate>
            {expired && <Banner variant="alert" title="Your session ended" description="Sign in again to return to this page. Review any unfinished work before retrying. Commands and secrets have been cleared." />}
            {problem && <Banner variant="error" size="sm" icon={<AlertCircleFilledIcon />} title="Could not continue" description={problem} />}
            {setup && <Input
              label="One-time setup token"
              autoComplete="one-time-code"
              passwordManagerIgnore
              description="Find it in the installer output or the latest service startup log. Restarting the panel generates a new token."
              error={errors.token?.message}
              {...register("token")}
            />}
            <Input label="Username" description={setup ? "3–32 letters, numbers, dots, underscores or hyphens." : undefined} autoComplete="username" error={errors.username?.message} {...register("username")} />
            <PasswordInput
              label="Password"
              description={setup ? "Use 12–256 characters." : undefined}
              autoComplete={setup ? "new-password" : "current-password"}
              error={errors.password?.message}
              {...register("password")}
            />
            <Button type="submit" variant="primary" size="lg" loading={isSubmitting} className="w-full justify-center">{setup ? "Create administrator" : "Sign in"}</Button>
          </form>
        </LayerCard>
      </div>
    </main>
  )
}
