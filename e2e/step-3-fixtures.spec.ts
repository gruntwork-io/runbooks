/**
 * Step 3's Done when, in the app, kept for every block since: each of
 * `STEP_3_FIXTURES` (every block's), the list the test CLI and MCP run
 * (baseline/step3Fixtures.test.ts), but a block's in NOT_DRIVEN, opened in the
 * window and driven through each test case as its `runbook_test.yml` says,
 * as `runbooks test` drives it (packages/cli/src/testRun.ts) but as a
 * person does, through what the window shows:
 *
 * - Each test case launches the app on a user data folder of its own, the
 *   test case's `env` on top of this process's, with the fake credential
 *   providers (RUNBOOKS_FAKE_CREDENTIALS=1) that `runbooks` signs in with.
 * - The person trusts the runbook through the trust prompt when a block in
 *   it waits for trust, types each of the test case's `inputs` into its
 *   field (a list's items and a map's entries each added with Add), then
 *   takes each step in order: Run or Submit a task or form and
 *   see it Done or Failed; use the login a credential block found and see
 *   it signed in, or failed and saying why; see a
 *   blocked block's blockers, a block's configuration errors, a display
 *   block drawn without any, a hidden block not shown. A `skip` step is not
 *   looked at, as the CLI does not look at it. Then the step's assertions,
 *   and the test case's. A test case with no steps takes every block, and
 *   passes one the window hides, as the CLI passes a hidden block it was
 *   not told to step.
 *
 * It reads only the part of the format these fixtures use, and fails on
 * any other key, expectation or assertion, so a fixture that grows one is
 * not quietly passed.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import type { Locator, Page } from "@playwright/test"
import YAML from "yaml"
import { STEP_3_FIXTURES } from "../baseline/step3.ts"
import { expect, test, trust } from "./fixtures.ts"

const ROOT = path.join(import.meta.dirname, "..")

/** What a block's step can expect of it, of what these fixtures expect. */
type Expected = "success" | "fail" | "blocked" | "skip" | "config_error" | "hidden"
const EXPECTED: ReadonlyArray<string> = [
  "success",
  "fail",
  "blocked",
  "skip",
  "config_error",
  "hidden",
]

type Assertion =
  | {
      readonly type: "output_equals"
      readonly block: string
      readonly output: string
      readonly value: string
    }
  | { readonly type: "file_exists"; readonly path: string }

interface Step {
  readonly block: string
  readonly expect: Expected
  readonly errorContains: string | undefined
  readonly assertions: ReadonlyArray<Assertion>
  /** Not in the test case's steps: one of every block, taken when it lists none. */
  readonly implicit: boolean
}

/** A field's value as a test case gives it: text, a list's items, or a map's entries, each text. */
type Given = string | ReadonlyArray<string> | Readonly<Record<string, string>>

interface TestCase {
  readonly name: string
  readonly env: Readonly<Record<string, string>>
  readonly inputs: ReadonlyArray<readonly [block: string, field: string, value: Given]>
  /** Undefined or empty: every block once, in document order, each expected to succeed. */
  readonly steps: ReadonlyArray<Step> | undefined
  readonly assertions: ReadonlyArray<Assertion>
}

/** How the window sees the fixtures of a block this spec does not drive. */
interface NotDriven {
  /** The spec, in e2e/, that opens the fixtures `opens` in the window. */
  readonly spec: string
  /** The block's fixtures `spec` opens, by their folders under its testdata. */
  readonly opens: ReadonlyArray<string>
  /** How `spec` drives them. */
  readonly how: string
  /** The block's other fixtures, each with why nothing opens it in the window. */
  readonly unopened?: Readonly<Record<string, string>>
}

const NOT_OPENED_YET = "No spec opens it in the window yet."

/**
 * Blocks this spec does not drive, by their folders under blocks/. Their
 * fixtures are left out here; the test CLI runs them, and MCP all but
 * those baseline/step3.ts keeps from it (NOT_OVER_MCP). A block not here
 * is driven here by its class, so a new block is driven here or named
 * here; one of a class this spec does not drive (KINDS) fails its test. A
 * fixture of a block here that is not in its `opens` or `unopened` fails
 * the spec, and so does a name in `opens` its spec does not hold as a
 * string.
 */
const NOT_DRIVEN: Readonly<Record<string, NotDriven>> = {
  chapter: {
    spec: "chapter.spec.ts",
    opens: ["chapters", "misconfigured"],
    how: "chapter by chapter",
  },
  check: { spec: "check.spec.ts", opens: ["end-to-end", "waits"], how: "with the Check button" },
  "dir-picker": {
    spec: "dir-picker.spec.ts",
    opens: ["misconfigured", "root-dir"],
    how: "picking through the folder dropdowns",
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
    unopened: { prefixed: NOT_OPENED_YET },
  },
  "git-clone": {
    spec: "git-clone.spec.ts",
    opens: ["adopt", "end-to-end", "existing-folder", "untrusted-folders"],
    how: "with a real git, and the trust prompt's words for a clone",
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
        "Its GitLabAuth signs in with a fake GITLAB_TOKEN, which the app would check with gitlab.com, and git-pull-request.spec.ts stands in for GitHub's API only: blocks/git-pull-request/cli.test.ts runs it through `runbooks test`, which takes the token at face value. MCP checks the token as the app does, so baseline/step3.ts keeps it from MCP (NOT_OVER_MCP).",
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
const blockFolderOf = (fixture: string) => /^blocks\/([^/]+)\//u.exec(fixture)?.[1]

/**
 * The classes of block this spec drives, as `runbooks test` takes their
 * steps. A frame says its block's class (`data-class`), so a block needs no
 * line here to be driven.
 */
const KINDS = ["display", "task", "form", "credential"] as const
type Kind = (typeof KINDS)[number]
const isKind = (value: string): value is Kind => KINDS.some((kind) => kind === value)

/** The button that runs a task or form, or the block's own where it names one. */
const ACTION = { task: "Run", form: "Submit" } as const
const OWN_ACTION: Readonly<Record<string, string>> = { "<Check> block": "Check" }

// ---------------------------------------------------------------------------
// runbook_test.yml, as much of it as these fixtures use
// ---------------------------------------------------------------------------

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** `value` as a record of only `keys`, or why not, at `where`. */
function recordOf(value: unknown, keys: ReadonlyArray<string>, where: string) {
  if (!isRecord(value)) throw new Error(`${where} is not a mapping.`)
  const other = Object.keys(value).filter((key) => !keys.includes(key))
  if (other.length > 0)
    throw new Error(`${where} has ${other.join(", ")}, which this spec does not read.`)
  return value
}

function textOf(value: unknown, where: string): string {
  if (typeof value !== "string") throw new Error(`${where} is not a string.`)
  return value
}

function listOf(value: unknown, where: string): ReadonlyArray<unknown> {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error(`${where} is not a list.`)
  return value
}

function textsOf(value: unknown, where: string): Readonly<Record<string, string>> {
  if (value === undefined || value === null) return {}
  if (!isRecord(value)) throw new Error(`${where} is not a mapping.`)
  return Object.fromEntries(
    Object.entries(value).map(([key, text]) => [key, textOf(text, `${where}.${key}`)]),
  )
}

/** A test case's input: text, a list of texts, or a mapping of them, at `where`. */
function givenOf(value: unknown, where: string): Given {
  if (Array.isArray(value)) return value.map((item, i) => textOf(item, `${where}[${i}]`))
  if (isRecord(value)) return textsOf(value, where)
  return textOf(value, where)
}

function givensOf(value: unknown, where: string): Readonly<Record<string, Given>> {
  if (value === undefined || value === null) return {}
  if (!isRecord(value)) throw new Error(`${where} is not a mapping.`)
  return Object.fromEntries(
    Object.entries(value).map(([key, given]) => [key, givenOf(given, `${where}.${key}`)]),
  )
}

function assertionOf(value: unknown, where: string): Assertion {
  const type = isRecord(value) ? value["type"] : undefined
  switch (type) {
    case "output_equals": {
      const a = recordOf(value, ["type", "block", "output", "value"], where)
      return {
        type,
        block: textOf(a["block"], `${where}.block`),
        output: textOf(a["output"], `${where}.output`),
        value: textOf(a["value"], `${where}.value`),
      }
    }
    case "file_exists": {
      const a = recordOf(value, ["type", "path"], where)
      return { type, path: textOf(a["path"], `${where}.path`) }
    }
    default:
      throw new Error(
        `${where} is a ${JSON.stringify(type)} assertion, which this spec does not check.`,
      )
  }
}

function stepOf(value: unknown, where: string): Step {
  const step = recordOf(value, ["block", "expect", "error_contains", "assertions"], where)
  const expected = step["expect"] ?? "success"
  if (typeof expected !== "string" || !EXPECTED.includes(expected))
    throw new Error(
      `${where}.expect is ${JSON.stringify(expected)}, which this spec does not take.`,
    )
  return {
    block: textOf(step["block"], `${where}.block`),
    expect: expected as Expected,
    errorContains:
      step["error_contains"] === undefined
        ? undefined
        : textOf(step["error_contains"], `${where}.error_contains`),
    assertions: listOf(step["assertions"], `${where}.assertions`).map((a, i) =>
      assertionOf(a, `${where}.assertions[${i}]`),
    ),
    implicit: false,
  }
}

function testCaseOf(value: unknown, where: string): TestCase {
  const written = recordOf(
    value,
    ["name", "description", "env", "inputs", "steps", "assertions"],
    where,
  )
  const steps = written["steps"]
  return {
    name: textOf(written["name"], `${where}.name`),
    env: textsOf(written["env"], `${where}.env`),
    inputs: Object.entries(givensOf(written["inputs"], `${where}.inputs`)).map(([key, given]) => {
      const [block, field, ...more] = key.split(".")
      if (block === undefined || field === undefined || more.length > 0)
        throw new Error(`${where}.inputs has ${key}, which is not <block>.<field>.`)
      return [block, field, given] as const
    }),
    steps:
      steps === undefined || steps === null
        ? undefined
        : listOf(steps, `${where}.steps`).map((s, i) => stepOf(s, `${where}.steps[${i}]`)),
    assertions: listOf(written["assertions"], `${where}.assertions`).map((a, i) =>
      assertionOf(a, `${where}.assertions[${i}]`),
    ),
  }
}

/** The test cases of the fixture `file`. Its `settings` are how the CLI runs it, and not read. */
function testCasesOf(file: string): ReadonlyArray<TestCase> {
  const parsed = recordOf(
    YAML.parse(fs.readFileSync(path.join(ROOT, file), "utf8")),
    ["version", "settings", "tests"],
    file,
  )
  if (parsed["version"] !== 1) throw new Error(`${file} is not version 1.`)
  return listOf(parsed["tests"], `${file}: tests`).map((t, i) =>
    testCaseOf(t, `${file}: tests[${i}]`),
  )
}

// ---------------------------------------------------------------------------
// Each test case, in the window
// ---------------------------------------------------------------------------

/**
 * The frame of the block with id `id`, as a step writes it: `fix-plan` is
 * `fix_plan`, as the block contract reads an id (blocks/core/contract.ts's
 * BlockId), which a spec outside the packages cannot import. A rule
 * written wrong here finds no frame, and the step fails.
 */
const blockOf = (page: Page, id: string) =>
  page.locator(`section[id="runbook-block-${id.replaceAll("-", "_")}"]`)

/** What the block in `frame` is, by its class, and the button that runs it if it is a task or form. */
async function kindOf(frame: Locator) {
  const label = (await frame.getAttribute("aria-label")) ?? ""
  const kind = (await frame.getAttribute("data-class")) ?? ""
  if (!isKind(kind))
    throw new Error(`${label} is of class "${kind}", which this spec does not drive (KINDS).`)
  return {
    kind,
    action: kind === "task" || kind === "form" ? (OWN_ACTION[label] ?? ACTION[kind]) : "",
  }
}

/** The blocks whose frames show no configuration error and that wait for trust: a task, form or credential. */
function waitingForTrust(page: Page) {
  const frames = KINDS.filter((kind) => kind !== "display").map(
    (kind) => `section[data-class="${kind}"]`,
  )
  return page
    .locator(frames.join(", "))
    .filter({ hasNot: page.getByRole("list", { name: "Configuration errors" }) })
}

/**
 * Types `value` into the field `field` of the block `block`, as a person
 * does: text into its one control; a list's items each into its box, then
 * Add; a map's entries each as a Key and a Value, then Add.
 */
async function enter(page: Page, block: string, field: string, value: Given) {
  const box = blockOf(page, block).getByTestId(`field-${field}`)
  if (typeof value !== "string") {
    // A test case's value replaces the field's, as the CLI's does: added to entries it holds, it would not.
    const held = await box.getByRole("listitem").count()
    if (held > 0)
      throw new Error(`${block}.${field} holds ${held} entries, which this spec does not replace.`)
    const add = box.getByRole("button", { name: "Add", exact: true })
    if (Array.isArray(value))
      for (const item of value) {
        await box.locator('input[type="text"]').fill(item)
        await add.click()
      }
    else
      for (const [key, entry] of Object.entries(value)) {
        await box.getByPlaceholder("Key", { exact: true }).fill(key)
        await box.getByPlaceholder("Value", { exact: true }).fill(entry)
        await add.click()
      }
    return
  }
  const control = box.locator("input, select, textarea")
  await expect(control).toHaveCount(1)
  if ((await control.evaluate((element) => element.tagName)) === "SELECT")
    await control.selectOption(value)
  else await control.fill(value)
}

/**
 * What a credential block's frame says in each state whose status is
 * Failed (authView.tsx): RequirementNotMet, Expired, Unavailable.
 */
const SIGN_IN_FAILED =
  /^(The login lacks what the block requires: .+\.|The login has expired\. Sign out, then sign in again\.|Can't sign in: .+)$/

/** Takes the step in the window, and sees the block end as it expects. */
async function take(page: Page, step: Step) {
  const frame = blockOf(page, step.block)
  await expect(frame).toHaveCount(1)
  const { kind, action } = await kindOf(frame)
  const errors = frame.getByRole("list", { name: "Configuration errors" })
  // As the CLI does: a block it was not told to step passes while hidden.
  if (step.implicit && (await frame.isHidden())) return
  switch (step.expect) {
    case "skip":
      return
    case "hidden":
      await expect(frame).toBeHidden()
      return
    case "config_error":
      await expect(errors).toBeVisible()
      // As the CLI checks: the block's first error.
      if (step.errorContains !== undefined)
        await expect(errors.getByRole("listitem").first()).toContainText(step.errorContains)
      return
    case "blocked":
      if (kind !== "task" && kind !== "form") break
      await expect(frame.locator(".block-blockers")).toBeVisible()
      await expect(frame.getByRole("button", { name: action, exact: true })).toHaveCount(0)
      return
    case "success":
    case "fail": {
      await expect(errors).toHaveCount(0)
      if (kind === "display" && step.expect === "success") {
        // Drawn: its view shows its text, as a frame with no view would not.
        await expect(frame).toHaveText(/\S/)
        return
      }
      if (kind === "credential" && step.expect === "success") {
        // As the CLI does: a login the block found is used, as the person would use it.
        const signedIn = frame.getByText("Signed in.", { exact: true })
        const useIt = frame.getByRole("button", { name: "Use this login" })
        await expect(signedIn.or(useIt)).toBeVisible()
        if (await useIt.isVisible()) await useIt.click()
        await expect(signedIn).toBeVisible()
        return
      }
      if (kind === "credential" && step.expect === "fail") {
        // As the CLI does: a login the block found is used, then the block's status is Failed,
        // and its frame says why in the words of the state it failed in (authView.tsx).
        const why = frame.getByRole("alert")
        const useIt = frame.getByRole("button", { name: "Use this login" })
        await expect(why.or(useIt)).toBeVisible()
        if (await useIt.isVisible()) await useIt.click()
        await expect(frame).toHaveAttribute("data-status", "Failed")
        await expect(why).toHaveText(SIGN_IN_FAILED)
        return
      }
      if (kind !== "task" && kind !== "form") break
      await frame.getByRole("button", { name: action, exact: true }).click()
      // By its status, not its words: a task may say its own (`DocumentBlock.messages`).
      if (step.expect === "success") {
        await expect(frame).toHaveAttribute("data-status", "Done")
        await expect(frame).toHaveAttribute("data-outcome", "success")
      } else {
        await expect(frame).toHaveAttribute("data-status", "Failed")
        // Its script failed: it was not stopped, which the window says in its own words.
        await expect(frame.locator(".block-status")).not.toHaveText(/^(Cancelled|Timed out after )/)
      }
      return
    }
  }
  throw new Error(`This spec does not see a ${kind} block end as ${step.expect}.`)
}

/** The outputs the block shows, by name. */
async function outputsOf(page: Page, block: string) {
  const list = blockOf(page, block).getByLabel("Outputs")
  const names = await list.locator("dt").allTextContents()
  const values = await list.locator("dd").allTextContents()
  return Object.fromEntries(names.map((name, i) => [name, values[i]]))
}

/** Checks the assertion against the window, and the session's folder in `userDataDir`. */
async function check(page: Page, userDataDir: string, assertion: Assertion) {
  switch (assertion.type) {
    case "output_equals":
      await expect
        .poll(() => outputsOf(page, assertion.block))
        .toMatchObject({ [assertion.output]: assertion.value })
      return
    case "file_exists": {
      // The session's own folder: the launch opened one session, in a user data folder of its own.
      const sessions = path.join(userDataDir, "v0", "sessions", "dirs")
      const [session, ...more] = fs.readdirSync(sessions)
      expect({ session, more }).toEqual({ session: expect.any(String), more: [] })
      const file = path.join(sessions, session!, "generated", assertion.path)
      expect({ file, isFile: fs.statSync(file, { throwIfNoEntry: false })?.isFile() }).toEqual({
        file,
        isFile: true,
      })
      return
    }
  }
}

/** The steps a test case with none takes: every block with an id, in document order, each expected to succeed. */
async function everyBlock(page: Page): Promise<ReadonlyArray<Step>> {
  const ids = await page
    .locator(`section[id^="runbook-block-"]`)
    .evaluateAll((frames) => frames.map((frame) => frame.id.slice("runbook-block-".length)))
  return ids.map((block) => ({
    block,
    expect: "success",
    errorContains: undefined,
    assertions: [],
    implicit: true,
  }))
}

test("drives each block's fixtures, or names each in NOT_DRIVEN, opened by a spec or with why not", () => {
  // Each block folder not in NOT_DRIVEN is in DRIVEN, so a block is driven or named here.
  const folders = [...new Set(STEP_3_FIXTURES.flatMap((fixture) => blockFolderOf(fixture) ?? []))]
  expect(Object.keys(NOT_DRIVEN).filter((folder) => !folders.includes(folder))).toEqual([])
  const fixturesOf = (folder: string) =>
    STEP_3_FIXTURES.filter((fixture) => blockFolderOf(fixture) === folder)
      .map((fixture) => path.basename(path.dirname(fixture)))
      .sort()
  expect(
    Object.fromEntries(
      Object.entries(NOT_DRIVEN).map(([folder, { opens, unopened }]) => [
        folder,
        [...opens, ...Object.keys(unopened ?? {})].sort(),
      ]),
    ),
  ).toEqual(
    Object.fromEntries(Object.keys(NOT_DRIVEN).map((folder) => [folder, fixturesOf(folder)])),
  )
  expect(
    Object.entries(NOT_DRIVEN).flatMap(([folder, { spec, opens }]) => {
      const text = fs.readFileSync(path.join(ROOT, "e2e", spec), "utf8")
      return opens
        .filter((name) => !text.includes(JSON.stringify(name)))
        .map((name) => `e2e/${spec} does not open blocks/${folder}/testdata/${name}`)
    }),
  ).toEqual([])
})

const DRIVEN = STEP_3_FIXTURES.filter((fixture) => {
  const block = blockFolderOf(fixture)
  return block === undefined || !Object.hasOwn(NOT_DRIVEN, block)
})

for (const fixture of DRIVEN) {
  const folder = fs.realpathSync(path.join(ROOT, path.dirname(fixture)))
  test.describe(path.dirname(fixture), () => {
    for (const testCase of testCasesOf(fixture))
      test(testCase.name, async ({ launch, userDataDir }) => {
        const { page } = await launch({
          args: [folder],
          env: { RUNBOOKS_FAKE_CREDENTIALS: "1", ...testCase.env },
        })
        // It opened: its document is drawn, each block's frame with it.
        await expect(page.locator(".runbook-body")).toBeVisible()
        if ((await waitingForTrust(page).count()) > 0) await trust(page)
        for (const [block, field, value] of testCase.inputs) await enter(page, block, field, value)
        const steps =
          testCase.steps === undefined || testCase.steps.length === 0
            ? await everyBlock(page)
            : testCase.steps
        for (const step of steps)
          await test.step(`${step.block}: ${step.expect}`, async () => {
            await take(page, step)
            for (const assertion of step.assertions) await check(page, userDataDir, assertion)
          })
        for (const assertion of testCase.assertions) await check(page, userDataDir, assertion)
      })
  })
}
