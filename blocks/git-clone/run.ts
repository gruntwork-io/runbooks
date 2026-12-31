import { Clock, Effect, Option, Predicate, Queue, Redacted, Ref, Result, Stream } from "effect"
import {
  type BlockId,
  type GitCredentialRef,
  type ResumedCheck,
  type ResumedRun,
  type RunEnv,
  type TaskEvent,
  TaskFailed,
  type TaskInput,
} from "@runbooks/blocks-core/contract"
import {
  boundText,
  type CloneBound,
  passedBound,
  tooLongText,
  watchBounds,
} from "@runbooks/core/domain/git/cloneBounds"
import { buildCloneSteps, normalizeRepoPath } from "@runbooks/core/domain/git/cloneSteps"
import { labelInside } from "@runbooks/core/relative-path"
import { redactSourceCredentials } from "@runbooks/core/remote-source"
import {
  changeWord,
  stillUncommitted,
  uncommittedFiles,
} from "@runbooks/core/domain/git/earlierChanges"
import { GIT_VERSION_CHECK, stopped } from "@runbooks/core/domain/git/env"
import { type AccessRefusal, accessRefusal } from "@runbooks/core/domain/git/accessRefusal"
import {
  ended,
  type GitFailure,
  gitFailureOf,
  isNoCheckout,
  isNoOrigin,
  isNoRepository,
  isRemoteLine,
  lastLineOf,
  reasonLinesOf,
} from "@runbooks/core/domain/git/failure"
import { gitCouldNotStart, gitUnread, gitUnreadIn } from "@runbooks/core/domain/git/operations"
import {
  type GitRemoteUrl,
  gitRemoteOwnerRepo,
  gitRemoteWebHost,
  parseGitRemoteUrl,
  hasUnencodedPassword,
  UNENCODED_PASSWORD,
} from "@runbooks/core/domain/git/remote-url"
import {
  heldTokens,
  isForgeToken,
  tokensFor,
  type VariablesToken,
  variablesTokens,
} from "@runbooks/core/domain/git/token-host"
import {
  GIT_PROVIDER_FACTS,
  type GitProvider,
  isGitProvider,
  providerNamedBy,
} from "@runbooks/core/domain/git/providers"
import {
  addressWithoutCredentials,
  gitCredentialUsername,
  stripUrlCredentials,
} from "@runbooks/core/domain/git/url"
import { quoted } from "@runbooks/core/domain/vcs/forge-failure"
import { endsInPartOf, redactSecrets } from "@runbooks/core/domain/vcs/redact"
import {
  MAX_SHELL_WORD,
  namedWord,
  isSafeShellWord,
  shellWord,
} from "@runbooks/core/domain/exec/blockEnv"
import { deleteCheckoutInside, parentOf } from "@runbooks/core/domain/files/deleteInside"
import { GitError, neverStartedOf, type SpawnError } from "@runbooks/core/errors"
import { errorMessage } from "@runbooks/core/errors/message"
import { LIMITS } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { GitClient, type GitEnvironment } from "@runbooks/core/services/GitClient"
import { GitHubClient } from "@runbooks/core/services/GitHubClient"
import {
  collectOutput,
  linesCut,
  type CutLine,
  quoteLines,
  wholeLines,
} from "@runbooks/core/services/ProcessSpawner"
import type { GitCloneReferenced } from "./block.ts"
import { isCloneUrl } from "./cloneFolder.ts"
import { FIELD, sourceOf, textOf } from "./fields.ts"
import { sshRemoteForSignIn, sshSignInNote } from "./sshUrl.ts"
import { type CloneFindings, earlierChangesSaid } from "./findings.ts"

export const OUTPUTS = {
  clone_path: { sensitive: false },
  repo_owner: { sensitive: false },
  repo_name: { sensitive: false },
  org_id: { sensitive: false },
  repo_id: { sensitive: false },
} as const

type OutputKey = keyof typeof OUTPUTS
export type CloneEvent = TaskEvent<OutputKey, CloneFindings>
type Event = CloneEvent
type GitEnv = Record<string, string | undefined>

export const QUERY_TIMEOUT_MS = 30_000

const failed = (message: string) => new TaskFailed({ message })

const failedBy = (error: GitError | SpawnError, message: string) =>
  new TaskFailed({
    message,
    ...(error._tag === "SpawnError" ? { neverStarted: neverStartedOf(error) } : {}),
  })

const namedPath = (path: string): string => namedWord(path, MAX_SHELL_WORD)

const namedReason = (cause: unknown): string => namedPath(errorMessage(cause))

const pastBound = (
  bound: CloneBound,
  folder: string,
  repoPath: string | undefined,
  left: string | undefined,
) => {
  const passed =
    bound.kind === "tooLong"
      ? `The clone holds ${tooLongText(bound.path, folder)}, a path longer than this system opens, so Runbooks can't measure what is under it.`
      : `The clone passed ${boundText(bound.kind)}, the most Runbooks takes for one clone.`
  const useExisting = "run the block again and choose Use existing, which uses the folder as it is."
  if (left !== undefined) {
    const yours = `clone the repository into it yourself, ${useExisting}`
    return failed(
      `${passed} ${left} Delete it, then ${repoPath === undefined ? `set Repo Path to the one folder you need, to clone less; or ${yours}` : yours}`,
    )
  }
  const yours = `the repository into ${namedPath(folder)} yourself, then ${useExisting}`
  return failed(
    `${passed} ${repoPath === undefined ? `To clone less, set Repo Path to the one folder you need. Or clone ${yours}` : `Clone ${yours}`}`,
  )
}

const gitVariables = (env: RunEnv): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env)
      .filter(([name]) => !isForgeToken(name))
      .map(([name, value]) => [name, Redacted.value(value)]),
  )

const log = (line: string): Event => ({ _tag: "Log", stream: "stdout", line })

const HINT_LINES = 20

const withAccessRefusal = (
  said: string,
  exitCode: number,
  failure: GitFailure,
  hint: (failure: GitFailure) => string,
  refusal: (failure: GitFailure) => AccessRefusal | undefined,
): TaskFailed => {
  const access = refusal(failure)
  return new TaskFailed({
    message: `${said}${hint(failure)}${access === undefined ? "" : ` ${access.text}`}`,
    exitCode,
    ...(access?.credential === undefined ? {} : { credential: access.credential }),
  })
}

const whyGitSaid = (stderr: string): string =>
  reasonLinesOf({ stderr })
    .map((line) => quoted(line, undefined))
    .join("\n")

const HELD_MILLIS = 1_000

/** A `remote:` line that ends in the start of a held token waits a second for the next, which may hold its rest. */
const hidden = <E, R>(
  output: Stream.Stream<CutLine, E, R>,
  secrets: ReadonlyArray<string>,
): Stream.Stream<CutLine, E, R> => {
  const shown = (said: CutLine): ReadonlyArray<CutLine> =>
    redactSecrets(said.line, secrets)
      .split("\n")
      .map((line, at, all) => ({ ...said, line, cut: at === all.length - 1 ? said.cut : 0 }))
  return Stream.unwrap(
    Effect.gen(function* () {
      const printed = yield* Stream.toQueue(output, { capacity: 64 })
      let waiting: { readonly said: CutLine; readonly until: number } | undefined
      const held = () => (waiting === undefined ? [] : shown(waiting.said))
      const step = Effect.gen(function* () {
        const take = Queue.take(printed)
        const next =
          waiting === undefined
            ? yield* Effect.asSome(take)
            : yield* Effect.timeoutOption(take, waiting.until - (yield* Clock.currentTimeMillis))
        if (Option.isNone(next)) {
          const late = held()
          waiting = undefined
          return late
        }
        const remote = next.value.source === "stderr" && isRemoteLine(next.value.line)
        const joined = remote ? waiting : undefined
        const said =
          joined === undefined
            ? next.value
            : { ...next.value, line: `${joined.said.line}\n${next.value.line}` }
        const before = joined === undefined ? held() : []
        const waits =
          remote &&
          said.cut === 0 &&
          said.line.length < LIMITS.maxLogLineLength &&
          endsInPartOf(secrets, said.line)
        const until = waiting?.until ?? (yield* Clock.currentTimeMillis) + HELD_MILLIS
        waiting = waits ? { said, until } : undefined
        return waits ? before : [...before, ...shown(said)]
      })
      return Stream.fromEffectRepeat(step).pipe(
        Stream.flattenIterable,
        Stream.concat(Stream.suspend(() => Stream.fromIterable(held()))),
      )
    }),
  )
}

const gitStep = (
  args: ReadonlyArray<string>,
  env: GitEnvironment,
  what: string,
  secrets: ReadonlyArray<string>,
  hint: (failure: GitFailure) => string = () => "",
  refusal: (failure: GitFailure) => AccessRefusal | undefined = () => undefined,
  cwd?: string,
): Stream.Stream<Event, TaskFailed, GitClient> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const git = yield* GitClient
      const recent = yield* Ref.make<ReadonlyArray<string>>([])
      const running = yield* git
        .start(args, env, cwd)
        .pipe(
          Effect.mapError((error) =>
            failedBy(
              error,
              error._tag === "GitError"
                ? error.stderr
                : gitCouldNotStart(error, `Runbooks could not start git to ${what}`),
            ),
          ),
        )
      const cutLines = linesCut(running.output, LIMITS.maxLogLineLength)
      const lines = Stream.mapEffect(hidden(cutLines, secrets), (cut) => {
        const { line } = cut
        return Effect.as(
          cut.source === "stderr" && line.trim() !== ""
            ? Ref.update(recent, (seen) => [...seen.slice(1 - HINT_LINES), line.trim()])
            : Effect.void,
          {
            _tag: "Log",
            stream: cut.source === "stdout" ? "stdout" : "stderr",
            line,
            cut: cut.cut,
          } satisfies Event,
        )
      })
      const end = Stream.unwrap(
        Effect.gen(function* () {
          const code = yield* running.exitCode
          if (code === 0) return Stream.empty
          const seen = yield* Ref.get(recent)
          const stderr = seen.join("\n")
          const failure = gitFailureOf({ stderr })
          return Stream.fail(
            withAccessRefusal(
              `git could not ${what} (exit ${code})${ended(whyGitSaid(stderr))}`,
              code,
              failure,
              hint,
              refusal,
            ),
          )
        }),
      )
      return Stream.concat(lines, end)
    }),
  )

const gitQuery = (args: ReadonlyArray<string>, env: GitEnvironment) =>
  Effect.gen(function* () {
    const proc = yield* (yield* GitClient).start(args, env)
    const { exitCode, stdout, stderr } = yield* collectOutput(proc, QUERY_TIMEOUT_MS)
    return {
      exitCode,
      stdout: stdout.map((line) => line.trim()),
      stderr: stderr.map((line) => line.trim()),
    }
  }).pipe(Effect.scoped)

const saidBy = (stderr: ReadonlyArray<string>, secrets: ReadonlyArray<string>): string =>
  quoteLines(stderr.map((line) => redactSecrets(line, secrets)))
    .map((line) => quoted(line, undefined))
    .join("\n")

const commandOf = (args: ReadonlyArray<string>): string =>
  `git ${(args[0] === "-C" ? args.slice(2) : args).join(" ")}`

const unanswered = (command: string) =>
  stopped(command, `It did not finish within ${QUERY_TIMEOUT_MS / 1000} seconds.`)

const gitExit = (
  command: string,
  exitCode: number,
  stderr: ReadonlyArray<string>,
  secrets: ReadonlyArray<string>,
) =>
  new GitError({
    command,
    exitCode,
    stderr: saidBy(stderr, secrets) || `It ended with exit ${exitCode}.`,
  })

const gitRead = (command: string, args: ReadonlyArray<string>, env: GitEnvironment) =>
  gitQuery(args, env).pipe(
    Effect.catchTags({
      TimeoutError: () => Effect.fail(unanswered(command)),
      OutputTooLarge: ({ message }) =>
        Effect.fail(stopped(command, `Runbooks stopped it: ${message}.`)),
    }),
  )

const gitAsked = (
  args: ReadonlyArray<string>,
  env: GitEnvironment,
  secrets: ReadonlyArray<string>,
  answers: ReadonlyArray<number> = [0],
) => {
  const command = commandOf(args)
  return gitRead(command, args, env).pipe(
    Effect.filterOrFail(
      ({ exitCode }) => answers.includes(exitCode),
      ({ exitCode, stderr }) => gitExit(command, exitCode, stderr, secrets),
    ),
  )
}

const unread = (lead: string, secrets: ReadonlyArray<string>) => (error: GitError | SpawnError) =>
  failedBy(error, gitUnread(lead, secrets)(error))

const noRepository = (folder: string, next = "") =>
  `${namedPath(folder)} is not a git checkout: git finds no repository there.${next}`

const ownRepository = (
  folder: string,
  env: GitEnvironment,
  what: string,
  secrets: ReadonlyArray<string>,
  next = "",
) =>
  Effect.gen(function* () {
    yield* (yield* GitClient).checkOwnRepository(folder, env)
  }).pipe(
    Effect.catch((error) =>
      Effect.fail(
        failedBy(
          error,
          isNoRepository(error)
            ? noRepository(folder, next)
            : gitUnreadIn(folder, `Runbooks could not ${what}.`, secrets)(error),
        ),
      ),
    ),
  )

const listed = (
  args: ReadonlyArray<string>,
  env: GitEnvironment,
  secrets: ReadonlyArray<string> = [],
) => {
  const command = commandOf(args)
  return Effect.gen(function* () {
    const proc = yield* (yield* GitClient).start(args, env)
    const { count, said } = yield* Stream.runFold(
      wholeLines(proc.output),
      () => ({ count: 0, said: [] as ReadonlyArray<string> }),
      (seen, line) =>
        line.source === "stderr"
          ? { count: seen.count, said: [...seen.said.slice(1 - HINT_LINES), line.line] }
          : line.line === ""
            ? seen
            : { count: seen.count + 1, said: seen.said },
    )
    const exitCode = yield* proc.exitCode
    if (exitCode !== 0) return yield* gitExit(command, exitCode, said, secrets)
    return count
  }).pipe(
    Effect.timeout(QUERY_TIMEOUT_MS),
    Effect.catchTags({
      TimeoutError: () => Effect.fail(unanswered(command)),
      OutputTooLarge: ({ message }) =>
        Effect.fail(stopped(command, `Runbooks stopped it: ${message}.`)),
    }),
    Effect.scoped,
  )
}

const countOf = (args: ReadonlyArray<string>, env: GitEnvironment) =>
  listed(args, env).pipe(Effect.orElseSucceed(() => undefined))

const trackedFiles = (folder: string, env: GitEnvironment) =>
  countOf(["-C", folder, "ls-files"], env)

const counted = (files: number | undefined): string =>
  files === undefined ? "" : `: ${files} ${files === 1 ? "file" : "files"}`

const hasCommits = (folder: string, env: GitEnvironment, secrets: ReadonlyArray<string>) => {
  const asked = (args: ReadonlyArray<string>, answers?: ReadonlyArray<number>) =>
    gitAsked(["-C", folder, ...args], env, secrets, answers)
  const named = (ref: string) => asked(["rev-parse", "--verify", "--quiet", ref], [0, 1])
  return Effect.gen(function* () {
    if ((yield* named("HEAD^{commit}")).exitCode === 0) return true
    if ((yield* named("HEAD")).exitCode !== 0) return false
    yield* asked(["cat-file", "commit", "HEAD"])
    return true
  }).pipe(
    Effect.mapError(unread(`Runbooks could not ask git about ${namedPath(folder)}.`, secrets)),
  )
}

const currentBranch = (folder: string, env: GitEnvironment, secrets: ReadonlyArray<string>) =>
  gitAsked(["-C", folder, "branch", "--show-current"], env, secrets).pipe(
    Effect.map(({ stdout }) => stdout.find((l) => l !== "") ?? ""),
  )

const branchOf = (folder: string, env: GitEnvironment) =>
  currentBranch(folder, env, []).pipe(Effect.orElseSucceed(() => undefined))

const changedFiles = (folder: string, env: GitEnvironment) =>
  countOf(
    ["-C", folder, "--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=normal"],
    env,
  )

const EARLIER_UNKNOWN =
  "Runbooks couldn't tell which files here already had uncommitted changes, so a pull request won't ask before it takes them in."

const earlierChangesIn = (input: CloneInput, folder: string) =>
  Effect.gen(function* () {
    const recorded = input.earlierChanges
    const none: ReadonlyArray<Event> = []
    if (recorded?.files.length === 0) return { events: none, found: {} }
    const git = yield* GitClient
    const read = yield* Effect.result(
      recorded === undefined
        ? uncommittedFiles(folder)
        : Effect.map(git.status(folder), (entries) => ({
            files: stillUncommitted(recorded.files, entries),
          })),
    )
    if (Result.isFailure(read)) {
      const warning: Event = { _tag: "Warning", message: EARLIER_UNKNOWN }
      return { events: recorded === undefined ? [warning] : none, found: {} }
    }
    const { files } = read.success
    const kept: ReadonlyArray<Event> =
      recorded === undefined ? [{ _tag: "EarlierChanges", ...read.success }] : none
    if (files.length === 0) return { events: kept, found: {} }
    const events: ReadonlyArray<Event> = [
      ...kept,
      log(earlierChangesSaid(files.length)),
      ...files.map(({ path, change }) => log(`  ${namedPath(path)} (${changeWord(change)})`)),
    ]
    return { events, found: { earlier: files.length } }
  })

const checkedOutEvents = (branch: string | undefined): ReadonlyArray<Event> =>
  branch === undefined || branch === "" ? [] : [{ _tag: "CheckedOut", branch }]

const branchCheckedOut = (folder: string, env: GitEnvironment) =>
  Effect.map(branchOf(folder, env), checkedOutEvents)

const noCommits = (folder: string, env: GitEnvironment) =>
  Effect.gen(function* () {
    const branch = yield* branchOf(folder, env)
    return failed(
      `The repository has no commits yet. Push a first commit to its default branch${branch ? ` (${namedPath(branch)})` : ""}, then run this block again.`,
    )
  })

const keptEmpty = (folder: string, env: GitEnvironment) =>
  Effect.gen(function* () {
    const branch = yield* branchOf(folder, env)
    return failed(
      `The repository has no commits yet, so it has no branch to check out. Its empty clone stays at ${namedPath(folder)}: run the block again to create its default branch${branch ? ` (${namedPath(branch)})` : ""} with one empty commit, or push a first commit to it yourself and choose Delete & Clone.`,
    )
  })

const ownerAndName = (url: string | undefined) => {
  const parsed = url === undefined ? undefined : gitRemoteOwnerRepo(url)
  return { repo_owner: parsed?.owner ?? "", repo_name: parsed?.repo ?? "" }
}

const outputEvents = (
  outputs: Readonly<Record<Exclude<OutputKey, "org_id" | "repo_id">, string>>,
): ReadonlyArray<Event> =>
  Object.entries(outputs).map(([key, value]) => ({
    _tag: "Output",
    key: key as OutputKey,
    value,
  }))

const githubIds = (
  url: string,
  auth: CloneAuth | undefined,
): Effect.Effect<ReadonlyArray<Event>, never, GitHubClient> => {
  const named = gitRemoteOwnerRepo(url)
  if (auth === undefined || named === undefined) return Effect.succeed([])
  switch (auth.provider) {
    case "gitlab":
      return Effect.succeed([])
    case "github":
      return Effect.gen(function* () {
        const github = yield* GitHubClient
        const { id, ownerId } = yield* github.getRepo(
          auth.token,
          named.owner,
          named.repo,
          auth.host,
        )
        return [
          { _tag: "Output", key: "org_id", value: String(ownerId) },
          { _tag: "Output", key: "repo_id", value: String(id) },
        ] satisfies ReadonlyArray<Event>
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed([
            log(
              `GitHub didn't give the ids of this repository, so org_id and repo_id are not given: ${quoted(error.message, auth.token)}`,
            ),
          ]),
        ),
      )
  }
}

const githubIdsOf = (
  url: string | undefined,
  input: CloneInput,
  over: "https" | "any",
): Effect.Effect<ReadonlyArray<Event>, never, GitHubClient> =>
  url === undefined
    ? Effect.succeed([])
    : tokenFor(url, input, over).pipe(
        Effect.flatMap(({ auth }) => githubIds(url, auth)),
        Effect.catch((error) =>
          Effect.succeed([
            log(
              `GitHub was not asked for the ids of this repository, so org_id and repo_id are not given. ${error.message}`,
            ),
          ]),
        ),
      )

type CloneAnswer = "seed" | "delete" | "use"

type CloneInput = TaskInput<"clone", CloneAnswer, GitCloneReferenced>

interface CloneAuth {
  readonly token: string
  readonly username: string
  readonly host: string
  readonly provider: GitProvider
  readonly source: BlockId | undefined
  readonly variable: string | undefined
  readonly own: boolean
}

const AGAIN = "run this block again"

const refusalOf =
  (auth: CloneAuth | undefined, operation: "clone" | "push") =>
  (failure: GitFailure): AccessRefusal | undefined =>
    auth === undefined ? undefined : accessRefusal(failure, auth, AGAIN, operation)

const SELF_HOSTED = {
  github: "a GitHub Enterprise server",
  gitlab: "a self-managed GitLab",
} as const

const ownTokenHint = (tokens: ReadonlyArray<VariablesToken>, host: string): string => {
  const known = providerNamedBy(host)
  const providers = [
    ...new Set<GitProvider>(
      tokens
        .filter((token) => token.own && token.host === undefined)
        .map((token) => token.provider)
        .filter((provider) => known === undefined || provider === known),
    ),
  ]
  if (providers.length === 0) return ""
  const at = quoted(host, undefined)
  if (known !== undefined)
    return ` To clone a private repository, give this block a token for ${at}, with ${GIT_PROVIDER_FACTS[known].hostVariable}=${at}, then run it again.`
  const [first, ...others] = providers.map((provider) => ({
    is: SELF_HOSTED[provider],
    named: `${GIT_PROVIDER_FACTS[provider].hostVariable}=${at}`,
  }))
  const or = others.map(({ is, named }) => `, or if it is ${is}, with ${named}`).join("")
  return ` If ${at} is ${first!.is}, give this block a token for it, with ${first!.named}${or}, then run it again.`
}

const tokenFor = (
  url: string,
  input: CloneInput,
  over: "https" | "any" = "https",
): Effect.Effect<{ readonly auth?: CloneAuth; readonly note?: string }, TaskFailed> => {
  const remote = parseGitRemoteUrl(url)
  if (remote === undefined || (over === "https" && (remote.scpLike || remote.scheme !== "https")))
    return Effect.succeed({})
  const host = gitRemoteWebHost(url)
  if (host === undefined) return Effect.succeed({})
  const named = input.gitCredential
  if (named !== undefined) {
    const { provider } = named
    const bound = isGitProvider(provider)
      ? GIT_PROVIDER_FACTS[provider].bareHost(named.host)
      : undefined
    if (isGitProvider(provider) && bound === host)
      return Effect.succeed({
        auth: {
          token: Redacted.value(named.token),
          username: gitCredentialUsername(provider),
          host,
          provider,
          source: named.block,
          variable: undefined,
          own: false,
        },
      })
    return Effect.succeed({
      note: `The clone sends no token: ${named.block}, which gitAuthId names, signs in to ${bound ?? quoted(named.host, undefined)}, not ${quoted(host, undefined)}.`,
    })
  }
  const tokens = variablesTokens(input.env, input.envSources)
  const sent = tokensFor(tokens, () => host)
  const [one, two] = sent
  if (two !== undefined)
    return Effect.fail(
      failed(
        `${one?.variable} and ${two.variable} are both for ${host}, so the clone can't tell which to send. Name the block that signs in to ${host} in \`gitAuthId\`, then run this block again.`,
      ),
    )
  if (one !== undefined)
    return Effect.succeed({
      auth: {
        token: Redacted.value(one.token),
        username: gitCredentialUsername(one.provider),
        host,
        provider: one.provider,
        source: one.source,
        variable: one.variable,
        own: one.own,
      },
    })
  return Effect.succeed(
    tokens.length === 0
      ? {}
      : {
          note: `The clone sends no token: ${tokens.map((token) => `${token.variable} is ${token.isFor}`).join(", and ")}.${ownTokenHint(tokens, host)}`,
        },
  )
}

const isHostKeyNotTrusted = (failure: GitFailure): boolean => {
  switch (failure.kind) {
    case "hostKeyNotTrusted":
      return true
    case "stoppedByRunbooks":
    case "stalled":
    case "unreachable":
    case "authenticationRefused":
    case "repositoryNotFound":
    case "dubiousOwnership":
    case "branchExists":
    case "objectsMissing":
    case "other":
      return false
  }
}

const isStoppedByRunbooks = (failure: GitFailure): boolean => {
  switch (failure.kind) {
    case "stoppedByRunbooks":
      return true
    case "hostKeyNotTrusted":
    case "stalled":
    case "unreachable":
    case "authenticationRefused":
    case "repositoryNotFound":
    case "dubiousOwnership":
    case "branchExists":
    case "objectsMissing":
    case "other":
      return false
  }
}

const isDubiousOwnership = (failure: GitFailure): boolean => {
  switch (failure.kind) {
    case "dubiousOwnership":
      return true
    case "stoppedByRunbooks":
    case "hostKeyNotTrusted":
    case "stalled":
    case "unreachable":
    case "authenticationRefused":
    case "repositoryNotFound":
    case "branchExists":
    case "objectsMissing":
    case "other":
      return false
  }
}

const lackingHint = (failure: GitFailure): string => {
  switch (failure.kind) {
    case "objectsMissing":
      return " The likely cause: the checkout lacks an object its commits name, as a partial clone does, or can't read one, which the log then names. Adopt a full checkout, or empty Adopt Checkout to clone from Git URL."
    case "stoppedByRunbooks":
    case "hostKeyNotTrusted":
    case "stalled":
    case "unreachable":
    case "authenticationRefused":
    case "repositoryNotFound":
    case "dubiousOwnership":
    case "branchExists":
    case "other":
      return ""
  }
}

const hostKeyHint = (url: string) => (failure: GitFailure) => {
  if (!isHostKeyNotTrusted(failure)) return ""
  const remote = parseGitRemoteUrl(url)
  const host = remote?.hostname.replace(/^\[(.*)\]$/, "$1")
  // Unquoted in the command: parseGitRemoteUrl gives a port of digits only.
  const port = remote?.port
  const target =
    host && isSafeShellWord(host) ? `${port ? `-p ${port} ` : ""}${shellWord(host)}` : "<host>"
  return ` The SSH host key for ${remote?.host || "<host>"} isn't trusted yet. Add it to known_hosts, then clone again: ssh-keyscan ${target} >> ~/.ssh/known_hosts`
}

const isAccessRefused = (failure: GitFailure): boolean => {
  switch (failure.kind) {
    case "hostKeyNotTrusted":
    case "authenticationRefused":
      return true
    case "stoppedByRunbooks":
    case "stalled":
    case "unreachable":
    case "repositoryNotFound":
    case "dubiousOwnership":
    case "branchExists":
    case "objectsMissing":
    case "other":
      return false
  }
}

const signInHint = (url: string, named: GitCredentialRef | undefined) => (failure: GitFailure) => {
  if (named === undefined || !isAccessRefused(failure)) return ""
  if (!isGitProvider(named.provider)) return ""
  const host = GIT_PROVIDER_FACTS[named.provider].bareHost(named.host)
  return host !== undefined && sshRemoteForSignIn(url, host) !== undefined
    ? ` ${sshSignInNote(named.provider)}`
    : ""
}

const deleteCheckout = (folder: string, working: string) =>
  deleteCheckoutInside(folder, working).pipe(
    Effect.catchTags({
      PathTraversalError: () =>
        Effect.fail(
          failed(
            `Runbooks deleted nothing: ${namedPath(folder)} now leads out of ${namedPath(working)} through a symbolic link, or the links on its way can't be followed.`,
          ),
        ),
      GitAsideError: ({ cause }) =>
        Effect.fail(
          failed(
            `Runbooks deleted nothing: it could not move ${namedPath(folder)}/.git aside, which goes first: ${namedReason(cause)}.`,
          ),
        ),
      FileWriteError: ({ cause }) =>
        Effect.fail(
          failed(
            `Runbooks could not delete all of ${namedPath(folder)}: ${namedReason(cause)}. Part of it may be deleted already, but its .git went first, so it is no longer a checkout Use existing would take. Delete what is left, or run the block again to delete it once it can be deleted.`,
          ),
        ),
    }),
  )

const madeAnew = (folder: string, working: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const couldNot = ({ cause }: { readonly cause: unknown }) =>
      Effect.fail(
        failed(`Runbooks could not make ${namedPath(folder)} to clone into: ${namedReason(cause)}`),
      )
    yield* fs.mkdir(parentOf(folder), { recursive: true }).pipe(Effect.catch(couldNot))
    yield* fs
      .mkdir(folder)
      .pipe(
        Effect.catch((error) =>
          Predicate.hasProperty(error.cause, "code") && error.cause.code === "EEXIST"
            ? Effect.fail(
                failed(
                  `${namedPath(folder)} is there again: something made it after the run looked, so it isn't the run's to clone into or delete. Runbooks deleted nothing. Run the block again to say what to do with it.`,
                ),
              )
            : couldNot(error),
        ),
      )
    if (!(yield* fs.isContainedInReal(folder, working)))
      return yield* failed(
        `Runbooks cloned nothing: ${namedPath(folder)} now leads out of ${namedPath(working)} through a symbolic link, or the links on its way can't be followed.`,
      )
  })

const removeUnlessSettled = (folder: string, working: string, settled: Ref.Ref<boolean>) =>
  Effect.addFinalizer(() =>
    Effect.flatMap(Ref.get(settled), (isSettled) =>
      isSettled ? Effect.void : Effect.ignore(deleteCheckout(folder, working)),
    ),
  )

const removedAfter = (
  failure: TaskFailed | CloneBound,
  folder: string,
  working: string,
  repoPath: string | undefined,
) =>
  Effect.flatMap(
    Effect.match(deleteCheckoutInside(folder, working), {
      onSuccess: () => undefined,
      onFailure: (refused) => {
        const why =
          refused._tag === "PathTraversalError"
            ? `it now leads out of ${namedPath(working)} through a symbolic link, or the links on its way can't be followed`
            : refused._tag === "GitAsideError"
              ? `its .git, which goes first, could not be moved aside: ${namedReason(refused.cause)}`
              : namedReason(refused.cause)
        return `Runbooks could not remove ${namedPath(folder)}, so it is still there, in whole or in part: ${why}.`
      },
    }),
    (left) => {
      if (!(failure instanceof TaskFailed))
        return Effect.fail(pastBound(failure, folder, repoPath, left))
      if (left === undefined) return Effect.fail(failure)
      return Effect.fail(
        new TaskFailed({
          message: `${failure.message} ${left} Delete it yourself.`,
          ...(failure.exitCode === undefined ? {} : { exitCode: failure.exitCode }),
          ...(failure.credential === undefined ? {} : { credential: failure.credential }),
          ...(failure.neverStarted === undefined ? {} : { neverStarted: failure.neverStarted }),
        }),
      )
    },
  )

const clone = (
  input: CloneInput,
): Stream.Stream<Event, TaskFailed, FileSystem | GitClient | GitHubClient> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const url = textOf(input.values, FIELD.gitUrl)
      if (hasUnencodedPassword(url)) return yield* failed(UNENCODED_PASSWORD)
      const shown = stripUrlCredentials(url)
      if (!isCloneUrl(url))
        return yield* failed(
          `${shown ? `"${redactSourceCredentials(shown)}"` : "The Git URL"} isn't a git URL Runbooks clones: use https://host/owner/repo or git@host:owner/repo.git.`,
        )
      const ref = textOf(input.values, FIELD.ref)
      if (ref.startsWith("-"))
        return yield* failed(`The ref "${ref}" can't start with "-": a git ref never does.`)
      const repoPath = normalizeRepoPath(textOf(input.values, FIELD.repoPath))
      if (repoPath._tag === "Failure")
        return yield* failed(
          "The Repo Path must be a folder inside the repository, relative to its root, such as modules/vpc: not an absolute path, and with no .. part.",
        )
      const folder = input.paths.clone
      const adopting = textOf(input.values, FIELD.adoptCheckout)
      const fs = yield* FileSystem
      const there = yield* fs.exists(folder)
      if (there) {
        const choice = Option.getOrUndefined(input.answer)
        if (choice === undefined)
          return yield* failed(
            `${namedPath(folder)} is already there. Run the block again and choose Delete & Clone, to delete it and clone in its place, or Use existing, to use it as it is; or set Local Path to another folder.`,
          )
        if (choice === "use")
          return adopting === ""
            ? useExisting(input, folder, url)
            : Stream.concat(
                Stream.make(
                  log(
                    `Adopt Checkout (${namedPath(adopting)}) is left aside: Use existing uses the folder already there, as it is, and adopts nothing.`,
                  ),
                ),
                useExisting(input, folder, url),
              )
        if (choice === "seed")
          return adopting === ""
            ? seeded(input, folder, url)
            : Stream.concat(
                Stream.make(
                  log(
                    `Adopt Checkout (${namedPath(adopting)}) is left aside: Create default branch finishes the empty clone already there, and adopts nothing.`,
                  ),
                ),
                seeded(input, folder, url),
              )
      } else if (Option.contains(input.answer, "seed"))
        return yield* failed(
          `${namedPath(folder)} is gone, and with it the empty clone Create default branch was to finish: Runbooks pushed nothing. Run the block again to clone.`,
        )
      const adopted = adopting === "" ? undefined : yield* adoptable(input, adopting, folder, url)
      const { auth, note } = adopted === undefined ? yield* tokenFor(url, input) : {}
      const steps = buildCloneSteps(adopted === undefined ? url : adopting, folder, {
        ...(ref ? { ref } : {}),
        ...(repoPath.success !== undefined ? { repoPath: repoPath.success } : {}),
        ...(adopted === undefined ? {} : { local: true }),
      })
      if (steps._tag === "Failure") return yield* failed(steps.failure.stderr)

      const inherited = gitVariables(input.env)
      const unsecret = (text: string) => redactSecrets(text, heldTokens(input))
      const env = yield* (yield* GitClient)
        .environment(
          inherited,
          adopted === undefined
            ? {
                sshCommandFrom: input.roots.working,
                auth: {
                  url,
                  ...(auth === undefined ? {} : { token: auth.token, username: auth.username }),
                },
              }
            : {},
        )
        .pipe(
          Effect.mapError((error) =>
            failedBy(
              error,
              error._tag === "GitError"
                ? unsecret(error.stderr)
                : gitCouldNotStart(error, "Runbooks could not start git to read your git config"),
            ),
          ),
        )
      if (there) yield* deleteCheckout(folder, input.roots.working)
      const settled = yield* Ref.make(false)
      yield* madeAnew(folder, input.roots.working)
      yield* removeUnlessSettled(folder, input.roots.working, settled)

      const cloned = Stream.concat(
        Stream.make(
          ...(note === undefined ? [] : [log(note)]),
          adopted === undefined
            ? log(
                `Cloning ${shown} into ${namedPath(folder)}${auth ? `, with the token for ${auth.host} if it asks for a login` : ""}`,
              )
            : log(
                `Adopting the checkout at ${namedPath(adopting)}, a checkout of ${shown}: cloning its commits into ${namedPath(folder)}, with no network. ${
                  adopted.changes === undefined
                    ? "Changes not committed there, if any, aren't cloned: they stay there."
                    : adopted.changes === 0
                      ? "Nothing in it changed since its last commit."
                      : adopted.changes === 1
                        ? "1 file changed or not tracked there isn't cloned: it stays there."
                        : `${adopted.changes} files changed or not tracked there aren't cloned: they stay there.`
                }`,
              ),
        ),
        Stream.flatMap(
          Stream.fromIterable(steps.success),
          (step) => {
            const what = adopted === undefined ? `clone ${shown}` : `clone ${namedPath(adopting)}`
            const inClone = (doing: string, run: Stream.Stream<Event, TaskFailed, GitClient>) =>
              Stream.unwrap(Effect.as(ownRepository(folder, env, doing, heldTokens(input)), run))
            if (step.skipIfNoCommits)
              return Stream.unwrap(
                Effect.map(hasCommits(folder, env, heldTokens(input)), (has) =>
                  has
                    ? inClone(
                        "check out the repository",
                        gitStep(step.args, env, "check out the repository", heldTokens(input)),
                      )
                    : Stream.empty,
                ),
              )
            const run = gitStep(
              step.args,
              env,
              what,
              heldTokens(input),
              adopted === undefined
                ? (failure) =>
                    hostKeyHint(url)(failure) + signInHint(url, input.gitCredential)(failure)
                : lackingHint,
              refusalOf(auth, "clone"),
              // git clones a folder of the address's name before the address, and this one is empty.
              adopted === undefined ? folder : undefined,
            )
            return step.args[0] === "-C" ? inClone(what, run) : run
          },
          { concurrency: 1 },
        ),
      )
      const pointed =
        adopted === undefined
          ? Stream.empty
          : Stream.concat(
              Stream.make(
                log(
                  `Pointing the clone's origin at ${adopted.origin.url}, the checkout's remote ${adopted.origin.name}.`,
                ),
              ),
              Stream.unwrap(
                Effect.as(
                  ownRepository(folder, env, "point the clone's origin", heldTokens(input)),
                  gitStep(
                    ["-C", folder, "remote", "set-url", "--", "origin", adopted.origin.url],
                    env,
                    "point the clone's origin",
                    heldTokens(input),
                  ),
                ),
              ),
            )
      const watched =
        adopted === undefined
          ? Stream.interruptWhen(
              Stream.concat(cloned, pointed),
              Effect.flatMap(watchBounds(folder), Effect.fail),
            )
          : Stream.concat(cloned, pointed)
      const done = Stream.unwrap(
        Effect.gen(function* () {
          const passed = adopted === undefined ? yield* passedBound(folder) : Option.none()
          if (Option.isSome(passed)) return yield* Effect.fail(passed.value)
          yield* ownRepository(folder, env, "read the clone", heldTokens(input))
          if (!(yield* hasCommits(folder, env, heldTokens(input)))) {
            if (adopted !== undefined) return yield* yield* noCommits(folder, env)
            yield* Ref.set(settled, true)
            return yield* yield* keptEmpty(folder, env)
          }
          if (adopted !== undefined) {
            const secrets = heldTokens(input)
            const lacking = yield* unwritten(folder, env, secrets).pipe(
              Effect.mapError(
                unread(
                  `Runbooks could not check that the clone of ${namedPath(adopting)} checked out every file: git could not list the files missing from ${namedPath(folder)}.`,
                  secrets,
                ),
              ),
            )
            if (lacking > 0)
              return yield* failed(
                `The clone of ${namedPath(adopting)} lacks ${lacking === 1 ? "1 file" : `${lacking} files`} its commits name: the checkout lacks their objects, as a partial clone does, so its clone can't check them out. Adopt a full checkout, or empty Adopt Checkout to clone from Git URL.`,
              )
          }
          const files = yield* trackedFiles(folder, env)
          const branch = yield* branchCheckedOut(folder, env)
          const ids = yield* githubIds(url, auth)
          yield* Ref.set(settled, true)
          const inWorkingFolder = labelInside(input.roots.working, folder)
          const found: CloneFindings = {
            ...(files === undefined ? {} : { files }),
            path: folder,
            ...(inWorkingFolder === undefined ? {} : { inWorkingFolder }),
          }
          return Stream.fromIterable([
            log(`Clone complete${counted(files)}.`),
            ...outputEvents({ clone_path: folder, ...ownerAndName(url) }),
            ...ids,
            ...branch,
            { _tag: "EarlierChanges", files: [] } satisfies Event,
            { _tag: "Findings", findings: found } satisfies Event,
          ])
        }),
      )
      return Stream.catch(Stream.concat(watched, done), (error) =>
        Stream.fromEffect(
          Effect.uninterruptible(
            Effect.flatMap(Ref.getAndSet(settled, true), (kept) =>
              kept && error instanceof TaskFailed
                ? Effect.fail(error)
                : removedAfter(error, folder, input.roots.working, repoPath.success),
            ),
          ),
        ),
      )
    }),
  )

const adoptable = (input: TaskInput<"clone">, source: string, folder: string, url: string) =>
  Effect.gen(function* () {
    const shown = stripUrlCredentials(url)
    if (!/^(?:[/\\]|[A-Za-z]:[/\\])/.test(source))
      return yield* failed(
        `Adopt Checkout takes a checkout's full path on this machine, such as /Users/you/src/infra, not ${namedPath(source)}.`,
      )
    const fs = yield* FileSystem
    const [real, into] = yield* Effect.all([
      fs.canonicalPath(source),
      fs.canonicalPath(folder),
    ]).pipe(
      Effect.mapError((error) =>
        failed(
          `Runbooks can't follow the links in ${namedPath(source)} or ${namedPath(folder)}, so it can't tell that the clone stays out of the checkout: ${namedReason(error.cause)}`,
        ),
      ),
    )
    if (overlaps(real, into))
      return yield* failed(
        `Runbooks can't adopt ${namedPath(source)} into ${namedPath(folder)}: one is in the other, and a clone never deletes or writes anything in the checkout it adopts. Set Local Path to another folder.`,
      )
    const secrets = heldTokens(input)
    const env = yield* checkedOut(source, gitVariables(input.env), secrets, {
      written: source,
      where: "",
      notCheckout: "",
      notTop: "Set Adopt Checkout to its top folder.",
    })
    if (yield* isPartialClone(source, env, secrets))
      return yield* failed(
        `${namedPath(source)} is a partial clone, such as a sparse clone, that lacks files its commits name, and a clone of it would lack them too. Adopt a full checkout, or empty Adopt Checkout to clone from Git URL.`,
      )
    const remotes = yield* storedRemotes(source, env, secrets)
    const naming = remotes.filter((remote) => sameRepository(remote.url, url))
    const named = naming.find((remote) => remote.name === "origin") ?? naming[0]
    if (named === undefined) {
      const urls = remotes.map((remote) => stripUrlCredentials(remote.url))
      const found =
        urls.length === 0
          ? "it has no remote"
          : `its ${urls.length === 1 ? "remote is" : "remotes are"} ${urls.join(", ")}`
      return yield* failed(
        `${namedPath(source)} isn't a checkout of ${shown}: ${found}. Adopt a checkout of the repository Git URL names, or empty Adopt Checkout to clone from Git URL.`,
      )
    }
    const kept = addressWithoutCredentials(named.url)
    if (kept === undefined)
      return yield* failed(
        `Runbooks can't adopt ${namedPath(source)}: the address of ${quoted(named.name, undefined)} is a short ssh address with no user and has a # or ? in it, so Runbooks can't take out of it what may be a secret. Write that address with its user, such as git@host:org/repo, or empty Adopt Checkout to clone from Git URL.`,
      )
    return {
      origin: { name: named.name, url: kept },
      changes: yield* changedFiles(source, env),
    }
  })

/** Case aside: macOS's and Windows' file systems read two names that differ only in case as one. */
const overlaps = (a: string, b: string): boolean => {
  const [x = "", y = ""] = [a, b].map((path) => path.replace(/[/\\]+$/, "").toLowerCase())
  const inside = (inner: string, outer: string) =>
    inner === outer || inner.startsWith(`${outer}/`) || inner.startsWith(`${outer}\\`)
  return inside(x, y) || inside(y, x)
}

/** Workaround: git without its May 2024 security fixes runs a partial clone's own `uploadpack` to lazy-fetch while cloning it, CVE-2024-32004 and CVE-2024-32465 (https://github.com/git/git/commit/7b70e9efb18c2cc3f219af399bd384c5801ba1d7). */
const isPartialClone = (folder: string, env: GitEnvironment, secrets: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (yield* promisorConfig(folder, env, secrets)) return true
    return yield* promisorPacks(folder, env, secrets)
  })

const promisorConfig = (folder: string, env: GitEnvironment, secrets: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const keys = (args: ReadonlyArray<string>) =>
      gitRead(`git config ${args.join(" ")}`, ["-C", folder, "config", ...args], env).pipe(
        Effect.mapError(
          unread(`Runbooks could not ask git about the config of ${namedPath(folder)}.`, secrets),
        ),
        Effect.flatMap(({ exitCode, stdout, stderr }) => {
          if (exitCode === 1) return Effect.succeed([])
          if (exitCode !== 0) {
            const said = quoted(
              lastLineOf({ stderr: redactSecrets(stderr.join("\n"), secrets) }),
              undefined,
            )
            return Effect.fail(
              failed(
                `git could not read the config of ${namedPath(folder)} (exit ${exitCode})${ended(said)}`,
              ),
            )
          }
          return Effect.succeed(stdout)
        }),
      )
    const named = yield* keys([
      "--get-regexp",
      "^(extensions\\.partialclone|remote\\..*\\.partialclonefilter)$",
    ])
    if (named.length > 0) return true
    const promisors = yield* keys(["--type=bool", "--get-regexp", "^remote\\..*\\.promisor$"])
    return promisors.some((line) => line.endsWith(" true"))
  })

const promisorPacks = (folder: string, env: GitEnvironment, secrets: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const cant = `Runbooks could not look for a partial clone's packs in ${namedPath(folder)}`
    const { stdout } = yield* gitAsked(
      ["-C", folder, "rev-parse", "--path-format=absolute", "--git-path", "objects/pack"],
      env,
      secrets,
    ).pipe(Effect.mapError(unread(`${cant}.`, secrets)))
    const packs = stdout.find((line) => line !== "")
    if (packs === undefined) return yield* failed(`${cant}: git could not say where they are.`)
    const fs = yield* FileSystem
    const names = yield* fs
      .readdir(packs)
      .pipe(
        Effect.catchTag("FileReadError", (error) =>
          Effect.flatMap(fs.exists(packs), (there) =>
            there
              ? Effect.fail(failed(`${cant}: ${namedReason(error.cause)}`))
              : Effect.succeed<string[]>([]),
          ),
        ),
      )
    return names.some((name) => name.endsWith(".promisor"))
  })

const unwritten = (folder: string, env: GitEnvironment, secrets: ReadonlyArray<string>) =>
  listed(["-C", folder, "ls-files", "--deleted"], env, secrets)

interface CheckoutWords {
  readonly written: string
  readonly where: string
  readonly notCheckout: string
  readonly notTop: string
}

const checkedOut = (
  folder: string,
  inherited: GitEnv,
  secrets: ReadonlyArray<string>,
  words: CheckoutWords,
) =>
  Effect.gen(function* () {
    const env = yield* checkoutEnv(folder, inherited, secrets, words)
    if (!(yield* hasCommits(folder, env, secrets))) return yield* yield* noCommits(folder, env)
    return env
  })

const topOf = (
  folder: string,
  env: GitEnvironment,
  secrets: ReadonlyArray<string>,
  written: string,
) =>
  gitAsked(["-C", folder, "rev-parse", "--show-toplevel"], env, secrets).pipe(
    Effect.map(({ stdout }) => stdout.find((l) => l !== "")),
    Effect.catch((error) => {
      if (error._tag === "GitError") {
        if (isDubiousOwnership(gitFailureOf(error)))
          return Effect.fail(
            failed(
              `${namedPath(written)} belongs to another user, and git won't run in it: it says "detected dubious ownership". Use a checkout you own.`,
            ),
          )
        if (isNoCheckout(error)) return Effect.succeed(undefined)
      }
      return Effect.fail(
        unread(
          `Runbooks could not ask git for the top folder of the checkout at ${namedPath(written)}.`,
          secrets,
        )(error),
      )
    }),
  )

const checkoutEnv = (
  folder: string,
  inherited: GitEnv,
  secrets: ReadonlyArray<string>,
  words: CheckoutWords,
) =>
  Effect.gen(function* () {
    const { written } = words
    const fs = yield* FileSystem
    const cantRead = (cause: unknown) =>
      failed(`Runbooks can't read ${namedPath(written)}${words.where}: ${namedReason(cause)}`)
    const stat = yield* fs
      .stat(folder)
      .pipe(
        Effect.mapError((error) =>
          error._tag === "FileNotFoundError"
            ? failed(`There is no folder ${namedPath(written)}${words.where}.`)
            : cantRead(error.cause),
        ),
      )
    if (!stat.isDirectory)
      return yield* failed(
        `${namedPath(written)} is a file, not a checkout's folder.${words.notCheckout}`,
      )
    const env = yield* (yield* GitClient).environmentIn(folder, inherited).pipe(
      Effect.mapError((error) => {
        if (error._tag === "SpawnError")
          return failedBy(
            error,
            gitCouldNotStart(error, `Runbooks can't run git in ${namedPath(written)}`),
          )
        const stderr = redactSecrets(error.stderr, secrets)
        if (error.command === GIT_VERSION_CHECK) return failed(stderr)
        if (isStoppedByRunbooks(gitFailureOf(error)))
          return failed(`Runbooks can't run git in ${namedPath(written)}: ${stderr}`)
        return failed(
          `Runbooks can't run git in ${namedPath(written)}: ${error.command} failed there (exit ${error.exitCode})${ended(quoted(lastLineOf({ stderr }), undefined))}`,
        )
      }),
    )
    const resolve = (at: string, unreadable: (cause: unknown) => TaskFailed) =>
      fs.realpath(at).pipe(
        Effect.catchTags({
          FileNotFoundError: () => Effect.succeed(at),
          FileReadError: ({ cause }) => Effect.fail(unreadable(cause)),
        }),
      )
    const real = yield* resolve(folder, cantRead)
    const top = yield* topOf(folder, env, secrets, written)
    if (top === undefined) return yield* failed(noRepository(written, words.notCheckout))
    const realTop = yield* resolve(top, (cause) =>
      failed(
        `Runbooks can't read the top folder of the checkout ${namedPath(written)} is in, ${namedPath(top)}: ${namedReason(cause)}`,
      ),
    )
    if (realTop !== real)
      return yield* failed(
        `${namedPath(written)} is a folder inside the checkout at ${namedPath(top)}. ${words.notTop}`,
      )
    return env
  })

const checkoutRemote = (folder: string, env: GitEnvironment, secrets: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const urlOf = (...named: ReadonlyArray<string>) =>
      gitAsked(["-C", folder, "remote", "get-url", ...named], env, secrets).pipe(
        Effect.map(({ stdout }) => stdout.join("\n")),
        Effect.catchIf(isNoOrigin, () => Effect.succeed(undefined)),
      )
    const origin = yield* urlOf("origin")
    if (origin !== undefined) return origin
    const { stdout } = yield* gitAsked(["-C", folder, "remote"], env, secrets)
    const first = stdout.find((l) => l !== "")
    return first === undefined ? undefined : yield* urlOf("--", first)
  })

const checkout = (
  input: CloneInput,
): Stream.Stream<Event, TaskFailed, FileSystem | GitClient | GitHubClient> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const folder = input.paths.clone
      const secrets = heldTokens(input)
      const env = yield* checkedOut(folder, gitVariables(input.env), secrets, {
        written: textOf(input.values, FIELD.localCheckout),
        where: ` in the session's working folder (${namedPath(folder)})`,
        notCheckout: "",
        notTop: "Set Local Checkout to the checkout's top folder.",
      })
      const read = yield* Effect.result(checkoutRemote(folder, env, secrets))
      const remote = Result.getOrUndefined(read)
      const unreadRemote = Result.isFailure(read)
        ? gitUnread(
            "Runbooks could not read this checkout's remote, so org_id and repo_id are not given, and repo_owner and repo_name are empty.",
            secrets,
          )(read.failure)
        : undefined
      const earlier = yield* earlierChangesIn(input, folder)
      const files = yield* trackedFiles(folder, env)
      const branch = yield* branchCheckedOut(folder, env)
      const ids = yield* githubIdsOf(remote, input, "any")
      const shown = remote === undefined ? undefined : stripUrlCredentials(remote)
      const inWorkingFolder = labelInside(input.roots.working, folder)
      const found: CloneFindings = {
        ...(files === undefined ? {} : { files }),
        path: folder,
        ...(inWorkingFolder === undefined ? {} : { inWorkingFolder }),
        ...earlier.found,
        local: shown === undefined ? {} : { remote: shown },
      }
      return Stream.fromIterable([
        log(
          `Using the checkout at ${namedPath(folder)}${counted(files)}${
            shown !== undefined
              ? `, from ${shown}`
              : unreadRemote === undefined
                ? ", which has no remote"
                : ""
          }.`,
        ),
        ...(unreadRemote?.split("\n").map(log) ?? []),
        ...earlier.events,
        ...outputEvents({ clone_path: folder, ...ownerAndName(remote) }),
        ...ids,
        ...branch,
        { _tag: "Findings", findings: found } satisfies Event,
      ])
    }),
  )

const sameRepository = (a: string, b: string): boolean => {
  const [hostA, hostB] = [parseGitRemoteUrl(a)?.hostname, parseGitRemoteUrl(b)?.hostname]
  const [named, other] = [gitRemoteOwnerRepo(a), gitRemoteOwnerRepo(b)]
  return (
    hostA !== undefined &&
    hostA !== "" &&
    hostA === hostB &&
    named !== undefined &&
    other !== undefined &&
    named.owner.toLowerCase() === other.owner.toLowerCase() &&
    named.repo.toLowerCase() === other.repo.toLowerCase()
  )
}

const reachesRepository = (to: string, url: string): boolean => {
  const [there, named] = [parseGitRemoteUrl(to), parseGitRemoteUrl(url)]
  if (there === undefined || named === undefined || !sameRepository(to, url)) return false
  const transport = (remote: GitRemoteUrl) => (remote.scpLike ? "ssh" : remote.scheme)
  return (
    (there.port ?? "") === (named.port ?? "") &&
    (transport(there) === transport(named) ||
      (transport(named) === "http" && transport(there) === "https"))
  )
}

const originElsewhere = (
  folder: string,
  url: string,
  env: GitEnvironment,
  secrets: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const read = (args: ReadonlyArray<string>) =>
      gitAsked(["-C", folder, "remote", "get-url", ...args, "origin"], env, secrets).pipe(
        Effect.map(({ stdout }) => stdout.filter((line) => line !== "")),
        Effect.mapError((error) =>
          isNoOrigin(error)
            ? failed(`${namedPath(folder)} has no origin, so Runbooks pushed nothing.`)
            : unread(
                `Runbooks could not ask git where origin of ${namedPath(folder)} is, so it pushed nothing.`,
                secrets,
              )(error),
        ),
      )
    const pushed = yield* read(["--push", "--all"])
    const [fetched = ""] = yield* read([])
    const reached = [...pushed, fetched]
    const away = pushed.length === 0 ? "" : pushed.find((to) => !reachesRepository(to, url))
    if (away !== undefined) return { pushes: true, to: away, reached } as const
    return reachesRepository(fetched, url)
      ? undefined
      : ({ pushes: false, to: fetched, reached } as const)
  })

const folderSendsElsewhere = (folder: string, url: string, stored: string, env: GitEnvironment) =>
  reachesRepository(stored, url)
    ? gitQuery(
        [
          "-C",
          folder,
          "config",
          "--local",
          "--get-regexp",
          "^(remote\\.origin\\.pushurl|url\\..*\\.(push)?insteadof)$",
        ],
        env,
      ).pipe(
        // git config exits 1 when no key matches, and 0 when one does.
        Effect.map(({ exitCode, stdout }) =>
          exitCode === 0 ? stdout.some((line) => line !== "") : exitCode !== 1,
        ),
        Effect.orElseSucceed(() => true),
      )
    : Effect.succeed(true)

const asGitUrl = (to: string): string | undefined => {
  const remote = parseGitRemoteUrl(to)
  if (remote === undefined || remote.scheme === "http") return undefined
  const written =
    remote.scpLike || remote.scheme !== "ssh" || remote.user === undefined
      ? to
      : `${remote.port === undefined ? `${remote.user}@${remote.hostname}` : `[${remote.user}@${remote.hostname}:${remote.port}]`}:${remote.path.replace(/^\//, "")}`
  return isCloneUrl(written) && reachesRepository(to, written) ? written : undefined
}

/** Not `git remote get-url`: it gives a URL as `insteadOf` rewrites it, maybe to a local path. */
const storedRemotes = (folder: string, env: GitEnvironment, secrets: ReadonlyArray<string>) =>
  // git config exits 1 when no key matches: a checkout with no remote.
  gitAsked(
    ["-C", folder, "config", "--local", "-z", "--get-regexp", "^remote\\..*\\.url$"],
    env,
    secrets,
    [0, 1],
  ).pipe(
    Effect.mapError(
      unread(`Runbooks could not ask git about the remotes of ${namedPath(folder)}.`, secrets),
    ),
    Effect.flatMap(({ exitCode, stdout }) => {
      if (exitCode === 1) return Effect.succeed([])
      return Effect.succeed(
        stdout
          .join("\n")
          .split("\0")
          .flatMap((entry) => {
            const at = entry.indexOf("\n")
            return at < 0
              ? []
              : [
                  {
                    name: entry.slice("remote.".length, at - ".url".length),
                    url: entry.slice(at + 1),
                  },
                ]
          }),
      )
    }),
  )

const useExisting = (
  input: CloneInput,
  folder: string,
  url: string,
): Stream.Stream<Event, TaskFailed, FileSystem | GitClient | GitHubClient> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const shown = stripUrlCredentials(url)
      const otherwise =
        "Choose Delete & Clone to clone in its place, or set Local Path to another folder."
      const secrets = heldTokens(input)
      const env = yield* checkedOut(folder, gitVariables(input.env), secrets, {
        written: folder,
        where: ` in the session's working folder (${namedPath(folder)})`,
        notCheckout: ` ${otherwise}`,
        notTop: otherwise,
      })
      const remotes = (yield* storedRemotes(folder, env, secrets)).map((remote) => remote.url)
      if (!remotes.some((remote) => sameRepository(remote, url))) {
        const found =
          remotes.length === 0
            ? "it has no remote"
            : `its ${remotes.length === 1 ? "remote is" : "remotes are"} ${remotes.map(stripUrlCredentials).join(", ")}`
        return yield* failed(
          `${namedPath(folder)} is already there, and it isn't a checkout of ${shown}: ${found}. ${otherwise}`,
        )
      }
      const earlier = yield* earlierChangesIn(input, folder)
      const files = yield* trackedFiles(folder, env)
      const branch = yield* branchOf(folder, env)
      const changes = yield* changedFiles(folder, env)
      const ids = yield* githubIdsOf(url, input, "https")
      const on =
        branch === undefined
          ? ""
          : branch === ""
            ? "No branch is checked out: HEAD is detached. "
            : `On branch ${branch}. `
      return Stream.fromIterable([
        log(
          `Using the checkout already at ${namedPath(folder)}${counted(files)}, from ${shown}, as it is: nothing is fetched or checked out.`,
        ),
        log(
          `${on}${
            changes === undefined
              ? "Runbooks couldn't tell whether anything in it changed since its last commit."
              : changes === 0
                ? "Nothing in it changed since its last commit."
                : changes === 1
                  ? "1 file changed or not tracked stays as it is."
                  : `${changes} files changed or not tracked stay as they are.`
          }`,
        ),
        ...earlier.events,
        ...outputEvents({ clone_path: folder, ...ownerAndName(url) }),
        ...ids,
        ...checkedOutEvents(branch),
      ])
    }),
  )

const GIT_FILE_BYTES = 64 * 1024

/** A repository whose refs are in a reftable has `ref: refs/heads/.invalid` in `.git/HEAD`. */
const isPlainBranch = (branch: string): boolean =>
  branch !== "" &&
  branch !== ".invalid" &&
  !branch.includes("..") &&
  !branch.startsWith("/") &&
  !branch.endsWith("/") &&
  !branch.endsWith(".lock") &&
  !Array.from({ length: branch.length }, (_, at) => branch.charCodeAt(at)).some(
    (code) => code <= 0x20 || code === 0x7f || "~^:?*[\\".includes(String.fromCharCode(code)),
  )

export const emptyClone = (
  folder: string,
  url: string,
): Effect.Effect<Option.Option<string>, never, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const git = `${folder}/.git`
    const read = (file: string) =>
      fs.readFileUpTo(`${git}/${file}`, GIT_FILE_BYTES).pipe(
        Effect.map((head) => (head.truncated ? undefined : head.text)),
        Effect.orElseSucceed(() => undefined),
      )
    const stat = yield* Effect.option(fs.stat(git))
    if (Option.isNone(stat) || !stat.value.isDirectory) return Option.none()
    const branch = /^ref: refs\/heads\/(.+)\n?$/.exec((yield* read("HEAD")) ?? "")?.[1]
    if (branch === undefined || !isPlainBranch(branch)) return Option.none()
    if (yield* fs.exists(`${git}/refs/heads/${branch}`)) return Option.none()
    if (yield* fs.exists(`${git}/packed-refs`)) {
      const packed = yield* read("packed-refs")
      if (
        packed === undefined ||
        packed.split("\n").some((line) => line.endsWith(` refs/heads/${branch}`))
      )
        return Option.none()
    }
    const origin = originUrlIn((yield* read("config")) ?? "")
    return origin !== undefined && sameRepository(origin, url) ? Option.some(branch) : Option.none()
  })

const originUrlIn = (config: string): string | undefined => {
  let inOrigin = false
  for (const line of config.split("\n")) {
    const section = /^\s*\[(.*)\]\s*$/.exec(line)?.[1]
    if (section !== undefined) inOrigin = /^remote\s+"origin"$/.test(section.trim())
    else if (inOrigin) {
      const url = /^\s*url\s*=\s*(.*?)\s*$/.exec(line)?.[1]
      if (url !== undefined) return url
    }
  }
  return undefined
}

const INITIAL_COMMIT_MESSAGE = "Initial commit"

const FALLBACK_AUTHOR = { name: "Runbooks", email: "runbooks-noreply@gruntwork.io" }

const seeded = (
  input: CloneInput,
  folder: string,
  url: string,
): Stream.Stream<Event, TaskFailed, FileSystem | GitClient | GitHubClient> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const shown = stripUrlCredentials(url)
      const otherwise =
        "Choose Delete & Clone to clone it again, or set Local Path to another folder."
      const secrets = heldTokens(input)
      const env = yield* checkoutEnv(folder, gitVariables(input.env), secrets, {
        written: folder,
        where: ` in the session's working folder (${namedPath(folder)})`,
        notCheckout: ` ${otherwise}`,
        notTop: otherwise,
      })
      if (yield* hasCommits(folder, env, secrets))
        return yield* failed(
          `${namedPath(folder)} has commits now, so it has a branch to check out: Runbooks created none. Choose Use existing to use it, or Delete & Clone to clone it again.`,
        )
      const origin = (yield* storedRemotes(folder, env, secrets)).find(
        (remote) => remote.name === "origin",
      )
      if (origin === undefined || !sameRepository(origin.url, url))
        return yield* failed(
          `${namedPath(folder)} isn't a clone of ${shown}: ${origin === undefined ? "it has no origin" : `its origin is ${stripUrlCredentials(origin.url)}`}. Runbooks pushed nothing. ${otherwise}`,
        )
      const noBranch = `git can't say which branch ${namedPath(folder)} waits for, so Runbooks pushed nothing. ${otherwise}`
      const branch = yield* currentBranch(folder, env, secrets).pipe(
        Effect.mapError(unread(noBranch, secrets)),
      )
      if (branch === "") return yield* failed(noBranch)
      const named = namedPath(branch)
      const elsewhere = yield* originElsewhere(folder, url, env, secrets)
      if (elsewhere !== undefined) {
        const to = quoted(stripUrlCredentials(elsewhere.to), undefined)
        const where = `${elsewhere.pushes ? `git would push ${named} to` : `git would fetch origin of ${namedPath(folder)} from`} ${to === "" ? "no URL" : to}, not ${shown}`
        if (yield* folderSendsElsewhere(folder, url, origin.url, env))
          return yield* failed(
            `${where}: the git config of ${namedPath(folder)} sends origin there (origin's url or pushurl, or an insteadOf or pushInsteadOf). Runbooks pushed nothing. ${otherwise}`,
          )
        const gitUrl = asGitUrl(stripUrlCredentials(elsewhere.to))
        const instead =
          gitUrl !== undefined &&
          sameRepository(gitUrl, url) &&
          elsewhere.reached.every((reached) => sameRepository(reached, url))
            ? `Set Git URL to ${quoted(gitUrl, undefined)} to push there.`
            : "Change that config, then run this block again."
        return yield* failed(
          `${where}: git config outside ${namedPath(folder)} (yours, the system's or your environment's) sends origin there (an insteadOf or pushInsteadOf, or origin's pushurl). Runbooks pushed nothing. ${instead}`,
        )
      }
      const { auth, note } = yield* tokenFor(url, input)
      const unsecret = (text: string) => redactSecrets(text, heldTokens(input))
      const gitFailed =
        (
          what: string,
          hint: (failure: GitFailure) => string = () => "",
          refusal: (failure: GitFailure) => AccessRefusal | undefined = () => undefined,
        ) =>
        (error: GitError | SpawnError) => {
          if (error._tag === "SpawnError")
            return failedBy(
              error,
              gitCouldNotStart(error, `Runbooks could not start git to ${what}`),
            )
          if (isNoRepository(error)) return failed(noRepository(folder, ` ${otherwise}`))
          const said = whyGitSaid(unsecret(error.stderr))
          return withAccessRefusal(
            `git could not ${what} (exit ${error.exitCode})${ended(said)}`,
            error.exitCode,
            gitFailureOf(error),
            hint,
            refusal,
          )
        }
      const afterFirstCommit = (failure: TaskFailed) =>
        failure.neverStarted === undefined ? failure : failed(failure.message)
      const earlier = yield* earlierChangesIn(input, folder)
      const git = yield* GitClient
      const undo = Effect.ignore(
        Effect.andThen(
          ownRepository(folder, env, "undo the first commit", secrets),
          gitQuery(["-C", folder, "update-ref", "-d", `refs/heads/${branch}`], env),
        ),
      )
      yield* git
        .commit(folder, INITIAL_COMMIT_MESSAGE, { allowEmpty: true, author: FALLBACK_AUTHOR })
        .pipe(Effect.mapError(gitFailed(`make the first commit on ${named}`)))
      yield* git
        .push(folder, "origin", branch, {
          ...(auth === undefined
            ? {}
            : { auth: { token: auth.token, username: auth.username, url } }),
          setUpstream: true,
        })
        .pipe(
          Effect.mapError(
            gitFailed(
              `push ${named} to ${shown}`,
              (failure) =>
                hostKeyHint(url)(failure) + signInHint(url, input.gitCredential)(failure),
              refusalOf(auth, "push"),
            ),
          ),
          Effect.mapError(afterFirstCommit),
          Effect.onError(() => undo),
        )
      yield* ownRepository(folder, env, "read the clone", secrets, ` ${otherwise}`).pipe(
        Effect.mapError((error) =>
          failed(`Runbooks pushed the default branch ${named} to ${shown}. ${error.message}`),
        ),
      )
      const files = yield* trackedFiles(folder, env)
      const ids = yield* githubIds(url, auth)
      const inWorkingFolder = labelInside(input.roots.working, folder)
      const found: CloneFindings = {
        ...(files === undefined ? {} : { files }),
        path: folder,
        ...(inWorkingFolder === undefined ? {} : { inWorkingFolder }),
        ...earlier.found,
      }
      return Stream.fromIterable([
        ...(note === undefined ? [] : [log(note)]),
        log(
          `Created the default branch ${named} of ${shown}: one empty commit, "${INITIAL_COMMIT_MESSAGE}", pushed to origin${auth ? ` with the token for ${auth.host}` : ""}.`,
        ),
        log(`Clone complete${counted(files)}.`),
        ...earlier.events,
        ...outputEvents({ clone_path: folder, ...ownerAndName(url) }),
        ...ids,
        ...checkedOutEvents(branch),
        { _tag: "Findings", findings: found } satisfies Event,
      ])
    }),
  )

const GONE_HEADING = "This block's repository is gone"

export const checkResumed = (
  resumed: ResumedRun,
): Effect.Effect<Option.Option<ResumedCheck>, never, FileSystem | GitClient> =>
  Effect.gen(function* () {
    if (Option.isNone(resumed.repository)) return Option.none()
    const folder = resumed.repository.value.path
    const gone = (why: string): Option.Option<ResumedCheck> =>
      Option.some({
        _tag: "Gone",
        notice: {
          heading: GONE_HEADING,
          message: `The repository at ${namedPath(folder)} is gone: ${why}. Clone it again, or select another checkout.`,
        },
      })
    const fs = yield* FileSystem
    const found = yield* fs.stat(folder).pipe(
      Effect.map((stat) => (stat.isDirectory ? "folder" : "file")),
      Effect.catchTag("FileNotFoundError", () => Effect.succeed("nothing" as const)),
    )
    if (found === "nothing") return gone("there is no folder there")
    if (found === "file") return gone("it is a file, not a folder")
    const inherited = gitVariables(resumed.env)
    const env = yield* (yield* GitClient).environmentIn(folder, inherited)
    const { exitCode, stdout, stderr } = yield* gitQuery(
      ["-C", folder, "rev-parse", "--show-toplevel"],
      env,
    )
    if (exitCode !== 0 && !isNoCheckout({ stderr: stderr.join("\n") })) return Option.none()
    const top = exitCode === 0 ? stdout.find((l) => l !== "") : undefined
    if (top === undefined) return gone("git finds no repository there")
    const [real, realTop] = yield* Effect.all([fs.realpath(folder), fs.realpath(top)])
    if (realTop !== real) return gone(`git finds it inside the checkout at ${namedPath(top)}`)
    const saved = Option.getOrUndefined(resumed.repository.value.branch)
    if (saved === undefined) return Option.none()
    const current = yield* branchOf(folder, env)
    if (current === undefined || current === saved) return Option.none()
    const was = namedPath(saved)
    return Option.some<ResumedCheck>({
      _tag: "Changed",
      notice: {
        heading:
          current === ""
            ? `This repository is no longer on ${was}`
            : `This repository is on ${namedPath(current)}, not ${was}`,
        message: `When last saved, this session had checked out ${was}. ${isSafeShellWord(saved) ? `Run git checkout ${shellWord(saved)}` : `Check out ${was}`} in the repository, or clone again.`,
      },
    })
  }).pipe(Effect.orElseSucceed(() => Option.none()))

export const runGitClone = (
  input: CloneInput,
): Stream.Stream<Event, TaskFailed, FileSystem | GitClient | GitHubClient> =>
  sourceOf(input.values) === "local" ? checkout(input) : clone(input)
