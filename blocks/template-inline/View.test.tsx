import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { renderToStaticMarkup } from "react-dom/server"
import { LIMITS, ViewDataView } from "@runbooks/core/protocol"
import { MAX_PREVIEW_CHARS, RenderedFile } from "./block.ts"
import { TemplateInlineView } from "./View.tsx"

// What TemplateInline's view draws of each state of its view data the
// engine sends. The frame's part, the blockers' links and drawing the view
// in instruction mode, is frame.test.tsx's; the engine's, what it renders
// when, is block.test.ts's.

const decodeView = Schema.decodeUnknownSync(ViewDataView)
const decodeFile = Schema.decodeUnknownSync(RenderedFile)

/** The view of `viewData`, as the engine sends it, with the frame's blockers when `blockers` is. */
const drawnWith = (viewData: unknown, blockers?: (by: ReadonlyArray<unknown>) => string) => {
  const sent = viewData === undefined ? undefined : decodeView(viewData)
  return renderToStaticMarkup(
    <TemplateInlineView
      {...(sent === undefined
        ? {}
        : {
            viewData: sent._tag === "Read" ? { _tag: "Read", data: decodeFile(sent.data) } : sent,
          })}
      {...(blockers === undefined ? {} : { blockers })}
    />,
  )
}

/** The view of the file the engine rendered, `file`. */
const drawn = (file: unknown) => drawnWith({ _tag: "Read", data: file })

/** The text of each line the view numbers, as its number and its text. */
const linesOf = (html: string) =>
  Array.from(
    html.matchAll(
      /<span class="flex"><span aria-hidden="true"[^>]*>(\d+)<\/span><span>([^<]*)<\/span><\/span>/g,
    ),
    ([, number, text]) => [Number(number), text],
  )

describe("TemplateInline's view", () => {
  it("says the file renders once the runbook is trusted, before the engine sends any view data", () => {
    expect(drawnWith(undefined)).toContain("Trust this runbook to see this file rendered.")
  })

  // Instruction mode asks for no trust: no prompt on the page offers it.
  it("draws its bar on the panel's tint, in the panel's gray, as today's CodeFileHeader does, so a dark theme darkens it", () => {
    const html = drawn({ _tag: "Rendered", file: "a.txt", text: "a" })
    const bar = /<div class="([^"]*)"><div class="flex min-w-0/.exec(html)?.[1]?.split(" ") ?? []
    expect(bar).toContain("bg-panel")
    expect(bar).toContain("text-panel-muted-foreground")
    expect(bar).not.toContain("bg-muted")
  })

  it("in instruction mode, before any view data, says the file renders only in a session trusted before, and draws its template as written", () => {
    const html = renderToStaticMarkup(
      <TemplateInlineView
        props={{ template: "name: {{ .inputs.Name }}\nport: 80" }}
        instructionMode
      />,
    )
    expect(html).toContain(
      "Instruction mode renders this file only in a session you trusted before. Its template, as written:",
    )
    expect(html).not.toContain("Trust this runbook")
    expect(linesOf(html)).toEqual([
      [1, "name: {{ .inputs.Name }}"],
      [2, "port: 80"],
    ])
  })

  it("in instruction mode, marks each invisible character in the template it draws as written, as the engine marks a rendered file's", () => {
    const html = renderToStaticMarkup(
      <TemplateInlineView
        props={{ template: "user: admin\u202e # nimda\nport: 8\u200b0\ttag: a\u{E0041}" }}
        instructionMode
      />,
    )
    expect(linesOf(html)).toEqual([
      [1, "user: admin[U+202E] # nimda"],
      [2, "port: 8[U+200B]0\ttag: a[U+E0041]"],
    ])
    expect(html).not.toMatch(/[\u202e\u200b]|\u{E0041}/u)
  })

  it("in instruction mode, draws the file the engine rendered for a session trusted before", () => {
    const html = renderToStaticMarkup(
      <TemplateInlineView
        props={{ template: "name: {{ .inputs.Name }}" }}
        viewData={{
          _tag: "Read",
          data: { _tag: "Rendered", file: "app.yaml", text: "name: edge" },
        }}
        instructionMode
      />,
    )
    expect(linesOf(html)).toEqual([[1, "name: edge"]])
    expect(html).not.toContain("Instruction mode renders")
  })

  it("draws the file under a bar that names it, each line numbered, its text as text", () => {
    const html = drawn({
      _tag: "Rendered",
      file: "config/edge.yaml",
      text: 'name: edge\nnote: <script>alert("x")</script>\n',
    })
    expect(html).toContain('<div class="min-w-0 truncate">config/edge.yaml</div>')
    // As today's: the empty line after the file's last line break is numbered too.
    expect(linesOf(html)).toEqual([
      [1, "name: edge"],
      [2, "note: &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;"],
      [3, ""],
    ])
    expect(html).not.toContain("<script>")
    expect(html).not.toContain("left out")
  })

  it("numbers an empty file's one line, and widens the numbers' column with their digits", () => {
    expect(linesOf(drawn({ _tag: "Rendered", file: "a.txt", text: "" }))).toEqual([[1, ""]])
    const short = drawn({ _tag: "Rendered", file: "a.txt", text: "a\nb" })
    expect(short).toContain("min-w-[1.25em]")
    const long = drawn({ _tag: "Rendered", file: "a.txt", text: "x\n".repeat(120) })
    expect(long).toContain("min-w-[3.25em]")
    expect(linesOf(long)).toHaveLength(121)
  })

  it("says how much of a file too long to show it left out", () => {
    const html = drawn({ _tag: "Rendered", file: "a.txt", text: "a", cut: 12345 })
    expect(html).toContain(
      "The file is too long to show whole: 12,345 characters at its end are left out.",
    )
  })

  it("says what it waits for with the frame's blockers, and without them names each block", () => {
    const by = [
      { _tag: "EmptyInput", block: "app", input: "Name" },
      { _tag: "WaitingFor", block: "account", capability: "run" },
    ]
    const linked = drawnWith({ _tag: "Waiting", by }, (got) => `[${got.length} blockers]`)
    expect(linked).toContain("[2 blockers]")
    expect(linked).toContain("Waiting for template to render...")
    const plain = drawnWith({ _tag: "Waiting", by })
    expect(plain).toContain("Waiting for: app, account")
  })

  it("says a render is under way, failed with the template's error, took too long, or had too large a template", () => {
    expect(drawnWith({ _tag: "Reading" })).toContain("Rendering template...")
    const failed = drawn({
      _tag: "Failed",
      file: "a.txt",
      message: 'template: :1:3: function "nope" not defined',
    })
    expect(failed).toContain('role="alert"')
    expect(failed).toContain("Error: The template could not be rendered.")
    expect(failed).toContain("template: :1:3: function &quot;nope&quot; not defined")
    expect(drawn({ _tag: "TookTooLong", file: "a.txt" })).toContain(
      "Error: The template took too long to render.",
    )
    expect(drawn({ _tag: "TooLarge", file: "a.txt" })).toContain(
      "Error: The template is too large to render.",
    )
  })

  it("says the engine kept no file: one too large to show, past the session's bound, a render past the engine's time, data that doesn't encode, or a fault in it", () => {
    expect(drawnWith({ _tag: "TooLarge" })).toContain(
      `Error: The rendered file is too large to show.</div><div class="mb-3 text-sm whitespace-pre-wrap text-destructive">Runbooks shows a block&#x27;s data of up to ${LIMITS.maxViewDataChars.toLocaleString("en-US")} characters as JSON, which writes a quote, a backslash, a line break or a tab as two.`,
    )
    expect(drawnWith({ _tag: "TookTooLong" })).toContain(
      `Runbooks stops a render that takes over ${LIMITS.viewDataTimeLimitMillis / 1000} seconds.`,
    )
    expect(drawnWith({ _tag: "SessionFull" })).toContain(
      `Error: The rendered file isn&#x27;t shown: the runbook&#x27;s other blocks hold all the data Runbooks keeps for them.</div><div class="mb-3 text-sm whitespace-pre-wrap text-destructive">Runbooks keeps up to 8,388,608 characters of the blocks&#x27; data, as JSON, in one session.`,
    )
    expect(drawnWith({ _tag: "Unencodable" })).toContain(
      "Error: The rendered file could not be shown: its data could not be encoded.",
    )
    expect(drawnWith({ _tag: "ReadFailed" })).toContain(
      "Error: The template could not be rendered: its render failed.",
    )
  })

  // The bounds of its render: the engine's time for one (`LIMITS`), and its
  // own length in characters, not bytes.
  it("says the engine's time limit for a render, and its limit for a template in characters", () => {
    expect(LIMITS.previewTimeLimitMillis % 1000).toBe(0)
    expect(drawn({ _tag: "TookTooLong", file: "a.txt" })).toContain(
      `Runbooks stops a template that takes over ${LIMITS.previewTimeLimitMillis / 1000} seconds.`,
    )
    expect(drawn({ _tag: "TooLarge", file: "a.txt" })).toContain(
      `Runbooks renders a template of up to ${MAX_PREVIEW_CHARS.toLocaleString("en-US")} characters.`,
    )
  })
})
