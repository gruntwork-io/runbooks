import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { Effect, Layer, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import {
  makeTestBoilerplate,
  makeTestGitClient,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import * as registry from "./index.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const TEXT = readFileSync(path.join(import.meta.dirname, "approvedRun.mdx"), "utf8")

const renderer = makeTestBoilerplate({
  renderPreview: (_template, variables) => {
    const text = JSON.stringify(variables)
    return Effect.succeed({ text, length: text.length })
  },
})

const askedToWrite = (change: boolean) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const person = yield* makeInProcessClient("person")
        const agent = yield* makeInProcessClient("agent")
        const opened = yield* person.OpenSession({ path: RUNBOOK })
        if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
        const { session, trust } = opened.session
        const target = (block: string) => ({ session, block: blockId(block) })
        yield* person.TrustSession({ session, hash: trust.hash })
        yield* person.SetValues({ ...target("dir"), values: { path: "staging" } })
        for (const form of ["dir", "config"]) {
          yield* agent.ConfirmValues(target(form))
          yield* agent.RunBlock(target(form))
        }
        const asked = yield* agent.RunBlock(target("write"))
        if (asked._tag !== "AwaitingApproval") throw new Error(`Not awaiting: ${asked._tag}`)
        if (change) yield* agent.SetValues({ ...target("dir"), values: { path: "production" } })
        const approved = yield* Effect.exit(
          person.ResolveApproval({ session, approval: asked.approval, approve: true }),
        )
        yield* person.WaitForBlock({ ...target("write"), timeoutMillis: 5000 })
        const { events } = yield* person.ReadEvents({ session, timeoutMillis: 0 })
        const written = yield* person.GetGeneratedFiles({ session })
        return {
          approved: approved._tag,
          resolved: events.flatMap(({ event }) =>
            event._tag === "ApprovalResolved" ? [event.approved] : [],
          ),
          written: JSON.stringify(written),
        }
      }),
    ).pipe(
      Effect.provide(
        serveEngine({
          registry,
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders({}, [])),
      Effect.provide(testSettingsStore({ agentAccess: true })),
      Effect.provide(renderer),
      Effect.provide(makeTestGitClient()),
      Effect.provide(makeTestGitHubClient()),
      Effect.provide(makeTestGitLabClient()),
      Effect.provide(testSessionStore()),
      Effect.provide(makeTestSpawner()),
      Effect.provide(Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: TEXT }))),
    ),
  )

describe("an agent's run awaiting approval, through a picked folder and a form that defaults to it", () => {
  it("writes the file with the folder asked for on Approve", async () => {
    const { approved, resolved, written } = await askedToWrite(false)
    expect([approved, resolved]).toEqual(["Success", [true]])
    expect(written).toContain("env.txt")
    expect(written).toContain("staging")
  })

  it("is withdrawn once the agent picks another folder, and writes no file", async () => {
    const { approved, resolved, written } = await askedToWrite(true)
    expect([approved, resolved]).toEqual(["Failure", [false]])
    expect(written).not.toContain("env.txt")
  })
})
