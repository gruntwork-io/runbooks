import { describe, expect, it } from "bun:test"
import { DateTime, Effect, Exit, Fiber, Layer, Option, Redacted, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { BlockId, defineTask } from "@runbooks/blocks-core/contract"
import { FileSystem } from "../services/FileSystem.ts"
import { heldRenders } from "../test-utils/heldRenders.ts"
import { form, type Ran, recording, stepBlock } from "../test-utils/probeBlocks.ts"
import {
  type ScriptedProvider,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import { Caller, LIMITS, type RunResult, SubmitName } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)
const nameOf = (n: number) =>
  SubmitName.make(`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`)

const seededBy = (seed: number) => {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

const settle = Effect.gen(function* () {
  for (let round = 0; round < 3; round++) {
    for (let turn = 0; turn < 40; turn++) yield* Effect.yieldNow
    yield* TestClock.adjust(5)
  }
  for (let turn = 0; turn < 40; turn++) yield* Effect.yieldNow
})

const cloud = (): ScriptedProvider => ({
  info: {
    methods: [{ name: "sso", label: "SSO", fields: [] }],
    levels: [],
    sources: [],
    requirements: [],
    names: ["CLOUD_TOKEN"],
  },
  detect: () =>
    Effect.succeed(
      Option.some({
        identity: { principal: "me", kind: "user", method: "sso", targets: {} },
        source: "env",
      }),
    ),
  env: Effect.succeed({
    values: [
      {
        name: "CLOUD_TOKEN",
        value: Redacted.make("tok"),
        sensitive: false,
        to: ["env"],
        file: false,
      },
    ],
    expiresAt: Option.some(DateTime.makeUnsafe(1e12)),
  }),
  signOut: Effect.void,
})

type FormId = "src" | "mid"
const FORMS: ReadonlyArray<FormId> = ["src", "mid"]
const NAMES = ["web", "api", "ops"] as const

interface Shown {
  readonly name: string
  readonly spare: string
  readonly full: string | undefined
  readonly req: string
  readonly up: string
}

const envOf = (shown: Shown, approving: boolean): Readonly<Record<string, string>> => ({
  V_NAME: shown.name,
  V_FULL: shown.full ?? shown.name,
  V_UP: shown.up,
  ...(approving
    ? {}
    : {
        V_SLOW: `${shown.name}-${shown.spare}`.toUpperCase(),
        V_LOUD: (shown.full ?? shown.name).toUpperCase(),
      }),
  CLOUD_TOKEN: "tok",
})

interface Pressed {
  readonly form: FormId
  readonly n: number
  readonly behind: ReadonlyArray<Pressed>
  readonly fiber: Fiber.Fiber<RunResult, unknown>
  readonly invalid: boolean
  readonly shown: Shown
  excused: boolean
  withdrawn: boolean
}

const ordered = (seed: number, submitters: "person" | "both") => {
  const random = seededBy(seed)
  const pick = <T>(from: ReadonlyArray<T>): T => from[Math.floor(random() * from.length)]!
  const approving = seed % 4 === 3
  const guarded = seed % 2 === 1
  const wrong: string[] = []
  const tally = { ran: 0, refused: 0, behind: 0 }
  const ran: Ran[] = []
  const renders = heldRenders()
  let up = "g0"
  let words = 0

  const give = defineTask({
    name: "Give",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({}),
    children: { kind: "none" },
    references: {},
    effects: ["process"],
    outputs: () => ({ v: { sensitive: false } }),
    run: () =>
      Stream.suspend(() => Stream.make({ _tag: "Output" as const, key: "v" as const, value: up })),
    instruction: () => [],
  })

  const env = [
    `V_NAME: "{{ ${approving ? ".outputs.src" : ".inputs"}.Name }}"`,
    `V_FULL: "{{ ${approving ? ".outputs.mid" : ".inputs"}.Full }}"`,
    'V_UP: "{{ .outputs.up.v }}"',
    ...(approving ? [] : ['V_SLOW: "{{ .inputs.Slow }}"', 'V_LOUD: "{{ .inputs.Loud }}"']),
  ].join(", ")
  const gen = `<Step id="gen" ${approving ? "" : 'inputsId={["src", "mid"]}'} envFrom={["cloud"]} env={{ ${env} }} />`
  const page = () =>
    [
      `Words ${words}.`,
      '<Give id="up" />',
      '<CloudLogin id="cloud" />',
      form("src", [
        ["Name", "web"],
        ["Spare", "s0"],
        ["Slow", "{{ .Name | upper }}-{{ .Spare | upper }}"],
        ["Req", "r", ["required: true"]],
      ]),
      form("mid", [
        ["Full", "{{ .outputs.src.Name }}"],
        ["Loud", "{{ .Full | upper }}"],
      ]),
      form("note", [["Text", "t0"]]),
      guarded
        ? `<When id="cond" of="src" key="Name" is={${JSON.stringify(NAMES)}}>\n\n${gen}\n\n</When>`
        : gen,
    ].join("\n\n")

  return Effect.gen(function* () {
    const engine = yield* Engine
    const reloads = yield* RunbookReloads
    const files = yield* FileSystem
    const opened = yield* engine.openSession({ path: RUNBOOK })
    if (opened._tag !== "Opened") throw new Error(JSON.stringify(opened))
    const { session, trust } = opened.session
    yield* engine.trustSession({ session, hash: trust.hash })
    yield* settle
    const at = (block: string) => ({ session, block: blockId(block) })
    // A person's entry behind their own unanswered request enters late, so it is an agent's here.
    const mine = new Map<string, Fiber.Fiber<unknown, unknown>>()
    const unanswered = (block: string) => {
      const last = mine.get(block)
      return last !== undefined && last.pollUnsafe() === undefined
    }
    const send = <A, E, R>(block: string, request: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        mine.set(block, yield* Effect.forkChild(Effect.exit(request)))
        yield* settle
      })
    const onCloud = (tag: "SignOut" | "CheckAgain" | "Confirm") =>
      send("cloud", engine.actOnCredential({ ...at("cloud"), action: { _tag: tag } }))
    const signIn = Effect.andThen(onCloud("CheckAgain"), onCloud("Confirm"))
    const asAgent = <A, E, R>(request: Effect.Effect<A, E, R>) =>
      Effect.provideService(request, Caller, { origin: "agent" })
    // Not awaited here: it can wait behind a sign-out that waits for a held entry.
    const alone: Array<Fiber.Fiber<unknown, unknown>> = []
    const submitAlone = (block: string) =>
      Effect.gen(function* () {
        alone.push(yield* Effect.forkChild(Effect.exit(engine.runBlock(at(block)))))
        yield* settle
      })
    yield* signIn
    yield* submitAlone("up")

    let shown: Shown = { name: "web", spare: "s0", full: undefined, req: "r", up }
    const submitted: Record<FormId, boolean> = { src: false, mid: false }
    let named = 0

    for (let round = 0; round < 4; round++) {
      const done: string[] = []
      const open: Pressed[] = []
      const all: Pressed[] = []
      let run: { shown: Shown; follows: ReadonlyArray<Pressed>; excused: boolean } | undefined

      const moved = (next: Partial<Shown>) => {
        const before = shown
        shown = { ...shown, ...next }
        if (JSON.stringify(envOf(before, false)) === JSON.stringify(envOf(shown, false))) return
        for (const each of all) each.excused = true
        if (run !== undefined) run.excused = true
      }
      const excuseAll = () => {
        for (const each of all) each.excused = true
        if (run !== undefined) run.excused = true
      }
      const set = (block: string, values: Readonly<Record<string, string>>, by = "person") => {
        const request = engine.setValues({ ...at(block), values })
        return Effect.suspend(() =>
          by === "agent" || unanswered(block) || unanswered("cloud")
            ? Effect.andThen(Effect.forkChild(Effect.exit(asAgent(request))), settle)
            : send(block, request),
        )
      }
      const someone = () => (random() < 0.4 ? "agent" : "person")
      const held = Effect.suspend(() =>
        random() < 0.7 ? renders.hold(pick([shown.name, shown.spare])) : Effect.void,
      )
      const entries: Record<string, () => Effect.Effect<unknown, unknown, Caller>> = {
        name: () => {
          moved({ name: pick(NAMES) })
          return Effect.andThen(held, set("src", { Name: shown.name }, someone()))
        },
        spare: () => {
          moved({ spare: pick(["s0", "s1", "s2"]) })
          return Effect.andThen(held, set("src", { Spare: shown.spare }, someone()))
        },
        full: () => {
          moved({ full: pick(["f1", "f2"]) })
          return Effect.andThen(
            random() < 0.5 ? renders.hold(shown.full!) : Effect.void,
            set("mid", { Full: shown.full! }, someone()),
          )
        },
        note: () => set("note", { Text: `t${random()}` }, someone()),
        give: () => {
          up = pick(["g0", "g1"])
          moved({ up })
          return submitAlone("up")
        },
        again: () => submitAlone("up"),
      }
      const meanwhile: typeof entries = {
        ...entries,
        reset: () => {
          const block = pick(FORMS)
          for (const each of all) if (each.form === block) each.withdrawn = true
          excuseAll()
          submitted[block] = false
          return Effect.andThen(Effect.exit(engine.resetBlock(at(block))), settle)
        },
        stop: () => {
          if (run !== undefined) run.excused = true
          return Effect.andThen(Effect.exit(engine.cancelBlock(at("gen"))), settle)
        },
        giveUp: () => {
          const waits = open.filter(({ fiber }) => fiber.pollUnsafe() === undefined)
          if (waits.length === 0) return Effect.void
          const each = pick(waits)
          each.withdrawn = true
          excuseAll()
          return Effect.andThen(Fiber.interrupt(each.fiber), settle)
        },
        reload: () => {
          words += 1
          excuseAll()
          return files
            .writeFile(RUNBOOK, page())
            .pipe(
              Effect.andThen(reloads.reload(session, "read", "watcher")),
              Effect.andThen(settle),
            )
        },
        signOut: () => {
          excuseAll()
          return onCloud("SignOut")
        },
        release: () => Effect.andThen(renders.release(pick([...NAMES, "s1", "s2"])), settle),
        time: () => TestClock.adjust(200),
        ...(submitters === "both"
          ? {
              agentSubmits: () =>
                Effect.andThen(
                  Effect.forkChild(Effect.exit(asAgent(engine.runBlock(at(pick(FORMS)))))),
                  settle,
                ),
            }
          : {}),
      }
      const act = (from: typeof entries) =>
        Effect.suspend(() => {
          const what = pick(Object.keys(from))
          done.push(what)
          return from[what]!()
        })
      const free = Effect.gen(function* () {
        for (const text of [...NAMES, "s0", "s1", "s2", "f1", "f2"]) yield* renders.release(text)
        for (let turn = 0; turn < 5; turn++) yield* settle
      })
      const openNow = (block: FormId | undefined) => {
        const last = new Map<FormId, Pressed>()
        for (const each of open)
          if (each.form !== block && each.fiber.pollUnsafe() === undefined)
            last.set(each.form, each)
        return Array.from(last.values())
      }
      const follows = (these: ReadonlyArray<Pressed>) =>
        these.length === 0
          ? {}
          : { follows: these.map((each) => ({ form: blockId(each.form), submit: nameOf(each.n) })) }
      const submit = (block: FormId) =>
        Effect.gen(function* () {
          done.push(`submit ${block}`)
          const behind = openNow(block)
          const n = (named += 1)
          const pressed = {
            form: block,
            n,
            behind,
            invalid: block === "src" && shown.req === "",
            shown,
            excused: false,
            withdrawn: false,
            fiber: yield* Effect.forkChild(
              engine.runBlock({ ...at(block), submit: nameOf(n), ...follows(behind) }),
            ),
          }
          open.push(pressed)
          all.push(pressed)
          yield* settle
        })
      const wentThrough = (each: Pressed): boolean => {
        const exit = each.fiber.pollUnsafe()
        return exit !== undefined && Exit.isSuccess(exit) && exit.value._tag === "Submitted"
      }

      if (round > 0 || seed % 3 > 0 || approving) for (const block of FORMS) yield* submit(block)
      yield* free
      for (const block of FORMS)
        if (all.some((each) => each.form === block)) submitted[block] = true
      all.length = 0
      open.length = 0
      done.length = 0
      let approval: Parameters<typeof engine.resolveApproval>[0]["approval"] | undefined
      if (approving) {
        done.push("spare")
        yield* entries["spare"]!()
        for (const block of FORMS) yield* Effect.forkChild(asAgent(engine.confirmValues(at(block))))
        yield* settle
        const asking = yield* Effect.forkChild(asAgent(engine.runBlock(at("gen"))))
        yield* settle
        const exit = asking.pollUnsafe()
        const asked = exit !== undefined && Exit.isSuccess(exit) ? exit.value : undefined
        if (asked?._tag !== "AwaitingApproval") {
          wrong.push(`seed ${seed}: no approval: ${JSON.stringify(exit)?.slice(0, 300)}`)
          break
        }
        approval = asked.approval
      } else {
        for (let count = 0; count < 1 + random() * 3; count++) yield* act(entries)
        if (random() < 0.12) {
          done.push("bad")
          shown = { ...shown, req: "" }
          yield* set("src", { Req: "" })
        }
      }
      for (const block of random() < 0.5 ? FORMS : [...FORMS].reverse())
        if (random() < 0.75) yield* submit(block)
      if (random() < 0.25 && !approving) yield* act(entries)
      if (random() < 0.15) yield* submit(pick(FORMS))
      if (submitters === "both" && random() < 0.5) {
        done.push("agentSubmits")
        yield* meanwhile["agentSubmits"]!()
      }

      const changed = {
        src: shown.name !== "web" || shown.spare !== "s0" || shown.req === "",
        mid: shown.full !== undefined,
      }
      const upTo = ran.length
      const late = random() < 0.4
      const lastOf = new Map(all.map((each) => [each.form, each]))
      const following = late ? Array.from(lastOf.values()) : openNow(undefined)
      const unsubmitted = FORMS.filter(
        (block) =>
          !submitted[block] &&
          (changed[block] || (block === "src" && shown.full === undefined)) &&
          !following.some((each) => each.form === block) &&
          !all.some((each) => each.form === block && wentThrough(each)),
      )
      run = { shown, follows: following, excused: false }
      done.push(approving ? "approve" : "run")
      const pressedRun = yield* Effect.forkChild(
        approval === undefined
          ? engine.runBlock({ ...at("gen"), ...follows(following) })
          : engine.resolveApproval({ session, approval, approve: true, ...follows(following) }),
      )
      yield* settle
      const waited = pressedRun.pollUnsafe() === undefined
      if (waited) for (let count = 0; count < random() * 4; count++) yield* act(meanwhile)
      yield* free

      const tell = (what: string) =>
        wrong.push(`seed ${seed} round ${round} [${done.join(" ")}] ${what}`)
      const hanging = [pressedRun, ...alone.splice(0), ...all.map(({ fiber }) => fiber)].filter(
        (fiber) => fiber.pollUnsafe() === undefined,
      )
      if (hanging.length > 0) {
        tell("a request is never answered")
        yield* TestClock.adjust(10 * LIMITS.maxRenderWaitMillis)
        yield* settle
      }
      const exit = yield* Fiber.await(pressedRun)
      yield* settle
      const said = Exit.isFailure(exit)
        ? JSON.stringify(exit.cause)
        : JSON.stringify(exit.value ?? "approved")
      const got = ran.slice(upTo)
      const overtaken = (each: Pressed): boolean =>
        all.some((later) => later.form === each.form && later.n > each.n && wentThrough(later))
      const lost = run.follows.filter(
        (each) => (!wentThrough(each) && !overtaken(each)) || each.withdrawn,
      )
      const expected = envOf(run.shown, approving)
      if (waited) tally[got.length > 0 ? "ran" : "refused"] += 1
      if (run.follows.length > 0) tally.behind += 1
      const sorted = (values: Readonly<Record<string, string>>) =>
        JSON.stringify(Object.entries(values).sort(([a], [b]) => (a < b ? -1 : 1)))
      if (got.length > 1) tell("ran twice")
      if (got[0] !== undefined && sorted(got[0].env) !== sorted(expected))
        tell(`ran with ${sorted(got[0].env)}, not ${sorted(expected)}`)
      if (got.length > 0 && lost.some((each) => !wentThrough(each) && !overtaken(each)))
        tell("ran behind a Submit that didn't go through")
      if (got.length > 0 && unsubmitted.length > 0) tell("ran with a form nobody submitted")
      if (
        got.length === 0 &&
        !run.excused &&
        lost.length === 0 &&
        unsubmitted.length === 0 &&
        run.shown.req !== ""
      )
        tell(`refused without a cause: ${said.slice(0, 300)}`)
      if (got.length === 0 && !said.includes("Refused") && Exit.isSuccess(exit))
        tell(`didn't run and doesn't say so: ${said}`)
      for (const each of all) {
        const cause =
          each.excused ||
          each.withdrawn ||
          each.invalid ||
          each.behind.some((ahead) => !wentThrough(ahead) || ahead.withdrawn)
        if (!wentThrough(each) && !cause)
          tell(
            `the Submit of ${each.form} is refused without a cause: ${JSON.stringify(each.fiber.pollUnsafe()).slice(0, 300)}`,
          )
        if (wentThrough(each) && each.invalid) tell(`an invalid ${each.form} is submitted`)
        if (wentThrough(each) && !each.withdrawn) submitted[each.form] = true
      }
      run = undefined
      yield* signIn
      shown = { ...shown, req: "r" }
      yield* set("src", { Req: "r" })
    }
    yield* engine.closeSession({ session })
    return { wrong, tally }
  }).pipe(
    Effect.provide(
      Engine.layer({
        registry: {
          ...TOY_REGISTRY,
          Step: stepBlock(recording((each) => void ran.push(each))),
          Give: give,
        },
        appVersion: "0.31.0",
        workingFolders: "/work",
        stateFolders: "/state",
        processEnvironment: {},
      }),
    ),
    Effect.provide(testCredentialProviders({ cloud }, [])),
    Effect.provide(testSettingsStore({ agentAccess: true, confirmAgentRuns: approving })),
    Effect.provide(testSessionStore({})),
    Effect.provide(makeTestGitClient()),
    Effect.provide(renders.layer),
    Effect.provide(
      Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: page() }, ["/rb", "/work"])),
    ),
    Effect.provideService(Caller, { origin: "person" }),
    Effect.provide(TestClock.layer()),
  )
}

const ORDERS = 60

describe("Submits and what is pressed behind them, in random order", () => {
  for (const submitters of ["person", "both"] as const)
    it(
      `start a run with the values shown at its press, or refuse it with a cause, and answer every request${submitters === "both" ? ", also while an agent submits" : ""}`,
      async () => {
        const wrong: string[] = []
        const total = { ran: 0, refused: 0, behind: 0 }
        for (let seed = 0; seed < ORDERS; seed++) {
          const order = await Effect.runPromise(ordered(seed, submitters))
          wrong.push(...order.wrong.slice(0, 1))
          total.ran += order.tally.ran
          total.refused += order.tally.refused
          total.behind += order.tally.behind
        }
        expect(wrong.slice(0, 5).join("\n")).toEqual("")
        expect(total.ran).toBeGreaterThan(ORDERS / 5)
        expect(total.refused).toBeGreaterThan(ORDERS / 5)
        expect(total.behind).toBeGreaterThan(ORDERS)
      },
      ORDERS * 5_000,
    )
})
