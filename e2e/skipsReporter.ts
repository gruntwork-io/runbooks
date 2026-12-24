import path from "node:path"
import type { FullResult, Reporter, TestCase, TestResult } from "@playwright/test/reporter"
import { type Ran, SKIPPED_ON_LINUX, skipProblems } from "../scripts/ci-skips.ts"

const ROOT = path.join(import.meta.dirname, "..")

/** Fails a run that skips a test `scripts/ci-skips.ts` doesn't name. */
export default class SkipsReporter implements Reporter {
  private readonly ran: Ran[] = []

  printsToStdio(): boolean {
    return false
  }

  onTestEnd(
    test: Pick<TestCase, "location" | "titlePath">,
    { status }: Pick<TestResult, "status">,
  ): void {
    this.ran.push({
      file: path.relative(ROOT, test.location.file).replaceAll(path.sep, "/"),
      titles: test.titlePath().filter((title) => title !== ""),
      skipped: status === "skipped",
    })
  }

  async onEnd(): Promise<Pick<FullResult, "status"> | undefined> {
    const problems = skipProblems(this.ran, process.platform === "linux" ? SKIPPED_ON_LINUX : [])
    for (const problem of problems) console.error(problem)
    return problems.length === 0 ? undefined : { status: "failed" }
  }
}
