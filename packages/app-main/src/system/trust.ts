/**
 * Main's TLS trust, and the trust it hands on to the processes runs start,
 * as today's app has them (electron/main/system-trust.ts and
 * custom-ca.ts): Node's bundled roots, the OS trust store, and the
 * certificates of the custom CA file the `caBundleFile` setting names.
 * Verification is never turned off.
 *
 * - Every Node TLS client in main trusts them: `setDefaultCACertificates`,
 *   installed once at start and again when the custom CA changes.
 * - Every process a run starts, and every process main spawns (git for a
 *   runbook's clone), gets CA_BUNDLE_ENV_VARS pointing at a bundle file of
 *   everything main trusts, while a custom CA is trusted. They go on
 *   process.env, and on each run's environment through the engine's
 *   `liveEnvironment`, read as the run starts. With no custom CA, they are
 *   the values the app started with.
 * - The bundle is never deleted: a process started while a custom CA was in
 *   use keeps naming it, so removing the custom CA rewrites it without.
 * - The Custom CA Certificate dialog shows what main trusts (`changes`,
 *   the engine's `TrustedCustomCa`): main's one read of the file per
 *   change of the setting serves both. A file changed or gone since stays
 *   trusted as it was read.
 *
 * Not Chromium's network stack (the window and embedded pages), which keeps
 * the OS trust store alone.
 *
 * No electron import, so bun tests it with stand-ins for node:tls.
 */
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { Deferred, Effect, Fiber, type Scope, Stream, SubscriptionRef } from "effect"
import {
  CA_BUNDLE_ENV_VARS,
  type CaBundleEnvVar,
  caBundleEnv,
  caBundleText,
  customCaViewOf,
  MAX_CUSTOM_CA_BYTES,
  NO_CUSTOM_CA,
  type ParsedCustomCa,
  pemCertificateBlocks,
  readCustomCa,
} from "@runbooks/core/domain/system/customCa"
import { installSystemTrust } from "@runbooks/core/domain/tls/system-ca"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { CustomCaView, EngineServed } from "@runbooks/core/protocol"
import type { FileSystem } from "@runbooks/core/services/FileSystem"

/** The bundle CA_BUNDLE_ENV_VARS point at, in the app's user data folder. */
export const BUNDLE_FILE = "custom-ca-bundle.pem"

/** The node:tls calls main's trust makes. */
export interface TrustTls {
  readonly getCACertificates: (type: "default" | "system") => string[]
  readonly setDefaultCACertificates: (certs: string[]) => void
}

/** What main trusts of the custom CA: its certificates, and the same as the dialog shows them. */
export interface TrustedCa {
  /** Each certificate, PEM-encoded. */
  readonly pems: ReadonlyArray<string>
  readonly view: CustomCaView
}

/** No custom CA. */
export const NOTHING_TRUSTED: TrustedCa = { pems: [], view: NO_CUSTOM_CA }

/** What main trusts of `file`, read (`readCustomCa`): its certificates, or none, and why. */
export const trustedFrom = (file: string, parsed: ParsedCustomCa): TrustedCa => ({
  pems: parsed.ok ? parsed.pems : [],
  view: customCaViewOf(file, parsed),
})

export interface MainTrust {
  /**
   * Trusts `trusted`, the custom CA, in place of any before: in main, then
   * in the processes runs start. Throws when the bundle can't be written;
   * main's own trust is changed by then, and stays.
   */
  readonly trustCustom: (trusted: TrustedCa) => void
  /** The custom CA main trusts now. */
  readonly custom: () => TrustedCa
  /** CA_BUNDLE_ENV_VARS as a run's environment gets them now, over the base. */
  readonly runEnvironment: Effect.Effect<Readonly<Record<string, string | undefined>>>
  /**
   * The custom CA main trusts now, as the dialog shows it, then again each
   * time it is given one to trust: the engine's `TrustedCustomCa`.
   */
  readonly changes: Stream.Stream<CustomCaView>
}

/**
 * The text of `file`, if it is a regular file no bigger than a custom CA
 * file may be (MAX_CUSTOM_CA_BYTES): undefined otherwise. Opened without
 * blocking, so a FIFO never holds it, and read no further than the cap.
 */
function readCertificateFile(file: string): string | undefined {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    if (!fstatSync(fd).isFile()) return undefined
    const buffer = Buffer.alloc(MAX_CUSTOM_CA_BYTES + 1)
    let length = 0
    for (;;) {
      const read = readSync(fd, buffer, length, buffer.length - length, null)
      if (read === 0) break
      length += read
      if (length > MAX_CUSTOM_CA_BYTES) return undefined
    }
    return buffer.toString("utf8", 0, length)
  } finally {
    closeSync(fd)
  }
}

/**
 * Write `file` through a temporary file beside it: a script that is running
 * never reads half of it, and a write that fails leaves the old one whole.
 */
function replaceFile(file: string, contents: string): void {
  const temporary = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, contents, { mode: 0o644 })
    renameSync(temporary, file)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

/**
 * Installs main's trust: Node's bundled roots and the OS store, now, before
 * any TLS connection. Then the custom CA as `trustCustom` is given it.
 *
 * `env` is the process's environment: the CA_BUNDLE_ENV_VARS it holds
 * when this runs are the ones the app started with, put back when the
 * custom CA is removed, except a value naming `bundle` itself, which an
 * app launched from a script an earlier run ran inherits: what that stood
 * in for is unknown, so it is unset.
 */
export function makeMainTrust({
  bundle,
  tls,
  env,
  log,
}: {
  /** The bundle file: BUNDLE_FILE in the app's user data folder. */
  readonly bundle: string
  readonly tls: TrustTls
  readonly env: Record<string, string | undefined>
  readonly log: (line: string) => void
}): MainTrust {
  // Taken before the first install: afterwards "default" is what was installed.
  const defaults = [...tls.getCACertificates("default")]
  const system = [...tls.getCACertificates("system")]
  const original: Partial<Record<CaBundleEnvVar, string>> = {}
  for (const name of CA_BUNDLE_ENV_VARS) {
    const value = env[name]
    if (value === undefined || value.length === 0) continue
    if (path.resolve(value) === bundle) delete env[name]
    else original[name] = value
  }
  let custom: TrustedCa = NOTHING_TRUSTED
  // `custom` as the dialog shows it, set with it: a GetCustomCa waiting on
  // main's read of the file hears of it as it lands.
  const shown = Effect.runSync(SubscriptionRef.make(custom.view))
  let installed: ReadonlyArray<string> = []
  let pointing = false
  let written: string | undefined

  const install = () => {
    const counts = Effect.runSync(
      installSystemTrust([...custom.pems], {
        bundledDefaults: () => [...defaults],
        systemPems: () => Effect.succeed([...system]),
        setCAs: (certs) => {
          tls.setDefaultCACertificates(certs)
          installed = certs
        },
      }),
    )
    log(
      `installSystemTrust: defaults=${counts.defaults} system=${counts.system} extra=${counts.extra}`,
    )
  }

  /** The certificates of the files CA_BUNDLE_ENV_VARS named at start, which the bundle stands in for. */
  const originalPems = () =>
    [...new Set(Object.values(original))].flatMap((file) => {
      try {
        return pemCertificateBlocks(readCertificateFile(file) ?? "")
      } catch {
        // Gone or unreadable: nothing to carry on.
        return []
      }
    })

  const writeBundle = () => {
    const text = caBundleText([...installed, ...originalPems()])
    if (text === written) return
    replaceFile(bundle, text)
    written = text
  }

  const setEnv = (vars: Readonly<Record<string, string | undefined>>) => {
    for (const [name, value] of Object.entries(vars)) {
      if (value === undefined) delete env[name]
      else env[name] = value
    }
  }

  const handOn = () => {
    if (custom.pems.length > 0) {
      writeBundle()
      if (!pointing) {
        setEnv(caBundleEnv(bundle, original))
        pointing = true
      }
      return
    }
    if (pointing) {
      setEnv(caBundleEnv(undefined, original))
      pointing = false
    }
    // A process started while a custom CA was in use, in this run or an
    // earlier one, still names the bundle: it holds what main trusts
    // without the custom CA instead of going missing.
    if (written !== undefined || existsSync(bundle)) writeBundle()
  }

  install()
  try {
    handOn()
  } catch (error) {
    log(`The CA bundle for scripts could not be rewritten without the custom CA: ${String(error)}`)
  }
  return {
    trustCustom: (trusted) => {
      const { pems } = custom
      const same =
        trusted.pems.length === pems.length && trusted.pems.every((pem, i) => pem === pems[i])
      custom = trusted
      Effect.runSync(SubscriptionRef.set(shown, trusted.view))
      if (!same) install()
      handOn()
    },
    custom: () => custom,
    runEnvironment: Effect.sync(() => caBundleEnv(pointing ? bundle : undefined, original)),
    changes: SubscriptionRef.changes(shown),
  }
}

/**
 * Trusts the custom CA the settings name, now and after each change, until
 * the scope closes: its certificates, read through the engine's file
 * system, or none when it names none or a file that gives none, which
 * `log` says. That one read is also what the dialog shows (`changes`). A
 * bundle that can't be written goes to `log` too: main's own trust has the
 * change by then.
 *
 * It returns once the settings' first custom CA is trusted, so what main
 * serves after it (the window's launch, agent access) starts trusting it,
 * as today's app does from start.
 */
export const serveCustomCa = (
  trust: MainTrust,
  log: (line: string) => void,
): Effect.Effect<void, never, Scope.Scope | EngineServed | FileSystem> =>
  Effect.gen(function* () {
    const client = yield* makeInProcessClient("person")
    const first = yield* Deferred.make<void>()
    const watch = yield* Stream.runForEach(
      Stream.changes(Stream.map(client.WatchSettings(), ({ settings }) => settings.caBundleFile)),
      (file) =>
        Effect.gen(function* () {
          if (file === null) return trust.trustCustom(NOTHING_TRUSTED)
          const parsed = yield* readCustomCa(file)
          if (!parsed.ok) {
            log(`The custom CA ${file} is not trusted: ${parsed.error}`)
            return trust.trustCustom(trustedFrom(file, parsed))
          }
          trust.trustCustom(trustedFrom(file, parsed))
          log(`Custom CA: ${parsed.certificates.length} certificate(s) from ${file}`)
        }).pipe(
          Effect.catchDefect((defect) =>
            Effect.sync(() =>
              log(`The custom CA could not be handed on to scripts: ${String(defect)}`),
            ),
          ),
          Effect.ensuring(Deferred.succeed(first, undefined)),
        ),
    ).pipe(
      // The engine stopping ends the stream, and with it the app.
      Effect.ignore,
      Effect.forkScoped,
    )
    yield* Effect.raceFirst(Deferred.await(first), Effect.asVoid(Fiber.await(watch)))
  })
