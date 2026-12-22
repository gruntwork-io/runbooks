import { describe, expect, it } from "bun:test"
import { readFileSync, statSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import * as registry from "@runbooks/blocks"
import { COPY_SKIPPED_NAMES, RUNBOOK_FILE_LIMITS } from "@runbooks/core/document/files"
import { loadRunbook, MAX_RUNBOOK_BYTES } from "@runbooks/core/document/load"
import { MAX_BLOCK_MARKDOWN_CHARS } from "@runbooks/core/document/markdown"
import { MAX_NESTING, parseMdx, type MdxNode } from "@runbooks/core/document/mdx"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { appVersion } from "@runbooks/cli/appVersion"

const REPO = path.resolve(import.meta.dirname, "../..")
const HEADROOM = 4

const tracked = (pattern: string): string[] => {
  const listed = Bun.spawnSync(["git", "ls-files", "-z", "--", pattern], { cwd: REPO })
  expect(listed.exitCode).toBe(0)
  return listed.stdout.toString().split("\0").filter(Boolean)
}

const RUNBOOKS = tracked("*runbook.mdx")
const MDX_FILES = tracked("*.mdx").filter((file) => !file.startsWith("e2e/"))

const depthOf = (node: MdxNode): number =>
  1 + Math.max(0, ...(node.children ?? []).map((child) => depthOf(child)))

const descriptionsIn = (node: MdxNode): string[] => [
  ...(node.attributes ?? []).flatMap((attribute) =>
    attribute.name === "description" && typeof attribute.value === "string"
      ? [attribute.value]
      : [],
  ),
  ...(node.children ?? []).flatMap(descriptionsIn),
]

const treeOf = (file: string): MdxNode | undefined => {
  const parsed = parseMdx(readFileSync(path.join(REPO, file), "utf8"))
  return "tree" in parsed ? parsed.tree : undefined
}

describe("the repository's runbooks and docs pages sit well inside the limits", () => {
  it("find the runbooks and pages to measure", () => {
    expect(RUNBOOKS.length).toBeGreaterThan(0)
    expect(MDX_FILES.length).toBeGreaterThanOrEqual(RUNBOOKS.length)
  })

  it("hold no runbook near the byte limit", () => {
    const largest = Math.max(...RUNBOOKS.map((file) => statSync(path.join(REPO, file)).size))
    expect(largest * HEADROOM).toBeLessThanOrEqual(MAX_RUNBOOK_BYTES)
  })

  it("hold no page nested near the tree's depth limit", () => {
    const trees = MDX_FILES.flatMap((file) => treeOf(file) ?? [])
    expect(trees.length).toBeGreaterThan(0)
    expect(Math.max(...trees.map(depthOf)) * HEADROOM).toBeLessThanOrEqual(MAX_NESTING)
  })

  it("hold no description near the length the window draws as markdown", () => {
    const lengths = RUNBOOKS.flatMap((file) => treeOf(file) ?? []).flatMap((tree) =>
      descriptionsIn(tree).map((text) => text.length),
    )
    expect(lengths.length).toBeGreaterThan(0)
    expect(Math.max(...lengths) * HEADROOM).toBeLessThanOrEqual(MAX_BLOCK_MARKDOWN_CHARS)
  })

  it("hold no block reading, nor runbook, near the limits on the inputs its files read", async () => {
    const mostByBlock: number[] = []
    const mostByRunbook: number[] = []
    for (const file of RUNBOOKS) {
      const result = await Effect.runPromise(
        loadRunbook(path.join(REPO, file), registry, { appVersion: appVersion() }).pipe(
          Effect.provide(NodeFileSystemLive),
        ),
      )
      if (result._tag !== "Parsed") continue
      const counts = result.document.blocks.map((block) =>
        "inputs" in block ? (block.inputs?.length ?? 0) : 0,
      )
      mostByBlock.push(Math.max(0, ...counts))
      mostByRunbook.push(counts.reduce((sum, count) => sum + count, 0))
    }
    expect(Math.max(...mostByBlock)).toBeGreaterThan(0)
    expect(Math.max(...mostByBlock) * HEADROOM).toBeLessThanOrEqual(RUNBOOK_FILE_LIMITS.inputs)
    expect(Math.max(...mostByRunbook) * HEADROOM).toBeLessThanOrEqual(
      RUNBOOK_FILE_LIMITS.runbookInputs,
    )
  })

  it("hold no runbook whose folder is near the files, folders or bytes a script's copy of it holds", () => {
    const skipped: ReadonlySet<string> = new Set(COPY_SKIPPED_NAMES)
    const every = tracked(".")
    const folders = RUNBOOKS.map((runbook) => {
      const folder = path.dirname(runbook)
      const files = every
        .filter((file) => folder === "." || file.startsWith(`${folder}/`))
        .map((file) => path.relative(folder, file))
        .filter((file) => !file.split("/").some((part) => skipped.has(part)))
      const parents = new Set(
        files.flatMap((file) =>
          file
            .split("/")
            .slice(0, -1)
            .map((_, i, parts) => parts.slice(0, i + 1).join("/")),
        ),
      )
      return {
        entries: files.length + parents.size,
        bytes: files.reduce((sum, file) => sum + statSync(path.join(REPO, folder, file)).size, 0),
      }
    })
    expect(Math.max(...folders.map((folder) => folder.entries))).toBeGreaterThan(1)
    expect(Math.max(...folders.map((folder) => folder.entries)) * HEADROOM).toBeLessThanOrEqual(
      RUNBOOK_FILE_LIMITS.entries,
    )
    expect(Math.max(...folders.map((folder) => folder.bytes)) * HEADROOM).toBeLessThanOrEqual(
      RUNBOOK_FILE_LIMITS.folderBytes,
    )
  })
})
