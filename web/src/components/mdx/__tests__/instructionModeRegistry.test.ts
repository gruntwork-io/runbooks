import { describe, it, expect } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { MDX_COMPONENTS } from "@/components/MDXContainer"

/**
 * Registry-completeness guard for instruction mode (spec §9/§10).
 *
 * Every interactive block must honor the global instruction-mode flag. This test
 * enumerates the real MDX registry and fails if:
 *  - a block is added without being classified here, or
 *  - a block classified as interactive doesn't actually wire up useInstructionMode.
 *
 * That makes "a block silently forgot the mode" a CI failure rather than a
 * runtime surprise.
 */

// Blocks that flatten to a copy-pasteable instruction when the flag is on.
const INTERACTIVE_BLOCKS = [
  "Command",
  "Check",
  "Finish",
  "Prerequisites",
  "AwsAuth",
  "GoogleAuth",
  "AzureAuth",
  "GitAuth",
  "GitHubAuth",
  "GitLabAuth",
  "Template",
  "TemplateInline",
  "GitClone",
  "GitPullRequest",
  "GitHubPullRequest",
  "GitLabMergeRequest",
  "DirPicker",
] as const

// Blocks whose instruction-mode wiring (useInstructionMode) lives in a file
// other than `<Block>/<Block>.tsx`, mapped to the source path (relative to
// src/components/mdx/) that actually carries it:
//  - <GitHubAuth>/<GitLabAuth> alias the generic GitAuth block.
//  - <GitHubPullRequest>/<GitLabMergeRequest> alias the generic GitPullRequest block.
//  - <Command>/<Check>/<Finish> are thin wrappers that delegate to the shared ScriptBlock.
const ALIAS_SOURCE: Record<string, string> = {
  GitHubAuth: "GitAuth/GitAuth.tsx",
  GitLabAuth: "GitAuth/GitAuth.tsx",
  GitHubPullRequest: "GitPullRequest/GitPullRequest.tsx",
  GitLabMergeRequest: "GitPullRequest/GitPullRequest.tsx",
  Command: "_shared/components/ScriptBlock.tsx",
  Check: "_shared/components/ScriptBlock.tsx",
  Finish: "_shared/components/ScriptBlock.tsx",
}

// Blocks intentionally identical in both modes:
// - Inputs is the user's way to supply substitution values (spec §6.5.1), and
//   TfModule is the same for a module's inputs.
// - TerragruntApply and GitCommitPush are experimental, with no instructions
//   to show in their place yet.
// - Admonition is already a static callout.
// - Iframe only displays a page.
// - Chapter only groups other blocks, which flatten as themselves.
// - ShowWhen shows every case, each with its condition, as nothing runs to decide.
const PASSTHROUGH_BLOCKS = [
  "Inputs",
  "TfModule",
  "TerragruntApply",
  "GitCommitPush",
  "Admonition",
  "Chapter",
  "ShowWhen",
  "Iframe",
] as const

// Non-block element overrides (not runbook blocks).
// - `input` makes GFM task-list checkboxes interactive (no instruction-mode behavior).
const ELEMENT_OVERRIDES = ["a", "pre", "input"] as const

describe("instruction mode — MDX registry coverage", () => {
  it("every registry entry is classified (a new block forces a decision)", () => {
    const known = new Set<string>([
      ...INTERACTIVE_BLOCKS,
      ...PASSTHROUGH_BLOCKS,
      ...ELEMENT_OVERRIDES,
    ])
    const registryKeys = Object.keys(MDX_COMPONENTS)
    const unclassified = registryKeys.filter((k) => !known.has(k))
    expect(unclassified).toEqual([])
  })

  it("every classified block is present in the registry", () => {
    const registryKeys = new Set(Object.keys(MDX_COMPONENTS))
    for (const name of [...INTERACTIVE_BLOCKS, ...PASSTHROUGH_BLOCKS, ...ELEMENT_OVERRIDES]) {
      expect(registryKeys.has(name)).toBe(true)
    }
  })

  it.each(INTERACTIVE_BLOCKS)("%s wires up useInstructionMode", (block) => {
    const relativePath = ALIAS_SOURCE[block] ?? `${block}/${block}.tsx`
    const source = readFileSync(resolve(__dirname, "..", relativePath), "utf8")
    expect(source).toContain("useInstructionMode")
  })
})
