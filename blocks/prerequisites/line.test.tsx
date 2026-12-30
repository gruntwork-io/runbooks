import { afterAll, afterEach, describe, expect, it, mock } from "bun:test"
import { Schema } from "effect"
import type { ReactNode } from "react"
import { BlockStatus } from "@runbooks/blocks-core/status"
import { installDom, scrolledTo } from "@runbooks/ui/test-dom"
import { type CheckFindings, CheckFindings as Findings } from "./results.ts"
import { ToolListYaml } from "./toolList.ts"
import { PrerequisitesView } from "./View.tsx"

const uninstall = installDom()
afterAll(uninstall)
const { cleanup, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
afterEach(cleanup)

type Props = Parameters<typeof PrerequisitesView>[0]["props"]
type Markdown = Parameters<typeof PrerequisitesView>[0]["markdown"]
type Messages = Omit<Props, "yaml">

const listOf = (tools: ReadonlyArray<unknown>) => Schema.decodeUnknownSync(ToolListYaml)({ tools })

const LIST = listOf([
  "zsh",
  { name: "tofu", version: ">= 1.6", install: "brew install opentofu" },
  { anyOf: [{ name: "aws", install: "brew install awscli" }, "gcloud"] },
  "helm",
  "sops",
  { anyOf: ["a", "b", "c"] },
  { name: "k9s", optional: true },
  { anyOf: ["gh", "glab"], optional: true },
])

const found = { status: "found", path: "/usr/bin/x", version: "1.8.0" }
const missing = { status: "missing" }

const findingsOf = (tools: Record<string, unknown>) =>
  Schema.decodeUnknownSync(Findings)({
    tools: Object.fromEntries(
      ["zsh", "tofu", "aws", "gcloud", "helm", "sops", "a", "b", "c", "k9s", "gh", "glab"].map(
        (name) => [name, tools[name] ?? found],
      ),
    ),
  })

const TO_FIX = findingsOf({
  zsh: missing,
  tofu: { status: "wrongVersion", path: "/opt/bin/tofu", version: "1.5.7" },
  aws: missing,
  gcloud: missing,
  helm: { status: "unknownVersion", path: "/opt/bin/helm" },
  sops: { status: "broken", path: "/opt/bin/sops", error: "exited with code 2." },
  a: missing,
  b: missing,
  c: missing,
  k9s: missing,
  gh: missing,
  glab: missing,
})

const OPTIONAL_ONLY = findingsOf({ k9s: missing, gh: missing, glab: missing })
const ALL_FOUND = findingsOf({})

const statusOf = (value: unknown) => Schema.decodeUnknownSync(BlockStatus)(value)
const IDLE = statusOf({ _tag: "Idle" })
const RUNNING = statusOf({ _tag: "Running" })
const PASSED = statusOf({ _tag: "Done", outcome: "success" })
const WARNED = statusOf({ _tag: "Done", outcome: "warning" })
const failedWith = (error: unknown) => statusOf({ _tag: "Failed", error })
const FAILED = failedWith({ _tag: "TaskFailed", message: "Tools to install or update: tofu." })
const STOPPED = failedWith({ _tag: "TaskCancelled" })

const resultLine = (words: ReactNode) => <p data-testid="result-line">{words}</p>

const view = (
  status: BlockStatus | undefined,
  findings?: CheckFindings,
  messages: Messages = {},
  markdown: Markdown = {},
  line: (words: ReactNode) => ReactNode = resultLine,
) => (
  <PrerequisitesView
    props={{ yaml: LIST, ...messages }}
    markdown={markdown}
    status={status}
    resultLine={line}
    {...(findings === undefined ? {} : { findings })}
  />
)

const shown = () => screen.queryByTestId("result-line")?.textContent

const lineOf = (...args: Parameters<typeof view>) => {
  cleanup()
  render(view(...args))
  return shown()
}

const links = () => screen.queryAllByRole("link").map((link) => link.textContent)

const TO_FIX_NAMES =
  "zsh (not found), tofu (wrong version), either aws or gcloud, helm (version unknown), sops (doesn't run), one of a, b or c."
const WITHOUT_NAMES = "You can do without: k9s, gh, glab."
const OPTIONAL =
  "Optional tools that didn't pass: k9s (not found), gh (not found), glab (not found)."

describe("Prerequisites' result line", () => {
  it("says Not checked yet only once it is trusted and waits for nothing", () => {
    expect(lineOf(IDLE)).toBe("Not checked yet.")
    for (const status of [
      undefined,
      statusOf({ _tag: "Blocked", by: [{ _tag: "Untrusted" }] }),
      statusOf({
        _tag: "Blocked",
        by: [{ _tag: "Exclusive", block: "other", runsAlone: "running" }],
      }),
    ])
      expect(lineOf(status)).toBeUndefined()
  })

  it("names each tool to fix with its fault, in the author's order, then those you can do without", () => {
    expect(lineOf(FAILED, TO_FIX)).toBe(
      `Fix these, then check again: ${TO_FIX_NAMES} ${WITHOUT_NAMES}`,
    )
  })

  it("says you can go on, with each optional tool that didn't pass", () => {
    expect(lineOf(PASSED, OPTIONAL_ONLY)).toBe(`You can go on. ${OPTIONAL}`)
    expect(lineOf(PASSED, ALL_FOUND)).toBe("The tools this runbook needs are installed.")
    expect(lineOf(PASSED)).toBe("The tools this runbook needs are installed.")
    expect(lineOf(WARNED)).toBeUndefined()
  })

  it("takes an author's message for the whole line while it runs and once it passed, and for the first words after a warning and a failure", () => {
    const messages = {
      runningMessage: "Looking",
      successMessage: "All here",
      warnMessage: "Most here",
      failMessage: "Install",
    }
    const trees = {
      runningMessage: <b>Looking</b>,
      successMessage: <b>All here</b>,
      warnMessage: <b>Most here</b>,
      failMessage: <b>Install</b>,
    }
    const drawn = (status: BlockStatus, findings?: CheckFindings) => [
      lineOf(status, findings, messages, trees),
      screen.getByTestId("result-line").querySelector("b")?.textContent,
    ]
    expect(drawn(RUNNING)).toEqual(["Looking", "Looking"])
    expect(drawn(PASSED, ALL_FOUND)).toEqual(["All here", "All here"])
    expect(drawn(PASSED, OPTIONAL_ONLY)).toEqual([`Most here ${OPTIONAL}`, "Most here"])
    expect(drawn(FAILED, TO_FIX)).toEqual([
      `Install To fix: ${TO_FIX_NAMES} ${WITHOUT_NAMES}`,
      "Install",
    ])
    expect(lineOf(RUNNING, undefined, { runningMessage: " " })).toBe("Checking the tools…")
    expect(lineOf(RUNNING, undefined, { runningMessage: "Look\u202Eing" })).toBe("Look[U+202E]ing")
  })

  it("shows no author's message after a stop or when the check couldn't run", () => {
    const messages = { failMessage: "Ask for tofu" }
    const trees = { failMessage: <b>Ask for tofu</b> }
    expect(lineOf(STOPPED, undefined, messages, trees)).toBe(
      "The check was stopped, so there are no results.",
    )
    const couldNot = "Runbooks couldn't check the tools, because it couldn't start bash (ENOENT)."
    expect(
      lineOf(failedWith({ _tag: "TaskFailed", message: couldNot }), undefined, messages, trees),
    ).toBe(couldNot)
  })

  it("puts the focus on a tool's row, and the next Tab on the row's first link", async () => {
    const markdown = {
      "yaml.1.install": <a href="https://opentofu.org/">Install OpenTofu</a>,
      "yaml.2.0.install": <a href="https://aws.amazon.com/cli/">Install the AWS CLI</a>,
    }
    render(view(FAILED, TO_FIX, {}, markdown))
    const user = userEvent.setup()
    for (const [name, row, next] of [
      ["tofu", "tofu (wrong version)", "Install OpenTofu"],
      ["either aws or gcloud", "either aws or gcloud", "Install the AWS CLI"],
    ] as const) {
      const scrolled = await scrolledTo(() => user.click(screen.getByRole("link", { name })))
      const focused = document.activeElement
      expect(focused?.getAttribute("aria-label")).toBe(row)
      expect(focused?.tagName).toBe("LI")
      expect(scrolled).toEqual([focused?.id ?? "no row"])
      await user.tab()
      expect(document.activeElement?.textContent).toBe(next)
    }
  })

  it("links no name while a check runs, after a stop, or of a tool you can do without", () => {
    const { rerender } = render(view(FAILED, TO_FIX))
    expect(links()).toEqual([
      "zsh",
      "tofu",
      "either aws or gcloud",
      "helm",
      "sops",
      "one of a, b or c",
    ])
    rerender(view(RUNNING))
    expect(links()).toEqual([])
    rerender(view(STOPPED))
    expect(shown()).toBe("The check was stopped. These results are from the check before it.")
    expect(links()).toEqual([])
    rerender(view(PASSED, OPTIONAL_ONLY))
    expect(links()).toEqual([])
  })

  it("says the check's own words when bash was too slow or didn't start, and leaves every other failure to the frame", () => {
    for (const message of [
      "Runbooks couldn't check the tools: bash took more than 10 seconds to look for them.",
      "Runbooks couldn't check the tools, because it couldn't start bash (ENOENT).",
    ])
      expect(lineOf(failedWith({ _tag: "TaskFailed", message }))).toBe(message)

    const claimed = mock(resultLine)
    for (const error of [
      { _tag: "TaskTimedOut", afterMillis: 1000 },
      { _tag: "TaskFailed", message: "Runbooks quit unexpectedly before the run ended." },
      { _tag: "TaskFailed", message: "The repository's folder is no longer there." },
      { _tag: "TaskFailed", message: "Tools to install or update: tofu.", verdict: true },
    ])
      expect(lineOf(failedWith(error), undefined, {}, {}, claimed)).toBeUndefined()
    expect(claimed).not.toHaveBeenCalled()
  })

  it("doesn't say the tools are installed for a run that failed after a good check", () => {
    const { rerender } = render(view(PASSED, ALL_FOUND))
    rerender(view(failedWith({ _tag: "TaskTimedOut", afterMillis: 1000 }), ALL_FOUND))
    expect(shown()).toBeUndefined()
  })
})
