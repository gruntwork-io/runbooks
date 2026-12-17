import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { MAX_NESTING } from "@runbooks/core/document/mdx"
import { LIMITS } from "@runbooks/core/protocol"
import { SETTINGS_VERSION } from "@runbooks/core/settings"
import { numberDeclared, numberMatching, textDeclared } from "../../e2e/declared.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")

describe("numbers the specs and tests copy from the core and the blocks", () => {
  it("the e2e fixtures write the settings version the engine reads", () => {
    expect(numberDeclared("e2e/fixtures.ts", "SETTINGS_VERSION")).toBe(SETTINGS_VERSION)
  })

  it("the runbook spec nests a runbook as deep as the parser takes", () => {
    expect(numberDeclared("e2e/runbook.spec.ts", "MAX_NESTING")).toBe(MAX_NESTING)
  })

  it("the trust spec stores as many changes, as long, as the prompt lists, and one more than it shows", () => {
    const trust = "e2e/trust.spec.ts"
    expect(numberDeclared(trust, "STORED_PATH_CHARS")).toBe(LIMITS.maxTrustChangePathChars)
    expect(numberDeclared(trust, "STORED_FILES")).toBeGreaterThan(LIMITS.maxTrustChanges)
    expect(numberDeclared(trust, "LISTED_FILES")).toBe(LIMITS.maxTrustChanges + 1)
  })

  it("the WASM worker test previews as many characters as TemplateInline shows", () => {
    expect(
      numberMatching(
        "packages/platform-node/src/integration/layers/wasmWorker.test.ts",
        /const PREVIEW = \{[^}]*\bmaxChars: ([\d_]+)/,
      ),
    ).toBe(numberDeclared("blocks/template-inline/block.ts", "MAX_PREVIEW_CHARS"))
  })
})

const containersIn = (value: unknown): number =>
  Array.isArray(value)
    ? 1 + value.reduce((sum: number, each) => sum + containersIn(each), 0)
    : typeof value === "object" && value !== null
      ? 1 + Object.values(value).reduce((sum: number, each) => sum + containersIn(each), 0)
      : 0

describe("numbers a test or the code sizes by a limit the code keeps to its own file", () => {
  it("the window's tests wait past the time a status waits to be announced and a pointer rests on an ID badge", () => {
    const frame = "packages/app-renderer/src/frame.test.tsx"
    expect(numberDeclared(frame, "ANNOUNCED_AFTER_MILLIS")).toBeGreaterThan(
      numberDeclared("packages/app-renderer/src/announced.tsx", "ANNOUNCE_AFTER_MILLIS"),
    )
    expect(numberDeclared(frame, "REST_MILLIS")).toBeGreaterThanOrEqual(
      2 * numberDeclared("packages/app-renderer/src/blockIdBadge.tsx", "HOVER_INTENT_MS"),
    )
  })

  it("the session database's test holds its lock for under half the layer's busy timeout", () => {
    expect(
      2 *
        numberDeclared(
          "packages/platform-node/src/layers/NodeSessionDatabase.test.ts",
          "HOLD_MILLIS",
        ),
    ).toBeLessThan(
      numberDeclared(
        "packages/platform-node/src/layers/NodeSessionDatabase.ts",
        "BUSY_TIMEOUT_MILLIS",
      ),
    )
  })

  it("the WASM worker test fails a render past a worker's memory and within the 4 GiB a WASM module may take", () => {
    const past = numberDeclared(
      "packages/platform-node/src/integration/layers/wasmWorker.test.ts",
      "PAST_WORKER_BYTES",
    )
    expect(past).toBeGreaterThan(
      numberDeclared("packages/platform-node/src/layers/NodeWasmRuntime.ts", "WORKER_WASM_BYTES"),
    )
    expect(past).toBeLessThan(4 * 1024 ** 3)
  })

  it("the fuzz test holds a value to the bytes a run gives one environment variable", () => {
    expect(numberDeclared("packages/cli/src/fuzz.test.ts", "VARIABLE_BYTES")).toBe(
      numberDeclared("packages/core/src/engine/envLimits.ts", "variableBytes"),
    )
  })

  it("the shell environment's PATH read waits longer than the capture at start", () => {
    const shell = "packages/app-main/src/system/shellEnvironment.ts"
    expect(numberDeclared(shell, "READ_PATH_TIMEOUT_MS")).toBeGreaterThan(
      numberDeclared(shell, "CAPTURE_TIMEOUT_MS"),
    )
  })

  it("a file's hash and a folder's start with tags neither of which starts the other", () => {
    const files = "packages/core/src/document/files.ts"
    const [file, folder] = [textDeclared(files, "FILE_TAG"), textDeclared(files, "FOLDER_TAG")]
    expect([file.startsWith(folder), folder.startsWith(file), file === ""]).toEqual([
      false,
      false,
      false,
    ])
  })

  it("a plan file as large as a plan read takes holds a third fewer JSON containers than the parser takes, at the fixtures' density", () => {
    const planDir = "packages/core/src/domain/plan/planDir.ts"
    const fileBytes =
      numberMatching(planDir, /^\s*fileBytes: (\d+) \* MiB,$/) * numberDeclared(planDir, "MiB")
    const fixtures = [
      "testdata/test-fixtures/plan-view/summaries.json",
      "testdata/test-fixtures/terragrunt-plans/subscriptions/prod/tfplan.json",
    ]
    const bytesPerContainer = Math.min(
      ...fixtures.map((fixture) => {
        const text = readFileSync(path.join(ROOT, fixture), "utf8")
        return Buffer.byteLength(text) / containersIn(JSON.parse(text))
      }),
    )
    expect((fileBytes / bytesPerContainer) * (4 / 3)).toBeLessThanOrEqual(
      numberDeclared("packages/core/src/domain/plan/jsonLimits.ts", "MAX_JSON_CONTAINERS"),
    )
  })
})
