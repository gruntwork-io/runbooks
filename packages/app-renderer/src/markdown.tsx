import { Option, Schema } from "effect"
import { Check, Copy } from "lucide-react"
import { createElement, Fragment, type Key, type ReactNode } from "react"
import {
  assetUrl,
  type DocumentView,
  framedBlocksIn,
  MarkdownPart,
  markedInvisible,
  markedOneLine,
  type TickKey,
} from "@runbooks/core/protocol"
import { useCopyToClipboard } from "@runbooks/ui/clipboard"
import { findOpens } from "./find/matches.ts"
import { NO_TICKS, useInstructionMode, useShownViews, useTicking } from "./following.ts"
import { FootnoteLink, PlaceLink, Unlinked } from "./links/placeLink.tsx"
import { footnoteId, textOf } from "./palette/sections.ts"
import { ScriptCode, ScriptText } from "./scriptText.tsx"

type TreeNode = DocumentView["tree"]

type Part = MarkdownPart
const decodePart = Schema.decodeUnknownOption(MarkdownPart)

const ELEMENTS: ReadonlySet<string> = new Set(
  [
    "div span p br hr blockquote pre code kbd samp var",
    "h1 h2 h3 h4 h5 h6 ul ol li dl dt dd",
    "table caption thead tbody tfoot tr th td",
    "details summary figure figcaption section article aside",
    "b strong i em u s del ins mark small sub sup abbr cite q dfn time",
  ].flatMap((line) => line.split(" ")),
)

const AROUND_NO_BLOCK: ReadonlySet<string> = new Set(["u", "ins", "s", "del", "abbr", "summary"])

const VOID: ReadonlySet<string> = new Set(["br", "hr"])

const MEDIA: ReadonlyMap<string, string> = new Map([
  ["img", "Image"],
  ["video", "Video"],
  ["audio", "Audio"],
  ["source", "Media"],
])

const MEDIA_PROPS: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
  [
    "img",
    new Map([
      ["alt", "alt"],
      ["width", "width"],
      ["height", "height"],
    ]),
  ],
  [
    "video",
    new Map([
      ["controls", "controls"],
      ["preload", "preload"],
      ["muted", "muted"],
      ["loop", "loop"],
      ["width", "width"],
      ["height", "height"],
    ]),
  ],
  [
    "audio",
    new Map([
      ["controls", "controls"],
      ["preload", "preload"],
      ["muted", "muted"],
      ["loop", "loop"],
    ]),
  ],
  ["source", new Map()],
])

const KNOWN_ELEMENTS: ReadonlySet<string> = new Set([...ELEMENTS, ...MEDIA.keys(), "a"])

const PROPS: ReadonlyMap<string, string> = new Map([
  ["title", "title"],
  ["style", "style"],
])
const ELEMENT_PROPS: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
  ["details", new Map([["open", "open"]])],
  ["ol", new Map([["start", "start"]])],
  [
    "td",
    new Map([
      ["colspan", "colSpan"],
      ["rowspan", "rowSpan"],
    ]),
  ],
  [
    "th",
    new Map([
      ["colspan", "colSpan"],
      ["rowspan", "rowSpan"],
    ]),
  ],
])

const Style = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number]))
const decodeStyle = Schema.decodeUnknownOption(Style)

const STYLE_PROPERTIES: ReadonlySet<string> = new Set([
  "color",
  "background",
  "backgroundcolor",
  "fontfamily",
  "fontsize",
  "fontstyle",
  "fontweight",
  "fontvariant",
  "textalign",
  "textdecoration",
  "textdecorationline",
  "textdecorationcolor",
  "textdecorationstyle",
  "texttransform",
  "whitespace",
  "wordbreak",
  "overflowwrap",
  "padding",
  "paddingtop",
  "paddingright",
  "paddingbottom",
  "paddingleft",
  "border",
  "borderwidth",
  "borderstyle",
  "bordercolor",
  "borderradius",
  "bordertop",
  "borderright",
  "borderbottom",
  "borderleft",
  "bordercollapse",
  "width",
  "minwidth",
  "maxwidth",
  "height",
  "minheight",
  "maxheight",
  "liststyletype",
])

const HOLDER_STYLE = { overflow: "visible" } as const

function authorStyle(value: unknown): Record<string, string | number> | undefined {
  const style = decodeStyle(value)
  if (Option.isNone(style)) return undefined
  const kept = Object.entries(style.value).filter(
    ([name]) =>
      !name.startsWith("-") && STYLE_PROPERTIES.has(name.toLowerCase().replaceAll("-", "")),
  )
  return kept.length === 0 ? undefined : Object.fromEntries(kept)
}

function holdsBlock(tree: TreeNode): boolean {
  return (tree.children ?? []).some((child) => read(child).type === "block" || holdsBlock(child))
}

export interface Introduction {
  /** The runs of the root's parts that fold, each from its first part to one past its last. */
  readonly runs: ReadonlyArray<readonly [number, number]>
  /** Whether one first-level heading is all that folds. */
  readonly titleOnly: boolean
  readonly headed: boolean
  /** The text of its first first-level heading that has any. */
  readonly title: string | undefined
}

function isTitle(tree: TreeNode): boolean {
  const part = read(tree)
  return part.type === "heading" ? part.depth === 1 : isElement(tree, "h1")
}

const titlesIn = (tree: TreeNode): TreeNode[] =>
  isTitle(tree) ? [tree] : (tree.children ?? []).flatMap(titlesIn)

/** The text above the first chapter's block, which later chapters fold away. */
export function introductionOf(tree: TreeNode, chapter: number): Introduction {
  const runs: Array<readonly [number, number]> = []
  const drawn: TreeNode[] = []
  let start = 0
  let before = 0
  for (const [index, child] of (tree.children ?? []).entries()) {
    const part = read(child)
    const block = part.type === "block"
    if (!block && !holdsBlock(child)) {
      const blank = part.type === "text" && part.value.trim() === ""
      if (part.type !== "definition" && !blank) drawn.push(child)
      continue
    }
    if (drawn.length > before) runs.push([start, index])
    before = drawn.length
    start = index + 1
    if (block && part.index === chapter) break
  }
  const only = drawn.length === 1 ? drawn[0] : undefined
  const titles = drawn.flatMap(titlesIn)
  return {
    runs,
    titleOnly: only !== undefined && isTitle(only),
    headed: titles.length > 0,
    title: titles.map((title) => textOf(title).trim()).find((text) => text !== ""),
  }
}

type Read = Part | { readonly type: "unknown"; readonly label: string }

function read(tree: TreeNode): Read {
  const part = decodePart(tree)
  if (Option.isNone(part)) return { type: "unknown", label: tree.type }
  const { value } = part
  if (
    (value.type === "mdxJsxFlowElement" || value.type === "mdxJsxTextElement") &&
    !KNOWN_ELEMENTS.has(value.name)
  )
    return { type: "unknown", label: `<${value.name}>` }
  return value
}

export function linkTarget(url: string): string | undefined {
  if (url.startsWith("#")) return url
  const parsed = URL.parse(url)
  if (parsed === null) return undefined
  return parsed.protocol === "http:" ||
    parsed.protocol === "https:" ||
    parsed.protocol === "mailto:"
    ? parsed.href
    : undefined
}

export function unknownParts(tree: TreeNode): ReadonlyMap<string, number> {
  const counts = new Map<string, number>()
  const visit = (node: TreeNode) => {
    const part = read(node)
    if (part.type === "unknown") counts.set(part.label, (counts.get(part.label) ?? 0) + 1)
    node.children?.forEach(visit)
  }
  visit(tree)
  return counts
}

interface Definition {
  readonly url: string
  readonly title?: string | null
}

type Frame = (props: {
  readonly block: DocumentView["blocks"][number]
  readonly runbook: string
  readonly session: string
  readonly onPage: ReadonlySet<string>
  readonly children: ReactNode
}) => ReactNode

interface Walk {
  readonly Frame: Frame | undefined
  readonly blocks: DocumentView["blocks"]
  readonly definitions: ReadonlyMap<string, Definition>
  /** The footnotes of a text that isn't the runbook's own, such as a field's description. */
  readonly ownNotes: ReadonlySet<string>
  readonly runbook: string | undefined
  readonly session: string | undefined
  readonly framed: ReadonlySet<string>
  readonly frameKeys: ReadonlyMap<number, string>
  readonly inline: boolean
  readonly tickable: boolean
  readonly ticks: ReadonlyMap<TickKey, boolean>
  readonly onTick: (tick: TickKey, ticked: boolean) => void
  readonly sections: ReadonlyMap<TreeNode, string>
}

function definitionsIn(tree: TreeNode): Walk["definitions"] {
  const found = new Map<string, Definition>()
  const visit = (node: TreeNode) => {
    const part = read(node)
    if (part.type === "definition" && !found.has(part.identifier)) found.set(part.identifier, part)
    node.children?.forEach(visit)
  }
  visit(tree)
  return found
}

const NO_NOTES: ReadonlySet<string> = new Set()

function notesIn(tree: TreeNode): ReadonlySet<string> {
  const part = read(tree)
  const inside = (tree.children ?? []).flatMap((child) => [...notesIn(child)])
  return new Set(part.type === "footnoteDefinition" ? [part.identifier, ...inside] : inside)
}

export function framedIn(
  tree: TreeNode,
  blocks: DocumentView["blocks"],
  hidden?: (index: number) => boolean,
): ReadonlySet<string> {
  return new Set(framedBlocksIn(tree, blocks, hidden).flatMap((block) => block.id ?? []))
}

export function useShownFrames(
  document: Pick<DocumentView, "tree" | "blocks">,
): ReadonlySet<string> {
  const shownViews = useShownViews()
  const instructionMode = useInstructionMode()
  return framedIn(
    document.tree,
    document.blocks,
    (index) => !instructionMode && shownViews?.get(index)?.hidden === true,
  )
}

function frameKeysOf(blocks: DocumentView["blocks"]): Walk["frameKeys"] {
  const seen = new Map<string, number>()
  const keys = new Map<number, string>()
  for (const block of blocks) {
    if (block.id === undefined) continue
    const earlier = seen.get(block.id) ?? 0
    seen.set(block.id, earlier + 1)
    keys.set(block.index, `block:${block.id}:${earlier}`)
  }
  return keys
}

type Drawn =
  | {
      readonly document: Pick<DocumentView, "tree"> & { readonly blocks: readonly [] }
      readonly Frame?: never
    }
  | { readonly document: Pick<DocumentView, "tree" | "blocks">; readonly Frame: Frame }

export type MarkdownProps = Drawn & {
  readonly runbook: string
  readonly session: string
  readonly page?: ((index: number, frame: ReactNode, key: Key) => ReactNode) | undefined
  readonly arrange?: ((drawn: ReactNode[]) => ReactNode[]) | undefined
  readonly sections?: ReadonlyMap<TreeNode, string>
}

export function Markdown(props: MarkdownProps) {
  return drawMarkdown({ ...props, framed: useShownFrames(props.document), ...useTicking() })
}

const NO_TICK = () => {}

export function drawMarkdown({
  document,
  Frame,
  runbook,
  session,
  page,
  arrange = (drawn) => drawn,
  sections = new Map(),
  framed,
  ticks = NO_TICKS,
  onTick = NO_TICK,
}: MarkdownProps & {
  readonly framed: ReadonlySet<string>
  readonly ticks?: Walk["ticks"]
  readonly onTick?: Walk["onTick"]
}) {
  const walk: Walk = {
    Frame,
    blocks: document.blocks,
    definitions: definitionsIn(document.tree),
    ownNotes: NO_NOTES,
    runbook,
    session,
    framed,
    frameKeys: frameKeysOf(document.blocks),
    inline: false,
    tickable: true,
    ticks,
    onTick,
    sections,
  }
  if (page === undefined) return render(document.tree, 0, walk)
  const parts = (document.tree.children ?? []).map((child, index) => {
    const drawn = render(child, index, walk)
    const part = read(child)
    return part.type === "block"
      ? page(part.index, drawn, walk.frameKeys.get(part.index) ?? index)
      : drawn
  })
  return <>{arrange(parts)}</>
}

export function InlineMarkdown({
  tree,
  runbook,
  session,
}: {
  readonly tree: TreeNode
  readonly runbook: string
  readonly session: string
}) {
  const walk: Walk = {
    Frame: undefined,
    blocks: [],
    definitions: definitionsIn(tree),
    ownNotes: notesIn(tree),
    runbook,
    session,
    framed: new Set(),
    frameKeys: new Map(),
    inline: true,
    tickable: true,
    ...useTicking(),
    sections: new Map(),
  }
  return render(tree, 0, walk)
}

export function CodeMarkdown({
  tree,
  inline = false,
}: {
  readonly tree: TreeNode
  readonly inline?: boolean
}) {
  const walk: Walk = {
    Frame: undefined,
    blocks: [],
    definitions: definitionsIn(tree),
    ownNotes: NO_NOTES,
    runbook: undefined,
    session: undefined,
    framed: new Set(),
    frameKeys: new Map(),
    inline,
    tickable: false,
    ticks: NO_TICKS,
    onTick: NO_TICK,
    sections: new Map(),
  }
  return render(tree, 0, walk)
}

function FencedCode({
  value,
  lang,
}: {
  readonly value: string
  readonly lang: string | null | undefined
}) {
  const { result, copy } = useCopyToClipboard()
  const copied = result?._tag === "Copied"
  const label = copied ? "Copied!" : "Copy code"
  const Icon = copied ? Check : Copy
  return (
    <div className="code-block">
      <ScriptCode text={value} language={lang ?? undefined} />
      <button
        type="button"
        className="code-block-copy"
        title={label}
        aria-label={label}
        onClick={() => void copy(`${value}\n`)}
      >
        <Icon aria-hidden="true" />
      </button>
    </div>
  )
}

function assetOf(url: string, walk: Walk): string | undefined {
  return walk.session === undefined ? undefined : assetUrl(url, walk.session)
}

function children(tree: TreeNode, walk: Walk): ReactNode[] {
  return (tree.children ?? []).map((child, index) => render(child, index, walk))
}

function render(tree: TreeNode, key: number, walk: Walk): ReactNode {
  const part = read(tree)
  switch (part.type) {
    case "root":
    case "tableRow":
    case "tableCell":
      return <Fragment key={key}>{children(tree, walk)}</Fragment>
    case "paragraph":
      return walk.inline ? (
        <Fragment key={key}>{children(tree, walk)}</Fragment>
      ) : (
        <p key={key}>{children(tree, walk)}</p>
      )
    case "heading":
      return createElement(
        `h${part.depth}`,
        { key, id: walk.sections.get(tree) },
        children(tree, walk),
      )
    case "blockquote":
      return <blockquote key={key}>{children(tree, walk)}</blockquote>
    case "emphasis":
      return <em key={key}>{children(tree, walk)}</em>
    case "strong":
      return <strong key={key}>{children(tree, walk)}</strong>
    case "delete":
      return holdsBlock(tree) ? (
        <Fragment key={key}>{children(tree, walk)}</Fragment>
      ) : (
        <del key={key}>{children(tree, walk)}</del>
      )
    case "thematicBreak":
      return <hr key={key} />
    case "break":
      return <br key={key} />
    case "text":
    case "html":
      return <ScriptText key={key} text={part.value} />
    case "inlineCode":
      return (
        <code key={key}>
          <ScriptText text={part.value} />
        </code>
      )
    case "code":
      return <FencedCode key={key} value={part.value} lang={part.lang} />
    case "list":
      return list(tree, part, key, walk)
    case "listItem":
      return listItem(tree, part, key, false, walk)
    case "table":
      return table(tree, part, key, walk)
    case "link":
      return link(part.url, part.title, tree, key, walk)
    case "linkReference": {
      const definition = walk.definitions.get(part.identifier)
      return definition === undefined ? (
        <Fragment key={key}>{children(tree, walk)}</Fragment>
      ) : (
        link(definition.url, definition.title, tree, key, walk)
      )
    }
    case "image":
      return image(part.alt, part.url, key, walk)
    case "imageReference":
      return image(part.alt, walk.definitions.get(part.identifier)?.url ?? "", key, walk)
    case "definition":
      return null
    case "footnoteReference": {
      const id = footnoteId(part.identifier)
      const number = <ScriptText text={part.label ?? part.identifier} oneLine />
      return (
        <sup key={key}>
          {walk.runbook === undefined ? (
            <a href={`#${id}`}>{number}</a>
          ) : (
            <FootnoteLink id={id} own={walk.ownNotes.has(part.identifier)}>
              {number}
            </FootnoteLink>
          )}
        </sup>
      )
    }
    case "footnoteDefinition":
      return (
        <div key={key} className="footnote" id={footnoteId(part.identifier)}>
          <sup>
            <ScriptText text={part.label ?? part.identifier} oneLine />
          </sup>
          {children(tree, walk)}
        </div>
      )
    case "mdxJsxFlowElement":
    case "mdxJsxTextElement":
      return element(tree, part.name, part.props, key, walk)
    case "block": {
      const block = walk.blocks[part.index]
      const { Frame } = walk
      if (
        block === undefined ||
        Frame === undefined ||
        walk.runbook === undefined ||
        walk.session === undefined
      )
        return <Fragment key={key}>{children(tree, walk)}</Fragment>
      return (
        <Frame
          key={walk.frameKeys.get(part.index) ?? key}
          block={block}
          runbook={walk.runbook}
          session={walk.session}
          onPage={walk.framed}
        >
          {children(tree, walk)}
        </Frame>
      )
    }
    case "unknown":
      return (
        <Fragment key={key}>
          {tree.children !== undefined ? (
            children(tree, walk)
          ) : typeof tree["value"] === "string" ? (
            <ScriptText text={tree["value"]} />
          ) : null}
        </Fragment>
      )
    default: {
      const unhandled: never = part
      throw new Error(`The walk has no case for ${JSON.stringify(unhandled)}.`)
    }
  }
}

function list(
  tree: TreeNode,
  part: Extract<Part, { type: "list" }>,
  key: number,
  walk: Walk,
): ReactNode {
  const items = tree.children ?? []
  const loose =
    part.spread === true ||
    items.some((item) => {
      const itemPart = read(item)
      return itemPart.type === "listItem" && itemPart.spread === true
    })
  const rendered = items.map((item, index) => {
    const itemPart = read(item)
    return itemPart.type === "listItem"
      ? listItem(item, itemPart, index, loose, walk)
      : render(item, index, walk)
  })
  return part.ordered === true ? (
    <ol key={key} start={part.start ?? undefined}>
      {rendered}
    </ol>
  ) : (
    <ul key={key}>{rendered}</ul>
  )
}

function listItem(
  tree: TreeNode,
  part: Extract<Part, { type: "listItem" }>,
  key: number,
  loose: boolean,
  walk: Walk,
): ReactNode {
  const { tick } = part
  const box =
    typeof part.checked !== "boolean" ? null : tick === undefined ? (
      <input key="task" type="checkbox" disabled={!walk.tickable} defaultChecked={part.checked} />
    ) : (
      <input
        key="task"
        type="checkbox"
        disabled={!walk.tickable}
        checked={walk.ticks.get(tick) ?? part.checked}
        onChange={(event) => walk.onTick(tick, event.currentTarget.checked)}
      />
    )
  const items = tree.children ?? []
  const leadsWithParagraph = items[0] !== undefined && read(items[0]).type === "paragraph"
  const rendered = items.map((child, index) => {
    if (read(child).type !== "paragraph") return render(child, index, walk)
    const inner = [...(index === 0 && box !== null ? [box] : []), ...children(child, walk)]
    return loose ? <p key={index}>{inner}</p> : <Fragment key={index}>{inner}</Fragment>
  })
  return (
    <li key={key} className={box === null ? undefined : "task"}>
      {leadsWithParagraph ? null : box}
      {rendered}
    </li>
  )
}

function table(
  tree: TreeNode,
  part: Extract<Part, { type: "table" }>,
  key: number,
  walk: Walk,
): ReactNode {
  const [head, ...body] = tree.children ?? []
  const align = part.align ?? []
  const row = (rowNode: TreeNode, rowKey: number, cell: "th" | "td") => (
    <tr key={rowKey}>
      {(rowNode.children ?? []).map((cellNode, column) => {
        const side = align[column]
        return createElement(
          cell,
          { key: column, style: side ? { textAlign: side } : undefined },
          children(cellNode, walk),
        )
      })}
    </tr>
  )
  return (
    <table key={key} style={holdsBlock(tree) ? HOLDER_STYLE : undefined}>
      {head === undefined ? null : <thead>{row(head, 0, "th")}</thead>}
      {body.length === 0 ? null : (
        <tbody>{body.map((rowNode, index) => row(rowNode, index, "td"))}</tbody>
      )}
    </table>
  )
}

function link(
  url: string,
  title: string | null | undefined,
  tree: TreeNode,
  key: number,
  walk: Walk,
): ReactNode {
  const target = holdsBlock(tree) ? undefined : linkTarget(url)
  const content = children(tree, walk)
  if (target === undefined)
    return (
      <Unlinked key={key} reason={url}>
        {content}
      </Unlinked>
    )
  if (target.startsWith("#") && walk.runbook !== undefined)
    return (
      <PlaceLink key={key} href={target} title={title}>
        {content}
      </PlaceLink>
    )
  return (
    <a
      key={key}
      href={target}
      title={typeof title === "string" ? markedInvisible(title) : undefined}
    >
      {content}
    </a>
  )
}

function media(kind: string, alt: string | null | undefined, url: string, key: number): ReactNode {
  return (
    <span key={key} className="media" data-media={kind.toLowerCase()}>
      {kind}
      {alt ? (
        <>
          {": "}
          <ScriptText text={alt} oneLine />
        </>
      ) : null}
      {url === "" ? null : (
        <>
          {" ("}
          <ScriptText text={url} oneLine />
          {")"}
        </>
      )}
    </span>
  )
}

function image(alt: string | null | undefined, url: string, key: number, walk: Walk): ReactNode {
  const src = assetOf(url, walk)
  if (src === undefined) return media("Image", alt, url, key)
  return <img key={key} src={src} alt={typeof alt === "string" ? markedOneLine(alt) : undefined} />
}

function isAssetSource(tree: TreeNode, walk: Walk): boolean {
  const part = read(tree)
  if (part.type !== "mdxJsxFlowElement" && part.type !== "mdxJsxTextElement") return false
  const src = part.name === "source" ? stringProp(part.props, "src") : undefined
  return src !== undefined && assetOf(src, walk) !== undefined
}

function isElement(tree: TreeNode, name: string): boolean {
  const part = read(tree)
  return (
    (part.type === "mdxJsxFlowElement" || part.type === "mdxJsxTextElement") && part.name === name
  )
}

function mediaElement(
  tree: TreeNode,
  name: string,
  kind: string,
  props: Readonly<Record<string, unknown>>,
  key: number,
  walk: Walk,
): ReactNode {
  const written = stringProp(props, "src")
  const src = written === undefined ? undefined : assetOf(written, walk)
  const playable = name === "video" || name === "audio"
  const holding = playable && holdsBlock(tree)
  const inside = (child: TreeNode): boolean =>
    !holding || (isElement(child, "source") && !holdsBlock(child))
  const all = tree.children ?? []
  const fromSources =
    written === undefined &&
    playable &&
    all.some((child) => inside(child) && isAssetSource(child, walk))
  if (src === undefined && !fromSources)
    return (
      <Fragment key={key}>
        {media(kind, stringProp(props, "alt") ?? stringProp(props, "title"), written ?? "", 0)}
        {children(tree, walk)}
      </Fragment>
    )
  const kept: Record<string, unknown> = { src }
  const allowed = MEDIA_PROPS.get(name)
  for (const [writtenName, value] of Object.entries(props)) {
    const lower = writtenName.toLowerCase()
    if (name === "video" && lower === "poster") {
      const poster = typeof value === "string" ? assetOf(value, walk) : undefined
      if (poster !== undefined) kept["poster"] = poster
      continue
    }
    const prop = allowed?.get(lower)
    if (prop === undefined) continue
    if (typeof value === "string") kept[prop] = prop === "alt" ? markedOneLine(value) : value
    else if (typeof value === "number" || typeof value === "boolean") kept[prop] = value
  }
  if (!playable)
    return (
      <Fragment key={key}>
        {createElement(name, kept)}
        {children(tree, walk)}
      </Fragment>
    )
  if (!holding) return createElement(name, { key, ...kept }, children(tree, walk))
  const drawn = (within: boolean): ReactNode[] =>
    all.flatMap((child, index) => (inside(child) === within ? [render(child, index, walk)] : []))
  return (
    <Fragment key={key}>
      {createElement(name, kept, drawn(true))}
      {drawn(false)}
    </Fragment>
  )
}

function stringProp(props: Readonly<Record<string, unknown>>, name: string): string | undefined {
  for (const [written, value] of Object.entries(props))
    if (written.toLowerCase() === name && typeof value === "string") return value
  return undefined
}

function element(
  tree: TreeNode,
  name: string,
  props: Readonly<Record<string, unknown>>,
  key: number,
  walk: Walk,
): ReactNode {
  if (name === "a")
    return link(stringProp(props, "href") ?? "", stringProp(props, "title"), tree, key, walk)
  if (AROUND_NO_BLOCK.has(name) && holdsBlock(tree))
    return <Fragment key={key}>{children(tree, walk)}</Fragment>
  const kind = MEDIA.get(name)
  if (kind !== undefined) return mediaElement(tree, name, kind, props, key, walk)
  const empty = VOID.has(name)
  const holding = !empty && holdsBlock(tree)
  const kept: Record<string, unknown> = holding ? { style: HOLDER_STYLE } : {}
  const own = ELEMENT_PROPS.get(name)
  for (const [written, value] of Object.entries(props)) {
    const lower = written.toLowerCase()
    const prop = (holding ? undefined : PROPS.get(lower)) ?? own?.get(lower)
    if (prop === undefined || (holding && prop === "rowSpan")) continue
    if (prop === "style") {
      const style = authorStyle(value)
      if (style !== undefined) kept[prop] = style
    } else if (typeof value === "string")
      kept[prop] = prop === "title" ? markedInvisible(value) : value
    else if (typeof value === "number" || typeof value === "boolean") kept[prop] = value
  }
  if (name === "details") kept["ref"] = findOpens
  if (name === "details" && holding) kept["open"] = true
  const section = walk.sections.get(tree)
  if (section !== undefined) kept["id"] = section
  if (!empty) return createElement(name, { key, ...kept }, children(tree, walk))
  return (
    <Fragment key={key}>
      {createElement(name, kept)}
      {children(tree, walk)}
    </Fragment>
  )
}
