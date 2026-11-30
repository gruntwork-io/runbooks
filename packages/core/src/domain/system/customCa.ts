/**
 * The custom CA certificate: the file the `caBundleFile` setting names,
 * whose certificates Runbooks trusts besides the ones it already does, for
 * servers signed by a private CA. Reading it, as main trusts it and the
 * Custom CA Certificate dialog shows what main trusts (`TrustedCustomCa`,
 * `GetCustomCa`), and the variables that hand main's trust on to the
 * processes runs start.
 *
 * Ported from today's src/domain/tls/customCa.ts and the reading half of
 * electron/main/custom-ca.ts, with today's sentences. node:crypto's
 * X509Certificate is only a parser here; the file is read through the
 * FileSystem service.
 */
import { X509Certificate } from "node:crypto"
import { Context, Duration, Effect, Layer, Option, Ref, Stream } from "effect"
import { errorMessage } from "../../errors/message.ts"
import type { CaCertificateSummary, CustomCaView } from "../../engine/protocol.ts"
import { SettingsStore } from "../../engine/settings.ts"
import { FileSystem } from "../../services/FileSystem.ts"
import { dedupePems } from "../tls/system-ca.ts"

export type ParsedCustomCa =
  | {
      readonly ok: true
      /** Each certificate, PEM-encoded as Node encodes its own lists, so they dedupe. */
      readonly pems: ReadonlyArray<string>
      readonly certificates: ReadonlyArray<CaCertificateSummary>
    }
  | { readonly ok: false; readonly error: string }

/**
 * Bigger than any certificate bundle: a file this size was picked by
 * mistake. The credential plugins, which read the file `caBundleFile`
 * names themselves, cap it at the same 1 MiB, so a file Runbooks trusts
 * never fails at a plugin.
 */
export const MAX_CUSTOM_CA_BYTES = 1024 * 1024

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
    // A FIFO would hold the read until something writes to it, and a
    // device such as /dev/zero would read without end.
    if (!stat.isFile)
      return { ok: false, error: "That isn't a regular file. Choose a certificate file." } as const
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

/** The custom CA as the dialog shows it with no file set: nothing trusted. */
export const NO_CUSTOM_CA: CustomCaView = { certificates: [] }

/** The custom CA as the dialog shows it, read from `file`: its certificates, or why none are trusted. */
export const customCaViewOf = (file: string, parsed: ParsedCustomCa): CustomCaView =>
  parsed.ok
    ? { path: file, certificates: parsed.certificates }
    : { path: file, certificates: [], error: parsed.error }

/** The custom CA as the dialog shows it: the file `caBundleFile` names, read now. */
export const customCaView = (
  caBundleFile: string | null,
): Effect.Effect<CustomCaView, never, FileSystem> =>
  caBundleFile === null
    ? Effect.succeed(NO_CUSTOM_CA)
    : Effect.map(readCustomCa(caBundleFile), (parsed) => customCaViewOf(caBundleFile, parsed))

/**
 * The custom CA the entry point trusts, as `GetCustomCa` answers: what it
 * read of the file the setting named when the setting last changed, or
 * when it started. The app's main provides it (app-main's trust.ts), whose
 * one read of the file per change serves both its trust and the dialog, so
 * the dialog lists the certificates main and the scripts trust, though the
 * file has changed or gone since.
 */
export class TrustedCustomCa extends Context.Service<
  TrustedCustomCa,
  {
    /**
     * What is trusted now, then again after each read the entry point makes
     * of the file: what `GetCustomCa` waits on, until it is of the file the
     * setting names now.
     */
    readonly changes: Stream.Stream<CustomCaView>
  }
>()("@runbooks/core/domain/system/TrustedCustomCa") {
  /**
   * For an entry point that trusts no custom CA of its own (the CLI, the
   * MCP server): the file the settings name, read as each subscriber
   * subscribes, and nothing after it. GetCustomCa answers by it when no
   * other `TrustedCustomCa` is in context.
   */
  static readonly readingTheFile: Layer.Layer<TrustedCustomCa, never, SettingsStore | FileSystem> =
    Layer.effect(
      TrustedCustomCa,
      Effect.gen(function* () {
        const settings = yield* SettingsStore
        const fileSystem = yield* FileSystem
        return TrustedCustomCa.of({
          changes: Stream.fromEffect(
            settings.get.pipe(
              Effect.flatMap(({ settings: now }) => customCaView(now.caBundleFile)),
              Effect.provideService(FileSystem, fileSystem),
            ),
          ),
        })
      }),
    )
}

/** How long GetCustomCa waits for the entry point to read the file the setting names now. */
const CATCH_UP_BOUND = Duration.seconds(5)

/**
 * What `changes` gives, once it is of the file `setting` names now: the
 * dialog asks as the setting changes, and main may not have read the new
 * file yet. It waits on `changes`, which gives what is trusted now and
 * then each read main makes, and reads the setting again at each, so a
 * change after the ask doesn't leave it waiting on a file main skipped.
 * After CATCH_UP_BOUND, or once `changes` ends, the last it gave, of
 * whatever file: still what main trusts.
 */
export const trustedCustomCaView = (
  changes: Stream.Stream<CustomCaView>,
  setting: Effect.Effect<string | null>,
): Effect.Effect<CustomCaView> =>
  Effect.gen(function* () {
    const last = yield* Ref.make(NO_CUSTOM_CA)
    const named = yield* changes.pipe(
      Stream.tap((view) => Ref.set(last, view)),
      Stream.filterEffect((view) => Effect.map(setting, (file) => (view.path ?? null) === file)),
      Stream.runHead,
      Effect.timeoutOption(CATCH_UP_BOUND),
    )
    return yield* Option.match(Option.flatten(named), {
      onSome: Effect.succeed,
      onNone: () => Ref.get(last),
    })
  })

// ---------------------------------------------------------------------------
// Spawned processes
// ---------------------------------------------------------------------------

/**
 * The variables that point a spawned process's TLS client at a CA bundle
 * file, with what reads each. All but NODE_EXTRA_CA_CERTS replace the tool's
 * own trust list, so the file they point at holds everything the app trusts
 * (Node's bundled roots, the OS store) and the custom CA, never the custom
 * CA alone.
 *
 * Go programs (OpenTofu, Terragrunt, gh, glab) read SSL_CERT_FILE on Linux,
 * and on macOS and Windows from Go 1.27, where it replaces the OS trust store
 * (GODEBUG x509sslcertoverrideplatform). Built with an older Go, they use the
 * OS trust store alone there: OpenTofu 1.12 and earlier, for one. Those still
 * read AWS_CA_BUNDLE for their S3 backend and AWS provider, and fetch git
 * module sources with git.
 */
export const CA_BUNDLE_ENV_VARS = [
  "NODE_EXTRA_CA_CERTS", // Node, added to its own roots
  "SSL_CERT_FILE", // OpenSSL's default file (Python's ssl, Ruby); Go, see above
  "GIT_SSL_CAINFO", // git over HTTPS; outranks http.sslCAInfo in git config
  "CURL_CA_BUNDLE", // curl
  "REQUESTS_CA_BUNDLE", // Python requests, which ignores SSL_CERT_FILE
  "AWS_CA_BUNDLE", // AWS CLI and SDKs
  "CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE", // gcloud
] as const

export type CaBundleEnvVar = (typeof CA_BUNDLE_ENV_VARS)[number]

/** The CA bundle file CA_BUNDLE_ENV_VARS point at: `pems`, deduped, one after another. */
export const caBundleText = (pems: ReadonlyArray<string>): string =>
  `${dedupePems([...pems])
    .map((pem) => pem.trim())
    .join("\n")}\n`

/**
 * What to set CA_BUNDLE_ENV_VARS to: all of them to `bundlePath` while a
 * custom CA is trusted, else back to `original`, the values the app started
 * with (undefined: unset).
 */
export const caBundleEnv = (
  bundlePath: string | undefined,
  original: Readonly<Partial<Record<CaBundleEnvVar, string>>>,
): Record<CaBundleEnvVar, string | undefined> =>
  Object.fromEntries(
    CA_BUNDLE_ENV_VARS.map((name) => [name, bundlePath ?? original[name]]),
  ) as Record<CaBundleEnvVar, string | undefined>
