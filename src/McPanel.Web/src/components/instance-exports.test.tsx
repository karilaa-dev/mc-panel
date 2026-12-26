import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, expect, it, vi } from "vitest"
import { api } from "@/lib/api"
import type { ServerSummaryDto } from "@/lib/contracts"
import { InstanceExports } from "./instance-exports"

vi.mock("@/lib/api", () => ({ api: { servers: vi.fn(), jobs: vi.fn(), exports:vi.fn(), archivePlan:vi.fn(), exportInstances: vi.fn(), exportDownloadUrl: vi.fn((id) => `/exports/${id}/download`) } }))
beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(api.servers).mockResolvedValue([
    { id: "one", name: "Survival", kind: "Paper", version: "1.21" } as ServerSummaryDto,
    { id: "two", name: "Creative", kind: "Vanilla", version: "1.21" } as ServerSummaryDto,
  ])
  vi.mocked(api.jobs).mockResolvedValue([])
  vi.mocked(api.exports).mockResolvedValue([])
  vi.mocked(api.archivePlan).mockResolvedValue({sourceBytes:450,peakBytes:600,freeBytes:1000,reserveBytes:100,inFlightBytes:0,ready:true,instances:[],omitted:[]})
  vi.mocked(api.exportInstances).mockResolvedValue({ id: "export", type: "InstancesExport", state: "Queued", progress: 0 })
})
function renderExports() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><InstanceExports /></QueryClientProvider>)
}
it("exports all instances as one request", async () => {
  const user = userEvent.setup()
  renderExports()
  await screen.findByText("2 instances will be included.")
  await user.click(screen.getByRole("button", { name: "Export all instances" }))
  await waitFor(()=>expect(screen.getByRole("button",{name:"Start export"})).toBeEnabled())
  await user.click(screen.getByRole("button",{name:"Start export"}))
  await waitFor(() => expect(api.exportInstances).toHaveBeenCalledWith({all:false,serverIds:["one","two"]},expect.any(String)))
})
it("requires a selection and submits only the checked instance IDs", async () => {
  const user = userEvent.setup()
  renderExports()
  await user.click(await screen.findByRole("button", { name: "Choose instances" }))
  expect(screen.getByRole("button", { name: "Export 0 selected instances" })).toBeDisabled()
  await user.click(screen.getByRole("checkbox", { name: /Survival/ }))
  await user.click(screen.getByRole("button", { name: "Export 1 selected instance" }))
  await waitFor(()=>expect(screen.getByRole("button",{name:"Start export"})).toBeEnabled())
  await user.click(screen.getByRole("button",{name:"Start export"}))
  await waitFor(() => expect(api.exportInstances).toHaveBeenCalledWith({ all: false, serverIds: ["one"] },expect.any(String)))
})
it("can include an omitted default backend without submitting the original selection",async()=>{
  vi.mocked(api.archivePlan).mockResolvedValueOnce({sourceBytes:100,peakBytes:200,freeBytes:400,reserveBytes:10,inFlightBytes:0,ready:true,
    instances:[],omitted:[{id:"two",name:"Creative",proxy:"Survival",defaultRoute:true,missingProxy:false}]})
  const user=userEvent.setup()
  renderExports()
  await user.click(await screen.findByRole("button",{name:"Choose instances"}))
  await user.click(screen.getByRole("checkbox",{name:/Survival/}))
  await user.click(screen.getByRole("button",{name:"Export 1 selected instance"}))
  expect(await screen.findByText(/Default route omitted/)).toBeVisible()
  await user.click(screen.getByRole("button",{name:"Include related instances"}))
  await waitFor(()=>expect(screen.queryByText(/Default route omitted/)).not.toBeInTheDocument())
  await waitFor(()=>expect(screen.getByRole("button",{name:"Start export"})).toBeEnabled())
  await user.click(screen.getByRole("button",{name:"Start export"}))
  await waitFor(()=>expect(api.exportInstances).toHaveBeenCalledWith({all:false,serverIds:["one","two"]},expect.any(String)))
})
it("shows completed downloads and blocks duplicate exports while a job runs", async () => {
  vi.mocked(api.exports).mockResolvedValue([{id:"done",type:"InstancesExport",createdAt:"2026-07-21T01:00:00Z",size:1024,names:["Survival"],serverIds:["one"]}])
  vi.mocked(api.jobs).mockResolvedValue([
    { id: "busy", type: "InstancesExport", state: "Running", progress: 40 },
  ])
  renderExports()
  expect(await screen.findByRole("button", { name: /Export in progress/ })).toBeDisabled()
  expect(screen.getByRole("link", { name: "Download instance export" })).toHaveAttribute("href", "/exports/done/download")
})
