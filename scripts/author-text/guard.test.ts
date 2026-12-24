import { afterAll, describe, expect, it } from "bun:test"
import { DateTime, Effect, Layer, Schema, Stream } from "effect"
import * as registry from "@runbooks/blocks"
import { suggestsOf } from "@runbooks/blocks-core/registry"
import * as fakeScripts from "@runbooks/blocks/fakes"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import { ConfigError } from "@runbooks/core/document/configError"
import { INVISIBLE_CHARACTER, markedOneLine } from "@runbooks/core/document/invisible"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { EngineClient, LaunchNotice, SessionView } from "@runbooks/core/protocol"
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
import { startPageClock } from "./pageClock.ts"

const { documents, unusable } = await hostileDocuments(registry)

const uninstall = installDom()
const clock = startPageClock()
afterAll(() => {
  clock.stop()
  return uninstall()
})

// Wide enough for the contents beside the runbook, until a page is made too narrow for them.
let width = 1280
const resized = new Set<() => void>()
Reflect.set(window, "matchMedia", (query: string) => {
  const [, sign, pixels] = /\(width (>=|<) (\d+)px\)/u.exec(query) ?? []
  return {
    get matches() {
      if (sign === undefined) return false
      return sign === "<" ? width < Number(pixels) : width >= Number(pixels)
    },
    addEventListener: (_: string, listener: () => void) => resized.add(listener),
    removeEventListener: (_: string, listener: () => void) => resized.delete(listener),
  }
})
const { App } = await import("@runbooks/app-renderer/app")
const { makeWindowCommands } = await import("@runbooks/app-renderer/windowCommands")
const { act, cleanup, fireEvent, render } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { createElement } = await import("react")

const opened: string[] = []
const ran: string[] = []
const drewOutput: string[] = []
const drewToolPath: string[] = []
const drewRunWords = new Map<string, ReadonlyArray<string>>()

const drewTabbed = new Map<string, ReadonlyArray<string>>()

const TABBED = [
  "GitClone.prefilledUrl",
  "GitClone.prefilledRef",
  "GitClone.prefilledRepoPath",
  "GitClone.prefilledLocalPath",
]

const RUN_WORDS = [
  "Command.runningMessage",
  "Check.runningMessage",
  "Check.warnMessage",
  "Finish.runningMessage",
  "Finish.warnMessage",
]

const drewPlan: string[] = []

const drewContents = { beside: 0, over: 0 }

const RUN_LABELS = ["run.stdout", "run.stderr"]
const OUTPUT_LABEL = "run.output"
const OUTPUT_END = "RUN_OUTPUT_END"

const ONE_LINE = [".block-output-value"]

const TOOLTIP_MAX = 200

const PATH_LABEL = "tool.path"

function checkingBash(
  real: ProcessSpawnerShape,
  prints: ReadonlyArray<OutputLine>,
  ending: { readonly exit: number | "never" },
): ProcessSpawnerShape {
  return {
    spawn: (command, args, options) => {
      if (args[0] !== "-c" || args[2] !== "runbooks") return real.spawn(command, args, options)
      const probe = args[3]?.startsWith("/") === true
      const lines: ReadonlyArray<OutputLine> = probe
        ? prints
        : args.slice(3).map((name) => ({
            line: `${name}\t/guard/${name}/${PATH_LABEL}${INVISIBLE}`,
            source: "stdout",
          }))
      return Effect.succeed({
        output: Stream.fromIterable(lines),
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

const WATCH = {
  unreadable: "watch.unreadable",
  invalid: "watch.invalid",
  unwatched: "watch.unwatched",
  notSaved: "watch.notSaved",
} as const
const WATCH_LABELS = Object.values(WATCH)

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

const PLAN_LABELS = ["plan.unit", "plan.address", "plan.value"]
const PLAN_HIDDEN = "\u202E\u200B\u0000\n"
const PLAN_UNIT = `${PLAN_LABELS[0]}${PLAN_HIDDEN}${"u".repeat(TOOLTIP_MAX + 100)}`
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

function leavePlan(files: ReturnType<typeof testFileSystem>, dir: string | undefined): void {
  if (dir === undefined) return
  const unit = `${dir}/${PLAN_UNIT}`
  Effect.runSync(
    files
      .mkdir(unit, { recursive: true })
      .pipe(Effect.andThen(files.writeFile(`${unit}/tfplan.json`, PLAN_JSON)), Effect.orDie),
  )
}

const LOGIN_ENVIRONMENT = {
  AWS_ACCESS_KEY_ID: "AKIAFAKE0001",
  AWS_SECRET_ACCESS_KEY: "fake-aws-secret-0001",
}

const SETTLE_MILLIS = 8_000
// Page time: more than the window waits before it shows a late text.
const STILL_MILLIS = 4_000
const WARNING_EXIT = 2
const MAX_PAGES = 12
const MAX_TARGETS = 5

function notedNear(element: Element, text: string): boolean {
  const said = markedOneLine(text)
  for (let near = element.parentElement; near !== null; near = near.parentElement)
    for (const note of near.querySelectorAll("[data-value-note]"))
      if ((note.textContent ?? "").includes(said)) return true
  return false
}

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

function rawIn(box: Element, labels: ReadonlyArray<string>): ReadonlyArray<string> {
  const found = new Set<string>()
  const scan = (kind: string, where: string, text: string, element?: Element) =>
    scanText(found, labels, kind, where, text, element)
  const walker = globalThis.document.createTreeWalker(box, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const parent = node.parentElement
    const own = parent instanceof HTMLTextAreaElement ? parent : undefined
    scan("text", `<${parent?.tagName.toLowerCase()}>`, node.textContent ?? "", own)
  }
  for (const element of box.querySelectorAll("*")) {
    const name = element.tagName.toLowerCase()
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

function shownIn(box: Element): string {
  const parts = [box.textContent ?? ""]
  for (const element of box.querySelectorAll("*")) {
    for (const attribute of Array.from(element.attributes)) parts.push(attribute.value)
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)
      parts.push(element.value)
  }
  return parts.join("\n")
}

const targetsChosen = Effect.fnUntraced(function* (
  client: EngineClient,
  session: SessionView["session"],
) {
  const { blocks } = yield* client.GetSession({ session })
  for (const { block } of blocks)
    for (let chosen = 0; chosen < MAX_TARGETS; chosen++) {
      const view = yield* client.GetBlock({ session, block })
      if (view.class !== "credential" || view.credential?._tag !== "ChoosingTarget") break
      const { level, options } = view.credential
      const [first] = options
      if (first === undefined) break
      const action = { _tag: "ChooseTarget", level: level.name, id: first.id } as const
      yield* client.ActOnCredential({ session, block, action })
    }
})

const inPageTime = <A, E>(page: Effect.Effect<A, E>) => clock.during(() => Effect.runPromise(page))

function drawn(
  document: HostileDocument,
  instructionMode: boolean,
  provider?: Hostility,
  altered?: (view: SessionView) => SessionView,
  ranBefore?: SessionView["blocks"][number]["block"],
  notice?: LaunchNotice,
): Promise<{
  raw: ReadonlyArray<string>
  shown: string
  suggested: ReadonlyArray<ReadonlyArray<string>>
}> {
  const files = testFileSystem({ ...document.files }, ["/rb", ...document.folders])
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
  return inPageTime(
    Effect.gen(function* () {
      const engine: EngineClient = yield* makeInProcessClient("person")
      const client = {
        ...engine,
        ...(altered === undefined
          ? {}
          : {
              GetSession: (payload: { readonly session: SessionView["session"] }) =>
                Effect.map(engine.GetSession(payload), altered),
            }),
        ...(notice === undefined ? {} : { GetLaunchNotice: () => Effect.succeed(notice) }),
      } as unknown as EngineClient
      const session = yield* client.OpenSession({ path: RUNBOOK })
      if (session._tag !== "Opened")
        return { raw: [`not opened: ${session._tag}`], shown: "", suggested: [] }
      yield* client.TrustSession({
        session: session.session.session,
        hash: session.session.trust.hash,
      })
      if (ranBefore !== undefined) {
        const run = { session: session.session.session, block: ranBefore }
        ending.exit = 0
        yield* client.RunBlock(run)
        yield* client.WaitForBlock(run)
        ending.exit = 1
      }
      const commands = makeWindowCommands(client)
      render(createElement(App, { engine: client, commands, version: "0.0.0" }))
      const user = userEvent.setup()
      const body = globalThis.document.body
      const raw = new Set<string>()
      const shown: string[] = []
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
      const read = (phase: string) => {
        const found = new Set(rawIn(body, labels))
        scanText(found, labels, "text", "document.title", globalThis.document.title)
        for (const place of found) raw.add(`${phase}: ${place}`)
      }
      const valuesHeld = () =>
        Array.from(
          body.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea"),
          (box) => box.value,
        ).join()
      const settle = Effect.gen(function* () {
        let seen = ""
        let still = 0
        let changed = false
        const changes = new MutationObserver(() => void (changed = true))
        changes.observe(globalThis.document, {
          subtree: true,
          childList: true,
          attributes: true,
          characterData: true,
        })
        // What the click drew, and each change after it, can be gone before the page holds still.
        read("as it settles")
        let values = valuesHeld()
        for (let waited = 0; waited < SETTLE_MILLIS && still < STILL_MILLIS; waited += 50) {
          yield* Effect.sleep(50)
          // A box's value can change with no mutation to see.
          const held = valuesHeld()
          if (changed || held !== values) read("as it settles")
          changed = false
          values = held
          const now = body.textContent ?? ""
          still = now === seen ? still + 50 : 0
          seen = now
        }
        changes.disconnect()
      })
      const scan = (phase: string) => {
        read(phase)
        shown.push(shownIn(body), globalThis.document.title)
      }
      const buttons = (name: RegExp) =>
        [...body.querySelectorAll("button")].filter(
          (button) =>
            !button.disabled && name.test(button.getAttribute("aria-label") ?? button.textContent),
        )
      yield* settle
      scan("the page")
      if (notice !== undefined) {
        cleanup()
        return { raw: [...raw], shown: shown.join("\n"), suggested: [] }
      }
      if (provider === "words") {
        for (const use of buttons(/^Use this login$/u)) {
          yield* Effect.promise(() => user.click(use))
          yield* settle
          scan("a login used")
        }
      }
      const suggested: string[][] = []
      const boxes = [
        ...body.querySelectorAll<HTMLElement>(".form-field[data-testid] [role='combobox']"),
      ]
      if (boxes.length > 0) {
        yield* targetsChosen(client, session.session.session)
        yield* settle
      }
      for (const box of boxes) {
        yield* Effect.promise(() => user.click(box))
        yield* settle
        scan("a field's suggestions")
        suggested.push(
          Array.from(body.querySelectorAll("[role='option']"), (row) => row.textContent ?? ""),
        )
        yield* Effect.promise(() => user.keyboard("{Escape}"))
      }
      const tabs = [...body.querySelectorAll<HTMLElement>("[role='tab']")]
      for (const tab of new Set(tabs.map((each) => each.textContent))) {
        const [first] = tabs.filter((each) => each.textContent === tab)
        if (first === undefined) continue
        yield* Effect.promise(() => user.click(first))
        yield* settle
        scan(`the tab ${tab}`)
        const lists = "[role='tabpanel'] [role='combobox']"
        for (const list of body.querySelectorAll<HTMLElement>(lists)) {
          yield* Effect.promise(() => user.click(list))
          yield* settle
          scan(`a list on the tab ${tab}`)
          const last = [...body.querySelectorAll("[role='option']")].at(-1)
          yield* Effect.promise(() =>
            last === undefined ? user.keyboard("{Escape}") : user.click(last),
          )
          yield* settle
          scan(`a row picked on the tab ${tab}`)
        }
      }
      const [opening] = tabs
      if (opening !== undefined) {
        yield* Effect.promise(() => user.click(opening))
        yield* settle
      }
      for (const add of buttons(/^Add$/u)) {
        yield* Effect.promise(() => user.click(add))
        yield* settle
        scan("a new entry's form")
      }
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
      for (const segment of body.querySelectorAll<HTMLElement>("[role='toolbar'] button")) {
        act(() => segment.focus())
        yield* settle
        scan("a bar segment's tooltip")
      }
      for (const load of buttons(/^Load page$/u)) {
        yield* Effect.promise(() => user.click(load))
        yield* settle
        scan("a page loaded")
      }
      if (body.querySelector(".contents-panel [data-key]") !== null) drewContents.beside++
      const resize = (next: number) =>
        act(() => {
          width = next
          for (const changed of resized) changed()
        })
      resize(1100)
      yield* settle
      for (const contents of buttons(/^Contents$/u)) {
        yield* Effect.promise(() => user.click(contents))
        yield* settle
        if (body.querySelector(".contents-panel[data-over] [data-key]") === null)
          throw new Error("Contents opened no list")
        drewContents.over++
        scan("the contents over the page")
        yield* Effect.promise(() => user.keyboard("{Escape}"))
      }
      resize(1280)
      yield* settle
      for (let page = 2; page <= MAX_PAGES; page++) {
        const [next] = buttons(/^Next /u)
        if (next === undefined) break
        yield* Effect.promise(() => user.click(next))
        yield* settle
        scan(`page ${page}`)
      }
      act(() => commands.setPalette(true))
      yield* settle
      const type = function* (value: string) {
        const search = body.querySelector("[cmdk-input]")
        if (search !== null) fireEvent.change(search, { target: { value } })
        yield* settle
        scan("the command palette")
      }
      const { allRows, navigation } = commands.published.get()
      // What brings the runbook's rows up: a chapter's noun, and a letter most titles hold.
      for (const typed of [navigation?.pages?.noun ?? "chapter", "e"]) yield* type(typed)
      yield* type("")
      const lists = commands
        .commands({ ...commands.now(), ...commands.published.get() })
        .flatMap((command) => (command._tag === "Choices" ? [command.label] : []))
      if (allRows?.().some((row) => row.kind !== "chapter") === true)
        lists.push("Jump to Section or Step…")
      for (const label of lists) {
        const row = [...body.querySelectorAll<HTMLElement>("[cmdk-item]")].find((each) =>
          each.textContent?.startsWith(label),
        )
        if (row === undefined) throw new Error(`The palette doesn't list ${label}`)
        yield* Effect.promise(() => user.click(row))
        yield* settle
        scan("a list of the command palette")
        yield* Effect.promise(() => user.keyboard("{Backspace}"))
        yield* settle
      }
      const result = { raw: [...raw], shown: shown.join("\n"), suggested }
      cleanup()
      return result
    }).pipe(Effect.scoped, Effect.provide(served)),
  )
}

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

describe("the notice that a runbook's file is gone, with a path that hides characters", () => {
  it("draws none of them as they are", async () => {
    const { raw, shown } = await drawn(PROSE_DOCUMENT, false, undefined, (view) => ({
      ...view,
      runbookOnDisk: { _tag: "Gone", path: `/rb/${h("file.path")}.mdx` },
    }))
    expect(raw).toEqual([])
    expect(shown).toContain("file.path[U+")
  }, 60_000)
})

const RESUMED = `# Resumed

<Command id="one" command="true" />

<Command id="two" title="${h("next.title")}" command="true" />
`

describe("the notice of a resumed session, above the page, with a next step that hides characters", () => {
  it("names the step with each of them shown", async () => {
    const { raw, shown } = await drawn(
      {
        ...PROSE_DOCUMENT,
        fixture: "next step",
        files: { [RUNBOOK]: RESUMED },
        plain: { [RUNBOOK]: RESUMED },
        labels: ["next.title"],
        ownLabels: 1,
      },
      false,
      undefined,
      (view) => ({ ...view, resumed: { lastUsed: DateTime.nowUnsafe(), problems: [] } }),
      "one" as SessionView["blocks"][number]["block"],
    )
    expect(raw).toEqual([])
    expect(shown).toContain(`Next: ${markedOneLine(h("next.title"))}.`)
  }, 60_000)
})

const LAUNCH_LABELS = ["launch.name", "launch.from", "launch.message", "launch.file"]
const LAUNCH_ERROR = new ConfigError({
  code: "badProp",
  message: h("launch.message"),
  location: {
    file: `/rb/${h("launch.file")}`,
    span: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
  },
})
const notOpened = (
  reason: Extract<LaunchNotice, { readonly _tag: "NotOpened" }>["reason"],
): LaunchNotice => ({
  _tag: "NotOpened",
  name: h("launch.name"),
  from: `/rb/${h("launch.from")}`,
  runbook: RUNBOOK,
  reason,
  retry: "offered",
})

describe("the dialog for a runbook that can't be opened, with a path and errors that hide characters", () => {
  it.each<[string, LaunchNotice, ReadonlyArray<string>]>([
    ["errors", notOpened({ _tag: "Invalid", errors: [LAUNCH_ERROR], count: 1 }), LAUNCH_LABELS],
    [
      "a reason of its own words",
      notOpened({ _tag: "Unreadable", message: h("launch.message") }),
      ["launch.name", "launch.from", "launch.message"],
    ],
    [
      "the first of several opened",
      { _tag: "OpenedFirst", files: 2, runbook: `/rb/${h("launch.from")}` },
      ["launch.from"],
    ],
  ])(
    "draws none of them as they are: %s",
    async (_, notice, labels) => {
      const { raw, shown } = await drawn(
        { ...PROSE_DOCUMENT, labels: LAUNCH_LABELS, ownLabels: LAUNCH_LABELS.length },
        false,
        undefined,
        undefined,
        undefined,
        notice,
      )
      expect(raw).toEqual([])
      for (const label of labels) expect(shown).toContain(markedOneLine(h(label)))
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

const drewProviderText = new Map<string, ReadonlyArray<string>>()

const signIns = documents.filter(
  ({ block }) => block.class === "credential" && Object.hasOwn(fakeScripts, block.provider),
)

const suggesting = signIns.flatMap(({ block }) => {
  const suggests =
    block.class === "credential"
      ? suggestsOf(block, Schema.decodeUnknownSync(block.props)({ title: "Sign in" }))
      : undefined
  return suggests === undefined ? [] : [{ block, name: block.name, lists: suggests.lists }]
})

const drewListed = new Set<string>()

describe("a form that suggests from a sign-in block whose provider's text hides characters", () => {
  it.each(suggesting)(
    "draws none of what $name lists with a character a reader doesn't see as it is",
    async ({ block, name, lists }) => {
      if (block.class !== "credential") throw new Error(`${name} signs in to nothing.`)
      const variables = Object.keys(lists).map((list) => ({
        name: list,
        "x-suggest": { from: `${block.provider}/${list}` },
      }))
      const runbook = `<${name} id="login" title="Sign in" />

<Inputs id="form" suggestFrom={["login"]}>

\`\`\`yaml
${JSON.stringify({ variables })}
\`\`\`

</Inputs>
`
      const { raw, suggested } = await drawn(
        { ...PROSE_DOCUMENT, fixture: "suggestions", files: { [RUNBOOK]: runbook }, labels: [] },
        false,
        "words",
      )
      expect({ name, raw }).toEqual({ name, raw: [] })
      const rows = suggested.flat()
      const drew = PROVIDER_LABELS.filter((label) => rows.some((row) => row.includes(label)))
      // A field's list shows `provider.target` too, which the sign-in pages have to draw.
      if (drew.includes("provider.listed")) drewListed.add("provider.listed")
      expect({ name, drew }).toEqual({ name, drew: ["provider.target", "provider.listed"] })
      expect({ name, opened: suggested.length }).toEqual({ name, opened: variables.length })
    },
    120_000,
  )

  it("opened a list of each sign-in block that suggests", () => {
    expect(suggesting.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["AwsAuth", "AzureAuth", "GoogleAuth"]),
    )
  })
})

describe("a sign-in block whose provider's text hides characters", () => {
  it("has a sign-in block to open", () => {
    expect(signIns.map(({ block }) => block.name)).toEqual(
      expect.arrayContaining(["AwsAuth", "AzureAuth", "GoogleAuth"]),
    )
  })

  it.each(signIns.map((document) => ({ ...document, name: document.block.name })))(
    "draws none of $name's provider's principal, targets, warnings, choices or rows with a character a reader doesn't see as it is",
    async (document) => {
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

  it("drew each kind of the provider's text for one sign-in block or another, or looked at nothing", () => {
    const kinds = new Set([...drewListed, ...[...drewProviderText.values()].flat()])
    expect(PROVIDER_LABELS.filter((label) => !kinds.has(label))).toEqual([])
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
    expect(drewTabbed.get("GitClone")).toEqual(TABBED)
    expect(drewTabbed.get("GitPullRequest")).toEqual(TABBED)
  })

  it("held a run of the blocks that say something while one goes on or ends with a warning, and drew what they say", () => {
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

  it("read the contents in each form", () => {
    expect(Object.values(drewContents)).not.toContain(0)
  })

  it("opened each block in the registry, by name, and only those", () => {
    expect([...opened].sort()).toEqual(
      blocksIn(registry)
        .map(({ name }) => name)
        .sort(),
    )
  })
})
