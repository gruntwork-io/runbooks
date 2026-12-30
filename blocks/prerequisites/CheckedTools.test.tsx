import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { shellPathFor } from "@runbooks/core/protocol"
import { installClipboard, installDom } from "@runbooks/ui/test-dom"
import { groupsOf } from "./groups.ts"
import { CheckFindings as Findings } from "./results.ts"
import { ToolListYaml } from "./toolList.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen, within } = await import("@testing-library/react")
const { PathCopyingContext } = await import("@runbooks/ui/copy-path")
const { CheckedTools } = await import("./CheckedTools.tsx")
afterEach(cleanup)

const listOf = (tools: ReadonlyArray<unknown>) => Schema.decodeUnknownSync(ToolListYaml)({ tools })

const found = (tools: unknown) => Schema.decodeUnknownSync(Findings)({ tools })

const LIST = listOf([
  "git",
  { name: "tofu", version: ">= 1.6", install: "brew install opentofu" },
  { name: "bash", versionArgs: ["--version"], optional: true },
  { anyOf: ["gh", { name: "glab", version: ">= 1.40" }], optional: true },
])

const TOOLS = {
  git: { status: "found", path: "/usr/bin/git" },
  tofu: { status: "wrongVersion", path: "/opt/bin/tofu", version: "1.5.7" },
  bash: { status: "broken", path: "/bin/bash", error: '"bash --version" exited with code 2.' },
  gh: { status: "missing" },
  glab: { status: "found", path: "/opt/bin/glab", version: "1.41.0" },
}

function Drawn({
  list = LIST,
  findings = found(TOOLS),
  sessionFolder,
  running = false,
  earlier = false,
  opened = false,
  onToggle = () => {},
}: {
  readonly list?: typeof LIST
  readonly findings?: typeof Findings.Type
  readonly sessionFolder?: string
  readonly running?: boolean
  readonly earlier?: boolean
  readonly opened?: boolean
  readonly onToggle?: () => void
}) {
  const groups = groupsOf(list, findings, sessionFolder)
  if (groups === undefined) throw new Error("The findings don't cover the list.")
  return (
    <PathCopyingContext value={(path) => shellPathFor("darwin", path)}>
      <CheckedTools
        groups={groups}
        rows="tools"
        markdown={{}}
        running={running}
        earlier={earlier}
        opened={opened}
        onToggle={onToggle}
      />
    </PathCopyingContext>
  )
}

const item = (id: string) => screen.getByTestId(id)
const textOf = (id: string) => item(id).textContent ?? ""
const statusOf = (id: string) => item(id).getAttribute("data-status")

const signOf = (id: string) => {
  const own = item(id).querySelector("svg")?.getAttribute("class") ?? ""
  const sign = /lucide-([a-z]+) .* (text-[a-z-]+)$/.exec(own)
  return sign === null ? undefined : `${sign[1]} ${sign[2]}`
}

const headings = () =>
  screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent)

describe("the tools after a check", () => {
  it("sorts and marks each tool from what the check found, with a failed tool's words, path and what it printed", () => {
    render(<Drawn opened />)
    expect(headings()).toEqual(["Fix these", "You can do without", "Nothing to do"])
    const ids = ["tool-tofu", "tool-bash", "tool-git", "tool-gh", "tool-glab"]
    expect(ids.map(signOf)).toEqual([
      "x text-destructive",
      "x text-muted-foreground",
      "check text-success-muted-foreground",
      "minus text-muted-foreground",
      "check text-success-muted-foreground",
    ])
    expect(ids.map(statusOf)).toEqual(["wrongVersion", "broken", "found", "notNeeded", "found"])
    expect(textOf("tool-git")).toBe("gitFound, not run/usr/bin/git")
    expect(textOf("tool-tofu")).toContain("needs >= 1.6")
    expect(textOf("tool-tofu")).toContain(
      "Wrong version: you have 1.5.7, and this runbook needs >= 1.6./opt/bin/tofu",
    )
    expect(textOf("install-tofu")).toBe("The runbook's install hint: brew install opentofu")
    expect(textOf("tool-bash")).toContain("Installed, but it doesn't run./bin/bash")
    expect(textOf("tool-error-bash")).toBe('"bash --version" exited with code 2.')
    expect(textOf("tool-glab")).toBe("glabOK: 1.41.0/opt/bin/glab")
  })

  it("marks an anyOf list it found none of as the list's problem, each tool a problem too: a failure, or muted when it is optional", () => {
    const findings = found({ gh: { status: "missing" }, glab: { status: "missing" } })
    const marks = (optional: boolean) => {
      const list = listOf([{ anyOf: ["gh", "glab"], optional }])
      render(<Drawn list={list} findings={findings} />)
      expect(statusOf("any-of-gh-glab")).toBe("unmet")
      const signs = ["any-of-gh-glab", "tool-gh", "tool-glab"].map(signOf)
      expect(textOf("tool-gh")).toContain("Not found.")
      cleanup()
      return signs
    }
    expect(marks(true)).toEqual(Array(3).fill("x text-muted-foreground"))
    expect(marks(false)).toEqual(Array(3).fill("x text-destructive"))
  })

  it("shows no problem of a tool its anyOf list doesn't need: no install hint and no error, and why", () => {
    const list = listOf([
      { anyOf: [{ name: "gh", versionArgs: ["--version"], install: "brew install gh" }, "glab"] },
    ])
    const findings = found({
      gh: { status: "broken", path: "/opt/bin/gh", error: "gh: shim has no version" },
      glab: { status: "found", path: "/opt/bin/glab" },
    })
    render(<Drawn list={list} findings={findings} />)
    expect(signOf("tool-gh")).toBe("minus text-muted-foreground")
    expect(textOf("tool-gh")).toBe("ghNot needed, because glab was found.")
    expect(screen.queryByTestId("tool-error-gh")).toBeNull()
    expect(screen.queryByTestId("install-gh")).toBeNull()
  })

  it("has no button when nothing is to fix, and lists what passed", () => {
    render(<Drawn list={listOf(["git"])} />)
    expect(headings()).toEqual(["Nothing to do"])
    expect(screen.queryByRole("button")).toBeNull()
    expect(
      within(screen.getByRole("list", { name: "Nothing to do" })).getByTestId("tool-git"),
    ).toBeDefined()
  })

  it("closes Nothing to do behind a button that names the passed tools when a tool is to fix, and opens it on a press", () => {
    let presses = 0
    const onToggle = () => {
      presses += 1
    }
    const { rerender } = render(<Drawn onToggle={onToggle} />)
    const button = screen.getByRole("button", { name: "Nothing to do git, glab" })
    expect(button.getAttribute("aria-expanded")).toBe("false")
    expect(screen.queryByRole("list", { name: "Nothing to do" })).toBeNull()
    fireEvent.click(button)
    expect(presses).toBe(1)
    rerender(<Drawn opened onToggle={onToggle} />)
    const open = screen.getByRole("button", { name: "Nothing to do" })
    expect(open.getAttribute("aria-expanded")).toBe("true")
    expect(screen.getByRole("list", { name: "Nothing to do" })).toBeDefined()
  })

  it("hides every sign from a screen reader, and says OK for a tool it ran", () => {
    const findings = found({ ...TOOLS, bash: { status: "found", path: "/bin/bash" } })
    render(<Drawn findings={findings} opened />)
    const signs = Array.from(screen.getByTestId("checked-tools").querySelectorAll("svg"))
    expect(signs.length).toBe(6)
    expect(signs.map((sign) => sign.getAttribute("aria-hidden"))).toEqual(Array(6).fill("true"))
    expect(textOf("tool-bash")).toBe("bashOK: It runs/bin/bash")
  })

  it("shows what a tool printed as text, never as Markdown, each invisible character marked, and says the log has more only when it has", () => {
    const list = listOf([{ name: "sh", versionArgs: ["--version"] }])
    const printed = (more?: true) =>
      found({
        sh: {
          status: "unknownVersion",
          path: "/bin/sh",
          printed: "**a**\u202E",
          ...(more && { more }),
        },
      })
    const { rerender } = render(<Drawn list={list} findings={printed()} />)
    const box = item("tool-error-sh")
    expect(box.textContent).toBe("**a**[U+202E]")
    expect(box.childElementCount).toBe(0)
    expect(box.className).toContain("[overflow-wrap:anywhere]")
    expect(textOf("tool-sh")).not.toContain("The log has more.")
    rerender(<Drawn list={list} findings={printed(true)} />)
    expect(textOf("tool-sh")).toContain("The log has more.")
  })

  it("draws the path a tool was found at as one line with each invisible character marked, and a path past Linux's longest cut", () => {
    const at = (path: string) => found({ git: { status: "found", path } })
    const list = listOf(["git"])
    const { rerender } = render(<Drawn list={list} findings={at("/opt/a\u202Eb\nc/git")} />)
    const path = screen.getByText("/opt/a[U+202E]b[U+000A]c/git")
    expect(path.className).toContain("[overflow-wrap:anywhere]")
    expect(item("tool-git").innerHTML).not.toMatch(/[\u202E\n]c\/git/u)
    rerender(<Drawn list={list} findings={at(`/${"d".repeat(1_000_000)}`)} />)
    expect(item("tool-git").innerHTML.length).toBeLessThan(10_000)
    expect(textOf("tool-git")).toContain(`${"d".repeat(4_000)}…`)
  })

  it("gives a row to land on to what is to fix only", () => {
    const row = (id: string) =>
      ["id", "tabindex", "aria-label"].map((name) => item(id).getAttribute(name))
    const none = (id: string) => [id, null, null]
    render(<Drawn opened />)
    expect(row("tool-tofu")).toEqual(["tools-1", "-1", "tofu (wrong version)"])
    expect(["tool-git", "tool-bash", "tool-gh", "tool-glab"].map(row)).toEqual(
      ["tools-0", "tools-2", "tools-3-0", "tools-3-1"].map(none),
    )
    cleanup()
    const findings = found({ gh: { status: "missing" }, glab: { status: "missing" } })
    render(<Drawn list={listOf([{ anyOf: ["gh", "glab"] }])} findings={findings} />)
    expect(row("any-of-gh-glab")).toEqual(["tools-0", "-1", "either gh or glab"])
    expect(["tool-gh", "tool-glab"].map(row)).toEqual(["tools-0-0", "tools-0-1"].map(none))
  })

  it("says the results are earlier ones while they are, and is busy while the check runs", () => {
    const marks = () =>
      ["data-earlier", "aria-busy"].map((name) => item("checked-tools").getAttribute(name))
    const { rerender } = render(<Drawn />)
    expect(marks()).toEqual([null, null])
    rerender(<Drawn earlier running />)
    expect(marks()).toEqual(["true", "true"])
    rerender(<Drawn earlier />)
    expect(marks()).toEqual(["true", null])
  })
})

describe("the button that copies the folder a version manager picks by", () => {
  const press = async (folder: string) => {
    const findings = found({
      ...TOOLS,
      tofu: { status: "wrongVersion", path: "/home/a/.asdf/shims/tofu", version: "1.5.7" },
    })
    render(<Drawn findings={findings} sessionFolder={folder} earlier running />)
    const button = screen.getByRole("button", { name: "Copy Session Folder Path" })
    await act(async () => void fireEvent.click(button))
    return button
  }

  it("copies it quoted for a shell and says Copied", async () => {
    const written = installClipboard()
    const button = await press("/a b")
    expect(written).toEqual(["'/a b'"])
    expect(button.textContent).toBe("Copied")
    expect(screen.getByRole("status").textContent).toBe("Copied")
  })

  it("copies nothing a shell can't take, and says why", async () => {
    const written = installClipboard()
    const button = await press("/a\u202Eb")
    expect(written).toEqual([])
    expect(button.textContent).toBe("Copy Session Folder Path")
    expect(screen.getByRole("status").textContent).toStartWith(" Not copied: it ")
  })

  it("says why the clipboard took nothing", async () => {
    installClipboard(() => Promise.reject(new Error("denied")))
    await press("/a b")
    expect(screen.getByRole("status").textContent).toBe(" Not copied: denied")
  })
})
