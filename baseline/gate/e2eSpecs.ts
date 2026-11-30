/**
 * The baseline gate's e2e specs: for each of today's specs the baseline
 * names (`E2E_SPECS`, and step 0's two), the specs in e2e/ that test what
 * it tests. CI's "Baseline Gate" job runs it:
 *
 *   bun baseline/gate/e2eSpecs.ts
 *
 * It exits 1, naming each, while a spec of today's has no counterpart.
 * e2eSpecs.test.ts checks, on every run of the unit tests, that the map
 * names every spec of the baseline's and only those, and that each spec it
 * names is one `just app-test-e2e` runs.
 */
import { E2E_SPECS, STEP_0_E2E_SPECS } from "../baseline.ts"

/** One of today's specs the gate runs on the new tree. */
export type OldSpec = (typeof E2E_SPECS)[number] | (typeof STEP_0_E2E_SPECS)[number]

/** What in e2e/ covers one of today's specs. */
export interface Counterpart {
  /** The specs in e2e/, by file name, that test what it tests. Empty: none does yet. */
  readonly specs: ReadonlyArray<string>
  /** What it tests that no spec in e2e/ does yet, and where that work is. */
  readonly uncovered?: string
}

const SESSIONS_PACKAGE = "phase 5's sessions package (rebuild/p5-sessions)"
const FILES_PACKAGE = "phase 5's files panel package (rebuild/p5-files-part4), not on this base"

export const E2E_COUNTERPARTS: { readonly [Spec in OldSpec]: Counterpart } = {
  "electron/e2e/agent-access.spec.ts": { specs: ["agent-access.spec.ts"] },
  "electron/e2e/command-palette.spec.ts": {
    specs: [],
    uncovered:
      "the palette: open and close from the menu and Escape, jump to a section or heading, find in page and switch the theme from it. Phase 5's command palette package (rebuild/p5-palette-*), not on this base.",
  },
  "electron/e2e/concurrent-runs.spec.ts": {
    specs: ["block-frame.spec.ts", "command.spec.ts"],
    uncovered:
      "a second block runs while the first does, stopping one leaves the other running, a reader waits while its writer runs again, and an `exclusive` block: only the waits are covered.",
  },
  "electron/e2e/custom-ca.spec.ts": {
    specs: [],
    uncovered:
      "trusting a CA file chosen from the menu, kept across a relaunch, and removing it. Phase 5's custom CA work (rebuild/p5-custom-ca-*), not on this base.",
  },
  "electron/e2e/electron.spec.ts": { specs: ["window.spec.ts", "launch.spec.ts"] },
  "electron/e2e/execution-flow.spec.ts": {
    specs: ["command.spec.ts", "check.spec.ts"],
    uncovered: "that a `cd` does not carry into the next block (e2e-execution-flow.patch).",
  },
  "electron/e2e/find-in-page.spec.ts": {
    specs: ["find-in-page.spec.ts"],
    uncovered:
      "search in maximized logs, and the narrow layout's toggle (find-in-page.spec.ts:15-18).",
  },
  "electron/e2e/iframe-messaging.spec.ts": { specs: ["iframe.spec.ts", "embeds.spec.ts"] },
  "electron/e2e/iframe.spec.ts": {
    specs: ["iframe.spec.ts", "embeds.spec.ts"],
    uncovered:
      "each runbook's pages getting storage of their own: the rebuilt app has two shared partitions (embeds.spec.ts).",
  },
  "electron/e2e/kitchen-sink.spec.ts": {
    specs: [
      "admonition.spec.ts",
      "aws-auth.spec.ts",
      "google-auth.spec.ts",
      "git-auth.spec.ts",
      "dir-picker.spec.ts",
      "inputs.spec.ts",
      "command.spec.ts",
      "check.spec.ts",
      "template.spec.ts",
      "template-inline.spec.ts",
      "git-clone.spec.ts",
      "git-pull-request.spec.ts",
      "runbook.spec.ts",
    ],
    uncovered:
      "every block id present at once, path resolution, no console or MDX errors, and markdown tables, blockquotes and emphasis.",
  },
  "electron/e2e/long-paths.spec.ts": {
    specs: ["admonition.spec.ts", "aws-auth.spec.ts"],
    uncovered:
      "the command box under the block id label, and long text in Command, Check, GitClone and the error panel.",
  },
  "electron/e2e/runbook-assets.spec.ts": { specs: ["runbook-assets.spec.ts"] },
  "electron/e2e/runbook-scrollbar.spec.ts": {
    specs: [],
    uncovered:
      "the scrollbar at the pane's edge, and the narrow layout ending at the window's foot. No branch found.",
  },
  "electron/e2e/sessions.spec.ts": {
    specs: ["saved-sessions.spec.ts", "finish.spec.ts", "template.spec.ts"],
    uncovered: `resume with no arguments, rename, reset, switch and delete from the header, and Reload in its session: ${SESSIONS_PACKAGE} (saved-sessions.spec.ts:13-15).`,
  },
  "electron/e2e/theme.spec.ts": {
    specs: ["theme.spec.ts"],
    uncovered: "the header menu's theme items, until the menu has them (theme.spec.ts:8-14).",
  },
  "electron/e2e/vcs-auth.spec.ts": {
    specs: ["git-auth.spec.ts"],
    uncovered:
      "the system trust store canary, GitLab's TLS card with Retry, gh's logged-out and absent hints, and a GitLab instance kept across a restart.",
  },
  "electron/e2e/watch-mode.spec.ts": { specs: ["watch-mode.spec.ts"] },
  "web/e2e/admonition.spec.ts": { specs: ["admonition.spec.ts"] },
  "web/e2e/chapters.spec.ts": { specs: ["chapter.spec.ts"] },
  "web/e2e/instruction-mode.spec.ts": {
    specs: ["block-frame.spec.ts", "show-when.spec.ts", "template-inline.spec.ts", "trust.spec.ts"],
    uncovered:
      "the menu's Instruction mode toggle and Mark step as done: the specs set the mode in the settings file.",
  },
  "web/e2e/prerequisites.spec.ts": { specs: ["prerequisites.spec.ts"] },
  "web/e2e/resize-runbook.spec.ts": {
    specs: [],
    uncovered: `dragging the runbook and files divider, with arrow keys, a 400px minimum, kept across a reload and reset by a double click: ${FILES_PACKAGE}.`,
  },
  "web/e2e/script-env.spec.ts": {
    specs: [],
    uncovered:
      "typing an output in place of a Waiting for chip, then Reset: the window draws no field's resolved or unresolved value yet (step-3-fixtures.spec.ts:154-155).",
  },
  "web/e2e/template-defaults.spec.ts": {
    specs: [],
    uncovered:
      "values in place of linked-default chips, Reset and Clear linked value: as script-env, blocks/template/testdata/linked-defaults is not opened in the window.",
  },
  "web/e2e/test-sample-runbooks.spec.ts": {
    specs: ["inputs.spec.ts", "git-clone.spec.ts", "template.spec.ts"],
    uncovered:
      "opening each sample runbook (demo1 to demo3, markdown-only-full, my-first-runbook, homepage-demo, next-app) without errors, and the files it generates in the files panel.",
  },
  "electron/e2e/files-panel.spec.ts": {
    specs: [],
    uncovered: `the files tree against the generated files on disk, a repository's diff and changed files, changed-since-reviewed marks, and the divider: ${FILES_PACKAGE}.`,
  },
  "electron/e2e/system.spec.ts": {
    specs: ["system.spec.ts"],
    uncovered:
      "installing the runbooks command, Open from URL, Switch and Rename Session, and a desktop launch's login shell environment (system.spec.ts:17-24).",
  },
}

/** Today's specs with no counterpart in e2e/. */
export const withoutCounterpart = (
  map: { readonly [spec: string]: Counterpart } = E2E_COUNTERPARTS,
): ReadonlyArray<string> =>
  Object.entries(map)
    .filter(([, { specs }]) => specs.length === 0)
    .map(([spec]) => spec)

function main(): number {
  const missing = withoutCounterpart()
  for (const spec of missing)
    console.log(`NO COUNTERPART ${spec}: ${E2E_COUNTERPARTS[spec as OldSpec].uncovered}`)
  const total = Object.keys(E2E_COUNTERPARTS).length
  console.log(
    `${total} of today's e2e specs: ${total - missing.length} have a counterpart in e2e/, ${missing.length} have none.`,
  )
  return missing.length === 0 ? 0 : 1
}

if (import.meta.main) process.exitCode = main()
