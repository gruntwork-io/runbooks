import { describe, it, expect, beforeEach, afterEach } from "bun:test"
import * as fs from "node:fs"
import * as path from "node:path"
import * as os from "node:os"
import { runAssertion, type AssertionContext } from "./assertions.ts"
import { run } from "../runtime.ts"
import { sensitiveOutput, type OutputValue } from "../../src/domain/exec/outputValues.ts"

function makeCtx(outputDir: string, overrides: Partial<AssertionContext> = {}): AssertionContext {
  return {
    outputDir,
    blockOutputs: new Map(),
    generatedFiles: new Map(),
    env: {},
    timeout: 5_000,
    ...overrides,
  }
}

let tmp: string
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rb-assertion-"))
})
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// File assertions
// ---------------------------------------------------------------------------

describe("file_exists / file_not_exists", () => {
  it("passes when the file exists", async () => {
    fs.writeFileSync(path.join(tmp, "a.txt"), "x")
    const r = await run(runAssertion({ type: "file_exists", path: "a.txt" }, makeCtx(tmp)))
    expect(r.passed).toBe(true)
  })

  it("fails when the file is missing", async () => {
    const r = await run(runAssertion({ type: "file_exists", path: "missing.txt" }, makeCtx(tmp)))
    expect(r.passed).toBe(false)
    expect(r.message).toContain("does not exist")
  })

  it("fails when the path is a directory", async () => {
    fs.mkdirSync(path.join(tmp, "subdir"))
    const r = await run(runAssertion({ type: "file_exists", path: "subdir" }, makeCtx(tmp)))
    expect(r.passed).toBe(false)
  })

  it("file_not_exists passes for missing path, fails when present", async () => {
    const r1 = await run(runAssertion({ type: "file_not_exists", path: "missing" }, makeCtx(tmp)))
    expect(r1.passed).toBe(true)
    fs.writeFileSync(path.join(tmp, "present.txt"), "x")
    const r2 = await run(
      runAssertion({ type: "file_not_exists", path: "present.txt" }, makeCtx(tmp)),
    )
    expect(r2.passed).toBe(false)
  })
})

describe("dir_exists / dir_not_exists", () => {
  it("dir_exists passes for a directory, fails for a file", async () => {
    fs.mkdirSync(path.join(tmp, "sub"))
    expect(
      (await run(runAssertion({ type: "dir_exists", path: "sub" }, makeCtx(tmp)))).passed,
    ).toBe(true)

    fs.writeFileSync(path.join(tmp, "f"), "")
    expect((await run(runAssertion({ type: "dir_exists", path: "f" }, makeCtx(tmp)))).passed).toBe(
      false,
    )
  })

  it("dir_not_exists passes when absent", async () => {
    expect(
      (await run(runAssertion({ type: "dir_not_exists", path: "no-such-dir" }, makeCtx(tmp))))
        .passed,
    ).toBe(true)
  })
})

describe("file_contains / file_not_contains", () => {
  it("passes when substring is present", async () => {
    fs.writeFileSync(path.join(tmp, "a.txt"), "hello world")
    expect(
      (
        await run(
          runAssertion({ type: "file_contains", path: "a.txt", contains: "hello" }, makeCtx(tmp)),
        )
      ).passed,
    ).toBe(true)
  })

  it("fails with a useful message when substring is missing", async () => {
    fs.writeFileSync(path.join(tmp, "a.txt"), "different")
    const r = await run(
      runAssertion(
        { type: "file_contains", path: "a.txt", contains: "missing-needle" },
        makeCtx(tmp),
      ),
    )
    expect(r.passed).toBe(false)
    expect(r.message).toContain("missing-needle")
  })

  it("file_not_contains passes when substring is absent", async () => {
    fs.writeFileSync(path.join(tmp, "a.txt"), "different")
    expect(
      (
        await run(
          runAssertion(
            { type: "file_not_contains", path: "a.txt", contains: "missing-needle" },
            makeCtx(tmp),
          ),
        )
      ).passed,
    ).toBe(true)
  })
})

describe("file_matches", () => {
  it("passes when regex matches", async () => {
    fs.writeFileSync(path.join(tmp, "a.txt"), "v1.2.3")
    expect(
      (
        await run(
          runAssertion(
            { type: "file_matches", path: "a.txt", pattern: "^v\\d+\\.\\d+\\.\\d+$" },
            makeCtx(tmp),
          ),
        )
      ).passed,
    ).toBe(true)
  })

  it("fails on non-match", async () => {
    fs.writeFileSync(path.join(tmp, "a.txt"), "nope")
    expect(
      (
        await run(
          runAssertion({ type: "file_matches", path: "a.txt", pattern: "^\\d+$" }, makeCtx(tmp)),
        )
      ).passed,
    ).toBe(false)
  })
})

describe("file_equals", () => {
  it("passes on exact match", async () => {
    fs.writeFileSync(path.join(tmp, "a.txt"), "hello\n")
    expect(
      (
        await run(
          runAssertion({ type: "file_equals", path: "a.txt", value: "hello\n" }, makeCtx(tmp)),
        )
      ).passed,
    ).toBe(true)
  })

  it("fails on mismatch with descriptive message", async () => {
    fs.writeFileSync(path.join(tmp, "a.txt"), "actual")
    const r = await run(
      runAssertion({ type: "file_equals", path: "a.txt", value: "expected" }, makeCtx(tmp)),
    )
    expect(r.passed).toBe(false)
    expect(r.message).toContain("does not equal")
  })
})

// ---------------------------------------------------------------------------
// Output assertions
// ---------------------------------------------------------------------------

describe("output_equals / output_matches / output_exists", () => {
  function withOutputs(map: Record<string, Record<string, OutputValue>>) {
    const outputs = new Map<string, Map<string, OutputValue>>()
    for (const [block, kv] of Object.entries(map)) {
      outputs.set(block, new Map(Object.entries(kv)))
    }
    return makeCtx(tmp, { blockOutputs: outputs })
  }

  it("output_equals passes on exact match", async () => {
    const ctx = withOutputs({ b1: { region: "us-east-1" } })
    const r = await run(
      runAssertion(
        { type: "output_equals", block: "b1", output: "region", value: "us-east-1" },
        ctx,
      ),
    )
    expect(r.passed).toBe(true)
  })

  it("output_equals fails with the actual vs expected in message", async () => {
    const ctx = withOutputs({ b1: { region: "us-west-2" } })
    const r = await run(
      runAssertion(
        { type: "output_equals", block: "b1", output: "region", value: "us-east-1" },
        ctx,
      ),
    )
    expect(r.passed).toBe(false)
    expect(r.message).toContain("us-west-2")
    expect(r.message).toContain("us-east-1")
  })

  it("output_equals fails when block has no outputs", async () => {
    const r = await run(
      runAssertion(
        { type: "output_equals", block: "missing", output: "x", value: "y" },
        makeCtx(tmp),
      ),
    )
    expect(r.passed).toBe(false)
  })

  it("output_matches passes when pattern matches", async () => {
    const ctx = withOutputs({ b1: { url: "https://example.com/x" } })
    const r = await run(
      runAssertion(
        { type: "output_matches", block: "b1", output: "url", pattern: "^https://" },
        ctx,
      ),
    )
    expect(r.passed).toBe(true)
  })

  it("compares a sensitive output's real value", async () => {
    const ctx = withOutputs({ b1: { token: sensitiveOutput("hunter2-SECRET") } })

    expect(
      (
        await run(
          runAssertion(
            { type: "output_equals", block: "b1", output: "token", value: "hunter2-SECRET" },
            ctx,
          ),
        )
      ).passed,
    ).toBe(true)
    expect(
      (
        await run(
          runAssertion(
            { type: "output_matches", block: "b1", output: "token", pattern: "^hunter2-" },
            ctx,
          ),
        )
      ).passed,
    ).toBe(true)
    expect(
      (await run(runAssertion({ type: "output_exists", block: "b1", output: "token" }, ctx)))
        .passed,
    ).toBe(true)
  })

  it("prints <redacted> for a sensitive output in a failure message", async () => {
    const ctx = withOutputs({ b1: { token: sensitiveOutput("hunter2-SECRET") } })
    const equals = await run(
      runAssertion({ type: "output_equals", block: "b1", output: "token", value: "x" }, ctx),
    )
    const matches = await run(
      runAssertion({ type: "output_matches", block: "b1", output: "token", pattern: "^x$" }, ctx),
    )

    expect(equals.message).toBe('output b1.token = <redacted>, expected "x"')
    expect(matches.message).toBe('output b1.token = <redacted> does not match pattern "^x$"')
  })

  it('prints an empty sensitive output as "" in a failure message', async () => {
    const ctx = withOutputs({ b1: { token: sensitiveOutput("") } })
    const equals = await run(
      runAssertion({ type: "output_equals", block: "b1", output: "token", value: "x" }, ctx),
    )

    expect(equals.message).toBe('output b1.token = "", expected "x"')
  })

  it("output_exists passes when output exists, fails otherwise", async () => {
    const ctx = withOutputs({ b1: { present: "yes" } })
    expect(
      (await run(runAssertion({ type: "output_exists", block: "b1", output: "present" }, ctx)))
        .passed,
    ).toBe(true)
    expect(
      (await run(runAssertion({ type: "output_exists", block: "b1", output: "absent" }, ctx)))
        .passed,
    ).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// files_generated
// ---------------------------------------------------------------------------

describe("files_generated", () => {
  const withGenerated = (counts: Record<string, number>) =>
    makeCtx(tmp, { generatedFiles: new Map(Object.entries(counts)) })

  it("fails without min_count when the block generated nothing, even if the output dir has files", async () => {
    fs.writeFileSync(path.join(tmp, "already-here"), "")
    const r = await run(runAssertion({ type: "files_generated", block: "x" }, makeCtx(tmp)))
    expect(r.passed).toBe(false)
    expect(r.message).toBe('Block "x" generated 0 file(s), expected at least 1')
  })

  it("passes without min_count once the block generated a file", async () => {
    const r = await run(
      runAssertion({ type: "files_generated", block: "x" }, withGenerated({ x: 1 })),
    )
    expect(r.passed).toBe(true)
  })

  it("compares the block's count against min_count", async () => {
    const ctx = withGenerated({ x: 3 })
    expect(
      (await run(runAssertion({ type: "files_generated", block: "x", min_count: 3 }, ctx))).passed,
    ).toBe(true)
    const r = await run(runAssertion({ type: "files_generated", block: "x", min_count: 5 }, ctx))
    expect(r.passed).toBe(false)
    expect(r.message).toContain("generated 3 file(s), expected at least 5")
  })

  it("doesn't count files another block generated", async () => {
    const r = await run(
      runAssertion({ type: "files_generated", block: "x" }, withGenerated({ y: 4 })),
    )
    expect(r.passed).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// script
// ---------------------------------------------------------------------------

describe("script", () => {
  it("passes when the bash command exits 0", async () => {
    const r = await run(runAssertion({ type: "script", command: "true" }, makeCtx(tmp)))
    expect(r.passed).toBe(true)
  })

  it("fails when the bash command exits non-zero", async () => {
    const r = await run(runAssertion({ type: "script", command: "exit 7" }, makeCtx(tmp)))
    expect(r.passed).toBe(false)
    expect(r.message).toContain("Script assertion failed")
  })
  it("runs in the output dir even before any block has generated files", async () => {
    const outputDir = path.join(tmp, "generated")
    const marker = path.join(tmp, "cwd.txt")
    const r = await run(
      runAssertion({ type: "script", command: `pwd -P > "${marker}"` }, makeCtx(outputDir)),
    )
    expect(r.passed).toBe(true)
    expect(fs.readFileSync(marker, "utf-8").trim()).toBe(fs.realpathSync(outputDir))
  })
})
