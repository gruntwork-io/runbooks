import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { Deferred, Effect, Exit, Fiber, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { BlockId } from "@runbooks/blocks-core/contract"
import * as registry from "@runbooks/blocks"
import * as fakes from "@runbooks/blocks/fakes"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import { CredentialProviders } from "@runbooks/core/credential/provider"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { approvalOf, type EngineClient, type SessionId } from "@runbooks/core/protocol"
import { BoilerplateRenderer } from "@runbooks/core/services/BoilerplateRenderer"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { SettingsStore } from "@runbooks/core/settings"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import {
  makeTestGitClient,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import {
  type Following,
  FollowingContext,
  followingOf,
  formLocked,
  useDocument,
} from "../following.ts"
import { makeLiveStore } from "../live.ts"
import { installDom } from "../testDom.ts"
import { SETTINGS } from "../test-utils/settings.ts"
import { quickTimers } from "../test-utils/quickTimers.ts"

const { RunbookMarkdown } = await import("../runbookMarkdown.tsx")
quickTimers()

const CHANGED =
  "It didn't run: a value it uses changed while it was waiting. Check the values, then try again."
const HALF = "HALF-TY"
const RUNBOOK = "/rb/runbook.mdx"
const id = Schema.decodeSync(BlockId)

// In a file of their own: a runbook's blocks are named there, as in any runbook.
const PAGES: {
  readonly forms: ReadonlyArray<string>
  readonly signIn: string
} & Readonly<Record<Kind, Readonly<Record<"plain" | "reading", string>>>> = JSON.parse(
  readFileSync(`${import.meta.dir}/pages.json`, "utf8"),
)

const KINDS = ["clone", "pullRequest", "template", "inline"] as const
type Kind = (typeof KINDS)[number]

interface Step {
  /** Typed into the step's own form. Only a step with `envFrom` waits for a sign-in's check. */
  readonly typed?: readonly [field: string, value: string]
  /** A value of the press, as it shows in what the run did. */
  readonly pressed: string
}

const STEPS: Readonly<Record<Kind, Step>> = {
  clone: {
    typed: ["gitUrl", `https://example.com/a/${HALF}`],
    pressed: "https://example.com/a/b.git",
  },
  pullRequest: { typed: ["PRTitle", HALF], pressed: "open small" },
  template: { pressed: '"Name":"web"' },
  inline: { pressed: "name=web size=small" },
}

const turns = Effect.gen(function* () {
  for (let turn = 0; turn < 100; turn++) yield* Effect.yieldNow
})

const settle = Effect.gen(function* () {
  for (let round = 0; round < 10; round++) {
    yield* turns
    yield* TestClock.adjust(10)
  }
  yield* turns
})

/** What git, a forge or the run's writes were given. */
const done: string[] = []
let checkGate: Deferred.Deferred<void> | undefined
let renderGate: Deferred.Deferred<void> | undefined
let changed: "??" | "A" = "??"
/** Holds one read of the settings, the one after `passing` others, and no later one. */
let settingsGate: { passing: number; readonly open: Deferred.Deferred<void> } | undefined

const note = (line: string) => Effect.sync(() => void done.push(line))

const providers = Layer.effect(
  CredentialProviders,
  Effect.map(CredentialProviders, (real) => ({
    open: (...args: Parameters<typeof real.open>) =>
      Effect.map(real.open(...args), (provider) => {
        // The fake's second tenant asks for another sign-in: here both answer, when let.
        return {
          ...provider,
          reach: (_level: string, ids: ReadonlyArray<string>) =>
            Effect.as(
              Effect.suspend(() =>
                checkGate === undefined ? Effect.void : Deferred.await(checkGate),
              ),
              ids.map((tenant) => ({ id: tenant, name: tenant, status: "reachable" as const })),
            ),
        }
      }),
  })),
).pipe(Layer.provide(fakeCredentialProviders(fakes)))

const filled = (template: string, variables: unknown) =>
  template.replace(/\{\{ (?:\.inputs)?\.(\w+)( \| upper)? \}\}/g, (_all, name, upper) => {
    const given = variables as Record<string, unknown> & { inputs?: Record<string, unknown> }
    const value = String(given.inputs?.[name] ?? given[name])
    return upper === undefined ? value : value.toUpperCase()
  })

const settings = Layer.effect(
  SettingsStore,
  Effect.map(SettingsStore, (real) => ({
    ...real,
    get: Effect.andThen(
      Effect.suspend(() => {
        const gate = settingsGate
        if (gate === undefined || gate.passing-- > 0) return Effect.void
        settingsGate = undefined
        return Deferred.await(gate.open)
      }),
      real.get,
    ),
  })),
).pipe(Layer.provide(testSettingsStore({ autoAccept: false, agentAccess: true })))

const renderer = Layer.effect(
  BoilerplateRenderer,
  Effect.map(FileSystem, (fs) => ({
    renderFileStrict: () => Effect.die("a value renders within its bounds"),
    renderPreview: (template: string, variables: unknown) =>
      Effect.gen(function* () {
        if (template.includes("upper") && renderGate !== undefined)
          yield* Deferred.await(renderGate)
        const text = filled(template, variables)
        return { text, length: text.length }
      }),
    renderTemplate: (_template: string, into: string, variables: unknown) =>
      Effect.orDie(fs.writeFile(`${into}/out.txt`, JSON.stringify(variables))),
  })),
)

const git = makeTestGitClient({
  environment: () => Effect.succeed({} as never),
  start: (args) => Effect.andThen(note(`git ${args.join(" ")}`), Effect.never),
  getRemoteUrl: () => Effect.succeed("https://github.com/acme/infra"),
  status: () => Effect.sync(() => [{ path: "vpc.tf", status: changed }]),
  getCurrentBranch: () => Effect.succeed("main"),
  hasLocalBranch: () => Effect.succeed(false),
  stageAll: () =>
    Effect.andThen(
      note("stage"),
      Effect.sync(() => void (changed = "A")),
    ),
  createBranch: (_path, branch) => note(`branch ${branch}`),
  commit: (_path, message) => note(`commit ${message}`),
  push: (_path, _remote, branch) => note(`push ${branch}`),
  deleteBranch: (_path, branch) => note(`delete ${branch}`),
  hasCommitsNotIn: () => Effect.succeed(false),
  hasCommitsNotOnRemote: () => Effect.succeed(false),
})

const github = makeTestGitHubClient({
  findOpenPullRequest: () => Effect.succeedNone,
  createPullRequest: (_token, params) =>
    Effect.as(note(`open ${params.title}`), {
      url: "https://github.com/acme/infra/pull/7",
      number: 7,
      branch: params.headBranch,
    }),
})

interface Window {
  readonly window: ReturnType<typeof followingOf>
  /** A second client of the same engine, as a connected agent is. */
  readonly agent: EngineClient
  readonly client: EngineClient
  readonly session: SessionId
  /** The text of the file the run generated, if it did. */
  readonly generated: Effect.Effect<string>
}

const signIn = (client: EngineClient, session: SessionId) =>
  Effect.gen(function* () {
    const block = id("azure")
    const act = (action: Parameters<EngineClient["ActOnCredential"]>[0]["action"]) =>
      Effect.andThen(client.ActOnCredential({ session, block, action }), settle)
    yield* act({ _tag: "Confirm" })
    for (let level = 0; level < 3; level++) {
      const view = yield* client.GetBlock({ session, block })
      if (view.class !== "credential" || view.credential?._tag !== "ChoosingTarget") break
      yield* act({
        _tag: "ChooseTarget",
        level: view.credential.level.name,
        id: view.credential.options[0]!.id,
      })
    }
    const view = yield* client.GetBlock({ session, block })
    expect(view.class === "credential" ? view.credential?._tag : view.class).toBe("Ready")
  })

const inWindow = <E>(
  kind: Kind,
  reads: boolean,
  program: (window: Window) => Effect.Effect<void, E, never>,
  { submits = true }: { readonly submits?: boolean } = {},
) => {
  done.length = 0
  checkGate = undefined
  renderGate = undefined
  changed = "??"
  settingsGate = undefined
  const page = [...PAGES.forms, PAGES.signIn, PAGES[kind][reads ? "reading" : "plain"]].join("\n\n")
  const variables = "variables:\n  - name: Name\n    type: string\n    default: api\n"
  const sized = reads ? "  - name: Size\n    type: string\n" : ""
  const files = testFileSystem(
    {
      [RUNBOOK]: page,
      "/rb/t/boilerplate.yml": `${variables}${sized}`,
      "/rb/t/out.txt": "x",
    },
    ["/rb", "/rb/t", "/work", "/state"],
  )
  return Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* makeInProcessClient("person")
      const fs = yield* FileSystem
      const opened = yield* client.OpenSession({ path: RUNBOOK })
      if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join("\n"))
      const { session, trust } = opened.session
      yield* client.TrustSession({ session, hash: trust.hash })
      yield* settle
      const document = yield* client.GetDocument({ session })
      const window = followingOf(client, session, { document, settings: SETTINGS })
      if (STEPS[kind].typed) yield* signIn(client, session)
      const forms = submits ? ["config", "size"] : []
      for (const block of [...forms, ...(kind === "pullRequest" ? ["infra"] : [])]) {
        yield* window.act(id(block), { _tag: "RunBlock" })
        yield* settle
      }
      if (kind === "pullRequest") {
        yield* window.enter(id("gen"), { baseBranch: "main" })
        yield* settle
      }
      const { folder } = yield* client.GetSessionFolder({ session })
      yield* fs.mkdir(`${folder}/infra/.git`, { recursive: true })
      yield* program({
        window,
        agent: yield* makeInProcessClient("agent"),
        client,
        session,
        generated: Effect.orElseSucceed(fs.readFile(`${folder}/generated/out.txt`), () => ""),
      })
    }).pipe(
      Effect.scoped,
      Effect.provide(
        serveEngine({
          registry: { ...registry, Clone: TOY_REGISTRY.Clone },
          appVersion: "0.36.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone" },
        }),
      ),
      Effect.provide(providers),
      Effect.provide(settings),
      Effect.provide(renderer),
      Effect.provide(Layer.mergeAll(git, github, makeTestGitLabClient(), makeTestSpawner())),
      Effect.provide(testSessionStore({})),
      Effect.provideService(FileSystem, files),
      Effect.provide(TestClock.layer()),
    ),
  )
}

const forked = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.tap(Effect.forkChild(command), () => settle)

const release = (gate: Deferred.Deferred<void>) =>
  Effect.andThen(Deferred.succeed(gate, undefined), settle)

const ranWith = (generated: Effect.Effect<string>) =>
  Effect.map(generated, (file) => [...done, ...(file === "" ? [] : [file])])

/** What the window shows for the run, and what the run did. */
const outcome = <E>(
  running: Fiber.Fiber<string | undefined, E>,
  generated: Effect.Effect<string>,
) =>
  Effect.map(ranWith(generated), (ran) => {
    const exit = running.pollUnsafe()
    return { said: exit && Exit.isSuccess(exit) ? exit.value : "not answered", ran }
  })

const REFUSED = { said: CHANGED, ran: [] }

/** Holds the wait of a press of `gen`: its sign-in's check, or an earlier entry's render. */
const pressedWhile = (window: Following, wait: "check" | "render") =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>()
    if (wait === "check") checkGate = gate
    else {
      renderGate = gate
      yield* forked(window.enter(id("config"), { Name: "web" }))
    }
    const running = yield* forked(window.act(id("gen"), { _tag: "RunBlock" }))
    return {
      running,
      ended: Effect.suspend(() => {
        renderGate = undefined
        checkGate = undefined
        return release(gate)
      }),
    }
  })

for (const kind of KINDS)
  describe(`a run of the ${kind} step from the window`, () => {
    const step = STEPS[kind]
    const wait = step.typed ? "check" : "render"

    it("starts with what was there at the press when nothing changes", () =>
      inWindow(kind, !step.typed, ({ window, generated }) =>
        Effect.gen(function* () {
          const { running, ended } = yield* pressedWhile(window, wait)
          expect(yield* ranWith(generated)).toEqual([])
          yield* ended
          expect(yield* Fiber.join(running)).toBeUndefined()
          yield* settle
          expect((yield* ranWith(generated)).join("\n")).toContain(step.pressed)
        }),
      ))

    if (step.typed)
      it("takes nothing typed into its own form while its sign-in is checked, and starts with what was there", () =>
        inWindow(kind, false, ({ window, generated }) =>
          Effect.gen(function* () {
            const { running, ended } = yield* pressedWhile(window, "check")
            const typing = yield* forked(
              window.enter(id("gen"), { [step.typed![0]]: step.typed![1] }),
            )
            const reason =
              "Not entered, because gen is about to run: its sign-ins are being checked. Try again when the run ends, or if it doesn't start."
            expect(yield* Fiber.join(typing)).toMatchObject({
              refused: { [step.typed![0]]: `${step.typed![0]}: ${reason}` },
            })
            yield* ended
            expect(yield* Fiber.join(running)).toBeUndefined()
            yield* settle
            expect((yield* ranWith(generated)).join("\n")).toContain(step.pressed)
          }),
        ))

    it("is refused, in words, when another form is typed into while an earlier entry renders", () =>
      inWindow(kind, true, ({ window, generated }) =>
        Effect.gen(function* () {
          const { running, ended } = yield* pressedWhile(window, "render")
          const typing = yield* forked(window.enter(id("size"), { Size: HALF }))
          yield* ended
          expect(yield* outcome(running, generated)).toEqual(REFUSED)
          yield* Fiber.join(typing)
        }),
      ))
  })

const SENT = ["by the window", "straight to the engine"] as const

/** How a value typed into `size` shows in what each step's run did. */
const TYPED: Readonly<Record<Kind, string>> = {
  clone: "a/medium.git",
  pullRequest: "open medium",
  template: '"Size":"medium"',
  inline: "size=medium",
}

for (const kind of KINDS)
  describe(`Run pressed right behind an entry, for the ${kind} step`, () => {
    for (const sent of SENT)
      for (const between of ["nothing", "a Submit"] as const)
        it(`starts with the value just typed, sent ${sent} with ${between} between, while the engine is busy`, () =>
          inWindow(kind, true, ({ window, client, agent, session, generated }) =>
            Effect.gen(function* () {
              const busy = yield* Deferred.make<void>()
              // The agent's access is read first without the session's lock, then under it.
              settingsGate = { passing: 1, open: busy }
              // It names no block, so it changes nothing once it goes on.
              const other = yield* forked(
                Effect.ignore(agent.RunBlock({ session, block: id("nothing") })),
              )
              // So the agent's command waits with the lock, and nothing sent now is answered.
              expect(settingsGate).toBeUndefined()
              const [size, gen, values] = [id("size"), id("gen"), { Size: "medium" }]
              const send = <A, E, B, F>(
                byWindow: Effect.Effect<A, E>,
                straight: Effect.Effect<B, F>,
              ): Effect.Effect<A | B, E | F> => (sent === "by the window" ? byWindow : straight)
              const typing = yield* forked(
                send(
                  window.enter(size, values),
                  client.SetValues({ session, block: size, values }),
                ),
              )
              const submitting =
                between === "nothing"
                  ? undefined
                  : yield* forked(
                      send(
                        window.act(size, { _tag: "RunBlock" }),
                        client.RunBlock({ session, block: size }),
                      ),
                    )
              const running = yield* forked(
                send(
                  window.act(gen, { _tag: "RunBlock" }),
                  client.RunBlock({ session, block: gen }),
                ),
              )
              expect([typing.pollUnsafe(), running.pollUnsafe()]).toEqual([undefined, undefined])
              yield* release(busy)
              yield* Fiber.join(other)
              yield* Fiber.join(typing)
              if (submitting !== undefined) yield* Fiber.join(submitting)
              const answer: unknown = yield* Fiber.join(running)
              yield* settle
              expect(answer).toEqual(
                sent === "by the window" ? undefined : expect.objectContaining({ _tag: "Started" }),
              )
              expect((yield* ranWith(generated)).join("\n")).toContain(TYPED[kind])
            }),
          ))
  })

const CHANGES_OF_LOGIN = {
  "Sign out": { _tag: "SignOut" },
  "choice of another subscription": {
    _tag: "ChooseTarget",
    level: "subscription",
    id: "00000000-0000-0000-0000-00000000a002",
  },
} as const

describe("two presses on a step behind a Submit that waits for a render", () => {
  for (const kind of KINDS)
    it(`starts the ${kind} step once, and locks its form from the press until the run ends`, () =>
      inWindow(kind, true, ({ window, generated }) =>
        Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.acquireRelease(Effect.sync(window.start), (stop) => Effect.sync(stop))
            yield* settle
            const gen = id("gen")
            const { submitting, ended } = yield* submittedWhileRendering(window)
            expect(formLocked(window, { id: gen })).toBe(false)
            const first = yield* forked(window.act(gen, { _tag: "RunBlock" }))
            const second = yield* forked(window.act(gen, { _tag: "RunBlock" }))
            expect(formLocked(window, { id: gen })).toBe(true)
            yield* ended
            expect(yield* Fiber.join(submitting)).toBeUndefined()
            expect(yield* Fiber.join(first)).toBeUndefined()
            expect(yield* Fiber.join(second)).toBe("It is already running.")
            yield* settle
            const ran = yield* ranWith(generated)
            expect(ran.length).toBeGreaterThan(0)
            expect(new Set(ran).size).toBe(ran.length)
            // The clone goes on until the session ends.
            expect(formLocked(window, { id: gen })).toBe(kind === "clone")
          }),
        ),
      ))

  for (const [name, action] of Object.entries(CHANGES_OF_LOGIN))
    for (const by of ["the person", "an agent, with approval"])
      it(`starts nothing with the login from before a ${name} by ${by}, pressed ahead of the Run`, () =>
        inWindow("clone", false, ({ window, agent, session, generated }) =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* Effect.acquireRelease(Effect.sync(window.start), (stop) => Effect.sync(stop))
              yield* settle
              const azure = id("azure")
              const { submitting, ended } = yield* submittedWhileRendering(window)
              if (by !== "the person")
                yield* forked(agent.ActOnCredential({ session, block: azure, action }))
              const asked = approvalOf(window.live.get().blocks.get(azure))
              expect(asked === undefined).toBe(by === "the person")
              const changing = yield* forked(
                asked === undefined
                  ? window.act(azure, { _tag: "ActOnCredential", action })
                  : window.resolve(azure, asked.approval, true),
              )
              const running = yield* forked(window.act(id("gen"), { _tag: "RunBlock" }))
              expect([running.pollUnsafe(), yield* ranWith(generated)]).toEqual([undefined, []])
              yield* ended
              yield* Fiber.join(submitting)
              expect(yield* Fiber.join(changing)).toBeUndefined()
              yield* Fiber.join(running)
              yield* settle
              if (action._tag === "SignOut") expect(yield* ranWith(generated)).toEqual([])
            }),
          ),
        ))
})

describe("a run pressed before a form nobody submitted is typed in", () => {
  for (const [kind, pressed] of [
    ["clone", "https://example.com/a/small.git"],
    ["pullRequest", "open small"],
  ] as const)
    it(`starts the ${kind} step with what that form had, after its sign-in's check`, () =>
      inWindow(
        kind,
        true,
        ({ window, generated }) =>
          Effect.gen(function* () {
            yield* window.act(id("config"), { _tag: "RunBlock" })
            yield* settle
            const { running, ended } = yield* pressedWhile(window, "check")
            yield* forked(window.enter(id("size"), { Size: HALF }))
            expect(yield* outcome(running, generated)).toEqual({ said: "not answered", ran: [] })
            yield* ended
            const { said, ran } = yield* outcome(running, generated)
            expect(said).toBeUndefined()
            expect(ran.join()).toContain(pressed)
            expect(ran.join()).not.toContain(HALF)
          }),
        { submits: false },
      ))
})

describe("a step that has generated, as the engine has it and the window draws it", () => {
  const LINE = "</a> has changes that aren&#x27;t submitted. Submit it first, or change it back."
  for (const kind of ["template", "inline"] as const)
    for (const autoAccept of [true, false])
      it(`says once which form holds it: ${kind}, Auto-accept ${autoAccept ? "on" : "off"}`, () =>
        inWindow(
          kind,
          true,
          ({ window, client, session }) =>
            Effect.gen(function* () {
              yield* client.ChangeSettings({ changes: { autoAccept } })
              yield* window.act(id("gen"), { _tag: "RunBlock" })
              yield* settle
              const document = yield* client.GetDocument({ session })
              const { trust } = yield* client.GetSession({ session })
              const drawn = Effect.gen(function* () {
                const view = yield* client.GetBlock({ session, block: id("gen") })
                const live = makeLiveStore()
                live.set({ document, blocks: new Map([[view.block, view]]), trust })
                const markup = renderToStaticMarkup(
                  createElement(
                    FollowingContext,
                    { value: { ...window, live } },
                    createElement(RunbookMarkdown, {
                      document,
                      runbook: RUNBOOK,
                      session,
                    }),
                  ),
                )
                return ["status" in view && view.status?._tag, markup.split(LINE).length - 1]
              })
              expect(yield* drawn).toEqual(["Done", 0])
              yield* client.SetValues({ session, block: id("config"), values: { Name: "web" } })
              yield* settle
              expect(yield* drawn).toEqual(["Done", 1])
            }),
          { submits: false },
        ))
})

const realSleep = (millis: number) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, millis)
      }),
  )

const drawnStep = (window: Window["window"]) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const uninstall = installDom()
      const { render, cleanup } = await import("@testing-library/react/pure")
      const Page = () => {
        const document = useDocument()
        return document === undefined
          ? null
          : createElement(RunbookMarkdown, { document, runbook: RUNBOOK, session: "s-1" })
      }
      const stop = window.start()
      const { container } = render(
        createElement(FollowingContext, { value: window }, createElement(Page)),
      )
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false })
      const step = () => container.querySelector('[data-class="task"]')
      const read = () => ({
        waits: Array.from(
          step()?.querySelectorAll('[data-testid="block-blockers"] li') ?? [],
          (li) => String(li.textContent),
        ),
        offered: Array.from(
          step()?.querySelectorAll<HTMLButtonElement>('[data-testid="block-actions"] button') ?? [],
          (button) => (button.disabled ? "" : String(button.textContent)),
        ).filter(Boolean),
      })
      const close = async () => {
        stop()
        cleanup()
        await uninstall()
      }
      return { container, read, close }
    }),
    ({ close }) => Effect.promise(close),
  )

describe("a step whose run waits behind a sign-out", () => {
  it("says it waits for the sign-in, and never offers Run, until the run is answered", () =>
    inWindow("clone", false, ({ window, generated }) =>
      Effect.gen(function* () {
        const { container, read } = yield* drawnStep(window)
        yield* realSleep(100)
        yield* settle
        const before = read()
        const run = before.offered[0]!
        expect(before.waits).toEqual([])

        const { submitting, ended } = yield* submittedWhileRendering(window)
        const signingOut = yield* forked(
          window.act(id("azure"), { _tag: "ActOnCredential", action: { _tag: "SignOut" } }),
        )
        const running = yield* forked(window.act(id("gen"), { _tag: "RunBlock" }))
        yield* realSleep(400)

        const states: Array<ReturnType<typeof read>> = [read()]
        const record = () => void states.push(read())
        const later = () => queueMicrotask(record)
        const observer = new MutationObserver(record)
        observer.observe(container, { subtree: true, childList: true, attributes: true })
        const stops = [window.live.subscribe(later), window.pressed.held.subscribe(later)]
        yield* ended
        yield* Fiber.join(submitting)
        yield* Fiber.join(signingOut)
        yield* Fiber.join(running)
        for (let round = 0; round < 5; round++) {
          yield* realSleep(50)
          yield* settle
        }
        observer.disconnect()
        for (const stop of stops) stop()

        expect(states.length).toBeGreaterThan(3)
        for (const state of states) {
          expect(state.waits).toEqual(["azure to run successfully"])
          expect(state.offered).not.toContain(run)
        }
        expect(window.pressed.held.get().size).toBe(0)
        expect(yield* ranWith(generated)).toEqual([])
      }).pipe(Effect.scoped),
    ))
})

const submittedWhileRendering = (window: Following) =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>()
    renderGate = gate
    yield* forked(window.enter(id("config"), { Name: "web" }))
    const submitting = yield* forked(window.act(id("config"), { _tag: "RunBlock" }))
    return {
      submitting,
      ended: Effect.suspend(() => {
        renderGate = undefined
        return release(gate)
      }),
    }
  })
