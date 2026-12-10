/**
 * `runbooks validate` reports exactly the configuration errors and warnings
 * `runbooks test` reports once it opens the runbook, for every fixture: a
 * runbook validate calls valid opens with no error. The Inputs block's
 * `cli.test.ts` holds a case no fixture has, a form file that isn't YAML.
 */
import { describe, expect, it } from "bun:test"
import path from "node:path"
import { Effect, Layer, Schema } from "effect"
import * as blocks from "@runbooks/blocks"
import type { Registry } from "@runbooks/blocks-core/registry"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { TestReport, ValidateReport } from "./contract.ts"
import { runCliForTest } from "./test-utils/runCliForTest.ts"

const REGISTRY: Registry = blocks
const ROOT = path.resolve(import.meta.dir, "../../..")

/** A test case that opens the runbook and runs no block. */
const OPENS_ONLY = "version: 1\ntests:\n  - name: opens\n    steps: []\n"

/**
 * Each runbook's own `runbook_test.yml` read as one that only opens it, so
 * `runbooks test` reports what opening each fixture finds and runs nothing.
 * A runbook with no test file is given one, so each fixture is opened.
 */
const OnlyOpening = Layer.effect(
  FileSystem,
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const isTestFile = (at: string) => path.basename(at) === "runbook_test.yml"
    return FileSystem.of({
      ...fs,
      stat: (at) => (isTestFile(at) ? fs.stat(path.dirname(at)) : fs.stat(at)),
      readFileUpTo: (at, maxBytes) =>
        isTestFile(at)
          ? Effect.succeed({ text: OPENS_ONLY, truncated: false })
          : fs.readFileUpTo(at, maxBytes),
    })
  }),
).pipe(Layer.provide(NodeFileSystemLive))

/** Each runbook's errors and warnings in a report, by its path. */
const problemsByPath = (
  runbooks: ReadonlyArray<{
    readonly path: string
    readonly errors: ReadonlyArray<unknown>
    readonly warnings: ReadonlyArray<unknown>
  }>,
) => new Map(runbooks.map(({ path: at, errors, warnings }) => [at, { errors, warnings }]))

describe("every fixture", () => {
  it("has the configuration errors and warnings under runbooks validate that runbooks test reports when it opens it", async () => {
    const fixtures = ["testdata/...", "blocks/..."]
    const options = { registry: REGISTRY, cwd: ROOT, fileSystem: OnlyOpening }
    const validated = await runCliForTest(["validate", ...fixtures, "--output", "json"], options)
    const tested = await runCliForTest(["test", ...fixtures, "--output", "json"], options)
    const byValidate = problemsByPath(
      Schema.decodeUnknownSync(ValidateReport)(JSON.parse(validated.stdout)).runbooks,
    )
    const byTest = problemsByPath(
      Schema.decodeUnknownSync(TestReport)(JSON.parse(tested.stdout)).runbooks,
    )

    // Every fixture is opened, and each disagreement is named by its path.
    expect([...byTest.keys()].sort()).toEqual([...byValidate.keys()].sort())
    expect(byTest.size).toBeGreaterThan(100)
    const disagree = [...byTest].flatMap(([at, opened]) => {
      const checked = byValidate.get(at)
      return Bun.deepEquals(checked, opened) ? [] : [{ at, validate: checked, test: opened }]
    })
    expect(disagree).toEqual([])
  }, 120_000)
})
