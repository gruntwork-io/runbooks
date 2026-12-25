import type { Reporter, Suite, TestCase } from "@playwright/test/reporter"

/** Deals the tests of `--shard` out to the parts in turn, in list order, there and back. */
export default class PartReporter implements Reporter {
  printsToStdio(): boolean {
    return false
  }

  async preprocess({
    config,
    suite,
    testRun,
  }: Parameters<NonNullable<Reporter["preprocess"]>>[0]): Promise<void> {
    if (config.shard === null) return
    const { current, total } = config.shard
    const parts = new Map<TestCase | Suite, number>()
    for (const test of suite.allTests()) {
      let whole: TestCase | Suite = test
      for (let around: Suite | undefined = test.parent; around; around = around.parent)
        if (testRun.mode(around) === "serial") whole = around
      const turn = parts.size % (2 * total)
      const part = parts.get(whole) ?? (turn < total ? turn + 1 : 2 * total - turn)
      parts.set(whole, part)
      if (part !== current) testRun.exclude(test)
    }
    testRun.skipSharding()
  }
}
