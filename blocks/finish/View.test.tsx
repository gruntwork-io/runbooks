import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { renderToStaticMarkup } from "react-dom/server"
import { BlockStatus } from "@runbooks/blocks-core/status"
import { celebrates, FinishView, passedIn } from "./View.tsx"

// What Finish's view draws from its status and props, and when it
// celebrates. The celebration in a page, and the frame's task view below
// it, are e2e/finish.spec.ts's.

type Props = Parameters<typeof FinishView>[0]["props"]
type Markdown = Parameters<typeof FinishView>[0]["markdown"]

const PASSED: BlockStatus = { _tag: "Done", outcome: "success" }

const drawn = (status: BlockStatus | undefined, props: Props = {}, markdown: Markdown = {}) =>
  renderToStaticMarkup(
    <FinishView props={props} markdown={markdown} status={status}>
      <p>Next: tell your team.</p>
    </FinishView>,
  )

describe("Finish's view", () => {
  it("draws nothing until the block is done with a pass: not before its status comes, nor while it is ready or runs, nor after a warning or a failure", () => {
    const failed = Schema.decodeUnknownSync(BlockStatus)({
      _tag: "Failed",
      error: { _tag: "TaskFailed", message: "The script exited with code 1.", exitCode: 1 },
    })
    for (const status of [
      undefined,
      { _tag: "Idle" },
      { _tag: "Running" },
      { _tag: "Done", outcome: "warning" },
      failed,
    ] satisfies ReadonlyArray<BlockStatus | undefined>)
      expect(drawn(status)).toBe("")
  })

  it("once it passes, draws today's success message above its next steps", () => {
    // The message in today's green; the next steps in their own box, in the text colour.
    expect(drawn(PASSED)).toMatch(
      /^<div class="mb-3"><p class="mt-0 mb-3 text-sm font-semibold text-success">You finished this runbook!<\/p><div class="[^"]* text-foreground"><p>Next: tell your team.<\/p><\/div><\/div>$/,
    )
  })

  it("says its successMessage in place of today's, as markdown where the window has a tree of it", () => {
    expect(drawn(PASSED, { successMessage: "Deployed **web**" })).toContain(
      '<p class="mt-0 mb-3 text-sm font-semibold text-success">Deployed **web**</p>',
    )
    expect(
      drawn(PASSED, { successMessage: "Deployed **web**" }, { successMessage: <b>web</b> }),
    ).toContain('<p class="mt-0 mb-3 text-sm font-semibold text-success"><b>web</b></p>')
  })
})

describe("when Finish's view celebrates", () => {
  it("knows a status passed only once it has one: done with a pass", () => {
    expect(passedIn(undefined)).toBeUndefined()
    expect(passedIn(PASSED)).toBe(true)
    expect(passedIn({ _tag: "Done", outcome: "warning" })).toBe(false)
    expect(passedIn({ _tag: "Running" })).toBe(false)
  })

  it("celebrates going from a status that did not pass to one that does, and for nothing else: not for the first status it draws, a pass among them", () => {
    expect(celebrates(false, true)).toBe(true)
    // The first status it knows: a block the window finds passed, or draws again passed.
    expect(celebrates(undefined, true)).toBe(false)
    expect(celebrates(true, true)).toBe(false)
    expect(celebrates(false, false)).toBe(false)
    expect(celebrates(true, false)).toBe(false)
    expect(celebrates(false, undefined)).toBe(false)
  })
})
