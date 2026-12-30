import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, FiberSet, type Scope } from "effect"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { EngineClient, EngineServed } from "@runbooks/core/protocol"
import { testSessionCipher } from "@runbooks/core/test-utils/TestSessionCipher"
import { unchangedSystemTrust } from "@runbooks/core/test-utils/TestSystemTrust"
import { appEngine } from "../engine.ts"
import { serveAppCommands } from "./appCommands.ts"
import { makeStopQuestion } from "./stopQuestion.ts"
import { closeRunbook } from "./systemMenu.ts"

let folder: string
beforeEach(() => {
  folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-app-commands-")))
  mkdirSync(path.join(folder, "user data"))
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

const until = (holds: () => boolean) =>
  Effect.promise(async () => {
    for (let i = 0; i < 200 && !holds(); i++) await Bun.sleep(10)
    if (!holds()) throw new Error("It did not happen within two seconds.")
  })

const engine = () =>
  appEngine({
    watch: "off",
    systemTrust: unchangedSystemTrust,
    boilerplate: { path: "/app/resources/bin/boilerplate", whenMissing: "Reinstall." },
    previewParserWorker: "/app/main/previewParserWorker.js",
    boilerplateWasm: {
      folder: "/app/resources/wasm",
      whenMissing: "Reinstall.",
      worker: "/app/main/wasmWorker.js",
    },
    userData: path.join(folder, "user data"),
    legacySettings: path.join(folder, "user data"),
    appVersion: "0.31.0",
    processEnvironment: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
    packaged: true,
    plugins: {
      binDir: "/app/resources/bin",
      lockFile: "/app/resources/plugins.lock",
      whenMissing: "Reinstall.",
    },
    sessionCipher: testSessionCipher({ key: 1 }),
  })

describe("the app commands the window sends", () => {
  it("runs each one's action in order, and logs one whose action throws, running the next", async () => {
    const ran: string[] = []
    const logged: string[] = []
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* serveAppCommands(
          {
            chooseCustomCa: () => ran.push("chooseCustomCa"),
            openRunbook: () => {
              throw new Error("no window")
            },
            installCli: () => ran.push("installCli"),
            uninstallCli: () => ran.push("uninstallCli"),
            closeRunbook: () => ran.push("closeRunbook"),
            reloadRunbook: () => ran.push("reloadRunbook"),
            zoomIn: () => ran.push("zoomIn"),
            zoomOut: () => ran.push("zoomOut"),
            actualSize: () => ran.push("actualSize"),
            closeLaunchNotice: () => ran.push("closeLaunchNotice"),
            retryLaunch: () => ran.push("retryLaunch"),
          },
          (line) => logged.push(line),
        )
        const page = yield* makeInProcessClient("person")
        while (ran.length === 0) {
          yield* page.SendAppCommand({ command: "chooseCustomCa" })
          yield* Effect.sleep(5)
        }
        ran.length = 0
        for (const command of [
          "openRunbook",
          "installCli",
          "uninstallCli",
          "chooseCustomCa",
          "closeRunbook",
          "reloadRunbook",
          "zoomIn",
          "zoomOut",
          "actualSize",
          "closeLaunchNotice",
          "retryLaunch",
        ] as const)
          yield* page.SendAppCommand({ command })
        yield* until(() => ran.length === 10)
      }).pipe(Effect.scoped, Effect.provide(engine())),
    )
    expect(ran).toEqual([
      "installCli",
      "uninstallCli",
      "chooseCustomCa",
      "closeRunbook",
      "reloadRunbook",
      "zoomIn",
      "zoomOut",
      "actualSize",
      "closeLaunchNotice",
      "retryLaunch",
    ])
    expect(logged).toEqual(["Main could not run openRunbook: Error: no window"])
  })
})

describe("Close Runbook after a switch", () => {
  const runbook = (name: string) => {
    mkdirSync(path.join(folder, name))
    writeFileSync(path.join(folder, name, "runbook.mdx"), `# The ${name} runbook\n`)
    return path.join(folder, name, "runbook.mdx")
  }

  const switchThenClose = (
    close: (
      page: EngineClient,
      action: Effect.Effect<void>,
      reloaded: () => boolean,
    ) => Effect.Effect<void, unknown, Scope.Scope | EngineServed>,
  ) => {
    const paths = {
      switched: runbook("switched"),
      beside: runbook("beside"),
      shown: runbook("shown"),
    }
    let reloads = 0
    const logged: string[] = []
    return Effect.runPromise(
      Effect.gen(function* () {
        const page = yield* makeInProcessClient("person")
        const saved = yield* page.OpenSession({ path: paths.switched })
        if (saved._tag !== "Opened") throw new Error("switched didn't open")
        yield* page.CloseSession({ session: saved.session.session })
        yield* page.OpenSession({ path: paths.beside })
        const shown = yield* page.OpenSession({ path: paths.shown })
        if (shown._tag !== "Opened") throw new Error("shown didn't open")
        yield* page.ResumeSession({
          session: saved.session.session,
          replacing: shown.session.session,
        })
        const main = yield* makeInProcessClient("person")
        yield* close(
          page,
          closeRunbook(main, {
            stopQuestion: makeStopQuestion({ show: () => Promise.resolve(1), front: () => {} }),
            reload: () => reloads++,
            log: (line) => logged.push(line),
          }),
          () => reloads > 0,
        )
        const open = (yield* page.ListSessions()).map((s) => path.basename(path.dirname(s.path)))
        return { open, reloads, logged }
      }).pipe(Effect.scoped, Effect.provide(engine())),
    )
  }

  it("from File's item, closes the session the switch opened, and reloads the page", async () => {
    expect(await switchThenClose((_page, action) => action)).toEqual({
      open: ["beside"],
      reloads: 1,
      logged: [],
    })
  })

  it("from the window's (the closeRunbook app command), closes that same session, with File's action", async () => {
    expect(
      await switchThenClose((page, action, reloaded) =>
        Effect.gen(function* () {
          const run = yield* FiberSet.makeRuntimePromise<EngineServed>()
          let watching = false
          let closes = 0
          yield* serveAppCommands(
            {
              chooseCustomCa: () => {
                watching = true
              },
              openRunbook: () => {},
              installCli: () => {},
              uninstallCli: () => {},
              reloadRunbook: () => {},
              zoomIn: () => {},
              zoomOut: () => {},
              actualSize: () => {},
              closeLaunchNotice: () => {},
              retryLaunch: () => {},
              closeRunbook: () => {
                closes++
                void run(action)
              },
            },
            () => {},
          )
          while (!watching) {
            yield* page.SendAppCommand({ command: "chooseCustomCa" })
            yield* Effect.sleep(5)
          }
          yield* page.SendAppCommand({ command: "closeRunbook" })
          yield* until(() => closes === 1 && reloaded())
        }),
      ),
    ).toEqual({ open: ["beside"], reloads: 1, logged: [] })
  })
})
