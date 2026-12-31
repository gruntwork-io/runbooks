import { describe, expect, expectTypeOf, it } from "bun:test"
import { Context, Effect, Option, type Redacted, Result, Schema, Stream } from "effect"
import {
  type Alias,
  BlockId,
  type Choice,
  defineChooser,
  defineCredential,
  defineDisplay,
  defineForm,
  defineTask,
  type TaskBlock,
} from "./contract.ts"
import { FieldValue } from "./form.ts"
import {
  blocksOf,
  type BlockTags,
  folderOf,
  type PropsOf,
  providesOf,
  type Registry,
  registryProblems,
  resolveTag,
  type ServicesOf,
  suggestsOf,
  type TagsOfClass,
  type ViewDataOf,
  passedViewDataOf,
  readViewDataOf,
  cosmeticPropsOf,
  markdownPropsOf,
  shownPropsOf,
  type AnyBlock,
  templatedProps,
  templateTexts,
} from "./registry.ts"

class Clock extends Context.Service<Clock, { readonly now: Effect.Effect<number> }>()("Clock") {}

const none = { kind: "none" } as const

const note = defineDisplay({
  name: "Note",
  since: "0.31.0",
  class: "display",
  props: Schema.Struct({ title: Schema.String }),
  children: { kind: "markdown" },
  references: {},
})

const ShellProps = Schema.Struct({ shell: Schema.String, command: Schema.String })

const shell = defineTask({
  name: "Shell",
  since: "0.31.0",
  class: "task",
  props: ShellProps,
  children: none,
  references: {},
  effects: ["process"],
  outputs: () => ({ at: { sensitive: false } }),
  run: () =>
    Stream.fromEffect(
      Effect.gen(function* () {
        const now = yield* (yield* Clock).now
        return { _tag: "Output", key: "at", value: String(now) } as const
      }),
    ),
  instruction: (p) => [{ kind: "code", language: p.shell, code: p.command }],
})

const bash: Alias<typeof ShellProps> = {
  name: "Bash",
  since: "0.31.0",
  of: shell,
  locked: { shell: "bash" },
}

const pickShown = defineDisplay({
  name: "Pick",
  since: "0.31.0",
  class: "display",
  props: Schema.Struct({ text: Schema.String }),
  children: none,
  references: {},
})

const PickProps = Schema.Struct({ text: Schema.String, keys: Schema.Array(Schema.String) })

const pickAsked = defineForm({
  name: "Pick",
  since: "0.31.0",
  class: "form",
  props: PickProps,
  children: none,
  references: {},
  outputs: (p) => Object.fromEntries(p.keys.map((key) => [key, { field: key }])),
  fields: () => Effect.succeed({ fields: [], sections: [] }),
})

const pick = defineChooser({
  name: "Pick",
  since: "0.31.0",
  variants: [pickShown, pickAsked],
  choose: (written) =>
    Array.isArray(written["keys"]) && written["keys"].length > 0 ? pickAsked : pickShown,
})

const toy = { Note: note, Shell: shell, Bash: bash, Pick: pick } satisfies Registry
type Toy = typeof toy

const shows = {
  ...shell,
  name: "Shows",
  shown: { props: ["command"] },
} satisfies TaskBlock<typeof ShellProps.Type, "at", Clock, never, "command">

class Disk extends Context.Service<
  Disk,
  { readonly folders: (at: string) => Effect.Effect<ReadonlyArray<string>> }
>()("Disk") {}

const Folders = Schema.Struct({ folders: Schema.Array(Schema.String) })

const lister = defineForm({
  name: "Lister",
  since: "0.31.0",
  class: "form",
  props: Schema.Struct({ root: Schema.String }),
  children: none,
  references: {},
  outputs: () => ({}),
  fields: () => Effect.succeed({ fields: [], sections: [] }),
  viewData: {
    schema: Folders,
    does: "list the folders in its root folder",
    read: (p, input) =>
      Effect.gen(function* () {
        const disk = yield* Disk
        return { folders: yield* disk.folders(`${input.roots.runbook}/${p.root}`) }
      }),
  },
})

const echo = defineDisplay({
  name: "Echo",
  since: "0.31.0",
  class: "display",
  props: Schema.Struct({ text: Schema.String }),
  children: none,
  references: {},
  templates: { text: "boilerplate" },
  viewData: {
    schema: Schema.Struct({ text: Schema.String }),
    does: "show its text",
    read: (p) => Effect.succeed({ text: p.text }),
  },
})

const passing = defineDisplay({
  name: "Passing",
  since: "0.31.0",
  class: "display",
  props: Schema.Struct({}),
  children: none,
  references: {},
  viewData: {
    schema: Schema.Record(Schema.String, FieldValue),
    passes: () => true,
    pass: (_p, values) => values,
  },
})

describe("the registry's types", () => {
  it("give each tag's props, through an alias too", () => {
    expectTypeOf<PropsOf<Toy["Note"]>>().toEqualTypeOf<{ readonly title: string }>()
    expectTypeOf<PropsOf<Toy["Bash"]>>().toEqualTypeOf<typeof ShellProps.Type>()
    expectTypeOf<PropsOf<Toy["Pick"]>>().toEqualTypeOf<
      { readonly text: string } | typeof PickProps.Type
    >()
  })

  it("tell blocks from aliases, and blocks by class", () => {
    expectTypeOf<BlockTags<Toy>>().toEqualTypeOf<"Note" | "Shell" | "Pick">()
    expectTypeOf<TagsOfClass<Toy, "display">>().toEqualTypeOf<"Note" | "Pick">()
    expectTypeOf<TagsOfClass<Toy, "form">>().toEqualTypeOf<"Pick">()
    expectTypeOf<TagsOfClass<Toy, "task">>().toEqualTypeOf<"Shell">()
  })

  it("collect the services the blocks need, a read of view data's too", () => {
    expectTypeOf<ServicesOf<Toy>>().toEqualTypeOf<Clock>()
    expectTypeOf<ServicesOf<{ Shows: typeof shows }>>().toEqualTypeOf<Clock>()
    expectTypeOf<ServicesOf<{ Lister: typeof lister }>>().toEqualTypeOf<Disk>()
    expectTypeOf<ServicesOf<Toy & { Lister: typeof lister; Echo: typeof echo }>>().toEqualTypeOf<
      Clock | Disk
    >()
    expectTypeOf<ServicesOf<{ Note: typeof note; Echo: typeof echo }>>().toBeNever()
    expectTypeOf<ServicesOf<{ Passing: typeof passing }>>().toBeNever()
  })

  it("give what each block reads for its view, never for one that reads none", () => {
    expectTypeOf<ViewDataOf<typeof lister>>().toEqualTypeOf<typeof Folders.Type>()
    expectTypeOf<ViewDataOf<typeof echo>>().toEqualTypeOf<{ readonly text: string }>()
    expectTypeOf<ViewDataOf<typeof passing>>().toEqualTypeOf<Readonly<Record<string, FieldValue>>>()
    expectTypeOf<ViewDataOf<Toy["Note"]>>().toBeNever()
    expectTypeOf<ViewDataOf<Toy["Shell"]>>().toBeNever()
    expectTypeOf<ViewDataOf<Toy["Pick"]>>().toBeNever()
    const pickEcho = defineChooser({
      name: "Pick",
      since: "0.31.0",
      variants: [{ ...echo, name: "Pick" }, pickAsked],
      choose: () => pickAsked,
    })
    expectTypeOf<ViewDataOf<typeof pickEcho>>().toEqualTypeOf<{ readonly text: string }>()
  })
})

describe("readViewDataOf and passedViewDataOf", () => {
  it("give a display, form or task block's view data, each only its own kind, and none for a block that has none", () => {
    expect(readViewDataOf(lister)?.does).toBe("list the folders in its root folder")
    expect(passedViewDataOf(lister)).toBeUndefined()
    expect(passedViewDataOf(passing)?.pass({}, { region: "eu" })).toEqual({ region: "eu" })
    expect(readViewDataOf(passing)).toBeUndefined()
    for (const block of [note, shell])
      expect([readViewDataOf(block), passedViewDataOf(block)]).toEqual([undefined, undefined])
  })
})

describe("resolveTag", () => {
  it("finds a block by its tag", () => {
    expect(resolveTag(toy, "Shell", {})).toEqual({ tag: "Shell", block: shell, locked: {} })
  })

  it("finds an alias's block, with the props it locks", () => {
    expect(resolveTag(toy, "Bash", {})).toEqual({
      tag: "Bash",
      block: shell,
      locked: { shell: "bash" },
    })
  })

  it("picks a chooser's variant by the props as written", () => {
    const variant = (written: Record<string, unknown>) => resolveTag(toy, "Pick", written)?.block
    expect(variant({ text: "Region?", keys: ["region"] })).toBe(pickAsked)
    for (const written of [{ text: "Region?" }, { keys: [] }, { keys: "region" }, { keys: {} }])
      expect(variant(written)).toBe(pickShown)
  })

  it("asks a chooser the props as written, and nothing more, and gets one answer for one shape", () => {
    const asked: unknown[] = []
    const watched = defineChooser({
      ...pick,
      choose: (written) => {
        asked.push(written)
        return pick.choose(written)
      },
    })
    const written = Object.freeze({ text: "Region?", keys: Object.freeze(["region"]) })
    const picked = [1, 2].map(() => resolveTag({ Pick: watched }, "Pick", written)?.block)
    expect(picked).toEqual([pickAsked, pickAsked])
    expect(asked).toEqual([written, written])
    for (const keys of [["zone"], [""], ["region", "zone"]])
      expect(resolveTag(toy, "Pick", { text: "anything", keys })?.block).toBe(pickAsked)
  })

  it("knows no tag outside the registry, inherited ones included", () => {
    expect(resolveTag(toy, "Missing", {})).toBeUndefined()
    expect(resolveTag(toy, "toString", {})).toBeUndefined()
  })
})

describe("blocksOf", () => {
  it("gives every block a tag may name", () => {
    expect(blocksOf(toy, "Pick")).toEqual([pickShown, pickAsked])
    expect(blocksOf(toy, "Bash")).toEqual([shell])
    expect(blocksOf(toy, "Note")).toEqual([note])
    expect(blocksOf(toy, "Missing")).toEqual([])
  })
})

describe("registryProblems", () => {
  it("finds none in a sound registry", () => {
    expect(registryProblems(toy)).toEqual([])
  })

  it("names a chooser with one variant, a variant named for another tag, and two of one class", () => {
    const broken = {
      Pick: pick,
      Lone: { ...pick, name: "Lone", variants: [{ ...pickShown, name: "Lone" }] },
      Mixed: {
        ...pick,
        name: "Mixed",
        variants: [
          { ...pickShown, name: "Mixed" },
          { ...pickShown, name: "Mixed" },
          { ...pickAsked, name: "Other" },
        ],
      },
    } satisfies Registry
    expect(registryProblems(broken)).toEqual([
      "Lone: a chooser has two or more variants",
      "Mixed: two of its variants are display blocks",
      "Mixed: its form variant is named Other",
    ])
  })

  it("names a task's old prop that two sign-in blocks declare", () => {
    const signIn = (name: string, taskProp: { readonly name: string; readonly older?: string }) =>
      defineCredential({
        name,
        since: "0.31.0",
        class: "credential",
        props: Schema.Struct({ title: Schema.String }),
        children: none,
        references: {},
        effects: ["network"],
        scope: name.toLowerCase(),
        provider: name.toLowerCase(),
        taskProp,
        envNames: [`${name.toUpperCase()}_TOKEN`],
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
      })
    const south = signIn("South", { name: "southAuthId", older: "northAuthId" })
    const registry = {
      North: signIn("North", { name: "northAuthId" }),
      South: south,
      Southern: { name: "Southern", since: "0.31.0", of: south, locked: {} },
    }
    expect(registryProblems(registry)).toEqual(["South: northAuthId is North's taskProp too"])
  })

  it("checks each of a chooser's variants as a block", () => {
    const paged = { ...pickShown, page: { noun: "Page" }, children: { kind: "markdown" } as const }
    const broken = { Pick: { ...pick, variants: [paged, pickAsked] } } satisfies Registry
    expect(registryProblems(broken)).toEqual([
      'Pick (display): a page\'s noun is lower-case words, as "chapter"',
    ])
  })

  it("names a task that writes files or folders and leaves out writtenNames, with each member that says it writes, a chooser's variant too", () => {
    const files = { ...shell, effects: ["files"] as const }
    const makes = {
      paths: () => ({ target: { root: "working", path: "repo" } as const }),
      repository: { path: "target" } as const,
    }
    const renders = { renderOutput: () => Effect.void }
    const every = { ...files, ...makes, ...renders }
    const broken = {
      Shell: shell,
      Listed: { ...every, name: "Listed", writtenNames: () => Result.succeed([]) },
      Files: { ...files, name: "Files" },
      Makes: { ...shell, ...makes, name: "Makes" },
      Renders: { ...shell, ...renders, name: "Renders" },
      Every: { ...every, name: "Every" },
      Pick: { ...pick, variants: [pickShown, { ...files, name: "Pick" }] },
    } satisfies Registry
    const problem = (tag: string, members: string) =>
      `${tag}: writes files or folders (${members}), but doesn't list their names (writtenNames): give each name, or an empty list when no author or form fills one`
    expect(registryProblems(broken)).toEqual([
      problem("Files", "effects"),
      problem("Makes", "repository"),
      problem("Renders", "renderOutput"),
      problem("Every", "effects, repository, renderOutput"),
      problem("Pick (task)", "effects"),
    ])
  })

  it("gives `repository` to a task that names the path it makes one in, and to no other", () => {
    const clone = {
      ...shell,
      name: "Clone",
      paths: () => ({ target: { root: "working", path: "repo" } }),
      writtenNames: () => Result.succeed([]),
      repository: { path: "target" },
    } satisfies TaskBlock<typeof ShellProps.Type, "at", Clock, "target">
    expect(providesOf(clone)).toEqual(["run", "repository"])
    const { repository: _, ...unmade } = clone
    expect(providesOf(unmade)).toEqual(["run"])
    expect(providesOf(shell)).toEqual(["run"])
    expectTypeOf<readonly ["run", "repository"]>().not.toExtend<typeof shell.provides>()
    expect(registryProblems({ Clone: clone, Shell: shell })).toEqual([])
  })

  it("gives each class what it gives, a task what it provides too", () => {
    const written = { ...shell, name: "Written", provides: ["env"] as const }
    expect(providesOf(note)).toEqual([])
    expect(providesOf(lister)).toEqual(["values"])
    expect(providesOf(shell)).toEqual(["run"])
    expect(providesOf(written)).toEqual(["run", "env"])
  })

  it("takes a task whose run gets the blocks its props name, a required one's as a value", () => {
    const push = defineTask({
      name: "Push",
      since: "0.31.0",
      class: "task",
      props: Schema.Struct({ repository: BlockId, gitAuthId: Schema.optionalKey(BlockId) }),
      children: none,
      references: { repository: "repository", gitAuthId: "git-credential" },
      effects: ["network"],
      outputs: () => ({ at: { sensitive: false } }),
      run: (_p, input) =>
        Stream.make({ _tag: "Output", key: "at", value: input.repository.path } as const),
      instruction: () => [],
    })
    const registry = { Push: push, Shell: shell } satisfies Registry
    expect(registryProblems(registry)).toEqual([])
  })

  it("names a task whose question offers one choice twice, each choice once", () => {
    const keep = { key: "keep", label: "Keep", does: "It keeps what is there." } as const
    const wipe = { key: "wipe", label: "Wipe", personOnly: true, destructive: true } as const
    const asks = (choices: readonly [Choice<string>, ...Array<Choice<string>>]) => ({
      ...shell,
      question: { choices, ask: () => Effect.succeedNone },
    })
    const broken = {
      Asks: { ...asks([wipe, keep]), name: "Asks" },
      Twice: { ...asks([wipe, keep, { ...keep, label: "Keep it" }, wipe, wipe]), name: "Twice" },
    } satisfies Registry
    expect(registryProblems(broken)).toEqual([
      "Twice: its question offers keep more than once",
      "Twice: its question offers wipe more than once",
    ])
  })

  it("names a task whose question's choice declares an effect its block declares already", () => {
    const seed = { key: "seed", label: "Seed", personOnly: true, effects: ["push"] } as const
    const asks = (effects: typeof shell.effects | readonly ["process", "push"]) => ({
      ...shell,
      effects,
      question: { choices: [seed] as const, ask: () => Effect.succeedNone },
    })
    const registry = {
      Seeds: { ...asks(shell.effects), name: "Seeds" },
      Pushes: { ...asks(["process", "push"]), name: "Pushes" },
    } satisfies Registry
    expect(registryProblems(registry)).toEqual([
      "Pushes: its question's choice seed declares push, which the block declares already",
    ])
  })

  it("names a task whose question's choice declares an effect and what it does, which an agent may give, as no choice may that does more than its block", () => {
    const seed = { key: "seed", label: "Seed", does: "It seeds.", effects: ["push"] }
    const registry = {
      Seeds: {
        ...shell,
        name: "Seeds",
        question: {
          choices: [seed as unknown as { key: "seed"; label: string; does: string }] as const,
          ask: () => Effect.succeedNone,
        },
      },
    } satisfies Registry
    expect(registryProblems(registry)).toEqual([
      "Seeds: its question's choice seed declares push and what it does, so an agent could give it: a choice that does more than its block is personOnly",
    ])
  })

  it("names a task whose question offers a choice longer than an answer may name, 64 characters", () => {
    const keyed = (name: string, key: string) => ({
      ...shell,
      name,
      question: {
        choices: [{ key, label: "Go", does: "It goes." }] as const,
        ask: () => Effect.succeedNone,
      },
    })
    const blocks = {
      Fits: keyed("Fits", "k".repeat(64)),
      Long: keyed("Long", "k".repeat(65)),
    } satisfies Registry
    expect(registryProblems(blocks)).toEqual([
      `Long: its question's choice ${"k".repeat(20)}… is longer than 64 characters, the most an answer names`,
    ])
  })

  it("names a task whose question offers a choice with an empty key, which no answer can name", () => {
    const keyed = (name: string, key: string) => ({
      ...shell,
      name,
      question: {
        choices: [{ key, label: "Go", does: "It goes." }] as const,
        ask: () => Effect.succeedNone,
      },
    })
    const blocks = { Named: keyed("Named", "go"), Empty: keyed("Empty", "") } satisfies Registry
    expect(registryProblems(blocks)).toEqual([
      "Empty: its question offers a choice with an empty key, which no answer can name",
    ])
  })

  it("gives `git-credential` to a credential block that maps its values to one, and to no other", () => {
    const unmapped = defineCredential({
      name: "Login",
      since: "0.31.0",
      class: "credential",
      props: Schema.Struct({}),
      children: none,
      references: {},
      effects: ["network"],
      scope: "git",
      provider: "git",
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
    })
    const login = {
      ...unmapped,
      gitCredential: (values: ReadonlyMap<string, Redacted.Redacted<string>>) =>
        Option.map(Option.fromUndefinedOr(values.get("TOKEN")), (token) => ({
          provider: "github",
          host: "github.com",
          token,
        })),
    }
    expect(providesOf(login)).toEqual(["env", "git-credential"])
    expect(providesOf(unmapped)).toEqual(["env"])
    expect(registryProblems({ Login: login, Unmapped: { ...unmapped, name: "Unmapped" } })).toEqual(
      [],
    )
  })

  it("gives what a form may suggest from a credential block with `suggests`, read from its props, and nothing from any other block", () => {
    const login = defineCredential({
      name: "Login",
      since: "0.31.0",
      class: "credential",
      props: Schema.Struct({ list: Schema.String }),
      children: none,
      references: {},
      effects: ["network"],
      scope: "git",
      provider: "git",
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
    })
    const suggesting = {
      ...login,
      suggests: (p: { readonly list: string }) => ({
        lists: { [p.list]: { from: "targets" as const } },
      }),
    }
    expect(suggestsOf(suggesting, { list: "org" })).toEqual({ lists: { org: { from: "targets" } } })
    expect(suggestsOf(login, { list: "org" })).toBeUndefined()
    expect(suggestsOf(shell, { list: "org" })).toBeUndefined()
  })

  it("names a block that shows props from a schema that is no struct, which a view's are picked from", () => {
    const broken = {
      Shows: shows,
      Unpicked: { ...shows, name: "Unpicked", props: Schema.Union([ShellProps]) },
      UnpickedForm: {
        ...pickAsked,
        name: "UnpickedForm",
        props: Schema.Union([PickProps]),
        shown: { props: ["keys"] },
      },
    } satisfies Registry
    expect(registryProblems(broken)).toEqual([
      "Unpicked: shows props, but its props schema is no struct to pick them from",
      "UnpickedForm: shows props, but its props schema is no struct to pick them from",
    ])
  })

  it("names a prop with a dot, which a nested markdown key in the same trees would read as its", () => {
    const broken = {
      Shows: shows,
      Dotted: {
        ...shows,
        name: "Dotted",
        props: Schema.Struct({
          shell: Schema.String,
          command: Schema.String,
          "yaml.0": Schema.String,
        }),
      },
    } satisfies Registry
    expect(registryProblems(broken)).toEqual([
      "Dotted: yaml.0 has a dot, as a nested markdown key does",
    ])
  })

  it("names a display or a task that leaves a prop to Boilerplate and draws it filled", () => {
    const snippet = defineDisplay({
      name: "Snippet",
      since: "0.31.0",
      class: "display",
      props: Schema.Struct({ title: Schema.String, text: Schema.String }),
      children: none,
      references: {},
      shown: { markdown: ["title"] },
      templates: { text: "boilerplate" },
      viewData: {
        schema: Schema.Struct({ file: Schema.String, template: Schema.String }),
        does: "fill in a template from the runbook and show the result",
        read: (p) => Effect.succeed({ file: "snippet.txt", template: p.text }),
      },
    })
    const templates = { command: "boilerplate" } as const
    const broken = {
      Snippet: snippet,
      Both: { ...snippet, name: "Both", shown: { markdown: ["title", "text"] } },
      Writes: { ...shell, name: "Writes", templates },
      Says: { ...shell, name: "Says", templates, messages: { success: "command" } },
      Shows: { ...shell, name: "Shows", templates, shown: { props: ["command"] } },
    } satisfies Registry
    expect(registryProblems(broken)).toEqual([
      "Both: leaves text to Boilerplate (templates), but draws it filled (shown or messages): name it in one",
      "Says: leaves command to Boilerplate (templates), but draws it filled (shown or messages): name it in one",
      "Shows: leaves command to Boilerplate (templates), but draws it filled (shown or messages): name it in one",
    ])
  })

  it("reads what fills each template from one map, so a change to it moves the prop and its text together", () => {
    const { templates: _, ...plain } = echo
    const props = { text: "{{ .inputs.name }}" }
    const read = (block: AnyBlock) =>
      (["boilerplate", "runbooks"] as const).map((by) => [
        templatedProps(block, by),
        templateTexts(block, props, by),
      ])
    const [named, texts, neither] = [["text"], [props.text], [[], []]]
    expect(read(echo)).toEqual([[named, texts], neither])
    expect(read({ ...plain, templates: { text: "runbooks" } })).toEqual([neither, [named, texts]])
    expect(read(note)).toEqual([neither, neither])
  })

  it("takes a task's messages and its own title as shown and cosmetic, with no other line that says so", () => {
    const says = defineTask({
      name: "Says",
      since: "0.31.0",
      class: "task",
      props: Schema.Struct({ title: Schema.String, done: Schema.String, command: Schema.String }),
      children: none,
      references: {},
      effects: ["process"],
      outputs: () => ({}),
      run: () => Stream.empty,
      instruction: () => [],
      messages: { success: "done" },
    })
    expect(shownPropsOf(says)).toEqual(["done"])
    expect(markdownPropsOf(says)).toEqual(["done"])
    expect(cosmeticPropsOf(says)).toEqual(["title", "done"])
    expect(shownPropsOf({ ...says, shown: { props: ["done", "command"] } })).toEqual([
      "done",
      "command",
    ])
  })

  it("names a cosmetic prop that names blocks the block reads, or that its children fill", () => {
    const fenced = defineTask({
      name: "Fenced",
      since: "0.31.0",
      class: "task",
      props: Schema.Struct({ title: Schema.String, from: BlockId, script: Schema.String }),
      children: { kind: "fence", prop: "script" },
      references: { from: "run" },
      effects: ["process"],
      outputs: () => ({}),
      run: () => Stream.empty,
      instruction: () => [],
      cosmetic: ["title"],
    })
    const broken = {
      Fenced: fenced,
      Misread: { ...fenced, name: "Misread", cosmetic: ["title", "from", "script"] },
    } satisfies Registry
    expect(registryProblems(broken)).toEqual([
      "Misread: from names blocks it reads (references), so it is not cosmetic",
      "Misread: its children fill script, so it is not cosmetic",
    ])
  })

  it("names a page with no markdown children, or a noun that is not lower-case words", () => {
    const part = { ...note, name: "Part", page: { noun: "part" } }
    const broken = {
      Part: part,
      Act: { ...part, name: "Act", page: { noun: "act of it" } },
      Shut: { ...part, name: "Shut", children: none },
      Loud: { ...part, name: "Loud", page: { noun: "Part" } },
      Blank: { ...part, name: "Blank", page: { noun: "" } },
      Mixed: { ...part, name: "Mixed", page: { noun: "part Two" } },
    } satisfies Registry
    expect(registryProblems(broken)).toEqual([
      "Shut: is a page, so its markdown children are the page",
      'Loud: a page\'s noun is lower-case words, as "chapter"',
      'Blank: a page\'s noun is lower-case words, as "chapter"',
      'Mixed: a page\'s noun is lower-case words, as "chapter"',
    ])
  })

  it("names a task that reads its own form first and has none, and one that reads the PATH anew and starts no process", () => {
    const broken = {
      Note: note,
      Fills: { ...shell, name: "Fills", inheritsFields: true },
      Fresh: { ...shell, name: "Fresh", effects: [], freshPath: true },
      Shell: { ...shell, freshPath: true },
    } satisfies Registry
    expect(registryProblems(broken)).toEqual([
      "Fills: reads its own form first (inheritsFields), but has none (fields)",
      "Fresh: reads the PATH anew for its run (freshPath), but starts no process (effects)",
    ])
  })

  it("names an entry filed under another tag, a bad tag or version, and a broken alias", () => {
    const broken = {
      Shell: shell,
      Note: { ...note, name: "Notice" },
      lower: { ...note, name: "lower" },
      Old: { ...note, name: "Old", since: "next" },
      Zsh: { ...bash, name: "Zsh", of: { ...shell, name: "Copy" } },
    } satisfies Registry
    expect(registryProblems(broken)).toEqual([
      "Note: its entry is named Notice",
      "lower: a tag is PascalCase",
      "Old: since next is not a version",
      "Zsh: aliases Copy, which is not in the registry",
    ])
  })
})

describe("folderOf", () => {
  it("is the block's name in kebab case, as blocks/ names its folders", () => {
    expect(["Greeting", "DeployApp", "SignInAgain", "S3Bucket"].map(folderOf)).toEqual([
      "greeting",
      "deploy-app",
      "sign-in-again",
      "s3-bucket",
    ])
  })
})
