import { describe, expect, it } from "bun:test"
import { X509Certificate } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "node:path"
import { Deferred, Effect, Exit, Fiber, Layer, Option, Stream, SubscriptionRef } from "effect"
import { TestClock } from "effect/testing"
import type { CustomCaView } from "../../engine/protocol.ts"
import { FileReadError } from "../../errors/index.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import { testFileSystem } from "../../test-utils/TestFileSystem.ts"
import { testSettingsStore } from "../../test-utils/TestSettingsFile.ts"
import {
  CA_BUNDLE_ENV_VARS,
  caBundleEnv,
  caBundleText,
  customCaView,
  MAX_CUSTOM_CA_BYTES,
  NO_CUSTOM_CA,
  parseCustomCa,
  pemCertificateBlocks,
  readCustomCa,
  TrustedCustomCa,
  trustedCustomCaView,
} from "./customCa.ts"

// The committed TLS fixtures: a root CA, and a localhost server certificate it issued.
const FIXTURES = path.resolve(import.meta.dir, "../../../../../testdata/test-fixtures/tls")
const read = (name: string) => readFileSync(path.join(FIXTURES, name))
const CA = read("ca.pem")
const LEAF = read("localhost-cert.pem")
const KEY = read("ca-key.pem")
const CA_NAME = "Runbooks TLS Test Fixture CA"
const bytes = (text: string) => new TextEncoder().encode(text)

describe("parseCustomCa", () => {
  it("reads a PEM CA certificate", () => {
    const parsed = parseCustomCa(CA)
    if (!parsed.ok) throw new Error(parsed.error)
    expect(parsed.certificates).toEqual([
      {
        subject: CA_NAME,
        issuer: CA_NAME,
        validFrom: "2026-06-11T08:44:39.000Z",
        validTo: "2126-05-18T08:44:39.000Z",
        fingerprint256: new X509Certificate(CA).fingerprint256,
        isCa: true,
      },
    ])
    // Re-encoded the way Node encodes its own lists, so they dedupe.
    expect(parsed.pems).toEqual([new X509Certificate(CA).toString()])
  })

  it("reads every certificate of a bundle, in order, ignoring text around them", () => {
    const bundle = `Acme root, then the server\n${CA.toString()}\n# comment\n${LEAF.toString()}`
    const parsed = parseCustomCa(bytes(bundle))
    if (!parsed.ok) throw new Error(parsed.error)
    expect(parsed.certificates.map((c) => [c.subject, c.issuer, c.isCa])).toEqual([
      [CA_NAME, CA_NAME, true],
      ["localhost", CA_NAME, false],
    ])
    expect(parsed.pems).toHaveLength(2)
  })

  it("reads a DER certificate, as Windows exports a .cer, and returns it as PEM", () => {
    const parsed = parseCustomCa(new X509Certificate(CA).raw)
    if (!parsed.ok) throw new Error(parsed.error)
    expect(parsed.certificates[0]!.subject).toBe(CA_NAME)
    expect(parsed.pems[0]).toStartWith("-----BEGIN CERTIFICATE-----")
  })

  it("rejects a private key picked by mistake", () => {
    expect(parseCustomCa(KEY)).toEqual({
      ok: false,
      error: "The file has no certificates. Choose the CA's certificate, not a key.",
    })
  })

  it("rejects a file that is no certificate at all", () => {
    const parsed = parseCustomCa(bytes("just some text"))
    expect(!parsed.ok && parsed.error).toStartWith("The file isn't a certificate.")
  })

  it("says which certificate of a bundle is broken", () => {
    const broken = "-----BEGIN CERTIFICATE-----\nnot base64 der\n-----END CERTIFICATE-----"
    const parsed = parseCustomCa(bytes(`${CA.toString()}\n${broken}`))
    expect(!parsed.ok && parsed.error).toStartWith("Certificate 2 of 2 in the file can't be read")
  })
})

describe("readCustomCa", () => {
  const reading = (
    file: string,
    fileSystem = testFileSystem({ "/certs/ca.pem": CA.toString() }, ["/certs/dir"]),
  ) =>
    Effect.runPromise(
      readCustomCa(file).pipe(Effect.provide(Layer.succeed(FileSystem, fileSystem))),
    )

  it("reads the certificates of the file it names", async () => {
    const parsed = await reading("/certs/ca.pem")
    expect(parsed.ok && parsed.certificates.map((c) => c.subject)).toEqual([CA_NAME])
  })

  it("says the file is gone, a folder, too big or unreadable, as today's app does", async () => {
    expect(await reading("/certs/gone.pem")).toEqual({
      ok: false,
      error: "The file isn't there anymore.",
    })
    expect(await reading("/certs/dir")).toEqual({
      ok: false,
      error: "That's a folder. Choose a certificate file.",
    })
    // 1 MiB, as the credential plugins cap the file they read.
    expect(MAX_CUSTOM_CA_BYTES).toBe(1024 * 1024)
    const big = testFileSystem({ "/certs/big.pem": "x".repeat(1024 * 1024 + 1) })
    expect(await reading("/certs/big.pem", big)).toEqual({
      ok: false,
      error: "The file is too big to be a certificate file.",
    })
    // A FIFO or a device such as /dev/zero: neither a folder nor a regular file.
    const special = {
      ...big,
      stat: () =>
        Effect.succeed({
          size: 0,
          isFile: false,
          isDirectory: false,
          mtime: new Date(),
          mode: Option.none(),
          identity: Option.none(),
        }),
      readFileBuffer: () => Effect.die("a FIFO's read waits for a writer"),
    }
    expect(await reading("/certs/fifo.pem", special)).toEqual({
      ok: false,
      error: "That isn't a regular file. Choose a certificate file.",
    })
    const denied = {
      ...big,
      stat: (file: string) =>
        Effect.fail(
          new FileReadError({ path: file, cause: new Error("EACCES: permission denied") }),
        ),
    }
    expect(await reading("/certs/ca.pem", denied)).toEqual({
      ok: false,
      error: "The file can't be read: EACCES: permission denied",
    })
  })
})

describe("customCaView", () => {
  const view = (caBundleFile: string | null) =>
    Effect.runPromise(
      customCaView(caBundleFile).pipe(
        Effect.provide(
          Layer.succeed(
            FileSystem,
            testFileSystem({ "/certs/ca.pem": CA.toString(), "/certs/key.pem": KEY.toString() }),
          ),
        ),
      ),
    )

  it("is empty with no file set", async () => {
    expect(await view(null)).toEqual({ certificates: [] })
  })

  it("names the file and its certificates, or why it gives none", async () => {
    const trusted = await view("/certs/ca.pem")
    expect(trusted.path).toBe("/certs/ca.pem")
    expect(trusted.certificates.map((c) => c.subject)).toEqual([CA_NAME])
    expect(trusted.error).toBeUndefined()
    expect(await view("/certs/key.pem")).toEqual({
      path: "/certs/key.pem",
      certificates: [],
      error: "The file has no certificates. Choose the CA's certificate, not a key.",
    })
  })
})

describe("trustedCustomCaView", () => {
  const A: CustomCaView = { path: "/certs/a.pem", certificates: [] }
  const B: CustomCaView = { path: "/certs/b.pem", certificates: [], error: "No certificates." }
  const C: CustomCaView = { path: "/certs/c.pem", certificates: [] }

  /**
   * The wait for the file `setting()` names, on what `trusted` holds,
   * forked, once it has compared what was trusted as it asked with the
   * setting. `released` is done once it lets go of `trusted`'s changes. The
   * clock is the test's, which moves only when a test moves it.
   */
  const waiting = (
    trusted: SubscriptionRef.SubscriptionRef<CustomCaView>,
    setting: () => string | null,
  ) =>
    Effect.gen(function* () {
      const compared = yield* Deferred.make<void>()
      const released = yield* Deferred.make<void>()
      const fiber = yield* trustedCustomCaView(
        SubscriptionRef.changes(trusted).pipe(
          Stream.ensuring(Deferred.succeed(released, undefined)),
        ),
        Effect.sync(setting).pipe(Effect.tap(() => Deferred.succeed(compared, undefined))),
      ).pipe(Effect.forkChild)
      yield* Deferred.await(compared)
      return { fiber, released }
    })

  const onTestClock = <A>(test: Effect.Effect<A>) =>
    Effect.runPromise(test.pipe(Effect.provide(TestClock.layer())))

  it("answers as soon as main's read of the file the setting names lands, with the clock never moved", () =>
    onTestClock(
      Effect.gen(function* () {
        const trusted = yield* SubscriptionRef.make(A)
        const { fiber } = yield* waiting(trusted, () => "/certs/b.pem")
        expect(fiber.pollUnsafe()).toBeUndefined()
        yield* SubscriptionRef.set(trusted, B)
        expect(yield* Fiber.join(fiber)).toEqual(B)
      }),
    ))

  it("reads the setting again at each of main's reads, so one moved on since it asked doesn't hold it", () =>
    onTestClock(
      Effect.gen(function* () {
        const trusted = yield* SubscriptionRef.make(A)
        let setting = "/certs/b.pem"
        const { fiber } = yield* waiting(trusted, () => setting)
        // The setting moved on to c.pem before main read b.pem, and main read c.pem only.
        setting = "/certs/c.pem"
        yield* SubscriptionRef.set(trusted, C)
        expect(yield* Fiber.join(fiber)).toEqual(C)
      }),
    ))

  it("answers what is trusted at the bound when main never reads the file the setting names", () =>
    onTestClock(
      Effect.gen(function* () {
        const trusted = yield* SubscriptionRef.make(A)
        const { fiber, released } = yield* waiting(trusted, () => "/certs/b.pem")
        // The contract's 5 seconds.
        yield* TestClock.adjust(4_999)
        expect(fiber.pollUnsafe()).toBeUndefined()
        yield* TestClock.adjust(1)
        expect(yield* Fiber.join(fiber)).toEqual(A)
        yield* Deferred.await(released)
      }),
    ))

  it("ends on an interrupt during the wait, and lets go of main's changes", () =>
    onTestClock(
      Effect.gen(function* () {
        const trusted = yield* SubscriptionRef.make(A)
        const { fiber, released } = yield* waiting(trusted, () => "/certs/b.pem")
        yield* Fiber.interrupt(fiber)
        expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true)
        yield* Deferred.await(released)
      }),
    ))

  it("answers at once what is trusted of the file the setting names, or nothing with none set", () =>
    onTestClock(
      Effect.gen(function* () {
        expect(
          yield* trustedCustomCaView(Stream.make(A, B), Effect.succeed("/certs/a.pem")),
        ).toEqual(A)
        expect(yield* trustedCustomCaView(Stream.make(NO_CUSTOM_CA), Effect.succeed(null))).toEqual(
          NO_CUSTOM_CA,
        )
      }),
    ))

  it("answers the last it was given, at once, when the changes end without the file the setting names", () =>
    onTestClock(
      Effect.gen(function* () {
        expect(
          yield* trustedCustomCaView(Stream.make(A, C), Effect.succeed("/certs/b.pem")),
        ).toEqual(C)
      }),
    ))
})

describe("TrustedCustomCa.readingTheFile", () => {
  it("reads the file the settings name as each subscriber subscribes, and gives nothing after", async () => {
    const files = Layer.succeed(FileSystem, testFileSystem({ "/certs/ca.pem": CA.toString() }))
    const views = (caBundleFile: string | null) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const trusted = yield* TrustedCustomCa
          return Array.from(yield* Stream.runCollect(trusted.changes))
        }).pipe(
          Effect.provide(TrustedCustomCa.readingTheFile),
          Effect.provide(Layer.merge(testSettingsStore({ caBundleFile }), files)),
        ),
      )
    const [named] = await views("/certs/ca.pem")
    expect(named?.path).toBe("/certs/ca.pem")
    expect(named?.certificates.map((c) => c.subject)).toEqual([CA_NAME])
    expect(await views(null)).toEqual([NO_CUSTOM_CA])
  })
})

describe("pemCertificateBlocks", () => {
  it("finds the certificate blocks and nothing else", () => {
    const text = `${KEY.toString()}\n${CA.toString()}\n${LEAF.toString()}`
    expect(pemCertificateBlocks(text).map((pem) => pem.trim())).toEqual([
      CA.toString().trim(),
      LEAF.toString().trim(),
    ])
    expect(pemCertificateBlocks("")).toEqual([])
  })
})

describe("caBundleText", () => {
  it("joins the PEMs one per block, deduped, ending in a newline", () => {
    const a = "-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----"
    const b = "-----BEGIN CERTIFICATE-----\nBBB\n-----END CERTIFICATE-----"
    expect(caBundleText([`${a}\n`, b, a])).toBe(`${a}\n${b}\n`)
  })
})

describe("caBundleEnv", () => {
  it("points every variable at the bundle while a custom CA is trusted", () => {
    const env = caBundleEnv("/data/custom-ca-bundle.pem", { SSL_CERT_FILE: "/etc/corp.pem" })
    expect(Object.keys(env)).toEqual([...CA_BUNDLE_ENV_VARS])
    expect(new Set(Object.values(env))).toEqual(new Set(["/data/custom-ca-bundle.pem"]))
  })

  it("puts back the values the app started with, unsetting the rest", () => {
    const env = caBundleEnv(undefined, { SSL_CERT_FILE: "/etc/corp.pem" })
    expect(env.SSL_CERT_FILE).toBe("/etc/corp.pem")
    expect(env.GIT_SSL_CAINFO).toBeUndefined()
    expect(env.NODE_EXTRA_CA_CERTS).toBeUndefined()
  })
})
