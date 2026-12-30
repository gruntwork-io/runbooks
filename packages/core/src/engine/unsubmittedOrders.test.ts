import { expect, it } from "bun:test"
import { Effect, Fiber, Layer, Redacted, Schema, Stream } from "effect"
import { BlockId, defineTask } from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import { FileSystem } from "../services/FileSystem.ts"
import { heldRenders } from "../test-utils/heldRenders.ts"
import { settle } from "../test-utils/settle.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestGitClient } from "../test-utils/TestLayer.ts"
import { memorySessionDatabase } from "../test-utils/TestSessionDatabase.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import { Caller, waitingLineOf } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const ORDERS = 20
const STEPS = 25
const blockId = Schema.decodeSync(BlockId)

type Values = Readonly<Record<string, FieldValue>>

const textOf = (value: unknown): string =>
  typeof value === "string" ? value : JSON.stringify(value)

const shown = (value: FieldValue | undefined): string =>
  Array.isArray(value)
    ? value.map(textOf).join()
    : typeof value === "object"
      ? Object.entries(value)
          .map(([key, each]) => `${key}:${textOf(each)}`)
          .sort()
          .join()
      : textOf(value)

const shownAll = (values: Iterable<readonly [string, FieldValue]>): string =>
  Array.from(values, ([name, value]) => `${name}=${shown(value)}`)
    .sort()
    .join(" ")

const ran: string[] = []

const step = defineTask({
  ...TOY_REGISTRY.Run,
  name: "Step",
  run: (_p, { values }) =>
    Stream.fromEffectDrain(
      Effect.sync(() =>
        ran.push(shownAll(Array.from(values, ([name, value]) => [name, Redacted.value(value)]))),
      ),
    ),
})

interface Held {
  readonly starts: Values
  readonly now: Values
  readonly submitted: boolean
}

const LINKED = "{{ .inputs.Account }}-logs"
const FORMS = ["account", "bucket", "ports", "zone", "pick", "slow"] as const
type FormName = (typeof FORMS)[number]
type Forms = Readonly<Record<FormName, Held>>

const CHOICES: Readonly<
  Record<Exclude<FormName, "slow">, Readonly<Record<string, ReadonlyArray<FieldValue>>>>
> = {
  account: { Account: ["dev", "prod"], Note: ["", "hi"] },
  bucket: { Bucket: [LINKED, "own"] },
  ports: {
    Ports: [[80], [80, 443], [80, "443"], ["80", "443"]],
    Limits: [{ min: 1 }, { min: "1" }, { min: "2" }],
  },
  zone: { Zone: ["a", "b"] },
  pick: { Shows: ["yes", "no"] },
}

const typeOf = (value: FieldValue) =>
  Array.isArray(value) ? "list" : typeof value === "object" ? "map" : "string"

const formOf = (
  id: FormName,
  { starts }: Held,
  { tag = "Form", attributes = "" }: { readonly tag?: string; readonly attributes?: string } = {},
): string =>
  [
    `<${tag} id="${id}"${attributes}>`,
    "```yaml",
    JSON.stringify(
      Object.entries(starts).map(([name, value]) => ({
        name,
        type: typeOf(value),
        default: value,
      })),
    ),
    "```",
    `</${tag}>`,
  ].join("\n")

const runbookOf = (forms: Forms): string =>
  [
    formOf("account", forms.account),
    formOf("bucket", forms.bucket, { attributes: ' inputsId="account"' }),
    formOf("ports", forms.ports),
    formOf("slow", forms.slow),
    formOf("pick", forms.pick, {
      tag: "Publisher",
      attributes: ' outputs={{ shows: "Shows" }}',
    }),
    `<When of="pick" key="shows" is={["yes"]}>\n\n${formOf("zone", forms.zone)}\n\n</When>`,
    '<Step id="direct" inputsId="account" />',
    '<Step id="through" inputsId="bucket" />',
    '<Step id="lists" inputsId="ports" />',
    '<Step id="beside" inputsId="zone" />',
    '<Step id="late" inputsId={["account", "slow"]} />',
  ].join("\n\n")

const same = (a: Values, b: Values) => shownAll(Object.entries(a)) === shownAll(Object.entries(b))
const waits = ({ submitted, now, starts }: Held) => !submitted && !same(now, starts)
const given = ({ submitted, now, starts }: Held) => (submitted ? now : starts)

const expectedOf = ({ account, bucket, ports, zone, pick, slow }: Forms) => {
  const read = given(bucket)["Bucket"]!
  const { Account } = given(account)
  const Name = slow.now["Name"]!
  const ownOf = (id: FormName, form: Held) => ({
    waitsFor: waits(form) ? [id] : [],
    values: shownAll(Object.entries(given(form))),
  })
  return {
    direct: ownOf("account", account),
    through: {
      waitsFor: [
        ...(waits(bucket) ? ["bucket"] : []),
        ...(read === LINKED && waits(account) ? ["account"] : []),
      ],
      values: `Bucket=${read === LINKED ? `${shown(Account)}-logs` : shown(read)}`,
    },
    lists: ownOf("ports", ports),
    beside: {
      ...ownOf("zone", zone),
      ...(pick.now["Shows"] === "yes" ? {} : { waitsFor: [] }),
    },
    late: {
      waitsFor: waits(account) ? ["account"] : [],
      values: shownAll(
        Object.entries({ ...given(account), Name, Slow: shown(Name).toUpperCase() }),
      ),
    },
  }
}

/** The same numbers for the same seed, so a failure can be run again. */
const numbersFrom = (seed: number) => {
  let state = seed
  return (below: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 2 ** 32) * below)
  }
}

interface Orders {
  readonly forms: ReadonlyArray<Exclude<FormName, "slow">>
  readonly steps: ReadonlyArray<keyof ReturnType<typeof expectedOf>>
  readonly typesOn?: true
}

const startsWith = (starts: Values, submitted = false): Held => ({ starts, now: starts, submitted })

const inOrder = async (orders: Orders, seed: number): Promise<void> => {
  const next = numbersFrom(seed)
  const pick = <A>(from: ReadonlyArray<A>): A => from[next(from.length)]!
  const database = memorySessionDatabase()
  const renders = heldRenders()
  const forms: Record<FormName, Held> = {
    account: startsWith({ Account: "dev", Note: "" }),
    bucket: startsWith({ Bucket: LINKED }),
    ports: startsWith({ Ports: [80, 443], Limits: { min: 1 } }),
    zone: startsWith({ Zone: "a" }),
    pick: startsWith({ Shows: "yes" }, true),
    slow: startsWith({ Name: "n", Slow: "{{ .Name | upper }}" }, true),
  }
  const done: string[] = []
  let left = STEPS
  let isNew = true

  const inSession = Effect.gen(function* () {
    const engine = yield* Engine
    const reloads = yield* RunbookReloads
    const files = yield* FileSystem
    const found = yield* engine.openSession({ path: RUNBOOK })
    if (found._tag !== "Opened") throw new Error(found.errors.map((e) => e.message).join("\n"))
    const { session, trust } = found.session
    yield* engine.trustSession({ session, hash: trust.hash })
    yield* settle
    const target = (block: string) => ({ session, block: blockId(block) })
    if (isNew) for (const form of ["pick", "slow"]) yield* engine.runBlock(target(form))
    isNew = false
    yield* settle

    const check = Effect.gen(function* () {
      const expected = expectedOf(forms)
      for (const block of orders.steps) {
        const { waitsFor } = expected[block]
        const view = yield* engine.getBlock(target(block))
        const line = waitingLineOf(view).map(
          (each) => `${each._tag} ${"block" in each ? each.block : ""}`,
        )
        expect({ seed, done, block, line, canRun: view.actions.includes("run") }).toEqual({
          seed,
          done,
          block,
          line: waitsFor.map((form) => `Unsubmitted ${form}`),
          canRun: waitsFor.length === 0,
        })
      }
    })

    const enter = (form: Exclude<FormName, "slow">) => {
      const name = pick(Object.keys(CHOICES[form]))
      const value = pick(CHOICES[form][name]!)
      const origin = pick(["person", "agent"] as const)
      done.push(`${origin} sets ${form}.${name}=${JSON.stringify(value)}`)
      forms[form] = { ...forms[form], now: { ...forms[form].now, [name]: value } }
      return engine
        .setValues({ ...target(form), values: { [name]: value } })
        .pipe(Effect.provideService(Caller, { origin }))
    }

    yield* check
    while (left-- > 0) {
      const form = pick(orders.forms)
      const held = forms[form]
      const act = next(orders.typesOn === true ? 15 : 12)
      if (act < 5) yield* enter(form)
      else if (act < 6) {
        done.push(`submit ${form}`)
        yield* engine.runBlock(target(form))
        forms[form] = { ...held, submitted: true }
      } else if (act < 7) {
        if (form === "pick") continue
        done.push(`undo submit ${form}`)
        yield* engine.resetBlock(target(form))
      } else if (act < 10) {
        const block = pick(orders.steps)
        const { waitsFor, values } = expectedOf(forms)[block]
        done.push(`run ${block}`)
        ran.length = 0
        const result = yield* engine.runBlock(target(block))
        yield* settle
        expect({ seed, done, result: result._tag, ran }).toEqual({
          seed,
          done,
          result: waitsFor.length === 0 ? "Started" : "Refused",
          ran: waitsFor.length === 0 ? [values] : [],
        })
      } else if (act < 11) {
        const Account = pick(["dev", "prod"])
        done.push(`reload with ${Account}`)
        const { account } = forms
        if (Account !== account.starts["Account"]) {
          const starts = { ...account.starts, Account }
          const untouched = !account.submitted && same(account.now, account.starts)
          forms.account = { starts, now: untouched ? starts : account.now, submitted: false }
        }
        yield* files.writeFile(RUNBOOK, runbookOf(forms))
        yield* reloads.reload(session, "read", "watcher")
      } else if (act < 12) {
        done.push("open again")
        break
      } else {
        if (waits(forms.account)) continue
        const Name = `n${left}`
        done.push(`run late while ${Name} renders`)
        ran.length = 0
        yield* renders.hold(Name)
        const renaming = yield* Effect.forkChild(
          engine.setValues({ ...target("slow"), values: { Name } }),
        )
        forms.slow = { ...forms.slow, now: { ...forms.slow.now, Name } }
        yield* settle
        const { values } = expectedOf(forms).late
        const before = forms.account
        const running = yield* Effect.forkChild(engine.runBlock(target("late")))
        yield* settle
        const entering = yield* Effect.forkChild(enter("account"))
        yield* settle
        yield* renders.release(Name)
        yield* Fiber.join(renaming)
        yield* Fiber.join(entering)
        const result = yield* Fiber.join(running)
        yield* settle
        const starts = !before.submitted || same(before.now, forms.account.now)
        expect({ seed, done, result, ran }).toEqual({
          seed,
          done,
          result: starts
            ? { _tag: "Started", run: expect.any(String) as never }
            : { _tag: "Refused", reason: { _tag: "ValueChanged" } },
          ran: starts ? [values] : [],
        })
      }
      yield* settle
      yield* check
    }
    yield* engine.closeSession({ session })
  })

  while (left > 0)
    await Effect.runPromise(
      inSession.pipe(
        Effect.provide(
          Engine.layer({
            registry: { ...TOY_REGISTRY, Step: step },
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: {},
          }),
        ),
        Effect.provide(testCredentialProviders({}, [])),
        Effect.provide(testSettingsStore({ agentAccess: true, confirmAgentRuns: false })),
        Effect.provide(renders.layer),
        Effect.provide(makeTestGitClient()),
        Effect.provide(testSessionStore({ database })),
        Effect.provide(
          Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbookOf(forms) }, ["/rb"])),
        ),
        Effect.provideService(Caller, { origin: "person" }),
      ),
    )
}

const ALL: ReadonlyArray<readonly [name: string, orders: Orders]> = [
  [
    "a form read directly and through another's default",
    { forms: ["account", "bucket"], steps: ["direct", "through"] },
  ],
  [
    "a list or a map, whose entries count as the text the form shows",
    { forms: ["ports"], steps: ["lists"] },
  ],
  ["a form that a condition hides and shows again", { forms: ["zone", "pick"], steps: ["beside"] }],
  [
    "a form typed in while a run waits",
    { forms: ["account"], steps: ["direct", "late"], typesOn: true },
  ],
]

for (const [name, orders] of ALL)
  it(`holds a step for a changed form, and only then, in ${ORDERS} random orders: ${name}`, async () => {
    for (let seed = 1; seed <= ORDERS; seed++) await inOrder(orders, seed)
  }, 60_000)
