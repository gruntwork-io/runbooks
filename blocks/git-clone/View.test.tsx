import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { renderToStaticMarkup } from "react-dom/server"
import { BlockStatus } from "@runbooks/blocks-core/status"
import { GitCloneView } from "./View.tsx"

// What GitClone's view draws from its status and what its run found. The view
// in the window, with the frame's task view below it, is e2e/git-clone.spec.ts's.

const status = Schema.decodeUnknownSync(BlockStatus)
const DONE = status({ _tag: "Done", outcome: "success" })
const FOUND = { files: 13, path: "/work/s1/target-repo", inWorkingFolder: "target-repo" }
const MARKDOWN = "<p>Clone the repository.</p>"

/** The view's markup, each icon as `<svg/>`. */
const drawn = (
  shown: BlockStatus | undefined,
  findings: Parameters<typeof GitCloneView>[0]["findings"],
) =>
  renderToStaticMarkup(
    <GitCloneView status={shown} findings={findings}>
      <p>Clone the repository.</p>
    </GitCloneView>,
  ).replace(/<svg[^]*?<\/svg>/g, "<svg/>")

describe("GitClone's view", () => {
  it("draws its markdown, then today's green summary once a clone is done: a check, Clone complete, how many files, and the local path in the working folder, the whole of it on hover", () => {
    expect(drawn(DONE, FOUND)).toBe(
      `${MARKDOWN}<div role="status" class="git-clone-done"><svg/><div><p class="git-clone-done-title">Clone complete</p><p>Downloaded 13 files</p><p>Local path: <code title="/work/s1/target-repo">session/target-repo</code></p></div></div>`,
    )
  })

  it("says one file as one, and leaves out a count git didn't give", () => {
    expect(drawn(DONE, { ...FOUND, files: 1 })).toContain("<p>Downloaded 1 file</p>")
    const { files: _, ...uncounted } = FOUND
    expect(drawn(DONE, uncounted)).not.toContain("Downloaded")
  })

  it("draws only its markdown before a clone, while one runs, after a failed one, and when nothing was cloned", () => {
    for (const [shown, findings] of [
      [undefined, undefined],
      [status({ _tag: "Idle" }), undefined],
      [status({ _tag: "Running" }), undefined],
      [status({ _tag: "Failed", error: { _tag: "TaskFailed", message: "no" } }), FOUND],
      [DONE, undefined],
    ] as const)
      expect(drawn(shown, findings)).toBe(MARKDOWN)
  })
})
