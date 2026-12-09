import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Schema } from "effect"
import { renderToStaticMarkup } from "react-dom/server"
import {
  BlockView,
  DocumentBlock,
  INVISIBLE_CHARACTER,
  MAX_MARKS,
  ScriptFile,
  ShownView,
} from "@runbooks/core/protocol"
import type { Following } from "./following.ts"
import { makeLiveStore } from "./live.ts"
import { makeReloadingStore } from "./reload.ts"
import { NO_NEXT_FILES } from "./nextFiles.ts"
import { NO_SCRIPT_FILES, type ScriptFilesShown, type ScriptFilesStore } from "./scriptFiles.ts"
import { NO_SESSION_FOLDER } from "./sessionFolder.ts"
import { makeSettingsStore } from "./settings.ts"
import { installDom } from "./testDom.ts"
import { copyFired } from "./test-utils/copy.ts"
import { makeTrustingStore } from "./trust.ts"
import { makeNotKeptStore } from "./hidden.ts"

// A task's next run in its frame, above its Run, as the engine sends it
// (`ShownView.nextRun`), in a jsdom page (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { FollowingContext } = await import("./following.ts")
const { Markdown } = await import("./markdown.tsx")
const { ScriptText } = await import("./scriptText.tsx")
const {
  act: inReact,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
afterEach(cleanup)

const RUNBOOK = "/work/demo/runbook.mdx"
const SESSION = "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed"
const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }
const DOCUMENT = `sha256:${"a".repeat(64)}`
const VERSION = "0123456789abcdef0123456789abcdef"

const placed = (fields: Record<string, unknown>): DocumentBlock =>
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

const view = (
  block: string,
  status: Record<string, unknown>,
  fields: Record<string, unknown> = {},
) =>
  Schema.decodeUnknownSync(BlockView)({
    block,
    tag: "Example",
    class: "task",
    status,
    actions: [],
    outputs: {},
    ...fields,
  })

/** An inline script of `lines` lines, as the engine lists it. */
const inline = (lines: number, invisible: unknown[] = [], cut?: number) => ({
  source: { _tag: "Prop", prop: "command" },
  language: "bash",
  lines,
  invisible,
  ...(cut === undefined ? {} : { invisibleCut: cut }),
})

/** What the block at `index` shows: its next run, of `scripts` and `env`. */
const shownAt = (index: number, nextRun: Record<string, unknown>) =>
  Schema.decodeUnknownSync(ShownView)({
    index,
    nextRun: { version: VERSION, document: DOCUMENT, env: [], ...nextRun },
  })

const reference = (source: Record<string, unknown>, state: Record<string, unknown>) => ({
  _tag: "Reference",
  source,
  state,
})
const input = (...path: string[]) => ({ _tag: "Input", path })
const output = (block: string, key: string) => ({ _tag: "Output", block, key })

/** The window following a session with `views` and what each place shows. */
const following = (
  views: ReadonlyArray<BlockView>,
  shown: ReadonlyArray<ShownView>,
  rest: Partial<Omit<Following, "live">> = {},
): Following & { readonly live: ReturnType<typeof makeLiveStore> } => {
  const live = makeLiveStore()
  live.set({
    blocks: new Map(views.map((one) => [one.block, one])),
    shown: new Map(shown.map((one) => [one.index, one])),
  })
  return {
    live,
    settings: makeSettingsStore(undefined),
    trusting: makeTrustingStore(),
    reloading: makeReloadingStore(),
    scriptFiles: NO_SCRIPT_FILES,
    nextFiles: NO_NEXT_FILES,
    sessionFolder: NO_SESSION_FOLDER,
    act: () => Effect.succeed(undefined),
    enter: () => Effect.succeed({ said: undefined, sequence: undefined }),
    enterOutput: () => Effect.succeed(undefined),
    markDone: () => Effect.succeed(undefined),
    resolve: () => Effect.succeed(undefined),
    trust: () => Effect.void,
    forgetTrust: () => Effect.void,
    reload: () => Effect.void,
    hide: () => Effect.void,
    notKept: makeNotKeptStore(),
    keepWidth: () => Effect.void,
    pickPath: () => Effect.succeed({ _tag: "Cancelled" }),
    previewMarkdown: () =>
      Effect.succeed({ _tag: "Failed", said: "Couldn't preview: No engine answers previews." }),
    lookup: () => Effect.succeed({ _tag: "Failed", said: "No engine answers lookups." }),
    ...rest,
  }
}

/** The page with `blocks` in it, in order, the window following `with`. */
const pageOf = (blocks: ReadonlyArray<DocumentBlock>) => (
  <Markdown
    document={{
      tree: {
        type: "root",
        children: blocks.map((_, index) => ({ type: "block", index, children: [] })),
      },
      blocks: blocks.map((block, index) => ({ ...block, index })),
    }}
    runbook={RUNBOOK}
    session={SESSION}
  />
)

const drawn = (with_: Following, ...blocks: DocumentBlock[]) =>
  render(<FollowingContext value={with_}>{pageOf(blocks)}</FollowingContext>)

/** The frame of the block `id`. */
const frameOf = (id: string): HTMLElement => {
  const frame = document.getElementById(`runbook-block-${id}`)
  if (frame === null) throw new Error(`The page drew no frame for ${id}.`)
  return frame
}

/** Each variable the frame of `id` draws, by name, as the person reads it. */
const variablesIn = (id: string) => {
  const list = frameOf(id).querySelector(".next-run-vars")
  return Array.from(list?.querySelectorAll("dt") ?? [], (name) => [
    name.textContent,
    name.nextElementSibling?.textContent,
  ])
}

const READY = { _tag: "Idle" }
const GREET = placed({ id: "greet", props: { command: 'echo "Hello, $NAME"' } })

describe("a task's next run, in its frame", () => {
  it("draws each variable of its env by name, the author's text as written and each value it reads as a run would get it, above Run", () => {
    drawn(
      following(
        [view("greet", READY, { actions: ["run"] })],
        [
          shownAt(0, {
            scripts: [inline(1)],
            env: [
              {
                name: "NAME",
                parts: [
                  { _tag: "Text", text: "Dr. " },
                  reference(input("Name"), { _tag: "Shown", value: "Ada" }),
                ],
              },
              {
                name: "REGION",
                parts: [
                  reference(output("setup", "region"), { _tag: "Shown", value: "us-east-1" }),
                ],
              },
              { name: "NOTE", parts: [reference(input("Note"), { _tag: "Shown", value: "" })] },
              { name: "BLANK", parts: [] },
              {
                name: "ZONE",
                parts: [reference(input("Config", "zone"), { _tag: "Shown", value: "b" })],
              },
            ],
          }),
        ],
      ),
      GREET,
    )
    expect(screen.getByRole("region", { name: "Environment variables" })).toBeDefined()
    expect(variablesIn("greet")).toEqual([
      ["NAME", "Dr. Ada"],
      ["REGION", "us-east-1"],
      ["NOTE", "(empty)"],
      ["BLANK", "(empty)"],
      ["ZONE", "b"],
    ])
    // Each value it reads is a chip, named by what it reads.
    const chips = Array.from(frameOf("greet").querySelectorAll(".next-run-ref"), (chip) => [
      chip.getAttribute("data-state"),
      chip.getAttribute("title"),
    ])
    expect(chips).toEqual([
      ["Shown", "Name"],
      ["Shown", "Note"],
      // A field inside an object: its path, as the template names it.
      ["Shown", "Config.zone"],
    ])
    // An output's is the form's chip, which takes a value in its place: a field's is typed in its form.
    const region = screen.getByRole("button", { name: "setup.region: us-east-1" })
    expect([region.getAttribute("data-state"), region.getAttribute("title")]).toEqual([
      "linked",
      "setup.region: The output of setup. Click to enter a value.",
    ])
    // Above Run: the person reads it before the button.
    const run = screen.getByRole("button", { name: "Run" })
    const env = screen.getByRole("region", { name: "Environment variables" })
    expect(env.compareDocumentPosition(run) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("says a sensitive value is hidden, by its name only", () => {
    drawn(
      following(
        [view("greet", READY)],
        [
          shownAt(0, {
            scripts: [inline(1)],
            env: [
              {
                name: "AUTH",
                parts: [
                  { _tag: "Text", text: "Bearer " },
                  reference(input("Token"), { _tag: "Hidden" }),
                ],
              },
              { name: "KEY", parts: [reference(output("login", "secret"), { _tag: "Hidden" })] },
            ],
          }),
        ],
      ),
      GREET,
    )
    expect(variablesIn("greet")).toEqual([
      ["AUTH", "Bearer Token hidden: it is sensitive"],
      ["KEY", "login.secret hidden: it is sensitive"],
    ])
  })

  it("says what a value with none yet waits for: the block an output is of, or the form the status says holds an empty field, each a link to its frame", () => {
    drawn(
      following(
        [
          view("deploy", {
            _tag: "Blocked",
            by: [
              { _tag: "WaitingFor", block: "build", capability: "run" },
              { _tag: "EmptyInput", block: "config", input: "Region" },
            ],
          }),
        ],
        [
          shownAt(0, {
            scripts: [inline(1)],
            env: [
              { name: "IMAGE", parts: [reference(output("build", "image"), { _tag: "Waiting" })] },
              { name: "REGION", parts: [reference(input("Region"), { _tag: "Waiting" })] },
              { name: "ZONE", parts: [reference(input("Zone"), { _tag: "Waiting" })] },
            ],
          }),
        ],
      ),
      placed({ id: "deploy", props: { command: "deploy" } }),
      placed({ id: "build" }),
      placed({ id: "config", class: "form" }),
    )
    expect(variablesIn("deploy")).toEqual([
      ["IMAGE", "build.image waits for build"],
      ["REGION", "Region waits for a value in config"],
      // A field the status names no form for: no link.
      ["ZONE", "Zone waits for a value"],
    ])
    const env = linksIn(frameOf("deploy").querySelector(".next-run-vars"))
    expect(env.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["build", "#runbook-block-build"],
      ["config", "#runbook-block-config"],
    ])
  })

  it("says a value with nothing there is missing, one too much to show is not shown, and a variable too large for a process, which no run gets", () => {
    drawn(
      following(
        [view("greet", READY)],
        [
          shownAt(0, {
            scripts: [inline(1)],
            env: [
              { name: "GONE", parts: [reference(output("setup", "nope"), { _tag: "Missing" })] },
              { name: "LATER", parts: [reference(input("Notes"), { _tag: "Skipped" })] },
              // Over a process's 128 KiB is over the 64K characters shown: both, always.
              {
                name: "HUGE",
                parts: [{ _tag: "Text", text: "=" }, reference(input("Blob"), { _tag: "Skipped" })],
                tooLarge: 140_000,
              },
            ],
          }),
        ],
      ),
      GREET,
    )
    expect(variablesIn("greet")).toEqual([
      ["GONE", "setup.nope missing: a run fails"],
      ["LATER", "Notes not shown: too much to show before a run, but a run gets it"],
      [
        "HUGE",
        "=Blob not shown: too much to show before a runToo large: HUGE and its value come to 140,000 bytes, more than a process takes for one variable, so a run fails before it starts.",
      ],
    ])
  })

  it("says a value a person entered in place of an output was typed, not given by its block, its value hidden while sensitive", () => {
    const entered = (value: Record<string, unknown>) => ({ _tag: "Entered", value })
    drawn(
      following(
        [view("greet", READY)],
        [
          shownAt(0, {
            scripts: [inline(1)],
            env: [
              {
                name: "ID",
                parts: [
                  { _tag: "Text", text: "acct-" },
                  reference(output("fetch", "id"), entered({ _tag: "Shown", value: "123" })),
                ],
              },
              {
                name: "TOKEN",
                parts: [reference(output("fetch", "token"), entered({ _tag: "Hidden" }))],
              },
              {
                name: "NOTES",
                parts: [reference(output("fetch", "notes"), entered({ _tag: "Skipped" }))],
              },
            ],
          }),
        ],
      ),
      GREET,
      placed({ id: "fetch" }),
    )
    expect(variablesIn("greet")).toEqual([
      ["ID", "acct- typed in place of the output of fetch"],
      ["TOKEN", " hidden: it may be sensitive; typed in place of the output of fetch"],
      [
        "NOTES",
        " not shown: too much to show before a run, but a run gets it; typed in place of the output of fetch",
      ],
    ])
    // Each stays the box it was typed in, as a form's chip does: a sensitive one's a password box, empty.
    const boxes = Array.from(
      frameOf("greet").querySelectorAll("input"),
      (box): ReadonlyArray<string | null> => [
        box.getAttribute("aria-label"),
        box.getAttribute("type"),
        box.value,
        box.getAttribute("placeholder"),
        box.getAttribute("data-state"),
      ],
    )
    expect(boxes).toEqual([
      ["Value for fetch.id", "text", "123", "fetch.id", "entered"],
      ["Value for fetch.token", "password", "", "<redacted>", "entered"],
      ["Value for fetch.notes", "text", "", "fetch.notes", "entered"],
    ])
    expect(
      screen
        .getAllByRole("button", { name: /^Reset / })
        .map((reset) => reset.getAttribute("title")),
    ).toEqual([
      "Use the output of fetch again",
      "Use the output of fetch again",
      "Use the output of fetch again",
    ])
  })

  it("takes a value typed in place of an output, on Enter or on leaving the box, and drops it on Escape; Reset reads the output again", async () => {
    const asked: Array<readonly [string, string, string | null]> = []
    const user = userEvent.setup()
    const shownWith = (state: Record<string, unknown>) =>
      shownAt(0, {
        scripts: [inline(1)],
        env: [{ name: "TITLE", parts: [reference(output("fetch", "title"), state)] }],
      })
    const with_ = following(
      [
        view("greet", {
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: "fetch", capability: "run" }],
        }),
      ],
      [shownWith({ _tag: "Waiting" })],
      {
        enterOutput: (block, read, value) =>
          Effect.sync(() => {
            asked.push([block, `${read.block}.${read.key}`, value])
            return undefined
          }),
      },
    )
    drawn(with_, GREET, placed({ id: "fetch" }))
    // A waiting chip opens the box, as today's did: the words after it link to the block. The box
    // is a password box, as the output it waits for may be a secret.
    await user.click(screen.getByRole("button", { name: "fetch.title: Waiting for fetch to run." }))
    const box = screen.getByLabelText("Value for fetch.title")
    expect(document.activeElement).toBe(box)
    expect(box.getAttribute("type")).toBe("password")
    await user.type(box, "Typed by hand{Enter}")
    expect(asked).toEqual([["greet", "fetch.title", "Typed by hand"]])
    // Escape drops what was typed.
    await user.click(screen.getByRole("button", { name: "fetch.title: Waiting for fetch to run." }))
    await user.type(screen.getByLabelText("Value for fetch.title"), "no{Escape}")
    expect(asked).toHaveLength(1)
    // The engine took it, and fetch has run since: the chip stays the box, and Reset reads the output again.
    inReact(() =>
      with_.live.set({
        ...with_.live.get(),
        blocks: new Map([["greet", view("greet", READY)]]),
        shown: new Map([
          [0, shownWith({ _tag: "Entered", value: { _tag: "Shown", value: "Typed by hand" } })],
        ]),
      }),
    )
    const entered = screen.getByRole("textbox", { name: "Value for fetch.title" })
    expect((entered as HTMLInputElement).value).toBe("Typed by hand")
    // Leaving the box with a change keeps it.
    await user.clear(entered)
    await user.type(entered, "Changed")
    await user.tab()
    expect(asked.at(-1)).toEqual(["greet", "fetch.title", "Changed"])
    await user.click(screen.getByRole("button", { name: "Reset fetch.title" }))
    expect(asked.at(-1)).toEqual(["greet", "fetch.title", null])
  })

  it("takes no value while the block runs, and says why the engine didn't take one", async () => {
    const user = userEvent.setup()
    const env = [
      { name: "TITLE", parts: [reference(output("fetch", "title"), { _tag: "Waiting" })] },
    ]
    const running = drawn(
      following([view("greet", { _tag: "Running" })], [shownAt(0, { scripts: [inline(1)], env })]),
      GREET,
      placed({ id: "fetch" }),
    )
    expect(within(frameOf("greet")).queryByRole("button", { name: /^fetch\.title/ })).toBeNull()
    running.unmount()
    drawn(
      following([view("greet", READY)], [shownAt(0, { scripts: [inline(1)], env })], {
        enterOutput: () =>
          Effect.succeed("It wasn't entered: the block's env no longer reads fetch.title."),
      }),
      GREET,
      placed({ id: "fetch" }),
    )
    await user.click(screen.getByRole("button", { name: "fetch.title: Waiting for fetch to run." }))
    await user.type(screen.getByLabelText("Value for fetch.title"), "x{Enter}")
    expect(within(frameOf("greet")).getByRole("status").textContent).toBe(
      "It wasn't entered: the block's env no longer reads fetch.title.",
    )
  })

  it("types in place of a sensitive output in a password box that starts empty", async () => {
    const user = userEvent.setup()
    drawn(
      following(
        [view("greet", READY)],
        [
          shownAt(0, {
            scripts: [inline(1)],
            env: [
              { name: "TOKEN", parts: [reference(output("fetch", "token"), { _tag: "Hidden" })] },
            ],
          }),
        ],
      ),
      GREET,
      placed({ id: "fetch" }),
    )
    await user.click(
      screen.getByRole("button", { name: "fetch.token: The output of fetch. It is sensitive." }),
    )
    const box = screen.getByLabelText("Value for fetch.token")
    expect([
      box.getAttribute("type"),
      (box as HTMLInputElement).value,
      box.getAttribute("placeholder"),
    ]).toEqual(["password", "", "<redacted>"])
  })

  it("notes each character a reader doesn't see under a box that holds one, as a form's field does, but a password box", async () => {
    const user = userEvent.setup()
    // U+202E reverses the text after it; U+200B draws as nothing.
    const [reverse, zeroWidth] = [String.fromCodePoint(0x202e), String.fromCodePoint(0x200b)]
    const notes = () =>
      Array.from(frameOf("greet").querySelectorAll("[data-value-note]"), (note) => note.textContent)
    drawn(
      following(
        [view("greet", READY)],
        [
          shownAt(0, {
            scripts: [inline(1)],
            env: [
              {
                name: "ENTERED",
                parts: [
                  reference(output("fetch", "id"), {
                    _tag: "Entered",
                    value: { _tag: "Shown", value: `acct${reverse}-1` },
                  }),
                ],
              },
              {
                name: "GIVEN",
                parts: [
                  reference(output("fetch", "name"), { _tag: "Shown", value: `a${zeroWidth}b` }),
                ],
              },
              {
                name: "SECRET",
                parts: [reference(output("fetch", "token"), { _tag: "Hidden" })],
              },
            ],
          }),
        ],
      ),
      GREET,
      placed({ id: "fetch" }),
    )
    // The entered value's box, which draws no mark.
    expect(notes()).toEqual(["This value holds characters no one can see: acct[U+202E]-1"])
    // A chip shows its value with the mark; its box, once clicked, is noted.
    await user.click(screen.getByRole("button", { name: "fetch.name: a[U+200B]b" }))
    expect(notes()).toEqual([
      "This value holds characters no one can see: acct[U+202E]-1",
      "This value holds characters no one can see: a[U+200B]b",
    ])
    await user.keyboard("{Escape}")
    // A password box's value is the person's secret: nothing says it again.
    await user.click(
      screen.getByRole("button", { name: "fetch.token: The output of fetch. It is sensitive." }),
    )
    await user.keyboard(`x${reverse}y`)
    expect(notes()).toEqual(["This value holds characters no one can see: acct[U+202E]-1"])
  })

  it("keeps a value too long to enter in its box, and says why there, naming the cap, without sending it", async () => {
    const asked: Array<string | null> = []
    const user = userEvent.setup()
    drawn(
      following(
        [view("greet", READY)],
        [
          shownAt(0, {
            scripts: [inline(1)],
            env: [
              {
                name: "TITLE",
                parts: [reference(output("fetch", "title"), { _tag: "Shown", value: "t" })],
              },
            ],
          }),
        ],
        {
          enterOutput: (_block, _read, value) =>
            Effect.sync(() => {
              asked.push(value)
              return undefined
            }),
        },
      ),
      GREET,
      placed({ id: "fetch" }),
    )
    // Under the cap as text, over it as JSON, where each quote is two characters.
    const quotes = '"'.repeat(600_000)
    await user.click(screen.getByRole("button", { name: "fetch.title: t" }))
    const box = screen.getByLabelText("Value for fetch.title")
    await user.clear(box)
    await user.paste(quotes)
    await user.keyboard("{Enter}")
    expect(asked).toEqual([])
    expect((box as HTMLInputElement).value).toBe(quotes)
    expect(box.getAttribute("aria-invalid")).toBe("true")
    const sent = JSON.stringify([{ block: "fetch", key: "title", value: quotes }]).length
    expect(within(frameOf("greet")).getByRole("alert").textContent).toBe(
      `Too long to enter: it comes to ${sent.toLocaleString("en-US")} characters as JSON, more than the 1,048,576 Runbooks takes at once. A quote or a backslash counts as two.`,
    )
    // Escape drops it, and why.
    await user.click(box)
    await user.keyboard("{Escape}")
    expect(screen.queryByLabelText("Value for fetch.title")).toBeNull()
    expect(within(frameOf("greet")).queryByRole("alert")).toBeNull()
  })

  it("draws an inline script as the runbook has it, a {{ }} as text, with only its code, as today's, and no env list for a block with none", () => {
    drawn(
      following([view("greet", READY)], [shownAt(0, { scripts: [inline(2)] })]),
      placed({ id: "greet", props: { command: 'echo "{{ .inputs.Name }}"\nexit 0' } }),
    )
    const script = screen.getByLabelText("Script")
    expect(script.textContent).toBe('echo "{{ .inputs.Name }}"\nexit 0')
    expect(script.querySelector("code")?.className).toBe("language-bash")
    // No "Language: bash  Lines: 2" over it: the box says it all.
    expect(frameOf("greet").querySelector(".next-run-facts")).toBeNull()
    expect(screen.queryByRole("region", { name: "Environment variables" })).toBeNull()
  })

  it("draws the script from the props as written, not the props the engine filled for the block's view", () => {
    const shown = Schema.decodeUnknownSync(ShownView)({
      index: 0,
      props: { successMessage: "Greeted Ada" },
      nextRun: { version: VERSION, document: DOCUMENT, scripts: [inline(1)], env: [] },
    })
    drawn(
      following([view("greet", READY)], [shown]),
      placed({
        id: "greet",
        props: { command: "echo hi", successMessage: "Greeted {{ .inputs.Name }}" },
      }),
    )
    expect(screen.getByLabelText("Script").textContent).toBe("echo hi")
  })

  it("draws a file script's language, lines and path above Run, as today's metadata line, and its source view, closed, at the block's foot", () => {
    drawn(
      following(
        [view("consume", READY, { actions: ["run"] })],
        [
          shownAt(0, {
            scripts: [
              {
                source: { _tag: "File", path: "scripts/consume.sh" },
                language: "bash",
                lines: 6,
                invisible: [],
              },
            ],
          }),
        ],
      ),
      placed({ id: "consume", scriptFiles: ["scripts/consume.sh", "scripts/lib.sh"] }),
    )
    const sources = Array.from(frameOf("consume").querySelectorAll(".source-view"), (one) =>
      one.getAttribute("aria-label"),
    )
    // Each file it names at its foot, the one its next run runs too.
    expect(sources).toEqual(["Source of scripts/consume.sh", "Source of scripts/lib.sh"])
    const source = screen.getByRole("region", { name: "Source of scripts/consume.sh" })
    const run = screen.getByRole("button", { name: "Run" })
    expect(run.compareDocumentPosition(source) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(source.closest(".block-foot")).not.toBeNull()
    expect(source.querySelector(".source-view-head")?.textContent).toBe(
      "View Source CodePath: scripts/consume.sh",
    )
    expect(frameOf("consume").querySelector(".next-run-script")?.textContent).toBe(
      "Language:bashLines:6Path:scripts/consume.sh",
    )
    expect(
      screen.getAllByRole("button", { name: "View Source Code" })[0]?.getAttribute("aria-expanded"),
    ).toBe("false")
  })

  it("draws no next run in instruction mode, whose instruction shows the script", () => {
    const with_ = following([view("greet", READY)], [shownAt(0, { scripts: [inline(1)] })])
    const live = makeLiveStore()
    live.set({ ...with_.live.get(), instructionMode: true })
    drawn({ ...with_, live }, GREET)
    expect(screen.queryByLabelText("Script")).toBeNull()
    expect(frameOf("greet").querySelector(".next-run")).toBeNull()
  })
})

/** The links in `element`. */
const linksIn = (element: Element | null): ReadonlyArray<Element> =>
  Array.from(element?.querySelectorAll("a") ?? [])

describe("the invisible characters in a next run's script", () => {
  // U+202E reorders what follows it; U+200B draws as nothing; U+E0100 takes two UTF-16 units.
  const TEXT = `echo "safe"\nrm -rf /tmp/x # \u202Eevil\u200B\ncat a\u{E0100}b`
  const LISTED = [
    { line: 2, column: 17, codePoint: 0x202e },
    { line: 2, column: 22, codePoint: 0x200b },
    { line: 3, column: 6, codePoint: 0xe0100 },
  ]
  const COUNT = new Intl.NumberFormat("en-US")
  /** What the engine lists of `fillers` U+200B on line 1: the first 100. */
  const listedIn = (fillers: number) =>
    Array.from({ length: Math.min(fillers, 100) }, (_, at) => ({
      line: 1,
      column: at + 1,
      codePoint: 0x200b,
    }))
  /** Each invisible character drawn raw in `element`, its text or its markup: none, when it marks each. */
  const rawIn = (element: Element) =>
    Array.from(element.outerHTML.matchAll(new RegExp(INVISIBLE_CHARACTER.source, "gu")), (found) =>
      found[0].codePointAt(0),
    )

  it("marks each one where it is, by its code point, and never draws the character", () => {
    drawn(
      following([view("greet", READY)], [shownAt(0, { scripts: [inline(3, LISTED)] })]),
      placed({ id: "greet", props: { command: TEXT } }),
    )
    const script = screen.getByLabelText("Script")
    expect(script.textContent).toBe('echo "safe"\nrm -rf /tmp/x # U+202EevilU+200B\ncat aU+E0100b')
    expect(
      Array.from(script.querySelectorAll("mark"), (mark) => mark.getAttribute("title")),
    ).toEqual([
      "An invisible character, U+202E, at line 2, column 17",
      "An invisible character, U+200B, at line 2, column 22",
      "An invisible character, U+E0100, at line 3, column 6",
    ])
    expect(rawIn(frameOf("greet"))).toEqual([])
    expect(frameOf("greet").querySelector(".next-run-invisible-note")?.textContent).toBe(
      "The script holds 3 invisible characters, which draw as nothing or change how the text around them reads. Each is marked below by its code point, such as U+202E.",
    )
  })

  it("copies the script's own characters from its box, a ZWJ or a BOM it holds too, as a script in a box does anywhere", () => {
    const text = "echo a\u200Db\uFEFFc"
    drawn(
      following(
        [view("greet", READY)],
        [
          shownAt(0, {
            scripts: [
              inline(1, [
                { line: 1, column: 7, codePoint: 0x200d },
                { line: 1, column: 9, codePoint: 0xfeff },
              ]),
            ],
          }),
        ],
      ),
      placed({ id: "greet", props: { command: text } }),
    )
    const box = screen.getByLabelText("Script")
    globalThis.document.getSelection()?.selectAllChildren(box)
    expect(copyFired((init) => fireEvent.copy(box, init))).toEqual({ text, leftToBrowser: false })
  })

  // The window marked only the engine's 100, and drew the
  // rest raw, so 100 fillers before a U+202E let it reverse the line.
  it.each([100, 10_000])(
    "marks one past the engine's list too: a U+202E after %p fillers, which the engine counts only",
    (fillers) => {
      const text = `${"\u200B".repeat(fillers)}\nrm -rf \u202E/ # safe`
      drawn(
        following(
          [view("greet", READY)],
          [shownAt(0, { scripts: [inline(2, listedIn(fillers), fillers + 1 - 100)] })],
        ),
        placed({ id: "greet", props: { command: text } }),
      )
      const script = screen.getByLabelText("Script")
      expect(rawIn(frameOf("greet"))).toEqual([])
      expect(script.textContent).toBe(`U+200B ×${COUNT.format(fillers)}\nrm -rf U+202E/ # safe`)
      expect(
        Array.from(script.querySelectorAll("mark"), (mark) => mark.getAttribute("title")),
      ).toEqual([
        `${COUNT.format(fillers)} invisible characters, each U+200B, from line 1, column 1`,
        "An invisible character, U+202E, at line 2, column 8",
      ])
      expect(frameOf("greet").querySelector(".next-run-invisible-note")?.textContent).toBe(
        `The script holds ${COUNT.format(fillers + 1)} invisible characters, which draw as nothing or change how the text around them reads. Each is marked below by its code point, such as U+200B.`,
      )
    },
  )

  /** `text` as `ScriptText` draws it, part by part: a text as it is, a mark by its words and its title. */
  const partsOf = (text: string) => {
    const box = globalThis.document.createElement("div")
    box.innerHTML = renderToStaticMarkup(<ScriptText text={text} />)
    return Array.from(box.childNodes, (part) =>
      part instanceof globalThis.Element && part.tagName === "MARK"
        ? [part.textContent, part.getAttribute("title")]
        : part.textContent,
    )
  }

  it("marks each one in what its env draws that holds an author's text: a text, a value it reads and the name of what it reads", () => {
    drawn(
      following(
        [view("greet", READY)],
        [
          shownAt(0, {
            scripts: [inline(1)],
            env: [
              {
                name: "NAME",
                parts: [
                  { _tag: "Text", text: "x\u200By " },
                  reference(input("Na\u202Eme"), { _tag: "Shown", value: "v\u2066al" }),
                ],
              },
              {
                name: "KEY",
                parts: [
                  reference(input("T\u202Eoken"), { _tag: "Hidden" }),
                  reference(output("setup", "r\u202Eegion"), { _tag: "Missing" }),
                ],
              },
            ],
          }),
        ],
      ),
      GREET,
    )
    const env = frameOf("greet")
    expect(rawIn(env)).toEqual([])
    // Each is a mark that names its code point: a text, a value, and what a value that isn't shown reads.
    expect(Array.from(env.querySelectorAll("mark"), (mark) => mark.textContent)).toEqual([
      "U+200B",
      "U+2066",
      "U+202E",
      "U+202E",
    ])
    // A chip's title, where no mark can be drawn, says it by its code points.
    expect(
      Array.from(env.querySelectorAll(".next-run-ref, button[data-state]"), (chip) =>
        chip.getAttribute("title"),
      ),
    ).toEqual([
      "Na[U+202E]me",
      "T[U+202E]oken",
      "setup.r[U+202E]egion: setup gave no such output. Click to enter a value.",
    ])
  })

  it("marks a run of one character once, with how many, and each character of a mixed run", () => {
    expect(partsOf("a\u200B\u200Bb\u202E\u202Cc")).toEqual([
      "a",
      ["U+200B ×2", "2 invisible characters, each U+200B, from line 1, column 2"],
      "b",
      ["U+202E", "An invisible character, U+202E, at line 1, column 5"],
      ["U+202C", "An invisible character, U+202C, at line 1, column 6"],
      "c",
    ])
  })

  it("names a code point below U+1000 with four digits, as Unicode does", () => {
    expect(partsOf("co\u00ADst \u0008")).toEqual([
      "co",
      ["U+00AD", "An invisible character, U+00AD, at line 1, column 3"],
      "st ",
      ["U+0008", "An invisible character, U+0008, at line 1, column 7"],
    ])
  })

  it("stops past its marks, saying so, so a script of thousands apart draws no more and none raw", () => {
    const text = `${"x\u200B".repeat(MAX_MARKS + 5)}\u202E end`
    render(
      <pre aria-label="Script">
        <ScriptText text={text} />
      </pre>,
    )
    const script = screen.getByLabelText("Script")
    expect(script.querySelectorAll("mark")).toHaveLength(MAX_MARKS)
    expect(rawIn(script)).toEqual([])
    expect(script.textContent).toBe(
      `${"xU+200B".repeat(MAX_MARKS)}x[The rest isn't drawn: 6 more invisible characters, past the first 1,000 marks. The text itself is whole.]`,
    )
  })

  it("says how many characters the cut leaves out, one as one", () => {
    render(
      <pre aria-label="Script">
        <ScriptText text={`${"x\u200B".repeat(MAX_MARKS)}\u202E`} />
      </pre>,
    )
    expect(screen.getByLabelText("Script").textContent).toEndWith(
      "[The rest isn't drawn: 1 more invisible character, past the first 1,000 marks. The text itself is whole.]",
    )
  })

  it("says in the note how many are not drawn when a script holds more marks than the window draws, and keeps 'each' for one that doesn't", () => {
    const text = `${"x\u200B".repeat(MAX_MARKS + 5)}\u202E end`
    const listed = Array.from({ length: 100 }, (_, at) => ({
      line: 1,
      column: 2 * at + 2,
      codePoint: 0x200b,
    }))
    drawn(
      following(
        [view("greet", READY)],
        [shownAt(0, { scripts: [inline(1, listed, MAX_MARKS + 6 - 100)] })],
      ),
      placed({ id: "greet", props: { command: text } }),
    )
    expect(frameOf("greet").querySelector(".next-run-invisible-note")?.textContent).toBe(
      "The script holds 1,006 invisible characters, which draw as nothing or change how the text around them reads. The first 1,000 marks are drawn below by code point, such as U+200B. 6 more invisible characters aren't drawn.",
    )
    cleanup()
    // A script of as many characters in few runs is marked whole.
    drawn(
      following(
        [view("greet", READY)],
        [shownAt(0, { scripts: [inline(1, listed, MAX_MARKS + 6 - 100)] })],
      ),
      placed({ id: "greet", props: { command: "\u200B".repeat(MAX_MARKS + 6) } }),
    )
    expect(frameOf("greet").querySelector(".next-run-invisible-note")?.textContent).toContain(
      "Each is marked below by its code point, such as U+200B.",
    )
  })

  it("draws a text with none as it is, and no note", () => {
    drawn(following([view("greet", READY)], [shownAt(0, { scripts: [inline(1)] })]), GREET)
    expect(screen.getByLabelText("Script").querySelectorAll("mark")).toHaveLength(0)
    expect(frameOf("greet").querySelector(".next-run-invisible-note")).toBeNull()
    expect(renderToStaticMarkup(<ScriptText text={"plain\ntext"} />)).toBe("plain\ntext")
  })

  it("marks them in a file's source once the person opens it, and says where they are before", async () => {
    const user = userEvent.setup()
    const read = Schema.decodeUnknownSync(ScriptFile)({
      path: "scripts/x.sh",
      language: "bash",
      text: "echo \u202Ehi\n",
    })
    // One answer, as a store gives React the same object until it changes.
    const answer: ScriptFilesShown = { _tag: "Read", files: [read] }
    const files: ScriptFilesStore = {
      get: () => answer,
      subscribe: () => () => {},
      open: () => () => {},
    }
    drawn(
      following(
        [view("x", READY)],
        [
          shownAt(0, {
            scripts: [
              {
                source: { _tag: "File", path: "scripts/x.sh" },
                language: "bash",
                lines: 2,
                invisible: [{ line: 1, column: 6, codePoint: 0x202e }],
              },
            ],
          }),
        ],
        { scriptFiles: files },
      ),
      placed({ id: "x", scriptFiles: ["scripts/x.sh"] }),
    )
    expect(frameOf("x").querySelector(".next-run-invisible-note")?.textContent).toBe(
      "The script holds 1 invisible character, which draws as nothing or changes how the text around it reads. It is marked in its source by its code point, U+202E.",
    )
    await user.click(screen.getByRole("button", { name: "View Source Code" }))
    const code = screen.getByLabelText("Source code")
    expect(code.textContent).toBe("echo U+202Ehi\n")
    // The head says the language and the lines; the open view doesn't again.
    expect(frameOf("x").querySelectorAll(".source-view-facts")).toHaveLength(1)
  })
})

describe("a Run of the next run its frame drew", () => {
  const OTHER = "fedcba9876543210fedcba9876543210"
  const named = (value: string, version = VERSION) =>
    Schema.decodeUnknownSync(ShownView)({
      index: 0,
      nextRun: {
        version,
        document: DOCUMENT,
        scripts: [inline(1)],
        env: [{ name: "NAME", parts: [reference(input("Name"), { _tag: "Shown", value })] }],
      },
    })
  /**
   * The version the frame of `id` holds for the e2e tests (`data-next-run`,
   * which fixtures.ts's `renewing` waits on): the one its Run sends.
   */
  const signalled = (id: string) =>
    frameOf(id).querySelector(".next-run")?.getAttribute("data-next-run")

  it("sends the version of the next run each frame draws with a run only, and none for a block that draws none or a form's Submit", async () => {
    const user = userEvent.setup()
    const asked: unknown[] = []
    drawn(
      following(
        [
          view(
            "greet",
            { _tag: "Done", outcome: "success" },
            {
              actions: ["run", "reset"],
              labels: { run: "Run", running: "Running", reset: "Reset" },
            },
          ),
          view("later", READY, { actions: ["run"] }),
          view("plain", READY, { actions: ["run"] }),
          view("who", READY, { class: "form", actions: ["run"] }),
        ],
        [
          shownAt(0, { scripts: [inline(1)] }),
          Schema.decodeUnknownSync(ShownView)({
            index: 1,
            nextRun: { version: OTHER, document: DOCUMENT, scripts: [inline(1)], env: [] },
          }),
        ],
        {
          act: (block, request) =>
            Effect.sync(() => {
              asked.push([block, request])
              return undefined
            }),
        },
      ),
      GREET,
      placed({ id: "later", props: { command: "echo later" } }),
      placed({ id: "plain" }),
      placed({ id: "who", class: "form" }),
    )
    expect([signalled("greet"), signalled("later")]).toEqual([VERSION, OTHER])
    await user.click(within(frameOf("greet")).getByRole("button", { name: "Run" }))
    await user.click(within(frameOf("greet")).getByRole("button", { name: "Reset" }))
    await user.click(within(frameOf("later")).getByRole("button", { name: "Run" }))
    await user.click(within(frameOf("plain")).getByRole("button", { name: "Run" }))
    await user.click(within(frameOf("who")).getByRole("button", { name: "Submit" }))
    expect(asked).toEqual([
      ["greet", { _tag: "RunBlock", nextRunVersion: VERSION }],
      ["greet", { _tag: "ResetBlock" }],
      ["later", { _tag: "RunBlock", nextRunVersion: OTHER }],
      ["plain", { _tag: "RunBlock" }],
      ["who", { _tag: "RunBlock" }],
    ])
  })

  it("sends the version of the next run the frame drew with each answer to its block's question that runs", async () => {
    const user = userEvent.setup()
    for (const [name, choice] of [
      ["Delete & Run", "delete"],
      ["Use existing", "use"],
    ] as const) {
      const asked: unknown[] = []
      drawn(
        following(
          [
            view(
              "greet",
              { _tag: "Done", outcome: "success" },
              {
                actions: ["run", "cancel", "reset"],
                question: {
                  subject: "/work/s/infra",
                  subjectLabel: "session/infra",
                  heading: "The folder is already there",
                  message: "Delete it and run, or use it as it is.",
                  choices: [
                    { key: "delete", label: "Delete & Run", personOnly: true, destructive: true },
                    { key: "use", label: "Use existing", does: "It uses the folder as it is." },
                  ],
                  origin: "person",
                },
              },
            ),
          ],
          [shownAt(0, { scripts: [inline(1)] })],
          {
            act: (block, request) =>
              Effect.sync(() => {
                asked.push([block, request])
                return undefined
              }),
          },
        ),
        GREET,
      )
      await user.click(within(frameOf("greet")).getByRole("button", { name }))
      cleanup()
      expect(asked).toEqual([
        [
          "greet",
          {
            _tag: "RunBlock",
            answer: { choice, subject: "/work/s/infra" },
            nextRunVersion: VERSION,
          },
        ],
      ])
    }
  })

  it("says a run the engine refused for a changed next run, draws the new one, and a Run then sends its version", async () => {
    const user = userEvent.setup()
    const asked: unknown[] = []
    const refused =
      "It didn't run: what it runs was drawn again before your click reached it. Read it, then run it again."
    const with_ = following([view("greet", READY, { actions: ["run"] })], [named("Ada")], {
      act: (_, request) =>
        Effect.sync(() => {
          asked.push(request)
          return asked.length === 1 ? refused : undefined
        }),
    })
    drawn(with_, GREET)
    await user.click(screen.getByRole("button", { name: "Run" }))
    // A status, so a screen reader reads it as it shows.
    expect(within(frameOf("greet")).getByRole("status").textContent).toBe(refused)
    // The engine renewed it as it refused: the window gets the new next run.
    inReact(() =>
      with_.live.set({ ...with_.live.get(), shown: new Map([[0, named("Bob", OTHER)]]) }),
    )
    expect(variablesIn("greet")).toEqual([["NAME", "Bob"]])
    expect(signalled("greet")).toBe(OTHER)
    expect(frameOf("greet").querySelector(".block-said")?.textContent).toBe(refused)
    await user.click(screen.getByRole("button", { name: "Run" }))
    expect(asked).toEqual([
      { _tag: "RunBlock", nextRunVersion: VERSION },
      { _tag: "RunBlock", nextRunVersion: OTHER },
    ])
    expect(frameOf("greet").querySelector(".block-said")).toBeNull()
  })
})
