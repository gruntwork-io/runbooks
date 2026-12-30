import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import * as registry from "@runbooks/blocks"
import type { ViewRequest } from "@runbooks/blocks/viewMap"
import { blocksOf } from "@runbooks/blocks-core/registry"
import { BlockView, DocumentView, SessionId, Settings, TrustState } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fakeMain } from "../fakeMain.ts"
import { makeLiveStore } from "../live.ts"
import { installDom } from "../testDom.ts"
import { SETTINGS } from "../test-utils/settings.ts"
import { quickTimers } from "../test-utils/quickTimers.ts"
import { withCanRun } from "../test-utils/canRun.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { FollowingContext, followingOf } = await import("../following.ts")
const { RunbookMarkdown: Markdown } = await import("../runbookMarkdown.tsx")
quickTimers()

const REST_MILLIS = 400

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

const HASH = `sha256:${"0".repeat(64)}`

const documentOf = (tag: string) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: HASH,
    tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
    blocks: [
      {
        _tag: "Configured",
        index: 0,
        id: "cloud",
        tag,
        block: tag,
        class: "credential",
        span: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
        step: true,
        effects: [],
      },
    ],
    warnings: [],
  })

const viewOf = (signingOut: boolean) =>
  Schema.decodeUnknownSync(BlockView)(
    withCanRun({
      block: "cloud",
      tag: "Example",
      class: "credential",
      status: { _tag: "Done", outcome: "success" },
      actions: ["credential"],
      outputs: {},
      credential: {
        _tag: "Ready",
        identity: { principal: "ada", kind: "user", method: "sso", targets: {} },
        source: "env",
      },
      credentialActions: ["SignOut"],
      ...(signingOut ? { signingOut: true } : {}),
    }),
  )

const rest = () => act(() => Effect.runPromise(Effect.sleep(REST_MILLIS)))

const TAGS = Object.keys(registry).filter((tag) =>
  blocksOf(registry, tag).some((block) => block.class === "credential"),
)

describe("a sign-in block that signs out", () => {
  it("is every sign-in block's tag, aliases too", () => {
    expect(TAGS.length).toBeGreaterThanOrEqual(6)
  })

  for (const tag of TAGS)
    it(`says so in place of its buttons, and says what the engine refused under it: ${tag}`, async () => {
      const document = documentOf(tag)
      const scope = Effect.runSync(Scope.make())
      scopes.push(scope)
      const main = fakeMain(() => new Promise(() => {}))
      const client = await Effect.runPromise(Scope.provide(makeEngineClient(main.bridge), scope))
      const live = makeLiveStore()
      const set = (signingOut: boolean) =>
        live.set({
          document,
          blocks: new Map([[viewOf(signingOut).block, viewOf(signingOut)]]),
          trust: Schema.decodeSync(TrustState)({ trusted: true, hash: HASH }),
        })
      set(false)
      const answers: Array<(line: string) => void> = []
      const asked: ViewRequest[] = []
      render(
        <FollowingContext
          value={{
            ...followingOf(
              client,
              Schema.decodeSync(SessionId)("1b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed"),
              { document, settings: Schema.decodeUnknownSync(Settings)(SETTINGS) },
            ),
            live,
            act: (_, request) =>
              Effect.callback<string>((resume) => {
                asked.push(request)
                answers.push((line) => resume(Effect.succeed(line)))
              }),
          }}
        >
          <Markdown document={document} runbook="/work/runbook.mdx" session="s-1" />
        </FollowingContext>,
      )
      const signOut = screen.getByRole("button", { name: "Sign out" })
      const line = () => screen.queryByTestId("auth-leaving")
      await act(async () => set(true))
      await rest()
      expect(line()?.textContent).toBe("Signing out…")
      expect(signOut.closest("[inert]")).not.toBeNull()
      await act(async () => set(false))
      expect(line()).toBeNull()

      signOut.focus()
      fireEvent.click(signOut)
      fireEvent.click(signOut)
      await rest()
      expect(asked).toEqual([{ _tag: "ActOnCredential", action: { _tag: "SignOut" } }])
      expect(globalThis.document.activeElement).toBe(line())
      await act(async () => answers[0]!("It didn't do that."))
      expect(screen.getByTestId("block-said").textContent).toBe("It didn't do that.")
      expect(globalThis.document.activeElement).toBe(signOut)
    })
})
