/**
 * Every process Runbooks waits on gives up on one that never answers.
 *
 * Each git method and each other caller of ProcessSpawner in the core runs
 * here on the test's clock, once for each process it starts: that process
 * never prints, exits or closes a stream, and the others answer at once. A
 * call still waiting after days of that clock would wait for ever on a git
 * or a gh that hangs (on a credential prompt, a network that drops
 * packets, a lock), and the person waiting sees a spinner that never ends.
 * A call gives up when it ends, failing or not, with the silent process
 * stopped.
 *
 * Every file under packages/ and blocks/ that spawns through ProcessSpawner
 * is named in SPAWN_SITES: run here, covered by a named test elsewhere, or
 * exempt with its reason. A new spawn site fails until it is named, and a
 * new GitClient method fails the typecheck until it has a case.
 */
import { describe, expect, it } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { cliScopes } from "../domain/github/auth.ts"
import { detectCliCredentialsForHost } from "../domain/gitlab/auth.ts"
import { detectCliToken } from "../domain/git/cli-token.ts"
import { gitCliClient } from "../domain/git/gitCliClient.ts"
import { coldReadSystemPems } from "../domain/tls/system-ca.ts"
import { probeGhStatus, probeGlabStatus } from "../domain/vcs/cli-status.ts"
import { makeTestEnvironment } from "../test-utils/TestEnvironment.ts"
import { makeTestFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeControlledSpawner } from "../test-utils/TestSpawner.ts"
import type { Environment } from "./Environment.ts"
import type { FileSystem } from "./FileSystem.ts"
import { GitClient, type GitClientShape } from "./GitClient.ts"
import type { ProcessSpawner } from "./ProcessSpawner.ts"

const REPO_ROOT = resolve(import.meta.dirname, "../../../..")

/** A day of the test's clock: far past any deadline a person would wait out. */
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * How many days of the test's clock a call gets to give up on its silent
 * process: more than one, so a call that waits out a deadline and then
 * starts its silent process again is still followed to its end.
 */
const DAYS = 8

/** Turns of the scheduler a call gets to settle after the clock moves. */
const SETTLE_TURNS = 200

type Needs = GitClient | ProcessSpawner | FileSystem | Environment

/** The most processes one call is followed through, each in turn the silent one. */
const MAX_PROCESSES = 12

/** What a call did when one of its processes never answered and the rest answered at once. */
interface Silence {
  /** Each process it started: its command and first argument. */
  readonly started: ReadonlyArray<string>
  /** Whether it started the silent one at all. */
  readonly reached: boolean
  /** Whether it ended within DAYS days of the test's clock. */
  readonly ended: boolean
  /** Whether the silent process was still running when it ended. */
  readonly leftRunning: boolean
}

/**
 * Runs `call`. The process it starts `silentAt`-th (from 0) never prints,
 * exits or closes a stream; each other process ends at once, with nothing
 * said and exit code 0. Following the silent one through each place in
 * turn reaches each process a call starts, not only its first: a call
 * whose first process is a config read with a deadline still has its
 * command reached.
 */
const silence = (
  call: Effect.Effect<unknown, unknown, Needs>,
  silentAt: number,
): Promise<Silence> => {
  const spawner = makeControlledSpawner()
  const answered = new Set<number>()
  const answerOthers = () =>
    spawner.processes.forEach((process, index) => {
      if (index === silentAt || answered.has(index)) return
      answered.add(index)
      process.finish(0)
    })
  const started = () => spawner.processes.map((p) => [p.command, p.args[0]].join(" ").trim())
  return Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Effect.exit(call))
      const settle = Effect.gen(function* () {
        for (let turn = 0; turn < SETTLE_TURNS && fiber.pollUnsafe() === undefined; turn++) {
          answerOthers()
          yield* Effect.yieldNow
        }
      })
      yield* settle
      for (let day = 0; day < DAYS && fiber.pollUnsafe() === undefined; day++) {
        yield* TestClock.adjust(DAY_MS)
        yield* settle
      }
      const ended = fiber.pollUnsafe() !== undefined
      const silent = spawner.processes[silentAt]
      const outcome = {
        started: started(),
        reached: silent !== undefined,
        ended,
        leftRunning: ended && silent !== undefined && !silent.killed(),
      }
      if (!ended) yield* Fiber.interrupt(fiber)
      return outcome
    }).pipe(
      Effect.provide(
        gitCliClient.pipe(
          Layer.provideMerge(
            Layer.mergeAll(spawner.layer, makeTestFileSystem(), makeTestEnvironment()),
          ),
        ),
      ),
      Effect.provide(TestClock.layer()),
    ),
  )
}

/** A call through the GitClient. */
const git = <A, E>(
  use: (client: GitClientShape) => Effect.Effect<A, E, Needs>,
): Effect.Effect<A, E, Needs> =>
  Effect.gen(function* () {
    return yield* use(yield* GitClient)
  })

const GIT_CLIENT = "packages/core/src/domain/git/gitCliClient.ts"

/** A call that must give up on a silent process, and the fix to make where it doesn't. */
interface GivesUp {
  readonly kind: "gives up"
  readonly call: Effect.Effect<unknown, unknown, Needs>
  /** The file whose spawn needs the deadline. */
  readonly file: string
}

/** A call that starts no process at all. */
interface StartsNone {
  readonly kind: "starts no process"
  readonly call: Effect.Effect<unknown, unknown, Needs>
}

const givesUp = (
  call: Effect.Effect<unknown, unknown, Needs>,
  file: string = GIT_CLIENT,
): GivesUp => ({ kind: "gives up", call, file })

const REPO = "/work/repo"
const URL = "https://example.com/owner/repo.git"

/**
 * Each GitClient method's call. Keyed by the shape's methods, so a new
 * method fails the typecheck here until it has one.
 */
const GIT_METHODS: { readonly [M in keyof GitClientShape]: GivesUp | StartsNone } = {
  cloneSimple: givesUp(git((c) => c.cloneSimple(URL, "/work/clone"))),
  configValue: givesUp(git((c) => c.configValue("user.name"))),
  environment: { kind: "starts no process", call: git((c) => c.environment({})) },
  environmentIn: givesUp(git((c) => c.environmentIn(REPO, {}))),
  start: givesUp(
    git((c) =>
      Effect.scoped(
        Effect.flatMap(c.environment({}), (env) =>
          Effect.flatMap(c.start(["status"], env), (proc) => proc.exitCode),
        ),
      ),
    ),
  ),
  listRemoteRefs: givesUp(git((c) => c.listRemoteRefs(URL))),
  push: givesUp(git((c) => c.push(REPO, "origin", "main"))),
  deleteBranch: givesUp(git((c) => c.deleteBranch(REPO, "topic"))),
  getCurrentBranch: givesUp(git((c) => c.getCurrentBranch(REPO))),
  getRepoRoot: givesUp(git((c) => c.getRepoRoot(REPO))),
  getRemoteUrl: givesUp(git((c) => c.getRemoteUrl(REPO))),
  hasLocalBranch: givesUp(git((c) => c.hasLocalBranch(REPO, "topic"))),
  getInfo: givesUp(git((c) => c.getInfo(REPO))),
  diff: givesUp(git((c) => c.diff(REPO))),
  status: givesUp(git((c) => c.status(REPO))),
  hasCommits: givesUp(git((c) => c.hasCommits(REPO))),
  hasCommitsNotIn: givesUp(git((c) => c.hasCommitsNotIn(REPO, "main"))),
  countCommitsNotIn: givesUp(git((c) => c.countCommitsNotIn(REPO, "main"))),
  hasCommitsNotOnRemote: givesUp(git((c) => c.hasCommitsNotOnRemote(REPO, "origin"))),
  checkIgnored: givesUp(git((c) => c.checkIgnored(REPO, ["a"]))),
  createBranch: givesUp(git((c) => c.createBranch(REPO, "topic"))),
  stageAll: givesUp(git((c) => c.stageAll(REPO))),
  commit: givesUp(git((c) => c.commit(REPO, "message"))),
}

/** The other callers of ProcessSpawner in the core, each by the call that reaches its spawn. */
const OTHER_CALLS: Readonly<Record<string, GivesUp>> = {
  "detectCliToken (gh auth token)": givesUp(
    detectCliToken("gh", ["auth", "token"], 5_000),
    "packages/core/src/domain/git/cli-token.ts",
  ),
  "probeGhStatus (gh version)": givesUp(
    probeGhStatus(),
    "packages/core/src/domain/vcs/cli-status.ts",
  ),
  "probeGlabStatus (glab version)": givesUp(
    probeGlabStatus(),
    "packages/core/src/domain/vcs/cli-status.ts",
  ),
  "cliScopes (gh auth status)": givesUp(cliScopes(), "packages/core/src/domain/github/auth.ts"),
  "detectCliCredentialsForHost (glab config get token)": givesUp(
    detectCliCredentialsForHost("gitlab.com"),
    "packages/core/src/domain/gitlab/auth.ts",
  ),
  "coldReadSystemPems (a fresh node reading the trust store)": givesUp(
    coldReadSystemPems("/opt/runbooks/node", {}),
    "packages/core/src/domain/tls/system-ca.ts",
  ),
}

/**
 * The calls that don't give up on a silent process, each with the reason
 * that is safe.
 *
 * This list only shrinks: an entry is removed when its call gives up, and
 * none is added without the reason it is safe to wait. An entry whose call
 * now gives up fails the test until it is removed.
 */
const SILENT_PEER_EXEMPTIONS: Readonly<Record<string, string>> = {
  "GitClient.start":
    "it hands its caller the running git, which waits on it as it needs: its one caller, GitClone's run (blocks/git-clone/run.ts), is stopped by the engine at the block's timeLimit, CLONE_DEADLINE_MS",
}

/**
 * Each file under packages/ and blocks/ that spawns through ProcessSpawner,
 * and where its spawn is held to a deadline. This list only shrinks in its
 * exemptions: a site is never made exempt without the reason it is safe to
 * wait, and an exempt site that stops spawning fails the test until its
 * entry is removed.
 */
const SPAWN_SITES: Readonly<
  Record<
    string,
    | { readonly here: string }
    | { readonly coveredBy: { readonly file: string; readonly test: string } }
    | { readonly exempt: string }
  >
> = {
  [GIT_CLIENT]: { here: "each GitClient method" },
  "packages/core/src/domain/git/cli-token.ts": { here: "detectCliToken" },
  "packages/core/src/domain/vcs/cli-status.ts": { here: "probeGhStatus, probeGlabStatus" },
  "packages/core/src/domain/github/auth.ts": { here: "cliScopes" },
  "packages/core/src/domain/gitlab/auth.ts": { here: "detectCliCredentialsForHost" },
  "packages/core/src/domain/tls/system-ca.ts": { here: "coldReadSystemPems" },
  "blocks/prerequisites/check.ts": {
    coveredBy: {
      file: "blocks/prerequisites/block.test.ts",
      test: "finds a tool broken whose version command doesn't finish, and stops it",
    },
  },
  "packages/core/src/domain/exec/scriptTask.ts": {
    exempt:
      "a script runs as long as its author wrote it to, and the person running it stops it: a deadline would end a long apply",
  },
  "packages/platform-node/src/layers/WasmBoilerplate.ts": {
    exempt:
      "not covered yet: a render runs until the boilerplate CLI ends or passes its memory limit, and has no deadline",
  },
}

/** The place of a process in a call's order, for a person: 1st, 2nd, 3rd. */
const nth = (index: number) => `${index + 1}${["st", "nd", "rd"][index] ?? "th"}`

/** A message for a call that is still waiting: what to change. */
const stillWaiting = (name: string, call: GivesUp, outcome: Silence, silentAt: number) =>
  `${name} was still waiting after ${DAYS} days of the test's clock on the ${nth(silentAt)} process it started, \`${outcome.started[silentAt]}\`, which never printed or exited (it started ${outcome.started.map((s) => `\`${s}\``).join(", ")}). Give that spawn a deadline in ${call.file}: stop the process and fail once it has run past it, as runGit's limits do${call.file === GIT_CLIENT ? "" : ` in ${GIT_CLIENT}`}, or collectOutput's timeout.`

/** Whether `call` gives up on each process it starts, that one silent and the rest answering. */
const eachSilence = async (call: Effect.Effect<unknown, unknown, Needs>) => {
  const outcomes: Array<Silence> = []
  for (let silentAt = 0; silentAt < MAX_PROCESSES; silentAt++) {
    const outcome = await silence(call, silentAt)
    if (!outcome.reached) break
    outcomes.push(outcome)
  }
  return outcomes
}

/** Checks `name`'s call, or that its exemption is still needed. */
const check = async (name: string, call: GivesUp | StartsNone) => {
  const outcomes = await eachSilence(call.call)
  if (call.kind === "starts no process") {
    expect(
      outcomes.map((outcome) => outcome.started),
      `${name} started a process: give it a case that gives up on a silent one`,
    ).toEqual([])
    return
  }
  expect(
    outcomes.length,
    `${name} started no process, so this case never reaches its spawn: give it the arguments or files that do`,
  ).toBeGreaterThan(0)
  const waiting = outcomes.findIndex((outcome) => !outcome.ended || outcome.leftRunning)
  const exempt = SILENT_PEER_EXEMPTIONS[name]
  if (exempt !== undefined) {
    expect(
      waiting,
      `remove this entry from SILENT_PEER_EXEMPTIONS: ${name} now gives up on each process it starts`,
    ).not.toBe(-1)
    return
  }
  const outcome = outcomes[waiting]
  if (outcome === undefined) return
  expect(outcome.ended, stillWaiting(name, call, outcome, waiting)).toBe(true)
  expect(
    outcome.leftRunning,
    `${name} ended with its ${nth(waiting)} process, \`${outcome.started[waiting]}\`, still running: stop each process it started when it gives up (spawn it in a scope that closes)`,
  ).toBe(false)
}

describe("a call that gives up on a process that never answers", () => {
  describe("GitClient", () => {
    for (const [method, call] of Object.entries(GIT_METHODS))
      it(`GitClient.${method}`, () => check(`GitClient.${method}`, call))
  })

  describe("other callers of ProcessSpawner", () => {
    for (const [name, call] of Object.entries(OTHER_CALLS)) it(name, () => check(name, call))
  })

  it("names only calls that exist in its exemptions", () => {
    const names = new Set([
      ...Object.keys(GIT_METHODS).map((method) => `GitClient.${method}`),
      ...Object.keys(OTHER_CALLS),
    ])
    for (const name of Object.keys(SILENT_PEER_EXEMPTIONS))
      expect(
        names.has(name),
        `remove this entry from SILENT_PEER_EXEMPTIONS: ${name} is no call here`,
      ).toBe(true)
  })
})

/** The files under packages/ and blocks/ that are code a program runs, not a test or its support. */
const programFiles = (): ReadonlyArray<string> =>
  ["packages", "blocks"].flatMap((top) =>
    readdirSync(resolve(REPO_ROOT, top), { recursive: true, encoding: "utf8" })
      .map((file) => `${top}/${file}`)
      .filter(
        (file) =>
          /\.tsx?$/.test(file) &&
          !/\.test\.tsx?$|\.d\.ts$/.test(file) &&
          !/(^|\/)(node_modules|test-utils|integration|fixtures|testdata)\//.test(file),
      ),
  )

/** Whether `text` spawns through a ProcessSpawner: a `.spawn(` on one. */
const spawnsThroughSpawner = (text: string) =>
  /\bProcessSpawner\b/.test(text) && /\.\s*spawn\(/.test(text)

describe("each spawn site", () => {
  const sites = programFiles().filter((file) =>
    spawnsThroughSpawner(readFileSync(resolve(REPO_ROOT, file), "utf8")),
  )

  it("is named in SPAWN_SITES, run here, covered by a named test, or exempt with its reason", () => {
    const unnamed = sites.filter((file) => SPAWN_SITES[file] === undefined)
    expect(
      unnamed,
      `these files spawn through ProcessSpawner and are not in SPAWN_SITES: give each call a case here that gives up on a silent process, or name the test that shows it does`,
    ).toEqual([])
  })

  it("still spawns, for each site SPAWN_SITES names", () => {
    const gone = Object.keys(SPAWN_SITES).filter((file) => !sites.includes(file))
    expect(
      gone,
      `remove these entries from SPAWN_SITES: they no longer spawn through ProcessSpawner`,
    ).toEqual([])
  })

  it("has each test it names for a site in its file", () => {
    for (const [file, site] of Object.entries(SPAWN_SITES))
      if ("coveredBy" in site)
        expect(
          readFileSync(resolve(REPO_ROOT, site.coveredBy.file), "utf8").includes(
            site.coveredBy.test,
          ),
          `${file} is covered by "${site.coveredBy.test}", which ${site.coveredBy.file} no longer holds: name the test that shows its spawn gives up`,
        ).toBe(true)
  })
})
