/**
 * Step 3's Done when: Command, AwsAuth, Inputs and Admonition pass their
 * fixtures in the app (e2e/step-3-fixtures.spec.ts), the test CLI and MCP
 * (step3Fixtures.test.ts), each as its `runbook_test.yml` says.
 *
 * Their fixtures are every folder of the four blocks' own testdata, found
 * when this module loads, so a fixture added there is run with no list to
 * edit, and the baseline's own fixture of only these blocks. Each folder
 * left out is named in `LEFT_OUT`, with why.
 *
 * Not here either: `pseudo-tty`, the baseline's other fixture of only
 * these blocks, clones github.com and runs npm, writes to fixed paths in
 * /tmp that two clients running at once would share, and tests `usePty`
 * and `args`, which Command does not have; `demo1` and
 * `markdown-only-full` have no block.
 */
import fs from "node:fs"
import path from "node:path"

const ROOT = path.join(import.meta.dirname, "..")

/** The blocks step 3 rebuilds, by their folders under blocks/. */
const BLOCKS = ["admonition", "aws-auth", "command", "inputs"] as const

/** The baseline's fixtures of only these blocks that step 3 runs. */
const DEMOS = ["testdata/feature-demos/admonition"] as const

/** A block's testdata folder that is not a fixture of its own, and why. */
export const LEFT_OUT: Readonly<Record<string, string>> = {
  "blocks/command/testdata/stop":
    "packages/cli/src/main.test.ts's harness for stopping `runbooks test`: its script needs the SLEEPS_PIDS_FILE that test sets, and sleeps until a signal stops it",
}

/** The folders of the four blocks' testdata, in path order. A testdata folder holds only fixtures. */
export const BLOCK_TESTDATA: ReadonlyArray<string> = BLOCKS.flatMap((block) =>
  fs
    .readdirSync(path.join(ROOT, "blocks", block, "testdata"))
    .map((name) => `blocks/${block}/testdata/${name}`),
).sort()

/** Each fixture step 3 runs, as the path of its runbook_test.yml. */
export const STEP_3_FIXTURES: ReadonlyArray<string> = [
  ...DEMOS,
  ...BLOCK_TESTDATA.filter((folder) => !Object.hasOwn(LEFT_OUT, folder)),
].map((folder) => `${folder}/runbook_test.yml`)
