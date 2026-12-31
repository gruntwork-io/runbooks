import { describe, expect, expectTypeOf, it } from "bun:test"
import { Context, Effect, Option, Redacted, Result, Schema, Stream } from "effect"
import {
  type Alias,
  BEFORE_TRUST,
  BLOCK_ENV,
  BlockClass,
  BlockId,
  type Choice,
  type CredentialBlock,
  CredentialError,
  type DisplayBlock,
  defineChooser,
  defineCredential,
  defineDisplay,
  defineForm,
  defineLookup,
  defineTask,
  endWithExitCode,
  ifClass,
  ONLY_MARKS_DONE,
  LookupBadRequest,
  LookupFailed,
  PermissionBits,
  MAX_CHECKED_TARGETS,
  MAX_TARGET_CHARS,
  type NestedMarkdownKey,
  nestedMarkdownKey,
  requiredTitle,
  type FormBlock,
  type GitCredentialRef,
  type NestedReference,
  type Notice,
  type PassedViewData,
  type PropError,
  type PropErrors,
  type Question,
  type QuestionInput,
  type ReadViewData,
  type References,
  type RepositoryRef,
  type ResumedCheck,
  RunbookPath,
  type ScriptSource,
  ShowCondition,
  type TaskBlock,
  type TaskEvent,
  TaskFailed,
  type TaskInput,
  TaskLabels,
  type TaskQuestion,
  type TaskReads,
  type TaskValues,
  type Templates,
  type ViewInput,
  writtenTrue,
} from "./contract.ts"
import { type Field, type FieldValue, FormSpec } from "./form.ts"
import { BlockStatus } from "./status.ts"

const NoProps = Schema.Struct({})
const none = { kind: "none" } as const

const UrlProps = Schema.Struct({
  url: Schema.String,
  dependsOn: Schema.optionalKey(BlockId),
  repository: Schema.optionalKey(BlockId),
  envFrom: Schema.optionalKey(Schema.Array(BlockId)),
})

const urlReferences = { dependsOn: "run", repository: "repository", envFrom: "env" } as const

describe("BlockId", () => {
  const decode = Schema.decodeUnknownSync(BlockId)

  it("is the same id with a hyphen or an underscore", () => {
    expect(decode("create-account")).toBe(decode("create_account"))
  })

  it("tells ids apart by case", () => {
    expect(decode("Deploy")).not.toBe(decode("deploy"))
  })

  it("normalizes an id inside a list, so a reference matches its target", () => {
    expect(Schema.decodeUnknownSync(Schema.Array(BlockId))(["a-b", "c"])).toEqual([
      decode("a_b"),
      decode("c"),
    ])
  })

  it("encodes to the form it compares by", () => {
    expect(Schema.encodeSync(BlockId)(decode("create-account"))).toBe("create_account")
  })

  it("refuses an empty id", () => {
    expect(() => decode("")).toThrow()
  })

  it.each(["../x", "x/.", ".", "a b", "a.b", "a/b", "\\x", "é"])(
    "refuses %p, which could name a folder outside its own or another's",
    (written) => {
      expect(() => decode(written)).toThrow("an id is letters, digits, `-` and `_`")
    },
  )
})

describe("ifClass", () => {
  type Block =
    | DisplayBlock<unknown>
    | FormBlock<unknown>
    | TaskBlock<unknown, never, never>
    | CredentialBlock<unknown>

  it("gives a value of that class as it is, and nothing for another class or for no value", () => {
    const given = (value: { readonly class: BlockClass } | undefined) => [
      ifClass(value, "task"),
      ifClass(value, "form"),
    ]
    const task = { class: "task" } as const
    expect(given(task)[0]).toBe(task)
    expect(given(task)).toStrictEqual([task, undefined])
    expect(given(undefined)).toStrictEqual([undefined, undefined])
  })

  it("types it as that class alone, so a member of another class can't be read", () => {
    const reads = (block: Block) => [
      ifClass(block, "task")?.effects,
      // @ts-expect-error A form declares no effects.
      ifClass(block, "form")?.effects,
    ]
    const never = (form: Extract<Block, { readonly class: "form" }>) =>
      // @ts-expect-error A form is never a task.
      ifClass(form, "task")
    const ofTwo = (block: { readonly class: "form" | "credential" }) => ifClass(block, "form")
    expectTypeOf<NonNullable<ReturnType<typeof ofTwo>>["class"]>().toEqualTypeOf<"form">()
    expect([reads, never, ofTwo]).toHaveLength(3)
  })
})

describe("CredentialError's checked targets", () => {
  const targets = (count: number, chars = 20) =>
    Array.from({ length: count }, (_, i) => `${i}`.padEnd(chars, "x"))
  const valid = (checked: NonNullable<CredentialError["checked"]>) => {
    try {
      return (
        new CredentialError({ kind: "accessDenied", message: "Refused.", checked }).checked !==
        undefined
      )
    } catch {
      return false
    }
  }

  it("names at most MAX_CHECKED_TARGETS in each list", () => {
    const unchecked = (count: number) =>
      targets(count).map((target) => ({ target, limit: "count" as const }))
    expect(valid({ refused: targets(MAX_CHECKED_TARGETS), unchecked: [] })).toBe(true)
    expect(valid({ refused: targets(MAX_CHECKED_TARGETS + 1), unchecked: [] })).toBe(false)
    expect(valid({ refused: [], unchecked: unchecked(MAX_CHECKED_TARGETS) })).toBe(true)
    expect(valid({ refused: [], unchecked: unchecked(MAX_CHECKED_TARGETS + 1) })).toBe(false)
  })

  it("names a target of at most MAX_TARGET_CHARS, a DNS name's 253", () => {
    expect(MAX_TARGET_CHARS).toBe(253)
    const [atLimit = "", overLimit = ""] = [
      targets(1, MAX_TARGET_CHARS)[0],
      targets(1, MAX_TARGET_CHARS + 1)[0],
    ]
    expect(valid({ refused: [atLimit], unchecked: [] })).toBe(true)
    expect(valid({ refused: [overLimit], unchecked: [] })).toBe(false)
    expect(valid({ refused: [], unchecked: [{ target: atLimit, limit: "time" }] })).toBe(true)
    expect(valid({ refused: [], unchecked: [{ target: overLimit, limit: "time" }] })).toBe(false)
  })

  it("counts the targets a list left out, only when it left some", () => {
    const full = { refused: targets(MAX_CHECKED_TARGETS), unchecked: [] }
    expect(valid({ ...full, refusedMore: 1, uncheckedMore: 19_990 })).toBe(true)
    expect(valid({ ...full, refusedMore: 0 })).toBe(false)
    expect(valid({ ...full, uncheckedMore: 0 })).toBe(false)
    expect(valid({ ...full, uncheckedMore: 1.5 })).toBe(false)
  })
})

describe("requiredTitle", () => {
  const decode = Schema.decodeUnknownResult(requiredTitle('name it, such as title="Deploy"'))

  it("takes a title with text in it, as written", () => {
    expect(Result.getOrThrow(decode("  Deploy  "))).toBe("  Deploy  ")
  })

  it.each(["", " ", "\t\n"])("refuses %p, saying what to write", (written) => {
    const result = decode(written)
    expect(Result.isFailure(result) && String(result.failure)).toContain(
      'it holds no text: name it, such as title="Deploy"',
    )
  })

  it("refuses a title that is not a string", () => {
    expect(Result.isFailure(decode(42))).toBe(true)
  })
})

describe("TaskLabels", () => {
  const decode = Schema.decodeUnknownResult(TaskLabels)
  const words = { run: "Generate", running: "Generating" }

  it("keeps the words its block gives the button that sends a reset once a run has ended, text only", () => {
    const reset = { ...words, reset: "Clone again" }
    expect(Result.getOrThrow(decode(reset))).toEqual(reset)
    expect(Result.isFailure(decode({ ...words, reset: 1 }))).toBe(true)
  })

  it("keeps the size its block draws its run button at, and refuses one the window has no name for", () => {
    expect(Result.getOrThrow(decode({ ...words, size: "default" }))).toEqual({
      ...words,
      size: "default",
    })
    expect(Result.getOrThrow(decode(words))).toEqual(words)
    expect(Result.isFailure(decode({ ...words, size: "huge" }))).toBe(true)
  })
})

describe("block definitions", () => {
  it("accepts one block of each class", () => {
    const note = defineDisplay({
      name: "Note",
      since: "0.31.0",
      class: "display",
      props: NoProps,
      children: { kind: "markdown" },
      references: {},
    })
    const form = defineForm({
      name: "Form",
      since: "0.31.0",
      class: "form",
      props: NoProps,
      children: none,
      references: {},
      outputs: () => ({}),
      fields: () => Effect.succeed({ fields: [], sections: [] }),
    })
    const task = defineTask({
      name: "Fetch",
      since: "0.31.0",
      class: "task",
      props: UrlProps,
      children: none,
      references: urlReferences,
      effects: ["network"],
      outputs: () => ({ status: { sensitive: false } }),
      run: () => Stream.make({ _tag: "Output", key: "status", value: "200" } as const),
      instruction: (p) => [{ kind: "link", label: "Open", url: p.url }],
    })
    const credential = defineCredential({
      name: "Cloud",
      since: "0.31.0",
      class: "credential",
      props: NoProps,
      children: none,
      references: {},
      effects: ["network", "browser"],
      scope: "cloud",
      provider: "fake",
      envNames: ["CLOUD_TOKEN"],
      outputs: () => ({ account: { sensitive: false } }),
      request: () => ({
        detect: [{ kind: "env", prefix: Option.none() }],
        pins: {},
        requirements: [],
        settings: {},
        methods: Option.none(),
        defaultMethod: Option.none(),
        methodDefaults: {},
      }),
      instruction: () => [],
    })
    expect([note.class, form.class, task.class, credential.class]).toEqual([
      "display",
      "form",
      "task",
      "credential",
    ])
  })
})

describe("what the compiler rejects", () => {
  it("a show condition on a block that is no display block", () => {
    expectTypeOf<"showWhen">().toExtend<keyof DisplayBlock<object>>()
    expectTypeOf<"showWhen">().not.toExtend<keyof TaskBlock<object, never, never>>()
    expectTypeOf<"showWhen">().not.toExtend<keyof FormBlock<object>>()
    expectTypeOf<"showWhen">().not.toExtend<keyof CredentialBlock<object>>()
  })

  it("a question that names no choices it offers, or one its block lacks", () => {
    expectTypeOf<{ subject: string; heading: string; message: string }>().not.toExtend<
      Question<"keep">
    >()
    expectTypeOf<{
      subject: string
      heading: string
      message: string
      choices: readonly ["drop"]
    }>().not.toExtend<Question<"keep">>()
    expectTypeOf<{
      subject: string
      heading: string
      message: string
      choices: readonly ["keep"]
    }>().toExtend<Question<"keep">>()
  })

  it("a form or a display block that declares a machine effect, or a form what it provides", () => {
    expectTypeOf<"effects">().not.toExtend<keyof FormBlock<object>>()
    expectTypeOf<"effects">().not.toExtend<keyof DisplayBlock<object>>()
    expectTypeOf<"provides">().not.toExtend<keyof FormBlock<object>>()
  })

  it("a task whose scripts can be none, with no word for what its run then does", () => {
    type Sources = NonNullable<TaskBlock<object, never, never>["scripts"]>["sources"]
    expectTypeOf<() => []>().not.toExtend<Sources>()
    expectTypeOf<() => typeof ONLY_MARKS_DONE>().toExtend<Sources>()
  })

  it("a repository's folder output with no repository to hold it", () => {
    type Repository = NonNullable<TaskBlock<object, "at", never, "target">["repository"]>
    expectTypeOf<{ readonly output: "at" }>().not.toExtend<Repository>()
    expectTypeOf<{ readonly path: "target"; readonly output: "at" }>().toExtend<Repository>()
    expectTypeOf<"repositoryOutput">().not.toExtend<keyof TaskBlock<object, "at", never>>()
  })

  it("a prop that is a runbook file's path, in a block that never says it reads the file", () => {
    const OnePath = Schema.Struct({ path: RunbookPath })
    const WithPath = Schema.Struct({ path: Schema.optionalKey(RunbookPath) })
    const WithPaths = Schema.Struct({ paths: Schema.Array(RunbookPath) })
    const base = { since: "0.1.0", children: none, references: {} } as const
    const shown = { ...base, name: "Shown", class: "display" } as const
    const asks = {
      ...base,
      name: "Asks",
      class: "form",
      outputs: () => ({}),
      fields: () => Effect.succeed(FormSpec.make({ fields: [], sections: [] })),
    } as const
    const runs = {
      ...base,
      name: "Runs",
      class: "task",
      effects: [],
      outputs: () => ({}),
      run: () => Stream.empty,
      instruction: () => [],
    } as const
    const signsIn = {
      ...base,
      name: "SignsIn",
      class: "credential",
      effects: [],
      scope: "cloud",
      provider: "fake",
      envNames: ["TOKEN"],
      outputs: () => ({}),
      request: () => ({
        detect: [],
        pins: {},
        requirements: [],
        settings: {},
        methods: Option.none(),
        defaultMethod: Option.none(),
        methodDefaults: {},
      }),
      instruction: () => [],
    } as const
    // @ts-expect-error No runbookFiles names the path.
    defineDisplay({ ...shown, props: OnePath })
    // @ts-expect-error No runbookFiles names the path.
    defineDisplay({ ...shown, props: WithPath })
    // @ts-expect-error No runbookFiles names the paths.
    defineDisplay({ ...shown, props: WithPaths })
    // @ts-expect-error No runbookFiles names the path.
    defineForm({ ...asks, props: OnePath })
    // @ts-expect-error No runbookFiles names the path.
    defineForm({ ...asks, props: WithPath })
    // @ts-expect-error No runbookFiles names the paths.
    defineForm({ ...asks, props: WithPaths })
    // @ts-expect-error Neither runbookFiles nor scripts names the path.
    defineTask({ ...runs, props: OnePath })
    // @ts-expect-error Neither runbookFiles nor scripts names the path.
    defineTask({ ...runs, props: WithPath })
    // @ts-expect-error Neither runbookFiles nor scripts names the paths.
    defineTask({ ...runs, props: WithPaths })
    // @ts-expect-error No runbookFiles names the path.
    defineCredential({ ...signsIn, props: OnePath })
    const scripts = () => []
    // @ts-expect-error Only a task's scripts are read.
    defineDisplay({ ...shown, props: OnePath, scripts })
    // @ts-expect-error Only a task's scripts are read.
    defineForm({ ...asks, props: OnePath, scripts })
    // @ts-expect-error Only a task's scripts are read.
    defineCredential({ ...signsIn, props: OnePath, scripts })
    const pathOf = (p: { readonly path?: RunbookPath }) => (p.path === undefined ? [] : [p.path])
    const named = defineForm({ ...asks, props: WithPath, runbookFiles: pathOf })
    expect(defineForm({ ...named, name: "Again" }).name).toBe("Again")
    defineDisplay({ ...shown, props: WithPath, runbookFiles: pathOf })
    defineTask({ ...runs, props: WithPath, runbookFiles: pathOf })
    defineCredential({ ...signsIn, props: WithPath, runbookFiles: pathOf })
    expect(defineDisplay({ ...shown, props: NoProps }).name).toBe("Shown")
    defineForm({ ...asks, props: NoProps })
    defineTask({ ...runs, props: NoProps })
    defineCredential({ ...signsIn, props: NoProps })
    const scripted = defineTask({
      ...runs,
      props: WithPath,
      scripts: {
        sources: (p) => (p.path === undefined ? ONLY_MARKS_DONE : [{ _tag: "File", path: p.path }]),
      },
    })
    expect(scripted.name).toBe("Runs")
  })

  it("an alias of a block with other props, of an alias, of a chooser or of a name, and one that locks a prop its block lacks", () => {
    const shellProps = Schema.Struct({ shell: Schema.String })
    const task = {
      since: "0.1.0",
      class: "task",
      children: none,
      references: {},
      effects: [],
      outputs: () => ({}),
      run: () => Stream.empty,
      instruction: () => [],
    } as const
    const shell = defineTask({ ...task, name: "Shell", props: shellProps })
    const page = defineTask({
      ...task,
      name: "Page",
      props: Schema.Struct({ url: Schema.String }),
    })
    const pick = defineChooser({
      name: "Pick",
      since: "0.1.0",
      variants: [shell],
      choose: () => shell,
    })
    type ShellAlias = Alias<typeof shellProps>
    const bare = { name: "Bash", since: "0.1.0", locked: {} }
    const bash: ShellAlias = { ...bare, of: shell, locked: { shell: "bash" } }
    // @ts-expect-error The block takes other props.
    const otherProps: ShellAlias = { ...bare, of: page }
    // @ts-expect-error An alias is no block.
    const ofAlias: ShellAlias = { ...bare, of: bash }
    // @ts-expect-error A chooser is no block.
    const ofChooser: ShellAlias = { ...bare, of: pick }
    // @ts-expect-error A block's name is no block.
    const ofName: ShellAlias = { ...bare, of: "Shell" }
    // @ts-expect-error The block has no prop of this name.
    const lacks: ShellAlias = { ...bare, of: shell, locked: { url: "x" } }
    expect([otherProps, ofAlias, ofChooser, ofName, lacks]).toHaveLength(5)
  })

  it("words for a run on a block that is no task, or a task's with one of its two words", () => {
    expectTypeOf<"labels">().toExtend<keyof TaskBlock<object, never, never>>()
    expectTypeOf<"labels">().not.toExtend<keyof FormBlock<object>>()
    expectTypeOf<"labels">().not.toExtend<keyof CredentialBlock<object>>()
    type Labels = TaskBlock<object, never, never>["labels"]
    expectTypeOf<() => { run: "Probe"; running: "Probing" }>().toExtend<Labels>()
    expectTypeOf<{ run: "Probe"; running: "Probing" }>().not.toExtend<Labels>()
    expectTypeOf<{ run: "Probe" }>().not.toExtend<TaskLabels>()
    expectTypeOf<{ run: "Probe"; again: "Probe again" }>().not.toExtend<TaskLabels>()
    expectTypeOf<{ run: "Probe"; running: "Probing" }>().toExtend<TaskLabels>()
    expectTypeOf<{
      run: "Probe"
      running: "Probing"
      again: "Probe again"
    }>().toExtend<TaskLabels>()
    expectTypeOf<{ run: "Probe"; running: "Probing"; size: "default" }>().toExtend<TaskLabels>()
    expectTypeOf<{ run: "Probe"; running: "Probing"; reset: 1 }>().not.toExtend<TaskLabels>()
    expectTypeOf<{ run: "Probe"; running: "Probing"; size: "huge" }>().not.toExtend<TaskLabels>()
  })

  it("a message that is no prop the task shows, or not text, or for no status", () => {
    type Props = { readonly done: string; readonly code: string; readonly count: number }
    type Messages = NonNullable<TaskBlock<Props, never, never>["messages"]>
    expectTypeOf<{ success: "done" }>().toExtend<Messages>()
    expectTypeOf<{ success: "count" }>().not.toExtend<Messages>()
    expectTypeOf<{ finished: "done" }>().not.toExtend<Messages>()
    expectTypeOf<"messages">().not.toExtend<keyof FormBlock<Props>>()
    expectTypeOf<"messages">().not.toExtend<keyof CredentialBlock<Props>>()
  })

  it("a run that streams an output the block did not declare", () => {
    type Run = TaskBlock<object, "status", never>["run"]
    expectTypeOf<
      () => Stream.Stream<TaskEvent<"status" | "body">, never, never>
    >().not.toExtend<Run>()
    expectTypeOf<() => Stream.Stream<TaskEvent<"status">, never, never>>().toExtend<Run>()
  })

  it("a branch a run checks out that is no text, or a repository that holds none", () => {
    type Run = TaskBlock<object, never, never>["run"]
    type CheckedOut = { readonly _tag: "CheckedOut"; readonly branch: string }
    expectTypeOf<() => Stream.Stream<CheckedOut, never, never>>().toExtend<Run>()
    expectTypeOf<
      () => Stream.Stream<{ readonly _tag: "CheckedOut"; readonly branch: number }, never, never>
    >().not.toExtend<Run>()
    expectTypeOf<RepositoryRef["branch"]>().toEqualTypeOf<Option.Option<string>>()
    expectTypeOf<TaskInput["envSources"]>().toEqualTypeOf<
      ReadonlyMap<string, BlockId | typeof BLOCK_ENV>
    >()
  })

  it("findings a run gives that are not what its block finds, or from a block that finds nothing", () => {
    type Found = { readonly count: number }
    type Run = TaskBlock<object, never, never, never, never, Found>["run"]
    expectTypeOf<() => Stream.Stream<TaskEvent<never, Found>, never, never>>().toExtend<Run>()
    expectTypeOf<
      () => Stream.Stream<TaskEvent<never, { readonly count: string }>, never, never>
    >().not.toExtend<Run>()
    expectTypeOf<() => Stream.Stream<TaskEvent<never, Found>, never, never>>().not.toExtend<
      TaskBlock<object, never, never>["run"]
    >()
    expectTypeOf<TaskBlock<object, never, never, never, never, Found>["findings"]>().toEqualTypeOf<
      Schema.Codec<Found, Schema.Json> | undefined
    >()
  })

  it("findings whose schema does not encode them as JSON", () => {
    type Findings<F> = NonNullable<TaskBlock<object, never, never, never, never, F>["findings"]>
    expectTypeOf(Schema.Struct({ count: Schema.FiniteFromString })).toExtend<
      Findings<{ readonly count: number }>
    >()
    expectTypeOf(Schema.Struct({ count: Schema.BigInt })).not.toExtend<
      Findings<{ readonly count: bigint }>
    >()
    expectTypeOf(Schema.Struct({ at: Schema.Date })).not.toExtend<Findings<{ readonly at: Date }>>()
  })

  it("a run that reads a path its task did not name", () => {
    const clone = defineTask({
      name: "Clone",
      since: "0.31.0",
      class: "task",
      props: UrlProps,
      children: none,
      references: urlReferences,
      effects: ["repository"],
      outputs: () => ({}),
      paths: () => ({ target: { root: "working", path: "repo" } }),
      repository: { path: "target" },
      run: () => Stream.empty,
      instruction: (p) => [{ kind: "code", language: "bash", code: `git clone ${p.url} repo` }],
    })
    type Input = Parameters<typeof clone.run>[1]
    expectTypeOf<Input["paths"]>().toEqualTypeOf<{ readonly target: string }>()
    expectTypeOf<"elsewhere">().not.toExtend<keyof Input["paths"]>()
    expectTypeOf<"elsewhere">().not.toExtend<NonNullable<typeof clone.repository>>()
  })

  it("an instruction that reads what only a run's I/O makes", () => {
    type Reads = Parameters<TaskBlock<object, never, never, "target">["instruction"]>[1]
    expectTypeOf<keyof Reads>().toEqualTypeOf<
      "values" | "outputs" | "sensitive" | "files" | "fileBytes" | "notDone" | "runbookFolder"
    >()
    expectTypeOf<Reads>().toEqualTypeOf<TaskReads>()
    expectTypeOf<TaskInput<"target">>().toExtend<TaskReads>()
  })

  it("a form value a task gets in clear, in its run, its instruction or its paths", () => {
    type Task = TaskBlock<object, never, never, "target">
    type Entry<M> = M extends ReadonlyMap<string, infer V> ? V : never
    expectTypeOf<Entry<TaskReads["values"]>>().toEqualTypeOf<Redacted.Redacted<FieldValue>>()
    expectTypeOf<ReadonlyMap<string, FieldValue>>().not.toExtend<TaskReads["values"]>()
    expectTypeOf<{ readonly [name: string]: FieldValue }>().not.toExtend<TaskReads["values"]>()
    expectTypeOf<Parameters<Task["run"]>[1]["values"]>().toEqualTypeOf<TaskValues>()
    expectTypeOf<Parameters<Task["instruction"]>[1]["values"]>().toEqualTypeOf<TaskValues>()
    expectTypeOf<Parameters<NonNullable<Task["paths"]>>[1]>().toEqualTypeOf<TaskValues>()
  })

  it("a task that does not provide run, or lists repository, and a display block that provides anything", () => {
    type TaskProvides = NonNullable<TaskBlock<object, never, never>["provides"]>
    expectTypeOf<readonly ["values", "env"]>().toExtend<TaskProvides>()
    expectTypeOf<readonly ["run"]>().not.toExtend<TaskProvides>()
    expectTypeOf<readonly ["repository"]>().not.toExtend<TaskProvides>()
    expectTypeOf<"provides">().not.toExtend<keyof ReturnType<typeof defineDisplay<object>>>()
  })

  it("a credential block that does not provide env, or lists git-credential", () => {
    expectTypeOf<"provides">().not.toExtend<keyof CredentialBlock<object>>()
  })

  it("a credential block that does not name the variables its provider sets", () => {
    type Declared = Pick<CredentialBlock<object>, "envNames">
    expectTypeOf<{ provider: "aws" }>().not.toExtend<Declared>()
    expectTypeOf<{ envNames: readonly ["AWS_ACCESS_KEY_ID"] }>().toExtend<Declared>()
  })

  it("a function allowed before trust that asks for a service", () => {
    class Disk extends Context.Service<Disk, { readonly read: Effect.Effect<string> }>()("Disk") {}
    type FormFields = FormBlock<object>["fields"]
    type TaskFields = NonNullable<TaskBlock<object, never, Disk>["fields"]>
    expectTypeOf<() => Effect.Effect<FormSpec, PropErrors, Disk>>().not.toExtend<FormFields>()
    expectTypeOf<() => Effect.Effect<FormSpec, PropErrors, Disk>>().not.toExtend<TaskFields>()
    expectTypeOf<() => Effect.Effect<FormSpec, PropErrors>>().toExtend<FormFields>()
    expectTypeOf<() => Effect.Effect<FormSpec, PropError>>().not.toExtend<FormFields>()
    expectTypeOf<
      () => Effect.Effect<FormSpec, ReadonlyArray<PropError>>
    >().not.toExtend<FormFields>()
    expectTypeOf<() => Stream.Stream<TaskEvent<never>, never, Disk>>().toExtend<
      TaskBlock<object, never, Disk>["run"]
    >()
  })

  it("a capability alone on a prop that cannot name a block", () => {
    type Refs = References<typeof UrlProps.Type>
    expectTypeOf(urlReferences).toExtend<Refs>()
    expectTypeOf<typeof urlReferences & { url: "run" }>().not.toExtend<Refs>()
  })

  it("a task's reference under a name that is none of its props", () => {
    const fetch = {
      name: "Fetch",
      since: "0.31.0",
      class: "task",
      props: UrlProps,
      children: none,
      effects: ["network"],
      outputs: () => ({}),
      run: () => Stream.empty,
      instruction: () => [],
    } as const
    defineTask({ ...fetch, references: urlReferences })
    defineTask({
      ...fetch,
      references: {
        ...urlReferences,
        // @ts-expect-error The block has no prop of this name, so it names no block.
        repo: "repository",
      },
    })
  })

  it("a prop that names a block, left out of the block's references", () => {
    const Props = Schema.Struct({
      title: Schema.optionalKey(Schema.String),
      repository: BlockId,
      source: Schema.optionalKey(BlockId),
      after: Schema.Array(BlockId),
    })
    type Refs = References<typeof Props.Type>
    expectTypeOf<{ repository: "repository"; source: "run"; after: "run" }>().toExtend<Refs>()
    expectTypeOf({}).not.toExtend<Refs>()
    expectTypeOf<{ source: "run"; after: "run" }>().not.toExtend<Refs>()
    expectTypeOf<{ repository: "repository"; after: "run" }>().not.toExtend<Refs>()
    expectTypeOf<{ repository: "repository"; source: "run" }>().not.toExtend<Refs>()
    expectTypeOf<{
      repository: NestedReference<BlockId>
      source: "run"
      after: "run"
    }>().toExtend<Refs>()
    expectTypeOf<{
      references: { source: "run"; after: "run" }
    }>().not.toExtend<Pick<TaskBlock<typeof Props.Type, never, never>, "references">>()
    type Props = typeof Props.Type
    expectTypeOf({}).not.toExtend<FormBlock<Props>["references"]>()
    expectTypeOf({}).not.toExtend<CredentialBlock<Props>["references"]>()
    expectTypeOf({}).toExtend<References<{ readonly title?: string }>>()
    expectTypeOf({}).toExtend<DisplayBlock<Props>["references"]>()
  })

  it("a nested reference whose ids are not block ids, or whose capability is not one", () => {
    const SourcesProps = Schema.Struct({
      url: Schema.String,
      dependsOn: Schema.optionalKey(BlockId),
      sources: Schema.optionalKey(Schema.Array(Schema.Struct({ block: BlockId }))),
    })
    type Sources = NonNullable<typeof SourcesProps.Type.sources>
    type Refs = References<typeof SourcesProps.Type>
    type DependsOnListed = { dependsOn: "run" }
    const ids = (sources: Sources) => sources.map((source) => source.block)
    expectTypeOf<
      DependsOnListed & { sources: { capability: "run"; ids: typeof ids } }
    >().toExtend<Refs>()
    expectTypeOf<DependsOnListed & { url: { capability: "run"; ids: () => [] } }>().toExtend<Refs>()
    expectTypeOf<DependsOnListed & { sources: "run" }>().not.toExtend<Refs>()
    expectTypeOf<DependsOnListed & { sources: { capability: "run" } }>().not.toExtend<Refs>()
    expectTypeOf<
      DependsOnListed & { sources: { capability: "run"; ids: () => ReadonlyArray<string> } }
    >().not.toExtend<Refs>()
    expectTypeOf<
      DependsOnListed & { sources: { capability: "read"; ids: typeof ids } }
    >().not.toExtend<Refs>()
    expectTypeOf<Parameters<NonNullable<Refs["sources"]>["ids"]>[0]>().toEqualTypeOf<Sources>()
    type DependsOn = Extract<NonNullable<Refs["dependsOn"]>, NestedReference<BlockId>>
    expectTypeOf<Parameters<DependsOn["ids"]>[0]>().toEqualTypeOf<BlockId>()
  })

  it("a run told that its PATH is the one from before, or a resumed run's check that says anything but gone or changed, each with a notice", () => {
    expectTypeOf<"pathNotRead">().not.toExtend<keyof TaskInput>()
    type Check = NonNullable<TaskBlock<object, never, never>["checkResumed"]>
    expectTypeOf<ReturnType<Check>>().toEqualTypeOf<
      Effect.Effect<Option.Option<ResumedCheck>, never, never>
    >()
    expectTypeOf<ResumedCheck["_tag"]>().toEqualTypeOf<"Gone" | "Changed">()
    expectTypeOf<Notice>().not.toExtend<ResumedCheck>()
    expectTypeOf<Notice>().toEqualTypeOf<{ readonly heading: string; readonly message: string }>()
  })

  it("a choice only a person gives that says what it does, another that doesn't, or a question with none", () => {
    expectTypeOf<{ key: "wipe"; label: "Wipe"; personOnly: true }>().toExtend<Choice<"wipe">>()
    expectTypeOf<{ key: "keep"; label: "Keep"; does: "It keeps it." }>().toExtend<Choice<"keep">>()
    expectTypeOf<{
      key: "wipe"
      label: "Wipe"
      personOnly: true
      does: "It wipes it."
    }>().not.toExtend<Choice<"wipe">>()
    expectTypeOf<{ key: "keep"; label: "Keep" }>().not.toExtend<Choice<"keep">>()
    type Choices = TaskQuestion<object, never, "keep", never>["choices"]
    expectTypeOf<readonly []>().not.toExtend<Choices>()
  })

  it("a choice an agent's approval gives that does more than its block, or one that does more than push", () => {
    expectTypeOf({
      key: "seed",
      label: "Seed",
      personOnly: true,
      effects: ["push"],
    } as const).toExtend<Choice<"seed">>()
    expectTypeOf({
      key: "seed",
      label: "Seed",
      does: "It pushes a first commit.",
      effects: ["push"],
    } as const).not.toExtend<Choice<"seed">>()
    expectTypeOf({
      key: "seed",
      label: "Seed",
      personOnly: true,
      effects: ["process"],
    } as const).not.toExtend<Choice<"seed">>()
    expectTypeOf({
      key: "seed",
      label: "Seed",
      personOnly: true,
      effects: [],
    } as const).not.toExtend<Choice<"seed">>()
  })

  it("a question that offers a choice its block doesn't, or none", () => {
    expectTypeOf<{
      subject: "/w/repo"
      heading: "There"
      message: "It is."
      choices: readonly ["keep"]
    }>().toExtend<Question<"keep" | "wipe">>()
    expectTypeOf<{
      subject: "/w/repo"
      heading: "There"
      message: "It is."
      choices: readonly ["seed"]
    }>().not.toExtend<Question<"keep" | "wipe">>()
    expectTypeOf<{
      subject: "/w/repo"
      heading: "There"
      message: "It is."
      choices: readonly []
    }>().not.toExtend<Question<"keep" | "wipe">>()
  })

  it("a run told a choice its question doesn't offer, or a question that reads a path its task did not name", () => {
    const clone = defineTask({
      name: "Clone",
      since: "0.31.0",
      class: "task",
      props: UrlProps,
      children: none,
      references: urlReferences,
      effects: ["repository"],
      outputs: () => ({}),
      paths: () => ({ target: { root: "working", path: "repo" } }),
      question: {
        choices: [
          { key: "delete", label: "Delete", personOnly: true, destructive: true },
          { key: "use", label: "Use", does: "It uses the folder there." },
        ],
        ask: (_p, input) => {
          expectTypeOf(input.paths).toEqualTypeOf<{ readonly target: string }>()
          return Effect.succeed(
            Option.some({
              subject: input.paths.target,
              heading: "There",
              message: "It is.",
              choices: ["delete", "use"] as const,
            }),
          )
        },
      },
      run: () => Stream.empty,
      instruction: () => [],
    })
    type Input = Parameters<typeof clone.run>[1]
    expectTypeOf<Input["answer"]>().toEqualTypeOf<Option.Option<"delete" | "use">>()
    type Ask = NonNullable<typeof clone.question>["ask"]
    expectTypeOf<Parameters<Ask>[1]>().toEqualTypeOf<QuestionInput<"target">>()
    expectTypeOf<"elsewhere">().not.toExtend<keyof QuestionInput<"target">["paths"]>()
    expectTypeOf<TaskInput["answer"]>().toEqualTypeOf<Option.Option<string>>()
    expectTypeOf<"existingFolder">().not.toExtend<keyof TaskInput>()
    expectTypeOf<"makesRepository">().not.toExtend<keyof TaskBlock<object, never, never>>()
    expectTypeOf({
      key: "drop",
      label: "Drop",
      does: "It drops the folder.",
      destructive: true,
    } as const).not.toExtend<Choice<"drop">>()
    expectTypeOf({
      key: "drop",
      label: "Drop",
      personOnly: true,
      destructive: true,
    } as const).toExtend<Choice<"drop">>()
  })

  it("a run that reads a block its task names in no prop, or reads a required prop's as maybe none", () => {
    const PullProps = Schema.Struct({
      title: Schema.optionalKey(Schema.String),
      repository: BlockId,
      gitAuthId: Schema.optionalKey(BlockId),
    })
    const pull = defineTask({
      name: "Pull",
      since: "0.31.0",
      class: "task",
      props: PullProps,
      children: none,
      references: { repository: "repository", gitAuthId: "git-credential" },
      effects: ["network"],
      outputs: () => ({}),
      run: (_p, input) => {
        expectTypeOf(input.repository).toEqualTypeOf<RepositoryRef>()
        return Stream.empty
      },
      instruction: () => [],
    })
    type Input = Parameters<typeof pull.run>[1]
    expectTypeOf<Input["repository"]>().toEqualTypeOf<RepositoryRef>()
    expectTypeOf<Option.Option<RepositoryRef>>().not.toExtend<Input["repository"]>()
    expectTypeOf<Pick<Input, "gitCredential">>().toEqualTypeOf<{
      readonly gitCredential?: GitCredentialRef
    }>()
    const fetch = defineTask({
      name: "Fetch",
      since: "0.31.0",
      class: "task",
      props: UrlProps,
      children: none,
      references: urlReferences,
      effects: ["network"],
      outputs: () => ({}),
      run: () => Stream.empty,
      instruction: () => [],
    })
    type FetchInput = Parameters<typeof fetch.run>[1]
    expectTypeOf<Pick<FetchInput, "repository">>().toEqualTypeOf<{
      readonly repository?: RepositoryRef
    }>()
    expectTypeOf<"gitCredential">().not.toExtend<keyof FetchInput>()
    defineTask({
      name: "Say",
      since: "0.31.0",
      class: "task",
      props: Schema.Struct({ after: Schema.optionalKey(BlockId) }),
      children: none,
      references: { after: "run" },
      effects: [],
      outputs: () => ({}),
      run: (_p, input) => {
        // @ts-expect-error A task that names no repository block gets no repository.
        expectTypeOf(input.repository).not.toBeNever()
        // @ts-expect-error A task that names no git credential block gets no git credential.
        expectTypeOf(input.gitCredential).not.toBeNever()
        return Stream.empty
      },
      instruction: () => [],
    })
    expectTypeOf<"repository" | "gitCredential">().not.toExtend<keyof TaskInput>()
    expectTypeOf<"repository">().not.toExtend<keyof TaskInput<"target">>()
  })

  it("a required prop that names a git credential block", () => {
    const PushProps = Schema.Struct({ gitAuthId: BlockId })
    const push = {
      name: "Push",
      since: "0.31.0",
      class: "task",
      props: PushProps,
      children: none,
      references: { gitAuthId: "git-credential" },
      effects: ["network"],
      outputs: () => ({}),
      run: () => Stream.empty,
      instruction: () => [],
    } as const
    // Its block's values may hold no credential, and the run then uses the environment's tokens.
    // @ts-expect-error A required prop can't name a git credential block.
    defineTask(push)
    const optional = defineTask({
      ...push,
      props: Schema.Struct({ gitAuthId: Schema.optionalKey(BlockId) }),
    })
    expectTypeOf<Pick<Parameters<typeof optional.run>[1], "gitCredential">>().toEqualTypeOf<{
      readonly gitCredential?: GitCredentialRef
    }>()
  })

  it("a repository or a git credential named by a list of blocks, or inside a prop", () => {
    const ListProps = Schema.Struct({ after: Schema.optionalKey(Schema.Array(BlockId)) })
    type ListRefs = References<typeof ListProps.Type>
    expectTypeOf<{ after: "run" }>().toExtend<ListRefs>()
    expectTypeOf<{ after: "repository" }>().not.toExtend<ListRefs>()
    expectTypeOf<{ after: "git-credential" }>().not.toExtend<ListRefs>()
    type Nested = NestedReference<{ readonly from: BlockId }>
    const ids = (value: { readonly from: BlockId }) => [value.from]
    expectTypeOf({ capability: "run", ids } as const).toExtend<Nested>()
    expectTypeOf({ capability: "repository", ids } as const).not.toExtend<Nested>()
    expectTypeOf({ capability: "git-credential", ids } as const).not.toExtend<Nested>()
  })

  it("a question's check that asks for a service its block doesn't, or answers with anything but a question", () => {
    class Disk extends Context.Service<Disk, { readonly read: Effect.Effect<string> }>()("Disk") {}
    type Ask = TaskQuestion<object, never, "keep", never>["ask"]
    expectTypeOf<
      () => Effect.Effect<Option.Option<Question<"keep">>, never, Disk>
    >().not.toExtend<Ask>()
    expectTypeOf<() => Effect.Effect<Option.Option<Question<"keep">>, never, Disk>>().toExtend<
      TaskQuestion<object, never, "keep", Disk>["ask"]
    >()
    expectTypeOf<
      () => Effect.Effect<Option.Option<Question<"keep">>, Error, never>
    >().not.toExtend<Ask>()
    expectTypeOf<
      () => Effect.Effect<Option.Option<{ heading: string }>, never, never>
    >().not.toExtend<Ask>()
  })

  it("a shown prop the block does not have, and a markdown one it does not show or that is not text", () => {
    type Props = typeof UrlProps.Type
    type Shown = NonNullable<FormBlock<Props, "url" | "envFrom">["shown"]>
    expectTypeOf<{ props: readonly ["url", "envFrom"] }>().toExtend<Shown>()
    expectTypeOf<{ props: readonly ["url"]; markdown: readonly ["url"] }>().toExtend<Shown>()
    expectTypeOf<{ props: readonly ["dependsOn"] }>().not.toExtend<Shown>()
    expectTypeOf<{
      props: readonly ["url"]
      markdown: readonly ["dependsOn"]
    }>().not.toExtend<Shown>()
    expectTypeOf<{
      props: readonly ["envFrom"]
      markdown: readonly ["envFrom"]
    }>().not.toExtend<Shown>()
    expectTypeOf<
      NonNullable<TaskBlock<Props, never, never, never, "url">["shown"]>
    >().toEqualTypeOf<NonNullable<FormBlock<Props, "url">["shown"]>>()
    const form = defineForm({
      name: "Form",
      since: "0.31.0",
      class: "form",
      props: UrlProps,
      children: none,
      references: urlReferences,
      outputs: () => ({}),
      fields: () => Effect.succeed({ fields: [], sections: [] }),
      shown: { props: ["url"], markdown: ["url"] },
    })
    expectTypeOf(form).toEqualTypeOf<FormBlock<Props, "url">>()
    expectTypeOf<{ props: ["url"] }>().not.toExtend<NonNullable<DisplayBlock<Props>["shown"]>>()
    expectTypeOf<"shown">().not.toExtend<keyof CredentialBlock<Props>>()
  })

  it("markdown nested in a prop the block does not show, or read from a value it is not", () => {
    type Props = typeof UrlProps.Type
    type Shown = NonNullable<FormBlock<Props, "url" | "envFrom">["shown"]>
    const texts = () => ({})
    expectTypeOf<{
      props: readonly ["envFrom"]
      nestedMarkdown: {
        envFrom: (ids: ReadonlyArray<BlockId>) => { readonly [key: string]: string }
      }
    }>().toExtend<Shown>()
    expectTypeOf<{
      props: readonly ["url"]
      nestedMarkdown: { dependsOn: typeof texts }
    }>().not.toExtend<NonNullable<FormBlock<Props, "url">["shown"]>>()
    expectTypeOf<{
      props: readonly ["envFrom"]
      nestedMarkdown: { envFrom: (value: number) => { readonly [key: string]: string } }
    }>().not.toExtend<Shown>()
    expectTypeOf<{
      props: readonly ["envFrom"]
      nestedMarkdown: { envFrom: () => { readonly [key: string]: number } }
    }>().not.toExtend<Shown>()
  })

  it("view data on a credential block, or a read that fails, gives what its schema does not, or asks a service its block does not", () => {
    class Disk extends Context.Service<Disk, { readonly list: Effect.Effect<string> }>()("Disk") {}
    type Listed = { readonly folders: ReadonlyArray<string> }
    expectTypeOf<"viewData">().toExtend<keyof DisplayBlock<object>>()
    expectTypeOf<"viewData">().toExtend<keyof FormBlock<object>>()
    expectTypeOf<"viewData">().toExtend<keyof TaskBlock<object, never, never>>()
    expectTypeOf<"viewData">().not.toExtend<keyof CredentialBlock<object>>()
    type Of = NonNullable<FormBlock<object, never, Listed, Disk>["viewData"]>
    expectTypeOf<Of>().toEqualTypeOf<
      ReadViewData<object, Listed, Disk> | PassedViewData<object, Listed>
    >()
    expectTypeOf<
      NonNullable<TaskBlock<object, never, Disk, never, never, never, string, Listed>["viewData"]>
    >().toEqualTypeOf<ReadViewData<object, Listed, Disk>>()
    type Read = ReadViewData<object, Listed, Disk>["read"]
    const listed = { folders: ["prod"] }
    expectTypeOf<() => Effect.Effect<Listed, never, Disk>>().toExtend<Read>()
    expectTypeOf<() => Effect.Effect<Listed>>().toExtend<Read>()
    expectTypeOf<() => Effect.Effect<Listed, TaskFailed, Disk>>().not.toExtend<Read>()
    expectTypeOf<() => Effect.Effect<{ readonly folders: number }>>().not.toExtend<Read>()
    class Network extends Context.Service<Network, { readonly get: Effect.Effect<string> }>()(
      "Network",
    ) {}
    expectTypeOf<() => Effect.Effect<Listed, never, Network>>().not.toExtend<Read>()
    expectTypeOf(Effect.succeed(listed)).toExtend<ReturnType<Read>>()
    expectTypeOf(Schema.Struct({ folders: Schema.Array(Schema.String) })).toExtend<Of["schema"]>()
    expectTypeOf(Schema.Struct({ at: Schema.Date })).not.toExtend<
      ReadViewData<object, { readonly at: Date }, never>["schema"]
    >()
  })

  it("a value a read of view data gets in clear, a secret it could hand every client", () => {
    expectTypeOf<ViewInput["values"]>().toEqualTypeOf<ReadonlyMap<string, FieldValue>>()
    expectTypeOf<ViewInput["outputs"]>().toEqualTypeOf<
      ReadonlyMap<BlockId, ReadonlyMap<string, string>>
    >()
    expectTypeOf<TaskValues>().not.toExtend<ViewInput["values"]>()
    expectTypeOf<ViewInput>().not.toHaveProperty("env")
  })

  it("a display that reads its view data and does not name the props it keeps as written, if only as []", () => {
    type Props = { readonly text: string; readonly file: string }
    type Base = Omit<DisplayBlock<Props>, "viewData" | "templates">
    type Reads = Base & {
      readonly viewData: ReadViewData<Props, { readonly text: string }, never>
    }
    type Passes = Base & {
      readonly viewData: PassedViewData<Props, { readonly text: string }>
    }
    expectTypeOf<Passes>().toExtend<DisplayBlock<Props, { readonly text: string }>>()
    expectTypeOf<Reads>().not.toExtend<DisplayBlock<Props, { readonly text: string }>>()
    expectTypeOf<Reads & { readonly templates: {} }>().toExtend<
      DisplayBlock<Props, { readonly text: string }>
    >()
    expectTypeOf<Reads & { readonly templates: { readonly text: "boilerplate" } }>().toExtend<
      DisplayBlock<Props, { readonly text: string }>
    >()
    expectTypeOf<Reads & { readonly templates: { readonly nope: "boilerplate" } }>().not.toExtend<
      DisplayBlock<Props, { readonly text: string }>
    >()
    expectTypeOf<Base>().toExtend<DisplayBlock<Props>>()
    expectTypeOf<Base & { readonly templates: { readonly text: "boilerplate" } }>().toExtend<
      DisplayBlock<Props>
    >()
  })

  it("a template in a prop that does not hold text, or in a form", () => {
    type Props = { readonly text: string; readonly count: number }
    type Declared = NonNullable<TaskBlock<Props, never, never>["templates"]>
    expectTypeOf<{ readonly text: "runbooks" }>().toExtend<Declared>()
    expectTypeOf<{ readonly count: "runbooks" }>().not.toExtend<Declared>()
    // @ts-expect-error No prop is called texts, which a constant passed by name would hide.
    ;({ text: "runbooks", texts: "runbooks" }) as const satisfies Templates<Props>
    expectTypeOf<"templates">().not.toExtend<keyof FormBlock<Props>>()
  })

  it("a script in a prop that does not hold text", () => {
    type Source = ScriptSource<typeof UrlProps.Type>
    expectTypeOf<{ readonly _tag: "Prop"; readonly prop: "url" }>().toExtend<Source>()
    expectTypeOf<{ readonly _tag: "Prop"; readonly prop: "envFrom" }>().not.toExtend<Source>()
    expectTypeOf<{ readonly _tag: "Prop"; readonly prop: "nope" }>().not.toExtend<Source>()
    expectTypeOf<{ readonly _tag: "File"; readonly path: string }>().not.toExtend<Source>()
    expectTypeOf<{ readonly _tag: "File"; readonly path: RunbookPath }>().toExtend<Source>()
  })

  it("an alias that locks a prop's decoded value, not the value as an author writes it", () => {
    const Counted = Schema.Struct({ count: Schema.optionalKey(Schema.NumberFromString) })
    type Locked = Alias<typeof Counted>["locked"]
    expectTypeOf<{ readonly count: "3" }>().toExtend<Locked>()
    expectTypeOf<{ readonly count: 3 }>().not.toExtend<Locked>()
  })
})

describe("nestedMarkdownKey", () => {
  it("is the prop's name, a dot and the block's key, which no prop's name is", () => {
    type Props = typeof UrlProps.Type
    expect(nestedMarkdownKey<Props>("envFrom", "0.install")).toBe("envFrom.0.install")
    expectTypeOf(nestedMarkdownKey<Props>("url", "a")).toEqualTypeOf<NestedMarkdownKey<Props>>()
    expectTypeOf<"url">().not.toExtend<NestedMarkdownKey<Props>>()
    expectTypeOf<"nope.a">().not.toExtend<NestedMarkdownKey<Props>>()
  })
})

describe("writtenTrue", () => {
  it("reads a boolean prop as a chooser may: true as a bare prop, {true} or the text", () => {
    expect([true, "true"].map(writtenTrue)).toEqual([true, true])
    expect(
      [false, "false", undefined, "True", "yes", 1, "{{ .inputs.write }}"].map(writtenTrue),
    ).toEqual([false, false, false, false, false, false, false])
  })
})

describe("BEFORE_TRUST", () => {
  it("lets the engine call every function a block declares before trust, but the six that get services: checkResumed, a question's ask, view data's read, a lookup's answer, run and renderOutput", () => {
    const afterTrust = Object.entries(BEFORE_TRUST).filter(([, allowed]) => !allowed)
    expect(afterTrust.map(([name]) => name)).toEqual([
      "checkResumed",
      "ask",
      "read",
      "answer",
      "run",
      "renderOutput",
    ])
  })
})

describe("defineLookup", () => {
  const lookup = defineLookup({
    does: "list the toy's things",
    request: Schema.Struct({ owner: Schema.String, limit: Schema.optionalKey(Schema.Int) }),
    reply: Schema.Struct({ names: Schema.Array(Schema.String), at: Schema.DateTimeUtcFromString }),
    answer: (_p: unknown, _input, request) =>
      request.owner === "gone"
        ? Effect.fail(new LookupFailed({ message: "There is no such owner." }))
        : Effect.succeed({
            names: [request.owner],
            at: Schema.decodeSync(Schema.DateTimeUtcFromString)("2026-12-05T00:00:00.000Z"),
          }),
  })
  const input = { gitCredential: Option.none(), repository: Option.none() }
  const answer = (request: Schema.Json) =>
    Effect.runPromise(Effect.result(lookup.answer({}, input, request)))

  it("decodes the request with its schema and gives the reply encoded with its own, as JSON", async () => {
    expect(await answer({ owner: "acme" })).toEqual(
      Result.succeed({ names: ["acme"], at: "2026-12-05T00:00:00.000Z" }),
    )
  })

  it("tells a request its schema refuses (LookupBadRequest) from a failure of the lookup itself (LookupFailed)", async () => {
    const bad = await answer({ owner: 4 })
    expect(Result.isFailure(bad) && bad.failure).toBeInstanceOf(LookupBadRequest)
    const missing = await answer({})
    expect(Result.isFailure(missing) && missing.failure).toBeInstanceOf(LookupBadRequest)
    expect(await answer({ owner: "gone" })).toEqual(
      Result.fail(new LookupFailed({ message: "There is no such owner." })),
    )
  })

  it("fails the lookup, quoting nothing of the reply, when the block's reply is no value its schema encodes", async () => {
    const wrong = defineLookup({
      does: "answer what its schema refuses",
      request: Schema.Struct({}),
      reply: Schema.Struct({ count: Schema.Int }),
      answer: (_p: unknown) => Effect.succeed({ count: 1.5 }),
    })
    const failed = await Effect.runPromise(Effect.result(wrong.answer({}, input, {})))
    expect(failed).toEqual(
      Result.fail(new LookupFailed({ message: "The lookup's answer doesn't fit its own schema." })),
    )
  })
})

describe("the exit-code table", () => {
  const end = (exitCode: number) =>
    Effect.runPromise(Effect.result(Stream.runCollect(endWithExitCode(exitCode))))

  it("succeeds on 0, warns on 2 and fails on any other code, with the code", async () => {
    expect(await end(0)).toEqual(Result.succeed([]))
    const warned = await end(2)
    expect(Result.isSuccess(warned) && warned.success).toEqual([
      { _tag: "ExitWarning", exitCode: 2 },
    ])
    for (const exitCode of [1, 3, 126, 127, 130, 255, -1]) {
      const failed = await end(exitCode)
      expect(Result.isFailure(failed) && failed.failure).toMatchObject({
        _tag: "TaskFailed",
        exitCode,
      })
    }
  })
})

describe("ShowCondition", () => {
  const decode = Schema.decodeUnknownResult(ShowCondition)

  it("reads a run's ending or an output's value, its block's id normalized", () => {
    expect(decode({ _tag: "Result", block: "check-plan", endings: ["warn", "fail"] })).toEqual(
      Result.succeed({
        _tag: "Result",
        block: Schema.decodeSync(BlockId)("check_plan"),
        endings: ["warn", "fail"],
      }),
    )
    expect(
      decode({
        _tag: "Output",
        block: "git-auth",
        key: "GIT_PROVIDER",
        values: ["gitlab"],
        negate: true,
        whenUnknown: "hide",
      }),
    ).toEqual(
      Result.succeed({
        _tag: "Output",
        block: Schema.decodeSync(BlockId)("git_auth"),
        key: "GIT_PROVIDER",
        values: ["gitlab"],
        negate: true,
        whenUnknown: "hide",
      }),
    )
  })

  it("refuses a condition that could never hold or that names no ending it knows", () => {
    for (const condition of [
      { _tag: "Result", block: "c", endings: [] },
      { _tag: "Result", block: "c", endings: ["cancelled"] },
      { _tag: "Output", block: "c", key: "K", values: [], negate: false, whenUnknown: "show" },
      { _tag: "Output", block: "c", key: "K", values: ["a"], negate: false, whenUnknown: "maybe" },
      { _tag: "Output", block: "a.b", key: "K", values: ["a"], negate: false, whenUnknown: "show" },
    ])
      expect(Result.isFailure(decode(condition))).toBe(true)
  })
})

describe("closed sets", () => {
  it("decode only their members", () => {
    expect(Schema.decodeUnknownSync(BlockClass)("task")).toBe("task")
    expect(() => Schema.decodeUnknownSync(BlockClass)("workspace")).toThrow()
    expectTypeOf<BlockClass>().toEqualTypeOf<"display" | "form" | "task" | "credential">()
  })
})

describe("PermissionBits", () => {
  it("holds a mode's permissions and refuses the bits for its type", () => {
    expect(Number(PermissionBits.make(0o777))).toBe(0o777)
    expect(() => PermissionBits.make(0o1000)).toThrow()
    expect(() => PermissionBits.make(-1)).toThrow()
  })
})

describe("FormSpec", () => {
  it("decodes a field and rejects an unknown type", () => {
    const field: Field = {
      name: "Region",
      type: "enum",
      description: "Where to deploy",
      default: "us-east-1",
      required: true,
      options: { _tag: "Listed", values: ["us-east-1", "eu-west-1"] },
      validations: [{ kind: "required" }],
      sensitive: false,
      locked: false,
      hidden: false,
    }
    const spec = Schema.decodeUnknownSync(FormSpec)({ fields: [field], sections: [] })
    expect(spec.fields[0]).toEqual(field)
    expect(() =>
      Schema.decodeUnknownSync(FormSpec)({ fields: [{ ...field, type: "date" }], sections: [] }),
    ).toThrow()
  })

  it("lists each section once, in order, saying whether it starts folded; each field names its own", () => {
    const field = (name: string, section?: string) => ({
      name,
      type: "string",
      description: "",
      required: false,
      validations: [],
      sensitive: false,
      locked: false,
      hidden: false,
      ...(section === undefined ? {} : { section }),
    })
    const written = {
      fields: [field("name"), field("memory", "Advanced"), field("timeout", "Advanced")],
      sections: [{ name: "Advanced", collapsed: true }],
    }
    expect(Schema.decodeUnknownSync(FormSpec)(written).sections).toEqual(written.sections)
    const listing = [{ name: "Advanced", fields: ["memory"], collapsed: true }]
    expect(Schema.decodeUnknownSync(FormSpec)({ ...written, sections: listing }).sections).toEqual(
      written.sections,
    )
    expect(() =>
      Schema.decodeUnknownSync(FormSpec)({ ...written, sections: [{ name: "Advanced" }] }),
    ).toThrow(/at \["sections"\]\[0\]\["collapsed"\]/)
  })
})

describe("BlockStatus", () => {
  it("round-trips a failed status through its encoded form", () => {
    const status: BlockStatus = {
      _tag: "Failed",
      error: new TaskFailed({ message: "exit 1", exitCode: 1 }),
    }
    const encoded = Schema.encodeSync(BlockStatus)(status)
    expect(JSON.parse(JSON.stringify(encoded))).toEqual({
      _tag: "Failed",
      error: { _tag: "TaskFailed", message: "exit 1", exitCode: 1 },
    })
    const decoded = Schema.decodeUnknownSync(BlockStatus)(JSON.parse(JSON.stringify(encoded)))
    expect(decoded._tag === "Failed" && decoded.error instanceof TaskFailed).toBe(true)
  })

  it("round-trips a run that failed for a block's credential, its block and kind with it, and refuses a kind it doesn't know", () => {
    const git = { block: Schema.decodeSync(BlockId)("git"), kind: "expired" } as const
    const status: BlockStatus = {
      _tag: "Failed",
      error: new TaskFailed({ message: "The sign-in at git expired.", credential: git }),
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(BlockStatus)(status)))
    expect(wire.error.credential).toEqual({ block: "git", kind: "expired" })
    const decoded = Schema.decodeUnknownSync(BlockStatus)(wire)
    const credential =
      decoded._tag === "Failed" && decoded.error._tag === "TaskFailed"
        ? decoded.error.credential
        : undefined
    expect(credential).toEqual(git)
    expect(() =>
      Schema.decodeUnknownSync(BlockStatus)({
        ...wire,
        error: { ...wire.error, credential: { block: "git", kind: "stale" } },
      }),
    ).toThrow(/\["credential"\]\["kind"\]/)
  })

  it("decodes a credential failure's block as a block id: normalized, and refused when it is no id", () => {
    const failed = (block: string) => ({
      _tag: "Failed",
      error: { _tag: "TaskFailed", message: "m", credential: { block, kind: "expired" } },
    })
    const decoded = Schema.decodeUnknownSync(BlockStatus)(failed("git-auth"))
    expect(
      decoded._tag === "Failed" && decoded.error._tag === "TaskFailed"
        ? decoded.error.credential?.block
        : undefined,
    ).toBe(Schema.decodeSync(BlockId)("git_auth"))
    for (const block of ["", "../git", "git auth", "git.auth"])
      expect(() => Schema.decodeUnknownSync(BlockStatus)(failed(block))).toThrow(
        /\["credential"\]\["block"\]/,
      )
  })

  it("reads back whole why a run never started, and a run saved without saying so", () => {
    const saved = [
      { why: "programMissing", program: "bash" },
      { why: "folderMissing", program: "bash", folder: "/work" },
      { why: "notPermitted", program: "bash" },
      { why: "notPermitted", program: "bash", folder: "/work" },
      { why: "refused" },
      { why: "other", program: "bash" },
      { why: "other" },
      undefined,
    ].map((neverStarted) => ({
      _tag: "Failed",
      error: { _tag: "TaskFailed", message: "m", ...(neverStarted && { neverStarted }) },
    }))
    const statuses = Schema.Array(BlockStatus)
    const decoded = Schema.decodeUnknownSync(statuses)(saved)
    expect(JSON.parse(JSON.stringify(Schema.encodeSync(statuses)(decoded)))).toEqual(saved)
  })

  it("rejects a done block without an outcome", () => {
    expect(() => Schema.decodeUnknownSync(BlockStatus)({ _tag: "Done" })).toThrow()
  })

  it("names at least one blocker of a blocked block", () => {
    expect(() => Schema.decodeUnknownSync(BlockStatus)({ _tag: "Blocked", by: [] })).toThrow(
      /at \["by"\]/,
    )
    expect(
      Schema.decodeUnknownSync(BlockStatus)({
        _tag: "Blocked",
        by: [{ _tag: "Untrusted" }],
      }),
    ).toEqual({ _tag: "Blocked", by: [{ _tag: "Untrusted" }] })
  })
})
