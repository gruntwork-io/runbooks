import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { isValidElement, type ReactNode, useContext } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import {
  DocumentBlock,
  type DocumentView,
  type EngineClient,
  MAX_MARKS,
  TickKey,
} from "@runbooks/core/protocol"
import { copyFired } from "./test-utils/copy.ts"
import { installClipboard, installDom } from "./testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { BlockFrame } = await import("./frame.tsx")
const { CodeMarkdown, drawMarkdown, framedIn, InlineMarkdown, linkTarget, Markdown, unknownParts } =
  await import("./markdown.tsx")
const { RunbookMarkdown } = await import("./runbookMarkdown.tsx")
const { placesOf } = await import("./links/names.ts")
const { PlacesContext } = await import("./links/placeLink.tsx")
const { sectionsOf } = await import("./palette/sections.ts")
const { FollowingContext } = await import("./following.ts")
const { makeLiveStore } = await import("./live.ts")
const { makeWindowCommands, WindowCommandsContext } = await import("./palette/windowCommands.ts")
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
afterEach(cleanup)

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
const SESSION = "1b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed"
const ASSETS = `runbook-asset://${SESSION}`

const html = (tree: TreeNode, blocks: ReadonlyArray<DocumentBlock> = []) =>
  renderToStaticMarkup(
    <RunbookMarkdown document={{ tree, blocks }} runbook={RUNBOOK} session={SESSION} />,
  )

/** Less the preload hint React's server renderer adds for each image; the client render adds none. */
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
    expect(html(p(link("#setup")))).toBe(
      '<p><span class="unlinked">go<span class="unlinked-url"> (#setup)</span></span></p>',
    )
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

  it("leaves a click on an http link to the browser, a mouse's and the Enter key's alike", () => {
    const tree = p({ type: "link", url: "https://example.com/guide", children: [text("go")] })
    render(<RunbookMarkdown document={{ tree, blocks: [] }} runbook={RUNBOOK} session={SESSION} />)
    const link = screen.getByRole("link", { name: "go" })
    expect(link.getAttribute("href")).toBe("https://example.com/guide")
    expect([0, 1].map((detail) => fireEvent.click(link, { detail }))).toEqual([true, true])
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
          class: "block-errors",
          className: "warnings",
          popover: "manual",
        },
        text("inside"),
      ),
    )
    expect(shown).toBe('<div style="background:red" title="kept">inside</div>')
  })

  it("keeps only the style that changes an element's own look in its own box", () => {
    const styled = (style: Record<string, string | number>) =>
      html(el("span", { style }, text("x")))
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
    const dropped = {
      position: "relative",
      top: "-200px",
      right: 0,
      bottom: 0,
      left: 0,
      inset: 0,
      zIndex: 10,
      margin: "-200px",
      marginTop: "-200px",
      marginRight: "-200px",
      marginBottom: "-200px",
      marginLeft: "-200px",
      transform: "translateY(-200px)",
      translate: "0 -200px",
      float: "left",
      verticalAlign: "200px",
      lineHeight: 0,
      display: "none",
      visibility: "hidden",
      opacity: 0,
      overflow: "hidden",
      overflowX: "hidden",
      overflowY: "hidden",
      filter: "opacity(0)",
      backdropFilter: "blur(9px)",
      clip: "rect(0, 0, 0, 0)",
      clipPath: "inset(50%)",
      contentVisibility: "hidden",
      outline: "2000px solid white",
      outlineWidth: "2000px",
      boxShadow: "0 0 0 2000px white",
      textShadow: "0 -200px 0 black",
      textIndent: "-9999px",
      WebkitTransform: "translateY(-200px)",
      "--primary": "transparent",
      "--color": "transparent",
      "--padding": "0",
    }
    expect(Object.entries(dropped).map(([name, value]) => styled({ [name]: value }))).toEqual(
      Object.keys(dropped).map(() => "<span>x</span>"),
    )
    expect(styled({ ...dropped, color: "red" })).toBe('<span style="color:red">x</span>')
  })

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
      '<div style="overflow:visible"><section style="overflow:visible"><section class="block-frame"',
    )
    expect(shown).toContain('<div style="color:red" title="kept">beside</div>')
    expect(shown).toContain('<span style="overflow:visible"><section class="block-frame"')
    expect(shown).toContain(
      '<ol style="overflow:visible" start="3"><li style="overflow:visible"><section class="block-frame"',
    )
    expect(shown).toContain('<td style="overflow:visible" colSpan="2"><section class="block-frame"')
    expect(shown).not.toContain("Safe: read only")
    expect(shown).toContain('<ol start="3"><li>no block</li></ol>')
  })

  // github-markdown.css scrolls a table and a pre in their own box, which 60 quotes squeeze to nothing.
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
        '<td style="min-width:100000px">pad</td><td style="overflow:visible"><section class="block-frame"',
    )
    expect(shown).toContain('<pre style="overflow:visible"><section class="block-frame"')
    expect(shown).toContain(
      '<table style="overflow:visible"><thead><tr><th>pad</th><th><section class="block-frame"',
    )
    expect(shown).toContain("<table><thead><tr><th>no block</th></tr></thead></table>")
    expect(shown).toContain('<table style="width:50%"><tr><td>no block</td></tr></table>')
  })

  it("draws a block's frame above what is around it, in the page's own text, whatever holds it", () => {
    const at = (index: number): TreeNode => ({ type: "block", index, children: [] })
    const shown = html(
      root(
        el("small", {}, el("sub", {}, el("h1", {}, at(0)))),
        el("pre", {}, el("code", {}, el("th", {}, at(1)))),
      ),
      [block({ id: "task" }), block({ id: "note", index: 1, class: "display", step: false })],
    )
    expect(shown).toContain(`<section class="block-frame" `)
    expect(shown.match(/<section class="block-(?:frame|bare)" [^>]*>/g)).toEqual([
      expect.stringContaining(` style="${FRAME_STYLE}">`),
      expect.stringContaining(` style="${FRAME_STYLE}">`),
    ])
    expect(shown).toContain(`<section class="block-bare" `)
  })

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
    expect(shown.match(/<section class="block-frame"/g)).toHaveLength(holders.length)
    expect(shown).not.toMatch(/<(a|u|ins|s|del|abbr|summary)\b[^>]*>(?:(?!<\/\1>).)*<section/)
    expect(shown).toContain('<span class="unlinked">Go <section class="block-frame"')
    expect(shown).toContain('<span class="unlinked-url"> (https://example.com/run)</span>')
    expect(shown).toContain('<span class="unlinked-url"> (#x)</span>')
    expect(shown).toContain('<span class="unlinked">Markdown <section class="block-frame"')
    expect(shown).toContain('<span class="unlinked">Reference <section class="block-frame"')
    expect(shown).toContain(
      '<details style="overflow:visible" open="">More <section class="block-frame"',
    )
    expect(shown).toContain('<a href="https://example.com/plain">plain</a>')
    expect(shown).toContain("<del>old</del>")
    expect(shown).toContain('<abbr title="kept">A</abbr>')
    expect(shown).toContain("<details><summary>Notes</summary><p>Just text.</p></details>")
  })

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
    expect(shown).toContain('<hr style="color:red"/><section class="block-frame"')
    expect(shown).toContain("<br/>after the break")
    expect(shown).toContain(
      `<video src="${ASSETS}/demo.webm" controls=""><source src="${ASSETS}/a.webm"/></video><section class="block-frame"`,
    )
    expect(shown).toContain(
      `<audio controls=""><source src="${ASSETS}/tone.wav"/></audio><section class="block-frame"`,
    )
    expect(shown).toContain(
      `<span class="media" data-media="video">Video</span><source src="${ASSETS}/c.webm"/><section class="block-frame"`,
    )
    expect(shown).toContain(`<video controls=""><source src="${ASSETS}/b.webm"/>Fallback.</video>`)
    expect(shown.match(/<section class="block-frame"/g)).toHaveLength(4)
  })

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
      '<details style="overflow:visible" open=""><summary>More</summary><section class="block-frame"',
    )
    expect(shown).toContain(
      '<details style="overflow:visible" open=""><div style="overflow:visible"><section class="block-frame"',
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
    const drawnInPart = root(
      el("div", { popover: "", onClick: "go()" }, text("Over")),
      p({ type: "image", url: "https://example.com/pixel.gif", alt: "A pixel" }),
      p({ type: "link", url: "file:///etc/passwd", children: [text("go")] }),
    )
    expect(unknownParts(drawnInPart)).toEqual(new Map())
  })

  it("renders a block in its frame, with its markdown children inside", () => {
    const shown = html(root({ type: "block", index: 0, children: [p(text("Runs the setup."))] }), [
      block({ id: "setup", title: "Literal title", description: "No substitutions here" }),
    ])
    expect(shown).toContain('aria-label="Literal title"')
    expect(shown).toContain('aria-description="setup">ID</button>')
    expect(shown).toContain(
      '<span class="block-title" data-testid="block-title">Literal title</span>',
    )
    expect(shown).toContain("No substitutions here")
    expect(shown).toContain('<div class="block-body"><p>Runs the setup.</p></div>')
  })

  it("takes a tree that may hold blocks only with what draws one", () => {
    const document = { tree: root(), blocks: [block({})] }
    // @ts-expect-error A runbook's blocks would be missing.
    const frameless = <Markdown document={document} runbook={RUNBOOK} session={SESSION} />
    expect(frameless.props).not.toHaveProperty("Frame")
  })

  it("keeps a block's frame, with what it holds, when the runbook is drawn again", () => {
    const drawn = () => (
      <RunbookMarkdown
        document={{
          tree: root({ type: "block", index: 0, children: [] }),
          blocks: [block({ id: "setup", title: "Set up" })],
        }}
        runbook={RUNBOOK}
        session={SESSION}
      />
    )
    const { rerender } = render(drawn())
    const title = screen.getByText("Set up")
    rerender(drawn())
    expect(screen.getByText("Set up")).toBe(title)
  })

  it("keys a block's frame by its id, so React keeps what the frame holds with its block when a reload moves it", () => {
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
          Frame: BlockFrame,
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
    const after = frames(root(p(text("New.")), at(0), at(1)), [
      block({ index: 0, id: "second" }),
      block({ index: 1, id: "first" }),
    ])
    expect(keyOf(after, "first")).toBe(keyOf(before, "first"))
    expect(keyOf(after, "second")).toBe(keyOf(before, "second"))
    expect(keyOf(before, "first")).not.toBe(keyOf(before, "second"))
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
    expect([...inside({ class: "display", step: false })]).toEqual(["outer", "inner"])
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
  const odd = (word: string) => `${word}\u202Ea\u200Bb\tc\nd`
  const prose = (word: string) => `${word}U+202EaU+200Bb\tc\nd`
  const line = (word: string) => `${word}U+202EaU+200BbU+0009cU+000Ad`
  const tip = (word: string) => `${word}[U+202E]a[U+200B]b\tc\nd`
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
    const box = drawn(root(p(text("a\u200B".repeat(50 * MAX_MARKS)))))
    expect([
      box.querySelectorAll("mark.next-run-invisible").length,
      box.querySelector(".next-run-cut") !== null,
    ]).toEqual([MAX_MARKS, true])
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

describe("a task list's ticks", () => {
  const KEYS = ["a", "b", "c"].map((letter) => Schema.decodeSync(TickKey)(letter.repeat(16)))
  const items = (...ticked: ReadonlyArray<readonly [string, boolean, TickKey | undefined]>) =>
    root({
      type: "list",
      ordered: false,
      start: null,
      spread: false,
      children: ticked.map(([label, checked, tick]) => ({
        type: "listItem",
        spread: false,
        checked,
        ...(tick === undefined ? {} : { tick }),
        children: [p(text(label))],
      })),
    })
  const TREE = items(["one", false, KEYS[0]], ["two", true, KEYS[1]], ["three", false, undefined])
  const drawn = (
    ticks: ReadonlyMap<TickKey, boolean>,
    onTick: (tick: TickKey, ticked: boolean) => void = () => {},
  ) =>
    render(
      <>
        {drawMarkdown({
          document: { tree: TREE, blocks: [] },
          runbook: RUNBOOK,
          session: SESSION,
          framed: new Set(),
          ticks,
          onTick,
        })}
      </>,
    )
  const boxes = () => screen.getAllByRole<HTMLInputElement>("checkbox").map((box) => box.checked)

  it("draws an item's box as the runbook writes it, and as the person's tick says where there is one", () => {
    drawn(new Map())
    expect(boxes()).toEqual([false, true, false])
    cleanup()
    drawn(
      new Map([
        [KEYS[0]!, true],
        [KEYS[1]!, false],
        [KEYS[2]!, true],
      ]),
    )
    expect(boxes()).toEqual([true, false, false])
  })

  it("says which item and what box a click gives, and leaves the box to the tick the engine sends back", async () => {
    const clicked: Array<readonly [TickKey, boolean]> = []
    drawn(new Map(), (tick, ticked) => clicked.push([tick, ticked]))
    const user = userEvent.setup()
    const [one, two] = screen.getAllByRole<HTMLInputElement>("checkbox")
    await user.click(one!)
    await user.click(two!)
    expect(clicked).toEqual([
      [KEYS[0]!, true],
      [KEYS[1]!, false],
    ])
    expect(boxes()).toEqual([false, true, false])
  })

  it("says nothing of a click on an item with no key, and draws a code block's items as it always did, not to be ticked", async () => {
    const clicked: Array<readonly [TickKey, boolean]> = []
    drawn(new Map(), (tick, ticked) => clicked.push([tick, ticked]))
    await userEvent.setup().click(screen.getAllByRole("checkbox")[2]!)
    expect(clicked).toEqual([])
    cleanup()
    render(<CodeMarkdown tree={TREE} />)
    expect(screen.getAllByRole<HTMLInputElement>("checkbox").map((box) => box.disabled)).toEqual([
      true,
      true,
      true,
    ])
  })
})

describe("a link to a place in the runbook", () => {
  const heading = (words: string): TreeNode => ({
    type: "heading",
    depth: 2,
    children: [text(words)],
  })
  const link = (url: string, words = "go"): TreeNode => ({
    type: "link",
    url,
    children: [text(words)],
  })
  const footnote = (...children: TreeNode[]): TreeNode => ({
    type: "footnoteDefinition",
    identifier: "1",
    label: "1",
    children,
  })
  const number: TreeNode = { type: "footnoteReference", identifier: "1", label: "1" }
  const part = block({ class: "display", step: false })
  const TREE = root(heading("Rollback plan"), {
    type: "block",
    index: 0,
    children: [heading("Only here"), { type: "block", index: 1, children: [] }],
  })
  const DOCUMENT = { tree: TREE, blocks: [part, block({ id: "right-step", index: 1 })] }

  function within(children: ReactNode, document = DOCUMENT) {
    const live = makeLiveStore()
    const sections = sectionsOf(document)
    const Around = () => (
      <FollowingContext value={{ ...useContext(FollowingContext), live }}>
        <WindowCommandsContext value={makeWindowCommands({} as EngineClient, [])}>
          <PlacesContext value={{ find: placesOf(document, sections), sections }}>
            {children}
          </PlacesContext>
        </WindowCommandsContext>
      </FollowingContext>
    )
    const shown = render(<Around />)
    const hide = (hidden: boolean) =>
      act(() =>
        live.set({ ...live.get(), shown: new Map(hidden ? [[0, { index: 0, hidden }]] : []) }),
      )
    const instruct = () => act(() => live.set({ ...live.get(), instructionMode: true }))
    return { ...shown, hide, instruct }
  }
  const drawn = (tree: TreeNode) => (
    <Markdown document={{ tree, blocks: [] }} runbook={RUNBOOK} session={SESSION} />
  )
  const links = () => screen.queryAllByRole("link").map((each) => each.getAttribute("href"))

  it("is a link however it is written, in a footnote and in a description too", () => {
    within(
      <>
        {drawn(
          root(
            p(link("#rollback-plan")),
            p({ type: "linkReference", identifier: "plan", children: [text("go")] }),
            { type: "definition", identifier: "plan", url: "#Rollback-Plan" },
            el("a", { href: "#top" }, text("go")),
            footnote(p(link("#"))),
          ),
        )}
        <InlineMarkdown tree={root(p(link("#only-here")))} runbook={RUNBOOK} session={SESSION} />
      </>,
    )
    expect(links()).toEqual(["#rollback-plan", "#Rollback-Plan", "#top", "#", "#only-here"])
    expect(screen.getAllByRole("link").map((each) => fireEvent.click(each))).toEqual([
      false,
      false,
      false,
      false,
      false,
    ])
  })

  it("is text with its reason where nothing has the name, or a part hides the place, and a link once the part shows or in instruction mode", () => {
    const { container, hide, instruct } = within(
      drawn(root(p(link("#rollbck-plan", "Plan")), p(link("#only-here")), p(link("#right-step")))),
    )
    expect(container.textContent).toBe("Plan (#rollbck-plan)gogo")
    hide(true)
    expect(container.textContent).toBe(
      "Plan (#rollbck-plan)go (not shown right now)go (not shown right now)",
    )
    expect(links()).toEqual([])
    hide(false)
    expect(links()).toEqual(["#only-here", "#right-step"])
    hide(true)
    instruct()
    expect(container.textContent).toBe("Plan (#rollbck-plan)gogo")
    expect(links()).toEqual(["#only-here", "#right-step"])
  })

  it("is plain text, as a footnote's number, while a part hides its note, but not in a text with that note of its own", () => {
    const tree = root({ type: "block", index: 0, children: [footnote(p(text("Hidden.")))] })
    const document = { tree, blocks: [part] }
    const { container, hide } = within(
      <>
        {drawn(root(p(text("Note"), number)))}
        <InlineMarkdown
          tree={root(p(text("Own"), number), footnote(p(text("Shown."))))}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </>,
      document,
    )
    const all = ["#user-content-fn-1", "#user-content-fn-1"]
    expect(links()).toEqual(all)
    hide(true)
    expect(links()).toEqual(["#user-content-fn-1"])
    expect(container.textContent).toStartWith("Note1Own1")
    expect(container.querySelector("sup a")?.parentElement?.previousSibling?.textContent).toBe(
      "Own",
    )
    hide(false)
    expect(links()).toEqual(all)
  })

  it("shows a hidden character in its text and in its address by the code point", () => {
    const { container } = within(drawn(root(p(link("#no\u200Bne", "Pl\u200Ban")))))
    expect(container.textContent).not.toContain("\u200B")
    expect(container.textContent?.match(/200B/g)).toHaveLength(2)
  })

  it("stays as it was written in a block's own words, the sign-in help and a preview", () => {
    within(<CodeMarkdown tree={root(p(link("#nothing")))} />)
    expect(links()).toEqual(["#nothing"])
  })

  it("takes each press for itself, the middle button's too and not the right one's, and holds back the key's repeats", () => {
    within(drawn(root(p(link("#top")))))
    const anchor = screen.getByRole("link")
    const press = (type: string, init: MouseEventInit) =>
      fireEvent(anchor, new MouseEvent(type, { bubbles: true, cancelable: true, ...init }))
    for (const held of [{}, { metaKey: true }, { ctrlKey: true }, { shiftKey: true }])
      expect(press("click", held)).toBe(false)
    expect(press("auxclick", { button: 1 })).toBe(false)
    expect(press("auxclick", { button: 2 })).toBe(true)
    expect(fireEvent.keyDown(window, { key: "Enter", repeat: true })).toBe(false)
    expect(fireEvent.keyDown(window, { key: "Enter" })).toBe(true)
  })

  it("goes, from a footnote's number, to the footnote of its own text before the runbook's", async () => {
    within(
      <>
        <div>{drawn(root(p(number), footnote(p(text("Outer.")))))}</div>
        <div>{drawn(root(p(number), footnote(p(text("Own.")))))}</div>
      </>,
    )
    const [, own] = screen.getAllByRole("link", { name: "1" })
    await userEvent.setup().click(own!)
    expect(document.activeElement?.textContent).toBe("1Own.")
  })
})

describe("linkTarget", () => {
  it.each([
    ["https://example.com", "https://example.com/"],
    ["HTTP://EXAMPLE.COM/a", "http://example.com/a"],
    ["mailto:a@example.com", "mailto:a@example.com"],
    ["#section", "#section"],
    ["#Rollback plan", "#Rollback plan"],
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
  let written: string[] = []
  beforeEach(() => {
    written = installClipboard()
  })
  const fence = (value: string) =>
    render(<CodeMarkdown tree={root({ type: "code", lang: "bash", meta: null, value })} />)

  it("has a Copy code button, which copies the code with a line break after its last line", async () => {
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
