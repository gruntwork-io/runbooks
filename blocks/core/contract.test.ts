import { describe, expect, expectTypeOf, it } from "bun:test"
import { Context, Effect, Option, Redacted, Result, Schema, Stream } from "effect"
import {
  type Alias,
  BEFORE_TRUST,
  BlockClass,
  BlockId,
  type Choice,
  type CredentialBlock,
  CredentialError,
  type DisplayBlock,
  defineCredential,
  defineDisplay,
  defineForm,
  defineLookup,
  defineTask,
  endWithExitCode,
  labelsOf,
  LookupBadRequest,
  LookupFailed,
  MAX_CHECKED_TARGETS,
  MAX_TARGET_CHARS,
  type NestedMarkdownKey,
  nestedMarkdownKey,
  requiredTitle,
  type FormBlock,
  type GitCredentialRef,
  type NestedReference,
  type Notice,
  type PropError,
  type PropErrors,
  type Question,
  type QuestionInput,
  type References,
  type RepositoryRef,
  type ResumedCheck,
  type RunbookPath,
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
  type ViewData,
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

/** Each of UrlProps' props that names blocks, as a form, task or credential block lists it. */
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

describe("CredentialError's checked targets", () => {
  /** `count` targets as a list names them, each `chars` characters long. */
  const targets = (count: number, chars = 20) =>
    Array.from({ length: count }, (_, i) => `${i}`.padEnd(chars, "x"))
  /** Whether a CredentialError may carry `checked`: its constructor throws when not. */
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

describe("labelsOf", () => {
  const pullRequest: TaskLabels = {
    run: "Create Pull Request",
    running: "Creating Pull Request...",
  }
  const mergeRequest: TaskLabels = {
    run: "Create Merge Request",
    running: "Creating Merge Request...",
  }
  type Props = { readonly provider?: "github" | "gitlab" }
  const NO_VALUES: TaskValues = new Map()
  const local: TaskValues = new Map([["source", Redacted.make<FieldValue>("local")]])

  it("gives a block's static words as they are, whatever its props and values", () => {
    const words = { run: "Probe", running: "Probing", again: "Probe again" }
    expect(labelsOf<Props>({ labels: words }, {}, NO_VALUES)).toBe(words)
    expect(labelsOf<Props>({ labels: words }, { provider: "gitlab" }, local)).toBe(words)
  })

  it("gives what a block's function of its props gives for these props", () => {
    const block = {
      labels: (p: Props) => (p.provider === "gitlab" ? mergeRequest : pullRequest),
    }
    expect(labelsOf(block, {}, NO_VALUES)).toEqual(pullRequest)
    expect(labelsOf(block, { provider: "gitlab" }, NO_VALUES)).toEqual(mergeRequest)
  })

  it("gives what a block's function of its values gives for the values it reads now", () => {
    const block = {
      labels: (_p: Props, values: TaskValues) => {
        const source = values.get("source")
        return source !== undefined && Redacted.value(source) === "local"
          ? { run: "Use This Repo", running: "Selecting" }
          : { run: "Clone", running: "Cloning" }
      },
    }
    expect(labelsOf(block, {}, NO_VALUES)).toEqual({ run: "Clone", running: "Cloning" })
    expect(labelsOf(block, {}, local)).toEqual({ run: "Use This Repo", running: "Selecting" })
  })

  it("gives none for a block without words of its own", () => {
    expect(labelsOf<Props>({}, { provider: "gitlab" }, local)).toBeUndefined()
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
      runbookFiles: () => [],
      provides: [],
      effects: [],
    })
    const form = defineForm({
      name: "Form",
      since: "0.31.0",
      class: "form",
      props: NoProps,
      children: none,
      references: {},
      runbookFiles: () => [],
      provides: ["values"],
      effects: [],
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
      runbookFiles: () => [],
      provides: ["run"],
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
      runbookFiles: () => [],
      provides: ["env"],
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
    // A task shows by the host's `showWhenBlock`; a display block by its own props.
    expectTypeOf<"showWhen">().toExtend<keyof DisplayBlock<object>>()
    expectTypeOf<"showWhen">().not.toExtend<keyof TaskBlock<object, never, never>>()
    expectTypeOf<"showWhen">().not.toExtend<keyof FormBlock<object>>()
    expectTypeOf<"showWhen">().not.toExtend<keyof CredentialBlock<object>>()
  })

  it("a question that names no choices it offers, or one its block lacks", () => {
    // The engine reads each question's keys (`choicesOf`): one that named none would offer nothing it could tell.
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

  it("a form block that declares a machine effect", () => {
    expectTypeOf<{ effects: readonly ["process"] }>().not.toExtend<
      Pick<FormBlock<object>, "effects">
    >()
    expectTypeOf<{ effects: readonly [] }>().toExtend<Pick<FormBlock<object>, "effects">>()
  })

  it("words for a run on a block that is no task, or a task's with one of its two words", () => {
    // A form's button is Submit, and a credential block's view has its own words.
    expectTypeOf<"labels">().toExtend<keyof TaskBlock<object, never, never>>()
    expectTypeOf<"labels">().not.toExtend<keyof FormBlock<object>>()
    expectTypeOf<"labels">().not.toExtend<keyof CredentialBlock<object>>()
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
    type Messages = NonNullable<TaskBlock<Props, never, never, never, "done" | "count">["messages"]>
    expectTypeOf<{ success: "done" }>().toExtend<Messages>()
    expectTypeOf<{ success: "code" }>().not.toExtend<Messages>()
    expectTypeOf<{ success: "count" }>().not.toExtend<Messages>()
    expectTypeOf<{ finished: "done" }>().not.toExtend<Messages>()
    // A task that shows nothing names no message.
    expectTypeOf<{ success: "done" }>().not.toExtend<
      NonNullable<TaskBlock<Props, never, never>["messages"]>
    >()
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

  // An empty Base Branch merges into the branch the clone checked out, so
  // the clone's run says which.
  it("a branch a run checks out that is no text, or a repository that holds none", () => {
    type Run = TaskBlock<object, never, never>["run"]
    type CheckedOut = { readonly _tag: "CheckedOut"; readonly branch: string }
    expectTypeOf<() => Stream.Stream<CheckedOut, never, never>>().toExtend<Run>()
    expectTypeOf<
      () => Stream.Stream<{ readonly _tag: "CheckedOut"; readonly branch: number }, never, never>
    >().not.toExtend<Run>()
    expectTypeOf<RepositoryRef["branch"]>().toEqualTypeOf<Option.Option<string>>()
    // Which block gave each variable of a run's environment, by name.
    expectTypeOf<TaskInput["envSources"]>().toEqualTypeOf<ReadonlyMap<string, BlockId>>()
  })

  it("findings a run gives that are not what its block finds, or from a block that finds nothing", () => {
    type Found = { readonly count: number }
    type Run = TaskBlock<object, never, never, never, never, Found>["run"]
    expectTypeOf<() => Stream.Stream<TaskEvent<never, Found>, never, never>>().toExtend<Run>()
    expectTypeOf<
      () => Stream.Stream<TaskEvent<never, { readonly count: string }>, never, never>
    >().not.toExtend<Run>()
    // A block that declares no findings gives none: its events' findings are `never`.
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
      runbookFiles: () => [],
      provides: ["run"],
      effects: ["repository"],
      outputs: () => ({}),
      paths: () => ({ target: { root: "working", path: "repo" } }),
      repository: "target",
      run: () => Stream.empty,
      instruction: (p) => [{ kind: "code", language: "bash", code: `git clone ${p.url} repo` }],
    })
    type Input = Parameters<typeof clone.run>[1]
    expectTypeOf<Input["paths"]>().toEqualTypeOf<{ readonly target: string }>()
    expectTypeOf<"elsewhere">().not.toExtend<keyof Input["paths"]>()
    expectTypeOf<"elsewhere">().not.toExtend<NonNullable<typeof clone.repository>>()
  })

  it("an instruction that reads what only a run's I/O makes", () => {
    // Instruction mode builds its input before trust, with no I/O: no
    // environment, no resolved paths, no repository, no credential.
    type Reads = Parameters<TaskBlock<object, never, never, "target">["instruction"]>[1]
    expectTypeOf<keyof Reads>().toEqualTypeOf<"values" | "outputs" | "files" | "fileBytes">()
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
    type TaskProvides = TaskBlock<object, never, never>["provides"]
    expectTypeOf<readonly ["values"]>().not.toExtend<TaskProvides>()
    expectTypeOf<readonly ["run", "values", "env"]>().toExtend<TaskProvides>()
    // Naming the path it makes one in (`repository`) is what gives it repository.
    expectTypeOf<readonly ["run", "repository"]>().not.toExtend<TaskProvides>()
    expectTypeOf<readonly ["values"]>().not.toExtend<
      ReturnType<typeof defineDisplay<object>>["provides"]
    >()
  })

  it("a credential block that does not provide env, or lists git-credential", () => {
    type Provides = CredentialBlock<object>["provides"]
    expectTypeOf<readonly ["git-credential"]>().not.toExtend<Provides>()
    expectTypeOf<readonly ["env"]>().toExtend<Provides>()
    // Mapping its values to one (`gitCredential`) is what gives it git-credential.
    expectTypeOf<readonly ["env", "git-credential"]>().not.toExtend<Provides>()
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
    // Every problem, each its own error: one PropError alone, or an array that may be empty, is not one.
    expectTypeOf<() => Effect.Effect<FormSpec, PropError>>().not.toExtend<FormFields>()
    expectTypeOf<
      () => Effect.Effect<FormSpec, ReadonlyArray<PropError>>
    >().not.toExtend<FormFields>()
    // A run gets the services its block asks for.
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
      runbookFiles: () => [],
      provides: ["run"],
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
    // Left out, the parser checks no id it names, makes no edge for it and
    // gives the run nothing for it.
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
    // One it must list may give a nested reference instead of the capability alone.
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
    // A prop that names no block is listed only for a nested reference.
    expectTypeOf({}).toExtend<References<{ readonly title?: string }>>()
    // A display block waits for nothing, and the block its show condition
    // names is checked from the condition, so it lists none.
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
    // Its function gets the prop's value, never `undefined`.
    expectTypeOf<Parameters<NonNullable<Refs["sources"]>["ids"]>[0]>().toEqualTypeOf<Sources>()
    type DependsOn = Extract<NonNullable<Refs["dependsOn"]>, NestedReference<BlockId>>
    expectTypeOf<Parameters<DependsOn["ids"]>[0]>().toEqualTypeOf<BlockId>()
  })

  it("a run told that its PATH is the one from before, or a resumed run's check that says anything but gone or changed, each with a notice", () => {
    // The engine says it, under the block and in the run's log, in its own words: the run is told nothing.
    expectTypeOf<"pathNotRead">().not.toExtend<keyof TaskInput>()
    type Check = NonNullable<TaskBlock<object, never, never>["checkResumed"]>
    expectTypeOf<ReturnType<Check>>().toEqualTypeOf<
      Effect.Effect<Option.Option<ResumedCheck>, never, never>
    >()
    expectTypeOf<ResumedCheck["_tag"]>().toEqualTypeOf<"Gone" | "Changed">()
    // A bare notice says neither whether the run is kept nor that it is gone.
    expectTypeOf<Notice>().not.toExtend<ResumedCheck>()
    expectTypeOf<Notice>().toEqualTypeOf<{ readonly heading: string; readonly message: string }>()
  })

  it("a choice only a person gives that says what it does, another that doesn't, or a question with none", () => {
    expectTypeOf<{ key: "wipe"; label: "Wipe"; personOnly: true }>().toExtend<Choice<"wipe">>()
    expectTypeOf<{ key: "keep"; label: "Keep"; does: "It keeps it." }>().toExtend<Choice<"keep">>()
    // What a person-only choice does is never an agent's approval, so it says nothing.
    expectTypeOf<{
      key: "wipe"
      label: "Wipe"
      personOnly: true
      does: "It wipes it."
    }>().not.toExtend<Choice<"wipe">>()
    // Any other is approved with what it does, so it says it.
    expectTypeOf<{ key: "keep"; label: "Keep" }>().not.toExtend<Choice<"keep">>()
    type Choices = TaskQuestion<object, never, "keep", never>["choices"]
    expectTypeOf<readonly []>().not.toExtend<Choices>()
  })

  it("a choice an agent's approval gives that does more than its block, or one that does more than push", () => {
    // Only the person gives a choice that pushes: an agent's run may go without an approval.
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
    // The engine sets each run up from its block's own effects, so a choice adds only push.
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
      runbookFiles: () => [],
      provides: ["run"],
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
    // A task that asks nothing is told no choice of its own: always None, as the engine refuses any answer.
    expectTypeOf<TaskInput["answer"]>().toEqualTypeOf<Option.Option<string>>()
    expectTypeOf<"existingFolder">().not.toExtend<keyof TaskInput>()
    expectTypeOf<"makesRepository">().not.toExtend<keyof TaskBlock<object, never, never>>()
    // Only a choice the person alone gives may be destructive: one an agent may give says what it does.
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
      runbookFiles: () => [],
      provides: ["run"],
      effects: ["network"],
      outputs: () => ({}),
      run: (_p, input) => {
        // The parser refuses a block without a required prop, and the task waits for the block it names.
        expectTypeOf(input.repository).toEqualTypeOf<RepositoryRef>()
        return Stream.empty
      },
      instruction: () => [],
    })
    type Input = Parameters<typeof pull.run>[1]
    expectTypeOf<Input["repository"]>().toEqualTypeOf<RepositoryRef>()
    expectTypeOf<Option.Option<RepositoryRef>>().not.toExtend<Input["repository"]>()
    // An optional prop's block, while the prop is written.
    expectTypeOf<Pick<Input, "gitCredential">>().toEqualTypeOf<{
      readonly gitCredential?: GitCredentialRef
    }>()
    // UrlProps names a repository in an optional prop, and no git credential.
    const fetch = defineTask({
      name: "Fetch",
      since: "0.31.0",
      class: "task",
      props: UrlProps,
      children: none,
      references: urlReferences,
      runbookFiles: () => [],
      provides: ["run"],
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
    // A task whose props name no repository and no git credential block gets neither: not even an optional key.
    defineTask({
      name: "Say",
      since: "0.31.0",
      class: "task",
      props: Schema.Struct({ after: Schema.optionalKey(BlockId) }),
      children: none,
      references: { after: "run" },
      runbookFiles: () => [],
      provides: ["run"],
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
    // A task that names no block gets none.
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
      runbookFiles: () => [],
      provides: ["run"],
      effects: ["network"],
      outputs: () => ({}),
      run: () => Stream.empty,
      instruction: () => [],
    } as const
    // Its block's values may hold no credential, and the run then uses the environment's tokens.
    // @ts-expect-error A required prop can't name a git credential block.
    defineTask(push)
    // The same prop, optional, gives the credential while it is written and its block's values hold one.
    const optional = defineTask({
      ...push,
      props: Schema.Struct({ gitAuthId: Schema.optionalKey(BlockId) }),
    })
    expectTypeOf<Pick<Parameters<typeof optional.run>[1], "gitCredential">>().toEqualTypeOf<{
      readonly gitCredential?: GitCredentialRef
    }>()
  })

  it("a repository or a git credential named by a list of blocks, or inside a prop", () => {
    // A run gets one block of each, so only a prop that names one block names it.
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
    // It can't fail: one that can't tell says None.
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
    // Each `define*` takes the names from the literal, so a view can be typed by them.
    const form = defineForm({
      name: "Form",
      since: "0.31.0",
      class: "form",
      props: UrlProps,
      children: none,
      references: urlReferences,
      runbookFiles: () => [],
      provides: ["values"],
      effects: [],
      outputs: () => ({}),
      fields: () => Effect.succeed({ fields: [], sections: [] }),
      shown: { props: ["url"], markdown: ["url"] },
    })
    expectTypeOf(form).toEqualTypeOf<FormBlock<Props, "url">>()
    // A display block shows every prop it has, so it names none. A credential block shows none.
    expectTypeOf<"shown">().not.toExtend<keyof DisplayBlock<Props>>()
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
    // Each class's is the same declaration, with the block's services.
    type Of = NonNullable<FormBlock<object, never, Listed, Disk>["viewData"]>
    expectTypeOf<Of>().toEqualTypeOf<ViewData<object, Listed, Disk>>()
    expectTypeOf<
      NonNullable<TaskBlock<object, never, Disk, never, never, never, string, Listed>["viewData"]>
    >().toEqualTypeOf<Of>()
    type Read = Of["read"]
    const listed = { folders: ["prod"] }
    expectTypeOf<() => Effect.Effect<Listed, never, Disk>>().toExtend<Read>()
    expectTypeOf<() => Effect.Effect<Listed>>().toExtend<Read>()
    // A read says what went wrong in its data: it never fails.
    expectTypeOf<() => Effect.Effect<Listed, TaskFailed, Disk>>().not.toExtend<Read>()
    expectTypeOf<() => Effect.Effect<{ readonly folders: number }>>().not.toExtend<Read>()
    class Network extends Context.Service<Network, { readonly get: Effect.Effect<string> }>()(
      "Network",
    ) {}
    expectTypeOf<() => Effect.Effect<Listed, never, Network>>().not.toExtend<Read>()
    expectTypeOf(Effect.succeed(listed)).toExtend<ReturnType<Read>>()
    // Its schema encodes it as JSON, as findings' does.
    expectTypeOf(Schema.Struct({ folders: Schema.Array(Schema.String) })).toExtend<Of["schema"]>()
    expectTypeOf(Schema.Struct({ at: Schema.Date })).not.toExtend<
      ViewData<object, { readonly at: Date }, never>["schema"]
    >()
    // Its templates are its props' texts, read before trust.
    expectTypeOf<(p: object) => ReadonlyArray<string>>().toExtend<NonNullable<Of["templates"]>>()
    expectTypeOf<() => Effect.Effect<ReadonlyArray<string>>>().not.toExtend<
      NonNullable<Of["templates"]>
    >()
  })

  it("a value a read of view data gets in clear, a secret it could hand every client", () => {
    expectTypeOf<ViewInput["values"]>().toEqualTypeOf<ReadonlyMap<string, FieldValue>>()
    expectTypeOf<ViewInput["outputs"]>().toEqualTypeOf<
      ReadonlyMap<BlockId, ReadonlyMap<string, string>>
    >()
    // A run's values are redacted, as they hold secrets in clear underneath: a read gets none of them.
    expectTypeOf<TaskValues>().not.toExtend<ViewInput["values"]>()
    expectTypeOf<ViewInput>().not.toHaveProperty("env")
  })

  it("a display with view data that does not name the props it keeps as written, if only as []", () => {
    type Props = { readonly text: string; readonly file: string }
    type Base = Omit<DisplayBlock<Props>, "viewData" | "asWritten">
    type Reads = Base & {
      readonly viewData: ViewData<Props, { readonly text: string }, never>
    }
    expectTypeOf<Reads>().not.toExtend<DisplayBlock<Props, { readonly text: string }>>()
    expectTypeOf<Reads & { readonly asWritten: readonly [] }>().toExtend<
      DisplayBlock<Props, { readonly text: string }>
    >()
    expectTypeOf<Reads & { readonly asWritten: readonly ["text"] }>().toExtend<
      DisplayBlock<Props, { readonly text: string }>
    >()
    expectTypeOf<Reads & { readonly asWritten: readonly ["nope"] }>().not.toExtend<
      DisplayBlock<Props, { readonly text: string }>
    >()
    // One that reads none may keep props as written, or name none.
    expectTypeOf<Base>().toExtend<DisplayBlock<Props>>()
    expectTypeOf<Base & { readonly asWritten: readonly ["text"] }>().toExtend<DisplayBlock<Props>>()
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
    // The parser decodes a lock with the props as written.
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
    // A date, as a block's schema may carry one, goes out as the text JSON can.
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
      // A fault in the block, past what the compiler checks: a whole number's schema, and 1.5.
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
    // A warning by its code, which the status carries, and no line for the log.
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
    // A section does not list its fields: `Field.section` is the one place that says.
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

  // The block a client links to is a block
  // id, normalized, never any text.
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
