import { describe, expect, expectTypeOf, it } from "bun:test"
import { Cause, Context, DateTime, Effect, Exit, Layer, Option, Schema, Stream } from "effect"
import { Rpc, type RpcClient, RpcTest } from "effect/rpc"
import {
  BlockId,
  type Instruction as ContractInstruction,
  RunbookPath,
  type ScriptSource,
} from "@runbooks/blocks-core/contract"
import { LengthRule, MAX_VALUE_DEPTH } from "@runbooks/blocks-core/form"
import { type CredentialAction, type CredentialStateTag } from "../credential/lifecycle.ts"
import { TRANSITIONS } from "./credentialMachine.ts"
import { ConfigError } from "../document/configError.ts"
import { ContentHash } from "../document/contentHash.ts"
import {
  CliInstallError,
  MarkdownNotPreviewed,
  PickPathError,
  PreviewFailed,
  RemoteSourceError,
} from "../errors/index.ts"
import { LookupFailed } from "@runbooks/blocks-core/contract"
import { RUNBOOK_FILE_LIMITS } from "../document/files.ts"
import { MarkdownRefusal } from "../document/tree.ts"
import { scripts as scriptTask } from "../domain/exec/scriptTask.ts"
import { MAX_SETTINGS_BYTES } from "../services/SettingsFile.ts"
import { jsonAround } from "../test-utils/jsonAround.ts"
import { RUN_ENV_LIMITS } from "./envLimits.ts"
import {
  ActResult,
  AgentAccessMiddleware,
  APPROVED_CREDENTIAL_ACTIONS,
  Approval,
  ApprovalId,
  BASELINE_MCP_TOOLS,
  type BlockSummary,
  BlockView,
  CancelBlock,
  Caller,
  CallerMiddleware,
  ChangeSettings,
  CloseSession,
  DocumentBlock,
  DocumentView,
  type EngineCommand,
  EngineEvent,
  EngineProtocol,
  EventEnvelope,
  EnvVariable,
  EventPage,
  Events,
  FieldView,
  GeneratedFiles,
  GeneratedFolderUnreadable,
  GetGeneratedFiles,
  GetRepositories,
  GetRepositoryChanges,
  GetRepositoryFile,
  GetRepositoryFolder,
  GetRepositoryInfo,
  GetScriptFiles,
  GetNextFiles,
  type Instruction,
  Lookup,
  LookupRefused,
  ReviewGeneratedFiles,
  type FileChange,
  Forbidden,
  type ForbiddenReason,
  HIDDEN_LIMITS,
  InvisibleCharacter,
  LaunchResult,
  LaunchRunbook,
  GetSessionFolder,
  InstallCli,
  LaunchNotice,
  LIMITS,
  ListSavedSessions,
  NEVER_WAITING_CREDENTIAL_ACTIONS,
  NEXT_FILE_UNREADABLE,
  NextRun,
  NextRunScript,
  NextRunVersion,
  NextFiles,
  NextFilesState,
  NextFilesVersion,
  NoNextFiles,
  NoRepository,
  OpenFromUrl,
  Page,
  PickedPath,
  PickPath,
  OpenSession,
  PreviewMarkdown,
  QuestionView,
  type Origin,
  PERSON_ONLY,
  PersonOnlyMiddleware,
  ReadEvents,
  ReloadFiles,
  Refusal,
  ReloadFilesResult,
  DeleteResult,
  DeleteSavedSession,
  RenameResult,
  RenameSession,
  RepositoryChanges,
  RepositoryUnreadable,
  ResetSession,
  ResumeResult,
  ResumeSession,
  SavedSessions,
  RunBlock,
  AcceptNextFiles,
  KeepNextFiles,
  RunId,
  ReferenceState,
  type EnteredValue,
  EnterOutputs,
  RunResult,
  ScriptFiles,
  SessionFolder,
  SessionId,
  SessionName,
  SessionsUnreadable,
  SessionSummary,
  SessionView,
  SetValues,
  ShownView,
  Settings,
  SettingsView,
  shownSession,
  GetLaunchNotice,
  TrustChanges,
  TrustSession,
  TrustState,
  UnknownSequence,
  UnknownSession,
  type ViewDataView,
  WaitForBlock,
  WINDOW_COMMANDS,
  WindowCommandSent,
  type WatchMode,
  CredentialApproval,
  RunApproval,
  type RunbookOnDisk,
} from "./protocol.ts"

const session = Schema.decodeUnknownSync(SessionId)("00000000-0000-7000-8000-000000000001")
const blockId = Schema.decodeUnknownSync(BlockId)
const sessionName = Schema.decodeSync(SessionName)

const STRICT = { onExcessProperty: "error" } as const

const noteOf = (text: string) => ({ note: text })

const OTHER_THAN_TASK = [
  { class: "display", step: false, effects: [] },
  { class: "form", step: true, effects: [] },
  { class: "credential", step: true, effects: [] },
] as const

const idle = { _tag: "Idle" } as const

const taskView = (view: BlockView) => {
  if (view.class !== "task") throw new Error(`Expected a task's view, got a ${view.class} block's.`)
  return view
}

const formView = (view: BlockView) => {
  if (view.class !== "form") throw new Error(`Expected a form's view, got a ${view.class} block's.`)
  return view
}

const greet = Schema.decodeUnknownSync(BlockId)("greet")
const config = Schema.decodeUnknownSync(BlockId)("config")
const hash = Schema.decodeUnknownSync(ContentHash)(`sha256:${"a".repeat(64)}`)
const at = DateTime.makeUnsafe("2026-11-24T12:00:00Z")

const unused = () => Effect.die("not used in this test")

const Handlers = EngineProtocol.toLayer({
  OpenSession: unused,
  CloseSession: unused,
  ListSessions: unused,
  GetSession: unused,
  GetDocument: unused,
  TrustSession: () =>
    Effect.gen(function* () {
      const { origin } = yield* Caller
      if (origin === "agent")
        return yield* new Forbidden({ command: "TrustSession", origin, reason: "personOnly" })
      return { _tag: "Trusted" as const }
    }),
  ForgetTrust: unused,
  RenameSession: unused,
  ListSavedSessions: unused,
  LaunchRunbook: unused,
  CheckLaunch: unused,
  GetSessionFolder: unused,
  OpenSessionFolder: unused,
  ShowRunbookFile: unused,
  ResumeSession: unused,
  ResetSession: unused,
  DeleteSavedSession: unused,
  ReadEvents: unused,
  Events: () =>
    Stream.make(
      {
        session,
        sequence: 0,
        at,
        event: { _tag: "TrustChanged" as const, trust: { trusted: true, hash } },
      },
      {
        session,
        sequence: 1,
        at,
        event: {
          _tag: "BlockStatusChanged" as const,
          block: greet,
          status: { _tag: "Running" as const },
        },
      },
    ),
  GetBlock: unused,
  GetScriptFiles: unused,
  GetNextFiles: unused,
  GetGeneratedFiles: unused,
  ReviewGeneratedFiles: unused,
  GetRepositories: unused,
  GetRepositoryChanges: unused,
  GetRepositoryInfo: unused,
  GetRepositoryFolder: unused,
  GetRepositoryFile: unused,
  Lookup: unused,
  Suggest: unused,
  PreviewMarkdown: unused,
  SetValues: unused,
  EnterOutputs: unused,
  MarkDone: unused,
  TickItem: unused,
  ConfirmValues: unused,
  AcceptNextFiles: unused,
  KeepNextFiles: unused,
  RunBlock: ({ session: id }) =>
    id === session
      ? Effect.succeed({
          _tag: "Refused" as const,
          reason: {
            _tag: "NeedsReview" as const,
            form: config,
            fields: [],
            unreviewed: ["Name"] as const,
          },
        })
      : Effect.fail(new UnknownSession({ session: id })),
  CancelBlock: unused,
  ResetBlock: unused,
  ReloadFiles: unused,
  WaitForBlock: unused,
  GetOutputs: unused,
  ActOnCredential: unused,
  ResolveApproval: unused,
  GetSettings: unused,
  ChangeSettings: unused,
  HideInRunbook: unused,
  WatchSettings: () => Stream.die("not used in this test"),
  WatchAgentListener: () => Stream.die("not used in this test"),
  WatchLoginPath: () => Stream.die("not used in this test"),
  SendWindowCommand: unused,
  WatchWindowCommands: () => Stream.die("not used in this test"),
  SendAppCommand: unused,
  WatchAppCommands: () => Stream.die("not used in this test"),
  OpenFromUrl: unused,
  InstallCli: unused,
  PickPath: unused,
  GetCustomCa: unused,
  GetCliState: unused,
  GetLaunchNotice: unused,
})

const callerIs = (origin: Origin) =>
  Layer.succeed(CallerMiddleware)((effect) => Effect.provideService(effect, Caller, { origin }))

const everyoneThrough = Layer.merge(
  Layer.succeed(AgentAccessMiddleware)((effect) => effect),
  Layer.succeed(PersonOnlyMiddleware)((effect) => effect),
)

const withClient = <A, E>(
  origin: Origin,
  use: (client: RpcClient.RpcClient<EngineCommand>) => Effect.Effect<A, E>,
) =>
  Effect.runPromise(
    RpcTest.makeClient(EngineProtocol).pipe(
      Effect.flatMap(use),
      Effect.scoped,
      Effect.provide(Layer.mergeAll(Handlers, callerIs(origin), everyoneThrough)),
    ),
  )

describe("the session the window shows", () => {
  const opened = (id: string, openedBy: "person" | "agent") =>
    Schema.decodeUnknownSync(SessionSummary)({
      session: `00000000-0000-7000-8000-00000000000${id}`,
      name: id,
      path: `/rb/${id}/runbook.mdx`,
      blocks: 0,
      openedBy,
    })

  it("is the last one a person opened, past any an agent opened since", () => {
    const sessions = [opened("1", "person"), opened("2", "person"), opened("3", "agent")]
    expect(shownSession(sessions)?.name).toBe(sessionName("2"))
    expect(shownSession([...sessions, opened("4", "person")])?.name).toBe(sessionName("4"))
  })

  it("is none while a person opened none", () => {
    expect(shownSession([])).toBeUndefined()
    expect(shownSession([opened("1", "agent")])).toBeUndefined()
  })
})

describe("engine protocol", () => {
  it("refuses a run as blocked only with at least one blocker", () => {
    expect(() => Schema.decodeUnknownSync(Refusal)({ _tag: "Blocked", by: [] })).toThrow(
      /at \["by"\]/,
    )
    expect(
      Schema.decodeUnknownSync(Refusal)({ _tag: "Blocked", by: [{ _tag: "Untrusted" }] }),
    ).toEqual({ _tag: "Blocked", by: [{ _tag: "Untrusted" }] })
  })

  it("decodes a command on arrival and names the field that is wrong", () => {
    expect(() =>
      Schema.decodeUnknownSync(RunBlock.payloadSchema)({
        session: "00000000-0000-7000-8000-000000000001",
        block: 5,
      }),
    ).toThrow(/at \["block"\]/)
    expect(() =>
      Schema.decodeUnknownSync(WaitForBlock.payloadSchema)({
        session: "00000000-0000-7000-8000-000000000001",
        block: "greet",
        timeoutMillis: 600_000,
      }),
    ).toThrow(/at \["timeoutMillis"\]/)
  })

  it("refuses a SetValues value nested deeper than a form's values may be, as a malformed command, not a defect", () => {
    const set = Schema.decodeUnknownExit(Schema.toCodecJson(SetValues.payloadSchema))
    let deep: unknown = "x"
    for (let level = 0; level < 10_000; level++) deep = [deep]
    const exit = set({
      session: "00000000-0000-7000-8000-000000000001",
      block: "config",
      values: { regions: deep },
    })
    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(false)
    expect(Exit.isFailure(exit) && String(Cause.squash(exit.cause))).toContain(
      `Expected a value nested at most ${MAX_VALUE_DEPTH} levels deep`,
    )
    expect(Exit.isFailure(exit) && String(Cause.squash(exit.cause))).toContain(
      'at ["values"]["regions"]',
    )
    const atBound: { regions: unknown } = { regions: "x" }
    for (let level = 0; level < MAX_VALUE_DEPTH; level++) atBound.regions = [atBound.regions]
    expect(
      Exit.isSuccess(
        set({ session: "00000000-0000-7000-8000-000000000001", block: "config", values: atBound }),
      ),
    ).toBe(true)
  })

  it("refuses a SetValues of more values, or more characters, than LIMITS says, naming the limit and quoting no value", () => {
    const set = Schema.decodeUnknownExit(Schema.toCodecJson(SetValues.payloadSchema))
    const message = (values: Record<string, unknown>) => {
      const exit = set({ session: "00000000-0000-7000-8000-000000000001", block: "config", values })
      return Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "decoded"
    }
    const many = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, "x"]))
    expect(message(many(LIMITS.maxValues))).toBe("decoded")
    expect(message(many(LIMITS.maxValues + 1))).toContain(
      `Expected at most ${LIMITS.maxValues} values, got ${LIMITS.maxValues + 1}.`,
    )

    const secret = "s3cr3t-value-never-shown"
    const fill = (chars: number) => secret + "x".repeat(chars - secret.length)
    const token = (text: string) => ({ token: text })
    const around = jsonAround(token)
    expect(message(token(fill(LIMITS.maxValuesChars - around)))).toBe("decoded")
    const over = message(token(fill(LIMITS.maxValuesChars - around + 1)))
    expect(over).toContain(`Expected values of at most ${LIMITS.maxValuesChars} characters`)
    expect(over).toContain('at ["values"]')
    expect(over).not.toContain(secret)
  })

  it("refuses an EnterOutputs of more outputs, or more characters, than LIMITS says, naming the limit and quoting no value", () => {
    const enter = Schema.decodeUnknownExit(Schema.toCodecJson(EnterOutputs.payloadSchema))
    const message = (outputs: ReadonlyArray<unknown>) => {
      const exit = enter({ session: "00000000-0000-7000-8000-000000000001", block: "use", outputs })
      return Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "decoded"
    }
    const many = (count: number) =>
      Array.from({ length: count }, (_, place) => ({
        block: "fetch",
        key: `k${place}`,
        value: place % 2 === 0 ? "x" : null,
      }))
    expect(message(many(LIMITS.maxValues))).toBe("decoded")
    expect(message(many(LIMITS.maxValues + 1))).toContain(
      `Expected at most ${LIMITS.maxValues} outputs, got ${LIMITS.maxValues + 1}.`,
    )
    const secret = "s3cr3t-output-never-shown"
    const fill = (chars: number) => secret + "x".repeat(chars - secret.length)
    const one = (text: string) => [{ block: "b", key: "k", value: text }]
    const around = jsonAround(one)
    expect(message(one(fill(LIMITS.maxValuesChars - around)))).toBe("decoded")
    const over = message(one(fill(LIMITS.maxValuesChars - around + 1)))
    expect(over).toContain(`Expected outputs of at most ${LIMITS.maxValuesChars} characters`)
    expect(over).toContain('at ["outputs"]')
    expect(over).not.toContain(secret)
    expect(message([{ block: "Not An Id", key: "k", value: "x" }])).toContain('at ["outputs"][0]')
  })

  it("refuses a SetValues of more parts, or more characters of them, than LIMITS says", () => {
    const set = Schema.decodeUnknownExit(Schema.toCodecJson(SetValues.payloadSchema))
    const message = (parts: Record<string, unknown>) => {
      const exit = set({
        session: "00000000-0000-7000-8000-000000000001",
        block: "config",
        values: {},
        parts,
      })
      return Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "decoded"
    }
    const many = (count: number) => ({
      bucket: Array.from({ length: count }, (_, place) => ({
        key: `inputs.f${place}`,
        value: place % 2 === 0 ? "x" : null,
      })),
    })
    expect(message(many(LIMITS.maxValues))).toBe("decoded")
    expect(message(many(LIMITS.maxValues + 1))).toContain(
      `Expected at most ${LIMITS.maxValues} parts, got ${LIMITS.maxValues + 1}.`,
    )
    const secret = "s3cr3t-part-never-shown"
    const fill = (chars: number) => secret + "x".repeat(chars - secret.length)
    const part = (text: string) => ({ b: [{ key: "k", value: text }] })
    const around = jsonAround(part)
    expect(message(part(fill(LIMITS.maxValuesChars - around)))).toBe("decoded")
    const over = message(part(fill(LIMITS.maxValuesChars - around + 1)))
    expect(over).toContain(`Expected parts of at most ${LIMITS.maxValuesChars} characters`)
    expect(over).toContain('at ["parts"]')
    expect(over).not.toContain(secret)
  })

  it("reads a page of events no larger than LIMITS says, waiting no longer than WaitForBlock may", () => {
    const read = Schema.decodeUnknownSync(Schema.toCodecJson(ReadEvents.payloadSchema))
    expect(read({ session: "00000000-0000-7000-8000-000000000001" })).toEqual({ session })
    expect(
      read({
        session: "00000000-0000-7000-8000-000000000001",
        after: 4,
        limit: LIMITS.maxEventPage,
        timeoutMillis: 0,
      }),
    ).toEqual({ session, after: 4, limit: LIMITS.maxEventPage, timeoutMillis: 0 })
    expect(() => read({ session: "00000000-0000-7000-8000-000000000001", limit: 0 })).toThrow(
      /at \["limit"\]/,
    )
    expect(() =>
      read({ session: "00000000-0000-7000-8000-000000000001", limit: LIMITS.maxEventPage + 1 }),
    ).toThrow(/at \["limit"\]/)
    expect(() =>
      read({
        session: "00000000-0000-7000-8000-000000000001",
        timeoutMillis: LIMITS.maxWaitMillis + 1,
      }),
    ).toThrow(/at \["timeoutMillis"\]/)
    const page = Schema.decodeUnknownSync(Schema.toCodecJson(EventPage))
    expect(page({ events: [], next: 4 })).toEqual({ events: [], next: 4 })
    const envelope = {
      session: "00000000-0000-7000-8000-000000000001",
      sequence: 5,
      at: "2026-11-28T00:00:00.000Z",
      event: { _tag: "SessionClosed" },
    }
    expect(() =>
      page({ events: Array.from({ length: LIMITS.maxEventPage + 1 }, () => envelope) }),
    ).toThrow(/at \["events"\]/)
  })

  it("takes a runbook only by an absolute path, since its folder is a root", () => {
    const open = Schema.decodeUnknownSync(OpenSession.payloadSchema)
    for (const path of ["/rb/runbook.mdx", "C:\\rb\\runbook.mdx", "C:/rb/runbook.mdx"])
      expect(open({ path })).toEqual({ path })
    for (const path of ["rb/runbook.mdx", "./runbook.mdx", "C:runbook.mdx"])
      expect(() => open({ path })).toThrow(/Expected an absolute path/)
  })

  it("opens a session watching what its mode says, one of four", () => {
    const open = Schema.decodeUnknownSync(Schema.toCodecJson(OpenSession.payloadSchema))
    const path = "/rb/runbook.mdx"
    expect(open({ path })).toEqual({ path })
    for (const watch of ["off", "notice", "runbook", "runbookAndFiles"] as const)
      expect(open({ path, watch })).toEqual({ path, watch })
    expect(() => open({ path, watch: "always" })).toThrow(/at \["watch"\]/)
    expectTypeOf<WatchMode>().toEqualTypeOf<"off" | "notice" | "runbook" | "runbookAndFiles">()
  })

  it("answers an expected outcome in the success channel and a fault as a typed error", async () => {
    const refused = await withClient("agent", (client) =>
      client.RunBlock({ session, block: greet }),
    )
    expect(refused).toEqual({
      _tag: "Refused",
      reason: { _tag: "NeedsReview", form: config, fields: [], unreviewed: ["Name"] },
    })
    const fault = await withClient("agent", (client) =>
      client
        .RunBlock({
          session: Schema.decodeUnknownSync(SessionId)("00000000-0000-7000-8000-0000000000ff"),
          block: greet,
        })
        .pipe(Effect.flip),
    )
    expect(fault._tag).toBe("UnknownSession")
  })

  it("takes the caller's origin from the transport, so an agent cannot trust a session", async () => {
    const trust = (origin: Origin) =>
      withClient(origin, (client) =>
        client.TrustSession({ session, hash }).pipe(
          Effect.map((r) => r._tag),
          Effect.catchTag("Forbidden", (e) => Effect.succeed(`Forbidden(${e.origin})`)),
        ),
      )
    expect(await trust("person")).toBe("Trusted")
    expect(await trust("agent")).toBe("Forbidden(agent)")
  })

  it("streams events in a session envelope", async () => {
    const events = await withClient("person", (client) =>
      client.Events({ session }).pipe(Stream.runCollect),
    )
    expect(Array.from(events, (e) => [e.sequence, e.event._tag])).toEqual([
      [0, "TrustChanged"],
      [1, "BlockStatusChanged"],
    ])
  })

  it("carries an event through JSON, as IPC and MCP do", () => {
    const json = Schema.toCodecJson(EventEnvelope)
    const envelope: EventEnvelope = {
      session,
      sequence: 3,
      at,
      event: {
        _tag: "OutputsPublished",
        block: greet,
        outputs: { greeting: { _tag: "Shown", value: "hi" }, token: { _tag: "Hidden" } },
      },
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(envelope)))
    expect(wire.at).toBe("2026-11-24T12:00:00.000Z")
    expect(wire.event.outputs.token).toEqual({ _tag: "Hidden" })
    expect(Schema.decodeUnknownSync(json)(wire)).toEqual(envelope)
  })

  it("says which input a blocked block waits for a value of, and the form that holds it, through JSON", () => {
    const json = Schema.toCodecJson(EventEnvelope)
    const envelope: EventEnvelope = {
      session,
      sequence: 5,
      at,
      event: {
        _tag: "BlockStatusChanged",
        block: greet,
        status: { _tag: "Blocked", by: [{ _tag: "EmptyInput", block: config, input: "tags.env" }] },
      },
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(envelope)))
    expect(wire.event.status.by).toEqual([
      { _tag: "EmptyInput", block: "config", input: "tags.env" },
    ])
    expect(Schema.decodeUnknownSync(json)(wire)).toEqual(envelope)
  })

  it("says which running block a blocked block waits for, and which of the two runs alone, through JSON", () => {
    const json = Schema.toCodecJson(EventEnvelope)
    const envelope: EventEnvelope = {
      session,
      sequence: 6,
      at,
      event: {
        _tag: "BlockStatusChanged",
        block: greet,
        status: {
          _tag: "Blocked",
          by: [
            { _tag: "Exclusive", block: config, runsAlone: "running" },
            { _tag: "Exclusive", block: config, runsAlone: "waiting" },
          ],
        },
      },
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(envelope)))
    expect(wire.event.status.by).toEqual([
      { _tag: "Exclusive", block: "config", runsAlone: "running" },
      { _tag: "Exclusive", block: "config", runsAlone: "waiting" },
    ])
    expect(Schema.decodeUnknownSync(json)(wire)).toEqual(envelope)
    expect(() =>
      Schema.decodeUnknownSync(json)({
        ...wire,
        event: {
          ...wire.event,
          status: {
            _tag: "Blocked",
            by: [{ _tag: "Exclusive", block: "config", runsAlone: "both" }],
          },
        },
      }),
    ).toThrow(/at \["event"\]\["status"\]\["by"\]\[0\]/)
  })

  it("holds a log line to 16384 characters, in an event and in a block's log page", () => {
    const json = Schema.toCodecJson(EventEnvelope)
    const run = Schema.decodeUnknownSync(RunId)("r1")
    const logged = (text: string): EventEnvelope => ({
      session,
      sequence: 4,
      at,
      event: {
        _tag: "LogLines",
        block: greet,
        run,
        offset: 0,
        lines: [{ stream: "stdout", text, at }],
      },
    })
    const longest = logged("x".repeat(16_384))
    expect(Schema.decodeUnknownSync(json)(Schema.encodeSync(json)(longest))).toEqual(longest)
    expect(JSON.stringify(Schema.encodeSync(json)(logged("hi")))).toContain(
      '"lines":[{"stream":"stdout","text":"hi","at":"2026-11-24T12:00:00.000Z"}]',
    )
    expect(() => Schema.encodeSync(json)(logged("x".repeat(16_385)))).toThrow(
      /at \["event"\]\["lines"\]\[0\]\["text"\]/,
    )
    const view = Schema.decodeUnknownSync(BlockView)
    const base = {
      block: greet,
      tag: "Run",
      class: "task",
      status: idle,
      canRun: { _tag: "Ready" },
      actions: [],
      outputs: {},
    }
    const page = (text: string) => ({
      run,
      offset: 0,
      total: 1,
      lines: [{ stream: "stderr", text, at }],
    })
    expect(
      taskView(view({ ...base, log: page("x".repeat(16_384)) })).log?.lines[0]?.text,
    ).toHaveLength(16_384)
    expect(() => view({ ...base, log: page("x".repeat(16_385)) })).toThrow(
      /at \["log"\]\["lines"\]\[0\]\["text"\]/,
    )
    expect(LIMITS.maxLogLineLength).toBe(16_384)
  })

  it("carries Events' refusal of a sequence not logged through JSON, as the typed error", () => {
    const json = Schema.toCodecJson(Rpc.exitSchema(Events))
    const refused = new UnknownSequence({ session, after: 5, next: 2 })
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(Exit.fail(refused))))
    const back = Schema.decodeUnknownSync(json)(wire)
    expect(Exit.isFailure(back) && Cause.findErrorOption(back.cause)).toEqual(Option.some(refused))
  })

  it("carries the contract's instruction, every kind of step, through JSON", () => {
    expectTypeOf<Omit<Extract<Instruction[number], { kind: "text" }>, "tree">>().toEqualTypeOf<
      Extract<ContractInstruction[number], { kind: "text" }>
    >()
    expectTypeOf<Exclude<Instruction[number], { kind: "text" }>>().toEqualTypeOf<
      Exclude<ContractInstruction[number], { kind: "text" }>
    >()
    const json = Schema.toCodecJson(BlockView)
    const view: BlockView = {
      block: greet,
      tag: "Run",
      class: "task",
      status: idle,
      canRun: { _tag: "Ready" },
      actions: [],
      outputs: {},
      instruction: [
        {
          kind: "text",
          markdown: "Run **this**:",
          tree: {
            type: "root",
            children: [
              {
                type: "paragraph",
                children: [
                  { type: "text", value: "Run " },
                  { type: "strong", children: [{ type: "text", value: "this" }] },
                  { type: "text", value: ":" },
                ],
              },
            ],
          },
        },
        { kind: "text", markdown: "Run this command:" },
        { kind: "code", language: "bash", code: "echo hi" },
        { kind: "link", label: "The docs", url: "https://docs.example.com/" },
      ],
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(view)))
    expect(Schema.decodeUnknownSync(json)(wire)).toEqual(view)
  })

  it("lists the files a block's run touched by absolute path, up to a limit it says it reached", () => {
    const view = Schema.decodeUnknownSync(BlockView)
    const base = {
      block: greet,
      tag: "Run",
      class: "task",
      status: idle,
      canRun: { _tag: "Ready" },
      actions: [],
      outputs: {},
    }
    const files: ReadonlyArray<FileChange> = [
      { path: "/work/generated/main.tf", change: "created" },
      { path: "C:\\work\\generated\\old.tf", change: "deleted" },
    ]
    expect(taskView(view({ ...base, files })).files).toEqual(files)
    expect(taskView(view({ ...base, files, filesTruncated: true })).filesTruncated).toBe(true)
    expect(() => view({ ...base, files, filesTruncated: false })).toThrow(/at \["filesTruncated"\]/)
    expect(() =>
      view({ ...base, files: [{ path: "generated/main.tf", change: "created" }] }),
    ).toThrow(/Expected an absolute path/)
    const many = Array.from({ length: LIMITS.maxRunFiles + 1 }, (_, i) => ({
      path: `/work/generated/${i}`,
      change: "created",
    }))
    expect(() => view({ ...base, files: many })).toThrow(/at \["files"\]/)
  })

  it("carries what a task's run found as JSON, up to its limit as JSON", () => {
    const json = Schema.toCodecJson(BlockView)
    const base = {
      block: "greet",
      tag: "Run",
      class: "task",
      status: idle,
      canRun: { _tag: "Ready" },
      actions: [],
      outputs: {},
    }
    const findings = { tools: [{ name: "git", status: "found", version: "2.43.0" }] }
    const view = taskView(Schema.decodeUnknownSync(json)({ ...base, findings }))
    expect(view.findings).toEqual(findings)
    expect(Schema.encodeSync(json)(view)).toEqual({ ...base, findings })
    const note = (chars: number) => ({ note: "x".repeat(chars - jsonAround(noteOf)) })
    expect(JSON.stringify(note(LIMITS.maxFindingsChars)).length).toBe(LIMITS.maxFindingsChars)
    expect(
      taskView(Schema.decodeUnknownSync(json)({ ...base, findings: note(LIMITS.maxFindingsChars) }))
        .findings,
    ).toEqual(note(LIMITS.maxFindingsChars))
    expect(() =>
      Schema.decodeUnknownSync(json)({ ...base, findings: note(LIMITS.maxFindingsChars + 1) }),
    ).toThrow(/at \["findings"\]/)
  })

  it("carries a block's notices, oldest first, at most its limit, and says when they change, through JSON", () => {
    const json = Schema.toCodecJson(BlockView)
    const base = {
      block: "greet",
      tag: "Run",
      class: "task",
      status: idle,
      canRun: { _tag: "Ready" },
      actions: [],
      outputs: {},
    }
    const notice = (n: number) => ({ heading: `Heading ${n}`, message: `Message ${n}.` })
    const notices = Array.from({ length: LIMITS.maxNotices }, (_, n) => notice(n))
    const view = taskView(Schema.decodeUnknownSync(json)({ ...base, notices }))
    expect([...(view.notices ?? [])]).toEqual(notices)
    expect(Schema.encodeSync(json)(view)).toEqual({ ...base, notices })
    expect(taskView(Schema.decodeUnknownSync(json)(base)).notices).toBeUndefined()
    for (const wrong of [[], [...notices, notice(LIMITS.maxNotices)], [{ heading: "Gone" }]])
      expect(() => Schema.decodeUnknownSync(json)({ ...base, notices: wrong })).toThrow(
        /at \["notices"\]/,
      )
    const long = "x".repeat(LIMITS.maxNoticeChars + 1)
    for (const text of ["heading", "message"] as const) {
      expect(() =>
        Schema.decodeUnknownSync(json)({ ...base, notices: [{ ...notice(0), [text]: long }] }),
      ).toThrow(new RegExp(`at \\["notices"\\]\\[0\\]\\["${text}"\\]`))
      expect(
        taskView(
          Schema.decodeUnknownSync(json)({
            ...base,
            notices: [{ ...notice(0), [text]: long.slice(1) }],
          }),
        ).notices?.[0]?.[text],
      ).toBe(long.slice(1))
    }

    const event = Schema.toCodecJson(EngineEvent)
    const changed: EngineEvent = { _tag: "NoticesChanged", block: greet }
    const sent = JSON.parse(JSON.stringify(Schema.encodeSync(event)(changed)))
    expect(sent).toEqual({ _tag: "NoticesChanged", block: "greet" })
    expect(Schema.decodeUnknownSync(event)(sent)).toEqual(changed)
  })

  it("says how the files a block names changed on disk, within a limit it says it reached, through JSON", () => {
    const json = Schema.toCodecJson(BlockView)
    const base = {
      block: "greet",
      tag: "Run",
      class: "task",
      status: idle,
      canRun: { _tag: "Ready" },
      actions: [],
      outputs: {},
    }
    const line = (kind: string, text: string) => ({ kind, text })
    const onDisk = {
      hash: `sha256:${"a".repeat(64)}`,
      files: [
        {
          _tag: "Changed",
          path: "greet.sh",
          change: "modified",
          hunks: [
            {
              heldLine: 1,
              diskLine: 1,
              lines: [
                line("context", "#!/bin/bash"),
                line("deletion", "echo script-before"),
                line("addition", "echo script-after"),
              ],
            },
          ],
        },
        {
          _tag: "Changed",
          path: "templates/main.tf",
          change: "created",
          hunks: [{ heldLine: 1, diskLine: 1, lines: [line("addition", 'resource "x" {}')] }],
        },
        { _tag: "Changed", path: "templates/old.tf", change: "deleted", hunks: [] },
        { _tag: "Unreadable", path: "templates/big.bin", reason: "It is over 1048576 bytes." },
      ],
    }
    const view = Schema.decodeUnknownSync(json)({ ...base, filesOnDisk: onDisk })
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(view)))
    expect(wire.filesOnDisk).toEqual(onDisk)
    expect(Schema.decodeUnknownSync(json)(wire)).toEqual(view)

    const shown = (fields: Record<string, unknown>) => ({
      ...base,
      filesOnDisk: { ...onDisk, ...fields },
    })
    expect(Schema.decodeUnknownSync(json)(shown({ truncated: true })).filesOnDisk?.truncated).toBe(
      true,
    )
    expect(() => Schema.decodeUnknownSync(json)(shown({ truncated: false }))).toThrow(
      /at \["filesOnDisk"\]\["truncated"\]/,
    )
    expect(() => Schema.decodeUnknownSync(json)(shown({ files: [] }))).toThrow(
      /at \["filesOnDisk"\]\["files"\]/,
    )
    const ofLength = (length: number) =>
      shown({
        files: [
          {
            _tag: "Changed",
            path: "greet.sh",
            change: "modified",
            hunks: [
              {
                heldLine: 1,
                diskLine: 1,
                lines: [line("deletion", "x".repeat(length - 11)), line("addition", "y")],
              },
            ],
          },
        ],
      })
    expect(LIMITS.maxDiffChars).toBe(65_536)
    expect(Schema.decodeUnknownSync(json)(ofLength(65_536)).filesOnDisk?.files[0]?._tag).toBe(
      "Changed",
    )
    expect(() => Schema.decodeUnknownSync(json)(ofLength(65_537))).toThrow(/at \["filesOnDisk"\]/)

    const events = Schema.toCodecJson(EventEnvelope)
    const changed: EventEnvelope = {
      session,
      sequence: 7,
      at,
      event: { _tag: "FilesOnDiskChanged", block: greet },
    }
    expect(
      Schema.decodeUnknownSync(events)(
        JSON.parse(JSON.stringify(Schema.encodeSync(events)(changed))),
      ),
    ).toEqual(changed)
  })

  it("carries what a block reads for its view, in what it shows and in its view, up to its limit as JSON", () => {
    const shown = Schema.toCodecJson(ShownView)
    const view = Schema.toCodecJson(BlockView)
    const base = {
      block: "pick",
      tag: "Picker",
      class: "form",
      status: idle,
      actions: [],
      outputs: {},
    }
    const levels = { path: "prod", levels: [{ _tag: "Listed", folders: ["us-east-1"] }] }
    const states: ReadonlyArray<ViewDataView> = [
      { _tag: "Waiting", by: [{ _tag: "EmptyInput", block: config, input: "region" }] },
      { _tag: "Reading" },
      { _tag: "Read", data: levels },
      { _tag: "Read", data: levels, passed: true },
      { _tag: "TooLarge" },
      { _tag: "SessionFull" },
      { _tag: "Unencodable" },
      { _tag: "ReadFailed" },
      { _tag: "TookTooLong" },
    ]
    for (const viewData of states) {
      const wire = JSON.parse(JSON.stringify(Schema.encodeSync(shown)({ index: 3, viewData })))
      expect(Schema.decodeUnknownSync(shown)(wire)).toEqual({ index: 3, viewData })
      expect(formView(Schema.decodeUnknownSync(view)({ ...base, viewData })).viewData).toEqual(
        viewData,
      )
    }
    const note = (chars: number) => ({ note: "x".repeat(chars - jsonAround(noteOf)) })
    expect(LIMITS.maxViewDataChars).toBe(524_288)
    expect(JSON.stringify(note(LIMITS.maxViewDataChars)).length).toBe(LIMITS.maxViewDataChars)
    const read = (data: Schema.Json) => ({ _tag: "Read" as const, data })
    expect(
      formView(
        Schema.decodeUnknownSync(view)({ ...base, viewData: read(note(LIMITS.maxViewDataChars)) }),
      ).viewData,
    ).toEqual(read(note(LIMITS.maxViewDataChars)))
    expect(() =>
      Schema.decodeUnknownSync(view)({
        ...base,
        viewData: read(note(LIMITS.maxViewDataChars + 1)),
      }),
    ).toThrow(/at \["viewData"\]/)
    expect(() =>
      Schema.decodeUnknownSync(shown)({
        index: 3,
        viewData: read(note(LIMITS.maxViewDataChars + 1)),
      }),
    ).toThrow(/at \["viewData"\]/)
    const passed = (chars: number) =>
      Schema.decodeUnknownSync(view)({
        ...base,
        viewData: { ...read(note(chars)), passed: true },
      })
    expect(passed(LIMITS.maxValuesChars)).toMatchObject({ viewData: { passed: true } })
    expect(() => passed(LIMITS.maxValuesChars + 1)).toThrow(
      `Expected view data of at most ${LIMITS.maxValuesChars} characters as JSON.`,
    )
    expect(() =>
      Schema.decodeUnknownSync(view)({ ...base, viewData: { _tag: "Waiting", by: [] } }),
    ).toThrow(/at \["viewData"\]/)
    for (const [kind, needed] of [
      ["display", {}],
      ["task", { canRun: { _tag: "Ready" } }],
    ] as const)
      expect(
        Schema.decodeUnknownSync(view)({ ...base, ...needed, class: kind, viewData: read({}) }),
      ).toMatchObject({ class: kind, viewData: read({}) })
    expect(() =>
      Schema.decodeUnknownSync(view, STRICT)({ ...base, class: "credential", viewData: read({}) }),
    ).toThrow(/Expected no excess property\n  at \["viewData"\]/)
  })

  it("has no event of a form's folders: a block's view data changes with what it shows", () => {
    const event = Schema.toCodecJson(EngineEvent)
    expect(() =>
      Schema.decodeUnknownSync(event)({ _tag: "FoldersChanged", block: "pick" }),
    ).toThrow()
    const changed: EngineEvent = {
      _tag: "ShownChanged",
      shown: { index: 3, viewData: { _tag: "Read", data: { path: "" } } },
    }
    const sent = JSON.parse(JSON.stringify(Schema.encodeSync(event)(changed)))
    expect(Schema.decodeUnknownSync(event)(sent)).toEqual(changed)
  })

  it("counts every file and every line of a block's files on disk toward its limit, empty or not", () => {
    const decode = Schema.decodeUnknownSync(Schema.toCodecJson(BlockView))
    const onDisk = (files: ReadonlyArray<Record<string, unknown>>) => ({
      block: "greet",
      tag: "Run",
      class: "task",
      status: idle,
      canRun: { _tag: "Ready" },
      actions: [],
      outputs: {},
      filesOnDisk: { hash: `sha256:${"a".repeat(64)}`, files },
    })
    const blankLines = (count: number) => [
      {
        _tag: "Changed",
        path: "greet.sh",
        change: "modified",
        hunks: [
          {
            heldLine: 1,
            diskLine: 1,
            lines: Array.from({ length: count }, () => ({ kind: "addition", text: "" })),
          },
        ],
      },
    ]
    expect(decode(onDisk(blankLines(65_528))).filesOnDisk?.files).toHaveLength(1)
    expect(() => decode(onDisk(blankLines(65_529)))).toThrow(/at \["filesOnDisk"\]/)

    const unreadable = Array.from({ length: 2_000 }, (_, index) => ({
      _tag: "Unreadable",
      path: `big/${String(index).padStart(4, "0")}.bin`,
      reason: "It is over 1048576 bytes.",
    }))
    expect(() => decode(onDisk(unreadable))).toThrow(/at \["filesOnDisk"\]/)
    const deleted = Array.from({ length: 6_000 }, (_, index) => ({
      _tag: "Changed",
      path: `old/${String(index).padStart(4, "0")}.tf`,
      change: "deleted",
      hunks: [],
    }))
    expect(() => decode(onDisk(deleted))).toThrow(/at \["filesOnDisk"\]/)
  })

  it("reloads a block's files by the hash its view shows, and answers each outcome through JSON", () => {
    const payload = Schema.decodeUnknownSync(Schema.toCodecJson(ReloadFiles.payloadSchema))
    const sent = {
      session: "00000000-0000-7000-8000-000000000001",
      block: "greet",
      hash: `sha256:${"a".repeat(64)}`,
    }
    expect(payload(sent)).toEqual({ session, block: greet, hash })
    const { hash: _, ...unhashed } = sent
    expect(() => payload(unhashed)).toThrow(/at \["hash"\]/)

    const json = Schema.toCodecJson(ReloadFilesResult)
    for (const result of [
      { _tag: "Reloaded" },
      { _tag: "NotShown" },
      { _tag: "Running", blocks: ["greet"] },
    ]) {
      const decoded = Schema.decodeUnknownSync(json)(result)
      expect(JSON.parse(JSON.stringify(Schema.encodeSync(json)(decoded)))).toEqual(result)
    }
    expect(() => Schema.decodeUnknownSync(json)({ _tag: "Running", blocks: [] })).toThrow(
      /at \["blocks"\]/,
    )

    const errors = Schema.toCodecJson(ReloadFiles.errorSchema)
    const refused = {
      _tag: "Forbidden",
      command: "ReloadFiles",
      origin: "agent",
      reason: "personOnly",
    }
    expect(
      JSON.parse(
        JSON.stringify(Schema.encodeSync(errors)(Schema.decodeUnknownSync(errors)(refused))),
      ),
    ).toEqual(refused)
  })

  it("refuses an agent's close of a person's session as Forbidden, naming why, through JSON", () => {
    const errors = Schema.toCodecJson(CloseSession.errorSchema)
    const refused = {
      _tag: "Forbidden",
      command: "CloseSession",
      origin: "agent",
      reason: "openedByPerson",
    }
    expect(
      JSON.parse(
        JSON.stringify(Schema.encodeSync(errors)(Schema.decodeUnknownSync(errors)(refused))),
      ),
    ).toEqual(refused)
    const { reason: _, ...unexplained } = refused
    expect(() => Schema.decodeUnknownSync(errors)(unexplained)).toThrow(/at \["reason"\]/)
    expectTypeOf<ForbiddenReason>().toEqualTypeOf<
      "agentAccessOff" | "personOnly" | "watchReloads" | "openedByPerson" | "personOnlyChoice"
    >()
  })

  it("reads a block's script files by path, with the hash of the document they are from, through JSON", () => {
    const payload = Schema.decodeUnknownSync(Schema.toCodecJson(GetScriptFiles.payloadSchema))
    expect(payload({ session: "00000000-0000-7000-8000-000000000001", block: "greet" })).toEqual({
      session,
      block: greet,
    })
    expect(() => payload({ session: "00000000-0000-7000-8000-000000000001" })).toThrow(
      /at \["block"\]/,
    )

    const json = Schema.toCodecJson(ScriptFiles)
    const shell = { path: "greet.sh", language: "bash", text: "echo {{ .inputs.token }}\n" }
    const python = { path: "scripts/greet.py", language: "python3", text: "" }
    const read = { document: `sha256:${"a".repeat(64)}`, files: [shell, python] }
    const decoded = Schema.decodeUnknownSync(json)(read)
    expect(decoded.document).toBe(hash)
    expect(JSON.parse(JSON.stringify(Schema.encodeSync(json)(decoded)))).toEqual(read)
    expect(Schema.decodeUnknownSync(json)({ ...read, files: [] }).files).toEqual([])
    const { document: _, ...undrawn } = read
    expect(() => Schema.decodeUnknownSync(json)(undrawn)).toThrow(/at \["document"\]/)
    expect(() =>
      Schema.decodeUnknownSync(json)({ ...read, files: [shell, { ...python, path: "" }] }),
    ).toThrow(/at \["files"\]\[1\]\["path"\]/)
    const { language: _language, ...unnamed } = python
    expect(() => Schema.decodeUnknownSync(json)({ ...read, files: [unnamed] })).toThrow(
      /at \["files"\]\[0\]\["language"\]/,
    )

    const errors = Schema.toCodecJson(GetScriptFiles.errorSchema)
    const unknown = {
      _tag: "UnknownBlock",
      session: "00000000-0000-7000-8000-000000000001",
      block: "gone",
    }
    expect(
      JSON.parse(
        JSON.stringify(Schema.encodeSync(errors)(Schema.decodeUnknownSync(errors)(unknown))),
      ),
    ).toEqual(unknown)
    const refused = {
      _tag: "Forbidden",
      command: "GetScriptFiles",
      origin: "agent",
      reason: "personOnly",
    }
    expect(Exit.isFailure(Schema.decodeUnknownExit(errors)(refused))).toBe(true)
  })

  it("reads the generated folder's files by their path in it, each with its size and content, through JSON, for a person only", () => {
    const payload = Schema.decodeUnknownSync(Schema.toCodecJson(GetGeneratedFiles.payloadSchema))
    expect(payload({ session: "00000000-0000-7000-8000-000000000001" })).toEqual({ session })

    const json = Schema.toCodecJson(GeneratedFiles)
    const decode = Schema.decodeUnknownSync(json)
    const read = {
      folder: "/work/s1/generated",
      files: [
        { path: "README.md", size: 8, content: { _tag: "Text", text: "# alpha\n" } },
        { path: "assets/logo.png", size: 2048, content: { _tag: "Binary" } },
        { path: "big.log", size: 900_000, content: { _tag: "TooLarge" } },
        { path: "config/app.yaml", size: 30, content: { _tag: "Skipped" } },
        { path: "gone.txt", size: 3, content: { _tag: "Unreadable", reason: "It was removed." } },
      ],
      truncated: true,
    }
    expect(JSON.parse(JSON.stringify(Schema.encodeSync(json)(decode(read))))).toEqual(read)
    expect(decode({ folder: "C:\\work\\s1\\generated", files: [] }).files).toEqual([])
    expect(() => decode({ ...read, folder: "generated" })).toThrow(/Expected an absolute path/)
    expect(() => decode({ ...read, truncated: false })).toThrow(/at \["truncated"\]/)

    const named = (path: string) => ({
      folder: "/work/s1/generated",
      files: [{ path, size: 0, content: { _tag: "Text", text: "" } }],
    })
    expect(decode(named("config/..app/.env")).files[0]?.path).toBe("config/..app/.env")
    for (const outside of ["", "/etc/passwd", "../up", "a/../b", "./a", "a/.", "a//b", "a/"])
      expect(() => decode(named(outside)), outside).toThrow(/at \["files"\]\[0\]\["path"\]/)

    const text = (chars: number) => ({ _tag: "Text", text: "x".repeat(chars) })
    const file = (i: number, content: unknown) => ({ path: `f${i}`, size: 1, content })
    const many = Array.from({ length: LIMITS.maxGeneratedFiles + 1 }, (_, i) =>
      file(i, { _tag: "Skipped" }),
    )
    expect(() => decode({ folder: "/g", files: many })).toThrow(/at \["files"\]/)
    expect(decode({ folder: "/g", files: many.slice(1) }).files).toHaveLength(
      LIMITS.maxGeneratedFiles,
    )
    const largest = text(LIMITS.maxGeneratedFileBytes)
    expect(() =>
      decode({ folder: "/g", files: [file(0, text(LIMITS.maxGeneratedFileBytes + 1))] }),
    ).toThrow(/at \["files"\]\[0\]\["content"\]\["text"\]/)
    const filling = LIMITS.maxGeneratedChars / LIMITS.maxGeneratedFileBytes
    const full = Array.from({ length: filling }, (_, i) => file(i, largest))
    expect(decode({ folder: "/g", files: full }).files).toHaveLength(filling)
    expect(() => decode({ folder: "/g", files: [...full, file(filling, text(1))] })).toThrow(
      /Expected at most 4194304 characters of text/,
    )

    const errors = Schema.decodeUnknownSync(Schema.toCodecJson(GetGeneratedFiles.errorSchema))
    const refused = {
      _tag: "Forbidden",
      command: "GetGeneratedFiles",
      origin: "agent",
      reason: "personOnly",
    }
    expect(errors(refused)).toBeInstanceOf(Forbidden)
    expect(errors({ _tag: "UnknownSession", session: "gone" })).toBeInstanceOf(UnknownSession)
    const unlisted = {
      _tag: "GeneratedFolderUnreadable",
      folder: "/g",
      message: "/g/a could not be read.",
    }
    expect(errors(unlisted)).toBeInstanceOf(GeneratedFolderUnreadable)
    expect(PERSON_ONLY).toContain("GetGeneratedFiles")
  })

  it("marks how each generated file changed since the person reviewed it, and takes the files they reviewed, through JSON, for a person only", () => {
    const decode = Schema.decodeUnknownSync(Schema.toCodecJson(GeneratedFiles))
    const fileHash = "0".repeat(63) + "a"
    const read = {
      folder: "/work/s1/generated",
      files: [
        { path: "a.md", size: 2, content: { _tag: "Text", text: "a\n" }, hash: fileHash },
        {
          path: "b.md",
          size: 2,
          content: { _tag: "Text", text: "b\n" },
          hash: fileHash,
          review: { _tag: "Added" },
        },
        {
          path: "c.md",
          size: 6,
          content: { _tag: "Text", text: "c\nd\ne\n" },
          hash: fileHash,
          review: {
            _tag: "Modified",
            lines: {
              additions: 2,
              deletions: 1,
              changed: [{ from: 1, to: 2 }],
              removedBefore: [4],
            },
          },
        },
        {
          path: "d.png",
          size: 9,
          content: { _tag: "Binary" },
          hash: fileHash,
          review: { _tag: "Modified" },
        },
        { path: "e.log", size: 9_000_000, content: { _tag: "TooLarge" } },
      ],
    }
    const json = Schema.toCodecJson(GeneratedFiles)
    expect(JSON.parse(JSON.stringify(Schema.encodeSync(json)(decode(read))))).toEqual(read)
    const withFile = (file: Record<string, unknown>) => ({
      folder: "/g",
      files: [{ path: "a.md", size: 0, content: { _tag: "Text", text: "" }, ...file }],
    })
    for (const bad of ["A".repeat(64), "0".repeat(63), "0".repeat(65), ""])
      expect(() => decode(withFile({ hash: bad })), bad).toThrow(/at \["files"\]\[0\]\["hash"\]/)
    const lines = (change: Record<string, unknown>) =>
      withFile({
        review: {
          _tag: "Modified",
          lines: { additions: 0, deletions: 0, changed: [], removedBefore: [], ...change },
        },
      })
    for (const bad of [
      { additions: -1 },
      { deletions: 1.5 },
      { changed: [{ from: 0, to: 1 }] },
      { removedBefore: [0] },
    ])
      expect(() => decode(lines(bad)), JSON.stringify(bad)).toThrow(/\["review"\]/)
    expect(() => decode(withFile({ review: { _tag: "Removed" } }))).toThrow(/\["review"\]/)

    const payload = Schema.decodeUnknownSync(Schema.toCodecJson(ReviewGeneratedFiles.payloadSchema))
    const reviewed = {
      session: "00000000-0000-7000-8000-000000000001",
      files: [{ path: "a.md", hash: fileHash }, { path: "e.log" }],
    }
    expect(payload(reviewed)).toEqual({ session, files: reviewed.files })
    expect(() =>
      payload({ session: "00000000-0000-7000-8000-000000000001", files: [{ path: "../a.md" }] }),
    ).toThrow(/at \["files"\]\[0\]\["path"\]/)
    expect(() =>
      payload({
        session: "00000000-0000-7000-8000-000000000001",
        files: [{ path: "a.md", hash: "x" }],
      }),
    ).toThrow(/at \["files"\]\[0\]\["hash"\]/)
    const many = Array.from({ length: LIMITS.maxGeneratedFiles + 1 }, (_, i) => ({ path: `f${i}` }))
    expect(() => payload({ session: "00000000-0000-7000-8000-000000000001", files: many })).toThrow(
      /at \["files"\]/,
    )
    expect(
      payload({ session: "00000000-0000-7000-8000-000000000001", files: many.slice(1) }).files,
    ).toHaveLength(LIMITS.maxGeneratedFiles)

    const errors = Schema.decodeUnknownSync(Schema.toCodecJson(ReviewGeneratedFiles.errorSchema))
    const refused = {
      _tag: "Forbidden",
      command: "ReviewGeneratedFiles",
      origin: "agent",
      reason: "personOnly",
    }
    expect(errors(refused)).toBeInstanceOf(Forbidden)
    expect(errors({ _tag: "UnknownSession", session: "gone" })).toBeInstanceOf(UnknownSession)
    expect(PERSON_ONLY).toContain("ReviewGeneratedFiles")
  })

  it("takes a person's accept or keep of next files by the version they saw and at least one path inside the output folder, through JSON, for a person only", () => {
    const version = "0123456789abcdef0123456789abcdef"
    const named = {
      session: "00000000-0000-7000-8000-000000000001",
      block: "gen",
      nextFilesVersion: version,
      files: ["a.tf", "sub/b.tf"],
    }
    const payloads = [AcceptNextFiles, KeepNextFiles].map((command) =>
      Schema.decodeUnknownSync(Schema.toCodecJson(command.payloadSchema)),
    )
    const refusedAt = (payload: (input: unknown) => unknown, input: unknown) => {
      try {
        payload(input)
        return "taken"
      } catch (error) {
        return String(error).match(/at ((?:\[[^\]]*\])+)/)?.[1] ?? String(error)
      }
    }
    const many = Array.from({ length: LIMITS.maxRenderedFiles + 1 }, (_, i) => `f${i}`)
    for (const payload of payloads) {
      expect(payload(named)).toEqual({
        session,
        block: blockId("gen"),
        nextFilesVersion: Schema.decodeSync(NextFilesVersion)(version),
        files: ["a.tf", "sub/b.tf"],
      })
      expect(
        [
          { files: [] },
          { files: ["../a.tf"] },
          { files: ["/abs.tf"] },
          { files: ["a//b.tf"] },
          { files: many },
          { nextFilesVersion: "XYZ" },
          { nextFilesVersion: version.slice(1) },
        ].map((over) => refusedAt(payload, { ...named, ...over })),
      ).toEqual([
        '["files"][0]',
        '["files"][0]',
        '["files"][0]',
        '["files"][0]',
        '["files"]',
        '["nextFilesVersion"]',
        '["nextFilesVersion"]',
      ])
      expect(payload({ ...named, files: many.slice(1) })).toMatchObject({
        files: { length: LIMITS.maxRenderedFiles },
      })
    }
    const kept = Schema.decodeUnknownSync(Schema.toCodecJson(KeepNextFiles.successSchema))
    expect(kept({ _tag: "Kept" })).toEqual({ _tag: "Kept" })
    expect(PERSON_ONLY).toEqual(expect.arrayContaining(["AcceptNextFiles", "KeepNextFiles"]))
  })

  it("lists the repositories blocks registered, and a repository's changed files with their lines, through JSON, for a person only", () => {
    const repositories = Schema.decodeUnknownSync(Schema.toCodecJson(GetRepositories.successSchema))
    const listed = [{ block: "repo", folder: "/work/s1/infra" }]
    expect(repositories(listed)).toEqual([{ block: blockId("repo"), folder: "/work/s1/infra" }])
    expect(() => repositories([{ block: "repo", folder: "infra" }])).toThrow(
      /Expected an absolute path/,
    )
    const payload = Schema.decodeUnknownSync(Schema.toCodecJson(GetRepositoryChanges.payloadSchema))
    expect(payload({ session: "00000000-0000-7000-8000-000000000001", block: "repo" })).toEqual({
      session,
      block: blockId("repo"),
    })

    const json = Schema.toCodecJson(RepositoryChanges)
    const decode = Schema.decodeUnknownSync(json)
    const line = (kind: string, text: string) => ({ kind, text })
    const read = {
      folder: "/work/s1/infra",
      files: [
        {
          path: "added.txt",
          change: "created",
          additions: 1,
          deletions: 0,
          diff: { _tag: "Lines", lines: [line("addition", "new file")] },
        },
        {
          path: "main.tf",
          change: "modified",
          additions: 1,
          deletions: 1,
          diff: {
            _tag: "Lines",
            lines: [
              line("context", "provider {"),
              line("deletion", 'region = "us-east-1"'),
              line("addition", 'region = "eu-west-1"'),
            ],
          },
        },
        {
          path: "logo.png",
          change: "modified",
          additions: 0,
          deletions: 0,
          diff: { _tag: "Binary" },
        },
        {
          path: "big.log",
          change: "created",
          additions: 0,
          deletions: 0,
          diff: { _tag: "TooLarge" },
        },
        {
          path: "next.txt",
          change: "deleted",
          additions: 0,
          deletions: 4,
          diff: { _tag: "Skipped" },
        },
        {
          path: "gone.txt",
          change: "created",
          additions: 0,
          deletions: 0,
          diff: { _tag: "Unreadable", reason: "It is no longer there." },
        },
      ],
      total: 7,
    }
    expect(JSON.parse(JSON.stringify(Schema.encodeSync(json)(decode(read))))).toEqual(read)
    expect(() => decode({ ...read, folder: "infra" })).toThrow(/Expected an absolute path/)
    expect(() => decode({ ...read, total: 5 })).toThrow(/a total of at least the 6 files listed/)
    expect(() => decode({ ...read, files: [{ ...read.files[0], additions: -1 }] })).toThrow(
      /at \["files"\]\[0\]\["additions"\]/,
    )

    const named = (path: string) => ({
      folder: "/r",
      files: [{ path, change: "created", additions: 0, deletions: 0, diff: { _tag: "Binary" } }],
      total: 1,
    })
    expect(decode(named("modules/..vpc/.env")).files[0]?.path).toBe("modules/..vpc/.env")
    for (const outside of ["", "/etc/passwd", "../up", "a/../b", "./a", "a/.", "a//b", "a/"])
      expect(() => decode(named(outside)), outside).toThrow(/at \["files"\]\[0\]\["path"\]/)

    const file = (i: number, diff: unknown) => ({
      path: `f${i}`,
      change: "modified",
      additions: 0,
      deletions: 0,
      diff,
    })
    const many = Array.from({ length: LIMITS.maxRepositoryChanges + 1 }, (_, i) =>
      file(i, { _tag: "Skipped" }),
    )
    expect(() => decode({ folder: "/r", files: many, total: many.length })).toThrow(
      /at \["files"\]/,
    )
    expect(decode({ folder: "/r", files: many.slice(1), total: 9000 }).files).toHaveLength(
      LIMITS.maxRepositoryChanges,
    )
    const lines = (chars: number) => ({
      _tag: "Lines",
      lines: [line("context", "x".repeat(chars - 1))],
    })
    const full = { folder: "/r", files: [file(0, lines(LIMITS.maxRepositoryDiffChars))], total: 1 }
    expect(decode(full).files).toHaveLength(1)
    expect(() => decode({ ...full, files: [...full.files, file(1, lines(1))], total: 2 })).toThrow(
      /Expected at most 4194304 characters of diff lines/,
    )

    const errors = Schema.decodeUnknownSync(Schema.toCodecJson(GetRepositoryChanges.errorSchema))
    const refused = {
      _tag: "Forbidden",
      command: "GetRepositoryChanges",
      origin: "agent",
      reason: "personOnly",
    }
    expect(errors(refused)).toBeInstanceOf(Forbidden)
    expect(errors({ _tag: "UnknownSession", session: "gone" })).toBeInstanceOf(UnknownSession)
    expect(
      errors({
        _tag: "NoRepository",
        session: "00000000-0000-7000-8000-000000000001",
        block: "repo",
      }),
    ).toBeInstanceOf(NoRepository)
    const unlisted = { _tag: "RepositoryUnreadable", folder: "/r", message: "git failed." }
    expect(errors(unlisted)).toBeInstanceOf(RepositoryUnreadable)
    expect(PERSON_ONLY).toEqual(expect.arrayContaining(["GetRepositories", "GetRepositoryChanges"]))
  })

  it("lists a repository's folder, gives one of its files and what it has checked out, through JSON, for a person only", () => {
    const through = <S extends Schema.Codec<unknown, unknown>>(schema: S, value: unknown) => {
      const json = Schema.toCodecJson(schema)
      return JSON.parse(
        JSON.stringify(Schema.encodeUnknownSync(json)(Schema.decodeUnknownSync(json)(value))),
      )
    }
    const info = {
      folder: "/work/s1/infra",
      ref: "main",
      refType: "branch",
      commit: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
      remoteUrl: "https://github.com/acme/infra.git",
    }
    expect(through(GetRepositoryInfo.successSchema, info)).toEqual(info)
    const detached = { folder: "/work/s1/infra", ref: "HEAD", refType: "detached" }
    expect(through(GetRepositoryInfo.successSchema, detached)).toEqual(detached)
    expect(() => through(GetRepositoryInfo.successSchema, { ...info, refType: "remote" })).toThrow(
      /at \["refType"\]/,
    )

    const folder = {
      folder: "/work/s1/infra",
      path: "modules",
      entries: [
        { name: "vpc", kind: "folder" },
        { name: ".terraform", kind: "folder", ignored: true },
        { name: "main.tf", kind: "file" },
      ],
      truncated: true,
    }
    expect(through(GetRepositoryFolder.successSchema, folder)).toEqual(folder)
    const top = { folder: "/work/s1/infra", entries: [] }
    expect(through(GetRepositoryFolder.successSchema, top)).toEqual(top)
    const payload = Schema.decodeUnknownSync(Schema.toCodecJson(GetRepositoryFolder.payloadSchema))
    expect(payload({ session: "00000000-0000-7000-8000-000000000001", block: "repo" })).toEqual({
      session,
      block: blockId("repo"),
    })
    expect(() =>
      payload({ session: "00000000-0000-7000-8000-000000000001", block: "repo", path: "../up" }),
    ).toThrow(/\["path"\]/)
    for (const name of ["", ".", "..", "a/b"])
      expect(
        () =>
          through(GetRepositoryFolder.successSchema, { ...top, entries: [{ name, kind: "file" }] }),
        name,
      ).toThrow(/\["entries"\]\[0\]\["name"\]/)
    const many = Array.from({ length: LIMITS.maxRepositoryEntries + 1 }, (_, i) => ({
      name: `f${i}`,
      kind: "file",
    }))
    expect(() => through(GetRepositoryFolder.successSchema, { ...top, entries: many })).toThrow(
      /\["entries"\]/,
    )

    const file = { path: "modules/vpc/vpc.tf", size: 6, content: { _tag: "Text", text: "# vpc\n" } }
    expect(through(GetRepositoryFile.successSchema, file)).toEqual(file)
    for (const content of [
      { _tag: "Binary" },
      { _tag: "TooLarge" },
      { _tag: "Unreadable", reason: "It is no longer there." },
    ])
      expect(through(GetRepositoryFile.successSchema, { ...file, content }).content).toEqual(
        content,
      )
    const text = (chars: number) => ({
      ...file,
      content: { _tag: "Text", text: "x".repeat(chars) },
    })
    expect(
      through(GetRepositoryFile.successSchema, text(LIMITS.maxRepositoryFileBytes)),
    ).toBeDefined()
    expect(() =>
      through(GetRepositoryFile.successSchema, text(LIMITS.maxRepositoryFileBytes + 1)),
    ).toThrow(/\["content"\]/)
    const filePayload = Schema.decodeUnknownSync(
      Schema.toCodecJson(GetRepositoryFile.payloadSchema),
    )
    for (const outside of ["", "/etc/passwd", "../up", "a/../b"])
      expect(
        () =>
          filePayload({
            session: "00000000-0000-7000-8000-000000000001",
            block: "repo",
            path: outside,
          }),
        outside,
      ).toThrow(/\["path"\]/)

    expect(PERSON_ONLY).toEqual(
      expect.arrayContaining(["GetRepositoryInfo", "GetRepositoryFolder", "GetRepositoryFile"]),
    )
  })

  it("holds a script file's text to its bytes in characters, refusing one longer, never cutting it", () => {
    expect<number>(LIMITS.maxScriptChars).toBe(RUNBOOK_FILE_LIMITS.fileBytes)
    const json = Schema.toCodecJson(ScriptFiles)
    const holding = (text: string) => ({
      document: `sha256:${"a".repeat(64)}`,
      files: [{ path: "greet.sh", language: "bash", text }],
    })
    const full = "x".repeat(LIMITS.maxScriptChars)
    expect(Schema.decodeUnknownSync(json)(holding(full)).files[0]?.text).toBe(full)
    expect(() => Schema.decodeUnknownSync(json)(holding(`${full}x`))).toThrow(
      /at \["files"\]\[0\]\["text"\]/,
    )
  })

  it("holds each key of a block's summary and view only on the classes that have it, through JSON", () => {
    type Keys<U, C> = keyof Extract<U, { readonly class: C }>
    type Head = "block" | "tag" | "class" | "title" | "actions" | "hidden" | "markedDone"
    expectTypeOf<Keys<BlockSummary, "display">>().toEqualTypeOf<Head>()
    expectTypeOf<Keys<BlockSummary, "form">>().toEqualTypeOf<
      Head | "status" | "approval" | "canRun" | "runNeedsInput"
    >()
    expectTypeOf<Keys<BlockSummary, "task">>().toEqualTypeOf<
      Head | "status" | "approval" | "question" | "canRun" | "runNeedsInput"
    >()
    expectTypeOf<Keys<BlockSummary, "credential">>().toEqualTypeOf<Head | "status" | "approval">()
    type TaskSummary = Extract<BlockSummary, { readonly class: "task" }>
    type CredentialSummary = Extract<BlockSummary, { readonly class: "credential" }>
    type FormSummary = Extract<BlockSummary, { readonly class: "form" }>
    expectTypeOf<NonNullable<FormSummary["approval"]>["action"]>().toEqualTypeOf<"reset">()
    expectTypeOf<NonNullable<TaskSummary["approval"]>["action"]>().toEqualTypeOf<
      "run" | "cancel" | "reset"
    >()
    expectTypeOf<"run">().not.toExtend<NonNullable<CredentialSummary["approval"]>["action"]>()
    type Read = Head | "sequence" | "hiddenBy" | "filesOnDisk"
    type Lifecycle = Read | "status" | "outputs"
    expectTypeOf<Keys<BlockView, "display">>().toEqualTypeOf<Read | "viewData">()
    expectTypeOf<Keys<BlockView, "form">>().toEqualTypeOf<
      Lifecycle | "approval" | "fields" | "sections" | "viewData" | "canRun" | "runNeedsInput"
    >()
    expectTypeOf<Keys<BlockView, "task">>().toEqualTypeOf<
      | Lifecycle
      | "heldInView"
      | "byItself"
      | "approval"
      | "question"
      | "canRun"
      | "runNeedsInput"
      | "instruction"
      | "labels"
      | "log"
      | "keptOutputs"
      | "fromEarlierRun"
      | "fields"
      | "sections"
      | "files"
      | "filesTruncated"
      | "findings"
      | "plan"
      | "viewData"
      | "notices"
      | "checkingSignIns"
      | "waitsForSubmit"
    >()
    expectTypeOf<Keys<BlockView, "credential">>().toEqualTypeOf<
      | Lifecycle
      | "approval"
      | "instruction"
      | "credential"
      | "checkingSavedLogin"
      | "signingOut"
      | "targetNoun"
      | "credentialActions"
    >()

    const json = Schema.toCodecJson(BlockView)
    const head = { block: "probe", tag: "Probe", actions: [] }
    const minimal = {
      display: { ...head, class: "display" },
      form: { ...head, class: "form", status: idle, outputs: {} },
      task: { ...head, class: "task", status: idle, canRun: { _tag: "Ready" }, outputs: {} },
      credential: { ...head, class: "credential", status: idle, outputs: {} },
    }
    for (const view of Object.values(minimal)) {
      const decoded: unknown = Schema.decodeUnknownSync(json, STRICT)(view)
      expect(decoded).toEqual(view)
    }
    const elsewhere: ReadonlyArray<readonly [keyof typeof minimal, string, unknown]> = [
      ["display", "status", idle],
      ["display", "outputs", {}],
      ["display", "approval", { approval: "a1", block: "probe", action: "reset" }],
      ["form", "labels", { run: "Probe", running: "Probing" }],
      ["form", "log", { run: "r1", offset: 0, total: 0, lines: [] }],
      ["form", "notices", [{ heading: "Gone", message: "It is gone." }]],
      ["display", "runNeedsInput", true],
      ["credential", "runNeedsInput", true],
      ["credential", "fields", []],
      ["credential", "viewData", { _tag: "Reading" }],
      ["task", "signingOut", true],
      ["form", "waitsForSubmit", [{ _tag: "Unsubmitted", block: "config" }]],
      ["credential", "waitsForSubmit", [{ _tag: "Unsubmitted", block: "config" }]],
      ["task", "credential", { _tag: "Ready" }],
    ]
    for (const [kind, key, value] of elsewhere) {
      const view = { ...minimal[kind], [key]: value }
      expect(() => Schema.decodeUnknownSync(json, STRICT)(view)).toThrow(
        new RegExp(`Expected no excess property\\n  at \\["${key}"\\]`),
      )
      const dropped: unknown = Schema.decodeUnknownSync(json)(view)
      expect(dropped).toEqual(minimal[kind])
    }
    const formAsking = (action: string) =>
      Schema.decodeUnknownSync(json)({
        ...minimal.form,
        approval: { approval: "a1", block: "probe", action },
      })
    expect(formAsking("reset")).toHaveProperty("approval")
    for (const action of ["run", "cancel"]) expect(() => formAsking(action)).toThrow(/"reset"/)
  })

  it("holds each key of a document's block only on the classes that carry it, configured or not", () => {
    type Configured<C> = Extract<DocumentBlock, { readonly _tag: "Configured"; readonly class: C }>
    type Keys<T> = T extends unknown ? keyof T : never
    type Head =
      | "_tag"
      | "index"
      | "tag"
      | "block"
      | "class"
      | "id"
      | "idAsWritten"
      | "span"
      | "title"
      | "description"
      | "descriptionTree"
      | "autoCollapse"
      | "step"
      | "effects"
      | "props"
      | "markdown"
    expectTypeOf<Keys<Configured<"display">>>().toEqualTypeOf<
      Head | "page" | "viewDataDoes" | "showWhen"
    >()
    expectTypeOf<Keys<Configured<"form">>>().toEqualTypeOf<Head | "viewDataDoes" | "nestedIn">()
    expectTypeOf<Keys<Configured<"task">>>().toEqualTypeOf<
      | Head
      | "finishesSession"
      | "folds"
      | "messages"
      | "choiceEffects"
      | "viewDataDoes"
      | "scriptFiles"
      | "showWhen"
      | "icon"
    >()
    expectTypeOf<Keys<Configured<"credential">>>().toEqualTypeOf<Head | "findsSignIns">()
    expectTypeOf<Configured<"display" | "form">["effects"]>().toEqualTypeOf<readonly []>()
    expectTypeOf<Configured<"display">["step"]>().toEqualTypeOf<false>()
    expectTypeOf<Configured<"task" | "credential">["step"]>().toEqualTypeOf<true>()
    expectTypeOf<
      Extract<Configured<"form">, { readonly step: false }>["nestedIn"]
    >().toEqualTypeOf<number>()
    expectTypeOf<"nestedIn">().not.toExtend<
      keyof Extract<Configured<"form">, { readonly step: true }>
    >()
    type Misconfigured<C> = Extract<
      DocumentBlock,
      { readonly _tag: "Misconfigured"; readonly class: C }
    >
    expectTypeOf<"page">().toExtend<keyof Misconfigured<"display">>()
    expectTypeOf<"page">().not.toExtend<keyof Misconfigured<"form" | "task" | "credential">>()
    expectTypeOf<"icon">().toExtend<keyof Misconfigured<"task">>()
    expectTypeOf<"icon">().not.toExtend<keyof Misconfigured<"display" | "form" | "credential">>()
    expectTypeOf<Misconfigured<"display">["step"]>().toEqualTypeOf<false>()
    expectTypeOf<Misconfigured<"task">["step"]>().toEqualTypeOf<true>()
    expectTypeOf<
      Extract<Misconfigured<"form">, { readonly step: false }>["nestedIn"]
    >().toEqualTypeOf<number>()
    expectTypeOf<"nestedIn">().not.toExtend<
      keyof Extract<DocumentBlock, { readonly _tag: "Misconfigured"; readonly step: true }>
    >()

    const json = Schema.toCodecJson(DocumentBlock)
    const span = { start: { line: 3, column: 1 }, end: { line: 3, column: 30 } }
    const form = { _tag: "Configured", index: 0, tag: "Form", block: "Form", span, class: "form" }
    expect(() =>
      Schema.decodeUnknownSync(json, STRICT)({ ...form, step: true, effects: ["process"] }),
    ).toThrow(/Expected no excess property\n  at \["effects"\]\[0\]/)
    expect(() => Schema.decodeUnknownSync(json)({ ...form, step: false, effects: [] })).toThrow()
    expect(() =>
      Schema.decodeUnknownSync(
        json,
        STRICT,
      )({
        ...form,
        class: "credential",
        step: true,
        effects: [],
        scriptFiles: ["deploy.sh"],
      }),
    ).toThrow(/Expected no excess property\n  at \["scriptFiles"\]/)
  })

  it("carries a task's own words for its run through its view's JSON, and no other block's", () => {
    const json = Schema.toCodecJson(BlockView)
    const probe = {
      block: "tools",
      tag: "Probe",
      class: "task",
      status: idle,
      canRun: { _tag: "Ready" },
      actions: [],
      outputs: {},
      labels: {
        run: "Probe",
        running: "Probing",
        again: "Probe again",
        size: "default",
        reset: "Reset",
      },
    }
    const wire = JSON.parse(
      JSON.stringify(Schema.encodeSync(json)(Schema.decodeUnknownSync(json)(probe))),
    )
    expect(wire).toEqual(probe)
    const { again: _, size: _size, reset: _reset, ...twoWords } = probe.labels
    expect(taskView(Schema.decodeUnknownSync(json)({ ...probe, labels: twoWords })).labels).toEqual(
      twoWords,
    )
    const { canRun: _canRun, ...unrun } = probe
    for (const kind of ["form", "credential"])
      expect(() => Schema.decodeUnknownSync(json, STRICT)({ ...unrun, class: kind })).toThrow(
        /Expected no excess property\n  at \["labels"\]/,
      )
    expect(() =>
      Schema.decodeUnknownSync(json)({ ...probe, labels: { ...probe.labels, size: "huge" } }),
    ).toThrow(/at \["labels"\]\["size"\]/)
    expect(() => Schema.decodeUnknownSync(json)({ ...probe, labels: { run: "Probe" } })).toThrow(
      /at \["labels"\]\["running"\]/,
    )
    expect("labels" in DocumentBlock.members[0].fields).toBe(false)
  })

  it("carries that a task's run finishes the session through JSON, on a task only", () => {
    const json = Schema.toCodecJson(DocumentBlock)
    const span = { start: { line: 3, column: 1 }, end: { line: 3, column: 30 } }
    const wrap = {
      _tag: "Configured",
      index: 0,
      tag: "Wrap",
      block: "Wrap",
      class: "task",
      id: "done",
      span,
      step: true,
      effects: ["process"],
      finishesSession: true,
    }
    const wire = JSON.parse(
      JSON.stringify(Schema.encodeSync(json)(Schema.decodeUnknownSync(json)(wrap))),
    )
    expect(wire).toEqual(wrap)
    for (const other of OTHER_THAN_TASK)
      expect(() => Schema.decodeUnknownSync(json, STRICT)({ ...wrap, ...other })).toThrow(
        /Expected no excess property\n  at \["finishesSession"\]/,
      )
    expect(() => Schema.decodeUnknownSync(json)({ ...wrap, finishesSession: false })).toThrow(
      /at \["finishesSession"\]/,
    )
  })

  it("carries the parts of its frame a task's block folds through JSON, at least one, on a configured task only", () => {
    const json = Schema.toCodecJson(DocumentBlock)
    const span = { start: { line: 3, column: 1 }, end: { line: 3, column: 30 } }
    const clone = {
      _tag: "Configured",
      index: 0,
      tag: "Clone",
      block: "Clone",
      class: "task",
      id: "repo",
      span,
      step: true,
      effects: ["process"],
      folds: ["form", "outputs", "log"],
    }
    const wire = JSON.parse(
      JSON.stringify(Schema.encodeSync(json)(Schema.decodeUnknownSync(json)(clone))),
    )
    expect(wire).toEqual(clone)
    for (const other of OTHER_THAN_TASK)
      expect(() => Schema.decodeUnknownSync(json, STRICT)({ ...clone, ...other })).toThrow(
        /Expected no excess property\n  at \["folds"\]/,
      )
    for (const folds of [[], ["tabs"]])
      expect(() => Schema.decodeUnknownSync(json)({ ...clone, folds })).toThrow(/at \["folds"\]/)
  })

  it("carries what each choice of a task's question does beyond its block through JSON, at least one, on a configured task only", () => {
    const json = Schema.toCodecJson(DocumentBlock)
    const span = { start: { line: 3, column: 1 }, end: { line: 3, column: 30 } }
    const clone = {
      _tag: "Configured",
      index: 0,
      tag: "Clone",
      block: "Clone",
      class: "task",
      id: "repo",
      span,
      step: true,
      effects: ["process"],
      choiceEffects: [{ label: "Create default branch", effects: ["push"] }],
    }
    const wire = JSON.parse(
      JSON.stringify(Schema.encodeSync(json)(Schema.decodeUnknownSync(json)(clone))),
    )
    expect(wire).toEqual(clone)
    for (const other of OTHER_THAN_TASK)
      expect(() => Schema.decodeUnknownSync(json, STRICT)({ ...clone, ...other })).toThrow(
        /Expected no excess property\n  at \["choiceEffects"\]/,
      )
    for (const choiceEffects of [
      [],
      [{ label: "Seed", effects: [] }],
      [{ label: "Seed", effects: ["process"] }],
    ])
      expect(() => Schema.decodeUnknownSync(json)({ ...clone, choiceEffects })).toThrow(
        /at \["choiceEffects"\]/,
      )
  })

  it("carries the picture a task's block names through JSON, configured or not, on a task only", () => {
    const json = Schema.toCodecJson(DocumentBlock)
    const span = { start: { line: 3, column: 1 }, end: { line: 3, column: 30 } }
    const shell = {
      _tag: "Configured",
      index: 0,
      tag: "Shell",
      block: "Shell",
      class: "task",
      id: "setup",
      span,
      icon: "terminal",
      step: true,
      effects: ["process"],
    }
    const broken = {
      _tag: "Misconfigured",
      index: 1,
      tag: "Shell",
      block: "Shell",
      class: "task",
      span,
      icon: "terminal",
      step: true,
      errors: [
        {
          _tag: "ConfigError",
          code: "badProp",
          message: "<Shell> needs the `command` prop.",
          location: { file: "/rb/runbook.mdx", span },
        },
      ],
    }
    for (const block of [shell, broken]) {
      const wire = JSON.parse(
        JSON.stringify(Schema.encodeSync(json)(Schema.decodeUnknownSync(json)(block))),
      )
      expect(wire).toEqual(block)
    }
    const others = [
      { ...shell, class: "display", effects: [], step: false },
      { ...shell, class: "form", effects: [] },
      { ...shell, class: "credential", effects: [] },
      ...["display", "form", "credential"].map((kind) => ({ ...broken, class: kind })),
    ]
    for (const block of others)
      expect(() => Schema.decodeUnknownSync(json, STRICT)(block)).toThrow(
        /Expected no excess property\n {2}at \["icon"\]/,
      )
    expect(() => Schema.decodeUnknownSync(json)({ ...shell, icon: "rocket" })).toThrow(
      /at \["icon"\]/,
    )
  })

  it("carries which props are a task's messages through JSON, on a task only", () => {
    const json = Schema.toCodecJson(DocumentBlock)
    const span = { start: { line: 3, column: 1 }, end: { line: 3, column: 30 } }
    const deploy = {
      _tag: "Configured",
      index: 0,
      tag: "Run",
      block: "Run",
      class: "task",
      id: "deploy",
      span,
      step: true,
      effects: ["process"],
      props: { doneMessage: "Deployed", failedMessage: "Not deployed" },
      messages: { success: "doneMessage", failure: "failedMessage" },
    }
    const wire = JSON.parse(
      JSON.stringify(Schema.encodeSync(json)(Schema.decodeUnknownSync(json)(deploy))),
    )
    expect(wire).toEqual(deploy)
    for (const other of OTHER_THAN_TASK)
      expect(() => Schema.decodeUnknownSync(json, STRICT)({ ...deploy, ...other })).toThrow(
        /Expected no excess property\n  at \["messages"\]/,
      )
    expect(() => Schema.decodeUnknownSync(json)({ ...deploy, messages: { success: 1 } })).toThrow(
      /at \["messages"\]\["success"\]/,
    )
  })

  it("carries what a read of a block's view data may do through JSON, on a display, form or task block only", () => {
    const json = Schema.toCodecJson(DocumentBlock)
    const span = { start: { line: 3, column: 1 }, end: { line: 3, column: 30 } }
    const shows = {
      _tag: "Configured",
      index: 0,
      tag: "Snippet",
      block: "Snippet",
      class: "display",
      span,
      step: false,
      effects: [],
      viewDataDoes: "fill in a template from the runbook and show the result",
    }
    for (const kind of [
      {},
      { class: "form", id: "pick", step: true },
      { class: "task", id: "gen", step: true, effects: ["files"] },
    ]) {
      const block = { ...shows, ...kind }
      const wire = JSON.parse(
        JSON.stringify(Schema.encodeSync(json)(Schema.decodeUnknownSync(json)(block))),
      )
      expect(wire).toEqual(block)
    }
    expect(() =>
      Schema.decodeUnknownSync(
        json,
        STRICT,
      )({
        ...shows,
        class: "credential",
        id: "x",
        step: true,
      }),
    ).toThrow(/Expected no excess property\n  at \["viewDataDoes"\]/)
    expect(() => Schema.decodeUnknownSync(json)({ ...shows, viewDataDoes: true })).toThrow(
      /at \["viewDataDoes"\]/,
    )
  })

  it("names a task's script files in its document, never their text", () => {
    const json = Schema.toCodecJson(DocumentView)
    const span = { start: { line: 3, column: 1 }, end: { line: 3, column: 30 } }
    const configured = {
      _tag: "Configured",
      index: 0,
      tag: "Run",
      block: "Run",
      class: "task",
      id: "greet",
      span,
      step: true,
      effects: ["process"],
      scriptFiles: ["greet.sh", "scripts/greet.py"],
    }
    const wire = {
      hash: `sha256:${"a".repeat(64)}`,
      tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
      blocks: [configured],
      warnings: [],
    }
    const decoded = Schema.decodeUnknownSync(json)(wire)
    expect(JSON.parse(JSON.stringify(Schema.encodeSync(json)(decoded)))).toEqual(wire)
    expect(() =>
      Schema.decodeUnknownSync(json)({
        ...wire,
        blocks: [{ ...configured, scriptFiles: [{ path: "greet.sh", text: "echo hi" }] }],
      }),
    ).toThrow(/at \["blocks"\]\[0\]\["scriptFiles"\]\[0\]/)
    expect(() =>
      Schema.decodeUnknownSync(json)({ ...wire, blocks: [{ ...configured, scriptFiles: [""] }] }),
    ).toThrow(/at \["blocks"\]\[0\]\["scriptFiles"\]\[0\]/)
    const { scriptFiles: _, ...scriptless } = configured
    expect(
      Schema.decodeUnknownSync(json)({ ...wire, blocks: [scriptless] }).blocks[0],
    ).not.toHaveProperty("scriptFiles")
  })

  it("says what a resumed session did not restore, and carries it through JSON", () => {
    const json = Schema.toCodecJson(SessionView)
    const view: SessionView = {
      session,
      name: sessionName("rb"),
      path: "/rb/runbook.mdx",
      blocks: [],
      shown: [],
      trust: { trusted: false, hash },
      warnings: [],
      resumed: {
        lastUsed: at,
        problems: [
          { _tag: "OlderVersion", version: 1, blocks: [greet] },
          { _tag: "RunbookChanged", blocks: [] },
        ],
      },
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(view)))
    expect(wire.resumed.lastUsed).toBe("2026-11-24T12:00:00.000Z")
    expect(Schema.decodeUnknownSync(json)(wire)).toEqual(view)
    const { resumed: _, ...started } = view
    expect(Schema.decodeUnknownSync(json)(Schema.encodeSync(json)(started))).toEqual(started)
    expect(() =>
      Schema.decodeUnknownSync(json)({
        ...wire,
        resumed: { ...wire.resumed, problems: [{ _tag: "Lost", blocks: [] }] },
      }),
    ).toThrow()
  })

  it("shows each field's type with only what it uses, and a regex rule's pattern as its text, through JSON", () => {
    const json = Schema.toCodecJson(FieldView)
    const common = {
      name: "slug",
      description: { type: "root", children: [] },
      required: true,
      sensitive: false,
      reviewed: false,
      linkedDefault: false,
      unresolved: [],
    } as const
    const slug: FieldView = {
      ...common,
      type: "string",
      multiline: true,
      validations: [
        { kind: "regex", pattern: "^[a-z]+$", message: "Lowercase letters." },
        LengthRule.make({ kind: "length", min: 1, max: 20 }),
        { kind: "required" },
      ],
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(slug)))
    expect(wire.validations[0]).toEqual({
      kind: "regex",
      pattern: "^[a-z]+$",
      message: "Lowercase letters.",
    })
    expect(Schema.decodeUnknownSync(json)(wire)).toEqual(slug)
    const strict = (value: unknown) =>
      Exit.isSuccess(Schema.decodeUnknownExit(json)(value, { onExcessProperty: "error" }))
    expect(strict({ ...wire, type: "enum", options: ["a"] })).toBe(false)
    const { multiline: _, ...oneLine } = wire
    expect(strict({ ...wire, markdown: true })).toBe(true)
    expect(strict({ ...wire, markdown: false })).toBe(false)
    expect(strict({ ...oneLine, type: "enum", options: ["a"], markdown: true })).toBe(false)
    expect(strict({ ...oneLine, type: "enum", options: ["a"] })).toBe(true)
    expect(strict({ ...oneLine, type: "list", options: ["a"] })).toBe(false)
    expect(strict({ ...oneLine, type: "list", items: { _tag: "Choices", options: ["a"] } })).toBe(
      true,
    )
    expect(strict({ ...oneLine, validations: [{ kind: "length", min: 1 }] })).toBe(false)
    expect(strict({ ...wire, placeholder: "acme", descriptionAsTip: true })).toBe(true)
    expect(strict({ ...oneLine, type: "enum", placeholder: "acme" })).toBe(false)
    expect(strict({ ...oneLine, tabs: { icons: {} } })).toBe(false)
    const tabs = (icon: string) => ({ ...oneLine, type: "enum", tabs: { icons: { a: icon } } })
    expect(strict(tabs("cloud"))).toBe(true)
    expect(strict(tabs("rocket"))).toBe(false)
    for (const browse of [{ kind: "folder", relativeTo: "working" }, { kind: "file" }])
      expect(strict({ ...oneLine, browse })).toBe(true)
    expect(strict({ ...oneLine, browse: { kind: "symlink" } })).toBe(false)
    expect(strict({ ...oneLine, browse: { kind: "folder", relativeTo: "runbook" } })).toBe(false)
    expect(strict({ ...oneLine, type: "enum", options: ["a"], browse: { kind: "folder" } })).toBe(
      false,
    )
  })

  it("tells an empty field from one holding an empty string", () => {
    const json = Schema.toCodecJson(FieldView)
    const field = (value: Partial<FieldView>): FieldView => ({
      name: "port",
      type: "int",
      description: { type: "root", children: [] },
      required: false,
      sensitive: false,
      validations: [],
      reviewed: false,
      linkedDefault: false,
      unresolved: [],
      ...value,
    })
    const empty = JSON.parse(JSON.stringify(Schema.encodeSync(json)(field({}))))
    expect("value" in empty).toBe(false)
    expect(Schema.decodeUnknownSync(json)(empty)).toEqual(field({}))
    const blank = field({ type: "string", value: { _tag: "Shown", value: "" } })
    expect(Schema.decodeUnknownSync(json)(Schema.encodeSync(json)(blank))).toEqual(blank)
  })

  it("always says whether a field's default is linked", () => {
    const json = Schema.toCodecJson(FieldView)
    const linked: FieldView = {
      name: "bucket",
      type: "string",
      description: { type: "root", children: [] },
      required: false,
      sensitive: false,
      default: "{{ .Project }}-state",
      linkedDefault: true,
      value: { _tag: "Shown", value: "{{ .Project }}-state" },
      resolvedValue: { _tag: "Shown", value: "acme-state" },
      validations: [],
      reviewed: false,
      unresolved: [],
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(linked)))
    expect(wire.linkedDefault).toBe(true)
    expect(Schema.decodeUnknownSync(json)(wire)).toEqual(linked)
    const { linkedDefault: _, ...unsaid } = wire
    expect(() => Schema.decodeUnknownSync(json)(unsaid)).toThrow()
  })

  it("says why nobody may change a field, locked or inherited, and nothing for one that can be changed", () => {
    const json = Schema.toCodecJson(FieldView)
    const field = (value: Partial<FieldView>): FieldView => ({
      name: "region",
      type: "string",
      description: { type: "root", children: [] },
      required: false,
      sensitive: false,
      validations: [],
      reviewed: false,
      linkedDefault: false,
      unresolved: [],
      ...value,
    })
    const wire = (view: FieldView) => JSON.parse(JSON.stringify(Schema.encodeSync(json)(view)))
    expect("readOnly" in wire(field({}))).toBe(false)
    for (const readOnly of ["locked", "inherited"] as const) {
      expect(wire(field({ readOnly })).readOnly).toBe(readOnly)
      expect(Schema.decodeUnknownSync(json)(wire(field({ readOnly })))).toEqual(field({ readOnly }))
    }
    expect(() => Schema.decodeUnknownSync(json)({ ...wire(field({})), readOnly: true })).toThrow()
    expect(() =>
      Schema.decodeUnknownSync(json)({ ...wire(field({})), readOnly: "imported" }),
    ).toThrow()
  })

  it("carries a form's sections in order, each saying whether it starts folded, and a field's description tree and entry schema, through JSON", () => {
    const json = Schema.toCodecJson(BlockView)
    const accounts: FieldView = {
      name: "accounts",
      type: "map",
      description: {
        type: "root",
        children: [
          {
            type: "paragraph",
            children: [
              { type: "text", value: "One entry per " },
              { type: "strong", children: [{ type: "text", value: "account" }] },
            ],
          },
        ],
      },
      required: false,
      sensitive: false,
      section: "Accounts",
      validations: [],
      reviewed: false,
      linkedDefault: false,
      unresolved: [],
      schema: { email: "string", id: "int" },
      schemaInstanceLabel: "Account name",
    }
    const view: BlockView = {
      block: config,
      tag: "Form",
      class: "form",
      status: idle,
      actions: ["run", "setValues", "confirmValues"],
      outputs: {},
      fields: [accounts],
      sections: [
        { name: "Accounts", collapsed: false },
        { name: "Advanced", collapsed: true },
        { name: "Settings", collapsed: false, foldable: true },
      ],
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(view)))
    expect(Schema.decodeUnknownSync(json)(wire)).toEqual(view)
    expect(() =>
      Schema.decodeUnknownSync(json)({ ...wire, sections: [{ name: "Advanced" }] }),
    ).toThrow(/at \["sections"\]\[0\]\["collapsed"\]/)
    expect(() =>
      Schema.decodeUnknownSync(json)({
        ...wire,
        sections: [{ name: "Settings", collapsed: false, foldable: false }],
      }),
    ).toThrow(/at \["sections"\]\[0\]\["foldable"\]/)
    expect(() =>
      Schema.decodeUnknownSync(json)({
        ...wire,
        fields: [{ ...wire.fields[0], schema: { id: "uuid" } }],
      }),
    ).toThrow(/at \["fields"\]\[0\]\["schema"\]\["id"\]/)
    expect(() =>
      Schema.decodeUnknownSync(json)({
        ...wire,
        fields: [{ ...wire.fields[0], description: "One entry per **account**" }],
      }),
    ).toThrow(/at \["fields"\]\[0\]\["description"\]/)
  })

  it("says which task a nested form is the own form of, and that it is no step", () => {
    const json = Schema.toCodecJson(DocumentBlock)
    const span = { start: { line: 4, column: 1 }, end: { line: 9, column: 10 } }
    const nested: DocumentBlock = {
      _tag: "Configured",
      index: 1,
      tag: "Form",
      block: "Form",
      class: "form",
      id: config,
      span,
      step: false,
      effects: [],
      nestedIn: 0,
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(nested)))
    expect(Schema.decodeUnknownSync(json)(wire)).toEqual(nested)
    for (const refused of [{ step: true }, { class: "task", tag: "Run", block: "Run", step: true }])
      expect(() => Schema.decodeUnknownSync(json, STRICT)({ ...wire, ...refused })).toThrow(
        /Expected no excess property\n  at \["nestedIn"\]/,
      )
    expect(() => Schema.decodeUnknownSync(json)({ ...wire, step: true, nestedIn: 0 })).not.toThrow()
    expect(Schema.decodeUnknownSync(json)({ ...wire, step: true })).not.toHaveProperty("nestedIn")
    const { nestedIn: _, ...placed } = wire
    expect(Schema.decodeUnknownSync(json)({ ...placed, step: true })).not.toHaveProperty("nestedIn")
  })

  it("says of a broken block whether it is a step, and which task's own form a broken one is", () => {
    const json = Schema.toCodecJson(DocumentBlock)
    const span = { start: { line: 4, column: 1 }, end: { line: 9, column: 10 } }
    const errors = [
      {
        _tag: "ConfigError",
        code: "badProp",
        message: "broken",
        location: { file: "/rb/runbook.mdx", span },
      },
    ]
    const broken = { _tag: "Misconfigured", index: 1, tag: "X", block: "X", span, errors }
    const shapes = [
      { class: "display", step: false },
      { class: "task", step: true },
      { class: "form", step: true },
      { class: "credential", step: true },
      { class: "form", step: false, nestedIn: 0 },
    ]
    for (const shape of shapes) {
      const decoded = Schema.decodeUnknownSync(json, STRICT)({ ...broken, ...shape })
      expect(decoded).toMatchObject(shape)
      expect(() =>
        Schema.decodeUnknownSync(json, STRICT)({ ...broken, class: shape.class }),
      ).toThrow()
    }
    for (const shape of shapes.filter(({ step }) => step))
      expect(() =>
        Schema.decodeUnknownSync(json, STRICT)({ ...broken, ...shape, nestedIn: 0 }),
      ).toThrow(/nestedIn/)
    expect(() =>
      Schema.decodeUnknownSync(json, STRICT)({ ...broken, class: "form", step: false }),
    ).toThrow()
  })

  it("carries a block's id as written only beside an id it differs from, configured or not", () => {
    const json = Schema.toCodecJson(DocumentBlock)
    const span = { start: { line: 4, column: 1 }, end: { line: 9, column: 10 } }
    const placed = { index: 0, tag: "Run", block: "Run", class: "task", span }
    const configured = { ...placed, _tag: "Configured", step: true, effects: [] }
    const misconfigured = {
      ...placed,
      _tag: "Misconfigured",
      step: true,
      errors: [
        {
          _tag: "ConfigError",
          code: "badProp",
          message: "<Run> needs the `command` prop.",
          location: { file: "/rb/runbook.mdx", span },
        },
      ],
    }
    for (const block of [configured, misconfigured]) {
      const written = { ...block, id: "check_git", idAsWritten: "check-git" }
      expect(Schema.decodeUnknownSync(json)(written)).toMatchObject({ idAsWritten: "check-git" })
      for (const refused of [
        { ...block, idAsWritten: "check-git" },
        { ...block, id: "check_git", idAsWritten: "check_git" },
      ])
        expect(() => Schema.decodeUnknownSync(json)(refused)).toThrow(
          "Expected idAsWritten only beside an id it differs from",
        )
    }
  })

  it("answers a form's submit with no run to follow", () => {
    const json = Schema.toCodecJson(RunResult)
    expect(Schema.decodeUnknownSync(json)({ _tag: "Submitted" })).toEqual({ _tag: "Submitted" })
  })

  it("has one answer for each way an action can end, no tag twice", () => {
    const tags = ActResult.members.map((member) => member.fields._tag.ast.literal)
    expect(tags.filter((tag, index) => tags.indexOf(tag) !== index)).toEqual([])
  })

  it("answers an action naming a target the block does not offer with what it does offer", () => {
    const json = Schema.toCodecJson(ActResult)
    const notOffered: ActResult = {
      _tag: "NotOffered",
      field: "id",
      value: "nope",
      offered: ["dev", "prod"],
    }
    expect(Schema.decodeUnknownSync(json)(notOffered)).toEqual(notOffered)
    expect(() => Schema.decodeUnknownSync(json)({ ...notOffered, field: "fields" })).toThrow()
  })

  it("says why a target typed at a level that takes one is not offered, through JSON", () => {
    const json = Schema.toCodecJson(ActResult)
    const refused: ActResult = {
      _tag: "NotOffered",
      field: "id",
      value: null,
      offered: ["https://gitlab.com"],
      message: "not a GitLab host, such as gitlab.example.com",
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(refused)))
    expect(wire.message).toBe("not a GitLab host, such as gitlab.example.com")
    expect(Schema.decodeUnknownSync(json)(wire)).toEqual(refused)
  })

  it("carries a level that takes a typed target, its label and placeholder, to every client through JSON", () => {
    const json = Schema.toCodecJson(EventEnvelope)
    const envelope: EventEnvelope = {
      session,
      sequence: 4,
      at,
      event: {
        _tag: "CredentialChanged",
        block: greet,
        state: {
          _tag: "ChoosingTarget",
          level: {
            name: "host",
            label: "Host",
            chosen: "beforeSignIn",
            typed: { label: "Other instance…", placeholder: "gitlab.example.com" },
          },
          options: [{ id: "https://gitlab.com", name: "gitlab.com" }],
          chosen: { provider: { id: "gitlab", name: "GitLab" } },
        },
      },
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(envelope)))
    expect(wire.event.state.level.typed).toEqual({
      label: "Other instance…",
      placeholder: "gitlab.example.com",
    })
    expect(Schema.decodeUnknownSync(json)(wire)).toEqual(envelope)
    wire.event.state.level.typed = { placeholder: "gitlab.example.com" }
    expect(() => Schema.decodeUnknownSync(json)(wire)).toThrow()
  })

  it("asks approval for a run, a stop, a reset and a credential action that uses or forgets a login, and for nothing else, through JSON", () => {
    const json = Schema.toCodecJson(Approval)
    const approval = Schema.decodeUnknownSync(ApprovalId)("a1")
    for (const action of [
      "run",
      "cancel",
      "reset",
      "Confirm",
      "SignIn",
      "ChooseTarget",
      "Switch",
      "SignOut",
    ]) {
      const asked = { approval, block: greet, action }
      const decoded: unknown = Schema.decodeUnknownSync(json)(asked)
      expect(decoded).toEqual(asked)
    }
    for (const action of ["Submit", "Decline", "Cancel", "CheckAgain", "approve"])
      expect(() => Schema.decodeUnknownSync(json)({ approval, block: greet, action })).toThrow()
    expectTypeOf<Exclude<Approval["action"], "run" | "cancel" | "reset">>().toExtend<
      CredentialAction["_tag"]
    >()
  })

  it("puts each credential action in one of the lists, waits for approval or never waits, and none in both", () => {
    type Waits = (typeof APPROVED_CREDENTIAL_ACTIONS)[number]
    type NeverWaits = (typeof NEVER_WAITING_CREDENTIAL_ACTIONS)[number]
    expectTypeOf<Waits | NeverWaits>().toEqualTypeOf<CredentialAction["_tag"]>()
    expectTypeOf<Extract<Waits, NeverWaits>>().toBeNever()
  })

  it("says which state refused an action: a credential state, Blocked or Misconfigured, and nothing else", () => {
    const json = Schema.toCodecJson(ActResult)
    const states = [...Object.keys(TRANSITIONS), "Blocked", "Misconfigured"]
    for (const state of states) {
      const decoded: unknown = Schema.decodeUnknownSync(json)({ _tag: "NotAllowed", state })
      expect(decoded).toEqual({ _tag: "NotAllowed", state })
    }
    expect(() => Schema.decodeUnknownSync(json)({ _tag: "NotAllowed", state: "Asleep" })).toThrow()
    const held = { _tag: "NotAllowed", state: "Ready", signingOut: true }
    const heard: unknown = Schema.decodeUnknownSync(json)(held)
    expect(heard).toEqual(held)
    expect(() => Schema.decodeUnknownSync(json)({ ...held, signingOut: false })).toThrow()
    type State = Extract<ActResult, { _tag: "NotAllowed" }>["state"]
    expectTypeOf<State>().toEqualTypeOf<CredentialStateTag | "Blocked" | "Misconfigured">()
  })

  it("refuses an agent's credential action for a form not yet Submitted as it refuses a run, through JSON", () => {
    const form = Schema.decodeUnknownSync(BlockId)("config")
    const reason = {
      _tag: "Blocked",
      by: [{ _tag: "WaitingFor", block: form, capability: "values" }],
    } as const
    const json = Schema.toCodecJson(ActResult)
    const refused: ActResult = { _tag: "Refused", reason }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(refused)))
    const run: RunResult = { _tag: "Refused", reason }
    expect(wire).toEqual(Schema.encodeSync(Schema.toCodecJson(RunResult))(run))
    expect(Schema.decodeUnknownSync(json)(wire)).toEqual(refused)
    for (const other of [{ _tag: "NeedsInput", fields: ["region"] }, { _tag: "AlreadyRunning" }])
      expect(() => Schema.decodeUnknownSync(json)({ _tag: "Refused", reason: other })).toThrow(
        /at \["reason"\]/,
      )
  })

  it("refuses a setting it does not have, naming each one, and a value a setting does not take", () => {
    // What a transport's server decodes the payload with (RpcServer reads the annotation).
    const options = Context.get(ChangeSettings.annotations, Rpc.ParseOptions)
    const change = (changes: unknown) =>
      Schema.decodeUnknownSync(ChangeSettings.payloadSchema)({ changes }, options)
    expect(change({ theme: "dark", caBundleFile: null })).toEqual({
      changes: { theme: "dark", caBundleFile: null },
    })
    expect(() => change({ theme: "dark", fontSize: 12, accent: "red" })).toThrow(
      /at \["changes"\]\["fontSize"\][\s\S]*at \["changes"\]\["accent"\]/,
    )
    expect(() => change({ theme: "purple" })).toThrow(/at \["changes"\]\["theme"\]/)
    expect(() => change({ caBundleFile: "certs/ca.pem" })).toThrow(/Expected an absolute path/)
  })

  it("keeps what a runbook's display blocks were hidden under, by runbook, within bounds", () => {
    const hidden = (value: unknown) =>
      Schema.decodeUnknownSync(Settings.fields.hiddenInRunbooks)(value, { errors: "all" })
    const runbook = (n: number) => `/runbooks/r${n}/runbook.mdx`
    const kept = [{ runbook: runbook(1), keys: ["welcome", "billing"] }]
    expect<unknown>(hidden(kept)).toEqual(kept)
    expect(hidden([])).toEqual([])
    const full = Array.from({ length: HIDDEN_LIMITS.runbooks }, (_, n) => ({
      runbook: runbook(n),
      keys: [...Array(HIDDEN_LIMITS.keys).keys()].map((k) =>
        `k${k}`.padEnd(HIDDEN_LIMITS.keyLength, "x"),
      ),
    }))
    expect<unknown>(hidden(full)).toEqual(full)
    expect(() => hidden([...full, { runbook: runbook(99), keys: ["a"] }])).toThrow()
    expect(() => hidden([{ runbook: runbook(1), keys: [...full[0]!.keys, "one-more"] }])).toThrow()
    expect(() =>
      hidden([{ runbook: runbook(1), keys: ["x".repeat(HIDDEN_LIMITS.keyLength + 1)] }]),
    ).toThrow()
    expect(() => hidden([{ runbook: runbook(1), keys: [""] }])).toThrow()
    expect(() => hidden([{ runbook: runbook(1), keys: [] }])).toThrow()
    expect(() => hidden([{ runbook: "r1/runbook.mdx", keys: ["a"] }])).toThrow(
      /Expected an absolute path/,
    )
    // At its bounds, with every other setting at its longest, it fits in the settings file.
    const longest = JSON.stringify({
      version: 1,
      settings: {
        hiddenInRunbooks: full.map((entry, n) => ({
          ...entry,
          runbook: `/${"r".repeat(HIDDEN_LIMITS.runbookPath - 6)}${String(n).padStart(4, "0")}`,
        })),
        caBundleFile: `/${"c".repeat(4095)}`,
        proxy: `http://${"p".repeat(2033)}:1`,
      },
    })
    expect(longest.length).toBeLessThan(MAX_SETTINGS_BYTES)
  })

  it("takes a proxy only as an http or https URL with no user name or password, and does not echo one", () => {
    const proxy = (value: string) =>
      Schema.decodeUnknownSync(Settings.fields.proxy)(value, { errors: "all" })
    for (const url of ["http://proxy.example.com:3128", "https://10.0.0.1:8443/"])
      expect(proxy(url)).toBe(url)
    expect(() => proxy("socks5://proxy:1080")).toThrow("Expected an http:// or https:// proxy URL.")
    expect(() => proxy("proxy.example.com")).toThrow("Expected a URL")
    expect(() => proxy("http://proxy:3128/path")).toThrow("no path")
    let message = ""
    try {
      proxy("http://me:hunter2@proxy:3128")
    } catch (error) {
      message = String(error)
    }
    expect(message).toContain("may not hold a user name or password")
    expect(message).not.toContain("hunter2")
  })

  it("carries the settings through JSON, a setting with no value as null", () => {
    const json = Schema.toCodecJson(SettingsView)
    const view: SettingsView = {
      settings: {
        theme: "dark",
        instructionMode: false,
        runbookWidth: null,
        askAboutGeneratedFiles: true,
        autoAccept: false,
        editedFiles: "ask",
        caBundleFile: "/etc/corp/ca.pem",
        proxy: null,
        agentAccess: false,
        confirmAgentRuns: true,
        hiddenInRunbooks: [{ runbook: "/runbooks/deploy/runbook.mdx", keys: ["welcome"] }],
        zoom: -3.5,
        contentsWithChapters: false,
        contentsWithoutChapters: true,
      },
      file: "/data/settings.json",
      problems: [{ _tag: "Newer", version: 2 }],
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(view)))
    expect(wire.settings.proxy).toBeNull()
    expect(Schema.decodeUnknownSync(json)(wire)).toEqual(view)
  })

  it("carries a document through JSON: only JSON props, and a misconfigured block's errors", () => {
    const json = Schema.toCodecJson(DocumentView)
    const span = { start: { line: 3, column: 1 }, end: { line: 3, column: 30 } }
    const place = { tag: "Run", block: "Run", class: "task", span } as const
    const configured: DocumentBlock = {
      _tag: "Configured",
      index: 0,
      ...place,
      id: greet,
      title: "Greet",
      step: true,
      effects: ["process"],
      props: { command: "echo hi", args: ["-n", 1, true, null] },
    }
    const misconfigured: DocumentBlock = {
      _tag: "Misconfigured",
      index: 1,
      ...place,
      step: true,
      errors: [
        new ConfigError({
          code: "badProp",
          message: "`args` is not a list.",
          location: { file: "/rb/runbook.mdx", span, block: { tag: "Run" }, prop: "args" },
        }),
      ],
    }
    const document: DocumentView = {
      hash,
      title: "Deploy",
      tree: {
        type: "root",
        children: [
          { type: "heading", depth: 1, children: [{ type: "text", value: "Deploy" }] },
          { type: "block", index: 0, children: [] },
          { type: "block", index: 1, children: [] },
        ],
      },
      blocks: [configured, misconfigured],
      warnings: [],
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(document)))
    expect(Schema.decodeUnknownSync(json)(wire)).toEqual(document)

    expect(() =>
      Schema.encodeUnknownSync(json)({
        ...document,
        blocks: [{ ...configured, props: { at: new Date(0) } }],
      }),
    ).toThrow(/Expected JSON value/)
    const [, wireMisconfigured] = wire.blocks
    expect(() =>
      Schema.decodeUnknownSync(json)({
        ...wire,
        blocks: [wire.blocks[0], { ...wireMisconfigured, errors: [] }],
      }),
    ).toThrow(/at \["blocks"\]\[1\]/)
  })

  it("carries a page's noun through JSON, configured or not, on a display block only", () => {
    const json = Schema.toCodecJson(DocumentBlock)
    const span = { start: { line: 3, column: 1 }, end: { line: 7, column: 8 } }
    const place = { tag: "Part", block: "Part", class: "display", span } as const
    const configured: DocumentBlock = {
      _tag: "Configured",
      index: 0,
      ...place,
      page: { noun: "part" },
      step: false,
      effects: [],
      props: { title: "One" },
    }
    const misconfigured: DocumentBlock = {
      _tag: "Misconfigured",
      index: 1,
      ...place,
      page: { noun: "part" },
      step: false,
      errors: [
        new ConfigError({
          code: "badProp",
          message: "<Part> needs the `title` prop.",
          location: { file: "/rb/runbook.mdx", span, block: { tag: "Part" }, prop: "title" },
        }),
      ],
    }
    for (const block of [configured, misconfigured]) {
      const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(block)))
      expect(Schema.decodeUnknownSync(json)(wire)).toEqual(block)
      expect(() =>
        Schema.decodeUnknownSync(
          json,
          STRICT,
        )({
          ...wire,
          class: "task",
          tag: "Run",
          block: "Run",
          step: true,
        }),
      ).toThrow(/Expected no excess property\n  at \["page"\]/)
    }
  })

  it("carries the hash of what a document holds, and refuses one without it", () => {
    const json = Schema.toCodecJson(DocumentView)
    const document: DocumentView = {
      hash,
      tree: { type: "root", children: [] },
      blocks: [],
      warnings: [],
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(document)))
    expect(wire.hash).toBe(`sha256:${"a".repeat(64)}`)
    expect(Schema.decodeUnknownSync(json)(wire)).toEqual(document)
    const { hash: _, ...unhashed } = wire
    expect(() => Schema.decodeUnknownSync(json)(unhashed)).toThrow(/at \["hash"\]/)
  })

  it("refuses a document whose blocks are not each at the place their index says", () => {
    const start = { line: 1, column: 1 }
    const block = (index: number): DocumentView["blocks"][number] => ({
      _tag: "Configured",
      index,
      tag: "Probe",
      block: "Probe",
      class: "form",
      step: true,
      effects: [],
      span: { start, end: start },
    })
    const document = (...indices: ReadonlyArray<number>) => ({
      hash,
      tree: { type: "root", children: [] },
      blocks: indices.map(block),
      warnings: [],
    })
    const decode = Schema.decodeUnknownSync(DocumentView)
    expect(decode(document(0, 1)).blocks).toHaveLength(2)
    expect(() => decode(document(0, 2))).toThrow("Expected the index of blocks[1] to be 1.")
    expect(() => decode(document(1))).toThrow("Expected the index of blocks[0] to be 0.")
  })

  it("says the session reloaded its runbook, or why it holds a reload back, through JSON", () => {
    const json = Schema.toCodecJson(EventEnvelope)
    const invalid = new ConfigError({
      code: "syntax",
      message: "Expected a closing tag for `<Run>`.",
      location: {
        file: "/rb/runbook.mdx",
        span: { start: { line: 3, column: 1 }, end: { line: 3, column: 6 } },
      },
    })
    const events: ReadonlyArray<EngineEvent> = [
      { _tag: "DocumentChanged", hash },
      { _tag: "ReloadHeldChanged", held: { _tag: "Running", blocks: [greet] } },
      { _tag: "ReloadHeldChanged", held: { _tag: "Invalid", errors: [invalid], warnings: [] } },
      {
        _tag: "ReloadHeldChanged",
        held: { _tag: "Unreadable", message: "There is no file at /rb/runbook.mdx." },
      },
      { _tag: "ReloadHeldChanged" },
    ]
    for (const [sequence, event] of events.entries()) {
      const envelope: EventEnvelope = { session, sequence, at, event }
      const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(envelope)))
      expect(Schema.decodeUnknownSync(json)(wire)).toEqual(envelope)
    }
    const running = { session, sequence: 0, at: "2026-11-24T12:00:00.000Z" }
    expect(() =>
      Schema.decodeUnknownSync(json)({
        ...running,
        event: { _tag: "ReloadHeldChanged", held: { _tag: "Running", blocks: [] } },
      }),
    ).toThrow(/at \["event"\]\["held"\]\["blocks"\]/)

    const view = Schema.toCodecJson(SessionView)
    const held: SessionView = {
      session,
      name: sessionName("rb"),
      path: "/rb/runbook.mdx",
      blocks: [],
      shown: [],
      trust: { trusted: true, hash },
      warnings: [],
      reloadHeld: { _tag: "Running", blocks: [greet] },
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(view)(held)))
    expect(wire.reloadHeld).toEqual({ _tag: "Running", blocks: ["greet"] })
    expect(Schema.decodeUnknownSync(view)(wire)).toEqual(held)
  })

  it("says a block's actions changed, and what they are, through JSON, and refuses one it doesn't know", () => {
    const json = Schema.toCodecJson(EventEnvelope)
    const envelope: EventEnvelope = {
      session,
      sequence: 0,
      at,
      event: { _tag: "BlockActionsChanged", block: greet, actions: ["reset"] },
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(envelope)))
    expect(wire.event).toEqual({ _tag: "BlockActionsChanged", block: "greet", actions: ["reset"] })
    expect(Schema.decodeUnknownSync(json)(wire)).toEqual(envelope)
    expect(() =>
      Schema.decodeUnknownSync(json)({ ...wire, event: { ...wire.event, actions: ["launch"] } }),
    ).toThrow()
  })

  it("says the session stopped watching, and why, through JSON", () => {
    const message =
      "Runbooks could not watch /rb/runbook.mdx for changes: ENOSPC: System limit for number of file watchers reached."
    const json = Schema.toCodecJson(EventEnvelope)
    const envelope: EventEnvelope = {
      session,
      sequence: 0,
      at,
      event: { _tag: "Unwatched", message },
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(envelope)))
    expect(wire.event).toEqual({ _tag: "Unwatched", message })
    expect(Schema.decodeUnknownSync(json)(wire)).toEqual(envelope)

    const view = Schema.toCodecJson(SessionView)
    const unwatched: SessionView = {
      session,
      name: sessionName("rb"),
      path: "/rb/runbook.mdx",
      blocks: [],
      shown: [],
      trust: { trusted: true, hash },
      warnings: [],
      unwatched: { message },
    }
    const viewWire = JSON.parse(JSON.stringify(Schema.encodeSync(view)(unwatched)))
    expect(viewWire.unwatched).toEqual({ message })
    expect(Schema.decodeUnknownSync(view)(viewWire)).toEqual(unwatched)
  })

  it("says what is at the runbook's path now, and that it is again what the session read, through JSON", () => {
    const json = Schema.toCodecJson(EventEnvelope)
    const view = Schema.toCodecJson(SessionView)
    const onDisk: ReadonlyArray<RunbookOnDisk | undefined> = [
      { _tag: "Changed", hash },
      { _tag: "Gone", path: "/rb/runbook.mdx" },
      undefined,
    ]
    for (const now of onDisk) {
      const said = now === undefined ? {} : { runbookOnDisk: now }
      const event = { _tag: "RunbookOnDiskChanged", ...said } as const
      const envelope: EventEnvelope = { session, sequence: 0, at, event }
      const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(envelope)))
      expect(wire.event).toEqual(event)
      expect(Schema.decodeUnknownSync(json)(wire)).toEqual(envelope)

      const shown: SessionView = {
        session,
        name: sessionName("rb"),
        path: "/rb/runbook.mdx",
        blocks: [],
        shown: [],
        trust: { trusted: true, hash },
        warnings: [],
        ...said,
      }
      const viewWire = JSON.parse(JSON.stringify(Schema.encodeSync(view)(shown)))
      expect(viewWire.runbookOnDisk).toEqual(now)
      expect(Schema.decodeUnknownSync(view)(viewWire)).toEqual(shown)
    }
  })

  it("says the session is not saved, and why, and that it is again, through JSON", () => {
    const message =
      "This session is not being saved. The session store could not save a session event: database is locked."
    const json = Schema.toCodecJson(EventEnvelope)
    for (const event of [
      { _tag: "NotSavedChanged", notSaved: { message } },
      { _tag: "NotSavedChanged" },
    ] as const) {
      const envelope: EventEnvelope = { session, sequence: 0, at, event }
      const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(envelope)))
      expect(wire.event).toEqual(event)
      expect(Schema.decodeUnknownSync(json)(wire)).toEqual(envelope)
    }

    const view = Schema.toCodecJson(SessionView)
    const notSaved: SessionView = {
      session,
      name: sessionName("rb"),
      path: "/rb/runbook.mdx",
      blocks: [],
      shown: [],
      trust: { trusted: true, hash },
      warnings: [],
      notSaved: { message },
    }
    const viewWire = JSON.parse(JSON.stringify(Schema.encodeSync(view)(notSaved)))
    expect(viewWire.notSaved).toEqual({ message })
    expect(Schema.decodeUnknownSync(view)(viewWire)).toEqual(notSaved)
  })

  it("says which block finished the session, and when, through JSON", () => {
    const block = Schema.decodeSync(BlockId)("done")
    const json = Schema.toCodecJson(EventEnvelope)
    const envelope: EventEnvelope = {
      session,
      sequence: 4,
      at,
      event: { _tag: "SessionFinished", block },
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(envelope)))
    expect(wire.event).toEqual({ _tag: "SessionFinished", block: "done" })
    expect(Schema.decodeUnknownSync(json)(wire)).toEqual(envelope)

    const view = Schema.toCodecJson(SessionView)
    const finished: SessionView = {
      session,
      name: sessionName("rb"),
      path: "/rb/runbook.mdx",
      blocks: [],
      shown: [],
      trust: { trusted: true, hash },
      warnings: [],
      finished: { at, block },
    }
    const viewWire = JSON.parse(JSON.stringify(Schema.encodeSync(view)(finished)))
    expect(viewWire.finished).toEqual({ at: wire.at, block: "done" })
    expect(Schema.decodeUnknownSync(view)(viewWire)).toEqual(finished)
  })

  it("renames a session as a person, answers each outcome, and says the new name, through JSON", () => {
    const payload = Schema.toCodecJson(RenameSession.payloadSchema)
    expect(
      Schema.decodeUnknownSync(payload)({
        session: "00000000-0000-7000-8000-000000000001",
        name: "prod-deploy",
      }),
    ).toEqual({
      session,
      name: "prod-deploy",
    })
    expect(() =>
      Schema.decodeUnknownSync(payload)({ session: "00000000-0000-7000-8000-000000000001" }),
    ).toThrow(/name/)
    const result = Schema.toCodecJson(RenameResult)
    for (const answer of [
      { _tag: "Renamed", name: sessionName("prod-deploy") },
      { _tag: "NameInvalid", problem: "Enter a name." },
      { _tag: "NameTaken" },
    ] as const)
      expect(Schema.decodeUnknownSync(result)(JSON.parse(JSON.stringify(answer)))).toEqual(answer)
    expect(() => Schema.decodeUnknownSync(result)({ _tag: "Renamed" })).toThrow(/name/)

    const json = Schema.toCodecJson(EventEnvelope)
    const envelope: EventEnvelope = {
      session,
      sequence: 5,
      at,
      event: { _tag: "SessionRenamed", name: sessionName("prod-deploy") },
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(envelope)))
    expect(wire.event).toEqual({ _tag: "SessionRenamed", name: "prod-deploy" })
    expect(Schema.decodeUnknownSync(json)(wire)).toEqual(envelope)
    expect(PERSON_ONLY).toContain("RenameSession")
  })

  it("names each window command main sends the page, File > Start New Session's among them, through JSON", () => {
    expect(WINDOW_COMMANDS).toEqual([
      "find",
      "findNext",
      "findPrevious",
      "commandPalette",
      "openFromUrl",
      "switchSession",
      "renameSession",
      "resetSession",
      "preferences",
      "customCa",
      "launchNotice",
    ])
    const sent = Schema.toCodecJson(WindowCommandSent)
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(sent)({ command: "resetSession" })))
    expect(wire).toEqual({ command: "resetSession" })
    expect(Schema.decodeUnknownSync(sent)(wire)).toEqual({ command: "resetSession" })
  })

  it("says when a resumed session was finished, if it was, through JSON", () => {
    const view = Schema.toCodecJson(SessionView)
    const resumed: SessionView = {
      session,
      name: sessionName("brave-badger"),
      path: "/rb/runbook.mdx",
      blocks: [],
      shown: [],
      trust: { trusted: false, hash },
      warnings: [],
      resumed: { lastUsed: at, problems: [], finishedAt: at },
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(view)(resumed)))
    expect(wire.resumed).toEqual({
      lastUsed: wire.resumed.lastUsed,
      problems: [],
      finishedAt: wire.resumed.lastUsed,
    })
    expect(Schema.decodeUnknownSync(view)(wire)).toEqual(resumed)
    const { finishedAt: _, ...unfinished } = wire.resumed
    expect(
      Schema.decodeUnknownSync(view)({ ...wire, resumed: unfinished }).resumed,
    ).not.toHaveProperty("finishedAt")
  })

  it("lists saved sessions within a limit, and resumes, resets and deletes one as a person, through JSON", () => {
    const list = Schema.toCodecJson(SavedSessions)
    const saved = {
      session: "00000000-0000-7000-8000-000000000001",
      name: "brave-badger",
      path: "/rb/runbook.mdx",
      createdAt: "2026-11-20T09:00:00.000Z",
      usedAt: "2026-11-24T12:00:00.000Z",
      finishedAt: "2026-11-24T11:00:00.000Z",
      openedBy: "agent",
      runbookFound: true,
    }
    const { openedBy: _openedBy, ...notOpen } = saved
    expect(
      Schema.decodeUnknownSync(list)({ sessions: [notOpen], more: false }).sessions[0],
    ).not.toHaveProperty("openedBy")
    const decoded = Schema.decodeUnknownSync(list)({ sessions: [saved], more: true })
    expect(JSON.parse(JSON.stringify(Schema.encodeSync(list)(decoded)))).toEqual({
      sessions: [saved],
      more: true,
    })
    const { finishedAt: _, ...unfinished } = saved
    expect(
      Schema.decodeUnknownSync(list)({ sessions: [unfinished], more: false }).sessions[0],
    ).not.toHaveProperty("finishedAt")
    expect(() =>
      Schema.decodeUnknownSync(list)({ sessions: [{ ...saved, runbookFound: undefined }] }),
    ).toThrow(/runbookFound/)
    expect(LIMITS.maxSavedSessions).toBe(200)

    const resume = Schema.toCodecJson(ResumeSession.payloadSchema)
    expect(
      Schema.decodeUnknownSync(resume)({ session: "00000000-0000-7000-8000-000000000001" }),
    ).toEqual({ session })
    expect(
      Schema.decodeUnknownSync(resume)({
        session: "00000000-0000-7000-8000-000000000001",
        replacing: "00000000-0000-7000-8000-000000000002",
      }),
    ).toEqual({
      session,
      replacing: Schema.decodeSync(SessionId)("00000000-0000-7000-8000-000000000002"),
    })
    const resumed = Schema.toCodecJson(ResumeResult)
    expect(JSON.parse(JSON.stringify(Schema.encodeSync(resumed)({ _tag: "SessionOpen" })))).toEqual(
      { _tag: "SessionOpen" },
    )
    expect(Schema.decodeUnknownSync(resumed)({ _tag: "SessionOpen" })).toEqual({
      _tag: "SessionOpen",
    })
    expect(
      Schema.decodeUnknownSync(Schema.toCodecJson(ResetSession.payloadSchema))({
        session: "00000000-0000-7000-8000-000000000001",
      }),
    ).toEqual({ session })
    expect(
      Schema.decodeUnknownSync(Schema.toCodecJson(DeleteSavedSession.payloadSchema))({
        session: "00000000-0000-7000-8000-000000000001",
      }),
    ).toEqual({ session })
    const deleted = Schema.toCodecJson(DeleteResult)
    for (const answer of [
      { _tag: "Deleted" },
      { _tag: "SessionOpen" },
      { _tag: "NotTrashed", message: "The trash is full." },
    ] as const)
      expect(Schema.decodeUnknownSync(deleted)(JSON.parse(JSON.stringify(answer)))).toEqual(answer)
    expect(PERSON_ONLY).toEqual(
      expect.arrayContaining([
        "ListSavedSessions",
        "ResumeSession",
        "ResetSession",
        "DeleteSavedSession",
      ]),
    )
  })

  it("says the sessions database could not answer a list, resume or delete, with why, through JSON", () => {
    const unreadable = {
      _tag: "SessionsUnreadable",
      message: "The session store could not list the sessions: disk I/O error",
    }
    for (const command of [ListSavedSessions, ResumeSession, DeleteSavedSession]) {
      const errors = Schema.toCodecJson(command.errorSchema)
      const decoded = Schema.decodeUnknownSync(errors)(unreadable)
      expect(decoded).toBeInstanceOf(SessionsUnreadable)
      expect(decoded).toMatchObject({ message: unreadable.message })
      expect(JSON.parse(JSON.stringify(Schema.encodeSync(errors)(decoded)))).toEqual(unreadable)
      expect(() => Schema.decodeUnknownSync(errors)({ _tag: "SessionsUnreadable" })).toThrow(
        /message/,
      )
    }
    expect(() =>
      Schema.decodeUnknownSync(Schema.toCodecJson(ResetSession.errorSchema))(unreadable),
    ).toThrow()
  })

  it("asks what a launch opens, with a runbook or none and the folder it came from, and answers it, through JSON", () => {
    const payload = Schema.toCodecJson(LaunchRunbook.payloadSchema)
    for (const asked of [
      { path: "/rb/runbook.mdx", launchedFrom: "/work/infra", watch: "notice" },
      { launchedFrom: "/work/infra" },
      {},
    ] as const)
      expect(Schema.decodeUnknownSync(payload)(JSON.parse(JSON.stringify(asked)))).toEqual(asked)
    expect(() => Schema.decodeUnknownSync(payload)({ launchedFrom: "infra" })).toThrow()
    // Linux's longest path, as the session saves it.
    expect(LIMITS.maxLaunchFolderLength).toBe(4096)
    const longest = `/${"a".repeat(4095)}`
    expect(Schema.decodeUnknownSync(payload)({ launchedFrom: longest })).toEqual({
      launchedFrom: longest,
    })
    expect(() => Schema.decodeUnknownSync(payload)({ launchedFrom: `${longest}a` })).toThrow()
    const answered = Schema.toCodecJson(LaunchResult)
    const invalid: LaunchResult = {
      _tag: "Invalid",
      errors: [
        new ConfigError({
          code: "syntax",
          message: "Expected a closing tag for `<Run>`.",
          location: {
            file: "/rb/runbook.mdx",
            span: { start: { line: 3, column: 1 }, end: { line: 3, column: 6 } },
          },
        }),
      ],
      warnings: [],
    }
    for (const answer of [{ _tag: "NothingToResume" }, invalid] as const) {
      const wire = JSON.parse(JSON.stringify(Schema.encodeSync(answered)(answer)))
      expect(Schema.decodeUnknownSync(answered)(wire)).toEqual(answer)
    }
    expect(PERSON_ONLY).toContain("LaunchRunbook")
    expect(PERSON_ONLY).toContain("CheckLaunch")
  })

  it("carries a remote source to open, of at most maxRemoteSourceLength characters, and why it can't open, for a person only, through JSON", () => {
    const payload = Schema.toCodecJson(OpenFromUrl.payloadSchema)
    const longest = `github.com/org/repo//${"a".repeat(LIMITS.maxRemoteSourceLength - 21)}`
    expect(longest).toHaveLength(LIMITS.maxRemoteSourceLength)
    expect(Schema.decodeUnknownSync(payload)({ source: longest })).toEqual({ source: longest })
    expect(() => Schema.decodeUnknownSync(payload)({ source: `${longest}a` })).toThrow()
    const errors = Schema.toCodecJson(OpenFromUrl.errorSchema)
    const failure = new RemoteSourceError({
      url: "github.com/org/gone",
      message: "authentication required for github.com/org/gone",
    })
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(errors)(failure)))
    const decoded = Schema.decodeUnknownSync(errors)(wire)
    expect(decoded).toBeInstanceOf(RemoteSourceError)
    expect(decoded).toEqual(failure)
    expect(PERSON_ONLY).toContain("OpenFromUrl")
    expect(Object.values(BASELINE_MCP_TOOLS)).not.toContain("OpenFromUrl")
  })

  it("carries why main installed no runbooks command, for a person only, through JSON", () => {
    const errors = Schema.toCodecJson(InstallCli.errorSchema)
    const failure = new CliInstallError({
      message:
        "The 'runbooks' command can only be installed from an installed copy of Runbooks, not a development build.",
    })
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(errors)(failure)))
    const decoded = Schema.decodeUnknownSync(errors)(wire)
    expect(decoded).toBeInstanceOf(CliInstallError)
    expect(decoded).toEqual(failure)
    expect(PERSON_ONLY).toContain("InstallCli")
    expect(Object.values(BASELINE_MCP_TOOLS)).not.toContain("InstallCli")
  })

  it("carries a pick of a folder or a file, where its dialog starts, the absolute path picked or a cancel, of at most maxPickedPathLength characters, and why none came, for a person only, through JSON", () => {
    const payload = Schema.decodeUnknownSync(Schema.toCodecJson(PickPath.payloadSchema))
    const longest = `/${"a".repeat(LIMITS.maxPickedPathLength - 1)}`
    expect(payload({ kind: "folder" })).toEqual({ kind: "folder" })
    expect(payload({ kind: "file", startIn: longest })).toEqual({ kind: "file", startIn: longest })
    expect(() => payload({ kind: "folder", startIn: `${longest}a` })).toThrow()
    expect(() => payload({ kind: "folder", startIn: "work/session" })).toThrow()
    expect(() => payload({ kind: "symlink" })).toThrow()
    const answer = Schema.decodeUnknownSync(Schema.toCodecJson(PickPath.successSchema))
    for (const path of [longest, "C:\\Users\\me\\infra", "\\\\host\\share\\infra"])
      expect(answer(JSON.parse(JSON.stringify({ _tag: "Picked", path })))).toEqual({
        _tag: "Picked",
        path,
      })
    expect(answer({ _tag: "Cancelled" })).toEqual({ _tag: "Cancelled" })
    expect(() => answer({ _tag: "Picked", path: `${longest}a` })).toThrow()
    expect(() => answer({ _tag: "Picked", path: "infra" })).toThrow()
    const errors = Schema.toCodecJson(PickPath.errorSchema)
    const failure = new PickPathError({
      message: "Only the Runbooks app shows a dialog to pick a path.",
    })
    const decoded = Schema.decodeUnknownSync(errors)(
      JSON.parse(JSON.stringify(Schema.encodeSync(errors)(failure))),
    )
    expect(decoded).toBeInstanceOf(PickPathError)
    expect(decoded).toEqual(failure)
    expect(PERSON_ONLY).toContain("PickPath")
    expect(Object.values(BASELINE_MCP_TOOLS)).not.toContain("PickPath")
  })

  it("carries a person's lookup as JSON each way, with its refusals and its block's failure as the errors a client branches on", () => {
    const payload = Schema.decodeUnknownSync(Schema.toCodecJson(Lookup.payloadSchema))
    expect(
      payload({
        session: "00000000-0000-7000-8000-000000000001",
        block: "clone",
        request: { _tag: "Owners" },
      }),
    ).toEqual({
      session,
      block: blockId("clone"),
      request: { _tag: "Owners" },
    })
    expect(() =>
      payload({ session: "00000000-0000-7000-8000-000000000001", block: "clone" }),
    ).toThrow()
    const reply = Schema.decodeUnknownSync(Schema.toCodecJson(Lookup.successSchema))
    expect(reply({ _tag: "Owners", owners: [] })).toEqual({ _tag: "Owners", owners: [] })
    expect(() => reply({ said: "x".repeat(LIMITS.maxLookupReplyChars) })).toThrow(/characters/)
    const errors = Schema.toCodecJson(Lookup.errorSchema)
    for (const failure of [
      new LookupRefused({ block: blockId("clone"), reason: "busy", message: "Wait for one." }),
      new LookupFailed({ message: "GitHub said 403." }),
    ]) {
      const decoded = Schema.decodeUnknownSync(errors)(
        JSON.parse(JSON.stringify(Schema.encodeSync(errors)(failure))),
      )
      expect(decoded).toEqual(failure)
    }
    expect(PERSON_ONLY).toContain("Lookup")
    expect(Object.values(BASELINE_MCP_TOOLS)).not.toContain("Lookup")
  })

  it("takes a person's text to preview up to LIMITS.maxPreviewMarkdownChars characters and gives its tree, why it is not previewed, or how reading it failed, through JSON", () => {
    const payload = Schema.decodeUnknownSync(Schema.toCodecJson(PreviewMarkdown.payloadSchema))
    const longest = "a".repeat(LIMITS.maxPreviewMarkdownChars)
    expect(LIMITS.maxPreviewMarkdownChars).toBe(65_536)
    expect(payload({ text: longest })).toEqual({ text: longest })
    expect(payload({ text: "" })).toEqual({ text: "" })
    expect(() => payload({ text: `${longest}a` })).toThrow()
    const refusal = (() => {
      try {
        payload({ text: `secret${longest}` })
        return ""
      } catch (error) {
        return String(error)
      }
    })()
    expect(refusal).not.toBe("")
    expect(refusal).not.toContain("secret")
    const tree = {
      type: "root",
      children: [{ type: "paragraph", children: [{ type: "text", value: "Adds the VPC module" }] }],
    }
    const success = Schema.toCodecJson(PreviewMarkdown.successSchema)
    expect(
      Schema.decodeUnknownSync(success)(
        JSON.parse(JSON.stringify(Schema.encodeSync(success)(tree))),
      ),
    ).toEqual(tree)
    const errors = Schema.toCodecJson(PreviewMarkdown.errorSchema)
    for (const reason of MarkdownRefusal.literals) {
      const failure = new MarkdownNotPreviewed({ reason, message: "It isn't previewed." })
      const decoded = Schema.decodeUnknownSync(errors)(
        JSON.parse(JSON.stringify(Schema.encodeSync(errors)(failure))),
      )
      expect(decoded).toBeInstanceOf(MarkdownNotPreviewed)
      expect(decoded).toEqual(failure)
    }
    expect(() =>
      Schema.decodeUnknownSync(errors)({
        _tag: "MarkdownNotPreviewed",
        reason: "tooBad",
        message: "x",
      }),
    ).toThrow()
    const failed = new PreviewFailed({ message: "The preview's worker stopped." })
    const decodedFailure = Schema.decodeUnknownSync(errors)(
      JSON.parse(JSON.stringify(Schema.encodeSync(errors)(failed))),
    )
    expect(decodedFailure).toBeInstanceOf(PreviewFailed)
    expect(decodedFailure).toEqual(failed)
    expect(PERSON_ONLY).toContain("PreviewMarkdown")
    expect(Object.values(BASELINE_MCP_TOOLS)).not.toContain("PreviewMarkdown")
  })

  it("carries the launch notice the window shows, or none, for a person only, through JSON", () => {
    const answer = Schema.toCodecJson(GetLaunchNotice.successSchema)
    const notices = [
      {
        _tag: "NotOpened",
        name: "missing",
        from: "/work/missing",
        reason: { _tag: "Missing" },
        dropped: 2,
        retry: "offered",
      },
      { _tag: "OthersNotOpened", count: 1 },
      { _tag: "OpenedFirst", files: 3, runbook: "/work/one.mdx" },
      null,
    ] as const
    for (const sent of notices)
      expect(
        Schema.decodeUnknownSync(answer)(
          JSON.parse(JSON.stringify(Schema.encodeSync(answer)(sent))),
        ),
      ).toEqual(sent)
    expect(() => Schema.decodeUnknownSync(LaunchNotice)({ _tag: "Other" })).toThrow()
    expect(PERSON_ONLY).toContain("GetLaunchNotice")
    expect(Object.values(BASELINE_MCP_TOOLS)).not.toContain("GetLaunchNotice")
  })

  it("gives the window an open session's folder, an absolute path, for a person only, through JSON", () => {
    expect(
      Schema.decodeUnknownSync(Schema.toCodecJson(GetSessionFolder.payloadSchema))({
        session: "00000000-0000-7000-8000-000000000001",
      }),
    ).toEqual({ session })
    const answer = Schema.toCodecJson(SessionFolder)
    const folder = { folder: "/data/v1/sessions/s1" }
    expect(Schema.decodeUnknownSync(answer)(JSON.parse(JSON.stringify(folder)))).toEqual(folder)
    expect(() => Schema.decodeUnknownSync(answer)({ folder: "sessions/s1" })).toThrow()
    const errors = Schema.decodeUnknownSync(Schema.toCodecJson(GetSessionFolder.errorSchema))
    expect(
      errors({ _tag: "UnknownSession", session: "00000000-0000-7000-8000-000000000001" }),
    ).toBeInstanceOf(UnknownSession)
    expect(
      errors({
        _tag: "Forbidden",
        command: "GetSessionFolder",
        origin: "agent",
        reason: "personOnly",
      }),
    ).toBeInstanceOf(Forbidden)
    expect(PERSON_ONLY).toContain("GetSessionFolder")
    expect(Object.values(BASELINE_MCP_TOOLS)).not.toContain("GetSessionFolder")
  })

  it("names the finished session a new one starts in place of, through JSON", () => {
    const view = Schema.toCodecJson(SessionView)
    const started: SessionView = {
      session,
      name: sessionName("brave-badger"),
      path: "/rb/runbook.mdx",
      blocks: [],
      shown: [],
      trust: { trusted: false, hash },
      warnings: [],
      previousFinished: { at, name: sessionName("elegant-elephant") },
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(view)(started)))
    expect(wire.previousFinished).toEqual({
      at: "2026-11-24T12:00:00.000Z",
      name: "elegant-elephant",
    })
    expect(Schema.decodeUnknownSync(view)(wire)).toEqual(started)
    expect(() =>
      Schema.decodeUnknownSync(view)({
        ...wire,
        previousFinished: { at: wire.previousFinished.at },
      }),
    ).toThrow(/name/)
  })

  it("carries what a block shows, filled, keyed by its place in the document, through JSON", () => {
    const note = {
      index: 0,
      title: "Deploying to prod",
      props: { type: "info", title: "Deploying to prod", description: "Key <redacted>" },
    }
    const task = {
      index: 2,
      title: "Deploy prod",
      description: "Waits for {{ .outputs.make.url }}",
    }
    const view = Schema.toCodecJson(SessionView)
    const shown: SessionView = {
      session,
      name: sessionName("rb"),
      path: "/rb/runbook.mdx",
      blocks: [],
      trust: { trusted: true, hash },
      warnings: [],
      shown: [note, task],
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(view)(shown)))
    expect(wire.shown).toEqual([note, task])
    expect(Schema.decodeUnknownSync(view)(wire)).toEqual(shown)
    const { shown: _, ...none } = wire
    expect(() => Schema.decodeUnknownSync(view)(none)).toThrow(/at \["shown"\]/)

    const json = Schema.toCodecJson(EventEnvelope)
    const changed: EventEnvelope = {
      session,
      sequence: 0,
      at,
      event: { _tag: "ShownChanged", shown: note },
    }
    const eventWire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(changed)))
    expect(eventWire.event).toEqual({ _tag: "ShownChanged", shown: note })
    expect(Schema.decodeUnknownSync(json)(eventWire)).toEqual(changed)
    expect(() =>
      Schema.decodeUnknownSync(json)({
        ...eventWire,
        event: { _tag: "ShownChanged", shown: { index: -1, title: "x" } },
      }),
    ).toThrow(/at \["event"\]\["shown"\]\["index"\]/)
  })

  it("carries a block's markdown props as trees, written and filled, a value as text, through JSON", () => {
    const span = { start: { line: 3, column: 1 }, end: { line: 3, column: 60 } }
    const filled = {
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "strong", children: [{ type: "text", value: "Deploy" }] },
            { type: "text", value: " to [x](https://evil)" },
          ],
        },
      ],
    }
    const written = {
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "strong", children: [{ type: "text", value: "Deploy" }] },
            { type: "text", value: " to {{ .inputs.env }}" },
          ],
        },
      ],
    }
    const note = {
      _tag: "Configured",
      index: 0,
      tag: "Note",
      block: "Note",
      class: "display",
      span,
      step: false,
      effects: [],
      props: { title: "**Deploy** to {{ .inputs.env }}" },
      markdown: { title: written },
    }
    const block = Schema.toCodecJson(DocumentBlock)
    const wire = JSON.parse(
      JSON.stringify(Schema.encodeSync(block)(Schema.decodeUnknownSync(block)(note))),
    )
    expect(wire).toEqual(note)
    const task = { ...note, class: "task", tag: "Run", block: "Run", step: true }
    expect(Schema.encodeSync(block)(Schema.decodeUnknownSync(block)(task))).toEqual(task)
    const { props: _written, ...noProps } = task
    expect(() => Schema.decodeUnknownSync(block)(noProps)).toThrow(
      /Expected markdown trees only with the props they are of/,
    )
    expect(() =>
      Schema.decodeUnknownSync(block)({ ...note, markdown: { title: "**Deploy**" } }),
    ).toThrow(/at \["markdown"\]\["title"\]/)

    const shown = Schema.toCodecJson(ShownView)
    const view = {
      index: 0,
      title: "**Deploy** to [x](https://evil)",
      props: { title: "**Deploy** to [x](https://evil)" },
      markdown: { title: filled },
    }
    const shownWire = JSON.parse(
      JSON.stringify(Schema.encodeSync(shown)(Schema.decodeUnknownSync(shown)(view))),
    )
    expect(shownWire).toEqual(view)
    const { props: _, ...treesAlone } = view
    expect(() => Schema.decodeUnknownSync(shown)(treesAlone)).toThrow(
      /Expected markdown trees only with the props they are of/,
    )
  })

  it.each(["CredentialStartedOver", "SavedLoginRefused"] as const)(
    "names the credential block of a %s, through JSON",
    (_tag) => {
      const json = Schema.toCodecJson(EventEnvelope)
      const block = Schema.decodeUnknownSync(BlockId)("aws")
      const said: EventEnvelope = { session, sequence: 3, at, event: { _tag, block } }
      const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(said)))
      expect(wire.event).toEqual({ _tag, block: "aws" })
      expect(Schema.decodeUnknownSync(json)(wire)).toEqual(said)
      expect(() => Schema.decodeUnknownSync(json)({ ...wire, event: { _tag } })).toThrow(
        /at \["event"\]\["block"\]/,
      )
    },
  )

  it("serves every baseline MCP tool with a command", () => {
    expect(Object.keys(BASELINE_MCP_TOOLS)).toHaveLength(10)
    for (const command of Object.values(BASELINE_MCP_TOOLS)) {
      expect(EngineProtocol.requests.has(command)).toBe(true)
    }
  })
})

describe("a task's next run, which a window draws before Run", () => {
  const drawn = "0123456789abcdef0123456789abcdef"
  const version = Schema.decodeUnknownSync(NextRunVersion)(drawn)
  const scriptPath = Schema.decodeUnknownSync(RunbookPath)("scripts/check.sh")
  const inline = { _tag: "Prop", prop: "command" } as const
  const file = { _tag: "File", path: scriptPath } as const
  const bash = { source: inline, language: "bash", lines: 1, invisible: [] }

  it("carries a Command's inline script and a Check's file, each where its text is, with its env filled per reference, through JSON", () => {
    expect(scriptTask.sources({ command: 'echo "Deploying $TAG"' })).toEqual([inline])
    expect(scriptTask.sources({ path: scriptPath })).toEqual([file])
    expectTypeOf<ScriptSource<{ readonly command?: string }>>().toExtend<NextRunScript["source"]>()

    const command: NextRun = {
      version,
      document: hash,
      scripts: [bash],
      env: [
        {
          name: "TAG",
          parts: [
            { _tag: "Text", text: "v" },
            {
              _tag: "Reference",
              source: { _tag: "Output", block: greet, key: "tag" },
              state: { _tag: "Shown", value: "1.2.3" },
            },
          ],
        },
        {
          name: "REGION",
          parts: [
            {
              _tag: "Reference",
              source: { _tag: "Input", path: ["Region"] },
              state: { _tag: "Waiting" },
            },
          ],
        },
        {
          name: "TOKEN",
          parts: [
            { _tag: "Text", text: "Bearer " },
            {
              _tag: "Reference",
              source: { _tag: "Input", path: ["Token"] },
              state: { _tag: "Hidden" },
            },
          ],
        },
        {
          name: "STAGE",
          parts: [
            {
              _tag: "Reference",
              source: { _tag: "Input", path: ["tags", "stage"] },
              state: { _tag: "Missing" },
            },
          ],
        },
        { name: "EMPTY", parts: [] },
        {
          name: "NOTES",
          parts: [
            {
              _tag: "Reference",
              source: { _tag: "Output", block: greet, key: "notes" },
              state: { _tag: "Skipped" },
            },
          ],
        },
        {
          name: "BIG",
          parts: [{ _tag: "Text", text: "x" }],
          tooLarge: RUN_ENV_LIMITS.variableBytes + 1,
        },
      ],
    }
    const check: NextRun = {
      version,
      document: hash,
      scripts: [{ source: file, language: "python3", lines: 12, invisible: [] }],
      env: [],
    }
    const view = Schema.toCodecJson(ShownView)
    const event = Schema.toCodecJson(EventEnvelope)
    for (const nextRun of [command, check]) {
      const shown: ShownView = { index: 2, nextRun }
      const sent = JSON.parse(JSON.stringify(Schema.encodeSync(view)(shown)))
      expect(sent).toEqual(shown)
      expect(Schema.decodeUnknownSync(view)(sent)).toEqual(shown)
      const changed: EventEnvelope = {
        session,
        sequence: 3,
        at,
        event: { _tag: "ShownChanged", shown },
      }
      const logged = JSON.parse(JSON.stringify(Schema.encodeSync(event)(changed)))
      expect(Schema.decodeUnknownSync(event)(logged)).toEqual(changed)
    }
  })

  it("is none for a task that runs no script: a next run holds one script or more", () => {
    expect(scriptTask.sources({})).toBe("onlyMarksDone")
    expect(Schema.decodeUnknownSync(ShownView)({ index: 4 })).toEqual({ index: 4 })
    expect(() =>
      Schema.decodeUnknownSync(NextRun)({ version, document: hash, scripts: [], env: [] }),
    ).toThrow(/at \["scripts"\]/)
    expect(() =>
      Schema.decodeUnknownSync(NextRun)({ version, document: "abc", scripts: [bash], env: [] }),
    ).toThrow(/at \["document"\]/)
  })

  it("never carries a sensitive value: Hidden holds nothing, and a value written into one is not sent", () => {
    expectTypeOf<Extract<ReferenceState, { readonly _tag: "Hidden" }>>().toEqualTypeOf<{
      readonly _tag: "Hidden"
    }>()
    const secret = "s3cret-token-0123456789"
    const leaky = { _tag: "Hidden", value: secret }
    const state = Schema.toCodecJson(ReferenceState)
    expect(JSON.stringify(Schema.encodeUnknownSync(state)(leaky))).toBe('{"_tag":"Hidden"}')
    expect(Schema.decodeUnknownSync(state)(leaky)).toEqual({ _tag: "Hidden" })

    const shown = {
      index: 1,
      nextRun: {
        version,
        document: hash,
        scripts: [bash],
        env: [
          {
            name: "TOKEN",
            parts: [
              { _tag: "Reference", source: { _tag: "Input", path: ["Token"] }, state: leaky },
            ],
          },
        ],
      },
    }
    const sent = JSON.stringify(Schema.encodeUnknownSync(Schema.toCodecJson(ShownView))(shown))
    expect(sent).not.toContain(secret)
    expect(sent).toContain('"state":{"_tag":"Hidden"}')
    const event = { session, sequence: 0, at, event: { _tag: "ShownChanged", shown } }
    expect(
      JSON.stringify(Schema.encodeUnknownSync(Schema.toCodecJson(EventEnvelope))(event)),
    ).not.toContain(secret)
  })

  it("flags an invisible character by the repo scan's rule, by line and column, in order, the first 100 and how many more", () => {
    const character = Schema.decodeUnknownSync(InvisibleCharacter)
    for (const codePoint of [
      0x200b, 0x202e, 0xfeff, 0x2066, 0x2069, 0x00ad, 0x2060, 0x206a, 0xe0041, 0x3164, 0x034f,
      0xfe00, 0xe0100, 0x2028, 0x2029, 0x2800, 0xfe0f,
    ])
      expect(character({ line: 2, column: 4, codePoint })).toEqual({
        line: 2,
        column: 4,
        codePoint,
      })
    for (const codePoint of [
      0x200a, 0x2010, 0x2030, 0xfefe, 0xff00, 0x00e9, 0x2764, 0x41, -1, 0x110000,
    ])
      expect(() => character({ line: 2, column: 4, codePoint })).toThrow(/at \["codePoint"\]/)
    expect(() => character({ line: 0, column: 1, codePoint: 0x200b })).toThrow(/at \["line"\]/)
    expect(() => character({ line: 1, column: 0, codePoint: 0x200b })).toThrow(/at \["column"\]/)

    const script = Schema.decodeUnknownSync(NextRunScript)
    const zeroWidth = (line: number, column: number) => ({ line, column, codePoint: 0x200b })
    const threeLines = { ...bash, lines: 3 }
    const found = [zeroWidth(1, 2), zeroWidth(1, 5), zeroWidth(3, 1)]
    expect(script({ ...threeLines, invisible: found }).invisible).toEqual(found)
    for (const misplaced of [
      [zeroWidth(1, 5), zeroWidth(1, 2)],
      [zeroWidth(2, 1), zeroWidth(1, 9)],
      [zeroWidth(1, 2), zeroWidth(1, 2)],
      [zeroWidth(4, 1)],
    ])
      expect(() => script({ ...threeLines, invisible: misplaced })).toThrow(/in order/)

    const first = Array.from({ length: LIMITS.maxInvisibleCharacters }, (_, index) =>
      zeroWidth(1, index + 1),
    )
    expect(script({ ...bash, invisible: first, invisibleCut: 7 }).invisibleCut).toBe(7)
    expect(() => script({ ...bash, invisible: [...first, zeroWidth(1, 101)] })).toThrow(
      /at \["invisible"\]/,
    )
    expect(() => script({ ...bash, invisible: first, invisibleCut: 0 })).toThrow(
      /at \["invisibleCut"\]/,
    )
    expect(() => script({ ...bash, invisible: [zeroWidth(1, 1)], invisibleCut: 7 })).toThrow(
      /invisibleCut only after 100/,
    )
  })

  it("says a variable is too large by the run's own rule, never one that reads a Hidden value", () => {
    const variable = Schema.decodeUnknownSync(EnvVariable)
    const text = { _tag: "Text", text: "x" } as const
    const over = { name: "BIG", parts: [text], tooLarge: RUN_ENV_LIMITS.variableBytes + 1 }
    expect(variable(over)).toEqual(over)
    expect(() => variable({ ...over, tooLarge: RUN_ENV_LIMITS.variableBytes })).toThrow(
      /at \["tooLarge"\]/,
    )
    const shown = { _tag: "Shown", value: "abc" } as const
    const reading = (state: ReferenceState) => ({
      ...over,
      parts: [text, { _tag: "Reference", source: { _tag: "Input", path: ["Name"] }, state }],
    })
    expect(variable(reading(shown)).tooLarge).toBe(RUN_ENV_LIMITS.variableBytes + 1)
    expect(() => variable(reading({ _tag: "Hidden" }))).toThrow(/no Hidden value/)
    const entered = (value: EnteredValue) => ({
      ...over,
      parts: [
        text,
        {
          _tag: "Reference",
          source: { _tag: "Output", block: "fetch", key: "id" },
          state: { _tag: "Entered", value },
        },
      ],
    })
    expect(variable(entered(shown)).tooLarge).toBe(RUN_ENV_LIMITS.variableBytes + 1)
    expect(() => variable(entered({ _tag: "Hidden" }))).toThrow(/no Hidden value/)
    expectTypeOf<Extract<ReferenceState, { readonly _tag: "Shown" }>>().toEqualTypeOf<{
      readonly _tag: "Shown"
      readonly value: string
    }>()
    expectTypeOf<Extract<ReferenceState, { readonly _tag: "Skipped" }>>().toEqualTypeOf<{
      readonly _tag: "Skipped"
    }>()
  })

  it("is bounded whole: its scripts, its variables, each variable's parts and its characters as JSON, each at its limit and one past", () => {
    const decode = Schema.decodeUnknownSync(NextRun)
    const next = (fields: Readonly<Record<string, unknown>>) => ({
      version,
      document: hash,
      scripts: [bash],
      env: [],
      ...fields,
    })
    const named = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ name: `V${index}`, parts: [] }))
    const texts = (count: number) =>
      Array.from({ length: count }, () => ({ _tag: "Text", text: "a" }) as const)

    const scripts = Array.from({ length: LIMITS.maxNextRunScripts }, () => bash)
    expect(decode(next({ scripts })).scripts).toHaveLength(4)
    // Four scripts of a MiB each, each listing 100 invisible characters at its end, take under a third of the whole.
    const last = 1_048_577
    const heavy = {
      ...bash,
      lines: last,
      invisible: Array.from({ length: LIMITS.maxInvisibleCharacters }, (_, index) => ({
        line: last,
        column: 1_048_476 + index,
        codePoint: 0xe01ef,
      })),
      invisibleCut: 1_048_576,
    }
    const heaviest = decode(next({ scripts: [heavy, heavy, heavy, heavy] }))
    expect(JSON.stringify(heaviest).length).toBeLessThan(LIMITS.maxNextRunChars / 3)
    expect(() => decode(next({ scripts: [...scripts, bash] }))).toThrow(/at \["scripts"\]/)

    expect(decode(next({ env: named(LIMITS.maxNextRunEnv) })).env).toHaveLength(256)
    expect(() => decode(next({ env: named(LIMITS.maxNextRunEnv + 1) }))).toThrow(/at \["env"\]/)

    const parts = (count: number) => next({ env: [{ name: "V", parts: texts(count) }] })
    expect(decode(parts(LIMITS.maxEnvParts)).env[0]?.parts).toHaveLength(256)
    expect(() => decode(parts(LIMITS.maxEnvParts + 1))).toThrow(/at \["env"\]\[0\]\["parts"\]/)

    const holding = (value: string) =>
      next({
        env: [
          {
            name: "V",
            parts: [
              {
                _tag: "Reference",
                source: { _tag: "Output", block: greet, key: "notes" },
                state: { _tag: "Shown", value },
              },
            ],
          },
        ],
      })
    const fill = "x".repeat(LIMITS.maxNextRunChars - JSON.stringify(holding("")).length)
    expect(JSON.stringify(decode(holding(fill))).length).toBe(LIMITS.maxNextRunChars)
    expect(() => decode(holding(`${fill}x`))).toThrow(/at most 65536 characters as JSON, got 65537/)

    // The probe: 70 variables of one 131,072-character value each, 9.18 million characters in one ShownChanged.
    const probe = next({
      env: Array.from({ length: 70 }, (_, index) => ({
        name: `V${index}`,
        parts: [
          {
            _tag: "Reference",
            source: { _tag: "Input", path: [`f${index}`] },
            state: { _tag: "Shown", value: "x".repeat(RUN_ENV_LIMITS.variableBytes) },
          },
        ],
      })),
    })
    expect(() => decode(probe)).toThrow(/at most 65536 characters as JSON/)
    expect(() => Schema.decodeUnknownSync(ShownView)({ index: 0, nextRun: probe })).toThrow(
      /at most 65536 characters as JSON/,
    )
  })

  it("names each env variable once, as a block's env may, and a reference by what it reads", () => {
    const variable = Schema.decodeUnknownSync(EnvVariable)
    for (const name of ["RUNBOOK_OUTPUT", "REPO_FILES", "1ST", "MY-VAR", ""])
      expect(() => variable({ name, parts: [] })).toThrow(/at \["name"\]/)
    expect(() => variable({ name: "X", parts: [{ _tag: "Text", text: "" }] })).toThrow(
      /at \["parts"\]\[0\]\["text"\]/,
    )
    expect(() =>
      variable({
        name: "X",
        parts: [
          { _tag: "Reference", source: { _tag: "Input", path: [] }, state: { _tag: "Waiting" } },
        ],
      }),
    ).toThrow(/at \["parts"\]\[0\]\["source"\]\["path"\]/)
    const entered = { _tag: "Entered", value: { _tag: "Shown", value: "typed" } }
    expect(
      variable({
        name: "X",
        parts: [
          { _tag: "Reference", source: { _tag: "Output", block: "a", key: "k" }, state: entered },
        ],
      }).parts,
    ).toHaveLength(1)
    expect(() =>
      variable({
        name: "X",
        parts: [{ _tag: "Reference", source: { _tag: "Input", path: ["k"] }, state: entered }],
      }),
    ).toThrow(/Entered only on an output's reference/)
    expect(() =>
      Schema.decodeUnknownSync(NextRun)({
        version,
        document: hash,
        scripts: [bash],
        env: [
          { name: "A", parts: [] },
          { name: "A", parts: [{ _tag: "Text", text: "again" }] },
        ],
      }),
    ).toThrow(/each env variable once/)
  })

  it("runs only the next run a client showed: RunBlock sends its version, and a run past a change is refused, through JSON", () => {
    const payload = Schema.decodeUnknownSync(Schema.toCodecJson(RunBlock.payloadSchema))
    const shown = {
      session: "00000000-0000-7000-8000-000000000001",
      block: "greet",
      nextRunVersion: drawn,
    }
    expect(payload(shown)).toEqual({ session, block: greet, nextRunVersion: version })
    expect(payload({ session: "00000000-0000-7000-8000-000000000001", block: "greet" })).toEqual({
      session,
      block: greet,
    })
    for (const nextRunVersion of [
      "",
      drawn.slice(1),
      `${drawn}0`,
      drawn.toUpperCase(),
      `${drawn.slice(1)}g`,
      "v1",
    ])
      expect(() => payload({ ...shown, nextRunVersion })).toThrow(/at \["nextRunVersion"\]/)

    const result = Schema.toCodecJson(RunResult)
    const refused: RunResult = { _tag: "Refused", reason: { _tag: "NextRunChanged" } }
    const sent = JSON.parse(JSON.stringify(Schema.encodeSync(result)(refused)))
    expect(sent).toEqual({ _tag: "Refused", reason: { _tag: "NextRunChanged" } })
    expect(Schema.decodeUnknownSync(result)(sent)).toEqual(refused)
  })

  it("says which next run an agent's run awaits approval for, on a run's approval only, through JSON", () => {
    const json = Schema.toCodecJson(Approval)
    const approval = Schema.decodeUnknownSync(ApprovalId)("a1")
    const asked: Approval = { approval, block: greet, action: "run", nextRunVersion: version }
    const sent = JSON.parse(JSON.stringify(Schema.encodeSync(json)(asked)))
    expect(sent).toEqual({ approval: "a1", block: "greet", action: "run", nextRunVersion: drawn })
    expect(Schema.decodeUnknownSync(json)(sent)).toEqual(asked)
    type ActionApproval = Exclude<Approval, { readonly action: "run" }>
    expectTypeOf<ActionApproval>().not.toBeNever()
    expectTypeOf<"nextRunVersion" | "answer">().not.toExtend<keyof ActionApproval>()
    expect(() => Schema.decodeUnknownSync(json, STRICT)({ ...sent, action: "SignIn" })).toThrow(
      /Expected no excess property\n  at \["nextRunVersion"\]/,
    )
  })
})

describe("a task's next files, which a window draws before Update", () => {
  const drawn = "fedcba9876543210fedcba9876543210"
  const version = Schema.decodeUnknownSync(NextFilesVersion)(drawn)
  const decode = Schema.decodeUnknownSync(Schema.toCodecJson(NextFiles))
  const line = (kind: string, text: string) => ({ kind, text })
  const changed = {
    path: "main.tf",
    change: "modified",
    additions: 1,
    deletions: 1,
    diff: {
      _tag: "Lines",
      lines: [line("context", "a"), line("deletion", "b"), line("addition", "c")],
    },
  }

  it("says where the engine is with them, and never what a file holds, on the block's shown view and its event, through JSON", () => {
    const view = Schema.toCodecJson(ShownView)
    for (const nextFiles of [
      { _tag: "Rendering" },
      { _tag: "Rendered", version: drawn },
      { _tag: "Failed", message: "The template couldn't be rendered." },
    ] as const) {
      const shown = { index: 4, nextFiles }
      const sent = JSON.parse(
        JSON.stringify(Schema.encodeSync(view)(Schema.decodeUnknownSync(view)(shown))),
      )
      expect(sent).toEqual(shown)
    }
    expect(() =>
      Schema.decodeUnknownSync(Schema.toCodecJson(NextFilesState))({
        _tag: "Rendered",
        version: "v1",
      }),
    ).toThrow(/at \["version"\]/)
    expect(
      Schema.decodeUnknownSync(Schema.toCodecJson(NextFilesState))({
        _tag: "Rendered",
        version: drawn,
        files: [changed],
      }),
    ).toEqual({ _tag: "Rendered", version })
  })

  it("gives each file the run would add, change or remove, with its lines, by its path in the output folder, through JSON", () => {
    const read = {
      version: drawn,
      folder: "/work/s1/generated",
      files: [
        {
          path: "README.md",
          change: "created",
          additions: 1,
          deletions: 0,
          diff: { _tag: "Lines", lines: [line("addition", "# vpc")] },
        },
        changed,
        {
          path: "big.bin",
          change: "modified",
          additions: 0,
          deletions: 0,
          diff: { _tag: "Binary" },
        },
        {
          path: "huge.log",
          change: "modified",
          additions: 0,
          deletions: 0,
          diff: { _tag: "TooLarge" },
        },
        {
          path: "old/gone.tf",
          change: "deleted",
          additions: 0,
          deletions: 2,
          diff: { _tag: "Lines", lines: [line("deletion", "x"), line("deletion", "y")] },
        },
        {
          path: "skipped.tf",
          change: "created",
          additions: 0,
          deletions: 0,
          diff: { _tag: "Skipped" },
        },
        {
          path: "locked.tf",
          change: "modified",
          additions: 0,
          deletions: 0,
          diff: { _tag: "Unreadable", reason: NEXT_FILE_UNREADABLE.notRead },
        },
      ],
      total: 7,
    }
    const json = Schema.toCodecJson(NextFiles)
    expect(JSON.parse(JSON.stringify(Schema.encodeSync(json)(decode(read))))).toEqual(read)
    expect(decode({ version: drawn, folder: "/o", files: [], total: 0 }).files).toEqual([])
    expect(() => decode({ ...read, folder: "generated" })).toThrow(/Expected an absolute path/)
    expect(() => decode({ ...read, version: drawn.toUpperCase() })).toThrow(/at \["version"\]/)
    expect(() => decode({ ...read, files: [{ ...changed, change: "renamed" }] })).toThrow(
      /at \["files"\]\[0\]\["change"\]/,
    )
    const unreadable = (reason: string) =>
      decode({ ...read, files: [{ ...changed, diff: { _tag: "Unreadable", reason } }] })
    for (const reason of Object.values(NEXT_FILE_UNREADABLE))
      expect(unreadable(reason).files[0]?.diff).toEqual({ _tag: "Unreadable", reason })
    for (const reason of [
      `EACCES: permission denied, open '/x${String.fromCodePoint(0x202e)}fdp.exe'`,
      "permission denied",
      "constructor",
      "",
    ])
      expect(() => unreadable(reason), reason).toThrow(/at \["files"\]\[0\]\["diff"\]/)
    for (const outside of ["", "/etc/passwd", "../up", "a/../b", "./a", "a//b", "a/"])
      expect(() => decode({ ...read, files: [{ ...changed, path: outside }] }), outside).toThrow(
        /at \["files"\]\[0\]\["path"\]/,
      )
  })

  it("is bounded: the first `maxNextFiles` files, a total of at least those, `maxNextFileLines` of one file's lines, and `maxNextFilesLines` and `maxNextFilesChars` of all", () => {
    const skipped = (i: number) => ({
      path: `f${i}`,
      change: "created",
      additions: 0,
      deletions: 0,
      diff: { _tag: "Skipped" },
    })
    const many = Array.from({ length: LIMITS.maxNextFiles + 1 }, (_, i) => skipped(i))
    expect(() => decode({ version: drawn, folder: "/o", files: many, total: many.length })).toThrow(
      /at \["files"\]/,
    )
    const listed = decode({ version: drawn, folder: "/o", files: many.slice(1), total: 9000 })
    expect([listed.files.length, listed.total]).toEqual([LIMITS.maxNextFiles, 9000])
    expect(() => decode({ version: drawn, folder: "/o", files: [changed], total: 0 })).toThrow(
      /a total of at least the 1 files listed/,
    )
    const lines = (chars: number) => ({
      ...changed,
      diff: { _tag: "Lines", lines: [line("addition", "x".repeat(chars - 1))] },
    })
    expect(
      decode({ version: drawn, folder: "/o", files: [lines(LIMITS.maxNextFilesChars)], total: 1 })
        .files,
    ).toHaveLength(1)
    expect(() =>
      decode({
        version: drawn,
        folder: "/o",
        files: [lines(LIMITS.maxNextFilesChars + 1)],
        total: 1,
      }),
    ).toThrow(new RegExp(`Expected at most ${LIMITS.maxNextFilesChars} characters of diff lines`))
    const empty = (count: number, more?: number) => ({
      ...changed,
      diff: {
        _tag: "Lines",
        lines: Array.from({ length: count }, () => line("context", "")),
        ...(more === undefined ? {} : { more }),
      },
    })
    const ofFile = decode({
      version: drawn,
      folder: "/o",
      files: [empty(LIMITS.maxNextFileLines, 7)],
      total: 1,
    }).files[0]?.diff
    expect(ofFile?._tag === "Lines" && [ofFile.lines.length, ofFile.more]).toEqual([
      LIMITS.maxNextFileLines,
      7,
    ])
    expect(() =>
      decode({
        version: drawn,
        folder: "/o",
        files: [empty(LIMITS.maxNextFileLines + 1)],
        total: 1,
      }),
    ).toThrow(/at \["files"\]\[0\]\["diff"\]/)
    const each = LIMITS.maxNextFilesLines / 5
    const together = (lastFile: number) =>
      Array.from({ length: 5 }, (_, i) => ({
        ...empty(i < 4 ? each : lastFile),
        path: `f${i}`,
      }))
    expect(
      decode({ version: drawn, folder: "/o", files: together(each), total: 5 }).files,
    ).toHaveLength(5)
    expect(() =>
      decode({ version: drawn, folder: "/o", files: together(each + 1), total: 5 }),
    ).toThrow(new RegExp(`Expected at most ${LIMITS.maxNextFilesLines} diff lines`))
  })

  it("updates only with the next files a client showed: RunBlock sends their version, and a run past a change is refused, through JSON", () => {
    const payload = Schema.decodeUnknownSync(Schema.toCodecJson(RunBlock.payloadSchema))
    const shown = {
      session: "00000000-0000-7000-8000-000000000001",
      block: "greet",
      nextFilesVersion: drawn,
    }
    expect(payload(shown)).toEqual({ session, block: greet, nextFilesVersion: version })
    for (const nextFilesVersion of ["", drawn.slice(1), `${drawn}0`, drawn.toUpperCase(), "v1"])
      expect(() => payload({ ...shown, nextFilesVersion })).toThrow(/at \["nextFilesVersion"\]/)

    const result = Schema.toCodecJson(RunResult)
    const refused: RunResult = { _tag: "Refused", reason: { _tag: "NextFilesChanged" } }
    const sent = JSON.parse(JSON.stringify(Schema.encodeSync(result)(refused)))
    expect(sent).toEqual({ _tag: "Refused", reason: { _tag: "NextFilesChanged" } })
    expect(Schema.decodeUnknownSync(result)(sent)).toEqual(refused)
  })

  it("binds an agent's Update to the next files the person approves, on a run's approval only, and refuses one over a change, naming no file, through JSON", () => {
    const json = Schema.toCodecJson(Approval)
    const approval = Schema.decodeUnknownSync(ApprovalId)("a1")
    const asked: Approval = { approval, block: greet, action: "run", nextFilesVersion: version }
    const sent = JSON.parse(JSON.stringify(Schema.encodeSync(json)(asked)))
    expect(sent).toEqual({ approval: "a1", block: "greet", action: "run", nextFilesVersion: drawn })
    expect(Schema.decodeUnknownSync(json)(sent)).toEqual(asked)
    type ActionApproval = Exclude<Approval, { readonly action: "run" }>
    expectTypeOf<"nextFilesVersion">().not.toExtend<keyof ActionApproval>()
    expect(() => Schema.decodeUnknownSync(json, STRICT)({ ...sent, action: "SignIn" })).toThrow(
      /Expected no excess property\n  at \["nextFilesVersion"\]/,
    )
    expect(() => Schema.decodeUnknownSync(json)({ ...sent, nextFilesVersion: "v1" })).toThrow(
      /at \["nextFilesVersion"\]/,
    )

    const result = Schema.toCodecJson(RunResult)
    const refused: RunResult = { _tag: "Refused", reason: { _tag: "OutputChanged" } }
    const out = JSON.parse(JSON.stringify(Schema.encodeSync(result)(refused)))
    expect(out).toEqual({ _tag: "Refused", reason: { _tag: "OutputChanged" } })
    expect(Schema.decodeUnknownSync(result)(out)).toEqual(refused)
  })

  it("is the person's only to read: an agent's GetNextFiles is Forbidden, as the engine refuses it", () => {
    const payload = Schema.decodeUnknownSync(Schema.toCodecJson(GetNextFiles.payloadSchema))
    expect(payload({ session: "00000000-0000-7000-8000-000000000001", block: "greet" })).toEqual({
      session,
      block: greet,
    })
    const errors = Schema.decodeUnknownSync(Schema.toCodecJson(GetNextFiles.errorSchema))
    expect(
      errors({ _tag: "Forbidden", command: "GetNextFiles", origin: "agent", reason: "personOnly" }),
    ).toBeInstanceOf(Forbidden)
    expect(errors({ _tag: "NoNextFiles", block: "greet" })).toBeInstanceOf(NoNextFiles)
    expect(PERSON_ONLY).toContain("GetNextFiles")
    expect(Object.values(BASELINE_MCP_TOOLS)).not.toContain("GetNextFiles")
  })
})

describe("a task's question, which it asks before its run", () => {
  it("asks a block's question, with the choices it offers and who asked, through JSON", () => {
    const json = Schema.toCodecJson(QuestionView)
    const unlabelled = {
      subject: "/work/s/infra",
      heading: "This folder already exists",
      message: "Delete it and clone, or use it as it is.",
      choices: [
        { key: "delete", label: "Delete & Clone", personOnly: true, destructive: true },
        { key: "use", label: "Use existing", does: "It uses the folder there as it is." },
      ],
    }
    const asked = { ...unlabelled, subjectLabel: "session/infra" }
    for (const origin of ["person", "agent"] as const) {
      const question = Schema.decodeUnknownSync(json)({ ...asked, origin })
      expect(JSON.parse(JSON.stringify(Schema.encodeSync(json)(question)))).toEqual({
        ...asked,
        origin,
      })
    }
    const refused = (question: object) =>
      expect(() => Schema.decodeUnknownSync(json)({ ...asked, origin: "person", ...question }))
    expect(Schema.decodeUnknownSync(json)({ ...unlabelled, origin: "person" })).not.toHaveProperty(
      "subjectLabel",
    )
    refused({ origin: undefined }).toThrow(/at \["origin"\]/)
    refused({ choices: [] }).toThrow(/at \["choices"\]/)
    for (const choice of [
      { key: "keep", label: "Keep" },
      { key: "keep", label: "Keep", personOnly: false },
    ])
      refused({ choices: [choice] }).toThrow(/at \["choices"\]\[0\]/)
    const seed = {
      key: "seed",
      label: "Create default branch",
      personOnly: true,
      effects: ["push"],
    }
    expect(
      JSON.parse(
        JSON.stringify(
          Schema.encodeSync(json)(
            Schema.decodeUnknownSync(json)({ ...asked, origin: "person", choices: [seed] }),
          ),
        ),
      ).choices,
    ).toEqual([seed])
    for (const effects of [[], ["process"], "push"])
      refused({ choices: [{ ...seed, effects }] }).toThrow(/at \["choices"\]\[0\]/)
    expect(
      Schema.decodeUnknownSync(json)({
        ...asked,
        origin: "person",
        choices: [{ key: "seed", label: "Seed", does: "It pushes.", effects: ["push"] }],
      }).choices,
    ).toEqual([{ key: "seed", label: "Seed", does: "It pushes." }])
    const drop = { key: "drop", label: "Drop", does: "It drops the folder." }
    expect(
      Schema.decodeUnknownSync(json)({
        ...asked,
        origin: "agent",
        choices: [{ ...drop, destructive: true }],
      }).choices,
    ).toEqual([drop])
    const long = "x".repeat(LIMITS.maxQuestionChars + 1)
    for (const text of ["subject", "subjectLabel", "heading", "message"])
      refused({ [text]: long }).toThrow(new RegExp(`at \\["${text}"\\]`))
    expect(
      Schema.decodeUnknownSync(json)({ ...asked, origin: "agent", subject: long.slice(1) }).subject,
    ).toBe(long.slice(1))

    const event = Schema.toCodecJson(EngineEvent)
    for (const changed of [
      { _tag: "QuestionChanged", block: "greet", question: { ...asked, origin: "agent" } },
      { _tag: "QuestionChanged", block: "greet" },
    ])
      expect(
        JSON.parse(
          JSON.stringify(Schema.encodeSync(event)(Schema.decodeUnknownSync(event)(changed))),
        ),
      ).toEqual(changed)
  })

  it("takes an answer to the block's question on RunBlock, a reply naming its subject or one sent ahead, through JSON", () => {
    const payload = Schema.decodeUnknownSync(Schema.toCodecJson(RunBlock.payloadSchema))
    for (const choice of ["delete", "use", "skip"])
      for (const answer of [{ choice, ahead: true } as const, { choice, subject: "/work/s/infra" }])
        expect(
          payload({ session: "00000000-0000-7000-8000-000000000001", block: "greet", answer }),
        ).toEqual({
          session,
          block: greet,
          answer,
        })
    for (const answer of [
      "use",
      { choice: "use" },
      { choice: "use", ahead: false },
      { choice: "use", ahead: "true" },
      { choice: 1, ahead: true },
      { choice: "use", subject: "x".repeat(LIMITS.maxQuestionChars + 1) },
      { choice: "use", subject: "" },
      { choice: "", ahead: true },
      { choice: "k".repeat(LIMITS.maxChoiceKeyChars + 1), ahead: true },
    ])
      expect(() =>
        payload({ session: "00000000-0000-7000-8000-000000000001", block: "greet", answer }),
      ).toThrow(/at \["answer"\]/)

    const cancel = Schema.decodeUnknownSync(Schema.toCodecJson(CancelBlock.payloadSchema))
    expect(
      cancel({
        session: "00000000-0000-7000-8000-000000000001",
        block: "greet",
        subject: "/work/s/infra",
      }),
    ).toEqual({
      session,
      block: greet,
      subject: "/work/s/infra",
    })
    for (const subject of ["x".repeat(LIMITS.maxQuestionChars + 1), ""])
      expect(() =>
        cancel({ session: "00000000-0000-7000-8000-000000000001", block: "greet", subject }),
      ).toThrow(/at \["subject"\]/)
    expect(
      payload({
        session: "00000000-0000-7000-8000-000000000001",
        block: "greet",
        answer: { choice: "k".repeat(LIMITS.maxChoiceKeyChars), ahead: true },
      }).answer?.choice,
    ).toHaveLength(LIMITS.maxChoiceKeyChars)

    const result = Schema.toCodecJson(RunResult)
    for (const sent of [
      { _tag: "Asked", subject: "/work/s/infra" },
      { _tag: "Refused", reason: { _tag: "QuestionGone" } },
      { _tag: "Refused", reason: { _tag: "QuestionUnchecked" } },
      { _tag: "Refused", reason: { _tag: "NotOffered", offered: ["delete", "use"] } },
      { _tag: "Refused", reason: { _tag: "NotOffered", offered: [] } },
      { _tag: "Refused", reason: { _tag: "ReplyOnly" } },
    ])
      expect(
        JSON.parse(
          JSON.stringify(Schema.encodeSync(result)(Schema.decodeUnknownSync(result)(sent))),
        ),
      ).toEqual(sent)
    expect(() => Schema.decodeUnknownSync(result)({ _tag: "Asked" })).toThrow(/subject/)

    const json = Schema.toCodecJson(Approval)
    const approval = Schema.decodeUnknownSync(ApprovalId)("a1")
    const use: Approval = {
      approval,
      block: greet,
      action: "run",
      answer: { choice: "use", does: "It uses the folder there as it is." },
    }
    const approved = JSON.parse(JSON.stringify(Schema.encodeSync(json)(use)))
    expect(Schema.decodeUnknownSync(json)(approved)).toEqual(use)
    expect(() => Schema.decodeUnknownSync(json, STRICT)({ ...approved, action: "SignIn" })).toThrow(
      /Expected no excess property\n  at \["answer"\]/,
    )
    expect(() =>
      Schema.decodeUnknownSync(json)({ ...approved, answer: { choice: "use" } }),
    ).toThrow(/at \["answer"\]\["does"\]/)
  })
})

describe("a session's trust, which a person may keep until its runbook changes", () => {
  const json = Schema.toCodecJson(TrustState)
  const named = (count: number, more = 0) => ({
    _tag: "Named",
    files: Array.from({ length: count }, (_, n) => ({ path: `f${n}.sh`, change: "changed" })),
    more,
  })

  it("says a trust is remembered only of a trusted session, and what changed only of an untrusted one", () => {
    expectTypeOf<Extract<TrustState, { readonly trusted: false }>>().not.toHaveProperty(
      "remembered",
    )
    expectTypeOf<Extract<TrustState, { readonly trusted: true }>>().not.toHaveProperty("changed")
    const remembered = { trusted: true, hash, remembered: true }
    const changed = {
      trusted: false,
      hash,
      changed: {
        _tag: "Named",
        files: [
          { path: "runbook.mdx", change: "changed" },
          { path: "new.sh", change: "added" },
          { path: "old.sh", change: "removed" },
        ],
        more: 2,
      },
    }
    for (const state of [remembered, changed, { trusted: true, hash }, { trusted: false, hash }])
      expect(
        JSON.parse(
          JSON.stringify(Schema.encodeSync(json)(Schema.decodeUnknownSync(json, STRICT)(state))),
        ),
      ).toEqual(state)
    expect(() =>
      Schema.decodeUnknownSync(TrustState, STRICT)({ trusted: false, hash, remembered: true }),
    ).toThrow(/Expected no excess property/)
    expect(() =>
      Schema.decodeUnknownSync(TrustState, STRICT)({ ...changed, trusted: true }),
    ).toThrow(/Expected no excess property/)
    expect(() =>
      Schema.decodeUnknownSync(TrustState)({ trusted: true, hash, remembered: false }),
    ).toThrow()
  })

  it("names at most `maxTrustChanges` changed files, each added, changed or removed, and counts the rest", () => {
    const decode = Schema.decodeUnknownSync(TrustChanges)
    expect(decode(named(LIMITS.maxTrustChanges, 7))).toEqual<unknown>(
      named(LIMITS.maxTrustChanges, 7),
    )
    expect(() => decode(named(LIMITS.maxTrustChanges + 1))).toThrow()
    expect(() => decode(named(0, 3))).toThrow()
    expect(() => decode(named(1, -1))).toThrow()
    expect(() =>
      decode({ _tag: "Named", files: [{ path: "a.sh", change: "renamed" }], more: 0 }),
    ).toThrow()
    expect(() =>
      decode({ _tag: "Named", files: [{ path: "", change: "added" }], more: 0 }),
    ).toThrow()
    expect(decode({ _tag: "Unnamed" })).toEqual({ _tag: "Unnamed" })
  })

  it("trusts a runbook until it changes only when the person asks: `remember` is absent unless sent", () => {
    const payload = Schema.Struct(TrustSession.payloadSchema.fields)
    expect(Schema.decodeUnknownSync(payload, STRICT)({ session, hash })).toEqual({ session, hash })
    expect(Schema.decodeUnknownSync(payload, STRICT)({ session, hash, remember: true })).toEqual({
      session,
      hash,
      remember: true,
    })
    expect(() => Schema.decodeUnknownSync(payload)({ session, hash, remember: "yes" })).toThrow()
  })

  it("says a launch is remote only with the source it was cloned from, and each session on its runbook only with `remote: true`", () => {
    const launch = Schema.Struct(LaunchRunbook.payloadSchema.fields)
    const path = "/clones/c1/repo/runbook.mdx"
    const remote = "https://github.com/org/repo/tree/main/rb"
    expect(Schema.decodeUnknownSync(launch, STRICT)({ path })).toEqual({ path })
    expect(Schema.decodeUnknownSync(launch, STRICT)({ path, remote })).toEqual({ path, remote })
    expect(() => Schema.decodeUnknownSync(launch)({ path, remote: true })).toThrow()
    expect(() =>
      Schema.decodeUnknownSync(launch)({
        path,
        remote: "x".repeat(LIMITS.maxRemoteSourceLength + 1),
      }),
    ).toThrow()
    const summary = { session, name: "demo", path, blocks: 0, openedBy: "person" }
    expect(Schema.decodeUnknownSync(SessionSummary, STRICT)(summary)).toEqual<unknown>(summary)
    expect(
      Schema.decodeUnknownSync(SessionSummary, STRICT)({ ...summary, remote: true }),
    ).toEqual<unknown>({
      ...summary,
      remote: true,
    })
    expect(() => Schema.decodeUnknownSync(SessionSummary)({ ...summary, remote: false })).toThrow()
  })

  it("says a session is closing only with `closing: true`, in the list of sessions and not in a session's view", () => {
    const summary = {
      session,
      name: "demo",
      path: "/rb/runbook.mdx",
      blocks: 0,
      openedBy: "person",
    }
    expect(
      Schema.decodeUnknownSync(SessionSummary, STRICT)({ ...summary, closing: true }),
    ).toEqual<unknown>({ ...summary, closing: true })
    expect(() => Schema.decodeUnknownSync(SessionSummary)({ ...summary, closing: false })).toThrow()
    expect(Object.keys(SessionView.fields)).not.toContain("closing")
  })
})

describe("LIMITS, which come from one another", () => {
  it("keeps 128 full log batches of events, and bounds a next run to a log batch and a quarter of an events page", () => {
    expect(LIMITS.maxLogBatchChars).toBeGreaterThanOrEqual(LIMITS.maxLogLineLength)
    expect<number>(LIMITS.keptEventChars).toBe(128 * LIMITS.maxLogBatchChars)
    expect(LIMITS.maxNextRunChars).toBe(LIMITS.maxLogBatchChars)
    expect<number>(LIMITS.maxNextRunChars).toBe(LIMITS.maxEventPageChars / 4)
    expect(128 * LIMITS.maxNextRunChars).toBeLessThanOrEqual(LIMITS.keptEventChars)
  })

  it("waits for renders twice as long as one may take", () => {
    expect<number>(LIMITS.maxRenderWaitMillis).toBe(2 * LIMITS.previewTimeLimitMillis)
  })

  it("gives the text of eight generated files at their largest", () => {
    expect<number>(LIMITS.maxGeneratedChars).toBe(8 * LIMITS.maxGeneratedFileBytes)
  })

  it("renders eight times what a template's folder may hold, in memory 2.5 times the worst a render of it takes", () => {
    expect<number>(LIMITS.maxRenderedBytes).toBe(8 * RUNBOOK_FILE_LIMITS.folderBytes)
    expect(LIMITS.maxRenderMemoryBytes).toBeGreaterThanOrEqual(2.5 * 6.4 * LIMITS.maxRenderedBytes)
  })
})

describe("the engine's events", () => {
  const tagOf = (member: (typeof EngineEvent.members)[number]) => member.fields._tag.schema.literal

  it("each carry the session, in the envelope that holds them", () => {
    expect(EventEnvelope.fields.session).toBe(SessionId)
    expect(EventEnvelope.fields.event).toBe(EngineEvent)
  })

  it("name their block by its id, and the events that name none are these", () => {
    const named = EngineEvent.members.filter((member) => "block" in member.fields)
    expect(
      named.filter((member) => (member.fields as { block?: unknown }).block !== BlockId),
    ).toEqual([])
    expect(EngineEvent.members.filter((member) => !("block" in member.fields)).map(tagOf)).toEqual([
      "TrustChanged",
      "DocumentChanged",
      "ReloadHeldChanged",
      "Unwatched",
      "RunbookOnDiskChanged",
      "NotSavedChanged",
      "ShownChanged",
      "ApprovalRequested",
      "ApprovalResolved",
      "Warning",
      "TickChanged",
      "SessionRenamed",
      "SessionClosed",
    ])
  })

  it("name a block that shows by its place, and an approval's block by the approval's id", () => {
    const shown = EngineEvent.members.find((member) => tagOf(member) === "ShownChanged")
    expect(shown?.fields).toHaveProperty("shown", ShownView)
    expect(ShownView.fields.index).toBeDefined()
    expect(RunApproval.fields.block).toBe(BlockId)
    expect(CredentialApproval.fields.block).toBe(BlockId)
  })
})

describe("what a view may not hold", () => {
  const takes = (schema: Schema.Codec<unknown, unknown>) => (value: unknown) =>
    Exit.isSuccess(Schema.decodeUnknownExit(Schema.toCodecJson(schema))(value))

  it("refuses a field that shows a default or a part it keeps back, or more than maxValues parts", () => {
    const field = {
      type: "list",
      name: "names",
      description: { type: "root", children: [] },
      required: false,
      sensitive: false,
      linkedDefault: false,
      validations: [],
      reviewed: true,
      unresolved: [],
    }
    const plain = { value: [{ _tag: "Text", text: "a" }] }
    const part = {
      _tag: "Part",
      key: "k",
      label: "l",
      written: "{{ .inputs.a.b }}",
      sensitive: false,
      state: { _tag: "Rendering" },
    }
    const takesField = takes(FieldView)
    expect(takesField({ ...field, default: ["a"], linkedDefault: true })).toBe(true)
    expect(takesField({ ...field, sensitive: true, default: ["a"] })).toBe(false)
    expect(takesField({ ...field, readOnly: "inherited", default: ["a"] })).toBe(false)
    expect(takesField({ ...field, readOnly: "locked", default: ["a"] })).toBe(true)
    expect(takesField({ ...field, linkedDefault: true })).toBe(false)
    expect(takesField({ ...field, sensitive: true, parts: [plain] })).toBe(false)
    expect(takesField({ ...field, readOnly: "inherited", parts: [plain] })).toBe(false)
    const lines = Array.from({ length: LIMITS.maxValues + 50 }, () => plain)
    const parts = Array.from({ length: LIMITS.maxValues }, () => part)
    expect(takesField({ ...field, parts: [...lines, { value: parts }] })).toBe(true)
    expect(takesField({ ...field, parts: [{ key: [part], value: parts }] })).toBe(false)
  })

  it("refuses a page's noun with a capital, a question that offers a key twice, and more saved sessions than it lists", () => {
    expect(takes(Page)({ noun: "part" })).toBe(true)
    expect(takes(Page)({ noun: "Part" })).toBe(false)
    const asked = (keys: ReadonlyArray<string>) => ({
      subject: "/work/s/infra",
      heading: "This folder already exists",
      message: "Use it, or delete it.",
      origin: "person",
      choices: keys.map((key) => ({ key, label: key, does: "It uses the folder." })),
    })
    expect(takes(QuestionView)(asked(["use", "delete"]))).toBe(true)
    expect(takes(QuestionView)(asked(["use", "use"]))).toBe(false)
    const saved = {
      session: "00000000-0000-7000-8000-000000000001",
      name: "brave-badger",
      path: "/rb/runbook.mdx",
      createdAt: "2026-11-20T09:00:00.000Z",
      usedAt: "2026-11-24T12:00:00.000Z",
      runbookFound: true,
    }
    const listed = (count: number) => ({ sessions: Array(count).fill(saved), more: false })
    expect(takes(SavedSessions)(listed(LIMITS.maxSavedSessions))).toBe(true)
    expect(takes(SavedSessions)(listed(LIMITS.maxSavedSessions + 1))).toBe(false)
  })

  it("refuses a picked path that holds a control character, and takes one to start in", () => {
    const picked = takes(PickedPath)
    expect(picked({ _tag: "Picked", path: "/work/in fra" })).toBe(true)
    for (const mark of ["\n", "\u0000", "\u007F", "\u0085"])
      expect(picked({ _tag: "Picked", path: `/work/in${mark}fra` })).toBe(false)
    expect(takes(PickPath.payloadSchema)({ kind: "folder", startIn: "/work/in\nfra" })).toBe(true)
  })
})
