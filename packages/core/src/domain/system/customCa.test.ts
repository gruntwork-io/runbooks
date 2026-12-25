import { describe, expect, it } from "bun:test"
import { X509Certificate } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "node:path"
import { Effect, Layer, Option } from "effect"
import { FileReadError } from "../../errors/index.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import { testFileSystem } from "../../test-utils/TestFileSystem.ts"
import {
  CA_BUNDLE_ENV_VARS,
  caBundleEnv,
  caBundleText,
  customCaView,
  MAX_CUSTOM_CA_BYTES,
  parseCustomCa,
  pemCertificateBlocks,
  readCustomCa,
} from "./customCa.ts"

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
    expect(parseCustomCa(bytes("just some text"))).toEqual({
      ok: false,
      error:
        "The file isn't a certificate. Choose a PEM (.pem, .crt) or DER (.cer) certificate file.",
    })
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

  it("says the file is gone, a folder, too big or unreadable", async () => {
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
