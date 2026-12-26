import {screen,waitFor,within} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {beforeEach,expect,it,vi} from "vitest"
import {api} from "@/lib/api"
import {makeServer,renderDataRoute} from "@/test-helpers"
import type {ActivityPageDto,JobDto} from "@/lib/contracts"
import {ActivityPage} from "./activity-page"

vi.mock("@/lib/api",()=>({api:{activity:vi.fn(),job:vi.fn(),servers:vi.fn(),retryJob:vi.fn()}}))
const history=vi.mocked(api.activity)
const page=(overrides:Partial<ActivityPageDto>={}):ActivityPageDto=>({
  items:[],total:0,page:1,pageSize:20,openCount:0,retentionDays:90,kinds:[],...overrides,
})
const render=(query="")=>renderDataRoute("/activity"+query,[{path:"/activity",element:<ActivityPage/>}])
const failure:JobDto={id:"job-1",type:"Backup",state:"Failed",progress:100,message:"Failed",error:"Snapshot lease expired",serverId:"server-1",canRetry:true}
beforeEach(()=>{
  vi.clearAllMocks()
  history.mockResolvedValue(page())
  vi.mocked(api.servers).mockResolvedValue([makeServer()])
})

it("shows persisted failure details and confirms a retry before opening the new job",async()=>{
  const user=userEvent.setup()
  history.mockResolvedValue(page({items:[failure],total:1}))
  const retry={...failure,id:"job-2",state:"Queued" as const,error:undefined,message:"Waiting for worker",canRetry:false,retryOf:failure.id}
  vi.mocked(api.retryJob).mockResolvedValue(retry)
  vi.mocked(api.job).mockResolvedValue(retry)
  const {router}=render("?view=jobs")
  expect(await screen.findByText("Snapshot lease expired")).toBeVisible()
  expect(screen.queryByText("Machine recovery")).not.toBeInTheDocument()
  expect(screen.queryByRole("button",{name:/Capture recovery/})).not.toBeInTheDocument()
  await user.click(screen.getByRole("button",{name:"Retry"}))
  expect(api.retryJob).not.toHaveBeenCalled()
  await user.click(await screen.findByRole("button",{name:"Queue retry"}))
  expect(await screen.findByText("Waiting for worker")).toBeVisible()
  expect(router.state.location.search).toContain("job=job-2")
  expect(screen.getByRole("link",{name:"View original job"})).toHaveAttribute("href","/activity?job=job-1")
})

it("links open issues to their source and keeps the overall count on a filtered page",async()=>{
  const openedAt="2026-09-05T00:00:00Z"
  history.mockResolvedValue(page({items:[
    {id:"one",code:"RECOVERY_BUNDLE_FAILED",message:"Configuration could not be read.",openedAt},
    {id:"two",code:"BACKUP_FAILED",serverId:"server-1",message:"Storage full.",openedAt},
    {id:"three",code:"SCHEDULE_12345678abcdabcdabcd123456789abc",serverId:"server-1",message:"World copy",openedAt},
  ],total:3,openCount:31}))
  render("?server=server-1")
  expect(await screen.findByText("Panel backup failed")).toBeVisible()
  expect(screen.getByRole("link",{name:"Panel backups"})).toHaveAttribute("href","/panel-settings?tab=backups")
  expect(screen.getByRole("link",{name:"View backups"})).toHaveAttribute("href","/servers/server-1/backups")
  expect(screen.getByRole("link",{name:"View run history"})).toHaveAttribute("href","/servers/server-1/schedules?schedule=12345678-abcd-abcd-abcd-123456789abc")
  expect(screen.getByText("31 open incidents overall")).toBeVisible()
  expect(history.mock.calls[0][1]).toContain("state=open")
  expect(history.mock.calls[0][1]).toContain("serverId=server-1")
})

it("opens a job outside the current page with a direct archive link",async()=>{
  vi.mocked(api.job).mockResolvedValue({...failure,state:"Completed",resultBackupId:"copy",canRetry:false})
  render("?job=job-1")
  const detail=within(await screen.findByRole("dialog",{name:"Backup job"}))
  expect(await detail.findByRole("link",{name:"View archive"})).toHaveAttribute("href","/servers/server-1/backups?backup=copy")
  expect(api.job).toHaveBeenCalledWith("job-1",expect.anything())
})

it("maps HTTP outcomes and carries type, time, server and page into the URL",async()=>{
  const user=userEvent.setup()
  history.mockResolvedValue(page({total:42,page:2,kinds:["console-command"],items:[
    {id:10,timestamp:"2025-04-20T03:08:00Z",action:"console-command",actor:"Taylor",outcome:"403",target:"server-1: private-marker",correlationId:"req-123"},
    {id:11,timestamp:"2025-04-20T03:09:00Z",action:"console-command",actor:"Taylor",outcome:"204",target:"server-1"},
  ]}))
  const {router}=render("?view=audit&server=server-1&kind=console-command&hours=168&page=2")
  expect(await screen.findByText("Denied")).toBeVisible()
  expect(screen.getByText("Succeeded")).toBeVisible()
  await user.click(screen.getAllByText("Technical details")[0])
  expect(screen.queryByText(/private-marker/)).not.toBeInTheDocument()
  expect(screen.getByText("req-123")).toBeVisible()
  await user.click(screen.getByRole("button",{name:"Next"}))
  expect(router.state.location.search).toContain("page=3")
  expect(history.mock.calls.at(-1)?.[1]).toContain("hours=168")
  await user.type(screen.getByRole("searchbox",{name:"Search activity"}),"deploy")
  await waitFor(()=>expect(router.state.location.search).toContain("q=deploy"))
  expect(router.state.location.search).not.toContain("page=3")
  expect(router.state.location.search).toContain("kind=console-command")
})

it("never reports a false all-clear for an offline or filtered history",async()=>{
  history.mockRejectedValueOnce(new Error("Could not connect"))
  render()
  expect(await screen.findByText("Incidents unavailable")).toBeVisible()
  expect(screen.queryByText("Nothing needs attention")).not.toBeInTheDocument()
})
