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
 * left out is named in `LEFT_OUT`, with why. What MCP and the app leave
 * out is here too (`AGENT_REFUSED`, `NOT_DRIVEN`), so
 * step3Fixtures.test.ts checks each list names every fixture it must. A block is a folder under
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
  "blocks/template/testdata/modes":
    "blocks/template/cli.test.ts's copy of it: its check wants the template's key and read-only file at modes 0600 and 0444, which git doesn't hold, so only a copy that test chmods passes",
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
  // the engine lets only a person give that answer, not an agent
  // (GitClone's `personOnly` choice; packages/core/src/engine/session.ts,
  // `personOnlyChoice`).
  "blocks/git-clone/testdata/existing-folder": {
    "delete-and-clone":
      "again: Expected success, got fail: Only a person gives answer: delete: an agent's is refused.",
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

/** How the window sees the fixtures of a block e2e/step-3-fixtures.spec.ts does not drive. */
export interface NotDriven {
  /** The spec, in e2e/, that opens the fixtures `opens` in the window. */
  readonly spec: string
  /** The block's fixtures `spec` opens, by their folders under its testdata. */
  readonly opens: ReadonlyArray<string>
  /** How `spec` drives them. */
  readonly how: string
  /** The block's fixtures another spec in e2e/ opens, each with that spec. */
  readonly openedBy?: Readonly<Record<string, string>>
  /** The block's other fixtures, each with why nothing opens it in the window. */
  readonly unopened?: Readonly<Record<string, string>>
}

const NOT_OPENED_YET = "No spec opens it in the window yet."

/**
 * Blocks e2e/step-3-fixtures.spec.ts does not drive, by their folders
 * under blocks/. The spec leaves their fixtures out; the test CLI and MCP
 * run them. A block not here is driven there by its class, so a new block
 * is driven there or named here; one of a class the spec does not drive
 * (its KINDS) fails its test. A fixture of a block here that is not in its
 * `opens` or `unopened`, or a name in `opens` its spec does not hold as a
 * string, fails step3Fixtures.test.ts and the spec.
 */
export const NOT_DRIVEN: Readonly<Record<string, NotDriven>> = {
  chapter: {
    spec: "chapter.spec.ts",
    opens: ["chapters", "misconfigured", "sign-in"],
    how: "chapter by chapter",
  },
  check: { spec: "check.spec.ts", opens: ["end-to-end", "waits"], how: "with the Check button" },
  "dir-picker": {
    spec: "dir-picker.spec.ts",
    opens: ["misconfigured", "root-dir"],
    how: "picking through the folder dropdowns",
    unopened: {
      links:
        "Its symbolic links are made by packages/cli/src/mcp.test.ts, which reads its folders through `runbooks mcp`: a repository can't hold a loop of links or a folder of mode 000.",
    },
  },
  finish: {
    spec: "finish.spec.ts",
    opens: ["end-to-end", "waits"],
    how: "with the Finish button, and the session it finishes",
  },
  "git-auth": {
    spec: "git-auth.spec.ts",
    opens: ["detect", "misconfigured", "other-instance", "values"],
    how: "in the app's dev mode, where a person signs the blocks in, and other-instance outside it, at GitHub's stand-in",
    unopened: {
      methods: NOT_OPENED_YET,
      prefixed: NOT_OPENED_YET,
      "provider-from-input": NOT_OPENED_YET,
    },
  },
  "git-clone": {
    spec: "git-clone.spec.ts",
    opens: ["adopt", "end-to-end", "existing-folder", "untrusted-folders"],
    how: "with a real git, and the trust prompt's words for a clone",
    openedBy: { browsers: "git-clone-browsers.spec.ts" },
    unopened: {
      "credential-helper":
        "It checks what git sends a host the run's token is not for, which the window does not show: blocks/git-clone/cli.test.ts runs it with a home whose git config names a credential helper that answers with GITHUB_TOKEN, and a host on 127.0.0.1 that answers 401 and keeps each Authorization header. What it checks, that git gets no token variable, is the block's run (blocks/git-clone/run.ts), which the app runs too.",
    },
  },
  "git-pull-request": {
    spec: "git-pull-request.spec.ts",
    opens: ["end-to-end"],
    how: "with a real git and a stand-in for GitHub's API",
    unopened: {
      "gitlab-merge-request":
        "Its GitLabAuth signs in with a fake GITLAB_TOKEN, which the app would check with gitlab.com, and git-pull-request.spec.ts stands in for GitHub's API only: blocks/git-pull-request/cli.test.ts runs it through `runbooks test`, and baseline/step3Fixtures.test.ts over MCP with the fake providers on, each taking the token at face value.",
    },
  },
  iframe: {
    spec: "iframe.spec.ts",
    opens: ["misconfigured", "pages", "picker"],
    how: "where a frame's page sets its outputs, as no step here can",
  },
  prerequisites: {
    spec: "prerequisites.spec.ts",
    opens: ["end-to-end"],
    how: "with the Check the tools button",
  },
  template: {
    spec: "template.spec.ts",
    opens: ["generate"],
    how: "its form filled in and Generate clicked",
    unopened: {
      bits: "It checks the bytes and the executable bit of what Generate wrote, which the window doesn't show: its check script compares them, run through `runbooks test` by blocks/template/cli.test.ts, and over MCP by baseline/step3Fixtures.test.ts. Generate's click is template.spec.ts's.",
      "linked-defaults":
        "The window draws no field's `resolvedValue` or `unresolved` yet (Follow-ups owed, rows 3o and 3p), and a dropdown whose options wait as a text box: blocks/template/cli.test.ts runs it through `runbooks test`, and baseline/step3Fixtures.test.ts over MCP.",
    },
  },
  "template-inline": {
    spec: "template-inline.spec.ts",
    opens: ["preview"],
    how: "each file rendered once trusted and written only on Generate",
    unopened: { misconfigured: NOT_OPENED_YET, values: NOT_OPENED_YET },
  },
}

/** The block folder a fixture is in (blocks/<folder>/testdata/...), if any. */
export const blockFolderOf = (fixture: string): string | undefined =>
  /^blocks\/([^/]+)\//u.exec(fixture)?.[1]

/**
 * What is wrong with `notDriven` (NOT_DRIVEN), read against `fixtures`
 * and the specs it names, one line each, or none: a block with no fixture step 3 runs; a
 * fixture its entry names in none of `opens`, `openedBy` and `unopened`,
 * or in two; a name that is no such fixture; a name in `opens` its spec,
 * or in `openedBy` the spec given, does not hold as a string; an unopened
 * fixture with no why. The spec and
 * step3Fixtures.test.ts both check this one list of rules.
 */
export function notDrivenProblems(
  notDriven: Readonly<Record<string, NotDriven>> = NOT_DRIVEN,
  fixtures: ReadonlyArray<string> = STEP_3_FIXTURES,
): ReadonlyArray<string> {
  return Object.entries(notDriven).flatMap(
    ([folder, { spec, opens, openedBy = {}, unopened = {} }]) => {
      const at = (name: string) => `blocks/${folder}/testdata/${name}`
      const have = fixtures
        .filter((fixture) => blockFolderOf(fixture) === folder)
        .map((fixture) => path.basename(path.dirname(fixture)))
      const elsewhere = Object.keys(openedBy)
      const named = [...opens, ...elsewhere, ...Object.keys(unopened)]
      const specText = (file: string) => fs.readFileSync(path.join(ROOT, "e2e", file), "utf8")
      const text = specText(spec)
      return [
        ...(have.length === 0 ? [`blocks/${folder} has no fixture step 3 runs`] : []),
        ...have
          .filter((name) => !named.includes(name))
          .map((name) => `${at(name)} is in none of opens, openedBy and unopened`),
        ...opens
          .filter((name) => Object.hasOwn(unopened, name))
          .map((name) => `${at(name)} is in both opens and unopened`),
        ...elsewhere
          .filter((name) => opens.includes(name) || Object.hasOwn(unopened, name))
          .map((name) => `${at(name)} is in openedBy and in opens or unopened`),
        ...[...new Set(named)]
          .filter((name) => !have.includes(name))
          .map((name) => `${at(name)} is named, and is no fixture step 3 runs`),
        ...opens
          .filter((name) => !text.includes(JSON.stringify(name)))
          .map((name) => `e2e/${spec} does not open ${at(name)}`),
        ...Object.entries(openedBy)
          .filter(([name, other]) => !specText(other).includes(JSON.stringify(name)))
          .map(([name, other]) => `e2e/${other} does not open ${at(name)}`),
        ...Object.entries(unopened)
          .filter(([, why]) => why.trim() === "")
          .map(([name]) => `${at(name)} is unopened with no why`),
      ]
    },
  )
}
