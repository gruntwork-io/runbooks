import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import type { Page, TestInfo } from "@playwright/test"
import { expect, type LaunchOptions, test, trust, watchPolicy } from "./fixtures.ts"
import { readFromMain, runInMain } from "./main-process.ts"

const ROOT = path.resolve(import.meta.dirname, "..")
const CLI = path.join(ROOT, "packages", "cli", "src", "main.ts")

const RUNBOOK = `# Agent demo

<Inputs id="config">
\`\`\`yaml
variables:
  - name: Name
    type: string
    validations:
      - required
\`\`\`
</Inputs>

<Command
  id="greet"
  title="Greet"
  inputsId="config"
  env={{ NAME: "{{ .inputs.Name }}" }}
  outputs={["greeting"]}
  command='echo "hello $NAME"; echo "greeting=hi-$NAME" >> "$RUNBOOK_OUTPUT"'
/>
`

const WAITING_RUNBOOK = `# Agent stops

<Command id="wait" title="Wait" command='echo started; sleep 600' />
`

function runbookFolder(testInfo: TestInfo, runbook = RUNBOOK): string {
  const folder = testInfo.outputPath("runbook")
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folder, "runbook.mdx"), runbook)
  return folder
}

const launchOn = (folder: string, on: boolean): LaunchOptions => ({
  args: [folder],
  env: { RUNBOOKS_TEST_AGENT_PORT: "0" },
  settings: { agentAccess: on },
})

interface Endpoint {
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
}

async function endpointOf(userDataDir: string): Promise<Endpoint> {
  const file = path.join(userDataDir, "agent-mcp.json")
  await expect.poll(() => fs.existsSync(file), { timeout: 10_000 }).toBe(true)
  return JSON.parse(fs.readFileSync(file, "utf8")) as Endpoint
}

function caller(mcp: Client) {
  return async (name: string, args: Record<string, unknown> = {}) => {
    const answered = await mcp.callTool({ name, arguments: args })
    expect(answered.isError ?? false, JSON.stringify(answered.content)).toBe(false)
    return (answered.structuredContent as { result: any }).result
  }
}

async function forwardingAgent(userDataDir: string): Promise<Client> {
  const mcp = new Client({ name: "e2e", version: "0" })
  await mcp.connect(
    new StdioClientTransport({
      command: "bun",
      args: [CLI, "mcp", "--app", "--user-data-dir", userDataDir],
      cwd: ROOT,
      stderr: "ignore",
    }),
  )
  return mcp
}

function agentAccessIn(page: Page) {
  const dialog = page.getByRole("dialog", { name: "AI Agent Access" })
  return {
    indicator: page.getByTestId("agent-indicator"),
    dialog,
    enabled: dialog.getByTestId("agent-access-enabled"),
  }
}

async function askToGreet(page: Page, call: ReturnType<typeof caller>, session: string) {
  expect(await call("run_block", { session, block: "config" })).toEqual({ _tag: "Submitted" })
  const asked = await call("run_block", { session, block: "greet" })
  expect(asked._tag).toBe("AwaitingApproval")
  const request = page.locator("#runbook-block-greet").getByRole("region", {
    name: "An agent's request",
  })
  await expect(request).toContainText("An AI agent asks to run this block.")
  return { approval: asked.approval as string, request }
}

test.describe("Agent access", () => {
  test("an agent fills in a form and asks to run a block, which runs once the person approves it in the block", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const folder = runbookFolder(testInfo)
    const { page } = await launch({ args: [folder], env: { RUNBOOKS_TEST_AGENT_PORT: "0" } })
    await trust(page)
    await page.getByRole("button", { name: "Menu" }).click()
    await page.getByRole("menuitem", { name: "AI Agent Access…" }).click()
    const { dialog, enabled } = agentAccessIn(page)
    await expect(enabled).not.toBeChecked()
    await enabled.click()
    await expect(enabled).toBeChecked()
    await page.keyboard.press("Escape")
    await expect(dialog).toBeHidden()
    const endpoint = await endpointOf(userDataDir)
    expect(endpoint.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    expect((await fetch(endpoint.url, { method: "POST" })).status).toBe(401)
    expect(
      JSON.parse(fs.readFileSync(path.join(userDataDir, "agent-mcp-headers.json"), "utf8")),
    ).toEqual(endpoint.headers)

    const mcp = new Client({ name: "e2e", version: "0" })
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(endpoint.url), {
        requestInit: { headers: endpoint.headers },
      }),
    )
    const call = caller(mcp)
    try {
      const sessions = await call("list_sessions")
      expect(sessions).toHaveLength(1)
      expect(sessions[0].path).toBe(path.join(folder, "runbook.mdx"))
      const session: string = sessions[0].session
      const view = await call("get_session", { session })
      expect(view.trust.trusted).toBe(true)
      expect(view.blocks.map((block: { block: string }) => block.block)).toEqual([
        "config",
        "greet",
      ])

      const blocked = {
        _tag: "Blocked",
        by: [{ _tag: "WaitingFor", block: "config", capability: "values" }],
      }
      expect(view.blocks.find((b: { block: string }) => b.block === "greet").status).toEqual(
        blocked,
      )
      expect(await call("run_block", { session, block: "greet" })).toEqual({
        _tag: "Refused",
        reason: blocked,
      })
      expect(await call("run_block", { session, block: "config" })).toEqual({
        _tag: "Refused",
        reason: { _tag: "NeedsInput", fields: ["Name"] },
      })
      await page.locator("#runbook-block-config").getByLabel("Name").fill("e2e")
      await expect
        .poll(async () => (await call("run_block", { session, block: "config" })).reason)
        .toMatchObject({ _tag: "NeedsReview", form: "config", unreviewed: ["Name"] })
      expect(await call("confirm_inputs", { session, block: "config" })).toMatchObject([
        { name: "Name", reviewed: true, value: { _tag: "Shown", value: "e2e" } },
      ])

      const { approval, request } = await askToGreet(page, call, session)
      expect(await call("get_block", { session, block: "greet" })).toMatchObject({
        approval: { approval, block: "greet", action: "run" },
      })
      await expect(request.getByLabel("Script", { exact: true })).toHaveText(
        'echo "hello $NAME"; echo "greeting=hi-$NAME" >> "$RUNBOOK_OUTPUT"',
      )
      await expect(request.locator(".next-run-vars dd")).toHaveText(["e2e"])
      await request.getByRole("button", { name: "Approve" }).click()

      const done = await call("wait_for_block", { session, block: "greet", timeoutMillis: 30_000 })
      expect(done.timedOut).toBe(false)
      expect(done.block.status).toEqual({ _tag: "Done", outcome: "success" })
      expect(done.block.log.lines.map((line: { text: string }) => line.text)).toContain("hello e2e")
      expect(await call("get_outputs", { session })).toMatchObject({
        greet: { greeting: { _tag: "Shown", value: "hi-e2e" } },
      })

      const greet = page.locator("#runbook-block-greet")
      await expect(greet).toHaveAttribute("data-status", "Done")
      await expect(greet).toHaveAttribute("data-outcome", "success")
      await expect(greet.getByLabel("Log output", { exact: true })).toContainText("hello e2e")
      await expect(request).toHaveCount(0)
      await expect(page.getByTestId("agent-indicator").locator("button").first()).toHaveText(
        "AI agent connected · Asked to run greet",
      )
    } finally {
      await mcp.close()
    }
  })

  test("an agent's cancel_block on a run the person started waits for them in the block, and stops it once they approve", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const folder = runbookFolder(testInfo, WAITING_RUNBOOK)
    const { page } = await launch(launchOn(folder, true))
    await trust(page)
    await endpointOf(userDataDir)
    const mcp = await forwardingAgent(userDataDir)
    const call = caller(mcp)
    try {
      const [{ session }] = await call("list_sessions")
      const wait = page.locator("#runbook-block-wait")
      await wait.getByRole("button", { name: "Run", exact: true }).click()
      await expect(wait.getByLabel("Log output", { exact: true })).toContainText("started")
      const asked = await call("cancel_block", { session, block: "wait" })
      expect(asked._tag).toBe("AwaitingApproval")
      const request = wait.getByRole("region", { name: "An agent's request" })
      await expect(request).toContainText("An AI agent asks to stop this block.")
      await expect(wait).toHaveAttribute("data-status", "Running")
      await request.getByRole("button", { name: "Approve" }).click()
      await expect(wait).toHaveAttribute("data-status", "Failed")
      await expect(request).toHaveCount(0)
      expect((await call("get_block", { session, block: "wait" })).status.error._tag).toBe(
        "TaskCancelled",
      )
    } finally {
      await mcp.close()
    }
  })

  test("an agent through runbooks mcp --app asks to run a block, and nothing runs when the person denies it", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const { page } = await launch(launchOn(runbookFolder(testInfo), true))
    await trust(page)
    await endpointOf(userDataDir)
    const mcp = await forwardingAgent(userDataDir)
    const call = caller(mcp)
    try {
      const [{ session }] = await call("list_sessions")
      const { sequence } = await call("get_session", { session })
      const filled = await call("set_inputs", { session, block: "config", values: { Name: "e2e" } })
      expect(filled).toMatchObject({ errors: {}, rejected: {}, unreviewed: [] })
      await expect(page.locator("#runbook-block-config").getByLabel("Name")).toHaveValue("e2e")
      const { approval, request } = await askToGreet(page, call, session)
      await request.getByRole("button", { name: "Deny" }).click()
      await expect(request).toHaveCount(0)

      await expect
        .poll(
          async () => {
            const read = await call("read_events", { session, after: sequence, limit: 1000 })
            return read.events.some(
              ({ event }: { event: { _tag: string; approval?: string; approved?: boolean } }) =>
                event._tag === "ApprovalResolved" &&
                event.approval === approval &&
                event.approved === false,
            )
          },
          { timeout: 10_000 },
        )
        .toBe(true)
      const greet = await call("get_block", { session, block: "greet" })
      expect(greet.approval).toBeUndefined()
      expect(greet.status._tag).not.toBe("Done")
      await expect(
        page.locator("#runbook-block-greet").getByLabel("Log output", { exact: true }),
      ).toHaveCount(0)
    } finally {
      await mcp.close()
    }
  })

  test("the person turns agent access off and on with the dialog's switch, and an agent connects at the URL the dialog shows", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const { page } = await launch(launchOn(runbookFolder(testInfo), true))
    await trust(page)
    const first = await endpointOf(userDataDir)
    const endpointFile = path.join(userDataDir, "agent-mcp.json")
    const headersFile = path.join(userDataDir, "agent-mcp-headers.json")
    const { indicator, dialog, enabled } = agentAccessIn(page)
    const refused = await watchPolicy(page)

    await expect(indicator).toHaveText("AI agent access is on")
    await indicator.getByRole("button", { name: "AI agent access is on" }).click()
    await expect(enabled).toBeChecked()
    await enabled.click()
    await expect(enabled).not.toBeChecked()
    await expect.poll(() => fs.existsSync(endpointFile), { timeout: 10_000 }).toBe(false)
    await expect(indicator).toHaveCount(0)
    await expect(dialog.locator("code")).toHaveCount(0)
    await enabled.click()
    await expect(enabled).toBeChecked()
    const url = dialog.locator("code").first()
    await expect(url).toHaveText(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    const again = await endpointOf(userDataDir)
    expect(await url.textContent()).toBe(again.url)
    expect(again.headers).toEqual(first.headers)
    const configuration = JSON.parse((await dialog.locator("pre").textContent()) ?? "")
    expect(configuration.mcpServers.runbooks).toEqual({
      type: "http",
      url: again.url,
      headersHelper: `cat '${headersFile}'`,
    })
    const token = /^Bearer (\S+)$/.exec(again.headers["Authorization"] ?? "")?.[1]
    expect(token).toBeDefined()
    await expect(dialog).not.toContainText(token ?? "")
    const overflow = await dialog.evaluate((panel) => {
      const box = panel.getBoundingClientRect()
      const close = panel.querySelector("[data-slot='dialog-close']")?.getBoundingClientRect()
      const outside = [...panel.querySelectorAll("p, code, pre, label")]
        .filter((el) => el.getBoundingClientRect().right > box.right + 1)
        .map((el) => el.tagName)
      const underClose = close
        ? [...panel.querySelectorAll("h2, p")].filter((el) => {
            const r = el.getBoundingClientRect()
            return r.right > close.left && r.top < close.bottom && r.bottom > close.top
          }).length
        : 0
      return { outside, underClose, scrolls: panel.scrollWidth > panel.clientWidth }
    })
    expect(overflow).toEqual({ outside: [], underClose: 0, scrolls: false })
    expect(await refused()).toEqual([])
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)

    expect((await fetch(again.url, { method: "POST" })).status).toBe(401)
    const headers = JSON.parse(fs.readFileSync(headersFile, "utf8")) as Record<string, string>
    const mcp = new Client({ name: "e2e", version: "0" })
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(again.url), { requestInit: { headers } }),
    )
    try {
      expect(await caller(mcp)("list_sessions")).toHaveLength(1)
      await expect(indicator.locator("button").first()).toHaveText("AI agent connected")
    } finally {
      await mcp.close()
    }

    await indicator.getByRole("button", { name: "Turn off AI agent access" }).click()
    await expect(indicator).toHaveCount(0)
    await expect.poll(() => fs.existsSync(endpointFile), { timeout: 10_000 }).toBe(false)
    const saved = JSON.parse(fs.readFileSync(path.join(userDataDir, "settings.json"), "utf8"))
    expect(saved.settings.agentAccess).toBe(false)
  })

  test("the dialog's copy icons sit at the top right of the command's box and the configuration's, cover none of their text, and copy each", async ({
    launch,
  }, testInfo) => {
    const { app, page } = await launch(launchOn(runbookFolder(testInfo), true))
    const { indicator, dialog } = agentAccessIn(page)
    await indicator.getByRole("button", { name: "AI agent access is on" }).click()
    const boxes = dialog.locator(".copy-box")
    await expect(boxes).toHaveCount(2)
    const readClipboard = () =>
      readFromMain(app, ({ clipboard }) => clipboard.readText(), undefined)

    for (const [index, name, shown] of [
      [0, "Copy Claude Code command", "code"],
      [1, "Copy HTTP configuration", "pre"],
    ] as const) {
      const box = boxes.nth(index)
      const text = (await box.locator(shown).textContent()) ?? ""
      expect(text).not.toBe("")
      const icon = box.getByRole("button", { name })
      const placed = await box.evaluate((frame, tag) => {
        const corner = frame.getBoundingClientRect()
        const button = frame.querySelector("button")?.getBoundingClientRect()
        const field = frame.querySelector(tag)
        if (button === undefined || field === null) return undefined
        const lines = document.createRange()
        lines.selectNodeContents(field)
        return {
          inside:
            button.left >= corner.left &&
            button.right <= corner.right &&
            button.top >= corner.top &&
            button.bottom <= corner.bottom,
          topRight:
            button.top - corner.top < corner.height / 2 &&
            button.left > corner.left + corner.width / 2,
          roomLeft: parseFloat(getComputedStyle(field).paddingRight) >= corner.right - button.left,
          covered: [...lines.getClientRects()].filter(
            (line) =>
              line.right > button.left &&
              line.left < button.right &&
              line.bottom > button.top &&
              line.top < button.bottom,
          ).length,
        }
      }, shown)
      expect(placed, name).toEqual({ inside: true, topRight: true, roomLeft: true, covered: 0 })

      await runInMain(app, ({ clipboard }) => clipboard.clear(), undefined)
      await icon.click()
      await expect.poll(readClipboard, { message: name }).toBe(text)
    }
  })

  test("with another program on its port, the indicator and the dialog say no agent can reach the app", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const holder = net.createServer()
    await new Promise<void>((resolve) => {
      holder.listen(0, "127.0.0.1", resolve)
    })
    const { port } = holder.address() as net.AddressInfo
    try {
      const { page } = await launch({
        ...launchOn(runbookFolder(testInfo), true),
        env: { RUNBOOKS_TEST_AGENT_PORT: String(port) },
      })
      const { indicator, dialog } = agentAccessIn(page)
      const cannot = "AI agent access is on, but no agent can reach the app"
      await expect(indicator).toHaveText(cannot)
      await indicator.getByRole("button", { name: cannot }).click()
      await expect(dialog).toContainText("No agent can reach the app:")
      await expect(dialog).toContainText(String(port))
      await expect(dialog.locator("code")).toHaveCount(0)
      expect(fs.existsSync(path.join(userDataDir, "agent-mcp.json"))).toBe(false)
    } finally {
      await new Promise((resolve) => {
        holder.close(resolve)
      })
    }
  })

  test("with agent access off, the app writes no endpoint, and runbooks mcp --app answers each call AppUnavailable", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const { page } = await launch(launchOn(runbookFolder(testInfo), false))
    await trust(page)
    const mcp = await forwardingAgent(userDataDir)
    try {
      const answered = await mcp.callTool({ name: "list_sessions", arguments: {} })
      expect(answered.isError).toBe(true)
      expect(answered.structuredContent).toMatchObject({ error: { _tag: "AppUnavailable" } })
    } finally {
      await mcp.close()
    }
    expect(fs.existsSync(path.join(userDataDir, "agent-mcp.json"))).toBe(false)
    expect(fs.existsSync(path.join(userDataDir, "agent-mcp-headers.json"))).toBe(false)
  })
})
