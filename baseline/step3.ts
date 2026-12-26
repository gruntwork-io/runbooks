import fs from "node:fs"
import path from "node:path"

const ROOT = path.join(import.meta.dirname, "..")

const BLOCKS = fs
  .readdirSync(path.join(ROOT, "blocks"), { withFileTypes: true })
  .filter(
    (entry) =>
      entry.isDirectory() && fs.existsSync(path.join(ROOT, "blocks", entry.name, "block.ts")),
  )
  .map((entry) => entry.name)

/** Opened by no spec: baseline/step3Fixtures.test.ts runs it through `runbooks test` and over MCP, and e2e/admonition.spec.ts opens the block's own fixtures. */
const DEMOS = ["testdata/feature-demos/admonition"] as const

export const LEFT_OUT: Readonly<Record<string, string>> = {
  "blocks/template/testdata/modes":
    "blocks/template/cli.test.ts's copy of it: its check wants the template's key and read-only file at modes 0600 and 0444, which git doesn't hold, so only a copy that test chmods passes",
  "blocks/command/testdata/stop":
    "packages/cli/src/main.test.ts's harness for stopping `runbooks test`: its script needs the SLEEPS_PIDS_FILE that test sets, and sleeps until a signal stops it",
}

export const AGENT_REFUSED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "blocks/iframe/testdata/picker": {
    picked:
      'region_picker: Expected success, got fail: set_outputs.region: "region" is set by the block\'s view in the window, not by an agent.; set_outputs.zone: "zone" is set by the block\'s view in the window, not by an agent.',
  },
  "blocks/git-clone/testdata/existing-folder": {
    "delete-and-clone":
      "again: Expected success, got fail: Only a person gives answer: delete: an agent's is refused.",
  },
  "blocks/git-clone/testdata/adopt": {
    "not-a-full-path":
      'inputs adopt.adoptCheckout: "adoptCheckout" is set by the person, in the window, not by an agent.',
    "no-checkout-there":
      'inputs adopt.adoptCheckout: "adoptCheckout" is set by the person, in the window, not by an agent.',
  },
}

export const BLOCK_TESTDATA: ReadonlyArray<string> = BLOCKS.flatMap((block) =>
  fs
    .readdirSync(path.join(ROOT, "blocks", block, "testdata"))
    .map((name) => `blocks/${block}/testdata/${name}`),
).sort()

export const STEP_3_FIXTURES: ReadonlyArray<string> = [
  ...DEMOS,
  ...BLOCK_TESTDATA.filter((folder) => !Object.hasOwn(LEFT_OUT, folder)),
].map((folder) => `${folder}/runbook_test.yml`)

export interface NotDriven {
  readonly spec: string
  readonly opens: ReadonlyArray<string>
  readonly how: string
  readonly openedBy?: Readonly<Record<string, string>>
  /** Still played by e2e/step-3-fixtures.spec.ts, each with why, even if another spec opens it too. */
  readonly played?: Readonly<Record<string, string>>
  readonly unopened?: Readonly<Record<string, string>>
}

const NOT_OPENED_YET = "No spec opens it in the window yet."

const heldBy = (holds: string): string =>
  `No spec of its own opens it in the window: baseline/step3Fixtures.test.ts runs its cases through \`runbooks test\` and over MCP, and ${holds}.`

const ERRORS = heldBy(
  "packages/app-renderer/src/frame.test.tsx and markdown.test.tsx hold how the window lists a block's errors",
)
const RUNS = heldBy(
  "packages/app-renderer/src/frame.test.tsx holds how the window shows a run, how it ended and its outputs",
)
const FORMS = heldBy(
  "packages/app-renderer/src/formView.test.tsx and formBlock.test.tsx hold how the window draws a form and sends its values",
)
const SIGN_INS = heldBy(
  "packages/app-renderer/src/authView.test.tsx holds how the window draws a sign-in",
)
const HIDDEN = "No unit test reads the stylesheet's rule that takes a hidden block off the page."

export const NOT_DRIVEN: Readonly<Record<string, NotDriven>> = {
  admonition: {
    spec: "admonition.spec.ts",
    opens: ["misconfigured", "permanent-hide", "types"],
    how: "each type drawn, and one hidden for good",
    unopened: {
      values: heldBy(
        "blocks/admonition/block.test.ts holds the values filled into its text, and packages/app-renderer/src/frame.test.tsx how the window draws filled text",
      ),
    },
  },
  "aws-auth": {
    spec: "aws-auth.spec.ts",
    opens: ["sign-in"],
    how: "signed in by a person",
    unopened: {
      detect: SIGN_INS,
      identity: SIGN_INS,
      mcp: SIGN_INS,
      methods: SIGN_INS,
      misconfigured: ERRORS,
      values: SIGN_INS,
    },
  },
  "azure-auth": {
    spec: "azure-auth.spec.ts",
    opens: ["detect", "sign-in", "tenants"],
    how: "signed in by a person, and by a service principal",
    played: {
      "service-principal-tenants":
        "No unit test looks for `Signed in.` on a service principal's block with a tenant it can't reach.",
    },
    unopened: {
      cloud: SIGN_INS,
      "earlier-run": heldBy(
        "packages/app-renderer/src/frame.test.tsx and formView.test.tsx hold where the window says an output is from an earlier run",
      ),
      methods: SIGN_INS,
      misconfigured: ERRORS,
      values: SIGN_INS,
    },
  },
  chapter: {
    spec: "chapter.spec.ts",
    opens: ["chapters", "misconfigured"],
    how: "chapter by chapter",
    unopened: { "sign-in": SIGN_INS },
  },
  check: {
    spec: "check.spec.ts",
    opens: ["end-to-end"],
    how: "with the Check button",
    unopened: { "runbook-source-files": RUNS, waits: RUNS },
  },
  command: {
    spec: "command.spec.ts",
    opens: ["terragrunt-plan"],
    how: "with the Run button",
    openedBy: { "end-to-end": "launch.spec.ts" },
    unopened: {
      close: RUNS,
      "git-dir": RUNS,
      messages: RUNS,
      "runbook-source-files": RUNS,
      trap: RUNS,
    },
  },
  "dir-picker": {
    spec: "dir-picker.spec.ts",
    opens: ["root-dir"],
    how: "picking through the folder dropdowns",
    unopened: {
      links:
        "Its symbolic links are made by packages/cli/src/mcp.test.ts, which reads its folders through `runbooks mcp`: a repository can't hold a loop of links or a folder of mode 000.",
      misconfigured: ERRORS,
    },
  },
  finish: {
    spec: "finish.spec.ts",
    opens: ["end-to-end"],
    how: "with the Finish button, and the session it finishes",
    unopened: { "runbook-source-files": RUNS, waits: RUNS },
  },
  "google-auth": {
    spec: "google-auth.spec.ts",
    opens: ["configuration", "sign-in"],
    how: "signed in by a person",
    played: {
      methods:
        "No unit test sees that a frame's id comes from the block's id, not from the id as written with dashes.",
    },
    unopened: {
      detect: SIGN_INS,
      misconfigured: ERRORS,
      values: SIGN_INS,
    },
  },
  "git-auth": {
    spec: "git-auth.spec.ts",
    opens: ["detect", "misconfigured", "other-instance"],
    how: "in the app's dev mode, where a person signs the blocks in, and other-instance outside it, at GitHub's stand-in",
    unopened: {
      methods: NOT_OPENED_YET,
      prefixed: NOT_OPENED_YET,
      "provider-from-input": NOT_OPENED_YET,
      values: SIGN_INS,
    },
  },
  "git-clone": {
    spec: "git-clone.spec.ts",
    opens: ["end-to-end", "existing-folder", "untrusted-folders"],
    how: "with a real git, and the trust prompt's words for a clone",
    openedBy: {
      browsers: "git-clone-browsers.spec.ts",
      "empty-repository": "git-clone-empty-repository.spec.ts",
    },
    unopened: {
      adopt:
        "Its cases are what fails before any clone, since a test file can't name a checkout made outside its run: baseline/step3Fixtures.test.ts runs them through `runbooks test`, and blocks/git-clone/cli.test.ts adopts a checkout with a real git.",
      selected:
        "packages/app-main/src/engine.test.ts runs it across two starts of the app's engine, changing its checkouts in between.",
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
        "Its GitLabAuth signs in with a fake GITLAB_TOKEN, which the app would check with gitlab.com, and git-pull-request.spec.ts stands in for GitHub's API only: baseline/step3Fixtures.test.ts runs it through `runbooks test` and over MCP with the fake providers on, each taking the token at face value.",
    },
  },
  iframe: {
    spec: "iframe.spec.ts",
    opens: ["pages", "picker"],
    how: "where a frame's page sets its outputs, as no step here can",
    unopened: { misconfigured: ERRORS },
  },
  inputs: {
    spec: "inputs.spec.ts",
    opens: ["all-types", "prefilled", "rules"],
    how: "its fields typed in and submitted",
    openedBy: {
      "end-to-end": "saved-sessions.spec.ts",
      "suggest-from": "inputs-suggestions.spec.ts",
    },
    played: {
      embedded: "No unit test types in a form inside a Command that waits for its values.",
      "out-of-memory":
        "baseline/step3Fixtures.test.ts runs its case under Bun. Of the clients, only the app renders under Node, in Electron, where a default that runs Go out of memory must stay as written too.",
    },
    unopened: {
      "derived-secrets": FORMS,
      merge: FORMS,
      misconfigured: ERRORS,
      path: FORMS,
      "typed-values": FORMS,
    },
  },
  prerequisites: {
    spec: "prerequisites.spec.ts",
    opens: [],
    how: "with the Check the tools button, in a runbook of the spec's own",
    unopened: {
      "end-to-end": heldBy(
        "blocks/prerequisites/View.test.tsx holds how the window draws the tools and what each check found",
      ),
    },
  },
  "show-when": {
    spec: "show-when.spec.ts",
    opens: [],
    how: "each step shown or hidden as the block it reads ends",
    played: { "after-a-failure": HIDDEN, misconfigured: HIDDEN, providers: HIDDEN },
  },
  template: {
    spec: "template.spec.ts",
    opens: ["generate"],
    how: "its form filled in and Generate clicked",
    unopened: {
      cloned: ERRORS,
      "sensitive-names": ERRORS,
      "sensitive-output-names": RUNS,
      "suggest-from": heldBy(
        "blocks/suggest.test.ts holds that Generate waits for what the sign-in gives, and packages/app-renderer/src/suggestInput.test.tsx how a field shows its suggestions",
      ),
      "float-values":
        "It checks the type a template sees for each number, which the window doesn't show: baseline/step3Fixtures.test.ts runs this fixture through `runbooks test` and over MCP.",
      bits: "It checks the bytes and the executable bit of what Generate wrote, which the window doesn't show: its check script compares them, run through `runbooks test` and over MCP by baseline/step3Fixtures.test.ts. Generate's click is template.spec.ts's.",
      "linked-defaults":
        "The window draws a field that holds a linked default as chips, and a field whose options wait as a line, and this spec types only into a text box: e2e/template-defaults.spec.ts and e2e/options-waiting.spec.ts drive each in a demo of its own, baseline/step3Fixtures.test.ts runs this fixture through `runbooks test` and over MCP.",
    },
  },
  "template-inline": {
    spec: "template-inline.spec.ts",
    opens: ["preview"],
    how: "each file rendered once trusted and written only on Generate",
    unopened: {
      misconfigured: NOT_OPENED_YET,
      "sensitive-path": ERRORS,
      values: NOT_OPENED_YET,
    },
  },
}

export const blockFolderOf = (fixture: string): string | undefined =>
  /^blocks\/([^/]+)\//u.exec(fixture)?.[1]

export function notDrivenProblems(
  notDriven: Readonly<Record<string, NotDriven>> = NOT_DRIVEN,
  fixtures: ReadonlyArray<string> = STEP_3_FIXTURES,
): ReadonlyArray<string> {
  return Object.entries(notDriven).flatMap(([folder, entry]) => {
    const { opens, openedBy = {}, played = {}, unopened = {} } = entry
    const at = (name: string) => `blocks/${folder}/testdata/${name}`
    const have = fixtures
      .filter((fixture) => blockFolderOf(fixture) === folder)
      .map((fixture) => path.basename(path.dirname(fixture)))
    const elsewhere = Object.keys(openedBy)
    const named = [...opens, ...elsewhere, ...Object.keys(played), ...Object.keys(unopened)]
    return [
      ...(have.length === 0 ? [`blocks/${folder} has no fixture step 3 runs`] : []),
      ...have
        .filter((name) => !named.includes(name))
        .map((name) => `${at(name)} is in none of opens, openedBy, played and unopened`),
      ...opens
        .filter((name) => Object.hasOwn(unopened, name))
        .map((name) => `${at(name)} is in both opens and unopened`),
      ...elsewhere
        .filter((name) => opens.includes(name) || Object.hasOwn(unopened, name))
        .map((name) => `${at(name)} is in openedBy and in opens or unopened`),
      ...Object.keys(played)
        .filter((name) => Object.hasOwn(unopened, name))
        .map((name) => `${at(name)} is in both played and unopened`),
      ...Object.keys(played)
        .filter((name) => opens.includes(name) || elsewhere.includes(name))
        .map(
          (name) =>
            `${at(name)} is in played and in opens or openedBy: name it in one. Step 3 plays what is in played.`,
        ),
      ...[...new Set(named)]
        .filter((name) => !have.includes(name))
        .map((name) => `${at(name)} is named, and is no fixture step 3 runs`),
      ...Object.entries(played)
        .filter(([, why]) => why.trim() === "")
        .map(([name]) => `${at(name)} is played with no why`),
      ...Object.entries(unopened)
        .filter(([, why]) => why.trim() === "")
        .map(([name]) => `${at(name)} is unopened with no why`),
    ]
  })
}
