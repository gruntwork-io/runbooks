import { describe, expect, it } from "bun:test"
import { Effect, Layer, Schema, Scope } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import type { ConfigError } from "@runbooks/core/document/configError"
import { parseRunbook } from "@runbooks/core/document/parse"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { BlockView, DocumentView, SessionView, WatchMode } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { runOnQuickClock } from "@runbooks/core/test-utils/quickClock"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { saveRunbook } from "@runbooks/core/test-utils/saveRunbook"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asDisplay, asForm, statusOf } from "@runbooks/core/test-utils/views"
import { iframe, iframeForm, iframePage } from "./block.ts"
import { cssHeight, type IframeProps } from "./shape.ts"

const RUNBOOK = "/rb/runbook.mdx"
const REGISTRY = { ...TOY_REGISTRY, Iframe: iframe }
const blockId = Schema.decodeSync(BlockId)

interface Opened {
  readonly document: DocumentView
  readonly view: (block: string) => Effect.Effect<BlockView, unknown>
  readonly session: Effect.Effect<SessionView, unknown>
  readonly client: Effect.Success<ReturnType<typeof makeInProcessClient>>
  readonly id: SessionView["session"]
  readonly trust: Effect.Effect<void, unknown>
  readonly save: (runbook: string) => Effect.Effect<void, unknown>
}

type Served = Layer.Success<ReturnType<typeof serveEngine>> | Scope.Scope

const served = <A, E>(
  fs: ReturnType<typeof testFileSystem>,
  program: Effect.Effect<A, E, Served>,
) =>
  runOnQuickClock(
    Effect.scoped(
      program.pipe(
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
        Effect.provide(makeTestBoilerplate()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(testSessionStore()),
        Effect.provide(makeTestSpawner()),
        Effect.provide(Layer.succeed(FileSystem, fs)),
      ),
    ),
  )

const opened = <A>(
  runbook: string,
  use: (s: Opened) => Effect.Effect<A, unknown>,
  watch?: WatchMode,
): Promise<A> => {
  const fs = testFileSystem({ [RUNBOOK]: runbook }, ["/rb"])
  return served(
    fs,
    Effect.gen(function* () {
      const client = yield* makeInProcessClient("person")
      const open = yield* client.OpenSession({
        path: RUNBOOK,
        ...(watch === undefined ? {} : { watch }),
      })
      if (open._tag !== "Opened") throw new Error(open.errors.map((e) => e.message).join())
      const { session } = open.session
      const document = yield* client.GetDocument({ session })
      return yield* use({
        document,
        view: (block) => client.GetBlock({ session, block: blockId(block) }),
        session: client.GetSession({ session }),
        client,
        id: session,
        trust: Effect.asVoid(client.TrustSession({ session, hash: open.session.trust.hash })),
        save: (text) => saveRunbook(client, session, fs, RUNBOOK, text),
      })
    }),
  )
}

const refusedAt = (runbook: string) =>
  served(
    testFileSystem({ [RUNBOOK]: runbook }, ["/rb"]),
    Effect.gen(function* () {
      const client = yield* makeInProcessClient("person")
      const open = yield* client.OpenSession({ path: RUNBOOK })
      return open._tag === "Invalid"
        ? open.errors.map((e: ConfigError) => [e.code, e.location.span.start.line, e.message])
        : []
    }),
  )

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

const refusals = async (attributes: string) =>
  (await errorsIn(`<Iframe ${attributes} />`)).map(([, , message]) => message)

const decodeProps = Schema.decodeUnknownSync(iframePage.props)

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
    expect(asDisplay(shown)).not.toHaveProperty("status")
    expect(shown.actions).toEqual([])
    expect(shown).not.toHaveProperty("outputs")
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
      "the `src` prop of <Iframe>: a path in assets/ names a file below it as written: no empty, `.` or `..` part, no backslash, no `%` that starts no character, and no tab, newline or trailing space, such as ./assets/site/index.html"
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
      "./assets/%E0%A4%A",
    ])
      expect(await refusals(`src="${src}"`)).toEqual([below])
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

  it("is a form with outputs: a required field for each, which only its view sets, and each output is its field's value", async () => {
    const runbook =
      '<Iframe id="picker" src="./assets/picker/index.html" title="Picker" height={220} outputs={["region", "zone"]} />'
    const { block, fields } = await opened(runbook, ({ document, view }) =>
      Effect.map(view("picker"), (got) => ({
        block: document.blocks[0],
        fields: asForm(got).fields,
      })),
    )
    expect(block).toMatchObject({
      _tag: "Configured",
      tag: "Iframe",
      block: "Iframe",
      class: "form",
      step: true,
      effects: [],
      props: {
        src: "./assets/picker/index.html",
        title: "Picker",
        height: 220,
        outputs: ["region", "zone"],
      },
    })
    expect(
      fields?.map((f) => [f.name, f.type, f.required, f.sensitive, f.readOnly, f.value]),
    ).toEqual([
      ["region", "string", true, false, "view", undefined],
      ["zone", "string", true, false, "view", undefined],
    ])
    const props = Schema.decodeUnknownSync(iframeForm.props)({
      src: "./assets/p.html",
      outputs: ["region", "zone"],
    })
    expect(iframeForm.outputs(props)).toEqual({
      region: { field: "region" },
      zone: { field: "zone" },
    })
    expect(() =>
      Schema.decodeUnknownSync(iframeForm.props)({ src: "./assets/p.html", outputs: [] }),
    ).toThrow()
  })

  it("is a display block with outputs={[]}, or none, and a form only with a list that names one", async () => {
    const classes = (runbook: string) =>
      opened(runbook, ({ document }) =>
        Effect.succeed(document.blocks.map((b) => (b._tag === "Configured" ? b.class : b._tag))),
      )
    expect(
      await classes(
        [
          '<Iframe src="./assets/a.html" />',
          '<Iframe src="./assets/a.html" outputs={[]} />',
          '<Iframe id="p" src="./assets/a.html" outputs={["region"]} />',
        ].join("\n\n"),
      ),
    ).toEqual(["display", "display", "form"])
  })

  it("refuses outputs for a site, a name written twice or by another rule, and outputs that are no list", async () => {
    expect(await refusals('id="picker" src="https://example.com/" outputs={["region"]}')).toEqual([
      "the `src` prop of <Iframe>: a page that sets outputs is one in the runbook's assets folder, whose path starts with ./assets/: a site's page can't give the runbook values",
    ])
    expect(
      await refusals('id="picker" src="./assets/p.html" outputs={["region", "zone", "region"]}'),
    ).toEqual([
      'the `outputs` prop of <Iframe>: each output named once: "region" is written more than once',
    ])
    expect(await refusals('id="picker" src="./assets/p.html" outputs={["2region"]}')).toEqual([
      "the `outputs` prop of <Iframe>: an output's name is letters, digits and underscores, starting with a letter or an underscore (at 0)",
    ])
    for (const written of [`"region"`, "3", "{ region: true }"])
      expect(await refusals(`src="./assets/p.html" outputs={${written}}`)).toEqual([
        'the `outputs` prop of <Iframe>: a list of the names of the outputs the page sets, such as outputs={["region"]}',
      ])
  })

  it("refuses an output's name of more than 100 characters", async () => {
    const named = (length: number) =>
      `<Iframe\n  id="picker"\n  src="./assets/p.html"\n  outputs={["${"n".repeat(length)}"]}\n/>`
    expect(await errorsIn(named(100))).toEqual([])
    expect(await refusedAt(named(101))).toEqual([
      [
        "nameTooLong",
        4,
        `the name of the output "${"n".repeat(60)}…" of <Iframe> is 101 characters long, and can have at most 100.`,
      ],
    ])
  })

  describe("an output another block reads that it doesn't declare", () => {
    const reading = async (iframeTag: string) =>
      (
        await errorsIn(`${iframeTag}\n\n<Run id="r" command="echo {{ .outputs.f.zone }}" />`)
      ).flatMap(([code, , message]) => (code === "undeclaredOutput" ? [message] : []))

    it("says to add outputs to a page in the assets folder that has none, and to write the list for one that has some", async () => {
      expect(await reading('<Iframe id="f" src="./assets/p.html" />')).toEqual([
        '<Iframe id="f"> doesn\'t declare `zone`, which other blocks read. It declares no outputs. To declare it, add `outputs={["zone"]}` to <Iframe id="f">.',
      ])
      expect(await reading('<Iframe id="f" src="./assets/p.html" outputs={["region"]} />')).toEqual(
        [
          '<Iframe id="f"> doesn\'t declare `zone`, which other blocks read. It declares: `region`. To declare it, write `outputs={["region", "zone"]}` on <Iframe id="f">.',
        ],
      )
    })

    it("gives no advice for a site, whose page can set none", async () => {
      const [message, ...rest] = await reading('<Iframe id="f" src="https://example.com/" />')
      expect(rest).toEqual([])
      expect(message).toContain("doesn't declare `zone`")
      expect(message).not.toContain("To declare")
      expect(message).not.toContain("outputs={[")
    })
  })

  it("needs an id with outputs, as every form does, and none without", async () => {
    const errors = await errorsIn('<Iframe src="./assets/p.html" outputs={["region"]} />')
    expect(errors.map(([code]) => code)).toEqual(["missingId"])
    expect(await errorsIn('<Iframe src="./assets/p.html" />')).toEqual([])
  })

  it("with outputs, can't be submitted before the runbook is trusted, and gives its values once it is", async () => {
    const runbook = '<Iframe id="picker" src="./assets/p.html" outputs={["region"]} />'
    await opened(runbook, ({ client, id, trust, view }) =>
      Effect.gen(function* () {
        const picker = { session: id, block: blockId("picker") }
        const outputs = Effect.map(client.GetOutputs({ session: id }), (all) => all["picker"])
        const held = { _tag: "Blocked", by: [{ _tag: "Untrusted" }] } as const
        expect(statusOf(yield* view("picker"))).toEqual(held)
        expect(yield* client.RunBlock(picker)).toEqual({ _tag: "Refused", reason: held })
        expect(yield* outputs).toBeUndefined()

        yield* trust
        yield* client.SetValues({ ...picker, values: { region: "eu-west-1" } })
        expect(yield* client.RunBlock(picker)).toMatchObject({ _tag: "Submitted" })
        expect(yield* outputs).toEqual({ region: { _tag: "Shown", value: "eu-west-1" } })
      }),
    )
  })

  it("takes the page's values as the person's window sets them, and is done once submitted; a reset withdraws its outputs, and an agent sets none", async () => {
    const runbook = '<Iframe id="picker" src="./assets/p.html" outputs={["region", "zone"]} />'
    await opened(runbook, ({ client, id, trust, view }) =>
      Effect.gen(function* () {
        yield* trust
        const picker = { session: id, block: blockId("picker") }
        const outputs = Effect.map(client.GetOutputs({ session: id }), (all) => all["picker"])
        yield* client.SetValues({ ...picker, values: { region: "eu-west-1" } })
        expect(statusOf(yield* view("picker"))).toEqual({ _tag: "NeedsInput", fields: ["zone"] })
        expect(yield* client.RunBlock(picker)).toEqual({
          _tag: "Refused",
          reason: { _tag: "NeedsInput", fields: ["zone"] },
        })
        yield* client.SetValues({ ...picker, values: { zone: "" } })
        expect(statusOf(yield* view("picker"))).toMatchObject({ _tag: "NeedsInput" })
        yield* client.SetValues({ ...picker, values: { zone: "b" } })
        expect(statusOf(yield* view("picker"))).toEqual({ _tag: "Idle" })
        expect(yield* outputs).toBeUndefined()
        expect(yield* client.RunBlock(picker)).toMatchObject({ _tag: "Submitted" })
        expect(yield* outputs).toEqual({
          region: { _tag: "Shown", value: "eu-west-1" },
          zone: { _tag: "Shown", value: "b" },
        })
        yield* client.SetValues({ ...picker, values: { zone: "c" } })
        expect((yield* outputs)?.["zone"]).toEqual({ _tag: "Shown", value: "c" })
        yield* client.ResetBlock(picker)
        expect(yield* outputs).toBeUndefined()
        const reset = asForm(yield* view("picker"))
        expect(reset.status).toEqual({ _tag: "Idle" })
        expect(reset.fields?.map((f) => f.value)).toEqual([
          { _tag: "Shown", value: "eu-west-1" },
          { _tag: "Shown", value: "c" },
        ])
      }),
    )
  })

  it("with outputs, keeps its values and Submit across a reload that changes only its title, and starts over when its page does", async () => {
    const written = (title: string, src: string) =>
      `<Iframe id="picker" title="${title}" src="${src}" outputs={["region"]} />`
    await opened(
      written("Pick a region", "./assets/p.html"),
      ({ client, id, trust, view, save }) =>
        Effect.gen(function* () {
          yield* trust
          const picker = { session: id, block: blockId("picker") }
          const outputs = Effect.map(client.GetOutputs({ session: id }), (all) => all["picker"])
          yield* client.SetValues({ ...picker, values: { region: "eu-west-1" } })
          expect(yield* client.RunBlock(picker)).toMatchObject({ _tag: "Submitted" })
          const submitted = asForm(yield* view("picker"))
          const region = { region: { _tag: "Shown", value: "eu-west-1" } } as const
          expect(yield* outputs).toEqual(region)

          yield* save(written("Pick the region to deploy to", "./assets/p.html"))
          const kept = asForm(yield* view("picker"))
          expect((yield* client.GetDocument({ session: id })).blocks[0]).toMatchObject({
            props: { title: "Pick the region to deploy to" },
          })
          expect([kept.status, kept.fields]).toEqual([submitted.status, submitted.fields])
          expect(yield* outputs).toEqual(region)

          yield* save(written("Pick the region to deploy to", "./assets/q.html"))
          expect(statusOf(yield* view("picker"))).toEqual({ _tag: "Idle" })
          expect(yield* outputs).toBeUndefined()
        }),
      "runbook",
    )
  })

  it("passes a local page's view the values of the forms it reads once the runbook is trusted, a sensitive one <redacted>, and a site's none", async () => {
    const runbook = [
      '<Form id="config">',
      "```yaml",
      "- name: env",
      "  type: string",
      "  default: staging",
      "- name: token",
      "  type: string",
      "  sensitive: true",
      "  default: s3cr3t",
      "```",
      "</Form>",
      '<Iframe src="./assets/a.html" inputsId="config" />',
      '<Iframe src="https://example.com/" inputsId="config" />',
      '<Iframe id="picker" src="./assets/p.html" inputsId="config" outputs={["region"]} />',
      '<Iframe src="./assets/a.html" />',
    ].join("\n\n")
    const [before, after] = await opened(runbook, ({ session, trust }) =>
      Effect.gen(function* () {
        const untrusted = yield* session
        yield* trust
        return [untrusted.shown, (yield* session).shown] as const
      }),
    )
    const sent = (shown: SessionView["shown"]) =>
      shown.flatMap((s) => (s.viewData === undefined ? [] : [[s.index, s.viewData] as const]))
    expect(sent(before)).toEqual([])
    const viewData = {
      _tag: "Read",
      data: { env: "staging", token: "<redacted>" },
      passed: true,
    } as const
    expect(sent(after)).toEqual([
      [1, viewData],
      [3, viewData],
    ])
    expect(JSON.stringify([before, after])).not.toContain("s3cr3t")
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
      expect(parsed.document.blocks.map((b) => [b.tag, b.class, b._tag])).toEqual([
        ["Iframe", "display", "Configured"],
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
      expect(Schema.encodeSync(iframePage.props)(decoded)).toEqual(props)
    }
    const form = { src: "./assets/a.html", title: "A", outputs: ["region"] }
    expect(
      Schema.encodeSync(iframeForm.props)(Schema.decodeUnknownSync(iframeForm.props)(form)),
    ).toEqual(form)
  })

  it("chooses its block by the shape of outputs as written, and nothing else", () => {
    for (const [outputs, chosen] of [
      [undefined, iframePage],
      [[], iframePage],
      ["region", iframePage],
      [{ 0: "region", length: 1 }, iframePage],
      [["region"], iframeForm],
      [[7], iframeForm],
    ] as const)
      expect([outputs, iframe.choose({ src: "https://x.example/", outputs })]).toEqual([
        outputs,
        chosen,
      ])
  })
})
