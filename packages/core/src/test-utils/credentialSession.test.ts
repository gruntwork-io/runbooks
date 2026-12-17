import { describe, expect, it } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { serveEngine } from "../engine/handlers.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { openTrusted, type TrustedSession } from "./credentialSession.ts"
import { testCredentialProviders } from "./TestCredentialProviders.ts"
import { testFileSystem } from "./TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "./TestLayer.ts"
import { testSessionStore } from "./TestSessionStore.ts"
import { testSettingsStore } from "./TestSettingsFile.ts"
import { makeTestSpawner } from "./TestSpawner.ts"
import { TOY_REGISTRY } from "./toyRegistry.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const opened = <A>(use: (s: TrustedSession) => Effect.Effect<A, unknown>): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(openTrusted(RUNBOOK), use).pipe(
        Effect.provide(
          serveEngine({
            registry: TOY_REGISTRY,
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone" },
          }),
        ),
        Effect.provide(testCredentialProviders({}, [])),
        Effect.provide(testSettingsStore()),
        Effect.provide(makeTestBoilerplate()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(testSessionStore()),
        Effect.provide(makeTestSpawner()),
        Effect.provide(
          Layer.succeed(
            FileSystem,
            testFileSystem(
              {
                [RUNBOOK]:
                  '<Form id="config">\n```yaml\n- name: region\n  type: string\n```\n</Form>',
              },
              ["/rb", "/state"],
            ),
          ),
        ),
      ),
    ),
  )

describe("The trusted session", () => {
  it("replays the events the session sent since it was trusted, and none from before", async () => {
    const { empty, later } = await opened((s) =>
      Effect.gen(function* () {
        const none = yield* s.sent()
        yield* s.client.SetValues({
          session: s.session,
          block: blockId("config"),
          values: { region: "us-east-1" },
        })
        return { empty: none, later: yield* s.sent() }
      }),
    )
    expect(empty).toEqual([])
    expect(later.map(({ event }) => event._tag)).toEqual(["FieldsChanged"])
  })
})
