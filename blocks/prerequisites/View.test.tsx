import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { renderToStaticMarkup } from "react-dom/server"
import { BlockStatus } from "@runbooks/blocks-core/status"
import { ToolListYaml } from "./toolList.ts"
import { MESSAGES, messageFor, PrerequisitesView } from "./View.tsx"

// What Prerequisites' view draws from its props and status. The view in the
// window, with the frame's task view below it, is e2e/prerequisites.spec.ts's.

type Props = Parameters<typeof PrerequisitesView>[0]["props"]
type Markdown = Parameters<typeof PrerequisitesView>[0]["markdown"]

const yaml = Schema.decodeUnknownSync(ToolListYaml)({
  tools: [
    "git",
    {
      name: "tofu",
      version: ">= 1.6",
      description: "Runs the plan.",
      install: "brew install opentofu",
    },
    { name: "bash", versionArgs: ["-c", "echo it's fine"], optional: true },
    {
      anyOf: ["gh", { name: "glab", version: ">= 1.40" }],
      optional: true,
      description: "Either CLI.",
    },
  ],
})

const FAILED = Schema.decodeUnknownSync(BlockStatus)({
  _tag: "Failed",
  error: { _tag: "TaskFailed", message: "Tools to install or update: tofu." },
})

const drawn = (
  status: BlockStatus | undefined,
  props: Omit<Props, "yaml"> = {},
  markdown: Markdown = {},
) =>
  renderToStaticMarkup(
    <PrerequisitesView props={{ yaml, ...props }} markdown={markdown} status={status} />,
  )

/** The view's text, its tags dropped and the characters React escapes read back. */
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&")
    .trim()

describe("Prerequisites' view", () => {
  it("lists each tool with its constraint, description and install hint, an optional one marked, and an anyOf list's tools under it", () => {
    const html = drawn({ _tag: "Idle" })
    expect(text(html)).toBe(
      [
        "git",
        "tofu >= 1.6 Runs the plan. Reads its version with tofu --version Install: brew install opentofu",
        "bash optional Reads its version with bash -c 'echo it'\\''s fine'",
        "Any one of these optional Either CLI. gh glab >= 1.40 Reads its version with glab --version",
      ].join(" "),
    )
    expect(html.match(/data-testid="tool-/g)?.length).toBe(5)
    expect(html.match(/data-testid="any-of-gh-glab"/g)?.length).toBe(1)
  })

  it("shows the command it runs for each tool whose version it reads, before it is trusted, as bash would need it typed", () => {
    const html = drawn({ _tag: "Blocked", by: [{ _tag: "Untrusted" }] })
    expect(html).toContain('<code class="font-mono">tofu --version</code>')
    expect(html).toContain(
      '<code class="font-mono">bash -c &#x27;echo it&#x27;\\&#x27;&#x27;s fine&#x27;</code>',
    )
    expect(html).not.toContain("git --version")
  })

  it("says how the check stands in today's words, or its own, as markdown where the window has a tree", () => {
    expect(messageFor(undefined)).toBeUndefined()
    expect(messageFor({ _tag: "Idle" })).toBeUndefined()
    expect(text(drawn({ _tag: "Running" })).startsWith(MESSAGES.runningMessage)).toBe(true)
    expect(text(drawn({ _tag: "Done", outcome: "success" }))).toStartWith(MESSAGES.successMessage)
    expect(text(drawn({ _tag: "Done", outcome: "warning" }))).toStartWith(MESSAGES.warnMessage)
    expect(text(drawn(FAILED))).toStartWith(MESSAGES.failMessage)
    expect(text(drawn(FAILED, { failMessage: "Install **tofu**" }))).toStartWith("Install **tofu**")
    expect(
      drawn(FAILED, { failMessage: "Install **tofu**" }, { failMessage: <b>tofu</b> }),
    ).toContain(
      '<p class="m-0 min-h-lh text-sm font-semibold text-destructive" aria-live="polite"><b>tofu</b></p>',
    )
  })

  it("draws the line in today's colours: info while it runs, then success, warning or destructive", () => {
    const tone = (status: BlockStatus) =>
      /<p class="m-0 min-h-lh text-sm font-semibold ([^"]*)"/.exec(drawn(status))?.[1]
    expect(tone({ _tag: "Running" })).toBe("text-info")
    expect(tone({ _tag: "Done", outcome: "success" })).toBe("text-success")
    expect(tone({ _tag: "Done", outcome: "warning" })).toBe("text-warning")
    expect(tone(FAILED)).toBe("text-destructive")
  })

  it("keeps the message's line before a run, empty, so the list doesn't move", () => {
    expect(drawn({ _tag: "Idle" })).toStartWith(
      '<div class="mb-3 grid gap-3"><p class="m-0 min-h-lh text-sm font-semibold" aria-live="polite"></p>',
    )
  })
})
