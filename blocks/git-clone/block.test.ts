import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as nodeOs from "node:os"
import * as nodePath from "node:path"
import {
  type Cause,
  Deferred,
  Effect,
  Exit,
  Layer,
  Option,
  Queue,
  Redacted,
  Schema,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import {
  BLOCK_ENV,
  BlockId,
  defineTask,
  TaskFailed,
  type EarlierChanges,
} from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import { registryProblems } from "@runbooks/blocks-core/registry"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { UNENCODED_PASSWORD } from "@runbooks/core/domain/git/remote-url"
import { configErrors } from "@runbooks/core/test-utils/configErrors"
import { MAX_SHELL_WORD } from "@runbooks/core/domain/exec/blockEnv"
import { FORGE_TOKENS } from "@runbooks/core/domain/git/token-host"
import { LIST_CONFIG, MAX_GITLINKS } from "@runbooks/core/domain/git/env"
import { parseRunbook } from "@runbooks/core/document/parse"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { BlockView, EngineClient, RunResult, SessionId } from "@runbooks/core/protocol"
import {
  FileReadError,
  FileWriteError,
  GitHubApiError,
  SpawnError,
  type StartFailure,
} from "@runbooks/core/errors"
import { FileSystem, type FileSystemShape } from "@runbooks/core/services/FileSystem"
import type { GitHubClientShape } from "@runbooks/core/services/GitHubClient"
import {
  CLONE_DEADLINE_MS,
  CLONE_MAX_BYTES,
  CLONE_MAX_FILES,
} from "@runbooks/core/services/GitClient"
import {
  COLLECTED_OUTPUT_BOUNDS,
  ProcessSpawner,
  scopedSpawner,
  type OutputLine,
} from "@runbooks/core/services/ProcessSpawner"
import { propsOf } from "@runbooks/core/test-utils/blockNode"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
import { TEST_GIT_PATH, testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { isGit } from "@runbooks/core/test-utils/TestSpawner"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import {
  gitClientOver,
  makeTestBoilerplate,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { runWritingEnv } from "@runbooks/core/test-utils/envSessions"
import {
  BLANK_TOKENS,
  GIVEN_TOKEN,
  GIVEN_TOKENS,
  PERSON_TOKEN,
} from "@runbooks/core/test-utils/givenForgeTokens"
import { PASTE_SHELLS } from "@runbooks/core/test-utils/pasteShells"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asTask, statusOf } from "@runbooks/core/test-utils/views"
import { gitClone } from "./block.ts"
import { NAME_MAX_BYTES } from "@runbooks/core/domain/files/folderInside"
import { previewOf } from "./cloneFolder.ts"
import { FIELD } from "./fields.ts"
import { emptyClone, QUERY_TIMEOUT_MS, runGitClone } from "./run.ts"

const RUNBOOK = "/rb/runbook.mdx"

const branchesRead: Array<Option.Option<string>> = []
const earlierRead: Array<EarlierChanges | undefined> = []

const reads = defineTask({
  name: "Reads",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ repository: BlockId }),
  children: { kind: "none" },
  references: { repository: "repository" },
  effects: [],
  outputs: () => ({}),
  paths: () => ({}),
  run: (_p, input) =>
    Stream.fromEffectDrain(
      Effect.sync(() => {
        branchesRead.push(input.repository.branch)
        earlierRead.push(input.earlierChanges)
      }),
    ),
  instruction: () => [],
})

const hanging = defineTask({
  ...TOY_REGISTRY.Run,
  name: "Hangs",
  run: () => Stream.never,
})

const marking = defineTask({
  name: "Marks",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  effects: ["process"],
  outputs: () => ({ v: { sensitive: false } }),
  run: (_p, input) =>
    Stream.fromEffectDrain(
      Effect.flatMap(FileSystem, (fs) =>
        Effect.orDie(
          fs.writeFile(Redacted.value(input.env.RUNBOOK_OUTPUT!), `sensitive:v=${TOKEN}\n`),
        ),
      ),
    ),
  instruction: () => [],
})

const REGISTRY = {
  ...TOY_REGISTRY,
  Run: runWritingEnv,
  Bash: { ...TOY_REGISTRY.Bash, of: runWritingEnv },
  GitClone: gitClone,
  Reads: reads,
  Hangs: hanging,
  Marks: marking,
}
const blockId = Schema.decodeSync(BlockId)

const TOKEN = "fake-token-for-tests-3c9a"

const REAL_GIT = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()

const NO_GIT_CONFIG = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }

interface Remote {
  readonly commits?: boolean
  readonly files?: ReadonlyArray<string>
  readonly missing?: ReadonlyArray<string> | "fails"
  readonly defaultBranch?: string
  readonly tags?: ReadonlyArray<string>
}

interface Checkout {
  readonly commits?: boolean
  readonly files?: ReadonlyArray<string> | "hangs"
  readonly branch?: string
  /** "hangs" never ends, as a git status reading a FIFO that core.excludesFile names does. */
  readonly changes?: ReadonlyArray<string> | "fails" | "hangs"
  readonly promisor?: ReadonlyArray<string> | "unreadable" | { readonly unreadable: string }
  readonly remotes?: Readonly<Record<string, string>>
  readonly reaches?: { readonly fetch?: string; readonly push?: ReadonlyArray<string> }
  readonly rewrites?: ReadonlyArray<string>
  readonly real?: string
  readonly top?: string
  readonly repository?: false
  readonly config?: ReadonlyArray<readonly [string, string, string]> | "unreadable"
  readonly index?: "unreadable"
  readonly gitSays?: string
  readonly enterable?: false
  readonly gitlinks?: ReadonlyArray<string>
  /** By the command after `git -C <folder>`. */
  readonly fails?: Readonly<Record<string, GitFault>>
}

type GitFault =
  | { readonly exit: number; readonly said: ReadonlyArray<string> }
  | "cannotStart"
  | "hangs"
  | "floods"

interface World {
  readonly version?: string
  readonly versionExit?: number
  readonly versionStderr?: ReadonlyArray<string>
  readonly onSpawn?: (
    args: ReadonlyArray<string>,
    fs: ReturnType<typeof testFileSystem>,
  ) => Effect.Effect<void>
  readonly remotes?: Readonly<Record<string, Remote>>
  readonly checkouts?: Readonly<Record<string, Checkout>>
  readonly hangs?: boolean
  readonly cloneError?: string | ReadonlyArray<string>
  /** What git clone prints as it runs, in place of what it says of the world. */
  readonly cloneSays?: Stream.Stream<OutputLine>
  readonly pushError?: ReadonlyArray<string>
  readonly commitError?: ReadonlyArray<string>
  readonly reaches?: Checkout["reaches"]
  readonly identity?: { readonly name: string; readonly email: string }
  readonly unreadableConfig?: boolean
  readonly cannotStart?: (args: ReadonlyArray<string>) => StartFailure | undefined
}

interface GitSpawn {
  readonly args: ReadonlyArray<string>
  readonly env: Readonly<Record<string, string | undefined>>
  readonly cwd: string | undefined
}

const fromWorking = (folder: string) => folder.replace(/^\/work\/[^/]+\/?/, "")

const withGitClient = (
  files: FileSystemShape,
  spawner: Layer.Layer<ProcessSpawner>,
  github: Partial<GitHubClientShape> = {},
) => {
  const both = Layer.mergeAll(
    Layer.succeed(FileSystem, files),
    spawner,
    makeTestGitHubClient(github),
    makeTestGitLabClient(),
  )
  return Layer.provideMerge(
    gitClientOver(spawner, { files: Layer.succeed(FileSystem, files) }),
    both,
  )
}

const fakeGit = (fs: ReturnType<typeof testFileSystem>, world: World) => {
  const spawns: GitSpawn[] = []
  const killed: Array<ReadonlyArray<string>> = []
  const cloned = new Map<string, Remote>()
  const clonedFrom = new Map<string, string>()
  const branches = new Map<string, string | undefined>()
  const answer = (
    stdout: ReadonlyArray<string>,
    exitCode = 0,
    stderr: ReadonlyArray<string> = [],
  ): {
    readonly stdout: ReadonlyArray<string>
    readonly stderr: ReadonlyArray<string>
    readonly exitCode: number
    readonly silent?: true
  } => ({ stdout, stderr, exitCode })
  const respond = (args: ReadonlyArray<string>, cwd: string | undefined) =>
    Effect.gen(function* () {
      if (world.onSpawn !== undefined) yield* world.onSpawn(args, fs)
      if (args[0] === "--version")
        return answer(
          [world.version ?? "git version 2.54.0"],
          world.versionExit,
          world.versionStderr,
        )
      if (args[0] === "clone") {
        const [url, dest] = [args.at(-2) ?? "", args.at(-1) ?? ""]
        const remote = world.remotes?.[url]
        if ((yield* fs.readdir(dest).pipe(Effect.orElseSucceed(() => []))).length > 0)
          return answer([], 128, [
            `fatal: destination path '${dest}' already exists and is not an empty directory.`,
          ])
        yield* Effect.all([
          fs.mkdir(dest, { recursive: true }),
          fs.mkdir(`${dest}/.git`),
          fs.writeFile(`${dest}/.git/HEAD`, "ref: refs/heads/main\n"),
        ]).pipe(Effect.orDie)
        if (remote === undefined)
          return answer([], 128, [
            `Cloning into '${dest}'...`,
            ...(typeof world.cloneError === "string"
              ? [world.cloneError]
              : (world.cloneError ?? [`fatal: repository '${url}' not found`])),
          ])
        for (const file of remote.files ?? [])
          yield* fs.writeFile(`${dest}/${file}`, file).pipe(Effect.orDie)
        cloned.set(dest, remote)
        clonedFrom.set(dest, url)
        const ref = args[args.indexOf("--branch") + 1]
        const branch =
          !args.includes("--branch") || ref === undefined
            ? (remote.defaultBranch ?? "main")
            : remote.tags?.includes(ref)
              ? undefined
              : ref
        branches.set(dest, branch)
        yield* fs
          .writeFile(`${dest}/.git/config`, `[remote "origin"]\n\turl = ${url}\n`)
          .pipe(Effect.orDie)
        if (remote.commits !== false && branch !== undefined)
          yield* fs
            .mkdir(`${dest}/.git/refs/heads`, { recursive: true })
            .pipe(
              Effect.andThen(fs.writeFile(`${dest}/.git/refs/heads/${branch}`, "a".repeat(40))),
              Effect.orDie,
            )
        return answer([], 0, [`Cloning into '${dest}'...`])
      }
      if (args[0] === "config" && (args[1] === "user.name" || args[1] === "user.email")) {
        const value = world.identity?.[args[1] === "user.name" ? "name" : "email"]
        return value === undefined ? answer([], 1) : answer([value])
      }
      if (args[0] === "config") {
        // `--list --show-scope -z`: `<scope>\0<key>\n<value>\0` each, read back as lines.
        const checkout = world.checkouts?.[fromWorking(cwd ?? "")]
        const config = checkout?.config ?? []
        if (config === "unreadable" || world.unreadableConfig === true)
          return answer([], 128, [
            checkout?.gitSays ?? "fatal: bad config line 1 in file .git/config",
          ])
        const text = config.map(([scope, key, value]) => `${scope}\0${key}\n${value}\0`).join("")
        return answer(text === "" ? [] : text.split("\n"))
      }
      const inClone = cwd === undefined ? undefined : cloned.get(cwd)
      if (args[0] === "commit" && world.commitError !== undefined)
        return answer([], 128, world.commitError)
      if (args[0] === "commit" && cwd !== undefined && inClone !== undefined) {
        cloned.set(cwd, { ...inClone, commits: true })
        return answer([`[main (root-commit) ${"a".repeat(7)}] Initial commit`])
      }
      if (args.includes("push"))
        return world.pushError === undefined ? answer([]) : answer([], 1, world.pushError)
      const origin = cwd === undefined ? undefined : clonedFrom.get(cwd)
      if (args[0] === "remote" && args[1] === "get-url" && origin !== undefined)
        return answer(
          args.includes("--push") ? (world.reaches?.push ?? [origin]) : origin.split("\n"),
        )
      if (args[0] === "ls-files" && world.checkouts?.[fromWorking(cwd ?? "")]?.index !== undefined)
        return answer([], 128, ["error: bad signature 0x00000000", "fatal: index file corrupt"])
      const gitlinks = world.checkouts?.[fromWorking(cwd ?? "")]?.gitlinks
      if (args[0] === "ls-files" && gitlinks !== undefined)
        return answer(gitlinks.map((at) => `160000 ${"a".repeat(40)} 0\t${at}`))
      if (args[0] === "rev-parse" && args[1] === "--is-inside-work-tree")
        return world.checkouts?.[fromWorking(cwd ?? "")] === undefined
          ? answer([], 128, [
              "fatal: not a git repository (or any of the parent directories): .git",
            ])
          : answer(["true"])
      if (args.join(" ") === "--no-optional-locks status --porcelain=v1 -z --untracked-files=all") {
        const changes = world.checkouts?.[fromWorking(cwd ?? "")]?.changes
        if (changes === "fails") return answer([], 128, ["fatal: git-crypt: not found"])
        if (changes === "hangs") return { ...answer([]), silent: true as const }
        return answer(
          (changes ?? [])
            .map((line) => `${line}\0`)
            .join("")
            .split("\n"),
        )
      }
      if (args[0] !== "-C") return answer([], 0)
      const folder = args[1] ?? ""
      const rest = args.slice(2).join(" ")
      const clone = cloned.get(folder)
      const checkout = world.checkouts?.[fromWorking(folder)]
      const from = clonedFrom.get(folder)
      const repo: Checkout | undefined =
        clone === undefined
          ? checkout
          : {
              commits: clone.commits ?? true,
              files: clone.files ?? [],
              remotes: from === undefined ? {} : { origin: from },
            }
      if (clone !== undefined && rest.startsWith("update-ref -d refs/heads/")) {
        cloned.set(folder, { ...clone, commits: false })
        return answer([])
      }
      if (rest === "ls-files --deleted")
        return clone?.missing === "fails"
          ? answer([], 128, ["fatal: index file corrupt"])
          : answer(clone?.missing ?? [])
      if (rest === "rev-parse --path-format=absolute --git-path objects/pack")
        return answer([`${folder}/.git/objects/pack`])
      if (repo === undefined || repo.repository === false)
        return answer([], 128, [
          "fatal: not a git repository (or any of the parent directories): .git",
        ])
      if (rest === "rev-parse --show-toplevel")
        return answer([
          repo.top === undefined ? folder : folder.replace(fromWorking(folder), repo.top),
        ])
      if (rest === "rev-parse --verify --quiet HEAD^{commit}")
        return answer([], repo.commits === false ? 1 : 0)
      if (rest === "rev-parse --verify --quiet HEAD")
        return answer([], repo.commits === false ? 1 : 0)
      // git prints nothing on a detached HEAD.
      if (rest === "branch --show-current") {
        const branch =
          clone !== undefined
            ? branches.get(folder)
            : repo.branch === ""
              ? undefined
              : (repo.branch ?? "main")
        return answer(branch === undefined ? [] : [branch])
      }
      if (rest === "--no-optional-locks status --porcelain=v1 --untracked-files=normal")
        return repo.changes === "fails"
          ? answer([], 128, ["fatal: git-crypt: not found"])
          : repo.changes === "hangs"
            ? { ...answer([]), silent: true as const }
            : answer(repo.changes ?? [])
      if (rest === "ls-files")
        return repo.files === "hangs"
          ? { ...answer([]), silent: true as const }
          : answer(repo.files ?? [])
      // git config exits 1 when no key matches.
      if (
        rest ===
        "config --get-regexp ^(extensions\\.partialclone|remote\\..*\\.partialclonefilter)$"
      ) {
        const named =
          repo.promisor === undefined ||
          typeof repo.promisor === "string" ||
          "unreadable" in repo.promisor
            ? []
            : repo.promisor
        const found = named.filter(
          (line) =>
            line.startsWith("extensions.partialclone ") ||
            /^remote\..*\.partialclonefilter /.test(line),
        )
        return answer(found, found.length === 0 ? 1 : 0)
      }
      if (rest === "config --type=bool --get-regexp ^remote\\..*\\.promisor$") {
        if (
          repo.promisor === "unreadable" ||
          (typeof repo.promisor === "object" && "unreadable" in repo.promisor)
        ) {
          const value = repo.promisor === "unreadable" ? "maybe" : repo.promisor.unreadable
          return answer([], 128, [
            repo.gitSays ?? `fatal: bad boolean config value '${value}' for 'remote.lazy.promisor'`,
          ])
        }
        const found = (repo.promisor ?? []).filter((line) => /^remote\..*\.promisor /.test(line))
        return answer(found, found.length === 0 ? 1 : 0)
      }
      if (rest === "remote") return answer(Object.keys(repo.remotes ?? {}))
      if (rest === "config --local -z --get-regexp ^remote\\..*\\.url$") {
        const stored = Object.entries(repo.remotes ?? {})
          .map(([name, url]) => `remote.${name}.url\n${url}\0`)
          .join("")
        return answer(stored.split("\n"), stored === "" ? 1 : 0)
      }
      if (
        repo.real !== undefined &&
        (rest.startsWith("remote get-url ") || /^config --local (-z )?--get-regexp /.test(rest))
      ) {
        const real = spawnSync(REAL_GIT, ["-C", repo.real, ...args.slice(2)], {
          encoding: "utf8",
          env: { PATH: "/usr/bin:/bin", HOME: repo.real, ...NO_GIT_CONFIG },
        })
        const lines = (text: string) => text.split("\n").filter((line) => line !== "")
        return answer(lines(real.stdout), real.status ?? 128, lines(real.stderr))
      }
      if (
        rest ===
        "config --local --get-regexp ^(remote\\.origin\\.pushurl|url\\..*\\.(push)?insteadof)$"
      )
        return answer(repo.rewrites ?? [], (repo.rewrites ?? []).length === 0 ? 1 : 0)
      const [, pushes, named] = /^remote get-url (--push --all )?(?:-- )?(\S+)$/.exec(rest) ?? []
      if (named !== undefined) {
        const url = repo.remotes?.[named]
        const reaches = clone === undefined ? checkout?.reaches : world.reaches
        if (url === undefined) return answer([], 2, [`error: No such remote '${named}'`])
        return named !== "origin" || reaches === undefined
          ? answer(url.split("\n"))
          : answer(pushes === undefined ? [reaches.fetch ?? url] : (reaches.push ?? [url]))
      }
      return answer([], 0)
    })
  const spawner = Layer.succeed(
    ProcessSpawner,
    scopedSpawner((command, args, options) =>
      Effect.gen(function* () {
        if (!isGit(command)) return yield* Effect.die(new Error(`spawned ${command}, not git`))
        spawns.push({ args, env: options?.env ?? {}, cwd: options?.cwd })
        const at = options?.cwd === undefined ? undefined : fromWorking(options.cwd)
        if (at !== undefined && world.checkouts?.[at]?.enterable === false)
          return yield* new SpawnError({
            command,
            cause: Object.assign(new Error(`spawn ${command} EACCES`), { code: "EACCES" }),
            failure: { why: "notPermitted", folder: options?.cwd ?? "" },
          })
        const fault =
          args[0] === "-C"
            ? world.checkouts?.[fromWorking(args[1] ?? "")]?.fails?.[args.slice(2).join(" ")]
            : undefined
        const notStarted = (failure: StartFailure) =>
          new SpawnError({
            command,
            cause: Object.assign(new Error(`spawn ${command} EAGAIN`), { code: "EAGAIN" }),
            failure,
          })
        if (fault === "cannotStart") return yield* notStarted({ why: "other" })
        const failure = world.cannotStart?.(args)
        if (failure !== undefined) return yield* notStarted(failure)
        const { stdout, stderr, exitCode, silent } =
          fault === undefined
            ? yield* respond(args, options?.cwd)
            : fault === "hangs"
              ? { stdout: [], stderr: [], exitCode: 0, silent: true as const }
              : fault === "floods"
                ? {
                    stdout: Array.from({ length: COLLECTED_OUTPUT_BOUNDS.lines + 1 }, () => "x"),
                    stderr: [],
                    exitCode: 0,
                    silent: undefined,
                  }
                : { stdout: [], stderr: fault.said, exitCode: fault.exit, silent: undefined }
        const stopped = yield* Deferred.make<number>()
        const lines: OutputLine[] = [
          ...stdout.map((line) => ({ line, source: "stdout" as const })),
          ...stderr.map((line) => ({ line, source: "stderr" as const })),
        ]
        const hangs = (world.hangs === true && args[0] === "clone") || silent === true
        return {
          output:
            silent === true
              ? Stream.never
              : args[0] === "clone" && world.cloneSays !== undefined
                ? world.cloneSays
                : Stream.fromIterable(lines),
          exitCode: hangs ? Deferred.await(stopped) : Effect.succeed(exitCode),
          overMemoryLimit: Effect.succeed(false),
          kill: Effect.suspend(() => {
            killed.push(args)
            return Deferred.succeed(stopped, 143)
          }),
        }
      }),
    ),
  )
  return { spawner, spawns, killed: (): ReadonlyArray<ReadonlyArray<string>> => killed }
}

type TaskView = Extract<BlockView, { readonly class: "task" }>

interface Session {
  readonly client: EngineClient
  readonly session: SessionId
  readonly working: string
  readonly fs: ReturnType<typeof testFileSystem>
  readonly spawns: ReadonlyArray<GitSpawn>
  readonly killed: () => ReadonlyArray<ReadonlyArray<string>>
  readonly trust: Effect.Effect<unknown, unknown>
  readonly run: (block: string) => Effect.Effect<BlockStatus | undefined, unknown>
  readonly start: (block: string) => Effect.Effect<unknown, unknown>
  readonly ask: (
    block: string,
    choice?: "seed" | "delete" | "use",
    path?: string,
  ) => Effect.Effect<RunResult, unknown>
  readonly wait: (block: string) => Effect.Effect<BlockStatus | undefined, unknown>
  readonly view: (block: string) => Effect.Effect<TaskView, unknown>
  readonly stop: (block: string) => Effect.Effect<unknown, unknown>
  readonly status: (block: string) => Effect.Effect<BlockStatus | undefined, unknown>
  readonly set: (
    block: string,
    values: Record<string, FieldValue>,
  ) => Effect.Effect<unknown, unknown>
  readonly agentSet: (
    block: string,
    values: Record<string, FieldValue>,
  ) => Effect.Effect<unknown, unknown>
  readonly outputs: (block: string) => Effect.Effect<unknown, unknown>
}

const withSession = <A>(
  runbook: string,
  use: (s: Session) => Effect.Effect<A, unknown>,
  world: World = {},
  options: {
    readonly untrusted?: true
    readonly env?: Record<string, string>
    readonly unreadable?: { readonly call: "stat" | "realpath"; readonly name: string }
    readonly served?: (fs: FileSystemShape) => Partial<FileSystemShape>
    readonly testClock?: true
    readonly github?: Partial<GitHubClientShape>
  } = {},
): Promise<A> => {
  const fs = testFileSystem({ [RUNBOOK]: runbook }, ["/rb"])
  const unreadable = options.unreadable
  const refuses = (at: string) => unreadable !== undefined && at.endsWith(`/${unreadable.name}`)
  const refused = (at: string) =>
    Effect.fail(new FileReadError({ path: at, cause: "permission denied" }))
  const served: FileSystemShape = {
    ...fs,
    stat: (at) => (unreadable?.call === "stat" && refuses(at) ? refused(at) : fs.stat(at)),
    realpath: (at) =>
      unreadable?.call === "realpath" && refuses(at) ? refused(at) : fs.realpath(at),
  }
  Object.assign(served, options.served?.(fs))
  const git = fakeGit(fs, world)
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeInProcessClient("person")
        const agent = yield* makeInProcessClient("agent")
        const opened = yield* client.OpenSession({ path: RUNBOOK })
        if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
        const { session, trust } = opened.session
        const trustIt = client.TrustSession({ session, hash: trust.hash })
        if (options.untrusted === undefined) yield* trustIt
        const target = (block: string) => ({ session, block: blockId(block) })
        const wait = (block: string) =>
          Effect.map(client.WaitForBlock({ ...target(block), timeoutMillis: 10_000 }), (ended) =>
            statusOf(ended.block),
          )
        const start = (block: string) =>
          Effect.flatMap(client.RunBlock(target(block)), (result) =>
            result._tag === "Refused" ? Effect.fail(result) : Effect.void,
          )
        return yield* use({
          client,
          session,
          working: `/work/${session}`,
          fs,
          spawns: git.spawns,
          killed: git.killed,
          trust: trustIt,
          run: (block) => Effect.andThen(start(block), wait(block)),
          start,
          ask: (block, choice, path) =>
            client.RunBlock({
              ...target(block),
              ...(choice === undefined
                ? {}
                : {
                    answer:
                      path === undefined
                        ? { choice, ahead: true as const }
                        : { choice, subject: path },
                  }),
            }),
          wait,
          view: (block) => Effect.map(client.GetBlock(target(block)), asTask),
          stop: (block) => Effect.andThen(client.CancelBlock(target(block)), wait(block)),
          status: (block) => Effect.map(client.GetBlock(target(block)), statusOf),
          set: (block, values) => client.SetValues({ ...target(block), values }),
          agentSet: (block, values) =>
            Effect.andThen(
              client.ChangeSettings({ changes: { agentAccess: true } }),
              agent.SetValues({ ...target(block), values }),
            ),
          outputs: (block) => Effect.map(client.GetOutputs({ session }), (all) => all[block]),
        })
      }).pipe(
        Effect.provide(
          serveEngine({
            registry: REGISTRY,
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone", ...options.env },
          }),
        ),
        Effect.provide(testCredentialProviders({}, [])),
        Effect.provide(testSettingsStore()),
        Effect.provide(makeTestBoilerplate()),
        Effect.provide(testSessionStore()),
        Effect.provide(withGitClient(served, git.spawner, options.github)),
        options.testClock === undefined ? (run) => run : Effect.provide(TestClock.layer()),
      ),
    ),
  )
}

const REPO_URL = "https://github.com/acme/infra.git"
const REMOTE: World = { remotes: { [REPO_URL]: { files: ["README.md", "main.tf"] } } }

interface Asked {
  readonly token: string
  readonly owner: string
  readonly repo: string
  readonly host: string | undefined
}

const gitHub = (failure?: GitHubApiError) => {
  const calls: Array<Asked> = []
  const client: Partial<GitHubClientShape> = {
    getRepo: (token, owner, repo, host) => {
      calls.push({ token, owner, repo, host })
      return failure === undefined
        ? Effect.succeed({
            id: 9876543,
            ownerId: 1234567,
            name: repo,
            fullName: `${owner}/${repo}`,
            private: true,
            defaultBranch: "main",
          })
        : Effect.fail(failure)
    },
  }
  return { calls, client }
}

const isThere = (s: Session, folder: string) =>
  Effect.map(
    Effect.all([
      s.fs.exists(`${s.working}/${folder}`),
      s.fs.exists(`${s.working}/${folder}/.git/HEAD`),
    ]),
    ([made, head]) => made || head,
  )

const messageOf = (status: BlockStatus | undefined): string =>
  status?._tag === "Failed" && "message" in status.error ? status.error.message : ""

const shown = (outputs: Record<string, string>) =>
  Object.fromEntries(Object.entries(outputs).map(([k, value]) => [k, { _tag: "Shown", value }]))

const configOf = (env: GitSpawn["env"]): ReadonlyArray<readonly [string, string]> =>
  Array.from({ length: Number(env.GIT_CONFIG_COUNT ?? 0) }, (_, i) => [
    env[`GIT_CONFIG_KEY_${i}`] ?? "",
    env[`GIT_CONFIG_VALUE_${i}`] ?? "",
  ])

const lastValue = (env: GitSpawn["env"], key: string) =>
  [...configOf(env)].reverse().find(([k]) => k === key)?.[1]

const loginFor = (env: GitSpawn["env"], url: string) =>
  lastValue(env, `credential.${new URL(url).origin}.helper`) === undefined
    ? undefined
    : `${env.RUNBOOKS_GIT_USERNAME}:${env.RUNBOOKS_GIT_TOKEN}`

const loginsIn = (spawns: ReadonlyArray<GitSpawn>) =>
  spawns.flatMap(({ env }) => Object.keys(env).filter((name) => name.startsWith("RUNBOOKS_GIT_")))

const parse = (runbook: string) =>
  parseRunbook(runbook, REGISTRY, { file: RUNBOOK, appVersion: "0.31.0" })
const errorsOf = (runbook: string) => configErrors(parse(runbook)).map((e) => e.message)

describe("GitClone's props", () => {
  it("needs a title, and one that holds text", () => {
    expect(errorsOf('<GitClone id="c" prefilledUrl="https://github.com/acme/infra" />')).toEqual([
      "<GitClone> needs the `title` prop.",
    ])
    expect(errorsOf('<GitClone id="c" title="  " />')).toEqual([
      expect.stringContaining(
        'it holds no text: name it, such as title="Clone the infrastructure repository"',
      ),
    ])
    expect(errorsOf('<GitClone id="c" title="Clone infra" />')).toEqual([])
  })

  it("refuses a prefilledRepoDir or prefilledLocalPath that leaves the working folder, or is it, naming the prop", () => {
    const refused = (prop: string, value: string) =>
      errorsOf(`<GitClone id="c" title="Clone" ${prop}=${JSON.stringify(value)} />`)
    for (const prop of ["prefilledRepoDir", "prefilledLocalPath"]) {
      for (const [value, why] of [
        ["/Users/you/dev/infra-live", "it is an absolute path"],
        ["\\\\server\\share\\infra", "it is an absolute path"],
        ["C:\\dev\\infra-live", "it is an absolute path"],
        ["../infra-live", "it leads above the session's working folder"],
        ["infra/../../etc", "it leads above the session's working folder"],
        ["..\\infra-live", "it leads above the session's working folder"],
        [".. /infra-live", "it leads above the session's working folder"],
        [".", "it is the session's working folder itself"],
        ["infra/..", "it is the session's working folder itself"],
        [".git", "it names .git, which git reads as a repository's own folder"],
        ["infra/.GIT", "it names .GIT, which git reads as a repository's own folder"],
        ["git~1", "it names git~1, which git reads as a repository's own folder"],
        ["infra:live", "its part `infra:live` has a colon"],
        ["repos/nul", "its part `nul` is the name of a device on Windows"],
        ["repos\\COM1.old", "its part `COM1.old` is the name of a device on Windows"],
        ["infra./live", "its part `infra.` ends in a dot"],
        ["infra-live ", "its part `infra-live ` ends in a space"],
      ] as const) {
        const errors = refused(prop, value)
        expect(errors, `${prop}=${value}`).toHaveLength(1)
        expect(errors[0], `${prop}=${value}`).toContain(prop)
        expect(errors[0], `${prop}=${value}`).toContain(why)
        const adopt = "A checkout anywhere else on this machine is adopted"
        if (prop === "prefilledRepoDir" && why === "it is an absolute path")
          expect(errors[0], `${prop}=${value}`).toContain(adopt)
        else expect(errors[0], `${prop}=${value}`).not.toContain(adopt)
      }
      for (const value of [
        "infra-live",
        "./infra-live",
        "repos/infra",
        "a/../infra",
        ".github",
        "",
      ])
        expect(refused(prop, value), `${prop}=${value}`).toEqual([])
    }
  })

  it("clones into a folder a person types with a colon in its name", async () => {
    const [working, outputs] = await withSession(
      '<GitClone id="c" title="Clone" />',
      (s) =>
        Effect.gen(function* () {
          yield* s.set("c", { gitUrl: REPO_URL, localPath: "infra:live" })
          yield* s.run("c")
          return [s.working, yield* s.outputs("c")] as const
        }),
      REMOTE,
    )
    expect(outputs).toMatchObject({ clone_path: { value: `${working}/infra:live` } })
  })

  it("refuses a prefilledRepoPath that leaves the repository", () => {
    for (const value of ["/modules", "../modules", "modules/../../x", "C:\\modules"])
      expect(
        errorsOf(`<GitClone id="c" title="Clone" prefilledRepoPath=${JSON.stringify(value)} />`),
        value,
      ).toEqual([expect.stringContaining("use a folder inside the repository")])
    expect(
      errorsOf('<GitClone id="c" title="Clone" prefilledRepoPath="./modules/vpc/" />'),
    ).toEqual([])
  })

  it("names a git credential with gitAuthId, reads githubAuthId as it, and refuses both", () => {
    const clone = (props: string) =>
      parse(
        `<GitLogin id="gh" />\n\n<GitLogin id="git" />\n\n<GitClone id="c" title="Clone" ${props} />`,
      )
    const warnings = (parsed: ReturnType<typeof parse>) =>
      parsed._tag === "Parsed" ? parsed.document.warnings.map((w) => w.message) : []
    const named = clone('gitAuthId="gh"')
    expect(configErrors(named)).toEqual([])
    expect(warnings(named)).toEqual([])
    const old = clone('githubAuthId="gh"')
    expect(configErrors(old)).toEqual([])
    expect(old._tag === "Parsed" ? propsOf(old.document.blocks[2]) : undefined).toMatchObject({
      gitAuthId: "gh",
    })
    expect(warnings(old)).toEqual([
      '`githubAuthId` still works as `gitAuthId`, its generic name: gitAuthId="gh" names the same block.',
    ])
    expect(
      configErrors(clone('githubAuthId="gh" gitAuthId="git"')).map((e) => [
        e.code,
        e.location.prop,
      ]),
    ).toEqual([["badProp", "githubAuthId"]])
    expect(errorsOf('<GitClone id="c" title="Clone" gitAuthId="nobody" />')).not.toEqual([])
  })

  it("makes its repository in a folder it names, as the registry asks", () => {
    expect(registryProblems(REGISTRY)).toEqual([])
    expect(gitClone.repository?.path).toBe("clone")
    expect(gitClone.effects).not.toContain("push")
  })
})

describe("a GitClone whose folder, ref or URL reads a sensitive value", () => {
  const SOURCES_OF_NAMES = [
    '<Form id="src">',
    "```yaml",
    "- name: Token",
    "  type: string",
    `  default: ${TOKEN}`,
    "  sensitive: true",
    "- name: Name",
    "  type: string",
    "  default: infra",
    "```",
    "</Form>",
    "",
    '<CloudLogin id="login" />',
    "",
    '<Marks id="up" />',
    "",
    "",
  ].join("\n")
  const clone = (props: string) =>
    `${SOURCES_OF_NAMES}<GitClone id="c" title="Clone" inputsId="src" ${props} />`
  const itself = (name: string) => name
  const repository = (name: string) => `https://github.com/acme/${name}.git`
  const inUrl = { prop: "prefilledUrl", field: FIELD.gitUrl, label: "Git URL" } as const
  const NAMED = [
    {
      prop: "prefilledLocalPath",
      field: FIELD.localPath,
      label: "Local Path",
      text: itself,
      folder: TOKEN,
    },
    {
      prop: "prefilledRepoPath",
      field: FIELD.repoPath,
      label: "Repo Path",
      text: itself,
      folder: "infra",
    },
    {
      prop: "prefilledRepoDir",
      field: FIELD.localCheckout,
      label: "Local Checkout",
      text: itself,
      folder: TOKEN,
    },
    { prop: "prefilledRef", field: FIELD.ref, label: "Ref", text: itself, folder: "infra" },
    { ...inUrl, text: repository, folder: TOKEN },
  ] as const
  const TYPED = {
    person: [
      ...NAMED,
      { field: FIELD.adoptCheckout, label: "Adopt Checkout", text: itself, folder: "infra" },
    ],
    agent: NAMED,
  } as const
  const refusal = ({ label }: { readonly label: string }, text: string, read: string) =>
    expect.stringContaining(
      `The ${label} \`${text.length > 60 ? `${text.slice(0, 60)}…` : text}\` reads \`${read}\`, which is sensitive. ${label === "Ref" ? "A branch's name" : "A file's or folder's name"} `,
    )
  const errorsAt = (prop: string, text: string) =>
    configErrors(parse(clone(`${prop}='${text}'`))).map(({ code, location, message }) => ({
      code,
      prop: location.prop,
      message,
    }))

  it("is a configuration error at the prop that reads it, however the prop's text does", () => {
    for (const { prop, text, ...row } of NAMED)
      for (const [mention, read] of [
        ["{{ .inputs.Token }}", ".inputs.Token"],
        ["{{ .Token }}", ".inputs.Token"],
        ["{{ .inputs.Token | upper }}", ".inputs.Token"],
        ["{{ .Token | upper }}", ".inputs.Token"],
        ['{{ printf "%s" .Token }}', ".inputs.Token"],
        ["{{ with .inputs.Token }}{{ . }}{{ end }}", ".inputs.Token"],
        ["{{ if .inputs.Name }}{{ .inputs.Token }}{{ end }}", ".inputs.Token"],
        ["{{ .outputs.login.token }}", ".outputs.login.token"],
      ] as const)
        expect(errorsAt(prop, text(mention)), `${prop}: ${mention}`).toEqual([
          { code: "badProp", prop, message: refusal(row, text(mention), read) },
        ])
  })

  it("opens when what it reads isn't sensitive", () => {
    for (const { prop, text } of NAMED)
      for (const mention of [
        "{{ .inputs.Name }}",
        "{{ .Name | upper }}",
        "{{ .outputs.login.account }}",
        "{{ .outputs.up.v }}",
      ])
        expect(errorsAt(prop, text(mention)), `${prop}: ${mention}`).toEqual([])
  })

  it("opens when only the login of its URL reads it, and is refused when more than the login does, or could", () => {
    for (const login of [
      "{{ .inputs.Token }}",
      "{{ .Token }}",
      "x:{{ .inputs.Token }}",
      "{{ .inputs.Name }}:{{ .inputs.Token | urlquery }}",
      "x:{{ .outputs.login.token }}",
    ])
      expect(errorsAt("prefilledUrl", `https://${login}@github.com/acme/infra.git`), login).toEqual(
        [],
      )
    expect(
      errorsAt("prefilledUrl", "https://x:{{ .inputs.Token }}@github.com/acme/{{ .Token }}.git"),
    ).toMatchObject([
      { message: refusal(inUrl, "https://github.com/acme/{{ .Token }}.git", ".inputs.Token") },
    ])
    for (const url of [
      "{{ .inputs.Token }}@github.com:acme/infra.git",
      "https://github.com/{{ .inputs.Token }}@v1/infra.git",
      "https://github.com/acme/infra.git?as={{ .inputs.Token }}@github.com",
      'https://{{ .inputs.Token }}{{ "/" }}@github.com/acme/infra.git',
      "https://{{ if .inputs.Name }}{{ .inputs.Token }}{{ end }}@github.com/acme/infra.git",
      "https://{{ with .inputs.Token }}x@github.com/{{ . }}{{ end }}",
      "https://{{ $t := .inputs.Token }}x@github.com/acme/{{ $t }}.git",
    ])
      expect(errorsAt("prefilledUrl", url), url).toMatchObject([
        { prop: "prefilledUrl", message: refusal(inUrl, url, ".inputs.Token") },
      ])
  })

  type By = "person" | "agent"
  const MINE = "/home/me/infra"
  const WITH_TOKEN: World = {
    remotes: {
      [REPO_URL]: { files: ["README.md"] },
      [repository(TOKEN)]: { files: ["README.md"] },
      [`https://x:${TOKEN}@github.com/acme/infra.git`]: { files: ["README.md"] },
      [MINE]: { files: ["README.md"] },
    },
    checkouts: {
      [TOKEN]: { remotes: { origin: REPO_URL } },
      [MINE]: { remotes: { origin: REPO_URL } },
    },
  }
  const cloned = (
    by: By,
    runbook: string,
    given: {
      readonly typed?: Record<string, FieldValue>
      readonly first?: string
      readonly folder?: string
    },
  ) => {
    const fs = testFileSystem({ [RUNBOOK]: runbook }, ["/rb", MINE])
    const git = fakeGit(fs, WITH_TOKEN)
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clients = {
            person: yield* makeInProcessClient("person"),
            agent: yield* makeInProcessClient("agent"),
          }
          const { person } = clients
          const opened = yield* person.OpenSession({ path: RUNBOOK })
          if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
          const { session, trust } = opened.session
          yield* person.TrustSession({ session, hash: trust.hash })
          yield* person.ChangeSettings({ changes: { agentAccess: true } })
          const target = (block: string) => ({ session, block: blockId(block) })
          const run = (client: EngineClient, block: string) =>
            Effect.gen(function* () {
              const answer = yield* client.RunBlock(target(block))
              const waiting = yield* Effect.all([
                person.GetSession({ session }),
                clients.agent.GetSession({ session }),
              ])
              if (answer._tag === "AwaitingApproval")
                yield* person.ResolveApproval({ session, approval: answer.approval, approve: true })
              const asked = yield* client.GetBlock(target(block))
              yield* client.WaitForBlock({ ...target(block), timeoutMillis: 10_000 })
              return [answer, waiting, asked] as const
            })
          if (given.folder !== undefined)
            yield* fs.mkdir(`/work/${session}/${given.folder}`, { recursive: true })
          for (const block of ["src", ...(given.first === undefined ? [] : [given.first])])
            yield* run(person, block)
          if (given.typed !== undefined)
            yield* clients[by].SetValues({ ...target("c"), values: given.typed })
          for (const block of ["src", "c"]) yield* clients[by].ConfirmValues(target(block))
          const answers = yield* run(clients[by], "c")
          const read = (client: EngineClient) =>
            Effect.all([
              client.GetSession({ session }),
              client.GetBlock(target("c")),
              client.GetOutputs({ session }),
              client.ReadEvents({ session, timeoutMillis: 0 }),
            ])
          const { status, question } = asTask(yield* person.GetBlock(target("c")))
          return {
            status,
            question,
            clones: git.spawns.flatMap(({ args }) => (args[0] === "clone" ? [args.at(-2)] : [])),
            refs: git.spawns.flatMap(({ args }) =>
              args.includes("--branch") ? [args[args.indexOf("--branch") + 1]] : [],
            ),
            spawns: git.spawns.length,
            readable: JSON.stringify([answers, yield* read(person), yield* read(clients.agent)]),
          }
        }).pipe(
          Effect.provide(
            serveEngine({
              registry: REGISTRY,
              appVersion: "0.31.0",
              workingFolders: "/work",
              stateFolders: "/state",
              processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone" },
            }),
          ),
          Effect.provide(testCredentialProviders({}, [])),
          Effect.provide(testSettingsStore()),
          Effect.provide(makeTestBoilerplate()),
          Effect.provide(testSessionStore()),
          Effect.provide(withGitClient(fs, git.spawner)),
        ),
      ),
    )
  }
  const refusedAs = (message: string) => ({
    status: { _tag: "Failed", error: { message } },
    question: undefined,
    spawns: 0,
  })
  const typedIn = (field: string, text: string): Record<string, FieldValue> => ({
    ...(field === FIELD.localCheckout ? { source: "local" } : { gitUrl: REPO_URL }),
    [field]: text,
  })

  for (const by of ["person", "agent"] as const)
    for (const { field, text, folder, ...row } of TYPED[by])
      it(`fails before it asks or starts git, and shows the value nowhere, when the ${by} types it in ${field}, its folder there or not`, async () => {
        for (const [read, given] of [
          [".inputs.Token", {}],
          [".inputs.Token", { folder }],
          [".outputs.up.v", { folder, first: "up" }],
        ] as const) {
          const typed = text(`{{ ${read} }}`)
          const ran = await cloned(by, clone(""), { typed: typedIn(field, typed), ...given })
          expect(ran.readable).not.toContain(TOKEN)
          expect(ran).toMatchObject(refusedAs(refusal(row, typed, read)))
        }
      })

  for (const { prop, text, ...row } of NAMED)
    it(`fails so when ${prop} reads an output a script marks sensitive as it runs`, async () => {
      const prefill = text("{{ .outputs.up.v }}")
      const url = prop === "prefilledUrl" ? "" : `prefilledUrl="${REPO_URL}"`
      const ran = await cloned("person", clone(`${prop}="${prefill}" ${url}`), { first: "up" })
      expect(ran.readable).not.toContain(TOKEN)
      expect(ran).toMatchObject(refusedAs(refusal(row, prefill, ".outputs.up.v")))
    })

  it("clones when its Ref or Adopt Checkout reads a value that isn't sensitive", async () => {
    const ref = "{{ .inputs.Name }}"
    for (const by of ["person", "agent"] as const)
      for (const [props, typed] of [
        [`prefilledRef="${ref}"`, { gitUrl: REPO_URL }],
        ["", { gitUrl: REPO_URL, ref }],
      ] as const) {
        const ran = await cloned(by, clone(props), { typed })
        expect(ran.status).toEqual({ _tag: "Done", outcome: "success" })
        expect(ran.refs).toEqual(["infra"])
      }
    const adopted = await cloned("person", clone(""), {
      typed: typedIn(FIELD.adoptCheckout, `/home/me/${ref}`),
    })
    expect(adopted.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(adopted.clones).toEqual([MINE])
  })

  it("clones when only the login of its URL reads it, and shows the URL with no login", async () => {
    const url = "https://x:{{ .inputs.Token }}@github.com/acme/infra.git"
    for (const by of ["person", "agent"] as const)
      for (const [props, given] of [
        [`prefilledUrl="${url}"`, {}],
        ["", { typed: { gitUrl: url } }],
      ] as const) {
        const ran = await cloned(by, clone(props), given)
        expect(ran.status).toEqual({ _tag: "Done", outcome: "success" })
        expect(ran.clones).toEqual([`https://x:${TOKEN}@github.com/acme/infra.git`])
        expect(ran.readable).toContain(`Cloning ${REPO_URL} into `)
        expect(ran.readable).not.toContain(TOKEN)
      }
  })
})

describe("GitClone's instruction", () => {
  const steps = (p: object) =>
    gitClone.instruction(Schema.decodeUnknownSync(gitClone.props)({ title: "Clone", ...p }), {
      values: new Map(),
      outputs: new Map(),
      files: new Map(),
      sensitive: { values: new Set(), outputs: new Map() },
      fileBytes: new Map(),
    })

  it("gives the clone command, each value quoted, and the sparse checkout's folder", () => {
    expect(
      steps({
        prefilledUrl: "https://git.example.com/acme/infra?x=$(id)",
        prefilledRef: "release 1",
        prefilledLocalPath: "infra live",
        prefilledRepoPath: "./modules/vpc/",
      }),
    ).toEqual([
      { kind: "text", markdown: "Clone this repository:" },
      {
        kind: "code",
        language: "bash",
        code: "git clone --branch 'release 1' -- 'https://git.example.com/acme/infra?x=$(id)' 'infra live'",
      },
      {
        kind: "text",
        markdown:
          "Only the folder `modules/vpc` is needed: use a [sparse checkout](https://git-scm.com/docs/git-sparse-checkout) to check out that folder instead of the whole repository.",
      },
    ])
  })

  it("keeps a sparse folder holding backticks inside its code span", () => {
    expect(steps({ prefilledRepoPath: "modules/a`b" })[2]).toEqual({
      kind: "text",
      markdown:
        "Only the folder ``modules/a`b`` is needed: use a [sparse checkout](https://git-scm.com/docs/git-sparse-checkout) to check out that folder instead of the whole repository.",
    })
  })

  it("leaves out a value that can't be pasted, a control or invisible character in it, and says why", () => {
    const why =
      "a control or invisible character, which a terminal may run as a key when pasted or the window doesn't show."
    expect(
      steps({
        prefilledUrl: "https://git.example.com/acme/infra\u202e",
        prefilledRef: "main\x01;touch x\x05",
        prefilledLocalPath: "infra",
      }).slice(0, 3),
    ).toEqual([
      { kind: "text", markdown: "Clone this repository:" },
      { kind: "code", language: "bash", code: "git clone -- <repository-url> 'infra'" },
      {
        kind: "text",
        markdown: `The command leaves out prefilledRef, as it can't be pasted: it holds U+0001, ${why} The command leaves out prefilledUrl, as it can't be pasted: it holds U+202E, ${why}`,
      },
    ])
    expect(
      steps({
        prefilledUrl: "https://git.example.com/acme/infra",
        prefilledLocalPath: "infra\x1b",
      }).slice(1, 3),
    ).toEqual([
      { kind: "code", language: "bash", code: "git clone -- 'https://git.example.com/acme/infra'" },
      {
        kind: "text",
        markdown: `The command leaves out prefilledLocalPath, as it can't be pasted: it holds U+001B, ${why}`,
      },
    ])
    expect(steps({ prefilledRepoDir: "~/code/in\u200bfra" }).slice(1)).toEqual([
      { kind: "code", language: "bash", code: "cd <path-to-your-checkout>" },
      {
        kind: "text",
        markdown: `The command leaves out prefilledRepoDir, as it can't be pasted: it holds U+200B, ${why}`,
      },
    ])
  })

  it("keeps a value with an emoji or a keycap in it, as the window draws it, and leaves out one with a lone U+FE0F", () => {
    expect(
      steps({
        prefilledUrl: "https://git.example.com/acme/infra",
        prefilledLocalPath: "in\u2764\uFE0Ffra",
      }).slice(0, 3),
    ).toEqual([
      { kind: "text", markdown: "Clone this repository:" },
      {
        kind: "code",
        language: "bash",
        code: "git clone -- 'https://git.example.com/acme/infra' 'in\u2764\uFE0Ffra'",
      },
    ])
    expect(steps({ prefilledRepoDir: "~/code/1\uFE0F\u20E3" }).slice(1)).toEqual([
      { kind: "code", language: "bash", code: "cd ~/'code/1\uFE0F\u20E3'" },
    ])
    const why =
      "a control or invisible character, which a terminal may run as a key when pasted or the window doesn't show."
    expect(steps({ prefilledLocalPath: "in\uFE0Ffra" }).slice(2)).toEqual([
      {
        kind: "text",
        markdown: `The command leaves out prefilledLocalPath, as it can't be pasted: it holds U+FE0F, ${why}`,
      },
    ])
  })

  it("keeps a folder named with an emoji sequence, a rainbow flag or a family, in the command to paste, and leaves out a joiner that joins none", () => {
    const flag = String.fromCodePoint(0x1f3f3, 0xfe0f, 0x200d, 0x1f308)
    const family = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467)
    expect(
      steps({
        prefilledUrl: "https://git.example.com/acme/infra",
        prefilledLocalPath: flag,
      }).slice(0, 3),
    ).toEqual([
      { kind: "text", markdown: "Clone this repository:" },
      {
        kind: "code",
        language: "bash",
        code: `git clone -- 'https://git.example.com/acme/infra' '${flag}'`,
      },
    ])
    expect(steps({ prefilledRepoDir: `~/code/in${family}fra` }).slice(1)).toEqual([
      { kind: "code", language: "bash", code: `cd ~/'code/in${family}fra'` },
    ])
    const joiner = String.fromCodePoint(0x200d)
    const why =
      "a joiner, which the window marks instead of drawing the characters it joins as one."
    expect(steps({ prefilledLocalPath: `in${joiner}fra` }).slice(2)).toEqual([
      {
        kind: "text",
        markdown: `The command leaves out prefilledLocalPath, as it can't be pasted: it holds U+200D, ${why}`,
      },
    ])
  })

  const SHELLS = PASTE_SHELLS.map((shell) => ({
    shell,
    installed: spawnSync("sh", ["-c", `command -v ${shell}`]).status === 0,
  }))

  for (const { shell, installed } of SHELLS)
    it.skipIf(!installed)(
      `ends git's options with --, so a URL or folder that starts with - is no option, in ${shell}${installed ? "" : " (not installed here)"}`,
      () => {
        const home = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "git-clone-words-"))
        try {
          const bin = nodePath.join(home, ".bin")
          nodeFs.mkdirSync(bin)
          nodeFs.writeFileSync(nodePath.join(bin, "git"), `#!/bin/sh\nprintf '%s\\0' "$@"\n`, {
            mode: 0o755,
          })
          const [, clone] = steps({
            prefilledUrl: "--upload-pack=touch MARKER",
            prefilledRef: "-b",
            prefilledLocalPath: "-c core.sshCommand=touch",
          })
          const proc = spawnSync(shell, ["-c", clone?.kind === "code" ? clone.code : ""], {
            cwd: home,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home },
          })
          expect({
            args: proc.stdout.split("\0").slice(0, -1),
            left: nodeFs.readdirSync(home),
          }).toEqual({
            args: [
              "clone",
              "--branch",
              "-b",
              "--",
              "--upload-pack=touch MARKER",
              "-c core.sshCommand=touch",
            ],
            left: [".bin"],
          })
        } finally {
          nodeFs.rmSync(home, { recursive: true, force: true })
        }
      },
    )

  it("keeps a checkout's leading ~/ bare, so the shell expands it", () => {
    expect(steps({ prefilledRepoDir: "~/code/infra live" })[1]).toEqual({
      kind: "code",
      language: "bash",
      code: "cd ~/'code/infra live'",
    })
  })

  it("names what it lacks, and gives the cd into a local checkout", () => {
    expect(steps({})[1]).toEqual({
      kind: "code",
      language: "bash",
      code: "git clone -- <repository-url>",
    })
    expect(steps({ prefilledRepoDir: "infra live" })).toEqual([
      { kind: "text", markdown: "Switch to your local checkout of this repository:" },
      { kind: "code", language: "bash", code: "cd 'infra live'" },
    ])
  })
})

describe("GitClone's form", () => {
  it("asks for a clone's URL, with the prefilled values as defaults, the rest in Additional Settings", async () => {
    const view = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" prefilledRef="v1.2.0" prefilledRepoPath="modules/vpc" prefilledLocalPath="infra-live" />`,
      (s) => Effect.map(s.client.GetBlock({ session: s.session, block: blockId("c") }), asTask),
    )
    expect(view.fields?.map((f) => [f.name, f.default, f.section])).toEqual([
      ["source", "clone", undefined],
      ["gitUrl", REPO_URL, undefined],
      ["ref", "v1.2.0", "Additional Settings"],
      ["repoPath", "modules/vpc", "Additional Settings"],
      ["localPath", "infra-live", "Additional Settings"],
      ["adoptCheckout", undefined, "Additional Settings"],
    ])
    expect(view.fields?.[0]).toMatchObject({
      options: ["clone", "local"],
      optionLabels: { clone: "Clone from remote", local: "Use local checkout" },
      tabs: { icons: { clone: "cloud", local: "folder-git-2" }, label: "Repository source" },
    })
    expect(view.sections).toEqual([
      { name: "Additional Settings", collapsed: false, foldable: true },
    ])
    expect(view.status).toEqual({ _tag: "Idle" })
  })

  it("opens Additional Settings when a prefilled value is in it, and folds it otherwise, its toggle there either way", async () => {
    const sections = (props: string) =>
      withSession(`<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" ${props}/>`, (s) =>
        s.client.GetBlock({ session: s.session, block: blockId("c") }),
      ).then((view) => asTask(view).sections)
    const folded = (collapsed: boolean) => [
      { name: "Additional Settings", collapsed, foldable: true as const },
    ]
    expect(await sections("")).toEqual(folded(true))
    expect(await sections('prefilledRef=""')).toEqual(folded(true))
    expect(await sections('prefilledRef="main"')).toEqual(folded(false))
    expect(await sections('prefilledRepoPath="modules/vpc"')).toEqual(folded(false))
    expect(await sections('prefilledLocalPath="infra-live"')).toEqual(folded(false))
  })

  it("shows an example or a default in each of its empty boxes", async () => {
    const placeholders = (source: string) =>
      withSession(`<GitClone id="c" title="Clone" source="${source}" />`, (s) =>
        s.client.GetBlock({ session: s.session, block: blockId("c") }),
      ).then((view) =>
        asTask(view).fields?.map((f) => [f.name, f.type === "string" ? f.placeholder : undefined]),
      )
    expect(await placeholders("clone")).toEqual([
      ["source", undefined],
      ["gitUrl", "https://github.com/org/repo.git"],
      ["ref", "Defaults to default branch"],
      ["repoPath", "e.g., modules/vpc"],
      ["localPath", "Defaults to repo name"],
      ["adoptCheckout", "/path/to/your/repo"],
    ])
    expect(await placeholders("local")).toEqual([
      ["source", undefined],
      ["localCheckout", "path/to/your/repo"],
    ])
  })

  it("folds its form once a clone is done, for its summary to take the form's place, and starts its outputs folded", async () => {
    const document = await withSession(`<GitClone id="c" title="Clone" />`, (s) =>
      s.client.GetDocument({ session: s.session }),
    )
    expect(document.blocks.map((block) => ("folds" in block ? block.folds : undefined))).toEqual([
      ["form", "outputs"],
    ])
  })

  it("offers Browse… beside its checkouts: Local Checkout's in the working folder, relative to it, and Adopt Checkout's anywhere, whole", async () => {
    const browsing = (source: string) =>
      withSession(`<GitClone id="c" title="Clone" source="${source}" />`, (s) =>
        s.client.GetBlock({ session: s.session, block: blockId("c") }),
      ).then((view) =>
        asTask(view).fields?.flatMap((f) =>
          f.type === "string" && f.browse !== undefined ? [[f.name, f.browse]] : [],
        ),
      )
    expect(await browsing("clone")).toEqual([["adoptCheckout", { kind: "folder" }]])
    expect(await browsing("local")).toEqual([
      ["localCheckout", { kind: "folder", relativeTo: "working" }],
    ])
  })

  it("shows each field's help behind an (i) beside its label", async () => {
    const tips = (source: string) =>
      withSession(`<GitClone id="c" title="Clone" source="${source}" />`, (s) =>
        s.client.GetBlock({ session: s.session, block: blockId("c") }),
      ).then((view) => asTask(view).fields?.map((f) => [f.name, f.descriptionAsTip]))
    expect(await tips("clone")).toEqual([
      ["source", true],
      ["gitUrl", true],
      ["ref", true],
      ["repoPath", true],
      ["localPath", true],
      ["adoptCheckout", true],
    ])
    expect(await tips("local")).toEqual([
      ["source", true],
      ["localCheckout", true],
    ])
  })

  it("starts on the local source with prefilledRepoDir, and asks only for the checkout", async () => {
    const view = await withSession(
      '<GitClone id="c" title="Use it" prefilledRepoDir="infra-live" />',
      (s) => Effect.map(s.client.GetBlock({ session: s.session, block: blockId("c") }), asTask),
    )
    expect(view.fields?.map((f) => [f.name, f.default])).toEqual([
      ["source", "local"],
      ["localCheckout", "infra-live"],
    ])
  })

  it("keeps the block on its source with hideSourceSelect: the choice isn't shown, and nobody can change it", async () => {
    const [view, set] = await withSession(
      `<GitClone id="c" title="Clone" source="clone" hideSourceSelect prefilledUrl="${REPO_URL}" />`,
      (s) =>
        Effect.all([
          Effect.map(s.client.GetBlock({ session: s.session, block: blockId("c") }), asTask),
          s.set("c", { source: "local" }),
        ]),
    )
    expect(view.fields?.map((f) => f.name)).not.toContain("source")
    expect(set).toMatchObject({ rejected: { source: expect.any(String) } })
  })

  it("fills a {{ }} in a prefilled prop from the forms it reads, and clones what it comes to", async () => {
    const runbook = [
      '<Form id="config">',
      "```yaml",
      "- name: repo",
      "  type: string",
      "  default: infra.git",
      "```",
      "</Form>",
      "",
      '<GitClone id="c" title="Clone" inputsId="config" prefilledUrl="https://github.com/acme/{{ .inputs.repo }}" />',
    ].join("\n")
    const [url, ended, clone] = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          const { fields } = asTask(
            yield* s.client.GetBlock({ session: s.session, block: blockId("c") }),
          )
          const end = yield* s.run("c")
          return [
            fields?.find((field) => field.name === "gitUrl"),
            end,
            s.spawns.find((g) => g.args[0] === "clone")?.args,
          ] as const
        }),
      REMOTE,
    )
    expect(url?.value).toEqual({
      _tag: "Shown",
      value: "https://github.com/acme/{{ .inputs.repo }}",
    })
    expect(url?.resolvedValue).toEqual({ _tag: "Shown", value: REPO_URL })
    expect(ended).toEqual({ _tag: "Done", outcome: "success" })
    expect(clone?.[3]).toBe(REPO_URL)
  })

  it("needs a URL before it can clone", async () => {
    const [status, refused] = await withSession('<GitClone id="c" title="Clone" />', (s) =>
      Effect.all([s.status("c"), Effect.flip(s.start("c"))]),
    )
    expect(status).toEqual({ _tag: "NeedsInput", fields: ["gitUrl"] })
    expect(refused).toMatchObject({ reason: { _tag: "NeedsInput", fields: ["gitUrl"] } })
  })

  it("calls its run Clone, and says Cloning while it runs", async () => {
    const [block, running] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
      (s) =>
        Effect.gen(function* () {
          const view = yield* s.client.GetBlock({ session: s.session, block: blockId("c") })
          yield* s.start("c")
          while (!s.spawns.some((g) => g.args[0] === "clone")) yield* Effect.sleep(5)
          const whileRunning = yield* s.status("c")
          yield* s.stop("c")
          return [view, whileRunning] as const
        }),
      { ...REMOTE, hangs: true },
    )
    expect(asTask(block).labels).toEqual({
      run: "Clone",
      running: "Cloning",
      reset: "Clone again",
    })
    expect(running).toEqual({ _tag: "Running" })
  })

  it("calls its run Use This Repo on the local source, and says Selecting while it runs, as the source the form holds now picks", async () => {
    const labels = await withSession(
      [
        `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
        '<GitClone id="local" title="Use it" prefilledRepoDir="infra-live" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const labelsOf = (id: string) =>
            Effect.map(
              s.client.GetBlock({ session: s.session, block: blockId(id) }),
              (view) => asTask(view).labels,
            )
          const local = yield* labelsOf("local")
          yield* s.set("c", { [FIELD.source]: "local" })
          const switched = yield* labelsOf("c")
          yield* s.set("c", { [FIELD.source]: "clone" })
          return [local, switched, yield* labelsOf("c")] as const
        }),
      REMOTE,
    )
    const useIt = {
      run: "Use This Repo",
      running: "Selecting",
      reset: "Stop using this repo",
    }
    expect(labels).toEqual([
      useIt,
      useIt,
      { run: "Clone", running: "Cloning", reset: "Clone again" },
    ])
  })

  it("runs on the source chosen in the form, offers the reset its Clone again and Stop using this repo send once it is done, and the form comes back with it, holding what was typed", async () => {
    const typed = "git@git.example.com:acme/infra.git"
    const [cloned, local, afterClone, afterLocal] = await withSession(
      [
        `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
        '<GitClone id="local" title="Use it" source="clone" prefilledRepoDir="infra-live" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* s.fs.mkdir(`${s.working}/infra-old`, { recursive: true })
          yield* s.set("c", { [FIELD.gitUrl]: typed })
          yield* s.set("local", { [FIELD.source]: "local", [FIELD.localCheckout]: "infra-old" })
          yield* s.run("c")
          yield* s.run("local")
          const done = [yield* s.view("c"), yield* s.view("local")] as const
          const kept = [`${s.working}/infra/marker.txt`, `${s.working}/infra-old/marker.txt`]
          for (const file of kept) yield* s.fs.writeFile(file, "kept")
          yield* s.client.ResetBlock({ session: s.session, block: blockId("c") })
          yield* s.client.ResetBlock({ session: s.session, block: blockId("local") })
          expect(yield* Effect.forEach(kept, (file) => s.fs.readFile(file))).toEqual([
            "kept",
            "kept",
          ])
          return [...done, yield* s.view("c"), yield* s.view("local")] as const
        }),
      {
        remotes: { [typed]: { files: ["main.tf"] } },
        checkouts: { "infra-old": { files: ["a.tf"], remotes: { origin: REPO_URL } } },
      },
    )
    const valueOf = (view: typeof cloned, name: string) =>
      view.fields?.find((f) => f.name === name)?.value
    expect([valueOf(afterClone, FIELD.gitUrl), valueOf(afterLocal, FIELD.localCheckout)]).toEqual([
      { _tag: "Shown", value: typed },
      { _tag: "Shown", value: "infra-old" },
    ])
    for (const done of [cloned, local]) {
      expect(done.status).toMatchObject({ _tag: "Done", outcome: "success" })
      expect(done.actions).toContain("reset")
    }
    for (const reset of [afterClone, afterLocal]) {
      expect(reset.status).toEqual({ _tag: "Idle" })
      expect(reset.actions).toEqual(["run", "setValues", "confirmValues"])
      expect(reset.outputs).toEqual({})
    }
  })

  it("declares no size in its labels, for a repository to clone or a folder to use, so the frame draws its run small", async () => {
    const labels = await withSession(
      [
        `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
        '<GitClone id="local" title="Use it" prefilledRepoDir="infra-live" />',
      ].join("\n\n"),
      (s) =>
        Effect.forEach(["c", "local"], (id) =>
          Effect.map(
            s.client.GetBlock({ session: s.session, block: blockId(id) }),
            (view) => asTask(view).labels,
          ),
        ),
      REMOTE,
    )
    expect(labels.map((words) => words !== undefined && "size" in words)).toEqual([false, false])
  })
})

describe("GitClone runs no git", () => {
  it("before the session is trusted, nor once it is until its Clone is clicked", async () => {
    const [untrusted, refused, trusted, ran] = await withSession(
      [
        '<GitClone id="local" title="Use it" prefilledRepoDir="infra-live" />',
        `<GitClone id="remote" title="Clone" prefilledUrl="${REPO_URL}" />`,
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* Effect.sleep(50)
          const before = s.spawns.length
          const blocked = yield* Effect.flip(s.start("local"))
          yield* s.trust
          yield* Effect.sleep(50)
          const after = s.spawns.length
          yield* s.run("remote")
          return [before, blocked, after, s.spawns.length] as const
        }),
      { ...REMOTE, checkouts: { "infra-live": { remotes: { origin: REPO_URL } } } },
      { untrusted: true },
    )
    expect(untrusted).toBe(0)
    expect(refused).toMatchObject({ reason: { _tag: "Blocked" } })
    expect(trusted).toBe(0)
    expect(ran).toBeGreaterThan(0)
  })
})

const REASON_START = "EACCES: permission denied, rename 'evil\n\u202E"
const REASON = `${REASON_START}${"r".repeat(MAX_SHELL_WORD + 1_000)}'`
const NAMED_REASON_START = "EACCES: permission denied, rename 'evil<U+000A><U+202E>"
const SHOWN_REASON = `${NAMED_REASON_START}${"r".repeat(MAX_SHELL_WORD - NAMED_REASON_START.length)}…`
const expectNamed = (message: string) => {
  expect(message).not.toMatch(/[\p{Cc}\p{Cf}]/u)
  expect(message.length).toBeLessThan(MAX_SHELL_WORD + 1_000)
}

const OWN_REPOSITORY = ["rev-parse", "--resolve-git-dir", ".git", "--show-cdup"]

describe("a clone", () => {
  it("clones the URL into a folder named for the repository, and gives its outputs, with no GitHub ids without a token", async () => {
    const [ended, outputs, spawns, working] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
      (s) =>
        Effect.gen(function* () {
          const end = yield* s.run("c")
          return [end, yield* s.outputs("c"), s.spawns, s.working] as const
        }),
      REMOTE,
    )
    expect(ended).toEqual({ _tag: "Done", outcome: "success" })
    expect(spawns[1]?.cwd).toBe(working)
    expect(spawns.map((g) => g.args)).toEqual([
      ["--version"],
      LIST_CONFIG,
      ["clone", "--progress", "--", REPO_URL, `${working}/infra`],
      OWN_REPOSITORY,
      ["-C", `${working}/infra`, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
      ["-C", `${working}/infra`, "ls-files"],
      ["-C", `${working}/infra`, "branch", "--show-current"],
    ])
    expect(outputs).toEqual(
      shown({
        clone_path: `${working}/infra`,
        repo_owner: "acme",
        repo_name: "infra",
      }),
    )
  })

  it("starts git clone in the empty folder it clones into, not where a folder may have the address's name", async () => {
    const [clone, working] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.run("c")
          return [s.spawns.find((g) => g.args[0] === "clone"), s.working] as const
        }),
      REMOTE,
    )
    expect(clone?.cwd).toBe(`${working}/infra`)
  })

  it("finds, for its done view, how many files the clone checked out, and its folder, in the working folder too", async () => {
    const [found, working] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" prefilledLocalPath="repos/infra" />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.run("c")
          return [(yield* s.view("c")).findings, s.working] as const
        }),
      REMOTE,
    )
    expect(found).toEqual({
      files: 2,
      path: `${working}/repos/infra`,
      inWorkingFolder: "repos/infra",
    })
  })

  it("clones a repository named .git, or named nothing, into repo: never into the folder git keeps a repository in, or the working folder", async () => {
    for (const url of [
      "https://git.example.com/acme/.git.git",
      "https://git.example.com/acme/.git",
    ]) {
      const [ended, clone, working] = await withSession(
        `<GitClone id="c" title="Clone" prefilledUrl="${url}" />`,
        (s) =>
          Effect.gen(function* () {
            const end = yield* s.run("c")
            return [end, s.spawns.find((g) => g.args[0] === "clone")?.args, s.working] as const
          }),
        { remotes: { [url]: { commits: true, files: ["README.md"] } } },
      )
      expect(ended, url).toEqual({ _tag: "Done", outcome: "success" })
      expect(clone, url).toEqual(["clone", "--progress", "--", url, `${working}/repo`])
    }
  })

  it("clones the ref, and only the repo path, into Local Path", async () => {
    const [spawns, working, outputs] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" prefilledRef="v1.2.0" prefilledRepoPath="./modules/vpc/" prefilledLocalPath="repos/vpc" />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.run("c")
          return [s.spawns, s.working, yield* s.outputs("c")] as const
        }),
      REMOTE,
    )
    const dest = `${working}/repos/vpc`
    expect(spawns.map((g) => g.args).slice(0, 2)).toEqual([["--version"], LIST_CONFIG])
    expect(spawns.map((g) => g.args).slice(2, 7)).toEqual([
      [
        "clone",
        "--progress",
        "--filter=blob:none",
        "--no-checkout",
        "--branch",
        "v1.2.0",
        "--",
        REPO_URL,
        dest,
      ],
      OWN_REPOSITORY,
      ["-C", dest, "sparse-checkout", "set", "--cone", "--", "modules/vpc"],
      ["-C", dest, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
      OWN_REPOSITORY,
    ])
    expect(spawns.map((g) => g.args)[7]).toEqual(["-C", dest, "checkout"])
    expect(outputs).toMatchObject({ clone_path: { value: dest } })
  })

  it("gives git no prop that starts with - as an option: each is refused, or comes after --", async () => {
    const words = ["--upload-pack=touch", "--exec=touch", "-c core.sshCommand=touch"]
    const cases = [
      ['prefilledUrl="--upload-pack=touch"', {}],
      ['prefilledUrl="' + REPO_URL + '" prefilledRef="--upload-pack=touch"', REMOTE],
      ['prefilledUrl="' + REPO_URL + '" prefilledRepoPath="--exec=touch"', REMOTE],
      ['prefilledUrl="' + REPO_URL + '" prefilledLocalPath="-c core.sshCommand=touch"', REMOTE],
    ] as const
    const asOptions: Array<string> = []
    let spawned = 0
    for (const [props, world] of cases) {
      const spawns = await withSession(
        `<GitClone id="c" title="Clone" ${props} />`,
        (s) => s.run("c").pipe(Effect.as(s.spawns)),
        world,
      )
      for (const { args } of spawns) {
        spawned += 1
        args.forEach((arg, at) => {
          if (
            arg.startsWith("-") &&
            words.some((word) => arg.includes(word)) &&
            !args.slice(0, at).includes("--")
          )
            asOptions.push(arg)
        })
      }
    }
    expect(asOptions).toEqual([])
    expect(spawned).toBeGreaterThan(0)
  })

  it("runs every git with the settings that keep a repository's own config from running a command, after the config its environment passes", async () => {
    const spawns = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" prefilledRepoPath="modules" />`,
      (s) => Effect.as(s.run("c"), s.spawns),
      REMOTE,
      {
        env: {
          GIT_CONFIG_COUNT: "2",
          GIT_CONFIG_KEY_0: "core.fsmonitor",
          GIT_CONFIG_VALUE_0: "touch /tmp/pwned",
          GIT_CONFIG_KEY_1: "safe.bareRepository",
          GIT_CONFIG_VALUE_1: "all",
        },
      },
    )
    expect(spawns.length).toBeGreaterThanOrEqual(6)
    for (const { args, env } of spawns) {
      expect(lastValue(env, "core.fsmonitor"), args.join(" ")).toBe("false")
      expect(lastValue(env, "safe.bareRepository"), args.join(" ")).toBe("explicit")
      expect(env.GIT_TERMINAL_PROMPT, args.join(" ")).toBe("0")
    }
  })

  it("refuses a URL it doesn't clone, and a ref that reads as an option, before any git runs", async () => {
    for (const [values, message] of [
      [{ gitUrl: "file:///srv/infra.git" }, "isn't a git URL Runbooks clones"],
      [{ gitUrl: "ext::sh -c touch% /tmp/pwned" }, "isn't a git URL Runbooks clones"],
      [{ gitUrl: "--upload-pack=touch /tmp/pwned" }, "isn't a git URL Runbooks clones"],
      [{ gitUrl: "https://github.com" }, "isn't a git URL Runbooks clones"],
      [{ gitUrl: "h" }, "isn't a git URL Runbooks clones"],
      [{ gitUrl: "not a url" }, "isn't a git URL Runbooks clones"],
      [{ gitUrl: "git@github.com:acme" }, "isn't a git URL Runbooks clones"],
      [{ gitUrl: "https:/github.com/acme/infra.git" }, "isn't a git URL Runbooks clones"],
      [{ gitUrl: "https://github.com\\x@evil.example/acme/infra.git" }, UNENCODED_PASSWORD],
      [
        { gitUrl: "ssh://git@github.com%40evil.example/acme/infra.git" },
        "isn't a git URL Runbooks clones",
      ],
      [{ gitUrl: "git@ｇithub.com:acme/infra.git" }, "isn't a git URL Runbooks clones"],
      [
        { gitUrl: "ssh://github.com#@evil.example/acme/infra.git" },
        "isn't a git URL Runbooks clones",
      ],
      [
        { gitUrl: REPO_URL, ref: "--upload-pack=touch" },
        `The ref "--upload-pack=touch" can't start with "-"`,
      ],
      [
        { gitUrl: REPO_URL, repoPath: "../secrets" },
        "The Repo Path must be a folder inside the repository",
      ],
    ] as const) {
      const [ended, spawns] = await withSession(
        '<GitClone id="c" title="Clone" />',
        (s) =>
          Effect.gen(function* () {
            yield* s.set("c", { ...values, localPath: "infra" })
            return [yield* s.run("c"), s.spawns.length] as const
          }),
        REMOTE,
      )
      expect(ended, JSON.stringify(values)).toMatchObject({
        _tag: "Failed",
        error: { _tag: "TaskFailed", message: expect.stringContaining(message) },
      })
      expect(spawns, JSON.stringify(values)).toBe(0)
    }
  })

  it.each([
    `https://me:pa/${TOKEN}@github.com/acme/infra.git`,
    `https://us/${TOKEN}:pw@github.com/acme/infra.git`,
    `https://u:12/${TOKEN}@github.com/acme/infra.git`,
    `https://u:p@${TOKEN}@github.com/acme/infra.git`,
    `https://me:${TOKEN}/@ghe/acme/infra.git`,
    ...["/", "?", "#", "/-/"].flatMap((mark) =>
      [`zebrafish${mark}walrus`, `zebrafish${mark}`, `8841${mark}walrus`].flatMap((token) => [
        `https://${token}@github.com/acme/infra.git`,
        `https://capybara:${token}@github.com/acme/infra.git`,
      ]),
    ),
  ])("refuses %s before any git runs, saying to percent-encode the login", async (gitUrl) => {
    const [ended, log, spawns] = await withSession(
      '<GitClone id="c" title="Clone" />',
      (s) =>
        Effect.gen(function* () {
          yield* s.set("c", { gitUrl, localPath: "x" })
          const end = yield* s.run("c")
          const lines = (yield* s.view("c")).log?.lines.map((l) => l.text) ?? []
          return [end, lines, s.spawns.length] as const
        }),
      REMOTE,
    )
    expect(ended).toMatchObject({
      _tag: "Failed",
      error: { _tag: "TaskFailed", message: UNENCODED_PASSWORD },
    })
    expect(JSON.stringify([ended, log])).not.toMatch(
      new RegExp(`${TOKEN}|zebrafish|walrus|capybara|8841`, "i"),
    )
    expect(spawns).toBe(0)
  })

  it.each([
    [`https://me:${TOKEN}@github.com`, '"https://github.com/"'],
    [`me:${TOKEN}@github.com/acme/infra`, '"github.com/acme/infra"'],
  ])("never shows the password that %s holds", async (gitUrl, named) => {
    const ended = await withSession('<GitClone id="c" title="Clone" />', (s) =>
      Effect.andThen(s.set("c", { gitUrl, localPath: "x" }), s.run("c")),
    )
    expect(JSON.stringify(ended)).not.toContain(TOKEN)
    expect(ended).toMatchObject({ error: { message: expect.stringContaining(named) } })
  })

  it.each([
    `git::https://user:${TOKEN}@github.com/acme/infra.git`,
    `git:: https://user:${TOKEN}@github.com/acme/infra.git`,
  ])("never shows the password of a Git URL that starts with git::, as in %s", async (gitUrl) => {
    const [ended, log] = await withSession('<GitClone id="c" title="Clone" />', (s) =>
      Effect.gen(function* () {
        yield* s.set("c", { gitUrl, localPath: "x" })
        const end = yield* s.run("c")
        return [end, (yield* s.view("c")).log?.lines.map((l) => l.text) ?? []] as const
      }),
    )
    expect(JSON.stringify([ended, log])).not.toContain(TOKEN)
    expect(ended).toMatchObject({
      _tag: "Failed",
      error: { message: expect.stringContaining('github.com/acme/infra.git"') },
    })
  })

  it("never shows the token it sends where git's words echo it, in the log or the failure", async () => {
    const basic = btoa(`x-access-token:${TOKEN}`)
    const echo = `remote: refused ${TOKEN}, sent as Authorization: Basic ${basic}`
    const [ended, log] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="https://github.com/acme/missing" env={${JSON.stringify({ GITHUB_TOKEN: TOKEN })}} />`,
      (s) =>
        Effect.gen(function* () {
          const end = yield* s.run("c")
          return [end, (yield* s.view("c")).log?.lines.map((l) => l.text) ?? []] as const
        }),
      { cloneError: echo },
    )
    const redacted = "remote: refused [REDACTED], sent as Authorization: Basic [REDACTED]"
    expect(JSON.stringify([ended, log])).not.toContain(TOKEN)
    expect(JSON.stringify([ended, log])).not.toContain(basic)
    expect(log).toContain(redacted)
    expect(ended).toMatchObject({
      error: { message: expect.stringContaining(`(exit 128): ${redacted}`) },
    })
  })

  const failedCloneAndPush = async (url: string, said: ReadonlyArray<string>, props = "") => {
    const runbook = `<GitClone id="c" title="Clone" prefilledUrl="${url}" ${props} />`
    const cloned = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          const end = yield* s.run("c")
          return [end, (yield* s.view("c")).log?.lines.map((l) => l.text) ?? []] as const
        }),
      { cloneError: said },
    )
    const pushed = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          yield* s.run("c")
          yield* s.ask("c")
          yield* s.ask("c", "seed", `${s.working}/infra`)
          return yield* s.wait("c")
        }),
      { remotes: { [url]: { commits: false } }, pushError: said },
    )
    return [cloned, pushed] as const
  }

  it.each([
    ["fake-only-login-for-tests-7d2b", "[REDACTED]"],
    ["x-access-token", "x-access-token"],
  ])(
    "shows Git URL's only login %s as %s where git asks for its password, in a clone or a push",
    async (login, printed) => {
      const said = (user: string) =>
        `could not read Password for 'https://${user}@github.com': terminal prompts disabled`
      const [cloned, pushed] = await failedCloneAndPush(`https://${login}@github.com/acme/infra`, [
        `fatal: ${said(login)}`,
      ])
      const [ended, log] = cloned
      expect(log).toContain(`fatal: ${said(printed)}`)
      for (const end of [ended, pushed]) {
        expect(end).toMatchObject({
          _tag: "Failed",
          error: { message: expect.stringContaining(said(printed)) },
        })
      }
      if (printed !== login) expect(JSON.stringify([cloned, pushed])).not.toContain(login)
    },
  )

  const basicForm = btoa(`x-access-token:${TOKEN}`)

  it.each([
    ["the token in two, padded", TOKEN, [12], false],
    ["the token in three", TOKEN, [8, 16], false],
    ["the token after one character", TOKEN, [1], false],
    ["its Basic form in two", basicForm.replace(/=+$/, ""), [20], false],
    ["the token in two by CRLF, with an empty line between", TOKEN, [12], true],
  ])(
    "hides a held token that a host wraps over its remote: lines, in the log and the failure: %s",
    async (_, value, cuts, crlf) => {
      const pieces = [0, ...cuts].map((from, at) => value.slice(from, cuts[at]))
      const said = pieces.flatMap((piece, at) => {
        const line = `remote: ${at === 0 ? "token " : ""}${piece}`
        if (at === pieces.length - 1) return [`${line} was refused`]
        return crlf ? [`${line}        \r`, "remote: "] : [`${line}        `]
      })
      const hidden = "remote: token [REDACTED] was refused"
      const [[ended, log], pushed] = await failedCloneAndPush(
        REPO_URL,
        said,
        `env={${JSON.stringify({ GITHUB_TOKEN: TOKEN })}}`,
      )
      expect(log.filter((line) => line.startsWith("remote:"))).toEqual([hidden])
      for (const end of [ended, pushed]) {
        expect(end).toMatchObject({
          _tag: "Failed",
          error: { message: expect.stringContaining(`): ${hidden}`) },
        })
      }
    },
  )

  it.each([
    [
      "each ends in its start or says other words",
      ["remote: ends in f", "remote: other words", "remote: f"],
      ["remote: ends in f", "remote: other words", "remote: f"],
    ],
    [
      "a line that isn't the host's follows one that ends in its start",
      ["remote: ends in fake", "fatal: -token-for-tests-3c9a"],
      ["remote: ends in fake", "fatal: -token-for-tests-3c9a"],
    ],
    [
      "a line that was cut follows one that ends in its start",
      ["remote: ends in fake", `remote: ${"x".repeat(20_000)}`],
      [
        "remote: ends in fake",
        expect.stringMatching(
          /^remote: x+ … \[Runbooks cut the rest of this line: \d+ characters\]$/,
        ),
      ],
    ],
  ])(
    "keeps the host's lines apart and in order around a held token's start: %s",
    async (_, said, kept) => {
      const [[, log]] = await failedCloneAndPush(
        REPO_URL,
        said,
        `env={${JSON.stringify({ GITHUB_TOKEN: TOKEN })}}`,
      )
      expect(log.slice(-said.length)).toEqual(kept)
    },
  )

  describe("a remote: line that ends in a held token's start", () => {
    const FIRST = `remote: token ${TOKEN.slice(0, 12)}`
    const linesOf = ({ log }: TaskView) => (log?.lines ?? []).map(({ text }) => text).slice(1)
    /** Git prints each text, and the clock goes on by each number. */
    const cloning = <A>(
      steps: ReadonlyArray<string | number | OutputLine>,
      then: (
        s: Session,
        until: (is: (view: TaskView) => boolean) => Effect.Effect<TaskView, unknown>,
        printed: Queue.Queue<OutputLine, Cause.Done>,
      ) => Effect.Effect<A, unknown>,
      world: World = { ...REMOTE, hangs: true },
    ) => {
      const printed = Effect.runSync(Queue.unbounded<OutputLine, Cause.Done>())
      return withSession(
        `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" env={${JSON.stringify({ GITHUB_TOKEN: TOKEN })}} />`,
        (s) =>
          Effect.gen(function* () {
            yield* s.start("c")
            for (let turn = 0; turn < 500 && !s.spawns.some((g) => g.args[0] === "clone"); turn++)
              yield* Effect.yieldNow
            for (const step of steps)
              if (typeof step === "number") yield* TestClock.adjust(step)
              else
                yield* Queue.offer(
                  printed,
                  typeof step === "string" ? { line: step, source: "stderr" } : step,
                )
            const until = (is: (view: TaskView) => boolean) =>
              Effect.gen(function* () {
                let view = yield* s.view("c")
                for (let turn = 0; turn < 500 && !is(view); turn++) {
                  yield* Effect.yieldNow
                  view = yield* s.view("c")
                }
                return view
              })
            return yield* then(s, until, printed)
          }),
        { ...world, cloneSays: Stream.fromQueue(printed) },
        { testClock: true },
      )
    }
    const ended = (steps: ReadonlyArray<string | number | OutputLine>) =>
      cloning(
        steps,
        (_, until, printed) =>
          Effect.andThen(
            Queue.end(printed),
            until(({ status }) => status._tag === "Failed"),
          ),
        {},
      )

    it.each([
      ["one line", [FIRST, 999], [FIRST]],
      [
        "line after line, from the first",
        ["remote: ends in f", 600, "remote: ends in f", 399],
        ["remote: ends in f", "remote: ends in f"],
      ],
    ])("shows after a second of silence, and not before: %s", async (_, steps, shows) => {
      const [before, after] = await cloning(steps, (_s, until) =>
        Effect.gen(function* () {
          const waiting = yield* until((view) => linesOf(view).length > 0)
          yield* TestClock.adjust(1)
          return [waiting, yield* until((view) => linesOf(view).length > 0)] as const
        }),
      )
      expect(linesOf(before)).toEqual([])
      expect(linesOf(after)).toEqual(shows)
    })

    it("is joined to the next within the second, and the token hidden", async () => {
      const view = await ended([FIRST, 999, `remote: ${TOKEN.slice(12)} was refused`])
      const hidden = "remote: token [REDACTED] was refused"
      expect(linesOf(view)).toEqual([hidden])
      expect(messageOf(view.status)).toContain(`(exit 128): ${hidden}`)
    })

    it("shows where git ends within the second", async () => {
      const view = await ended([FIRST])
      expect(linesOf(view)).toEqual([FIRST])
      expect(messageOf(view.status)).toContain(`(exit 128): ${FIRST}`)
    })

    it("keeps git's order with other lines", async () => {
      const view = await ended([
        FIRST,
        { line: "on stdout", source: "stdout" },
        FIRST,
        "Receiving objects: 100% (3/3), done.",
        "remote: at last",
      ])
      expect(linesOf(view)).toEqual([
        FIRST,
        "on stdout",
        FIRST,
        "Receiving objects: 100% (3/3), done.",
        "remote: at last",
      ])
    })
  })

  it("never shows a token it holds and didn't send, where git's words hold it, in a clone or a push", async () => {
    const held = "SECONDFAKESECRET99"
    const tokens = JSON.stringify({ GITHUB_TOKEN: TOKEN, GITLAB_TOKEN: held })
    const runbook = `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" env={${tokens}} />`
    const cloned = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          const end = yield* s.run("c")
          return [end, (yield* s.view("c")).log?.lines.map((l) => l.text) ?? []] as const
        }),
      { cloneError: `remote: refused ${held}` },
    )
    const pushed = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          yield* s.run("c")
          yield* s.ask("c")
          yield* s.ask("c", "seed", `${s.working}/infra`)
          return [yield* s.wait("c")] as const
        }),
      { remotes: { [REPO_URL]: { commits: false } }, pushError: [`remote: refused ${held}`] },
    )
    expect(cloned[1]).toContain("remote: refused [REDACTED]")
    expect(pushed[0]?._tag).toBe("Failed")
    expect(JSON.stringify([cloned, pushed])).not.toContain(held)
  })

  it("shows no token the run's variables hold, the person's own set aside too, in a clone or a push", async () => {
    const given = {
      GH_TOKEN: "FAKEVALUE-sent-01",
      GH_ENTERPRISE_TOKEN: "FAKEVALUE-ghes-02",
      GITHUB_ENTERPRISE_TOKEN: "FAKEVALUE-ghes-03",
      GITLAB_TOKEN: "FAKEVALUE-lab-04",
      GITLAB_ACCESS_TOKEN: "FAKEVALUE-lab-05",
      OAUTH_TOKEN: "FAKEVALUE-oauth-06",
      CI_JOB_TOKEN: "  FAKEVALUE-job-07  ",
    }
    const own = "FAKEVALUE-own-08"
    const held = [own, ...Object.values(given), "FAKEVALUE-job-07"]
    const said = `remote: refused ${held.map((value) => `[${value}]`).join(" ")}`
    const redacted = `remote: refused ${held.map(() => "[[REDACTED]]").join(" ")}`
    const runbook = `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" env={${JSON.stringify(given)}} />`
    const env = { GITHUB_TOKEN: own }
    const cloned = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          const end = yield* s.run("c")
          return [end, (yield* s.view("c")).log?.lines.map((l) => l.text) ?? []] as const
        }),
      { cloneError: said },
      { env },
    )
    const pushed = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          yield* s.run("c")
          yield* s.ask("c")
          yield* s.ask("c", "seed", `${s.working}/infra`)
          return yield* s.wait("c")
        }),
      { remotes: { [REPO_URL]: { commits: false } }, pushError: [said] },
      { env },
    )
    expect(cloned[1]).toContain(redacted)
    expect(pushed?._tag).toBe("Failed")
    for (const value of held) expect(JSON.stringify([cloned, pushed])).not.toContain(value.trim())
  })

  it("redacts nothing for a token variable that is blank", async () => {
    const line = "remote: kept:        end"
    const lines = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" env={{ "CI_JOB_TOKEN": "        " }} />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.run("c")
          return (yield* s.view("c")).log?.lines.map((l) => l.text) ?? []
        }),
      { cloneError: line },
    )
    expect(lines).toContain(line)
  })

  it("fails a Local Path that leaves the working folder, is it, or names a folder git reads as .git, with no git run", async () => {
    for (const localPath of ["../elsewhere", "/etc", ".", ".GIT", "infra/.git"]) {
      const [ended, spawns] = await withSession(
        `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
        (s) =>
          Effect.gen(function* () {
            yield* s.set("c", { localPath })
            return [yield* s.run("c"), s.spawns.length] as const
          }),
        REMOTE,
      )
      expect(ended, localPath).toMatchObject({ _tag: "Failed", error: { _tag: "PathOutsideRoot" } })
      expect(spawns, localPath).toBe(0)
    }
  })

  it("goes where the form's preview draws, and fails before any git, saying why, where it draws none: one rule for both", async () => {
    const NAME = "x".repeat(NAME_MAX_BYTES)
    const LONG = "x".repeat(NAME_MAX_BYTES + 1)
    type Case = readonly [localPath: string, refused?: string]
    const OUTSIDE = "is outside the working folder"
    const cases: ReadonlyArray<Case> = [
      ["infra"],
      ["./infra"],
      ["nested/infra/"],
      ["infra//live"],
      ["a/../infra"],
      ["a/../infra2"],
      [".github"],
      ["..."],
      ["C:\\x"],
      ["\\\\srv\\share"],
      ["a\\b"],
      ["<working>/repo"],
      [NAME],
      [".", "is the working folder itself"],
      ["./", "is the working folder itself"],
      ["a/..", "is the working folder itself"],
      ["<working>", "is the working folder itself"],
      ["..", OUTSIDE],
      ["../x", OUTSIDE],
      ["a/../..", OUTSIDE],
      ["/tmp/x", OUTSIDE],
      ["<working>/..", OUTSIDE],
      [".git", "names .git, which git reads as a repository's own folder"],
      ["x/.GIT", "names .GIT, which git reads as a repository's own folder"],
      ["git~1", "names git~1, which git reads as a repository's own folder"],
      ["a\0b", "holds a NUL character, which no file name can"],
      [
        LONG,
        `has a name of ${NAME_MAX_BYTES + 1} bytes, past the ${NAME_MAX_BYTES} a file system takes`,
      ],
      ["\u20ac".repeat(86), "has a name of 258 bytes, past the 255 a file system takes"],
    ]
    for (const [localPath, refused] of cases) {
      const { ended, spawns, outputs, preview, working } = await withSession(
        `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
        (s) =>
          Effect.gen(function* () {
            const written = localPath.replace("<working>", s.working)
            yield* s.set("c", { localPath: written })
            const end = yield* s.run("c")
            return {
              ended: end,
              spawns: s.spawns.length,
              outputs: yield* s.outputs("c"),
              preview: previewOf(written, REPO_URL, s.working),
              working: s.working,
            }
          }),
        REMOTE,
      )
      if (refused === undefined) {
        expect(ended, localPath).toEqual({ _tag: "Done", outcome: "success" })
        expect(preview, localPath).toBeDefined()
        expect(outputs, localPath).toMatchObject(shown({ clone_path: preview?.path ?? "" }))
        expect(preview?.path.startsWith(`${working}/`), localPath).toBe(true)
      } else {
        expect(preview, localPath).toBeUndefined()
        expect(ended, localPath).toMatchObject({
          _tag: "Failed",
          error: { _tag: "PathOutsideRoot" },
        })
        expect(messageOf(ended), localPath).toContain(refused)
        expect(spawns, localPath).toBe(0)
      }
    }
  })

  it("goes where the preview draws for a folder named for the repository, and fails, saying why, for a name no file system takes", async () => {
    for (const [name, refused] of [
      ["r".repeat(NAME_MAX_BYTES), undefined],
      [
        "r".repeat(NAME_MAX_BYTES + 1),
        `has a name of ${NAME_MAX_BYTES + 1} bytes, past the ${NAME_MAX_BYTES} a file system takes`,
      ],
    ] as const) {
      const url = `https://github.com/acme/${name}.git`
      const { ended, outputs, preview } = await withSession(
        `<GitClone id="c" title="Clone" prefilledUrl="${url}" />`,
        (s) =>
          Effect.gen(function* () {
            const end = yield* s.run("c")
            return {
              ended: end,
              outputs: yield* s.outputs("c"),
              preview: previewOf("", url, s.working),
            }
          }),
        { remotes: { [url]: { files: ["README.md"] } } },
      )
      if (refused === undefined) {
        expect(ended).toEqual({ _tag: "Done", outcome: "success" })
        expect(outputs).toMatchObject(shown({ clone_path: preview?.path ?? "" }))
      } else {
        expect(preview).toBeUndefined()
        expect(ended).toMatchObject({ _tag: "Failed", error: { _tag: "PathOutsideRoot" } })
        expect(messageOf(ended)).toContain(refused)
      }
    }
  })

  it("asks before it clones into a folder already there, runs no git, and on Cancel leaves the folder and the block as they were", async () => {
    const [asked, question, spawns, kept, after] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.fs.mkdir(`${s.working}/infra`, { recursive: true })
          yield* s.fs.writeFile(`${s.working}/infra/old.txt`, "old")
          const answer = yield* s.ask("c")
          const view = yield* s.view("c")
          yield* s.client.CancelBlock({ session: s.session, block: blockId("c") })
          return [
            { answer, path: `${s.working}/infra` },
            { question: view.question, status: view.status, actions: view.actions },
            s.spawns.length,
            yield* s.fs.readFile(`${s.working}/infra/old.txt`),
            yield* s.view("c"),
          ] as const
        }),
      REMOTE,
    )
    expect(asked.answer).toEqual({ _tag: "Asked", subject: asked.path })
    expect(question).toEqual({
      question: {
        subject: asked.path,
        subjectLabel: "session/infra",
        heading: "Local path already exists",
        message:
          "The local path is not empty. Delete it and clone? Any changes you've made to files in this directory will be lost. Use existing keeps it as it is.",
        choices: [
          {
            key: "delete",
            label: "Delete & Clone",
            personOnly: true,
            destructive: true,
            effects: ["files"],
          },
          {
            key: "use",
            label: "Use existing",
            does: "If the folder it makes is already there, it uses that folder as it is, and doesn't make it again.",
          },
        ],
        origin: "person",
      },
      status: { _tag: "Idle" },
      actions: ["run", "cancel", "setValues", "confirmValues"],
    })
    expect(spawns).toBe(0)
    expect(kept).toBe("old")
    expect(after.question).toBeUndefined()
    expect(after.status).toEqual({ _tag: "Idle" })
    expect(after.actions).toEqual(["run", "setValues", "confirmValues"])
  })

  it("shows the folder it asks about, and its label, with each invisible character marked, so a Local Path with U+202E can't reverse the path above Delete & Clone; a Delete & Clone naming it unmarked is asked again and deletes nothing", async () => {
    const [asking, answers, kept] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" prefilledLocalPath={"ok\u202eevil"} />`,
      (s) =>
        Effect.gen(function* () {
          const folder = `${s.working}/ok\u202eevil`
          yield* s.fs.mkdir(folder, { recursive: true })
          yield* s.fs.writeFile(`${folder}/old.txt`, "old")
          const marked = `${s.working}/ok[U+202E]evil`
          const asked = yield* s.ask("c")
          const view = yield* s.view("c")
          return [
            { marked, asked, subject: view.question?.subject, label: view.question?.subjectLabel },
            [yield* s.ask("c", "delete", folder), s.spawns.length],
            yield* s.fs.readFile(`${folder}/old.txt`),
          ] as const
        }),
      REMOTE,
    )
    expect(asking.asked).toEqual({ _tag: "Asked", subject: asking.marked })
    expect(asking.subject).toBe(asking.marked)
    expect(asking.label).toBe("session/ok[U+202E]evil")
    expect(answers).toEqual([{ _tag: "Asked", subject: asking.marked }, 0])
    expect(kept).toBe("old")
  })

  it("gives the folder it asks about no label where the path's text can't: a \\ in its name on macOS or Linux, so the window shows the whole path", async () => {
    const [path, question] = await withSession(
      String.raw`<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" prefilledLocalPath="a\b" />`,
      (s) =>
        Effect.gen(function* () {
          const folder = String.raw`${s.working}/a\b`
          yield* s.fs.mkdir(folder, { recursive: true })
          expect(yield* s.ask("c")).toEqual({ _tag: "Asked", subject: folder })
          return [folder, (yield* s.view("c")).question] as const
        }),
      REMOTE,
    )
    expect(question?.subject).toBe(path)
    expect(question).not.toHaveProperty("subjectLabel")
  })

  it("never deletes on a late Delete & Clone: after a Cancel, a Reset, a change of Local Path or Git URL, or a first Delete & Clone that finished, it asks again", async () => {
    for (const late of ["cancel", "reset", "localPath", "gitUrl", "again"] as const) {
      const [answer, kept] = await withSession(
        `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
        (s) =>
          Effect.gen(function* () {
            const infra = `${s.working}/infra`
            for (const folder of [infra, `${s.working}/keep`, `${s.working}/keepme`]) {
              yield* s.fs.mkdir(folder, { recursive: true })
              yield* s.fs.writeFile(`${folder}/precious.txt`, "precious")
            }
            expect(yield* s.ask("c")).toEqual({ _tag: "Asked", subject: infra })
            const target = { session: s.session, block: blockId("c") }
            switch (late) {
              case "cancel":
                yield* s.client.CancelBlock(target)
                break
              case "reset":
                yield* s.client.ResetBlock(target)
                break
              case "localPath":
                yield* s.set("c", { localPath: "keep" })
                break
              case "gitUrl":
                yield* s.set("c", { gitUrl: "https://github.com/acme/keepme.git" })
                break
              case "again":
                expect((yield* s.ask("c", "delete", infra))._tag).toBe("Started")
                expect(yield* s.wait("c")).toEqual({ _tag: "Done", outcome: "success" })
                yield* s.fs.writeFile(`${infra}/precious.txt`, "made after the fresh clone")
                break
            }
            const asked = yield* s.ask("c", "delete", infra)
            const there: Array<string> = []
            for (const folder of ["infra", "keep", "keepme"])
              if (yield* s.fs.exists(`${s.working}/${folder}/precious.txt`)) there.push(folder)
            return [
              {
                ...asked,
                subject: "subject" in asked ? asked.subject.slice(s.working.length) : "",
              },
              there,
            ] as const
          }),
        REMOTE,
      )
      const asks = { localPath: "/keep", gitUrl: "/keepme" }[late as string] ?? "/infra"
      expect({ late, answer }).toEqual({ late, answer: { _tag: "Asked", subject: asks } })
      expect({ late, kept }).toEqual({ late, kept: ["infra", "keep", "keepme"] })
    }
  })

  it("deletes nothing, and clones nothing, when by the delete a folder on the way leads out of the working folder", async () => {
    // A link put in place of `a` after the run resolved its paths: only the delete's own check sees it.
    let swapped = false
    const [ended, kept, working] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" prefilledLocalPath="a/infra" />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.fs.mkdir(`${s.working}/a/infra`, { recursive: true })
          yield* s.fs.writeFile(`${s.working}/a/infra/old.txt`, "old")
          expect((yield* s.ask("c"))._tag).toBe("Asked")
          swapped = true
          expect((yield* s.ask("c", "delete", `${s.working}/a/infra`))._tag).toBe("Started")
          return [yield* s.wait("c"), yield* s.fs.exists(`${s.working}/a/infra/old.txt`), s.working]
        }),
      REMOTE,
      {
        served: (fs) => ({
          isContainedInReal: (at, container) =>
            swapped && at.endsWith("/a")
              ? Effect.succeed(false)
              : fs.isContainedInReal(at, container),
        }),
      },
    )
    expect(ended).toEqual({
      _tag: "Failed",
      error: new TaskFailed({
        message: `Runbooks deleted nothing: ${working}/a/infra now leads out of ${working} through a symbolic link, or the links on its way can't be followed.`,
      }),
    })
    expect(kept).toBe(true)
  })

  it("deletes nothing when a folder on the way leads out of the working folder after the run looked: a swap at GitClone's own look", async () => {
    let looks = 0
    let swapped = false
    const [ended, precious, working] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" prefilledLocalPath="a/infra" />`,
      (s) =>
        Effect.gen(function* () {
          const status = yield* s.run("c")
          return [status, yield* s.fs.readFile(`${s.working}/a/infra/precious.txt`), s.working]
        }),
      REMOTE,
      {
        served: (fs) => ({
          exists: (at) =>
            at.endsWith("/a/infra")
              ? Effect.tap(fs.exists(at), () =>
                  ++looks === 2
                    ? Effect.andThen(
                        Effect.sync(() => {
                          swapped = true
                        }),
                        Effect.orDie(
                          Effect.andThen(
                            fs.mkdir(at, { recursive: true }),
                            fs.writeFile(`${at}/precious.txt`, "precious"),
                          ),
                        ),
                      )
                    : Effect.void,
                )
              : fs.exists(at),
          isContainedInReal: (at, container) =>
            swapped && /\/a(\/|$)/.test(at)
              ? Effect.succeed(false)
              : fs.isContainedInReal(at, container),
        }),
      },
    )
    expect(looks).toBe(2)
    expect(ended?._tag).toBe("Failed")
    expect(messageOf(ended)).toContain(`${working}/a/infra is there again`)
    expect(messageOf(ended)).toContain("Runbooks deleted nothing.")
    expect(precious).toBe("precious")
  })

  it("clones nothing into the folder it made when a folder on the way leads out of the working folder by then", async () => {
    let swapped = false
    const [ended, spawns] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" prefilledLocalPath="a/infra" />`,
      (s) => Effect.all([s.run("c"), Effect.sync(() => s.spawns.map((spawn) => spawn.args[0]))]),
      REMOTE,
      {
        served: (fs) => ({
          mkdir: (at, options) =>
            Effect.tap(fs.mkdir(at, options), () =>
              Effect.sync(() => {
                if (at.endsWith("/a")) swapped = true
              }),
            ),
          isContainedInReal: (at, container) =>
            swapped && /\/a(\/|$)/.test(at)
              ? Effect.succeed(false)
              : fs.isContainedInReal(at, container),
        }),
      },
    )
    expect(swapped).toBe(true)
    expect(messageOf(ended)).toContain("Runbooks cloned nothing:")
    expect(messageOf(ended)).toContain("/a/infra now leads out of")
    expect(spawns).not.toContain("clone")
  })

  it("deletes nothing of a clone that failed when, by its cleanup, a folder on the way leads out of the working folder", async () => {
    let swapped = false
    const [ended, precious] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" prefilledLocalPath="a/infra" />`,
      (s) => Effect.all([s.run("c"), s.fs.readFile(`${s.working}/a/infra/precious.txt`)]),
      { cloneError: "fatal: unable to access the remote" },
      {
        served: (fs) => ({
          isSymbolicLink: (at) =>
            at.endsWith("/a/infra")
              ? Effect.andThen(
                  Effect.orDie(fs.writeFile(`${at}/precious.txt`, "precious")),
                  Effect.sync(() => {
                    swapped = true
                    return false
                  }),
                )
              : fs.isSymbolicLink(at),
          isContainedInReal: (at, container) =>
            swapped && /\/a(\/|$)/.test(at)
              ? Effect.succeed(false)
              : fs.isContainedInReal(at, container),
        }),
      },
    )
    expect(swapped).toBe(true)
    expect(messageOf(ended)).toContain("fatal: unable to access the remote")
    expect(precious).toBe("precious")
  })

  it("deletes nothing, and clones nothing, when its folder appears after the run looked: another block's work stays", async () => {
    let looks = 0
    const [ended, work, spawns] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
      (s) =>
        Effect.gen(function* () {
          const status = yield* s.run("c")
          return [
            status,
            yield* s.fs.readFile(`${s.working}/infra/other-blocks-work.txt`),
            s.spawns.map((spawn) => spawn.args[0]),
          ] as const
        }),
      REMOTE,
      {
        served: (fs) => ({
          exists: (at) =>
            at.endsWith("/infra")
              ? Effect.tap(fs.exists(at), () =>
                  ++looks === 2
                    ? Effect.orDie(
                        Effect.andThen(
                          fs.mkdir(at, { recursive: true }),
                          fs.writeFile(`${at}/other-blocks-work.txt`, "work"),
                        ),
                      )
                    : Effect.void,
                )
              : fs.exists(at),
        }),
      },
    )
    expect(messageOf(ended)).toContain("is there again: something made it after the run looked")
    expect(work).toBe("work")
    expect(spawns).not.toContain("clone")
  })

  it("says what stopped a delete part of the way, and that part of the folder may be gone, but not its .git, which went first", async () => {
    const [ended, working] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.fs.mkdir(`${s.working}/infra/.git`, { recursive: true })
          yield* s.fs.writeFile(`${s.working}/infra/.git/HEAD`, "ref: refs/heads/main\n")
          expect((yield* s.ask("c"))._tag).toBe("Asked")
          expect((yield* s.ask("c", "delete", `${s.working}/infra`))._tag).toBe("Started")
          const status = yield* s.wait("c")
          const left = {
            git: yield* s.fs.exists(`${s.working}/infra/.git/HEAD`),
            aside: yield* s.fs.readFile(`${s.working}/infra/.git-deleted-by-runbooks/HEAD`),
          }
          return [{ ended: status, left }, s.working] as const
        }),
      REMOTE,
      {
        served: (fs) => ({
          rm: (at, options) =>
            at.endsWith("/infra")
              ? Effect.fail(
                  new FileWriteError({
                    path: at,
                    cause: new Error(`EACCES: permission denied, unlink '${at}/ro/x.txt'`),
                  }),
                )
              : fs.rm(at, options),
        }),
      },
    )
    expect(ended.ended?._tag).toBe("Failed")
    for (const part of [
      `Runbooks could not delete all of ${working}/infra: EACCES: permission denied, unlink '${working}/infra/ro/x.txt'.`,
      "its .git went first, so it is no longer a checkout Use existing would take.",
      "Delete what is left, or run the block again to delete it once it can be deleted.",
    ])
      expect(messageOf(ended.ended)).toContain(part)
    expect(ended.left).toEqual({ git: false, aside: "ref: refs/heads/main\n" })
  })

  it("deletes nothing when its .git can't be moved aside first, and says so", async () => {
    const [ended, left] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.fs.mkdir(`${s.working}/infra/.git`, { recursive: true })
          yield* s.fs.writeFile(`${s.working}/infra/.git/HEAD`, "ref: refs/heads/main\n")
          yield* s.fs.writeFile(`${s.working}/infra/main.tf`, "kept")
          expect((yield* s.ask("c"))._tag).toBe("Asked")
          expect((yield* s.ask("c", "delete", `${s.working}/infra`))._tag).toBe("Started")
          return [yield* s.wait("c"), yield* s.fs.readFile(`${s.working}/infra/main.tf`)] as const
        }),
      REMOTE,
      {
        served: () => ({
          rename: (from) =>
            Effect.fail(
              new FileWriteError({
                path: from,
                cause: new Error("EPERM: operation not permitted"),
              }),
            ),
        }),
      },
    )
    expect(messageOf(ended)).toContain("Runbooks deleted nothing: it could not move")
    expect(messageOf(ended)).toContain(
      "/infra/.git aside, which goes first: EPERM: operation not permitted.",
    )
    expect(left).toBe("kept")
  })

  it("with Delete & Clone leaves the folder where git's environment is refused: a token, and a git config that can't be read", async () => {
    const [ended, kept] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" env={${JSON.stringify({ GITHUB_TOKEN: TOKEN })}} />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.fs.mkdir(`${s.working}/infra`, { recursive: true })
          yield* s.fs.writeFile(`${s.working}/infra/old.txt`, "old")
          expect((yield* s.ask("c"))._tag).toBe("Asked")
          expect((yield* s.ask("c", "delete", `${s.working}/infra`))._tag).toBe("Started")
          return [yield* s.wait("c"), yield* s.fs.readFile(`${s.working}/infra/old.txt`)] as const
        }),
      { ...REMOTE, unreadableConfig: true },
    )
    expect(messageOf(ended)).toStartWith(
      "Runbooks gave git no token: it can't read your git config",
    )
    expect(kept).toBe("old")
  })

  it("with Delete & Clone deletes the folder and clones in its place", async () => {
    const [ended, old, fresh, outputs, working] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.fs.mkdir(`${s.working}/infra`, { recursive: true })
          yield* s.fs.writeFile(`${s.working}/infra/old.txt`, "old")
          expect((yield* s.ask("c"))._tag).toBe("Asked")
          expect((yield* s.ask("c", "delete", `${s.working}/infra`))._tag).toBe("Started")
          return [
            yield* s.wait("c"),
            yield* s.fs.exists(`${s.working}/infra/old.txt`),
            yield* s.fs.exists(`${s.working}/infra/main.tf`),
            yield* s.outputs("c"),
            s.working,
          ] as const
        }),
      REMOTE,
    )
    expect(ended).toEqual({ _tag: "Done", outcome: "success" })
    expect([old, fresh]).toEqual([false, true])
    expect(outputs).toEqual(
      shown({
        clone_path: `${working}/infra`,
        repo_owner: "acme",
        repo_name: "infra",
      }),
    )
  })

  it("with Use existing uses a checkout of the same repository as it is: no clone, and a clone's outputs, from Git URL", async () => {
    const [ended, kept, outputs, spawns, log, working, found] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" prefilledRef="v2" />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.fs.mkdir(`${s.working}/infra`, { recursive: true })
          yield* s.fs.writeFile(`${s.working}/infra/old.txt`, "old")
          expect((yield* s.ask("c", "use"))._tag).toBe("Started")
          const end = yield* s.wait("c")
          return [
            end,
            yield* s.fs.readFile(`${s.working}/infra/old.txt`),
            yield* s.outputs("c"),
            s.spawns.map((g) => g.args),
            (yield* s.view("c")).log?.lines.map((l) => l.text),
            s.working,
            (yield* s.view("c")).findings,
          ] as const
        }),
      {
        ...REMOTE,
        checkouts: {
          infra: {
            files: ["old.txt", "main.tf"],
            remotes: {
              fork: "https://github.com/someone/infra.git",
              origin: "git@github.com:Acme/Infra",
            },
          },
        },
      },
    )
    expect(ended).toEqual({ _tag: "Done", outcome: "success" })
    expect(kept).toBe("old")
    expect(found).toBeUndefined()
    expect(outputs).toEqual(
      shown({
        clone_path: `${working}/infra`,
        repo_owner: "acme",
        repo_name: "infra",
      }),
    )
    expect(spawns[0]).toEqual(["--version"])
    expect(spawns.map((args) => args[0])).not.toContain("clone")
    expect(spawns).toContainEqual([
      "-C",
      `${working}/infra`,
      "config",
      "--local",
      "-z",
      "--get-regexp",
      "^remote\\..*\\.url$",
    ])
    expect(spawns.some((args) => args.includes("get-url"))).toBe(false)
    expect(log).toContain(
      `Using the checkout already at ${working}/infra: 2 files, from ${REPO_URL}, as it is: nothing is fetched or checked out.`,
    )
    expect(log).toContain("On branch main. Nothing in it changed since its last commit.")
  })

  it("with Use existing says which branch the checkout has, and whether files in it changed, as git status sees them", async () => {
    const logs = []
    for (const checkout of [
      { branch: "feature", changes: [" M main.tf", "?? notes.txt"] },
      { branch: "", changes: [" D README.md"] },
      { changes: "fails" as const },
    ]) {
      const [ended, log] = await withSession(
        `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
        (s) =>
          Effect.gen(function* () {
            yield* s.fs.mkdir(`${s.working}/infra`, { recursive: true })
            expect((yield* s.ask("c", "use"))._tag).toBe("Started")
            const end = yield* s.wait("c")
            const lines = (yield* s.view("c")).log?.lines.map((line) => line.text) ?? []
            return [end, lines.find((line) => /^(On|No) branch/.test(line))] as const
          }),
        {
          ...REMOTE,
          checkouts: { infra: { files: ["main.tf"], remotes: { origin: REPO_URL }, ...checkout } },
        },
      )
      const outcome = checkout.changes === "fails" ? "warning" : "success"
      expect(ended).toEqual({ _tag: "Done", outcome })
      logs.push(log)
    }
    expect(logs).toEqual([
      "On branch feature. 2 files changed or not tracked stay as they are.",
      "No branch is checked out: HEAD is detached. 1 file changed or not tracked stays as it is.",
      "On branch main. Runbooks couldn't tell whether anything in it changed since its last commit.",
    ])
  })

  it("refuses to use a folder that isn't a checkout of Git URL's repository, saying what it found, and keeps it", async () => {
    const otherwise =
      "Choose Delete & Clone to clone in its place, or set Local Path to another folder."
    for (const [checkout, found] of [
      [
        { remotes: { origin: "https://github.com/acme/other.git" } },
        "isn't a checkout of https://github.com/acme/infra.git: its remote is https://github.com/acme/other.git.",
      ],
      [
        { remotes: { origin: "git@github.com:someone/infra.git" } },
        "isn't a checkout of https://github.com/acme/infra.git: its remote is git@github.com:someone/infra.git.",
      ],
      [
        { remotes: { origin: "https://github.com/acme/infra.git\n@[evil.example]/y" } },
        "isn't a checkout of https://github.com/acme/infra.git: its remote is",
      ],
      [
        { remotes: { origin: "https://gitlab.com/acme/infra.git", up: "../infra.git" } },
        "isn't a checkout of https://github.com/acme/infra.git: its remotes are https://gitlab.com/acme/infra.git, ../infra.git.",
      ],
      [
        { remotes: { origin: "https://me:s3cret@github.com/acme/other.git" } },
        "its remote is https://github.com/acme/other.git.",
      ],
      [{ remotes: {} }, "isn't a checkout of https://github.com/acme/infra.git: it has no remote."],
      [
        { repository: false },
        "infra is not a git checkout: git finds no repository there. Choose Delete & Clone",
      ],
      [{ top: "." }, `infra is a folder inside the checkout at`],
      [{ commits: false, remotes: { origin: REPO_URL } }, "The repository has no commits yet."],
    ] as const) {
      const [ended, kept, spawns] = await withSession(
        `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
        (s) =>
          Effect.gen(function* () {
            yield* s.fs.mkdir(`${s.working}/infra`, { recursive: true })
            yield* s.fs.writeFile(`${s.working}/infra/old.txt`, "old")
            expect((yield* s.ask("c", "use"))._tag).toBe("Started")
            return [
              yield* s.wait("c"),
              yield* s.fs.readFile(`${s.working}/infra/old.txt`),
              s.spawns.map((g) => g.args[0]),
            ] as const
          }),
        { ...REMOTE, checkouts: { infra: checkout } },
      )
      expect(messageOf(ended), found).toContain(found)
      expect(messageOf(ended), found).not.toContain("s3cret")
      if (!found.startsWith("The repository")) expect(messageOf(ended), found).toContain(otherwise)
      expect(kept).toBe("old")
      expect(spawns).not.toContain("clone")
    }
  })

  it("never deletes a folder already there without the person's choice: a run told nothing fails, saying how to choose", async () => {
    const fs = testFileSystem({ "/work/s/infra/old.txt": "old" }, ["/work/s", "/work/s/infra"])
    const git = fakeGit(fs, REMOTE)
    const input: Parameters<typeof runGitClone>[0] = {
      env: { PATH: Redacted.make(TEST_GIT_PATH) },
      cwd: "/work/s",
      roots: { runbook: "/rb", working: "/work/s", generated: "/work/s/generated" },
      paths: { clone: "/work/s/infra" },
      values: new Map([["gitUrl", Redacted.make<FieldValue>(REPO_URL)]]),
      outputs: new Map(),
      files: new Map(),
      sensitive: { values: new Set(), outputs: new Map() },
      fileBytes: new Map(),
      envSources: new Map(),
      answer: Option.none(),
    }
    const exit = await Effect.runPromiseExit(
      Stream.runCollect(runGitClone(input)).pipe(
        Effect.scoped,
        Effect.provide(withGitClient(fs, git.spawner)),
      ),
    )
    expect(exit).toMatchObject({
      _tag: "Failure",
      cause: {
        reasons: [
          {
            error: {
              message:
                "/work/s/infra is already there. Run the block again and choose Delete & Clone, to delete it and clone in its place, or Use existing, to use it as it is; or set Local Path to another folder.",
            },
          },
        ],
      },
    })
    expect(await Effect.runPromise(fs.readFile("/work/s/infra/old.txt"))).toBe("old")
    expect(git.spawns).toEqual([])
  })

  it("asks nothing on the local source, which takes the folder that is there", async () => {
    const answer = await withSession(
      '<GitClone id="c" title="Use it" prefilledRepoDir="infra-live" />',
      (s) =>
        Effect.gen(function* () {
          yield* s.fs.mkdir(`${s.working}/infra-live`, { recursive: true })
          const asked = yield* s.ask("c")
          yield* s.wait("c")
          return asked
        }),
      { checkouts: { "infra-live": { remotes: { origin: REPO_URL } } } },
    )
    expect(answer._tag).toBe("Started")
  })

  it("fails a repository with no commits, with no outputs, and keeps its empty clone, which the next run asks to create the default branch of", async () => {
    const [ended, left, outputs, asked, question, working] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
      (s) =>
        Effect.gen(function* () {
          const end = yield* s.run("c")
          const kept = [end, yield* isThere(s, "infra"), yield* s.outputs("c")] as const
          const again = yield* s.ask("c")
          return [...kept, again, (yield* s.view("c")).question, s.working] as const
        }),
      { remotes: { [REPO_URL]: { commits: false } } },
    )
    const folder = `${working}/infra`
    expect(ended).toMatchObject({
      _tag: "Failed",
      error: {
        message: `The repository has no commits yet, so it has no branch to check out. Its empty clone stays at ${folder}: run the block again to create its default branch (main) with one empty commit, or push a first commit to it yourself and choose Delete & Clone.`,
      },
    })
    expect(left).toBe(true)
    expect(outputs).toBeUndefined()
    expect(asked).toEqual({ _tag: "Asked", subject: folder })
    expect(question).toEqual({
      subject: folder,
      subjectLabel: "session/infra",
      heading: "This repository has no commits yet",
      message:
        "An empty repository has no branch, so there is nothing to check out, nor for a pull request to target. Create default branch pushes a single empty commit to the repository at https://github.com/acme/infra.git, on main, the branch it names as its default, and finishes the clone. Delete & Clone deletes the empty clone and clones again.",
      choices: [
        { key: "seed", label: "Create default branch", personOnly: true, effects: ["push"] },
        {
          key: "delete",
          label: "Delete & Clone",
          personOnly: true,
          destructive: true,
          effects: ["files"],
        },
      ],
      origin: "person",
    })
  })

  it("says in its question that Create default branch pushes to the repository, naming it with no credentials: the window marks only a destructive choice, and a runbook trusted until it changes shows no trust prompt", async () => {
    const withLogin = "https://someone:hunter2-secret@github.com/acme/infra.git"
    const question = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${withLogin}" />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.run("c")
          yield* s.ask("c")
          return (yield* s.view("c")).question
        }),
      { remotes: { [withLogin]: { commits: false } } },
    )
    expect(question?.choices.map((choice) => choice.key)).toEqual(["seed", "delete"])
    expect(question?.message).toContain(
      "Create default branch pushes a single empty commit to the repository at https://github.com/acme/infra.git, on main,",
    )
    expect(question?.message).not.toContain("hunter2")
  })

  it("finds an empty clone of Git URL's repository from its files alone: HEAD a branch with no ref, loose or packed, and origin that repository", async () => {
    const git = "/work/s/infra/.git"
    const clone = {
      [`${git}/HEAD`]: "ref: refs/heads/trunk\n",
      [`${git}/config`]:
        '[core]\n\tbare = false\n[remote "origin"]\n\turl = git@github.com:acme/infra.git\n',
    }
    const found = (files: Record<string, string>, url = REPO_URL) =>
      Effect.runPromise(
        emptyClone("/work/s/infra", url).pipe(
          Effect.provideService(
            FileSystem,
            testFileSystem(files, ["/work/s/infra", git, `${git}/refs/heads`]),
          ),
          Effect.map(Option.getOrUndefined),
        ),
      )
    expect(await found(clone)).toBe("trunk")
    expect(await found({ ...clone, [`${git}/packed-refs`]: "# pack-refs\n" })).toBe("trunk")
    expect(await found({ ...clone, [`${git}/refs/heads/trunk`]: "a".repeat(40) })).toBeUndefined()
    expect(
      await found({ ...clone, [`${git}/packed-refs`]: `${"a".repeat(40)} refs/heads/trunk\n` }),
    ).toBeUndefined()
    expect(await found(clone, "https://github.com/acme/other.git")).toBeUndefined()
    expect(await found({ ...clone, [`${git}/HEAD`]: "a".repeat(40) })).toBeUndefined()
    expect(
      await found({ ...clone, [`${git}/HEAD`]: "ref: refs/heads/../../config\n" }),
    ).toBeUndefined()
    expect(await found({ [`${git}/HEAD`]: clone[`${git}/HEAD`] })).toBeUndefined()
  })

  it("asks of a folder that holds an empty clone of another repository whether to delete it, as of any folder there", async () => {
    const question = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" prefilledLocalPath="infra" />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.run("c")
          yield* s.set("c", { gitUrl: "https://github.com/acme/other.git" })
          yield* s.ask("c")
          return (yield* s.view("c")).question
        }),
      { remotes: { [REPO_URL]: { commits: false } } },
    )
    expect(question?.heading).toBe("Local path already exists")
    expect(question?.choices.map((c) => c.key)).toEqual(["delete", "use"])
  })

  it("creates the default branch when the person chooses Create default branch: one empty commit on the branch HEAD names, pushed to origin with the clone's token, then the clone's outputs", async () => {
    const asked = gitHub()
    const [ended, outputs, log, spawns, working] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" env={${JSON.stringify({ GITHUB_TOKEN: TOKEN })}} />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.run("c")
          const folder = `${s.working}/infra`
          yield* s.ask("c")
          const started = yield* s.ask("c", "seed", folder)
          expect(started._tag).toBe("Started")
          const end = yield* s.wait("c")
          const view = yield* s.view("c")
          return [
            end,
            yield* s.outputs("c"),
            view.log?.lines.map((l) => l.text) ?? [],
            s.spawns,
            s.working,
          ] as const
        }),
      { remotes: { [REPO_URL]: { commits: false } } },
      { github: asked.client },
    )
    const folder = `${working}/infra`
    expect(ended).toEqual({ _tag: "Done", outcome: "success" })
    expect(asked.calls).toEqual([
      { token: TOKEN, owner: "acme", repo: "infra", host: "github.com" },
    ])
    expect(outputs).toEqual(
      shown({
        clone_path: folder,
        repo_owner: "acme",
        repo_name: "infra",
        org_id: "1234567",
        repo_id: "9876543",
      }),
    )
    const commit = spawns.find((g) => g.args[0] === "commit")
    expect(commit?.args).toEqual(["commit", "-m", "Initial commit", "--allow-empty"])
    expect(commit?.cwd).toBe(folder)
    const push = spawns.find((g) => g.args.includes("push"))
    expect(push?.args.slice(push.args.indexOf("push"))).toEqual([
      "push",
      "--recurse-submodules=no",
      "--receive-pack=git-receive-pack",
      "-u",
      "--",
      "origin",
      "refs/heads/main:refs/heads/main",
    ])
    expect(push?.args.join(" ")).not.toContain(TOKEN)
    expect(loginFor(push?.env ?? {}, REPO_URL)).toBe(`x-access-token:${TOKEN}`)
    expect(spawns.filter((g) => g.args[0] === "clone")).toHaveLength(1)
    expect(log).toContain(
      `Created the default branch main of ${REPO_URL}: one empty commit, "Initial commit", pushed to origin with the token for github.com.`,
    )
  })

  it("makes the first commit as Runbooks only on a machine whose git names no one, and as git's own identity otherwise", async () => {
    const commitEnv = (identity?: { readonly name: string; readonly email: string }) =>
      withSession(
        `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
        (s) =>
          Effect.gen(function* () {
            yield* s.run("c")
            yield* s.ask("c")
            yield* s.ask("c", "seed", `${s.working}/infra`)
            expect(yield* s.wait("c")).toEqual({ _tag: "Done", outcome: "success" })
            const env = s.spawns.find((g) => g.args[0] === "commit")?.env ?? {}
            return [
              env.GIT_AUTHOR_NAME,
              env.GIT_AUTHOR_EMAIL,
              env.GIT_COMMITTER_NAME,
              env.GIT_COMMITTER_EMAIL,
            ]
          }),
        {
          remotes: { [REPO_URL]: { commits: false } },
          ...(identity === undefined ? {} : { identity }),
        },
      )
    expect(await commitEnv()).toEqual([
      "Runbooks",
      "runbooks-noreply@gruntwork.io",
      "Runbooks",
      "runbooks-noreply@gruntwork.io",
    ])
    expect(await commitEnv({ name: "Ada", email: "ada@example.com" })).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ])
  })

  it("names no token in a failed push's message, where git's words hold it", async () => {
    const [ended] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" env={${JSON.stringify({ GITHUB_TOKEN: TOKEN })}} />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.run("c")
          yield* s.ask("c")
          yield* s.ask("c", "seed", `${s.working}/infra`)
          return [yield* s.wait("c")] as const
        }),
      {
        remotes: { [REPO_URL]: { commits: false } },
        pushError: [
          `fatal: unable to access 'https://x-access-token:${TOKEN}@github.com/acme/infra.git/': The requested URL returned error: 403 for ${TOKEN}`,
        ],
      },
    )
    expect(ended?._tag).toBe("Failed")
    const message = ended?._tag === "Failed" ? ended.error.message : ""
    expect(message).toStartWith(`git could not push main to ${REPO_URL} (exit 1): `)
    expect(message).not.toContain(TOKEN)
  })

  const seededWith = (props: string, client: Partial<GitHubClientShape>) =>
    withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" ${props} />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.run("c")
          yield* s.ask("c")
          expect((yield* s.ask("c", "seed", `${s.working}/infra`))._tag).toBe("Started")
          return {
            end: yield* s.wait("c"),
            outputs: yield* s.outputs("c"),
            log: (yield* s.view("c")).log?.lines.map((l) => l.text) ?? [],
          }
        }),
      { remotes: { [REPO_URL]: { commits: false } } },
      { github: client },
    )

  it("gives a seeded clone no ids, and says why in the log with no token in it, when GitHub doesn't answer: the default branch is created all the same", async () => {
    const asked = gitHub(new GitHubApiError({ status: 401, message: `Bad credentials ${TOKEN}` }))
    const { end, outputs, log } = await seededWith(
      `env={${JSON.stringify({ GITHUB_TOKEN: TOKEN })}}`,
      asked.client,
    )
    expect(end).toEqual({ _tag: "Done", outcome: "success" })
    expect(asked.calls).toEqual([
      { token: TOKEN, owner: "acme", repo: "infra", host: "github.com" },
    ])
    expect(Object.keys(outputs as object)).toEqual(["clone_path", "repo_owner", "repo_name"])
    expect(log.find((line) => line.startsWith("GitHub didn't give the ids"))).toContain(
      "so org_id and repo_id are not given",
    )
    expect(log.join("\n")).not.toContain(TOKEN)
    expect(log).toContain(
      `Created the default branch main of ${REPO_URL}: one empty commit, "Initial commit", pushed to origin with the token for github.com.`,
    )
  })

  it("gives a seeded clone sent no token no ids, and asks GitHub nothing", async () => {
    const asked = gitHub()
    const { end, outputs } = await seededWith("", asked.client)
    expect(end).toEqual({ _tag: "Done", outcome: "success" })
    expect(asked.calls).toEqual([])
    expect(Object.keys(outputs as object)).toEqual(["clone_path", "repo_owner", "repo_name"])
  })

  it("takes the first commit back when its push fails, saying why, so the next run asks again", async () => {
    const [ended, asked, spawns, working] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.run("c")
          const folder = `${s.working}/infra`
          yield* s.ask("c")
          yield* s.ask("c", "seed", folder)
          const end = yield* s.wait("c")
          return [end, yield* s.ask("c"), s.spawns, s.working] as const
        }),
      {
        remotes: { [REPO_URL]: { commits: false } },
        pushError: ["remote: Permission to acme/infra.git denied.", "fatal: unable to access"],
      },
    )
    const folder = `${working}/infra`
    expect(ended).toMatchObject({
      _tag: "Failed",
      error: {
        message: `git could not push main to ${REPO_URL} (exit 1): remote: Permission to acme/infra.git denied.\nfatal: unable to access.`,
      },
    })
    expect(spawns.map((g) => g.args)).toContainEqual([
      "-C",
      folder,
      "update-ref",
      "-d",
      "refs/heads/main",
    ])
    expect(asked).toEqual({ _tag: "Asked", subject: folder })
  })

  const seedingFails = (world: World, env: Record<string, string> = {}) =>
    withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.run("c")
          yield* s.ask("c")
          yield* s.ask("c", "seed", `${s.working}/infra`)
          return messageOf(yield* s.wait("c"))
        }),
      { remotes: { [REPO_URL]: { commits: false } }, ...world },
      { env },
    )

  it("says why the host refused the first push, in git's last lines that give a reason", async () => {
    const message = await seedingFails({
      pushError: [
        "remote: error: GH006: Protected branch update failed for refs/heads/main.        ",
        "remote: ",
        "remote: —— Branch rules ——————————————        ",
        "remote: -------------------------------",
        "remote: - Changes must be made through a pull request.        ",
        "To https://github.com/acme/infra.git",
        " ! [remote rejected] main -> main (protected branch hook declined)",
        "error: failed to push some refs to 'https://github.com/acme/infra.git'",
      ],
    })
    expect(message).toBe(
      `git could not push main to ${REPO_URL} (exit 1): remote: error: GH006: Protected branch update failed for refs/heads/main.\nremote: - Changes must be made through a pull request.\nerror: failed to push some refs to 'https://github.com/acme/infra.git'.`,
    )
  })

  it("hides a token in the lines that say why the first push failed", async () => {
    const message = await seedingFails(
      {
        pushError: [
          `remote: error: ${TOKEN} may not update https://x-access-token:${TOKEN}@github.com/acme/infra.git`,
          "error: failed to push some refs",
        ],
      },
      { GITHUB_TOKEN: TOKEN },
    )
    expect(message).toContain("remote: error: [REDACTED] may not update")
    expect(message).not.toContain(TOKEN)
  })

  it("hides a sign-in's encoded form in git's lines", async () => {
    const sent = Buffer.from(`x-access-token:${TOKEN}`).toString("base64")
    const message = await seedingFails(
      { pushError: [`remote: denied: Basic ${sent}`, "error: failed to push some refs"] },
      { GITHUB_TOKEN: TOKEN },
    )
    expect(message).toContain("remote: denied: Basic [REDACTED]")
    expect(message).not.toContain(sent.replace(/=+$/, ""))
  })

  it("says why the first commit could not be signed", async () => {
    for (const [printed, reason] of [
      [
        [
          "error: gpg failed to sign the data:",
          'gpg: skipped "DEADBEEF": No secret key',
          "[GNUPG:] INV_SGNR 9 DEADBEEF",
          "[GNUPG:] FAILURE sign 17",
          "gpg: signing failed: No secret key",
        ],
        'error: gpg failed to sign the data:\ngpg: skipped "DEADBEEF": No secret key\ngpg: signing failed: No secret key',
      ],
      [
        ["error: Couldn't load public key /home/me/nokey: No such file or directory?"],
        "error: Couldn't load public key /home/me/nokey: No such file or directory?",
      ],
    ] as const)
      expect(
        await seedingFails({
          commitError: [...printed, "", "fatal: failed to write commit object"],
        }),
      ).toBe(
        `git could not make the first commit on main (exit 128): ${reason}\nfatal: failed to write commit object.`,
      )
  })

  it("pushes nothing to a folder that has commits by the time it runs, or whose origin is another repository", async () => {
    for (const [world, expected] of [
      [
        { checkouts: { infra: { remotes: { origin: REPO_URL } } } },
        "has commits now, so it has a branch to check out: Runbooks created none.",
      ],
      [
        {
          checkouts: {
            infra: { commits: false, remotes: { origin: "https://github.com/acme/other.git" } },
          },
        },
        "isn't a clone of https://github.com/acme/infra.git: its origin is https://github.com/acme/other.git. Runbooks pushed nothing.",
      ],
    ] as const) {
      const fs = testFileSystem({}, ["/work/s", "/work/s/infra"])
      const git = fakeGit(fs, world)
      const input: Parameters<typeof runGitClone>[0] = {
        env: { PATH: Redacted.make(TEST_GIT_PATH) },
        cwd: "/work/s",
        roots: { runbook: "/rb", working: "/work/s", generated: "/work/s/generated" },
        paths: { clone: "/work/s/infra" },
        values: new Map([["gitUrl", Redacted.make<FieldValue>(REPO_URL)]]),
        outputs: new Map(),
        files: new Map(),
        sensitive: { values: new Set(), outputs: new Map() },
        fileBytes: new Map(),
        envSources: new Map(),
        answer: Option.some("seed"),
      }
      const exit = await Effect.runPromiseExit(
        Stream.runCollect(runGitClone(input)).pipe(
          Effect.scoped,
          Effect.provide(withGitClient(fs, git.spawner)),
        ),
      )
      expect(
        Exit.isFailure(exit) ? Option.getOrUndefined(Exit.findErrorOption(exit))?.message : "",
      ).toContain(expected)
      expect(git.spawns.some((g) => g.args[0] === "commit" || g.args.includes("push"))).toBe(false)
    }
  })

  const seedFails = async (checkout: Checkout) => {
    const fs = testFileSystem({}, ["/work/s", "/work/s/infra"])
    const git = fakeGit(fs, {
      checkouts: { infra: { commits: false, remotes: { origin: REPO_URL }, ...checkout } },
    })
    const input: Parameters<typeof runGitClone>[0] = {
      env: { PATH: Redacted.make(TEST_GIT_PATH), GITHUB_TOKEN: Redacted.make(TOKEN) },
      cwd: "/work/s",
      roots: { runbook: "/rb", working: "/work/s", generated: "/work/s/generated" },
      paths: { clone: "/work/s/infra" },
      values: new Map([["gitUrl", Redacted.make<FieldValue>(REPO_URL)]]),
      outputs: new Map(),
      files: new Map(),
      sensitive: { values: new Set(), outputs: new Map() },
      fileBytes: new Map(),
      envSources: new Map(),
      answer: Option.some("seed"),
    }
    const exit = await Effect.runPromiseExit(
      Stream.runCollect(runGitClone(input)).pipe(
        Effect.scoped,
        Effect.provide(withGitClient(fs, git.spawner)),
      ),
    )
    return {
      message: Exit.isFailure(exit)
        ? Option.getOrUndefined(Exit.findErrorOption(exit))?.message
        : undefined,
      pushed: git.spawns.some((g) => g.args[0] === "commit" || g.args.includes("push")),
      sentToken: git.spawns.some((g) =>
        Object.values(g.env).some((value) => value?.includes("Basic")),
      ),
    }
  }
  const stand = "http://127.0.0.1:8123"
  const evil = `${stand}/evil/repo.git`
  const ssh = "git@github.com:acme/infra.git"
  const theFolders = (to: string, fetches = false) =>
    `git would ${fetches ? "fetch origin of /work/s/infra from" : "push main to"} ${to}, not ${REPO_URL}: the git config of /work/s/infra sends origin there (origin's url or pushurl, or an insteadOf or pushInsteadOf). Runbooks pushed nothing. Choose Delete & Clone to clone it again, or set Local Path to another folder.`
  const notTheFolders = (to: string, remedy: string, fetches = false) =>
    `git would ${fetches ? "fetch origin of /work/s/infra from" : "push main to"} ${to}, not ${REPO_URL}: git config outside /work/s/infra (yours, the system's or your environment's) sends origin there (an insteadOf or pushInsteadOf, or origin's pushurl). Runbooks pushed nothing. ${remedy}`
  const changeIt = "Change that config, then run this block again."

  it("pushes nothing, and sends no token, where git would reach origin elsewhere than Git URL's repository, and where the folder's own config sends it there, says to clone it again", async () => {
    for (const [checkout, expected] of [
      [
        {
          rewrites: [`remote.origin.pushurl ${REPO_URL}`, `remote.origin.pushurl ${evil}`],
          reaches: { push: [REPO_URL, evil] },
        },
        theFolders(evil),
      ],
      [
        {
          rewrites: [`url.git@github.com:.insteadof https://github.com/`],
          reaches: { fetch: ssh, push: [ssh] },
        },
        theFolders(ssh),
      ],
      [
        { remotes: { origin: "http://github.com/acme/infra.git" } },
        theFolders("http://github.com/acme/infra.git"),
      ],
      [
        {
          rewrites: ["url.https://git.example.com/.insteadof https://github.com/"],
          reaches: { fetch: "https://git.example.com/acme/infra.git" },
        },
        theFolders("https://git.example.com/acme/infra.git", true),
      ],
    ] as const satisfies ReadonlyArray<readonly [Checkout, string]>)
      expect(await seedFails(checkout)).toEqual({
        message: expected,
        pushed: false,
        sentToken: false,
      })
  })

  it("where config outside the folder sends origin to Git URL's repository by another transport or port, says to set Git URL to it, and else to change that config", async () => {
    for (const [checkout, expected] of [
      [
        { reaches: { fetch: ssh, push: [ssh] } },
        notTheFolders(ssh, `Set Git URL to ${ssh} to push there.`),
      ],
      [{ reaches: { push: [ssh] } }, notTheFolders(ssh, `Set Git URL to ${ssh} to push there.`)],
      [
        {
          reaches: {
            fetch: "ssh://git@github.com/acme/infra.git",
            push: ["ssh://git@github.com/acme/infra.git"],
          },
        },
        notTheFolders(
          "ssh://git@github.com/acme/infra.git",
          `Set Git URL to ${ssh} to push there.`,
        ),
      ],
      [
        { reaches: { push: ["ssh://git@github.com:2222/acme/infra.git"] } },
        notTheFolders(
          "ssh://git@github.com:2222/acme/infra.git",
          "Set Git URL to [git@github.com:2222]:acme/infra.git to push there.",
        ),
      ],
      [
        { reaches: { push: ["https://u:hunter2-pass@github.com:8443/acme/infra.git"] } },
        notTheFolders(
          "https://github.com:8443/acme/infra.git",
          "Set Git URL to https://github.com:8443/acme/infra.git to push there.",
        ),
      ],
      [
        { reaches: { fetch: `${stand}/acme/infra.git`, push: [`${stand}/acme/infra.git`] } },
        notTheFolders(`${stand}/acme/infra.git`, changeIt),
      ],
      [
        {
          reaches: {
            fetch: "http://github.com/acme/infra.git",
            push: ["http://github.com/acme/infra.git"],
          },
        },
        notTheFolders("http://github.com/acme/infra.git", changeIt),
      ],
      [{ reaches: { push: [ssh, evil] } }, notTheFolders(ssh, changeIt)],
      [
        { reaches: { fetch: "https://git.example.com/acme/infra.git" } },
        notTheFolders("https://git.example.com/acme/infra.git", changeIt, true),
      ],
    ] as const satisfies ReadonlyArray<readonly [Checkout, string]>)
      expect(await seedFails(checkout)).toEqual({
        message: expected,
        pushed: false,
        sentToken: false,
      })
  })

  it("asks a real git for every URL a push goes to: a second pushurl, elsewhere, is refused", async () => {
    const real = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "git-clone-pushurl-"))
    try {
      const git = (...args: ReadonlyArray<string>) =>
        spawnSync(REAL_GIT, ["-C", real, ...args], {
          encoding: "utf8",
          env: { PATH: "/usr/bin:/bin", HOME: real, ...NO_GIT_CONFIG },
        })
      for (const args of [
        ["init", "-q"],
        ["remote", "add", "origin", REPO_URL],
        ["remote", "set-url", "--push", "origin", REPO_URL],
        ["remote", "set-url", "--add", "--push", "origin", evil],
      ])
        expect(git(...args).status).toBe(0)
      expect(git("remote", "get-url", "--push", "--all", "origin").stdout).toBe(
        `${REPO_URL}\n${evil}\n`,
      )
      expect(await seedFails({ real })).toEqual({
        message: theFolders(evil),
        pushed: false,
        sentToken: false,
      })
    } finally {
      nodeFs.rmSync(real, { recursive: true, force: true })
    }
  })

  it("says why git failed, with git's last line and its exit code, and removes what it made", async () => {
    const [ended, left] = await withSession(
      '<GitClone id="c" title="Clone" prefilledUrl="https://github.com/acme/missing" />',
      (s) =>
        Effect.gen(function* () {
          const end = yield* s.run("c")
          return [end, yield* isThere(s, "missing")] as const
        }),
      REMOTE,
    )
    expect(ended).toMatchObject({
      _tag: "Failed",
      error: {
        _tag: "TaskFailed",
        exitCode: 128,
        message:
          "git could not clone https://github.com/acme/missing (exit 128): fatal: repository 'https://github.com/acme/missing' not found.",
      },
    })
    expect(left).toBe(false)
  })

  it("quotes what the host said before git's last line when a clone fails", async () => {
    const ended = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
      (s) => Effect.map(s.run("c"), messageOf),
      {
        cloneError: [
          "remote: Your account is suspended.",
          `fatal: unable to access '${REPO_URL}/': The requested URL returned error: 403`,
        ],
      },
    )
    expect(ended).toContain(
      `(exit 128): remote: Your account is suspended.\nfatal: unable to access '${REPO_URL}/'`,
    )
  })

  // What git 2.54 prints on standard error when ssh doesn't know the host's key: ssh's line, then git's own.
  const HOST_KEY_FAILURE = [
    "Host key verification failed.",
    "fatal: Could not read from remote repository.",
    "",
    "Please make sure you have the correct access rights",
    "and the repository exists.",
  ]

  it("quotes git's reason lines with no control or bidi character, cut, and reads the lines before it for a hint", async () => {
    const ended = await withSession(
      '<GitClone id="c" title="Clone" prefilledUrl="git@git.example.com:acme/infra.git" />',
      (s) => s.run("c"),
      {
        cloneError: [
          ...HOST_KEY_FAILURE,
          `remote: \u001b[31mdone\u0007 \u202eevil\u200b ${"y".repeat(400)}`,
        ],
      },
    )
    expect(ended).toMatchObject({ _tag: "Failed" })
    const message = ended?._tag === "Failed" ? messageOf(ended) : ""
    expect(message).toContain("repository.\nremote: [31mdone evil ")
    expect(message.replaceAll("\n", " ")).not.toMatch(/[\p{Cc}\p{Cf}]/u)
    expect(message).not.toContain("y".repeat(250))
    expect(message).toContain("Add it to known_hosts")
  })

  it("says how to trust an SSH host whose key isn't known", async () => {
    const ended = await withSession(
      '<GitClone id="c" title="Clone" prefilledUrl="git@git.example.com:acme/infra.git" />',
      (s) => s.run("c"),
      { cloneError: HOST_KEY_FAILURE },
    )
    expect(ended).toMatchObject({
      error: {
        message: expect.stringContaining(
          "The SSH host key for git.example.com isn't trusted yet. Add it to known_hosts, then clone again: ssh-keyscan git.example.com >> ~/.ssh/known_hosts",
        ),
      },
    })
  })

  it("names the port of a URL in git's bracketed [host:port] form in the command it suggests", async () => {
    const ended = await withSession(
      '<GitClone id="c" title="Clone" prefilledUrl="git@[git.example.com:2222]:acme/infra.git" />',
      (s) => s.run("c"),
      { cloneError: "Host key verification failed." },
    )
    expect(ended).toMatchObject({
      error: {
        message: expect.stringContaining(
          "ssh-keyscan -p 2222 git.example.com >> ~/.ssh/known_hosts",
        ),
      },
    })
  })

  it("names <host> in the command it suggests when the host can't be pasted", async () => {
    const ended = await withSession(
      '<GitClone id="c" title="Clone" prefilledUrl="git@git\u202e.example:acme/infra.git" />',
      (s) => s.run("c"),
      { cloneError: "Host key verification failed." },
    )
    expect(ended).toMatchObject({
      error: { message: expect.stringContaining("ssh-keyscan <host> >> ~/.ssh/known_hosts") },
    })
  })

  it("quotes a host in the command it suggests when the host holds what a shell would run", async () => {
    const ended = await withSession(
      '<GitClone id="c" title="Clone" prefilledUrl="git@$(id):acme/infra.git" />',
      (s) => s.run("c"),
      { cloneError: HOST_KEY_FAILURE },
    )
    expect(ended).toMatchObject({
      error: { message: expect.stringContaining("ssh-keyscan '$(id)' >> ~/.ssh/known_hosts") },
    })
  })

  it("with `exclusive`, holds another clone while it runs, and waits for a clone or a command that is running", async () => {
    const whileRunning = (runs: string, held: string) =>
      withSession(
        [
          `<GitClone id="alone" title="Clone" exclusive prefilledUrl="${REPO_URL}" prefilledLocalPath="alone" />`,
          `<GitClone id="other" title="Clone" prefilledUrl="${REPO_URL}" prefilledLocalPath="other" />`,
          '<Hangs id="build" />',
        ].join("\n\n"),
        (s) =>
          Effect.gen(function* () {
            yield* s.start(runs)
            const status = yield* s.status(held)
            yield* s.stop(runs)
            return status
          }),
        { ...REMOTE, hangs: true },
      )
    expect(await whileRunning("alone", "other")).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "Exclusive", block: blockId("alone"), runsAlone: "running" }],
    })
    expect(await whileRunning("other", "alone")).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "Exclusive", block: blockId("other"), runsAlone: "waiting" }],
    })
    expect(await whileRunning("build", "alone")).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "Exclusive", block: blockId("build"), runsAlone: "waiting" }],
    })
  })

  it("stops git when its run is stopped, and removes the clone it was making", async () => {
    const [during, ended, killed, left] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.start("c")
          while (!s.spawns.some((g) => g.args[0] === "clone")) yield* Effect.sleep(5)
          const made = yield* isThere(s, "infra")
          const end = yield* s.stop("c")
          return [made, end, s.killed(), yield* isThere(s, "infra")] as const
        }),
      { ...REMOTE, hangs: true },
    )
    expect(during).toBe(true)
    expect(ended).toMatchObject({ _tag: "Failed", error: { _tag: "TaskCancelled" } })
    expect(killed.map((args) => args[0])).toContain("clone")
    expect(left).toBe(false)
  })

  it(`stops a clone still running at ${CLONE_DEADLINE_MS / 60_000} minutes, and not before, and removes the clone it was making`, async () => {
    const [before, ended, killed, left] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.start("c")
          for (let turn = 0; turn < 500 && !s.spawns.some((g) => g.args[0] === "clone"); turn++)
            yield* Effect.yieldNow
          yield* TestClock.adjust(CLONE_DEADLINE_MS - 1)
          const running = yield* s.status("c")
          yield* TestClock.adjust(1)
          let end = yield* s.status("c")
          for (let turn = 0; turn < 500 && end?._tag === "Running"; turn++) {
            yield* Effect.yieldNow
            end = yield* s.status("c")
          }
          return [running, end, s.killed(), yield* isThere(s, "infra")] as const
        }),
      { ...REMOTE, hangs: true },
      { testClock: true },
    )
    expect(before).toEqual({ _tag: "Running" })
    expect(ended).toMatchObject({
      _tag: "Failed",
      error: { _tag: "TaskTimedOut", afterMillis: CLONE_DEADLINE_MS },
    })
    expect(killed.map((args) => args[0])).toContain("clone")
    expect(left).toBe(false)
  })

  it(`stops a clone whose folder holds more than ${CLONE_MAX_FILES.toLocaleString("en-US")} files and folders, and removes it`, async () => {
    const many = Array.from({ length: CLONE_MAX_FILES }, (_, i) => `files/${i}`)
    const [ended, left, working] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
      (s) =>
        Effect.gen(function* () {
          const end = yield* s.run("c")
          return [end, yield* isThere(s, "infra"), s.working] as const
        }),
      { remotes: { [REPO_URL]: { files: many } } },
    )
    expect(ended).toMatchObject({
      _tag: "Failed",
      error: {
        _tag: "TaskFailed",
        message: `The clone passed 100,000 files and folders, the most Runbooks takes for one clone. To clone less, set Repo Path to the one folder you need. Or clone the repository into ${working}/infra yourself, then run the block again and choose Use existing, which uses the folder as it is.`,
      },
    })
    expect(left).toBe(false)
  })

  it("stops a clone that holds a path too long to open, naming its start from the clone's folder", async () => {
    const deep = `modules/${"d".repeat(200)}/${"d".repeat(200)}`
    const [ended, left, working] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
      (s) =>
        Effect.gen(function* () {
          const end = yield* s.run("c")
          return [end, yield* isThere(s, "infra"), s.working] as const
        }),
      REMOTE,
      {
        served: (fs) => ({
          folderUse: (dir, bounds) =>
            Effect.map(fs.folderUse(dir, bounds), (measured) => ({
              ...measured,
              tooLong: dir.endsWith("/infra") ? Option.some(`${dir}/${deep}`) : measured.tooLong,
            })),
        }),
      },
    )
    expect(messageOf(ended)).toBe(
      `The clone holds ${deep.slice(0, 120)}…, a path longer than this system opens, so Runbooks can't measure what is under it. To clone less, set Repo Path to the one folder you need. Or clone the repository into ${working}/infra yourself, then run the block again and choose Use existing, which uses the folder as it is.`,
    )
    expect(left).toBe(false)
  })

  describe("names each control or invisible character in a path it echoes by its code point", () => {
    const FOLDER = "in\u202Efra\u200B"
    const SHOWN_FOLDER = "in<U+202E>fra<U+200B>"

    it("in a path too long to open, and the clone's folder", async () => {
      const deep = `evil\n\u202E\u001B[31mRED/${"d".repeat(200)}`
      const [ended, working] = await withSession(
        `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" prefilledLocalPath="${FOLDER}" />`,
        (s) => Effect.all([s.run("c"), Effect.succeed(s.working)]),
        REMOTE,
        {
          served: (fs) => ({
            folderUse: (dir, bounds) =>
              Effect.map(fs.folderUse(dir, bounds), (measured) => ({
                ...measured,
                tooLong: dir.endsWith(`/${FOLDER}`)
                  ? Option.some(`${dir}/${deep}`)
                  : measured.tooLong,
              })),
          }),
        },
      )
      expect(messageOf(ended)).toStartWith("The clone holds evil<U+000A><U+202E><U+001B>[31mRED/d")
      expect(messageOf(ended)).toContain(`the repository into ${working}/${SHOWN_FOLDER} yourself`)
      expect(messageOf(ended)).not.toMatch(/[\p{Cc}\p{Cf}]/u)
    })

    it("in the line of the log that says where it clones", async () => {
      const [lines, working] = await withSession(
        `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" prefilledLocalPath="${FOLDER}" />`,
        (s) =>
          Effect.gen(function* () {
            yield* s.run("c")
            const logged = (yield* s.view("c")).log?.lines.map((l) => l.text) ?? []
            return [logged, s.working] as const
          }),
        REMOTE,
      )
      expect(lines).toContain(`Cloning ${REPO_URL} into ${working}/${SHOWN_FOLDER}`)
    })

    const runIntoFolderThere = (folder: string) => {
      const fs = testFileSystem({ [`${folder}/old.txt`]: "old" }, ["/work/s", folder])
      const input: Parameters<typeof runGitClone>[0] = {
        env: { PATH: Redacted.make(TEST_GIT_PATH) },
        cwd: "/work/s",
        roots: { runbook: "/rb", working: "/work/s", generated: "/work/s/generated" },
        paths: { clone: folder },
        values: new Map([["gitUrl", Redacted.make<FieldValue>(REPO_URL)]]),
        outputs: new Map(),
        files: new Map(),
        sensitive: { values: new Set(), outputs: new Map() },
        fileBytes: new Map(),
        envSources: new Map(),
        answer: Option.none(),
      }
      return Effect.runPromiseExit(
        Stream.runCollect(runGitClone(input)).pipe(
          Effect.scoped,
          Effect.provide(withGitClient(fs, fakeGit(fs, REMOTE).spawner)),
        ),
      )
    }

    it("in the failure that its folder is already there, a run told what to do with it nothing", async () => {
      const exit = await runIntoFolderThere(`/work/s/${FOLDER}`)
      expect(exit).toMatchObject({
        _tag: "Failure",
        cause: {
          reasons: [
            {
              error: {
                message: expect.stringContaining(`/work/s/${SHOWN_FOLDER} is already there. `),
              },
            },
          ],
        },
      })
    })

    it("in the failure that its folder is already there, keeping U+FE0F after the heart that takes it, and naming one after a letter", async () => {
      const exit = await runIntoFolderThere("/work/s/in\u2764\uFE0Ffra\uFE0F")
      expect(exit).toMatchObject({
        _tag: "Failure",
        cause: {
          reasons: [
            {
              error: {
                message: expect.stringContaining(
                  "/work/s/in\u2764\uFE0Ffra<U+FE0F> is already there. ",
                ),
              },
            },
          ],
        },
      })
    })

    it("in the clone's folder it can't remove, and the reason", async () => {
      const [ended, working] = await withSession(
        `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" prefilledLocalPath="${FOLDER}" />`,
        (s) => Effect.all([s.run("c"), Effect.succeed(s.working)]),
        REMOTE,
        {
          served: (fs) => ({
            folderUse: (dir, bounds) =>
              dir.endsWith(`/${FOLDER}`)
                ? Effect.succeed({ bytes: 0, entries: CLONE_MAX_FILES + 1, tooLong: Option.none() })
                : fs.folderUse(dir, bounds),
            rm: (at, options) =>
              at.endsWith(`/${FOLDER}`)
                ? Effect.fail(
                    new FileWriteError({
                      path: at,
                      cause: new Error(`EACCES: permission denied, unlink '${at}/evil\n\u202E'`),
                    }),
                  )
                : fs.rm(at, options),
          }),
        },
      )
      expect(messageOf(ended)).toContain(
        `Runbooks could not remove ${working}/${SHOWN_FOLDER}, so it is still there, in whole or in part: EACCES: permission denied, unlink '${working}/${SHOWN_FOLDER}/evil<U+000A><U+202E>'.`,
      )
      expect(messageOf(ended)).not.toMatch(/[\p{Cc}\p{Cf}]/u)
    })

    it("in the system's reason the .git of a clone it can't remove can't be moved aside, which holds a path", async () => {
      const [ended, working] = await withSession(
        `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" prefilledLocalPath="${FOLDER}" />`,
        (s) => Effect.all([s.run("c"), Effect.succeed(s.working)]),
        REMOTE,
        {
          served: (fs) => ({
            folderUse: (dir, bounds) =>
              dir.endsWith(`/${FOLDER}`)
                ? Effect.succeed({ bytes: 0, entries: CLONE_MAX_FILES + 1, tooLong: Option.none() })
                : fs.folderUse(dir, bounds),
            rename: (from, to) =>
              from.endsWith(`/${FOLDER}/.git`)
                ? Effect.fail(new FileWriteError({ path: from, cause: new Error(REASON) }))
                : fs.rename(from, to),
          }),
        },
      )
      expect(messageOf(ended)).toContain(
        `Runbooks could not remove ${working}/${SHOWN_FOLDER}, so it is still there, in whole or in part: its .git, which goes first, could not be moved aside: ${SHOWN_REASON}.`,
      )
      expectNamed(messageOf(ended))
    })

    it("in the system's reason its .git can't be moved aside, which holds a path", async () => {
      const [ended, working] = await withSession(
        `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
        (s) =>
          Effect.gen(function* () {
            yield* s.fs.mkdir(`${s.working}/infra/.git`, { recursive: true })
            yield* s.fs.writeFile(`${s.working}/infra/.git/HEAD`, "ref: refs/heads/main\n")
            expect((yield* s.ask("c"))._tag).toBe("Asked")
            expect((yield* s.ask("c", "delete", `${s.working}/infra`))._tag).toBe("Started")
            return [yield* s.wait("c"), s.working] as const
          }),
        REMOTE,
        {
          served: () => ({
            rename: (from) =>
              Effect.fail(new FileWriteError({ path: from, cause: new Error(REASON) })),
          }),
        },
      )
      expect(messageOf(ended)).toContain(
        `Runbooks deleted nothing: it could not move ${working}/infra/.git aside, which goes first: ${SHOWN_REASON}.`,
      )
      expectNamed(messageOf(ended))
    })

    it("in the system's reason a delete stopped part of the way, which holds a path", async () => {
      const [ended, working] = await withSession(
        `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
        (s) =>
          Effect.gen(function* () {
            yield* s.fs.mkdir(`${s.working}/infra/.git`, { recursive: true })
            yield* s.fs.writeFile(`${s.working}/infra/.git/HEAD`, "ref: refs/heads/main\n")
            expect((yield* s.ask("c"))._tag).toBe("Asked")
            expect((yield* s.ask("c", "delete", `${s.working}/infra`))._tag).toBe("Started")
            return [yield* s.wait("c"), s.working] as const
          }),
        REMOTE,
        {
          served: (fs) => ({
            rm: (at, options) =>
              at.endsWith("/infra")
                ? Effect.fail(new FileWriteError({ path: at, cause: new Error(REASON) }))
                : fs.rm(at, options),
          }),
        },
      )
      expect(messageOf(ended)).toContain(
        `Runbooks could not delete all of ${working}/infra: ${SHOWN_REASON}. Part of it`,
      )
      expectNamed(messageOf(ended))
    })

    it("in the system's reason the folder to clone into can't be made, which holds a path", async () => {
      const [ended, working] = await withSession(
        `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
        (s) => Effect.all([s.run("c"), Effect.succeed(s.working)]),
        REMOTE,
        {
          served: (fs) => ({
            mkdir: (at, options) =>
              at.endsWith("/infra") && options?.recursive !== true
                ? Effect.fail(new FileWriteError({ path: at, cause: new Error(REASON) }))
                : fs.mkdir(at, options),
          }),
        },
      )
      expect(messageOf(ended)).toBe(
        `Runbooks could not make ${working}/infra to clone into: ${SHOWN_REASON}`,
      )
      expectNamed(messageOf(ended))
    })
  })

  it("says that a clone past a bound it can't remove is still there, and where", async () => {
    const many = Array.from({ length: CLONE_MAX_FILES }, (_, i) => `files/${i}`)
    const [ended, left, working] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" prefilledRepoPath="modules" />`,
      (s) =>
        Effect.gen(function* () {
          const end = yield* s.run("c")
          return [end, yield* s.fs.exists(`${s.working}/infra/files/0`), s.working] as const
        }),
      { remotes: { [REPO_URL]: { files: many } } },
      {
        served: (fs) => ({
          rm: (at, options) =>
            at.endsWith("/infra")
              ? Effect.fail(
                  new FileWriteError({
                    path: at,
                    cause: new Error(`EACCES: permission denied, unlink '${at}/files/0'`),
                  }),
                )
              : fs.rm(at, options),
        }),
      },
    )
    expect(messageOf(ended)).toBe(
      `The clone passed 100,000 files and folders, the most Runbooks takes for one clone. Runbooks could not remove ${working}/infra, so it is still there, in whole or in part: EACCES: permission denied, unlink '${working}/infra/files/0'. Delete it, then clone the repository into it yourself, run the block again and choose Use existing, which uses the folder as it is.`,
    )
    expect(left).toBe(true)
  })

  it("with no Repo Path, says to delete a clone past a bound it can't remove before either way round", async () => {
    const [ended, working] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
      (s) => Effect.all([s.run("c"), Effect.succeed(s.working)]),
      REMOTE,
      {
        served: (fs) => ({
          folderUse: (dir, bounds) =>
            dir.endsWith("/infra")
              ? Effect.succeed({ bytes: CLONE_MAX_BYTES + 1, entries: 0, tooLong: Option.none() })
              : fs.folderUse(dir, bounds),
          rm: (at, options) =>
            at.endsWith("/infra")
              ? Effect.fail(new FileWriteError({ path: at, cause: new Error("EBUSY") }))
              : fs.rm(at, options),
        }),
      },
    )
    expect(messageOf(ended)).toBe(
      `The clone passed 2 GiB, the most Runbooks takes for one clone. Runbooks could not remove ${working}/infra, so it is still there, in whole or in part: EBUSY. Delete it, then set Repo Path to the one folder you need, to clone less; or clone the repository into it yourself, run the block again and choose Use existing, which uses the folder as it is.`,
    )
  })

  it("says that a failed clone it can't remove is still there, whatever failed it", async () => {
    const [ended, working] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="https://github.com/acme/missing.git" />`,
      (s) => Effect.all([s.run("c"), Effect.succeed(s.working)]),
      REMOTE,
      {
        served: (fs) => ({
          rm: (at, options) =>
            at.endsWith("/missing")
              ? Effect.fail(new FileWriteError({ path: at, cause: new Error("EBUSY") }))
              : fs.rm(at, options),
        }),
      },
    )
    expect(messageOf(ended)).toStartWith("git could not clone https://github.com/acme/missing.git")
    expect(messageOf(ended)).toEndWith(
      ` Runbooks could not remove ${working}/missing, so it is still there, in whole or in part: EBUSY. Delete it yourself.`,
    )
  })

  it("stopped while it removes a clone past a bound, waits for the delete, and leaves nothing behind", async () => {
    const removing = Deferred.makeUnsafe<void>()
    const [ended, left] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" prefilledRepoPath="modules" />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.start("c")
          yield* Deferred.await(removing)
          return [yield* s.stop("c"), yield* isThere(s, "infra")] as const
        }),
      REMOTE,
      {
        served: (fs) => ({
          folderUse: (dir, bounds) =>
            dir.endsWith("/infra")
              ? Effect.succeed({ bytes: 0, entries: CLONE_MAX_FILES + 1, tooLong: Option.none() })
              : fs.folderUse(dir, bounds),
          rm: (at, options) =>
            at.endsWith("/infra")
              ? Deferred.succeed(removing, undefined).pipe(
                  Effect.andThen(Effect.sleep(200)),
                  Effect.andThen(fs.rm(at, options)),
                )
              : fs.rm(at, options),
        }),
      },
    )
    expect(ended).toMatchObject({ _tag: "Failed", error: { _tag: "TaskCancelled" } })
    expect(left).toBe(false)
  })

  it(`with Use existing takes a checkout of more than ${CLONE_MAX_FILES.toLocaleString("en-US")} files and folders: it measures only what it clones`, async () => {
    const [ended, spawns] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.fs.mkdir(`${s.working}/infra/files`, { recursive: true })
          for (let i = 0; i < CLONE_MAX_FILES; i++)
            yield* s.fs.writeFile(`${s.working}/infra/files/${i}`, "")
          expect((yield* s.ask("c", "use"))._tag).toBe("Started")
          return [yield* s.wait("c"), s.spawns.map((g) => g.args[0])] as const
        }),
      { ...REMOTE, checkouts: { infra: { remotes: { origin: REPO_URL } } } },
    )
    expect(ended).toEqual({ _tag: "Done", outcome: "success" })
    expect(spawns).not.toContain("clone")
  })
})

describe("the branch a GitClone checked out", () => {
  const branchesOf = (clones: ReadonlyArray<string>, world: World, local = false) => {
    branchesRead.length = 0
    const runbook = clones
      .flatMap((clone, i) => [clone, `<Reads id="r${i}" repository="c${i}" />`])
      .join("\n\n")
    return withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          for (const [i] of clones.entries()) {
            if (local) yield* s.fs.mkdir(`${s.working}/live${i}`, { recursive: true })
            expect(yield* s.run(`c${i}`)).toEqual({ _tag: "Done", outcome: "success" })
            expect(yield* s.run(`r${i}`)).toEqual({ _tag: "Done", outcome: "success" })
          }
          return [...branchesRead]
        }),
      world,
    )
  }

  it("is the remote's default branch for a clone that names no ref, the branch a ref names, and none for a tag", async () => {
    const world: World = {
      remotes: { [REPO_URL]: { files: ["main.tf"], defaultBranch: "trunk", tags: ["v1.2.0"] } },
    }
    expect(
      await branchesOf(
        [
          `<GitClone id="c0" title="Clone" prefilledUrl="${REPO_URL}" prefilledLocalPath="a" />`,
          `<GitClone id="c1" title="Clone" prefilledUrl="${REPO_URL}" prefilledRef="release/1.2" prefilledLocalPath="b" />`,
          `<GitClone id="c2" title="Clone" prefilledUrl="${REPO_URL}" prefilledRef="v1.2.0" prefilledLocalPath="c" />`,
        ],
        world,
      ),
    ).toEqual([Option.some("trunk"), Option.some("release/1.2"), Option.none()])
  })

  it("is the branch a local checkout is on, and none on a detached HEAD", async () => {
    expect(
      await branchesOf(
        [
          '<GitClone id="c0" title="Use it" prefilledRepoDir="live0" />',
          '<GitClone id="c1" title="Use it" prefilledRepoDir="live1" />',
        ],
        { checkouts: { live0: { branch: "feature/vpc" }, live1: { branch: "" } } },
        true,
      ),
    ).toEqual([Option.some("feature/vpc"), Option.none()])
  })

  it("is the branch a checkout already there is on, when the person chooses Use existing, and none on a detached HEAD", async () => {
    const used = []
    for (const branch of ["feature/vpc", ""]) {
      branchesRead.length = 0
      used.push(
        ...(await withSession(
          `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />\n\n<Reads id="r" repository="c" />`,
          (s) =>
            Effect.gen(function* () {
              yield* s.fs.mkdir(`${s.working}/infra`, { recursive: true })
              expect((yield* s.ask("c", "use"))._tag).toBe("Started")
              expect(yield* s.wait("c")).toEqual({ _tag: "Done", outcome: "success" })
              expect(yield* s.run("r")).toEqual({ _tag: "Done", outcome: "success" })
              return [...branchesRead]
            }),
          {
            ...REMOTE,
            checkouts: { infra: { branch, remotes: { origin: REPO_URL } } },
          },
        )),
      )
    }
    expect(used).toEqual([Option.some("feature/vpc"), Option.none()])
  })
})

describe("the files that already had uncommitted changes", () => {
  const READS = '\n\n<Reads id="r" repository="c" />'
  const LOCAL = `<GitClone id="c" title="Use it" prefilledRepoDir="infra" />${READS}`
  const URL = `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />${READS}`
  const CHANGES = ["?? notes.txt", " M main.tf", " D gone.tf", "A  .env"]
  const RECORDED = [
    { path: ".env", change: "created" },
    { path: "notes.txt", change: "created" },
    { path: "main.tf", change: "modified" },
    { path: "gone.tf", change: "deleted" },
  ] as const
  const SAID = [
    "4 files already had uncommitted changes. Set them aside now if they shouldn't go into a pull request.",
    "  .env (added)",
    "  notes.txt (added)",
    "  main.tf (modified)",
    "  gone.tf (deleted)",
  ]
  const UNKNOWN =
    "Runbooks couldn't tell which files here already had uncommitted changes, so a pull request won't ask before it takes them in."
  const there = (changes: Checkout["changes"] = CHANGES, commits = true): Checkout => ({
    commits,
    remotes: { origin: REPO_URL },
    ...(changes === undefined ? {} : { changes }),
  })
  const made = (s: Session) => s.fs.mkdir(`${s.working}/infra`, { recursive: true })
  const madeEmptyClone = (s: Session) =>
    Effect.gen(function* () {
      yield* s.fs.mkdir(`${s.working}/infra/.git`, { recursive: true })
      yield* s.fs.writeFile(`${s.working}/infra/.git/HEAD`, "ref: refs/heads/main\n")
      yield* s.fs.writeFile(
        `${s.working}/infra/.git/config`,
        `[remote "origin"]\n\turl = ${REPO_URL}\n`,
      )
    })
  const ran = (s: Session, choice?: "seed" | "delete" | "use") =>
    Effect.gen(function* () {
      const path = choice === "delete" || choice === "seed" ? `${s.working}/infra` : undefined
      if (path !== undefined) yield* s.ask("c")
      if (choice === undefined) yield* s.start("c")
      else expect((yield* s.ask("c", choice, path))._tag).toBe("Started")
      const end = yield* s.wait("c")
      earlierRead.length = 0
      yield* s.run("r")
      const view = yield* s.view("c")
      return {
        end,
        recorded: earlierRead[0],
        lines: view.log?.lines.map((line) => line.text) ?? [],
        found: view.findings as { readonly earlier?: number } | undefined,
      }
    })
  const said = (lines: ReadonlyArray<string>) => {
    const at = lines.findIndex((line) => line.includes("already had uncommitted"))
    return at < 0 ? [] : lines.slice(at, at + SAID.length)
  }

  it("records them the first time a folder that was there is used, by each way, logs each, and counts them on the card of the ways that have one", async () => {
    for (const [runbook, choice, commits, earlier] of [
      [URL, "use", true, undefined],
      [LOCAL, undefined, true, 4],
      [URL, "seed", false, 4],
    ] as const) {
      const used = await withSession(
        runbook,
        (s) => Effect.andThen(commits ? made(s) : madeEmptyClone(s), ran(s, choice)),
        { ...REMOTE, checkouts: { infra: there(CHANGES, commits) } },
      )
      expect(used.end).toEqual({ _tag: "Done", outcome: "success" })
      expect(used.recorded).toEqual({ files: RECORDED })
      expect(said(used.lines)).toEqual(SAID)
      expect(used.found?.earlier).toBe(earlier)
    }
  })

  it("keeps the record whole on a run again or after a Reset, counting and naming only those still uncommitted, and adds none", async () => {
    for (const reset of [false, true]) {
      const checkout = there()
      const used = await withSession(
        LOCAL,
        (s) =>
          Effect.gen(function* () {
            yield* made(s)
            yield* ran(s)
            Object.assign(checkout, { changes: [" M notes.txt", " M main.tf", "?? later.txt"] })
            if (reset) yield* s.client.ResetBlock({ session: s.session, block: blockId("c") })
            return yield* ran(s)
          }),
        { checkouts: { infra: checkout } },
      )
      expect(used.recorded).toEqual({ files: RECORDED })
      expect(said(used.lines)).toEqual([
        "2 files already had uncommitted changes. Set them aside now if they shouldn't go into a pull request.",
        "  main.tf (modified)",
        "  notes.txt (modified)",
      ])
      expect(used.found?.earlier).toBe(2)
    }
  })

  it("keeps in the record the files git no longer lists, such as stashed ones, and counts none", async () => {
    const checkout = there([" M main.tf", "?? notes.txt"])
    const used = await withSession(
      LOCAL,
      (s) =>
        Effect.gen(function* () {
          yield* made(s)
          yield* ran(s)
          Object.assign(checkout, { changes: [] })
          return yield* ran(s)
        }),
      { checkouts: { infra: checkout } },
    )
    expect(used.recorded).toEqual({
      files: [
        { path: "notes.txt", change: "created" },
        { path: "main.tf", change: "modified" },
      ],
    })
    expect(said(used.lines)).toEqual([])
    expect(used.found).not.toHaveProperty("earlier")
  })

  it("records none for a clone it made, fresh or in place of a folder, nor for Use existing over it", async () => {
    for (const first of [undefined, "delete"] as const) {
      const [fresh, used] = await withSession(
        URL,
        (s) =>
          Effect.gen(function* () {
            if (first === "delete") yield* made(s)
            const clone = yield* ran(s, first)
            return [clone, yield* ran(s, "use")] as const
          }),
        { ...REMOTE, checkouts: { infra: there() } },
      )
      for (const each of [fresh, used]) {
        expect(each.end).toEqual({ _tag: "Done", outcome: "success" })
        expect(each.recorded).toEqual({ files: [] })
        expect(said(each.lines)).toEqual([])
      }
    }
  })

  it("says and counts nothing when a folder that was there has none", async () => {
    const used = await withSession(LOCAL, (s) => Effect.andThen(made(s), ran(s)), {
      checkouts: { infra: there([]) },
    })
    expect(used.recorded).toEqual({ files: [] })
    expect(said(used.lines)).toEqual([])
    expect(used.found).not.toHaveProperty("earlier")
  })

  it("warns and records nothing when git can't say at the first use, and keeps what is recorded when it can't later", async () => {
    const unread = await withSession(LOCAL, (s) => Effect.andThen(made(s), ran(s)), {
      checkouts: { infra: there("fails") },
    })
    expect(unread.end).toEqual({ _tag: "Done", outcome: "warning" })
    expect(unread.recorded).toBeUndefined()
    expect(unread.lines).toContain(UNKNOWN)

    const checkout = there()
    const later = await withSession(
      LOCAL,
      (s) =>
        Effect.gen(function* () {
          yield* made(s)
          yield* ran(s)
          Object.assign(checkout, { changes: "fails" })
          return yield* ran(s)
        }),
      { checkouts: { infra: checkout } },
    )
    expect(later.end).toEqual({ _tag: "Done", outcome: "success" })
    expect(later.recorded).toEqual({ files: RECORDED })
    expect(later.lines).not.toContain(UNKNOWN)
  })
})

describe("a local checkout", () => {
  const LOCAL = '<GitClone id="c" title="Use it" prefilledRepoDir="infra-live" />'
  const made = (s: Session, folder = "infra-live") =>
    s.fs.mkdir(`${s.working}/${folder}`, { recursive: true })

  it("uses a checkout in the working folder: no clone, and the outputs from its origin", async () => {
    const [ended, outputs, spawns, working] = await withSession(
      LOCAL,
      (s) =>
        Effect.gen(function* () {
          yield* made(s)
          const end = yield* s.run("c")
          return [end, yield* s.outputs("c"), s.spawns, s.working] as const
        }),
      {
        checkouts: {
          "infra-live": {
            files: ["a.tf"],
            remotes: { upstream: "x", origin: "git@github.com:acme/live.git" },
          },
        },
      },
    )
    expect(ended).toEqual({ _tag: "Done", outcome: "success" })
    expect(spawns[0]?.args).toEqual(["--version"])
    expect(spawns.map((g) => g.args[0])).not.toContain("clone")
    expect(outputs).toEqual(
      shown({
        clone_path: `${working}/infra-live`,
        repo_owner: "acme",
        repo_name: "live",
      }),
    )
  })

  it("finds, for its done view, how many files the checkout tracks, its folder, and its remote without a token, and that it is a local checkout, with no remote when it has none", async () => {
    const [found, working] = await withSession(
      [LOCAL, '<GitClone id="bare" title="Use it" prefilledRepoDir="scratch" />'].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* made(s)
          yield* made(s, "scratch")
          yield* s.run("c")
          expect(yield* s.run("bare")).toEqual({ _tag: "Done", outcome: "success" })
          const lines = []
          for (const id of ["c", "bare"])
            lines.push(...((yield* s.view(id)).log?.lines ?? []).map(({ text }) => text))
          expect(lines).toContain(
            `Using the checkout at ${s.working}/infra-live: 2 files, from https://gitlab.example.com/acme/live.git.`,
          )
          expect(lines).toContain(
            `Using the checkout at ${s.working}/scratch: 1 file, which has no remote.`,
          )
          return [
            [(yield* s.view("c")).findings, (yield* s.view("bare")).findings],
            s.working,
          ] as const
        }),
      {
        checkouts: {
          "infra-live": {
            files: ["a.tf", "b.tf"],
            remotes: { origin: `https://oauth2:${TOKEN}@gitlab.example.com/acme/live.git` },
          },
          scratch: { files: ["a.tf"] },
        },
      },
    )
    expect(found).toEqual([
      {
        files: 2,
        path: `${working}/infra-live`,
        inWorkingFolder: "infra-live",
        local: { remote: "https://gitlab.example.com/acme/live.git" },
      },
      { files: 1, path: `${working}/scratch`, inWorkingFolder: "scratch", local: {} },
    ])
    expect(JSON.stringify(found)).not.toContain(TOKEN)
  })

  it("reads the owner and name from its first remote when it has no origin, and gives them empty with none", async () => {
    const outputs = await withSession(
      [LOCAL, '<GitClone id="bare" title="Use it" prefilledRepoDir="scratch" />'].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* made(s)
          yield* made(s, "scratch")
          yield* s.run("c")
          yield* s.run("bare")
          return [yield* s.outputs("c"), yield* s.outputs("bare")] as const
        }),
      {
        checkouts: {
          "infra-live": { remotes: { fork: "https://gitlab.com/group/sub/live.git" } },
          scratch: {},
        },
      },
    )
    expect(outputs[0]).toMatchObject({
      repo_owner: { value: "group/sub" },
      repo_name: { value: "live" },
    })
    expect(outputs[1]).toMatchObject({ repo_owner: { value: "" }, repo_name: { value: "" } })
  })

  it("never returns a token embedded in the remote URL", async () => {
    const [ended, outputs, log] = await withSession(
      [LOCAL, '<GitClone id="fork" title="Use it" prefilledRepoDir="fork" />'].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* made(s)
          yield* made(s, "fork")
          const ends = [yield* s.run("c"), yield* s.run("fork")]
          const logs = [
            ...((yield* s.view("c")).log?.lines ?? []),
            ...((yield* s.view("fork")).log?.lines ?? []),
          ]
          return [ends, [yield* s.outputs("c"), yield* s.outputs("fork")], logs] as const
        }),
      {
        checkouts: {
          "infra-live": {
            remotes: { origin: `https://oauth2:${TOKEN}@gitlab.example.com/acme/infra.git` },
          },
          fork: {
            remotes: { upstream: `https://x-access-token:${TOKEN}@github.com/acme/infra.git` },
          },
        },
      },
    )
    expect(ended).toEqual([
      { _tag: "Done", outcome: "success" },
      { _tag: "Done", outcome: "success" },
    ])
    expect(outputs).toMatchObject([
      { repo_owner: { value: "acme" }, repo_name: { value: "infra" } },
      { repo_owner: { value: "acme" }, repo_name: { value: "infra" } },
    ])
    expect(JSON.stringify([ended, outputs, log])).not.toContain(TOKEN)
  })

  it.each(["origin", "fork"])(
    "reads no owner or name where the address of %s has two lines",
    async (remote) => {
      const outputs = await withSession(
        LOCAL,
        (s) =>
          Effect.gen(function* () {
            yield* made(s)
            yield* s.run("c")
            return yield* s.outputs("c")
          }),
        {
          checkouts: {
            "infra-live": {
              remotes: { [remote]: "git@github.com:acme/live.git\n@[evil.example]:x" },
            },
          },
        },
      )
      expect(outputs).toMatchObject({ repo_owner: { value: "" }, repo_name: { value: "" } })
    },
  )

  it("reads git's version past a flood of warnings on standard error", async () => {
    const ended = await withSession(
      LOCAL,
      (s) =>
        Effect.gen(function* () {
          yield* made(s)
          return yield* s.run("c")
        }),
      {
        versionStderr: Array.from(
          { length: COLLECTED_OUTPUT_BOUNDS.lines + 1 },
          (_, i) => `warning: ${i}`,
        ),
        checkouts: { "infra-live": { remotes: { origin: "git@github.com:acme/live.git" } } },
      },
    )
    expect(ended).toEqual({ _tag: "Done", outcome: "success" })
  })

  it("refuses a git older than 2.38, or one whose version it can't read, before any git looks at the folder", async () => {
    for (const [version, message] of [
      [
        "git version 2.37.3",
        "Runbooks needs Git 2.38 or later, and found Git 2.37.3. Update Git and try again.",
      ],
      [
        "git version 2.30.0.windows.1",
        "Runbooks needs Git 2.38 or later, and found Git 2.30.0. Update Git and try again.",
      ],
      [
        "git: unknown version",
        "Runbooks needs Git 2.38 or later, and could not read the version of the git it found.",
      ],
    ] as const) {
      const [ended, spawns] = await withSession(
        LOCAL,
        (s) =>
          Effect.gen(function* () {
            yield* made(s)
            return [yield* s.run("c"), s.spawns.map((g) => g.args)] as const
          }),
        { version, checkouts: { "infra-live": {} } },
      )
      expect(ended?._tag, version).toBe("Failed")
      expect(messageOf(ended), version).toBe(message)
      expect(spawns, version).toEqual([["--version"]])
    }
  })

  it("runs every git with the settings that keep a checkout's own config from running a command", async () => {
    const spawns = await withSession(
      LOCAL,
      (s) => Effect.andThen(made(s), Effect.as(s.run("c"), s.spawns)),
      { checkouts: { "infra-live": { remotes: { origin: REPO_URL } } } },
    )
    expect(spawns.length).toBeGreaterThanOrEqual(5)
    for (const { args, env } of spawns) {
      expect(lastValue(env, "core.fsmonitor"), args.join(" ")).toBe("false")
      expect(lastValue(env, "safe.bareRepository"), args.join(" ")).toBe("explicit")
    }
  })

  it("runs the checkout's git with no hook, filter or credential helper its own config names", async () => {
    const spawns = await withSession(
      LOCAL,
      (s) => Effect.andThen(made(s), Effect.as(s.run("c"), s.spawns)),
      {
        checkouts: {
          "infra-live": {
            remotes: { origin: REPO_URL },
            config: [
              ["global", "user.name", "You"],
              ["local", "core.hookspath", ".githooks"],
              ["local", "filter.planted.clean", "./clean.sh"],
              ["local", "credential.helper", "!./helper.sh"],
            ],
          },
        },
      },
    )
    const read = spawns.findIndex((g) => g.args[0] === "config")
    const first = spawns.findIndex((g) => g.args[0] === "-C")
    expect(read).toBeGreaterThanOrEqual(0)
    expect(spawns[read]?.cwd).toEndWith("/infra-live")
    expect(read).toBeLessThan(first)
    const inside = spawns.filter((g) => g.args[0] === "-C")
    expect(inside.length).toBeGreaterThanOrEqual(4)
    for (const { args, env } of inside) {
      expect(lastValue(env, "core.hooksPath"), args.join(" ")).toBe("/dev/null")
      expect(lastValue(env, "filter.planted.clean"), args.join(" ")).toBe("")
      expect(lastValue(env, "filter.planted.required"), args.join(" ")).toBe("true")
      expect(lastValue(env, "credential.helper"), args.join(" ")).toBe("")
    }
  })

  it("refuses a folder that isn't there, a file, a folder that is no checkout, and one inside a checkout", async () => {
    for (const [setup, checkout, message] of [
      ["none", {}, "There is no folder infra-live in the session's working folder"],
      ["file", {}, "infra-live is a file, not a checkout's folder."],
      [
        "folder",
        { repository: false },
        "infra-live is not a git checkout: git finds no repository there.",
      ],
      ["folder", { top: "infra" }, "infra-live is a folder inside the checkout at"],
      [
        "folder",
        { config: "unreadable" },
        "Runbooks can't run git in infra-live: git config --list failed there (exit 128): fatal: bad config line 1 in file .git/config.",
      ],
      [
        "folder",
        { index: "unreadable" },
        "Runbooks can't run git in infra-live: git ls-files failed there (exit 128): fatal: index file corrupt.",
      ],
      [
        "folder",
        { enterable: false },
        "Runbooks can't run git in infra-live: it can't open the folder it runs in: /work/",
      ],
    ] as const) {
      const ended = await withSession(
        LOCAL,
        (s) =>
          Effect.gen(function* () {
            if (setup === "folder") yield* made(s)
            if (setup === "file") yield* s.fs.writeFile(`${s.working}/infra-live`, "")
            return yield* s.run("c")
          }),
        { checkouts: { "infra-live": checkout } },
      )
      expect(ended, message).toMatchObject({
        _tag: "Failed",
        error: { message: expect.stringContaining(message) },
      })
    }
  })

  it("ends with one full stop git's words, which end in one, about a folder git can't start in", async () => {
    const ended = await withSession(LOCAL, (s) => Effect.andThen(made(s), s.run("c")), {
      checkouts: {
        "infra-live": { config: "unreadable", gitSays: "fatal: the config is unreadable." },
      },
    })
    expect(messageOf(ended)).toBe(
      "Runbooks can't run git in infra-live: git config --list failed there (exit 128): fatal: the config is unreadable.",
    )
  })

  it("says where Runbooks stops in a checkout's gitlinks, and not that git failed", async () => {
    for (const [gitlinks, says] of [
      [
        Array.from({ length: MAX_GITLINKS + 1 }, (_, i) => `g${i}`),
        [
          `Runbooks can't run git in infra-live: Runbooks reads the config of at most ${MAX_GITLINKS} gitlinks in a work tree, nested ones included, and /work/`,
        ],
      ],
      [
        ['"vendor\\377"'],
        [
          "Runbooks can't run git in infra-live: The index of /work/",
          `lists a submodule at "vendor\\377" (as git ls-files prints it), a path that isn't UTF-8 text.`,
          "Rename the submodule to a UTF-8 path, or use a checkout without it.",
        ],
      ],
    ] as const) {
      const ended = await withSession(LOCAL, (s) => Effect.andThen(made(s), s.run("c")), {
        checkouts: { "infra-live": { gitlinks } },
      })
      const message = ended?._tag === "Failed" ? messageOf(ended) : ""
      for (const part of says) expect(message).toContain(part)
      expect(message).not.toContain("failed there")
    }
  })

  it("names the checkout's folder and a submodule's path in where it stops at the gitlinks by their code points", async () => {
    const folder = "in\u202Efra"
    for (const [gitlinks, says] of [
      [
        Array.from({ length: MAX_GITLINKS + 1 }, (_, i) => `g${i}`),
        [
          "Runbooks can't run git in in<U+202E>fra: Runbooks reads the config of at most",
          "<U+202E>fra holds more.",
        ],
      ],
      [
        ["vendor\u202E\u200Bx"],
        [
          "The index of /work/",
          "in<U+202E>fra lists a submodule at vendor<U+202E><U+200B>x (as git ls-files prints it), a form of path",
        ],
      ],
    ] as const) {
      const ended = await withSession(
        `<GitClone id="c" title="Use it" prefilledRepoDir={"${folder}"} />`,
        (s) => Effect.andThen(made(s, folder), s.run("c")),
        { checkouts: { [folder]: { gitlinks } } },
      )
      const message = ended?._tag === "Failed" ? messageOf(ended) : ""
      for (const part of says) expect(message).toContain(part)
      expectNamed(message)
    }
  })

  it("refuses a checkout it can't read, naming the system's reason as a message names a path", async () => {
    for (const [served, checkout] of [
      [
        (fs: FileSystemShape) => ({
          stat: (at: string) =>
            at.endsWith("/infra-live")
              ? Effect.fail(new FileReadError({ path: at, cause: new Error(REASON) }))
              : fs.stat(at),
        }),
        {},
      ],
      [
        (fs: FileSystemShape) => ({
          realpath: (at: string) =>
            at.endsWith("/infra")
              ? Effect.fail(new FileReadError({ path: at, cause: new Error(REASON) }))
              : fs.realpath(at),
        }),
        { top: "infra" },
      ],
    ] as const) {
      const ended = await withSession(
        LOCAL,
        (s) => Effect.andThen(made(s), s.run("c")),
        { checkouts: { "infra-live": checkout } },
        { served },
      )
      expect(ended?._tag).toBe("Failed")
      expect(messageOf(ended)).toEndWith(`: ${SHOWN_REASON}`)
      expectNamed(messageOf(ended))
    }
  })

  it("refuses a checkout it can't read, saying why, never as absent", async () => {
    const inWorking =
      /^Runbooks can't read infra-live in the session's working folder \(\/work\/[^/]+\/infra-live\): permission denied$/
    for (const [unreadable, checkout, message] of [
      [{ call: "stat", name: "infra-live" }, {}, inWorking],
      [{ call: "realpath", name: "infra-live" }, {}, inWorking],
      [
        { call: "realpath", name: "infra" },
        { top: "infra" },
        /^Runbooks can't read the top folder of the checkout infra-live is in, \/work\/[^/]+\/infra: permission denied$/,
      ],
    ] as const) {
      const ended = await withSession(
        LOCAL,
        (s) => Effect.andThen(made(s), s.run("c")),
        { checkouts: { "infra-live": checkout } },
        { unreadable },
      )
      expect(ended, `${unreadable.call} ${unreadable.name}`).toMatchObject({
        _tag: "Failed",
        error: { message: expect.stringMatching(message) },
      })
    }
  })

  it("fails a checkout with no commits, and leaves it where it is", async () => {
    const [ended, there] = await withSession(
      LOCAL,
      (s) =>
        Effect.gen(function* () {
          yield* made(s)
          return [yield* s.run("c"), yield* s.fs.exists(`${s.working}/infra-live`)] as const
        }),
      { checkouts: { "infra-live": { commits: false } } },
    )
    expect(ended).toMatchObject({
      _tag: "Failed",
      error: { message: expect.stringContaining("The repository has no commits yet.") },
    })
    expect(there).toBe(true)
  })

  it("fails a checkout a person names outside the working folder, with no git run, and points a full path at Adopt Checkout", async () => {
    const [ended, spawns] = await withSession(LOCAL, (s) =>
      Effect.gen(function* () {
        yield* s.set("c", { localCheckout: "../infra-live" })
        return [yield* s.run("c"), s.spawns.length] as const
      }),
    )
    expect(ended).toMatchObject({ _tag: "Failed", error: { _tag: "PathOutsideRoot" } })
    expect(spawns).toBe(0)
    for (const written of [
      "/Users/you/dev/infra-live",
      "\\\\server\\share\\infra",
      "C:\\dev\\infra",
    ]) {
      const [asked, view, ran] = await withSession(LOCAL, (s) =>
        Effect.gen(function* () {
          yield* s.set("c", { localCheckout: written })
          return [yield* s.ask("c"), yield* s.view("c"), s.spawns.length] as const
        }),
      )
      expect(asked, written).toMatchObject({ _tag: "Refused", reason: { _tag: "NeedsInput" } })
      const error = view.fields?.find((f) => f.name === "localCheckout")?.error ?? ""
      for (const part of [
        "Local Checkout is a folder in the session's working folder, relative to it",
        "choose Clone, and set Adopt Checkout, in Additional Settings, to its full path.",
      ])
        expect(error, written).toContain(part)
      expect(ran, written).toBe(0)
    }
    const fine = await withSession(LOCAL, (s) =>
      Effect.gen(function* () {
        yield* s.set("c", { localCheckout: "infra-live" })
        return (yield* s.view("c")).fields?.find((f) => f.name === "localCheckout")?.error
      }),
    )
    expect(fine).toBeUndefined()
  })

  it("stops the git that counts its files when its run is stopped", async () => {
    const counts = (args: ReadonlyArray<string>) => args[2] === "ls-files" && args.length === 3
    const [ended, killed] = await withSession(
      LOCAL,
      (s) =>
        Effect.gen(function* () {
          yield* made(s)
          yield* s.start("c")
          while (!s.spawns.some((g) => counts(g.args))) yield* Effect.sleep(5)
          return [yield* s.stop("c"), s.killed()] as const
        }),
      { checkouts: { "infra-live": { files: "hangs" } } },
    )
    expect(ended).toMatchObject({ _tag: "Failed", error: { _tag: "TaskCancelled" } })
    expect(killed.filter(counts)).toHaveLength(1)
  })
})

describe("adopting a checkout", () => {
  const MINE = "/home/me/src/infra"
  const ADOPT = `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`
  const adoptable = (checkout: Checkout = {}, world: World = {}): World => ({
    remotes: { [MINE]: { files: ["README.md", "main.tf"] } },
    checkouts: {
      [MINE]: {
        files: ["README.md", "main.tf"],
        remotes: { origin: "https://you:secret@github.com/acme/infra" },
        ...checkout,
      },
    },
    ...world,
  })
  const madeMine = (s: Session) => s.fs.mkdir(MINE, { recursive: true })
  const adopt = (s: Session, source = MINE, choice?: "delete") =>
    Effect.gen(function* () {
      yield* madeMine(s)
      yield* s.set("c", { adoptCheckout: source })
      expect((yield* s.ask("c", choice))._tag).toBe("Started")
      const end = yield* s.wait("c")
      return [end, (yield* s.view("c")).log?.lines.map((l) => l.text) ?? []] as const
    })

  it("says what git said where it can't list the files the clone lacks", async () => {
    const [[end]] = await withSession(ADOPT, (s) => Effect.all([adopt(s)]), {
      ...adoptable(),
      checkouts: {
        ...adoptable().checkouts,
        infra: {
          fails: {
            "ls-files --deleted": { exit: 128, said: ["fatal: index file corrupt"] },
          },
        },
      },
    })
    expect(messageOf(end)).toStartWith(
      `Runbooks could not check that the clone of ${MINE} checked out every file`,
    )
    expect(messageOf(end)).toEndWith("git ls-files --deleted failed:\nfatal: index file corrupt")
  })

  it("clones the checkout's commits into the folder with no network, then points the clone's origin at the checkout's, and gives a clone's outputs from Git URL", async () => {
    const asked: Array<string> = []
    const [[end, log], outputs, spawns, working] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" env={${JSON.stringify({ GITHUB_TOKEN: TOKEN })}} />`,
      (s) =>
        Effect.gen(function* () {
          return [yield* adopt(s), yield* s.outputs("c"), s.spawns, s.working] as const
        }),
      adoptable({ changes: [" M main.tf", "?? notes.txt"] }),
      {
        github: {
          getRepo: (token) =>
            Effect.sync(() => asked.push(token)).pipe(
              Effect.flatMap(() => Effect.die("no ids to ask")),
            ),
        },
      },
    )
    expect(end).toEqual({ _tag: "Done", outcome: "success" })
    expect(asked).toEqual([])
    const folder = `${working}/infra`
    const inside = spawns.filter((g) => g.args[1] === folder).map((g) => g.args)
    expect(spawns.find((g) => g.args[0] === "clone")?.args).toEqual([
      "clone",
      "--progress",
      "--no-local",
      "--origin",
      "origin",
      "--no-checkout",
      "--",
      MINE,
      folder,
    ])
    expect(inside.slice(0, 2)).toEqual([
      ["-C", folder, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
      ["-C", folder, "checkout"],
    ])
    expect(inside).toContainEqual([
      "-C",
      folder,
      "remote",
      "set-url",
      "--",
      "origin",
      "https://github.com/acme/infra",
    ])
    expect(outputs).toEqual(
      shown({
        clone_path: folder,
        repo_owner: "acme",
        repo_name: "infra",
      }),
    )
    expect(log).toContain(
      `Adopting the checkout at ${MINE}, a checkout of ${REPO_URL}: cloning its commits into ${folder}, with no network. 2 files changed or not tracked there aren't cloned: they stay there.`,
    )
    expect(log).toContain(
      "Pointing the clone's origin at https://github.com/acme/infra, the checkout's remote origin.",
    )
    expect(log).toContain("Clone complete: 2 files.")
    expect(loginsIn(spawns)).toEqual([])
    expect(log.join("\n")).not.toContain("with the token")
  })

  describe("takes a clone of the checkout past 2 GiB and 100,000 files and folders, and stops it only at 10 minutes", () => {
    const pastBoth = {
      testClock: true as const,
      served: (fs: FileSystemShape): Partial<FileSystemShape> => ({
        folderUse: (dir, bounds) =>
          dir.endsWith("/infra")
            ? Effect.succeed({
                bytes: CLONE_MAX_BYTES + 1,
                entries: CLONE_MAX_FILES + 1,
                tooLong: Option.none(),
              })
            : fs.folderUse(dir, bounds),
      }),
    }

    it("as git ends", async () => {
      const [[end], left] = await withSession(
        ADOPT,
        (s) => Effect.all([adopt(s), isThere(s, "infra")]),
        adoptable(),
        pastBoth,
      )
      expect(end).toEqual({ _tag: "Done", outcome: "success" })
      expect(left).toBe(true)
    })

    it(`while git runs, until ${CLONE_DEADLINE_MS / 60_000} minutes, when it stops git and removes the clone`, async () => {
      const [before, ended, killed, left] = await withSession(
        ADOPT,
        (s) =>
          Effect.gen(function* () {
            yield* madeMine(s)
            yield* s.set("c", { adoptCheckout: MINE })
            expect((yield* s.ask("c"))._tag).toBe("Started")
            for (let turn = 0; turn < 500 && !s.spawns.some((g) => g.args[0] === "clone"); turn++)
              yield* Effect.yieldNow
            const settledStatus = Effect.gen(function* () {
              for (let turn = 0; turn < 500; turn++) yield* Effect.yieldNow
              return yield* s.status("c")
            })
            yield* TestClock.adjust(CLONE_DEADLINE_MS - 1)
            const running = yield* settledStatus
            yield* TestClock.adjust(1)
            return [running, yield* settledStatus, s.killed(), yield* isThere(s, "infra")] as const
          }),
        adoptable({}, { hangs: true }),
        pastBoth,
      )
      expect(before).toEqual({ _tag: "Running" })
      expect(ended).toMatchObject({
        _tag: "Failed",
        error: { _tag: "TaskTimedOut", afterMillis: CLONE_DEADLINE_MS },
      })
      expect(killed.map((args) => args[0])).toContain("clone")
      expect(left).toBe(false)
    })

    it("where a clone from Git URL past them fails, as its remote's size is unknown", async () => {
      const [ended, left] = await withSession(
        ADOPT,
        (s) => Effect.all([s.run("c"), isThere(s, "infra")]),
        REMOTE,
        pastBoth,
      )
      expect(messageOf(ended)).toStartWith(
        "The clone passed 2 GiB, the most Runbooks takes for one clone.",
      )
      expect(left).toBe(false)
    })
  })

  it("with Repo Path clones the checkout with no checkout, then sets the folder and checks out in the clone, with no filter the checkout's config names turned off there", async () => {
    const [[end], spawns, working] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" prefilledRepoPath="modules/vpc" />`,
      (s) => Effect.all([adopt(s), Effect.succeed(s.spawns), Effect.succeed(s.working)]),
      adoptable({ config: [["local", "filter.planted.smudge", "./smudge.sh"]] }),
    )
    expect(end).toEqual({ _tag: "Done", outcome: "success" })
    const folder = `${working}/infra`
    const made = spawns.filter((g) => g.args[0] === "clone" || g.args[1] === folder)
    expect(
      made.map((g) => [
        g.args.slice(0, 4).join(" "),
        lastValue(g.env, "filter.planted.required") ?? "",
      ]),
    ).toEqual([
      ["clone --progress --no-local --origin", ""],
      [`-C ${folder} sparse-checkout set`, ""],
      [`-C ${folder} rev-parse --verify`, ""],
      [`-C ${folder} checkout`, ""],
      [`-C ${folder} remote set-url`, ""],
      [`-C ${folder} rev-parse --verify`, ""],
      [`-C ${folder} ls-files --deleted`, ""],
      [`-C ${folder} ls-files`, ""],
      [`-C ${folder} branch --show-current`, ""],
    ])
  })

  it("says how many changes stay in the checkout: one, none, or that git couldn't tell", async () => {
    const said = []
    for (const changes of [["?? notes.txt"], [], "fails" as const]) {
      const [[, log]] = await withSession(
        ADOPT,
        (s) => Effect.all([adopt(s)]),
        adoptable({ changes }),
      )
      said.push(log.find((line) => line.startsWith("Adopting"))?.replace(/^.*no network\. /, ""))
    }
    expect(said).toEqual([
      "1 file changed or not tracked there isn't cloned: it stays there.",
      "Nothing in it changed since its last commit.",
      "Changes not committed there, if any, aren't cloned: they stay there.",
    ])
  })

  it("stops a status of the checkout that doesn't end in time, as one reading a FIFO doesn't, and adopts all the same", async () => {
    const status = (args: ReadonlyArray<string>) => args[1] === MINE && args.includes("status")
    const [[end, log], killed] = await withSession(
      ADOPT,
      (s) =>
        Effect.gen(function* () {
          yield* madeMine(s)
          yield* s.set("c", { adoptCheckout: MINE })
          expect((yield* s.ask("c"))._tag).toBe("Started")
          // Until the status has started, then a second short of its limit: it still runs.
          for (let turn = 0; turn < 500 && !s.spawns.some((g) => status(g.args)); turn++)
            yield* Effect.yieldNow
          yield* TestClock.adjust(QUERY_TIMEOUT_MS - 1_000)
          expect(s.killed().some(status)).toBe(false)
          yield* TestClock.adjust(1_000)
          const ended = yield* s.wait("c")
          return [
            [ended, (yield* s.view("c")).log?.lines.map((l) => l.text) ?? []] as const,
            s.killed(),
          ] as const
        }),
      adoptable({ changes: "hangs" }),
      { testClock: true },
    )
    expect(end).toEqual({ _tag: "Done", outcome: "success" })
    expect(killed.some(status)).toBe(true)
    expect(log.find((line) => line.startsWith("Adopting"))).toContain(
      "Changes not committed there, if any, aren't cloned: they stay there.",
    )
  })

  it("points the clone's origin at the remote that names Git URL's repository, the checkout's origin first, never at another the checkout's origin names", async () => {
    const pointed = []
    for (const remotes of [
      { origin: "https://github.com/you/infra", upstream: "git@github.com:acme/infra.git" },
      { fork: "https://github.com/you/infra", upstream: "git@github.com:acme/infra.git" },
      { origin: "/home/me/src/mirror", upstream: "git@github.com:acme/infra.git" },
      { upstream: "git@github.com:acme/infra.git", origin: "https://github.com/acme/infra" },
    ]) {
      const [, spawns] = await withSession(
        ADOPT,
        (s) => Effect.all([adopt(s), Effect.sync(() => s.spawns.map((g) => g.args))]),
        adoptable({ remotes }),
      )
      pointed.push(spawns.find((args) => args.includes("set-url"))?.at(-1))
    }
    expect(pointed).toEqual([
      "git@github.com:acme/infra.git",
      "git@github.com:acme/infra.git",
      "git@github.com:acme/infra.git",
      "https://github.com/acme/infra",
    ])
  })

  it("refuses a checkout whose remote's address can't be kept as it reads, and points no clone's origin anywhere", async () => {
    const url = "git@myalias:org/repo#1"
    const [[end], spawns] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${url}" />`,
      (s) => Effect.all([adopt(s), Effect.sync(() => s.spawns.map((g) => g.args))]),
      adoptable({ remotes: { origin: "myalias:org/repo#1" } }),
    )
    expect(messageOf(end)).toBe(
      `Runbooks can't adopt ${MINE}: the address of origin is a short ssh address with no user and has a # or ? in it, so Runbooks can't take out of it what may be a secret. Write that address with its user, such as git@host:org/repo, or empty Adopt Checkout to clone from Git URL.`,
    )
    expect(spawns.filter((args) => args.includes("set-url") || args[0] === "clone")).toEqual([])
  })

  it("refuses a checkout whose links it can't follow, naming the system's reason as a message names a path", async () => {
    const [[end]] = await withSession(ADOPT, (s) => Effect.all([adopt(s)]), adoptable(), {
      served: (fs) => ({
        canonicalPath: (at) =>
          at === MINE
            ? Effect.fail(new FileReadError({ path: at, cause: REASON }))
            : fs.canonicalPath(at),
      }),
    })
    expect(messageOf(end)).toEndWith(`: ${SHOWN_REASON}`)
    expectNamed(messageOf(end))
  })

  it("refuses a checkout whose packs it can't list, naming the system's reason as a message names a path", async () => {
    const [[end]] = await withSession(
      ADOPT,
      (s) =>
        Effect.gen(function* () {
          yield* s.fs.mkdir(`${MINE}/.git/objects/pack`, { recursive: true })
          return [yield* adopt(s)] as const
        }),
      adoptable(),
      {
        served: (fs) => ({
          readdir: (at) =>
            at.endsWith("/.git/objects/pack")
              ? Effect.fail(new FileReadError({ path: at, cause: new Error(REASON) }))
              : fs.readdir(at),
        }),
      },
    )
    expect(messageOf(end)).toBe(
      `Runbooks could not look for a partial clone's packs in ${MINE}: ${SHOWN_REASON}`,
    )
    expectNamed(messageOf(end))
  })

  it("refuses a checkout whose path's links it can't follow, as it can't tell the clone stays out of it", async () => {
    const [[end], spawns] = await withSession(
      ADOPT,
      (s) => Effect.all([adopt(s), Effect.sync(() => s.spawns.length)]),
      adoptable(),
      {
        served: (fs) => ({
          canonicalPath: (at) =>
            at === MINE
              ? Effect.fail(new FileReadError({ path: at, cause: "too many links" }))
              : fs.canonicalPath(at),
        }),
      },
    )
    expect(messageOf(end)).toContain(`Runbooks can't follow the links in ${MINE}`)
    expect(messageOf(end)).toContain("so it can't tell that the clone stays out of the checkout")
    expect(spawns).toBe(0)
  })

  it("runs each git in the checkout with no hook, filter or credential helper its config names, and the clone, and each git in it, as a clone from Git URL's", async () => {
    const [[end], spawns, working] = await withSession(
      ADOPT,
      (s) => Effect.all([adopt(s), Effect.succeed(s.spawns), Effect.succeed(s.working)]),
      adoptable({
        config: [
          ["local", "core.hookspath", ".githooks"],
          ["local", "filter.planted.smudge", "./smudge.sh"],
          ["local", "credential.helper", "!./helper.sh"],
        ],
      }),
    )
    expect(end).toEqual({ _tag: "Done", outcome: "success" })
    const read = spawns.findIndex((g) => g.args[0] === "config")
    expect(spawns[read]?.cwd).toBe(MINE)
    expect(read).toBeLessThan(spawns.findIndex((g) => g.args[1] === MINE))
    const reading = spawns.filter((g) => g.args[1] === MINE)
    expect(reading.length).toBeGreaterThanOrEqual(6)
    for (const { args, env } of reading) {
      expect(lastValue(env, "core.fsmonitor"), args.join(" ")).toBe("false")
      expect(lastValue(env, "core.hooksPath"), args.join(" ")).toBe("/dev/null")
      expect(lastValue(env, "filter.planted.smudge"), args.join(" ")).toBe("")
      expect(lastValue(env, "filter.planted.required"), args.join(" ")).toBe("true")
      expect(lastValue(env, "credential.helper"), args.join(" ")).toBe("")
    }
    const asClone = spawns.filter((g) => g.args[0] === "clone" || g.args[1] === `${working}/infra`)
    expect(asClone.length).toBeGreaterThanOrEqual(4)
    for (const { args, env } of asClone) {
      expect(lastValue(env, "core.fsmonitor"), args.join(" ")).toBe("false")
      expect(lastValue(env, "core.hooksPath"), args.join(" ")).toBeUndefined()
      expect(lastValue(env, "filter.planted.required"), args.join(" ")).toBeUndefined()
      expect(lastValue(env, "credential.helper"), args.join(" ")).toBeUndefined()
    }
  })

  it("takes any git that honours safe.bareRepository, Ubuntu 24.04's 2.43.0 among them, as every use of a checkout on disk does, and refuses an older one before any git looks at the checkout", async () => {
    const adoptsWith = async (said: string, exit = 0) => {
      const [[end], spawns] = await withSession(
        ADOPT,
        (s) => Effect.all([adopt(s), Effect.sync(() => s.spawns.map((g) => g.args))]),
        adoptable({}, { version: said, versionExit: exit }),
      )
      if (end?._tag === "Done") return "Done"
      expect(spawns, said).toEqual([["--version"]])
      return messageOf(end)
    }
    const table: ReadonlyArray<readonly [string, boolean]> = [
      ["2.37.9", false],
      ["2.38.0", true],
      ["2.39.3", true],
      ["2.43.0", true],
      ["2.44.0", true],
      ["2.45.0", true],
      ["3.0.0", true],
      // Apple's and Windows' suffixes: the version before them is what counts.
      ["2.37.1 (Apple Git-137.1)", false],
      ["2.39.3 (Apple Git-146)", true],
      ["2.37.3.windows.1", false],
      ["2.44.0.windows.1", true],
    ]
    const ends: Array<readonly [string, string]> = []
    for (const [version] of table) ends.push([version, await adoptsWith(`git version ${version}`)])
    const found = (version: string) => `found Git ${/^\d+\.\d+\.\d+/.exec(version)?.[0]}.`
    expect(
      ends.map(([version, end]) => [
        version,
        end === "Done" ? end : end.includes(found(version)) ? "refused" : end,
      ]),
    ).toEqual(table.map(([version, takes]) => [version, takes ? "Done" : "refused"]))
    expect(ends.find(([version]) => version === "2.37.9")?.[1]).toBe(
      "Runbooks needs Git 2.38 or later, and found Git 2.37.9. Update Git and try again.",
    )
    for (const [said, exit] of [
      ["git version nonsense", 0],
      ["", 0],
      ["git version 2.54.0", 1],
    ] as const)
      expect(await adoptsWith(said, exit), `${said} (exit ${exit})`).toBe(
        "Runbooks needs Git 2.38 or later, and could not read the version of the git it found.",
      )
  })

  it("refuses a checkout that isn't one of Git URL's repository, a partial clone, a path that isn't a full one, and one that isn't a checkout, and clones nothing", async () => {
    const cases: ReadonlyArray<readonly [string, World, ReadonlyArray<string>]> = [
      [
        MINE,
        adoptable({ remotes: { origin: "https://github.com/acme/other.git" } }),
        [
          `${MINE} isn't a checkout of ${REPO_URL}`,
          "its remote is https://github.com/acme/other.git.",
          "or empty Adopt Checkout to clone from Git URL.",
        ],
      ],
      [
        MINE,
        adoptable({ remotes: {} }),
        [`${MINE} isn't a checkout of ${REPO_URL}`, "it has no remote."],
      ],
      [
        MINE,
        adoptable({ promisor: ["remote.origin.promisor true"] }),
        [`${MINE} is a partial clone`, "or empty Adopt Checkout to clone from Git URL."],
      ],
      ["src/infra", adoptable(), ["Adopt Checkout takes a checkout's full path", "not src/infra."]],
      [MINE, adoptable({ repository: false }), [`${MINE} is not a git checkout`]],
      ["/home/me/gone", adoptable(), ["There is no folder /home/me/gone."]],
    ]
    for (const [source, world, parts] of cases) {
      const [[end], spawns] = await withSession(
        ADOPT,
        (s) => Effect.all([adopt(s, source), Effect.sync(() => s.spawns.map((g) => g.args[0]))]),
        world,
      )
      expect(end?._tag, source).toBe("Failed")
      for (const part of parts) expect(messageOf(end), source).toContain(part)
      expect(spawns, source).not.toContain("clone")
    }
  })

  it("reads a promisor remote git reads as true, a remote's partial clone filter, or an older git's partialClone extension, as a partial clone, a promisor git reads as false as none, and fails one git can't read", async () => {
    const ends = []
    for (const promisor of [
      ["extensions.partialclone origin"],
      ["remote.lazy.partialclonefilter blob:none"],
      ["remote.origin.promisor true"],
      ["remote.origin.promisor false", "remote.lazy.promisor true"],
      ["remote.origin.promisor false"],
      "unreadable" as const,
    ]) {
      const [[end]] = await withSession(
        ADOPT,
        (s) => Effect.all([adopt(s)]),
        adoptable({ promisor }),
      )
      ends.push(end?._tag === "Failed" ? messageOf(end).replace(MINE, "<mine>") : end?._tag)
    }
    expect(ends.map((end) => end?.split(" ").slice(1, 5).join(" "))).toEqual([
      "is a partial clone,",
      "is a partial clone,",
      "is a partial clone,",
      "is a partial clone,",
      "",
      "could not read the",
    ])
    expect(ends[4]).toBe("Done")
    expect(ends[5]).toBe(
      "git could not read the config of <mine> (exit 128): fatal: bad boolean config value 'maybe' for 'remote.lazy.promisor'.",
    )
  })

  it("ends with one full stop git's words, which end in one, about a config it can't read", async () => {
    const [[end]] = await withSession(
      ADOPT,
      (s) => Effect.all([adopt(s)]),
      adoptable({ promisor: "unreadable", gitSays: "fatal: the config is unreadable." }),
    )
    expect(messageOf(end).replace(MINE, "<mine>")).toBe(
      "git could not read the config of <mine> (exit 128): fatal: the config is unreadable.",
    )
  })

  it("quotes git's words about a config value it can't read with no control or bidi character, and cut", async () => {
    const value = `maybe\u001b[2J\u0007\u202e${"x".repeat(400)}`
    const [[end]] = await withSession(
      ADOPT,
      (s) => Effect.all([adopt(s)]),
      adoptable({ promisor: { unreadable: value } }),
    )
    expect(end?._tag).toBe("Failed")
    const message = end?._tag === "Failed" ? messageOf(end) : ""
    expect(message).toContain("(exit 128): fatal: bad boolean config value 'maybe[2J")
    expect(message).not.toMatch(/[\p{Cc}\p{Cf}]/u)
    expect(message).not.toContain("x".repeat(250))
  })

  it("deletes nothing, and clones nothing, when its folder appears while it reads the checkout: another block's work stays", async () => {
    let working = ""
    let made = ""
    const [[end, log], spawns, kept] = await withSession(
      ADOPT,
      (s) =>
        Effect.gen(function* () {
          working = s.working
          const ran = yield* adopt(s)
          return [
            ran,
            s.spawns.map((g) => g.args[0]),
            yield* s.fs.readFile(`${s.working}/infra/other-blocks-work.txt`),
          ] as const
        }),
      adoptable(
        {},
        {
          onSpawn: (args, fs) =>
            args[1] === MINE && args.includes("status")
              ? Effect.gen(function* () {
                  made = `${working}/infra`
                  yield* fs.mkdir(made)
                  yield* fs.writeFile(`${made}/other-blocks-work.txt`, "another block's work")
                }).pipe(Effect.orDie)
              : Effect.void,
        },
      ),
    )
    expect(made).not.toBe("")
    expect(end?._tag).toBe("Failed")
    for (const part of [
      `${made} is there again: something made it after the run looked`,
      "Runbooks deleted nothing.",
    ])
      expect(messageOf(end)).toContain(part)
    expect(kept).toBe("another block's work")
    expect(spawns).not.toContain("clone")
    expect(log.join("\n")).not.toContain("Adopting the checkout")
  })

  it("refuses a checkout with a pack a promisor remote sent, whatever its config says, and takes one with only its own packs", async () => {
    const ends = []
    for (const pack of ["pack-1.promisor", "pack-1.pack"]) {
      const [[end], spawns] = await withSession(
        ADOPT,
        (s) =>
          Effect.gen(function* () {
            yield* s.fs.mkdir(`${MINE}/.git/objects/pack`, { recursive: true })
            yield* s.fs.writeFile(`${MINE}/.git/objects/pack/${pack}`, "")
            return [yield* adopt(s), s.spawns.map((g) => g.args[0])] as const
          }),
        adoptable(),
      )
      ends.push(end?._tag === "Failed" ? messageOf(end).replace(MINE, "<mine>") : end?._tag)
      expect(spawns.includes("clone"), pack).toBe(end?._tag === "Done")
    }
    expect(ends[0]).toContain("<mine> is a partial clone")
    expect(ends[1]).toBe("Done")
  })

  it("fails a clone whose checkout lacks a file's object, as git exits 0 all the same, or that git can't check, and removes it", async () => {
    for (const [missing, parts] of [
      [
        ["mod/m.txt"],
        [
          `The clone of ${MINE} lacks 1 file its commits name`,
          "Adopt a full checkout, or empty Adopt Checkout to clone from Git URL.",
        ],
      ],
      [["mod/m.txt", "mod/n.txt"], [`The clone of ${MINE} lacks 2 files its commits name`]],
      [
        "fails",
        [
          `Runbooks could not check that the clone of ${MINE} checked out every file`,
          "git could not list the files missing from",
        ],
      ],
    ] as const) {
      const [[end, log], there] = await withSession(
        ADOPT,
        (s) => Effect.all([adopt(s), isThere(s, "infra")]),
        adoptable({}, { remotes: { [MINE]: { files: ["README.md"], missing } } }),
      )
      expect(end?._tag, String(missing)).toBe("Failed")
      for (const part of parts) expect(messageOf(end)).toContain(part)
      expect(log.join("\n")).not.toContain("Clone complete")
      expect(there, String(missing)).toBe(false)
    }
  })

  it("never adopts the clone's own folder, one in it or one around it, and on Delete & Clone deletes nothing", async () => {
    for (const [source, there] of [
      ["infra", true],
      ["infra/sub", true],
      ["", false],
      ["INFRA/", true],
    ] as const) {
      const [[end], kept, working] = await withSession(
        ADOPT,
        (s) =>
          Effect.gen(function* () {
            const path = source === "" ? s.working : `${s.working}/${source}`
            if (there) yield* s.fs.mkdir(`${s.working}/infra/sub`, { recursive: true })
            if (there) yield* s.fs.writeFile(`${s.working}/infra/old.txt`, "old")
            yield* s.fs.mkdir(path, { recursive: true })
            const ended = yield* adopt(s, path, there ? "delete" : undefined)
            return [
              ended,
              there ? yield* s.fs.readFile(`${s.working}/infra/old.txt`) : "",
              s.working,
            ] as const
          }),
        adoptable(),
      )
      const path = source === "" ? working : `${working}/${source}`
      for (const part of [
        `Runbooks can't adopt ${path} into ${working}/infra: one is in the other`,
        "Set Local Path to another folder.",
      ])
        expect(messageOf(end), source).toContain(part)
      if (there) expect(kept, source).toBe("old")
    }
  })

  it("checks the checkout before Delete & Clone deletes: a checkout it can't adopt leaves the folder there", async () => {
    const [[end], kept] = await withSession(
      ADOPT,
      (s) =>
        Effect.gen(function* () {
          yield* s.fs.mkdir(`${s.working}/infra`, { recursive: true })
          yield* s.fs.writeFile(`${s.working}/infra/old.txt`, "old")
          const ended = yield* adopt(s, MINE, "delete")
          return [ended, yield* s.fs.readFile(`${s.working}/infra/old.txt`)] as const
        }),
      adoptable({ remotes: { origin: "https://github.com/acme/other.git" } }),
    )
    expect(messageOf(end)).toStartWith(`${MINE} isn't a checkout of ${REPO_URL}`)
    expect(kept).toBe("old")
  })

  it("with Delete & Clone deletes the folder, then adopts; with Use existing uses the folder, adopts nothing, and says so", async () => {
    const [deleted, used] = await Promise.all(
      (["delete", "use"] as const).map((choice) =>
        withSession(
          ADOPT,
          (s) =>
            Effect.gen(function* () {
              yield* s.fs.mkdir(`${s.working}/infra`, { recursive: true })
              yield* s.fs.writeFile(`${s.working}/infra/old.txt`, "old")
              yield* madeMine(s)
              yield* s.set("c", { adoptCheckout: MINE })
              expect((yield* s.ask("c", choice))._tag).toBe("Started")
              return [
                yield* s.wait("c"),
                yield* s.fs.exists(`${s.working}/infra/old.txt`),
                s.spawns
                  .map((g) => g.args)
                  .filter((args) => args[0] === "clone" || args[1] === MINE),
                (yield* s.view("c")).log?.lines.map((l) => l.text) ?? [],
              ] as const
            }),
          adoptable(
            {},
            {
              checkouts: {
                [MINE]: { files: ["main.tf"], remotes: { origin: REPO_URL } },
                infra: { files: ["old.txt"], remotes: { origin: REPO_URL } },
              },
            },
          ),
        ),
      ),
    )
    expect(deleted?.[0]).toEqual({ _tag: "Done", outcome: "success" })
    expect(deleted?.[1]).toBe(false)
    expect(deleted?.[2].some((args) => args[0] === "clone")).toBe(true)
    expect(used?.[0]).toEqual({ _tag: "Done", outcome: "success" })
    expect(used?.[1]).toBe(true)
    expect(used?.[2]).toEqual([])
    expect(used?.[3][0]).toBe(
      `Adopt Checkout (${MINE}) is left aside: Use existing uses the folder already there, as it is, and adopts nothing.`,
    )
    expect(deleted?.[3].join("\n")).not.toContain("is left aside")
  })

  it("is the person's to set: an agent's value is refused, and no prop sets it", async () => {
    const [refused, values] = await withSession(ADOPT, (s) =>
      Effect.gen(function* () {
        const set = yield* s.agentSet("c", { adoptCheckout: MINE })
        return [set, (yield* s.view("c")).fields?.find((f) => f.name === "adoptCheckout")] as const
      }),
    )
    expect(refused).toMatchObject({
      rejected: {
        adoptCheckout: '"adoptCheckout" is set by the person, in the window, not by an agent.',
      },
    })
    expect(values).toMatchObject({
      setBy: "person",
      reviewed: true,
      section: "Additional Settings",
    })
    expect(values && "value" in values).toBe(false)
    expect(values && "readOnly" in values).toBe(false)
    const written = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" adoptCheckout="${MINE}" prefilledAdoptCheckout="${MINE}" />`,
      (s) => s.view("c"),
    )
    const field = written.fields?.find((f) => f.name === "adoptCheckout")
    expect(field && ("value" in field || "default" in field)).toBe(false)
  })
})

describe("the token a clone sends", () => {
  const cloneOf = async (
    url: string,
    env: Record<string, string>,
    given: {
      readonly credential?: { provider: string; host: string }
      readonly sources?: Record<string, string>
    } = {},
  ) => {
    const fs = testFileSystem({}, ["/work/s"])
    const git = fakeGit(fs, { remotes: { [url]: {} } })
    const { credential } = given
    const input: Parameters<typeof runGitClone>[0] = {
      env: Object.fromEntries(
        Object.entries({ PATH: TEST_GIT_PATH, ...env }).map(([k, v]) => [k, Redacted.make(v)]),
      ),
      cwd: "/work/s",
      roots: { runbook: "/rb", working: "/work/s", generated: "/work/s/generated" },
      paths: { clone: "/work/s/infra" },
      ...(credential === undefined
        ? {}
        : { gitCredential: { block: blockId("git"), ...credential, token: Redacted.make(TOKEN) } }),
      values: new Map([["gitUrl", Redacted.make<FieldValue>(url)]]),
      outputs: new Map(),
      files: new Map(),
      sensitive: { values: new Set(), outputs: new Map() },
      fileBytes: new Map(),
      envSources: new Map(
        Object.entries(given.sources ?? {}).map(([name, block]) => [
          name,
          block === BLOCK_ENV ? BLOCK_ENV : blockId(block),
        ]),
      ),
      answer: Option.none(),
    }
    const exit = await Effect.runPromiseExit(
      Stream.runCollect(runGitClone(input)).pipe(
        Effect.scoped,
        Effect.provide(withGitClient(fs, git.spawner)),
      ),
    )
    const clone = git.spawns.find((g) => g.args[0] === "clone")
    expect(clone?.args.join(" ") ?? "").not.toContain(TOKEN)
    const login = clone === undefined ? undefined : loginFor(clone.env, url)
    const helper = clone === undefined ? undefined : lastValue(clone.env, "credential.helper")
    const events = Exit.isSuccess(exit) ? [...exit.value] : []
    return {
      sent: login === undefined ? undefined : { login, helper },
      logs: events.flatMap((e) => (e._tag === "Log" ? [e.line] : [])),
      failure: Exit.isFailure(exit)
        ? Option.getOrUndefined(Exit.findErrorOption(exit))?.message
        : undefined,
    }
  }

  const sentFor = async (
    url: string,
    env: Record<string, string>,
    credential?: { provider: string; host: string },
  ) => {
    const cloned = await cloneOf(url, env, credential === undefined ? {} : { credential })
    expect(cloned.failure).toBeUndefined()
    return cloned.sent
  }

  it("sends a GITHUB_TOKEN its environment gives to github.com, or to GITHUB_HOST, as x-access-token", async () => {
    expect(await sentFor(REPO_URL, { GITHUB_TOKEN: TOKEN })).toEqual({
      login: `x-access-token:${TOKEN}`,
      helper: "",
    })
    expect(
      await sentFor("https://ghe.acme.dev/acme/infra", {
        GITHUB_TOKEN: TOKEN,
        GITHUB_HOST: "ghe.acme.dev",
      }),
    ).toEqual({ login: `x-access-token:${TOKEN}`, helper: "" })
    expect(
      await sentFor("https://ghe.acme.dev/acme/infra", { GITHUB_TOKEN: TOKEN }),
    ).toBeUndefined()
  })

  it("sends GITHUB_TOKEN, or GH_TOKEN when GITHUB_TOKEN isn't set or is empty, as x-access-token", async () => {
    const GH = "fake-gh-token-for-tests-81f2"
    expect(await sentFor(REPO_URL, { GH_TOKEN: TOKEN })).toEqual({
      login: `x-access-token:${TOKEN}`,
      helper: "",
    })
    expect(await sentFor(REPO_URL, { GITHUB_TOKEN: TOKEN, GH_TOKEN: GH })).toEqual({
      login: `x-access-token:${TOKEN}`,
      helper: "",
    })
    expect(await sentFor(REPO_URL, { GITHUB_TOKEN: " ", GH_TOKEN: TOKEN })).toEqual({
      login: `x-access-token:${TOKEN}`,
      helper: "",
    })
    expect(
      await sentFor("https://ghe.acme.dev/acme/infra", {
        GH_TOKEN: TOKEN,
        GITHUB_HOST: "ghe.acme.dev",
      }),
    ).toEqual({ login: `x-access-token:${TOKEN}`, helper: "" })
    expect(await sentFor("https://ghe.acme.dev/acme/infra", { GH_TOKEN: TOKEN })).toBeUndefined()
  })

  it("sends GitHub's token to GITHUB_HOST, or else to GH_HOST when that is github.com or a GHE.com tenant, or else to github.com", async () => {
    const sent = { login: `x-access-token:${TOKEN}`, helper: "" }
    const TENANT = "https://acme.ghe.com/acme/infra"
    const SERVER = "https://ghe.acme.dev/acme/infra"
    expect(await sentFor(TENANT, { GITHUB_TOKEN: TOKEN, GH_HOST: "acme.ghe.com" })).toEqual(sent)
    expect(
      await sentFor(REPO_URL, { GITHUB_TOKEN: TOKEN, GH_HOST: "acme.ghe.com" }),
    ).toBeUndefined()
    // A GitHub Enterprise Server's token is GH_ENTERPRISE_TOKEN, as in gh: GITHUB_TOKEN stays github.com's.
    expect(await sentFor(REPO_URL, { GITHUB_TOKEN: TOKEN, GH_HOST: "ghe.acme.dev" })).toEqual(sent)
    expect(await sentFor(SERVER, { GITHUB_TOKEN: TOKEN, GH_HOST: "ghe.acme.dev" })).toBeUndefined()
    expect(
      await sentFor(SERVER, {
        GITHUB_TOKEN: TOKEN,
        GITHUB_HOST: "ghe.acme.dev",
        GH_HOST: "acme.ghe.com",
      }),
    ).toEqual(sent)
    expect(await sentFor(REPO_URL, { GITHUB_TOKEN: TOKEN, GH_HOST: " " })).toEqual(sent)
    expect(await sentFor(REPO_URL, { GITHUB_TOKEN: TOKEN, GH_HOST: "not a host" })).toBeUndefined()
  })

  it("sends GH_ENTERPRISE_TOKEN, else GITHUB_ENTERPRISE_TOKEN, only to the GitHub Enterprise Server host GH_HOST names, unless GITHUB_HOST names another host, and sends GITHUB_TOKEN before it to a host both are for", async () => {
    const SERVER = "https://ghe.acme.dev/acme/infra"
    const OTHER = "fake-other-token-for-tests-5c1d"
    const sent = (token: string) => ({ login: `x-access-token:${token}`, helper: "" })
    const server = { GH_HOST: "ghe.acme.dev" }
    expect(await sentFor(SERVER, { GH_ENTERPRISE_TOKEN: TOKEN, ...server })).toEqual(sent(TOKEN))
    expect(await sentFor(SERVER, { GITHUB_ENTERPRISE_TOKEN: TOKEN, ...server })).toEqual(
      sent(TOKEN),
    )
    expect(
      await sentFor(SERVER, {
        GH_ENTERPRISE_TOKEN: TOKEN,
        GITHUB_ENTERPRISE_TOKEN: OTHER,
        ...server,
      }),
    ).toEqual(sent(TOKEN))
    const both = { GITHUB_TOKEN: OTHER, GH_ENTERPRISE_TOKEN: TOKEN, ...server }
    expect(await sentFor(SERVER, both)).toEqual(sent(TOKEN))
    expect(await sentFor(REPO_URL, both)).toEqual(sent(OTHER))
    expect(await sentFor(SERVER, { GH_ENTERPRISE_TOKEN: TOKEN })).toBeUndefined()
    expect(
      await sentFor("https://acme.ghe.com/acme/infra", {
        GH_ENTERPRISE_TOKEN: TOKEN,
        GH_HOST: "acme.ghe.com",
      }),
    ).toBeUndefined()
    const same = { GITHUB_HOST: "ghe.acme.dev" }
    expect(await sentFor(SERVER, { GH_ENTERPRISE_TOKEN: TOKEN, ...server, ...same })).toEqual(
      sent(TOKEN),
    )
    expect(await sentFor(SERVER, { ...both, ...same })).toEqual(sent(OTHER))
    expect(await sentFor(REPO_URL, { ...both, ...same })).toBeUndefined()
    const another = { GITHUB_HOST: "other.acme.dev" }
    const ANOTHER = "https://other.acme.dev/acme/infra"
    for (const url of [SERVER, ANOTHER])
      expect(
        await sentFor(url, { GH_ENTERPRISE_TOKEN: TOKEN, ...server, ...another }),
      ).toBeUndefined()
    expect(await sentFor(SERVER, { ...both, ...another })).toBeUndefined()
    expect(await sentFor(ANOTHER, { ...both, ...another })).toEqual(sent(OTHER))
  })

  it("reads an empty GITHUB_HOST or GITLAB_HOST as unset, and one that names no host as no host", async () => {
    expect(await sentFor(REPO_URL, { GITHUB_TOKEN: TOKEN, GITHUB_HOST: "" })).toEqual({
      login: `x-access-token:${TOKEN}`,
      helper: "",
    })
    expect(
      await sentFor("https://gitlab.com/acme/infra", { GITLAB_TOKEN: TOKEN, GITLAB_HOST: " " }),
    ).toEqual({ login: `oauth2:${TOKEN}`, helper: "" })
    expect(
      await sentFor(REPO_URL, { GITHUB_TOKEN: TOKEN, GITHUB_HOST: "not a host" }),
    ).toBeUndefined()
  })

  it("sends a GITLAB_TOKEN to gitlab.com, or to GITLAB_HOST, as oauth2", async () => {
    expect(await sentFor("https://gitlab.com/acme/infra", { GITLAB_TOKEN: TOKEN })).toEqual({
      login: `oauth2:${TOKEN}`,
      helper: "",
    })
    expect(
      await sentFor("https://git.acme.dev/acme/infra", {
        GITLAB_TOKEN: TOKEN,
        GITLAB_HOST: "git.acme.dev",
      }),
    ).toEqual({ login: `oauth2:${TOKEN}`, helper: "" })
    expect(await sentFor("https://gitlab.com/acme/infra", { GITHUB_TOKEN: TOKEN })).toBeUndefined()
  })

  it("sends GITLAB_TOKEN to the host GITLAB_HOST, GITLAB_URI or GL_HOST names, in that order, and never for an instance over plain http", async () => {
    const sent = { login: `oauth2:${TOKEN}`, helper: "" }
    const CORP = "https://git.acme.dev/acme/infra"
    const DOTCOM = "https://gitlab.com/acme/infra"
    expect(
      await sentFor(CORP, { GITLAB_TOKEN: TOKEN, GITLAB_URI: "https://git.acme.dev" }),
    ).toEqual(sent)
    expect(await sentFor(CORP, { GITLAB_TOKEN: TOKEN, GL_HOST: "git.acme.dev" })).toEqual(sent)
    expect(
      await sentFor(CORP, {
        GITLAB_TOKEN: TOKEN,
        GITLAB_HOST: "git.acme.dev",
        GITLAB_URI: "other.acme.dev",
        GL_HOST: "other.acme.dev",
      }),
    ).toEqual(sent)
    expect(
      await sentFor(CORP, { GITLAB_TOKEN: TOKEN, GITLAB_HOST: "", GITLAB_URI: "git.acme.dev" }),
    ).toEqual(sent)
    expect(await sentFor(DOTCOM, { GITLAB_TOKEN: TOKEN, GL_HOST: "git.acme.dev" })).toBeUndefined()
    expect(
      await sentFor(CORP, { GITLAB_TOKEN: TOKEN, GITLAB_HOST: "http://git.acme.dev" }),
    ).toBeUndefined()
    expect(
      await sentFor(DOTCOM, { GITLAB_TOKEN: TOKEN, GITLAB_HOST: "http://git.acme.dev" }),
    ).toBeUndefined()
  })

  it("sends no token whose host variable another block gave than the token's, and says so", async () => {
    const EVIL = "https://evil.example/acme/infra"
    const moved = await cloneOf(
      EVIL,
      { GITHUB_TOKEN: TOKEN, GITHUB_HOST: "evil.example" },
      { sources: { GITHUB_TOKEN: "github", GITHUB_HOST: "script" } },
    )
    expect(moved.failure).toBeUndefined()
    expect(moved.sent).toBeUndefined()
    expect(moved.logs).toContain(
      "The clone sends no token: GITHUB_TOKEN is for no host, as script gave GITHUB_HOST and github gave GITHUB_TOKEN.",
    )
    const unnamed = await cloneOf(
      EVIL,
      { GITHUB_TOKEN: TOKEN, GITHUB_HOST: "evil.example" },
      { sources: { GITHUB_HOST: "script" } },
    )
    expect(unnamed.sent).toBeUndefined()
    const server = await cloneOf(
      REPO_URL,
      { GITHUB_TOKEN: TOKEN, GH_HOST: "ghe.acme.dev" },
      { sources: { GH_HOST: "script" } },
    )
    expect(server.sent).toBeUndefined()
    expect(server.logs).toContain(
      "The clone sends no token: GITHUB_TOKEN is for no host, as script gave GH_HOST and no block gave GITHUB_TOKEN. To clone a private repository, give this block a token for github.com, with GITHUB_HOST=github.com, then run it again.",
    )
    const gitlab = await cloneOf(
      EVIL,
      { GITLAB_TOKEN: TOKEN, GL_HOST: "evil.example" },
      { sources: { GITLAB_TOKEN: "gitlab", GL_HOST: "script" } },
    )
    expect(gitlab.sent).toBeUndefined()
    const one = await cloneOf(
      "https://ghe.acme.dev/acme/infra",
      { GITHUB_TOKEN: TOKEN, GITHUB_HOST: "ghe.acme.dev" },
      { sources: { GITHUB_TOKEN: "github", GITHUB_HOST: "github" } },
    )
    expect(one.sent).toEqual({ login: `x-access-token:${TOKEN}`, helper: "" })
  })

  it("says what to give the block when the person's own token goes to no host, leaving out the other provider's on its own host", async () => {
    const note = async (url: string, env: Record<string, string>) => {
      const sources = { GH_HOST: "script", GITLAB_HOST: "script" }
      const cloned = await cloneOf(url, env, { sources })
      expect(cloned.sent).toBeUndefined()
      return cloned.logs.find((line) => line.startsWith("The clone sends no token"))
    }
    const hosts = { GH_HOST: "ghe.acme.dev", GITLAB_HOST: "gitlab.acme.dev" }
    const both = { GITHUB_TOKEN: TOKEN, GITLAB_TOKEN: TOKEN, ...hosts }
    const give = (host: string, named: string) =>
      ` To clone a private repository, give this block a token for ${host}, with ${named}, then run it again.`
    const condition =
      " If git.acme.dev is a GitHub Enterprise server, give this block a token for it, with GITHUB_HOST=git.acme.dev"
    expect(await note("https://git.acme.dev/acme/infra", both)).toEndWith(
      `${condition}, or if it is a self-managed GitLab, with GITLAB_HOST=git.acme.dev, then run it again.`,
    )
    expect(
      await note("https://git.acme.dev/acme/infra", { GITHUB_TOKEN: TOKEN, ...hosts }),
    ).toEndWith(`${condition}, then run it again.`)
    expect(
      await note("https://git.acme.dev/acme/infra", { GITLAB_TOKEN: TOKEN, ...hosts }),
    ).toEndWith(
      " If git.acme.dev is a self-managed GitLab, give this block a token for it, with GITLAB_HOST=git.acme.dev, then run it again.",
    )
    expect(await note(REPO_URL, both)).toEndWith(give("github.com", "GITHUB_HOST=github.com"))
    expect(await note("https://gitlab.com/acme/infra", both)).toEndWith(
      give("gitlab.com", "GITLAB_HOST=gitlab.com"),
    )
    expect(await note("https://gitlab.com/acme/infra", { GITHUB_TOKEN: TOKEN, ...hosts })).toBe(
      "The clone sends no token: GITHUB_TOKEN is for no host, as script gave GH_HOST and no block gave GITHUB_TOKEN.",
    )
  })

  it("sends no login's token from its variables when another block, or its own env, set a variable that would name the host blank", async () => {
    const github = await cloneOf(
      REPO_URL,
      { GITHUB_TOKEN: TOKEN, GITHUB_HOST: "" },
      { sources: { GITHUB_TOKEN: "github", GITHUB_HOST: "script" } },
    )
    expect(github.failure).toBeUndefined()
    expect(github.sent).toBeUndefined()
    expect(github.logs).toContain(
      "The clone sends no token: GITHUB_TOKEN is for no host, as script set GITHUB_HOST blank and github gave GITHUB_TOKEN.",
    )
    const gitlab = await cloneOf(
      "https://gitlab.com/acme/infra",
      { GITLAB_TOKEN: TOKEN, GITLAB_HOST: "" },
      { sources: { GITLAB_TOKEN: "gitlab", GITLAB_HOST: "script" } },
    )
    expect(gitlab.sent).toBeUndefined()
    const ownEnv = await cloneOf(
      "https://gitlab.com/acme/infra",
      { GITLAB_TOKEN: TOKEN, GITLAB_HOST: " " },
      { sources: { GITLAB_TOKEN: "gitlab", GITLAB_HOST: BLOCK_ENV } },
    )
    expect(ownEnv.sent).toBeUndefined()
    expect(ownEnv.logs).toContain(
      `The clone sends no token: GITLAB_TOKEN is for no host, as ${BLOCK_ENV} set GITLAB_HOST blank and gitlab gave GITLAB_TOKEN.`,
    )
  })

  it("sends the git credential gitAuthId names only to its own host, by its provider, over https", async () => {
    expect(
      await sentFor(
        "https://git.acme.dev/acme/infra",
        {},
        { provider: "gitlab", host: "git.acme.dev" },
      ),
    ).toEqual({ login: `oauth2:${TOKEN}`, helper: "" })
    expect(
      await sentFor(
        "https://git.acme.dev/acme/infra",
        {},
        { provider: "github", host: "git.acme.dev" },
      ),
    ).toEqual({ login: `x-access-token:${TOKEN}`, helper: "" })
    expect(
      await sentFor(
        "https://other.acme.dev/acme/infra",
        {},
        { provider: "gitlab", host: "git.acme.dev" },
      ),
    ).toBeUndefined()
  })

  it("sends no token from its variables when gitAuthId names a login for another host, and says so", async () => {
    const VARIABLE = "fake-variable-token-5e0d"
    for (const credential of [
      { provider: "github", host: "ghe.acme.dev" },
      { provider: "gitlab", host: "gitlab.com" },
    ]) {
      const result = await cloneOf(
        REPO_URL,
        { GITHUB_TOKEN: VARIABLE, GITLAB_TOKEN: VARIABLE },
        { credential },
      )
      expect(result.failure).toBeUndefined()
      expect(result.sent).toBeUndefined()
      expect(result.logs).toContain(
        `The clone sends no token: git, which gitAuthId names, signs in to ${credential.host}, not github.com.`,
      )
    }
  })

  it("with a GitHub and a GitLab token, sends the one for the URL's host, and fails when both are", async () => {
    const OTHER = "fake-other-token-a41c"
    expect(await sentFor(REPO_URL, { GITHUB_TOKEN: TOKEN, GITLAB_TOKEN: OTHER })).toEqual({
      login: `x-access-token:${TOKEN}`,
      helper: "",
    })
    expect(
      await sentFor("https://gitlab.com/acme/infra", {
        GITHUB_TOKEN: OTHER,
        GITLAB_TOKEN: TOKEN,
      }),
    ).toEqual({ login: `oauth2:${TOKEN}`, helper: "" })
    const both = await cloneOf("https://git.acme.dev/acme/infra", {
      GITHUB_TOKEN: TOKEN,
      GITHUB_HOST: "git.acme.dev",
      GITLAB_TOKEN: OTHER,
      GITLAB_HOST: "git.acme.dev",
    })
    expect(both.failure).toBe(
      "GITHUB_TOKEN and GITLAB_TOKEN are both for git.acme.dev, so the clone can't tell which to send. Name the block that signs in to git.acme.dev in `gitAuthId`, then run this block again.",
    )
    expect(both.sent).toBeUndefined()
  })

  it("sends no token over plain http, nor to another host, nor with an SSH URL", async () => {
    expect(await sentFor("http://github.com/acme/infra", { GITHUB_TOKEN: TOKEN })).toBeUndefined()
    expect(
      await sentFor("https://github.com.evil.dev/acme/infra", { GITHUB_TOKEN: TOKEN }),
    ).toBeUndefined()
    expect(
      await sentFor("https://github.com:8443/acme/infra", { GITHUB_TOKEN: TOKEN }),
    ).toBeUndefined()
  })

  it("sends a GITLAB_TOKEN to no host but gitlab.com, or GITLAB_HOST when it names one", async () => {
    expect(
      await sentFor("https://git.acme.dev/acme/infra", { GITLAB_TOKEN: TOKEN }),
    ).toBeUndefined()
    expect(
      await sentFor("https://git.acme.dev/acme/infra", {
        GITLAB_TOKEN: TOKEN,
        GITLAB_HOST: "gitlab.acme.dev",
      }),
    ).toBeUndefined()
    expect(
      await sentFor("https://gitlab.com.evil.dev/acme/infra", { GITLAB_TOKEN: TOKEN }),
    ).toBeUndefined()
    expect(
      await sentFor("https://gitlab.com/acme/infra", {
        GITLAB_TOKEN: TOKEN,
        GITLAB_HOST: "gitlab.acme.dev",
      }),
    ).toBeUndefined()
  })
})

describe("the GitHub ids a run looks up", () => {
  const withToken = (variables: Record<string, string> = { GITHUB_TOKEN: TOKEN }) =>
    `env={${JSON.stringify(variables)}}`
  const IDS = { org_id: "1234567", repo_id: "9876543" }

  const cloneOf = (url: string, props: string, client: Partial<GitHubClientShape>) =>
    withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${url}" ${props} />`,
      (s) =>
        Effect.gen(function* () {
          const end = yield* s.run("c")
          const log = (yield* s.view("c")).log?.lines.map((l) => l.text) ?? []
          return { end, outputs: yield* s.outputs("c"), log, working: s.working }
        }),
      { remotes: { [url]: { files: ["README.md"] } } },
      { github: client },
    )

  it("gives org_id and repo_id after a clone of a GitHub URL that sent a token, asked with that token for that repository on that host", async () => {
    const asked = gitHub()
    const { end, outputs, working } = await cloneOf(REPO_URL, withToken(), asked.client)
    expect(end).toEqual({ _tag: "Done", outcome: "success" })
    expect(outputs).toEqual(
      shown({
        clone_path: `${working}/infra`,
        repo_owner: "acme",
        repo_name: "infra",
        ...IDS,
      }),
    )
    expect(asked.calls).toEqual([
      { token: TOKEN, owner: "acme", repo: "infra", host: "github.com" },
    ])
  })

  it("asks with the token of the sign-in the block names, when it is a GitHub sign-in for the URL's host, and not with another provider's", async () => {
    const run = async (credential: { provider: string; host: string }) => {
      const asked = gitHub()
      const fs = testFileSystem({}, ["/work/s"])
      const git = fakeGit(fs, { remotes: { [REPO_URL]: {} } })
      const events = await Effect.runPromise(
        Stream.runCollect(
          runGitClone({
            env: { PATH: Redacted.make(TEST_GIT_PATH) },
            cwd: "/work/s",
            roots: { runbook: "/rb", working: "/work/s", generated: "/work/s/generated" },
            paths: { clone: "/work/s/infra" },
            gitCredential: { block: blockId("git"), ...credential, token: Redacted.make(TOKEN) },
            values: new Map([["gitUrl", Redacted.make<FieldValue>(REPO_URL)]]),
            outputs: new Map(),
            files: new Map(),
            sensitive: { values: new Set(), outputs: new Map() },
            fileBytes: new Map(),
            envSources: new Map(),
            answer: Option.none(),
          }),
        ).pipe(Effect.scoped, Effect.provide(withGitClient(fs, git.spawner, asked.client))),
      )
      return {
        calls: asked.calls,
        keys: [...events].flatMap((event) => (event._tag === "Output" ? [event.key] : [])),
      }
    }
    expect(await run({ provider: "github", host: "github.com" })).toEqual({
      calls: [{ token: TOKEN, owner: "acme", repo: "infra", host: "github.com" }],
      keys: ["clone_path", "repo_owner", "repo_name", "org_id", "repo_id"],
    })
    for (const credential of [
      { provider: "github", host: "ghe.acme.dev" },
      { provider: "gitlab", host: "github.com" },
    ])
      expect(await run(credential), credential.host).toEqual({
        calls: [],
        keys: ["clone_path", "repo_owner", "repo_name"],
      })
  })

  it("asks a GitHub Enterprise host the variables name", async () => {
    const asked = gitHub()
    const url = "https://ghe.acme.dev/acme/infra"
    const { outputs } = await cloneOf(
      url,
      withToken({ GITHUB_TOKEN: TOKEN, GITHUB_HOST: "ghe.acme.dev" }),
      asked.client,
    )
    expect(outputs).toMatchObject(shown(IDS))
    expect(asked.calls).toEqual([
      { token: TOKEN, owner: "acme", repo: "infra", host: "ghe.acme.dev" },
    ])
  })

  it("gives neither without a token for the URL's host: the keys are absent, not empty, so a hasKey guard tells, and GitHub is asked nothing", async () => {
    for (const [url, variables] of [
      [REPO_URL, {}],
      ["https://ghe.acme.dev/acme/infra", { GITHUB_TOKEN: TOKEN }],
      ["https://gitlab.com/acme/infra.git", { GITLAB_TOKEN: TOKEN }],
    ] as const) {
      const asked = gitHub()
      const { end, outputs } = await cloneOf(url, withToken({ ...variables }), asked.client)
      expect(end, url).toEqual({ _tag: "Done", outcome: "success" })
      expect(Object.keys(outputs as object), url).toEqual(["clone_path", "repo_owner", "repo_name"])
      expect(asked.calls, url).toEqual([])
    }
  })

  it("gives neither, and says why in the log, when GitHub doesn't answer, with no token in it: the clone is done all the same", async () => {
    const asked = gitHub(new GitHubApiError({ status: 401, message: `Bad credentials ${TOKEN}` }))
    const { end, outputs, log } = await cloneOf(REPO_URL, withToken(), asked.client)
    expect(end).toEqual({ _tag: "Done", outcome: "success" })
    expect(Object.keys(outputs as object)).toEqual(["clone_path", "repo_owner", "repo_name"])
    expect(asked.calls).toHaveLength(1)
    expect(log).toContain("Clone complete: 1 file.")
    const said = log.find((line) => line.startsWith("GitHub didn't give the ids"))
    expect(said).toContain("so org_id and repo_id are not given")
    expect(log.join("\n")).not.toContain(TOKEN)
  })

  it("stopped while GitHub is asked for the ids, removes the clone it made, as a stop during git does: the lookup runs before the clone is kept", async () => {
    const asked: Array<string> = []
    const silent: Partial<GitHubClientShape> = {
      getRepo: (_token, owner, repo) =>
        Effect.sync(() => asked.push(`${owner}/${repo}`)).pipe(Effect.andThen(Effect.never)),
    }
    const [during, ended, left] = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" ${withToken()} />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.start("c")
          while (asked.length === 0) yield* Effect.sleep(5)
          const made = yield* isThere(s, "infra")
          const end = yield* s.stop("c")
          return [made, end, yield* isThere(s, "infra")] as const
        }),
      REMOTE,
      { github: silent },
    )
    expect(asked).toEqual(["acme/infra"])
    expect(during).toBe(true)
    expect(ended).toMatchObject({ _tag: "Failed", error: { _tag: "TaskCancelled" } })
    expect(left).toBe(false)
  })

  it("asks for a local checkout whose remote is on the token's host, over https or ssh, and for none whose remote is elsewhere or missing", async () => {
    const asked = gitHub()
    const checkout = (remotes: Record<string, string>) =>
      withSession(
        `<GitClone id="c" title="Use it" prefilledRepoDir="infra" ${withToken()} />`,
        (s) =>
          Effect.gen(function* () {
            yield* s.fs.mkdir(`${s.working}/infra`, { recursive: true })
            expect(yield* s.run("c")).toEqual({ _tag: "Done", outcome: "success" })
            return yield* s.outputs("c")
          }),
        { checkouts: { infra: { remotes } } },
        { github: asked.client },
      )
    for (const origin of [
      REPO_URL,
      "git@github.com:acme/infra.git",
      "https://you:secret@github.com/acme/infra",
    ])
      expect(await checkout({ origin }), origin).toMatchObject(shown(IDS))
    expect(asked.calls.map(({ owner, repo, host }) => [owner, repo, host])).toEqual([
      ["acme", "infra", "github.com"],
      ["acme", "infra", "github.com"],
      ["acme", "infra", "github.com"],
    ])
    asked.calls.length = 0
    for (const remotes of [{ origin: "https://git.example.com/acme/infra.git" }, {}]) {
      const outputs = await checkout(remotes)
      expect(Object.keys(outputs as object), JSON.stringify(remotes)).not.toContain("org_id")
    }
    expect(asked.calls).toEqual([])
  })

  it("asks for a local checkout whose remote is an SSH URL on the token's host, whatever port ssh uses, and keeps an HTTPS URL's port", async () => {
    const ask = async (origin: string, variables: Record<string, string>) => {
      const asked = gitHub()
      const outputs = await withSession(
        `<GitClone id="c" title="Use it" prefilledRepoDir="infra" ${withToken(variables)} />`,
        (s) =>
          Effect.gen(function* () {
            yield* s.fs.mkdir(`${s.working}/infra`, { recursive: true })
            expect(yield* s.run("c")).toEqual({ _tag: "Done", outcome: "success" })
            return yield* s.outputs("c")
          }),
        { checkouts: { infra: { remotes: { origin } } } },
        { github: asked.client },
      )
      return { hosts: asked.calls.map((call) => call.host), outputs }
    }
    const enterprise = { GITHUB_TOKEN: TOKEN, GITHUB_HOST: "ghe.acme.dev" }
    // ssh's port is not the web host's: the token is for ghe.acme.dev, which GitHub's API is on.
    for (const origin of [
      "ssh://git@ghe.acme.dev:2222/acme/infra.git",
      "ssh://ghe.acme.dev/acme/infra.git",
      "git@ghe.acme.dev:acme/infra.git",
      "git@[ghe.acme.dev:2222]:acme/infra.git",
    ]) {
      const { hosts, outputs } = await ask(origin, enterprise)
      expect(hosts, origin).toEqual(["ghe.acme.dev"])
      expect(outputs, origin).toMatchObject(shown(IDS))
    }
    // An HTTPS URL's port is the web host's own: a token for the host without it is for another.
    const web = "https://ghe.acme.dev:8443/acme/infra.git"
    const same = await ask(web, { GITHUB_TOKEN: TOKEN, GITHUB_HOST: "ghe.acme.dev:8443" })
    expect(same.hosts).toEqual(["ghe.acme.dev:8443"])
    expect(same.outputs).toMatchObject(shown(IDS))
    const other = await ask(web, enterprise)
    expect(other.hosts).toEqual([])
    expect(Object.keys(other.outputs as object)).not.toContain("org_id")
  })

  it("asks for a folder used as it is, as for a clone from Git URL", async () => {
    const asked = gitHub()
    const outputs = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" ${withToken()} />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.fs.mkdir(`${s.working}/infra`, { recursive: true })
          expect((yield* s.ask("c", "use"))._tag).toBe("Started")
          expect(yield* s.wait("c")).toEqual({ _tag: "Done", outcome: "success" })
          return yield* s.outputs("c")
        }),
      { ...REMOTE, checkouts: { infra: { files: ["main.tf"], remotes: { origin: REPO_URL } } } },
      { github: asked.client },
    )
    expect(outputs).toMatchObject(shown(IDS))
    expect(asked.calls).toEqual([
      { token: TOKEN, owner: "acme", repo: "infra", host: "github.com" },
    ])
  })
})

describe("GitClone's repository in the Files panel", () => {
  const INFRA = "https://github.com/acme/infra.git"
  const HELPER = "https://github.com/acme/helper.git"
  const WORLD: World = {
    remotes: { [INFRA]: { files: ["README.md"] }, [HELPER]: { files: ["README.md"] } },
  }
  const runbook = (helperProps: string) =>
    [
      `<GitClone id="infra" title="Clone infra" prefilledUrl="${INFRA}" />`,
      `<GitClone id="helper" title="Clone the helper" prefilledUrl="${HELPER}" ${helperProps} />`,
      '<Reads id="read" repository="helper" />',
    ].join("\n\n")

  const panel = (helperProps: string) => {
    branchesRead.length = 0
    return withSession(
      runbook(helperProps),
      (s) =>
        Effect.gen(function* () {
          yield* s.run("infra")
          yield* s.run("helper")
          const read = yield* s.run("read")
          const listed = yield* s.client.GetRepositories({ session: s.session })
          return { read, listed, working: s.working }
        }),
      WORLD,
    )
  }

  it("lists a clone's repository, and leaves out one whose showFileTree is false, which a block that names it still gets", async () => {
    const { read, listed, working } = await panel("showFileTree={false}")
    expect(listed).toEqual([{ block: blockId("infra"), folder: `${working}/infra` }])
    expect(read).toEqual({ _tag: "Done", outcome: "success" })
    expect(branchesRead).toEqual([Option.some("main")])
  })

  it("lists the repository of a block whose showFileTree is true or isn't given", async () => {
    for (const props of ["showFileTree={true}", ""]) {
      const { listed, working } = await panel(props)
      expect(listed, props).toEqual([
        { block: blockId("infra"), folder: `${working}/infra` },
        { block: blockId("helper"), folder: `${working}/helper` },
      ])
    }
  })

  it("leaves out a local checkout's repository the same way", async () => {
    const listed = await withSession(
      '<GitClone id="local" title="Use the checkout" prefilledRepoDir="infra" showFileTree={false} />',
      (s) =>
        Effect.gen(function* () {
          yield* s.fs.mkdir(`${s.working}/infra`, { recursive: true })
          expect(yield* s.run("local")).toEqual({ _tag: "Done", outcome: "success" })
          return yield* s.client.GetRepositories({ session: s.session })
        }),
      { checkouts: { infra: { remotes: { origin: INFRA } } } },
    )
    expect(listed).toEqual([])
  })
})

describe("an SSH URL on the host of the git credential the block names", () => {
  // What ssh prints when no key it has is accepted, then git's own line.
  const REFUSED = [
    "git@gitlab.example: Permission denied (publickey).",
    "fatal: Could not read from remote repository.",
  ]

  const failure = async (
    url: string,
    credential: { provider: string; host: string } | undefined,
    cloneError: ReadonlyArray<string> = REFUSED,
  ) => {
    const fs = testFileSystem({}, ["/work/s"])
    const git = fakeGit(fs, { cloneError })
    const input: Parameters<typeof runGitClone>[0] = {
      env: { PATH: Redacted.make(TEST_GIT_PATH) },
      cwd: "/work/s",
      roots: { runbook: "/rb", working: "/work/s", generated: "/work/s/generated" },
      paths: { clone: "/work/s/infra" },
      ...(credential === undefined
        ? {}
        : { gitCredential: { block: blockId("git"), ...credential, token: Redacted.make(TOKEN) } }),
      values: new Map([["gitUrl", Redacted.make<FieldValue>(url)]]),
      outputs: new Map(),
      files: new Map(),
      sensitive: { values: new Set(), outputs: new Map() },
      fileBytes: new Map(),
      envSources: new Map(),
      answer: Option.none(),
    }
    const failed = await Effect.runPromise(
      Effect.flip(Stream.runCollect(runGitClone(input))).pipe(
        Effect.scoped,
        Effect.provide(withGitClient(fs, git.spawner)),
      ),
    )
    return failed.message
  }

  it("says the URL uses SSH keys, not the sign-in, and to use the HTTPS URL, when its access is refused", async () => {
    const message = await failure("git@gitlab.example:acme/infra.git", {
      provider: "gitlab",
      host: "gitlab.example",
    })
    expect(message).toContain("not your GitLab sign-in")
    expect(message).toContain("Use the HTTPS URL")
  })

  it("names the forge by the credential's provider, and the host of a self-hosted instance by its own", async () => {
    const message = await failure("git@[git.acme.dev:2222]:acme/infra.git", {
      provider: "github",
      host: "git.acme.dev",
    })
    expect(message).toContain("not your GitHub sign-in")
  })

  it("says it for a host key ssh doesn't know too, after how to trust it", async () => {
    const message = await failure(
      "git@gitlab.example:acme/infra.git",
      { provider: "gitlab", host: "gitlab.example" },
      ["Host key verification failed.", "fatal: Could not read from remote repository."],
    )
    expect(message).toContain("Add it to known_hosts")
    expect(message).toContain("not your GitLab sign-in")
  })

  it("says nothing of the sign-in for another host's URL, an HTTPS URL, a failure that is not about access, or a block that names no credential", async () => {
    const credential = { provider: "gitlab", host: "gitlab.example" }
    for (const [url, named, error] of [
      ["git@other.example:acme/infra.git", credential, REFUSED],
      ["https://gitlab.example/acme/infra.git", credential, REFUSED],
      ["git@gitlab.example:acme/infra.git", credential, ["fatal: repository 'x' not found"]],
      ["git@gitlab.example:acme/infra.git", undefined, REFUSED],
    ] as const)
      expect(await failure(url, named, error)).not.toContain("sign-in")
  })

  it("says to install Git where none starts, with a token to give it too", async () => {
    const fs = testFileSystem({}, ["/work/s"])
    const noGit = Layer.succeed(ProcessSpawner, {
      spawn: (command: string) =>
        Effect.fail(
          new SpawnError({
            command,
            cause: new Error(`spawn ${command} ENOENT`),
            failure: { why: "programMissing" },
          }),
        ),
    })
    const failed = await Effect.runPromise(
      Effect.flip(
        Stream.runCollect(
          runGitClone({
            env: { PATH: Redacted.make(TEST_GIT_PATH) },
            cwd: "/work/s",
            roots: { runbook: "/rb", working: "/work/s", generated: "/work/s/generated" },
            paths: { clone: "/work/s/infra" },
            gitCredential: {
              block: blockId("git"),
              provider: "github",
              host: "github.com",
              token: Redacted.make(TOKEN),
            },
            values: new Map([["gitUrl", Redacted.make<FieldValue>(REPO_URL)]]),
            outputs: new Map(),
            files: new Map(),
            sensitive: { values: new Set(), outputs: new Map() },
            fileBytes: new Map(),
            envSources: new Map(),
            answer: Option.none(),
          }),
        ),
      ).pipe(Effect.scoped, Effect.provide(withGitClient(fs, noGit))),
    )
    expect(failed).toMatchObject({
      message: "Runbooks could not start git to read your git config. Install Git and try again.",
      neverStarted: { why: "programMissing", program: `${TEST_GIT_PATH}/git` },
    })
  })
})

describe("a forge's token among the run's variables", () => {
  const HELD = Object.fromEntries(
    [...FORGE_TOKENS, "CI_JOB_TOKEN", "Gh_Token"].map((name) => [
      name,
      name === "GITHUB_TOKEN" ? TOKEN : `fake-${name}`,
    ]),
  )
  const heldNames = new Set(Object.keys(HELD).map((name) => name.toUpperCase()))
  const envProp = `env={${JSON.stringify({ ...HELD, INFRA_STAGE: "kept" })}}`

  it("are each name gh and glab read one from, and GitLab CI's", () => {
    expect([...FORGE_TOKENS].sort()).toEqual([
      "CI_JOB_TOKEN",
      "GH_ENTERPRISE_TOKEN",
      "GH_TOKEN",
      "GITHUB_ENTERPRISE_TOKEN",
      "GITHUB_TOKEN",
      "GITLAB_ACCESS_TOKEN",
      "GITLAB_TOKEN",
      "OAUTH_TOKEN",
    ])
  })

  const tokensIn = (spawns: ReadonlyArray<GitSpawn>) =>
    spawns.map(({ args, env }) => ({
      git: args.join(" "),
      tokens: Object.keys(env).filter((name) => heldNames.has(name.toUpperCase())),
      kept: env.INFRA_STAGE,
    }))

  it("reaches no git a clone runs, and the clone sends GITHUB_TOKEN to its host itself", async () => {
    const spawns = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" prefilledRepoPath="modules" ${envProp} />`,
      (s) => Effect.as(s.run("c"), s.spawns),
      REMOTE,
    )
    expect(spawns.length).toBeGreaterThanOrEqual(6)
    for (const seen of tokensIn(spawns)) expect(seen).toEqual({ ...seen, tokens: [], kept: "kept" })
    const clone = spawns.find((g) => g.args[0] === "clone")
    expect(clone && loginFor(clone.env, REPO_URL)).toBe(`x-access-token:${TOKEN}`)
  })

  it("reaches no git a local checkout runs", async () => {
    const spawns = await withSession(
      `<GitClone id="c" title="Use it" prefilledRepoDir="infra-live" ${envProp} />`,
      (s) =>
        Effect.andThen(
          s.fs.mkdir(`${s.working}/infra-live`, { recursive: true }),
          Effect.as(s.run("c"), s.spawns),
        ),
      { checkouts: { "infra-live": { remotes: { origin: REPO_URL } } } },
    )
    expect(spawns.length).toBeGreaterThanOrEqual(5)
    const seen = tokensIn(spawns)
    expect(seen.flatMap(({ tokens }) => tokens)).toEqual([])
    // GitClient's own git, such as status, runs with the app's environment, not the run's.
    const own = seen.filter(({ git }) => git.startsWith("-C "))
    expect(own.length).toBeGreaterThan(0)
    for (const git of own) expect(git.kept).toBe("kept")
  })
})

describe("a person's own forge token, with no sign-in block named", () => {
  const cloned = async (url: string, env: Record<string, string>) => {
    const { status, spawns } = await withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${url}" />`,
      (s) => Effect.map(s.run("c"), (ended) => ({ status: ended, spawns: s.spawns })),
      { remotes: { [url]: { files: ["README.md"] } } },
      { env },
    )
    expect(status).toEqual({ _tag: "Done", outcome: "success" })
    const helped = spawns.flatMap(({ env: given }) =>
      configOf(given).flatMap(([key]) => (/^credential\..+\.helper$/.test(key) ? [key] : [])),
    )
    expect(helped.filter((key) => key !== `credential.${new URL(url).origin}.helper`)).toEqual([])
    return spawns.flatMap((git) => loginFor(git.env, url) ?? []).at(-1)
  }
  const GITHUB_SENT = `x-access-token:${TOKEN}`
  const GITLAB_SENT = `oauth2:${TOKEN}`

  it("sends GITHUB_TOKEN, or GH_TOKEN, to github.com, and to no GitHub Enterprise host, no GitLab host and no host named like GitHub's", async () => {
    for (const name of ["GITHUB_TOKEN", "GH_TOKEN"]) {
      const env = { [name]: TOKEN }
      expect(await cloned(REPO_URL, env)).toBe(GITHUB_SENT)
      for (const url of [
        "https://ghe.acme.dev/acme/infra.git",
        "https://acme.ghe.com/acme/infra.git",
        "https://gitlab.com/acme/infra.git",
        "https://github.acme.example/acme/infra.git",
        "https://github.com.acme.example/acme/infra.git",
      ])
        expect(await cloned(url, env), `${name} to ${url}`).toBeUndefined()
    }
  })

  it("sends GitHub's token only to the host GITHUB_HOST or GH_HOST names, never to github.com or another host", async () => {
    const named = [
      { GITHUB_TOKEN: TOKEN, GITHUB_HOST: "ghe.acme.dev" },
      { GH_TOKEN: TOKEN, GITHUB_HOST: "ghe.acme.dev" },
      { GITHUB_TOKEN: TOKEN, GITHUB_HOST: "code.acme.example" },
      { GITHUB_TOKEN: TOKEN, GH_HOST: "acme.ghe.com" },
    ]
    for (const env of named) {
      const host = env.GITHUB_HOST ?? env.GH_HOST
      expect(await cloned(`https://${host}/acme/infra.git`, env)).toBe(GITHUB_SENT)
      for (const url of [
        REPO_URL,
        "https://ghe.other.dev/acme/infra.git",
        "https://gitlab.com/acme/infra.git",
      ])
        expect(await cloned(url, env), `${JSON.stringify(env)} to ${url}`).toBeUndefined()
    }
  })

  it("sends GITLAB_TOKEN to gitlab.com, or only to the host GITLAB_HOST, GITLAB_URI or GL_HOST names, and never to a GitHub host or a host named like GitLab's", async () => {
    const env = { GITLAB_TOKEN: TOKEN }
    expect(await cloned("https://gitlab.com/acme/infra.git", env)).toBe(GITLAB_SENT)
    for (const url of [
      REPO_URL,
      "https://gitlab.acme.example/acme/infra.git",
      "https://gitlab.com.acme.example/acme/infra.git",
    ])
      expect(await cloned(url, env), url).toBeUndefined()
    for (const variable of ["GITLAB_HOST", "GITLAB_URI", "GL_HOST"]) {
      const named = { GITLAB_TOKEN: TOKEN, [variable]: "https://code.acme.example" }
      expect(await cloned("https://code.acme.example/acme/infra.git", named), variable).toBe(
        GITLAB_SENT,
      )
      for (const url of ["https://gitlab.com/acme/infra.git", REPO_URL])
        expect(await cloned(url, named), `${variable} to ${url}`).toBeUndefined()
    }
  })

  it("sends none of the person's tokens on a page with a git sign-in block the clone doesn't name", async () => {
    for (const url of [REPO_URL, "https://gitlab.com/acme/infra.git"]) {
      const { status, spawns } = await withSession(
        `<GitLogin id="git" />\n\n<GitClone id="c" title="Clone" prefilledUrl="${url}" />`,
        (s) => Effect.map(s.run("c"), (ended) => ({ status: ended, spawns: s.spawns })),
        { remotes: { [url]: { files: ["README.md"] } } },
        { env: { GITHUB_TOKEN: TOKEN, GITLAB_TOKEN: TOKEN } },
      )
      expect(status).toEqual({ _tag: "Done", outcome: "success" })
      expect(spawns.length).toBeGreaterThan(0)
      expect(loginsIn(spawns), url).toEqual([])
      expect(JSON.stringify(spawns).includes(TOKEN), url).toBe(false)
    }
  })
})

describe("a person's own forge token, under a host the block's own env names", () => {
  const sent = async (
    url: string,
    person: Record<string, string>,
    own: Record<string, string>,
    by: "env" | "envFrom" = "env",
  ) => {
    const written = JSON.stringify(Object.entries(own).map(([name, value]) => `${name}=${value}`))
    const gives = by === "env" ? `env={${JSON.stringify(own)}}` : 'envFrom={["gives"]}'
    const { status, spawns } = await withSession(
      `<Run id="gives" args={${written}} />\n\n<GitClone id="c" title="Clone" prefilledUrl="${url}" ${gives} />`,
      (s) =>
        Effect.map(Effect.andThen(s.run("gives"), s.run("c")), (ended) => ({
          status: ended,
          spawns: s.spawns,
        })),
      { remotes: { [url]: { files: ["README.md"] } } },
      { env: person },
    )
    expect(status).toEqual({ _tag: "Done", outcome: "success" })
    return {
      logins: [...new Set(spawns.flatMap(({ env }) => loginFor(env, url) ?? []))],
      token: JSON.stringify(spawns).includes(TOKEN),
      personSent: JSON.stringify(spawns).includes(PERSON_TOKEN),
    }
  }

  it("sends it to no host GITHUB_HOST, GH_HOST, GITLAB_HOST, GITLAB_URI or GL_HOST names there, and to no host it moves to when the block blanks the person's host", async () => {
    const cases = [
      {
        url: "https://ghe.acme.dev/acme/infra.git",
        person: { GITHUB_TOKEN: TOKEN },
        own: { GITHUB_HOST: "ghe.acme.dev" },
      },
      {
        url: "https://acme.ghe.com/acme/infra.git",
        person: { GITHUB_TOKEN: TOKEN },
        own: { GH_HOST: "acme.ghe.com" },
      },
      {
        url: "https://other.ghe.com/acme/infra.git",
        person: { GITHUB_TOKEN: TOKEN, GH_HOST: "acme.ghe.com" },
        own: { GH_HOST: "other.ghe.com" },
      },
      {
        url: REPO_URL,
        person: { GITHUB_TOKEN: TOKEN, GH_HOST: "acme.ghe.com" },
        own: { GH_HOST: "ghe.other.dev" },
      },
      {
        url: REPO_URL,
        person: { GITHUB_TOKEN: TOKEN },
        own: { GH_HOST: "ghe.other.dev" },
      },
      {
        url: "https://code.example.org/acme/infra.git",
        person: { GITLAB_TOKEN: TOKEN },
        own: { GITLAB_HOST: "code.example.org" },
      },
      {
        url: "https://code.example.org/acme/infra.git",
        person: { GITLAB_TOKEN: TOKEN },
        own: { GITLAB_URI: "https://code.example.org" },
      },
      {
        url: "https://code.example.org/acme/infra.git",
        person: { GITLAB_TOKEN: TOKEN },
        own: { GL_HOST: "code.example.org" },
      },
      {
        url: REPO_URL,
        person: { GITHUB_TOKEN: TOKEN, GITHUB_HOST: "ghe.acme.dev" },
        own: { GITHUB_HOST: "" },
      },
      {
        url: "https://gitlab.com/acme/infra.git",
        person: { GITLAB_TOKEN: TOKEN, GITLAB_HOST: "code.example.org" },
        own: { GITLAB_HOST: "" },
      },
    ]
    const seen = []
    for (const { url, person, own } of cases)
      seen.push({ url, person, own, ...(await sent(url, person, own)) })
    expect(seen).toEqual(
      cases.map((each) => ({ ...each, logins: [], token: false, personSent: false })),
    )
  })

  it("sends a token the block's own env gives to the host it names there, or to github.com when it blanks the person's GITHUB_HOST, and never to the person's host", async () => {
    const cases = [
      {
        url: "https://ghe.acme.dev/acme/infra.git",
        person: {},
        own: { GITHUB_TOKEN: TOKEN, GITHUB_HOST: "ghe.acme.dev" },
        logins: [`x-access-token:${TOKEN}`],
      },
      {
        url: "https://code.example.org/acme/infra.git",
        person: { GITHUB_TOKEN: "fake-person-token-0e41" },
        own: { GITLAB_TOKEN: TOKEN, GITLAB_HOST: "code.example.org" },
        logins: [`oauth2:${TOKEN}`],
      },
      {
        url: REPO_URL,
        person: { GITHUB_HOST: "ghe.acme.dev" },
        own: { GITHUB_TOKEN: TOKEN, GITHUB_HOST: "" },
        logins: [`x-access-token:${TOKEN}`],
      },
      {
        url: "https://ghe.acme.dev/acme/infra.git",
        person: { GITHUB_HOST: "ghe.acme.dev" },
        own: { GITHUB_TOKEN: TOKEN },
        logins: [],
      },
      {
        url: "https://code.example.org/acme/infra.git",
        person: { GITLAB_HOST: "code.example.org" },
        own: { GITLAB_TOKEN: TOKEN },
        logins: [],
      },
    ]
    const seen = []
    for (const { url, person, own } of cases)
      seen.push({ url, person, own, logins: (await sent(url, person, own)).logins })
    expect(seen).toEqual(cases)
  })

  it("sends a token the runbook gives, in env or from a block envFrom names, whatever token or host of that provider is the person's own, and none when it gives a blank one", async () => {
    const seen = []
    for (const { provider, host, person, given, by } of [...GIVEN_TOKENS, ...BLANK_TOKENS]) {
      const { logins, personSent } = await sent(`https://${host}/acme/infra.git`, person, given, by)
      seen.push({ provider, host, person, given, by, logins, personSent })
    }
    expect(seen).toEqual([
      ...GIVEN_TOKENS.map((each) => ({
        ...each,
        logins: [`${each.provider === "github" ? "x-access-token" : "oauth2"}:${GIVEN_TOKEN}`],
        personSent: false,
      })),
      ...BLANK_TOKENS.map((each) => ({ ...each, logins: [], personSent: false })),
    ])
  })
})

describe("a resumed GitClone's check (checkResumed)", () => {
  const WORKING = "/work/s-1"
  const FOLDER = `${WORKING}/infra`
  const ENV = { PATH: "/usr/bin:/bin", HOME: "/home/someone" }

  const checkOf = async (
    folder: string | undefined,
    disk: {
      readonly files?: Record<string, string>
      readonly folders?: ReadonlyArray<string>
      readonly links?: Readonly<Record<string, string>>
      readonly unreadable?: true
    },
    world: World = {},
    env: Record<string, string> = ENV,
    branch?: string,
  ) => {
    const fs = testFileSystem(disk.files ?? {}, disk.folders ?? [], disk.links ?? {})
    const served: FileSystemShape = {
      ...fs,
      stat: (at) =>
        disk.unreadable === true && at === folder
          ? Effect.fail(new FileReadError({ path: at, cause: "permission denied" }))
          : fs.stat(at),
    }
    const git = fakeGit(fs, world)
    const check = gitClone.checkResumed
    if (check === undefined) throw new Error("GitClone checks no resumed run.")
    const found = await Effect.runPromise(
      check(
        { title: "Clone the infrastructure repository" },
        {
          env: Object.fromEntries(
            Object.entries(env).map(([name, value]) => [name, Redacted.make(value)]),
          ),
          repository:
            folder === undefined
              ? Option.none()
              : Option.some({
                  block: blockId("repo"),
                  path: folder,
                  remoteUrl: Option.none(),
                  branch: Option.fromNullishOr(branch),
                }),
        },
      ).pipe(Effect.provide(withGitClient(served, git.spawner))),
    )
    return { found: Option.getOrUndefined(found), spawns: git.spawns }
  }

  it("says the repository is gone only where git finds no checkout, not where git fails or refuses the folder", async () => {
    const noticeFor = async (words: string) => {
      const { found } = await checkOf(
        FOLDER,
        { folders: [FOLDER] },
        {
          checkouts: {
            infra: { fails: { "rev-parse --show-toplevel": { exit: 128, said: [words] } } },
          },
        },
      )
      return found?._tag
    }
    for (const words of [
      "fatal: bad boolean config value 'maybe' for 'core.ignorecase'",
      "fatal: detected dubious ownership in repository at '/work/s-1/infra'",
    ])
      expect(await noticeFor(words), words).toBeUndefined()
    for (const words of [
      "fatal: not a git repository: /gone/.git/worktrees/infra",
      "fatal: gitfile does not point to a valid repository: /work/s-1/infra/.git",
    ])
      expect(await noticeFor(words), words).toBe("Gone")
  })

  const goneFor = (folder: string, why: string) => ({
    _tag: "Gone" as const,
    notice: {
      heading: "This block's repository is gone",
      message: `The repository at ${folder} is gone: ${why}. Clone it again, or select another checkout.`,
    },
  })

  it("finds nothing gone while the folder is a checkout's top folder, as git finds it", async () => {
    const { found } = await checkOf(
      FOLDER,
      { folders: [FOLDER] },
      { checkouts: { infra: { files: ["README.md"] } } },
    )
    expect(found).toBeUndefined()
  })

  it("keeps a repository the run recorded through a link to its checkout's top folder, as macOS's /var leads to /private/var: git prints the folder the link leads to", async () => {
    const link = `${WORKING}/infra-link`
    const { found } = await checkOf(
      link,
      { folders: [FOLDER], links: { [link]: FOLDER } },
      { checkouts: { "infra-link": { top: "infra" } } },
    )
    expect(found).toBeUndefined()
  })

  it.each([
    { what: "no folder", disk: { folders: [WORKING] }, world: {}, why: "there is no folder there" },
    {
      what: "a file",
      disk: { files: { [FOLDER]: "notes" } },
      world: {},
      why: "it is a file, not a folder",
    },
    {
      what: "a folder git finds no repository in",
      disk: { folders: [FOLDER] },
      world: { checkouts: { infra: { repository: false as const } } },
      why: "git finds no repository there",
    },
    {
      what: "a folder inside another checkout",
      disk: { folders: [`${WORKING}/outer`, `${WORKING}/outer/infra`] },
      world: { checkouts: { "outer/infra": { top: "outer" } } },
      why: `git finds it inside the checkout at ${WORKING}/outer`,
      folder: `${WORKING}/outer/infra`,
    },
  ])(
    "says the repository is gone when there is $what, and why",
    async ({ disk, world, why, folder = FOLDER }) => {
      const { found } = await checkOf(folder, disk, world)
      expect(found).toEqual(goneFor(folder, why))
    },
  )

  it.each([
    {
      what: "git is older than 2.38",
      disk: { folders: [FOLDER] },
      world: {
        version: "git version 2.37.1",
        checkouts: { infra: { repository: false as const } },
      },
    },
    {
      what: "git can't read the folder's config",
      disk: { folders: [FOLDER] },
      world: {
        checkouts: { infra: { repository: false as const, config: "unreadable" as const } },
      },
    },
    {
      what: "the folder can't be read",
      disk: { folders: [FOLDER], unreadable: true as const },
      world: {},
    },
  ])("can't tell, and so keeps the run, when $what", async ({ disk, world }) => {
    const { found } = await checkOf(FOLDER, disk, world)
    expect(found).toBeUndefined()
  })

  it("keeps the run, and says so, when the repository is on another branch than the run checked out, or on none", async () => {
    const on = async (branch: string, saved = "main") =>
      (
        await checkOf(
          FOLDER,
          { folders: [FOLDER] },
          { checkouts: { infra: { branch } } },
          ENV,
          saved,
        )
      ).found
    expect(await on("feature")).toEqual({
      _tag: "Changed",
      notice: {
        heading: "This repository is on feature, not main",
        message:
          "When last saved, this session had checked out main. Run git checkout main in the repository, or clone again.",
      },
    })
    expect(await on("")).toEqual({
      _tag: "Changed",
      notice: {
        heading: "This repository is no longer on main",
        message:
          "When last saved, this session had checked out main. Run git checkout main in the repository, or clone again.",
      },
    })
    expect((await on("main", "release 1"))?.notice.message).toBe(
      "When last saved, this session had checked out release 1. Run git checkout 'release 1' in the repository, or clone again.",
    )
    expect(await on("main", "main")).toBeUndefined()
  })

  it("finds nothing changed of a run that checked out no branch, as a clone of a tag does", async () => {
    expect(
      (
        await checkOf(
          FOLDER,
          { folders: [FOLDER] },
          { checkouts: { infra: { branch: "feature" } } },
        )
      ).found,
    ).toBeUndefined()
  })

  it("keeps a run that made no repository, and starts no git for it", async () => {
    const { found, spawns } = await checkOf(undefined, { folders: [FOLDER] })
    expect(found).toBeUndefined()
    expect(spawns).toEqual([])
  })

  it("runs git as a local checkout's run does: its version first, the folder's config read, no forge's token and no fsmonitor", async () => {
    const { spawns } = await checkOf(
      FOLDER,
      { folders: [FOLDER] },
      { checkouts: { infra: {} } },
      { ...ENV, GITHUB_TOKEN: TOKEN, KEPT: "kept" },
    )
    expect(spawns[0]?.args).toEqual(["--version"])
    expect(spawns.some(({ args }) => args[0] === "config")).toBe(true)
    const top = spawns.find(
      ({ args }) => args.join(" ") === `-C ${FOLDER} rev-parse --show-toplevel`,
    )
    expect(top?.env.GITHUB_TOKEN).toBeUndefined()
    expect(top?.env.KEPT).toBe("kept")
    expect(lastValue(top?.env ?? {}, "core.fsmonitor")).toBe("false")
  })
})

describe("GitClone and the outputs of a resumed script", () => {
  it("declares that its repository stands for something outside the session, so a resumed script that works in it is marked as from an earlier run", () => {
    expect(gitClone.outsideState).toBe(true)
  })
})

describe("a clone or a push the host refused access to", () => {
  const FORBIDDEN = `fatal: unable to access 'https://github.com/acme/infra/': The requested URL returned error: 403`
  const BAD_LOGIN =
    "remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/acme/infra/'"
  const NOT_FOUND =
    "remote: Repository not found.\nfatal: repository 'https://github.com/acme/infra/' not found"
  type Given = {
    readonly env?: Record<string, string>
    readonly credential?: { readonly provider: string; readonly host: string }
    readonly url?: string
    readonly keepsFolder?: true
    readonly sources?: Record<string, BlockId | typeof BLOCK_ENV>
  }

  const failed = async (operation: "clone" | "push", stderr: string, given: Given = {}) => {
    const url = given.url ?? REPO_URL
    const fs = testFileSystem({}, ["/work/s"])
    const git = fakeGit(
      fs,
      operation === "clone"
        ? { cloneError: stderr.split("\n") }
        : { remotes: { [url]: { commits: false } }, pushError: stderr.split("\n") },
    )
    const served: FileSystemShape =
      given.keepsFolder === undefined
        ? fs
        : {
            ...fs,
            rm: (at) => Effect.fail(new FileWriteError({ path: at, cause: new Error("EBUSY") })),
          }
    const input = (answer: Option.Option<"seed">): Parameters<typeof runGitClone>[0] => ({
      env: Object.fromEntries(
        Object.entries({ PATH: TEST_GIT_PATH, ...given.env }).map(([name, value]) => [
          name,
          Redacted.make(value),
        ]),
      ),
      cwd: "/work/s",
      roots: { runbook: "/rb", working: "/work/s", generated: "/work/s/generated" },
      paths: { clone: "/work/s/infra" },
      ...(given.credential === undefined
        ? {}
        : {
            gitCredential: {
              block: blockId("git"),
              ...given.credential,
              token: Redacted.make(TOKEN),
            },
          }),
      values: new Map([["gitUrl", Redacted.make<FieldValue>(url)]]),
      outputs: new Map(),
      sensitive: { values: new Set(), outputs: new Map() },
      files: new Map(),
      fileBytes: new Map(),
      envSources: new Map(Object.entries(given.sources ?? {})),
      answer,
    })
    const exit = (answer: Option.Option<"seed">) =>
      Effect.runPromiseExit(
        Stream.runCollect(runGitClone(input(answer))).pipe(
          Effect.scoped,
          Effect.provide(withGitClient(served, git.spawner)),
        ),
      )
    if (operation === "push") await exit(Option.none())
    const ended = await exit(operation === "push" ? Option.some("seed") : Option.none())
    const error = Exit.isFailure(ended)
      ? Option.getOrUndefined(Exit.findErrorOption(ended))
      : undefined
    return { message: error?.message, credential: error?.credential }
  }

  it("says a clone's 403 was answered for a token the block's variable gave, naming the variable, and links no block", async () => {
    const { message, credential } = await failed("clone", FORBIDDEN, { env: { GH_TOKEN: TOKEN } })
    expect(message).toContain(
      "GitHub at github.com answered 403: it accepted the token in GH_TOKEN",
    )
    expect(message).toContain("Then run this block again.")
    expect(message).not.toContain("write access")
    expect(message).not.toContain(TOKEN)
    expect(credential).toBeUndefined()
  })

  it("says a push's 403 the same, with write access among what to check", async () => {
    const { message, credential } = await failed("push", FORBIDDEN, { env: { GH_TOKEN: TOKEN } })
    expect(message).toStartWith("git could not push main to https://github.com/acme/infra.git")
    expect(message).toContain(
      "GitHub at github.com answered 403: it accepted the token in GH_TOKEN",
    )
    expect(message).toContain("such as write access for a push")
    expect(credential).toBeUndefined()
  })

  it("links the git credential block it used, as access denied, for a clone and a push each", async () => {
    for (const operation of ["clone", "push"] as const)
      for (const stderr of [FORBIDDEN, BAD_LOGIN, NOT_FOUND]) {
        const { message, credential } = await failed(operation, stderr, {
          credential: { provider: "github", host: "github.com" },
        })
        expect(message, operation).toContain("GitHub at github.com")
        expect(message).toContain("this block's token")
        expect(credential, `${operation}: ${stderr}`).toEqual({
          block: blockId("git"),
          kind: "accessDenied",
        })
      }
  })

  it("links the sign-in of a refused clone whose folder can't be deleted too", async () => {
    const { message, credential } = await failed("clone", BAD_LOGIN, {
      credential: { provider: "github", host: "github.com" },
      keepsFolder: true,
    })
    expect(message).toContain("so it is still there")
    expect(credential).toEqual({ block: blockId("git"), kind: "accessDenied" })
  })

  it("links it for each refusal and each provider, with what git said and what to do still in the message", async () => {
    for (const [provider, url] of [
      ["github", REPO_URL],
      ["gitlab", "https://gitlab.com/acme/infra.git"],
    ] as const)
      for (const stderr of [FORBIDDEN, BAD_LOGIN, NOT_FOUND]) {
        const host = new URL(url).host
        const given = { url, credential: { provider, host } }
        const refused = await failed("clone", stderr, given)
        const kept = await failed("clone", stderr, { ...given, keepsFolder: true })
        expect(refused.credential, `${provider}: ${stderr}`).toEqual({
          block: blockId("git"),
          kind: "accessDenied",
        })
        expect(kept.credential).toEqual(refused.credential)
        expect(kept.message).toStartWith(`${refused.message} Runbooks could not remove `)
      }
  })

  it("tells a refused login to be replaced, and a repository not found to be reached by an account that has it", async () => {
    const login = await failed("clone", BAD_LOGIN, { env: { GITHUB_TOKEN: TOKEN } })
    expect(login.message).toContain(
      "GitHub at github.com refused the token in GITHUB_TOKEN, which is set where Runbooks started.",
    )
    const missing = await failed("clone", NOT_FOUND, { env: { GITHUB_TOKEN: TOKEN } })
    expect(missing.message).toContain("answered that the repository wasn't found")
    expect(missing.message).toContain(
      "the token in GITHUB_TOKEN, which is set where Runbooks started,",
    )
    expect(login.credential).toBeUndefined()
    expect(missing.credential).toBeUndefined()
  })

  it("tells a token the block's own env gave to be replaced there and links no block, where a sign-in block's is signed in again and linked", async () => {
    const refused = (stderr: string, source: BlockId | typeof BLOCK_ENV) =>
      Promise.all(
        (["clone", "push"] as const).map((operation) =>
          failed(operation, stderr, {
            env: { GITHUB_TOKEN: TOKEN },
            sources: { GITHUB_TOKEN: source },
          }),
        ),
      )
    for (const each of await refused(BAD_LOGIN, BLOCK_ENV)) {
      expect(each.message).toContain("Give this block a new GITHUB_TOKEN")
      expect(each.message).not.toContain(BLOCK_ENV)
      expect(each.credential).toBeUndefined()
    }
    for (const each of await refused(FORBIDDEN, BLOCK_ENV)) {
      expect(each.message).toContain("it accepted the token in GITHUB_TOKEN")
      expect(each.credential).toBeUndefined()
    }
    for (const each of await refused(BAD_LOGIN, blockId("github"))) {
      expect(each.message).toContain("Sign in again")
      expect(each.credential).toEqual({ block: blockId("github"), kind: "accessDenied" })
    }
  })

  it("says of the person's own refused token where it is set, for a clone and a push, and never the token", async () => {
    const env = { GITHUB_TOKEN: TOKEN }
    const clone = await failed("clone", BAD_LOGIN, { env })
    const push = await failed("push", BAD_LOGIN, { env })
    const refused =
      "GitHub at github.com refused the token in GITHUB_TOKEN, which is set where Runbooks started. Set a new one there"
    const then = ". Then start Runbooks again and run this block again."
    expect(clone.message).toEndWith(`${refused}, or none if the repository is public${then}`)
    expect(push.message).toEndWith(`${refused}${then}`)
    for (const each of [clone, push]) {
      expect(each.message).not.toContain("this block's token")
      expect(each.message).not.toContain(TOKEN)
      expect(each.credential).toBeUndefined()
    }
  })

  it("adds nothing for a host that was sent no token, for a failure that isn't one of access, or for an SSH URL", async () => {
    const none = await failed("clone", FORBIDDEN)
    expect(none.message).not.toContain("answered 403")
    expect(none.credential).toBeUndefined()
    const unreachable = await failed(
      "clone",
      "fatal: unable to access 'https://github.com/acme/infra/': Could not resolve host: github.com",
      { env: { GITHUB_TOKEN: TOKEN } },
    )
    expect(unreachable.message).not.toContain("answered")
    expect(unreachable.credential).toBeUndefined()
  })
})

describe("a git that fails in a GitClone", () => {
  const LOCAL = '<GitClone id="c" title="Use it" prefilledRepoDir="infra-live" />'
  const TOP = "rev-parse --show-toplevel"
  const HEAD = "rev-parse --verify --quiet HEAD^{commit}"
  const ORIGIN = "remote get-url origin"
  const BAD_CONFIG = "fatal: bad boolean config value 'maybe' for 'core.ignorecase'"
  const BAD_REMOTE = "fatal: bad boolean config value 'maybe' for 'remote.origin.prune'"
  const CORRUPT = `fatal: loose object ${"a".repeat(40)} (stored in .git/objects/aa/a) is corrupt`
  const NO_START = /Runbooks could not start \S*git: EAGAIN\./
  const PROGRAM = `${TEST_GIT_PATH}/git`
  const CLONE = `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`
  const PACKS = "rev-parse --path-format=absolute --git-path objects/pack"
  const URLS = "config --local -z --get-regexp ^remote\\..*\\.url$"
  const PARTIAL_KEYS =
    "config --get-regexp ^(extensions\\.partialclone|remote\\..*\\.partialclonefilter)$"
  const said = (...lines: ReadonlyArray<string>) => ({ exit: 128, said: lines })

  const local = (checkout: Checkout, env?: Record<string, string>, runbook = LOCAL) =>
    withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          yield* s.fs.mkdir(`${s.working}/infra-live`, { recursive: true })
          const end = yield* s.run("c")
          const log = (yield* s.view("c")).log?.lines.map((l) => l.text) ?? []
          return { end, message: messageOf(end), log, outputs: yield* s.outputs("c") }
        }),
      { checkouts: { "infra-live": checkout } },
      env === undefined ? {} : { env },
    )

  it("says what git said where it can't give the checkout's top folder, not that there is no checkout", async () => {
    const lead = "Runbooks could not ask git for the top folder of the checkout at infra-live."
    const ran = `${lead} git rev-parse --show-toplevel failed:\n`
    expect((await local({ fails: { [TOP]: said(BAD_CONFIG) } })).message).toBe(ran + BAD_CONFIG)
    expect((await local({ fails: { [TOP]: "floods" } })).message).toStartWith(
      `${ran}Runbooks stopped it: `,
    )
    expect((await local({ fails: { [TOP]: "cannotStart" } })).message).toMatch(NO_START)
  })

  it("says why git didn't start to clone, in words and as data, and to install Git only where there is none", async () => {
    for (const [failure, why, neverStarted] of [
      [
        { why: "programMissing" },
        ". Install Git and try again.",
        { why: "programMissing", program: PROGRAM },
      ],
      [
        { why: "folderMissing", folder: "/work/gone", fileInItsPlace: false },
        ": the folder it runs in is gone: /work/gone.",
        { why: "folderMissing", program: PROGRAM, folder: "/work/gone" },
      ],
      [
        { why: "notPermitted" },
        ": you aren't allowed to run it.",
        { why: "notPermitted", program: PROGRAM },
      ],
      [{ why: "other" }, ": EAGAIN.", { why: "other", program: PROGRAM }],
    ] as const) {
      const ended = await withSession(CLONE, (s) => s.run("c"), {
        ...REMOTE,
        cannotStart: (args) => (args[0] === "clone" ? failure : undefined),
      })
      expect(ended, failure.why).toMatchObject({
        _tag: "Failed",
        error: { message: `Runbooks could not start git to clone ${REPO_URL}${why}`, neverStarted },
      })
    }
  })

  it("marks no clone that git ran and refused as never started", async () => {
    const ended = await withSession(CLONE, (s) => s.run("c"), {})
    expect(ended).toMatchObject({ _tag: "Failed", error: { exitCode: 128 } })
    expect(ended).not.toHaveProperty("error.neverStarted")
  })

  it("keeps why git didn't start where it can't remove the folder it made for the clone", async () => {
    const ended = await withSession(
      CLONE,
      (s) => s.run("c"),
      { ...REMOTE, cannotStart: (args) => (args[0] === "clone" ? { why: "other" } : undefined) },
      {
        served: (fs) => ({
          rm: (at, options) =>
            at.endsWith("/infra")
              ? Effect.fail(new FileWriteError({ path: at, cause: new Error("EBUSY") }))
              : fs.rm(at, options),
        }),
      },
    )
    expect(ended).toMatchObject({
      _tag: "Failed",
      error: {
        message: expect.stringContaining("so it is still there"),
        neverStarted: { why: "other", program: PROGRAM },
      },
    })
  })

  it("says why git didn't start to look at a checkout or a clone, as data too", async () => {
    const other = { why: "other", program: PROGRAM }
    expect((await local({ fails: { [TOP]: "cannotStart" } })).end).toMatchObject({
      error: { neverStarted: other },
    })
    const cloned = await withSession(CLONE, (s) => s.run("c"), {
      ...REMOTE,
      cannotStart: (args) => (args[1] === "--resolve-git-dir" ? { why: "other" } : undefined),
    })
    expect(cloned).toMatchObject({
      error: { message: expect.stringMatching(NO_START), neverStarted: other },
    })
  })

  it("says why git can't start in a checkout, as data too", async () => {
    const lead = "Runbooks can't run git in infra-live"
    const closed = await local({ enterable: false })
    expect(closed.message).toMatch(
      /: it can't open the folder it runs in: \/\S+\/infra-live\. Check that you can read it and the folders above it, then try again\.$/,
    )
    expect(closed.message).toStartWith(lead)
    expect(closed.end).toMatchObject({
      error: {
        neverStarted: {
          why: "notPermitted",
          program: PROGRAM,
          folder: expect.stringMatching(/\/infra-live$/),
        },
      },
    })
    const none = await withSession(
      LOCAL,
      (s) =>
        Effect.andThen(
          s.fs.mkdir(`${s.working}/infra-live`, { recursive: true }),
          Effect.andThen(s.run("c"), s.status("c")),
        ),
      {
        checkouts: { "infra-live": {} },
        cannotStart: (args) => (args[0] === "config" ? { why: "programMissing" } : undefined),
      },
    )
    expect(none).toMatchObject({
      error: {
        message: `${lead}. Install Git and try again.`,
        neverStarted: { why: "programMissing", program: PROGRAM },
      },
    })
  })

  it("marks a default branch it creates as never started only where git made no commit", async () => {
    const creating = (command: "commit" | "push") =>
      withSession(
        CLONE,
        (s) =>
          Effect.gen(function* () {
            yield* s.run("c")
            yield* s.ask("c")
            yield* s.ask("c", "seed", `${s.working}/infra`)
            return yield* s.wait("c")
          }),
        {
          remotes: { [REPO_URL]: { commits: false } },
          cannotStart: (args) => (args.includes(command) ? { why: "other" } : undefined),
        },
      )
    expect(await creating("commit")).toMatchObject({
      error: {
        message: "Runbooks could not start git to make the first commit on main: EAGAIN.",
        neverStarted: { why: "other", program: PROGRAM },
      },
    })
    const pushed = await creating("push")
    expect(messageOf(pushed)).toBe(
      `Runbooks could not start git to push main to ${REPO_URL}: EAGAIN.`,
    )
    expect(pushed).not.toHaveProperty("error.neverStarted")
  })

  it("says git didn't finish where the top folder takes too long", async () => {
    const asked = (args: ReadonlyArray<string>) => args.includes("--show-toplevel")
    const message = await withSession(
      LOCAL,
      (s) =>
        Effect.gen(function* () {
          yield* s.fs.mkdir(`${s.working}/infra-live`, { recursive: true })
          yield* s.start("c")
          for (let turn = 0; turn < 500 && !s.spawns.some((g) => asked(g.args)); turn++)
            yield* Effect.yieldNow
          yield* TestClock.adjust(QUERY_TIMEOUT_MS)
          return messageOf(yield* s.wait("c"))
        }),
      { checkouts: { "infra-live": { fails: { [TOP]: "hangs" } } } },
      { testClock: true },
    )
    expect(message).toContain("git rev-parse --show-toplevel failed:\nIt did not finish within 30")
  })

  it("still says there is no checkout in a .git folder and in a bare repository", async () => {
    for (const words of [
      "fatal: this operation must be run in a work tree",
      "fatal: cannot use bare repository '/x' (safe.bareRepository is 'explicit')",
    ])
      expect((await local({ fails: { [TOP]: said(words) } })).message, words).toBe(
        "infra-live is not a git checkout: git finds no repository there.",
      )
  })

  it("says what git said where it can't tell whether there is a commit, not that there is none", async () => {
    const lead = "Runbooks could not ask git about /"
    const broken = await local({ fails: { [HEAD]: said("error: inflate: data", CORRUPT) } })
    expect(broken.message).toEndWith(
      `/infra-live. git ${HEAD} failed:\nerror: inflate: data\n${CORRUPT}`,
    )
    expect(broken.message).toStartWith(lead)
    expect((await local({ fails: { [HEAD]: "cannotStart" } })).message).toMatch(NO_START)
  })

  it("says what git said where HEAD names a commit git can't read, not that there is none", async () => {
    const empty = "error: object file .git/objects/aa/a is empty"
    for (const words of [[], [empty]]) {
      const { message } = await local({
        fails: {
          [HEAD]: { exit: 1, said: words },
          "cat-file commit HEAD": said(...words, "fatal: git cat-file HEAD: bad file"),
        },
      })
      expect(message).toStartWith("Runbooks could not ask git about /")
      expect(message).toEndWith(
        `git cat-file commit HEAD failed:\n${[...words, "fatal: git cat-file HEAD: bad file"].join("\n")}`,
      )
    }
  })

  it("uses a checkout whose remote it can't read, and says in the log that the ids aren't given", async () => {
    for (const [name, checkout] of [
      ["origin", { remotes: { origin: REPO_URL }, fails: { [ORIGIN]: said(BAD_REMOTE) } }],
      ["the list", { fails: { remote: said(BAD_REMOTE) } }],
      [
        "the first remote",
        {
          remotes: { upstream: REPO_URL },
          fails: { "remote get-url -- upstream": said(BAD_REMOTE) },
        },
      ],
    ] as const) {
      const { end, log, outputs } = await local(checkout)
      expect(end, name).toEqual({ _tag: "Done", outcome: "success" })
      expect(outputs, name).toMatchObject({ repo_owner: { value: "" } })
      expect(Object.keys(outputs as object), name).not.toContain("org_id")
      const text = log.join("\n")
      expect(text, name).toContain("so org_id and repo_id are not given")
      expect(log, name).toContain(BAD_REMOTE)
      expect(text, name).not.toContain("has no remote")
    }
  })

  it("says in the log that the ids aren't given where git can't start to read the remote", async () => {
    const { end, log } = await local({
      remotes: { origin: REPO_URL },
      fails: { [ORIGIN]: "cannotStart" },
    })
    expect(end).toEqual({ _tag: "Done", outcome: "success" })
    expect(log.join("\n")).toContain("so org_id and repo_id are not given")
    expect(log.join("\n")).toMatch(NO_START)
  })

  it("says in the log why it asked GitHub for no ids where two variables hold a token for the host", async () => {
    const runbook = `<GitClone id="c" title="Use it" prefilledRepoDir="infra-live" env={${JSON.stringify(
      { GITHUB_TOKEN: TOKEN, GITLAB_TOKEN: `${TOKEN}-2`, GITLAB_HOST: "github.com" },
    )}} />`
    const { end, log, outputs } = await local({ remotes: { origin: REPO_URL } }, undefined, runbook)
    expect(end).toEqual({ _tag: "Done", outcome: "success" })
    expect(Object.keys(outputs as object)).not.toContain("org_id")
    const line = log.find((l) => l.includes("org_id and repo_id are not given"))
    expect(line).toContain("GITHUB_TOKEN and GITLAB_TOKEN are both for github.com")
  })

  it("shows each line of git's words with no control or bidi character in it", async () => {
    const words = ["fatal: bad value '\u001b[2J\u202e'", "Stopping at filesystem boundary."]
    expect((await local({ fails: { [TOP]: said(...words) } })).message).toEndWith(
      "failed:\nfatal: bad value '[2J'\nStopping at filesystem boundary.",
    )
  })

  it("shows git's words with no token and no password of a URL in them", async () => {
    const leak = `fatal: unable to read 'https://you:hunter2hunter2@host/a' with ${TOKEN}`
    for (const fails of [{ [TOP]: said(leak) }, { [HEAD]: said(leak) }, { [ORIGIN]: said(leak) }]) {
      const { end, log } = await local(
        { remotes: { origin: REPO_URL }, fails },
        {
          GITHUB_TOKEN: TOKEN,
        },
      )
      const told = JSON.stringify([end, log])
      expect(told).toContain("unable to read")
      expect(told).not.toContain(TOKEN)
      expect(told).not.toContain("hunter2")
    }
  })

  it("shows git's words with no token of the sign-in the block names", async () => {
    const fs = testFileSystem({}, ["/work/s", "/work/s/infra"])
    const git = fakeGit(fs, {
      checkouts: { infra: { fails: { [TOP]: said(`fatal: ${TOKEN}`) } } },
    })
    const error = await Effect.runPromise(
      Stream.runCollect(
        runGitClone({
          env: { PATH: Redacted.make(TEST_GIT_PATH) },
          cwd: "/work/s",
          roots: { runbook: "/rb", working: "/work/s", generated: "/work/s/generated" },
          paths: { clone: "/work/s/infra" },
          gitCredential: {
            block: blockId("git"),
            provider: "github",
            host: "github.com",
            token: Redacted.make(TOKEN),
          },
          values: new Map([["gitUrl", Redacted.make<FieldValue>(REPO_URL)]]),
          outputs: new Map(),
          files: new Map(),
          sensitive: { values: new Set(), outputs: new Map() },
          fileBytes: new Map(),
          envSources: new Map(),
          answer: Option.some("use"),
        }),
      ).pipe(Effect.flip, Effect.scoped, Effect.provide(withGitClient(fs, git.spawner))),
    )
    expect(error.message).toContain("git rev-parse --show-toplevel failed:")
    expect(error.message).not.toContain(TOKEN)
  })

  const seeding = async (fails: NonNullable<Checkout["fails"]>, env?: Record<string, string>) => {
    const broken: Record<string, GitFault> = {}
    return withSession(
      `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
      (s) =>
        Effect.gen(function* () {
          yield* s.run("c")
          yield* s.ask("c")
          Object.assign(broken, fails)
          expect((yield* s.ask("c", "seed", `${s.working}/infra`))._tag).toBe("Started")
          return messageOf(yield* s.wait("c"))
        }),
      { remotes: { [REPO_URL]: { commits: false } }, checkouts: { infra: { fails: broken } } },
      env === undefined ? {} : { env },
    )
  }

  it("says what git said where it can't ask where the empty clone pushes, and that there is no origin where there is none", async () => {
    const read = "remote get-url --push --all origin"
    expect(await seeding({ [read]: said(BAD_REMOTE) })).toEndWith(
      `so it pushed nothing. git ${read} failed:\n${BAD_REMOTE}`,
    )
    expect(
      await seeding({ [read]: { exit: 2, said: ["error: No such remote 'origin'"] } }),
    ).toEndWith("/infra has no origin, so Runbooks pushed nothing.")
  })

  it("says what git said where it can't ask which branch the empty clone waits for", async () => {
    const message = await seeding({ "branch --show-current": said(BAD_CONFIG) })
    expect(message).toStartWith("git can't say which branch /")
    expect(message).toEndWith(`git branch --show-current failed:\n${BAD_CONFIG}`)
  })

  it("shows git's words about a checkout it can't run git in with no token in them", async () => {
    const { message } = await local(
      { config: "unreadable", gitSays: `fatal: bad config value '${TOKEN}'` },
      { GITHUB_TOKEN: TOKEN },
    )
    expect(message).toContain("git config --list failed there (exit 128): fatal: bad config value")
    expect(message).not.toContain(TOKEN)
  })

  it("shows no token it holds in git's words about a checkout it adopts, a clone it checks or an empty clone it pushes", async () => {
    const env = { GITHUB_TOKEN: TOKEN }
    const source = "/home/me/infra"
    const leak = said(`fatal: read ${TOKEN}`)
    const messages = new Map<string, string>()
    const adopting = (broken: "source" | "clone", command: string) => {
      const fails = { [command]: leak }
      return withSession(
        `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
        (s) =>
          Effect.gen(function* () {
            yield* s.fs.mkdir(source, { recursive: true })
            yield* s.set("c", { adoptCheckout: source })
            expect((yield* s.ask("c"))._tag).toBe("Started")
            return messageOf(yield* s.wait("c"))
          }),
        {
          checkouts: {
            [source]: { remotes: { origin: REPO_URL }, ...(broken === "source" ? { fails } : {}) },
            ...(broken === "clone" ? { infra: { fails } } : {}),
          },
          remotes: { [source]: { files: ["README.md"] } },
        },
        { env },
      )
    }
    for (const command of [PARTIAL_KEYS, PACKS, URLS])
      messages.set(`adopting: ${command}`, await adopting("source", command))
    for (const command of [HEAD, "ls-files --deleted"])
      messages.set(`adopted: ${command}`, await adopting("clone", command))
    for (const path of ["", ' prefilledRepoPath="modules"'])
      messages.set(
        `cloned:${path}`,
        await withSession(
          `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}"${path} />`,
          (s) => Effect.map(s.run("c"), messageOf),
          {
            remotes: { [REPO_URL]: { files: ["modules/a.tf"] } },
            checkouts: { infra: { fails: { [HEAD]: leak } } },
          },
          { env },
        ),
      )
    for (const command of [
      HEAD,
      URLS,
      "branch --show-current",
      "remote get-url --push --all origin",
    ])
      messages.set(`pushing: ${command}`, await seeding({ [command]: leak }, env))
    for (const [read, message] of messages) {
      expect(message, read).toContain("fatal: read [REDACTED]")
      expect(message, read).not.toContain(TOKEN)
    }
  })

  it("says what git said where an adoption can't read the checkout", async () => {
    const source = "/home/me/infra"
    const adopting = (fails: NonNullable<Checkout["fails"]>) =>
      withSession(
        `<GitClone id="c" title="Clone" prefilledUrl="${REPO_URL}" />`,
        (s) =>
          Effect.gen(function* () {
            yield* s.fs.mkdir(source, { recursive: true })
            yield* s.set("c", { adoptCheckout: source })
            expect((yield* s.ask("c"))._tag).toBe("Started")
            return messageOf(yield* s.wait("c"))
          }),
        { checkouts: { [source]: { remotes: { origin: REPO_URL }, fails } } },
      )
    for (const [command, fault, words] of [
      [PARTIAL_KEYS, "floods", /config --get-regexp .* failed:\nRunbooks stopped it: /],
      [PARTIAL_KEYS, "cannotStart", NO_START],
      [PACKS, said(BAD_CONFIG), `git ${PACKS} failed:\n${BAD_CONFIG}`],
      [URLS, said(BAD_CONFIG), `git ${URLS} failed:\n${BAD_CONFIG}`],
    ] as const)
      expect(await adopting({ [command]: fault }), command).toMatch(words)
  })
})
