import { describe, expect, it } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import type { ConfigError } from "@runbooks/core/document/configError"
import { parseRunbook } from "@runbooks/core/document/parse"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { BlockView, DocumentView, SessionView } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { cssHeight, iframe, type IframeProps } from "./block.ts"

// Iframe through the engine, as a window sees it: the real parser and the
// real session, over an in-memory file system. A display block gives the
// runbook nothing and has no lifecycle, so what there is to see is what the
// document says of it, the props it sends the view, and its errors.

const RUNBOOK = "/rb/runbook.mdx"
const REGISTRY = { ...TOY_REGISTRY, Iframe: iframe }
const blockId = Schema.decodeSync(BlockId)

interface Opened {
  readonly document: DocumentView
  /** What the window is sent for the block with id `block`. */
  readonly view: (block: string) => Effect.Effect<BlockView, unknown>
  /** The session as the window is sent it. */
  readonly session: Effect.Effect<SessionView, unknown>
}

/** An untrusted session of `runbook`: a display block needs no trust to be drawn. */
const opened = <A>(runbook: string, use: (s: Opened) => Effect.Effect<A, unknown>): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeInProcessClient("person")
        const open = yield* client.OpenSession({ path: RUNBOOK })
        if (open._tag !== "Opened") throw new Error(open.errors.map((e) => e.message).join())
        const { session } = open.session
        const document = yield* client.GetDocument({ session })
        return yield* use({
          document,
          view: (block) => client.GetBlock({ session, block: blockId(block) }),
          session: client.GetSession({ session }),
        })
      }).pipe(
        Effect.provide(
          serveEngine({
            registry: REGISTRY,
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone" },
          }),
        ),
        Effect.provide(testCredentialProviders({}, [])),
        Effect.provide(testSettingsStore()),
        Effect.provide(testSessionStore()),
        Effect.provide(makeTestSpawner()),
        Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }, ["/rb"]))),
      ),
    ),
  )

/** Each misconfigured block's errors: its code, line and message. */
const errorsIn = (runbook: string) =>
  opened(runbook, ({ document }) =>
    Effect.succeed(
      document.blocks.flatMap((block) =>
        block._tag === "Misconfigured"
          ? block.errors.map((e: ConfigError) => [e.code, e.location.span.start.line, e.message])
          : [],
      ),
    ),
  )

/** The errors of one `<Iframe>` with these attributes, each message alone. */
const refusals = async (attributes: string) =>
  (await errorsIn(`<Iframe ${attributes} />`)).map(([, , message]) => message)

const decodeProps = Schema.decodeUnknownSync(iframe.props)

describe("Iframe", () => {
  it("sends the window its props as written, and has no status and nothing to do", async () => {
    const { block, shown } = await opened(
      '<Iframe id="docs" src="https://runbooks.gruntwork.io/authoring/blocks/command/" title="Command docs" height={600} />',
      ({ document, view }) =>
        Effect.map(view("docs"), (got) => ({ block: document.blocks[0], shown: got })),
    )
    expect(block).toMatchObject({
      _tag: "Configured",
      tag: "Iframe",
      class: "display",
      step: false,
      effects: [],
      props: {
        src: "https://runbooks.gruntwork.io/authoring/blocks/command/",
        title: "Command docs",
        height: 600,
      },
    })
    expect(shown.status).toBeUndefined()
    expect(shown.actions).toEqual([])
    expect(shown.outputs).toEqual({})
  })

  it("is drawn without an id, and is never a progress step", async () => {
    const blocks = await opened(
      '<Iframe src="./assets/site/index.html" />\n\n<Iframe src="http://localhost:3000/" />',
      ({ document }) => Effect.succeed(document.blocks),
    )
    expect(blocks.map((b) => [b._tag, b.id, b._tag === "Configured" && b.step])).toEqual([
      ["Configured", undefined, false],
      ["Configured", undefined, false],
    ])
  })

  it("loads an https site, an http one on localhost or 127.0.0.1, or a page in the assets folder", async () => {
    for (const src of [
      "https://example.com/dashboard?tab=1#top",
      "http://localhost:5173/",
      "http://127.0.0.1:8080/app",
      "./assets/site/index.html",
      "./assets/picker/index.html?env=dev#pick",
      "./assets/a%20b/index.html",
    ])
      expect(await refusals(`src="${src}"`)).toEqual([])
  })

  it("refuses any other src, saying what it takes", async () => {
    const takes =
      "the `src` prop of <Iframe>: use an https:// URL, an http:// URL on localhost or 127.0.0.1, or a path that starts with ./assets/ for a page in the runbook's assets folder"
    for (const src of [
      "http://example.com/",
      "http://[::1]/",
      "file:///etc/passwd",
      "data:text/html,<p>hi</p>",
      "runbook-asset://0e5e7c8f-0000-4000-8000-000000000000/site/index.html",
      "ftp://example.com/",
      "assets/site/index.html",
      "./site/index.html",
      "example.com",
    ])
      expect(await refusals(`src="${src}"`)).toEqual([takes])
    expect(await refusals("")).toEqual(["<Iframe> needs the `src` prop."])
  })

  it("refuses a path in assets/ that names no file below it", async () => {
    const below =
      "the `src` prop of <Iframe>: a path in assets/ names a file below it as written, with no empty, `.` or `..` part, no backslash and no tab, newline or trailing space, such as ./assets/site/index.html"
    for (const src of [
      "./assets/",
      "./assets/../secret.txt",
      "./assets/site/../../secret.txt",
      "./assets/site/%2e%2e/%2e%2e/secret.txt",
      "./assets/site//index.html",
      "./assets/./index.html",
      "./assets/site\\\\index.html",
      "./assets/site%5Cindex.html",
      "./assets/site/index.html ",
      "./assets/site/in&#9;dex.html",
    ])
      expect(await refusals(`src="${src}"`)).toEqual([below])
    expect(await refusals('src="./assets/%E0%A4%A"')).toEqual([
      "the `src` prop of <Iframe>: it has a `%` that starts no character",
    ])
  })

  it("takes no value in its src, so a form or an output cannot choose the page", async () => {
    const literal =
      "the `src` prop of <Iframe>: it is a URL or a path as written, and can't read a value: write the page's address in full"
    expect(await refusals('src="https://{{ .inputs.host }}/" inputsId="config"')).toContain(literal)
    expect(await refusals('src="./assets/{{ .outputs.build.page }}"')).toContain(literal)
  })

  it("takes a height in pixels, as a number or a string of digits, or as a CSS length", async () => {
    for (const height of ["{600}", "{12.5}", '"600"', '"70vh"', '"12.5rem"', '"50%"', '".5in"'])
      expect(await refusals(`src="https://example.com/" height=${height}`)).toEqual([])
    const expected =
      'the `height` prop of <Iframe>: a number of pixels, such as {600} or "600", or a CSS length, a number and a unit such as "70vh"'
    for (const height of [
      '"0"',
      '"0px"',
      '"tall"',
      '"10 px"',
      '"calc(100vh - 2px)"',
      '"-5px"',
      '"5.px"',
    ])
      expect(await refusals(`src="https://example.com/" height=${height}`)).toEqual([expected])
    for (const height of ["{0}", "{-1}"])
      expect(await refusals(`src="https://example.com/" height=${height}`)).toEqual([
        `${expected}, greater than 0`,
      ])
  })

  it("draws a height as the frame's CSS height, pixels for a number, 500 pixels without one", () => {
    const heightOf = (height?: unknown) =>
      cssHeight(
        decodeProps(
          height === undefined
            ? { src: "https://example.com/" }
            : { src: "https://example.com/", height },
        ).height,
      )
    expect(heightOf(undefined)).toBe("500px")
    expect(heightOf(600)).toBe("600px")
    expect(heightOf("600")).toBe("600px")
    expect(heightOf("12.5")).toBe("12.5px")
    expect(heightOf("70vh")).toBe("70vh")
  })

  it("reads where its frame loads from, and what its title bar shows for it", () => {
    const sourceOf = (src: string) => decodeProps({ src }).src
    expect(sourceOf("https://example.com:8443/a/b?c=1")).toEqual({
      kind: "web",
      src: "https://example.com:8443/a/b?c=1",
      url: "https://example.com:8443/a/b?c=1",
      location: "example.com:8443",
    })
    expect(sourceOf("http://localhost:3000")).toEqual({
      kind: "web",
      src: "http://localhost:3000",
      url: "http://localhost:3000/",
      location: "localhost:3000",
    })
    expect(sourceOf("./assets/site/index.html?x=1")).toEqual({
      kind: "assets",
      src: "./assets/site/index.html?x=1",
      location: "./assets/site/index.html?x=1",
    })
  })

  it("is a configuration error with outputs, which would make it a form, and checks their names", async () => {
    expect(
      await refusals('id="picker" src="./assets/picker/index.html" outputs={["region"]}'),
    ).toEqual([
      "the `outputs` prop of <Iframe>: a page's outputs make <Iframe> a form, and this version of Runbooks shows an Iframe only as a page that gives the runbook nothing: remove `outputs`",
    ])
    expect(await refusals('src="./assets/picker/index.html" outputs={["2region"]}')).toEqual([
      "the `outputs` prop of <Iframe>: an output's name is letters, digits and underscores, starting with a letter or an underscore (at 0)",
    ])
    expect(await refusals('src="./assets/picker/index.html" outputs={[]}')).toEqual([])
  })

  it("shows nothing written inside it, so a block there is an error at that block", async () => {
    expect(
      await errorsIn(
        [
          '<Iframe src="https://example.com/">',
          '<Note type="info" title="Hidden" />',
          "</Iframe>",
        ].join("\n"),
      ),
    ).toEqual([
      [
        "badChildren",
        2,
        "<Iframe> shows nothing written inside it, so <Note> in it never appears or runs. Move it out of <Iframe>.",
      ],
    ])
  })

  it("fills its title from the forms inputsId names, as any display block's text", async () => {
    const runbook = [
      '<Iframe id="dash" src="https://example.com/" title="Dashboard for {{ .inputs.env }}" inputsId="config" />',
      "",
      '<Form id="config">',
      "```yaml",
      "- name: env",
      "  type: string",
      "  default: staging",
      "```",
      "</Form>",
    ].join("\n")
    const { block, shown } = await opened(runbook, ({ document, session }) =>
      Effect.map(session, (got) => ({ block: document.blocks[0], shown: got.shown })),
    )
    expect(block).toMatchObject({ props: { title: "Dashboard for {{ .inputs.env }}" } })
    expect(shown).toContainEqual(
      expect.objectContaining({
        index: 0,
        props: { src: "https://example.com/", title: "Dashboard for staging" },
      }),
    )
  })

  it("passes the literal-only check: <Iframe> is the block, and a lowercase <iframe> is refused", () => {
    const parse = (source: string) =>
      parseRunbook(source, REGISTRY, { file: RUNBOOK, appVersion: "0.31.0" })
    const parsed = parse('<Iframe src="https://example.com" />')
    expect(parsed._tag).toBe("Parsed")
    if (parsed._tag === "Parsed")
      expect(parsed.document.blocks.map((b) => [b.tag, b.class, b.errors])).toEqual([
        ["Iframe", "display", []],
      ])
    for (const element of [
      '<iframe src="https://example.com" />',
      '<iFrame src="./page.html" />',
    ]) {
      const refused = parse(element)
      expect(refused._tag).toBe("Invalid")
      if (refused._tag === "Invalid")
        expect(refused.errors.map((e) => e.code)).toContain("notAllowed")
    }
  })

  it("encodes its props as written, so the view decodes what the engine sent", () => {
    for (const props of [
      { src: "./assets/a.html", title: "A", height: "40vh" },
      { src: "http://localhost:3000", height: 600 },
      { src: "https://EXAMPLE.com/a/../b" },
    ]) {
      const decoded: IframeProps = decodeProps(props)
      expect(Schema.encodeSync(iframe.props)(decoded)).toEqual(props)
    }
  })
})
