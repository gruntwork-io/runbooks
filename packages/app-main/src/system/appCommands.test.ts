import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { testSessionCipher } from "@runbooks/core/test-utils/TestSessionCipher"
import { appEngine } from "../engine.ts"
import { serveAppCommands } from "./appCommands.ts"

let folder: string
beforeEach(() => {
  folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-app-commands-")))
  mkdirSync(path.join(folder, "user data"))
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

/** Waits until `holds`, or fails after two seconds. */
const until = (holds: () => boolean) =>
  Effect.promise(async () => {
    for (let i = 0; i < 200 && !holds(); i++) await Bun.sleep(10)
    if (!holds()) throw new Error("It did not happen within two seconds.")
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
          },
          (line) => logged.push(line),
        )
        const page = yield* makeInProcessClient("person")
        // The watch subscribes as it starts: send until it hears the first.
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
        ] as const)
          yield* page.SendAppCommand({ command })
        yield* until(() => ran.length === 3)
      }).pipe(
        Effect.scoped,
        Effect.provide(
          appEngine({
            boilerplate: { path: "/app/resources/bin/boilerplate", whenMissing: "Reinstall." },
            boilerplateWasm: {
              folder: "/app/resources/wasm",
              whenMissing: "Reinstall.",
              worker: "/app/main/wasmWorker.js",
            },
            userData: path.join(folder, "user data"),
            legacySettings: path.join(folder, "user data"),
            appVersion: "0.31.0",
            processEnvironment: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
            fakeCredentials: false,
            sessionCipher: testSessionCipher({ key: 1 }),
          }),
        ),
      ),
    )
    expect(ran).toEqual(["installCli", "uninstallCli", "chooseCustomCa"])
    expect(logged).toEqual(["Main could not run openRunbook: Error: no window"])
  })
})
