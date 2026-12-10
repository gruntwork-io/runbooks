import { Effect } from "effect"
import { fakeCredentialPlugin, type FakeScript } from "../credential/fake.ts"
import type { PluginRefusal } from "../plugin/memory.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { testFileSystem } from "./TestFileSystem.ts"

export type FakeAnswer =
  | { readonly result: unknown }
  | { readonly refusal: Pick<PluginRefusal, "kind" | "message"> }

const STATE_DIR = "/state/fake"

export interface FakeSession {
  readonly call: (method: string, params: unknown) => Promise<FakeAnswer>
  readonly signIn: (
    method: string,
    fields: { readonly [name: string]: string },
    constraints?: {
      readonly pins?: { readonly [level: string]: string }
      readonly requirements?: ReadonlyArray<unknown>
    },
  ) => Promise<FakeAnswer>
  readonly detect: (
    sources: ReadonlyArray<unknown>,
    constraints?: {
      readonly pins?: { readonly [level: string]: string }
      readonly requirements?: ReadonlyArray<unknown>
    },
  ) => Promise<FakeAnswer>
}

export const refusalOf = (answer: FakeAnswer) =>
  "refusal" in answer ? { kind: answer.refusal.kind, message: answer.refusal.message } : answer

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
