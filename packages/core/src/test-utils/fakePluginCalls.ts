/**
 * A fake credential plugin driven by protocol calls, as a client sends them:
 * the way a test sees what the fake answers to a call a block never makes, or
 * in the words of a refusal the window shows. It keeps one plugin across
 * calls, so a sign-in follows a detect, over an in-memory file system.
 */
import { Effect } from "effect"
import { fakeCredentialPlugin, type FakeScript } from "../credential/fake.ts"
import type { PluginRefusal } from "../plugin/memory.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { testFileSystem } from "./TestFileSystem.ts"

/** What the fake answers: its result, or its refusal. */
export type FakeAnswer =
  | { readonly result: unknown }
  | { readonly refusal: Pick<PluginRefusal, "kind" | "message"> }

/** The state folder `configure` is given. */
const STATE_DIR = "/state/fake"

export interface FakeSession {
  /** Sends one call and returns what the fake answers. */
  readonly call: (method: string, params: unknown) => Promise<FakeAnswer>
  /** `call("signIn", ...)` with no pins or requirements, unless it names them. */
  readonly signIn: (
    method: string,
    fields: { readonly [name: string]: string },
    constraints?: {
      readonly pins?: { readonly [level: string]: string }
      readonly requirements?: ReadonlyArray<unknown>
    },
  ) => Promise<FakeAnswer>
  /** `call("detect", ...)` with no pins or requirements, unless it names them. */
  readonly detect: (
    sources: ReadonlyArray<unknown>,
    constraints?: {
      readonly pins?: { readonly [level: string]: string }
      readonly requirements?: ReadonlyArray<unknown>
    },
  ) => Promise<FakeAnswer>
}

/** `answer`'s refusal as `{ kind, message }`, or what came back if it was not refused. */
export const refusalOf = (answer: FakeAnswer) =>
  "refusal" in answer ? { kind: answer.refusal.kind, message: answer.refusal.message } : answer

/**
 * Opens `script` as a plugin whose process holds `environment`, with `files`
 * in its file system, and configures it with `settings`. A `configure` it
 * refuses is the answer of `call("configure", ...)`, not of this: `opened`
 * returns the session either way, and `configured` is its answer.
 */
export const openFake = async (
  script: FakeScript,
  options: {
    readonly environment?: { readonly [name: string]: string }
    readonly files?: { readonly [path: string]: string }
    readonly folders?: ReadonlyArray<string>
    readonly settings?: { readonly [name: string]: string }
  } = {},
): Promise<{ readonly session: FakeSession; readonly configured: FakeAnswer }> => {
  const files = testFileSystem({ ...options.files }, [STATE_DIR, ...(options.folders ?? [])])
  const plugin = await Effect.runPromise(
    fakeCredentialPlugin(() => script)(options.environment ?? {}).pipe(
      Effect.provideService(FileSystem, files),
    ),
  )
  const call = (method: string, params: unknown): Promise<FakeAnswer> =>
    Effect.runPromise(
      plugin
        .answer(method, params, () => Effect.void)
        .pipe(
          Effect.provideService(FileSystem, files),
          Effect.match({
            onFailure: (refusal): FakeAnswer => ({ refusal }),
            onSuccess: (result): FakeAnswer => ({ result }),
          }),
        ),
    )
  const configured = await call("configure", {
    protocolVersion: "1",
    caller: "test",
    callTimeoutsMillis: {},
    stateDir: STATE_DIR,
    settings: options.settings ?? {},
  })
  const session: FakeSession = {
    call,
    signIn: (method, fields, constraints = {}) =>
      call("signIn", {
        method,
        fields,
        pins: constraints.pins ?? {},
        requirements: constraints.requirements ?? [],
      }),
    detect: (sources, constraints = {}) =>
      call("detect", {
        sources,
        pins: constraints.pins ?? {},
        requirements: constraints.requirements ?? [],
      }),
  }
  return { session, configured }
}
