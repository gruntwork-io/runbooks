/**
 * A main for the window's tests, at the bridge: it answers each command the
 * engine client sends, and sends chunks down the streams the client opened,
 * as JSON, the way main's server end does. Every answer and chunk arrives on
 * a later turn.
 */
import { Effect, Stream } from "effect"
import { type EngineBridge, makeEngineClient } from "./engine.ts"

/** A command the client sent, as main reads it. */
export interface Asked {
  readonly tag: string
  readonly payload: unknown
}

const FAILURE: unique symbol = Symbol("failure")

type EncodedCause = ReadonlyArray<
  | { readonly _tag: "Fail"; readonly error: unknown }
  | { readonly _tag: "Die"; readonly defect: unknown }
>

const failing = (cause: EncodedCause) => ({ [FAILURE]: cause })

/** An answer that fails its command with `error`, encoded. */
export const fails = (error: unknown) => failing([{ _tag: "Fail", error }])

/** An answer that fails its command with a defect, as main sends one: `{ name, message }`. */
export const dies = (defect: { readonly name: string; readonly message: string }) =>
  failing([{ _tag: "Die", defect }])

const failureOf = (value: unknown): { readonly cause: unknown } | undefined =>
  typeof value === "object" && value !== null && FAILURE in value
    ? { cause: value[FAILURE] }
    : undefined

interface Opened {
  readonly tag: string
  readonly requestId: string
}

export interface FakeMain {
  readonly bridge: EngineBridge
  /** Every command the client sent, in order. */
  readonly asked: ReadonlyArray<Asked>
  /** The command of each request the client interrupted, in order. */
  readonly interrupted: ReadonlyArray<string>
  /** How many chunks the client has acked on the open streams of `tag`: one for each it has taken in. */
  readonly acked: (tag: string) => number
  /** Sends `values`, encoded, as one chunk down each open stream of `tag`. */
  readonly stream: (tag: string, values: ReadonlyArray<unknown>) => void
  /** Ends each open stream of `tag`: done, or failed with `failure` (`fails`, `dies`). */
  readonly end: (tag: string, failure?: unknown) => void
}

/**
 * A main whose `answer` gives each command's encoded success value, or
 * `fails(error)`. A command in `streams` is answered with chunks
 * (`stream`), and one `answer` gives `undefined` for is not answered, or a
 * promise for, once it settles to an answer.
 */
export function fakeMain(
  answer: (tag: string, payload: unknown) => unknown,
  streams: ReadonlySet<string> = new Set(["Events", "WatchSettings"]),
): FakeMain {
  const listeners = new Set<(message: string) => void>()
  const asked: Asked[] = []
  const interrupted: string[] = []
  const requests = new Map<string, string>()
  const opened: Opened[] = []
  const acks = new Map<string, number>()
  const reply = (message: unknown) => {
    const text = JSON.stringify(message)
    setTimeout(() => {
      for (const listener of listeners) listener(text)
    }, 0)
  }
  const exit = (requestId: string, value: unknown) => {
    const failure = failureOf(value)
    reply({
      _tag: "Exit",
      requestId,
      exit:
        failure === undefined
          ? { _tag: "Success", value }
          : { _tag: "Failure", cause: failure.cause },
    })
  }
  return {
    asked,
    interrupted,
    acked: (tag) =>
      opened
        .filter((open) => open.tag === tag)
        .reduce((n, open) => n + (acks.get(open.requestId) ?? 0), 0),
    bridge: {
      send: (text) => {
        const sent: {
          _tag: string
          id?: string
          requestId?: string
          tag?: string
          payload?: unknown
        } = JSON.parse(text)
        if (sent._tag === "Ack" && sent.requestId !== undefined)
          acks.set(sent.requestId, (acks.get(sent.requestId) ?? 0) + 1)
        if (sent._tag === "Interrupt" && sent.requestId !== undefined) {
          const tag = requests.get(sent.requestId)
          if (tag !== undefined) interrupted.push(tag)
        }
        if (sent._tag !== "Request" || sent.id === undefined || sent.tag === undefined) return
        asked.push({ tag: sent.tag, payload: sent.payload })
        requests.set(sent.id, sent.tag)
        if (streams.has(sent.tag)) {
          opened.push({ tag: sent.tag, requestId: sent.id })
          return
        }
        const value = answer(sent.tag, sent.payload)
        const { id } = sent
        if (value instanceof Promise) void value.then((later) => exit(id, later))
        else if (value !== undefined) exit(id, value)
      },
      onMessage: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    stream: (tag, values) => {
      for (const open of opened)
        if (open.tag === tag) reply({ _tag: "Chunk", requestId: open.requestId, values })
    },
    end: (tag, failure) => {
      const failed = failureOf(failure)
      for (const open of opened)
        if (open.tag === tag)
          reply({
            _tag: "Exit",
            requestId: open.requestId,
            exit:
              failed === undefined
                ? { _tag: "Success", value: null }
                : { _tag: "Failure", cause: failed.cause },
          })
    },
  }
}

/** A settings view, as a `WatchSettings` chunk and a `GetSettings` answer carry it. */
export const SETTINGS_VIEW = {
  settings: {
    theme: "system",
    instructionMode: false,
    runbookWidth: null,
    askAboutGeneratedFiles: true,
    caBundleFile: null,
    proxy: null,
    agentAccess: false,
    confirmAgentRuns: true,
    hiddenInRunbooks: [],
  },
  file: "/user data/settings.json",
  problems: [],
}

const MOST_CHUNKS = 1_000
const TURNS = 250

const until = (done: () => boolean) =>
  Effect.gen(function* () {
    for (let turn = 0; turn < TURNS && !done(); turn++) yield* Effect.sleep("2 millis")
    return done()
  })

/** How many one-value chunks the client takes in down a stream whose reader holds the first and asks for no more: its buffer and that one. */
export const streamBuffer = Effect.gen(function* () {
  const main = fakeMain(() => undefined)
  const client = yield* makeEngineClient(main.bridge)
  yield* client.WatchSettings().pipe(
    Stream.mapEffect(() => Effect.never),
    Stream.runDrain,
    Effect.forkScoped,
  )
  yield* until(() => main.asked.length > 0)
  for (let sent = 1; sent <= MOST_CHUNKS; sent++) {
    main.stream("WatchSettings", [SETTINGS_VIEW])
    if (!(yield* until(() => main.acked("WatchSettings") >= sent))) return sent - 1
  }
  return MOST_CHUNKS
}).pipe(Effect.scoped)
