/**
 * The walk: a runbook's markdown, as the engine parsed it
 * (`DocumentView.tree`), rendered with React. The tree is the author's, so
 * the walk renders it as data:
 *
 * - Every element the page creates is named here. Nothing in the tree is
 *   parsed as HTML or run: an `html` node is its text.
 * - An HTML element the author wrote (`<div>`, `<kbd>`) is created only when
 *   `ELEMENTS` names it, with only the props `PROPS` names. React sets a
 *   `style` object through the CSSOM, which the CSP's `style-src` leaves
 *   alone. A style keeps only the properties `STYLE_PROPERTIES` names, so
 *   it can't move an element over a block or hide one, and an element that
 *   holds a block keeps none of it, nor its `title` or a cell's rowspan,
 *   and clips nothing (`HOLDER_STYLE`). A `<details>` that holds a block
 *   draws open, so it shows the block until the person closes it. One
 *   whose line or click reaches all it holds, which a block can't undo, is
 *   its children when it holds a block (`AROUND_NO_BLOCK`). A `<br>` or
 *   `<hr>` takes no children: any the author wrote follow it. Any other
 *   element is its children.
 * - A link is clickable only to an http, https or mailto URL, or to a `#`
 *   fragment in the document (`linkTarget`), and only when it holds no
 *   block: a click on Run or Approve would follow it too. Any other shows
 *   its text and its URL.
 * - An image, and an `<img>`, `<video>`, `<audio>` or `<source>`, whose URL
 *   names a file in the runbook's assets/ folder (the core's `assetUrl`) is created with
 *   that file's `runbook-asset:` URL, which main serves through its path
 *   guard, and only the props `MEDIA_PROPS` names. Any other shows its alt
 *   text and URL as text, and loads nothing: a remote URL, a path outside
 *   assets/, a `data:` or `file:` URL. What one holds that the browser
 *   would not draw follows it (`mediaElement`).
 * - The parts it knows, and what it reads of each, are the core's
 *   allowlist (`MarkdownPart`), which a field's description is built of
 *   too. A node of a type it doesn't know, or an element it doesn't
 *   create, shows its children, or its text value; `unknownParts` counts
 *   them for the page to say so.
 * - A block node is its frame (`frame.tsx`), its markdown children inside
 *   it. A frame is keyed by its block's id, so React keeps what it holds of
 *   its own (the engine's last answer, whether it is open) with its block
 *   when a reload moves the block among its siblings, and never gives it to
 *   another block.
 */
import { Option, Schema } from "effect"
import { Check, Copy } from "lucide-react"
import { createElement, Fragment, type Key, type ReactNode } from "react"
import {
  assetUrl,
  type DocumentView,
  MarkdownPart,
  markedInvisible,
  markedOneLine,
} from "@runbooks/core/protocol"
import { useCopyToClipboard } from "@runbooks/ui/clipboard"
import { BlockFrame } from "./frame.tsx"
import { useInstructionMode, useShownViews } from "./following.ts"
import { ScriptCode, ScriptText } from "./scriptText.tsx"

type TreeNode = DocumentView["tree"]

/** A part as the walk reads it: the core's allowlist. */
type Part = MarkdownPart
const decodePart = Schema.decodeUnknownOption(MarkdownPart)

/** HTML elements the walk creates as written, with the props `PROPS` allows. */
const ELEMENTS: ReadonlySet<string> = new Set(
  [
    "div span p br hr blockquote pre code kbd samp var",
    "h1 h2 h3 h4 h5 h6 ul ol li dl dt dd",
    "table caption thead tbody tfoot tr th td",
    "details summary figure figcaption section article aside",
    "b strong i em u s del ins mark small sub sup abbr cite q dfn time",
  ].flatMap((line) => line.split(" ")),
)

/**
 * Elements drawn as their children when they hold a block, at any depth.
 * The line under or through an `<u>`'s, `<ins>`'s, `<s>`'s or `<del>`'s
 * text runs through every word of a block in it, as a titled `<abbr>`'s
 * does, and no style on the block can take it off: any `<abbr>` that holds
 * a block is its children. A click on a block in a `<summary>` closes its
 * `<details>`, hiding what else it holds. A link is unlinked (`link`).
 */
const AROUND_NO_BLOCK: ReadonlySet<string> = new Set(["u", "ins", "s", "del", "abbr", "summary"])

/** Elements that take no children: what the author wrote in one follows it. */
const VOID: ReadonlySet<string> = new Set(["br", "hr"])

/** Elements that load a file: created for a runbook asset, else shown as their kind and URL. */
const MEDIA: ReadonlyMap<string, string> = new Map([
  ["img", "Image"],
  ["video", "Video"],
  ["audio", "Audio"],
  ["source", "Media"],
])

/**
 * The props a media element keeps besides its `src`, by the name as written,
 * lowercased, to the name React takes. A video's `poster` is kept when it
 * names an asset too. No element keeps `autoplay`, a handler or a style.
 */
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

/** The elements the walk shows as more than their children. */
const KNOWN_ELEMENTS: ReadonlySet<string> = new Set([...ELEMENTS, ...MEDIA.keys(), "a"])

/** The props an element keeps, by the name as written, lowercased, to the name React takes. */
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

/**
 * The style properties an author's element keeps, by name lowercased with
 * no hyphens (`textAlign` and `text-align` are one). A name that starts
 * with a hyphen, a custom property or a vendor's, is not looked up. Each
 * changes the element's own look in its own box. None moves it (position
 * and its offsets, margins, transforms, floats, vertical-align,
 * line-height), layers it (z-index), hides it or what it holds (display,
 * visibility, opacity, overflow, filters, clipping, a custom property the
 * app's styles read), or paints past its box (outlines, shadows,
 * text-indent), so none can cover a block or the page bar, or hide them.
 * A size, padding or border can push what follows it aside, a block in the
 * next table cell too; the pane scrolls to it (runbook.tsx).
 */
const STYLE_PROPERTIES: ReadonlySet<string> = new Set([
  "color",
  // A background's image loads only an asset: the CSP's img-src is the asset scheme alone.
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

/**
 * The style of an element that holds a block (`holdsBlock`), in place of
 * the author's, which the block would inherit (its color, its font size).
 * It keeps no `title` either, which would show over the block's untitled
 * parts, its Run button among them. A cell keeps no rowspan, which would
 * set the block beside the rows after it: text a later block draws past
 * its own side (frame.tsx's `FRAME_LAYER` clips only top and bottom) is
 * drawn over an earlier block. Its props that draw nothing over the block
 * stay: an `<ol>`'s start, a cell's colspan, a `<details>`'s open. The
 * element clips nothing, so a block that a table cell beside it or deep
 * nesting pushes past the body's right edge stays where the pane scrolls
 * to it (runbook.tsx). github-markdown.css makes a table and a `<pre>`
 * scroll in their own box, which nesting can squeeze to no width.
 */
const HOLDER_STYLE = { overflow: "visible" } as const

/** `value` as a style an author's element keeps (`STYLE_PROPERTIES`), or none. */
function authorStyle(value: unknown): Record<string, string | number> | undefined {
  const style = decodeStyle(value)
  if (Option.isNone(style)) return undefined
  const kept = Object.entries(style.value).filter(
    ([name]) =>
      !name.startsWith("-") && STYLE_PROPERTIES.has(name.toLowerCase().replaceAll("-", "")),
  )
  return kept.length === 0 ? undefined : Object.fromEntries(kept)
}

/** Whether `tree` holds a block at any depth. */
function holdsBlock(tree: TreeNode): boolean {
  return (tree.children ?? []).some((child) => read(child).type === "block" || holdsBlock(child))
}

/** A part, or what the walk doesn't know, by the label `unknownParts` counts it under. */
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

/** The URL a link may open: an http, https or mailto URL, or a `#` fragment in the document. */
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

/** How many of each part the walk doesn't know `tree` holds, in the order first met. */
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

/** Where a reference link goes. */
interface Definition {
  readonly url: string
  readonly title?: string | null
}

/** What the walk carries down the tree. */
interface Walk {
  readonly blocks: DocumentView["blocks"]
  /** Link definitions, by identifier, for references. */
  readonly definitions: ReadonlyMap<string, Definition>
  /**
   * The runbook file, which a block's errors are located in. Absent in a
   * block's own words (`CodeMarkdown`), which hold no block.
   */
  readonly runbook: string | undefined
  /**
   * The id of the session that has the runbook open: the host of its
   * assets' URLs. Absent in a block's own words, which name no asset.
   */
  readonly session: string | undefined
  /** The ids of the blocks the walk draws a frame for. */
  readonly framed: ReadonlySet<string>
  /** The key of each block's frame, by the block's index, for a block with an id. */
  readonly frameKeys: ReadonlyMap<number, string>
  /** Whether paragraphs are drawn unwrapped, as in a prop's markdown (`InlineMarkdown`). */
  readonly inline: boolean
  /**
   * Whether a task item's box can be ticked: a runbook's can, and a block's
   * own words' (`CodeMarkdown`), such as a description's preview, can't, as
   * today's preview's can't.
   */
  readonly tickable: boolean
  /** The element id of each heading that is one of the runbook's sections, by its node. */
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

/**
 * The blocks the walk draws a frame for in `tree`, in document order: each
 * block that is not inside a misconfigured one, whose children it draws
 * none of, unless it is a display block, which shows its markdown under
 * its errors. With `hidden`, none it says is hidden, nor any inside one.
 */
export function framedBlocksIn(
  tree: TreeNode,
  blocks: DocumentView["blocks"],
  hidden: (index: number) => boolean = () => false,
): ReadonlyArray<DocumentView["blocks"][number]> {
  const found: Array<DocumentView["blocks"][number]> = []
  const visit = (node: TreeNode) => {
    const part = read(node)
    if (part.type === "block") {
      if (hidden(part.index)) return
      const block = blocks[part.index]
      if (block !== undefined) found.push(block)
      if (block?._tag === "Misconfigured" && block.class !== "display") return
    }
    node.children?.forEach(visit)
  }
  visit(tree)
  return found
}

/** The ids of the blocks the walk draws a frame for (`framedBlocksIn`), but those `hidden` says are hidden. */
export function framedIn(
  tree: TreeNode,
  blocks: DocumentView["blocks"],
  hidden?: (index: number) => boolean,
): ReadonlySet<string> {
  return new Set(framedBlocksIn(tree, blocks, hidden).flatMap((block) => block.id ?? []))
}

/**
 * The ids of the blocks `document` draws a frame for that the window
 * shows, which a link to a block goes to (`BlockLink`'s `onPage`): none
 * the engine hides (`ShownView.hidden`), nor any inside one, as the frame
 * hides them, but in instruction mode, which shows each block.
 */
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

/**
 * Each block's frame's key, by its index: its id, and how many blocks
 * before it have that id, which only a block misconfigured for it
 * (`duplicateId`) shares.
 */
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

interface MarkdownProps {
  readonly document: Pick<DocumentView, "tree" | "blocks">
  /** The runbook file. */
  readonly runbook: string
  /** The id of the session that has it open. */
  readonly session: string
  readonly page?: ((index: number, frame: ReactNode, key: Key) => ReactNode) | undefined
  readonly sections?: ReadonlyMap<TreeNode, string>
}

/**
 * A runbook's markdown: `document.tree`, each block in its frame. With
 * `page`, each block at the top of the tree is drawn as `page` draws it,
 * given its place, its frame and its frame's key: the window's pages
 * (`pages.tsx`). With `sections`, each heading it names has that element
 * id: the runbook's sections (`palette/sections.ts`).
 */
export function Markdown(props: MarkdownProps) {
  return drawMarkdown({ ...props, framed: useShownFrames(props.document) })
}

/** What `Markdown` draws, a link to a block going to it when `framed` has its id (`useShownFrames`). */
export function drawMarkdown({
  document,
  runbook,
  session,
  page,
  sections = new Map(),
  framed,
}: MarkdownProps & { readonly framed: ReadonlySet<string> }) {
  const walk: Walk = {
    blocks: document.blocks,
    definitions: definitionsIn(document.tree),
    runbook,
    session,
    framed,
    frameKeys: frameKeysOf(document.blocks),
    inline: false,
    tickable: true,
    sections,
  }
  if (page === undefined) return render(document.tree, 0, walk)
  return (
    <>
      {(document.tree.children ?? []).map((child, index) => {
        const drawn = render(child, index, walk)
        const part = read(child)
        return part.type === "block"
          ? page(part.index, drawn, walk.frameKeys.get(part.index) ?? index)
          : drawn
      })}
    </>
  )
}

/**
 * A display block's markdown prop (`DisplayBlock.markdown`): `tree`, as
 * `Markdown` draws a runbook's, its paragraphs unwrapped, as today's app's
 * `InlineMarkdown` draws a prop's text. A prop's markdown holds no blocks.
 */
export function InlineMarkdown({
  tree,
  runbook,
  session,
}: {
  readonly tree: TreeNode
  /** The runbook file. */
  readonly runbook: string
  /** The id of the session that has it open. */
  readonly session: string
}) {
  const walk: Walk = {
    blocks: [],
    definitions: definitionsIn(tree),
    runbook,
    session,
    framed: new Set(),
    frameKeys: new Map(),
    inline: true,
    tickable: true,
    sections: new Map(),
  }
  return render(tree, 0, walk)
}

/**
 * Words a block's code gives in markdown, such as a sign-in method's help
 * (`MethodLookView`): `tree`, as `Markdown` draws a runbook's, and with
 * `inline` its paragraphs unwrapped, as `InlineMarkdown` draws them. They
 * are no runbook's: they hold no block, and an image in them is drawn as
 * its alt text and URL, as one outside a runbook's assets/ folder is.
 */
export function CodeMarkdown({
  tree,
  inline = false,
}: {
  readonly tree: TreeNode
  readonly inline?: boolean
}) {
  const walk: Walk = {
    blocks: [],
    definitions: definitionsIn(tree),
    runbook: undefined,
    session: undefined,
    framed: new Set(),
    frameKeys: new Map(),
    inline,
    tickable: false,
    sections: new Map(),
  }
  return render(tree, 0, walk)
}

/**
 * Fenced code, as today's CodeBlock draws it: in a box that copies as the
 * script it holds (`ScriptCode`), with a Copy code button that shows while
 * the pointer is over the code. The button copies the code and the line
 * break its last line ends in, as a copy of a fenced block does today.
 */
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

/** `url`'s runbook-asset URL in the walk's session: undefined when it names no asset, or the walk has no session. */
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
      return link(part.url, part.title, children(tree, walk), key, holdsBlock(tree))
    case "linkReference": {
      const definition = walk.definitions.get(part.identifier)
      return definition === undefined ? (
        <Fragment key={key}>{children(tree, walk)}</Fragment>
      ) : (
        link(definition.url, definition.title, children(tree, walk), key, holdsBlock(tree))
      )
    }
    case "image":
      return image(part.alt, part.url, key, walk)
    case "imageReference":
      return image(part.alt, walk.definitions.get(part.identifier)?.url ?? "", key, walk)
    case "definition":
      return null
    case "footnoteReference":
      return (
        <sup key={key}>
          <a href={`#${footnoteId(part.identifier)}`}>
            <ScriptText text={part.label ?? part.identifier} oneLine />
          </a>
        </sup>
      )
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
      if (block === undefined || walk.runbook === undefined || walk.session === undefined)
        return <Fragment key={key}>{children(tree, walk)}</Fragment>
      return (
        <BlockFrame
          key={walk.frameKeys.get(part.index) ?? key}
          block={block}
          runbook={walk.runbook}
          session={walk.session}
          onPage={walk.framed}
        >
          {children(tree, walk)}
        </BlockFrame>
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

/** A footnote's element id, apart from the app's own, with each character the author hid in it written as its code point. */
const footnoteId = (identifier: string) => `user-content-fn-${markedOneLine(identifier)}`

function list(
  tree: TreeNode,
  part: Extract<Part, { type: "list" }>,
  key: number,
  walk: Walk,
): ReactNode {
  const items = tree.children ?? []
  // Loose, as mdast-util-to-hast reads it: its items' paragraphs keep their <p>.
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

/**
 * A list item. A task item's checkbox leads its first paragraph; ticking it
 * is kept only while the page is shown, and only a runbook's can be ticked
 * (`Walk.tickable`). A tight list's paragraphs are their text.
 */
function listItem(
  tree: TreeNode,
  part: Extract<Part, { type: "listItem" }>,
  key: number,
  loose: boolean,
  walk: Walk,
): ReactNode {
  const box =
    typeof part.checked === "boolean" ? (
      <input key="task" type="checkbox" disabled={!walk.tickable} defaultChecked={part.checked} />
    ) : null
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

/** A link: clickable to a `linkTarget` when it holds no block, else its text and its URL. */
function link(
  url: string,
  title: string | null | undefined,
  content: ReactNode,
  key: number,
  holding: boolean,
): ReactNode {
  const target = holding ? undefined : linkTarget(url)
  if (target !== undefined)
    return (
      <a
        key={key}
        href={target}
        title={typeof title === "string" ? markedInvisible(title) : undefined}
      >
        {content}
      </a>
    )
  return (
    <span key={key} className="unlinked">
      {content}
      {url === "" ? null : (
        <span className="unlinked-url">
          {" ("}
          <ScriptText text={url} oneLine />
          {")"}
        </span>
      )}
    </span>
  )
}

/** A file the runbook shows, as its kind, alt text and URL. It loads nothing. */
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

/** An image the markdown names: created from its asset URL, or else its alt text and URL. */
function image(alt: string | null | undefined, url: string, key: number, walk: Walk): ReactNode {
  const src = assetOf(url, walk)
  if (src === undefined) return media("Image", alt, url, key)
  return <img key={key} src={src} alt={typeof alt === "string" ? markedOneLine(alt) : undefined} />
}

/** Whether `tree` is a `<source>` whose `src` names an asset. */
function isAssetSource(tree: TreeNode, walk: Walk): boolean {
  const part = read(tree)
  if (part.type !== "mdxJsxFlowElement" && part.type !== "mdxJsxTextElement") return false
  const src = part.name === "source" ? stringProp(part.props, "src") : undefined
  return src !== undefined && assetOf(src, walk) !== undefined
}

/** An element the author wrote, named `name`. */
function isElement(tree: TreeNode, name: string): boolean {
  const part = read(tree)
  return (
    (part.type === "mdxJsxFlowElement" || part.type === "mdxJsxTextElement") && part.name === name
  )
}

/**
 * An `<img>`, `<video>`, `<audio>` or `<source>` the author wrote. It is
 * created when its `src` names an asset, or for a video or audio with no
 * `src` that holds a `<source>` that does, with only the props
 * `MEDIA_PROPS` names; else it is its kind, alt text and URL, then its
 * children. A video or audio takes its children as its fallback, which
 * Chromium never draws, and plays the `<source>`s among them: one that
 * holds a block keeps inside only the `<source>`s that hold none, and what
 * else it holds follows it.
 */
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
    // An alt text is said, not drawn: one line, its marks written out.
    if (typeof value === "string") kept[prop] = prop === "alt" ? markedOneLine(value) : value
    else if (typeof value === "number" || typeof value === "boolean") kept[prop] = value
  }
  // An <img> or <source> takes no children: any the author wrote follow it.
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

/** The string value of `name` in `props`, matched without case, as the DOM matches attributes. */
function stringProp(props: Readonly<Record<string, unknown>>, name: string): string | undefined {
  for (const [written, value] of Object.entries(props))
    if (written.toLowerCase() === name && typeof value === "string") return value
  return undefined
}

/** An HTML element the author wrote, with the props `PROPS` allows. */
function element(
  tree: TreeNode,
  name: string,
  props: Readonly<Record<string, unknown>>,
  key: number,
  walk: Walk,
): ReactNode {
  if (name === "a")
    return link(
      stringProp(props, "href") ?? "",
      stringProp(props, "title"),
      children(tree, walk),
      key,
      holdsBlock(tree),
    )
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
    // A holder's title and style would reach the block, and a cell's rowspan
    // would set it beside the next rows (`HOLDER_STYLE`).
    const prop = (holding ? undefined : PROPS.get(lower)) ?? own?.get(lower)
    if (prop === undefined || (holding && prop === "rowSpan")) continue
    if (prop === "style") {
      const style = authorStyle(value)
      if (style !== undefined) kept[prop] = style
    } else if (typeof value === "string")
      // A tooltip: no mark can be drawn there, so its marks are written out, its line breaks kept.
      kept[prop] = prop === "title" ? markedInvisible(value) : value
    else if (typeof value === "number" || typeof value === "boolean") kept[prop] = value
  }
  // Closed, it would hide the block, its Run button and its approval request.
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
