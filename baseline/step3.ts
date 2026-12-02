/**
 * Step 3's Done when, kept for every block since: each block passes its
 * fixtures in the app (e2e/step-3-fixtures.spec.ts), the test CLI and MCP
 * (step3Fixtures.test.ts), each as its `runbook_test.yml` says. Step 3
 * rebuilt Command, AwsAuth, Inputs and Admonition; each block added after
 * is run the same way.
 *
 * Their fixtures are every folder of each block's own testdata, found when
 * this module loads, so a block or a fixture added is run with no list to
 * edit, and the baseline's own fixture of only step 3's blocks. Each folder
 * left out is named in `LEFT_OUT`, with why. A block is a folder under
 * blocks/ that holds a block.ts; blocks/index.test.ts checks those are the
 * registry's blocks, each with its docs.mdx and testdata.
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

/** Every block, by its folder under blocks/: each folder that holds a block.ts. */
const BLOCKS = fs
  .readdirSync(path.join(ROOT, "blocks"), { withFileTypes: true })
  .filter(
    (entry) =>
      entry.isDirectory() && fs.existsSync(path.join(ROOT, "blocks", entry.name, "block.ts")),
  )
  .map((entry) => entry.name)

/** The baseline's fixtures of only these blocks that step 3 runs. */
const DEMOS = ["testdata/feature-demos/admonition"] as const

/** A block's testdata folder that is not a fixture of its own, and why. */
export const LEFT_OUT: Readonly<Record<string, string>> = {
  "blocks/command/testdata/stop":
    "packages/cli/src/main.test.ts's harness for stopping `runbooks test`: its script needs the SLEEPS_PIDS_FILE that test sets, and sleeps until a signal stops it",
}

/**
 * A test case an agent is refused over MCP, by design, by its fixture's
 * folder and its name, with the failure `runbooks mcp` gives: a step of it
 * does what only a person or a block's own view may. step3Fixtures.test.ts
 * runs it over MCP and expects that failure, so the refusal stays pinned;
 * `runbooks test` and the app pass it.
 */
export const AGENT_REFUSED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // Its step stands in for the picker page, which sets the Iframe's
  // outputs; the engine lets only the block's view set them, not an
  // agent (packages/core/src/engine/form.ts).
  "blocks/iframe/testdata/picker": {
    picked:
      'region_picker: Expected success, got fail: set_outputs.region: "region" is set by the block\'s view in the window, not by an agent.; set_outputs.zone: "zone" is set by the block\'s view in the window, not by an agent.',
  },
  // Its step deletes the folder a clone meets and clones in its place:
  // the engine lets only a person delete a folder, not an agent
  // (packages/core/src/engine/session.ts, `deletesFolder`).
  "blocks/git-clone/testdata/existing-folder": {
    "delete-and-clone":
      "again: Expected success, got fail: Only a person deletes a folder: an agent's existing_folder: delete is refused.",
  },
  // Its inputs name the checkout the clone adopts: the engine lets only a
  // person set that path, not an agent (blocks/git-clone/block.ts,
  // `setBy: "person"`).
  "blocks/git-clone/testdata/adopt": {
    "not-a-full-path":
      'inputs adopt.adoptCheckout: "adoptCheckout" is set by the person, in the window, not by an agent.',
    "no-checkout-there":
      'inputs adopt.adoptCheckout: "adoptCheckout" is set by the person, in the window, not by an agent.',
  },
}

/**
 * Why a fixture whose GitAuth blocks sign in is not driven over MCP.
 * `runbooks mcp` signs in as the app does: it checks each token with its
 * host and reads gh's and glab's logins. These fixtures' tokens are fakes,
 * which no host takes, so over MCP they would be sent to their hosts and
 * sign in nothing. `runbooks test` takes a token at face value and runs
 * them; packages/cli/src/mcp.test.ts drives GitAuth over MCP with a proxy
 * that refuses each request.
 */
const SIGNS_IN_WITH_FAKE_GIT_TOKENS =
  "its GitAuth blocks sign in with fake tokens, which runbooks mcp would check with their hosts"

/** A fixture folder `runbooks test` runs but MCP does not, and why. */
export const NOT_OVER_MCP: Readonly<Record<string, string>> = {
  "blocks/git-auth/testdata/detect": SIGNS_IN_WITH_FAKE_GIT_TOKENS,
  "blocks/git-auth/testdata/prefixed": SIGNS_IN_WITH_FAKE_GIT_TOKENS,
  "blocks/git-auth/testdata/provider-from-input": SIGNS_IN_WITH_FAKE_GIT_TOKENS,
  "blocks/git-auth/testdata/values": SIGNS_IN_WITH_FAKE_GIT_TOKENS,
  "blocks/git-pull-request/testdata/gitlab-merge-request": SIGNS_IN_WITH_FAKE_GIT_TOKENS,
}

/** The folders of each block's testdata, in path order. A testdata folder holds only fixtures. */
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
