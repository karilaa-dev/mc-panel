import { screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, it, vi } from "vitest"
import { api } from "@/lib/api"
import { renderRoute, makeServer } from "@/test-helpers"
import { RecoveryCoverage } from "./recovery-coverage"

vi.mock("@/lib/api", () => ({ api: { exports: vi.fn(), servers: vi.fn(), recovery: vi.fn() } }))
it("identifies uncovered instances and shows a local dry run without revealing JVM arguments", async () => {
  vi.mocked(api.exports).mockResolvedValue([])
  vi.mocked(api.recovery).mockResolvedValue({ configured: false, intervalMinutes: 15, points: [] })
  vi.mocked(api.servers).mockResolvedValue([makeServer({ name: "Garden" })])
  const user = userEvent.setup()
  renderRoute("/", "/", <RecoveryCoverage />)
  expect(await screen.findByText(/Missing exports · Garden/)).toBeVisible()
  await user.click(screen.getByText("Inspect a standalone import dry run"))
  const result = screen.getByLabelText("Dry-run JSON")
  await user.click(result)
  await user.paste(
    JSON.stringify({
      ok: true,
      dryRun: true,
      resolved: { name: "Lake", launchTarget: "test.jar", jvmArguments: "SECRET" },
    })
  )
  expect(screen.getByText("test.jar")).toBeVisible()
  expect(screen.queryByText("SECRET")).not.toBeInTheDocument()
  await user.click(screen.getByRole("button", { name: "Clear report" }))
  expect(result).toHaveValue("")
})
