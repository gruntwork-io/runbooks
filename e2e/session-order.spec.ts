import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Page } from "@playwright/test"
import {
  expect,
  INSECURE_SESSION_KEY,
  type Launched,
  type LaunchOptions,
  openFileEvent,
  runbookHeading,
  test,
  trust,
} from "./fixtures.ts"
import { seenAs } from "./seenAs.ts"

const SCRIPTS = {
  "generate.sh": `#!/bin/bash
echo generated > "$GENERATED_FILES/kept.txt"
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
    `# ${name}\n\n<Command id="generate" path="generate.sh" />\n`,
  )
  for (const [file, script] of Object.entries(SCRIPTS))
    fs.writeFileSync(path.join(at, file), script)
  return path.join(at, "runbook.mdx")
}

type Launch = (options?: LaunchOptions) => Promise<Launched>

const started = (
  launch: Launch,
  args: string[] = [],
  cwd = NOWHERE,
  env: Record<string, string> = {},
) => launch({ args, cwd, env: { ...INSECURE_SESSION_KEY, ...env } })

const shown = (page: Page, name: string) =>
  expect(runbookHeading(page, name)).toBeVisible({ timeout: 60_000 })

const block = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

async function generate(page: Page) {
  await block(page, "generate").getByRole("button", seenAs("Run")).click()
  await expect(block(page, "generate").locator(".block-status")).toHaveText("Done")
}

test.describe("the session a restart comes back to", () => {
  const localThenService = async (launch: Launch) => {
    const local = runbook("local-setup")
    const service = runbook("new-service-launch")
    const launched = await started(launch, [local])
    const { app, page } = launched
    await shown(page, "local-setup")
    await trust(page)
    await generate(page)
    await openFileEvent(app, service)
    await shown(page, "new-service-launch")
    return launched
  }

  const restartShows = async (launch: Launch, app: ElectronApplication, name: string) => {
    await app.close()
    const home = path.join(folder, "home")
    fs.mkdirSync(home)
    const again = await started(launch, [], home, { HOME: home, USERPROFILE: home })
    await shown(again.page, name)
  }

  test("is the one opened second from the file manager, which was on screen", async ({
    launch,
  }) => {
    const { app } = await localThenService(launch)
    await restartShows(launch, app, "new-service-launch")
  })
})
