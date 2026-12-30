import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Option, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import {
  BlockId,
  defineTask,
  type EarlierChanges,
  type UncommittedFile,
} from "@runbooks/blocks-core/contract"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { GitError } from "@runbooks/core/errors"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import type { GitClientShape, StatusEntry } from "@runbooks/core/services/GitClient"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import {
  makeTestBoilerplate,
  makeTestGitClient,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { makeRecordingSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asTask, statusOf } from "@runbooks/core/test-utils/views"
import { gitLabMergeRequest, gitPullRequest } from "./block.ts"
import { askAboutEarlierChanges } from "./question.ts"

const blockId = Schema.decodeSync(BlockId)
const RUNBOOK = "/rb/runbook.mdx"
const REPO = "/work/s/infra"
const HEADING = "This repository already had uncommitted changes"

const added = (path: string): UncommittedFile => ({ path, change: "created" })
const changed = (path: string): UncommittedFile => ({ path, change: "modified" })
const untracked = (path: string): StatusEntry => ({ path, status: "??" })
const edited = (path: string): StatusEntry => ({ path, status: "M" })

const ask = (earlierChanges: EarlierChanges, git: Partial<GitClientShape>) =>
  askAboutEarlierChanges(undefined, {
    values: new Map(),
    paths: {},
    roots: { runbook: "/rb", working: "/work/s", generated: "/work/s/generated" },
    repository: Option.some({
      block: blockId("infra"),
      path: REPO,
      remoteUrl: Option.none(),
      branch: Option.none(),
    }),
    earlierChanges,
  }).pipe(
    Effect.provide(makeTestGitClient(git)),
    Effect.provide(Layer.succeed(FileSystem, testFileSystem({}, []))),
  )

const messageFor = async (
  recorded: ReadonlyArray<UncommittedFile>,
  now: ReadonlyArray<StatusEntry>,
) => {
  const question = await Effect.runPromise(
    ask({ files: recorded }, { statusOf: () => Effect.succeed([...now]) }),
  )
  return Option.getOrUndefined(question)?.message.split("\n")
}

const many = (count: number) =>
  Array.from({ length: count }, (_, i) => `f${String(i).padStart(2, "0")}`)

const ONE =
  "1 file was changed before this runbook used the repository. If you go on, it is committed and pushed with the runbook's own changes. To keep it out, choose Cancel and set it aside first."
const several = (count: number) =>
  `${count.toLocaleString("en-US")} files were changed before this runbook used the repository. If you go on, they are committed and pushed with the runbook's own changes. To keep them out, choose Cancel and set them aside first.`

describe("the question about changes made before the runbook used the repository", () => {
  it("names the repository's folder as its subject", async () => {
    const question = await Effect.runPromise(
      ask({ files: [added(".env")] }, { statusOf: () => Effect.succeed([untracked(".env")]) }),
    )
    expect(Option.getOrUndefined(question)).toEqual({
      subject: REPO,
      subjectLabel: "session/infra",
      heading: HEADING,
      message: `${ONE}\n\n.env (added)`,
      choices: ["include"],
    })
  })

  it.each([
    {
      name: "3 files, added first, then modified, then deleted",
      paths: ["live/prod/main.tf", "README.md", ".env"],
      now: [edited("live/prod/main.tf"), { path: "README.md", status: "D" }, untracked(".env")],
      lines: [
        several(3),
        "",
        ".env (added)",
        "live/prod/main.tf (modified)",
        "README.md (deleted)",
      ],
    },
    {
      name: "24 files, 10 of them named",
      paths: many(24),
      now: many(24).map(edited),
      lines: [several(24), "", ...many(10).map((path) => `${path} (modified)`), "and 14 more"],
    },
    {
      name: "1,234 files, their count written with its comma",
      paths: many(1234),
      now: many(1234).map(edited),
      lines: [several(1234), "", ...many(10).map((path) => `${path} (modified)`), "and 1,224 more"],
    },
    {
      name: "a line break in a name, and a name longer than 300",
      paths: ["a\nb", "x".repeat(400)],
      now: [untracked("a\nb"), untracked("x".repeat(400))],
      lines: [several(2), "", "a[U+000A]b (added)", `${"x".repeat(299)}… (added)`],
    },
    {
      name: "a file the runbook changed again",
      paths: ["main.tf"],
      now: [edited("main.tf")],
      lines: [ONE, "", "main.tf (modified)"],
    },
    {
      name: "one of two committed meanwhile",
      paths: ["kept.tf", "gone.tf"],
      now: [edited("kept.tf")],
      lines: [ONE, "", "kept.tf (modified)"],
    },
    { name: "all committed", paths: ["main.tf"], now: [], lines: undefined },
    { name: "nothing recorded", paths: [], now: [edited("main.tf")], lines: undefined },
  ])("$name", async ({ paths, now, lines }) => {
    expect<ReadonlyArray<string> | undefined>(await messageFor(paths.map(changed), now)).toEqual(
      lines,
    )
  })

  const recorded = [added(".env"), changed("main.tf")]
  const whole = [several(2), "", ".env (added)", "main.tf (modified)"].join("\n")

  it("comes with the whole recorded list when git fails", async () => {
    const question = await Effect.runPromise(
      ask(
        { files: recorded },
        {
          statusOf: () =>
            Effect.fail(new GitError({ command: "git status", stderr: "fatal", exitCode: 128 })),
        },
      ),
    )
    expect(Option.getOrUndefined(question)?.message).toBe(whole)
  })

  const afterOneSecond = (record: EarlierChanges, call: "status" | "statusOf", message: string) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const stopped = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const asking = yield* Effect.forkChild(
          ask(record, {
            [call]: () =>
              Effect.never.pipe(
                Effect.onInterrupt(() =>
                  Effect.andThen(Deferred.succeed(stopped, undefined), Deferred.await(release)),
                ),
              ),
          }),
        )
        yield* TestClock.adjust("1 second")
        const answer = asking.pollUnsafe()
        yield* Deferred.succeed(release, undefined)
        expect(answer).toBeDefined()
        expect(Option.getOrUndefined(yield* Fiber.join(asking))?.message).toBe(message)
        yield* Deferred.await(stopped)
      }).pipe(Effect.provide(TestClock.layer())),
    )

  it("comes with the whole recorded list after 1 second of a slow git, without waiting for git to stop", async () => {
    await afterOneSecond({ files: recorded }, "statusOf", whole)
  })

  const rest =
    "If you go on, they are committed and pushed with the runbook's own changes. To keep them out, choose Cancel and set them aside first."
  const moreThan = (count: string) =>
    `More than ${count} files were changed before this runbook used the repository. ${rest}`
  const notToldApart = `This repository had more changed files than Runbooks can keep track of, so it can't tell which of these are the runbook's own. ${rest}`

  const messageWithMore = async (
    files: ReadonlyArray<UncommittedFile>,
    now: ReadonlyArray<StatusEntry>,
  ) => {
    const question = await Effect.runPromise(
      ask({ files, more: true }, { status: () => Effect.succeed([...now]) }),
    )
    return Option.getOrUndefined(question)?.message.split("\n")
  }

  it("says more than the recorded number of files were changed when the list was cut", async () => {
    const paths = many(2500)
    expect(await messageWithMore(paths.map(changed), paths.map(edited))).toEqual([
      moreThan("2,500"),
      "",
      ...paths.slice(0, 10).map((path) => `${path} (modified)`),
      "and 2,490 more",
    ])
  })

  it("says more than 1 file was changed when a cut list holds one file", async () => {
    const [first] = (await messageWithMore([changed("main.tf")], [edited("main.tf")])) ?? []
    expect(first).toBe(
      `More than 1 file was changed before this runbook used the repository. ${rest}`,
    )
  })

  it("lists only the recorded files that are still uncommitted, when some of a cut list are", async () => {
    const lines = await messageWithMore(recorded, [edited("main.tf"), edited("other.tf")])
    expect(lines).toEqual([moreThan("2"), "", "main.tf (modified)"])
  })

  it.each([
    { left: "none of the recorded files is left", files: [changed("main.tf")] },
    { left: "a cut list has no file left in it", files: [] },
  ])("lists what is uncommitted now when $left", async ({ files }) => {
    expect(await messageWithMore(files, [untracked("new.tf"), edited("other.tf")])).toEqual([
      notToldApart,
      "",
      "new.tf (added)",
      "other.tf (modified)",
    ])
  })

  it("asks nothing when the list was cut and nothing is uncommitted", async () => {
    expect(await messageWithMore(recorded, [])).toBeUndefined()
  })

  it("says more files were changed, with the recorded list, after 1 second of a slow git", async () => {
    await afterOneSecond(
      { files: recorded, more: true },
      "status",
      `${moreThan("2")}\n\n.env (added)\nmain.tf (modified)`,
    )
  })

  it("still asks, with no list, after 1 second of a slow git when a cut list has no file left in it", async () => {
    await afterOneSecond(
      { files: [], more: true },
      "status",
      `This repository had more changed files than Runbooks can keep track of, so it can't tell which of its uncommitted changes are the runbook's own. ${rest}`,
    )
  })
})

interface World {
  readonly recorded: ReadonlyArray<string>
  readonly asked?: boolean
  readonly pushFails?: boolean
  readonly tag?: "GitPullRequest" | "GitLabMergeRequest"
}

const inSession = <A>(
  { recorded, asked = true, pushFails = false, tag = "GitPullRequest" }: World,
  use: (s: {
    readonly press: (answer?: "include") => Effect.Effect<string, unknown>
    readonly agent: (answer?: "include") => Effect.Effect<string>
    readonly ended: Effect.Effect<string, unknown>
    readonly heading: Effect.Effect<string | undefined, unknown>
    readonly edit: Effect.Effect<void>
    readonly steps: ReadonlyArray<string>
  }) => Effect.Effect<A, unknown>,
): Promise<A> => {
  const runbook = `<Clone id="infra" url="https://github.com/acme/infra" />\n\n<${tag} id="pr" title="Open" repository="infra" />`
  const host = tag === "GitPullRequest" ? "github.com" : "gitlab.com"
  const title = tag === "GitPullRequest" ? "PRTitle" : "MRTitle"
  const clone = defineTask({
    ...TOY_REGISTRY.Clone,
    run: () => Stream.make({ _tag: "EarlierChanges", files: recorded.map(changed) }),
  })
  let changes: ReadonlyArray<StatusEntry> = recorded.map(edited)
  const steps: Array<string> = []
  const git = makeTestGitClient({
    getRemoteUrl: () => Effect.succeed(`https://${host}/acme/infra.git`),
    status: () => Effect.sync(() => [...changes]),
    statusOf: () => Effect.sync(() => (asked ? [...changes] : [])),
    getCurrentBranch: () => Effect.succeed("main"),
    hasLocalBranch: () => Effect.succeed(false),
    stageAll: () => Effect.sync(() => void steps.push("stage")),
    createBranch: () => Effect.sync(() => void steps.push("branch")),
    commit: () =>
      Effect.sync(() => {
        steps.push("commit")
        changes = []
      }),
    push: () =>
      pushFails
        ? Effect.fail(new GitError({ command: "git push", stderr: "fatal", exitCode: 128 }))
        : Effect.void,
    hasCommitsNotIn: () => Effect.succeed(false),
    hasCommitsNotOnRemote: () => Effect.succeed(false),
  })
  const github = makeTestGitHubClient({
    validateToken: () => Effect.succeed({ user: { login: "someone" } }),
    findOpenPullRequest: () => Effect.succeedNone,
    createPullRequest: (_token, params) =>
      Effect.succeed({
        url: "https://github.com/acme/infra/pull/7",
        number: 7,
        branch: params.headBranch,
      }),
  })
  return Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* makeInProcessClient("person")
      const agent = yield* makeInProcessClient("agent")
      const opened = yield* client.OpenSession({ path: RUNBOOK })
      if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
      const { session, trust } = opened.session
      yield* client.TrustSession({ session, hash: trust.hash })
      const target = (block: string) => ({ session, block: blockId(block) })
      const wait = (block: string) =>
        client.WaitForBlock({ ...target(block), timeoutMillis: 5_000 })
      yield* client.RunBlock(target("infra"))
      yield* wait("infra")
      yield* client.SetValues({
        ...target("pr"),
        values: { [title]: "Add the VPC", branchName: "add-vpc", baseBranch: "main" },
      })
      const view = Effect.map(client.GetBlock(target("pr")), asTask)
      const answering = (answer: "include" | undefined) =>
        Effect.map(view, ({ question }) => ({
          ...target("pr"),
          ...(answer === undefined
            ? {}
            : { answer: { choice: answer, subject: question?.subject ?? "" } }),
        }))
      return yield* use({
        press: (answer) =>
          answering(answer).pipe(
            Effect.flatMap((request) => client.RunBlock(request)),
            Effect.map((result) => result._tag),
          ),
        agent: (answer) =>
          agent.ConfirmValues(target("pr")).pipe(
            Effect.andThen(answering(answer)),
            Effect.flatMap((request) => agent.RunBlock(request)),
            Effect.match({ onFailure: (e) => e._tag, onSuccess: (result) => result._tag }),
          ),
        ended: Effect.map(wait("pr"), ({ block }) => {
          const status = statusOf(block)
          return status?._tag === "Failed" && status.error._tag === "TaskFailed"
            ? status.error.message
            : (status?._tag ?? "")
        }),
        heading: Effect.map(view, ({ question }) => question?.heading),
        edit: Effect.sync(() => void (changes = recorded.map(edited))),
        steps,
      })
    }).pipe(
      Effect.scoped,
      Effect.provide(
        serveEngine({
          registry: {
            ...TOY_REGISTRY,
            Clone: clone,
            GitPullRequest: gitPullRequest,
            GitLabMergeRequest: gitLabMergeRequest,
          },
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {
            PATH: "/usr/bin:/bin",
            HOME: "/home/someone",
            GITHUB_TOKEN: "fake-github-token-5d1e",
            GITLAB_TOKEN: "fake-gitlab-token-77b0",
          },
        }),
      ),
      Effect.provide(testCredentialProviders({}, [])),
      Effect.provide(testSettingsStore({ agentAccess: true })),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(testSessionStore()),
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }, ["/rb"])),
          makeRecordingSpawner(() => ({ lines: [], exitCode: 0 })).layer,
          git,
          github,
          makeTestGitLabClient({}),
        ),
      ),
    ),
  )
}

describe("GitPullRequest with changes made before the runbook used the repository", () => {
  it("asks an agent's run too, and takes no answer from it", async () => {
    const result = await inSession({ recorded: ["main.tf"] }, (s) =>
      Effect.gen(function* () {
        const first = yield* s.agent()
        return [first, yield* s.heading, yield* s.agent("include"), s.steps.length] as const
      }),
    )
    expect(result).toEqual(["Asked", HEADING, "Forbidden", 0])
  })

  it("asks before a merge request as well", async () => {
    const result = await inSession({ recorded: ["main.tf"], tag: "GitLabMergeRequest" }, (s) =>
      Effect.gen(function* () {
        return [yield* s.press(), yield* s.heading] as const
      }),
    )
    expect(result).toEqual(["Asked", HEADING])
  })

  it.each([
    { push: "succeeded", pushFails: false },
    { push: "failed", pushFails: true },
  ])(
    "doesn't ask again about a committed file the runbook changed again, when the push $push",
    async ({ pushFails }) => {
      const result = await inSession({ recorded: ["main.tf"], pushFails }, (s) =>
        Effect.gen(function* () {
          const asked = yield* s.press()
          const answered = yield* s.press("include")
          yield* s.ended
          yield* s.edit
          return [asked, answered, s.steps.includes("commit"), yield* s.press()]
        }),
      )
      expect(result).toEqual(["Asked", "Started", true, "Started"])
    },
  )

  it.each([
    { recorded: ["main.tf"], said: "1 file was", them: "it" },
    { recorded: ["a.tf", "b.tf", "c.tf"], said: "3 files were", them: "them" },
    { recorded: many(1234), said: "1,234 files were", them: "them" },
  ])(
    "stops a run that starts with no answer, before it changes anything: $said",
    async ({ recorded, said, them }) => {
      const result = await inSession({ recorded, asked: false }, (s) =>
        Effect.gen(function* () {
          return [yield* s.press(), yield* s.ended, s.steps.length] as const
        }),
      )
      expect(result).toEqual([
        "Started",
        `${said} changed before this runbook used the repository, and nobody has chosen to include ${them}. Nothing was committed. Run this again to be asked.`,
        0,
      ])
    },
  )
})
