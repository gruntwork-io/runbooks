/**
 * Test assertion runners.
 */
import * as path from "node:path"
import { Effect, Option, Stream } from "effect"
import type { TestAssertion, AssertionResult } from "./config.ts"
import { FileSystem } from "../../src/services/FileSystem.ts"
import type { ProcessSpawner } from "../../src/services/ProcessSpawner.ts"
import {
  isSensitiveOutput,
  maskOutput,
  revealOutput,
  type OutputValue,
} from "../../src/domain/exec/outputValues.ts"
import { errorMessage } from "../../src/errors/message.ts"
import { ioErrorMessage } from "../runtime.ts"
import { runFailure, runProcess } from "./process.ts"

// ---------------------------------------------------------------------------
// Assertion executor
// ---------------------------------------------------------------------------

export interface AssertionContext {
  /** Absolute path to the output directory (workingDir + outputPath). */
  outputDir: string
  /** Block outputs collected during test execution. Sensitive ones are `Redacted`. */
  blockOutputs: Map<string, Map<string, OutputValue>>
  /** Number of files each block has generated this test case, by block ID. */
  generatedFiles: Map<string, number>
  /** Env for script assertions: the session env with the test's `env` on top. */
  env: Record<string, string>
  /** Timeout in ms for script assertions. */
  timeout: number
}

/** Run a single assertion. An assertion that can't be checked fails. */
export function runAssertion(
  assertion: TestAssertion,
  ctx: AssertionContext,
): Effect.Effect<AssertionResult, never, FileSystem | ProcessSpawner> {
  switch (assertion.type) {
    case "file_exists":
      return assertFileExists(assertion.path!, ctx)
    case "file_not_exists":
      return assertNotExists("file", assertion.path!, ctx)
    case "dir_exists":
      return assertDirExists(assertion.path!, ctx)
    case "dir_not_exists":
      return assertNotExists("dir", assertion.path!, ctx)
    case "file_contains":
      return assertFileContains(assertion.path!, assertion.contains!, ctx)
    case "file_not_contains":
      return assertFileNotContains(assertion.path!, assertion.contains!, ctx)
    case "file_matches":
      return assertFileMatches(assertion.path!, assertion.pattern!, ctx)
    case "file_equals":
      return assertFileEquals(assertion.path!, assertion.value!, ctx)
    case "output_equals":
      return Effect.succeed(
        assertOutputEquals(assertion.block!, assertion.output!, assertion.value ?? "", ctx),
      )
    case "output_matches":
      return Effect.succeed(
        assertOutputMatches(assertion.block!, assertion.output!, assertion.pattern!, ctx),
      )
    case "output_exists":
      return Effect.succeed(assertOutputExists(assertion.block!, assertion.output!, ctx))
    case "files_generated":
      return Effect.succeed(assertFilesGenerated(assertion.block!, assertion.min_count ?? 1, ctx))
    case "script":
      return assertScript(assertion.command!, ctx)
    default:
      return Effect.succeed({
        type: assertion.type,
        passed: false,
        message: `Unknown assertion type: ${String(assertion.type)}`,
      })
  }
}

// ---------------------------------------------------------------------------
// Path resolution
// ---------------------------------------------------------------------------

function resolvePath(relPath: string, ctx: AssertionContext): string {
  if (path.isAbsolute(relPath)) return relPath
  return path.join(ctx.outputDir, relPath)
}

// ---------------------------------------------------------------------------
// File assertions
// ---------------------------------------------------------------------------

/** The path's stat, or None when it can't be read, as for a missing path. */
const statOf = (fullPath: string) =>
  Effect.flatMap(FileSystem, (fs) => Effect.option(fs.stat(fullPath)))

const assertFileExists = Effect.fnUntraced(function* (filePath: string, ctx: AssertionContext) {
  const stat = yield* statOf(resolvePath(filePath, ctx))
  if (Option.isNone(stat)) return fail("file_exists", `File does not exist: ${filePath}`)
  if (stat.value.isDirectory) {
    return fail("file_exists", `Path exists but is a directory: ${filePath}`)
  }
  return pass("file_exists")
})

const assertNotExists = Effect.fnUntraced(function* (
  kind: "file" | "dir",
  targetPath: string,
  ctx: AssertionContext,
) {
  const type = kind === "file" ? "file_not_exists" : "dir_not_exists"
  const noun = kind === "file" ? "File" : "Directory"
  const stat = yield* statOf(resolvePath(targetPath, ctx))
  if (Option.isNone(stat)) return pass(type)
  return fail(type, `${noun} exists but should not: ${targetPath}`)
})

const assertDirExists = Effect.fnUntraced(function* (dirPath: string, ctx: AssertionContext) {
  const stat = yield* statOf(resolvePath(dirPath, ctx))
  if (Option.isNone(stat)) return fail("dir_exists", `Directory does not exist: ${dirPath}`)
  if (!stat.value.isDirectory) {
    return fail("dir_exists", `Path exists but is not a directory: ${dirPath}`)
  }
  return pass("dir_exists")
})

/** `check`'s result for the file's content, or a failed assertion when the file can't be read. */
const assertOnContent = (
  type: AssertionResult["type"],
  filePath: string,
  ctx: AssertionContext,
  check: (content: string) => AssertionResult,
) =>
  Effect.flatMap(FileSystem, (fs) => fs.readFile(resolvePath(filePath, ctx))).pipe(
    Effect.map(check),
    Effect.catch((e) => Effect.succeed(fail(type, `Failed to read file: ${ioErrorMessage(e)}`))),
  )

const assertFileContains = (filePath: string, substring: string, ctx: AssertionContext) =>
  assertOnContent("file_contains", filePath, ctx, (content) =>
    content.includes(substring)
      ? pass("file_contains")
      : fail("file_contains", `File ${filePath} does not contain "${substring}"`),
  )

const assertFileNotContains = (filePath: string, substring: string, ctx: AssertionContext) =>
  assertOnContent("file_not_contains", filePath, ctx, (content) =>
    content.includes(substring)
      ? fail("file_not_contains", `File ${filePath} contains "${substring}" but should not`)
      : pass("file_not_contains"),
  )

const assertFileMatches = (filePath: string, pattern: string, ctx: AssertionContext) =>
  assertOnContent("file_matches", filePath, ctx, (content) => {
    let re: RegExp
    try {
      re = new RegExp(pattern)
    } catch (e: unknown) {
      return fail("file_matches", `Invalid regex pattern: ${errorMessage(e)}`)
    }
    return re.test(content)
      ? pass("file_matches")
      : fail("file_matches", `File ${filePath} does not match pattern "${pattern}"`)
  })

const assertFileEquals = (filePath: string, expected: string, ctx: AssertionContext) =>
  assertOnContent("file_equals", filePath, ctx, (content) =>
    content === expected
      ? pass("file_equals")
      : fail("file_equals", `File ${filePath} content does not equal expected value`),
  )

function pass(type: AssertionResult["type"]): AssertionResult {
  return { type, passed: true }
}

function fail(type: AssertionResult["type"], message: string): AssertionResult {
  return { type, passed: false, message }
}

// ---------------------------------------------------------------------------
// Output assertions
// ---------------------------------------------------------------------------

/**
 * An output's value as a failure message shows it. Failure messages print
 * without --verbose and go into the JUnit file, so a sensitive value shows as
 * <redacted>. An empty one shows as `""`, like a plain empty value.
 */
function formatOutput(value: OutputValue): string {
  const shown = maskOutput(value)
  return isSensitiveOutput(value) && shown !== "" ? shown : `"${shown}"`
}

function assertOutputEquals(
  blockId: string,
  outputName: string,
  expected: string,
  ctx: AssertionContext,
): AssertionResult {
  const outputs = ctx.blockOutputs.get(blockId)
  if (!outputs) {
    return { type: "output_equals", passed: false, message: `Block "${blockId}" has no outputs` }
  }
  const actual = outputs.get(outputName)
  if (actual === undefined) {
    return {
      type: "output_equals",
      passed: false,
      message: `Block "${blockId}" has no output "${outputName}"`,
    }
  }
  if (revealOutput(actual) === expected) {
    return { type: "output_equals", passed: true }
  }
  return {
    type: "output_equals",
    passed: false,
    message: `output ${blockId}.${outputName} = ${formatOutput(actual)}, expected "${expected}"`,
  }
}

function assertOutputMatches(
  blockId: string,
  outputName: string,
  pattern: string,
  ctx: AssertionContext,
): AssertionResult {
  const outputs = ctx.blockOutputs.get(blockId)
  if (!outputs) {
    return { type: "output_matches", passed: false, message: `Block "${blockId}" has no outputs` }
  }
  const actual = outputs.get(outputName)
  if (actual === undefined) {
    return {
      type: "output_matches",
      passed: false,
      message: `Block "${blockId}" has no output "${outputName}"`,
    }
  }
  try {
    const re = new RegExp(pattern)
    if (re.test(revealOutput(actual))) {
      return { type: "output_matches", passed: true }
    }
    return {
      type: "output_matches",
      passed: false,
      message: `output ${blockId}.${outputName} = ${formatOutput(actual)} does not match pattern "${pattern}"`,
    }
  } catch {
    return { type: "output_matches", passed: false, message: `Invalid regex pattern: ${pattern}` }
  }
}

function assertOutputExists(
  blockId: string,
  outputName: string,
  ctx: AssertionContext,
): AssertionResult {
  const outputs = ctx.blockOutputs.get(blockId)
  if (!outputs) {
    return { type: "output_exists", passed: false, message: `Block "${blockId}" has no outputs` }
  }
  if (outputs.has(outputName)) {
    return { type: "output_exists", passed: true }
  }
  return {
    type: "output_exists",
    passed: false,
    message: `Block "${blockId}" has no output "${outputName}"`,
  }
}

// ---------------------------------------------------------------------------
// Files generated assertion
// ---------------------------------------------------------------------------

/**
 * Counts only the files the named block wrote, so files from other blocks (or
 * already in the output dir) can't satisfy it, and files a template wrote into
 * a worktree still count.
 */
function assertFilesGenerated(
  blockId: string,
  minCount: number,
  ctx: AssertionContext,
): AssertionResult {
  const count = ctx.generatedFiles.get(blockId) ?? 0
  if (count >= minCount) {
    return { type: "files_generated", passed: true }
  }
  return {
    type: "files_generated",
    passed: false,
    message: `Block "${blockId}" generated ${count} file(s), expected at least ${minCount}`,
  }
}

/** The number of entries under `dir` that aren't directories, or 0 when it doesn't exist. */
export const countFiles = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem
  if (!(yield* fs.exists(dir))) return 0
  return yield* fs.walk(dir).pipe(
    Stream.filter((entry) => !entry.isDirectory),
    Stream.runCount,
  )
})

// ---------------------------------------------------------------------------
// Script assertion
// ---------------------------------------------------------------------------

/**
 * Run a script command as a bash assertion. The command is the single
 * argument of `bash -c`, so nothing interpolates it into a shell command
 * line. It passes when the command exits 0.
 */
const assertScript = (command: string, ctx: AssertionContext) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const timeoutMs = Math.min(ctx.timeout, 30000)
    // Scripts run from the output dir, the same base every path assertion
    // uses. It only exists once a block has generated files, so create it.
    yield* fs.mkdir(ctx.outputDir, { recursive: true })
    const run = yield* runProcess("/bin/bash", ["-c", command], {
      cwd: ctx.outputDir,
      env: ctx.env,
      timeoutMs,
    })
    const failure = runFailure(run, timeoutMs)
    return failure ? fail("script", `Script assertion failed: ${failure}`) : pass("script")
  }).pipe(
    Effect.catch((e) =>
      Effect.succeed(fail("script", `Script assertion failed: ${ioErrorMessage(e)}`)),
    ),
  )

export function envListToRecord(envList: string[]): Record<string, string> {
  const result: Record<string, string> = {}
  for (const entry of envList) {
    const idx = entry.indexOf("=")
    if (idx >= 0) {
      result[entry.slice(0, idx)] = entry.slice(idx + 1)
    }
  }
  return result
}
