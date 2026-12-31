import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Layer, Schema, Stream } from "effect"
import * as registry from "@runbooks/blocks"
import * as fakeScripts from "@runbooks/blocks/fakes"
import { TaskFailed } from "@runbooks/blocks-core/contract"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import { SpawnError } from "@runbooks/core/errors"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { BlockId, type EngineClient, type SessionId } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { ProcessSpawner, type ProcessSpawnerShape } from "@runbooks/core/services/ProcessSpawner"
import { testBash } from "@runbooks/core/test-utils/TestBash"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import {
  makeTestBoilerplate,
  makeTestGitClient,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { memorySessionDatabase } from "@runbooks/core/test-utils/TestSessionDatabase"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { installDom } from "@runbooks/ui/test-dom"

const uninstall = installDom()
afterAll(uninstall)
const { App } = await import("@runbooks/app-renderer/app")
const { makeWindowCommands } = await import("@runbooks/app-renderer/windowCommands")
const { act, cleanup, fireEvent, render } = await import("@testing-library/react")
const { createElement } = await import("react")
afterEach(() => cleanup())

const RUNBOOK = "/rb/runbook.mdx"

interface Computer {
  installed: ReadonlyArray<string>
  lookup: "answers" | "hangs" | "cannotStart"
  script: "exits1" | "cannotStart"
}

const computer = (): Computer => ({ installed: [], lookup: "answers", script: "exits1" })

const cannotStart = (command: string) =>
  Effect.fail(
    new SpawnError({
      command,
      cause: Object.assign(new Error(), { code: "ENOENT" }),
      failure: { why: "programMissing" },
    }),
  )

const spawnerOf = (on: Computer, scripts: ProcessSpawnerShape): ProcessSpawnerShape => ({
  spawn: (command, args, options) => {
    if (args[0] !== "-c" || args[2] !== "runbooks")
      return on.script === "cannotStart"
        ? cannotStart(command)
        : scripts.spawn(command, args, options)
    if (on.lookup === "cannotStart") return cannotStart(command)
    const hangs = on.lookup === "hangs"
    const lines = args
      .slice(3)
      .filter((name) => on.installed.includes(name))
      .map((name) => ({ line: `${name}\t/bin/${name}`, source: "stdout" as const }))
    return Effect.succeed({
      output: hangs ? Stream.never : Stream.fromIterable(lines),
      exitCode: hangs ? Effect.never : Effect.succeed(0),
      overMemoryLimit: Effect.succeed(false),
      kill: Effect.void,
    })
  },
})

interface Window {
  readonly client: EngineClient
  readonly session: SessionId
}

function inTheWindow<A>(
  source: string,
  on: Computer,
  use: (window: Window) => Effect.Effect<A, unknown>,
  database = memorySessionDatabase(),
  blocks: typeof registry = registry,
): Promise<A> {
  const files = testFileSystem({ [RUNBOOK]: source }, ["/rb"])
  const served = serveEngine({
    registry: blocks,
    appVersion: "0.36.0",
    workingFolders: "/work",
    stateFolders: "/state",
    processEnvironment: {},
  }).pipe(
    Layer.provideMerge(testSettingsStore({ agentAccess: false })),
    Layer.provideMerge(makeTestBoilerplate()),
    Layer.provideMerge(makeTestGitClient()),
    Layer.provideMerge(makeTestGitHubClient()),
    Layer.provideMerge(makeTestGitLabClient()),
    Layer.provideMerge(
      Layer.succeed(ProcessSpawner, spawnerOf(on, testBash(files, () => ({ exit: 1 })).spawner)),
    ),
    Layer.provide(fakeCredentialProviders(fakeScripts)),
    Layer.provide(testSessionStore({ database })),
    Layer.provide(Layer.succeed(FileSystem, files)),
  )
  return Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* makeInProcessClient("person")
      const opened = yield* client.OpenSession({ path: RUNBOOK })
      if (opened._tag !== "Opened") return yield* Effect.die(opened)
      const { session, trust } = opened.session
      yield* client.TrustSession({ session, hash: trust.hash })
      render(
        createElement(App, {
          engine: client,
          commands: makeWindowCommands(client),
          version: "0.0.0",
        }),
      )
      return yield* use({ client, session })
    }).pipe(Effect.scoped, Effect.orDie, Effect.provide(served)),
  )
}

const blockId = Schema.decodeSync(BlockId)

const frameOf = (id: string) => globalThis.document.getElementById(`runbook-block-${id}`)

const linesOf = (id: string) =>
  Array.from(frameOf(id)?.querySelectorAll("p") ?? [])
    .filter((line) => line.closest("ul") === null)
    .map((line) => line.textContent)

const until = (holds: () => boolean) =>
  Effect.gen(function* () {
    for (let waited = 0; waited < 8_000 && !holds(); waited += 20)
      yield* Effect.promise(() => act(() => Bun.sleep(20)))
  })

const shows = (id: string, lines: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* until(() => Bun.deepEquals(linesOf(id), lines))
    expect(linesOf(id)).toEqual([...lines])
  })

const start = ({ client, session }: Window, id: string) =>
  client.RunBlock({ session, block: blockId(id) })

const stop = ({ client, session }: Window, id: string) =>
  client.CancelBlock({ session, block: blockId(id) })

const tools = (id: string, attributes = "") =>
  `<Prerequisites id="${id}" title="Tools ${id}" ${attributes}>
\`\`\`yaml
tools:
  - name: needed
  - name: extra
    optional: true
\`\`\`
</Prerequisites>`

const OWN = [
  'runningMessage="Looking for **them**"',
  'successMessage="All **here**"',
  'warnMessage="Most **here**"',
  'failMessage="Install **needed**"',
].join(" ")

const STOPPED_WORDS = "The check was stopped, so there are no results."

const STOPPED_AGAIN = "The check was stopped. These results are from the check before it."

const statusOf = (id: string) => frameOf(id)?.querySelector('[data-testid="block-status"]')

const liveOf = (id: string) =>
  frameOf(id)?.querySelector('[data-testid="block-result"] [aria-live]')

const INTRO = "The check looks for each tool on your PATH."

const NO_LOOK =
  "Runbooks couldn't check the tools, because it couldn't start bash (ENOENT). No tool was checked."

const CHECKS = [
  {
    of: "the frame's own words",
    attributes: "",
    running: "Checking the tools…",
    success: "The tools this runbook needs are installed.",
    warning: "You can go on. Optional tools that didn't pass: extra (not found).",
    failure: "Fix these, then check again: needed (not found). You can do without: extra.",
  },
  {
    of: "the author's messages, as markdown",
    attributes: OWN,
    running: "Looking for them",
    success: "All here",
    warning: "Most here Optional tools that didn't pass: extra (not found).",
    failure: "Install needed To fix: needed (not found). You can do without: extra.",
  },
]

describe("how a run went, in the window", () => {
  it.each(CHECKS)(
    "says it in one line for a tool check, a stopped check too, in $of",
    async ({ attributes, running, success, warning, failure }) => {
      const on = computer()
      await inTheWindow(tools("tools", attributes), on, (window) =>
        Effect.gen(function* () {
          yield* shows("tools", ["Not checked yet."])
          const live = liveOf("tools")
          expect(live?.getAttribute("aria-live")).toBe("polite")
          expect(live?.textContent).toBe("")
          const says = (words: string) =>
            Effect.map(shows("tools", [words]), () => expect(live?.textContent).toBe(words))
          const run = (words: string) => Effect.andThen(start(window, "tools"), says(words))

          on.lookup = "hangs"
          yield* run(running)
          expect(statusOf("tools")?.querySelector("strong") !== null).toBe(attributes !== "")
          yield* stop(window, "tools")
          yield* says(STOPPED_WORDS)
          expect(frameOf("tools")?.querySelectorAll("[aria-live]").length).toBe(1)
          on.lookup = "answers"
          yield* run(failure)
          on.lookup = "hangs"
          yield* run(running)
          yield* stop(window, "tools")
          yield* says(STOPPED_AGAIN)
          expect(frameOf("tools")?.textContent).toContain("Fix these")
          on.lookup = "answers"
          on.installed = ["needed"]
          yield* run(warning)
          on.installed = ["needed", "extra"]
          yield* run(success)
          on.lookup = "cannotStart"
          yield* run(NO_LOOK)
          expect(frameOf("tools")?.textContent).toContain(INTRO)
          expect(frameOf("tools")?.textContent).not.toContain("Fix these")

          expect(liveOf("tools") === live).toBe(true)
        }),
      )
    },
    30_000,
  )

  it("tells a screen reader a check's result once, in the block's line, and leaves where the reader is in the steps as it was", async () => {
    const on = computer()
    on.installed = ["needed", "extra"]
    const result = "The tools this runbook needs are installed."
    await inTheWindow(`${tools("first")}\n\n${tools("second")}`, on, (window) =>
      Effect.gen(function* () {
        yield* shows("first", ["Not checked yet."])
        const regions = () =>
          Array.from(
            globalThis.document.querySelectorAll(
              '[aria-live], [role="status"], [role="alert"], [role="log"]',
            ),
          )
        const nextStep = () =>
          globalThis.document.querySelector('[aria-label="Go to next step: Tools first"]')
        yield* until(() => nextStep() !== null)
        fireEvent.click(nextStep()!)
        const atStep = () =>
          regions().some((region) => region.textContent?.startsWith("At step 1 of 2") === true)
        yield* until(atStep)
        expect(atStep()).toBe(true)

        const live = liveOf("first")!
        expect(live.textContent).toBe("")
        const others = () =>
          regions()
            .filter((region) => region !== live)
            .map((region) => region.textContent)
        const before = others()
        const heard: string[] = []
        const observer = new MutationObserver(() => {
          for (const region of regions()) {
            const words = region.textContent ?? ""
            if (words.includes(result) && !heard.includes(words)) heard.push(words)
          }
        })
        observer.observe(globalThis.document.body, {
          subtree: true,
          childList: true,
          characterData: true,
        })
        yield* start(window, "first")
        yield* shows("first", [result])
        yield* Effect.promise(() => act(() => Bun.sleep(300)))
        observer.disconnect()

        expect(live.getAttribute("aria-live")).toBe("polite")
        expect(live.contains(statusOf("first")!)).toBe(true)
        expect(
          regions()
            .filter((region) => region.textContent?.includes(result))
            .map((region) => region === live),
        ).toEqual([true])
        expect(heard).toEqual([result])
        expect(others().filter((words) => words !== "")).toEqual(
          before.filter((words) => words !== ""),
        )
      }),
    )
  }, 30_000)

  it("shows a Check's failMessage for a script that exits 1, and why the run broke for one that couldn't start", async () => {
    const on = computer()
    const check = '<Check id="disk" title="Disk" command="true" failMessage="Free some space" />'
    await inTheWindow(check, on, (window) =>
      Effect.gen(function* () {
        yield* until(() => frameOf("disk") !== null)
        const status = () =>
          frameOf("disk")?.querySelector('[data-testid="block-status"]')?.textContent
        yield* start(window, "disk")
        yield* until(() => status() === "Free some space")
        expect(status()).toBe("Free some space")
        on.script = "cannotStart"
        yield* start(window, "disk")
        yield* until(() => status()?.startsWith("Failed: ") === true)
        expect(status()).toStartWith("Failed: ")
      }),
    )
  }, 30_000)

  it("opens a failed tool check saved without a verdict, with the author's words and the tools to fix", async () => {
    const asSavedBefore: typeof registry = {
      ...registry,
      Prerequisites: {
        ...registry.Prerequisites,
        run: (props, input) =>
          Stream.mapError(
            registry.Prerequisites.run(props, input),
            (error) => new TaskFailed({ message: error.message }),
          ),
      },
    }
    const database = memorySessionDatabase()
    const source = tools("tools", 'failMessage="Install **needed**"')
    const saved = "Install needed To fix: needed (not found). You can do without: extra."
    await inTheWindow(
      source,
      computer(),
      (window) => Effect.andThen(start(window, "tools"), shows("tools", [saved])),
      database,
      asSavedBefore,
    )
    cleanup()
    await inTheWindow(source, computer(), () => shows("tools", [saved]), database)
  }, 30_000)
})
