import { afterAll, describe, expect, expectTypeOf, it } from "bun:test"
import { existsSync, readdirSync } from "node:fs"
import path from "node:path"
import { Schema, Stream } from "effect"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import {
  type Alias,
  type BlockClass,
  defineDisplay,
  defineTask,
} from "@runbooks/blocks-core/contract"
import {
  blocksOf,
  folderOf,
  isAlias,
  isChooser,
  type Registry,
  viewDataOf,
  viewPropsSchema,
} from "@runbooks/blocks-core/registry"
import type { ViewDataView } from "@runbooks/core/protocol"
import { installDom } from "@runbooks/ui/test-dom"
import * as registry from "./index.ts"
import type { Shaped, View, ViewProps, ViewRequest, ViewShape, ViewsFor } from "./viewMap.ts"

const uninstall = installDom()
afterAll(uninstall)
const ownViews = await import("./views.ts")
const { variantViewKey, views, viewsFromJson } = await import("./viewMap.ts")
const classless = (markup: string) => markup.replace(/ class="[^"]*"/, "")

const NoteProps = Schema.Struct({ title: Schema.String })
const ShellProps = Schema.Struct({ shell: Schema.String })

const shell = defineTask({
  name: "Shell",
  since: "0.31.0",
  class: "task",
  props: ShellProps,
  children: { kind: "none" },
  references: {},
  effects: ["process"],
  outputs: () => ({}),
  run: () => Stream.empty,
  instruction: () => [],
})

const toy = {
  Note: defineDisplay({
    name: "Note",
    since: "0.31.0",
    class: "display",
    props: NoteProps,
    children: { kind: "markdown" },
    references: {},
  }),
  Shell: shell,
  Shows: defineTask({ ...shell, name: "Shows", shown: { props: ["shell"] } }),
  Bash: {
    name: "Bash",
    since: "0.31.0",
    of: shell,
    locked: { shell: "bash" },
  } satisfies Alias<typeof ShellProps>,
} satisfies Registry

const reading = <const L extends Shaped["shapes"], C extends object>(
  shapes: L,
  Own: C,
): C & Shaped<L> => Object.assign(Own, { shapes })

type Views = ViewsFor<typeof toy>
type NoteView = Shaped & View<typeof NoteProps.Type>
type ShellView = Shaped & View<typeof ShellProps.Type>
type BareView = Shaped & View<Pick<typeof ShellProps.Type, never>>

describe("the view map's type", () => {
  it("needs a view for each display block, and takes one for any other block", () => {
    expectTypeOf<{ Note: NoteView }>().toExtend<Views>()
    expectTypeOf<{ Note: NoteView; Shell: BareView; Shows: ShellView }>().toExtend<Views>()
    expectTypeOf<{ Shell: BareView }>().not.toExtend<Views>()
  })

  it("refuses a view whose props are not its block's", () => {
    expectTypeOf<{ Note: ShellView }>().not.toExtend<Views>()
  })

  it("gives another block's view only the props it shows", () => {
    expectTypeOf<{ Note: NoteView; Shell: ShellView }>().not.toExtend<Views>()
  })

  it("refuses a view that has no shape, reads a prop its shape lacks, or reads a finding as another type than its shape's", () => {
    const ShowsView = ({ props }: ViewProps<{ readonly shell: string }>) => props.shell
    const MayShow = ({ props }: ViewProps<{ readonly shell?: string }>) => props.shell
    const Counted = ({ findings }: ViewProps<{}, { readonly count: number }>) => findings?.count
    const bare = { class: "task", props: Schema.Struct({}) } as const
    const counts = { ...bare, findings: Schema.Struct({ count: Schema.String }) } as const
    viewsFromJson({ Shows: reading([{ ...bare, props: ShellProps }], ShowsView) })
    viewsFromJson({ Shows: reading([{ ...bare, props: ShellProps }], MayShow) })
    // @ts-expect-error its shape has no shell
    viewsFromJson({ Shows: reading([bare], ShowsView) })
    // @ts-expect-error nor does it for a view that can do without
    viewsFromJson({ Shows: reading([bare], MayShow) })
    // @ts-expect-error its shape's count is text
    viewsFromJson({ Shows: reading([counts], Counted) })
    const Bare = ({ props }: ViewProps<{ readonly shell: string }>) => props.shell
    // @ts-expect-error it has none
    expect(() => viewsFromJson({ Shows: Bare })).toThrow()
  })

  it("has no slot for an alias or a tag the registry lacks", () => {
    expectTypeOf<keyof Views>().toEqualTypeOf<"Note" | "Shell" | "Shows">()
  })

  it("lets a view ask only for what the engine takes from a view", () => {
    expectTypeOf<ViewRequest["_tag"]>().toEqualTypeOf<
      | "RunBlock"
      | "CancelBlock"
      | "ResetBlock"
      | "SetValues"
      | "ActOnCredential"
      | "AcceptNextFiles"
      | "KeepNextFiles"
    >()
    expectTypeOf<{ _tag: "RunBlock" }>().toExtend<ViewRequest>()
    expectTypeOf<{ _tag: "SetValues" }>().not.toExtend<ViewRequest>()
  })
})

describe("a view map drawing from the props the engine sends", () => {
  const CountProps = Schema.Struct({ count: Schema.NumberFromString })
  const countShape = { class: "display", props: CountProps } as const
  const CountView: View<typeof CountProps.Type> = ({ props, status, children }) =>
    createElement("p", null, `${props.count + 1} ${status?._tag ?? "no status"}`, children)
  const drawnFrom = (
    Drawn: View<Schema.Json, Schema.Json, Schema.Json> | undefined,
    props: Schema.Json,
  ) => {
    if (Drawn === undefined) throw new Error("no view")
    return renderToStaticMarkup(
      createElement(
        Drawn,
        {
          props,
          markdown: {},
          status: undefined,
          act: () => {},
          lookup: () => () => {},
          slot: () => null,
          sectionSlot: () => null,
          resultLine: () => null,
          belowLine: () => null,
          rowButton: () => null,
          hidden: { has: () => false, hide: () => {}, notKept: () => undefined },
          assetUrl: (url) => `asset:${url}`,
          oneLine: (text) => text,
          heard: (word) => word,
          instructionMode: false,
        },
        "Its markdown.",
      ),
    )
  }
  const drawn = (props: Schema.Json) =>
    drawnFrom(viewsFromJson({ Count: reading([countShape], CountView) }).Count, props)

  it("gives a view its block's props, decoded with its shape's schema", () => {
    expect(drawn({ count: "7" })).toBe("<p>8 no statusIts markdown.</p>")
  })

  it("passes the view the frame's asset URLs for its session", () => {
    const AssetView: View<typeof CountProps.Type> = ({ assetUrl }) =>
      createElement("p", null, assetUrl("./assets/a.png"))
    expect(
      drawnFrom(viewsFromJson({ Count: reading([countShape], AssetView) }).Count, { count: "1" }),
    ).toBe("<p>asset:./assets/a.png</p>")
  })

  it("gives a view only the props its shape has", () => {
    const GreetView: View<{ readonly name: string }> = ({ props }) =>
      createElement("p", null, JSON.stringify(props))
    const props = Schema.Struct({ name: Schema.String })
    const Drawn = viewsFromJson({ Greet: reading([{ class: "form", props }], GreetView) }).Greet
    expect(drawnFrom(Drawn, { name: "Ada" })).toBe("<p>{&quot;name&quot;:&quot;Ada&quot;}</p>")
    expect(drawnFrom(Drawn, { name: "Ada", token: "tok" })).toBe(
      "<p>{&quot;name&quot;:&quot;Ada&quot;}</p>",
    )
  })

  it("draws a line that says so for props its shape's schema does not decode", () => {
    expect(classless(drawn({ count: 7 }))).toBe(
      "<p>The window can&#x27;t read the props of &lt;Count&gt;.</p>",
    )
  })

  it("gives a task's view what its latest run found, decoded with its shape's schema, and says so when that does not decode", () => {
    const Found = Schema.Struct({ count: Schema.NumberFromString })
    const checks = {
      Checks: defineTask({
        name: "Checks",
        since: "0.31.0",
        class: "task",
        props: Schema.Struct({}),
        children: { kind: "none" },
        references: {},
        effects: [],
        outputs: () => ({}),
        run: () => Stream.empty,
        instruction: () => [],
        findings: Found,
      }),
    } satisfies Registry
    const ChecksView: View<{}, typeof Found.Type> = ({ findings }) =>
      createElement("p", null, findings === undefined ? "none yet" : `${findings.count + 1} found`)
    const shape = { class: "task", props: Schema.Struct({}), findings: Found } as const
    const Drawn = viewsFromJson({ Checks: reading([shape], ChecksView) }).Checks
    if (Drawn === undefined) throw new Error("no view")
    const drawnWith = (findings?: Schema.Json) =>
      renderToStaticMarkup(
        createElement(Drawn, {
          props: {},
          markdown: {},
          status: undefined,
          act: () => {},
          lookup: () => () => {},
          slot: () => null,
          sectionSlot: () => null,
          resultLine: () => null,
          belowLine: () => null,
          rowButton: () => null,
          hidden: { has: () => false, hide: () => {}, notKept: () => undefined },
          assetUrl: (url) => url,
          oneLine: (text) => text,
          heard: (word) => word,
          instructionMode: false,
          ...(findings === undefined ? {} : { findings }),
        }),
      )
    expect(drawnWith({ count: "2" })).toBe("<p>3 found</p>")
    expect(drawnWith()).toBe("<p>none yet</p>")
    expect(classless(drawnWith({ count: 2 }))).toBe(
      "<p>The window can&#x27;t read what &lt;Checks&gt;&#x27;s latest run found.</p>",
    )
    const CountFound: View<typeof CountProps.Type> = ({ findings }) =>
      createElement("p", null, String(findings))
    const Count = viewsFromJson({ Count: reading([countShape], CountFound) }).Count
    if (Count === undefined) throw new Error("no view")
    expect(
      renderToStaticMarkup(
        createElement(Count, {
          props: { count: "1" },
          markdown: {},
          status: undefined,
          act: () => {},
          lookup: () => () => {},
          slot: () => null,
          sectionSlot: () => null,
          resultLine: () => null,
          belowLine: () => null,
          rowButton: () => null,
          hidden: { has: () => false, hide: () => {}, notKept: () => undefined },
          assetUrl: (url) => url,
          oneLine: (text) => text,
          heard: (word) => word,
          instructionMode: false,
          findings: { count: "2" },
        }),
      ),
    ).toBe("<p>undefined</p>")
    expectTypeOf<NonNullable<ViewsFor<typeof checks>["Checks"]>>().toEqualTypeOf<
      Shaped & View<{}, { readonly count: number }>
    >()
  })

  it("gives a view what its block read for it, a Read's data decoded with its shape's schema, each other state as the engine sent it, and says so when the data does not decode", () => {
    const Gauged = Schema.Struct({ count: Schema.NumberFromString })
    const GaugeView: View<{}, never, typeof Gauged.Type> = ({ viewData }) =>
      createElement(
        "p",
        null,
        viewData === undefined
          ? "nothing read"
          : viewData._tag === "Read"
            ? `${viewData.data.count + 1} read`
            : viewData._tag,
      )
    const shape = { class: "display", props: Schema.Struct({}), viewData: Gauged } as const
    const Drawn = viewsFromJson({ Gauge: reading([shape], GaugeView) }).Gauge
    if (Drawn === undefined) throw new Error("no view")
    const drawnWith = (viewData?: ViewDataView) =>
      renderToStaticMarkup(
        createElement(Drawn, {
          props: {},
          markdown: {},
          status: undefined,
          act: () => {},
          lookup: () => () => {},
          slot: () => null,
          sectionSlot: () => null,
          resultLine: () => null,
          belowLine: () => null,
          rowButton: () => null,
          hidden: { has: () => false, hide: () => {}, notKept: () => undefined },
          assetUrl: (url) => url,
          oneLine: (text) => text,
          heard: (word) => word,
          instructionMode: false,
          ...(viewData === undefined ? {} : { viewData }),
        }),
      )
    expect(drawnWith({ _tag: "Read", data: { count: "2" } })).toBe("<p>3 read</p>")
    expect(drawnWith({ _tag: "Reading" })).toBe("<p>Reading</p>")
    expect(drawnWith({ _tag: "TooLarge" })).toBe("<p>TooLarge</p>")
    expect(drawnWith()).toBe("<p>nothing read</p>")
    expect(classless(drawnWith({ _tag: "Read", data: { count: 2 } }))).toBe(
      "<p>The window can&#x27;t read what &lt;Gauge&gt; read for its view.</p>",
    )
  })

  it("gives a chooser's view the props of the variant the document names, by its class", () => {
    const PickView: View<{ readonly text: string; readonly keys?: ReadonlyArray<number> }> = ({
      props,
    }) => createElement("p", null, JSON.stringify(props))
    const text = Schema.String
    const map = viewsFromJson({
      Pick: reading(
        [
          { class: "display", props: Schema.Struct({ text }) },
          {
            class: "form",
            props: Schema.Struct({ text, keys: Schema.Array(Schema.NumberFromString) }),
          },
        ],
        PickView,
      ),
    })
    expect(Object.keys(map).sort()).toEqual(["Pick display", "Pick form"])
    const props = { text: "Region?", keys: ["1", "2"] }
    const viewOf = (block: {
      readonly block: string
      readonly class: "display" | "form" | "task"
    }) => map[variantViewKey(block)] ?? map[block.block]
    expect(drawnFrom(viewOf({ block: "Pick", class: "form" }), props)).toBe(
      `<p>${JSON.stringify({ text: "Region?", keys: [1, 2] }).replaceAll('"', "&quot;")}</p>`,
    )
    expect(drawnFrom(viewOf({ block: "Pick", class: "display" }), props)).toBe(
      `<p>${JSON.stringify({ text: "Region?" }).replaceAll('"', "&quot;")}</p>`,
    )
    expect(viewOf({ block: "Pick", class: "task" })).toBeUndefined()
  })
})

const fieldsIn = (schema: Schema.Top | undefined): Readonly<Record<string, unknown>> =>
  schema !== undefined && "fields" in schema ? (schema.fields as Record<string, unknown>) : {}

describe("the app's view map", () => {
  it("reads each block, in each class its tag has, by the block's own schemas, and no prop the engine doesn't send", () => {
    const classes = (of: ReadonlyArray<{ readonly class: BlockClass }>) =>
      of
        .map((each) => each.class)
        .sort()
        .join(", ")
    const strays = Object.entries(ownViews).flatMap(([tag, Own]) => {
      const shapes: ReadonlyArray<ViewShape> = Own.shapes
      const blocks = blocksOf(registry, tag)
      if (classes(shapes) !== classes(blocks))
        return [`${tag}: shapes for ${classes(shapes)}, blocks of ${classes(blocks)}`]
      return shapes.flatMap((shape) => {
        const block = blocks.find((each) => each.class === shape.class)!
        const sent = fieldsIn(viewPropsSchema(block))
        const findings = block.class === "task" ? block.findings : undefined
        return [
          ...Object.entries(fieldsIn(shape.props)).flatMap(([name, field]) =>
            sent[name] === field ? [] : [`${tag}: ${name}`],
          ),
          ...(shape.findings === findings ? [] : [`${tag}: findings`]),
          ...(shape.viewData === viewDataOf(block)?.schema ? [] : [`${tag}: view data`]),
        ]
      })
    })
    expect(Object.keys(ownViews).length).toBeGreaterThan(0)
    expect(strays).toEqual([])
  })

  it("has a view for each display block in the registry, and others only for its blocks of another class", () => {
    const blocks = Object.keys(registry).flatMap((tag) => {
      const entry = (registry as Registry)[tag]!
      return isAlias(entry)
        ? []
        : blocksOf(registry, tag).map(
            (block) =>
              [
                isChooser(entry) ? variantViewKey({ block: tag, class: block.class }) : tag,
                block.class,
              ] as const,
          )
    })
    const display = blocks.flatMap(([tag, kind]) => (kind === "display" ? [tag] : []))
    expect(display.length).toBeGreaterThan(0)
    const drawn = Object.keys(views)
    expect(drawn.filter((tag) => display.includes(tag)).sort()).toEqual(display.sort())
    const others = blocks.filter(([tag, kind]) => kind !== "display" && drawn.includes(tag))
    expect(drawn.sort()).toEqual([...display, ...others.map(([tag]) => tag)].sort())
  })

  it("has a view, and findings to draw, for each task whose form folds away once it is done", () => {
    const folding = Object.keys(registry).filter((tag) =>
      blocksOf(registry, tag).some(
        (block) => block.class === "task" && block.folds?.includes("form") === true,
      ),
    )
    expect(folding.length).toBeGreaterThan(0)
    const unseen = folding.filter((tag) => {
      const [block] = blocksOf(registry, tag)
      return (
        block?.class !== "task" ||
        block.findings === undefined ||
        !Object.keys(ownViews).some((name) => blocksOf(registry, name)[0] === block)
      )
    })
    expect(unseen).toEqual([])
  })

  it("draws each line of views.ts: each names a block in the registry, not an alias or a tag it lacks", () => {
    const strays = Object.keys(ownViews).filter((tag) => {
      const entry = Object.hasOwn(registry, tag) ? (registry as Registry)[tag] : undefined
      return entry === undefined || isAlias(entry)
    })
    expect(Object.keys(ownViews).length).toBeGreaterThan(0)
    expect(strays).toEqual([])
  })

  it("has a line in views.ts for each block folder with a View.tsx, as the registry has one for each with a block.ts", () => {
    const withView = readdirSync(import.meta.dir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() && existsSync(path.join(import.meta.dir, entry.name, "View.tsx")),
      )
      .map((entry) => entry.name)
    const lined = Object.keys(ownViews).flatMap((tag) => {
      const entry = Object.hasOwn(registry, tag) ? (registry as Registry)[tag] : undefined
      return entry === undefined || isAlias(entry) ? [] : [folderOf(entry.name)]
    })
    expect(withView.length).toBeGreaterThan(0)
    expect(lined.sort()).toEqual(withView.sort())
  })
})
