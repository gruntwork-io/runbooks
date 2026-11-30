import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { X509Certificate } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { CA_BUNDLE_ENV_VARS } from "@runbooks/core/domain/system/customCa"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { testSessionCipher } from "@runbooks/core/test-utils/TestSessionCipher"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { appEngine } from "../engine.ts"
import {
  BUNDLE_FILE,
  type MainTrust,
  makeMainTrust,
  serveCustomCa,
  type TrustTls,
} from "./trust.ts"

const FIXTURES = path.resolve(import.meta.dir, "../../../../test/fixtures/tls")
const CA_FILE = path.join(FIXTURES, "ca.pem")
// The fixture CA as Node encodes it, which is how main trusts it.
const CA = new X509Certificate(readFileSync(CA_FILE)).toString()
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
    trust.trustCustom([CA])
    expect(tls.installed).toEqual([DEFAULT, SYSTEM, CA])
    const text = readFileSync(bundle, "utf8")
    for (const pem of [DEFAULT, SYSTEM, CA]) expect(text).toContain(pem.trim())
    for (const name of CA_BUNDLE_ENV_VARS) expect(env[name]).toBe(bundle)
    const run = await Effect.runPromise(trust.runEnvironment)
    for (const name of CA_BUNDLE_ENV_VARS) expect(run[name]).toBe(bundle)
    expect(trust.custom()).toEqual([CA])
  })

  it("puts back the values the app started with on removal, and keeps the bundle without the custom CA", async () => {
    const corp = path.join(folder, "corp.pem")
    writeFileSync(corp, CORP)
    const { tls, trust, env } = trusting({ SSL_CERT_FILE: corp })
    trust.trustCustom([CA])
    // The bundle stands in for the file the app started with, so it holds its certificates.
    expect(readFileSync(bundle, "utf8")).toContain(CORP.trim())
    expect(env["SSL_CERT_FILE"]).toBe(bundle)

    trust.trustCustom([])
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
            fakeCredentials: false,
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
    expect(result).toEqual([CA])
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
