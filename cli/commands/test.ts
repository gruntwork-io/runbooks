/**
 * Test command: discovers runbooks, runs tests, reports results.
 */
import * as path from "node:path"
import type { Command } from "commander"
import { Effect, Option } from "effect"
import {
  loadConfig,
  getTimeout,
  getOutputPath,
  isParallelizable,
  shouldUseTempWorkingDir,
  type RunbookTestSuite,
  type TestResult,
} from "../test/config.ts"
import { TestExecutor } from "../test/executor.ts"
import { TextReporter, JUnitReporter, reportToFile, type Reporter } from "../test/reporter.ts"
import { errorMessage } from "../../src/errors/message.ts"
import { FileSystem } from "../../src/services/FileSystem.ts"
import { run } from "../runtime.ts"

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

interface TestOptions {
  verbose: boolean
  test?: string
  output: string
  outputFile?: string
  /** Accepted so existing invocations keep working, but unused: see runTestSuites. */
  maxParallel?: string
}

// ---------------------------------------------------------------------------
// Register command
// ---------------------------------------------------------------------------

export function registerTestCommand(program: Command): void {
  program
    .command("test")
    .description("Run automated tests for runbooks")
    .argument("<paths...>", "Runbook paths or directories (use /... for recursive)")
    .option("-v, --verbose", "Enable verbose output", false)
    .option("--test <name>", "Run only the specified test case")
    .option("--output <format>", "Output format (text or junit)", "text")
    .option("--output-file <path>", "Write output to file")
    .option("--max-parallel <n>", "Currently ignored: runbooks are tested one at a time")
    .action(async (paths: string[], opts: TestOptions) => {
      await runTestCommand(paths, opts)
    })
}

// ---------------------------------------------------------------------------
// Main test flow
// ---------------------------------------------------------------------------

async function runTestCommand(paths: string[], opts: TestOptions): Promise<void> {
  const runbooks = await discoverRunbooks(paths)
  if (runbooks.length === 0) {
    console.error(`No runbooks found matching ${paths.join(", ")}`)
    process.exit(1)
  }

  const suites = await runTestSuites(runbooks, opts)

  await reportResults(suites, opts)

  // Exit with failure code if any tests failed
  const totalFailed = suites.reduce((n, s) => n + s.failed, 0)
  if (totalFailed > 0) process.exit(1)

  // A --test filter that matches nothing reports 0 passed, 0 failed; don't
  // let a typo'd name pass as green. Checked across all suites, since with
  // /... the name usually exists in only one runbook.
  if (opts.test && !suites.some((s) => s.results.some((r) => r.testCase === opts.test))) {
    console.error(`No test case named "${opts.test}" found in ${runbooks.length} runbook(s)`)
    process.exit(1)
  }
}

// ---------------------------------------------------------------------------
// Runbook discovery
// ---------------------------------------------------------------------------

async function discoverRunbooks(paths: string[]): Promise<string[]> {
  const runbooks: string[] = []
  const seen = new Set<string>()
  const exists = (p: string) => run(Effect.flatMap(FileSystem, (fs) => fs.exists(p)))

  for (const pattern of paths) {
    // Handle recursive glob: path/...
    if (pattern.endsWith("/...")) {
      let basePath = pattern.slice(0, -4)
      if (!basePath || basePath === ".") basePath = "."

      for (const filePath of await run(findRunbookFiles(basePath))) {
        const testConfig = path.join(path.dirname(filePath), "runbook_test.yml")
        if (await exists(testConfig)) {
          const abs = path.resolve(filePath)
          if (!seen.has(abs)) {
            seen.add(abs)
            runbooks.push(abs)
          }
        }
      }
      continue
    }

    // Handle direct path
    const stat = await run(Effect.flatMap(FileSystem, (fs) => Effect.option(fs.stat(pattern))))
    if (Option.isNone(stat)) {
      console.error(`Path not found: ${pattern}`)
      process.exit(1)
    }
    const runbookPath = stat.value.isDirectory ? path.join(pattern, "runbook.mdx") : pattern

    if (!(await exists(runbookPath))) {
      console.error(`Runbook not found: ${runbookPath}`)
      process.exit(1)
    }

    const dir = path.dirname(runbookPath)
    const testConfig = path.join(dir, "runbook_test.yml")
    if (!(await exists(testConfig))) {
      console.warn(`Warning: no runbook_test.yml found for ${runbookPath}, skipping`)
      continue
    }

    const abs = path.resolve(runbookPath)
    if (!seen.has(abs)) {
      seen.add(abs)
      runbooks.push(abs)
    }
  }

  return runbooks
}

/** Every runbook.mdx under `dir`. A directory that can't be read is skipped. */
function findRunbookFiles(dir: string): Effect.Effect<string[], never, FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem
    const entries = yield* fs.readdirWithTypes(dir).pipe(Effect.orElseSucceed(() => []))
    const found: string[] = []
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory) found.push(...(yield* findRunbookFiles(full)))
      else if (entry.name === "runbook.mdx") found.push(full)
    }
    return found
  })
}

// ---------------------------------------------------------------------------
// Test suite orchestration
// ---------------------------------------------------------------------------

async function runTestSuites(runbooks: string[], opts: TestOptions): Promise<RunbookTestSuite[]> {
  // Group by parallelizable status
  const parallel: string[] = []
  const sequential: string[] = []

  for (const runbook of runbooks) {
    try {
      const config = await loadTestConfig(runbook)
      if (isParallelizable(config.settings)) {
        parallel.push(runbook)
      } else {
        sequential.push(runbook)
      }
    } catch {
      // runTestSuite reloads the config and records the load error as a
      // failed "config" result, so a broken runbook_test.yml fails the run.
      sequential.push(runbook)
    }
  }

  const suites: RunbookTestSuite[] = []

  // Parallelizable runbooks currently run sequentially as well — true
  // parallelism would require a worker pool (worker_threads / child_process).
  // Until then both groups share one loop, parallelizable first to preserve
  // report ordering.
  // TODO: Add parallel execution with worker pool for the `parallel` group,
  // sized by --max-parallel.
  for (const runbook of [...parallel, ...sequential]) {
    suites.push(await runTestSuite(runbook, opts))
  }

  return suites
}

async function runTestSuite(runbookPath: string, opts: TestOptions): Promise<RunbookTestSuite> {
  const start = Date.now()
  const suite: RunbookTestSuite = {
    runbookPath,
    duration: 0,
    results: [],
    passed: 0,
    failed: 0,
    skipped: 0,
    warnings: [],
  }

  let config
  try {
    config = await loadTestConfig(runbookPath)
  } catch (e: unknown) {
    suite.results.push({
      testCase: "config",
      status: "failed",
      error: `Failed to load config: ${errorMessage(e)}`,
      duration: 0,
      stepResults: [],
      assertions: [],
    })
    suite.failed = 1
    suite.duration = Date.now() - start
    return suite
  }

  // Resolve the configured working directory, or the cwd. With
  // use_temp_working_dir (the default), each test case runs in its own fresh
  // temp dir instead, made and removed around it below, so no test case sees
  // files or clones an earlier one left behind.
  const useTempWorkDir = shouldUseTempWorkingDir(config.settings)
  let workDir = process.cwd()

  try {
    if (!useTempWorkDir && config.settings.working_dir) {
      if (config.settings.working_dir === ".") {
        workDir = path.dirname(runbookPath)
      } else if (path.isAbsolute(config.settings.working_dir)) {
        workDir = config.settings.working_dir
      } else {
        workDir = path.join(path.dirname(runbookPath), config.settings.working_dir)
      }
    }
  } catch (e: unknown) {
    suite.results.push({
      testCase: "setup",
      status: "failed",
      error: `${errorMessage(e)}`,
      duration: 0,
      stepResults: [],
      assertions: [],
    })
    suite.failed = 1
    suite.duration = Date.now() - start
    return suite
  }

  const outputPath = getOutputPath(config.settings)
  const timeout = getTimeout(config.settings)

  // Create executor
  const runner = new TestExecutor(runbookPath, workDir, outputPath, {
    timeout,
    verbose: opts.verbose,
  })

  try {
    await runner.init()
  } catch (e: unknown) {
    suite.results.push({
      testCase: "setup",
      status: "failed",
      error: `Failed to create test runner: ${errorMessage(e)}`,
      duration: 0,
      stepResults: [],
      assertions: [],
    })
    suite.failed = 1
    suite.duration = Date.now() - start
    return suite
  }

  suite.warnings = runner.scriptTemplateWarnings()
  runner.printRunbookHeader()

  // Run each test case
  for (const tc of config.tests) {
    if (opts.test && tc.name !== opts.test) continue

    runner.printTestHeader(tc.name)
    let tempWorkDir: string | null = null
    let result: TestResult
    try {
      if (useTempWorkDir) {
        tempWorkDir = await run(Effect.flatMap(FileSystem, (fs) => fs.mkdtemp("runbook-workdir-")))
      }
      result = await runner.runTest(tc, tempWorkDir ?? workDir)
    } catch (e: unknown) {
      // An unexpected throw fails this test case only; the remaining test
      // cases and runbooks still run and are reported.
      result = {
        testCase: tc.name,
        status: "failed",
        error: `${errorMessage(e)}`,
        duration: 0,
        stepResults: [],
        assertions: [],
      }
    } finally {
      if (tempWorkDir) {
        const dir = tempWorkDir
        await run(
          Effect.flatMap(FileSystem, (fs) => fs.rm(dir, { recursive: true, force: true })).pipe(
            Effect.ignore,
          ),
        )
      }
    }
    suite.results.push(result)

    switch (result.status) {
      case "passed":
        suite.passed++
        break
      case "failed":
        suite.failed++
        break
      case "skipped":
        suite.skipped++
        break
    }
  }

  suite.duration = Date.now() - start
  return suite
}

function loadTestConfig(runbookPath: string) {
  const dir = path.dirname(runbookPath)
  const configPath = path.join(dir, "runbook_test.yml")
  return run(loadConfig(configPath))
}

// ---------------------------------------------------------------------------
// Result reporting
// ---------------------------------------------------------------------------

async function reportResults(suites: RunbookTestSuite[], opts: TestOptions): Promise<void> {
  let reporter: Reporter

  switch (opts.output) {
    case "junit":
      reporter = new JUnitReporter()
      break
    default:
      reporter = new TextReporter(opts.verbose)
      break
  }

  if (opts.outputFile) {
    try {
      await run(reportToFile(reporter, suites, opts.outputFile))
    } catch (e: unknown) {
      console.error(`Error writing to output file: ${errorMessage(e)}`)
      process.stdout.write(reporter.render(suites))
    }
    return
  }

  process.stdout.write(reporter.render(suites))
}
