import { Effect, Predicate, Stream } from "effect"
import type { Cause } from "effect"
import { cutText } from "../../cut-text.ts"
import { Environment } from "../../services/Environment.ts"
import { ProcessSpawner, type SpawnedProcess } from "../../services/ProcessSpawner.ts"
import { VCS_TOKEN_ENV_VARS } from "../vcs/redact.ts"
import { SpawnError, SystemCaReadError } from "../../errors/index.ts"
import type { VcsTransportErrorKind } from "../../errors/index.ts"
import { errorMessage } from "../../errors/message.ts"

export interface CaSources {
  readonly bundledDefaults: () => string[]
  readonly systemPems: () => Effect.Effect<string[]>
  /** tls.setDefaultCACertificates: it sets this thread's roots, not sessions already cached. */
  readonly setCAs: (certs: string[]) => void
}

export interface TrustCounts {
  readonly defaults: number
  readonly system: number
  readonly extra: number
}

export const dedupePems = (pems: string[]): string[] => {
  const seen = new Set<string>()
  const out: string[] = []
  for (const pem of pems) {
    const key = pem.trim()
    if (key.length === 0 || seen.has(key)) continue
    seen.add(key)
    out.push(pem)
  }
  return out
}

export const installSystemTrust = (
  extraPems: string[],
  io: CaSources,
): Effect.Effect<TrustCounts> =>
  Effect.gen(function* () {
    const defaults = io.bundledDefaults()
    const system = yield* io.systemPems()
    io.setCAs(dedupePems([...defaults, ...system, ...extraPems]))
    return { defaults: defaults.length, system: system.length, extra: extraPems.length }
  })

/**
 * One past either is asked to end, then killed after the spawner's 5 s grace
 * (STOP_GRACE_MS in platform-node's ChildProcessSpawner).
 */
const COLD_READ_TIMEOUT_MS = 10_000

export const MAX_COLD_READ_OUTPUT = 8 * 1024 * 1024

const COLD_READ_SCRIPT =
  "process.stdout.write(JSON.stringify(require('node:tls').getCACertificates('system')))"

/**
 * Main points SSL_CERT_FILE at its CA bundle while a custom CA is trusted (CA_BUNDLE_ENV_VARS),
 * and a child that inherited it would read the bundle back as the store.
 */
export const STORE_LOCATION_ENV_VARS = ["SSL_CERT_FILE", "SSL_CERT_DIR"] as const

export type StoreLocation = Readonly<
  Partial<Record<(typeof STORE_LOCATION_ENV_VARS)[number], string>>
>

const coldReadChildEnv = (
  app: Readonly<Record<string, string>>,
  store: StoreLocation,
): Record<string, string> => {
  const env: Record<string, string> = { ...app, ELECTRON_RUN_AS_NODE: "1" }
  for (const name of VCS_TOKEN_ENV_VARS) {
    delete env[name]
  }
  for (const name of STORE_LOCATION_ENV_VARS) {
    const value = store[name]
    if (value === undefined) delete env[name]
    else env[name] = value
  }
  return env
}

const stdoutOf = (proc: SpawnedProcess, timeoutMs: number) =>
  Effect.gen(function* () {
    let stdout = ""
    yield* proc.output.pipe(
      Stream.filter((piece) => piece.source === "stdout"),
      Stream.runForEach((piece) => {
        stdout += piece.continues === true ? piece.line : `${piece.line}\n`
        return stdout.length > MAX_COLD_READ_OUTPUT
          ? Effect.fail(
              new SystemCaReadError({
                message: `cold system-CA read wrote more than ${MAX_COLD_READ_OUTPUT} characters`,
              }),
            )
          : Effect.void
      }),
      Effect.timeout(timeoutMs),
    )
    const exitCode = yield* proc.exitCode.pipe(Effect.timeout(timeoutMs))
    return { exitCode, stdout }
  })

/** Node reads the system store once per process, so only a fresh process sees a CA added since. */
export const coldReadSystemPems = (
  execPath: string,
  store: StoreLocation,
  timeoutMs: number = COLD_READ_TIMEOUT_MS,
): Effect.Effect<
  string[],
  SystemCaReadError | SpawnError | Cause.TimeoutError,
  ProcessSpawner | Environment
> =>
  Effect.gen(function* () {
    const spawner = yield* ProcessSpawner
    const app = yield* (yield* Environment).getAll()
    const { exitCode, stdout } = yield* Effect.scoped(
      Effect.flatMap(
        spawner.spawn(execPath, ["-e", COLD_READ_SCRIPT], { env: coldReadChildEnv(app, store) }),
        (proc) => stdoutOf(proc, timeoutMs),
      ),
    )
    if (exitCode !== 0) {
      return yield* new SystemCaReadError({
        message: `cold system-CA read exited with code ${exitCode}`,
      })
    }
    const parsed = yield* Effect.try({
      try: (): unknown => JSON.parse(stdout),
      catch: (err) =>
        new SystemCaReadError({
          message: `cold system-CA read produced unparseable stdout: ${errorMessage(err)}`,
          cause: err,
        }),
    })
    if (
      !Array.isArray(parsed) ||
      !parsed.every((item): item is string => typeof item === "string")
    ) {
      return yield* new SystemCaReadError({
        message: "cold system-CA read did not return a JSON string array",
      })
    }
    return parsed
  })

const TLS_TRUST_CODES = new Set([
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_GET_ISSUER_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "CERT_UNTRUSTED",
  "ERR_CERT_AUTHORITY_INVALID",
])

const SERVER_CERT_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_REVOKED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
])

const NETWORK_CODES = new Set([
  "ENOTFOUND",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "EPROTO",
  // undici reports a connect timeout with its own code, not ETIMEDOUT.
  "UND_ERR_CONNECT_TIMEOUT",
])

const collectErrorCodes = (err: unknown, seen: Set<unknown>): string[] => {
  if (err === null || typeof err !== "object" || seen.has(err)) return []
  seen.add(err)
  const codes: string[] = []
  const code = (err as { code?: unknown }).code
  if (typeof code === "string") codes.push(code)
  const errors = (err as { errors?: unknown }).errors
  if (Array.isArray(errors)) {
    for (const inner of errors) codes.push(...collectErrorCodes(inner, seen))
  }
  codes.push(...collectErrorCodes((err as { cause?: unknown }).cause, seen))
  return codes
}

export const classifyTlsError = (err: unknown): VcsTransportErrorKind | undefined => {
  const codes = collectErrorCodes(err, new Set())
  if (codes.some((code) => TLS_TRUST_CODES.has(code))) return "tls"
  if (codes.some((code) => SERVER_CERT_CODES.has(code))) return "server-cert"
  if (codes.some((code) => NETWORK_CODES.has(code))) return "network"
  return undefined
}

const MAX_TRANSPORT_REASON = 300

const underneath = (err: unknown): unknown => {
  if (Predicate.hasProperty(err, "cause") && err.cause !== undefined) return err.cause
  if (Predicate.hasProperty(err, "errors") && Array.isArray(err.errors)) return err.errors[0]
  return undefined
}

export const transportReason = (err: unknown): string => {
  const seen = new Set<unknown>([err])
  let innermost = err
  for (let next = underneath(err); next instanceof Error && !seen.has(next);) {
    seen.add(next)
    innermost = next
    next = underneath(next)
  }
  const said = errorMessage(innermost)
  const words =
    said.length > MAX_TRANSPORT_REASON ? `${cutText(said, MAX_TRANSPORT_REASON)}…` : said
  const code = Predicate.hasProperty(innermost, "code") ? innermost.code : undefined
  return typeof code === "string" && !words.includes(code) ? `${words} (${code})` : words
}
