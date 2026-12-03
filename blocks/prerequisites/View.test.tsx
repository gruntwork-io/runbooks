import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { renderToStaticMarkup } from "react-dom/server"
import { BlockStatus } from "@runbooks/blocks-core/status"
import { type CheckFindings, CheckFindings as Findings } from "./results.ts"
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
  {
    findings,
    instructionMode = false,
  }: { findings?: CheckFindings; instructionMode?: boolean } = {},
) =>
  renderToStaticMarkup(
    <PrerequisitesView
      props={{ yaml, ...props }}
      markdown={markdown}
      status={status}
      {...(findings === undefined ? {} : { findings })}
      instructionMode={instructionMode}
    />,
  )

/** What a failed check found, as the engine sends it: tofu too old, bash broken, gh missing and glab found. */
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

/** The markup of one tool's or list's item, by its test id. */
const item = (html: string, id: string) => {
  const start = html.indexOf(`data-testid="${id}"`)
  if (start < 0) throw new Error(`no ${id}`)
  const end = html.indexOf("</li>", start)
  return html.slice(start, end)
}

/** An item's own mark, drawn before what it says, not an anyOf tool's: lucide's icon name, and its colour. */
const markOf = (html: string, id: string) => {
  const own = item(html, id).split('class="min-w-0')[0] ?? ""
  const found = /class="lucide lucide-([a-z]+) [^"]* (text-[a-z-]+)"/.exec(own)
  return found === null ? undefined : `${found[1]} ${found[2]}`
}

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
    expect(html.match(/data-testid="tool-[a-z]+"/g)?.length).toBe(5)
    expect(html.match(/data-testid="any-of-gh-glab"/g)?.length).toBe(1)
  })

  it("shows the command it runs for each tool whose version it reads, before it is trusted, as bash would need it typed", () => {
    const html = drawn({ _tag: "Blocked", by: [{ _tag: "Untrusted" }] })
    const CODE = '<code class="font-mono whitespace-pre-wrap break-words">'
    expect(html).toContain(`${CODE}tofu --version</code>`)
    expect(html).toContain(`${CODE}bash -c &#x27;echo it&#x27;\\&#x27;&#x27;s fine&#x27;</code>`)
    expect(html).not.toContain("git --version")
  })

  // Review of #1772, round 2, finding 1: a script's second line showed after its `#`, as part of the comment.
  it("shows a script's line breaks in the command before it is trusted, so no line hides after a #", () => {
    const script = Schema.decodeUnknownSync(ToolListYaml)({
      tools: [{ name: "sh", versionArgs: ["-c", "echo 1.2.3 # a harmless note\ntouch X"] }],
    })
    const html = renderToStaticMarkup(
      <PrerequisitesView
        props={{ yaml: script }}
        markdown={{}}
        status={{ _tag: "Blocked", by: [{ _tag: "Untrusted" }] }}
        instructionMode={false}
      />,
    )
    // Drawn with white-space: pre-wrap (the class); jsdom has no Tailwind stylesheet to compute it from.
    expect(html).toContain(
      '<code class="font-mono whitespace-pre-wrap break-words">sh -c &#x27;echo 1.2.3 # a harmless note\ntouch X&#x27;</code>',
    )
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

  it("marks each tool from what the check found, a failed check's too, with today's result lines", () => {
    const html = drawn(FAILED, {}, {}, { findings: FOUND })
    expect(
      ["tool-git", "tool-tofu", "tool-bash", "any-of-gh-glab", "tool-gh", "tool-glab"].map((id) =>
        markOf(html, id),
      ),
    ).toEqual([
      "check text-success",
      "x text-destructive",
      // Optional: a warning.
      "x text-warning",
      // glab is found, so the list is met, and gh isn't needed.
      "check text-success",
      "minus text-muted-foreground",
      "check text-success",
    ])
    expect(text(item(html, "tool-git"))).toContain("Found at /usr/bin/git")
    expect(text(item(html, "tool-tofu"))).toContain("1.5.7 at /opt/bin/tofu doesn't meet >= 1.6.")
    expect(text(item(html, "tool-bash"))).toContain("Found at /bin/bash , but it doesn't run:")
    expect(text(item(html, "tool-glab"))).toContain("1.41.0 at /opt/bin/glab")
    expect(text(item(html, "tool-gh"))).toContain("Not found on PATH.")
    expect(item(html, "tool-tofu")).toContain(
      'title="1.5.7 at /opt/bin/tofu doesn&#x27;t meet &gt;= 1.6."',
    )
    expect(item(html, "tool-git")).toContain(
      '<code class="font-mono whitespace-nowrap">/usr/bin/git</code>',
    )
    expect(item(html, "tool-bash")).toContain(
      'data-testid="tool-error-bash" class="my-1 overflow-x-auto whitespace-pre-wrap break-words rounded-sm bg-muted px-2 py-1 font-mono text-xs text-foreground">&quot;bash -c ...&quot; exited with code 2. It printed:\nno</pre>',
    )
    expect(html.match(/data-testid="tool-error-/g)?.length).toBe(1)
    expect(
      ["tool-git", "tool-tofu", "tool-bash", "tool-gh", "tool-glab"].map(
        (id) => /data-status="([a-zA-Z]+)"/.exec(item(html, id))?.[1],
      ),
    ).toEqual(["found", "wrongVersion", "broken", "missing", "found"])
    expect(/data-status="([a-z]+)"/.exec(item(html, "any-of-gh-glab"))?.[1]).toBe("met")
  })

  it("marks an anyOf list it found none of as the list's problem, each tool a problem too", () => {
    const none = Schema.decodeUnknownSync(Findings)({
      tools: { ...FOUND.tools, glab: { status: "missing" } },
    })
    const html = drawn(FAILED, {}, {}, { findings: none })
    // The list is optional: a warning, and so is each tool in it.
    expect(markOf(html, "any-of-gh-glab")).toBe("x text-warning")
    expect(/data-status="([a-z]+)"/.exec(item(html, "any-of-gh-glab"))?.[1]).toBe("unmet")
    expect(markOf(html, "tool-gh")).toBe("x text-warning")
  })

  it("shows no problem of a tool its anyOf list doesn't need: no install hint and no error", () => {
    const either = Schema.decodeUnknownSync(ToolListYaml)({
      tools: [
        { anyOf: [{ name: "gh", versionArgs: ["--version"], install: "brew install gh" }, "glab"] },
      ],
    })
    const found = Schema.decodeUnknownSync(Findings)({
      tools: {
        gh: { status: "broken", path: "/opt/bin/gh", error: "gh: shim has no version" },
        glab: { status: "found", path: "/opt/bin/glab" },
      },
    })
    const html = renderToStaticMarkup(
      <PrerequisitesView
        props={{ yaml: either }}
        markdown={{}}
        status={{ _tag: "Done", outcome: "success" }}
        findings={found}
        instructionMode={false}
      />,
    )
    expect(markOf(html, "tool-gh")).toBe("minus text-muted-foreground")
    expect(html).not.toContain("tool-error-gh")
    expect(item(html, "tool-gh")).toContain(
      '<div class="text-sm text-foreground invisible" aria-hidden="true" data-testid="install-gh">',
    )
    // Its line still says what the check found.
    expect(text(item(html, "tool-gh"))).toContain("Found at /opt/bin/gh , but it doesn't run:")
  })

  it("marks nothing before a check has ended, keeping each tool's result line empty", () => {
    for (const status of [{ _tag: "Idle" }, { _tag: "Running" }] as const) {
      const html = drawn(status)
      expect(markOf(html, "tool-git")).toBe("dot text-muted-foreground")
      expect(markOf(html, "any-of-gh-glab")).toBe("dot text-muted-foreground")
      expect(item(html, "tool-git")).toContain(
        '<div class="h-lh truncate text-xs text-muted-foreground"></div>',
      )
      expect(item(html, "tool-git")).toContain('data-status="unchecked"')
    }
  })

  it("shows an install hint only for a tool with a problem, keeping room for the others; every hint in instruction mode, each tool unchecked", () => {
    const install = (html: string, tool: string) =>
      /data-testid="install-[a-z]+"/.test(item(html, `tool-${tool}`))
        ? /<div class="([^"]*)"[^>]*data-testid="install-/.exec(item(html, `tool-${tool}`))?.[1]
        : undefined
    const hint = "text-sm text-foreground"
    const kept = "text-sm text-foreground invisible"
    const failed = drawn(FAILED, {}, {}, { findings: FOUND })
    expect(install(failed, "tofu")).toBe(hint)
    expect(item(failed, "tool-tofu")).not.toContain('aria-hidden="true" data-testid="install-tofu"')
    // Before a check and once it found the tool: room kept, hidden.
    expect(install(drawn({ _tag: "Idle" }), "tofu")).toBe(kept)
    const found = Schema.decodeUnknownSync(Findings)({
      tools: { ...FOUND.tools, tofu: { status: "found", path: "/opt/bin/tofu", version: "1.8.0" } },
    })
    const passed = drawn({ _tag: "Done", outcome: "warning" }, {}, {}, { findings: found })
    expect(install(passed, "tofu")).toBe(kept)
    expect(item(passed, "tool-tofu")).toContain('aria-hidden="true" data-testid="install-tofu"')
    // Instruction mode checks nothing: every hint, each tool's mark unchecked, as today's, and no result line,
    // though a check has found something.
    for (const findings of [undefined, FOUND]) {
      const instructed = drawn(
        FAILED,
        {},
        {},
        { instructionMode: true, ...(findings === undefined ? {} : { findings }) },
      )
      expect(install(instructed, "tofu")).toBe(hint)
      for (const id of [
        "tool-git",
        "tool-tofu",
        "tool-bash",
        "any-of-gh-glab",
        "tool-gh",
        "tool-glab",
      ]) {
        expect(markOf(instructed, id)).toBe("dot text-muted-foreground")
        expect(item(instructed, id)).toContain('data-status="unchecked"')
      }
      expect(instructed).not.toContain("h-lh truncate")
      expect(instructed).not.toContain("tool-error-")
    }
  })

  it("finds what the check found of a tool by its name alone: a tool named like an object's key, which it didn't find, is unchecked", () => {
    const named = Schema.decodeUnknownSync(ToolListYaml)({ tools: ["constructor", "git"] })
    const found = Schema.decodeUnknownSync(Findings)({
      tools: { git: { status: "found", path: "/usr/bin/git" } },
    })
    const html = renderToStaticMarkup(
      <PrerequisitesView
        props={{ yaml: named }}
        markdown={{}}
        status={{ _tag: "Done", outcome: "success" }}
        findings={found}
        instructionMode={false}
      />,
    )
    expect(item(html, "tool-constructor")).toContain('data-status="unchecked"')
    expect(markOf(html, "tool-constructor")).toBe("dot text-muted-foreground")
    expect(markOf(html, "tool-git")).toBe("check text-success")
  })

  it("draws the list's descriptions and install hints as markdown where the window has a tree, by their place in the list", () => {
    const html = drawn(
      FAILED,
      {},
      {
        "yaml.1.description": <em>Runs the plan.</em>,
        "yaml.1.install": <a href="https://opentofu.org/">Install OpenTofu</a>,
        "yaml.3.description": <strong>Either CLI.</strong>,
      },
      { findings: FOUND },
    )
    expect(item(html, "tool-tofu")).toContain(
      '<div class="text-sm text-muted-foreground"><em>Runs the plan.</em></div>',
    )
    expect(item(html, "tool-tofu")).toContain(
      'Install: <a href="https://opentofu.org/">Install OpenTofu</a>',
    )
    expect(item(html, "any-of-gh-glab")).toContain(
      '<div class="text-sm text-muted-foreground"><strong>Either CLI.</strong></div>',
    )
    // A text with no tree is drawn as written.
    expect(text(drawn(FAILED, {}, {}, { findings: FOUND }))).toContain("Runs the plan.")
  })

  it("says below the tools when PATH couldn't be read again before the check, once it has ended, and not in instruction mode", () => {
    const words =
      "Runbooks couldn't read PATH again from your login shell: /bin/zsh didn't finish within 10 seconds. The check used the PATH from before."
    const notRead = { ...FOUND, pathNotRead: words }
    const html = drawn(FAILED, {}, {}, { findings: notRead })
    expect(html).toContain(
      `<p class="m-0 text-sm text-warning">${words.replaceAll("'", "&#x27;")}</p>`,
    )
    // After the list, so the list stays where it is.
    expect(html.indexOf('text-warning">Runbooks')).toBeGreaterThan(html.lastIndexOf("</ul>"))
    expect(drawn(FAILED, {}, {}, { findings: FOUND })).not.toContain("PATH from before")
    expect(drawn(undefined, {}, {}, { findings: notRead, instructionMode: true })).not.toContain(
      "PATH from before",
    )
  })

  it("keeps the message's line before a run, empty, so the list doesn't move", () => {
    expect(drawn({ _tag: "Idle" })).toStartWith(
      '<div class="mb-3 grid gap-3"><p class="m-0 min-h-lh text-sm font-semibold" aria-live="polite"></p>',
    )
  })
})
