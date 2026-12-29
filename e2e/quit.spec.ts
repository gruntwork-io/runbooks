import fs from "node:fs"
import path from "node:path"
import { call } from "./bridge.ts"
import { expect, type Launched, type LaunchOptions, test } from "./fixtures.ts"

const TRAPS_TERM = `#!/usr/bin/env bash
trap 'sleep 1; echo stopped > "$QUIT_PROBE/stopped"; exit 0' TERM
echo started > "$QUIT_PROBE/started"
while :; do sleep 0.2; done
`

const IGNORES_TERM = `#!/usr/bin/env bash
trap 'echo stopping > "$QUIT_PROBE/stopping"' TERM
echo $$ > "$QUIT_PROBE/started"
while :; do sleep 0.2; done
`

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

let folder: string
test.beforeEach(({}, testInfo) => {
  folder = testInfo.outputPath("quit")
  fs.mkdirSync(folder, { recursive: true })
})
test.afterEach(() => fs.rmSync(folder, { recursive: true, force: true }))

test.describe("quitting the app", () => {
  const running = async (launch: (options: LaunchOptions) => Promise<Launched>, script: string) => {
    const runbook = path.join(folder, "runbook")
    const probe = path.join(folder, "probe")
    fs.mkdirSync(runbook)
    fs.mkdirSync(probe)
    fs.writeFileSync(path.join(runbook, "runbook.mdx"), '<Command id="trap" path="trap.sh" />\n')
    fs.writeFileSync(path.join(runbook, "trap.sh"), script, { mode: 0o755 })

    const { app, page } = await launch({ env: { QUIT_PROBE: probe } })
    const opened = (await call(page, "open", "OpenSession", {
      path: path.join(runbook, "runbook.mdx"),
    })) as { value: { _tag: string; session: { session: string; trust: { hash: string } } } }
    expect(opened.value._tag).toBe("Opened")
    const { session, trust } = opened.value.session
    await call(page, "trust", "TrustSession", { session, hash: trust.hash })
    await call(page, "run", "RunBlock", { session, block: "trap" })
    const started = path.join(probe, "started")
    await expect
      .poll(() => (fs.existsSync(started) ? fs.readFileSync(started, "utf8") : ""))
      .toMatch(/\S/)
    return { app, probe }
  }

  test("gives a running script its grace to clean up before the app exits", async ({ launch }) => {
    const { app, probe } = await running(launch, TRAPS_TERM)
    await app.close()
    expect(fs.readdirSync(probe).sort()).toEqual(["started", "stopped"])
  })

  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const)
    test(`leaves no script running when ${signal} comes, and all three signals again during the script's grace`, async ({
      launch,
    }) => {
      const { app, probe } = await running(launch, IGNORES_TERM)
      const script = Number(fs.readFileSync(path.join(probe, "started"), "utf8"))
      const main = app.process()
      try {
        main.kill(signal)
        await expect.poll(() => fs.existsSync(path.join(probe, "stopping"))).toBe(true)
        await expect
          .poll(
            () => {
              if (alive(script))
                for (const again of ["SIGTERM", "SIGHUP", "SIGINT"] as const) main.kill(again)
              return main.signalCode ?? main.exitCode
            },
            { timeout: 15_000 },
          )
          .toBe(0)
        await expect.poll(() => alive(script)).toBe(false)
      } finally {
        if (alive(script)) process.kill(script, "SIGKILL")
      }
    })
})
