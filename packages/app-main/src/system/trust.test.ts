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
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { Cause, Deferred, Effect, Fiber, Layer, Option, Schema, Stream } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import {
  CA_BUNDLE_ENV_VARS,
  MAX_CUSTOM_CA_BYTES,
  NO_CUSTOM_CA,
  parseCustomCa,
} from "@runbooks/core/domain/system/customCa"
import { coldReadSystemPems } from "@runbooks/core/domain/tls/system-ca"
import { SpawnError, SystemCaReadError } from "@runbooks/core/errors"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { makeTestEnvironment } from "@runbooks/core/test-utils/TestEnvironment"
import { testSessionCipher } from "@runbooks/core/test-utils/TestSessionCipher"
import { makeRecordingSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { asCredential } from "@runbooks/core/test-utils/views"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { appEngine } from "../engine.ts"
import {
  BUNDLE_FILE,
  type ColdRead,
  type MainTrust,
  makeMainTrust,
  NOTHING_TRUSTED,
  PLUGIN_BUNDLE_PREFIX,
  serveCustomCa,
  trustedFrom,
  type TrustTls,
} from "./trust.ts"

const FIXTURES = path.resolve(import.meta.dir, "../../../../testdata/test-fixtures/tls")
const CA_FILE = path.join(FIXTURES, "ca.pem")
// The fixture CA as Node encodes it, which is how main trusts it.
const CA = new X509Certificate(readFileSync(CA_FILE)).toString()
const CA_NAME = "Runbooks TLS Test Fixture CA"
const LEAF_FILE = path.join(FIXTURES, "localhost-cert.pem")
const KEY_FILE = path.join(FIXTURES, "ca-key.pem")
const LEAF_KEY_FILE = path.join(FIXTURES, "localhost-key.pem")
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

/** A cold read for tests that never read the OS store again: it fails, as a read can. */
const NO_COLD_READ: ColdRead = () =>
  Effect.fail(new SystemCaReadError({ message: "no store here" }))

const trusting = (env: Record<string, string | undefined> = {}, coldRead = NO_COLD_READ) => {
  const tls = fakeTls()
  const logged: string[] = []
  const trust = makeMainTrust({ bundle, tls, env, log: (line) => logged.push(line), coldRead })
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
            // As main gives it.
            customCa: trust.changes,
            systemTrust: trust,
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

  it("gives the credential plugins the custom CA's certificates as main read them, as PEM: a DER file's, one removed since, and no file for one with none", async () => {
    // A plugin refuses a caBundleFile that is DER, gone or holds no certificate.
    const der = path.join(folder, "corp-ca.cer")
    writeFileSync(der, new X509Certificate(readFileSync(CA_FILE)).raw)
    const copy = path.join(folder, "corp-ca.pem")
    copyFileSync(CA_FILE, copy)
    const { result } = await serving((person, _logged, trust) =>
      Effect.gen(function* () {
        /** What the plugins' file holds now, if there is one. */
        const forPlugins = Effect.map(trust.caBundleFile, (file) =>
          Option.map(file, (plugins) => readFileSync(plugins, "utf8")),
        )
        /** The plugins' file once main has read `file` and trusts `pems` certificates of it. */
        const once = (file: string, pems: number) =>
          Effect.gen(function* () {
            yield* person.ChangeSettings({ changes: { caBundleFile: file } })
            yield* until(
              () => trust.custom().view.path === file && trust.custom().pems.length === pems,
            )
            return yield* forPlugins
          })
        const fromDer = yield* once(der, 1)
        const fromCopy = yield* once(copy, 1)
        rmSync(copy)
        const removed = yield* forPlugins
        const fromKey = yield* once(KEY_FILE, 0)
        return { fromDer, fromCopy, removed, fromKey }
      }),
    )
    const pem = Option.some(`${CA.trim()}\n`)
    expect(result).toEqual({ fromDer: pem, fromCopy: pem, removed: pem, fromKey: Option.none() })
  })
})

describe("the OS trust store, read again", () => {
  /** A stand-in for the cold read of the OS store: what `store` holds when each read starts. */
  const coldStore = (store: string[]) => {
    const reads = { count: 0 }
    const coldRead: ColdRead = () =>
      Effect.sync(() => {
        reads.count += 1
        return [...store]
      })
    return { reads, coldRead }
  }

  it("trusts a certificate installed in the store after start, in main and in the bundle runs get", async () => {
    const store = [SYSTEM]
    const { coldRead } = coldStore(store)
    const { tls, logged, trust } = trusting({}, coldRead)
    trust.trustCustom(CA_TRUSTED)
    store.push(CORP)
    expect(tls.installed).toEqual([DEFAULT, SYSTEM, CA])
    expect(await Effect.runPromise(trust.reread)).toEqual(Option.none())
    expect(tls.installed).toEqual([DEFAULT, SYSTEM, CORP, CA])
    expect(readFileSync(bundle, "utf8")).toContain(CORP.trim())
    expect(logged).toContain("installSystemTrust: defaults=1 system=2 extra=1")
  })

  it("gives the credential plugins a file of the custom CA's certificates and what the reads found: a new one for each new set, none while there are neither", async () => {
    const store = [SYSTEM]
    const { trust } = trusting({}, coldStore(store).coldRead)
    const forPlugins = () => Effect.runPromise(trust.caBundleFile)
    const reread = () => Effect.runPromise(trust.reread)
    expect(await forPlugins()).toEqual(Option.none())
    await reread()
    expect(await forPlugins()).toEqual(Option.none())
    // No custom CA set: what the read found alone.
    store.push(CORP)
    await reread()
    const first = Option.getOrThrow(await forPlugins())
    expect(path.dirname(first)).toBe(path.dirname(bundle))
    expect(readFileSync(first, "utf8")).toBe(`${CORP.trim()}\n`)
    await reread()
    expect(await forPlugins()).toEqual(Option.some(first))
    trust.trustCustom(CA_TRUSTED)
    const second = Option.getOrThrow(await forPlugins())
    expect(second).not.toBe(first)
    expect(readFileSync(second, "utf8")).toBe(`${CA.trim()}\n${CORP.trim()}\n`)
    // Gone from the store: the custom CA's alone.
    store.pop()
    await reread()
    const third = Option.getOrThrow(await forPlugins())
    expect(third).not.toBe(second)
    expect(readFileSync(third, "utf8")).toBe(`${CA.trim()}\n`)
    trust.trustCustom(NOTHING_TRUSTED)
    expect(await forPlugins()).toEqual(Option.none())
  })

  it("removes the plugins' files an earlier run wrote, and nothing else, at start", () => {
    const folderOf = path.dirname(bundle)
    const stale = path.join(folderOf, `${PLUGIN_BUNDLE_PREFIX}3.pem`)
    const other = path.join(folderOf, `${PLUGIN_BUNDLE_PREFIX}notes.txt`)
    writeFileSync(stale, CORP)
    writeFileSync(other, "")
    trusting()
    expect(existsSync(stale)).toBe(false)
    expect(existsSync(other)).toBe(true)
  })

  it("leaves the plugins the file they have when the set comes to more than they read", async () => {
    const { trust, logged } = trusting({}, coldStore([SYSTEM, CORP]).coldRead)
    const huge = `-----BEGIN CERTIFICATE-----\n${"A".repeat(MAX_CUSTOM_CA_BYTES)}\n-----END CERTIFICATE-----\n`
    trust.trustCustom({ ...CA_TRUSTED, pems: [huge] })
    await Effect.runPromise(trust.reread)
    expect(await Effect.runPromise(trust.caBundleFile)).toEqual(Option.none())
    expect(logged).toContain(
      `The CA certificates for the credential plugins come to more than ${MAX_CUSTOM_CA_BYTES} bytes, which they refuse: they keep the ones they have.`,
    )
  })

  it("keeps trusting what the store held at start, though a later read no longer finds it", async () => {
    const store: string[] = []
    const { tls, trust } = trusting({}, coldStore(store).coldRead)
    expect(await Effect.runPromise(trust.reread)).toEqual(Option.none())
    expect(tls.installed).toEqual([DEFAULT, SYSTEM])
  })

  it("runs one read at a time: the asks made while one runs share the one read queued after it", async () => {
    const store = [SYSTEM]
    const gates: Array<Deferred.Deferred<void>> = []
    const coldRead: ColdRead = () =>
      Effect.suspend(() => {
        const gate = Deferred.makeUnsafe<void>()
        gates.push(gate)
        const held = [...store]
        return Effect.as(Deferred.await(gate), held)
      })
    const { tls, trust } = trusting({}, coldRead)
    const first = Effect.runFork(trust.reread)
    expect(gates).toHaveLength(1)
    // Installed while the first read runs, which may have missed it.
    store.push(CORP)
    const overlapping = [1, 2, 3].map(() => Effect.runFork(trust.reread))
    expect(gates).toHaveLength(1)
    await Effect.runPromise(Deferred.succeed(gates[0] as Deferred.Deferred<void>, undefined))
    expect(await Effect.runPromise(Fiber.join(first))).toEqual(Option.none())
    expect(tls.installed).toEqual([DEFAULT, SYSTEM])
    expect(gates).toHaveLength(2)
    await Effect.runPromise(Deferred.succeed(gates[1] as Deferred.Deferred<void>, undefined))
    const answers = await Promise.all(
      overlapping.map((fiber) => Effect.runPromise(Fiber.join(fiber))),
    )
    expect(answers).toEqual([Option.none(), Option.none(), Option.none()])
    expect(gates).toHaveLength(2)
    expect(tls.installed).toEqual([DEFAULT, SYSTEM, CORP])
  })

  it.each([
    [
      "fails",
      new SystemCaReadError({ message: "cold system-CA read exited with code 1" }),
      "cold system-CA read exited with code 1",
    ],
    ["doesn't finish in time", new Cause.TimeoutError(), "the read didn't finish in time"],
    [
      "can't start",
      new SpawnError({ command: "/opt/Runbooks/runbooks", cause: new Error("spawn EACCES") }),
      "Runbooks couldn't start itself to read it: spawn EACCES",
    ],
  ])("keeps the trust from before when the read %s, and says why", async (_, error, why) => {
    const { tls, logged, trust } = trusting({}, () => Effect.fail(error))
    trust.trustCustom(CA_TRUSTED)
    const before = readFileSync(bundle, "utf8")
    expect(await Effect.runPromise(trust.reread)).toEqual(Option.some({ message: why }))
    expect(tls.installed).toEqual([DEFAULT, SYSTEM, CA])
    expect(readFileSync(bundle, "utf8")).toBe(before)
    expect(logged).toContain(`The system's trust store was not read again: ${why}`)
  })

  it("keeps the trust from before when Node refuses a certificate the read found, says so in words, and still trusts a custom CA after", async () => {
    const BAD = "-----BEGIN CERTIFICATE-----\nBAD\n-----END CERTIFICATE-----\n"
    const { tls, logged, trust } = trusting({}, () => Effect.succeed([SYSTEM, BAD]))
    const setCAs = tls.setDefaultCACertificates
    tls.setDefaultCACertificates = (certs) => {
      if (certs.includes(BAD)) throw new Error("Invalid certificate")
      setCAs(certs)
    }
    // An answer, not a rejection (which would throw here): Check again's call goes on to detect.
    expect(await Effect.runPromise(trust.reread)).toEqual(
      Option.some({ message: "a certificate in it couldn't be trusted: Invalid certificate" }),
    )
    expect(tls.installed).toEqual([DEFAULT, SYSTEM])
    expect(logged).toContain(
      "The system's trust store was not read again: a certificate in it couldn't be trusted: Invalid certificate",
    )
    trust.trustCustom(CA_TRUSTED)
    expect(tls.installed).toEqual([DEFAULT, SYSTEM, CA])
  })

  /** The app's engine as main builds it, with `trust` as main's, over `environment`. */
  const appEngineWith = (trust: MainTrust, environment: Record<string, string> = {}) =>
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
      processEnvironment: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", ...environment },
      customCa: trust.changes,
      // As main gives it.
      systemTrust: trust,
      packaged: true,
      plugins: {
        binDir: "/app/resources/bin",
        lockFile: "/app/resources/plugins.lock",
        whenMissing: "Reinstall.",
      },
      sessionCipher: testSessionCipher({ key: 1 }),
    })

  // Its sign-in block reads only the APP_ variables, which the engine's environment hasn't unless given.
  const PREFIXED = path.resolve(
    import.meta.dir,
    "../../../../blocks/git-auth/testdata/prefixed/runbook.mdx",
  )

  /** Opens and trusts `runbook`, then gives its `github` block's first state and how to act on it. */
  const openedGithub = Effect.gen(function* () {
    const person = yield* makeInProcessClient("person")
    const opened = yield* person.OpenSession({ path: PREFIXED })
    if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
    const { session, trust: runbookTrust } = opened.session
    const block = { session, block: Schema.decodeSync(BlockId)("github") }
    yield* person.TrustSession({ session, hash: runbookTrust.hash })
    const first = yield* person.WaitForBlock({ ...block, timeoutMillis: 5000 })
    return { person, block, first: asCredential(first.block).credential }
  })

  it("is read again by a sign-in block's Check again, so main trusts a certificate installed since start", async () => {
    const store = [SYSTEM]
    const { reads, coldRead } = coldStore(store)
    const { tls, trust } = trusting({}, coldRead)
    const states = await Effect.runPromise(
      Effect.gen(function* () {
        const { person, block, first } = yield* openedGithub
        store.push(CORP)
        const readsBefore = reads.count
        const acted = yield* person.ActOnCredential({ ...block, action: { _tag: "CheckAgain" } })
        const again = yield* person.WaitForBlock({ ...block, timeoutMillis: 5000 })
        return {
          first: first?._tag,
          acted,
          again: asCredential(again.block).credential?._tag,
          readsBefore,
        }
      }).pipe(Effect.scoped, Effect.provide(appEngineWith(trust))),
    )
    expect(states).toEqual({
      first: "SignedOut",
      acted: { _tag: "Accepted" },
      again: "SignedOut",
      readsBefore: 0,
    })
    expect(reads.count).toBe(1)
    expect(tls.installed).toEqual([DEFAULT, SYSTEM, CORP])
  })

  it("is read again by GitAuth's provider as appEngine builds it, when a token's check meets an untrusted certificate", async () => {
    // A GitHub Enterprise API whose certificate no authority this process trusts.
    const standIn = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { key: readFileSync(LEAF_KEY_FILE), cert: readFileSync(LEAF_FILE) },
      fetch: () => Response.json({ login: "octocat" }),
    })
    try {
      const { reads, coldRead } = coldStore([SYSTEM])
      const { trust } = trusting({}, coldRead)
      const state = await Effect.runPromise(
        Effect.map(openedGithub, ({ first }) => first).pipe(
          Effect.scoped,
          Effect.provide(
            appEngineWith(trust, {
              APP_GH_HOST: standIn.url.host,
              APP_GH_ENTERPRISE_TOKEN: "fake-github-token-0002",
            }),
          ),
        ),
      )
      // One read, after the check's certificate failure, then the check once more, and the app's words.
      expect(reads.count).toBe(1)
      expect(state?._tag).toBe("SignedOut")
      const lastError = state?._tag === "SignedOut" ? state.lastError : undefined
      expect(lastError?.kind).toBe("tlsError")
      expect(lastError?.message).toStartWith(
        `GitHub at ${standIn.url.host}: its certificate isn't signed by an authority Runbooks trusts. Add your organization's CA certificate with Custom CA Certificate…, in the Runbooks menu on macOS or the Help menu on Windows and Linux, or install it in the system's trust store, then Check again or sign in again. Error: unable to verify the first certificate (UNABLE_TO_VERIFY_LEAF_SIGNATURE)`,
      )
    } finally {
      void standIn.stop(true)
    }
  })
})

describe("the OS trust store's read, and the files main writes", () => {
  it("reads the store where the app started with it: after a custom CA, the child's SSL_CERT_FILE is the app's, never the bundle", async () => {
    for (const start of [
      { SSL_CERT_FILE: "/etc/ssl/corp-roots.pem", SSL_CERT_DIR: "/etc/ssl/certs" },
      {},
    ] as const) {
      const env: Record<string, string | undefined> = { PATH: "/usr/bin", ...start }
      const spawner = makeRecordingSpawner(() => ({
        lines: [{ source: "stdout", line: JSON.stringify([SYSTEM]) }],
        exitCode: 0,
      }))
      // The app's environment as it is when the read starts, as main's is.
      const coldRead: ColdRead = (store) =>
        Effect.suspend(() =>
          coldReadSystemPems("/opt/Runbooks/runbooks", store).pipe(
            Effect.provide(
              Layer.merge(
                spawner.layer,
                makeTestEnvironment(
                  Object.fromEntries(
                    Object.entries(env).flatMap(([name, value]) =>
                      value === undefined ? [] : [[name, value]],
                    ),
                  ),
                ),
              ),
            ),
          ),
        )
      const { trust } = trusting(env, coldRead)
      trust.trustCustom(CA_TRUSTED)
      expect(env["SSL_CERT_FILE"]).toBe(bundle)
      expect(await Effect.runPromise(trust.reread)).toEqual(Option.none())
      const child = spawner.calls[0]?.env ?? {}
      expect({
        SSL_CERT_FILE: child["SSL_CERT_FILE"],
        SSL_CERT_DIR: child["SSL_CERT_DIR"],
      }).toEqual({ SSL_CERT_FILE: undefined, SSL_CERT_DIR: undefined, ...start })
    }
  })

  it("answers a read that dies with why, and keeps trust: no rejection reaches the asker", async () => {
    const { tls, logged, trust } = trusting({}, () => Effect.die(new Error("the read broke")))
    expect(await Effect.runPromise(trust.reread)).toEqual(
      Option.some({ message: "the read broke" }),
    )
    expect(tls.installed).toEqual([DEFAULT, SYSTEM])
    expect(logged).toContain("The system's trust store was not read again: the read broke")
  })

  it("trusts only what is one certificate: a key, other text, or a certificate with more, reach neither main nor the plugins' file", async () => {
    const KEY = "-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----\n"
    const { tls, logged, trust } = trusting({}, () =>
      Effect.succeed([SYSTEM, "hello", KEY, `${CORP}${KEY}`, CORP]),
    )
    expect(await Effect.runPromise(trust.reread)).toEqual(Option.none())
    expect(tls.installed).toEqual([DEFAULT, SYSTEM, CORP])
    const file = Option.getOrThrow(await Effect.runPromise(trust.caBundleFile))
    expect(readFileSync(file, "utf8")).toBe(`${CORP.trim()}\n`)
    expect(logged).toContain(
      "The system's trust store gave 3 entries that aren't one certificate each: they aren't trusted.",
    )
  })

  it("writes the plugins' file at exactly the plugins' cap, and not a byte over it", async () => {
    /** A certificate that makes the plugins' file `size` bytes. */
    const sized = (size: number) => {
      const head = "-----BEGIN CERTIFICATE-----\n"
      const tail = "\n-----END CERTIFICATE-----"
      return `${head}${"A".repeat(size - 1 - head.length - tail.length)}${tail}`
    }
    for (const [size, written] of [
      [MAX_CUSTOM_CA_BYTES, true],
      [MAX_CUSTOM_CA_BYTES + 1, false],
    ] as const) {
      const { trust } = trusting({}, () => Effect.succeed([SYSTEM, sized(size)]))
      await Effect.runPromise(trust.reread)
      const file = await Effect.runPromise(trust.caBundleFile)
      expect(Option.isSome(file)).toBe(written)
      if (Option.isSome(file)) expect(statSync(file.value).size).toBe(size)
    }
  })

  it("names no plugins' file it couldn't write, says so, and writes the next set to a new one", async () => {
    const { trust, logged } = trusting({}, () => Effect.succeed([SYSTEM, CORP]))
    // A folder where the first file goes: putting the file there fails.
    mkdirSync(path.join(path.dirname(bundle), `${PLUGIN_BUNDLE_PREFIX}1.pem`))
    expect(await Effect.runPromise(trust.reread)).toEqual(Option.none())
    expect(await Effect.runPromise(trust.caBundleFile)).toEqual(Option.none())
    expect(
      logged.some((line) =>
        line.startsWith("The CA certificates for the credential plugins could not be written:"),
      ),
    ).toBe(true)
    await Effect.runPromise(trust.reread)
    const file = Option.getOrThrow(await Effect.runPromise(trust.caBundleFile))
    expect(path.basename(file)).toBe(`${PLUGIN_BUNDLE_PREFIX}2.pem`)
    expect(readFileSync(file, "utf8")).toBe(`${CORP.trim()}\n`)
  })

  it("trusts what a read found though the bundle for scripts can't be written again, and says so", async () => {
    const store = [SYSTEM]
    const { tls, logged, trust } = trusting({}, () => Effect.sync(() => [...store]))
    trust.trustCustom(CA_TRUSTED)
    // A folder where the bundle goes: writing it again fails.
    rmSync(bundle)
    mkdirSync(bundle)
    store.push(CORP)
    expect(await Effect.runPromise(trust.reread)).toEqual(Option.none())
    expect(tls.installed).toEqual([DEFAULT, SYSTEM, CORP, CA])
    expect(
      logged.some((line) => line.startsWith("The CA bundle for scripts could not be rewritten:")),
    ).toBe(true)
  })

  it("writes the bundle and the plugins' files readable by every user, and writable by this one alone", async () => {
    const umask = process.umask(0)
    try {
      const { trust } = trusting({}, () => Effect.succeed([SYSTEM, CORP]))
      trust.trustCustom(CA_TRUSTED)
      await Effect.runPromise(trust.reread)
      for (const file of [bundle, Option.getOrThrow(await Effect.runPromise(trust.caBundleFile))])
        expect(statSync(file).mode & 0o777).toBe(0o644)
    } finally {
      process.umask(umask)
    }
  })

  it("puts a new bundle in place whole: a script that has the old one open reads all of the old one", async () => {
    const { trust } = trusting()
    trust.trustCustom(CA_TRUSTED)
    const before = readFileSync(bundle, "utf8")
    const held = openSync(bundle, "r")
    try {
      trust.trustCustom(NOTHING_TRUSTED)
      expect(readFileSync(bundle, "utf8")).not.toBe(before)
      expect(readFileSync(held, "utf8")).toBe(before)
    } finally {
      closeSync(held)
    }
  })

  it("needs the RunAsNode fuse, which the build leaves on: the cold read runs the app's binary as Node", () => {
    const manifest = readFileSync(path.resolve(import.meta.dir, "../../../../package.json"), "utf8")
    const { build } = JSON.parse(manifest) as {
      readonly build?: { readonly electronFuses?: { readonly runAsNode?: boolean } }
    }
    expect(build?.electronFuses?.runAsNode).not.toBe(false)
  })
})
