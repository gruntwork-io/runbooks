import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Page } from "@playwright/test"
import {
  clickMenuItem,
  expect,
  INSECURE_SESSION_KEY,
  type Launched,
  type LaunchOptions,
  openFileEvent,
  runbookHeading,
  test,
  trust,
} from "./fixtures.ts"
import { readFromMain } from "./main-process.ts"

const SCRIPTS = {
  "generate.sh": `#!/bin/bash
echo generated > "$GENERATED_FILES/kept.txt"
`,
  "stays.sh": `#!/bin/bash
trap '' TERM
echo waiting
for _ in $(seq 1 40); do sleep 0.2; done
`,
}

const NOWHERE = path.parse(process.cwd()).root

let folder: string
test.beforeEach(({}, testInfo) => {
  const made = testInfo.outputPath("session-order")
  fs.mkdirSync(made, { recursive: true })
  folder = fs.realpathSync(made)
})

function runbook(name: string): string {
  const at = path.join(folder, name)
  fs.mkdirSync(at)
  fs.writeFileSync(
    path.join(at, "runbook.mdx"),
    `# ${name}\n\n<Command id="generate" path="generate.sh" />\n\n<Command id="stays" path="stays.sh" />\n`,
  )
  for (const [file, script] of Object.entries(SCRIPTS))
    fs.writeFileSync(path.join(at, file), script)
  return path.join(at, "runbook.mdx")
}

type Launch = (options?: LaunchOptions) => Promise<Launched>

const started = (launch: Launch, args: string[] = [], cwd = NOWHERE) =>
  launch({ args, cwd, env: INSECURE_SESSION_KEY })

const shown = (page: Page, name: string) =>
  expect(runbookHeading(page, name)).toBeVisible({ timeout: 60_000 })

const sessionName = async (page: Page) => {
  const name = page.getByTestId("session-name")
  await expect(name).toHaveText(/^[a-z]+-[a-z]+$/)
  return name.innerText()
}

const block = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

async function generate(page: Page) {
  await block(page, "generate").getByRole("button", { name: "Run", exact: true }).click()
  await expect(block(page, "generate").locator(".block-status")).toHaveText("Done")
}

const recentMenu = (app: ElectronApplication) =>
  readFromMain(
    app,
    ({ Menu }) =>
      Menu.getApplicationMenu()
        ?.getMenuItemById("open-recent")
        ?.submenu?.items.map(({ label }) => label),
    undefined,
  )

test.describe("the session a restart comes back to", () => {
  const localThenService = async (launch: Launch, inLocal?: (page: Page) => Promise<void>) => {
    const local = runbook("local-setup")
    const service = runbook("new-service-launch")
    const launched = await started(launch, [local])
    const { app, page } = launched
    await shown(page, "local-setup")
    await trust(page)
    await generate(page)
    const localName = await sessionName(page)
    await inLocal?.(page)
    await openFileEvent(app, service)
    await shown(page, "new-service-launch")
    return { ...launched, localName }
  }

  const restartShows = async (launch: Launch, app: ElectronApplication, name: string) => {
    await app.close()
    const again = await started(launch)
    await shown(again.page, name)
  }

  test("is the one opened second from the file manager, which was on screen", async ({
    launch,
  }) => {
    const { app } = await localThenService(launch)
    await restartShows(launch, app, "new-service-launch")
  })

  test("is the one chosen again under File > Open Recent", async ({ launch }) => {
    const { app, page, localName } = await localThenService(launch)
    const recent = `local-setup (${localName})`
    await expect.poll(() => recentMenu(app)).toContain(recent)
    await clickMenuItem(app, ["File", "Open Recent", recent])
    await shown(page, "local-setup")
    await restartShows(launch, app, "local-setup")
  })

  test("is the one on screen while a script behind it ignores the signal to stop", async ({
    launch,
  }) => {
    const { app } = await localThenService(launch, async (page) => {
      await block(page, "stays").getByRole("button", { name: "Run", exact: true }).click()
      await expect(block(page, "stays").getByLabel("Log output", { exact: true })).toContainText(
        "waiting",
      )
    })
    await restartShows(launch, app, "new-service-launch")
  })

  test("is, from a terminal folder, the one launched from that folder", async ({ launch }) => {
    const first = runbook("launched-here")
    const other = runbook("from-the-file-manager")
    const terminal = path.join(folder, "terminal")
    fs.mkdirSync(terminal)
    const launched = await started(launch, [first], terminal)
    await shown(launched.page, "launched-here")
    await openFileEvent(launched.app, other)
    await shown(launched.page, "from-the-file-manager")
    await launched.app.close()

    const again = await started(launch, [], terminal)
    await shown(again.page, "launched-here")
  })
})
