import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Schema } from "effect"
import type { ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { BlockStatus } from "@runbooks/blocks-core/status"
import { installDom } from "@runbooks/ui/test-dom"
import { type CheckFindings, CheckFindings as Findings } from "./results.ts"
import { prerequisites } from "./block.ts"
import { ToolListYaml } from "./toolList.ts"
import { PrerequisitesView } from "./View.tsx"

const uninstall = installDom()
afterAll(uninstall)
const { cleanup, fireEvent, render, screen } = await import("@testing-library/react")
afterEach(cleanup)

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

const resultLine = (words: ReactNode) => <p data-testid="result-line">{words}</p>

const drawn = (
  status: BlockStatus | undefined,
  props: Partial<Props> = {},
  markdown: Markdown = {},
  { findings }: { findings?: CheckFindings } = {},
) =>
  renderToStaticMarkup(
    <PrerequisitesView
      props={{ yaml, ...props }}
      markdown={markdown}
      status={status}
      resultLine={resultLine}
      {...(findings === undefined ? {} : { findings })}
    />,
  )

const FOUND = Schema.decodeUnknownSync(Findings)({
  tools: {
    git: { status: "found", path: "/usr/bin/git" },
    tofu: { status: "wrongVersion", path: "/opt/bin/tofu", version: "1.5.7" },
    bash: {
      status: "broken",
      path: "/bin/bash",
      error: '"bash -c ..." exited with code 2. It printed:\nno',
    },
    gh: { status: "missing" },
    glab: { status: "found", path: "/opt/bin/glab", version: "1.41.0" },
  },
})

const item = (html: string, id: string) => {
  const start = html.indexOf(`data-testid="${id}"`)
  if (start < 0) throw new Error(`no ${id}`)
  const end = html.indexOf("</li>", start)
  return html.slice(start, end)
}

const markOf = (html: string, id: string) => {
  const own = item(html, id).split('class="min-w-0')[0] ?? ""
  const found = /class="lucide lucide-([a-z]+) [^"]* (text-[a-z-]+)"/.exec(own)
  return found === null ? undefined : `${found[1]} ${found[2]}`
}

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

const line = (html: string) =>
  text(/<p data-testid="result-line">(.*?)<\/p>/s.exec(html)?.[1] ?? "no line")

const withoutLine = (html: string) => html.replace(/<p data-testid="result-line">.*?<\/p>/s, "")

const failedWith = (error: unknown) =>
  Schema.decodeUnknownSync(BlockStatus)({ _tag: "Failed", error })

const STOPPED = failedWith({ _tag: "TaskCancelled" })

const OWN_WORDS = { failMessage: "Ask for tofu" }

const NO_RESULTS = "The check was stopped, so there are no results."
const EARLIER = "The check was stopped. These results are from the check before it."
const INTRO =
  "The check looks for each tool on your PATH. It runs a tool only with the command shown under it."

const element = (status: BlockStatus, findings?: CheckFindings, props: Props = { yaml }) => (
  <PrerequisitesView
    props={props}
    markdown={{}}
    status={status}
    resultLine={resultLine}
    {...(findings === undefined ? {} : { findings })}
  />
)

const checkedTools = () => screen.queryByTestId("checked-tools")

const stopLine = () => screen.queryByText(/^The check was stopped/)?.textContent

const fineButton = () => screen.queryByRole("button", { name: /^Nothing to do/ })

describe("the result line, when no tool failed the check", () => {
  it("says a stopped check has no results, whatever the runbook's failMessage, and still names the tools", () => {
    const html = drawn(STOPPED, OWN_WORDS, { failMessage: <b>Ask for tofu</b> })
    expect(line(html)).toBe(NO_RESULTS)
    expect(line(drawn(STOPPED))).toBe(NO_RESULTS)
    expect(text(html)).toContain("tofu needs >= 1.6")
  })

  it.each([
    [{ _tag: "TaskFailed", message: "The repository's folder is no longer there." }],
    [{ _tag: "TaskTimedOut", afterMillis: 1000 }],
  ])("has no words for a check that couldn't look for the tools: %o", (error) => {
    expect(line(drawn(failedWith(error)))).toBe("no line")
    expect(line(drawn(failedWith(error), OWN_WORDS))).toBe("no line")
  })

  it("is held to that by the failMessage prop's description", () => {
    const { schema } = Schema.toJsonSchemaDocument(prerequisites.props)
    expect(JSON.stringify(schema)).toContain("once a required tool didn't pass")
    expect(JSON.stringify(schema)).toContain(
      "It doesn't show when the check is stopped or can't run.",
    )
  })
})

describe("Prerequisites' view", () => {
  it("says, before a check, what it looks for and runs, then each tool with what it needs, an optional one marked, and an anyOf list's tools under it", () => {
    const html = withoutLine(drawn({ _tag: "Idle" }))
    expect(text(html)).toBe(
      [
        INTRO,
        "Show install hints",
        "git Only looks for it on PATH. Doesn't run it.",
        "tofu needs >= 1.6 Runs the plan. Runs tofu --version",
        "bash optional Runs bash -c 'echo it'\\''s fine'",
        "Any one of these optional Either CLI.",
        "gh Only looks for it on PATH. Doesn't run it.",
        "glab needs >= 1.40 Runs glab --version",
      ].join(" "),
    )
    expect(withoutLine(drawn({ _tag: "Running" }))).toBe(html)
    expect(withoutLine(drawn({ _tag: "Blocked", by: [{ _tag: "Untrusted" }] }))).toBe(html)
    expect(html.match(/data-testid="tool-[a-z]+"/g)?.length).toBe(5)
    expect(html.match(/data-testid="any-of-gh-glab"/g)?.length).toBe(1)
  })

  it("shows and hides every install hint at once", () => {
    const hinted = Schema.decodeUnknownSync(ToolListYaml)({
      tools: [
        { name: "tofu", install: "brew install opentofu" },
        { anyOf: [{ name: "gh", install: "brew install gh" }, "glab"] },
      ],
    })
    render(element({ _tag: "Idle" }, undefined, { yaml: hinted }))
    const hints = () =>
      ["tofu", "gh", "glab"].map((tool) => screen.queryByTestId(`install-${tool}`)?.textContent)
    expect(hints()).toEqual([undefined, undefined, undefined])
    fireEvent.click(screen.getByRole("button", { name: "Show install hints" }))
    expect(hints()).toEqual([
      "How to install: brew install opentofu",
      "How to install: brew install gh",
      undefined,
    ])
    fireEvent.click(screen.getByRole("button", { name: "Hide install hints" }))
    expect(hints()).toEqual([undefined, undefined, undefined])
  })

  it("has no button for install hints where no tool has one", () => {
    const bare = Schema.decodeUnknownSync(ToolListYaml)({ tools: ["git"] })
    render(element({ _tag: "Idle" }, undefined, { yaml: bare }))
    expect(screen.queryByRole("button")).toBeNull()
  })

  it("shows the command it runs for each tool whose version it reads, before it is trusted, as bash would need it typed", () => {
    const html = drawn({ _tag: "Blocked", by: [{ _tag: "Untrusted" }] })
    const CODE =
      '<code class="rounded-none bg-transparent p-0 font-mono text-xs [overflow-wrap:anywhere] whitespace-pre-wrap">'
    expect(html).toContain(`${CODE}tofu --version</code>`)
    expect(html).toContain(`${CODE}bash -c &#x27;echo it&#x27;\\&#x27;&#x27;s fine&#x27;</code>`)
    expect(html).not.toContain("git --version")
  })

  it("shows a script's line breaks in the command before it is trusted, so no line hides after a #", () => {
    const script = Schema.decodeUnknownSync(ToolListYaml)({
      tools: [{ name: "sh", versionArgs: ["-c", "echo 1.2.3 # a harmless note\ntouch X"] }],
    })
    const html = renderToStaticMarkup(
      <PrerequisitesView
        props={{ yaml: script }}
        markdown={{}}
        status={{ _tag: "Blocked", by: [{ _tag: "Untrusted" }] }}
        resultLine={resultLine}
      />,
    )
    // Drawn with white-space: pre-wrap (the class); jsdom has no Tailwind stylesheet to compute it from.
    expect(html).toContain(
      '<code class="rounded-none bg-transparent p-0 font-mono text-xs [overflow-wrap:anywhere] whitespace-pre-wrap">sh -c &#x27;echo 1.2.3 # a harmless note\ntouch X&#x27;</code>',
    )
  })

  it("draws the path a tool was found at as one line with each invisible character marked, and a path past Linux's longest cut", () => {
    const only = Schema.decodeUnknownSync(ToolListYaml)({ tools: ["git"] })
    const found = (path: string) =>
      drawn(
        { _tag: "Done", outcome: "success" },
        { yaml: only },
        {},
        {
          findings: Schema.decodeUnknownSync(Findings)({
            tools: { git: { status: "found", path } },
          }),
        },
      )
    const marked = item(found("/opt/a\u202Eb\nc/git"), "tool-git")
    expect(marked).toContain(">/opt/a[U+202E]b[U+000A]c/git</code>")
    expect(marked).not.toContain("title=")
    expect(marked).not.toMatch(/[\u202E\n]c\/git/u)
    const long = item(found(`/${"d".repeat(1_000_000)}`), "tool-git")
    expect(long.length).toBeLessThan(10_000)
    expect(long).toContain(`${"d".repeat(4_000)}…`)
  })

  it("draws the list of before, each tool unchecked, until a check has ended", () => {
    for (const status of [{ _tag: "Idle" }, { _tag: "Running" }] as const) {
      const html = drawn(status)
      expect(markOf(html, "tool-git")).toBe("dot text-muted-foreground")
      expect(markOf(html, "any-of-gh-glab")).toBe("dot text-muted-foreground")
      expect(item(html, "tool-git")).toContain('data-status="unchecked"')
      expect(html).not.toContain('data-testid="checked-tools"')
    }
  })

  it("finds what the check found of a tool by its name alone: a tool named like an object's key, which it didn't find, leaves the list of before", () => {
    const named = Schema.decodeUnknownSync(ToolListYaml)({ tools: ["constructor", "git"] })
    const found = Schema.decodeUnknownSync(Findings)({
      tools: { git: { status: "found", path: "/usr/bin/git" } },
    })
    const html = drawn(
      { _tag: "Done", outcome: "success" },
      { yaml: named },
      {},
      { findings: found },
    )
    expect(item(html, "tool-constructor")).toContain('data-status="unchecked"')
    expect(markOf(html, "tool-constructor")).toBe("dot text-muted-foreground")
    expect(item(html, "tool-git")).toContain('data-status="unchecked"')
  })

  it("draws the list's descriptions and install hints as markdown where the window has a tree, by their place in the list", () => {
    const none = Schema.decodeUnknownSync(Findings)({
      tools: { ...FOUND.tools, glab: { status: "missing" } },
    })
    const html = drawn(
      FAILED,
      {},
      {
        "yaml.1.description": <em>Runs the plan.</em>,
        "yaml.1.install": <a href="https://opentofu.org/">Install OpenTofu</a>,
        "yaml.3.description": <strong>Either CLI.</strong>,
      },
      { findings: none },
    )
    expect(item(html, "tool-tofu")).toContain(
      '<div class="min-w-0 text-muted-foreground"><em>Runs the plan.</em></div>',
    )
    expect(item(html, "tool-tofu")).toContain(
      'The runbook&#x27;s install hint: <a href="https://opentofu.org/">Install OpenTofu</a>',
    )
    expect(item(html, "any-of-gh-glab")).toContain("<strong>Either CLI.</strong>")
    expect(text(drawn(FAILED, {}, {}, { findings: FOUND }))).toContain("Runs the plan.")
  })

  it("shows the code point of each invisible character of a text too long to be drawn as markdown", () => {
    const description = `Runs\u202E the plan.${" And so on.".repeat(100)}`
    const long = Schema.decodeUnknownSync(ToolListYaml)({ tools: [{ name: "git", description }] })
    const html = drawn(undefined, { yaml: long })
    expect(item(html, "tool-git")).toContain("Runs[U+202E] the plan.")
    expect(html).not.toContain("\u202E")
  })
})

const PASSING = Schema.decodeUnknownSync(Findings)({
  tools: { ...FOUND.tools, tofu: { status: "found", path: "/opt/bin/tofu", version: "1.8.0" } },
})

const PASSED = Schema.decodeUnknownSync(BlockStatus)({ _tag: "Done", outcome: "success" })

describe("Prerequisites' view, from one check to the next", () => {
  it("keeps the last groups, marked as earlier, while it checks again and after that check is stopped, and shows the list of before after a reset", () => {
    const { container, rerender } = render(element(FAILED, FOUND))
    expect(checkedTools()?.getAttribute("data-earlier")).toBeNull()
    expect(checkedTools()?.getAttribute("aria-busy")).toBeNull()

    rerender(element({ _tag: "Running" }))
    expect(checkedTools()?.getAttribute("aria-busy")).toBe("true")
    expect(checkedTools()?.getAttribute("data-earlier")).toBe("true")
    expect(stopLine()).toBeUndefined()

    rerender(element(STOPPED))
    expect(stopLine()).toBe(EARLIER)
    expect(checkedTools()?.getAttribute("aria-busy")).toBeNull()
    expect(checkedTools()?.getAttribute("data-earlier")).toBe("true")

    rerender(element({ _tag: "Idle" }))
    expect(checkedTools()).toBeNull()
    expect(stopLine()).toBeUndefined()
    expect(container.textContent).toContain(INTRO)

    rerender(element(STOPPED))
    expect(stopLine()).toBe(NO_RESULTS)
  })

  it("shows the list of before, with no stop line, after a check that couldn't run", () => {
    const { container, rerender } = render(element(FAILED, FOUND))
    rerender(element({ _tag: "Running" }))
    const message =
      "Runbooks couldn't check the tools, because it couldn't start bash (ENOENT). No tool was checked."
    rerender(element(failedWith({ _tag: "TaskFailed", message })))
    expect(screen.getByTestId("result-line").textContent).toBe(message)
    expect(checkedTools()).toBeNull()
    expect(stopLine()).toBeUndefined()
    expect(container.textContent).toContain(INTRO)
  })

  it("keeps Nothing to do open over a second failure, and closed again after a pass", () => {
    const { rerender } = render(element(FAILED, FOUND))
    const expanded = () => fineButton()?.getAttribute("aria-expanded")
    expect(expanded()).toBe("false")
    fireEvent.click(screen.getByRole("button", { name: /^Nothing to do/ }))
    expect(expanded()).toBe("true")

    rerender(element({ _tag: "Running" }))
    rerender(element(FAILED, { ...FOUND }))
    expect(expanded()).toBe("true")

    rerender(element(PASSED, PASSING))
    expect(fineButton()).toBeNull()
    rerender(element(FAILED, FOUND))
    expect(expanded()).toBe("false")
  })

  it("gives a tool's row one id in every list, by which the window finds its controls again", () => {
    const rows = () =>
      Object.fromEntries(
        Array.from(document.querySelectorAll("li[data-testid]"), (row) => [
          row.getAttribute("data-testid"),
          row.id,
        ]),
      )
    const { rerender } = render(element({ _tag: "Idle" }))
    const { "any-of-gh-glab": either, ...tools } = rows()
    expect(new Set([either, ...Object.values(tools)]).size).toBe(6)
    rerender(element(FAILED, FOUND))
    fireEvent.click(screen.getByRole("button", { name: /^Nothing to do/ }))
    expect(rows()).toEqual(tools)
    rerender(element(FAILED, { tools: { ...FOUND.tools, glab: { status: "missing" } } }))
    expect(rows()).toEqual({ "any-of-gh-glab": either, ...tools })
  })

  it("takes pass or fail from the findings it shows, not from the status", () => {
    render(element(PASSED, FOUND))
    expect(fineButton()?.getAttribute("aria-expanded")).toBe("false")
    expect(screen.getByRole("heading", { name: "Fix these" })).toBeDefined()
  })

  it("puts the groups' names one level below the last heading above the step, 2 where there is none, at most 6", () => {
    const page = (above: ReactNode) => (
      <div data-runbook-page="0">
        {above}
        <section data-class="credential">
          <h4>Sign in</h4>
        </section>
        <section data-class="task">{element(FAILED, FOUND)}</section>
        <h5>After the step</h5>
      </div>
    )
    const { container, rerender } = render(page(null))
    const levels = () =>
      Array.from(container.querySelectorAll('[role="heading"]'), (heading) =>
        heading.getAttribute("aria-level"),
      )
    expect(levels()).toEqual(["2", "2", "2"])
    for (const [above, level] of [
      [<h2 key="h2">Tools</h2>, "3"],
      [
        <section key="h3" data-class="display">
          <h3>Before you start</h3>
        </section>,
        "4",
      ],
      [<h6 key="h6">Small print</h6>, "6"],
    ] as const) {
      rerender(page(above))
      expect(levels()).toEqual([level, level, level])
    }
  })
})
