/**
 * Agent access, end to end: the old app's electron/e2e/agent-access.spec.ts
 * as the app's MCP tools change it (`agentTools` and `unsubmittedReader`
 * in baseline/behaviour-changes.ts, which baseline/gate/e2eSpecs.ts names for
 * it): the tools take the engine's arguments and give its results, and the
 * person answers an agent's request in the block, with Approve or Deny. As
 * there, the first test launches with no settings file, finds access off, and
 * turns it on from the Header's Menu (AI Agent Access…); the others launch
 * with the setting (packages/app-main/src/agentAccess.ts). The app listens on
 * a free port (RUNBOOKS_TEST_AGENT_PORT=0).
 *
 * - The person turns access off and on again with the dialog's switch,
 *   which the indicator opens: the dialog shows the URL agents reach, whole
 *   inside it, and an agent connects there with the headers file it names.
 *   The indicator says an agent is connected once one sends a command,
 *   with what it last did, and its X turns access off, which the settings
 *   file then says.
 * - The dialog's command and configuration each have a copy icon at the top
 *   right of their box, which covers none of the text and puts that text on
 *   the clipboard.
 * - With another program on the port, the indicator and the dialog say no
 *   agent can reach the app.
 * - An agent over HTTP, with the token from agent-mcp.json, is stopped at
 *   the form its block reads, and at the value the person typed into it
 *   until it confirms it, submits it, and asks to run the block; the
 *   person approves in the block, and the agent reads the run's log and
 *   output.
 * - An agent through `runbooks mcp --app` fills in the form (the window
 *   shows the value), submits it and asks again; the person denies, and
 *   nothing runs.
 * - With access off, the app writes no endpoint, and `runbooks mcp --app`
 *   answers each call AppUnavailable.
 *
 * Runs against the build in app-out/: `just test-e2e` builds it first.
 */
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import type { Page, TestInfo } from "@playwright/test"
import { expect, type LaunchOptions, test, trust } from "./fixtures.ts"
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

/** Writes the runbook in the test's output folder, and gives its folder. */
function runbookFolder(testInfo: TestInfo): string {
  const folder = testInfo.outputPath("runbook")
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folder, "runbook.mdx"), RUNBOOK)
  return folder
}

/** The launch: the runbook, agent access as `on`, and any free port. */
const launchOn = (folder: string, on: boolean): LaunchOptions => ({
  args: [folder],
  env: { RUNBOOKS_TEST_AGENT_PORT: "0" },
  settings: { agentAccess: on },
})

interface Endpoint {
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
}

/** The endpoint the app wrote in its user data folder, once it listens. */
async function endpointOf(userDataDir: string): Promise<Endpoint> {
  const file = path.join(userDataDir, "agent-mcp.json")
  await expect.poll(() => fs.existsSync(file), { timeout: 10_000 }).toBe(true)
  return JSON.parse(fs.readFileSync(file, "utf8")) as Endpoint
}

/** A tool's call and its `{ result }`, failing on a tool error with its text. */
function caller(mcp: Client) {
  return async (name: string, args: Record<string, unknown> = {}) => {
    const answered = await mcp.callTool({ name, arguments: args })
    expect(answered.isError ?? false, JSON.stringify(answered.content)).toBe(false)
    return (answered.structuredContent as { result: any }).result
  }
}

/** An agent through `runbooks mcp --app`, for the app whose user data folder is `userDataDir`. */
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

/**
 * Records what the page's Content-Security-Policy refuses from now on, as
 * the directive and what it blocked, and returns a reader of it (as
 * inputs.spec.ts's).
 */
async function watchPolicy(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const refused: string[] = []
    Object.assign(globalThis, { refusedByPolicy: refused })
    document.addEventListener("securitypolicyviolation", (event) => {
      refused.push(`${event.effectiveDirective} ${event.blockedURI}`)
    })
  })
  return () => page.evaluate(() => [...(Reflect.get(globalThis, "refusedByPolicy") as string[])])
}

/** The agent access indicator, and the AI Agent Access dialog with its switch. */
function agentAccessIn(page: Page) {
  const dialog = page.getByRole("dialog", { name: "AI Agent Access" })
  return {
    indicator: page.getByTestId("agent-indicator"),
    dialog,
    enabled: dialog.getByTestId("agent-access-enabled"),
  }
}

/** Submits the form as the agent, and asks to run greet: the person is asked, in the block. */
async function askToGreet(page: Page, call: ReturnType<typeof caller>, session: string) {
  // Submitted as its Submit button does, which no one approves: its values then reach greet.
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
    // No settings file: access is off by default.
    const { page } = await launch({ args: [folder], env: { RUNBOOKS_TEST_AGENT_PORT: "0" } })
    await trust(page)
    // Off by default: turned on from the Header's Menu, as today's.
    await page.getByRole("button", { name: "Menu" }).click()
    await page.getByRole("menuitem", { name: "AI Agent Access…" }).click()
    const { dialog, enabled } = agentAccessIn(page)
    await expect(enabled).not.toBeChecked()
    // Checked once main listens.
    await enabled.click()
    await expect(enabled).toBeChecked()
    await page.keyboard.press("Escape")
    await expect(dialog).toBeHidden()
    const endpoint = await endpointOf(userDataDir)
    expect(endpoint.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    expect((await fetch(endpoint.url, { method: "POST" })).status).toBe(401)
    // The token is also in the headers file, which a client's headersHelper reads.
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

      // greet waits for the form it reads, which waits for its Name.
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
      // A value the person typed is not one the agent reviewed.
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
      // The request shows what the run runs: greet's script, and NAME as the agent set it.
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

      // The window shows the run, and the request is gone.
      const greet = page.locator("#runbook-block-greet")
      await expect(greet).toHaveAttribute("data-status", "Done")
      await expect(greet).toHaveAttribute("data-outcome", "success")
      await expect(greet.getByLabel("Log output", { exact: true })).toContainText("hello e2e")
      await expect(request).toHaveCount(0)
      // The indicator says an agent is acting, with what it last did: the reads since don't change it.
      await expect(page.getByTestId("agent-indicator").locator("button").first()).toHaveText(
        "AI agent connected · Asked to run greet",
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
      // Typed into the window's form.
      await expect(page.locator("#runbook-block-config").getByLabel("Name")).toHaveValue("e2e")
      const { approval, request } = await askToGreet(page, call, session)
      await request.getByRole("button", { name: "Deny" }).click()
      await expect(request).toHaveCount(0)

      // The agent reads that it was not approved, and greet never ran.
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
    // Off: the switch shows it once the engine has saved it, and the listener stops.
    await enabled.click()
    await expect(enabled).not.toBeChecked()
    await expect.poll(() => fs.existsSync(endpointFile), { timeout: 10_000 }).toBe(false)
    await expect(indicator).toHaveCount(0)
    await expect(dialog.locator("code")).toHaveCount(0)
    // On again: listening, with the launch's token.
    await enabled.click()
    await expect(enabled).toBeChecked()
    const url = dialog.locator("code").first()
    await expect(url).toHaveText(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    const again = await endpointOf(userDataDir)
    expect(await url.textContent()).toBe(again.url)
    expect(again.headers).toEqual(first.headers)
    // The configuration's headersHelper reads the app's headers file.
    const configuration = JSON.parse((await dialog.locator("pre").textContent()) ?? "")
    expect(configuration.mcpServers.runbooks).toEqual({
      type: "http",
      url: again.url,
      headersHelper: `cat '${headersFile}'`,
    })
    // It never shows the token.
    const token = /^Bearer (\S+)$/.exec(again.headers["Authorization"] ?? "")?.[1]
    expect(token).toBeDefined()
    await expect(dialog).not.toContainText(token ?? "")
    // Everything stays inside the dialog: the long command and configuration
    // wrap in their boxes, and nothing reaches under the close button.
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
    // Opening it added nothing the CSP refuses: it is not modal (agentAccess.tsx).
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
      // An agent acting, which has changed nothing yet.
      await expect(indicator.locator("button").first()).toHaveText("AI agent connected")
    } finally {
      await mcp.close()
    }

    // The indicator's X turns it off, through the engine's settings store.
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
      // In the corner, inside the box, with the box's padding reserved for it and no line of text under it.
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

      // Nothing on the clipboard before the click, so only the click can put the text there.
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
    // Long after a listener would have written them.
    expect(fs.existsSync(path.join(userDataDir, "agent-mcp.json"))).toBe(false)
    expect(fs.existsSync(path.join(userDataDir, "agent-mcp-headers.json"))).toBe(false)
  })
})
