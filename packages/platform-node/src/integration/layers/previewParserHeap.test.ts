/**
 * A preview's worker held to its heap (`nodePreviewParser`), under Node:
 * Bun does not hold a worker to its `resourceLimits`, so the worker's
 * other tests (previewParserWorker.test.ts) cannot show the limit. This
 * bundles the harness (`../../fixtures/previewParserUnderNode.ts`) and the
 * worker for Node, and runs them with the `node` on PATH.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { LIMITS } from "@runbooks/core/protocol"

const HARNESS = path.resolve(import.meta.dir, "../../fixtures/previewParserUnderNode.ts")
const WORKER = path.resolve(import.meta.dir, "../../layers/previewParserWorker.ts")

const folder = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "runbooks-preview-heap-"))
afterAll(() => {
  fs.rmSync(folder, { recursive: true, force: true })
})

/** Writes `contents` to `name` in the folder, and gives its path. */
const written = (name: string, contents: string): string => {
  const file = path.join(folder, name)
  fs.writeFileSync(file, contents)
  return file
}

/**
 * A worker that takes 768 MB of heap, 1.5 times the 512 MB of old
 * generation a worker may hold (`WORKER_HEAP`), before it says it has the
 * text, so the deadline, which counts from then, does not end it, then
 * answers with a tree. The size is fixed, not worked out from the limit: a
 * worker held to 768 MB or more holds it, answers, and fails the test. Its
 * arrays stay reachable until it answers, and its heap in use, which it
 * reads as it goes, stops it where no limit holds it.
 */
const GREEDY = written(
  "greedy.mjs",
  [
    'import { parentPort } from "node:worker_threads"',
    'import { getHeapStatistics } from "node:v8"',
    "const most = 768 * 2 ** 20",
    "const held = []",
    "while (getHeapStatistics().used_heap_size < most) held.push(new Array(2 ** 16).fill(held.length))",
    'parentPort.postMessage({ _tag: "Reading" })',
    'parentPort.postMessage({ _tag: "Previewed", tree: JSON.stringify({ type: "root", children: [] }) })',
    'parentPort.on("message", () => {})',
    "",
  ].join("\n"),
)

let harness = ""
let worker = ""
beforeAll(async () => {
  const built = await Bun.build({
    entrypoints: [HARNESS, WORKER],
    outdir: path.join(folder, "built"),
    target: "node",
    naming: "[name].mjs",
  })
  if (!built.success)
    throw new AggregateError(built.logs, "The harness and the worker did not build.")
  harness = path.join(folder, "built", "previewParserUnderNode.mjs")
  worker = path.join(folder, "built", "previewParserWorker.mjs")
})

/** What the harness printed for each pair of a worker and a text, and its exit code. */
const underNode = async (pairs: ReadonlyArray<readonly [worker: string, text: string]>) => {
  const node = Bun.which("node")
  if (node === null) throw new Error("node is not on PATH, which the test needs.")
  const child = Bun.spawn(
    [node, harness, ...pairs.flatMap(([script, text], at) => [script, written(`${at}.md`, text)])],
    { stdout: "pipe", stderr: "pipe", timeout: 60_000 },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return {
    outcomes: stdout
      .split("\n")
      .filter((line) => line !== "")
      .map((line): unknown => JSON.parse(line)),
    code,
    stderr,
  }
}

describe("a preview's worker, held to its heap under Node", () => {
  it("fails the preview of a worker that takes more heap than it may, and the engine's process lives on", async () => {
    const { outcomes, code, stderr } = await underNode([[GREEDY, "# Summary"]])
    expect({ outcomes, code }).toEqual({
      outcomes: [{ _tag: "Failed", message: expect.stringContaining("memory limit") }],
      code: 0,
    })
    expect(stderr).toBe("")
  }, 60_000)

  it("reads the largest trees a preview reads within the heap a worker may hold", async () => {
    const { outcomes, code, stderr } = await underNode([
      // The largest tree a preview reads, refused only once read: 64 KiB of quotes.
      [worker, ">a\n\n".repeat(LIMITS.maxPreviewMarkdownChars / 4)],
      // The largest tree found that a preview draws: 64 KiB of one-line paragraphs.
      [worker, "a\n\n".repeat(Math.floor(LIMITS.maxPreviewMarkdownChars / 3))],
    ])
    expect({ outcomes, code }).toEqual({
      outcomes: [
        { _tag: "Refused", reason: "tooLarge" },
        { _tag: "Tree", type: "root" },
      ],
      code: 0,
    })
    expect(stderr).toBe("")
  }, 60_000)
})
