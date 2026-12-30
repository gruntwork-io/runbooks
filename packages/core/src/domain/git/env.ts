import { Effect, Result, Stream } from "effect"
import { GitError, OutputTooLarge } from "../../errors/index.ts"
import type { GitEnvironment } from "../../services/GitClient.ts"
import { MAX_WHOLE_LINE_CHARS, type OutputLine } from "../../services/ProcessSpawner.ts"
import { namedWord, shellQuote } from "../exec/blockEnv.ts"
import { absoluteEntry, isPathName, pathDelimiter } from "./pathEntries.ts"
import { withGitConfig, withRepoGuards, withVariables } from "./url.ts"

export const MINIMUM_GIT_VERSION = "2.38"

export const GIT_VERSION_CHECK = "git --version"

const STALL_SECONDS = 30

/** ssh keeps the first value it reads of an option: a user's own -o before these wins. */
const SSH_OPTIONS = [
  "-o BatchMode=yes",
  "-o StrictHostKeyChecking=yes",
  `-o ConnectTimeout=${STALL_SECONDS}`,
  `-o ServerAliveInterval=${STALL_SECONDS / 2}`,
  "-o ServerAliveCountMax=2",
].join(" ")

export const programName = (program: string) =>
  (program.split(/[\\/]/).pop() ?? "").toLowerCase().replace(/\.exe$/, "")

const commandProgram = (commandLine: string) => {
  const m = /^\s*(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(commandLine)
  return m?.[1] ?? m?.[2] ?? m?.[3] ?? ""
}

const gitSshCommand = (program: string) =>
  ["ssh", "plink"].includes(programName(program)) ? shellQuote(program) : undefined

const withSshOptions = (command: string) => {
  switch (programName(commandProgram(command))) {
    case "plink":
      return `${command} -batch`
    case "tortoiseplink":
      return command
    default:
      return `${command} ${SSH_OPTIONS}`
  }
}

/** What names the repository git works on: `git rev-parse --local-env-vars`, less the config a person can hand on (GIT_CONFIG_COUNT and GIT_CONFIG_PARAMETERS), and with GIT_NAMESPACE, GIT_REFERENCE_BACKEND and a pre-receive hook's GIT_QUARANTINE_PATH. */
export const REPOSITORY_VARIABLES: ReadonlySet<string> = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_REFERENCE_BACKEND",
  "GIT_QUARANTINE_PATH",
])

const withAbsolutePath = (env: Record<string, string | undefined>, platform: NodeJS.Platform) => {
  const names = Object.keys(env).filter((key) => isPathName(key, platform))
  const name = names.at(-1)
  for (const other of names.slice(0, -1)) delete env[other]
  if (name === undefined) return
  const delimiter = pathDelimiter(platform)
  const absolute = (env[name] ?? "")
    .split(delimiter)
    .map((listed) => absoluteEntry(listed, platform))
    .filter((entry) => entry !== undefined)
  if (absolute.length > 0) env[name] = absolute.join(delimiter)
  else delete env[name]
}

function gitEnvironment(env: Readonly<Record<string, string | undefined>>): GitEnvironment
function gitEnvironment(env: Readonly<Record<string, string | undefined>>) {
  return env
}

export const gitSpawnEnv = (
  inherited: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  sshCommand?: string,
): GitEnvironment => {
  const env: Record<string, string | undefined> = {
    ...inherited,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    GIT_PROXY_COMMAND: "",
  }
  for (const name of REPOSITORY_VARIABLES) delete env[name]
  // Its config would come after the guards. GIT_CONFIG_COUNT's comes before them.
  delete env.GIT_CONFIG_PARAMETERS
  // git runs its own programs from GIT_EXEC_PATH: a value the parent set may not match the git whose version was checked.
  delete env.GIT_EXEC_PATH
  withAbsolutePath(env, platform)
  env.GIT_HTTP_LOW_SPEED_LIMIT ||= "1"
  env.GIT_HTTP_LOW_SPEED_TIME ||= String(STALL_SECONDS)
  const { GIT_SSH_COMMAND, GIT_SSH } = env
  const command = GIT_SSH_COMMAND || sshCommand || (GIT_SSH ? gitSshCommand(GIT_SSH) : "ssh")
  if (command) env.GIT_SSH_COMMAND = withSshOptions(command)
  else delete env.GIT_SSH_COMMAND
  withEnglishMessages(env)
  return gitEnvironment(withRepoGuards(env))
}

const OTHER_CATEGORIES = ["LC_CTYPE", "LC_COLLATE", "LC_NUMERIC", "LC_TIME", "LC_MONETARY"]

const withEnglishMessages = (env: Record<string, string | undefined>) => {
  const all = env.LC_ALL
  delete env.LC_ALL
  delete env.LANGUAGE
  if (all) for (const category of OTHER_CATEGORIES) env[category] = all
  env.LC_MESSAGES = "C"
}

export interface ScopedConfigEntry {
  readonly scope: string
  readonly key: string
  readonly value: string
}

export const NOT_UTF8 = String.fromCodePoint(0xfffd)

export const REPO_SCOPES: ReadonlySet<string> = new Set(["local", "worktree"])

export const parseConfigList = (text: string): ScopedConfigEntry[] => {
  const fields = text.split("\0")
  const entries: ScopedConfigEntry[] = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const scope = fields[i]!
    const entry = fields[i + 1]!
    const newline = entry.indexOf("\n")
    entries.push(
      newline === -1
        ? { scope, key: entry, value: "" }
        : { scope, key: entry.slice(0, newline), value: entry.slice(newline + 1) },
    )
  }
  return entries
}

export const userValue = (
  entries: ReadonlyArray<ScopedConfigEntry>,
  key: string,
): string | undefined =>
  entries.filter((entry) => entry.key === key && !REPO_SCOPES.has(entry.scope)).at(-1)?.value

export const addressFrom = (entries: ReadonlyArray<ScopedConfigEntry>, url: string): string => {
  let replaced = ""
  let base = ""
  for (const { key, scope, value } of entries) {
    const by = /^url\.(.*)\.insteadof$/s.exec(key)?.[1]
    if (by === undefined || REPO_SCOPES.has(scope)) continue
    if (value.length > replaced.length && url.startsWith(value)) [replaced, base] = [value, by]
  }
  return `${base}${url.slice(replaced.length)}`
}

const NO_HOOKS = "/dev/null"

/** Each new git config key whose value is a command Runbooks' gits would run must be added here. */
const COMMAND_KEYS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^filter\..*\.(?:clean|smudge|process)$/s, ""],
  [/^gpg\.(?:openpgp\.)?program$/, "gpg"],
  [/^gpg\.x509\.program$/, "gpgsm"],
  [/^gpg\.ssh\.program$/, "ssh-keygen"],
  [/^gpg\.ssh\.defaultkeycommand$/, ""],
  // A fetch from a repository with alternates runs it; `true` lists no refs.
  [/^core\.alternaterefscommand$/, "true"],
  [/^alias\./, ""],
  [/^credential\.(?:.*\.)?protectprotocol$/s, "true"],
  // On Windows git keeps the variables it lists, these overrides among them, from each program it starts.
  [/^core\.unsetenvvars$/, "PERL5LIB"],
  // git-lfs, which the user's own filter starts, reads the whole of a key in any case.
  [
    /^lfs\.(?:extension\..*\.(?:clean|smudge)|customtransfer\..*\.(?:path|args)|(?:.*\.)?standalonetransferagent)$/is,
    "",
  ],
]

const FILTER_COMMAND = /^filter\.(.*)\.(?:clean|smudge|process)$/s
const CREDENTIAL_HELPER = /^credential\.(?:.*\.)?helper$/s
const HOOK = /^hook\.(.*)\.(?:command|event)$/s

export const repoCommandOverrides = (
  entries: ReadonlyArray<ScopedConfigEntry>,
  gitSsh: string | undefined,
): Array<readonly [string, string]> => {
  const overrides: Array<readonly [string, string]> = [
    ["core.hooksPath", userValue(entries, "core.hookspath") ?? NO_HOOKS],
  ]
  const repoKeys = new Set(
    entries.filter((entry) => REPO_SCOPES.has(entry.scope)).map((entry) => entry.key),
  )
  const filters = new Set<string>()
  for (const key of repoKeys) {
    const standIn = COMMAND_KEYS.find(([pattern]) => pattern.test(key))?.[1]
    if (standIn === undefined) continue
    overrides.push([key, userValue(entries, key) ?? standIn])
    const filter = FILTER_COMMAND.exec(key)?.[1]
    if (filter !== undefined) filters.add(filter)
  }
  for (const filter of filters) {
    const usersOwn = ["clean", "smudge", "process"].some(
      (command) => userValue(entries, `filter.${filter}.${command}`) !== undefined,
    )
    if (!usersOwn) overrides.push([`filter.${filter}.required`, "true"])
  }
  for (const hook of new Set([...repoKeys].flatMap((key) => HOOK.exec(key)?.[1] ?? []))) {
    // An empty event takes the hook off every event named before it.
    overrides.push([`hook.${hook}.event`, ""])
    const command = userValue(entries, `hook.${hook}.command`)
    if (command === undefined) continue
    overrides.push([`hook.${hook}.command`, command])
    for (const { key, scope, value } of entries)
      if (key === `hook.${hook}.event` && !REPO_SCOPES.has(scope)) overrides.push([key, value])
  }
  // git runs every gc.recentObjectsHook it reads, so no later value takes one back.
  if (repoKeys.has("gc.recentobjectshook")) overrides.push(["maintenance.auto", "false"])
  if (repoKeys.has("core.sshcommand")) {
    const standIn = gitSsh ? shellQuote(gitSsh) : "ssh"
    overrides.push(["core.sshCommand", userValue(entries, "core.sshcommand") ?? standIn])
  }
  if ([...repoKeys].some((key) => CREDENTIAL_HELPER.test(key))) {
    overrides.push(["credential.helper", ""])
    for (const entry of entries) {
      if (CREDENTIAL_HELPER.test(entry.key) && !REPO_SCOPES.has(entry.scope))
        overrides.push([entry.key, entry.value])
    }
  }
  return overrides
}

/** The http.* names that lead no request elsewhere and add nothing to what git trusts, whatever their value. A name a later git adds steers until it is listed. */
const HARMLESS_HTTP: ReadonlySet<string> = new Set([
  "keepalivecount",
  "keepaliveidle",
  "keepaliveinterval",
  "lowspeedlimit",
  "lowspeedtime",
  "maxrequests",
  "maxretries",
  "maxretrytime",
  "minsessions",
  "noepsv",
  "postbuffer",
  "retryafter",
  "retrystatuscodes",
  "useragent",
  "version",
])

const steersHttp = (name: string, value: string): boolean => {
  if (/[\r\n]/.test(value)) return true
  if (name === "extraheader") return !/^(?:authorization:.*)?$/i.test(value)
  return name === "proxy" ? value !== "" : !HARMLESS_HTTP.has(name)
}

const requestSetting = ({ key, value }: ScopedConfigEntry): ReadonlyArray<string> => {
  const [, section, within, name = ""] = /^(http|remote)\.(?:(.*)\.)?([^.]+)$/s.exec(key) ?? []
  if (section === "http" && steersHttp(name, value))
    return [within === undefined ? key : `http.<url>.${name}`]
  if (section === "remote" && name.startsWith("proxy") && value !== "")
    return [`remote.<name>.${name}`]
  return []
}

export const requestSettings = (
  entries: ReadonlyArray<ScopedConfigEntry>,
): ReadonlyArray<string> => [
  ...new Set(entries.filter(({ scope }) => REPO_SCOPES.has(scope)).flatMap(requestSetting)),
]

const tokenGuard = (name: string, value: string): string | undefined => {
  switch (name) {
    case "proactiveauth":
      return "none"
    case "emptyauth":
      return "false"
    case "followredirects":
      return /^(?:false|no|off|0)$/i.test(value) ? undefined : "initial"
    case "extraheader":
      return /^authorization:/i.test(value) ? "" : undefined
    default:
      return undefined
  }
}

/** What would take a token further, or go in its place. A setting for a longer address wins over one for a shorter, so each is held at its own. */
export const tokenGuards = (
  entries: ReadonlyArray<ScopedConfigEntry>,
): ReadonlyArray<readonly [key: string, value: string]> =>
  entries.flatMap(({ key, value }) => {
    const held = tokenGuard(/^http\.(?:.*\.)?([^.]+)$/s.exec(key)?.[1] ?? "", value)
    return held === undefined ? [] : [[key, held] as const]
  })

const LAZY_FETCH = /^(?:extensions\.partialclone|remote\..*\.(?:promisor|partialclonefilter))$/s
const UPLOAD_PACK = /^remote\..*\.uploadpack$/s

/** A partial clone fetches what it lacks while git reads it, and its config may name the program that answers, here or on an ssh host. git takes the first one it reads, so no later value takes that back. */
export const withTransportsHeld = (
  env: GitEnvironment,
  entries: ReadonlyArray<ScopedConfigEntry>,
): GitEnvironment => {
  const names = (pattern: RegExp) =>
    entries.some(({ key, scope }) => REPO_SCOPES.has(scope) && pattern.test(key))
  const partial = names(LAZY_FETCH)
  const held = [
    ...(partial ? ["file"] : []),
    ...(partial && names(UPLOAD_PACK) ? ["ssh"] : []),
    ...(requestSettings(entries).length > 0 ? ["http", "https", "ftp", "ftps"] : []),
  ]
  if (held.length === 0) return env
  const { GIT_ALLOW_PROTOCOL: allowed } = env
  return withGitConfig(
    // git reads no protocol.<name>.allow where it is set.
    allowed === undefined
      ? env
      : withVariables(env, {
          GIT_ALLOW_PROTOCOL: allowed
            .split(":")
            .filter((name) => !held.includes(name))
            .join(":"),
        }),
    held.map((name) => [`protocol.${name}.allow`, "never"] as const),
  )
}

export const CONFIG_READ_TIMEOUT_MS = 5_000

export const MAX_GITLINKS = 1_000

export const MAX_GITLINK_DEPTH = 8

export const GITLINK_CONCURRENCY = 16

export const LIST_CONFIG = ["config", "--list", "--show-scope", "-z"]

export const LIST_CUT_NAMES = ["config", "--name-only", "--get-regexp", "\r"]

export const LIST_INDEX = ["ls-files", "--stage", "--", ":/"]

export const QUOTED_PATHS = [["core.quotePath", "true"]] as const

const ENTRY = /^([0-7]{1,11}) [0-9a-f]+ \d\t/

const TYPE_BITS = 0o170000

const GITLINK_TYPE = 0o160000

const isGitlinkMode = (mode: string) => (Number.parseInt(mode, 8) & TYPE_BITS) === GITLINK_TYPE

const mayBeGitlink = (start: string) => {
  const end = start.indexOf(" ")
  if (end === -1) return /^[0-7]{0,11}$/.test(start)
  const mode = start.slice(0, end)
  return /^[0-7]{1,11}$/.test(mode) && isGitlinkMode(mode)
}

const UNQUOTED_PATH = /^[\x20\x21\x23-\x5b\x5d-\x7e]+$/

const QUOTED_BYTE = /\\([0-3][0-7]{2})|\\(.)|([\x20\x21\x23-\x5b\x5d-\x7e])/gs

const ESCAPED_BYTES: Readonly<Record<string, number>> = {
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
  '"': 0x22,
  "\\": 0x5c,
}

const UTF8_DECODER = new TextDecoder("utf-8", { ignoreBOM: true })
const UTF8_ENCODER = new TextEncoder()

type Unreadable = "not UTF-8" | "unknown"

const gitlinkPath = (printed: string): Result.Result<string, Unreadable> => {
  if (UNQUOTED_PATH.test(printed)) return Result.succeed(printed)
  if (printed.length < 3 || !printed.startsWith('"') || !printed.endsWith('"'))
    return Result.fail("unknown")
  const inside = printed.slice(1, -1)
  const bytes: number[] = []
  let read = 0
  for (const [whole, octal, escape, byte] of inside.matchAll(QUOTED_BYTE)) {
    read += whole.length
    const value =
      octal !== undefined
        ? Number.parseInt(octal, 8)
        : escape !== undefined
          ? ESCAPED_BYTES[escape]
          : byte?.charCodeAt(0)
    if (value === undefined) return Result.fail("unknown")
    bytes.push(value)
  }
  if (read !== inside.length) return Result.fail("unknown")
  const text = UTF8_DECODER.decode(Uint8Array.from(bytes))
  const back = UTF8_ENCODER.encode(text)
  return back.length === bytes.length && back.every((b, i) => b === bytes[i])
    ? Result.succeed(text)
    : Result.fail("not UTF-8")
}

export const NAMED_PATH_CHARS = 200

export const stopped = (command: string, stderr: string) =>
  new GitError({ command, stderr, exitCode: 1, stoppedByRunbooks: true })

export const stoppedReading = (stderr: string) => stopped("git ls-files", stderr)

export const pastMaxGitlinks = (folder: string) =>
  stoppedReading(
    `Runbooks reads the config of at most ${MAX_GITLINKS} gitlinks in a work tree, nested ones included, and ${namedWord(folder, NAMED_PATH_CHARS)} holds more.`,
  )

const unreadableGitlink = (folder: string, printed: string, why: Unreadable) => {
  const at = `${namedWord(printed, NAMED_PATH_CHARS)} (as git ls-files prints it)`
  const where = namedWord(folder, NAMED_PATH_CHARS)
  return stoppedReading(
    why === "not UTF-8"
      ? `The index of ${where} lists a submodule at ${at}, a path that isn't UTF-8 text. Runbooks can't look in its folder for commands the submodule's config names, so it runs no git there. Rename the submodule to a UTF-8 path, or use a checkout without it.`
      : `The index of ${where} lists a submodule at ${at}, a form of path Runbooks doesn't know, so it can't look in its folder for commands the submodule's config names, and runs no git there.`,
  )
}

interface IndexRead {
  readonly entry: string
  readonly dropping: boolean
  readonly found: ReadonlySet<string>
}

export const gitlinksIn = <E, R>(
  output: Stream.Stream<OutputLine, E, R>,
  folder: string,
): Stream.Stream<OutputLine, E | OutputTooLarge | GitError, R> =>
  output.pipe(
    Stream.mapAccumEffect(
      (): IndexRead => ({ entry: "", dropping: false, found: new Set() }),
      (
        read,
        piece,
      ): Effect.Effect<
        readonly [IndexRead, ReadonlyArray<OutputLine>],
        OutputTooLarge | GitError
      > => {
        if (piece.source !== "stdout") return Effect.succeed([read, [piece]] as const)
        let { entry, dropping, found } = read
        if (!dropping) entry += piece.line
        if (!dropping && !mayBeGitlink(entry)) {
          entry = ""
          dropping = true
        }
        if (!dropping && entry.length > MAX_WHOLE_LINE_CHARS)
          return Effect.fail(
            new OutputTooLarge({
              message: `it listed a gitlink of more than ${MAX_WHOLE_LINE_CHARS.toLocaleString("en-US")} characters`,
            }),
          )
        if (piece.continues) return Effect.succeed([{ entry, dropping, found }, []] as const)
        const gitlink = dropping ? null : ENTRY.exec(entry)
        const lines: OutputLine[] = []
        if (gitlink !== null && isGitlinkMode(gitlink[1] ?? "")) {
          const printed = entry.slice(gitlink[0].length)
          const at = gitlinkPath(printed)
          if (Result.isFailure(at))
            return Effect.fail(unreadableGitlink(folder, printed, at.failure))
          if (!found.has(at.success)) {
            found = new Set(found).add(at.success)
            if (found.size > MAX_GITLINKS) return Effect.fail(pastMaxGitlinks(folder))
            lines.push({ line: at.success, source: "stdout" })
          }
        }
        return Effect.succeed([{ entry: "", dropping: false, found }, lines] as const)
      },
    ),
  )
