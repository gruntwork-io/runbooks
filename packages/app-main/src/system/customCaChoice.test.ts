import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { X509Certificate } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { BrowserWindow, MessageBoxOptions, OpenDialogOptions } from "electron"
import { Effect } from "effect"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { testSessionCipher } from "@runbooks/core/test-utils/TestSessionCipher"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { appEngine } from "../engine.ts"
import { chooseCustomCa, chooseDialogOptions, customCaMenu, NOT_TRUSTED } from "./customCaChoice.ts"
import { BUNDLE_FILE, makeMainTrust } from "./trust.ts"

const FIXTURES = path.resolve(import.meta.dir, "../../../../test/fixtures/tls")
const CA_FILE = path.join(FIXTURES, "ca.pem")
const KEY_FILE = path.join(FIXTURES, "ca-key.pem")
const CA = new X509Certificate(readFileSync(CA_FILE)).toString()

let folder: string
beforeEach(() => {
  folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-custom-ca-")))
  mkdirSync(path.join(folder, "user data"))
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

describe("the Custom CA Certificate menu item", () => {
  it("opens the window's dialog, from the app menu's settings on macOS and Help's elsewhere, with today's id", () => {
    const item = { id: "custom-ca", label: "Custom CA Certificate…" }
    expect(customCaMenu("darwin")).toEqual([
      { menu: "app", section: "settings", command: "customCa", item },
    ])
    for (const platform of ["linux", "win32"] as const)
      expect(customCaMenu(platform)).toEqual([
        { menu: "Help", section: "settings", command: "customCa", item },
      ])
  })
})

describe("Choose File…", () => {
  it("asks for a certificate file as today's dialog does, starting in the folder of the one set now", () => {
    expect(chooseDialogOptions(null)).toEqual({
      title: "Choose a CA Certificate",
      buttonLabel: "Trust",
      properties: ["openFile"],
      filters: [
        { name: "Certificates", extensions: ["pem", "crt", "cer", "cert"] },
        { name: "All Files", extensions: ["*"] },
      ],
    })
    expect(chooseDialogOptions("/certs/corp/ca.pem").defaultPath).toBe("/certs/corp")
  })

  /** Chooses `picked` (undefined: cancels) over the app's engine; gives what it asked, said, trusted and saved. */
  const choosing = (picked: string | undefined, before: string | null = null) => {
    const asked: OpenDialogOptions[] = []
    const said: MessageBoxOptions[] = []
    const tls = {
      getCACertificates: () => [],
      setDefaultCACertificates: () => {},
    }
    const trust = makeMainTrust({
      bundle: path.join(folder, "user data", BUNDLE_FILE),
      tls,
      env: {},
      log: () => {},
    })
    const dialog = {
      showOpenDialog: (_window: BrowserWindow, options: OpenDialogOptions) => {
        asked.push(options)
        return Promise.resolve(
          picked === undefined
            ? { canceled: true, filePaths: [] }
            : { canceled: false, filePaths: [picked] },
        )
      },
      showMessageBox: (_window: BrowserWindow, options: MessageBoxOptions) => {
        said.push(options)
        return Promise.resolve({ response: 0, checkboxChecked: false })
      },
    }
    return Effect.runPromise(
      Effect.gen(function* () {
        const person = yield* makeInProcessClient("person")
        if (before !== null) yield* person.ChangeSettings({ changes: { caBundleFile: before } })
        yield* chooseCustomCa({ window: {} as BrowserWindow, dialog: dialog as never, trust })
        const { settings } = yield* person.GetSettings()
        return { asked, said, trusted: trust.custom(), saved: settings.caBundleFile }
      }).pipe(
        Effect.scoped,
        Effect.provide(NodeFileSystemLive),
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
  }

  it("trusts the file's certificates and saves it as the setting", async () => {
    const { asked, said, trusted, saved } = await choosing(CA_FILE)
    expect(asked).toHaveLength(1)
    expect(said).toEqual([])
    expect(trusted).toEqual([CA])
    expect(saved).toBe(CA_FILE)
  })

  it("starts in the folder of the file set now", async () => {
    const { asked } = await choosing(undefined, CA_FILE)
    expect(asked[0]?.defaultPath).toBe(FIXTURES)
  })

  it("changes nothing for a file with no certificate, and says why in main's message box", async () => {
    const { said, trusted, saved } = await choosing(KEY_FILE)
    expect(said).toEqual([
      {
        type: "error",
        message: NOT_TRUSTED,
        detail: "The file has no certificates. Choose the CA's certificate, not a key.",
      },
    ])
    expect(trusted).toEqual([])
    expect(saved).toBeNull()
  })

  it("does nothing when the person cancels", async () => {
    const { said, trusted, saved } = await choosing(undefined)
    expect([said, trusted, saved]).toEqual([[], [], null])
  })
})
