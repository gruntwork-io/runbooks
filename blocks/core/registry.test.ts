import { describe, expect, expectTypeOf, it } from "bun:test"
import { Context, Effect, Schema, Stream } from "effect"
import { type Alias, defineDisplay, defineTask, type TaskBlock } from "./contract.ts"
import {
  type BlockTags,
  type PropsOf,
  type Registry,
  registryProblems,
  resolveTag,
  type ServicesOf,
  type TagsOfClass,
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
  runbookFiles: () => [],
  provides: [],
  effects: [],
})

const ShellProps = Schema.Struct({ shell: Schema.String, command: Schema.String })

const shell = defineTask({
  name: "Shell",
  since: "0.31.0",
  class: "task",
  props: ShellProps,
  children: none,
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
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
  plugins: [],
})

const bash: Alias<typeof ShellProps.Type> = {
  name: "Bash",
  since: "0.31.0",
  of: "Shell",
  locked: { shell: "bash" },
}

const toy = { Note: note, Shell: shell, Bash: bash } satisfies Registry
type Toy = typeof toy

/** Shell, showing its `command`. */
const shows = {
  ...shell,
  name: "Shows",
  shown: { props: ["command"] },
} satisfies TaskBlock<typeof ShellProps.Type, "at", Clock, never, "command">

describe("the registry's types", () => {
  it("give each tag's props, through an alias too", () => {
    expectTypeOf<PropsOf<Toy["Note"]>>().toEqualTypeOf<{ readonly title: string }>()
    expectTypeOf<PropsOf<Toy["Bash"]>>().toEqualTypeOf<typeof ShellProps.Type>()
  })

  it("tell blocks from aliases, and blocks by class", () => {
    expectTypeOf<BlockTags<Toy>>().toEqualTypeOf<"Note" | "Shell">()
    expectTypeOf<TagsOfClass<Toy, "display">>().toEqualTypeOf<"Note">()
    expectTypeOf<TagsOfClass<Toy, "task">>().toEqualTypeOf<"Shell">()
  })

  it("collect the services the blocks need", () => {
    expectTypeOf<ServicesOf<Toy>>().toEqualTypeOf<Clock>()
    expectTypeOf<ServicesOf<{ Shows: typeof shows }>>().toEqualTypeOf<Clock>()
  })
})

describe("resolveTag", () => {
  it("finds a block by its tag", () => {
    expect(resolveTag(toy, "Shell")).toEqual({ tag: "Shell", block: shell, locked: {} })
  })

  it("finds an alias's block, with the props it locks", () => {
    expect(resolveTag(toy, "Bash")).toEqual({
      tag: "Bash",
      block: shell,
      locked: { shell: "bash" },
    })
  })

  it("knows no tag outside the registry, inherited ones included", () => {
    expect(resolveTag(toy, "Missing")).toBeUndefined()
    expect(resolveTag(toy, "toString")).toBeUndefined()
  })
})

describe("registryProblems", () => {
  it("finds none in a sound registry", () => {
    expect(registryProblems(toy)).toEqual([])
  })

  it("names a task that provides a repository without naming its path, or the reverse", () => {
    const clone = {
      ...shell,
      name: "Clone",
      provides: ["run", "repository"],
      paths: () => ({ target: { root: "working", path: "repo" } }),
      repository: "target",
    } satisfies TaskBlock<typeof ShellProps.Type, "at", Clock, "target">
    const broken = {
      Clone: clone,
      Lost: { ...clone, name: "Lost", repository: undefined },
      Stray: { ...clone, name: "Stray", provides: ["run"] },
    } satisfies Registry
    expect(registryProblems(broken)).toEqual([
      "Lost: provides repository, so it names the path it makes it in",
      "Stray: names a repository path, but does not provide repository",
    ])
  })

  it("names a block that shows props from a schema that is no struct, which a view's are picked from", () => {
    const broken = {
      Shows: shows,
      Unpicked: { ...shows, name: "Unpicked", props: Schema.Union([ShellProps]) },
    } satisfies Registry
    expect(registryProblems(broken)).toEqual([
      "Unpicked: shows props, but its props schema is no struct to pick them from",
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

  it("names an entry filed under another tag, a bad tag or version, and a broken alias", () => {
    const broken = {
      Shell: shell,
      Note: { ...note, name: "Notice" },
      lower: { ...note, name: "lower" },
      Old: { ...note, name: "Old", since: "next" },
      Zsh: { ...bash, name: "Zsh", of: "Missing" },
      Sh: { ...bash, name: "Sh", of: "Zsh" },
    } satisfies Registry
    expect(registryProblems(broken)).toEqual([
      "Note: its entry is named Notice",
      "lower: a tag is PascalCase",
      "Old: since next is not a version",
      "Zsh: aliases Missing, which is not in the registry",
      "Sh: aliases Zsh, which is an alias",
    ])
  })
})
