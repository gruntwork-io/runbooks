/**
 * System-trust TLS domain module.
 *
 * `installSystemTrust` unions the launch-time bundled-defaults snapshot with
 * OS-installed roots plus any extra PEMs (the custom CA file's
 * certificates), dedupes, and installs the result as the process-default CA
 * list. Strictly additive: the bundled snapshot is always part of the union
 * and verification is never disabled.
 *
 * CAVEATS:
 * - tls.setDefaultCACertificates is per-thread — trust must be installed
 *   again in any future worker_threads/utilityProcess (none exist today).
 * - The union must be installed before the first cacheable TLS connection.
 * - tls.getCACertificates("system") is cached for process lifetime (Node 24
 *   lib/tls.js), so no read in this process sees a CA installed after
 *   launch. Main reads the store again out of process
 *   (`coldReadSystemPems`), and keeps the trust it has when that read fails
 *   (packages/app-main/src/system/trust.ts).
 *
 * The module itself never touches node:tls — all I/O arrives via the
 * injectable `CaSources`, which keeps it pure, Bun-test-safe (Bun 1.3.x has
 * no tls.setDefaultCACertificates), and trivially fakeable.
 */
import { Effect, Predicate, Stream } from "effect"
import type { Cause } from "effect"
import { cutText } from "../../cut-text.ts"
import { Environment } from "../../services/Environment.ts"
import { ProcessSpawner, type SpawnedProcess } from "../../services/ProcessSpawner.ts"
import { VCS_TOKEN_ENV_VARS } from "../vcs/redact.ts"
import { SpawnError, SystemCaReadError } from "../../errors/index.ts"
import type { VcsTransportErrorKind } from "../../errors/index.ts"
import { errorMessage } from "../../errors/message.ts"

// ---------------------------------------------------------------------------
// Trust installation
// ---------------------------------------------------------------------------

export interface CaSources {
  /** The startup snapshot of getCACertificates("default") — never re-read
   *  "default" after the first setDefaultCACertificates call (it would return
   *  the previously-installed union and compound extras into the base). */
  readonly bundledDefaults: () => string[]
  /** The OS store's certificates: in-process getCACertificates("system") at
   *  launch, then those and what a cold out-of-process read found. */
  readonly systemPems: () => Effect.Effect<string[]>
  /** tls.setDefaultCACertificates */
  readonly setCAs: (certs: string[]) => void
}

/** Source counts (pre-dedupe) of one trust install, for logging. */
export interface TrustCounts {
  readonly defaults: number
  readonly system: number
  readonly extra: number
}

/** Dedupe PEM blocks by trimmed content, preserving first-seen order. */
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

/**
 * Union the bundled-default snapshot with OS-installed roots plus any extra
 * PEMs (the custom CA file's certificates), dedupe, and install as
 * the process-default CA list. Returns counts for logging. Idempotent; safe
 * to re-run (the snapshot discipline in CaSources prevents compounding).
 */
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

// ---------------------------------------------------------------------------
// Cold out-of-process system-store read (the mid-session refresh mechanism)
// ---------------------------------------------------------------------------

/**
 * How long the cold read's child has for its output, and again for its
 * exit. One that runs past either is stopped as its scope closes: asked to
 * end, then killed once the spawner's grace (5 s, STOP_GRACE_MS in
 * platform-node's ChildProcessSpawner) is over.
 */
const COLD_READ_TIMEOUT_MS = 10_000

/**
 * The most of the child's stdout the cold read takes, in characters. A
 * real store's JSON runs from about 181 KB (Node's bundled roots) to 1 MB;
 * a child that writes more is stopped, and the read fails, so a runaway
 * one costs main no more than this.
 */
export const MAX_COLD_READ_OUTPUT = 8 * 1024 * 1024

/**
 * The cold-read child's `-e` script. It writes the JSON from the main script
 * and lets the process exit on its own. Never switch to `-p` or add
 * process.exit: both flush stdout during exit, after the event loop has
 * stopped. On POSIX a piped stdout is non-blocking, so an exit-time write
 * stops the first time the pipe buffer (64 KiB on Linux) is full and drops
 * the rest. Real stores serialize to ~1 MB, and `-p` prints from an "exit"
 * handler on Node 22. With a natural exit, the pending write keeps the
 * event loop alive until the parent has read every byte.
 */
const COLD_READ_SCRIPT =
  "process.stdout.write(JSON.stringify(require('node:tls').getCACertificates('system')))"

/**
 * Where OpenSSL, and so Node on Linux, finds the system's store. Main
 * points SSL_CERT_FILE at its CA bundle while a custom CA is trusted
 * (CA_BUNDLE_ENV_VARS), and a child that inherited it would read the
 * bundle back as the store.
 */
export const STORE_LOCATION_ENV_VARS = ["SSL_CERT_FILE", "SSL_CERT_DIR"] as const

/** The store's location as the app started with it: each of STORE_LOCATION_ENV_VARS set then. */
export type StoreLocation = Readonly<
  Partial<Record<(typeof STORE_LOCATION_ENV_VARS)[number], string>>
>

/**
 * The cold-read child's environment: the app's with no token in it, and
 * the store's location as `store` gives it, each variable it lacks unset.
 */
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

/**
 * What `proc` writes to stdout, and its exit code, each within `timeoutMs`.
 * Its stderr is passed over. More than MAX_COLD_READ_OUTPUT fails at once:
 * the child is stopped as the scope closes, unread.
 */
const stdoutOf = (proc: SpawnedProcess, timeoutMs: number) =>
  Effect.gen(function* () {
    let stdout = ""
    yield* proc.output.pipe(
      Stream.filter((piece) => piece.source === "stdout"),
      Stream.runForEach((piece) => {
        // A line too long to come whole comes in pieces, each but the last marked.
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

/**
 * Read the OS trust store from a fresh child process. A fresh process has an
 * empty getCACertificates("system") cache and performs a real OS-store query
 * — the only way to observe a CA installed after this process launched.
 *
 * Spawns `execPath`, the app's own binary (the entry point passes
 * process.execPath), with ELECTRON_RUN_AS_NODE=1 (turns the Electron
 * binary into plain Node; harmless for an actual node binary), and the
 * store where `store` puts it, and parses the JSON PEM array from stdout.
 * Fails on spawn error, timeout, non-zero exit, too much output, or output
 * that isn't a JSON array of strings: the caller keeps the trust it has.
 */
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

// ---------------------------------------------------------------------------
// TLS / network error classification (the misdiagnosis fix's foundation)
// ---------------------------------------------------------------------------

/** Fixed by trusting the chain's authority: the message says where to add it ("tls"). */
const TLS_TRUST_CODES = new Set([
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  // Issuer of a looked-up cert not found / root not flagged trusted — same
  // class as _LOCALLY above; both mean "this chain doesn't reach a trusted root".
  "UNABLE_TO_GET_ISSUER_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "CERT_UNTRUSTED",
  // Chromium code, should net.fetch ever be adopted (escape route).
  "ERR_CERT_AUTHORITY_INVALID",
])

/** Not fixed by any trusted authority: the message sends the person to the host's administrator ("server-cert"). */
const SERVER_CERT_CODES = new Set([
  "CERT_HAS_EXPIRED",
  // Validity-window problems on the server's own cert — clock skew or a cert
  // issued/rotated ahead of time; installing a CA cannot fix either.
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
  // OpenSSL protocol-level handshake failure (e.g. an https probe against a
  // plain-http port) — a transport problem, never a credential one.
  "EPROTO",
  // undici reports connect timeouts with its own code, not ETIMEDOUT.
  "UND_ERR_CONNECT_TIMEOUT",
])

const collectErrorCodes = (err: unknown, seen: Set<unknown>): string[] => {
  if (err === null || typeof err !== "object" || seen.has(err)) return []
  seen.add(err)
  const codes: string[] = []
  const code = (err as { code?: unknown }).code
  if (typeof code === "string") codes.push(code)
  // AggregateError (e.g. parallel connect attempts across resolved addresses).
  const errors = (err as { errors?: unknown }).errors
  if (Array.isArray(errors)) {
    for (const inner of errors) codes.push(...collectErrorCodes(inner, seen))
  }
  codes.push(...collectErrorCodes((err as { cause?: unknown }).cause, seen))
  return codes
}

/**
 * Classify a transport-level failure into the tri-state error kinds.
 *
 * Unwraps the cause chain FIRST: undici's global fetch rejects with
 * TypeError("fetch failed") carrying the OpenSSL code on error.cause,
 * sometimes nested inside AggregateError.errors — without unwrapping,
 * everything would classify as undefined.
 *
 * Returns undefined for anything that is not a recognized transport failure
 * (e.g. an HTTP 401 — that is an auth outcome, never a transport one).
 */
export const classifyTlsError = (err: unknown): VcsTransportErrorKind | undefined => {
  const codes = collectErrorCodes(err, new Set())
  if (codes.some((code) => TLS_TRUST_CODES.has(code))) return "tls"
  if (codes.some((code) => SERVER_CERT_CODES.has(code))) return "server-cert"
  if (codes.some((code) => NETWORK_CODES.has(code))) return "network"
  return undefined
}

/**
 * The most of an error's own words `transportReason` gives. Node's and
 * Bun's TLS and socket errors say what failed in under a hundred; a longer
 * message is a client's, which can quote what it was sent.
 */
const MAX_TRANSPORT_REASON = 300

/**
 * What is under `err`: its cause, else an AggregateError's first error. The
 * walk goes on only into an Error (`transportReason`): a cause can be any
 * value, such as the request's options with their headers.
 */
const underneath = (err: unknown): unknown => {
  if (Predicate.hasProperty(err, "cause") && err.cause !== undefined) return err.cause
  if (Predicate.hasProperty(err, "errors") && Array.isArray(err.errors)) return err.errors[0]
  return undefined
}

/**
 * Why a request got no answer, in the words of the innermost error under
 * `err`, with its code when they don't hold it, such as "unable to verify
 * the first certificate (UNABLE_TO_VERIFY_LEAF_SIGNATURE)". Node's fetch
 * fails with TypeError("fetch failed"), which says nothing: the TLS or
 * socket error is its cause, sometimes inside an AggregateError. Only an
 * Error is gone into, never another value a cause holds, and the words are
 * cut to MAX_TRANSPORT_REASON.
 */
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
