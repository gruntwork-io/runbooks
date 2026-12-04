import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { renderToStaticMarkup } from "react-dom/server"
import { BlockStatus } from "@runbooks/blocks-core/status"
import type { CloneFindings } from "./findings.ts"
import { GitCloneView } from "./View.tsx"

// What GitClone's view draws from its status and what its run found. The view
// in the window, with the frame's task view below it, is e2e/git-clone.spec.ts's.

const status = Schema.decodeUnknownSync(BlockStatus)
const DONE = status({ _tag: "Done", outcome: "success" })
const FOUND = { files: 13, path: "/work/s1/target-repo", inWorkingFolder: "target-repo" }
const MARKDOWN = "<p>Clone the repository.</p>"

const drawn = (shown: BlockStatus | undefined, findings: CloneFindings | undefined) =>
  renderToStaticMarkup(
    <GitCloneView status={shown} {...(findings === undefined ? {} : { findings })}>
      <p>Clone the repository.</p>
    </GitCloneView>,
  )

/** The text of each paragraph in `markup`, its tags left out. */
const lines = (markup: string) =>
  Array.from(markup.matchAll(/<p[^>]*>(.*?)<\/p>/g), ([, inner]) =>
    (inner ?? "").replace(/<[^>]+>/g, ""),
  )

describe("GitClone's view", () => {
  it("draws its markdown, then today's green summary once a clone is done: a check, Clone complete, how many files, and the local path in the working folder, the whole of it on hover and copied by its button", () => {
    const markup = drawn(DONE, FOUND)
    expect(markup.startsWith(MARKDOWN)).toBe(true)
    expect(markup).toContain(
      '<div role="status" class="mb-3 space-y-2 rounded-md border border-success/30 bg-success-muted p-4">',
    )
    expect(lines(markup)).toEqual([
      "Clone the repository.",
      "Clone complete",
      "Downloaded 13 files",
      "Local path:session/target-repo",
    ])
    expect(markup).toContain('title="/work/s1/target-repo"')
    expect(markup).toContain('aria-label="Copy full path"')
    // A check, a folder and the copy button's icon.
    expect(markup.match(/<svg/g)).toHaveLength(3)
  })

  it("shows the clone's whole path when it has no label in the working folder", () => {
    const { inWorkingFolder: _, ...unlabelled } = FOUND
    expect(lines(drawn(DONE, unlabelled))).toContain("Local path:/work/s1/target-repo")
  })

  it("says one file as one, and leaves out a count git didn't give", () => {
    expect(lines(drawn(DONE, { ...FOUND, files: 1 }))).toContain("Downloaded 1 file")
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
