/**
 * The custom CA certificate: the file the `caBundleFile` setting names,
 * whose certificates Runbooks trusts besides the ones it already does, for
 * servers signed by a private CA. Reading it, as the Custom CA Certificate
 * dialog shows it (`GetCustomCa`) and as main trusts it.
 *
 * Ported from today's src/domain/tls/customCa.ts and the reading half of
 * electron/main/custom-ca.ts, with today's sentences. node:crypto's
 * X509Certificate is only a parser here; the file is read through the
 * FileSystem service.
 */
import { X509Certificate } from "node:crypto"
import { Effect } from "effect"
import { errorMessage } from "../../errors/message.ts"
import type { CaCertificateSummary, CustomCaView } from "../../engine/protocol.ts"
import { FileSystem } from "../../services/FileSystem.ts"

export type ParsedCustomCa =
  | {
      readonly ok: true
      /** Each certificate, PEM-encoded as Node encodes its own lists, so they dedupe. */
      readonly pems: ReadonlyArray<string>
      readonly certificates: ReadonlyArray<CaCertificateSummary>
    }
  | { readonly ok: false; readonly error: string }

/** Bigger than any certificate bundle: a file this size was picked by mistake. */
export const MAX_CUSTOM_CA_BYTES = 10 * 1024 * 1024

const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g

/** The PEM certificate blocks in `text`, in order. Anything around them is ignored. */
export const pemCertificateBlocks = (text: string): ReadonlyArray<string> =>
  text.match(PEM_CERTIFICATE) ?? []

/** A distinguished name's CN, or the whole name when it has none. Node puts one RDN per line. */
const commonName = (name: string): string => {
  const rdns = name.split("\n").filter((rdn) => rdn.length > 0)
  const cn = rdns.find((rdn) => rdn.startsWith("CN="))
  return cn === undefined ? rdns.join(", ") : cn.slice("CN=".length)
}

const summarize = (cert: X509Certificate): CaCertificateSummary => ({
  subject: commonName(cert.subject),
  issuer: commonName(cert.issuer),
  validFrom: new Date(cert.validFrom).toISOString(),
  validTo: new Date(cert.validTo).toISOString(),
  fingerprint256: cert.fingerprint256,
  isCa: cert.ca,
})

/**
 * Reads a certificate file's contents: PEM with one or more certificates (a
 * bundle, such as a root and its intermediates), or a single DER-encoded
 * certificate, which is how Windows exports a `.cer` by default. Fails with
 * a sentence fit to show the person when it holds no certificate, or one
 * that can't be parsed.
 */
export const parseCustomCa = (contents: Uint8Array): ParsedCustomCa => {
  const text = new TextDecoder().decode(contents)
  const blocks = pemCertificateBlocks(text)
  const certs: X509Certificate[] = []
  if (blocks.length > 0) {
    for (const [index, block] of blocks.entries()) {
      try {
        certs.push(new X509Certificate(block))
      } catch (error) {
        const which =
          blocks.length > 1 ? `Certificate ${index + 1} of ${blocks.length}` : "The certificate"
        return { ok: false, error: `${which} in the file can't be read: ${errorMessage(error)}` }
      }
    }
  } else if (text.includes("-----BEGIN ")) {
    // PEM, but no certificate in it: most often a private key picked by mistake.
    return {
      ok: false,
      error: "The file has no certificates. Choose the CA's certificate, not a key.",
    }
  } else {
    try {
      certs.push(new X509Certificate(contents))
    } catch {
      return {
        ok: false,
        error:
          "The file isn't a certificate. Choose a PEM (.pem, .crt) or DER (.cer) certificate file.",
      }
    }
  }
  return {
    ok: true,
    pems: certs.map((cert) => cert.toString()),
    certificates: certs.map(summarize),
  }
}

/** Reads and parses the certificate file at `file`, with a sentence fit to show the person on failure. */
export const readCustomCa = (file: string): Effect.Effect<ParsedCustomCa, never, FileSystem> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const stat = yield* fileSystem.stat(file)
    if (stat.isDirectory)
      return { ok: false, error: "That's a folder. Choose a certificate file." } as const
    if (stat.size > MAX_CUSTOM_CA_BYTES)
      return { ok: false, error: "The file is too big to be a certificate file." } as const
    return parseCustomCa(yield* fileSystem.readFileBuffer(file))
  }).pipe(
    Effect.catchTags({
      FileNotFoundError: () =>
        Effect.succeed({ ok: false, error: "The file isn't there anymore." } as const),
      FileReadError: (error) =>
        Effect.succeed({
          ok: false,
          error: `The file can't be read: ${errorMessage(error.cause)}`,
        } as const),
    }),
  )

/** The custom CA as the dialog shows it: the file `caBundleFile` names, and its certificates or why none are trusted. */
export const customCaView = (
  caBundleFile: string | null,
): Effect.Effect<CustomCaView, never, FileSystem> =>
  caBundleFile === null
    ? Effect.succeed({ certificates: [] })
    : Effect.map(readCustomCa(caBundleFile), (parsed) =>
        parsed.ok
          ? { path: caBundleFile, certificates: parsed.certificates }
          : { path: caBundleFile, certificates: [], error: parsed.error },
      )
