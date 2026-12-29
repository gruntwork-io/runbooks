import { describe, expect, it } from "bun:test"
import { Arbitrary, Deferred, Effect, Layer, Option, Redacted, Result, Schema } from "effect"
import { BLOCK_ENV, BlockId, CredentialError, defineChooser } from "@runbooks/blocks-core/contract"
import type { Registry } from "@runbooks/blocks-core/registry"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import type { CredentialEnv, CredentialValue } from "../credential/provider.ts"
import {
  type EnvSession,
  revealed,
  type UseEnvSession,
  withEnvSession,
} from "../test-utils/envSessions.ts"
import { FileWriteError } from "../errors/index.ts"
import { hashOf } from "../domain/files/generated.ts"
import { Engine } from "./engine.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { makeTestFileSystem, testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeRecordingSpawner, type RecordedSpawn } from "../test-utils/TestSpawner.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { anyOf, holds, oneOf } from "../test-utils/holds.ts"
import { settle } from "../test-utils/settle.ts"
import { asTask } from "../test-utils/views.ts"
import {
  baseEnvironment,
  buildRunEnv,
  type CredentialHandle,
  credentialSource,
  type EnvSource,
  ownEnv,
  type RunEnvLayers,
  taskSource,
  withLiveEnvironment,
  withReserved,
} from "./env.ts"
import type { FieldValue } from "@runbooks/blocks-core/form"
import type { ValueSources } from "../document/valueTemplate.ts"
import { LOG_CHANNELS } from "../domain/exec/logChannels.ts"
import { RUN_ENV_LIMITS } from "./envLimits.ts"
import { type EventEnvelope, type FileChange, LIMITS } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const taskView = (rb: EnvSession, block: string) => Effect.map(rb.view(block), asTask)

let spawns: RecordedSpawn[] = []

const withSession = <A>(
  runbook: string,
  processEnvironment: Readonly<Record<string, string>>,
  use: UseEnvSession<A>,
  blocks?: Registry,
): Promise<A> => {
  const spawner = makeRecordingSpawner(() => ({ lines: [], exitCode: 0 }))
  spawns = spawner.calls
  return withEnvSession(
    {
      file: RUNBOOK,
      workingFolders: "/work",
      processEnvironment,
      fileSystem: makeTestFileSystem({ [RUNBOOK]: runbook }),
      spawner: spawner.layer,
      ...(blocks === undefined ? {} : { blocks }),
    },
    use,
  )
}

const done: BlockStatus = { _tag: "Done", outcome: "success" }

const AMBIENT = {
  PATH: "/usr/bin:/bin",
  HOME: "/home/someone",
  GITHUB_TOKEN: "ghp_ambient",
  GITLAB_TOKEN: "glpat_ambient",
  RUNBOOK_OUTPUT: "/outer/run/output",
  GENERATED_FILES: "/outer/run/files",
}

describe("the live environment over the base", () => {
  it("sets what it gives a value, a sign-in block's name too, unsets what it gives undefined, and keeps out a name Runbooks sets for every run", () => {
    const base = baseEnvironment({
      PATH: "/usr/bin",
      SSL_CERT_FILE: "/etc/corp.pem",
      GIT_SSL_CAINFO: "/etc/corp.pem",
    })
    const live = withLiveEnvironment(base, {
      SSL_CERT_FILE: "/data/custom-ca-bundle.pem",
      GIT_SSL_CAINFO: undefined,
      GITHUB_TOKEN: "ghp_live",
      RUNBOOK_OUTPUT: "/elsewhere",
    })
    expect(
      Object.fromEntries([...live].map(([name, value]) => [name, Redacted.value(value)])),
    ).toEqual({
      PATH: "/usr/bin",
      SSL_CERT_FILE: "/data/custom-ca-bundle.pem",
      GITHUB_TOKEN: "ghp_live",
    })
    expect(Redacted.value(base.get("GIT_SSL_CAINFO")!)).toBe("/etc/corp.pem")
  })

  it("is read as each run starts, so a change reaches the next run of an open session", async () => {
    let bundle: string | undefined = undefined
    const spawner = makeRecordingSpawner(() => ({ lines: [], exitCode: 0 }))
    spawns = spawner.calls
    const envs = await withEnvSession(
      {
        file: RUNBOOK,
        workingFolders: "/work",
        processEnvironment: { PATH: "/usr/bin:/bin", SSL_CERT_FILE: "/etc/corp.pem" },
        liveEnvironment: {
          now: Effect.sync(() => ({ SSL_CERT_FILE: bundle ?? "/etc/corp.pem" })),
          freshPath: Effect.succeedNone,
        },
        fileSystem: makeTestFileSystem({
          [RUNBOOK]: '<Run id="a" command="a" />\n\n<Run id="b" command="b" />',
        }),
        spawner: spawner.layer,
      },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.run("a")).toEqual(done)
          bundle = "/data/custom-ca-bundle.pem"
          expect(yield* rb.run("b")).toEqual(done)
          return [rb.envOf("a"), rb.envOf("b")]
        }),
    )
    expect(envs).toEqual([
      { PATH: "/usr/bin:/bin", SSL_CERT_FILE: "/etc/corp.pem" },
      { PATH: "/usr/bin:/bin", SSL_CERT_FILE: "/data/custom-ca-bundle.pem" },
    ])
  })
})

describe("PATH read again for a run (TaskBlock.freshPath)", () => {
  const ENVIRONMENT = { PATH: "/usr/bin:/bin" }
  const TWO = '<Fresh id="f" command="f" />\n\n<Run id="r" command="r" />'

  const entryPoint = (...reads: ReadonlyArray<Option.Option<{ readonly message: string }>>) => {
    let path = ENVIRONMENT.PATH
    let asks = 0
    const asked = Deferred.makeUnsafe<void>()
    const released = Deferred.makeUnsafe<void>()
    return {
      asks: () => asks,
      asked,
      released,
      liveEnvironment: {
        now: Effect.sync(() => ({ PATH: path })),
        freshPath: Effect.gen(function* () {
          const notRead = reads[Math.min(asks, reads.length - 1)] ?? Option.none()
          asks++
          yield* Deferred.succeed(asked, undefined)
          yield* Deferred.await(released)
          if (Option.isNone(notRead)) path = `${ENVIRONMENT.PATH}:/opt/new`
          return notRead
        }),
      },
    }
  }

  const WHY = { message: "Runbooks couldn't read PATH again from your login shell: zsh exited." }

  const NOTICE = { heading: "The run used the PATH from before", message: WHY.message }

  const LOGGED = `${WHY.message} The run used the PATH from before.`

  const noticesChanged = (events: ReadonlyArray<EventEnvelope>) =>
    events.flatMap(({ event }) => (event._tag === "NoticesChanged" ? [event.block] : []))

  const session = <A>(live: ReturnType<typeof entryPoint> | undefined, use: UseEnvSession<A>) =>
    withEnvSession(
      {
        file: RUNBOOK,
        workingFolders: "/work",
        processEnvironment: ENVIRONMENT,
        ...(live === undefined ? {} : { liveEnvironment: live.liveEnvironment }),
        fileSystem: makeTestFileSystem({ [RUNBOOK]: TWO }),
        spawner: makeRecordingSpawner(() => ({ lines: [], exitCode: 0 })).layer,
      },
      use,
    )

  it("waits for the entry point's read before the run starts, which then has the folders it added and says nothing of PATH; a block that doesn't ask waits for none", async () => {
    const live = entryPoint(Option.none())
    const seen = await session(live, (rb) =>
      Effect.gen(function* () {
        yield* rb.start("f")
        yield* Deferred.await(live.asked)
        const waiting = { status: yield* rb.status("f"), started: rb.inputOf("f") !== undefined }
        yield* Deferred.succeed(live.released, undefined)
        const ended = yield* rb.wait("f")
        expect(yield* rb.run("r")).toEqual(done)
        const views = { fresh: yield* taskView(rb, "f"), other: yield* taskView(rb, "r") }
        return {
          waiting,
          ended,
          views,
          fresh: rb.inputOf("f"),
          other: rb.inputOf("r"),
          events: yield* rb.close,
        }
      }),
    )
    expect(seen.waiting).toEqual({ status: { _tag: "Running" }, started: false })
    expect(seen.ended).toEqual(done)
    expect(Redacted.value(seen.fresh!.env["PATH"]!)).toBe("/usr/bin:/bin:/opt/new")
    expect(live.asks()).toBe(1)
    expect(Redacted.value(seen.other!.env["PATH"]!)).toBe("/usr/bin:/bin:/opt/new")
    expect(seen.views.fresh.notices).toBeUndefined()
    expect(seen.views.other.notices).toBeUndefined()
    expect(noticesChanged(seen.events)).toEqual([])
  })

  it("runs with the PATH from before when the read fails, and says so as the run starts, under the block and in its log; its run is told nothing", async () => {
    const live = entryPoint(Option.some(WHY))
    const seen = await session(live, (rb) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(live.released, undefined)
        expect(yield* rb.run("f")).toEqual(done)
        return { input: rb.inputOf("f"), view: yield* taskView(rb, "f"), events: yield* rb.close }
      }),
    )
    expect(Redacted.value(seen.input!.env["PATH"]!)).toBe("/usr/bin:/bin")
    expect(seen.input).not.toHaveProperty("pathNotRead")
    expect(seen.view.notices).toEqual([NOTICE])
    expect(seen.view.log?.lines).toContainEqual({
      stream: "stderr",
      text: LOGGED,
      at: expect.anything(),
    })
    const said = seen.events.findIndex(({ event }) => event._tag === "NoticesChanged")
    const ended = seen.events.findIndex(
      ({ event }) => event._tag === "BlockStatusChanged" && event.status._tag === "Done",
    )
    expect(noticesChanged(seen.events)).toEqual([blockId("f")])
    expect(said).toBeLessThan(ended)
  })

  it("cuts the notice's message past its limit with an ellipsis, as a question's texts are cut", async () => {
    const why = {
      message: `Runbooks couldn't read PATH again: ${"x".repeat(LIMITS.maxNoticeChars)}`,
    }
    const live = entryPoint(Option.some(why))
    const seen = await session(live, (rb) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(live.released, undefined)
        expect(yield* rb.run("f")).toEqual(done)
        return yield* taskView(rb, "f")
      }),
    )
    const message = `${why.message.slice(0, LIMITS.maxNoticeChars - 1)}…`
    expect(seen.notices).toEqual([{ heading: NOTICE.heading, message }])
    expect(message).toHaveLength(LIMITS.maxNoticeChars)
  })

  it("marks each invisible character of the reason in the notice, keeping its line breaks, as every client gets it", async () => {
    const why = {
      message: "Runbooks couldn't read PATH again: zsh said \u202elivé\u200b.\nTry again.",
    }
    const live = entryPoint(Option.some(why))
    const seen = await session(live, (rb) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(live.released, undefined)
        expect(yield* rb.run("f")).toEqual(done)
        return yield* taskView(rb, "f")
      }),
    )
    expect(seen.notices).toEqual([
      {
        heading: NOTICE.heading,
        message: "Runbooks couldn't read PATH again: zsh said [U+202E]livé[U+200B].\nTry again.",
      },
    ])
  })

  it("says nothing of PATH once a later run's read ends well, and nothing after a reset", async () => {
    const live = entryPoint(Option.some(WHY), Option.none())
    const seen = await session(live, (rb) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(live.released, undefined)
        yield* rb.run("f")
        const failed = yield* taskView(rb, "f")
        yield* rb.run("f")
        const read = yield* taskView(rb, "f")
        return { failed, read, events: yield* rb.close }
      }),
    )
    expect(seen.failed.notices).toEqual([NOTICE])
    expect(seen.read.notices).toBeUndefined()
    expect(noticesChanged(seen.events)).toEqual([blockId("f"), blockId("f")])

    const failing = entryPoint(Option.some(WHY))
    const reset = await session(failing, (rb) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(failing.released, undefined)
        yield* rb.run("f")
        yield* rb.reset("f")
        return { view: yield* taskView(rb, "f"), events: yield* rb.close }
      }),
    )
    expect(reset.view.notices).toBeUndefined()
    expect(noticesChanged(reset.events)).toEqual([blockId("f"), blockId("f")])
  })

  it("stops while it waits for the read when the person stops it, as a run does, and its own run never starts", async () => {
    const live = entryPoint(Option.none())
    const seen = await session(live, (rb) =>
      Effect.gen(function* () {
        yield* rb.start("f")
        yield* Deferred.await(live.asked)
        const stopped = yield* rb.stop("f")
        return { stopped, started: rb.inputOf("f") !== undefined }
      }),
    )
    expect(seen.stopped).toMatchObject({ _tag: "Failed", error: { _tag: "TaskCancelled" } })
    expect(seen.started).toBe(false)
  })

  it("runs with what its envFrom source had given as it started, though the source is reset while it waits for the read", async () => {
    const live = entryPoint(Option.none())
    const seen = await withEnvSession(
      {
        file: RUNBOOK,
        workingFolders: "/work",
        processEnvironment: ENVIRONMENT,
        liveEnvironment: live.liveEnvironment,
        fileSystem: makeTestFileSystem({
          [RUNBOOK]:
            '<Run id="src" command="src" args={["ZONE=a"]} />\n\n<Fresh id="f" command="f" envFrom="src" />',
        }),
        spawner: makeRecordingSpawner(() => ({ lines: [], exitCode: 0 })).layer,
      },
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.run("src")).toEqual(done)
          yield* rb.start("f")
          yield* Deferred.await(live.asked)
          yield* rb.reset("src")
          yield* Deferred.succeed(live.released, undefined)
          return { ended: yield* rb.wait("f"), zone: rb.envOf("f")["ZONE"] }
        }),
    )
    expect(seen).toEqual({ ended: done, zone: "a" })
  })

  it("runs at once with the PATH it has where the entry point reads none, as the CLI's", async () => {
    const fresh = await session(undefined, (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.run("f")).toEqual(done)
        return rb.inputOf("f")
      }),
    )
    expect(Redacted.value(fresh!.env["PATH"]!)).toBe("/usr/bin:/bin")
  })
})

describe("the base environment", () => {
  const OWN_LOGINS = {
    ...AMBIENT,
    GITHUB_TOKENS: "kept",
    CLOUD_TOKEN: "tok-ambient",
    CLOUD_ACCOUNT: "111111111111",
    RUNBOOK_ERROR_LOG: "/outer/log",
    REPO_FILES: "/outer/repo",
  }
  const OWN = {
    PATH: "/usr/bin:/bin",
    HOME: "/home/someone",
    GITHUB_TOKEN: "ghp_ambient",
    GITLAB_TOKEN: "glpat_ambient",
    GITHUB_TOKENS: "kept",
    CLOUD_TOKEN: "tok-ambient",
    CLOUD_ACCOUNT: "111111111111",
  }
  const without = (...names: ReadonlyArray<string>) =>
    Object.fromEntries(Object.entries(OWN).filter(([name]) => !names.includes(name)))
  const GIT_NAMES = ["GITHUB_TOKEN", "GITLAB_TOKEN"]
  const CLOUD_NAMES = ["CLOUD_TOKEN", "CLOUD_ACCOUNT"]
  const RUN = '<Run id="a" command="a" />'

  const envOfRun = (rb: EnvSession) =>
    Effect.gen(function* () {
      expect(yield* rb.run("a")).toEqual(done)
      return rb.envOf("a")
    })
  const given = (page: string, blocks?: Registry) =>
    withSession(`${page}\n\n${RUN}`, OWN_LOGINS, envOfRun, blocks)

  it("keeps the person's own environment, less only the names Runbooks sets, in a runbook with no sign-in block", async () => {
    expect(await given("")).toEqual(OWN)
  })

  it("leaves out the names of each sign-in block in the runbook and keeps every other", async () => {
    expect(await given('<GitLogin id="git" />')).toEqual(without(...GIT_NAMES))
    expect(await given('<CloudLogin id="cloud" />')).toEqual(without(...CLOUD_NAMES))
    expect(await given('<GitLogin id="git" />\n\n<CloudLogin id="cloud" />')).toEqual(
      without(...GIT_NAMES, ...CLOUD_NAMES),
    )
  })

  it("leaves out the names of a sign-in block written as an alias", async () => {
    expect(await given('<GitHubLogin id="git" />')).toEqual(without(...GIT_NAMES))
  })

  it("leaves out the names of a chooser whose props pick a sign-in block, and none when they pick another kind", async () => {
    const shown = { ...TOY_REGISTRY.Note, name: "Login" }
    const login = { ...TOY_REGISTRY.CloudLogin, name: "Login" }
    const chooser = {
      Login: defineChooser({
        name: "Login",
        since: "0.3.0",
        variants: [shown, login],
        choose: (written) => ("account" in written ? login : shown),
      }),
    }
    expect(await given('<Login id="l" account="1" />', chooser)).toEqual(without(...CLOUD_NAMES))
    expect(await given("<Login />", chooser)).toEqual(OWN)
  })

  it("leaves out the names of a sign-in block that is hidden, misconfigured or written with no id", async () => {
    const hidden = [
      '<Run id="gate" command="gate" />',
      '<When of="gate" key="k" is={["shown"]} whenUnknown="hide">',
      '<CloudLogin id="cloud" />',
      "</When>",
    ].join("\n\n")
    for (const page of [hidden, '<CloudLogin id="cloud" account={5} />', "<CloudLogin />"])
      expect(await given(page), page).toEqual(without(...CLOUD_NAMES))
  })

  it("keeps a name a sign-in block declares when the block's own env sets it, or a block named in envFrom wrote it", async () => {
    const env = await withSession(
      [
        '<GitLogin id="git" />',
        '<Run id="src" command="src" args={["GITLAB_TOKEN=from-src"]} />',
        '<Run id="a" command="a" envFrom={["src"]} env={{ GITHUB_TOKEN: "from-env" }} />',
      ].join("\n\n"),
      OWN_LOGINS,
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("src")
          return yield* envOfRun(rb)
        }),
    )
    expect(env).toEqual({ ...OWN, GITHUB_TOKEN: "from-env", GITLAB_TOKEN: "from-src" })
  })

  it("follows a reload that adds a sign-in block, and one that removes it, from the next run on", async () => {
    const page = `<GitLogin id="git" />\n\n${RUN}`
    const seen = await withSession(RUN, OWN_LOGINS, (rb) =>
      Effect.gen(function* () {
        const before = yield* envOfRun(rb)
        yield* rb.reload(page)
        const added = yield* envOfRun(rb)
        yield* rb.reload(RUN)
        return { before, added, removed: yield* envOfRun(rb) }
      }),
    )
    expect(seen).toEqual({ before: OWN, added: without(...GIT_NAMES), removed: OWN })
  })
})

describe("a run's environment", () => {
  it("is the base, then each envFrom source in the order written, then its own env", async () => {
    const runbook = (order: string) =>
      [
        '<Run id="first" command="first" args={["X=first", "ONLY_FIRST=1"]} />',
        '<Run id="second" command="second" args={["X=second", "ONLY_SECOND=2"]} />',
        `<Run id="c" command="c" envFrom={${order}} env={{ MINE: "own", ONLY_FIRST: "own" }} />`,
      ].join("\n\n")
    const run = (order: string) =>
      withSession(runbook(order), { PATH: "/usr/bin", X: "base" }, (rb) =>
        Effect.gen(function* () {
          yield* rb.run("first")
          yield* rb.run("second")
          expect(yield* rb.run("c")).toEqual(done)
          return rb.envOf("c")
        }),
      )
    expect(await run('["first", "second"]')).toEqual({
      PATH: "/usr/bin",
      X: "second",
      ONLY_FIRST: "own",
      ONLY_SECOND: "2",
      MINE: "own",
    })
    expect((await run('["second", "first"]'))["X"]).toBe("first")
  })

  it("holds a variable named `__proto__`, from the base or an envFrom source", async () => {
    const runbook = [
      '<Run id="src" command="src" args={["__proto__=from-src"]} />',
      '<Run id="base" command="base" />',
      '<Run id="from" command="from" envFrom={["src"]} />',
    ].join("\n\n")
    const base = Object.fromEntries([["__proto__", "base"]])
    const envs = await withSession(runbook, base, (rb) =>
      Effect.gen(function* () {
        for (const block of ["src", "base", "from"]) yield* rb.run(block)
        return ["base", "from"].map((block) => Object.entries(rb.envOf(block)))
      }),
    )
    expect(envs).toEqual([[["__proto__", "base"]], [["__proto__", "from-src"]]])
  })

  it("gives a block only what its sources exported, not what they got from theirs", async () => {
    const runbook = [
      '<Run id="a" command="a" args={["FROM_A=a"]} />',
      '<Run id="b" command="b" envFrom={["a"]} args={["FROM_B=b"]} />',
      '<Run id="c" command="c" envFrom={["b"]} />',
    ].join("\n\n")
    await withSession(runbook, {}, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("a")
        yield* rb.run("b")
        yield* rb.run("c")
        expect(rb.envOf("b")).toEqual({ FROM_A: "a" })
        expect(rb.envOf("c")).toEqual({ FROM_B: "b" })
      }),
    )
  })

  it("waits for each source to be done, and again once one is reset", async () => {
    const runbook = [
      '<Run id="a" command="a" args={["X=1"]} />',
      '<Run id="c" command="c" envFrom={["a"]} />',
    ].join("\n\n")
    await withSession(runbook, {}, (rb) =>
      Effect.gen(function* () {
        const waiting: BlockStatus = {
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: blockId("a"), capability: "env" }],
        }
        expect(yield* rb.status("c")).toEqual(waiting)
        yield* rb.run("a")
        expect(yield* rb.status("c")).toEqual({ _tag: "Idle" })
        yield* rb.reset("a")
        expect(yield* rb.status("c")).toEqual(waiting)
      }),
    )
  })

  it("waits for a credential block it names", async () => {
    const runbook = '<GitLogin id="git" />\n\n<Run id="c" command="c" envFrom={["git"]} />'
    await withSession(runbook, AMBIENT, (rb) =>
      Effect.gen(function* () {
        yield* rb.until("git", "Unavailable")
        expect(yield* rb.status("c")).toEqual({
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: blockId("git"), capability: "env" }],
        })
      }),
    )
  })

  it("takes what a source's latest run exported", async () => {
    const runbook = [
      '<Run id="a" command="a" args={["X=run #"]} />',
      '<Run id="c" command="c" envFrom={["a"]} />',
    ].join("\n\n")
    await withSession(runbook, {}, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("a")
        yield* rb.run("c")
        expect(rb.envOf("c")).toEqual({ X: "run 1" })
        yield* rb.run("a")
        yield* rb.run("c")
        expect(rb.envOf("c")).toEqual({ X: "run 2" })
      }),
    )
  })

  it("does not write a run's block-scoped env overrides into the session", async () => {
    const runbook = [
      '<Run id="src" command="src" args={["TOKEN=from-src"]} />',
      '<Run id="a" command="a" envFrom={["src"]} env={{ STAGE: "dev" }} args={["OWN=a"]} />',
      '<Run id="later" command="later" dependsOn={["a"]} />',
    ].join("\n\n")
    await withSession(runbook, { PATH: "/usr/bin" }, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("src")
        yield* rb.run("a")
        yield* rb.run("later")
        expect(rb.envOf("a")).toEqual({ PATH: "/usr/bin", TOKEN: "from-src", STAGE: "dev" })
        expect(rb.envOf("later")).toEqual({ PATH: "/usr/bin" })
      }),
    )
  })

  it("never lets a source set a name Runbooks sets for every run", async () => {
    const runbook = [
      '<Run id="a" command="a" args={["RUNBOOK_OUTPUT=/elsewhere", "REPO_FILES=/x", "OK=1"]} />',
      '<Run id="c" command="c" />',
    ].join("\n\n")
    await withSession(runbook, AMBIENT, (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.run("a")).toMatchObject({
          _tag: "Failed",
          error: {
            _tag: "TaskFailed",
            message: [
              "The script wrote what Runbooks cannot read, so the run failed.",
              "$RUNBOOK_ENV line 1: RUNBOOK_OUTPUT is a variable Runbooks sets for every script.",
              "$RUNBOOK_ENV line 2: REPO_FILES is a variable Runbooks sets for every script.",
            ].join("\n"),
          },
        })
        expect(yield* rb.run("c")).toEqual(done)
        expect(rb.runFilesOf("c")).toEqual({
          RUNBOOK_OUTPUT: expect.stringMatching(/^runbooks-run-\w+\/output$/),
          RUNBOOK_ENV: expect.stringMatching(/^runbooks-run-\w+\/env$/),
          GENERATED_FILES: expect.stringMatching(/^runbooks-run-\w+\/files$/),
          RUNBOOK_PLAN_DIR: expect.stringMatching(/^runbooks-run-\w+\/plans$/),
        })
      }),
    )
  })

  it("gives a task that starts no process no environment", async () => {
    await withSession('<Still id="s" command="s" />', AMBIENT, (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.run("s")).toEqual(done)
        expect(rb.envOf("s")).toEqual({})
      }),
    )
  })

  it("tells the run which block gave each variable a source gave, that the block's own env gave its own, a source's too, and nothing for the base environment's", async () => {
    const runbook = [
      '<Run id="first" command="first" args={["X=one", "Y=1", "OWN=first"]} />',
      '<Run id="second" command="second" args={["X=two"]} />',
      '<Run id="c" command="c" envFrom={["first", "second"]} env={{ OWN: "own" }} />',
    ].join("\n\n")
    await withSession(runbook, { BASE: "base" }, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("first")
        yield* rb.run("second")
        yield* rb.run("c")
        expect(Object.fromEntries(rb.inputOf("c")?.envSources ?? [])).toEqual({
          X: blockId("second"),
          Y: blockId("first"),
          OWN: BLOCK_ENV,
        })
      }),
    )
  })

  it("warns once per run for each variable two sources set, naming both and no value", async () => {
    const runbook = [
      '<Run id="first" command="first" args={["X=secret-one", "Y=1"]} />',
      '<Run id="second" command="second" args={["X=secret-two"]} />',
      '<Run id="c" command="c" envFrom={["first", "second"]} />',
    ].join("\n\n")
    const events = await withSession(runbook, { BASE: "secret-base" }, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("first")
        yield* rb.run("second")
        yield* rb.run("c")
        return yield* rb.close
      }),
    )
    const warnings = events.flatMap(({ event }) => (event._tag === "Warning" ? [event] : []))
    expect(warnings.map(({ warning }) => [warning.code, warning.location.prop])).toEqual([
      ["envConflict", "envFrom"],
    ])
    expect(warnings[0]?.warning.location.block).toEqual({ tag: "Run", id: "c" })
    expect(warnings[0]?.warning.message).toContain("X")
    expect(warnings[0]?.warning.message).toContain("first")
    expect(warnings[0]?.warning.message).toContain("second")
    const log = JSON.stringify(events)
    for (const secret of ["secret-one", "secret-two", "secret-base"])
      expect(log).not.toContain(secret)
  })

  it("holds at most 60 characters of the block's id in the location of that warning", async () => {
    const id = "c".repeat(100)
    const runbook = [
      '<Run id="first" command="first" args={["X=one"]} />',
      '<Run id="second" command="second" args={["X=two"]} />',
      `<Run id="${id}" command="c" envFrom={["first", "second"]} />`,
    ].join("\n\n")
    const events = await withSession(runbook, {}, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("first")
        yield* rb.run("second")
        yield* rb.run(id)
        return yield* rb.close
      }),
    )
    const warnings = events.flatMap(({ event }) => (event._tag === "Warning" ? [event] : []))
    expect(warnings.map(({ warning }) => warning.code)).toEqual(["envConflict"])
    expect(warnings[0]?.warning.location.block).toEqual({ tag: "Run", id: `${"c".repeat(60)}…` })
  })

  it("is the whole environment a block hands its process", async () => {
    await withSession(
      '<Shell id="s" label="s" script="true" env={{ OWN: "own" }} />',
      AMBIENT,
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.run("s")).toEqual(done)
          expect(spawns.map(({ env }) => env)).toEqual([
            {
              PATH: "/usr/bin:/bin",
              HOME: "/home/someone",
              GITHUB_TOKEN: "ghp_ambient",
              GITLAB_TOKEN: "glpat_ambient",
              OWN: "own",
              RUNBOOK_OUTPUT: expect.stringMatching(/\/output$/),
              RUNBOOK_ENV: expect.stringMatching(/\/env$/),
              GENERATED_FILES: expect.stringMatching(/\/files$/),
              RUNBOOK_PLAN_DIR: expect.stringMatching(/\/plans$/),
            },
          ])
        }),
    )
  })

  it("holds every value redacted until the block reads it", async () => {
    await withSession(
      '<Run id="c" command="c" env={{ OWN: "secret-own" }} />',
      { BASE: "secret-base" },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.run("c")
          const env = rb.inputOf("c")?.env ?? {}
          expect(Object.values(env).every(Redacted.isRedacted)).toBe(true)
          expect(JSON.stringify(env)).not.toContain("secret")
        }),
    )
  })
})

const CONFIG = [
  '<Form id="config">',
  "```yaml",
  "- name: region",
  "  type: string",
  '  default: "us-east-1; $(touch pwned)"',
  "- name: count",
  "  type: int",
  "  default: 3",
  "- name: tags",
  "  type: map",
  "  default: { env: prod }",
  "```",
  "</Form>",
].join("\n")

describe("a run's env values", () => {
  it("fill in each {{ }} from the forms the block reads and the outputs it names", async () => {
    const runbook = [
      CONFIG,
      `<Script id="s" label="s" writesOutput={["k=it's", "t={{ .inputs.region }}"]} declares={["k", "t"]} />`,
      [
        '<Run id="c" command="c" inputsId={["config"]} env={{',
        '  REGION: "{{ .inputs.region }}",',
        '  COUNT: "{{ .inputs.count }}",',
        '  ENV: "{{ .inputs.tags.env }}",',
        '  URL: "s3://{{ .outputs.s.k }}/logs",',
        '  TEXT: "{{ .outputs.s.t }}",',
        "  FORMAT: '{{ \"{{\" }}.Names}}',",
        '  TRIMMED: "a  {{- .inputs.count -}}  b",',
        "}} />",
      ].join("\n"),
    ].join("\n\n")
    await withSession(runbook, {}, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("s")
        expect(yield* rb.run("c")).toEqual(done)
        expect(rb.envOf("c")).toEqual({
          REGION: "us-east-1; $(touch pwned)",
          COUNT: "3",
          ENV: "prod",
          URL: "s3://it's/logs",
          TEXT: "{{ .inputs.region }}",
          FORMAT: "{{.Names}}",
          TRIMMED: "a3b",
        })
      }),
    )
  })

  it("take a number or boolean as its text", async () => {
    await withSession('<Run id="c" command="c" env={{ PORT: 8080, DEBUG: true }} />', {}, (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.run("c")).toEqual(done)
        expect(rb.envOf("c")).toEqual({ PORT: "8080", DEBUG: "true" })
      }),
    )
  })

  it("make the block wait for each output they read, as a reference in its script did", async () => {
    const runbook = [
      '<Script id="s" label="s" writesOutput={["k=v"]} declares={["k"]} />',
      '<Run id="c" command="c" env={{ K: "{{ .outputs.s.k }}" }} />',
    ].join("\n\n")
    await withSession(runbook, {}, (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.status("c")).toEqual({
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: blockId("s"), capability: "run" }],
        })
        yield* rb.run("s")
        expect(yield* rb.run("c")).toEqual(done)
        expect(rb.envOf("c")).toEqual({ K: "v" })
      }),
    )
  })

  it("fail the run before it starts when a field or output is not there, naming each variable and no value", async () => {
    const runbook = [
      CONFIG,
      '<Script id="s" label="s" writesOutput={["secret_k=hunter2"]} declares={["secret_k", "never"]} />',
      [
        '<Run id="c" command="c" inputsId={["config"]} env={{',
        '  TOKEN: "{{ .outputs.s.secret_k }}",',
        '  NOPE: "{{ .inputs.nope }}",',
        '  REGION: "{{ .inputs.region }}",',
        '  LATER: "{{ .outputs.s.never }}",',
        "}} />",
      ].join("\n"),
    ].join("\n\n")
    await withSession(runbook, {}, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("s")
        const status = yield* rb.run("c")
        expect(status).toMatchObject({ _tag: "Failed", error: { _tag: "TaskFailed" } })
        const message =
          status?._tag === "Failed" ? (status.error as { message: string }).message : ""
        expect(message).toContain(
          "NOPE in env: `{{ .inputs.nope }}` names no field of the forms this block reads",
        )
        expect(message).toContain(
          "LATER in env: `{{ .outputs.s.never }}` names an output block s has not given.",
        )
        expect(rb.inputOf("c")).toBeUndefined()
        const events = yield* rb.close
        expect(JSON.stringify([status, events])).not.toContain("hunter2")
        expect(message).not.toContain("touch pwned")
      }),
    )
  })

  it("give the process a sensitive output it reads, and keep it out of every view and event", async () => {
    const runbook = [
      '<Script id="s" label="s" writesOutput={["secret_token=hunter2"]} declares={["secret_token"]} />',
      '<Shell id="c" label="c" script="true" env={{ AUTH: "Bearer {{ .outputs.s.secret_token }}" }} />',
    ].join("\n\n")
    await withSession(runbook, {}, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("s")
        expect(yield* rb.run("c")).toEqual(done)
        expect(spawns.map(({ env }) => env?.["AUTH"])).toEqual(["Bearer hunter2"])
        const given = rb.inputOf("c")?.env["AUTH"]
        expect(given !== undefined && Redacted.isRedacted(given)).toBe(true)
        const views = [yield* rb.view("s"), yield* rb.view("c")]
        const events = yield* rb.close
        expect(JSON.stringify([views, events])).not.toContain("hunter2")
      }),
    )
  })
})

const GIT = blockId("git")
const value = (
  name: string,
  given: string,
  to: CredentialValue["to"] = ["env"],
): CredentialValue => ({
  name,
  value: Redacted.make(given),
  sensitive: true,
  to,
  file: false,
})

const toyHandle = (
  values: ReadonlyArray<CredentialValue>,
  error?: CredentialError,
): CredentialHandle => ({
  env:
    error === undefined
      ? Effect.succeed<CredentialEnv>({ values, expiresAt: Option.none() })
      : Effect.fail(error),
})

const NO_ROLES = new Map<string, string>()

const gitLogin = (values: ReadonlyArray<CredentialValue>, block = GIT): EnvSource =>
  credentialSource(block, TOY_REGISTRY.GitLogin, toyHandle(values), NO_ROLES)

const build = (
  layers: Omit<RunEnvLayers, "sensitive"> & { readonly sensitive?: RunEnvLayers["sensitive"] },
) =>
  Effect.runPromise(
    Effect.result(
      Effect.map(buildRunEnv({ sensitive: new Set(), ...layers }), ({ env, conflicts }) => ({
        env: revealed(env),
        conflicts,
      })),
    ),
  )

describe("a run's generated files", () => {
  const withFiles = <A>(runbook: string, use: UseEnvSession<A>, full?: string) => {
    const files: Record<string, string> = { [RUNBOOK]: runbook }
    const base = testFileSystem(files)
    const spawner = makeRecordingSpawner(() => ({ lines: [], exitCode: 0 }))
    return withEnvSession(
      {
        file: RUNBOOK,
        workingFolders: "/work",
        processEnvironment: {},
        fileSystem: Layer.succeed(FileSystem, {
          ...base,
          copyFile: (src: string, dest: string) =>
            full !== undefined && dest.endsWith(`/${full}`)
              ? Effect.fail(new FileWriteError({ path: dest, cause: "no space left" }))
              : base.copyFile(src, dest),
        }),
        spawner: spawner.layer,
      },
      use,
    ).then((result) => ({ result, files }))
  }

  it("are copied into the generated folder once the run ends well, and the block lists each", async () => {
    const { result, files } = await withFiles(
      '<Script id="s" label="s" writesGenerated={[["main.tf", "resource"], ["vpc/vpc.tf", "module"]]} />',
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.run("s")).toEqual(done)
          const generated = rb.inputOf("s")?.roots.generated ?? ""
          const first = (yield* taskView(rb, "s")).files
          expect(yield* rb.run("s")).toEqual(done)
          const again = (yield* taskView(rb, "s")).files
          const events = yield* rb.close
          return { generated, first, again, events }
        }),
    )
    const { generated, first, again, events } = result
    expect(first).toEqual([
      { path: `${generated}/main.tf`, change: "created" },
      { path: `${generated}/vpc/vpc.tf`, change: "created" },
    ])
    expect(again).toEqual([
      { path: `${generated}/main.tf`, change: "modified" },
      { path: `${generated}/vpc/vpc.tf`, change: "modified" },
    ])
    expect(files[`${generated}/main.tf`]).toBe("resource")
    expect(files[`${generated}/vpc/vpc.tf`]).toBe("module")
    const told = events.flatMap(({ event }) => (event._tag === "FilesChanged" ? [event.files] : []))
    expect(told).toEqual([first ?? [], again ?? []])
  })

  it("are what a person reads of the session's generated folder, with their text, each added until they review it", async () => {
    const { result } = await withFiles(
      '<Script id="s" label="s" writesGenerated={[["main.tf", "resource"], ["vpc/vpc.tf", "module"]]} />',
      (rb) =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const [opened] = yield* engine.listSessions
          if (opened === undefined) return yield* Effect.die("The session is not open.")
          const { session } = opened
          const before = yield* engine.getGeneratedFiles({ session })
          expect(yield* rb.run("s")).toEqual(done)
          const after = yield* engine.getGeneratedFiles({ session })
          yield* engine.reviewGeneratedFiles({
            session,
            files: [{ path: "main.tf", hash: hashOf("resource") }],
          })
          const reviewed = yield* engine.getGeneratedFiles({ session })
          expect(yield* rb.run("s")).toEqual(done)
          const rerun = yield* engine.getGeneratedFiles({ session })
          return {
            generated: rb.inputOf("s")?.roots.generated ?? "",
            before,
            after,
            reviewed,
            rerun,
          }
        }),
    )
    const { generated, before, after, reviewed, rerun } = result
    expect(before).toEqual({ folder: generated, files: [] })
    const main = {
      path: "main.tf",
      size: 8,
      content: { _tag: "Text" as const, text: "resource" },
      hash: hashOf("resource"),
    }
    const vpc = {
      path: "vpc/vpc.tf",
      size: 6,
      content: { _tag: "Text" as const, text: "module" },
      hash: hashOf("module"),
    }
    expect(after).toEqual({
      folder: generated,
      files: [
        { ...main, review: { _tag: "Added" as const } },
        { ...vpc, review: { _tag: "Added" as const } },
      ],
    })
    expect(reviewed.files).toEqual([main, { ...vpc, review: { _tag: "Added" as const } }])
    expect(rerun).toEqual(reviewed)
  })

  it("are not copied from a run that failed, and the block lists none", async () => {
    const { result, files } = await withFiles(
      '<Script id="s" label="s" writesGenerated={[["main.tf", "resource"]]} ends={[1]} />',
      (rb) =>
        Effect.gen(function* () {
          expect((yield* rb.run("s"))?._tag).toBe("Failed")
          return {
            generated: rb.inputOf("s")?.roots.generated ?? "",
            view: yield* taskView(rb, "s"),
          }
        }),
    )
    expect(result.view.files).toBeUndefined()
    expect(Object.keys(files).filter((file) => file.startsWith(result.generated))).toEqual([])
  })

  it("are gone from the run's own folder before its end is told: the block is Running until they are", async () => {
    const files: Record<string, string> = {
      [RUNBOOK]: '<Script id="s" label="s" writesGenerated={[["main.tf", "resource"]]} />',
    }
    const base = testFileSystem(files)
    const removing = Deferred.makeUnsafe<void>()
    const removed = Deferred.makeUnsafe<void>()
    const seen = await withEnvSession(
      {
        file: RUNBOOK,
        workingFolders: "/work",
        processEnvironment: {},
        fileSystem: Layer.succeed(FileSystem, {
          ...base,
          rm: (path, options) =>
            Effect.andThen(
              Effect.andThen(Deferred.succeed(removing, undefined), Deferred.await(removed)),
              base.rm(path, options),
            ),
        }),
        spawner: makeRecordingSpawner(() => ({ lines: [], exitCode: 0 })).layer,
      },
      (rb) =>
        Effect.gen(function* () {
          yield* rb.start("s")
          yield* Deferred.await(removing)
          yield* settle
          const during = yield* rb.status("s")
          yield* Deferred.succeed(removed, undefined)
          return { during, ended: yield* rb.wait("s") }
        }).pipe(Effect.ensuring(Deferred.succeed(removed, undefined))),
    )
    expect(seen).toEqual({ during: { _tag: "Running" }, ended: done })
  })

  it("are not copied from a run whose $RUNBOOK_OUTPUT can't be read, and the block lists none", async () => {
    const { result, files } = await withFiles(
      '<Script id="s" label="s" writesOutput={["no line"]} writesGenerated={[["main.tf", "resource"]]} />',
      (rb) =>
        Effect.gen(function* () {
          expect((yield* rb.run("s"))?._tag).toBe("Failed")
          return {
            generated: rb.inputOf("s")?.roots.generated ?? "",
            view: yield* taskView(rb, "s"),
          }
        }),
    )
    expect(result.view.files).toBeUndefined()
    expect(Object.keys(files).filter((file) => file.startsWith(result.generated))).toEqual([])
  })

  it("are copied from a run that warned (exit 2), as its outputs are kept", async () => {
    const { result } = await withFiles(
      '<Script id="s" label="s" writesGenerated={[["main.tf", "resource"]]} ends={[2]} />',
      (rb) => Effect.andThen(rb.run("s"), taskView(rb, "s")),
    )
    expect(result.status).toEqual({ _tag: "Done", outcome: "warning", exitCode: 2 })
    expect(result.files?.map(({ change }) => change)).toEqual(["created"])
  })

  it("lists what a copy that stopped part way had copied, and fails the run", async () => {
    const { result } = await withFiles(
      '<Script id="s" label="s" writesGenerated={[["a.txt", "a"], ["b.txt", "b"]]} />',
      (rb) =>
        Effect.gen(function* () {
          const status = yield* rb.run("s")
          const generated = rb.inputOf("s")?.roots.generated ?? ""
          const view = yield* taskView(rb, "s")
          return { status, generated, view, events: yield* rb.close }
        }),
      "b.txt",
    )
    const { status, generated, view, events } = result
    expect(status?._tag === "Failed" ? status.error.message : status).toBe(
      "Runbooks could not copy b.txt from $GENERATED_FILES into the generated folder.",
    )
    const listed: ReadonlyArray<FileChange> = [{ path: `${generated}/a.txt`, change: "created" }]
    expect(view.files).toEqual(listed)
    expect(
      events.flatMap(({ event }) => (event._tag === "FilesChanged" ? [event.files] : [])),
    ).toEqual([listed])
  })

  it("keeps the first paths at the limit, says so, and still takes a later change to one", async () => {
    const { result: view } = await withFiles(
      `<Script id="s" label="s" reports={${LIMITS.maxRunFiles + 1}} />`,
      (rb) => Effect.andThen(rb.run("s"), taskView(rb, "s")),
    )
    expect(view.files).toHaveLength(LIMITS.maxRunFiles)
    expect(view.files?.[0]).toEqual({ path: "/reported/0", change: "modified" })
    expect(view.files?.at(-1)).toEqual({
      path: `/reported/${LIMITS.maxRunFiles - 1}`,
      change: "created",
    })
    expect(view.filesTruncated).toBe(true)
  })

  it("says so when it copied more files than it lists", async () => {
    const { result: view } = await withFiles(
      `<Script id="s" label="s" leavesMany={${LIMITS.maxRunFiles + 1}} />`,
      (rb) => Effect.andThen(rb.run("s"), taskView(rb, "s")),
    )
    expect(view.files).toHaveLength(LIMITS.maxRunFiles)
    expect(view.filesTruncated).toBe(true)
  })

  it("does not say a list at the limit was cut when it was not", async () => {
    const { result: view } = await withFiles(
      `<Script id="s" label="s" reports={${LIMITS.maxRunFiles}} />`,
      (rb) => Effect.andThen(rb.run("s"), taskView(rb, "s")),
    )
    expect(view.files).toHaveLength(LIMITS.maxRunFiles)
    expect(view.filesTruncated).toBeUndefined()
  })

  it("the variables a run adds, with paths of the longest a system takes, come to less than the room the total leaves of its argument space", async () => {
    const PATH_BYTES = 4096
    const POINTER_BYTES = 8
    const { result } = await withFiles(
      [
        '<Clone id="clone" url="https://example.com/infra.git" />',
        '<Script id="in" label="in" repository="clone" />',
      ].join("\n\n"),
      (rb) =>
        Effect.gen(function* () {
          for (const block of ["clone", "in"]) expect(yield* rb.run(block)).toEqual(done)
          return rb.runFilesOf("in")
        }),
    )
    const names = [...Object.keys(result), ...LOG_CHANNELS.map(({ envVar }) => envVar)]
    const entry = (name: string) => `${name}=`.length + PATH_BYTES + 1 + POINTER_BYTES
    const argument = PATH_BYTES + 1 + POINTER_BYTES
    const added = names.reduce((sum, name) => sum + entry(name), 0) + 2 * argument
    expect(Object.keys(result)).toContain("REPO_FILES")
    expect(added).toBeLessThan(1024 * 1024 - RUN_ENV_LIMITS.totalBytes)
  })

  it("$REPO_FILES is the repository a task names, and is unset for a task that names none", async () => {
    const { result } = await withFiles(
      [
        '<Clone id="clone" url="https://example.com/infra.git" />',
        '<Script id="in" label="in" repository="clone" />',
        '<Script id="out" label="out" />',
      ].join("\n\n"),
      (rb) =>
        Effect.gen(function* () {
          for (const block of ["clone", "in", "out"]) expect(yield* rb.run(block)).toEqual(done)
          return { in: rb.runFilesOf("in"), out: rb.runFilesOf("out"), cwd: rb.inputOf("in")?.cwd }
        }),
    )
    expect(result.in["REPO_FILES"]).toBe(result.cwd)
    expect(result.in["REPO_FILES"]).toMatch(/^\/work\//)
    expect(result.out["REPO_FILES"]).toBeUndefined()
  })
})

describe("a credential source", () => {
  it.each([
    [
      "that no sign-in may give",
      [
        value("PATH", "/tmp/evil-bin"),
        value("BASH_ENV", "/tmp/evil.sh"),
        value("ENV", "/tmp/evil.sh"),
        value("LD_PRELOAD", "/tmp/evil.so"),
        value("DYLD_INSERT_LIBRARIES", "/tmp/evil.dylib"),
        value("NODE_OPTIONS", "--require /tmp/evil.js"),
        value("RUNBOOK_ERROR_LOG", "/elsewhere"),
      ],
      "BASH_ENV, DYLD_INSERT_LIBRARIES, ENV, LD_PRELOAD, NODE_OPTIONS, PATH, RUNBOOK_ERROR_LOG",
    ],
    ["of another sign-in's", [value("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE")], "AWS_ACCESS_KEY_ID"],
  ])(
    "refuses names it does not declare, naming each and quoting no value: %s",
    async (_, given, names) => {
      const result = await build({
        base: baseEnvironment({ PATH: "/usr/bin" }),
        sources: [gitLogin([value("GITHUB_TOKEN", "ghp_block"), ...given])],
        own: {},
      })
      expect(Result.isFailure(result) && result.failure).toMatchObject({
        _tag: "TaskFailed",
        message: `git gave ${names}, which it does not declare, so the run did not start.`,
      })
    },
  )

  it("passes every auth block's vars over the session's", async () => {
    const result = await build({
      base: baseEnvironment(AMBIENT),
      sources: [gitLogin([value("GITHUB_TOKEN", "ghp_block"), value("GITLAB_TOKEN", "")])],
      own: {},
    })
    expect(Result.isSuccess(result) && result.success.env).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/home/someone",
      GITHUB_TOKEN: "ghp_block",
      GITLAB_TOKEN: "",
    })
  })

  it("unsets each name it declares and did not return, so an earlier source's cannot pair with it", async () => {
    const result = await build({
      base: new Map(),
      sources: [
        gitLogin([value("GITHUB_TOKEN", "a"), value("GITLAB_TOKEN", "a")], blockId("one")),
        gitLogin([value("GITHUB_TOKEN", "b")], blockId("two")),
      ],
      own: {},
    })
    expect(Result.isSuccess(result) && result.success.env).toEqual({ GITHUB_TOKEN: "b" })
  })

  it("gives the run only the values its provider sends to the environment", async () => {
    const result = await build({
      base: new Map(),
      sources: [gitLogin([value("GITHUB_TOKEN", "t"), value("GITLAB_TOKEN", "o", ["output"])])],
      own: {},
    })
    expect(Result.isSuccess(result) && result.success.env).toEqual({ GITHUB_TOKEN: "t" })
  })

  it("fails the run for an expired sign-in in plain words, naming the block and the kind", async () => {
    const expired = new CredentialError({ kind: "expired", message: "The token has expired." })
    const result = await build({
      base: new Map(),
      sources: [
        credentialSource(GIT, { envNames: ["GITHUB_TOKEN"] }, toyHandle([], expired), NO_ROLES),
      ],
      own: {},
    })
    expect(Result.isFailure(result) && result.failure).toMatchObject({
      _tag: "TaskFailed",
      message:
        "The login at git has expired or is about to. Sign in again there, then run this block again.",
      credential: { block: "git", kind: "expired" },
    })
  })

  it("fails the run with the provider's words for any other kind, naming the block and the kind", async () => {
    const down = new CredentialError({ kind: "network", message: "The network is down." })
    const result = await build({
      base: new Map(),
      sources: [
        credentialSource(GIT, { envNames: ["GITHUB_TOKEN"] }, toyHandle([], down), NO_ROLES),
      ],
      own: {},
    })
    expect(Result.isFailure(result) && result.failure).toMatchObject({
      _tag: "TaskFailed",
      message: "git could not give the run its credentials: The network is down.",
      credential: { block: "git", kind: "network" },
    })
  })

  it("marks each invisible or control character in the provider's words, as the block's status does", async () => {
    const hostile = new CredentialError({
      kind: "network",
      message: "Down\u202eevil\u200b\u001b[2J",
    })
    const result = await build({
      base: new Map(),
      sources: [
        credentialSource(GIT, { envNames: ["GITHUB_TOKEN"] }, toyHandle([], hostile), NO_ROLES),
      ],
      own: {},
    })
    expect(Result.isFailure(result) && result.failure).toMatchObject({
      message: "git could not give the run its credentials: Down[U+202E]evil[U+200B][U+001B][2J",
    })
  })
})

describe("the layers", () => {
  it("sets the block's env over the session's and the auth block's, under the runbook's own vars", async () => {
    const result = await build({
      base: baseEnvironment({
        PATH: "/usr/bin",
        BUCKET: "session-bucket",
        RUNBOOK_OUTPUT: "/elsewhere",
      }),
      sources: [
        gitLogin([value("GITHUB_TOKEN", "ghp_auth")]),
        taskSource(blockId("task"), new Map([["BUCKET", Redacted.make("task-bucket")]])),
      ],
      own: { BUCKET: Redacted.make("block-bucket"), GITHUB_TOKEN: Redacted.make("ghp_own") },
    })
    expect(Result.isSuccess(result) && result.success).toEqual({
      env: { PATH: "/usr/bin", BUCKET: "block-bucket", GITHUB_TOKEN: "ghp_own" },
      conflicts: [],
    })
  })

  it("sets the names Runbooks sets for every run over every layer, and no layer sets one", async () => {
    const { env } = await Effect.runPromise(
      buildRunEnv({
        base: baseEnvironment({ RUNBOOK_ENV: "/app/env", GENERATED_FILES: "/app" }),
        sources: [
          taskSource(
            blockId("a"),
            new Map([
              ["RUNBOOK_ENV", Redacted.make("/source/env")],
              ["REPO_FILES", Redacted.make("/source/files")],
              ["OK", Redacted.make("1")],
            ]),
          ),
          credentialSource(
            GIT,
            { envNames: ["RUNBOOK_LOG", "TOKEN"] },
            toyHandle([value("RUNBOOK_LOG", "/credential/log"), value("TOKEN", "t")]),
            NO_ROLES,
          ),
        ],
        own: {},
        sensitive: new Set(),
      }),
    )
    expect(revealed(env)).toEqual({ OK: "1", TOKEN: "t" })
    expect(revealed(withReserved(env, { RUNBOOK_ENV: "/run/env" }))).toEqual({
      OK: "1",
      TOKEN: "t",
      RUNBOOK_ENV: "/run/env",
    })
  })

  it("gives the variables of a credential block's roles beside its provider's values, each an empty text where its role names no target, and over the machine's own", async () => {
    const { env } = await Effect.runPromise(
      buildRunEnv({
        base: new Map([["AZURE_TENANT_BILLING", Redacted.make("from the machine")]]),
        sources: [
          credentialSource(
            GIT,
            { envNames: ["GITHUB_TOKEN"] },
            toyHandle([value("GITHUB_TOKEN", "t")]),
            new Map([
              ["AZURE_TENANT_LANDING_ZONE", "tenant-1"],
              ["AZURE_TENANT_BILLING", ""],
            ]),
          ),
        ],
        own: {},
        sensitive: new Set(),
      }),
    )
    expect(revealed(env)).toEqual({
      GITHUB_TOKEN: "t",
      AZURE_TENANT_LANDING_ZONE: "tenant-1",
      AZURE_TENANT_BILLING: "",
    })
  })

  it("names each variable two sources set, and the later source, whose value the run gets", async () => {
    const result = await build({
      base: new Map(),
      sources: [
        taskSource(blockId("a"), new Map([["X", Redacted.make("1")]])),
        gitLogin([value("GITHUB_TOKEN", "t")]),
        taskSource(
          blockId("b"),
          new Map([
            ["X", Redacted.make("2")],
            ["GITHUB_TOKEN", Redacted.make("u")],
          ]),
        ),
      ],
      own: { X: Redacted.make("own") },
    })
    expect(Result.isSuccess(result) && result.success).toEqual({
      env: { X: "own", GITHUB_TOKEN: "u" },
      conflicts: [
        { name: "X", earlier: blockId("a"), later: blockId("b") },
        { name: "GITHUB_TOKEN", earlier: GIT, later: blockId("b") },
      ],
    })
  })
})

describe("the environment's size", () => {
  // Each variable counts NAME=value, its NUL and an 8-byte pointer: macOS's execve takes 1 MiB (kern.argmax).
  const LIMIT = 1024 * 1024 - 64 * 1024

  const wrote = (block: string, count: number, bytes: number) =>
    new Map(
      Array.from({ length: count }, (_, i) => [
        `${block.toUpperCase()}_${i}`,
        Redacted.make("v".repeat(bytes)),
      ]),
    )

  const writes = (block: string, count: number, bytes: number): EnvSource =>
    taskSource(blockId(block), wrote(block, count, bytes))

  const counted = (variables: ReadonlyMap<string, Redacted.Redacted<string>>) =>
    [...variables].reduce(
      (total, [name, held]) => total + name.length + 1 + Redacted.value(held).length + 1 + 8,
      0,
    )

  it("fails a run past what a process can be started with, naming its size, the limit and the sources that gave most", async () => {
    const base = new Map([["PATH", Redacted.make("/usr/bin")]])
    const [small, m1, m2, m3] = [
      wrote("small", 1, 10),
      wrote("m1", 7, 100_000),
      wrote("m2", 7, 120_000),
      wrote("m3", 7, 110_000),
    ]
    const result = await build({
      base,
      sources: [
        taskSource(blockId("small"), small),
        taskSource(blockId("m1"), m1),
        taskSource(blockId("m2"), m2),
        taskSource(blockId("m3"), m3),
      ],
      own: {},
    })
    const failure = Result.isFailure(result) ? result.failure : undefined
    expect(failure?._tag).toBe("TaskFailed")
    const message = failure?.message ?? ""
    expect(message).toContain(
      `${[base, small, m1, m2, m3].reduce((total, each) => total + counted(each), 0)} bytes`,
    )
    expect(message).toContain(`${LIMIT} bytes`)
    expect(message).toMatch(
      new RegExp(
        `m2 \\(${counted(m2)} bytes\\).*m3 \\(${counted(m3)} bytes\\).*m1 \\(${counted(m1)} bytes\\)`,
      ),
    )
    expect(message).not.toContain("small")
  })

  it("takes an environment at the limit, and refuses one a byte past it", async () => {
    const rest = LIMIT - 7 * 131_080 - (2 + 1 + 1 + 8)
    const at = (last: number) =>
      build({
        base: new Map(),
        sources: [
          taskSource(
            blockId("a"),
            new Map(
              Array.from({ length: 8 }, (_, i) => [
                `V${i}`,
                Redacted.make("v".repeat(i < 7 ? 131_068 : last)),
              ]),
            ),
          ),
        ],
        own: {},
      })
    expect(Result.isSuccess(await at(rest))).toBe(true)
    expect(Result.isFailure(await at(rest + 1))).toBe(true)
  })

  it("takes a base variable past the per-variable bound, which the machine itself started with, and counts it in the whole", async () => {
    // macOS has no per-variable bound, so a person's own environment can hold one.
    const base = new Map([["BIG", Redacted.make("x".repeat(200_000))]])
    expect(Result.isSuccess(await build({ base, sources: [], own: {} }))).toBe(true)
    const result = await build({
      base,
      sources: [writes("m1", 7, 120_000)],
      own: {},
    })
    const message = Result.isFailure(result) ? result.failure.message : ""
    expect(message).toContain(`${counted(base) + counted(wrote("m1", 7, 120_000))} bytes`)
    expect(message).toContain(`the base environment (${counted(base)} bytes)`)
    expect(message).not.toContain("BIG")
  })

  it("fails a run with a variable no process can take, naming the variable and where it came from", async () => {
    // Linux's execve refuses a string past 131,072 bytes: NAME=value and its NUL.
    const result = await build({
      base: new Map(),
      sources: [],
      own: { HUGE: Redacted.make("€".repeat(50_000)) },
    })
    const failure = Result.isFailure(result) ? result.failure : undefined
    expect(failure?._tag).toBe("TaskFailed")
    const message = failure?.message ?? ""
    expect(message).toContain("HUGE in env is 150006 bytes")
    expect(message).toContain("131072 bytes")
    expect(message).not.toContain("€")
  })

  it("names a variable that reads a sensitive value past the bound, but not its size", async () => {
    const result = await build({
      base: new Map(),
      sources: [writes("plain", 1, 140_000)],
      own: { SECRET: Redacted.make("s".repeat(140_000)) },
      sensitive: new Set(["SECRET"]),
    })
    const message = Result.isFailure(result) ? result.failure.message : ""
    expect(message).toContain(
      "SECRET in env is over the 131072 bytes a process can take for one variable, as NAME=value with its NUL. It reads a sensitive value, so its size is not told.",
    )
    expect(message).toContain("PLAIN_0 from plain is 140009 bytes")
    expect(message).not.toContain("140008")
    expect(message).not.toContain("140000")
  })

  it("fails a run past what a process can be started with, telling no size that counts a variable that reads a sensitive value", async () => {
    const own = Object.fromEntries(
      Array.from({ length: 8 }, (_, i) => [`V${i}`, Redacted.make("v".repeat(120_000))]),
    )
    const layers = {
      base: new Map([["PATH", Redacted.make("/usr/bin")]]),
      sources: [writes("m1", 1, 100_000)],
      own,
    }
    const ownBytes = counted(new Map(Object.entries(own)))
    const m1Bytes = counted(wrote("m1", 1, 100_000))
    const baseBytes = counted(layers.base)
    const told = await build({ ...layers, sensitive: new Set(["V3"]) })
    const plain = await build(layers)
    const message = Result.isFailure(told) ? told.failure.message : ""
    expect(Result.isFailure(plain) ? plain.failure.message : "").toContain(
      `The run's environment is ${ownBytes + m1Bytes + baseBytes} bytes, over the ${LIMIT} bytes a process can be started with. Most of it came from the block's env (${ownBytes} bytes), m1 (${m1Bytes} bytes) and the base environment (${baseBytes} bytes).`,
    )
    expect(message).toContain(
      `The run's environment is over the ${LIMIT} bytes a process can be started with. Most of it came from the block's env, m1 (${m1Bytes} bytes) and the base environment (${baseBytes} bytes). A variable in it reads a sensitive value, so no size that counts it is told.`,
    )
    expect(message).not.toContain(String(ownBytes + m1Bytes + baseBytes))
    expect(message).not.toContain(String(ownBytes))
  })
})

describe("a block's own env, filled for a run", () => {
  const sources = (
    values: Readonly<Record<string, FieldValue>>,
    given: Readonly<Record<string, Readonly<Record<string, string>>>> = {},
  ): ValueSources => ({
    values: new Map(Object.entries(values).map(([name, item]) => [name, Redacted.make(item)])),
    outputs: new Map(
      Object.entries(given).map(([block, keys]) => [
        blockId(block),
        new Map(Object.entries(keys).map(([key, text]) => [key, Redacted.make(text)])),
      ]),
    ),
  })
  const filled = async (env: Readonly<Record<string, string>>, reads: ValueSources) =>
    Effect.runPromise(Effect.result(ownEnv(env, reads)))

  it("holds each value filled in, redacted, with the arm of each if its condition picks", async () => {
    const result = await filled(
      {
        REGION: "at {{ .inputs.region }}",
        SIZE: '{{ if eq .inputs.tier "big" }}large{{ else if .inputs.tier }}other{{ else }}none{{ end }}',
        TAG: "{{ if .inputs.on }}{{ .outputs.build.tag }}{{ else }}none{{ end }}",
      },
      sources({ region: "eu", tier: "big", on: true }, { build: { tag: "v1" } }),
    )
    if (Result.isFailure(result)) throw new Error(result.failure.message)
    expect(Object.values(result.success).every(Redacted.isRedacted)).toBe(true)
    expect(revealed(result.success)).toEqual({ REGION: "at eu", SIZE: "large", TAG: "v1" })
  })

  it("compares a sensitive value as it is, since a run uses it, and takes else for one that is false or empty", async () => {
    const result = await filled(
      {
        SAME: '{{ if eq .inputs.token "tok-FAKE-1" }}same{{ else }}different{{ end }}',
        MASKED: '{{ if eq .inputs.token "<redacted>" }}masked{{ else }}as-is{{ end }}',
        OFF: "{{ if .inputs.off }}on{{ else }}off{{ end }}",
        BLANK: "{{ if .inputs.blank }}set{{ else }}empty{{ end }}",
      },
      sources({ token: "tok-FAKE-1", off: false, blank: "" }),
    )
    if (Result.isFailure(result)) throw new Error(result.failure.message)
    expect(revealed(result.success)).toEqual({
      SAME: "same",
      MASKED: "as-is",
      OFF: "off",
      BLANK: "empty",
    })
  })

  it("fails the run naming the variable and the value the taken arm reads that has none", async () => {
    const input = await filled({ A: "{{ .inputs.gone }}" }, sources({ v: "x" }))
    expect(Result.isFailure(input) ? input.failure.message : "").toBe(
      "A in env: `{{ .inputs.gone }}` names no field of the forms this block reads (its `inputsId` forms and its own).",
    )
    const output = await filled({ B: "{{ .outputs.s.other }}" }, sources({}, { s: { k: "y" } }))
    expect(Result.isFailure(output) ? output.failure.message : "").toBe(
      "B in env: `{{ .outputs.s.other }}` names an output block s has not given.",
    )
    const arm = await filled(
      { C: "{{ if .inputs.on }}{{ .inputs.gone }}{{ else }}fine{{ end }}" },
      sources({ on: true }),
    )
    expect(Result.isFailure(arm)).toBe(true)
    const other = await filled(
      { C: "{{ if .inputs.on }}{{ .inputs.gone }}{{ else }}fine{{ end }}" },
      sources({ on: false }),
    )
    expect(Result.isSuccess(other) && revealed(other.success)).toEqual({ C: "fine" })
  })

  it("fails the run naming the variable when a condition reads a value no form gives", async () => {
    const result = await filled(
      { D: "{{ if .inputs.gone }}a{{ else }}b{{ end }}" },
      sources({ v: "x" }),
    )
    expect(Result.isFailure(result) ? result.failure.message : "").toContain("D in env:")
  })

  it("fails the run naming the variable and the field a condition reads that is not done, where a read that is not pending still fills", async () => {
    const reads = { ...sources({ Label: "x", other: "y" }), notDone: new Set(["Label"]) }
    const waiting = await filled({ REGION: "{{ if .inputs.Label }}a{{ else }}b{{ end }}" }, reads)
    const message = Result.isFailure(waiting) ? waiting.failure.message : ""
    expect(message).toContain("REGION in env:")
    expect(message).toContain("`.inputs.Label`")
    expect(message).toContain("not done")
    const filling = await filled(
      {
        PLAIN: "{{ .inputs.Label }}",
        OTHER: "{{ if .inputs.other }}y{{ else }}n{{ end }}",
      },
      reads,
    )
    expect(Result.isSuccess(filling) && revealed(filling.success)).toEqual({
      PLAIN: "x",
      OTHER: "y",
    })
  })

  it("fails the run naming the block of an output a condition reads that is not published yet", async () => {
    const result = await filled(
      { TAG: "{{ if .outputs.build.tag }}a{{ else }}b{{ end }}" },
      sources({}),
    )
    const message = Result.isFailure(result) ? result.failure.message : ""
    expect(message).toContain("TAG in env:")
    expect(message).toContain("`.outputs.build.tag`")
    expect(message).toContain("block build")
    const published = await filled(
      { TAG: "{{ if .outputs.build.tag }}a{{ else }}b{{ end }}" },
      sources({}, { build: { tag: "v1" } }),
    )
    expect(Result.isSuccess(published) && revealed(published.success)).toEqual({ TAG: "a" })
  })

  it("gives two problems for a variable that reads one value that waits and one that is missing, and none for a variable that reads neither", async () => {
    const result = await filled(
      {
        BOTH: "{{ if .inputs.Label }}a{{ end }}{{ .inputs.gone }}",
        FINE: "{{ .inputs.other }}",
      },
      { ...sources({ Label: "x", other: "y" }), notDone: new Set(["Label"]) },
    )
    const message = Result.isFailure(result) ? result.failure.message : ""
    expect(message.split("BOTH in env:")).toHaveLength(3)
    expect(message).toContain("`{{ .inputs.gone }}` names no field")
    expect(message).toContain("`.inputs.Label` picks a branch")
    expect(message).not.toContain("FINE")
  })

  it("names each variable that waits, with the field or the block it waits for, and no variable that doesn't", async () => {
    const result = await filled(
      {
        BY_FIELD: "{{ if .inputs.Label }}a{{ else }}b{{ end }}",
        BY_BLOCK: "{{ if .outputs.build.tag }}a{{ else }}b{{ end }}",
        PLAIN: "{{ .inputs.other }}",
      },
      { ...sources({ Label: "x", other: "y" }), notDone: new Set(["Label"]) },
    )
    const message = Result.isFailure(result) ? result.failure.message : ""
    expect(message).toMatch(/BY_FIELD in env: .*`\.inputs\.Label`/)
    expect(message).toMatch(/BY_BLOCK in env: .*`\.outputs\.build\.tag`/)
    expect(message).not.toContain("PLAIN")
  })

  it("fails the run for a value Runbooks can't fill in, saying where it starts, never quoting it, and joins the problems of each variable", async () => {
    const result = await filled(
      { A: "x {{ fake-secret-7f3a | upper }}", B: "{{ if .inputs.v }}y", C: "{{ .inputs.gone }}" },
      sources({ v: "x" }),
    )
    const message = Result.isFailure(result) ? result.failure.message : ""
    expect(message).toContain("A in env: The `{{ }}` at character 3 is a pipe")
    expect(message).toContain("B in env: The `{{ }}` at character 1 is an if with no end")
    expect(message).toContain("C in env: `{{ .inputs.gone }}` names no field")
    expect(message).not.toContain("fake-secret-7f3a")
  })
})

const SIGN_IN = blockId("cloud")
const REGIONS = ["REGION", "DEFAULT_REGION", "HOME_REGION"] as const
const CLOUD = { envNames: ["TOKEN", "PROFILE", ...REGIONS], envGroups: [REGIONS] }

const cloudSource = (
  given: Readonly<Record<string, string>>,
  block = SIGN_IN,
  shape: Parameters<typeof credentialSource>[1] = CLOUD,
): EnvSource =>
  credentialSource(
    block,
    shape,
    toyHandle(Object.entries(given).map(([name, text]) => value(name, text))),
    NO_ROLES,
  )

const held = (values: Readonly<Record<string, string>>) =>
  new Map(Object.entries(values).map(([name, text]) => [name, Redacted.make(text)]))

const task = (block: string, values: Readonly<Record<string, string>>): EnvSource =>
  taskSource(blockId(block), held(values))

const layered = (
  sources: ReadonlyArray<EnvSource>,
  own: Readonly<Record<string, string>> = {},
  base: Readonly<Record<string, string>> = {},
) =>
  Effect.runPromise(
    Effect.map(
      buildRunEnv({
        base: held(base),
        sources,
        own: Object.fromEntries(held(own)),
        sensitive: new Set(),
      }),
      ({ env, conflicts, givenBy }) => ({
        env: revealed(env),
        conflicts,
        givenBy: Object.fromEntries(givenBy),
      }),
    ),
  )

const everyRegion = (text: string) => Object.fromEntries(REGIONS.map((name) => [name, text]))
const SIGNED_IN = { TOKEN: "t", ...everyRegion("signed") }

describe("the names of a sign-in that hold one value", () => {
  for (const name of [REGIONS[0], REGIONS[2]]) {
    it(`all take what the block's env sets ${name} to, which gave them`, async () => {
      const { env, givenBy, conflicts } = await layered([cloudSource(SIGNED_IN)], {
        [name]: "own",
      })
      expect(env).toEqual({ TOKEN: "t", ...everyRegion("own") })
      expect(givenBy).toEqual({ TOKEN: SIGN_IN, ...everyRegion(BLOCK_ENV) })
      expect(conflicts).toEqual([])
    })
  }

  it("all take what a later block in envFrom sets one to, which gave them, with a warning for that one alone", async () => {
    const { env, givenBy, conflicts } = await layered([
      cloudSource(SIGNED_IN),
      task("later", { DEFAULT_REGION: "later" }),
    ])
    expect(env).toEqual({ TOKEN: "t", ...everyRegion("later") })
    expect(givenBy).toEqual({ TOKEN: SIGN_IN, ...everyRegion("later") })
    expect(conflicts).toEqual([
      { name: "DEFAULT_REGION", earlier: SIGN_IN, later: blockId("later") },
    ])
  })

  it("keep the values one layer gives two of them, and the rest take the first one's in the group's order", async () => {
    const { env } = await layered([cloudSource(SIGNED_IN)], {
      HOME_REGION: "third",
      DEFAULT_REGION: "second",
    })
    expect(env).toEqual({
      TOKEN: "t",
      REGION: "second",
      DEFAULT_REGION: "second",
      HOME_REGION: "third",
    })
  })

  it("take what the last layer that sets one of them sets, and warn of no value that had followed", async () => {
    const sources = [
      cloudSource(SIGNED_IN),
      task("first", { REGION: "first" }),
      task("second", { DEFAULT_REGION: "second" }),
    ]
    const { env, conflicts } = await layered(sources)
    expect(env).toEqual({ TOKEN: "t", ...everyRegion("second") })
    expect(conflicts).toEqual([{ name: "REGION", earlier: SIGN_IN, later: blockId("first") }])
    expect((await layered(sources, { HOME_REGION: "own" })).env).toEqual({
      TOKEN: "t",
      ...everyRegion("own"),
    })
  })

  it("are all empty where a layer sets one to the empty text", async () => {
    const { env } = await layered([cloudSource(SIGNED_IN)], { DEFAULT_REGION: "" })
    expect(env).toEqual({ TOKEN: "t", ...everyRegion("") })
  })

  it("are all set by one where the sign-in gave none of them a value", async () => {
    for (const name of REGIONS) {
      const { env } = await layered([cloudSource({ TOKEN: "t" })], { [name]: "own" }, {})
      expect(env).toEqual({ TOKEN: "t", ...everyRegion("own") })
    }
  })

  it("leave out a name the sign-in left out while it gave another, though that name leads the others", async () => {
    const some = { REGION: "signed", DEFAULT_REGION: "signed" }
    expect((await layered([cloudSource(some)], { REGION: "own" })).env).toEqual({
      REGION: "own",
      DEFAULT_REGION: "own",
    })
    expect((await layered([cloudSource(some)], { HOME_REGION: "own" })).env).toEqual(
      everyRegion("own"),
    )
  })

  it("go by the later of two sign-ins that have the group, for which of them were given", async () => {
    const { env } = await layered(
      [cloudSource(SIGNED_IN, blockId("one")), cloudSource({ REGION: "two" })],
      { REGION: "own" },
    )
    expect(env).toEqual({ REGION: "own" })
  })

  it("leave out again a name a later sign-in leaves out, though a block between the two had set it", async () => {
    const { env } = await layered(
      [
        cloudSource(SIGNED_IN, blockId("one")),
        task("setup", { HOME_REGION: "setup" }),
        cloudSource({ REGION: "two" }),
      ],
      { REGION: "own" },
    )
    expect(env).toEqual({ REGION: "own" })
  })

  it("are decided by a sign-in named after another block, whatever that block set", async () => {
    const { env } = await layered([task("setup", { REGION: "setup" }), cloudSource(SIGNED_IN)])
    expect(env).toEqual(SIGNED_IN)
    const some = await layered([
      cloudSource(SIGNED_IN, blockId("one")),
      task("setup", { REGION: "setup" }),
      cloudSource({ REGION: "two" }),
    ])
    expect(some.env).toEqual({ REGION: "two" })
  })

  it("are not tied to each other for a run that names no sign-in", async () => {
    const { env } = await layered(
      [task("setup", { REGION: "setup" })],
      { HOME_REGION: "own" },
      { DEFAULT_REGION: "person" },
    )
    expect(env).toEqual({ REGION: "setup", HOME_REGION: "own", DEFAULT_REGION: "person" })
  })
})

describe("a name a sign-in leaves out of a run", () => {
  const removed = (name: string, earlier: string) => ({
    name,
    earlier: blockId(earlier),
    later: SIGN_IN,
    removed: true as const,
  })

  it("is warned of, once, where an earlier block in envFrom set it", async () => {
    const { env, conflicts, givenBy } = await layered([
      task("target", { PROFILE: "target", OTHER: "kept" }),
      cloudSource({ TOKEN: "t" }),
    ])
    expect(env).toEqual({ TOKEN: "t", OTHER: "kept" })
    expect(givenBy).toEqual({ TOKEN: SIGN_IN, OTHER: blockId("target") })
    expect(conflicts).toEqual([removed("PROFILE", "target")])
  })

  it("is not warned of where the person's own environment, a sign-in or a follower gave it", async () => {
    const own = await layered([cloudSource({ TOKEN: "t" })], {}, { PROFILE: "person" })
    expect(own.conflicts).toEqual([])
    const signIns = await layered([
      cloudSource({ PROFILE: "one" }, blockId("one")),
      cloudSource({ TOKEN: "t" }),
    ])
    expect(signIns.conflicts).toEqual([])
    const follower = await layered([
      cloudSource({}, blockId("one")),
      task("setup", { REGION: "setup" }),
      cloudSource({ TOKEN: "t" }),
    ])
    expect(follower.conflicts).toEqual([removed("REGION", "setup")])
  })
})

describe("the size of a value that follows", () => {
  const HUGE = "v".repeat(140_000)
  const over = (
    sources: ReadonlyArray<EnvSource>,
    own: Readonly<Record<string, string>>,
    sensitive: ReadonlyArray<string>,
  ) =>
    Effect.runPromise(
      Effect.flip(
        buildRunEnv({
          base: new Map(),
          sources,
          own: Object.fromEntries(held(own)),
          sensitive: new Set(sensitive),
        }),
      ),
    ).then(({ message }) => message)

  it("is not told where the name it follows reads a sensitive value, and the error names the block's env for both", async () => {
    const message = await over([cloudSource(SIGNED_IN)], { DEFAULT_REGION: HUGE }, [
      "DEFAULT_REGION",
    ])
    for (const name of REGIONS)
      expect(message).toContain(
        `${name} in env is over the 131072 bytes a process can take for one variable, as NAME=value with its NUL. It reads a sensitive value, so its size is not told.`,
      )
    expect(message).not.toMatch(/1400\d\d/)
  })

  it("names the block that set the value it follows", async () => {
    const message = await over([cloudSource(SIGNED_IN), task("later", { REGION: HUGE })], {}, [])
    expect(message).toContain("DEFAULT_REGION from later is 140016 bytes")
  })
})

describe("a run that sets no name of a sign-in's groups after it", () => {
  const OTHER = { envNames: ["ZONE", "DEFAULT_ZONE", "KEY"], envGroups: [["ZONE", "DEFAULT_ZONE"]] }
  const SHAPES = [CLOUD, OTHER]
  const GROUPED = [...REGIONS, "ZONE", "DEFAULT_ZONE"]
  const NAMES = [...CLOUD.envNames, ...OTHER.envNames, "PLAIN", "MORE"]

  const some = (names: ReadonlyArray<string>, text: string) =>
    Arbitrary.map(
      Arbitrary.array(anyOf(oneOf([undefined]), oneOf([undefined]), oneOf([0, 1, 2])), {
        minLength: names.length,
        maxLength: names.length,
      }),
      (drawn) =>
        Object.fromEntries(
          names.flatMap((name, at) => (drawn[at] === undefined ? [] : [[name, text + drawn[at]]])),
        ),
    )
  const ungrouped = (given: Readonly<Record<string, string>>) =>
    Object.fromEntries(Object.entries(given).filter(([name]) => !GROUPED.includes(name)))

  type Layer =
    | {
        readonly signIn: string
        readonly shape: (typeof SHAPES)[number]
        readonly given: Record<string, string>
      }
    | { readonly task: string; readonly given: Record<string, string> }
  const signIn = (shape: (typeof SHAPES)[number]): Arbitrary.Arbitrary<Layer> =>
    Arbitrary.all({
      signIn: oneOf(["in0", "in1", "in2"]),
      shape: oneOf([shape]),
      given: some(shape.envNames, "signed"),
    })
  const layer = anyOf<Layer>(
    Arbitrary.all({ task: oneOf(["task0", "task1", "task2"]), given: some(NAMES, "task") }),
    anyOf(...SHAPES.map(signIn)),
  )
  const inputs = Arbitrary.map(
    Arbitrary.all({
      layers: Arbitrary.array(layer, { minLength: 1, maxLength: 5 }),
      own: some(NAMES, "own"),
      base: some(["PLAIN", "MORE", "OUTSIDE"], "base"),
    }),
    ({ layers, own, base }) => {
      const first = layers.findIndex((each) => "signIn" in each)
      return {
        layers: layers.map((each, at) =>
          "task" in each && first !== -1 && at > first
            ? { ...each, given: ungrouped(each.given) }
            : each,
        ),
        own: first === -1 ? own : ungrouped(own),
        base,
      }
    },
  )

  it("gets the environment, warnings and sources it got with no groups, whatever the layers", () =>
    holds(
      inputs,
      { runs: 2_000, size: 20, least: { "leaves a name out": 1_000 } },
      async ({ layers, own, base }) => {
        const [grouped, plain] = await Promise.all(
          [true, false].map((groups) =>
            layered(
              layers.map((each) =>
                "task" in each
                  ? task(each.task, each.given)
                  : cloudSource(each.given, blockId(each.signIn), {
                      ...each.shape,
                      ...(groups ? {} : { envGroups: [] }),
                    }),
              ),
              own,
              base,
            ),
          ),
        )
        expect(grouped).toEqual(plain!)
        const leavesOut = (each: Layer) =>
          "signIn" in each && each.shape.envNames.some((name) => each.given[name] === undefined)
        return layers.some(leavesOut) ? "leaves a name out" : undefined
      },
    ))
})
