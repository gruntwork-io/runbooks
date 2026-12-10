/**
 * What parsing a runbook holds for the outputs and inputs its Template files
 * read. A file is at most 1 MiB and a folder 8 MiB (`RUNBOOK_FILE_LIMITS`),
 * so one folder holds hundreds of thousands of reads of an output or an
 * input, each its own, and any number of blocks may name that folder. Each parse is measured in
 * a process of its own, whose peak memory is the one number that holds
 * however it is kept.
 */
import { describe, expect, it } from "bun:test"
import { MAX_ERRORS } from "./configError.ts"
import { PEAK_MIB_SOURCE } from "../test-utils/peakMemory.ts"

const DOCUMENT = import.meta.dirname

/**
 * Parses a runbook of `blocks` blocks that each name one folder of `files`
 * files, each of `reads` reads of an output of a block no block has, or of
 * an input, each its own (a key, a name of its own), and prints what it
 * listed and the peak memory of the process in MiB. A read is
 * `{{.outputs.g.k0_12345}}` or `{{.inputs.k0_12345}}`, 20 to 22 characters.
 */
const CHILD = `
import { createHash } from "node:crypto"
${PEAK_MIB_SOURCE}
const { parseRunbook } = await import("${DOCUMENT}/parse.ts")
const { TOY_REGISTRY } = await import("${DOCUMENT}/../test-utils/toyRegistry.ts")
const { configErrors } = await import("${DOCUMENT}/../test-utils/configErrors.ts")
const [blocks, files, reads] = process.argv.slice(1, 4).map(Number)
const reading = process.argv[4] === "inputs" ? ".inputs.k" : ".outputs.g.k"
const texts = Array.from({ length: files }, (_, file) => {
  const text = Array.from({ length: reads }, (_, read) => "{{" + reading + file + "_" + read + "}}").join("\\n")
  return { path: "files/t" + file + ".txt", text, bytes: Buffer.from(text), mode: 0o644 }
})
const source = Array.from({ length: blocks }, (_, block) => '<Run id="t' + block + '" path="files" />').join("\\n\\n")
const hash = "sha256:" + createHash("sha256").update("files").digest("hex")
const result = parseRunbook(
  source,
  TOY_REGISTRY,
  { file: "demo/runbook.mdx", appVersion: "0.31.0" },
  new Map([["files", { _tag: "Found", hash, texts }]]),
)
const listed = configErrors(result)
console.log(JSON.stringify({
  peakMiB: peakMiB(),
  listed: listed.length,
  last: listed.at(-1)?.message,
}))
`

const parseInChild = (
  blocks: number,
  files: number,
  reads: number,
  kind: "outputs" | "inputs" = "outputs",
) => {
  const ran = Bun.spawnSync(
    [process.execPath, "-e", CHILD, String(blocks), String(files), String(reads), kind],
    {
      cwd: `${DOCUMENT}/../../../..`,
    },
  )
  if (!ran.success) throw new Error(ran.stderr.toString())
  return JSON.parse(ran.stdout.toString()) as {
    peakMiB: number
    listed: number
    last: string
  }
}

/** What a document says of the errors it does not list. */
const more = (count: number) => `And ${count} more errors from here on, not listed one by one.`

describe("what a runbook's Template files hold of the outputs and inputs they read", () => {
  it("holds under 300 MiB at its peak for one file of 49,000 reads of a missing block, and counts each past those listed", () => {
    const read = parseInChild(1, 1, 49_000)
    expect(read.peakMiB).toBeLessThan(300)
    expect(read.listed).toBe(MAX_ERRORS + 1)
    expect(read.last).toBe(more(49_000 - MAX_ERRORS))
  }, 120_000)

  it("holds under 500 MiB at its peak for four blocks that name one folder of 8 files of 40,000 reads each, and counts each read of each block", () => {
    const blocks = 4
    const read = parseInChild(blocks, 8, 40_000)
    expect(read.peakMiB).toBeLessThan(500)
    expect(read.listed).toBe(MAX_ERRORS + 1)
    expect(read.last).toBe(more(blocks * 8 * 40_000 - MAX_ERRORS))
  }, 120_000)

  it("holds under 500 MiB at its peak for four blocks that name one folder of 8 files of 40,000 inputs each, and refuses each block once", () => {
    const blocks = 4
    const read = parseInChild(blocks, 8, 40_000, "inputs")
    expect(read.peakMiB).toBeLessThan(500)
    expect(read.listed).toBe(blocks)
    expect(read.last).toContain("1,000 distinct inputs")
  }, 120_000)

  // Each of 1,000 blocks that read the same 1,000 inputs holds an entry for each of them.
  it("holds under 300 MiB at its peak for 1,000 blocks that name one folder of 1,000 inputs, and refuses each block past the tenth", () => {
    const blocks = 1_000
    const read = parseInChild(blocks, 1, 1_000, "inputs")
    expect(read.peakMiB).toBeLessThan(300)
    expect(read.listed).toBe(MAX_ERRORS + 1)
    expect(read.last).toBe(more(blocks - 10 - MAX_ERRORS))
  }, 120_000)
})
