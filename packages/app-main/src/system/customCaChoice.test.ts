import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { X509Certificate } from "node:crypto"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import type { BrowserWindow, MessageBoxOptions, OpenDialogOptions } from "electron"
import { Effect } from "effect"
import { parseCustomCa } from "@runbooks/core/domain/system/customCa"
import { CUSTOM_CA_ITEM } from "@runbooks/core/domain/vcs/forge-failure"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { testSessionCipher } from "@runbooks/core/test-utils/TestSessionCipher"
import { unchangedSystemTrust } from "@runbooks/core/test-utils/TestSystemTrust"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { appEngine } from "../engine.ts"
import { chooseCustomCa, chooseDialogOptions, customCaMenu, NOT_TRUSTED } from "./customCaChoice.ts"
import { BUNDLE_FILE, makeMainTrust, NOTHING_TRUSTED, trustedFrom } from "./trust.ts"

const FIXTURES = path.resolve(import.meta.dir, "../../../../testdata/test-fixtures/tls")
const CA_FILE = path.join(FIXTURES, "ca.pem")
const KEY_FILE = path.join(FIXTURES, "ca-key.pem")
const LEAF_FILE = path.join(FIXTURES, "localhost-cert.pem")
const CA = new X509Certificate(readFileSync(CA_FILE)).toString()
const LEAF = new X509Certificate(readFileSync(LEAF_FILE)).toString()
/** What main trusts of `file`, read as main reads it. */
const trustedOf = (file: string) => trustedFrom(file, parseCustomCa(readFileSync(file)))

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

  it("is where a certificate failure's words send the person: the app menu, Runbooks, on macOS, and Help on Windows and Linux", () => {
    const [mac] = customCaMenu("darwin")
    expect(CUSTOM_CA_ITEM).toStartWith(`${mac?.item.label}, in the Runbooks menu on macOS`)
    expect(mac?.menu).toBe("app")
    expect(CUSTOM_CA_ITEM).toEndWith("or the Help menu on Windows and Linux")
    for (const platform of ["linux", "win32"] as const)
      expect(customCaMenu(platform)[0]?.menu).toBe("Help")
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

  /**
   * Chooses `picked` (undefined: cancels) over the app's engine; gives what
   * it asked, said, trusted and saved, and what main's TLS was given last.
   * Given `before`, the setting names it first; given `trusting`, main
   * trusts that file first. `settingsText` is the settings file at start;
   * `lockSettings` makes the settings file's folder read-only, and
   * `bundleGone` takes the bundle's folder away, as the choice starts.
   */
  const choosing = (
    picked: string | undefined,
    options: {
      readonly before?: string
      readonly trusting?: string
      readonly settingsText?: string
      readonly lockSettings?: boolean
      readonly bundleGone?: boolean
    } = {},
  ) => {
    const asked: OpenDialogOptions[] = []
    const said: MessageBoxOptions[] = []
    const tls = {
      installed: [] as string[],
      getCACertificates: () => [],
      setDefaultCACertificates: (certs: string[]) => {
        tls.installed = certs
      },
    }
    const userData = path.join(folder, "user data")
    const bundleFolder = path.join(folder, "bundle")
    mkdirSync(bundleFolder)
    const trust = makeMainTrust({
      bundle: path.join(bundleFolder, BUNDLE_FILE),
      tls,
      env: {},
      log: () => {},
      // The Custom CA Certificate dialog never reads the OS store again.
      coldRead: () => Effect.die(new Error("The dialog read the OS trust store.")),
    })
    if (options.trusting !== undefined) trust.trustCustom(trustedOf(options.trusting))
    const before = trust.custom()
    if (options.settingsText !== undefined)
      writeFileSync(path.join(userData, "settings.json"), options.settingsText)
    const dialog = {
      showOpenDialog: (_window: BrowserWindow, shown: OpenDialogOptions) => {
        asked.push(shown)
        return Promise.resolve(
          picked === undefined
            ? { canceled: true, filePaths: [] }
            : { canceled: false, filePaths: [picked] },
        )
      },
      showMessageBox: (_window: BrowserWindow, box: MessageBoxOptions) => {
        said.push(box)
        return Promise.resolve({ response: 0, checkboxChecked: false })
      },
    }
    return Effect.runPromise(
      Effect.gen(function* () {
        const person = yield* makeInProcessClient("person")
        if (options.before !== undefined)
          yield* person.ChangeSettings({ changes: { caBundleFile: options.before } })
        if (options.lockSettings === true) chmodSync(userData, 0o555)
        if (options.bundleGone === true) rmSync(bundleFolder, { recursive: true })
        yield* chooseCustomCa({ window: {} as BrowserWindow, dialog: dialog as never, trust }).pipe(
          Effect.ensuring(Effect.sync(() => chmodSync(userData, 0o755))),
        )
        const { settings } = yield* person.GetSettings()
        return {
          asked,
          said,
          before,
          trusted: trust.custom(),
          installed: tls.installed,
          saved: settings.caBundleFile,
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(NodeFileSystemLive),
        Effect.provide(
          appEngine({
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
            systemTrust: unchangedSystemTrust,
            packaged: true,
            plugins: {
              binDir: "/app/resources/bin",
              lockFile: "/app/resources/plugins.lock",
              whenMissing: "Reinstall.",
            },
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
    expect(trusted).toEqual(trustedOf(CA_FILE))
    expect(trusted.pems).toEqual([CA])
    expect(saved).toBe(CA_FILE)
  })

  it("starts in the folder of the file set now", async () => {
    const { asked } = await choosing(undefined, { before: CA_FILE })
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
    expect(trusted).toEqual(NOTHING_TRUSTED)
    expect(saved).toBeNull()
  })

  it("does nothing when the person cancels", async () => {
    const { said, trusted, saved } = await choosing(undefined)
    expect([said, trusted, saved]).toEqual([[], NOTHING_TRUSTED, null])
  })

  /** What main's message box said, as `choosing` gives it. */
  const detail = (said: ReadonlyArray<MessageBoxOptions>) =>
    said.map((box) => [box.type, box.message, box.detail])

  it("puts back the custom CA trusted before, and says why, when the setting can't be saved", async () => {
    const { said, before, trusted, installed, saved } = await choosing(CA_FILE, {
      trusting: LEAF_FILE,
      lockSettings: true,
    })
    expect(detail(said)).toEqual([
      ["error", NOT_TRUSTED, expect.stringMatching(/^The setting can't be saved: /)],
    ])
    expect(before.pems).toEqual([LEAF])
    expect(trusted).toEqual(before)
    expect(installed).toEqual([LEAF])
    expect(saved).toBeNull()
  })

  it("puts back the custom CA trusted before, and says why, when a newer Runbooks wrote the settings file", async () => {
    const { said, before, trusted, installed, saved } = await choosing(CA_FILE, {
      trusting: LEAF_FILE,
      settingsText: `${JSON.stringify({ version: 99, settings: {} })}\n`,
    })
    expect(detail(said)).toEqual([
      [
        "error",
        NOT_TRUSTED,
        "The setting can't be saved: a newer Runbooks wrote the settings file.",
      ],
    ])
    expect(trusted).toEqual(before)
    expect(installed).toEqual([LEAF])
    expect(saved).toBeNull()
  })

  it("puts back the custom CA trusted before, and says why, when the bundle for scripts can't be written", async () => {
    const { said, before, trusted, installed, saved } = await choosing(CA_FILE, {
      trusting: LEAF_FILE,
      bundleGone: true,
    })
    expect(detail(said)).toEqual([
      [
        "error",
        NOT_TRUSTED,
        expect.stringMatching(/^The certificate bundle for scripts can't be written: /),
      ],
    ])
    expect(trusted).toEqual(before)
    expect(installed).toEqual([LEAF])
    expect(saved).toBeNull()
  })
})
