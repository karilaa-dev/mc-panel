// SignalR's JSON framing. Exercise the production client and router without
// opening a socket to any installed panel or using an administrator session.
export async function mockHub(page, onJoin) {
  let counter = 0
  await page.route("**/hubs/panel/negotiate**", (route) =>
    route.fulfill({
      json: {
        connectionId: "test-" + ++counter,
        connectionToken: "token-" + counter,
        negotiateVersion: 1,
        availableTransports: [{ transport: "WebSockets", transferFormats: ["Text"] }],
      },
    })
  )
  await page.routeWebSocket("**/hubs/panel**", (socket) => {
    let dispose
    // Chromium can close a page before delivering the socket close frame.
    const cleanup = () => {
      page.off("close", cleanup)
      dispose?.()
      dispose = undefined
    }
    page.once("close", cleanup)
    socket.onClose(cleanup)
    const send = (value) => socket.send(JSON.stringify(value) + "\x1e")
    socket.onMessage((raw) => {
      for (const line of raw.toString().split("\x1e").filter(Boolean)) {
        const message = JSON.parse(line)
        if (message.protocol === "json") {
          send({})
          dispose = onJoin({
            summary: new URL(socket.url()).searchParams.get("stream") === "summary",
            emit: (target, data) => send({ type: 1, target, arguments: [data] }),
            disconnect: () => socket.close({ code: 1001, reason: "simulated disconnect" }),
          })
        } else if (message.invocationId != null) send({ type: 3, invocationId: message.invocationId })
      }
    })
  })
}
