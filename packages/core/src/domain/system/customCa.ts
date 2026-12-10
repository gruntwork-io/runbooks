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
      readonly pems: ReadonlyArray<string>
      readonly certificates: ReadonlyArray<CaCertificateSummary>
    }
  | { readonly ok: false; readonly error: string }

/** The credential plugins cap the caBundleFile they get at the same 1 MiB. */
export const MAX_CUSTOM_CA_BYTES = 1024 * 1024

const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g

export const pemCertificateBlocks = (text: string): ReadonlyArray<string> =>
  text.match(PEM_CERTIFICATE) ?? []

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

export const readCustomCa = (file: string): Effect.Effect<ParsedCustomCa, never, FileSystem> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem
    const stat = yield* fileSystem.stat(file)
    if (stat.isDirectory)
      return { ok: false, error: "That's a folder. Choose a certificate file." } as const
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

export const NO_CUSTOM_CA: CustomCaView = { certificates: [] }

export const customCaViewOf = (file: string, parsed: ParsedCustomCa): CustomCaView =>
  parsed.ok
    ? { path: file, certificates: parsed.certificates }
    : { path: file, certificates: [], error: parsed.error }

export const customCaView = (
  caBundleFile: string | null,
): Effect.Effect<CustomCaView, never, FileSystem> =>
  caBundleFile === null
    ? Effect.succeed(NO_CUSTOM_CA)
    : Effect.map(readCustomCa(caBundleFile), (parsed) => customCaViewOf(caBundleFile, parsed))

export class TrustedCustomCa extends Context.Service<
  TrustedCustomCa,
  {
    readonly changes: Stream.Stream<CustomCaView>
  }
>()("@runbooks/core/domain/system/TrustedCustomCa") {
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

const CATCH_UP_BOUND = Duration.seconds(5)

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

/** Each but NODE_EXTRA_CA_CERTS replaces its tool's roots: the bundle holds all the app trusts. */
export const CA_BUNDLE_ENV_VARS = [
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE", // OpenSSL's default file: Python's ssl, Ruby, and Go on Linux
  "GIT_SSL_CAINFO", // git over HTTPS; outranks http.sslCAInfo in git config
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE", // Python requests, which ignores SSL_CERT_FILE
  "AWS_CA_BUNDLE",
  "CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE",
] as const

export type CaBundleEnvVar = (typeof CA_BUNDLE_ENV_VARS)[number]

export const caBundleText = (pems: ReadonlyArray<string>): string =>
  `${dedupePems([...pems])
    .map((pem) => pem.trim())
    .join("\n")}\n`

export const caBundleEnv = (
  bundlePath: string | undefined,
  original: Readonly<Partial<Record<CaBundleEnvVar, string>>>,
): Record<CaBundleEnvVar, string | undefined> =>
  Object.fromEntries(
    CA_BUNDLE_ENV_VARS.map((name) => [name, bundlePath ?? original[name]]),
  ) as Record<CaBundleEnvVar, string | undefined>
