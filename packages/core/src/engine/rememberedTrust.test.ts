import { createHash } from "node:crypto"
import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Logger, Option, Schema } from "effect"
import { BlockId, RunbookPath } from "@runbooks/blocks-core/contract"
import { ContentHash } from "../document/contentHash.ts"
import type { DocumentHash } from "../document/document.ts"
import { FileSystem, type FileSystemShape } from "../services/FileSystem.ts"
import {
  type ProviderCall,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { settle } from "../test-utils/settle.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import {
  type Hold,
  makeHold,
  type MemorySessionDatabase,
  memorySessionDatabase,
} from "../test-utils/TestSessionDatabase.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asCredential } from "../test-utils/views.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import {
  Caller,
  LIMITS,
  type Origin,
  type SessionId,
  SessionName,
  type TrustChange,
  type TrustChanges,
} from "./protocol.ts"
import { trustChangesOf } from "./rememberedTrust.ts"
import { SettingsStore } from "./settings.ts"

const RUNBOOK = "/rb/runbook.mdx"
const sourceOf = (clone: string) => `https://git.example.com/acme${clone}`
const blockId = Schema.decodeSync(BlockId)
const toPath = Schema.decodeSync(RunbookPath)
const contentHash = Schema.decodeSync(ContentHash)
const sessionName = Schema.decodeSync(SessionName)
const hashOf = (digit: string) => contentHash(`sha256:${digit.repeat(64)}`)
const sha256Of = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`

const runbookOf = (...scripts: ReadonlyArray<string>) =>
  scripts.map((script) => `<Run id="${script.replace(".sh", "")}" path="${script}" />`).join("\n\n")

const FILES = {
  [RUNBOOK]: runbookOf("deploy.sh", "check.sh"),
  "/rb/deploy.sh": "echo deploy\n",
  "/rb/check.sh": "echo check\n",
}

interface Machine {
  readonly files: Record<string, string>
  readonly database: MemorySessionDatabase
  readonly calls: ProviderCall[]
}

const machine = (): Machine => ({
  files: { ...FILES },
  database: memorySessionDatabase(),
  calls: [],
})

const start = async <A, E>(
  on: Machine,
  program: Effect.Effect<A, E, Engine | RunbookReloads | Caller | FileSystem>,
  origin: Origin = "person",
  files: FileSystemShape = testFileSystem(on.files, ["/rb"]),
  settings: Layer.Layer<SettingsStore> = testSettingsStore({ agentAccess: true }),
) => {
  const warnings: string[] = []
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn")
      warnings.push(Array.isArray(message) ? message.join(" ") : String(message))
  })
  const result = await Effect.runPromise(
    program.pipe(
      Effect.provide(
        Engine.layer({
          registry: TOY_REGISTRY,
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders({}, on.calls)),
      Effect.provide(settings),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore({ database: on.database })),
      Effect.provide(Layer.succeed(FileSystem, files)),
      Effect.provideService(Caller, { origin }),
      Effect.provide(Logger.layer([logger])),
    ),
  )
  return { result, warnings }
}

const savedTrustIs = (on: Machine, hash: ContentHash) =>
  on.database.sessions().some(({ trusted }) => Option.exists(trusted, (saved) => saved === hash))

const open = Effect.gen(function* () {
  const result = yield* (yield* Engine).openSession({ path: RUNBOOK })
  if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
  return result.session
})

const trust = (session: SessionId, remember?: boolean) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const { hash } = (yield* engine.getSession({ session })).trust
    return yield* engine.trustSession({
      session,
      hash,
      ...(remember === undefined ? {} : { remember }),
    })
  })

const trustOf = (session: SessionId) =>
  Effect.map(
    Effect.flatMap(Engine, (engine) => engine.getSession({ session })),
    (view) => view.trust,
  )

const reset = (session: SessionId) =>
  Effect.gen(function* () {
    const result = yield* (yield* Engine).resetSession({ session })
    if (result._tag !== "Opened") throw new Error("The reset session did not open.")
    return result.session
  })

const named = (
  files: ReadonlyArray<readonly [string, TrustChange["change"]]>,
  more = 0,
): TrustChanges => {
  const [first, ...rest] = files.map(([path, change]) => ({ path, change }))
  if (first === undefined) throw new Error("Name at least one file.")
  return { _tag: "Named", files: [first, ...rest], more }
}

describe("trusting a runbook until it changes", () => {
  it("opens each new session of the runbook as it is trusted, saying the trust is remembered; a trust not remembered is the session's alone", async () => {
    const on = machine()
    const { result } = await start(
      on,
      Effect.gen(function* () {
        const first = yield* open
        yield* trust(first.session)
        const once = yield* trustOf(first.session)
        const asked = yield* reset(first.session)
        const trusted = yield* trust(asked.session, true)
        const remembered = yield* trustOf(asked.session)
        const next = yield* reset(asked.session)
        return { once, asked: asked.trust, trusted, remembered, next: next.trust }
      }),
    )
    const hash = result.once.hash
    expect(result).toEqual({
      once: { trusted: true, hash },
      asked: { trusted: false, hash },
      trusted: { _tag: "Trusted" },
      remembered: { trusted: true, hash, remembered: true },
      next: { trusted: true, hash, remembered: true },
    })
    expect(on.database.rememberedTrust().map(({ runbook }) => runbook)).toEqual([RUNBOOK])
  })

  it("asks again once a script changed, naming it; then names the runbook, each file added and each removed", async () => {
    const on = machine()
    await start(
      on,
      Effect.flatMap(open, (view) => trust(view.session, true)),
    )
    on.files["/rb/deploy.sh"] = "echo deploy v2\n"
    const script = await start(on, open)
    on.files[RUNBOOK] = runbookOf("check.sh", "new.sh")
    on.files["/rb/new.sh"] = "echo new\n"
    const files = await start(on, open)
    expect(script.result.trust).toEqual({
      trusted: false,
      hash: script.result.trust.hash,
      changed: named([["deploy.sh", "changed"]]),
    })
    expect(files.result.trust).toEqual({
      trusted: false,
      hash: files.result.trust.hash,
      changed: named([
        ["runbook.mdx", "changed"],
        ["deploy.sh", "removed"],
        ["new.sh", "added"],
      ]),
    })
  })

  it("names a script file named `__proto__` once it changed", async () => {
    const on = machine()
    on.files[RUNBOOK] = `<Run id="p" path="__proto__" />`
    on.files["/rb/__proto__"] = "echo proto\n"
    await start(
      on,
      Effect.flatMap(open, (view) => trust(view.session, true)),
    )
    const [row] = on.database.rememberedTrust()
    expect(Object.keys(JSON.parse(row?.hashes ?? "{}").files)).toEqual(["__proto__"])
    on.files["/rb/__proto__"] = "echo proto v2\n"
    const { result } = await start(on, open)
    expect(result.trust).toEqual({
      trusted: false,
      hash: result.trust.hash,
      changed: named([["__proto__", "changed"]]),
    })
  })

  it("remembers one hash over the runbook and its files in path order, which stays the same between releases so that the trust does", async () => {
    const on = machine()
    on.files[RUNBOOK] = `<Run id="b" path="b.sh" />\n\n<Run id="p" path="__proto__" />`
    on.files["/rb/b.sh"] = "echo b\n"
    on.files["/rb/__proto__"] = "echo proto\n"
    await start(
      on,
      Effect.flatMap(open, (view) => trust(view.session, true)),
    )
    const { runbook, files, combined } = JSON.parse(
      on.database.rememberedTrust()[0]?.hashes ?? "{}",
    )
    const inOrder = ["__proto__", "b.sh"].map((name) => [name, files[name]])
    expect(combined).toBe(sha256Of(JSON.stringify({ runbook, files: inOrder })))
  })

  it("says nothing changed once the person trusts it again, and remembers it as it is now only when asked", async () => {
    const on = machine()
    await start(
      on,
      Effect.flatMap(open, (view) => trust(view.session, true)),
    )
    on.files["/rb/deploy.sh"] = "echo deploy v2\n"
    const { result } = await start(
      on,
      Effect.gen(function* () {
        const { session } = yield* open
        yield* trust(session)
        const once = yield* trustOf(session)
        const asked = yield* reset(session)
        yield* trust(asked.session, true)
        return { once, asked: asked.trust, remembered: yield* trustOf(asked.session) }
      }),
    )
    const hash = result.once.hash
    expect(result).toEqual({
      once: { trusted: true, hash },
      asked: { trusted: false, hash, changed: named([["deploy.sh", "changed"]]) },
      remembered: { trusted: true, hash, remembered: true },
    })
  })

  it("opens a session an agent opens on the runbook as the person trusted it trusted too, saying the trust is remembered", async () => {
    const on = machine()
    await start(
      on,
      Effect.gen(function* () {
        const { session } = yield* open
        yield* trust(session, true)
        const [row] = on.database.rememberedTrust()
        yield* (yield* Engine).forgetTrust({ session })
        if (row !== undefined) on.database.putRememberedTrust(row)
      }),
    )
    expect(on.database.sessions().map(({ trusted }) => trusted._tag)).toEqual(["None"])
    const { result } = await start(on, open, "agent")
    expect(result.trust).toEqual({ trusted: true, hash: result.trust.hash, remembered: true })
  })

  it("forgets the runbook's trust: its open session stays trusted, no longer remembered, and each session after asks", async () => {
    const on = machine()
    const { result } = await start(
      on,
      Effect.gen(function* () {
        const { session } = yield* open
        yield* trust(session, true)
        yield* (yield* Engine).forgetTrust({ session })
        const stillOpen = yield* trustOf(session)
        const next = yield* reset(session)
        return { open: stillOpen, next: next.trust }
      }),
    )
    const hash = result.open.hash
    expect(result).toEqual({
      open: { trusted: true, hash },
      next: { trusted: false, hash },
    })
    expect(on.database.rememberedTrust()).toEqual([])
    const again = await start(on, open)
    expect(again.result.trust).toEqual({ trusted: false, hash })
    expect(on.database.sessions().map(({ trusted }) => trusted._tag)).toEqual(["None", "None"])
  })

  it("forgets the trust in the store and in each open session of the runbook, though the caller goes meanwhile", async () => {
    const on = machine()
    const { result } = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const { session } = yield* open
        yield* trust(session, true)
        const other = yield* open
        const hold = makeHold()
        on.database.holding.set("putSession", hold)
        const now = { startImmediately: true }
        const saving = yield* Effect.forkChild(
          engine.renameSession({ session, name: sessionName("renamed") }),
          now,
        )
        yield* Deferred.await(hold.reached)
        const forgetting = yield* Effect.forkChild(engine.forgetTrust({ session }), now)
        const gone = yield* Effect.forkChild(Fiber.interrupt(forgetting), now)
        yield* Deferred.succeed(hold.release, undefined)
        yield* Fiber.join(gone)
        yield* Fiber.join(saving)
        return { session: yield* trustOf(session), other: yield* trustOf(other.session) }
      }),
    )
    const hash = result.session.hash
    expect(result).toEqual({ session: { trusted: true, hash }, other: { trusted: true, hash } })
    expect(on.database.rememberedTrust()).toEqual([])
    expect(on.database.sessions().map(({ trusted }) => trusted._tag)).toEqual(["None", "None"])
  })

  it("opens a session as one nobody trusted when the trust is forgotten while it opens, and the next as it is trusted", async () => {
    const on = machine()
    const { result } = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const { session } = yield* open
        yield* trust(session, true)
        const hold = makeHold()
        on.database.holding.set("putSession", hold)
        const opening = yield* Effect.forkChild(open, { startImmediately: true })
        yield* Deferred.await(hold.reached)
        on.database.holding.delete("putSession")
        yield* engine.forgetTrust({ session })
        yield* Deferred.succeed(hold.release, undefined)
        const during = yield* Fiber.join(opening)
        const asked = yield* trustOf(during.session)
        const saved = on.database.sessions().map(({ trusted }) => trusted._tag)
        yield* trust(during.session)
        const trustedThen = yield* trustOf(during.session)
        yield* trust(session, true)
        return { asked, saved, trustedThen, next: (yield* open).trust }
      }),
    )
    const hash = result.asked.hash
    expect(result).toEqual({
      asked: { trusted: false, hash },
      saved: ["None", "None"],
      trustedThen: { trusted: true, hash },
      next: { trusted: true, hash, remembered: true },
    })
  })

  it("resumes a saved session untrusted when the trust is forgotten while it opens", async () => {
    const on = machine()
    const held: { read?: Hold } = {}
    const files = testFileSystem(on.files, ["/rb"])
    const { result } = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const first = yield* open
        const second = yield* open
        yield* trust(first.session, true)
        yield* trust(second.session, true)
        yield* engine.closeSession({ session: second.session })
        const hold = makeHold()
        held.read = hold
        const opening = yield* Effect.forkChild(engine.resumeSession({ session: second.session }), {
          startImmediately: true,
        })
        yield* Deferred.await(hold.reached)
        delete held.read
        yield* engine.forgetTrust({ session: first.session })
        yield* Deferred.succeed(hold.release, undefined)
        yield* Fiber.join(opening)
        return yield* trustOf(second.session)
      }),
      "person",
      {
        ...files,
        readFileUpTo: (...args) =>
          Effect.suspend(() => {
            const hold = held.read
            if (hold === undefined) return files.readFileUpTo(...args)
            return Deferred.succeed(hold.reached, undefined).pipe(
              Effect.andThen(Deferred.await(hold.release)),
              Effect.andThen(files.readFileUpTo(...args)),
            )
          }),
      },
    )
    expect(result).toEqual({ trusted: false, hash: result.hash })
    expect(on.database.sessions().map(({ trusted }) => trusted._tag)).toEqual(["None", "None"])
  })

  it("asks again in every saved session once the trust is forgotten, though the caller of an opening goes meanwhile", async () => {
    const on = machine()
    // Holds the settings read that the opening session's trust starts with.
    const gate: { hold?: Hold; opening?: Effect.Effect<boolean> } = {}
    const settings = Layer.effect(
      SettingsStore,
      Effect.map(SettingsStore, (store) => ({
        ...store,
        get: Effect.gen(function* () {
          const hold = gate.hold
          if (hold !== undefined && (yield* gate.opening!)) {
            delete gate.hold
            yield* Deferred.succeed(hold.reached, undefined)
            yield* Deferred.await(hold.release)
          }
          return yield* store.get
        }),
      })),
    ).pipe(Layer.provide(testSettingsStore({ agentAccess: true })))
    await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const { session } = yield* open
        yield* trust(session, true)
        const hold = makeHold()
        gate.opening = Effect.map(engine.listSessions, (sessions) => sessions.length === 2)
        gate.hold = hold
        const now = { startImmediately: true }
        const opening = yield* Effect.forkChild(open, now)
        yield* Deferred.await(hold.reached)
        yield* engine.forgetTrust({ session })
        const gone = yield* Effect.forkChild(Fiber.interrupt(opening), now)
        yield* Deferred.succeed(hold.release, undefined)
        yield* Fiber.join(gone)
      }),
      "person",
      undefined,
      settings,
    )
    expect(on.database.sessions().map(({ trusted }) => trusted._tag)).toEqual(["None", "None"])
  })

  it("starts a sign-in's look for a trust whose caller goes while it is saved", async () => {
    const on = machine()
    on.files[RUNBOOK] = '<CloudLogin id="login" detect={false} />\n'
    const { result } = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const { session } = yield* open
        const hold = makeHold()
        on.database.holding.set("putSession", hold)
        const now = { startImmediately: true }
        const trusting = yield* Effect.forkChild(trust(session), now)
        yield* Deferred.await(hold.reached)
        const gone = yield* Effect.forkChild(Fiber.interrupt(trusting), now)
        on.database.holding.delete("putSession")
        yield* Deferred.succeed(hold.release, undefined)
        yield* Fiber.join(gone)
        yield* settle
        const view = yield* engine.getBlock({ session, block: blockId("login") })
        return asCredential(view).credential?._tag
      }),
    )
    expect(result).not.toBe("Detecting")
    expect(on.calls.length).toBeGreaterThan(0)
  })

  it("says in every open session that a trust is remembered, though the caller goes meanwhile", async () => {
    const on = machine()
    const { result } = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const sessions = [(yield* open).session, (yield* open).session, (yield* open).session]
        const [first, second] = sessions
        for (const session of sessions) yield* trust(session)
        const hold = makeHold()
        on.database.holding.set("putSession", hold)
        const now = { startImmediately: true }
        const saving = yield* Effect.forkChild(
          engine.renameSession({ session: second!, name: sessionName("renamed") }),
          now,
        )
        yield* Deferred.await(hold.reached)
        on.database.holding.delete("putSession")
        const remembering = yield* Effect.forkChild(trust(first!, true), now)
        yield* settle
        const gone = yield* Effect.forkChild(Fiber.interrupt(remembering), now)
        yield* Deferred.succeed(hold.release, undefined)
        yield* Fiber.join(gone)
        yield* Fiber.join(saving)
        return yield* Effect.forEach(sessions, trustOf)
      }),
    )
    expect(result.map((shown) => shown.trusted && shown.remembered)).toEqual([true, true, true])
  })

  it("comes back trusted when the person trusted the session again after the runbook's trust was forgotten", async () => {
    const on = machine()
    const saved = () => on.database.sessions().map(({ trusted }) => trusted._tag)
    const { result: first } = await start(
      on,
      Effect.gen(function* () {
        const { session } = yield* open
        yield* trust(session)
        yield* (yield* Engine).forgetTrust({ session })
        const forgotten = saved()
        yield* trust(session)
        return { session, forgotten }
      }),
    )
    expect(first.forgotten).toEqual(["None"])
    expect(saved()).toEqual(["Some"])
    const { result: again } = await start(on, open)
    expect(again.session).toBe(first.session)
    expect(again.trust).toEqual({ trusted: true, hash: again.trust.hash })
  })

  it("keeps a session trusted when the database refuses to remember, its trust not remembered, and says why", async () => {
    const on = machine()
    on.database.failing.add("putRememberedTrust")
    const { result, warnings } = await start(
      on,
      Effect.gen(function* () {
        const { session } = yield* open
        return { trusted: yield* trust(session, true), trust: yield* trustOf(session) }
      }),
    )
    expect(result).toEqual({
      trusted: { _tag: "Trusted" },
      trust: { trusted: true, hash: result.trust.hash },
    })
    expect(warnings).toEqual(["The session store could not putRememberedTrust: disk error"])
  })

  it("forgets nothing when the database refuses, and says why", async () => {
    const on = machine()
    const { result } = await start(
      on,
      Effect.gen(function* () {
        const { session } = yield* open
        yield* trust(session, true)
        on.database.failing.add("forgetTrust")
        const refused = yield* Effect.flip((yield* Engine).forgetTrust({ session }))
        return { refused, trust: yield* trustOf(session) }
      }),
    )
    expect(result.refused).toMatchObject({
      _tag: "TrustNotForgotten",
      message: "The session store could not forgetTrust: disk error",
    })
    expect(result.trust).toEqual({ trusted: true, hash: result.trust.hash, remembered: true })
    expect(on.database.rememberedTrust()).toHaveLength(1)
  })

  it("trusts nothing for a remembered hash that differs from the runbook's only at its end, says it changed, and once trusted does not call it remembered", async () => {
    const on = machine()
    const row = await start(
      on,
      Effect.gen(function* () {
        const { session } = yield* open
        yield* trust(session, true)
        const [remembered] = on.database.rememberedTrust()
        yield* (yield* Engine).forgetTrust({ session })
        return remembered
      }),
    ).then(({ result }) => result)
    if (row === undefined) throw new Error("Nothing was remembered.")
    const hashes = JSON.parse(row.hashes) as { readonly combined: string }
    const end = hashes.combined.endsWith("0") ? "1" : "0"
    const combined = `${hashes.combined.slice(0, -1)}${end}`
    on.database.putRememberedTrust({ ...row, hashes: JSON.stringify({ ...hashes, combined }) })
    const { result } = await start(
      on,
      Effect.gen(function* () {
        const { session, trust: opened } = yield* open
        yield* trust(session)
        return { opened, trusted: yield* trustOf(session) }
      }),
    )
    const { hash } = result.opened
    expect(result).toEqual({
      opened: { trusted: false, hash, changed: { _tag: "Unnamed" } },
      trusted: { trusted: true, hash },
    })
  })

  it("keeps no trust until it changes for a remote runbook, whose next open is another clone: each session on it says it is remote", async () => {
    const on = machine()
    const { result } = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const launched = yield* engine.launchRunbook({ path: RUNBOOK, remote: sourceOf(RUNBOOK) })
        if (launched._tag !== "Opened") throw new Error("The remote runbook did not open.")
        const { session } = launched.session
        const trusted = yield* trust(session, true)
        const trustAfter = yield* trustOf(session)
        const next = yield* reset(session)
        return { trusted, trustAfter, listed: yield* engine.listSessions, next: next.session }
      }),
    )
    const { hash } = result.trustAfter
    expect(result.trusted).toEqual({ _tag: "Trusted" })
    expect(result.trustAfter).toEqual({ trusted: true, hash })
    expect(on.database.rememberedTrust()).toEqual([])
    expect(result.listed.map(({ session, remote }) => [session, remote])).toEqual([
      [result.next, true],
    ])
    const local = await start(
      machine(),
      Effect.gen(function* () {
        const engine = yield* Engine
        yield* engine.launchRunbook({ path: RUNBOOK })
        return yield* engine.listSessions
      }),
    )
    expect(local.result.map((summary) => "remote" in summary)).toEqual([false])
  })

  it("keeps the 256 remote runbooks opened last, the one opened first going past them", async () => {
    const on = machine()
    const clones = Array.from({ length: 257 }, (_, n) => `/rb/clone${n}.mdx`)
    for (const clone of clones) on.files[clone] = "# Remote\n"
    const [first = "", second = ""] = clones
    const last = clones.at(-1) ?? ""
    const launch = (clone: string, remote?: string) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const launched = yield* engine.launchRunbook({
          path: clone,
          ...(remote === undefined ? {} : { remote }),
        })
        if (launched._tag !== "Opened") throw new Error(`${clone} did not open.`)
        const [listed] = yield* engine.listSessions
        yield* engine.closeSession({ session: launched.session.session })
        return listed?.remote === true
      })
    const { result } = await start(
      on,
      Effect.gen(function* () {
        for (const clone of [second, ...clones]) yield* launch(clone, sourceOf(clone))
        return yield* Effect.forEach([first, second, last], (clone) =>
          Effect.map(launch(clone), (remote) => [clone, remote] as const),
        )
      }),
    )
    expect(result).toEqual([
      [first, false],
      [second, true],
      [last, true],
    ])
  })

  it("keeps a remote runbook remote while a session on it is open, however many remote runbooks were launched since: trusting it remembers nothing", async () => {
    const on = machine()
    const others = Array.from({ length: 257 }, (_, n) => `/rb/clone${n}.mdx`)
    for (const clone of others) on.files[clone] = "# Remote\n"
    const { result } = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const launch = (path: string) =>
          Effect.gen(function* () {
            const launched = yield* engine.launchRunbook({ path, remote: sourceOf(path) })
            if (launched._tag !== "Opened") throw new Error(`${path} did not open.`)
            return launched.session.session
          })
        const first = yield* launch(RUNBOOK)
        for (const clone of others) yield* engine.closeSession({ session: yield* launch(clone) })
        const listed = yield* engine.listSessions
        const trusted = yield* trust(first, true)
        return { first, listed, trusted }
      }),
    )
    expect(result.listed.map(({ session, remote }) => [session, remote])).toEqual([
      [result.first, true],
    ])
    expect(result.trusted).toEqual({ _tag: "Trusted" })
    expect(on.database.rememberedTrust()).toEqual([])
  })

  it("keeps every remote runbook that has a session open, past the bound, the last launched among them", async () => {
    const on = machine()
    const clones = Array.from({ length: 258 }, (_, n) => `/rb/clone${n}.mdx`)
    for (const clone of clones) on.files[clone] = "# Remote\n"
    const { result } = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        for (const path of clones) yield* engine.launchRunbook({ path, remote: sourceOf(path) })
        return yield* engine.listSessions
      }),
    )
    expect(result.map(({ path, remote }) => [path, remote])).toEqual(
      clones.map((path) => [path, true]),
    )
  })

  it("trusts nothing for a remembered trust it can't read, and says why", async () => {
    const on = machine()
    on.database.putRememberedTrust({ runbook: RUNBOOK, hashes: "{", at: 0 })
    const { result, warnings } = await start(on, open)
    expect(result.trust).toEqual({ trusted: false, hash: result.trust.hash })
    expect(warnings).toEqual([
      `The trust remembered for ${RUNBOOK} could not be read, so it trusts nothing: opening the runbook asks again.`,
    ])
  })

  it("remembers nothing new when the person takes a changed script with Reload: the session stays trusted, no longer remembered, and a new one asks", async () => {
    const on = machine()
    const { result } = await start(
      on,
      Effect.gen(function* () {
        const engine = yield* Engine
        const { session } = yield* open
        yield* trust(session, true)
        const before = on.database.rememberedTrust()
        yield* (yield* FileSystem).writeFile("/rb/deploy.sh", "echo deploy v2\n")
        yield* (yield* RunbookReloads).filesChanged(session, [toPath("deploy.sh")])
        const shown = (yield* engine.getBlock({ session, block: blockId("deploy") })).filesOnDisk
        if (shown === undefined) throw new Error("deploy shows no files on disk")
        const reloaded = yield* engine.reloadFiles({
          session,
          block: blockId("deploy"),
          hash: shown.hash,
        })
        const after = yield* trustOf(session)
        const next = yield* reset(session)
        return { before, reloaded, after, next: next.trust }
      }),
    )
    expect(result.reloaded).toEqual({ _tag: "Reloaded" })
    expect(on.database.rememberedTrust()).toEqual(result.before)
    expect(result.after).toEqual({ trusted: true, hash: result.after.hash })
    expect(result.next).toEqual({
      trusted: false,
      hash: result.after.hash,
      changed: named([["deploy.sh", "changed"]]),
    })
  })

  it("asks again when a person's View > Reload reads the runbook changed, naming what changed since the trust it remembers", async () => {
    const on = machine()
    const { result } = await start(
      on,
      Effect.gen(function* () {
        const { session } = yield* open
        yield* trust(session, true)
        const unchanged = yield* (yield* RunbookReloads).reload(session, "read", "reread")
        const kept = yield* trustOf(session)
        yield* (yield* FileSystem).writeFile(RUNBOOK, `${FILES[RUNBOOK]}\n\nEdited.`)
        yield* (yield* RunbookReloads).reload(session, "read", "reread")
        return { unchanged, kept, asked: yield* trustOf(session) }
      }),
    )
    expect(result.unchanged).toEqual({ _tag: "Unchanged" })
    expect(result.kept).toEqual({ trusted: true, hash: result.kept.hash, remembered: true })
    expect(result.asked).toEqual({
      trusted: false,
      hash: result.asked.hash,
      changed: named([["runbook.mdx", "changed"]]),
    })
    expect(result.asked.hash).not.toEqual(result.kept.hash)
  })

  it("keeps a session trusted, and says so as remembered, when a person's View > Reload reads the runbook back to the trust it remembers", async () => {
    const on = machine()
    const { result } = await start(
      on,
      Effect.gen(function* () {
        const files = yield* FileSystem
        const { session } = yield* open
        yield* trust(session, true)
        const remembered = yield* trustOf(session)
        yield* files.writeFile(RUNBOOK, `${FILES[RUNBOOK]}\n\nEdited.`)
        yield* (yield* RunbookReloads).reload(session, "read", "watcher")
        const edited = yield* trustOf(session)
        yield* files.writeFile(RUNBOOK, FILES[RUNBOOK])
        yield* (yield* RunbookReloads).reload(session, "read", "reread")
        return { remembered, edited, back: yield* trustOf(session) }
      }),
    )
    expect(result.edited).toEqual({ trusted: true, hash: result.edited.hash })
    expect(result.back).toEqual(result.remembered)
    expect(result.back).toEqual({ trusted: true, hash: result.back.hash, remembered: true })
  })

  it.each([
    ["chosen", "View > Reload", "a new script", false, false],
    ["chosen", "View > Reload", "the script it remembers", true, true],
    ["chosen", "View > Reload", "a script it can't read", true, true],
    ["chosen", "the watcher", "a new script", true, false],
    ["chosen", "the watcher", "the script it remembers", true, false],
    ["chosen", "the watcher", "a script it can't read", true, false],
    ["chosen", "Reload script", "a new script", true, true],
    ["chosen", "Reload script", "the script it remembers", true, true],
    ["chosen", "Reload script", "a script it can't read", true, true],
    ["kept by the watcher", "View > Reload", "a new script", false, false],
    ["kept by the watcher", "View > Reload", "the script it remembers", true, true],
    ["kept by the watcher", "View > Reload", "a script it can't read", true, false],
    ["kept by the watcher", "the watcher", "a new script", true, false],
    ["kept by the watcher", "the watcher", "the script it remembers", true, false],
    ["kept by the watcher", "the watcher", "a script it can't read", true, false],
    ["kept by the watcher", "Reload script", "a new script", true, false],
    ["kept by the watcher", "Reload script", "the script it remembers", true, false],
    ["kept by the watcher", "Reload script", "a script it can't read", true, false],
    ["asked for", "View > Reload", "a new script", false, false],
    ["asked for", "View > Reload", "the script it remembers", false, false],
    ["asked for", "View > Reload", "a script it can't read", false, false],
    ["asked for", "the watcher", "a new script", false, false],
    ["asked for", "the watcher", "the script it remembers", false, false],
    ["asked for", "the watcher", "a script it can't read", false, false],
    ["asked for", "Reload script", "a new script", false, false],
    ["asked for", "Reload script", "the script it remembers", false, false],
    ["asked for", "Reload script", "a script it can't read", false, false],
    ["chosen", "the watcher", "nothing new", true, true],
    ["chosen", "Reload script after a refused View > Reload", "a new script", true, true],
  ] as const)(
    "goes by who reloads and what they find: trust %s, %s, %s: trusted %p, saved with the next script a person takes %p",
    async (before, by, finds, trusted, saved) => {
      const on = machine()
      delete on.files["/rb/deploy.sh"]
      const { result } = await start(
        on,
        Effect.gen(function* () {
          const engine = yield* Engine
          const files = yield* FileSystem
          const reloads = yield* RunbookReloads
          const { session } = yield* open
          const check = (text: string) => files.writeFile("/rb/check.sh", text)
          const takeScript = (id: "check" | "deploy") =>
            Effect.gen(function* () {
              yield* reloads.filesChanged(session, [toPath(`${id}.sh`)])
              const target = { session, block: blockId(id) }
              const shown = (yield* engine.getBlock(target)).filesOnDisk
              if (shown === undefined) throw new Error(`${id} shows no files on disk`)
              return yield* engine.reloadFiles({ ...target, hash: shown.hash })
            })
          yield* trust(session, true)
          yield* check("echo v2\n")
          yield* reloads.reload(session, "read", before === "asked for" ? "reread" : "watcher")
          if (before === "chosen") yield* trust(session)

          if (by === "Reload script after a refused View > Reload") {
            yield* files.writeFile(RUNBOOK, '<div title="unclosed"')
            const refused = yield* reloads.reload(session, "read", "reread")
            expect(refused._tag).toBe("Invalid")
          }
          if (finds === "the script it remembers") yield* check(FILES["/rb/check.sh"])
          if (finds === "a new script") yield* check("echo v3\n")
          if (finds === "a script it can't read")
            yield* files.writeFile("/rb/deploy.sh", "x".repeat(1024 * 1024 + 1))
          const reloaded = yield* by === "View > Reload" || by === "the watcher"
            ? reloads.reload(session, "read", by === "the watcher" ? "watcher" : "reread")
            : takeScript(finds === "a script it can't read" ? "deploy" : "check")
          const after = yield* trustOf(session)
          yield* check("echo v4\n")
          yield* takeScript("check")
          return { reloaded, after, next: yield* trustOf(session) }
        }),
      )
      expect(result.reloaded._tag).toBe(finds === "nothing new" ? "Unchanged" : "Reloaded")
      expect([result.after.trusted, result.next.trusted]).toEqual([trusted, trusted])
      expect(savedTrustIs(on, result.next.hash)).toBe(saved)
    },
  )

  it("keeps trust through a watcher's reload of the change a person's View > Reload asks again for", async () => {
    const reloaded = (by: "watcher" | "reread") =>
      start(
        machine(),
        Effect.gen(function* () {
          const { session } = yield* open
          yield* trust(session)
          yield* (yield* FileSystem).writeFile(RUNBOOK, `${FILES[RUNBOOK]}\n\nEdited.`)
          yield* (yield* RunbookReloads).reload(session, "read", by)
          return yield* trustOf(session)
        }),
      )
    const watched = (await reloaded("watcher")).result
    const reread = (await reloaded("reread")).result
    expect(watched).toEqual({ trusted: true, hash: watched.hash })
    expect(reread).toEqual({ trusted: false, hash: watched.hash })
  })

  it("keeps a session trusted through a watcher's reload, no longer remembered: the person has not read what it took", async () => {
    const on = machine()
    const { result } = await start(
      on,
      Effect.gen(function* () {
        const { session } = yield* open
        yield* trust(session, true)
        yield* (yield* FileSystem).writeFile(RUNBOOK, `${FILES[RUNBOOK]}\n\nEdited.`)
        yield* (yield* RunbookReloads).reload(session, "read", "watcher")
        return yield* trustOf(session)
      }),
    )
    expect(result).toEqual({ trusted: true, hash: result.hash })
  })
})

describe("what changed since a person trusted a runbook until it changed", () => {
  const hashes = (
    runbook: string,
    files: Readonly<Record<string, string>>,
    combined: string,
  ): DocumentHash => ({
    runbook: hashOf(runbook),
    files: Object.fromEntries(
      Object.entries(files).map(([path, digit]) => [toPath(path), hashOf(digit)]),
    ),
    combined: hashOf(combined),
  })

  it(`names the first ${LIMITS.maxTrustChanges} in path order, the runbook first, and counts the rest`, () => {
    const count = LIMITS.maxTrustChanges + 3
    const names = Array.from({ length: count }, (_, n) => `s${String(n).padStart(2, "0")}.sh`)
    const held = [...names].reverse()
    const then = hashes("a", Object.fromEntries(held.map((name) => [name, "1"])), "c")
    const now = hashes("b", Object.fromEntries(held.map((name) => [name, "2"])), "d")
    expect(trustChangesOf(RUNBOOK, then, now)).toEqual(
      named(
        [
          ["runbook.mdx", "changed"],
          ...names.slice(0, LIMITS.maxTrustChanges - 1).map((path) => [path, "changed"] as const),
        ],
        count + 1 - LIMITS.maxTrustChanges,
      ),
    )
  })

  it("says a file named as a member of every object was added or removed, not changed", () => {
    const none = hashes("a", {}, "c")
    const some = hashes("a", { constructor: "1", toString: "2" }, "d")
    const paths = ["constructor", "toString"]
    expect(trustChangesOf(RUNBOOK, none, some)).toEqual(
      named(paths.map((path) => [path, "added"] as const)),
    )
    expect(trustChangesOf(RUNBOOK, some, none)).toEqual(
      named(paths.map((path) => [path, "removed"] as const)),
    )
  })

  it(`names each path as one line, each invisible character, tab and line break marked, cut to ${LIMITS.maxTrustChangePathChars} characters but never inside a mark`, () => {
    const max = LIMITS.maxTrustChangePathChars
    const files = {
      "a\u200bb.sh": "1",
      "deploy\u202efdp.sh": "1",
      "two\tparts\n.sh": "1",
      [`${"x".repeat(100_000)}.sh`]: "1",
      [`${"y".repeat(max - 5)}\u202e${"y".repeat(10)}.sh`]: "1",
    }
    const then = hashes("a", files, "c")
    const now = hashes("b", Object.fromEntries(Object.keys(files).map((key) => [key, "2"])), "d")
    expect(trustChangesOf("/rb/run\u202ebook.mdx", then, now)).toEqual({
      _tag: "Named",
      files: [
        { path: "run[U+202E]book.mdx", change: "changed" },
        { path: "a[U+200B]b.sh", change: "changed" },
        { path: "deploy[U+202E]fdp.sh", change: "changed" },
        { path: "two[U+0009]parts[U+000A].sh", change: "changed" },
        { path: `${"x".repeat(max - 1)}…`, change: "changed" },
        { path: `${"y".repeat(max - 5)}…`, change: "changed" },
      ],
      more: 0,
    })
  })

  it(`names a path of exactly ${LIMITS.maxTrustChangePathChars} characters whole, and cuts one a character longer`, () => {
    const max = LIMITS.maxTrustChangePathChars
    const files = { ["a".repeat(max)]: "1", ["b".repeat(max + 1)]: "1" }
    const then = hashes("a", files, "c")
    const now = hashes("a", Object.fromEntries(Object.keys(files).map((key) => [key, "2"])), "d")
    expect(trustChangesOf(RUNBOOK, then, now)).toEqual(
      named([
        ["a".repeat(max), "changed"],
        [`${"b".repeat(max - 1)}…`, "changed"],
      ]),
    )
  })

  it("can't name a file when only the hash of them all changed", () => {
    const then = hashes("a", { "deploy.sh": "1" }, "c")
    expect(trustChangesOf(RUNBOOK, then, { ...then, combined: hashOf("f") })).toEqual({
      _tag: "Unnamed",
    })
  })
})
