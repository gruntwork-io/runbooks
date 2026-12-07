import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { isValidElement, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { DocumentBlock, type DocumentView } from "@runbooks/core/protocol"
import { copyFired } from "./test-utils/copy.ts"
import { installDom } from "./testDom.ts"

// The window's modules load in a page, as in the app: some of what they
// import decides as it loads whether there is one (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { BlockFrame } = await import("./frame.tsx")
const { CodeMarkdown, drawMarkdown, framedIn, linkTarget, Markdown, unknownParts } =
  await import("./markdown.tsx")
const { cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
afterEach(cleanup)

// The walk over trees shaped as the engine's parser makes them (mdast, with
// `block` nodes and HTML elements as `{ name, props }`), rendered to the
// markup the page would hold.

type TreeNode = DocumentView["tree"]

const root = (...children: TreeNode[]): TreeNode => ({ type: "root", children })
const p = (...children: TreeNode[]): TreeNode => ({ type: "paragraph", children })
const text = (value: string): TreeNode => ({ type: "text", value })
const el = (name: string, props: Record<string, unknown>, ...children: TreeNode[]): TreeNode => ({
  type: "mdxJsxFlowElement",
  name,
  props,
  children,
})

const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }
/** The style every block's frame is drawn with (frame.tsx): above what is around it, in the page's text. */
const FRAME_STYLE =
  "position:relative;z-index:1;clip-path:inset(0 calc(-1px * infinity) -4px);" +
  "color:var(--fgColor-default);font-family:var(--fontStack-sansSerif);font-size:1rem;" +
  "font-style:normal;font-weight:400;line-height:1.5;overflow-wrap:break-word;" +
  "text-align:start;white-space:normal"

const block = (fields: Record<string, unknown>): DocumentBlock =>
  Schema.decodeUnknownSync(DocumentBlock)({
    _tag: "Configured",
    index: 0,
    tag: "Example",
    block: "Example",
    class: "task",
    span: SPAN,
    step: true,
    effects: [],
    ...fields,
  })

const RUNBOOK = "/work/demo/runbook.mdx"
/** The id of the session that has RUNBOOK open: the host of its assets' URLs. */
const SESSION = "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed"
const ASSETS = `runbook-asset://${SESSION}`

const html = (tree: TreeNode, blocks: ReadonlyArray<DocumentBlock> = []) =>
  renderToStaticMarkup(<Markdown document={{ tree, blocks }} runbook={RUNBOOK} session={SESSION} />)

/** `markup` less the preload hint React's server renderer adds for each image; the window's client render adds none. */
const withoutImagePreloads = (markup: string) =>
  markup.replaceAll(/<link rel="preload" as="image" href="[^"]*"\/>/g, "")

const configError = (file: string, line: number, message: string) => ({
  _tag: "ConfigError",
  code: "badProp",
  message,
  location: { file, span: { start: { line, column: 3 }, end: { line, column: 9 } } },
})

describe("the walk", () => {
  it("renders headings, paragraphs, emphasis and code", () => {
    const shown = html(
      root(
        { type: "heading", depth: 2, children: [text("Setup")] },
        p(
          { type: "emphasis", children: [text("em")] },
          { type: "strong", children: [text("strong")] },
          { type: "delete", children: [text("gone")] },
          { type: "inlineCode", value: "x < y" },
          { type: "break" },
        ),
        { type: "blockquote", children: [p(text("quoted"))] },
        { type: "thematicBreak" },
      ),
    )
    expect(shown).toBe(
      "<h2>Setup</h2>" +
        "<p><em>em</em><strong>strong</strong><del>gone</del><code>x &lt; y</code><br/></p>" +
        "<blockquote><p>quoted</p></blockquote><hr/>",
    )
  })

  it("renders lists, numbered from their start, and task items as checkboxes", () => {
    const item = (checked: boolean | null, ...children: TreeNode[]): TreeNode => ({
      type: "listItem",
      spread: false,
      checked,
      children,
    })
    const shown = html(
      root(
        {
          type: "list",
          ordered: false,
          start: null,
          spread: false,
          children: [item(false, p(text("todo"))), item(true, p(text("done")))],
        },
        {
          type: "list",
          ordered: true,
          start: 3,
          spread: false,
          children: [item(null, p(text("third")))],
        },
      ),
    )
    expect(shown).toBe(
      '<ul><li class="task"><input type="checkbox"/>todo</li>' +
        '<li class="task"><input type="checkbox" checked=""/>done</li></ul>' +
        '<ol start="3"><li>third</li></ol>',
    )
  })

  it("keeps a loose list's paragraphs", () => {
    const shown = html(
      root({
        type: "list",
        ordered: false,
        spread: true,
        children: [{ type: "listItem", spread: true, checked: true, children: [p(text("a"))] }],
      }),
    )
    expect(shown).toBe('<ul><li class="task"><p><input type="checkbox" checked=""/>a</p></li></ul>')
  })

  it("renders a table's first row as its header, aligned by column", () => {
    const row = (...cells: string[]): TreeNode => ({
      type: "tableRow",
      children: cells.map((cell) => ({ type: "tableCell", children: [text(cell)] })),
    })
    const shown = html(
      root({ type: "table", align: ["left", null], children: [row("a", "b"), row("1", "2")] }),
    )
    expect(shown).toBe(
      '<table><thead><tr><th style="text-align:left">a</th><th>b</th></tr></thead>' +
        '<tbody><tr><td style="text-align:left">1</td><td>2</td></tr></tbody></table>',
    )
  })

  it("makes a link clickable only to http, https, mailto or a fragment", () => {
    const link = (url: string): TreeNode => ({ type: "link", url, children: [text("go")] })
    expect(html(p(link("https://example.com/a?b=1")))).toBe(
      '<p><a href="https://example.com/a?b=1">go</a></p>',
    )
    expect(html(p(link("mailto:ops@example.com")))).toBe(
      '<p><a href="mailto:ops@example.com">go</a></p>',
    )
    expect(html(p(link("#setup")))).toBe('<p><a href="#setup">go</a></p>')
    for (const url of [
      "javascript:alert(1)",
      " JaVaScRiPt:alert(1)",
      "vbscript:x",
      "data:text/html,<script>x</script>",
      "file:///etc/passwd",
      "./other/runbook.mdx",
      "runbook-asset://x/a.png",
    ]) {
      const shown = html(p(link(url)))
      expect(shown).not.toContain("<a")
      expect(shown).toContain("go")
      expect(shown).toContain(Bun.escapeHTML(` (${url})`))
    }
  })

  it("resolves a reference link through its definition, which shows nothing itself", () => {
    const shown = html(
      root(p({ type: "linkReference", identifier: "docs", children: [text("the docs")] }), {
        type: "definition",
        identifier: "docs",
        url: "https://example.com/docs",
        title: null,
      }),
    )
    expect(shown).toBe('<p><a href="https://example.com/docs">the docs</a></p>')
  })

  it("renders an image in the runbook's assets/ folder from its runbook-asset URL", () => {
    const shown = html(
      root(
        p({ type: "image", url: "./assets/diagram.png", alt: "The diagram" }),
        p({ type: "imageReference", identifier: "icon", alt: "An icon" }),
        { type: "definition", identifier: "icon", url: "assets/icons/tiny pixel.png", title: null },
        el("img", {
          src: "./assets/pixel.png",
          alt: "A pixel",
          width: "40",
          height: 20,
          title: "dropped",
          style: { position: "fixed" },
          onError: "x",
        }),
      ),
    )
    expect(withoutImagePreloads(shown)).toBe(
      `<p><img src="${ASSETS}/diagram.png" alt="The diagram"/></p>` +
        `<p><img src="${ASSETS}/icons/tiny pixel.png" alt="An icon"/></p>` +
        `<img src="${ASSETS}/pixel.png" alt="A pixel" width="40" height="20"/>`,
    )
  })

  it("renders audio and video in assets/ with their controls, and no other prop", () => {
    const shown = html(
      root(
        el("audio", { src: "assets/tone.wav", controls: true, preload: "auto", loop: true }),
        el("video", {
          src: "./assets/demo.webm",
          poster: "./assets/poster.png",
          controls: true,
          width: 320,
          autoPlay: true,
          onPlay: "x",
        }),
        el(
          "video",
          { controls: true },
          el("source", { src: "./assets/a.webm", type: "video/webm" }),
        ),
        el("video", { src: "./assets/b.webm", poster: "https://example.com/poster.png" }),
      ),
    )
    expect(shown).toBe(
      `<audio src="${ASSETS}/tone.wav" controls="" preload="auto" loop=""></audio>` +
        `<video src="${ASSETS}/demo.webm" poster="${ASSETS}/poster.png" controls="" width="320"></video>` +
        `<video controls=""><source src="${ASSETS}/a.webm"/></video>` +
        `<video src="${ASSETS}/b.webm"></video>`,
    )
  })

  it("shows an image or media outside assets/ as its alt text and URL, and loads nothing", () => {
    const shown = html(
      root(
        p({ type: "image", url: "https://example.com/pixel.gif", alt: "A pixel" }),
        p({ type: "image", url: "./diagram.png", alt: "Beside the runbook" }),
        p({ type: "image", url: "data:image/png;base64,iVBORw0KGgo=", alt: "Data" }),
        p({ type: "imageReference", identifier: "none", alt: "Undefined" }),
        el("img", { src: "file:///etc/passwd", alt: "A file", onError: "x" }),
        el("video", { src: "../assets/demo.mp4", controls: true }),
        el("audio", { src: "https://example.com/tone.wav" }),
        el("video", {}, el("source", { src: "https://example.com/a.webm" })),
      ),
    )
    expect(shown).not.toMatch(/<(img|video|audio|source)/)
    expect(shown).toContain("Image: A pixel (https://example.com/pixel.gif)")
    expect(shown).toContain("Image: Beside the runbook (./diagram.png)")
    expect(shown).toContain("Image: Data (data:image/png;base64,iVBORw0KGgo=)")
    expect(shown).toContain("Image: Undefined")
    expect(shown).toContain("Image: A file (file:///etc/passwd)")
    expect(shown).toContain("Video (../assets/demo.mp4)")
    expect(shown).toContain("Audio (https://example.com/tone.wav)")
    expect(shown).toContain("Media (https://example.com/a.webm)")
  })

  it("renders footnotes, linked by an id apart from the app's", () => {
    const shown = html(
      root(p(text("Note"), { type: "footnoteReference", identifier: "1", label: "1" }), {
        type: "footnoteDefinition",
        identifier: "1",
        label: "1",
        children: [p(text("It."))],
      }),
    )
    expect(shown).toContain('<a href="#user-content-fn-1">1</a>')
    expect(shown).toContain('id="user-content-fn-1"')
  })

  it("creates an HTML element it names with its title and the style it allows, and no other prop", () => {
    const shown = html(
      el(
        "div",
        {
          style: { position: "fixed", inset: 0, zIndex: 99999, background: "red" },
          title: "kept",
          onClick: "alert(1)",
          onclick: "alert(1)",
          id: "root",
          // An app class would let the author mimic the app's own UI.
          class: "block-errors",
          className: "warnings",
          popover: "manual",
        },
        text("inside"),
      ),
    )
    expect(shown).toBe('<div style="background:red" title="kept">inside</div>')
  })

  // A style inside the body
  // could cover a block's approval request, its Run button or the page bar,
  // or hide them.
  it("keeps only the style that changes an element's own look in its own box", () => {
    const styled = (style: Record<string, string | number>) =>
      html(el("span", { style }, text("x")))
    // Each property it keeps, and how React writes it.
    const kept: ReadonlyArray<readonly [string, string | number, string]> = [
      ["color", "red", "color:red"],
      ["background", "white", "background:white"],
      ["backgroundColor", "white", "background-color:white"],
      ["fontFamily", "serif", "font-family:serif"],
      ["fontSize", 14, "font-size:14px"],
      ["fontStyle", "italic", "font-style:italic"],
      ["fontWeight", "bold", "font-weight:bold"],
      ["fontVariant", "small-caps", "font-variant:small-caps"],
      ["textAlign", "center", "text-align:center"],
      ["text-align", "center", "text-align:center"],
      ["textDecoration", "underline", "text-decoration:underline"],
      ["textDecorationLine", "underline", "text-decoration-line:underline"],
      ["textDecorationColor", "red", "text-decoration-color:red"],
      ["textDecorationStyle", "wavy", "text-decoration-style:wavy"],
      ["textTransform", "uppercase", "text-transform:uppercase"],
      ["whiteSpace", "pre", "white-space:pre"],
      ["wordBreak", "break-all", "word-break:break-all"],
      ["overflowWrap", "anywhere", "overflow-wrap:anywhere"],
      ["padding", "4px", "padding:4px"],
      ["paddingTop", 4, "padding-top:4px"],
      ["paddingRight", 4, "padding-right:4px"],
      ["paddingBottom", 4, "padding-bottom:4px"],
      ["paddingLeft", 4, "padding-left:4px"],
      ["border", "1px solid gray", "border:1px solid gray"],
      ["borderWidth", 1, "border-width:1px"],
      ["borderStyle", "solid", "border-style:solid"],
      ["borderColor", "gray", "border-color:gray"],
      ["borderRadius", 4, "border-radius:4px"],
      ["borderTop", "1px solid gray", "border-top:1px solid gray"],
      ["borderRight", "1px solid gray", "border-right:1px solid gray"],
      ["borderBottom", "1px solid gray", "border-bottom:1px solid gray"],
      ["borderLeft", "1px solid gray", "border-left:1px solid gray"],
      ["borderCollapse", "collapse", "border-collapse:collapse"],
      ["width", "50%", "width:50%"],
      ["minWidth", 10, "min-width:10px"],
      ["maxWidth", 10, "max-width:10px"],
      ["height", "300vh", "height:300vh"],
      ["minHeight", 10, "min-height:10px"],
      ["maxHeight", 10, "max-height:10px"],
      ["listStyleType", "square", "list-style-type:square"],
    ]
    expect(kept.map(([name, value]) => styled({ [name]: value }))).toEqual(
      kept.map(([, , written]) => `<span style="${written}">x</span>`),
    )
    // Each that moves, layers or hides an element, or paints past its box.
    const dropped = {
      position: "relative",
      top: "-200px",
      left: 0,
      inset: 0,
      zIndex: 10,
      margin: "-200px",
      marginTop: "-200px",
      transform: "translateY(-200px)",
      translate: "0 -200px",
      float: "left",
      verticalAlign: "200px",
      lineHeight: 0,
      display: "none",
      visibility: "hidden",
      opacity: 0,
      overflow: "hidden",
      filter: "opacity(0)",
      clipPath: "inset(50%)",
      contentVisibility: "hidden",
      outline: "2000px solid white",
      boxShadow: "0 0 0 2000px white",
      textShadow: "0 -200px 0 black",
      textIndent: "-9999px",
      WebkitTransform: "translateY(-200px)",
      "--primary": "transparent",
      // Custom properties whose names, less their dashes, name kept ones.
      "--color": "transparent",
      "--padding": "0",
    }
    expect(Object.entries(dropped).map(([name, value]) => styled({ [name]: value }))).toEqual(
      Object.keys(dropped).map(() => "<span>x</span>"),
    )
    expect(styled({ ...dropped, color: "red" })).toBe('<span style="color:red">x</span>')
  })

  // A holder kept its title, so a
  // <span title="Safe: read only"> put that tooltip over the block's Run.
  // A list's start and a cell's colspan draw
  // nothing over it, so they stay. A rowspan set a block beside the next
  // row, where an Admonition's unwrapped text ran over it.
  it("keeps none of the author's style, no title and no rowspan on an element that holds a block, and its other props", () => {
    const shown = html(
      root(
        el(
          "div",
          { style: { color: "white", fontSize: 0 }, title: "kept" },
          el(
            "section",
            { style: { color: "white" } },
            {
              type: "block",
              index: 0,
              children: [],
            },
          ),
        ),
        el("div", { style: { color: "red" }, title: "kept" }, text("beside")),
        el("span", { title: "Safe: read only" }, { type: "block", index: 1, children: [] }),
        el("ol", { start: 3 }, el("li", { title: "x" }, { type: "block", index: 2, children: [] })),
        el(
          "table",
          {},
          el(
            "tr",
            {},
            el("td", { colSpan: 2, rowSpan: 2 }, { type: "block", index: 3, children: [] }),
          ),
        ),
        el("ol", { start: 3 }, el("li", {}, text("no block"))),
      ),
      [0, 1, 2, 3].map((index) => block({ id: `b${index}`, index })),
    )
    expect(shown).toContain(
      '<div style="overflow:visible"><section style="overflow:visible"><section class="block"',
    )
    expect(shown).toContain('<div style="color:red" title="kept">beside</div>')
    expect(shown).toContain('<span style="overflow:visible"><section class="block"')
    expect(shown).toContain(
      '<ol style="overflow:visible" start="3"><li style="overflow:visible"><section class="block"',
    )
    expect(shown).toContain('<td style="overflow:visible" colSpan="2"><section class="block"')
    expect(shown).not.toContain("Safe: read only")
    expect(shown).toContain('<ol start="3"><li>no block</li></ol>')
  })

  // A cell sized beside a block, or quotes
  // around it, put it past the body's right edge. The pane scrolls to it
  // there (runbook.tsx), unless a box that holds it clips: github-markdown.css
  // makes a table and a pre scroll in their own box, which 60 quotes squeeze
  // to nothing.
  it("draws an element or a markdown table that holds a block clipping nothing", () => {
    const at = (index: number): TreeNode => ({ type: "block", index, children: [] })
    const gfm = (...cells: TreeNode[]): TreeNode => ({
      type: "table",
      align: [],
      children: [
        {
          type: "tableRow",
          children: cells.map((cell) => ({ type: "tableCell", children: [cell] })),
        },
      ],
    })
    const shown = html(
      root(
        el(
          "table",
          {},
          el(
            "tr",
            {},
            el("td", { style: { minWidth: "100000px" } }, text("pad")),
            el("td", {}, at(0)),
          ),
        ),
        el("pre", { style: { width: 10 } }, at(1)),
        gfm(text("pad"), at(2)),
        gfm(text("no block")),
        el("table", { style: { width: "50%" } }, el("tr", {}, el("td", {}, text("no block")))),
      ),
      [block({ id: "first" }), block({ id: "second", index: 1 }), block({ id: "third", index: 2 })],
    )
    expect(shown).toContain(
      '<table style="overflow:visible"><tr style="overflow:visible">' +
        '<td style="min-width:100000px">pad</td><td style="overflow:visible"><section class="block"',
    )
    expect(shown).toContain('<pre style="overflow:visible"><section class="block"')
    expect(shown).toContain(
      '<table style="overflow:visible"><thead><tr><th>pad</th><th><section class="block"',
    )
    expect(shown).toContain("<table><thead><tr><th>no block</th></tr></thead></table>")
    expect(shown).toContain('<table style="width:50%"><tr><td>no block</td></tr></table>')
  })

  // 60 <small>s around a block drew its words
  // at 0.03px, 60 <sub>s at 5e-7px, and an <h1> at twice the page's size.
  // A <sub>'s line-height 0 drew a paragraph
  // in the block 0px tall, and a <pre> stopped it wrapping.
  it("draws a block's frame above what is around it, in the page's own text, whatever holds it", () => {
    const at = (index: number): TreeNode => ({ type: "block", index, children: [] })
    const shown = html(
      root(
        el("small", {}, el("sub", {}, el("h1", {}, at(0)))),
        el("pre", {}, el("code", {}, el("th", {}, at(1)))),
      ),
      [block({ id: "task" }), block({ id: "note", index: 1, class: "display", step: false })],
    )
    expect(shown).toContain(`<section class="block" `)
    expect(shown.match(/<section class="block(-bare)?" [^>]*>/g)).toEqual([
      expect.stringContaining(` style="${FRAME_STYLE}">`),
      expect.stringContaining(` style="${FRAME_STYLE}">`),
    ])
    expect(shown).toContain(`<section class="block-bare" `)
  })

  // A click on Run in an <a> also followed its
  // link, and a <del>'s line ran through every word of a block in it.
  it("draws a link, a line-through or underline element, or a summary that holds a block as its children", () => {
    const at = (index: number): TreeNode => ({ type: "block", index, children: [] })
    const holders: TreeNode[] = [
      el("a", { href: "https://example.com/run" }, text("Go "), at(0)),
      el("a", { href: "#x" }, at(1)),
      { type: "link", url: "https://example.com/md", children: [text("Markdown "), at(2)] },
      el("u", {}, at(3)),
      el("ins", {}, at(4)),
      el("s", {}, at(5)),
      el("del", {}, at(6)),
      el("abbr", { title: "dotted" }, at(7)),
      { type: "delete", children: [at(8)] },
      el("details", {}, el("summary", {}, text("More "), at(9))),
      { type: "linkReference", identifier: "ref", children: [text("Reference "), at(10)] },
    ]
    const shown = html(
      root(
        ...holders,
        el("a", { href: "https://example.com/plain" }, text("plain")),
        el("del", {}, text("old")),
        el("abbr", { title: "kept" }, text("A")),
        el("details", {}, el("summary", {}, text("Notes")), p(text("Just text."))),
        { type: "definition", identifier: "ref", url: "https://example.com/ref", title: null },
      ),
      holders.map((_, index) => block({ id: `b${index}`, index })),
    )
    expect(shown.match(/<section class="block"/g)).toHaveLength(holders.length)
    expect(shown).not.toMatch(/<(a|u|ins|s|del|abbr|summary)\b[^>]*>(?:(?!<\/\1>).)*<section/)
    expect(shown).toContain('<span class="unlinked">Go <section class="block"')
    expect(shown).toContain('<span class="unlinked-url"> (https://example.com/run)</span>')
    expect(shown).toContain('<span class="unlinked-url"> (#x)</span>')
    expect(shown).toContain('<span class="unlinked">Markdown <section class="block"')
    expect(shown).toContain('<span class="unlinked">Reference <section class="block"')
    expect(shown).toContain('<details style="overflow:visible" open="">More <section class="block"')
    // One that holds no block is drawn as written.
    expect(shown).toContain('<a href="https://example.com/plain">plain</a>')
    expect(shown).toContain("<del>old</del>")
    expect(shown).toContain('<abbr title="kept">A</abbr>')
    expect(shown).toContain("<details><summary>Notes</summary><p>Just text.</p></details>")
  })

  // An <hr> or a <br> takes no children, and
  // Chromium draws none of a video's or an audio's but its <source>s, so a
  // block in one had no frame on the page: no Run button, no approval request.
  it("draws what a void element holds after it, and a block a video or audio holds after it", () => {
    const at = (index: number): TreeNode => ({ type: "block", index, children: [] })
    const shown = html(
      root(
        el("hr", { style: { color: "red" } }, at(0)),
        el("br", {}, text("after the break")),
        el(
          "video",
          { src: "./assets/demo.webm", controls: true },
          el("source", { src: "./assets/a.webm" }),
          at(1),
        ),
        el("audio", { controls: true }, el("source", { src: "./assets/tone.wav" }), at(2)),
        el("video", { controls: true }, el("source", { src: "./assets/c.webm" }, at(3))),
        el(
          "video",
          { controls: true },
          el("source", { src: "./assets/b.webm" }),
          text("Fallback."),
        ),
      ),
      [0, 1, 2, 3].map((index) => block({ id: `b${index}`, index })),
    )
    expect(shown).toContain('<hr style="color:red"/><section class="block"')
    expect(shown).toContain("<br/>after the break")
    // It keeps its <source>s, so it plays as written, one with no src too.
    expect(shown).toContain(
      `<video src="${ASSETS}/demo.webm" controls=""><source src="${ASSETS}/a.webm"/></video><section class="block"`,
    )
    expect(shown).toContain(
      `<audio controls=""><source src="${ASSETS}/tone.wav"/></audio><section class="block"`,
    )
    // A <source> that holds a block follows it too, and leaves it nothing to play.
    expect(shown).toContain(
      `<span class="media" data-media="video">Video</span><source src="${ASSETS}/c.webm"/><section class="block"`,
    )
    // One that holds no block keeps its children inside, as its fallback.
    expect(shown).toContain(`<video controls=""><source src="${ASSETS}/b.webm"/>Fallback.</video>`)
    expect(shown.match(/<section class="block"/g)).toHaveLength(4)
  })

  // Each of these draws none of what it holds, or draws it as text: the
  // page creates none of them, so a block in one is drawn.
  it("draws a block in a <template>, <noscript>, <select>, <option> or <textarea> as its own", () => {
    const at = (index: number): TreeNode => ({ type: "block", index, children: [] })
    const names = ["template", "noscript", "select", "option", "textarea"]
    const shown = html(
      root(...names.map((name, index) => el(name, {}, at(index)))),
      names.map((id, index) => block({ id, index })),
    )
    expect(shown).not.toMatch(/<(template|noscript|select|option|textarea)/)
    for (const id of names) expect(shown).toContain(`id="runbook-block-${id}"`)
  })

  // A closed
  // <details> hid a block inside it, its Run button and its approval request.
  it("draws a <details> that holds a block open, and one that holds none as written", () => {
    const at = (index: number): TreeNode => ({ type: "block", index, children: [] })
    const shown = html(
      root(
        el("details", {}, el("summary", {}, text("More")), at(0)),
        el("details", { open: false }, el("div", {}, at(1))),
        el("details", {}, el("summary", {}, text("Notes")), p(text("Just text."))),
        el("details", { open: true }, p(text("Open text."))),
      ),
      [block({ id: "first" }), block({ id: "second", index: 1 })],
    )
    expect(shown).toContain(
      '<details style="overflow:visible" open=""><summary>More</summary><section class="block"',
    )
    expect(shown).toContain(
      '<details style="overflow:visible" open=""><div style="overflow:visible"><section class="block"',
    )
    expect(shown).toContain("<details><summary>Notes</summary><p>Just text.</p></details>")
    expect(shown).toContain('<details open=""><p>Open text.</p></details>')
  })

  it("drops a style that is not an object of strings and numbers", () => {
    expect(html(el("span", { style: "color: red" }, text("x")))).toBe("<span>x</span>")
    expect(html(el("span", { style: { color: ["red"] } }, text("x")))).toBe("<span>x</span>")
  })

  it("makes an <a> clickable by the same rule, whatever the case of its href", () => {
    expect(html(el("a", { HREF: "https://example.com" }, text("ok")))).toBe(
      '<a href="https://example.com/">ok</a>',
    )
    const refused = html(el("a", { href: "javascript:alert(1)" }, text("no")))
    expect(refused).not.toContain("<a")
    expect(refused).toContain("no")
  })

  it("shows an element it does not create as its children, and counts it", () => {
    const tree = root(
      el("button", { popovertarget: "x" }, text("Press")),
      el("form", { action: "https://example.com" }, el("input", { value: "v" })),
    )
    expect(html(tree)).toBe("Press")
    expect([...unknownParts(tree)]).toEqual([
      ["<button>", 1],
      ["<form>", 1],
      ["<input>", 1],
    ])
  })

  it("shows a node type it does not know as its children or its text, and counts it", () => {
    const tree = root(
      { type: "math", value: "x^2" },
      { type: "container", children: [p(text("held"))] },
      { type: "heading", depth: 9, children: [text("too deep")] },
    )
    expect(html(tree)).toBe("x^2<p>held</p>too deep")
    expect([...unknownParts(tree)]).toEqual([
      ["math", 1],
      ["container", 1],
      ["heading", 1],
    ])
  })

  it("shows raw HTML as its text", () => {
    const shown = html(p({ type: "html", value: '<img src="x" onerror="alert(1)">' }))
    expect(shown).toBe("<p>&lt;img src=&quot;x&quot; onerror=&quot;alert(1)&quot;&gt;</p>")
  })

  it("counts nothing in a tree it knows", () => {
    expect(unknownParts(root(p(text("a")), el("kbd", {}, text("K"))))).toEqual(new Map())
  })

  it("renders a block in its frame, with its markdown children inside", () => {
    const shown = html(root({ type: "block", index: 0, children: [p(text("Runs the setup."))] }), [
      block({ id: "setup", title: "Literal title", description: "No substitutions here" }),
    ])
    expect(shown).toContain("&lt;Example&gt;")
    expect(shown).toContain('aria-description="setup">ID</button>')
    expect(shown).toContain('<span class="block-title">Literal title</span>')
    expect(shown).toContain("No substitutions here")
    expect(shown).toContain('<div class="block-body"><p>Runs the setup.</p></div>')
  })

  it("keys a block's frame by its id, so React keeps what the frame holds with its block when a reload moves it", () => {
    /** The key of each frame the walk draws, in order, with its block's id. */
    const frames = (tree: TreeNode, blocks: ReadonlyArray<DocumentBlock>) => {
      const found: Array<{ readonly id: string | undefined; readonly key: string | null }> = []
      const visit = (node: ReactNode): void => {
        if (Array.isArray(node)) return node.forEach(visit)
        if (!isValidElement<{ block?: DocumentBlock; children?: ReactNode }>(node)) return
        if (node.type === BlockFrame) found.push({ id: node.props.block?.id, key: node.key })
        visit(node.props.children)
      }
      visit(
        drawMarkdown({
          document: { tree, blocks },
          runbook: RUNBOOK,
          session: SESSION,
          framed: new Set(),
        }),
      )
      return found
    }
    const keyOf = (shown: ReturnType<typeof frames>, id: string) =>
      shown.find((frame) => frame.id === id)?.key
    const at = (index: number): TreeNode => ({ type: "block", index, children: [] })
    const before = frames(root(at(0), at(1)), [
      block({ index: 0, id: "first" }),
      block({ index: 1, id: "second" }),
    ])
    // A paragraph above them both, and the two swapped.
    const after = frames(root(p(text("New.")), at(0), at(1)), [
      block({ index: 0, id: "second" }),
      block({ index: 1, id: "first" }),
    ])
    expect(keyOf(after, "first")).toBe(keyOf(before, "first"))
    expect(keyOf(after, "second")).toBe(keyOf(before, "second"))
    expect(keyOf(before, "first")).not.toBe(keyOf(before, "second"))
    // Two blocks with one id, the later misconfigured for it, still get a frame each.
    const twice = frames(root(at(0), at(1)), [
      block({ index: 0, id: "same" }),
      block({ index: 1, id: "same" }),
    ])
    expect(new Set(twice.map((frame) => frame.key)).size).toBe(2)
  })

  it("frames the blocks inside a misconfigured display block, which shows its markdown, and none inside another misconfigured block", () => {
    const errors = [configError(RUNBOOK, 3, "needs a title")]
    const inside = (outer: Record<string, unknown>) =>
      framedIn(
        root({ type: "block", index: 0, children: [{ type: "block", index: 1, children: [] }] }),
        [
          block({ _tag: "Misconfigured", id: "outer", errors, ...outer }),
          block({ index: 1, id: "inner" }),
        ],
      )
    expect([...inside({ class: "display" })]).toEqual(["outer", "inner"])
    expect([...inside({})]).toEqual(["outer"])
  })

  it("shows a misconfigured block's errors, each with its line, in place of its view", () => {
    const shown = html(root({ type: "block", index: 0, children: [p(text("Runs the setup."))] }), [
      block({
        _tag: "Misconfigured",
        id: "setup",
        errors: [
          configError(RUNBOOK, 7, "set `command`, the script itself, or `path`"),
          configError("/work/demo/scripts/setup.yml", 2, "the YAML does not parse"),
        ],
      }),
    ])
    expect(shown).toContain('aria-description="setup">ID</button>')
    expect(shown).toContain("Line 7: set `command`, the script itself, or `path`")
    expect(shown).toContain("scripts/setup.yml, line 2: the YAML does not parse")
    expect(shown).not.toContain("Runs the setup.")
  })
})

describe("the walk's marks", () => {
  /** `word`, then a U+202E, a U+200B, a tab and a line break. */
  const odd = (word: string) => `${word}\u202Ea\u200Bb\tc\nd`
  /** As prose and code draw it: the U+202E and the U+200B marks, its tab and line break kept. */
  const prose = (word: string) => `${word}U+202EaU+200Bb\tc\nd`
  /** As one line draws it: each of those a mark, its code point's name. */
  const line = (word: string) => `${word}U+202EaU+200BbU+0009cU+000Ad`
  /** As a tooltip says it: the U+202E and the U+200B written as marks, its tab and line break kept. */
  const tip = (word: string) => `${word}[U+202E]a[U+200B]b\tc\nd`
  /** `tree`, drawn into an element. */
  const drawn = (tree: TreeNode) => {
    const box = globalThis.document.createElement("div")
    box.innerHTML = html(tree)
    return box
  }

  it("marks each invisible character in the runbook's text and code, keeping their line breaks", () => {
    const box = drawn(
      root(
        p(text(odd("one")), { type: "inlineCode", value: odd("x") }),
        { type: "code", value: odd("echo") },
        p({ type: "html", value: odd("<b>") }),
      ),
    )
    const paragraphs = box.querySelectorAll("p")
    expect([
      paragraphs[0]?.textContent,
      box.querySelector("p code")?.textContent,
      box.querySelector("pre code")?.textContent,
      paragraphs[1]?.textContent,
      box.querySelectorAll("mark.next-run-invisible").length,
    ]).toEqual([`${prose("one")}${prose("x")}`, prose("x"), prose("echo"), prose("<b>"), 8])
  })

  it("marks each one in a link's title and the URL it shows, an element's title, and media's alt text and URL", () => {
    const box = drawn(
      root(
        p({ type: "link", url: "https://example.com", title: odd("t"), children: [text("go")] }),
        p({ type: "link", url: `ftp://example.com/${odd("x")}`, children: [text("no")] }),
        p({ type: "image", url: `https://example.com/${odd("i")}`, alt: odd("alt") }),
        el("abbr", { title: odd("T") }, text("abbr")),
      ),
    )
    expect([
      box.querySelector("a")?.getAttribute("title"),
      box.querySelector(".unlinked-url")?.textContent,
      box.querySelector(".media")?.textContent,
      box.querySelector("abbr")?.getAttribute("title"),
    ]).toEqual([
      tip("t"),
      ` (ftp://example.com/${line("x")})`,
      `Image: ${line("alt")} (https://example.com/${line("i")})`,
      tip("T"),
    ])
    expect(box.innerHTML).not.toMatch(/[\u202E\u200B]/u)
  })

  it("draws at most 1,000 marks of a text, then says the rest isn't drawn", () => {
    const box = drawn(root(p(text("a\u200B".repeat(50_000)))))
    expect([
      box.querySelectorAll("mark.next-run-invisible").length,
      box.querySelector(".next-run-cut") !== null,
    ]).toEqual([1_000, true])
  })
})

describe("a block's own words (CodeMarkdown)", () => {
  it("draws them as a runbook's, its paragraphs unwrapped when inline, and an image in them as its alt text and URL", () => {
    const words = root(
      p(text("Keys are "), { type: "strong", children: [text("here")] }),
      p({ type: "image", url: "./assets/diagram.png", alt: "The diagram" }),
    )
    expect(renderToStaticMarkup(<CodeMarkdown tree={words} />)).toBe(
      '<p>Keys are <strong>here</strong></p><p><span class="media" data-media="image">Image: The diagram (./assets/diagram.png)</span></p>',
    )
    expect(renderToStaticMarkup(<CodeMarkdown tree={root(p(text("Keys")))} inline />)).toBe("Keys")
  })

  it("draws a task item's box ticked or not, and not to be ticked, where a runbook's can be", () => {
    const tasks = root({
      type: "list",
      ordered: false,
      start: null,
      spread: false,
      children: [{ type: "listItem", spread: false, checked: true, children: [p(text("done"))] }],
    })
    expect(renderToStaticMarkup(<CodeMarkdown tree={tasks} />)).toBe(
      '<ul><li class="task"><input type="checkbox" disabled="" checked=""/>done</li></ul>',
    )
    expect(html(tasks)).toBe(
      '<ul><li class="task"><input type="checkbox" checked=""/>done</li></ul>',
    )
  })
})

describe("linkTarget", () => {
  it.each([
    ["https://example.com", "https://example.com/"],
    ["HTTP://EXAMPLE.COM/a", "http://example.com/a"],
    ["mailto:a@example.com", "mailto:a@example.com"],
    ["#section", "#section"],
    [" https://example.com", "https://example.com/"],
    ["java\tscript:alert(1)", undefined],
    ["javascript:alert(1)", undefined],
    ["data:text/html,x", undefined],
    ["file:///etc/passwd", undefined],
    ["//example.com/a", undefined],
    ["relative/page", undefined],
    ["", undefined],
  ])("takes %j to %j", (url, target) => {
    expect(linkTarget(url)).toBe(target)
  })
})

describe("fenced code", () => {
  // The page's clipboard, which the window writes through (`@runbooks/ui/clipboard`).
  const written: string[] = []
  beforeEach(() => {
    written.length = 0
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: (copied: string) => {
          written.push(copied)
          return Promise.resolve()
        },
      },
      configurable: true,
    })
  })
  afterEach(() => Reflect.deleteProperty(navigator, "clipboard"))
  const fence = (value: string) =>
    render(<CodeMarkdown tree={root({ type: "code", lang: "bash", meta: null, value })} />)

  it("has today's Copy code button, which copies the code with the line break its last line ends in, as today's copy of a fenced block does", async () => {
    fence("echo hi\nls")
    await userEvent.setup().click(screen.getByRole("button", { name: "Copy code" }))
    expect(written).toEqual(["echo hi\nls\n"])
    expect(await screen.findByRole("button", { name: "Copied!" })).toBeTruthy()
  })

  it("copies a selection of it as the code itself, a ZWJ or a BOM it holds too, as any script in a box is", () => {
    const code = "echo a\u200Db\uFEFFc"
    const view = fence(code)
    const box = view.container.querySelector("pre") as HTMLElement
    globalThis.document.getSelection()?.selectAllChildren(box)
    expect(copyFired((init) => fireEvent.copy(box, init))).toEqual({
      text: code,
      leftToBrowser: false,
    })
  })
})
