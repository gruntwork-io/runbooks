import { describe, expect, it } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { detectCliCredentials } from "../domain/github/auth.ts"
import { detectCliCredentialsForHost, readGlabTokenForHost } from "../domain/gitlab/auth.ts"
import { MINIMUM_GIT_VERSION } from "../domain/git/env.ts"
import { gitCliClient } from "../domain/git/gitCliClient.ts"
import { coldReadSystemPems } from "../domain/tls/system-ca.ts"
import { makeTestEnvironment } from "../test-utils/TestEnvironment.ts"
import {
  makeTestFileSystem,
  TEST_GIT_PATH,
  testFileSystem,
  withTestGit,
} from "../test-utils/TestFileSystem.ts"
import { shrinkOnly } from "../test-utils/shrinkOnly.ts"
import { type ControlledProcess, isGit, makeControlledSpawner } from "../test-utils/TestSpawner.ts"
import type { Environment } from "./Environment.ts"
import { FileSystem } from "./FileSystem.ts"
import { GitClient, type GitClientShape } from "./GitClient.ts"
import type { OutputLine, ProcessSpawner } from "./ProcessSpawner.ts"

const REPO_ROOT = resolve(import.meta.dirname, "../../../..")

const DAY_MS = 24 * 60 * 60 * 1000

// More than one, or a call that gives up and starts another silent process isn't followed to its end.
const DAYS = 8

const SETTLE_TURNS = 200

type Needs = GitClient | ProcessSpawner | FileSystem | Environment

const MAX_PROCESSES = 13

interface Silence {
  readonly started: ReadonlyArray<string>
  readonly reached: boolean
  readonly ended: boolean
  readonly leftRunning: boolean
}

/** The version the GitClient layer asks each git for before it starts it, answered so a call reaches the processes past it. */
const answerOf = (process: ControlledProcess): OutputLine[] =>
  isGit(process.command) && process.args[0] === "--version"
    ? [{ line: `git version ${MINIMUM_GIT_VERSION}.0`, source: "stdout" }]
    : []

/** A fallback started after a silent process is silent too, as a peer that stopped answering stays stopped. */
const silence = (
  call: Effect.Effect<unknown, unknown, Needs>,
  silentAt: number,
): Promise<Silence> => {
  const spawner = makeControlledSpawner()
  const answered = new Set<number>()
  const answerBefore = () =>
    spawner.processes.forEach((process, index) => {
      if (index >= silentAt || answered.has(index)) return
      answered.add(index)
      process.finish(0, answerOf(process))
    })
  const started = () => spawner.processes.map((p) => [p.command, p.args[0]].join(" ").trim())
  return Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Effect.exit(call))
      const settle = Effect.gen(function* () {
        for (let turn = 0; turn < SETTLE_TURNS && fiber.pollUnsafe() === undefined; turn++) {
          answerBefore()
          yield* Effect.yieldNow
        }
      })
      yield* settle
      for (let day = 0; day < DAYS && fiber.pollUnsafe() === undefined; day++) {
        yield* TestClock.adjust(DAY_MS)
        yield* settle
      }
      const ended = fiber.pollUnsafe() !== undefined
      const outcome = {
        started: started(),
        reached: spawner.processes.length > silentAt,
        ended,
        leftRunning:
          ended &&
          spawner.processes.some((process, index) => index >= silentAt && !process.killed()),
      }
      if (!ended) yield* Fiber.interrupt(fiber)
      return outcome
    }).pipe(
      Effect.provide(
        gitCliClient.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              spawner.layer,
              Layer.succeed(FileSystem, withTestGit(testFileSystem())),
              makeTestEnvironment({ PATH: TEST_GIT_PATH }),
            ),
          ),
        ),
      ),
      Effect.provide(TestClock.layer()),
    ),
  )
}

const git = <A, E>(
  use: (client: GitClientShape) => Effect.Effect<A, E, Needs>,
): Effect.Effect<A, E, Needs> =>
  Effect.gen(function* () {
    return yield* use(yield* GitClient)
  })

const GIT_CLIENT = "packages/core/src/domain/git/gitCliClient.ts"

interface GivesUp {
  readonly kind: "gives up"
  readonly call: Effect.Effect<unknown, unknown, Needs>
  readonly file: string
}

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

const GIT_METHODS: { readonly [M in keyof GitClientShape]: GivesUp | StartsNone } = {
  cloneSimple: givesUp(git((c) => c.cloneSimple(URL, "/work/clone"))),
  environment: { kind: "starts no process", call: git((c) => c.environment({})) },
  environmentIn: givesUp(git((c) => c.environmentIn(REPO, { PATH: TEST_GIT_PATH }))),
  start: givesUp(
    git((c) =>
      Effect.scoped(
        Effect.flatMap(c.environment({ PATH: TEST_GIT_PATH }), (env) =>
          Effect.flatMap(c.start(["status"], env), (proc) => proc.exitCode),
        ),
      ),
    ),
  ),
  listRemoteRefs: givesUp(git((c) => c.listRemoteRefs(URL))),
  checkOwnRepository: givesUp(
    git((c) =>
      Effect.flatMap(c.environment({ PATH: TEST_GIT_PATH }), (env) =>
        c.checkOwnRepository(REPO, env),
      ),
    ),
  ),
  push: givesUp(git((c) => c.push(REPO, "origin", "main"))),
  deleteBranch: givesUp(git((c) => c.deleteBranch(REPO, "topic"))),
  getCurrentBranch: givesUp(git((c) => c.getCurrentBranch(REPO))),
  getRemoteUrl: givesUp(git((c) => c.getRemoteUrl(REPO))),
  hasLocalBranch: givesUp(git((c) => c.hasLocalBranch(REPO, "topic"))),
  hasRef: givesUp(git((c) => c.hasRef(REPO, "HEAD"))),
  getInfo: givesUp(git((c) => c.getInfo(REPO))),
  diff: givesUp(git((c) => c.diff(REPO))),
  diffCounts: givesUp(git((c) => c.diffCounts(REPO, ["a"]))),
  status: givesUp(git((c) => c.status(REPO))),
  statusOf: givesUp(git((c) => c.statusOf(REPO, ["a"]))),
  hasCommitsNotIn: givesUp(git((c) => c.hasCommitsNotIn(REPO, "main"))),
  countCommitsNotIn: givesUp(git((c) => c.countCommitsNotIn(REPO, "main"))),
  hasCommitsNotOnRemote: givesUp(git((c) => c.hasCommitsNotOnRemote(REPO, "origin"))),
  checkIgnored: givesUp(git((c) => c.checkIgnored(REPO, ["a"]))),
  trackedFiles: givesUp(git((c) => c.trackedFiles(REPO, ["a"]))),
  createBranch: givesUp(git((c) => c.createBranch(REPO, "topic"))),
  stageAll: givesUp(git((c) => c.stageAll(REPO))),
  commit: givesUp(git((c) => c.commit(REPO, "message"))),
}

const OTHER_CALLS: Readonly<Record<string, GivesUp>> = {
  "detectCliCredentials (gh auth token)": givesUp(
    detectCliCredentials(),
    "packages/core/src/domain/vcs/forgeCli.ts",
  ),
  "detectCliCredentialsForHost (glab config get token)": givesUp(
    detectCliCredentialsForHost("gitlab.com"),
    "packages/core/src/domain/vcs/forgeCli.ts",
  ),
  "readGlabTokenForHost, its login expired (glab auth status, then glab config get token)": givesUp(
    readGlabTokenForHost("gitlab.com").pipe(
      Effect.provide(
        Layer.merge(
          makeTestEnvironment({ HOME: "/home/person" }),
          makeTestFileSystem({
            "/home/person/.config/glab-cli/config.yml": `hosts:
  gitlab.com:
    is_oauth2: "true"
    oauth2_expiry_date: 2020-01-02 15:04:05 +0000 UTC
`,
          }),
        ),
      ),
    ),
    "packages/core/src/domain/vcs/forgeCli.ts",
  ),
  "coldReadSystemPems (a fresh node reading the trust store)": givesUp(
    coldReadSystemPems("/opt/runbooks/node", "/home/dev", {}),
    "packages/core/src/domain/tls/system-ca.ts",
  ),
}

/**
 * The calls that don't give up on a silent process, each with the reason
 * that is safe.
 */
const SILENT_PEER_EXEMPTIONS: Readonly<Record<string, string>> = {
  "GitClient.start":
    "it hands its caller the running git, which waits on it as it needs: its one caller, GitClone's run (blocks/git-clone/run.ts), is stopped by the engine at the block's timeLimit, CLONE_DEADLINE_MS",
}

const RUN_HERE: ReadonlySet<string> = new Set([
  GIT_CLIENT,
  ...Object.values(OTHER_CALLS).map((call) => call.file),
])

/**
 * Each other file under packages/ and blocks/ that spawns through
 * ProcessSpawner: covered by a test it names, or exempt with its reason. A
 * file a case here runs is in RUN_HERE, from the cases themselves, so a
 * case taken away takes its file out with it.
 */
const SPAWN_SITES: Readonly<
  Record<
    string,
    | { readonly coveredBy: { readonly file: string; readonly test: string } }
    | { readonly exempt: string }
  >
> = {
  "blocks/mise/install.ts": {
    coveredBy: {
      file: "blocks/mise/block.test.ts",
      test: "stops `mise %s` when it doesn't answer",
    },
  },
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

const nth = (index: number) => `${index + 1}${["st", "nd", "rd"][index] ?? "th"}`

const stillWaiting = (name: string, call: GivesUp, outcome: Silence, silentAt: number) =>
  `${name} was still waiting after ${DAYS} days of the test's clock once the ${nth(silentAt)} process it started, \`${outcome.started[silentAt]}\`, and every one after it never printed or exited (it started ${outcome.started.map((s) => `\`${s}\``).join(", ")}). Give that spawn a deadline in ${call.file}: stop the process and fail once it has run past it, as runGit's limits do${call.file === GIT_CLIENT ? "" : ` in ${GIT_CLIENT}`}, or collectOutput's timeout.`

const waitsOnNoProcess = (name: string, outcome: Silence) =>
  `${name} never ended though each process it started (${outcome.started.map((s) => `\`${s}\``).join(", ") || "none"}) answered at once: it waits on something that isn't a process. Give that wait a deadline.`

interface Silences {
  readonly outcomes: ReadonlyArray<Silence>
  readonly pastMax: boolean
}

const eachSilence = async (call: Effect.Effect<unknown, unknown, Needs>): Promise<Silences> => {
  const outcomes: Array<Silence> = []
  for (let silentAt = 0; silentAt <= MAX_PROCESSES; silentAt++) {
    const outcome = await silence(call, silentAt)
    if (!outcome.reached) {
      if (!outcome.ended) outcomes.push(outcome)
      return { outcomes, pastMax: false }
    }
    if (silentAt === MAX_PROCESSES) return { outcomes, pastMax: true }
    outcomes.push(outcome)
  }
  return { outcomes, pastMax: true }
}

const check = async (name: string, call: GivesUp | StartsNone) => {
  const { outcomes, pastMax } = await eachSilence(call.call)
  expect(
    pastMax,
    `${name} started more than ${MAX_PROCESSES} processes, which this test doesn't follow: raise MAX_PROCESSES`,
  ).toBe(false)
  if (call.kind === "starts no process") {
    expect(
      outcomes.flatMap((outcome) => outcome.started),
      `${name} started a process: give it a case that gives up on a silent one`,
    ).toEqual([])
    const [outcome] = outcomes
    expect(
      outcome === undefined ? undefined : waitsOnNoProcess(name, outcome),
      `${name} must end`,
    ).toBeUndefined()
    return
  }
  expect(
    outcomes.some((outcome) => outcome.reached),
    `${name} started no process, so this case never reaches its spawn: give it the arguments or files that do`,
  ).toBe(true)
  const waiting = outcomes.findIndex((outcome) => !outcome.ended || outcome.leftRunning)
  if (SILENT_PEER_EXEMPTIONS[name] !== undefined) {
    expect(
      waiting,
      `remove this entry from SILENT_PEER_EXEMPTIONS: ${name} now gives up on each process it starts`,
    ).not.toBe(-1)
    return
  }
  const outcome = outcomes[waiting]
  if (outcome === undefined) return
  if (!outcome.reached) expect(outcome.ended, waitsOnNoProcess(name, outcome)).toBe(true)
  expect(outcome.ended, stillWaiting(name, call, outcome, waiting)).toBe(true)
  expect(
    outcome.leftRunning,
    `${name} ended with a process it started from the ${nth(waiting)} on, \`${outcome.started[waiting]}\` or after, still running: stop each process it started when it gives up (spawn it in a scope that closes)`,
  ).toBe(false)
}

describe("a call that gives up on a process that never answers", () => {
  it("is followed for more than one day, so a fallback started after one silent process is followed to its end", () => {
    expect(DAYS).toBeGreaterThan(1)
  })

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

const UI_TEST_PAGE = "packages/ui/src/test-utils/test-dom.ts"

const programFiles = (): ReadonlyArray<string> =>
  ["packages", "blocks"].flatMap((top) =>
    readdirSync(resolve(REPO_ROOT, top), { recursive: true, encoding: "utf8" })
      .map((file) => `${top}/${file}`)
      .filter(
        (file) =>
          /\.tsx?$/.test(file) &&
          !/\.test\.tsx?$|\.d\.ts$/.test(file) &&
          (file === UI_TEST_PAGE ||
            !/(^|\/)(node_modules|test-utils|integration|fixtures|testdata)\//.test(file)),
      ),
  )

const SPAWNER_FILES: ReadonlyArray<string> = [
  "packages/core/src/services/ProcessSpawner.ts",
  "packages/platform-node/src/layers/ChildProcessSpawner.ts",
]

const spawnsThroughSpawner = (text: string) =>
  /\bProcessSpawner\b/.test(text) && /\bspawn\b/.test(text)

describe("each spawn site", () => {
  it("is found in any file that names both ProcessSpawner and spawn, however spawn is taken out of one", () => {
    for (const text of [
      "const spawner = yield* ProcessSpawner\nspawner.spawn(command)",
      "const { spawn } = yield* ProcessSpawner\nspawn(command)",
      "const { spawn: start, other } = yield* ProcessSpawner",
      "yield* ProcessSpawner.asEffect().pipe(Effect.flatMap(({ spawn }) => spawn(command)))",
      "ProcessSpawner.use(({ spawn }) => spawn(command))",
      "const s = yield* ProcessSpawner\nconst { spawn } = s\nspawn(command)",
    ])
      expect(spawnsThroughSpawner(text), text).toBe(true)
    for (const text of [
      "const spawner = yield* ProcessSpawner",
      'const { spawn } = require("node:child_process")',
    ])
      expect(spawnsThroughSpawner(text), text).toBe(false)
  })

  it("bars only the two files that define the spawner", () => {
    for (const file of SPAWNER_FILES)
      expect(spawnsThroughSpawner(readFileSync(resolve(REPO_ROOT, file), "utf8")), file).toBe(true)
    expect(programFiles()).toEqual(expect.arrayContaining([...SPAWNER_FILES, UI_TEST_PAGE]))
  })

  const sites = programFiles().filter(
    (file) =>
      !SPAWNER_FILES.includes(file) &&
      spawnsThroughSpawner(readFileSync(resolve(REPO_ROOT, file), "utf8")),
  )

  it("is run here, covered by a test it names, or exempt with its reason", () => {
    const unnamed = sites.filter((file) => !RUN_HERE.has(file) && SPAWN_SITES[file] === undefined)
    expect(
      unnamed,
      `these files spawn through ProcessSpawner and nothing here names them: give each call a case in OTHER_CALLS that gives up on a silent process, or name in SPAWN_SITES the test that shows it does`,
    ).toEqual([])
  })

  it("only shrinks its exemptions, each with its reason", () => {
    shrinkOnly(Object.keys(SILENT_PEER_EXEMPTIONS), 1)
    for (const reason of Object.values(SILENT_PEER_EXEMPTIONS)) expect(reason.trim()).not.toBe("")
    const exempt = Object.values(SPAWN_SITES).flatMap((site) =>
      "exempt" in site ? [site.exempt] : [],
    )
    shrinkOnly(exempt, 2)
    for (const reason of exempt) expect(reason.trim()).not.toBe("")
  })

  it("is named once: run here or in SPAWN_SITES, not both", () => {
    const both = Object.keys(SPAWN_SITES).filter((file) => RUN_HERE.has(file))
    expect(both, `remove these entries from SPAWN_SITES: a case here runs their spawn`).toEqual([])
  })

  it("still spawns, for each file a case runs or SPAWN_SITES names", () => {
    const gone = [...RUN_HERE, ...Object.keys(SPAWN_SITES)].filter((file) => !sites.includes(file))
    expect(
      gone,
      `these files no longer spawn through ProcessSpawner: remove their entries from SPAWN_SITES, or point their cases' file at the one that spawns`,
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
