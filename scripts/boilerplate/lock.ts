/**
 * The boilerplate recipes over `resources/boilerplate.lock`: `just
 * fetch-boilerplate`, `just check-boilerplate-pins` and `just
 * bump-boilerplate`. The lock names the gruntwork-io/boilerplate release the
 * app bundles and pins the SHA-256 of each of its files the app runs: the
 * CLI for every platform, the WASM build and its `wasm_exec.js`.
 *
 *   bun scripts/boilerplate/lock.ts fetch [--os <os>] [--arch <arch>]
 *   bun scripts/boilerplate/lock.ts pins
 *   bun scripts/boilerplate/lock.ts bump <version>
 *
 * - fetch: downloads the CLI for one OS and architecture (the host's by
 *   default), the WASM build and `wasm_exec.js` into a temporary folder
 *   beside `resources/bin`, and checks each one's SHA-256. A download that
 *   fails or doesn't match moves none of them in. When every one matches,
 *   they are moved in one at a time: the CLI to `resources/bin/boilerplate`
 *   (`boilerplate.exe` for Windows, and the other name is removed), mode
 *   755, the rest to `resources/wasm`, mode 644. A file system error partway
 *   through can leave some moved and the rest not; the next fetch moves the
 *   rest, as a file already there with its pinned hash is not downloaded
 *   again.
 * - pins: every pin in the lock is the digest GitHub's API gives for that
 *   asset of the release. The release publishes no checksums file, so the
 *   API's digest, which GitHub computes as the asset is uploaded, is what a
 *   pin is checked against.
 * - bump: rewrites the lock with a release's digests, from the API, and
 *   prints each pin it changes, the old hash and the new, and says when the
 *   release is older than the lock's (`isOlder`). The API is the only source of a
 *   digest, with no checksums file to agree with it, so bump refuses to
 *   change a pin of the release the lock already names: a digest that
 *   changed under the same version is an asset swapped since the pin, which
 *   is what the pins are there to catch.
 *
 * fetch and pins print `<sha256>  <file>` per file on standard output.
 * Problems go to standard error, all of them in one pass. A request is asked
 * again as `just fetch-plugins` asks (scripts/plugins/lock.ts's `get`).
 *
 * The API is read with GH_TOKEN when it is set, as CI sets it, since its
 * unauthenticated rate limit is per address and CI's runners share theirs.
 *
 * Exit codes: 0 done. 1 a download, a pin or the release does not match the
 * lock, a download failed, or bump was asked to change a pin of the version
 * the lock names; fetch and bump then change nothing. 2 a usage error, or the
 * lock is not valid.
 */
import * as fs from "node:fs/promises"
import path from "node:path"
import { parseArgs } from "node:util"
import { Cause, Exit, Option, Schema } from "effect"
import { Platform, Sha256 } from "@runbooks/core/plugin/transport"
import {
  EXIT,
  LIMITS as PLUGIN_LIMITS,
  downloadTo,
  getText,
  GitHubRelease,
  inspect,
  mismatch,
} from "../plugins/lock.ts"

export { EXIT }

const REPO = "gruntwork-io/boilerplate"
const LOCK_FILE = "resources/boilerplate.lock"
const BIN_DIR = "resources/bin"
const WASM_DIR = "resources/wasm"
/** Where fetch stages its downloads: beside `resources/bin`, on its filesystem, and outside what is bundled. */
const STAGING_PREFIX = ".boilerplate-download-"

export const LIMITS = {
  ...PLUGIN_LIMITS,
  /** One file. The largest of v0.17.1 is the macOS amd64 CLI, 51.4 MB. */
  binaryBytes: 128 * 1024 * 1024,
}
type Limits = typeof LIMITS

/** The WASM build's files, by their names in the release and in `resources/wasm`. */
const WASM_FILES = ["boilerplate-full.wasm.br", "wasm_exec.js"] as const

/** `resources/boilerplate.lock`'s content: a release, and each file's SHA-256. */
export const BoilerplateLock = Schema.Struct({
  /** The release's version, without the tag's `v`. */
  version: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)),
  /** The CLI's hash for every platform the app is built for. */
  cli: Schema.Record(Platform, Sha256),
  wasm: Schema.Struct({ "boilerplate-full.wasm.br": Sha256, "wasm_exec.js": Sha256 }),
})
export type BoilerplateLock = typeof BoilerplateLock.Type

export interface Context {
  /** The repo root: the lock is `<root>/resources/boilerplate.lock`. */
  readonly root: string
  /** Where releases are downloaded from (`https://github.com`) and described (`https://api.github.com`). */
  readonly releases: { readonly download: string; readonly api: string }
  readonly limits: Limits
  /** `process.platform` and `process.arch`, for the default OS and architecture. */
  readonly host: { readonly platform: string; readonly arch: string }
  /** A token the API's reads send, when one is given. */
  readonly githubToken: string | undefined
  readonly out: (line: string) => void
  readonly err: (line: string) => void
}

const USAGE = `usage:
  bun scripts/boilerplate/lock.ts fetch [--os <os>] [--arch <arch>]
  bun scripts/boilerplate/lock.ts pins
  bun scripts/boilerplate/lock.ts bump <version>
--os and --arch default to this host's.
platforms: ${Platform.literals.join(", ")}`

class UsageError extends Error {}
/** The lock can't be read, or isn't one: said without the usage, which is not what's wrong. */
class LockError extends Error {}

export async function main(argv: ReadonlyArray<string>, context: Context): Promise<number> {
  try {
    return await run(argv, context)
  } catch (error) {
    if (error instanceof LockError) {
      context.err(error.message)
      return EXIT.usage
    }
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
      options: { os: { type: "string" }, arch: { type: "string" } },
    })
  } catch (error) {
    throw new UsageError(messageOf(error))
  }
  const { values, positionals } = parsed
  const [command, ...rest] = positionals
  const refuse = (what: string) => {
    throw new UsageError(`${command} takes no ${what}`)
  }
  if (command !== "fetch" && (values.os !== undefined || values.arch !== undefined))
    refuse("--os or --arch")
  switch (command) {
    case "fetch":
      if (rest.length > 0) refuse("arguments")
      return fetchBoilerplate(context, await readLock(context), platformOf(values, context))
    case "pins":
      if (rest.length > 0) refuse("arguments")
      return checkPins(context, await readLock(context))
    case "bump": {
      const [version, ...more] = rest
      if (version === undefined || more.length > 0) throw new UsageError("bump takes one version")
      return bump(context, versionOf(version))
    }
    case undefined:
      throw new UsageError("no command given")
    default:
      throw new UsageError(`${JSON.stringify(command)} is not a command`)
  }
}

// ---------------------------------------------------------------------------
// Arguments and the lock
// ---------------------------------------------------------------------------

const HOST_OS: Readonly<Record<string, string>> = {
  darwin: "darwin",
  linux: "linux",
  win32: "windows",
}
const HOST_ARCH: Readonly<Record<string, string>> = { arm64: "arm64", x64: "amd64" }

function platformOf(
  values: { readonly os?: string | undefined; readonly arch?: string | undefined },
  context: Context,
): Platform {
  const os = values.os ?? HOST_OS[context.host.platform] ?? context.host.platform
  const arch = values.arch ?? HOST_ARCH[context.host.arch] ?? context.host.arch
  const platform = Schema.decodeUnknownOption(Platform)(`${os}-${arch}`)
  if (Option.isSome(platform)) return platform.value
  throw new UsageError(`${os}-${arch} is no platform the app is built for: pass --os and --arch`)
}

function versionOf(value: string): string {
  const version = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(value)?.[1]
  if (version === undefined) {
    throw new UsageError(`${JSON.stringify(value)} is not a version: expected one like 0.17.1`)
  }
  return version
}

const decodeLock = Schema.decodeUnknownExit(Schema.fromJsonString(BoilerplateLock), {
  errors: "all",
  onExcessProperty: "error",
})

/** The lock, or an error that says what is wrong with it: each entry, and what it should be. */
export async function readLock(context: Pick<Context, "root">): Promise<BoilerplateLock> {
  let text
  try {
    text = await fs.readFile(path.join(context.root, LOCK_FILE), "utf8")
  } catch (error) {
    throw new LockError(`${LOCK_FILE}: ${messageOf(error)}`)
  }
  const decoded = decodeLock(text)
  if (Exit.isSuccess(decoded)) return decoded.value
  const why = messageOf(Cause.squash(decoded.cause)).replaceAll("\n", "\n  ")
  throw new LockError(`${LOCK_FILE} is not a lock:\n  ${why}`)
}

/** What the release names the CLI for `platform`: `boilerplate_darwin_arm64`, `.exe` for Windows. */
const cliAsset = (platform: Platform) => {
  const [os, arch] = platform.split("-")
  return `boilerplate_${os}_${arch}${os === "windows" ? ".exe" : ""}`
}

/** Each release asset the lock pins, with its hash. */
const pinnedAssets = (lock: BoilerplateLock): ReadonlyArray<readonly [string, string]> => [
  ...Platform.literals.map((platform) => [cliAsset(platform), lock.cli[platform]] as const),
  ...WASM_FILES.map((file) => [file, lock.wasm[file]] as const),
]

// ---------------------------------------------------------------------------
// fetch
// ---------------------------------------------------------------------------

interface Wanted {
  readonly asset: string
  readonly sha256: string
  /** Where it is installed, from the repo root. */
  readonly file: string
  readonly mode: number
}

const EXECUTABLE = 0o755
const READABLE = 0o644

function wantedFor(lock: BoilerplateLock, platform: Platform): ReadonlyArray<Wanted> {
  const exe = platform.startsWith("windows-") ? ".exe" : ""
  return [
    {
      asset: cliAsset(platform),
      sha256: lock.cli[platform],
      file: `${BIN_DIR}/boilerplate${exe}`,
      mode: EXECUTABLE,
    },
    ...WASM_FILES.map((file) => ({
      asset: file,
      sha256: lock.wasm[file],
      file: `${WASM_DIR}/${file}`,
      mode: READABLE,
    })),
  ]
}

async function fetchBoilerplate(
  context: Context,
  lock: BoilerplateLock,
  platform: Platform,
): Promise<number> {
  const wanted = wantedFor(lock, platform)
  const resources = path.join(context.root, path.dirname(BIN_DIR))
  await fs.mkdir(resources, { recursive: true })
  const staging = await fs.mkdtemp(path.join(resources, STAGING_PREFIX))
  try {
    const problems: Array<string> = []
    const staged: Array<{ readonly from: string; readonly wanted: Wanted }> = []
    const present: Array<Wanted> = []
    for (const file of wanted) {
      const there = await inspect(path.join(context.root, file.file), context.limits.binaryBytes)
      if (there.kind === "file" && there.sha256 === file.sha256) {
        present.push(file)
        continue
      }
      const from = path.join(staging, file.asset)
      const url = `${context.releases.download}/${REPO}/releases/download/v${lock.version}/${file.asset}`
      const download = await downloadTo(url, from, context.limits)
      if (download.kind === "failed") problems.push(`${file.asset}: ${download.reason}`)
      else if (download.sha256 !== file.sha256)
        problems.push(mismatch(file.asset, file.sha256, download.sha256))
      else staged.push({ from, wanted: file })
    }
    if (problems.length > 0) {
      for (const problem of problems) context.err(problem)
      context.err(`fetch failed for ${platform}: nothing was moved into ${BIN_DIR} or ${WASM_DIR}.`)
      return EXIT.mismatch
    }
    for (const dir of [BIN_DIR, WASM_DIR])
      await fs.mkdir(path.join(context.root, dir), { recursive: true })
    for (const { from, wanted: file } of staged) {
      await fs.chmod(from, file.mode)
      await fs.rename(from, path.join(context.root, file.file))
    }
    for (const file of present) await fs.chmod(path.join(context.root, file.file), file.mode)
    // One platform's CLI at a time, so a bundle never holds both names.
    const other = platform.startsWith("windows-") ? "boilerplate" : "boilerplate.exe"
    await fs.rm(path.join(context.root, BIN_DIR, other), { force: true })
    for (const file of wanted) context.out(`${file.sha256}  ${file.file}`)
    return EXIT.ok
  } finally {
    await fs.rm(staging, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// The release, as GitHub's API describes it: pins and bump
// ---------------------------------------------------------------------------

type Digests =
  | {
      readonly kind: "done"
      readonly release: string
      readonly digests: ReadonlyMap<string, string | null | undefined>
    }
  | { readonly kind: "failed"; readonly problem: string }

/** Each asset of the release `version` names, with the digest the API gives for it. */
async function releaseDigests(context: Context, version: string): Promise<Digests> {
  const tag = `v${version}`
  const release = `${REPO} ${tag}`
  const described = await getText(
    `${context.releases.api}/repos/${REPO}/releases/tags/${tag}`,
    context.limits.releaseBytes,
    context.limits,
    {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      ...(context.githubToken === undefined
        ? {}
        : { authorization: `Bearer ${context.githubToken}` }),
    },
  )
  if (described.kind === "failed")
    return { kind: "failed", problem: `${release}: ${described.reason}` }
  const decoded = Schema.decodeUnknownExit(Schema.fromJsonString(GitHubRelease))(described.text)
  if (Exit.isFailure(decoded))
    return { kind: "failed", problem: `${release}: the API's answer is not a release` }
  if (decoded.value.tag_name !== tag) {
    return {
      kind: "failed",
      problem: `${release}: the API answered with ${JSON.stringify(decoded.value.tag_name)}`,
    }
  }
  return {
    kind: "done",
    release,
    digests: new Map(decoded.value.assets.map((asset) => [asset.name, asset.digest])),
  }
}

/** `asset`'s SHA-256 as the API gives it, or why it gives none. */
function digestOf(
  digests: ReadonlyMap<string, string | null | undefined>,
  release: string,
  asset: string,
): { readonly sha256: string } | { readonly problem: string } {
  if (!digests.has(asset)) return { problem: `${asset}: not in ${release}` }
  const digest = digests.get(asset)
  const sha256 = /^sha256:([0-9a-f]{64})$/.exec(digest ?? "")?.[1]
  return sha256 === undefined
    ? { problem: `${asset}: the API gives no SHA-256 digest for it in ${release}` }
    : { sha256 }
}

async function checkPins(context: Context, lock: BoilerplateLock): Promise<number> {
  const described = await releaseDigests(context, lock.version)
  if (described.kind === "failed") {
    context.err(described.problem)
    return EXIT.mismatch
  }
  const { release, digests } = described
  const problems: Array<string> = []
  const matched: Array<string> = []
  for (const [asset, pinned] of pinnedAssets(lock)) {
    const released = digestOf(digests, release, asset)
    if ("problem" in released) problems.push(`${LOCK_FILE} pins ${released.problem}`)
    else if (released.sha256 !== pinned)
      problems.push(
        mismatch(`${LOCK_FILE}'s pin for ${asset}, against ${release}`, released.sha256, pinned),
      )
    else matched.push(`${pinned}  ${asset}`)
  }
  if (problems.length > 0) {
    for (const problem of problems) context.err(problem)
    context.err(`${LOCK_FILE} is not what ${release} holds.`)
    return EXIT.mismatch
  }
  for (const line of matched) context.out(line)
  return EXIT.ok
}

async function bump(context: Context, version: string): Promise<number> {
  const fail = (problems: ReadonlyArray<string>) => {
    for (const problem of problems) context.err(problem)
    context.err(`${LOCK_FILE} is unchanged.`)
    return EXIT.mismatch
  }
  const before = await readLock(context)
  const described = await releaseDigests(context, version)
  if (described.kind === "failed") return fail([described.problem])
  const { release, digests } = described
  const problems: Array<string> = []
  const sha256Of = (asset: string) => {
    const released = digestOf(digests, release, asset)
    if ("problem" in released) problems.push(released.problem)
    return "sha256" in released ? released.sha256 : ""
  }
  const draft = {
    version,
    cli: Object.fromEntries(
      Platform.literals.map((platform) => [platform, sha256Of(cliAsset(platform))]),
    ),
    wasm: Object.fromEntries(WASM_FILES.map((file) => [file, sha256Of(file)])),
  }
  if (problems.length > 0) return fail(problems)
  const lock = Schema.decodeUnknownSync(BoilerplateLock)(draft)
  const was = new Map(pinnedAssets(before))
  const changed = pinnedAssets(lock).flatMap(([asset, sha256]) => {
    const old = was.get(asset) ?? ""
    return old === sha256 ? [] : [{ asset, old, sha256 }]
  })
  if (version === before.version && changed.length > 0) {
    return fail([
      ...changed.map(
        ({ asset, old, sha256 }) =>
          `${asset}: the API's digest is not the one ${LOCK_FILE} pins for ${release}\n  pinned ${old}\n  API    ${sha256}`,
      ),
      `${LOCK_FILE} already pins ${release}: a digest that changed under the same version is an asset replaced since the pin, so bump doesn't take it. Find out why it changed; to accept it, edit the lock by hand.`,
    ])
  }
  const file = path.join(context.root, LOCK_FILE)
  await fs.writeFile(`${file}.tmp`, `${JSON.stringify(lock, null, 2)}\n`)
  await fs.rename(`${file}.tmp`, file)
  const from =
    version === before.version
      ? ", which it pinned already"
      : `, from ${before.version}${isOlder(version, before.version) ? ": a downgrade" : ""}`
  context.err(`wrote ${LOCK_FILE}: ${release}${from}`)
  for (const { asset, old, sha256 } of changed)
    context.err(`${asset}\n  was ${old}\n  now ${sha256}`)
  if (changed.length === 0) context.err("No pin changed.")
  return EXIT.ok
}

/**
 * Whether release `a` is older than `b`: by number, as 0.9.0 is older than
 * 0.10.0, then a pre-release older than its release. Of two pre-releases of
 * one version, neither is: their order takes semver's rules for each part,
 * which the note isn't worth.
 */
function isOlder(a: string, b: string): boolean {
  const parse = (version: string) => {
    const [core = "", pre] = version.split(/-(.*)/s)
    return { numbers: core.split(".").map(Number), pre }
  }
  const x = parse(a)
  const y = parse(b)
  for (let i = 0; i < 3; i++) {
    const difference = (x.numbers[i] ?? 0) - (y.numbers[i] ?? 0)
    if (difference !== 0) return difference < 0
  }
  return x.pre !== undefined && y.pre === undefined
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2), {
    root: path.resolve(import.meta.dirname, "../.."),
    releases: { download: "https://github.com", api: "https://api.github.com" },
    limits: LIMITS,
    host: { platform: process.platform, arch: process.arch },
    githubToken: process.env.GH_TOKEN || undefined,
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  })
}
