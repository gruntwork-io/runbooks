import { afterAll, describe, expect, it } from "bun:test"
import { Effect, Layer, Stream } from "effect"
import * as registry from "@runbooks/blocks"
import * as fakeScripts from "@runbooks/blocks/fakes"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import { ConfigError } from "@runbooks/core/document/configError"
import { INVISIBLE_CHARACTER, markedOneLine } from "@runbooks/core/document/invisible"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { EngineClient, SessionView } from "@runbooks/core/protocol"
import { memorySessionDatabase } from "@runbooks/core/test-utils/TestSessionDatabase"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import {
  makeTestBoilerplate,
  makeTestGitClient,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { testBash } from "@runbooks/core/test-utils/TestBash"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import {
  type OutputLine,
  ProcessSpawner,
  type ProcessSpawnerShape,
} from "@runbooks/core/services/ProcessSpawner"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { installDom } from "@runbooks/ui/test-dom"
import { blocksIn, type HostileDocument, hostileDocuments, INVISIBLE, RUNBOOK } from "./hostile.ts"
import {
  type Hostility,
  hostileProviders,
  PROVIDER_LABELS,
  TOOL_LABELS,
} from "./hostileProvider.ts"

// Every block of the registry, opened in the window with a runbook that
// hides characters in each text the block takes (hostile.ts), through the
// real engine and the real window. A text that reaches the page with a
// character a reader doesn't see as it is, in a text, an attribute or a
// field's value, fails the block that drew it, by the text's label.
//
// A sign-in block is opened again with a provider whose text hides them
// (hostileProvider.ts), signed in as the fake logins are, and the login used.

const uninstall = installDom()
afterAll(uninstall)
const { App } = await import("@runbooks/app-renderer/app")
const { makeWindowCommands } = await import("@runbooks/app-renderer/windowCommands")
const { act, cleanup, fireEvent, render } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { createElement } = await import("react")

const { documents, unusable } = await hostileDocuments(registry)
/** The blocks the guard opened, each by name, in the order it did. */
const opened: string[] = []
/** The blocks whose document the guard ran a task of, and saw its log. */
const ran: string[] = []
/** The blocks whose document the guard ran a task of, and saw an output the script wrote. */
const drewOutput: string[] = []
/** The blocks whose document the guard ran a task of, and saw the path a tool was found at. */
const drewToolPath: string[] = []
/** What each block says while a run of it goes on and when it ends with a warning, which of the texts below the guard saw drawn, by block. */
const drewRunWords = new Map<string, ReadonlyArray<string>>()

/** The fields a block's tabs hold that its first one doesn't, each a text its author gives, which of the texts below the guard saw drawn, by block. */
const drewTabbed = new Map<string, ReadonlyArray<string>>()

/** The fields behind a clone's "Clone from remote" tab, which the first tab, a local checkout, leaves out. */
const TABBED = [
  "GitClone.prefilledUrl",
  "GitClone.prefilledRef",
  "GitClone.prefilledRepoPath",
  "GitClone.prefilledLocalPath",
]

/** The texts a block's author gives for a run that goes on and for one that ends with a warning. */
const RUN_WORDS = [
  "Command.runningMessage",
  "Check.runningMessage",
  "Check.warnMessage",
  "Finish.runningMessage",
  "Finish.warnMessage",
]

/** The blocks whose document the guard ran a task of, and saw a unit, an address and a value of the plan it left. */
const drewPlan: string[] = []

/**
 * What a run of any script says: a line on each stream, with characters a
 * reader doesn't see. A script's output is the script's own text, whatever
 * it holds.
 */
const RUN_LABELS = ["run.stdout", "run.stderr"]
/**
 * The value a script that ends well writes to each output its block
 * declares, through `$RUNBOOK_OUTPUT`, as a real one does: the label, then
 * `INVISIBLE`, then a line break and a second line, as a value of several
 * lines is written (`NAME<<END`).
 */
const OUTPUT_LABEL = "run.output"
const OUTPUT_END = "RUN_OUTPUT_END"

/**
 * What the window draws on one line, where a line break in the text would
 * pass for a space: an output's value in its chip, which keeps today's one
 * line and marks a break instead.
 */
const ONE_LINE = [".block-output-value"]

/** The most characters a tooltip says: a name past them is cut, so a tooltip stays a line. */
const TOOLTIP_MAX = 200

/**
 * The end of the path each tool is found at, when a check looks for tools
 * on PATH: a label then `INVISIBLE`. A folder on PATH is a name a runbook's
 * author may give, such as a cloned folder.
 */
const PATH_LABEL = "tool.path"

/**
 * `real`, but for bash as a tool check runs it (`bash -c <one line> runbooks
 * <arguments>`, which reads no script file): its look for tools finds each
 * at a path that hides characters, and a tool's version command prints what
 * a script prints and ends as it does (`ending`).
 */
function checkingBash(
  real: ProcessSpawnerShape,
  prints: ReadonlyArray<OutputLine>,
  ending: { readonly exit: number | "never" },
): ProcessSpawnerShape {
  return {
    spawn: (command, args, options) => {
      if (args[0] !== "-c" || args[2] !== "runbooks") return real.spawn(command, args, options)
      // The version command's first argument is the tool's path; the look's are the tools' names.
      const probe = args[3]?.startsWith("/") === true
      const lines: ReadonlyArray<OutputLine> = probe
        ? prints
        : args.slice(3).map((name) => ({
            line: `${name}\t/guard/${name}/${PATH_LABEL}${INVISIBLE}`,
            source: "stdout",
          }))
      return Effect.succeed({
        output: Stream.fromIterable(lines),
        // While a run is held its look for the tools ends and their versions are never read.
        exitCode:
          ending.exit === "never"
            ? probe
              ? Effect.never
              : Effect.succeed(0)
            : Effect.succeed(probe ? ending.exit : 0),
        overMemoryLimit: Effect.succeed(false),
        kill: Effect.void,
      })
    },
  }
}

/** The labels of what a session says of its runbook on disk and of its saving. */
const WATCH = {
  unreadable: "watch.unreadable",
  invalid: "watch.invalid",
  unwatched: "watch.unwatched",
  notSaved: "watch.notSaved",
} as const
const WATCH_LABELS = Object.values(WATCH)

/**
 * The session's view as it is when the runbook on disk can't be taken
 * (`held`), the system refused a watch and the database refused a save,
 * each said in words that hide characters.
 */
const withWatchNotes =
  (held: "Unreadable" | "Invalid") =>
  (view: SessionView): SessionView => ({
    ...view,
    reloadHeld:
      held === "Unreadable"
        ? { _tag: "Unreadable", message: `${WATCH.unreadable}${INVISIBLE}` }
        : {
            _tag: "Invalid",
            errors: [
              new ConfigError({
                code: "badProp",
                message: `${WATCH.invalid}${INVISIBLE}`,
                location: {
                  file: RUNBOOK,
                  span: { start: { line: 3, column: 1 }, end: { line: 3, column: 2 } },
                },
              }),
            ],
            warnings: [],
          },
    unwatched: { message: `${WATCH.unwatched}${INVISIBLE}` },
    notSaved: { message: `${WATCH.notSaved}${INVISIBLE}` },
  })

/**
 * What a script that leaves a plan in `$RUNBOOK_PLAN_DIR` writes: a unit's
 * name, a resource's address and an attribute's value, each a label then a
 * right-to-left override, a zero-width space, a NUL and a line break, as
 * escapes. A plan is a script's text too, whatever it holds.
 */
const PLAN_LABELS = ["plan.unit", "plan.address", "plan.value"]
const PLAN_HIDDEN = "\u202E\u200B\u0000\n"
/** A unit's name runs on past what a tooltip says of it (`TOOLTIP_MAX`). */
const PLAN_UNIT = `${PLAN_LABELS[0]}${PLAN_HIDDEN}${"u".repeat(300)}`
const PLAN_JSON = JSON.stringify({
  format_version: "1.2",
  resource_changes: [
    {
      address: `${PLAN_LABELS[1]}${PLAN_HIDDEN}`,
      change: {
        actions: ["create"],
        before: null,
        after: { name: `${PLAN_LABELS[2]}${PLAN_HIDDEN}` },
      },
    },
  ],
})

/** Leaves the plan (`PLAN_JSON`) in `dir`, the folder a script's `$RUNBOOK_PLAN_DIR` names, as a script would. */
function leavePlan(files: ReturnType<typeof testFileSystem>, dir: string | undefined): void {
  if (dir === undefined) return
  const unit = `${dir}/${PLAN_UNIT}`
  Effect.runSync(
    files
      .mkdir(unit, { recursive: true })
      .pipe(Effect.andThen(files.writeFile(`${unit}/tfplan.json`, PLAN_JSON)), Effect.orDie),
  )
}

/**
 * The environment AwsAuth finds a login in: its fake provider's first login
 * (`blocks/aws-auth/fake.ts`), the access key and the secret key. The Azure
 * and Google fakes always find a login, in the Azure CLI's and Google's
 * Application Default Credentials.
 */
const LOGIN_ENVIRONMENT = {
  AWS_ACCESS_KEY_ID: "AKIAFAKE0001",
  AWS_SECRET_ACCESS_KEY: "fake-aws-secret-0001",
}

/** How long the page may take to settle, and how long it must hold still to have. */
const SETTLE_MILLIS = 8_000
const STILL_MILLIS = 400
/** The exit code a script ends with to warn, as a Check or a Finish takes it. */
const WARNING_EXIT = 2
/** The most pages the guard moves through in one runbook. */
const MAX_PAGES = 12

/**
 * Whether the box `element` has a note near it that says `text`, which
 * holds characters a reader doesn't see, by their marks: a box draws no
 * mark, so its field says what it holds in a `data-value-note` beside it.
 */
function notedNear(element: Element, text: string): boolean {
  const said = markedOneLine(text)
  for (let near = element.parentElement; near !== null; near = near.parentElement)
    for (const note of near.querySelectorAll("[data-value-note]"))
      if ((note.textContent ?? "").includes(said)) return true
  return false
}

/** Where `text` first holds a character a reader doesn't see, named by its kind, where it is and the label before it, in `found`. */
function scanText(
  found: Set<string>,
  labels: ReadonlyArray<string>,
  kind: string,
  where: string,
  text: string,
  element?: Element,
): void {
  const match = new RegExp(INVISIBLE_CHARACTER.source, "u").exec(text)
  if (match === null || (element !== undefined && notedNear(element, text))) return
  const before = text.slice(0, match.index)
  const label = labels.find((each) => before.endsWith(each))
  found.add(`${kind} in ${where}: ${label ?? JSON.stringify(before.slice(-30))}`)
}

/** Each place in `box` that holds a character a reader doesn't see: its kind, where, and the label before it. */
function rawIn(box: Element, labels: ReadonlyArray<string>): ReadonlyArray<string> {
  const found = new Set<string>()
  const scan = (kind: string, where: string, text: string, element?: Element) =>
    scanText(found, labels, kind, where, text, element)
  const walker = globalThis.document.createTreeWalker(box, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const parent = node.parentElement
    // A text box's own text is its value, which its note says.
    const own = parent instanceof HTMLTextAreaElement ? parent : undefined
    scan("text", `<${parent?.tagName.toLowerCase()}>`, node.textContent ?? "", own)
  }
  for (const element of box.querySelectorAll("*")) {
    const name = element.tagName.toLowerCase()
    // A value an input or a text area holds, which no mark can be drawn in, is noted beside it.
    const holdsValue = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
    for (const attribute of Array.from(element.attributes))
      scan(
        `attribute ${attribute.name}`,
        `<${name}>`,
        attribute.value,
        holdsValue && attribute.name === "value" ? element : undefined,
      )
    if (holdsValue) scan("value", `<${name}>`, element.value, element)
  }
  for (const element of box.querySelectorAll(ONE_LINE.join(",")))
    if (/[\r\n]/u.test(element.textContent ?? ""))
      found.add(`line break in <${element.tagName.toLowerCase()} class="${element.className}">`)
  for (const tip of box.querySelectorAll("[role='tooltip']"))
    if ((tip.textContent ?? "").length > TOOLTIP_MAX)
      found.add(`a tooltip of ${tip.textContent?.length} characters, over ${TOOLTIP_MAX}`)
  return [...found]
}

/** Everything `box` shows a reader of the labels: its text, attributes and values. */
function shownIn(box: Element): string {
  const parts = [box.textContent ?? ""]
  for (const element of box.querySelectorAll("*")) {
    for (const attribute of Array.from(element.attributes)) parts.push(attribute.value)
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)
      parts.push(element.value)
  }
  return parts.join("\n")
}

/** What the window draws of `document`, once it has opened, trusted and settled: the page's element. */
function drawn(
  document: HostileDocument,
  instructionMode: boolean,
  provider?: Hostility,
  /** How the session's view is altered before the window reads it: what the guard says it holds that the engine, with nothing wrong, wouldn't. */
  altered?: (view: SessionView) => SessionView,
): Promise<{ raw: ReadonlyArray<string>; shown: string }> {
  const files = testFileSystem({ ...document.files }, ["/rb", ...document.folders])
  // Each task runs twice, a failure and then an end that writes its outputs: `exit` is what the next spawn does.
  const ending: { exit: number | "never" } = { exit: 1 }
  const prints: ReadonlyArray<OutputLine> = [
    { line: `${RUN_LABELS[0]}${INVISIBLE}`, source: "stdout" },
    { line: `${RUN_LABELS[1]}${INVISIBLE}`, source: "stderr" },
  ]
  const scripts = testBash(files, (spawn) => {
    leavePlan(files, spawn.env["RUNBOOK_PLAN_DIR"])
    return {
      prints,
      outputs:
        ending.exit === 0
          ? document.outputs.flatMap((name) => [
              `${name}<<${OUTPUT_END}`,
              `${OUTPUT_LABEL}${INVISIBLE}`,
              "second line",
              OUTPUT_END,
            ])
          : [],
      exit: ending.exit,
    }
  })
  const served = serveEngine({
    registry,
    appVersion: "0.31.0",
    workingFolders: "/rb",
    stateFolders: "/state",
    processEnvironment: provider === "words" ? LOGIN_ENVIRONMENT : {},
  }).pipe(
    Layer.provideMerge(testSettingsStore({ agentAccess: false, instructionMode })),
    Layer.provideMerge(makeTestBoilerplate()),
    Layer.provideMerge(makeTestGitClient()),
    Layer.provideMerge(makeTestGitHubClient()),
    Layer.provideMerge(makeTestGitLabClient()),
    Layer.provideMerge(
      Layer.succeed(ProcessSpawner, checkingBash(scripts.spawner, prints, ending)),
    ),
    Layer.provide(
      provider !== undefined
        ? hostileProviders(fakeCredentialProviders(fakeScripts), provider)
        : fakeCredentialProviders(fakeScripts),
    ),
    Layer.provide(testSessionStore({ database: memorySessionDatabase() })),
    Layer.provide(Layer.succeed(FileSystem, files)),
  )
  return Effect.runPromise(
    Effect.gen(function* () {
      const engine: EngineClient = yield* makeInProcessClient("person")
      // The window reads a session's view alone, never its queue form, so the one call is all that is replaced.
      const client: EngineClient =
        altered === undefined
          ? engine
          : ({
              ...engine,
              GetSession: (payload: { readonly session: SessionView["session"] }) =>
                Effect.map(engine.GetSession(payload), altered),
            } as unknown as EngineClient)
      const session = yield* client.OpenSession({ path: RUNBOOK })
      if (session._tag !== "Opened") return { raw: [`not opened: ${session._tag}`], shown: "" }
      yield* client.TrustSession({
        session: session.session.session,
        hash: session.session.trust.hash,
      })
      // The window's own commands, as the app has them: the palette lists the runbook's pages and sections.
      const commands = makeWindowCommands(client)
      render(createElement(App, { engine: client, commands, version: "0.0.0" }))
      const user = userEvent.setup()
      const body = globalThis.document.body
      // Settled: the page has held the same text for a moment.
      const settle = Effect.gen(function* () {
        let seen = ""
        let still = 0
        for (let waited = 0; waited < SETTLE_MILLIS && still < STILL_MILLIS; waited += 50) {
          yield* Effect.sleep(50)
          const now = body.textContent ?? ""
          still = now === seen ? still + 50 : 0
          seen = now
        }
      })
      const raw = new Set<string>()
      const shown: string[] = []
      /** What the window draws now, a page and its portals, and its title, under `phase`. */
      const labels = [
        ...document.labels,
        ...RUN_LABELS,
        OUTPUT_LABEL,
        ...PLAN_LABELS,
        PATH_LABEL,
        ...(provider === "words" ? PROVIDER_LABELS : []),
        ...(provider === "missingTool" ? TOOL_LABELS : []),
        ...WATCH_LABELS,
      ]
      const scan = (phase: string) => {
        for (const place of rawIn(body, labels)) raw.add(`${phase}: ${place}`)
        const found = new Set<string>()
        scanText(found, labels, "text", "document.title", globalThis.document.title)
        for (const place of found) raw.add(`${phase}: ${place}`)
        shown.push(shownIn(body), globalThis.document.title)
      }
      /** Each enabled button of the page whose name (its label, or its text) matches `name`. */
      const buttons = (name: RegExp) =>
        [...body.querySelectorAll("button")].filter(
          (button) =>
            !button.disabled && name.test(button.getAttribute("aria-label") ?? button.textContent),
        )
      yield* settle
      scan("the page")
      if (provider === "words") {
        // A sign-in block that found a login asks to use it: the card it shows after draws the same identity again.
        for (const use of buttons(/^Use this login$/u)) {
          yield* Effect.promise(() => user.click(use))
          yield* settle
          scan("a login used")
        }
      }
      // Each tab draws its own fields: a sign-in method's, with a select of the machine's choices among them, or a clone's remote URL. The first is opened again after.
      const tabs = [...body.querySelectorAll<HTMLElement>("[role='tab']")]
      for (const tab of new Set(tabs.map((each) => each.textContent))) {
        const [first] = tabs.filter((each) => each.textContent === tab)
        if (first === undefined) continue
        yield* Effect.promise(() => user.click(first))
        yield* settle
        scan(`the tab ${tab}`)
      }
      const [opening] = tabs
      if (opening !== undefined) {
        yield* Effect.promise(() => user.click(opening))
        yield* settle
      }
      // A map whose entries have a schema opens a form for a new entry, which Add asks for.
      for (const add of buttons(/^Add$/u)) {
        yield* Effect.promise(() => user.click(add))
        yield* settle
        scan("a new entry's form")
      }
      // A run of each task, to its end: its log, its failure and, on a second run, what it says of the outputs it wrote.
      const { blocks } = yield* client.GetSession({ session: session.session.session })
      const tasks = blocks.filter(
        (block) => block.class === "task" && block.actions.includes("run"),
      )
      for (const exit of [1, 0, WARNING_EXIT]) {
        ending.exit = exit
        for (const task of tasks)
          yield* client
            .RunBlock({ session: session.session.session, block: task.block })
            .pipe(
              Effect.andThen(
                client.WaitForBlock({ session: session.session.session, block: task.block }),
              ),
              Effect.ignore,
            )
        yield* settle
        scan(
          exit === 0
            ? "after a run that ended well"
            : exit === WARNING_EXIT
              ? "after a run that warned"
              : "after a run",
        )
      }
      // A run that goes on, as it is while it does: what each block says while it runs. Then each is stopped.
      ending.exit = "never"
      for (const task of tasks)
        yield* client
          .RunBlock({ session: session.session.session, block: task.block })
          .pipe(Effect.ignore)
      yield* settle
      scan("while a run goes on")
      for (const task of tasks)
        yield* client
          .CancelBlock({ session: session.session.session, block: task.block })
          .pipe(
            Effect.andThen(
              client.WaitForBlock({ session: session.session.session, block: task.block }),
            ),
            Effect.ignore,
          )
      ending.exit = 1
      yield* settle
      // The plan the scripts left, opened as far as clicks go: its panel, each unit, and each resource's changes.
      for (const [step, panel, selector] of [
        ["its panel", /View Plan/u, "button[aria-expanded='false']"],
        ["each unit", /./u, "section[aria-label='Units'] button[aria-expanded='false']"],
        ["each resource", /./u, "[aria-label^='Resources in'] button"],
      ] as const) {
        const targets = [...body.querySelectorAll<HTMLButtonElement>(selector)].filter(
          (button) => !button.disabled && panel.test(button.textContent ?? ""),
        )
        for (const target of targets) {
          yield* Effect.promise(() => user.click(target))
          yield* settle
          scan(`the plan, ${step}`)
        }
      }
      // A bar segment says its count and its unit's name in a tooltip, at once on focus.
      for (const segment of body.querySelectorAll<HTMLElement>("[role='toolbar'] button")) {
        act(() => segment.focus())
        yield* settle
        scan("a bar segment's tooltip")
      }
      // What a click draws that the page doesn't: an Iframe's page, which the person asks for.
      for (const load of buttons(/^Load page$/u)) {
        yield* Effect.promise(() => user.click(load))
        yield* settle
        scan("a page loaded")
      }
      // Contents, a menu in a portal, and each page after the first, with the links and bar buttons that name the one before.
      for (const contents of buttons(/^Contents$/u)) {
        yield* Effect.promise(() => user.click(contents))
        yield* settle
        scan("the Contents menu")
        yield* Effect.promise(() => user.keyboard("{Escape}"))
      }
      for (let page = 2; page <= MAX_PAGES; page++) {
        const [next] = buttons(/^Next /u)
        if (next === undefined) break
        yield* Effect.promise(() => user.click(next))
        yield* settle
        scan(`page ${page}`)
      }
      // The command palette is a portal outside the page: each list of choices it has, searched for by its noun, shows them all.
      act(() => commands.setPalette(true))
      yield* settle
      const nouns = commands
        .commands({ ...commands.now(), ...commands.published.get() })
        .flatMap((command) => (command._tag === "Choices" ? [command.noun] : []))
      for (const noun of nouns) {
        const search = body.querySelector("[cmdk-input]")
        if (search !== null) fireEvent.change(search, { target: { value: noun } })
        yield* settle
        scan("the command palette")
      }
      const result = { raw: [...raw], shown: shown.join("\n") }
      cleanup()
      return result
    }).pipe(Effect.scoped, Effect.provide(served)),
  )
}

/** What the window draws of `document` in each mode: the page, and instruction mode, which says each block's condition and shows its script. */
async function drawnInBothModes(document: HostileDocument, provider?: Hostility) {
  const page = await drawn(document, false, provider)
  const instructions = await drawn(document, true, provider)
  return {
    raw: [
      ...page.raw.map((place) => `the page: ${place}`),
      ...instructions.raw.map((place) => `instruction mode: ${place}`),
    ],
    shown: `${page.shown}\n${instructions.shown}`,
  }
}

/** The runbook's own prose, each part with a label that names it. */
const PROSE_LABELS = [
  "prose.heading",
  "prose.paragraph",
  "prose.link",
  "prose.footnote",
  "prose.code",
  "prose.item",
  "prose.table",
  "prose.quote",
  "prose.summary",
]
const h = (label: string) => `${label}${INVISIBLE}`
const PROSE = `---
title: ${h("prose.title")}
---

# ${h("prose.heading")}

A paragraph ${h("prose.paragraph")}, a [link](https://example.com/${h("prose.link")} "${h("prose.link")}") and a note[^${h("prose.footnote")}].

[^${h("prose.footnote")}]: The note ${h("prose.footnote")}

\`code ${h("prose.code")}\`

- item ${h("prose.item")}

| a${h("prose.table")} | b |
|---|---|
| ${h("prose.table")} | c |

> quote ${h("prose.quote")}

<details><summary>summary ${h("prose.summary")}</summary>body</details>
`

const PROSE_DOCUMENT: HostileDocument = {
  block: registry.Command,
  fixture: "prose",
  files: { [RUNBOOK]: PROSE },
  plain: { [RUNBOOK]: PROSE },
  folders: [],
  labels: PROSE_LABELS,
  ownLabels: PROSE_LABELS.length,
  outputs: [],
}

describe("a runbook that hides characters in its own prose", () => {
  it("draws none of them as it is", async () => {
    const { raw, shown } = await drawnInBothModes(PROSE_DOCUMENT)
    expect(raw).toEqual([])
    expect(PROSE_LABELS.filter((label) => shown.includes(label))).toEqual(PROSE_LABELS)
  }, 60_000)
})

/** The names a runbook gives a map's entries and the fields of its entries' schema, each with a label. */
const MAP_LABELS = ["map.key", "map.entry", "map.field"]
const MAP = `# Maps

<Inputs id="names">

\`\`\`yaml
variables:
  - name: tags
    type: map
    default:
      "${h("map.key")}": "a"
  - name: accounts
    type: map
    x-schema:
      "${h("map.field")}": string
    default:
      "${h("map.entry")}":
        "${h("map.field")}": "b"
\`\`\`

</Inputs>
`

describe("a runbook that hides characters in the keys of a map", () => {
  it("draws none of them as they are", async () => {
    const { raw, shown } = await drawnInBothModes({
      ...PROSE_DOCUMENT,
      fixture: "map keys",
      files: { [RUNBOOK]: MAP },
      plain: { [RUNBOOK]: MAP },
      labels: MAP_LABELS,
      ownLabels: MAP_LABELS.length,
    })
    expect(raw).toEqual([])
    expect(MAP_LABELS.filter((label) => shown.includes(label))).toEqual(MAP_LABELS)
  }, 60_000)
})

describe("a session that says why it holds back a reload, isn't watching and isn't saved, in words that hide characters", () => {
  it.each(["Unreadable", "Invalid"] as const)(
    "draws none of them as they are, a reload held back as %s",
    async (held) => {
      const { raw, shown } = await drawn(PROSE_DOCUMENT, false, undefined, withWatchNotes(held))
      expect(raw).toEqual([])
      // The reload's own note, and the two that go with it.
      const own = held === "Unreadable" ? WATCH.unreadable : WATCH.invalid
      expect(WATCH_LABELS.filter((label) => shown.includes(label))).toEqual([
        own,
        WATCH.unwatched,
        WATCH.notSaved,
      ])
    },
    60_000,
  )
})

describe("a runbook that hides characters in every text a block takes", () => {
  it("has a document to open for each block in the registry, each fixture of which parses", () => {
    expect(unusable).toEqual([])
    expect(documents.map(({ block }) => block.name).sort()).toEqual(
      blocksIn(registry)
        .map(({ name }) => name)
        .sort(),
    )
    for (const { block, labels } of documents)
      expect({ block: block.name, hostile: labels.length > 0 }).toEqual({
        block: block.name,
        hostile: true,
      })
  })

  it.each(documents.map((document) => ({ ...document, name: document.block.name })))(
    "draws none of $name's texts with a character a reader doesn't see as it is",
    async (document) => {
      opened.push(document.block.name)
      const { raw, shown } = await drawnInBothModes(document)
      if (RUN_LABELS.every((label) => shown.includes(label))) ran.push(document.block.name)
      if (shown.includes(OUTPUT_LABEL)) drewOutput.push(document.block.name)
      if (shown.includes(PATH_LABEL)) drewToolPath.push(document.block.name)
      drewTabbed.set(
        document.block.name,
        TABBED.filter((label) => shown.includes(label)),
      )
      drewRunWords.set(
        document.block.name,
        RUN_WORDS.filter((label) => shown.includes(label)),
      )
      if (PLAN_LABELS.every((label) => shown.includes(label))) drewPlan.push(document.block.name)
      expect({ block: document.block.name, fixture: document.fixture, raw }).toEqual({
        block: document.block.name,
        fixture: document.fixture,
        raw: [],
      })
      // One that reaches a page is found by its label, or the guard looked at nothing.
      expect({
        block: document.block.name,
        drawn: document.labels.filter((label) => shown.includes(label)).length > 0,
      }).toEqual({ block: document.block.name, drawn: true })
    },
    60_000,
  )
})

/** The blocks whose fixture the guard opened with a provider whose text hides characters, and the labels of that text it saw drawn. */
const drewProviderText = new Map<string, ReadonlyArray<string>>()

// The providers here are the fake plugins' (blocks/fakes.ts): a provider served in process, such as GitAuth's, has none.
const signIns = documents.filter(
  ({ block }) => block.class === "credential" && Object.hasOwn(fakeScripts, block.provider),
)

describe("a sign-in block whose provider's text hides characters", () => {
  it("has a sign-in block to open", () => {
    expect(signIns.map(({ block }) => block.name)).toEqual(
      expect.arrayContaining(["AwsAuth", "AzureAuth", "GoogleAuth"]),
    )
  })

  it.each(signIns.map((document) => ({ ...document, name: document.block.name })))(
    "draws none of $name's provider's principal, targets, warnings, choices or rows with a character a reader doesn't see as it is",
    async (document) => {
      // The runbook as its author wrote it: a block whose props hold hidden characters may not be one that signs in.
      const { raw, shown } = await drawnInBothModes({ ...document, files: document.plain }, "words")
      drewProviderText.set(
        document.block.name,
        PROVIDER_LABELS.filter((label) => shown.includes(label)),
      )
      expect({ block: document.block.name, fixture: document.fixture, raw }).toEqual({
        block: document.block.name,
        fixture: document.fixture,
        raw: [],
      })
    },
    120_000,
  )

  it("drew the principal, a target and a warning of each sign-in block's login, or looked at nothing", () => {
    expect(Object.fromEntries(drewProviderText)).toEqual(
      Object.fromEntries(
        signIns.map(({ block }) => [
          block.name,
          expect.arrayContaining(["provider.principal", "provider.target", "provider.warning"]),
        ]),
      ),
    )
  })
})

describe("a sign-in block whose provider needs a tool that hides characters", () => {
  it.each(signIns.map((document) => ({ ...document, name: document.block.name })))(
    "draws none of $name's missing tool's name or address with a character a reader doesn't see as it is",
    async (document) => {
      const { raw, shown } = await drawnInBothModes(
        { ...document, files: document.plain },
        "missingTool",
      )
      expect({ block: document.block.name, fixture: document.fixture, raw }).toEqual({
        block: document.block.name,
        fixture: document.fixture,
        raw: [],
      })
      // The card names the tool and where to get it, or the guard looked at nothing.
      expect(TOOL_LABELS.filter((label) => shown.includes(label))).toEqual([...TOOL_LABELS])
    },
    120_000,
  )
})

describe("the guard", () => {
  it("ran the scripts of the blocks that run one, and drew their logs", () => {
    expect(ran).toEqual(expect.arrayContaining(["Command", "Check"]))
  })

  it("ran the scripts of the blocks that declare an output, and drew what they wrote to it", () => {
    expect(drewOutput).toEqual(expect.arrayContaining(["Command", "Check"]))
  })

  it("ran the check of the blocks that look for tools, and drew the path it found each at", () => {
    expect(drewToolPath).toEqual(expect.arrayContaining(["Prerequisites"]))
  })

  it("opened each tab of a block that has some, and drew the fields behind them", () => {
    // The sign-in blocks' tabs hold the fake providers' methods, which have none of the SSO or project fields.
    expect(drewTabbed.get("GitClone")).toEqual(TABBED)
    expect(drewTabbed.get("GitPullRequest")).toEqual(TABBED)
  })

  it("held a run of the blocks that say something while one goes on or ends with a warning, and drew what they say", () => {
    // A fixture draws the words of the other blocks in it too: a Finish's holds a Command.
    expect(drewRunWords.get("Command")).toEqual(expect.arrayContaining(["Command.runningMessage"]))
    expect(drewRunWords.get("Check")).toEqual(
      expect.arrayContaining(["Check.runningMessage", "Check.warnMessage"]),
    )
    expect(drewRunWords.get("Finish")).toEqual(
      expect.arrayContaining(["Finish.runningMessage", "Finish.warnMessage"]),
    )
  })

  it("ran the scripts of the blocks that run one, and drew the plan they left, to a resource's changes", () => {
    expect(drewPlan).toEqual(expect.arrayContaining(["Command", "Check"]))
  })

  it("opened each block in the registry, by name, and only those", () => {
    expect([...opened].sort()).toEqual(
      blocksIn(registry)
        .map(({ name }) => name)
        .sort(),
    )
  })
})
