import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { X509Certificate } from "node:crypto"
import { execFileSync } from "node:child_process"
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { Deferred, Effect, Fiber, Option, Stream } from "effect"
import {
  CA_BUNDLE_ENV_VARS,
  MAX_CUSTOM_CA_BYTES,
  NO_CUSTOM_CA,
  parseCustomCa,
} from "@runbooks/core/domain/system/customCa"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { testSessionCipher } from "@runbooks/core/test-utils/TestSessionCipher"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { appEngine } from "../engine.ts"
import {
  BUNDLE_FILE,
  type MainTrust,
  makeMainTrust,
  NOTHING_TRUSTED,
  serveCustomCa,
  trustedFrom,
  type TrustTls,
} from "./trust.ts"

const FIXTURES = path.resolve(import.meta.dir, "../../../../test/fixtures/tls")
const CA_FILE = path.join(FIXTURES, "ca.pem")
// The fixture CA as Node encodes it, which is how main trusts it.
const CA = new X509Certificate(readFileSync(CA_FILE)).toString()
const CA_NAME = "Runbooks TLS Test Fixture CA"
const LEAF_FILE = path.join(FIXTURES, "localhost-cert.pem")
const KEY_FILE = path.join(FIXTURES, "ca-key.pem")
/** Main trusting the fixture CA, read from its file. */
const CA_TRUSTED = trustedFrom(CA_FILE, parseCustomCa(readFileSync(CA_FILE)))
const DEFAULT = "-----BEGIN CERTIFICATE-----\nDEFAULT\n-----END CERTIFICATE-----\n"
const SYSTEM = "-----BEGIN CERTIFICATE-----\nSYSTEM\n-----END CERTIFICATE-----\n"
const CORP = "-----BEGIN CERTIFICATE-----\nCORP\n-----END CERTIFICATE-----\n"

let folder: string
let bundle: string
beforeEach(() => {
  folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-trust-")))
  mkdirSync(path.join(folder, "user data"))
  bundle = path.join(folder, "user data", BUNDLE_FILE)
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

/** node:tls as main's trust uses it: what it installs goes to `installed`. */
const fakeTls = () => {
  const tls = {
    installed: [] as string[],
    getCACertificates: (type: "default" | "system") => (type === "default" ? [DEFAULT] : [SYSTEM]),
    setDefaultCACertificates: (certs: string[]) => {
      tls.installed = certs
    },
  }
  return tls satisfies TrustTls
}

const trusting = (env: Record<string, string | undefined> = {}) => {
  const tls = fakeTls()
  const logged: string[] = []
  const trust = makeMainTrust({ bundle, tls, env, log: (line) => logged.push(line) })
  return { tls, logged, trust, env }
}

describe("main's trust", () => {
  it("installs Node's bundled roots and the OS store at once, and hands nothing on while no custom CA is set", async () => {
    const { tls, logged, trust, env } = trusting({ PATH: "/usr/bin" })
    expect(tls.installed).toEqual([DEFAULT, SYSTEM])
    expect(logged).toEqual(["installSystemTrust: defaults=1 system=1 extra=0"])
    expect(env).toEqual({ PATH: "/usr/bin" })
    expect(existsSync(bundle)).toBe(false)
    const run = await Effect.runPromise(trust.runEnvironment)
    expect(Object.keys(run)).toEqual([...CA_BUNDLE_ENV_VARS])
    expect(Object.values(run).every((value) => value === undefined)).toBe(true)
  })

  it("trusts a custom CA in main, and points every bundle variable at a bundle of everything it trusts", async () => {
    const { tls, trust, env } = trusting({ PATH: "/usr/bin" })
    trust.trustCustom(CA_TRUSTED)
    expect(tls.installed).toEqual([DEFAULT, SYSTEM, CA])
    const text = readFileSync(bundle, "utf8")
    for (const pem of [DEFAULT, SYSTEM, CA]) expect(text).toContain(pem.trim())
    for (const name of CA_BUNDLE_ENV_VARS) expect(env[name]).toBe(bundle)
    const run = await Effect.runPromise(trust.runEnvironment)
    for (const name of CA_BUNDLE_ENV_VARS) expect(run[name]).toBe(bundle)
    expect(trust.custom()).toEqual(CA_TRUSTED)
    expect(Option.getOrThrow(await Effect.runPromise(Stream.runHead(trust.changes)))).toEqual(
      CA_TRUSTED.view,
    )
  })

  it("gives what it trusts now, then each custom CA it is given to trust, as it is given", async () => {
    const { trust } = trusting()
    const heard = await Effect.runPromise(
      Effect.gen(function* () {
        const listening = yield* Deferred.make<void>()
        const fiber = yield* trust.changes.pipe(
          Stream.tap(() => Deferred.succeed(listening, undefined)),
          Stream.take(3),
          Stream.runCollect,
          Effect.forkChild,
        )
        yield* Deferred.await(listening)
        trust.trustCustom(CA_TRUSTED)
        trust.trustCustom(NOTHING_TRUSTED)
        return yield* Fiber.join(fiber)
      }),
    )
    expect(Array.from(heard)).toEqual([NO_CUSTOM_CA, CA_TRUSTED.view, NO_CUSTOM_CA])
  })

  it("gives the custom CA it trusts though the bundle for scripts can't be written, as main still trusts it", async () => {
    const { tls, trust } = trusting()
    rmSync(path.dirname(bundle), { recursive: true })
    expect(() => trust.trustCustom(CA_TRUSTED)).toThrow()
    expect(tls.installed).toEqual([DEFAULT, SYSTEM, CA])
    expect(Option.getOrThrow(await Effect.runPromise(Stream.runHead(trust.changes)))).toEqual(
      CA_TRUSTED.view,
    )
  })

  it("puts back the values the app started with on removal, and keeps the bundle without the custom CA", async () => {
    const corp = path.join(folder, "corp.pem")
    writeFileSync(corp, CORP)
    const { tls, trust, env } = trusting({ SSL_CERT_FILE: corp })
    trust.trustCustom(CA_TRUSTED)
    // The bundle stands in for the file the app started with, so it holds its certificates.
    expect(readFileSync(bundle, "utf8")).toContain(CORP.trim())
    expect(env["SSL_CERT_FILE"]).toBe(bundle)

    trust.trustCustom(NOTHING_TRUSTED)
    expect(tls.installed).toEqual([DEFAULT, SYSTEM])
    expect(env["SSL_CERT_FILE"]).toBe(corp)
    expect(env["GIT_SSL_CAINFO"]).toBeUndefined()
    const run = await Effect.runPromise(trust.runEnvironment)
    expect(run["SSL_CERT_FILE"]).toBe(corp)
    // Still there for a script that started while the custom CA was in use.
    const kept = readFileSync(bundle, "utf8")
    expect(kept).not.toContain(CA.trim())
    expect(kept).toContain(SYSTEM.trim())
  })

  it("unsets a variable the app inherited naming the bundle itself, and rewrites a bundle an earlier run left", () => {
    writeFileSync(bundle, `${CA}`)
    const { env } = trusting({ GIT_SSL_CAINFO: bundle, CURL_CA_BUNDLE: "" })
    expect(env).toEqual({ CURL_CA_BUNDLE: "" })
    // No custom CA now: the earlier run's bundle holds what main trusts, without it.
    expect(readFileSync(bundle, "utf8")).not.toContain(CA.trim())
  })

  it.skipIf(process.platform === "win32")(
    "carries on no file the app started with that isn't a regular file, or is bigger than a certificate file",
    () => {
      const big = path.join(folder, "big.pem")
      writeFileSync(big, `${CORP}${"#".repeat(MAX_CUSTOM_CA_BYTES)}\n`)
      // A FIFO holding a certificate its writer has written and closed on:
      // the test's own reader keeps what was written buffered.
      const fifo = path.join(folder, "fifo.pem")
      execFileSync("mkfifo", [fifo])
      const holding = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK)
      const writer = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)
      writeSync(writer, CORP)
      closeSync(writer)
      try {
        const { trust } = trusting({ SSL_CERT_FILE: big, AWS_CA_BUNDLE: fifo })
        trust.trustCustom(CA_TRUSTED)
        const text = readFileSync(bundle, "utf8")
        expect(text).toContain(CA.trim())
        expect(text).not.toContain(CORP.trim())
        // And one with no writer, opened without blocking, holds nothing up.
        const empty = path.join(folder, "empty-fifo.pem")
        execFileSync("mkfifo", [empty])
        const again = trusting({ SSL_CERT_FILE: empty })
        again.trust.trustCustom(CA_TRUSTED)
        expect(readFileSync(bundle, "utf8")).toContain(CA.trim())
      } finally {
        closeSync(holding)
      }
    },
  )
})

describe("the custom CA setting", () => {
  /** Serves main's trust over the app's engine, with the settings `settings` names, until `use` is done. */
  const serving = <A>(
    use: (
      person: Effect.Success<ReturnType<typeof makeInProcessClient>>,
      logged: ReadonlyArray<string>,
      trust: MainTrust,
    ) => Effect.Effect<A, unknown>,
  ) => {
    const { tls, logged, trust, env } = trusting()
    return Effect.runPromise(
      Effect.gen(function* () {
        yield* serveCustomCa(trust, (line) => logged.push(line))
        const person = yield* makeInProcessClient("person")
        return yield* use(person, logged, trust)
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
            // As main gives it.
            customCa: trust.changes,
            fakeCredentials: false,
            plugins: {
              binDir: "/app/resources/bin",
              lockFile: "/app/resources/plugins.lock",
              whenMissing: "Reinstall.",
            },
            sessionCipher: testSessionCipher({ key: 1 }),
          }),
        ),
      ),
    ).then((result) => ({ result, tls, logged, env }))
  }

  /** Waits until `holds`, or fails after two seconds. */
  const until = (holds: () => boolean) =>
    Effect.promise(async () => {
      for (let i = 0; i < 200 && !holds(); i++) await Bun.sleep(10)
      if (!holds()) throw new Error("It did not happen within two seconds.")
    })

  it("trusts the file the settings name, after each change, and none once it is removed", async () => {
    const { logged, tls, env } = await serving((person) =>
      Effect.gen(function* () {
        yield* person.ChangeSettings({ changes: { caBundleFile: CA_FILE } })
        yield* until(() => existsSync(bundle) && readFileSync(bundle, "utf8").includes(CA.trim()))
        yield* person.ChangeSettings({ changes: { caBundleFile: null } })
        yield* until(() => !readFileSync(bundle, "utf8").includes(CA.trim()))
      }),
    )
    expect(tls.installed).toEqual([DEFAULT, SYSTEM])
    expect(env["GIT_SSL_CAINFO"]).toBeUndefined()
    expect(logged).toContain(`Custom CA: 1 certificate(s) from ${CA_FILE}`)
  })

  it("has trusted the custom CA the settings file names by the time it returns", async () => {
    writeFileSync(
      path.join(folder, "user data", "settings.json"),
      `${JSON.stringify({ version: 1, settings: { caBundleFile: CA_FILE } })}\n`,
    )
    const { result } = await serving((_person, _logged, trust) => Effect.sync(() => trust.custom()))
    expect(result).toEqual(CA_TRUSTED)
  })

  it.skipIf(process.platform === "win32")(
    "returns at once for a settings file naming a FIFO, which it doesn't read, and says why",
    async () => {
      const fifo = path.join(folder, "fifo.pem")
      execFileSync("mkfifo", [fifo])
      writeFileSync(
        path.join(folder, "user data", "settings.json"),
        `${JSON.stringify({ version: 1, settings: { caBundleFile: fifo } })}\n`,
      )
      const { result, logged } = await serving((_person, _logged, trust) =>
        Effect.sync(() => trust.custom()),
      )
      expect(result.pems).toEqual([])
      expect(logged).toContain(
        `The custom CA ${fifo} is not trusted: That isn't a regular file. Choose a certificate file.`,
      )
    },
    5_000,
  )

  it("shows in the dialog what main trusts: a file removed or replaced since keeps the certificates main read", async () => {
    const copy = path.join(folder, "corp-ca.pem")
    copyFileSync(CA_FILE, copy)
    const { result, tls } = await serving((person, _logged, trust) =>
      Effect.gen(function* () {
        yield* person.ChangeSettings({ changes: { caBundleFile: copy } })
        yield* until(() => trust.custom().pems.length === 1)
        const subjects = Effect.map(person.GetCustomCa(), (view) => ({
          path: view.path,
          subjects: view.certificates.map(({ subject }) => subject),
          error: view.error,
        }))
        const read = yield* subjects
        rmSync(copy)
        const removed = yield* subjects
        copyFileSync(LEAF_FILE, copy)
        const replaced = yield* subjects
        return { read, removed, replaced, bundle: readFileSync(bundle, "utf8") }
      }),
    )
    const shown = { path: copy, subjects: [CA_NAME], error: undefined }
    expect(result.read).toEqual(shown)
    expect(result.removed).toEqual(shown)
    expect(result.replaced).toEqual(shown)
    expect(result.bundle).toContain(CA.trim())
    expect(tls.installed).toEqual([DEFAULT, SYSTEM, CA])
  })

  it("trusts nothing once the setting names a file with only a key, after a good one, and the dialog says why", async () => {
    const { result, tls } = await serving((person, _logged, trust) =>
      Effect.gen(function* () {
        yield* person.ChangeSettings({ changes: { caBundleFile: CA_FILE } })
        yield* until(() => trust.custom().pems.length === 1)
        yield* person.ChangeSettings({ changes: { caBundleFile: KEY_FILE } })
        yield* until(() => trust.custom().pems.length === 0)
        return yield* person.GetCustomCa()
      }),
    )
    expect(result).toEqual({
      path: KEY_FILE,
      certificates: [],
      error: "The file has no certificates. Choose the CA's certificate, not a key.",
    })
    expect(tls.installed).toEqual([DEFAULT, SYSTEM])
  })

  it("answers the dialog once main has read the file the settings name now", async () => {
    const { result } = await serving((person) =>
      Effect.gen(function* () {
        // Asked as the setting changes, before main's read of it may be done.
        yield* person.ChangeSettings({ changes: { caBundleFile: CA_FILE } })
        const first = yield* person.GetCustomCa()
        yield* person.ChangeSettings({ changes: { caBundleFile: null } })
        const second = yield* person.GetCustomCa()
        return [first.path, first.certificates.length, second]
      }),
    )
    expect(result).toEqual([CA_FILE, 1, { certificates: [] }])
  })

  it("trusts nothing from a file that gives no certificate, and says why", async () => {
    const key = path.join(FIXTURES, "ca-key.pem")
    const { logged, tls } = await serving((person, seen) =>
      Effect.gen(function* () {
        yield* person.ChangeSettings({ changes: { caBundleFile: key } })
        yield* until(() => seen.some((line) => line.includes(key)))
      }),
    )
    expect(logged).toContain(
      `The custom CA ${key} is not trusted: The file has no certificates. Choose the CA's certificate, not a key.`,
    )
    expect(tls.installed).toEqual([DEFAULT, SYSTEM])
  })
})
