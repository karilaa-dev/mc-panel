import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it } from "vitest"
import { AuthScreen } from "@/components/auth-screen"

describe("AuthScreen", () => {
  it("requests the one-time token during initial setup", () => {
    render(<AuthScreen status={{ setupRequired: true, authenticated: false }} />)
    expect(screen.getByRole("heading", { name: "Set up MC Panel" })).toBeInTheDocument()
    expect(screen.getByLabelText("One-time setup token")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Create administrator" })).toBeInTheDocument()
  })

  it("validates trimmed setup inputs before contacting the panel", async ()=>{
    render(<AuthScreen status={{setupRequired:true,authenticated:false}} />)
    const user = userEvent.setup()
    await user.type(screen.getByLabelText("One-time setup token"),"  ")
    await user.type(screen.getByLabelText("Username"),"#")
    await user.click(screen.getByRole("button",{name:"Create administrator"}))
    expect(await screen.findByText("Enter the one-time token.")).toBeVisible()
    expect(screen.getByText(/^Use 3–32/)).toBeVisible()
    expect(screen.getByText("Use at least 12 characters.")).toBeVisible()
  })

  it("shows the simpler login form after setup", () => {
    render(<AuthScreen status={{ setupRequired: false, authenticated: false }} />)
    expect(screen.getByRole("heading", { name: "Welcome back" })).toBeInTheDocument()
    expect(screen.queryByLabelText("One-time setup token")).not.toBeInTheDocument()
    expect(screen.getByLabelText("Username")).toHaveValue("admin")
  })
})
