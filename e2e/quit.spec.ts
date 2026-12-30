import fs from "node:fs"
import path from "node:path"
import { call } from "./bridge.ts"
import { expect, type Launched, type LaunchOptions, test } from "./fixtures.ts"
import { readFromMain, runInMain } from "./main-process.ts"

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

/** Answers each box in turn, with Keep running past the last, and writes each to `file`. */
const answerBoxes = (app: Launched["app"], file: string, answers: ReadonlyArray<string>) =>
  runInMain(
    app,
    ({ dialog }, sent) => {
      const node = process.getBuiltinModule("node:fs")
      const left = [...sent.answers]
      dialog.showMessageBox = (async (...args: unknown[]) => {
        const { message, detail, buttons } = args.at(-1) as Electron.MessageBoxOptions
        node.appendFileSync(sent.file, `${JSON.stringify({ message, detail, buttons })}\n`)
        const response = buttons?.indexOf(left.shift() ?? "Keep running")
        return { response, checkboxChecked: false }
      }) as typeof dialog.showMessageBox
    },
    { file, answers },
  )

const boxesIn = (file: string): unknown[] =>
  fs.existsSync(file)
    ? fs
        .readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : []

const ASKS_AT_CLOSE = {
  message: "Stop the running script?",
  detail: "A script is still running. Closing Runbooks stops it.",
  buttons: ["Keep running", "Stop and close"],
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
    return { app, page, probe, session }
  }

  test("asks before a quit stops a running script, and Keep running leaves the app, its window and the script going", async ({
    launch,
  }) => {
    const { app, page, probe, session } = await running(launch, TRAPS_TERM)
    const boxes = path.join(folder, "boxes")
    await answerBoxes(app, boxes, ["Keep running", "Stop and close"])

    await runInMain(
      app,
      ({ app: electronApp }) => void setImmediate(() => electronApp.quit()),
      undefined,
    )
    await expect.poll(() => boxesIn(boxes)).toEqual([ASKS_AT_CLOSE])
    expect(await call(page, "after", "GetSession", { session })).toMatchObject({
      value: { blocks: [{ status: { _tag: "Running" } }] },
    })
    expect(
      await readFromMain(
        app,
        ({ BrowserWindow }) => BrowserWindow.getAllWindows().map((window) => window.isVisible()),
        undefined,
      ),
    ).toEqual([true])
    expect(fs.readdirSync(probe)).toEqual(["started"])

    const exited = app.waitForEvent("close")
    await runInMain(
      app,
      ({ BrowserWindow }) =>
        void setImmediate(() => {
          BrowserWindow.getAllWindows()[0]?.close()
        }),
      undefined,
    )
    await exited
    expect(boxesIn(boxes)).toEqual([ASKS_AT_CLOSE, ASKS_AT_CLOSE])
    expect(fs.readdirSync(probe).sort()).toEqual(["started", "stopped"])
  })

  test("asks again when a second quit takes the box down", async ({ launch }) => {
    const { app, probe } = await running(launch, TRAPS_TERM)
    const boxes = path.join(folder, "boxes")
    await runInMain(
      app,
      ({ app: electronApp, dialog }, file) => {
        const node = process.getBuiltinModule("node:fs")
        let asked = 0
        dialog.showMessageBox = (async (...args: unknown[]) => {
          const { message, detail, buttons } = args.at(-1) as Electron.MessageBoxOptions
          node.appendFileSync(file, `${JSON.stringify({ message, detail, buttons })}\n`)
          if (++asked > 1) return { response: 1, checkboxChecked: false }
          // macOS's sheet ends about this long after the quit that takes it down.
          await new Promise<void>((resolve) => {
            electronApp.once("before-quit", () => setTimeout(resolve, 100))
          })
          return { response: 0, checkboxChecked: false }
        }) as typeof dialog.showMessageBox
      },
      boxes,
    )
    const quit = () =>
      runInMain(
        app,
        ({ app: electronApp }) => void setImmediate(() => electronApp.quit()),
        undefined,
      )

    await quit()
    await expect.poll(() => boxesIn(boxes)).toEqual([ASKS_AT_CLOSE])
    const exited = app.waitForEvent("close")
    await quit()
    await exited
    expect(boxesIn(boxes)).toEqual([ASKS_AT_CLOSE, ASKS_AT_CLOSE])
    expect(fs.readdirSync(probe).sort()).toEqual(["started", "stopped"])
  })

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
      const boxes = path.join(folder, "boxes")
      await answerBoxes(app, boxes, [])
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
        expect(boxesIn(boxes)).toEqual([])
      } finally {
        if (alive(script)) process.kill(script, "SIGKILL")
      }
    })
})
