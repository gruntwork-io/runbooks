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
 *   lib/tls.js), so a mid-session refresh can never observe a newly installed
 *   CA in-process. The refresh path is a cold out-of-process read
 *   (`coldReadSystemPems`), falling back to the launch-time set on any child
 *   failure (`refreshSystemPems`) — never worse than launch.
 *
 * The module itself never touches node:tls — all I/O arrives via the
 * injectable `CaSources`, which keeps it pure, Bun-test-safe (Bun 1.3.x has
 * no tls.setDefaultCACertificates), and trivially fakeable.
 */
import { Effect, Predicate } from "effect"
import type { Cause } from "effect"
import { cutText } from "../../cut-text.ts"
import { Environment } from "../../services/Environment.ts"
import { ProcessSpawner, collectOutput } from "../../services/ProcessSpawner.ts"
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
  /** Launch: in-process getCACertificates("system").
   *  Refresh: the cold out-of-process read (with launch-set fallback). */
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

const COLD_READ_TIMEOUT_MS = 10_000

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

// The cold-read child gets the app's environment with no token in it.
const coldReadChildEnv = (app: Readonly<Record<string, string>>): Record<string, string> => {
  const env: Record<string, string> = { ...app, ELECTRON_RUN_AS_NODE: "1" }
  for (const name of VCS_TOKEN_ENV_VARS) {
    delete env[name]
  }
  return env
}

/**
 * Read the OS trust store from a fresh child process. A fresh process has an
 * empty getCACertificates("system") cache and performs a real OS-store query
 * — the only way to observe a CA installed after this process launched.
 *
 * Spawns `execPath`, the app's own binary (the entry point passes
 * process.execPath), with ELECTRON_RUN_AS_NODE=1 (turns the Electron
 * binary into plain Node; harmless for an actual node binary) and parses the
 * JSON PEM array from stdout. Fails on spawn error, timeout, non-zero exit,
 * or unparseable output — callers fall back via `refreshSystemPems`.
 */
export const coldReadSystemPems = (
  execPath: string,
  timeoutMs: number = COLD_READ_TIMEOUT_MS,
): Effect.Effect<
  string[],
  SystemCaReadError | SpawnError | Cause.TimeoutError,
  ProcessSpawner | Environment
> =>
  Effect.gen(function* () {
    const spawner = yield* ProcessSpawner
    const app = yield* (yield* Environment).getAll()
    const { exitCode, lines } = yield* Effect.scoped(
      Effect.flatMap(
        spawner.spawn(execPath, ["-e", COLD_READ_SCRIPT], { env: coldReadChildEnv(app) }),
        (proc) => collectOutput(proc, timeoutMs),
      ),
    )
    if (exitCode !== 0) {
      return yield* new SystemCaReadError({
        message: `cold system-CA read exited with code ${exitCode}`,
      })
    }
    const stdout = lines.filter((line) => line.source === "stdout").map((line) => line.line)
    const parsed = yield* Effect.try({
      try: (): unknown => JSON.parse(stdout.join("\n")),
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

/**
 * Compose a cold read with the launch-time fallback: on any child failure
 * (spawn error, timeout, unparseable stdout) the launch set is used — never
 * worse than launch. `coldReadOk` lets callers degrade the TLS-card copy to
 * "…then restart Runbooks" when the child itself failed (fallback).
 */
export const refreshSystemPems = <E, R>(
  coldRead: Effect.Effect<string[], E, R>,
  launchSet: readonly string[],
): Effect.Effect<{ pems: string[]; coldReadOk: boolean }, never, R> =>
  coldRead.pipe(
    Effect.map((pems) => ({ pems, coldReadOk: true })),
    Effect.catch(() => Effect.succeed({ pems: [...launchSet], coldReadOk: false })),
  )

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
