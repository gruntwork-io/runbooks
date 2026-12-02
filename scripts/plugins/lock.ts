/**
 * The plugin recipes over `resources/plugins.lock`: `just fetch-plugins`,
 * `just check-plugins` and `just bump-plugins`.
 *
 *   bun scripts/plugins/lock.ts fetch [--platform <os>-<arch>]
 *   bun scripts/plugins/lock.ts check [--platform <os>-<arch>] [--bin-dir <dir>]
 *   bun scripts/plugins/lock.ts bump <version>
 *   bun scripts/plugins/lock.ts schemas
 *   bun scripts/plugins/lock.ts pins
 *
 * - fetch: downloads each binary the lock pins for the platform (the host's
 *   by default) from its release into a temporary folder beside
 *   `resources/bin`, and checks its SHA-256. A download that fails or
 *   doesn't match moves none of them in. When every one matches, they are
 *   moved into `resources/bin` one at a time under their installed names,
 *   mode 755; a file system error partway through can leave some moved and
 *   the rest not, and the next fetch moves the rest. A binary already there
 *   with its pinned hash is not downloaded again, and plugin binaries the
 *   lock does not pin for the platform are removed.
 * - check: a bin folder (`--bin-dir`, relative to the repo root, or
 *   `resources/bin`) holds exactly the plugin binaries the lock pins for
 *   the platform, each with its pinned hash, and executable. That is all a
 *   release may bundle.
 * - bump: reads a release's `SHA256SUMS`, checks each line against the
 *   digest GitHub's API gives for that asset, and rewrites the lock with
 *   every plugin binary in it, at that version.
 * - schemas: the protocol schemas in `plugin/` are byte for byte the ones
 *   each pinned release lists in its `SHA256SUMS`: every `*.schema.json` it
 *   lists is in `plugin/` with that hash, and `plugin/` holds no other.
 * - pins: every pin in the lock is the line its release's `SHA256SUMS`
 *   lists for that binary, and the lock pins every binary the release lists
 *   for a platform the app knows, as bump writes it.
 *
 * fetch, check, schemas and pins print `<sha256>  <file>` per file on standard output,
 * the format `shasum -a 256 -c` reads. Problems go to standard error, all of
 * them in one pass.
 *
 * A request that fails, or whose answer is not ok, is asked again up to 3 more
 * times, 1, 2 then 4 seconds apart, unless part of the answer has arrived.
 *
 * Exit codes: 0 done. 1 a binary, a pin, the release, the bin folder or a
 * schema does not match the lock, or a download failed; fetch and bump then change
 * nothing.
 * 2 a usage error, or the lock is not valid.
 *
 * scripts/boilerplate/lock.ts uses EXIT, LIMITS and five exports made for it:
 * `downloadTo`, `getText`, `inspect`, `mismatch` and `GitHubRelease`. A change
 * to one is a change to both scripts.
 */
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import * as fs from "node:fs/promises"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { parseArgs } from "node:util"
import { Effect, Exit, Option, Predicate, Schema } from "effect"
import { Platform, type PluginEntry, PluginKind } from "@runbooks/core/plugin/transport"
import { binaryName } from "@runbooks/platform-node/layers/NodePluginProcess"
import { PluginsLock, readPluginsLock } from "@runbooks/platform-node/layers/PluginsLock"

/** Every plugin is released from this one repo, all at one version (open decision 16). */
const REPO = "gruntwork-io/runbooks-plugins"
const LOCK_FILE = "resources/plugins.lock"
const BIN_DIR = "resources/bin"
/** The protocol schemas the app is built against, which each pinned release must list byte for byte. */
const SCHEMA_DIR = "plugin"
const SCHEMA_FILE = /^[a-z0-9-]+\.schema\.json$/
/** Where fetch stages its downloads: beside `resources/bin`, on its filesystem, and outside what is bundled. */
const STAGING_PREFIX = ".plugins-download-"

export const EXIT = { ok: 0, mismatch: 1, usage: 2 } as const

export const LIMITS = {
  /** One binary. The largest in v0.1.0 is 20.8 MB. */
  binaryBytes: 64 * 1024 * 1024,
  /** A release's `SHA256SUMS`: one line per binary and schema. */
  sumsBytes: 64 * 1024,
  /** One protocol schema in `plugin/`. */
  schemaBytes: 1024 * 1024,
  /** The API's answer for one release. */
  releaseBytes: 1024 * 1024,
  /** One request, from sending it to the last byte of the answer. */
  requestMillis: 5 * 60_000,
  /** The wait before asking again after a failed request, doubled before each later try. */
  retryMillis: 1000,
}
type Limits = typeof LIMITS
/** How many more times a failed request is asked: GitHub's release CDN answers 618 at times. */
const RETRIES = 3

export interface Context {
  /** The repo root: the lock is `<root>/resources/plugins.lock`. */
  readonly root: string
  /** Where releases are downloaded from (`https://github.com`) and described (`https://api.github.com`). */
  readonly releases: { readonly download: string; readonly api: string }
  readonly limits: Limits
  /** `process.platform` and `process.arch`, for the default platform. */
  readonly host: { readonly platform: string; readonly arch: string }
  readonly out: (line: string) => void
  readonly err: (line: string) => void
}

const USAGE = `usage:
  bun scripts/plugins/lock.ts fetch [--platform <os>-<arch>]
  bun scripts/plugins/lock.ts check [--platform <os>-<arch>] [--bin-dir <dir>]
  bun scripts/plugins/lock.ts bump <version>
  bun scripts/plugins/lock.ts schemas
  bun scripts/plugins/lock.ts pins
--bin-dir is relative to the repo root; resources/bin when absent.
platforms: ${Platform.literals.join(", ")}`

class UsageError extends Error {}

export async function main(argv: ReadonlyArray<string>, context: Context): Promise<number> {
  try {
    return await run(argv, context)
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    context.err(error.message)
    context.err(USAGE)
    return EXIT.usage
  }
}

async function run(argv: ReadonlyArray<string>, context: Context): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: { platform: { type: "string" }, "bin-dir": { type: "string" } },
    })
  } catch (error) {
    throw new UsageError(messageOf(error))
  }
  const { values, positionals } = parsed
  const [command, ...rest] = positionals
  const refuse = (what: string) => {
    throw new UsageError(`${command} takes no ${what}`)
  }
  switch (command) {
    case "fetch":
      if (rest.length > 0) refuse("arguments")
      if (values["bin-dir"] !== undefined) refuse("--bin-dir")
      return fetchPlugins(
        context,
        await pinnedPlugins(context),
        platformOf(values.platform, context),
      )
    case "check": {
      if (rest.length > 0) refuse("arguments")
      const binDir = path.resolve(context.root, values["bin-dir"] ?? BIN_DIR)
      return checkPlugins(
        context,
        await pinnedPlugins(context),
        platformOf(values.platform, context),
        binDir,
      )
    }
    case "bump": {
      if (values.platform !== undefined) refuse("--platform")
      if (values["bin-dir"] !== undefined) refuse("--bin-dir")
      const [version, ...more] = rest
      if (version === undefined || more.length > 0) throw new UsageError("bump takes one version")
      return bump(context, versionOf(version))
    }
    case "schemas":
      if (rest.length > 0) refuse("arguments")
      if (values.platform !== undefined) refuse("--platform")
      if (values["bin-dir"] !== undefined) refuse("--bin-dir")
      return checkSchemas(context, await pinnedPlugins(context))
    case "pins":
      if (rest.length > 0) refuse("arguments")
      if (values.platform !== undefined) refuse("--platform")
      if (values["bin-dir"] !== undefined) refuse("--bin-dir")
      return checkPins(context, await pinnedPlugins(context))
    case undefined:
      throw new UsageError("no command given")
    default:
      throw new UsageError(`${JSON.stringify(command)} is not a command`)
  }
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const HOST_OS: Readonly<Record<string, string>> = {
  darwin: "darwin",
  linux: "linux",
  win32: "windows",
}
const HOST_ARCH: Readonly<Record<string, string>> = { arm64: "arm64", x64: "amd64" }

function platformOf(value: string | undefined, context: Context): Platform {
  const wanted =
    value ??
    `${HOST_OS[context.host.platform] ?? context.host.platform}-${HOST_ARCH[context.host.arch] ?? context.host.arch}`
  const platform = Schema.decodeUnknownOption(Platform)(wanted)
  if (Option.isSome(platform)) return platform.value
  throw new UsageError(
    value === undefined
      ? `this host (${context.host.platform} ${context.host.arch}) is no platform a plugin is built for: pass --platform`
      : `--platform ${JSON.stringify(value)} is not a platform`,
  )
}

function versionOf(value: string): string {
  const version = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(value)?.[1]
  if (version === undefined) {
    throw new UsageError(`${JSON.stringify(value)} is not a version: expected one like 0.2.0`)
  }
  return version
}

async function pinnedPlugins(context: Context): Promise<ReadonlyArray<PluginEntry>> {
  const exit = await Effect.runPromiseExit(readPluginsLock(path.join(context.root, LOCK_FILE)))
  if (Exit.isSuccess(exit)) return exit.value
  const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
  throw failure === undefined
    ? new Error(String(exit.cause))
    : new UsageError(failure.error.message)
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

/** What a release names a binary: `runbooks-credential-aws_0.1.0_darwin_arm64`, `.exe` on Windows. */
function assetName(plugin: PluginEntry, platform: Platform): string {
  const [os, arch] = platform.split("-")
  return `runbooks-${plugin.kind}-${plugin.name}_${plugin.version}_${os}_${arch}${os === "windows" ? ".exe" : ""}`
}

const KINDS = PluginKind.literals.join("|")
/** A file name the transport owner could start: `runbooks-<kind>-...`. */
const PLUGIN_BINARY = new RegExp(`^runbooks-(?:${KINDS})-`)
const ASSET = new RegExp(
  `^runbooks-(${KINDS})-([a-z0-9]+(?:-[a-z0-9]+)*)_([0-9A-Za-z.-]+)_([a-z0-9]+)_([a-z0-9]+)(\\.exe)?$`,
)

interface Asset {
  readonly kind: PluginKind
  readonly name: string
  readonly version: string
  readonly os: string
  readonly arch: string
  readonly exe: boolean
}

function parseAsset(name: string): Asset | undefined {
  const [, kind, plugin, version, os, arch, exe] = ASSET.exec(name) ?? []
  const decoded = Schema.decodeUnknownOption(PluginKind)(kind)
  if (Option.isNone(decoded) || plugin === undefined || version === undefined) return undefined
  if (os === undefined || arch === undefined) return undefined
  return { kind: decoded.value, name: plugin, version, os, arch, exe: exe !== undefined }
}

// ---------------------------------------------------------------------------
// fetch
// ---------------------------------------------------------------------------

interface Wanted {
  /** The installed name, in the bin folder. */
  readonly file: string
  readonly asset: string
  readonly version: string
  readonly sha256: string
}

/** What the lock pins for `platform`, or the plugins it pins no binary for there. */
function wantedFor(plugins: ReadonlyArray<PluginEntry>, platform: Platform) {
  const wanted: Array<Wanted> = []
  const unpinned: Array<string> = []
  for (const plugin of plugins) {
    const sha256 = plugin.sha256[platform]
    if (sha256 === undefined) unpinned.push(`${plugin.kind} ${plugin.name}`)
    else {
      wanted.push({
        file: binaryName(plugin.kind, plugin.name, platform),
        asset: assetName(plugin, platform),
        version: plugin.version,
        sha256,
      })
    }
  }
  return { wanted, unpinned }
}

const EXECUTABLE = 0o755

async function fetchPlugins(
  context: Context,
  plugins: ReadonlyArray<PluginEntry>,
  platform: Platform,
): Promise<number> {
  const { wanted, unpinned } = wantedFor(plugins, platform)
  if (unpinned.length > 0) {
    context.err(
      `${LOCK_FILE} has no ${platform} hash for ${unpinned.join(", ")}: its release builds no binary for ${platform}, so none is fetched.`,
    )
    return EXIT.mismatch
  }
  const binDir = path.join(context.root, BIN_DIR)
  const staging = await fs.mkdtemp(path.join(path.dirname(binDir), STAGING_PREFIX))
  try {
    const problems: Array<string> = []
    const staged: Array<{ readonly from: string; readonly to: string }> = []
    const installed: Array<string> = []
    for (const binary of wanted) {
      const target = path.join(binDir, binary.file)
      const present = await inspect(target, context.limits.binaryBytes)
      if (present.kind === "file" && present.sha256 === binary.sha256) {
        installed.push(target)
        continue
      }
      const from = path.join(staging, binary.file)
      const url = `${context.releases.download}/${REPO}/releases/download/v${binary.version}/${binary.asset}`
      const download = await downloadTo(url, from, context.limits)
      if (download.kind === "failed") problems.push(`${binary.asset}: ${download.reason}`)
      else if (download.sha256 !== binary.sha256) {
        problems.push(mismatch(binary.asset, binary.sha256, download.sha256))
      } else staged.push({ from, to: target })
    }
    if (problems.length > 0) {
      for (const problem of problems) context.err(problem)
      context.err(`fetch failed for ${platform}: nothing was moved into ${BIN_DIR}.`)
      return EXIT.mismatch
    }
    await fs.mkdir(binDir, { recursive: true })
    for (const { from, to } of staged) {
      await fs.chmod(from, EXECUTABLE)
      await fs.rename(from, to)
    }
    for (const target of installed) await fs.chmod(target, EXECUTABLE)
    const keep = new Set(wanted.map((binary) => binary.file))
    for (const file of await pluginBinariesIn(binDir)) {
      if (keep.has(file)) continue
      await fs.rm(path.join(binDir, file), { force: true })
      context.err(`removed ${BIN_DIR}/${file}: ${LOCK_FILE} pins no such ${platform} binary`)
    }
    for (const binary of wanted) context.out(`${binary.sha256}  ${binary.file}`)
    return EXIT.ok
  } finally {
    await fs.rm(staging, { recursive: true, force: true })
  }
}

export const mismatch = (subject: string, expected: string, actual: string) =>
  `${subject}: SHA-256 mismatch\n  expected ${expected}\n  actual   ${actual}`

type Download =
  | { readonly kind: "done"; readonly sha256: string }
  | { readonly kind: "failed"; readonly reason: string }

/** Downloads `url` to a new file, owner-only, hashing it as it comes. */
export async function downloadTo(url: string, file: string, limits: Limits): Promise<Download> {
  const hash = createHash("sha256")
  const handle = await fs.open(file, "wx", 0o600)
  try {
    const failed = await get(url, limits.binaryBytes, limits, async (chunk) => {
      hash.update(chunk)
      await writeAll(handle, chunk)
    })
    if (failed !== undefined) return { kind: "failed", reason: failed }
  } finally {
    await handle.close()
  }
  return { kind: "done", sha256: hash.digest("hex") }
}

/**
 * Writes all of `chunk`: a write may take fewer bytes than it is given, and
 * the file would then hold less than was hashed. Throws if a write takes none.
 */
export async function writeAll(
  handle: Pick<fs.FileHandle, "write">,
  chunk: Uint8Array,
): Promise<void> {
  for (let at = 0; at < chunk.byteLength;) {
    const { bytesWritten } = await handle.write(chunk, at, chunk.byteLength - at)
    if (bytesWritten <= 0) throw new Error(`a write took no bytes, at ${at} of ${chunk.byteLength}`)
    at += bytesWritten
  }
}

/**
 * GETs `url`, giving each chunk of the answer to `take`. Why it failed, or undefined.
 *
 * A request that fails, or whose answer is not ok, is asked again up to RETRIES more times,
 * `limits.retryMillis` apart and twice that before each later try, each try bounded by
 * `limits.requestMillis`. Only until the first chunk goes to `take`: a failure partway
 * through the answer, or in `take` itself, is not asked again, because what `take` already
 * has (a file being written, a hash) can't be taken back. An answer past `limit` is not
 * asked again either.
 */
export async function get(
  url: string,
  limit: number,
  limits: Limits,
  take: (chunk: Uint8Array) => void | Promise<void>,
  headers: Record<string, string> = {},
): Promise<string | undefined> {
  for (let tries = 1; ; tries++) {
    const tried = await getOnce(url, limit, limits.requestMillis, take, headers)
    if (tried.kind === "done") return undefined
    if (!tried.again || tries > RETRIES) {
      return tries === 1 ? tried.reason : `${tried.reason.replace(/\.$/, "")}, after ${tries} tries`
    }
    await sleep(limits.retryMillis * 2 ** (tries - 1))
  }
}

type Try =
  | { readonly kind: "done" }
  | { readonly kind: "failed"; readonly reason: string; readonly again: boolean }

async function getOnce(
  url: string,
  limit: number,
  timeoutMillis: number,
  take: (chunk: Uint8Array) => void | Promise<void>,
  headers: Record<string, string>,
): Promise<Try> {
  let response: Response
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(timeoutMillis), headers })
  } catch (error) {
    return { kind: "failed", reason: `request to ${url} failed: ${messageOf(error)}`, again: true }
  }
  if (!response.ok || response.body === null) {
    await response.body?.cancel()
    return { kind: "failed", reason: `HTTP ${response.status} from ${url}`, again: true }
  }
  let received = 0
  let taken = false
  try {
    for await (const chunk of response.body) {
      received += chunk.byteLength
      if (received > limit) {
        return {
          kind: "failed",
          reason: `larger than ${limit} bytes, the limit for it`,
          again: false,
        }
      }
      taken = true
      await take(chunk)
    }
  } catch (error) {
    return {
      kind: "failed",
      reason: `download from ${url} failed: ${messageOf(error)}`,
      again: !taken,
    }
  }
  return { kind: "done" }
}

export async function getText(
  url: string,
  limit: number,
  limits: Limits,
  headers: Record<string, string> = {},
) {
  const chunks: Array<Uint8Array> = []
  const failed = await get(
    url,
    limit,
    limits,
    (chunk) => {
      chunks.push(chunk)
    },
    headers,
  )
  return failed === undefined
    ? ({ kind: "done", text: Buffer.concat(chunks).toString("utf8") } as const)
    : ({ kind: "failed", reason: failed } as const)
}

// ---------------------------------------------------------------------------
// check
// ---------------------------------------------------------------------------

type Present =
  | { readonly kind: "missing" }
  | { readonly kind: "notAFile" }
  | { readonly kind: "tooLarge" }
  | { readonly kind: "file"; readonly sha256: string; readonly executable: boolean }

/** What is at `file`: a symlink is not a file, and one past `limit` bytes is not hashed. */
export async function inspect(file: string, limit: number): Promise<Present> {
  let info
  try {
    info = await fs.lstat(file)
  } catch (error) {
    if (Predicate.hasProperty(error, "code") && error.code === "ENOENT") return { kind: "missing" }
    throw error
  }
  if (!info.isFile()) return { kind: "notAFile" }
  if (info.size > limit) return { kind: "tooLarge" }
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return { kind: "file", sha256: hash.digest("hex"), executable: (info.mode & 0o111) !== 0 }
}

/** The files in `dir` named like a plugin binary. A missing folder holds none. */
async function pluginBinariesIn(dir: string): Promise<ReadonlyArray<string>> {
  try {
    return (await fs.readdir(dir)).filter((file) => PLUGIN_BINARY.test(file)).sort()
  } catch (error) {
    if (Predicate.hasProperty(error, "code") && error.code === "ENOENT") return []
    throw error
  }
}

async function checkPlugins(
  context: Context,
  plugins: ReadonlyArray<PluginEntry>,
  platform: Platform,
  binDir: string,
): Promise<number> {
  const { wanted } = wantedFor(plugins, platform)
  const shown = path.relative(context.root, binDir) || "."
  const problems: Array<string> = []
  const mustExecute = !platform.startsWith("windows-") && context.host.platform !== "win32"
  for (const binary of wanted) {
    const at = `${shown}/${binary.file}`
    const present = await inspect(path.join(binDir, binary.file), context.limits.binaryBytes)
    switch (present.kind) {
      case "missing":
        problems.push(`${at}: missing; ${LOCK_FILE} pins it for ${platform}`)
        break
      case "notAFile":
        problems.push(`${at}: not a regular file`)
        break
      case "tooLarge":
        problems.push(
          `${at}: larger than ${context.limits.binaryBytes} bytes, so not the pinned binary`,
        )
        break
      case "file":
        if (present.sha256 !== binary.sha256)
          problems.push(mismatch(at, binary.sha256, present.sha256))
        else if (mustExecute && !present.executable) problems.push(`${at}: not executable`)
        break
      default: {
        const unhandled: never = present
        throw new Error(`unhandled ${JSON.stringify(unhandled)}`)
      }
    }
  }
  const pinned = new Set(wanted.map((binary) => binary.file))
  for (const file of await pluginBinariesIn(binDir)) {
    if (!pinned.has(file))
      problems.push(`${shown}/${file}: ${LOCK_FILE} pins no such ${platform} binary`)
  }
  if (problems.length > 0) {
    for (const problem of problems) context.err(problem)
    context.err(`${shown} does not hold what ${LOCK_FILE} pins for ${platform}.`)
    return EXIT.mismatch
  }
  for (const binary of wanted) context.out(`${binary.sha256}  ${binary.file}`)
  return EXIT.ok
}

// ---------------------------------------------------------------------------
// schemas
// ---------------------------------------------------------------------------

async function schemasIn(dir: string): Promise<ReadonlyArray<string>> {
  try {
    return (await fs.readdir(dir)).filter((file) => SCHEMA_FILE.test(file)).sort()
  } catch (error) {
    if (Predicate.hasProperty(error, "code") && error.code === "ENOENT") return []
    throw error
  }
}

/** A pinned release's `SHA256SUMS`, with a problem per line it can't read, or why it couldn't be fetched. */
type ReleasedSums =
  | {
      readonly kind: "read"
      readonly release: string
      readonly sums: ReadonlyMap<string, string>
      readonly problems: ReadonlyArray<string>
    }
  | { readonly kind: "failed"; readonly problem: string }

async function releasedSums(context: Context, version: string): Promise<ReleasedSums> {
  const release = `${REPO} v${version}`
  const listed = await getText(
    `${context.releases.download}/${REPO}/releases/download/v${version}/SHA256SUMS`,
    context.limits.sumsBytes,
    context.limits,
  )
  if (listed.kind === "failed")
    return { kind: "failed", problem: `${release} SHA256SUMS: ${listed.reason}` }
  return { kind: "read", release, ...parseSums(listed.text) }
}

async function checkSchemas(
  context: Context,
  plugins: ReadonlyArray<PluginEntry>,
): Promise<number> {
  const dir = path.join(context.root, SCHEMA_DIR)
  const inRepo = await schemasIn(dir)
  const problems: Array<string> = []
  const matched = new Map<string, string>()
  for (const version of new Set(plugins.map((plugin) => plugin.version))) {
    const listed = await releasedSums(context, version)
    if (listed.kind === "failed") {
      problems.push(listed.problem)
      continue
    }
    const { release, sums } = listed
    problems.push(...listed.problems)
    const released = [...sums].filter(([file]) => SCHEMA_FILE.test(file))
    if (released.length === 0) problems.push(`${release}: its SHA256SUMS lists no schema`)
    for (const [file, sha256] of released) {
      const at = `${SCHEMA_DIR}/${file}`
      const present = await inspect(path.join(dir, file), context.limits.schemaBytes)
      switch (present.kind) {
        case "missing":
          problems.push(`${at}: missing; ${release} lists it`)
          break
        case "notAFile":
          problems.push(`${at}: not a regular file`)
          break
        case "tooLarge":
          problems.push(`${at}: larger than ${context.limits.schemaBytes} bytes`)
          break
        case "file":
          if (present.sha256 !== sha256)
            problems.push(mismatch(`${at}, against ${release}`, sha256, present.sha256))
          else matched.set(at, sha256)
          break
        default: {
          const unhandled: never = present
          throw new Error(`unhandled ${JSON.stringify(unhandled)}`)
        }
      }
    }
    for (const file of inRepo) {
      if (!sums.has(file)) problems.push(`${SCHEMA_DIR}/${file}: not in ${release}'s SHA256SUMS`)
    }
  }
  if (problems.length > 0) {
    for (const problem of problems) context.err(problem)
    context.err(`${SCHEMA_DIR}/ does not hold the schemas ${LOCK_FILE} pins.`)
    return EXIT.mismatch
  }
  for (const [at, sha256] of matched) context.out(`${sha256}  ${at}`)
  return EXIT.ok
}

// ---------------------------------------------------------------------------
// pins
// ---------------------------------------------------------------------------

async function checkPins(context: Context, plugins: ReadonlyArray<PluginEntry>): Promise<number> {
  const problems: Array<string> = []
  const matched: Array<string> = []
  for (const version of new Set(plugins.map((plugin) => plugin.version))) {
    const listed = await releasedSums(context, version)
    if (listed.kind === "failed") {
      problems.push(listed.problem)
      continue
    }
    const { release, sums } = listed
    problems.push(...listed.problems)
    const pinned = new Set<string>()
    for (const plugin of plugins.filter((entry) => entry.version === version)) {
      for (const platform of Platform.literals) {
        const sha256 = plugin.sha256[platform]
        if (sha256 === undefined) continue
        const file = assetName(plugin, platform)
        pinned.add(file)
        const released = sums.get(file)
        if (released === undefined)
          problems.push(`${LOCK_FILE} pins ${file}, which ${release}'s SHA256SUMS doesn't list`)
        else if (released !== sha256)
          problems.push(
            mismatch(`${LOCK_FILE}'s pin for ${file}, against ${release}`, released, sha256),
          )
        else matched.push(`${sha256}  ${file}`)
      }
    }
    for (const file of sums.keys()) {
      const asset = parseAsset(file)
      if (asset === undefined || asset.version !== version || pinned.has(file)) continue
      if (Option.isNone(Schema.decodeUnknownOption(Platform)(`${asset.os}-${asset.arch}`))) continue
      problems.push(`${file}: in ${release}, and ${LOCK_FILE} doesn't pin it`)
    }
  }
  if (problems.length > 0) {
    for (const problem of problems) context.err(problem)
    context.err(`${LOCK_FILE} is not what the releases it pins list.`)
    return EXIT.mismatch
  }
  for (const line of matched) context.out(line)
  return EXIT.ok
}

// ---------------------------------------------------------------------------
// bump
// ---------------------------------------------------------------------------

/** The fields of GitHub's release object this reads. `digest` is `sha256:<hex>`. */
export const GitHubRelease = Schema.Struct({
  tag_name: Schema.String,
  assets: Schema.Array(
    Schema.Struct({ name: Schema.String, digest: Schema.optional(Schema.NullOr(Schema.String)) }),
  ),
})

const SUMS_LINE = /^([0-9a-f]{64}) [ *]([0-9A-Za-z._-]+)$/

/** `SHA256SUMS` in `shasum -a 256` format: file name to hash, and each line that is not one. */
function parseSums(text: string) {
  const sums = new Map<string, string>()
  const problems: Array<string> = []
  const lines = text.split("\n")
  if (lines.at(-1) === "") lines.pop()
  lines.forEach((line, at) => {
    const [, sha256, file] = SUMS_LINE.exec(line) ?? []
    if (sha256 === undefined || file === undefined) {
      problems.push(
        `SHA256SUMS line ${at + 1}: expected "<sha256>  <file>", got ${JSON.stringify(line.slice(0, 100))}`,
      )
    } else if (sums.has(file)) problems.push(`SHA256SUMS line ${at + 1}: ${file} is listed twice`)
    else sums.set(file, sha256)
  })
  return { sums, problems }
}

async function bump(context: Context, version: string): Promise<number> {
  const tag = `v${version}`
  const release = `${REPO} ${tag}`
  const fail = (problems: ReadonlyArray<string>) => {
    for (const problem of problems) context.err(problem)
    context.err(`${LOCK_FILE} is unchanged.`)
    return EXIT.mismatch
  }
  const described = await getText(
    `${context.releases.api}/repos/${REPO}/releases/tags/${tag}`,
    context.limits.releaseBytes,
    context.limits,
    { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
  )
  if (described.kind === "failed") return fail([`${release}: ${described.reason}`])
  const decoded = Schema.decodeUnknownExit(Schema.fromJsonString(GitHubRelease))(described.text)
  if (Exit.isFailure(decoded)) return fail([`${release}: the API's answer is not a release`])
  if (decoded.value.tag_name !== tag) {
    return fail([`${release}: the API answered with ${JSON.stringify(decoded.value.tag_name)}`])
  }
  const listed = await getText(
    `${context.releases.download}/${REPO}/releases/download/${tag}/SHA256SUMS`,
    context.limits.sumsBytes,
    context.limits,
  )
  if (listed.kind === "failed") return fail([`${release} SHA256SUMS: ${listed.reason}`])

  const { sums, problems } = parseSums(listed.text)
  const digests = new Map(decoded.value.assets.map((asset) => [asset.name, asset.digest]))
  for (const asset of decoded.value.assets) {
    if (parseAsset(asset.name) !== undefined && !sums.has(asset.name)) {
      problems.push(`${asset.name}: in ${release} but not in its SHA256SUMS`)
    }
  }
  const plugins = new Map<
    string,
    { kind: PluginKind; name: string; sha256: Map<Platform, string> }
  >()
  for (const [file, sha256] of sums) {
    const asset = parseAsset(file)
    if (asset === undefined) continue
    if (!digests.has(file)) {
      problems.push(`${file}: in SHA256SUMS but not in ${release}`)
      continue
    }
    const digest = digests.get(file)
    if (digest === undefined || digest === null) {
      problems.push(`${file}: the API gives no digest for it`)
      continue
    }
    if (digest !== `sha256:${sha256}`) {
      problems.push(
        `${file}: SHA256SUMS and the API disagree\n  SHA256SUMS ${sha256}\n  API        ${digest}`,
      )
      continue
    }
    if (asset.version !== version) {
      problems.push(`${file}: version ${asset.version}, in ${release}`)
      continue
    }
    const platform = Schema.decodeUnknownOption(Platform)(`${asset.os}-${asset.arch}`)
    if (Option.isNone(platform)) {
      context.err(`skipped ${file}: the app knows no platform ${asset.os}-${asset.arch}`)
      continue
    }
    if (asset.exe !== (asset.os === "windows")) {
      problems.push(`${file}: a ${asset.os} binary ${asset.exe ? "with" : "without"} .exe`)
      continue
    }
    const key = `${asset.kind} ${asset.name}`
    const plugin = plugins.get(key) ?? { kind: asset.kind, name: asset.name, sha256: new Map() }
    plugin.sha256.set(platform.value, sha256)
    plugins.set(key, plugin)
  }
  if (problems.length === 0 && plugins.size === 0)
    problems.push(`${release}: its SHA256SUMS lists no plugin binary`)
  if (problems.length > 0) return fail(problems)

  const lock = Schema.decodeUnknownSync(PluginsLock)({
    plugins: [...plugins.values()]
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name))
      .map((plugin) => ({
        name: plugin.name,
        kind: plugin.kind,
        version,
        sha256: Object.fromEntries(
          Platform.literals.flatMap((platform) => {
            const sha256 = plugin.sha256.get(platform)
            return sha256 === undefined ? [] : [[platform, sha256]]
          }),
        ),
      })),
  })
  const file = path.join(context.root, LOCK_FILE)
  await fs.writeFile(`${file}.tmp`, `${JSON.stringify(lock, null, 2)}\n`)
  await fs.rename(`${file}.tmp`, file)
  context.err(`wrote ${LOCK_FILE}: ${lock.plugins.length} plugins at ${version}`)
  return EXIT.ok
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2), {
    root: path.resolve(import.meta.dirname, "../.."),
    releases: { download: "https://github.com", api: "https://api.github.com" },
    limits: LIMITS,
    host: { platform: process.platform, arch: process.arch },
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  })
}
