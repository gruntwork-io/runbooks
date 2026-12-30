import { describe, expect, it } from "bun:test"
import { Effect, Latch, Layer, Option, Redacted, Schema, Stream } from "effect"
import { BlockId, CredentialError, defineTask, TaskFailed } from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import { countSteps } from "../stepCount.ts"
import { asTask, statusOf } from "../test-utils/views.ts"
import { memorySessionDatabase } from "../test-utils/TestSessionDatabase.ts"
import {
  type ScriptedProvider,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { toyFormSpec, TOY_REGISTRY, ToyField } from "../test-utils/toyRegistry.ts"
import { BoilerplateRenderer } from "../services/BoilerplateRenderer.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { serveEngine } from "./handlers.ts"
import { makeInProcessClient } from "./inProcess.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const LINK = "x-{{ .outputs.make.region }}"
// Made anew for each use: `toMatchObject` passes whatever stands where it meets an object again.
const waits = () => ({ _tag: "WaitingFor", block: "make", capability: "run" })

/** What each run of a `Fill` was given, and what `Make` does at its next run. */
const world = {
  given: [] as Array<Record<string, FieldValue>>,
  makeFails: false,
  hold: undefined as Latch.Latch | undefined,
}

const make = defineTask({
  name: "Make",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  effects: [],
  outputs: () => ({ region: { sensitive: false }, other: { sensitive: false } }),
  run: () =>
    Stream.suspend(() =>
      world.makeFails
        ? Stream.fail(new TaskFailed({ message: "no region" }))
        : Stream.make({ _tag: "Output" as const, key: "region", value: "us-east-1" }),
    ),
  instruction: () => [],
})

const fill = defineTask({
  name: "Fill",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ variables: Schema.Array(ToyField) }),
  children: { kind: "yaml", prop: "variables" },
  references: {},
  ignoredSettings: () => [],
  provides: ["values"],
  effects: [],
  outputs: () => ({}),
  fields: (p) => Effect.succeed(toyFormSpec(p.variables)),
  run: (_p, input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        world.given.push(
          Object.fromEntries(
            Array.from(input.values, ([name, value]) => [name, Redacted.value(value)]),
          ),
        )
        yield* world.hold?.await ?? Effect.void
        return Stream.empty
      }),
    ),
  instruction: () => [],
})

const registry = {
  ...TOY_REGISTRY,
  Make: make,
  Fill: fill,
  CloudLogin: {
    ...TOY_REGISTRY.CloudLogin,
    suggests: () => ({
      lists: {
        account: { from: "targets" as const, current: { id: "account", name: "accountName" } },
      },
      principal: "principal",
    }),
    outputs: () => ({
      principal: { sensitive: false },
      account: { sensitive: false },
      accountName: { sensitive: false },
    }),
  },
}

const text = (name: string, more: object = {}) => ({ name, type: "string", ...more })

const page = (fields: ReadonlyArray<object>, attrs = "") =>
  [
    '<CloudLogin id="cloud" detect={false} />',
    '<Make id="make" />',
    `<Fill id="fill" ${attrs}>\n\n\`\`\`yaml\n${JSON.stringify(fields)}\n\`\`\`\n\n</Fill>`,
  ].join("\n\n")

const open = Effect.gen(function* () {
  const person = yield* makeInProcessClient("person")
  const agent = yield* makeInProcessClient("agent")
  const opened = yield* person.OpenSession({ path: RUNBOOK })
  if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join("\n"))
  const { session, trust } = opened.session
  yield* person.TrustSession({ session, hash: trust.hash })
  const target = (block: string) => ({ session, block: blockId(block) })
  const view = (block = "fill") => person.GetBlock(target(block))
  return {
    person,
    agent,
    session,
    target,
    view,
    status: Effect.map(view(), statusOf),
    set: (values: Record<string, FieldValue>, as = person) =>
      as.SetValues({ ...target("fill"), values }),
    run: (block: string) =>
      Effect.andThen(
        person.RunBlock(target(block)),
        person.WaitForBlock({ ...target(block), timeoutMillis: 10_000 }),
      ),
  }
})

const withPage = <A, E>(
  runbook: string,
  use: (s: Effect.Success<typeof open>) => Effect.Effect<A, E>,
  {
    database = memorySessionDatabase(),
    settings = {},
    registry: blocks = registry,
    providers = {},
  }: {
    database?: ReturnType<typeof memorySessionDatabase>
    settings?: Parameters<typeof testSettingsStore>[0]
    registry?: Parameters<typeof serveEngine>[0]["registry"]
    providers?: Parameters<typeof testCredentialProviders>[0]
  } = {},
): Promise<A> => {
  world.given = []
  world.makeFails = false
  world.hold = undefined
  return Effect.runPromise(
    Effect.scoped(Effect.flatMap(open, use)).pipe(
      Effect.provide(
        serveEngine({
          registry: blocks,
          appVersion: "0.36.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders(providers, [])),
      Effect.provide(testSettingsStore({ agentAccess: true, ...settings })),
      Effect.provide(testSessionStore({ database })),
      Effect.provide(makeTestGitClient()),
      Effect.provide(
        Layer.succeed(BoilerplateRenderer, {
          renderFileStrict: () => Effect.die("a value renders within its bounds"),
          renderPreview: () => Effect.succeed({ text: "rendered", length: 8 }),
          renderTemplate: () => Effect.die("a value renders no folder"),
        }),
      ),
      Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }, ["/work"]))),
    ),
  )
}

const blocked = (...by: ReadonlyArray<object>) => ({ _tag: "Blocked" as const, by })
const idle = () => ({ _tag: "Idle" as const })

describe("a step whose own form holds a typed value that uses an output", () => {
  it("waits for the output's block, refuses to run, and runs with the value once it has run", async () => {
    const seen = await withPage(page([text("Bucket")]), (s) =>
      Effect.gen(function* () {
        yield* s.set({ Bucket: LINK })
        const before = yield* s.status
        const refused = yield* s.person.RunBlock(s.target("fill"))
        const ranBefore = world.given.length
        yield* s.run("make")
        const after = yield* s.status
        yield* s.run("fill")
        return { before, refused, ranBefore, after, given: world.given }
      }),
    )
    expect(seen).toMatchObject({
      before: blocked(waits()),
      refused: { _tag: "Refused", reason: { _tag: "Blocked" } },
      ranBefore: 0,
      after: idle(),
      given: [{ Bucket: "x-us-east-1" }],
    })
  })

  it("is freed at once by a value typed over it, or cleared, and never holds a form", async () => {
    const source = `<Form id="source">\n\n\`\`\`yaml\n${JSON.stringify([text("Name")])}\n\`\`\`\n\n</Form>`
    const seen = await withPage([page([text("Bucket")]), source].join("\n\n"), (s) =>
      Effect.gen(function* () {
        const statuses = []
        for (const Bucket of [LINK, "plain", LINK, ""]) {
          yield* s.set({ Bucket })
          statuses.push(yield* s.status)
        }
        yield* s.person.SetValues({ ...s.target("source"), values: { Name: LINK } })
        return { statuses, form: statusOf(yield* s.view("source")) }
      }),
    )
    expect(seen).toMatchObject({
      statuses: [blocked(waits()), idle(), blocked(waits()), idle()],
      form: idle(),
    })
  })

  it("holds nothing by a field that `x-show-when` hides", async () => {
    const fields = [{ name: "On", type: "bool" }, text("Bucket", { showWhen: { On: ["true"] } })]
    const seen = await withPage(page(fields), (s) =>
      Effect.gen(function* () {
        yield* s.set({ On: true, Bucket: LINK })
        const shown = yield* s.status
        yield* s.set({ On: false })
        return { shown, hidden: yield* s.status }
      }),
    )
    expect(seen).toMatchObject({ shown: blocked(waits()), hidden: idle() })
  })

  it.each([
    ["one that only asks whether it is there", "{{ if .outputs.make.other }}a{{ end }}"],
    ["one with a default", '{{ .outputs.make.other | default "none" }}'],
  ])("holds for a guarded read, %s, as a default does", async (_, value) => {
    const run = (fields: ReadonlyArray<object>, typed?: string) =>
      withPage(page(fields), (s) =>
        Effect.gen(function* () {
          if (typed !== undefined) yield* s.set({ Bucket: typed })
          const before = yield* s.status
          yield* s.run("make")
          return { before, after: yield* s.status }
        }),
      )
    const typed = await run([text("Bucket")], value)
    const asDefault = await run([text("Bucket", { default: value })])
    expect([typed.before, asDefault.before]).toMatchObject([blocked(waits()), blocked(waits())])
    expect(typed.after).toEqual(idle() as typeof typed.after)
  })

  it("waits through a link over two fields of the form", async () => {
    const seen = await withPage(page([text("First"), text("Second")]), (s) =>
      Effect.gen(function* () {
        yield* s.set({ First: LINK, Second: "{{ .inputs.First }}-b" })
        const before = yield* s.status
        yield* s.run("make")
        yield* s.run("fill")
        return { before, given: world.given }
      }),
    )
    expect(seen).toMatchObject({
      before: blocked(waits()),
      given: [{ First: "x-us-east-1", Second: "x-us-east-1-b" }],
    })
  })

  it("holds nothing by a sensitive field, whose typed text is never filled in", async () => {
    const fields = [text("Secret", { sensitive: true }), text("Bucket")]
    const seen = await withPage(page(fields), (s) =>
      Effect.gen(function* () {
        yield* s.set({ Secret: LINK, Bucket: LINK })
        const both = yield* s.status
        yield* s.set({ Bucket: "plain" })
        const secretAlone = yield* s.status
        yield* s.run("fill")
        return { both, secretAlone, given: world.given }
      }),
    )
    expect(seen).toMatchObject({
      both: blocked(waits()),
      secretAlone: idle(),
      given: [{ Secret: LINK }],
    })
  })

  it.each([
    ["a block the runbook doesn't have", "{{ .outputs.nope.region }}", [true, true]],
    ["an output its block doesn't declare", "{{ .outputs.make.nope }}", [true, false]],
    ["another tool's value", "{{ .Values.image.tag }}", [false, false]],
  ])("is held for %s just as what reads an Inputs form is", async (_, value, held) => {
    const runbook = [
      page([text("Bucket")]),
      `<Form id="source">\n\n\`\`\`yaml\n${JSON.stringify([text("Bucket")])}\n\`\`\`\n\n</Form>`,
      '<Run id="reads" inputsId="source" command="echo {{ .inputs.Bucket }}" />',
    ].join("\n\n")
    const seen = await withPage(runbook, (s) =>
      Effect.gen(function* () {
        const own = []
        const reads = []
        for (const form of ["fill", "source"])
          yield* s.person.SetValues({ ...s.target(form), values: { Bucket: value } })
        yield* s.person.RunBlock(s.target("source"))
        for (const step of ["none", "make"]) {
          if (step === "make") yield* s.run(step)
          own.push((yield* s.status)._tag === "Blocked")
          reads.push(statusOf(yield* s.view("reads"))._tag === "Blocked")
        }
        return { own, reads }
      }),
    )
    expect(seen).toEqual({ own: held, reads: held })
  })

  it("waits again once a new run takes the output back", async () => {
    const seen = await withPage(page([text("Bucket")]), (s) =>
      Effect.gen(function* () {
        yield* s.run("make")
        yield* s.set({ Bucket: LINK })
        const given = yield* s.status
        world.makeFails = true
        yield* s.run("make")
        return { given, taken: yield* s.status }
      }),
    )
    expect(seen).toMatchObject({ given: idle(), taken: blocked(waits()) })
  })

  it("is refused during a run, and one typed after it holds the next run", async () => {
    const seen = await withPage(page([text("Bucket", { default: "plain" })]), (s) =>
      Effect.gen(function* () {
        const hold = yield* Latch.make()
        world.hold = hold
        yield* s.person.RunBlock(s.target("fill"))
        const { rejected } = yield* s.set({ Bucket: LINK })
        const during = yield* s.status
        yield* hold.open
        const ended = yield* s.person.WaitForBlock({
          ...s.target("fill"),
          timeoutMillis: 10_000,
        })
        yield* s.set({ Bucket: LINK })
        const again = yield* s.person.RunBlock(s.target("fill"))
        return { rejected, during, after: statusOf(ended.block), again, given: world.given }
      }),
    )
    expect(seen).toMatchObject({
      rejected: { Bucket: expect.stringContaining("fill is running") },
      during: { _tag: "Running" },
      after: { _tag: "Done", outcome: "success" },
      again: { _tag: "Refused", reason: { _tag: "Blocked", by: [waits()] } },
      given: [{ Bucket: "plain" }],
    })
  })

  it("isn't run by an approval of an agent's run asked before the value was typed", async () => {
    const seen = await withPage(
      page([text("Bucket", { default: "plain" })]),
      (s) =>
        Effect.gen(function* () {
          yield* s.agent.ConfirmValues(s.target("fill"))
          const asked = yield* s.agent.RunBlock(s.target("fill"))
          if (asked._tag !== "AwaitingApproval") throw new Error(JSON.stringify(asked))
          yield* s.set({ Bucket: LINK }, s.agent)
          yield* Effect.exit(
            s.person.ResolveApproval({
              session: s.session,
              approval: asked.approval,
              approve: true,
            }),
          )
          return { status: yield* s.status, given: world.given }
        }),
      { settings: { confirmAgentRuns: true } },
    )
    expect(seen).toMatchObject({ status: blocked(waits()), given: [] })
  })

  it("waits in a session opened again", async () => {
    const database = memorySessionDatabase()
    await withPage(page([text("Bucket")]), (s) => s.set({ Bucket: LINK }), { database })
    const seen = await withPage(
      page([text("Bucket")]),
      (s) =>
        Effect.gen(function* () {
          const view = asTask(yield* s.view())
          const document = yield* s.person.GetDocument({ session: s.session })
          const views = new Map(
            yield* Effect.forEach(["cloud", "make", "fill"], (block) =>
              Effect.map(s.view(block), (shown) => [blockId(block), shown] as const),
            ),
          )
          const steps = countSteps(document, views, () => false, false).steps
          return {
            status: view.status,
            value: view.fields?.[0],
            steps: steps.map(({ block, state }) => [block.id, state]),
          }
        }),
      { database },
    )
    expect(seen).toMatchObject({
      status: blocked(waits()),
      value: { value: { value: LINK } },
      steps: [
        ["cloud", "open"],
        ["make", "open"],
        ["fill", "waiting"],
      ],
    })
  })

  const prefilled = text("Account", {
    showWhen: { On: ["true"] },
    suggest: { provider: "cloud", list: "account", value: "id", prefill: "current" },
  })
  it("names, beside a prefill, the block whose output the value uses, and not the sign-in again", async () => {
    const fields = [{ name: "On", type: "bool" }, prefilled, text("Bucket")]
    const seen = await withPage(page(fields, 'suggestFrom={["cloud"]}'), (s) =>
      Effect.gen(function* () {
        yield* s.set({ Bucket: "{{ .inputs.Account }}" })
        const prefillOnly = yield* s.status
        yield* s.set({ Bucket: `{{ .inputs.Account }}-${LINK}` })
        return { prefillOnly, both: yield* s.status }
      }),
    )
    const named = () => ({ _tag: "EmptyInput", block: "fill", input: "Bucket" })
    expect(seen).toMatchObject({ prefillOnly: blocked(named()), both: blocked(named(), waits()) })
  })

  it("takes the part a person enters in place, as a default does in instruction mode", async () => {
    const seen = await withPage(
      page([text("Bucket")]),
      (s) =>
        Effect.gen(function* () {
          yield* s.set({ Bucket: LINK })
          const before = yield* s.status
          yield* s.person.SetValues({
            ...s.target("fill"),
            values: {},
            parts: { Bucket: [{ key: "outputs.make.region", value: "eu-west-1" }] },
          })
          return { before, entered: yield* s.status }
        }),
      { settings: { instructionMode: true } },
    )
    expect(seen).toMatchObject({ before: blocked(waits()), entered: idle() })
  })
})

describe("a step that reads a form's output whose field waits", () => {
  const read = defineTask({
    name: "Read",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({}),
    children: { kind: "none" },
    references: {},
    effects: ["process"],
    outputs: () => ({}),
    run: (_p, input) =>
      Stream.suspend(() => {
        given.push(input.env["A"] === undefined ? undefined : Redacted.value(input.env["A"]))
        return Stream.empty
      }),
    instruction: () => [],
  })

  const given: Array<string | undefined> = []
  const makes = { runs: 0, secondHangs: false }
  const giving = defineTask({
    ...make,
    run: () =>
      Stream.suspend(() =>
        ++makes.runs > 1 && makes.secondHangs
          ? Stream.never
          : Stream.make({ _tag: "Output" as const, key: "region", value: "us-east-1" }),
      ),
  })

  let detecting: Latch.Latch | undefined
  const identity = (id: string) => ({
    principal: "me",
    kind: "user" as const,
    method: "sso",
    targets: { account: { id, name: id } },
  })
  const cloud = (): ScriptedProvider => {
    let account = ""
    const pinned = (id: string) =>
      Effect.sync(() => {
        account = id
        return identity(id)
      })
    return {
      info: {
        methods: [{ name: "sso", label: "SSO", fields: [] }],
        levels: [{ name: "account", label: "Account", chosen: "afterSignIn" }],
        sources: [],
        requirements: [],
        names: ["account"],
      },
      detect: (_sources, constraints) =>
        Effect.gen(function* () {
          yield* detecting?.await ?? Effect.void
          const id = yield* pinned(constraints.pins["account"] ?? "")
          return Option.some({ identity: id, source: "env" })
        }),
      select: (targets) =>
        Effect.andThen(
          detecting?.await ?? Effect.void,
          targets["account"] === account
            ? Effect.succeed(identity(account))
            : Effect.fail(
                new CredentialError({ kind: "pinMismatch", message: "The block pins another." }),
              ),
        ),
      env: Effect.sync(() => ({
        values: [
          {
            name: "account",
            value: Redacted.make(account),
            sensitive: false,
            to: ["output" as const],
            file: false,
          },
        ],
        expiresAt: Option.none(),
      })),
      signOut: Effect.void,
    }
  }

  const form = (id: string, ...fields: ReadonlyArray<object>) =>
    `<Form id="${id}">\n\n\`\`\`yaml\n${JSON.stringify(fields)}\n\`\`\`\n\n</Form>`

  const pageWith = (formAt: "below" | "above") => {
    const typedInto = form("form", text("path"), text("name"))
    const signIn = '<CloudLogin id="cloud" inputsId="cfg" account="{{ .inputs.Account }}" />'
    return [
      form("cfg", text("Account", { default: "one" })),
      ...(formAt === "above" ? [typedInto, signIn] : [signIn]),
      '<Make id="make" />',
      ...(formAt === "below" ? [typedInto] : []),
      '<Read id="read" env={{ A: "{{ .outputs.form.path }}" }} />',
      '<Read id="other" env={{ A: "{{ .outputs.form.name }}" }} />',
    ].join("\n\n")
  }

  const onPage = <A, E>(
    use: (s: Effect.Success<typeof open>) => Effect.Effect<A, E>,
    {
      database = memorySessionDatabase(),
      held,
      formAt = "below",
    }: {
      database?: ReturnType<typeof memorySessionDatabase>
      held?: Latch.Latch
      formAt?: "below" | "above"
    } = {},
  ) => {
    given.length = 0
    makes.runs = 0
    makes.secondHangs = false
    detecting = held
    return withPage(pageWith(formAt), use, {
      database,
      registry: { ...registry, Make: giving, Read: read },
      providers: { cloud },
    })
  }

  type Page = Effect.Success<typeof open>

  const signedIn = (s: Page) =>
    s.person.WaitForBlock({ ...s.target("cloud"), timeoutMillis: 10_000 })

  const typed = (s: Page, path: string, as = s.person) =>
    Effect.andThen(
      as.SetValues({ ...s.target("form"), values: { path, name: "web" } }),
      as.RunBlock(s.target("form")),
    )

  const statusAt = (s: Page, block = "read") => Effect.map(s.view(block), statusOf)

  const waitingFor = (block: string) => ({
    _tag: "Blocked" as const,
    by: [
      { _tag: "WaitingFor" as const, block: blockId(block), capability: "run" as const },
    ] as const,
  })

  const refusedFor = (block: string) => ({ _tag: "Refused", reason: waitingFor(block) })

  const ran = (s: Page, block = "read") =>
    Effect.andThen(s.run(block), () => Effect.sync(() => given.at(-1)))

  it.each([
    {
      giver: "make",
      value: "{{ .outputs.make.region }}",
      give: (s: Page) => s.run("make"),
      expected: "us-east-1",
    },
    {
      giver: "cloud",
      value: "{{ .outputs.cloud.account }}",
      give: (s: Page) => Effect.andThen(detecting!.open, signedIn(s)),
      expected: "one",
    },
  ])(
    "waits for $giver to give the output, for a person and an agent, and runs with it once it is there",
    async ({ giver, value, give, expected }) => {
      await onPage(
        (s) =>
          Effect.gen(function* () {
            yield* typed(s, value)
            expect(yield* statusAt(s)).toEqual(waitingFor(giver))
            expect(yield* s.person.RunBlock(s.target("read"))).toMatchObject(refusedFor(giver))
            expect(yield* s.agent.RunBlock(s.target("read"))).toMatchObject(refusedFor(giver))
            expect(given).toEqual([])
            yield* give(s)
            expect(yield* ran(s)).toBe(expected)
          }),
        { held: Latch.makeUnsafe() },
      )
    },
  )

  it.each(["below", "above"] as const)(
    "waits for a sign-in again while it starts over, with the form %s it",
    async (formAt) => {
      await onPage(
        (s) =>
          Effect.gen(function* () {
            yield* signedIn(s)
            yield* typed(s, "{{ .outputs.cloud.account }}")
            expect(yield* statusAt(s)).toEqual(idle())
            detecting = Latch.makeUnsafe()
            yield* s.person.SetValues({ ...s.target("cfg"), values: { Account: "two" } })
            yield* s.person.RunBlock(s.target("cfg"))
            expect(yield* statusAt(s)).toEqual(waitingFor("cloud"))
            expect(yield* s.person.RunBlock(s.target("read"))).toMatchObject(refusedFor("cloud"))
            yield* detecting.open
            yield* signedIn(s)
            expect(yield* ran(s)).toBe("two")
          }),
        { formAt },
      )
    },
  )

  it("runs when it reads only another output of the form", async () => {
    await onPage((s) =>
      Effect.gen(function* () {
        yield* typed(s, "{{ .outputs.make.region }}")
        expect([yield* statusAt(s), yield* statusAt(s, "other")]).toEqual([
          waitingFor("make"),
          idle(),
        ])
        expect(yield* ran(s, "other")).toBe("web")
      }),
    )
  })

  it("is freed by a value a person types in place of the output", async () => {
    await onPage((s) =>
      Effect.gen(function* () {
        yield* typed(s, "{{ .outputs.make.region }}")
        expect(yield* statusAt(s)).toEqual(waitingFor("make"))
        yield* s.person.EnterOutputs({
          ...s.target("read"),
          outputs: [{ block: blockId("form"), key: "path", value: "by-hand" }],
        })
        expect(yield* ran(s)).toBe("by-hand")
      }),
    )
  })

  it("still runs with an output kept after a run of its block is cancelled", async () => {
    await onPage((s) =>
      Effect.gen(function* () {
        makes.secondHangs = true
        yield* s.run("make")
        yield* typed(s, "{{ .outputs.make.region }}")
        yield* s.person.RunBlock(s.target("make"))
        expect(yield* statusAt(s)).toEqual(waitingFor("make"))
        yield* s.person.CancelBlock(s.target("make"))
        yield* s.person.WaitForBlock({ ...s.target("make"), timeoutMillis: 10_000 })
        expect(yield* ran(s)).toBe("us-east-1")
      }),
    )
  })

  it("is refused to an agent that typed the value itself", async () => {
    await onPage((s) =>
      Effect.gen(function* () {
        expect(yield* typed(s, "{{ .outputs.make.region }}", s.agent)).toEqual({
          _tag: "Submitted",
        })
        expect(yield* s.agent.RunBlock(s.target("read"))).toMatchObject(refusedFor("make"))
        expect(given).toEqual([])
      }),
    )
  })

  const chained = (between: ReadonlyArray<object>, output: string) =>
    [
      '<Make id="make" />',
      form("mid", ...between),
      form("next", text("v", { default: `{{ .outputs.mid.${output} }}` })),
      '<Read id="read" env={{ A: "{{ .outputs.next.v }}" }} />',
    ].join("\n\n")

  const listing = defineTask({
    ...make,
    outputs: () => ({ region: { sensitive: false }, other: { sensitive: false } }),
    run: () =>
      Stream.suspend(() =>
        ++makes.runs > 1 && makes.secondHangs
          ? Stream.never
          : Stream.make(
              { _tag: "Output" as const, key: "region", value: "us-east-1" },
              { _tag: "Output" as const, key: "other", value: '["small"]' },
            ),
      ),
  })

  /** Runs `use` with both forms submitted, where the next run of `make` doesn't end. */
  const onChain = <A, E>(
    between: ReadonlyArray<object>,
    output: string,
    use: (s: Page) => Effect.Effect<A, E>,
  ) => {
    given.length = 0
    makes.runs = 0
    makes.secondHangs = true
    return withPage(
      chained(between, output),
      (s) =>
        Effect.gen(function* () {
          yield* s.run("make")
          yield* s.person.RunBlock(s.target("mid"))
          yield* s.person.RunBlock(s.target("next"))
          return yield* use(s)
        }),
      { registry: { ...registry, Make: listing, Read: read } },
    )
  }

  const shownBy = { name: "B", type: "string", showWhen: { A: ["us-east-1"] } }
  const byRegion = [text("A", { default: "{{ .outputs.make.region }}" })]

  it.each([
    {
      field: "a field with a default, shown by a field that waits",
      between: [...byRegion, { ...shownBy, default: "lit" }],
      read: "B",
      gets: "lit",
    },
    {
      field: "a field with no default, shown by a field that waits",
      between: [...byRegion, shownBy],
      read: "B",
      gets: "",
    },
  ])("waits, through a second form, for $field", async ({ between, read: name, gets }) => {
    await onChain(between, name, (s) =>
      Effect.gen(function* () {
        expect(yield* statusAt(s)).toEqual(idle())
        yield* s.person.RunBlock(s.target("make"))
        expect(yield* statusAt(s)).toEqual(waitingFor("make"))
        expect(yield* s.person.RunBlock(s.target("read"))).toMatchObject(refusedFor("make"))
        expect(yield* s.view("next")).toMatchObject({
          fields: [{ name: "v", unresolved: [expect.any(String)] }],
        })
        expect(given).toEqual([])
        yield* s.person.CancelBlock(s.target("make"))
        yield* s.person.WaitForBlock({ ...s.target("make"), timeoutMillis: 10_000 })
        expect(yield* ran(s)).toBe(gets)
      }),
    )
  })

  it("doesn't wait for a hidden field whose default waits for a block that is off", async () => {
    const between = [
      text("Mode", { default: "{{ .outputs.make.region }}" }),
      text("A", { default: "{{ .outputs.off.region }}", showWhen: { Mode: ["eu-west-1"] } }),
      text("B", { default: "lit", showWhen: { A: ["a"] } }),
    ]
    const off = '<When of="make" key="region" is={["eu-west-1"]}>\n\n<Make id="off" />\n\n</When>'
    given.length = 0
    makes.runs = 0
    makes.secondHangs = false
    await withPage(
      [chained(between, "B"), off].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* s.run("make")
          yield* s.person.RunBlock(s.target("mid"))
          yield* s.person.RunBlock(s.target("next"))
          expect(yield* statusAt(s)).toEqual(idle())
          expect(yield* ran(s)).toBe("lit")
        }),
      { registry: { ...registry, Make: listing, Read: read } },
    )
  })

  it("gives a second form the choice of a field whose dropdown options wait", async () => {
    const size = {
      name: "Size",
      type: "enum",
      options: { _tag: "FromOutput", block: "make", output: "other" },
      default: "small",
    }
    await onChain([size], "Size", (s) =>
      Effect.gen(function* () {
        yield* s.person.RunBlock(s.target("make"))
        expect(yield* s.view("mid")).toMatchObject({
          fields: [{ name: "Size", unresolved: [expect.any(String)] }],
        })
        expect(yield* ran(s)).toBe("small")
      }),
    )
  })

  it("waits in a session opened again, where the sign-in isn't there yet", async () => {
    const database = memorySessionDatabase()
    await onPage((s) => typed(s, "{{ .outputs.cloud.account }}"), { database })
    await onPage(
      (s) =>
        Effect.gen(function* () {
          expect(yield* statusAt(s)).toEqual(waitingFor("cloud"))
          expect(yield* s.person.RunBlock(s.target("read"))).toMatchObject(refusedFor("cloud"))
        }),
      { database, held: Latch.makeUnsafe() },
    )
  })
})
