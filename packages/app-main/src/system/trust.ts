/**
 * TLS verification is never turned off, in main or in any process Runbooks starts.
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
  readdirSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { Cause, Deferred, Effect, Fiber, Option, type Scope, Stream, SubscriptionRef } from "effect"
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
import {
  dedupePems,
  installSystemTrust,
  type StoreLocation,
} from "@runbooks/core/domain/tls/system-ca"
import type { SpawnError, SystemCaReadError } from "@runbooks/core/errors"
import { errorMessage } from "@runbooks/core/errors/message"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { CustomCaView, EngineServed } from "@runbooks/core/protocol"
import type { FileSystem } from "@runbooks/core/services/FileSystem"
import type { SystemTrustShape, TrustNotRead } from "@runbooks/core/services/SystemTrust"
import { oneReadAtATime } from "./oneReadAtATime.ts"

export const BUNDLE_FILE = "custom-ca-bundle.pem"

export const PLUGIN_BUNDLE_PREFIX = "plugins-ca-bundle-"

const PLUGIN_BUNDLE = new RegExp(`^${PLUGIN_BUNDLE_PREFIX}\\d+\\.pem$`, "u")

function removePluginBundles(folder: string): void {
  let names: ReadonlyArray<string>
  try {
    names = readdirSync(folder)
  } catch {
    return
  }
  for (const name of names)
    if (PLUGIN_BUNDLE.test(name)) rmSync(path.join(folder, name), { force: true })
}

export interface TrustTls {
  readonly getCACertificates: (type: "default" | "system") => string[]
  readonly setDefaultCACertificates: (certs: string[]) => void
}

export interface TrustedCa {
  readonly pems: ReadonlyArray<string>
  readonly view: CustomCaView
}

export const NOTHING_TRUSTED: TrustedCa = { pems: [], view: NO_CUSTOM_CA }

export const trustedFrom = (file: string, parsed: ParsedCustomCa): TrustedCa => ({
  pems: parsed.ok ? parsed.pems : [],
  view: customCaViewOf(file, parsed),
})

export interface MainTrust extends SystemTrustShape {
  readonly trustCustom: (trusted: TrustedCa) => void
  readonly custom: () => TrustedCa
  readonly runEnvironment: Effect.Effect<Readonly<Record<string, string | undefined>>>
  readonly changes: Stream.Stream<CustomCaView>
}

export type ColdRead = (
  store: StoreLocation,
) => Effect.Effect<ReadonlyArray<string>, SystemCaReadError | SpawnError | Cause.TimeoutError>

const isOneCertificate = (pem: string): boolean => {
  const blocks = pemCertificateBlocks(pem)
  return blocks.length === 1 && blocks[0] === pem.trim()
}

const whyNotRead = (error: SystemCaReadError | SpawnError | Cause.TimeoutError): string => {
  if (Cause.isTimeoutError(error)) return "the read didn't finish in time"
  if (error._tag === "SpawnError")
    return `Runbooks couldn't start itself to read it: ${errorMessage(error.cause)}`
  return error.message
}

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

export function makeMainTrust({
  bundle,
  tls,
  env,
  log,
  coldRead,
}: {
  readonly bundle: string
  readonly tls: TrustTls
  readonly env: Record<string, string | undefined>
  readonly log: (line: string) => void
  /** Node reads the OS store once a process, so main never sees a certificate installed since. */
  readonly coldRead: ColdRead
}): MainTrust {
  // Before the first install: afterwards getCACertificates("default") gives what was installed.
  const defaults = [...tls.getCACertificates("default")]
  const launchSystem = [...tls.getCACertificates("system")]
  let system = launchSystem
  const original: Partial<Record<CaBundleEnvVar, string>> = {}
  for (const name of CA_BUNDLE_ENV_VARS) {
    const value = env[name]
    if (value === undefined || value.length === 0) continue
    if (path.resolve(value) === bundle) delete env[name]
    else original[name] = value
  }
  const certDir = env["SSL_CERT_DIR"]
  const storeAtStart: StoreLocation = {
    ...(original.SSL_CERT_FILE === undefined ? {} : { SSL_CERT_FILE: original.SSL_CERT_FILE }),
    ...(certDir === undefined || certDir.length === 0 ? {} : { SSL_CERT_DIR: certDir }),
  }
  const atStart = new Set(launchSystem)
  const folder = path.dirname(bundle)
  removePluginBundles(folder)
  let forPlugins: { readonly file: string; readonly text: string } | undefined
  let pluginFiles = 0
  let custom: TrustedCa = NOTHING_TRUSTED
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

  const originalPems = () =>
    [...new Set(Object.values(original))].flatMap((file) => {
      try {
        return pemCertificateBlocks(readCertificateFile(file) ?? "")
      } catch {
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
    if (written !== undefined || existsSync(bundle)) writeBundle()
  }

  const handOnToPlugins = () => {
    const found = system.filter((pem) => !atStart.has(pem))
    if (custom.pems.length === 0 && found.length === 0) {
      forPlugins = undefined
      return
    }
    const text = caBundleText([...custom.pems, ...found])
    if (text === forPlugins?.text) return
    if (Buffer.byteLength(text) > MAX_CUSTOM_CA_BYTES) {
      log(
        `The CA certificates for the credential plugins come to more than ${MAX_CUSTOM_CA_BYTES} bytes, which they refuse: they keep the ones they have.`,
      )
      return
    }
    pluginFiles += 1
    const file = path.join(folder, `${PLUGIN_BUNDLE_PREFIX}${pluginFiles}.pem`)
    try {
      replaceFile(file, text)
      forPlugins = { file, text }
    } catch (error) {
      log(`The CA certificates for the credential plugins could not be written: ${String(error)}`)
    }
  }

  const notRead = (message: string): Option.Option<TrustNotRead> => {
    log(`The system's trust store was not read again: ${message}`)
    return Option.some({ message })
  }

  const readOnce = (): Promise<Option.Option<TrustNotRead>> =>
    Effect.runPromise(
      coldRead(storeAtStart).pipe(
        Effect.match({
          onSuccess: (read): Option.Option<TrustNotRead> => {
            const pems = read.filter(isOneCertificate)
            if (pems.length < read.length)
              log(
                `The system's trust store gave ${read.length - pems.length} entries that aren't one certificate each: they aren't trusted.`,
              )
            const before = system
            system = dedupePems([...launchSystem, ...pems])
            try {
              install()
            } catch (error) {
              // setDefaultCACertificates installs all or nothing: trust is as it was.
              system = before
              return notRead(`a certificate in it couldn't be trusted: ${errorMessage(error)}`)
            }
            handOnToPlugins()
            try {
              handOn()
            } catch (error) {
              log(`The CA bundle for scripts could not be rewritten: ${String(error)}`)
            }
            return Option.none()
          },
          onFailure: (error) => notRead(whyNotRead(error)),
        }),
        Effect.catchDefect((defect) => Effect.succeed(notRead(errorMessage(defect)))),
      ),
    )
  const ask = oneReadAtATime(readOnce)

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
      handOnToPlugins()
      handOn()
    },
    custom: () => custom,
    runEnvironment: Effect.sync(() => caBundleEnv(pointing ? bundle : undefined, original)),
    changes: SubscriptionRef.changes(shown),
    reread: Effect.suspend(ask),
    caBundleFile: Effect.sync(() =>
      forPlugins === undefined ? Option.none() : Option.some(forPlugins.file),
    ),
  }
}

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
    ).pipe(Effect.ignore, Effect.forkScoped)
    yield* Effect.raceFirst(Deferred.await(first), Effect.asVoid(Fiber.await(watch)))
  })
