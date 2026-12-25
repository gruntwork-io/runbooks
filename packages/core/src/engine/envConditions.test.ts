import { describe, expect, it } from "bun:test"
import { Effect, Layer, Redacted, Schema, Stream } from "effect"
import {
  ONLY_MARKS_DONE,
  BlockId,
  defineTask,
  type TaskEvent,
} from "@runbooks/blocks-core/contract"
import { type FieldValue, templateText } from "@runbooks/blocks-core/form"
import { FileSystem } from "../services/FileSystem.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { statusOf } from "../test-utils/views.ts"
import { Engine } from "./engine.ts"
import { Caller, type SessionId } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const probed = new Map<string, Readonly<Record<string, string>>>()

const recording = (name: string, scripted: boolean) =>
  defineTask({
    name,
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({ command: Schema.optionalKey(Schema.String) }),
    children: { kind: "none" },
    references: {},
    ...(scripted
      ? {
          scripts: {
            sources: (p: { readonly command?: string }) =>
              p.command === undefined
                ? ONLY_MARKS_DONE
                : ([{ _tag: "Prop", prop: "command" }] as const),
            language: () => "bash" as const,
          },
        }
      : {}),
    provides: ["env"],
    effects: ["process"],
    outputs: () => ({}),
    run: (p, input) =>
      Stream.suspend(() => {
        probed.set(
          p.command ?? "",
          Object.fromEntries(
            Object.entries(input.env).map(([variable, value]) => [variable, Redacted.value(value)]),
          ),
        )
        return Stream.empty
      }),
    instruction: () => [],
  })

const probe = recording("Probe", false)
const shell = recording("Shell", true)

const ranWith = (command: string, ...names: ReadonlyArray<string>) =>
  Object.fromEntries(names.map((name) => [name, probed.get(command)?.[name]]))

const mint = defineTask({
  name: "Mint",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ keys: Schema.Array(Schema.String) }),
  children: { kind: "none" },
  references: {},
  provides: ["env"],
  effects: [],
  outputs: (p) => Object.fromEntries(p.keys.map((key) => [key, { sensitive: false }])),
  run: (p, input) =>
    Stream.fromIterable(
      p.keys.flatMap((key): ReadonlyArray<TaskEvent<string>> => {
        const value = input.values.get(key)
        return value === undefined
          ? [{ _tag: "Output", key, value: key }]
          : [{ _tag: "Output", key, value: templateText(Redacted.value(value)) }]
      }),
    ),
  instruction: () => [],
})

const sparse = defineTask({
  name: "Sparse",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  provides: ["env"],
  effects: [],
  outputs: () => ({ k: { sensitive: false }, secret: { sensitive: true } }),
  run: () => Stream.empty,
  instruction: () => [],
})

const REGISTRY = { ...TOY_REGISTRY, Probe: probe, Shell: shell, Mint: mint, Sparse: sparse }

const form = (open: string, fields: ReadonlyArray<string>) =>
  [open, "```yaml", ...fields, "```", "</Form>"].join("\n")

const withEngine = <A, E>(
  runbook: string,
  program: Effect.Effect<A, E, Engine | Caller>,
): Promise<A> =>
  Effect.runPromise(
    program.pipe(
      Effect.provide(
        Engine.layer({
          registry: REGISTRY,
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders({}, [])),
      Effect.provide(testSettingsStore({})),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore()),
      Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }, ["/rb"]))),
      Effect.provideService(Caller, { origin: "person" }),
    ),
  )

const opened = Effect.gen(function* () {
  const engine = yield* Engine
  const result = yield* engine.openSession({ path: RUNBOOK })
  if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
  const { session, trust } = result.session
  yield* engine.trustSession({ session, hash: trust.hash })
  return commandsFor(engine, session)
})

const commandsFor = (engine: Engine["Service"], session: SessionId) => {
  const target = (block: string) => ({ session, block: blockId(block) })
  const view = engine.getSession({ session })
  return {
    nextRun: Effect.map(view, (shown) => {
      const [only, ...others] = shown.shown.flatMap((one) =>
        one.nextRun === undefined ? [] : [one.nextRun],
      )
      if (only === undefined || others.length > 0) throw new Error("not one next run")
      return only
    }),
    title: (block: string) =>
      Effect.map(view, (shown) => shown.blocks.find((one) => one.block === blockId(block))?.title),
    set: (block: string, values: Readonly<Record<string, FieldValue>>) =>
      engine.setValues({ ...target(block), values }),
    run: (block: string) =>
      Effect.andThen(
        engine.runBlock(target(block)),
        engine.waitForBlock({ ...target(block), timeoutMillis: 5_000 }),
      ),
    start: (block: string) => engine.runBlock(target(block)),
    reset: (block: string) => engine.resetBlock(target(block)),
    status: (block: string) => Effect.map(engine.getBlock(target(block)), statusOf),
    enter: (
      block: string,
      outputs: ReadonlyArray<readonly [from: string, key: string, value: string | null]>,
    ) =>
      engine.enterOutputs({
        ...target(block),
        outputs: outputs.map(([from, key, value]) => ({ block: blockId(from), key, value })),
      }),
  }
}

const waitingFor = (block: string, capability: "run" | "env" = "run") =>
  ({
    _tag: "Blocked",
    by: [{ _tag: "WaitingFor", block: blockId(block), capability }],
  }) as const

const emptyInput = (block: string, input: string) =>
  ({ _tag: "Blocked", by: [{ _tag: "EmptyInput", block: blockId(block), input }] }) as const

const MINTS = [
  '<Mint id="one" keys={["k"]} />',
  '<Mint id="two" keys={["k"]} />',
  '<Mint id="three" keys={["k"]} />',
]

const envOf = (value: string) => `env={{ X: ${JSON.stringify(value)} }}`

describe("what a task's env conditions hold it for", () => {
  const CHOICE = "{{ if .inputs.flag }}{{ .outputs.one.k }}{{ else }}{{ .outputs.two.k }}{{ end }}"
  const choosing = (flag: boolean) =>
    [
      form('<Form id="cfg">', ["- name: flag", "  type: bool", `  default: ${flag}`]),
      ...MINTS,
      `<Probe id="p" command="choose" inputsId="cfg" ${envOf(CHOICE)} />`,
    ].join("\n\n")

  it("holds the block for the producer of the arm the condition takes, and not the one it leaves out", async () => {
    const held = async (flag: boolean) =>
      withEngine(
        choosing(flag),
        Effect.gen(function* () {
          const rb = yield* opened
          return yield* rb.status("p")
        }),
      )
    expect(await held(true)).toEqual(waitingFor("one"))
    expect(await held(false)).toEqual(waitingFor("two"))
  })

  it("moves the hold to the other arm's producer when the condition changes, and releases it once that producer is done", async () => {
    probed.clear()
    await withEngine(
      choosing(true),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.run("one")
        expect((yield* rb.status("p"))?._tag).toBe("Idle")
        yield* rb.set("cfg", { flag: false })
        yield* rb.run("cfg")
        expect(yield* rb.status("p")).toEqual(waitingFor("two"))
        yield* rb.run("two")
        expect((yield* rb.status("p"))?._tag).toBe("Idle")
        yield* rb.run("p")
        expect(ranWith("choose", "X")).toEqual({ X: "k" })
      }),
    )
  })

  it("holds for the condition's producer, and for no arm's, until the producer is done", async () => {
    const runbook = [
      ...MINTS,
      `<Probe id="p" command="gate" ${envOf(
        "{{ if .outputs.one.k }}{{ .outputs.two.k }}{{ else }}{{ .outputs.three.k }}{{ end }}",
      )} />`,
    ].join("\n\n")
    await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        expect(yield* rb.status("p")).toEqual(waitingFor("one"))
        yield* rb.run("one")
        expect(yield* rb.status("p")).toEqual(waitingFor("two"))
      }),
    )
  })

  it("holds again for a condition's producer that is reset, and reads the arm it takes after", async () => {
    await withEngine(
      [
        ...MINTS,
        `<Probe id="p" command="reset" ${envOf(
          "{{ if .outputs.one.k }}{{ .outputs.two.k }}{{ else }}{{ .outputs.three.k }}{{ end }}",
        )} />`,
      ].join("\n\n"),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.run("one")
        yield* rb.run("two")
        expect((yield* rb.status("p"))?._tag).toBe("Idle")
        yield* rb.reset("one")
        expect(yield* rb.status("p")).toEqual(waitingFor("one"))
        yield* rb.run("one")
        expect((yield* rb.status("p"))?._tag).toBe("Idle")
        yield* rb.reset("two")
        expect(yield* rb.status("p")).toEqual(waitingFor("two"))
      }),
    )
  })

  it("never reads an else if after the arm that is taken, so holds nothing for its condition", async () => {
    const runbook = (flag: boolean) =>
      [
        form('<Form id="cfg">', ["- name: flag", "  type: bool", `  default: ${flag}`]),
        ...MINTS,
        `<Probe id="p" command="chain" inputsId="cfg" ${envOf(
          "{{ if .inputs.flag }}yes{{ else if .outputs.one.k }}{{ .outputs.two.k }}{{ else }}no{{ end }}",
        )} />`,
      ].join("\n\n")
    await withEngine(
      runbook(true),
      Effect.gen(function* () {
        const rb = yield* opened
        expect((yield* rb.status("p"))?._tag).toBe("Idle")
      }),
    )
    await withEngine(
      runbook(false),
      Effect.gen(function* () {
        const rb = yield* opened
        expect(yield* rb.status("p")).toEqual(waitingFor("one"))
      }),
    )
  })

  it("holds for an output read where nothing fills it in, whatever arm the env takes, and for one named in dependsOn", async () => {
    const runbook = (reading: string) =>
      [
        form('<Form id="cfg">', ["- name: flag", "  type: bool", "  default: true"]),
        ...MINTS,
        `<Probe id="p" ${reading} inputsId="cfg" ${envOf(
          "{{ if .inputs.flag }}yes{{ else }}{{ .outputs.two.k }}{{ end }}",
        )} />`,
      ].join("\n\n")
    const held = (reading: string) =>
      withEngine(
        runbook(reading),
        Effect.gen(function* () {
          const rb = yield* opened
          return yield* rb.status("p")
        }),
      )
    expect((await held('command="ls"'))?._tag).toBe("Idle")
    expect(await held('command="echo {{ .outputs.two.k }}"')).toEqual(waitingFor("two"))
    expect(await held('command="ls" dependsOn={["two"]}')).toEqual(waitingFor("two"))
    expect(await held('command="ls" envFrom={["two"]}')).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "WaitingFor", block: blockId("two"), capability: "env" }],
    })
  })

  it("holds for every output of one producer a taken arm reads, and for none a left-out arm names", async () => {
    const runbook = [
      '<Mint id="one" keys={["k", "j", "m"]} />',
      `<Probe id="p" command="two" ${envOf(
        "{{ if .outputs.one.m }}{{ .outputs.one.k }}{{ else }}{{ .outputs.one.j }}{{ end }}",
      )} />`,
    ].join("\n\n")
    await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        expect(yield* rb.status("p")).toEqual(waitingFor("one"))
        yield* rb.start("one")
        yield* rb.run("one")
        expect((yield* rb.status("p"))?._tag).toBe("Idle")
      }),
    )
  })

  it("lets a value entered in place of the output the taken arm reads lift the hold, and one for the left-out arm's output change nothing", async () => {
    probed.clear()
    await withEngine(
      choosing(true),
      Effect.gen(function* () {
        const rb = yield* opened
        expect(yield* rb.status("p")).toEqual(waitingFor("one"))
        yield* rb.enter("p", [["two", "k", "typed-two"]])
        expect(yield* rb.status("p")).toEqual(waitingFor("one"))
        yield* rb.enter("p", [["one", "k", "typed-one"]])
        expect((yield* rb.status("p"))?._tag).toBe("Idle")
        yield* rb.run("p")
        expect(ranWith("choose", "X")).toEqual({ X: "typed-one" })
      }),
    )
  })

  it("lets a value entered for the output the taken arm reads lift the hold, where the other arm reads another output of that block", async () => {
    const runbook = [
      form('<Form id="cfg">', ["- name: flag", "  type: bool", "  default: true"]),
      '<Mint id="one" keys={["k", "j"]} />',
      `<Probe id="p" command="same" inputsId="cfg" ${envOf(
        "{{ if .inputs.flag }}{{ .outputs.one.k }}{{ else }}{{ .outputs.one.j }}{{ end }}",
      )} />`,
    ].join("\n\n")
    await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        expect(yield* rb.status("p")).toEqual(waitingFor("one"))
        yield* rb.enter("p", [["one", "k", "typed"]])
        expect((yield* rb.status("p"))?._tag).toBe("Idle")
      }),
    )
  })
})

describe("an env condition on an input", () => {
  const COND = "{{ if .inputs.name }}named{{ else }}anon{{ end }}"
  const runbook = [
    form('<Form id="cfg">', [
      "- name: name",
      "  type: string",
      "- name: opt",
      "  type: string",
      "  required: false",
    ]),
    `<Shell id="cond" command="cond" inputsId="cfg" env={{ A: ${JSON.stringify(COND)}, C: ${JSON.stringify("{{ if .inputs.opt }}o{{ else }}no-o{{ end }}")} }} />`,
    `<Probe id="text" command="text" inputsId="cfg" env={{ A: "{{ .inputs.name }}" }} />`,
  ].join("\n\n")

  it("takes else for an empty or optional input without holding the block, where the same input as text does", async () => {
    probed.clear()
    await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        expect((yield* rb.status("cond"))?._tag).toBe("Idle")
        expect(yield* rb.status("text")).toEqual(emptyInput("cfg", "name"))
        yield* rb.run("cond")
        expect(ranWith("cond", "A", "C")).toEqual({ A: "anon", C: "no-o" })
      }),
    )
  })

  it("takes the arm for a value once one is entered, in the preview and in the run", async () => {
    probed.clear()
    await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("cfg", { name: "Ada", opt: "x" })
        yield* rb.run("cfg")
        const next = yield* Effect.map(rb.nextRun, (shown) => shown.env)
        const text = (name: string) =>
          next
            .find((variable) => variable.name === name)
            ?.parts.map((part) => (part._tag === "Text" ? part.text : ""))
            .join("")
        expect([text("A"), text("C")]).toEqual(["named", "o"])
        yield* rb.run("cond")
        expect(ranWith("cond", "A", "C")).toEqual({ A: "named", C: "o" })
      }),
    )
  })
})

describe("one env condition, in the holds, the fill, the preview and the run", () => {
  const CASES: ReadonlyArray<readonly [name: string, field: ReadonlyArray<string>, set: string]> = [
    ["bool_false", ["type: bool", "default: false"], "unset"],
    ["bool_true", ["type: bool", "default: true"], "set"],
    ["int_zero", ["type: int", "default: 0"], "unset"],
    ["int_one", ["type: int", "default: 1"], "set"],
    ["str_empty", ["type: string", 'default: ""'], "unset"],
    ["str_none", ["type: string"], "unset"],
    ["str_false", ["type: string", 'default: "false"'], "set"],
    ["str_zero", ["type: string", 'default: "0"'], "set"],
    ["list_empty", ["type: list", "default: []"], "unset"],
    ["list_one", ["type: list", 'default: ["a"]'], "set"],
    ["map_empty", ["type: map", "default: {}"], "unset"],
    ["map_one", ["type: map", "default: { a: b }"], "set"],
  ]
  const branch = (name: string) => `${name}={{ if .inputs.${name} }}set{{ else }}unset{{ end }}`
  const text = CASES.map(([name]) => branch(name)).join(" ")
  const expected = CASES.map(([name, , taken]) => `${name}=${taken}`).join(" ")
  const runbook = [
    form(
      '<Form id="cfg">',
      CASES.flatMap(([name, field]) => [`- name: ${name}`, ...field.map((line) => `  ${line}`)]),
    ),
    `<Shell id="p" command="all" inputsId="cfg" title=${JSON.stringify(text)} env={{ ALL: ${JSON.stringify(text)} }} />`,
  ].join("\n\n")

  it("takes the same arm for false, 0, an empty text, list and map, and the other for the rest, in each", async () => {
    probed.clear()
    await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        const status = yield* rb.status("p")
        expect(status._tag).toBe("Idle")
        const title = yield* rb.title("p")
        const next = yield* rb.nextRun
        const preview = next.env
          .find((variable) => variable.name === "ALL")
          ?.parts.map((part) => (part._tag === "Text" ? part.text : `<${part.state._tag}>`))
          .join("")
        yield* rb.run("p")
        expect({ title, preview, run: ranWith("all", "ALL")["ALL"] }).toEqual({
          title: expected,
          preview: expected,
          run: expected,
        })
      }),
    )
  })

  it("takes the same arm for each after the form is submitted", async () => {
    probed.clear()
    await withEngine(
      runbook,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.run("cfg")
        yield* rb.run("p")
        expect(ranWith("all", "ALL")["ALL"]).toBe(expected)
        expect(yield* rb.title("p")).toBe(expected)
      }),
    )
  })
})

const previewOf = (
  next: {
    readonly env: ReadonlyArray<{ readonly name: string; readonly parts: ReadonlyArray<any> }>
  },
  name: string,
) =>
  next.env
    .find((variable) => variable.name === name)
    ?.parts.map((part) => (part._tag === "Text" ? part.text : `<${part.state._tag}>`))
    .join("")

describe("an env condition on a value that exists but has no value", () => {
  const TAGGED = [
    form('<Form id="cfg">', ["- name: tags", "  type: map", "  default: {}"]),
    `<Shell id="b" command="tags" inputsId="cfg" title=${JSON.stringify("{{ if .inputs.tags.env }}t{{ else }}no-t{{ end }}")} env={{ B: ${JSON.stringify("{{ if .inputs.tags.env }}t{{ else }}no-t{{ end }}")} }} />`,
  ].join("\n\n")

  it("takes else for a map key that is not set, in the holds, the fill, the preview and the run", async () => {
    probed.clear()
    await withEngine(
      TAGGED,
      Effect.gen(function* () {
        const rb = yield* opened
        expect((yield* rb.status("b"))?._tag).toBe("Idle")
        expect(yield* rb.title("b")).toBe("no-t")
        expect(previewOf(yield* rb.nextRun, "B")).toBe("no-t")
        yield* rb.run("b")
        expect(ranWith("tags", "B")).toEqual({ B: "no-t" })
        expect((yield* rb.status("b"))?._tag).toBe("Done")
      }),
    )
  })

  it("takes the then arm once the key is set and the form is submitted", async () => {
    probed.clear()
    await withEngine(
      TAGGED,
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("cfg", { tags: { env: "prod" } })
        yield* rb.run("cfg")
        expect((yield* rb.status("b"))?._tag).toBe("Idle")
        expect(yield* rb.title("b")).toBe("t")
        expect(previewOf(yield* rb.nextRun, "B")).toBe("t")
        yield* rb.run("b")
        expect(ranWith("tags", "B")).toEqual({ B: "t" })
      }),
    )
  })

  const COND = [
    `<Sparse id="s" />`,
    `<Shell id="p" command="declared" env={{ A: ${JSON.stringify("{{ if .outputs.s.k }}t{{ else }}no-t{{ end }}")}, B: ${JSON.stringify('{{ if eq .outputs.s.k "x" }}x{{ else }}not-x{{ end }}')} }} />`,
  ].join("\n\n")

  it("takes else for a declared output a finished block didn't write, holds while the block is not done", async () => {
    probed.clear()
    await withEngine(
      COND,
      Effect.gen(function* () {
        const rb = yield* opened
        expect(yield* rb.status("p")).toEqual(waitingFor("s"))
        yield* rb.run("s")
        expect((yield* rb.status("p"))?._tag).toBe("Idle")
        const next = yield* rb.nextRun
        expect([previewOf(next, "A"), previewOf(next, "B")]).toEqual(["no-t", "not-x"])
        yield* rb.run("p")
        expect(ranWith("declared", "A", "B")).toEqual({ A: "no-t", B: "not-x" })
      }),
    )
  })

  it("shows a condition on a block that is not done as waiting, not as taking else", async () => {
    await withEngine(
      COND,
      Effect.gen(function* () {
        const rb = yield* opened
        expect(previewOf(yield* rb.nextRun, "A")).toBe("<Waiting>")
      }),
    )
  })

  it("keeps a sensitive declared output nobody wrote hidden in the preview, where a condition reads it", async () => {
    await withEngine(
      [
        `<Sparse id="s" />`,
        `<Shell id="p" command="secret" env={{ A: ${JSON.stringify("{{ if .outputs.s.secret }}t{{ else }}no-t{{ end }}")} }} />`,
      ].join("\n\n"),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.run("s")
        expect(previewOf(yield* rb.nextRun, "A")).toBe("<Hidden>")
      }),
    )
  })

  it("keeps a field no form has an error: the preview shows it missing and the run fails", async () => {
    probed.clear()
    await withEngine(
      [
        form('<Form id="cfg">', ["- name: name", "  type: string", "  default: x"]),
        `<Shell id="g" command="gone" inputsId="cfg" env={{ A: ${JSON.stringify("{{ if .inputs.gone }}t{{ else }}no-t{{ end }}")} }} />`,
      ].join("\n\n"),
      Effect.gen(function* () {
        const rb = yield* opened
        expect(previewOf(yield* rb.nextRun, "A")).toBe("<Missing>")
        yield* rb.run("g")
        expect(probed.has("gone")).toBe(false)
        const status = yield* rb.status("g")
        expect(status._tag).toBe("Failed")
        expect(status._tag === "Failed" ? status.error.message : "").toBe(
          "A in env: `.inputs.gone` names no field of the forms this block reads (its `inputsId` forms and its own).",
        )
      }),
    )
  })

  it("keeps a plain read of the same value an error: an absent map key waits on EmptyInput, an unwritten output fails the run", async () => {
    probed.clear()
    await withEngine(
      [
        form('<Form id="cfg">', ["- name: tags", "  type: map", "  default: {}"]),
        `<Sparse id="s" />`,
        `<Probe id="key" command="key" inputsId="cfg" env={{ A: "{{ .inputs.tags.env }}" }} />`,
        `<Probe id="out" command="out" env={{ A: "{{ .outputs.s.k }}" }} />`,
      ].join("\n\n"),
      Effect.gen(function* () {
        const rb = yield* opened
        expect(yield* rb.status("key")).toEqual(emptyInput("cfg", "tags.env"))
        yield* rb.run("s")
        yield* rb.run("out")
        expect(probed.has("out")).toBe(false)
        const failed = yield* rb.status("out")
        expect(failed._tag === "Failed" ? failed.error.message : failed._tag).toBe(
          "A in env: `{{ .outputs.s.k }}` names an output block s has not given.",
        )
      }),
    )
  })
})
