import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Schema } from "effect"
import type { ReactElement, ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { BlockStatus } from "@runbooks/blocks-core/status"
import { markedOneLine } from "@runbooks/core/document/invisible"
import { codePointName, FieldView, MAX_SHELL_WORD, shellPathFor } from "@runbooks/core/protocol"
import { installClipboard, installDom } from "@runbooks/ui/test-dom"
import type { CloneFindings } from "./findings.ts"

const uninstall = installDom()
afterAll(uninstall)
const { GitCloneView } = await import("./View.tsx")
const { PathCopyingContext } = await import("@runbooks/ui/copy-path")
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
afterEach(cleanup)

const copyAsWritten = async (button: HTMLElement) => {
  fireEvent.contextMenu(button)
  await act(async () => void fireEvent.click(screen.getByRole("menuitem", { name: "Copy path" })))
}

const status = Schema.decodeUnknownSync(BlockStatus)
const DONE = status({ _tag: "Done", outcome: "success" })
const FOUND = { files: 13, path: "/work/s1/target-repo", inWorkingFolder: "target-repo" }
const REMOTE = "https://git.example.com/acme/infra.git"
const LOCAL_FOUND = { ...FOUND, local: { remote: REMOTE } }
const LOCAL_WITHOUT_REMOTE = { ...FOUND, local: {} }
const MARKDOWN = "<p>Clone the repository.</p>"

const inTheApp = (view: ReactNode) => (
  <PathCopyingContext value={(path) => shellPathFor("linux", path)}>{view}</PathCopyingContext>
)

const oneLine = (text: string) =>
  text.replace(/[\u202E\t\n]/gu, (found) => `‹${codePointName(found.codePointAt(0) ?? 0)}›`)

const drawn = (shown: BlockStatus | undefined, findings: CloneFindings | undefined) =>
  renderToStaticMarkup(
    inTheApp(
      <GitCloneView
        status={shown}
        oneLine={oneLine}
        instructionMode={false}
        act={() => {}}
        lookup={() => () => {}}
        slot={() => null}
        {...(findings === undefined ? {} : { findings })}
      >
        <p>Clone the repository.</p>
      </GitCloneView>,
    ),
  )

const lines = (markup: string) =>
  Array.from(markup.matchAll(/<p[^>]*>(.*?)<\/p>/g), ([, inner]) =>
    (inner ?? "").replace(/<[^>]+>/g, ""),
  )

describe("GitClone's view", () => {
  it("is given a one-line drawing that marks U+202E, a tab and a line break as the frame's does", () => {
    for (const text of ["a\u202Eb", "a\tb", "a\nb", "plain"])
      expect(oneLine(text)).toBe(markedOneLine(text).replaceAll("[", "‹").replaceAll("]", "›"))
  })

  it("draws its markdown, then a green summary once a clone is done: a check, Clone complete, how many files, and the local path in the working folder, the whole of it on hover and copied by its button", () => {
    const markup = drawn(DONE, FOUND)
    expect(markup.startsWith(MARKDOWN)).toBe(true)
    expect(markup).toContain(
      '<div role="status" class="mb-3 flex flex-col gap-2 rounded-md border border-success/30 bg-success-muted p-4">',
    )
    expect(lines(markup)).toEqual([
      "Clone the repository.",
      "Clone complete",
      "Downloaded 13 files",
      "Local path:session/target-repo",
    ])
    expect(markup).toContain('title="/work/s1/target-repo"')
    expect(markup).toContain('aria-label="Copy full path"')
    expect(markup.match(/<svg/g)).toHaveLength(3)
  })

  it("draws a panel for a local checkout, in the same green: a check, Using local checkout, how many files it tracks, its remote, and its path in the working folder, the whole of it on hover and copied by its button", () => {
    const markup = drawn(DONE, LOCAL_FOUND)
    expect(markup.startsWith(MARKDOWN)).toBe(true)
    expect(markup).toContain(
      '<div role="status" class="mb-3 flex flex-col gap-2 rounded-md border border-success/30 bg-success-muted p-4">',
    )
    expect(lines(markup)).toEqual([
      "Clone the repository.",
      "Using local checkout",
      "13 tracked files",
      `Remote: ${REMOTE}`,
      "Repository path:session/target-repo",
    ])
    expect(markup).toContain('title="/work/s1/target-repo"')
    expect(markup).toContain('aria-label="Copy full path"')
    expect(markup.match(/<svg/g)).toHaveLength(3)
    expect(markup).not.toContain("Clone complete")
    expect(markup).not.toContain("Downloaded")
    expect(markup).not.toContain("Local path:")
  })

  it("says a local checkout's one file as one, leaves out a count git didn't give, and its remote when it has none", () => {
    expect(lines(drawn(DONE, { ...LOCAL_FOUND, files: 1 }))).toContain("1 tracked file")
    const { files: _, ...uncounted } = LOCAL_FOUND
    expect(drawn(DONE, uncounted)).not.toContain("tracked")
    expect(lines(drawn(DONE, LOCAL_WITHOUT_REMOTE))).toEqual([
      "Clone the repository.",
      "Using local checkout",
      "13 tracked files",
      "Repository path:session/target-repo",
    ])
  })

  it("draws no Remote row when the remote is empty, as when it has none: a checkout whose origin has an empty URL gives an empty remote", () => {
    const shown = lines(drawn(DONE, { ...FOUND, local: { remote: "" } }))
    expect(shown).toEqual(lines(drawn(DONE, LOCAL_WITHOUT_REMOTE)))
    expect(shown.some((line) => line.startsWith("Remote:"))).toBe(false)
  })

  it("draws a local checkout's remote as the frame draws one line, and marks it in its tooltip, as its path is", () => {
    const remote = "https://git.example.com/ac\u202Eme/in\tfra.git"
    const markedRemote = { ...FOUND, local: { remote } }
    const markup = drawn(DONE, markedRemote)
    expect(markup).not.toMatch(/[\u202E\t\n]/u)
    expect(lines(markup)).toContain(
      "Remote: https://git.example.com/ac‹U+202E›me/in‹U+0009›fra.git",
    )
    expect(markup).toContain('title="https://git.example.com/ac[U+202E]me/in[U+0009]fra.git"')
  })

  it("shows the clone's whole path when it has no label in the working folder", () => {
    const { inWorkingFolder: _, ...unlabelled } = FOUND
    expect(lines(drawn(DONE, unlabelled))).toContain("Local path:/work/s1/target-repo")
  })

  it("draws the clone's path, labelled or whole, as the frame draws one line, and marks it in each tooltip", () => {
    const path = "/work/s1/ta\u202Erget\trepo\nx"
    const marked = "/work/s1/ta[U+202E]rget[U+0009]repo[U+000A]x"
    for (const [found, shown] of [
      [
        { path, inWorkingFolder: "ta\u202Erget\trepo\nx" },
        "session/ta‹U+202E›rget‹U+0009›repo‹U+000A›x",
      ],
      [{ path }, "/work/s1/ta‹U+202E›rget‹U+0009›repo‹U+000A›x"],
    ] as const) {
      const markup = drawn(DONE, found)
      expect(markup).not.toMatch(/[\u202E\t\n]/u)
      expect(lines(markup)).toContain(`Local path:${shown}`)
      expect(markup).toContain(`title="${marked}"`)
      expect(markup).toContain(`Can&#x27;t copy for a shell, as it holds U+202E`)
      expect(markup).toContain(`As written: ${marked}`)
    }
  })

  it("draws its summary's words in the green that reads at 4.5:1 on its surface (theme.test.ts), not the brighter one", () => {
    const markup = drawn(DONE, FOUND)
    expect(markup.match(/text-success-muted-foreground/g)).toHaveLength(5)
    expect(markup).not.toMatch(/text-success[" ]/)
  })

  it("says under the tracked files how many already had uncommitted changes, and nothing with none", () => {
    for (const [earlier, said] of [
      [
        3,
        "3 files already had uncommitted changes. Set them aside now if they shouldn&#x27;t go into a pull request.",
      ],
      [
        1,
        "1 file already had uncommitted changes. Set it aside now if it shouldn&#x27;t go into a pull request.",
      ],
    ] as const)
      expect(lines(drawn(DONE, { ...LOCAL_FOUND, earlier })).slice(2, 4)).toEqual([
        "13 tracked files",
        said,
      ])
    expect(drawn(DONE, LOCAL_FOUND)).not.toContain("uncommitted")
  })

  it("says one file as one, and leaves out a count git didn't give", () => {
    expect(lines(drawn(DONE, { ...FOUND, files: 1 }))).toContain("Downloaded 1 file")
    const { files: _, ...uncounted } = FOUND
    expect(drawn(DONE, uncounted)).not.toContain("Downloaded")
  })

  it("draws only its markdown before a clone, while one runs, after a failed one or one done with warnings, and when nothing was cloned", () => {
    for (const [shown, findings] of [
      [undefined, undefined],
      [status({ _tag: "Idle" }), undefined],
      [status({ _tag: "Running" }), undefined],
      [status({ _tag: "Failed", error: { _tag: "TaskFailed", message: "no" } }), FOUND],
      [status({ _tag: "Done", outcome: "warning" }), FOUND],
      [DONE, undefined],
    ] as const)
      expect(drawn(shown, findings)).toBe(MARKDOWN)
  })
})

describe("GitClone's copy button", () => {
  const copyButton = () => screen.getByRole("button", { name: "Copy full path" })

  it("puts the clone's real path on the clipboard from the menu's as-written item, each invisible character, tab and line break in it, not the marked text its tooltip shows, and copies nothing on a click, which a shell would take for keys", async () => {
    const written = installClipboard()
    const path = "/work/s1/ta\u202Erget\trepo\nx"
    render(
      inTheApp(
        <GitCloneView
          status={DONE}
          oneLine={oneLine}
          instructionMode={false}
          act={() => {}}
          lookup={() => () => {}}
          slot={() => null}
          findings={{ path }}
        >
          <p>Clone the repository.</p>
        </GitCloneView>,
      ),
    )
    expect(copyButton().title).toContain("[U+202E]")
    await act(async () => void fireEvent.click(copyButton()))
    expect(written).toEqual([])
    expect(screen.getByText(/^Not copied: it holds U\+202E/u)).toBeDefined()
    await copyAsWritten(copyButton())
    expect(written).toEqual([path])
  })

  it("puts the path as a shell reads it on the clipboard for a clone in the working folder, not the `session/` label the summary shows, and the path as written from the menu", async () => {
    const written = installClipboard()
    render(
      inTheApp(
        <GitCloneView
          status={DONE}
          oneLine={oneLine}
          instructionMode={false}
          act={() => {}}
          lookup={() => () => {}}
          slot={() => null}
          findings={FOUND}
        >
          <p>Clone the repository.</p>
        </GitCloneView>,
      ),
    )
    await act(async () => void fireEvent.click(copyButton()))
    expect(written).toEqual([FOUND.path])
    await copyAsWritten(copyButton())
    expect(written).toEqual([FOUND.path, FOUND.path])
  })

  it("quotes the clone's path for a shell when it holds a space", async () => {
    const written = installClipboard()
    render(
      inTheApp(
        <GitCloneView
          status={DONE}
          oneLine={oneLine}
          instructionMode={false}
          act={() => {}}
          lookup={() => () => {}}
          slot={() => null}
          findings={{ path: "/work/s1/my repo" }}
        >
          <p>Clone the repository.</p>
        </GitCloneView>,
      ),
    )
    await act(async () => void fireEvent.click(copyButton()))
    expect(written).toEqual(["'/work/s1/my repo'"])
    await copyAsWritten(copyButton())
    expect(written).toEqual(["'/work/s1/my repo'", "/work/s1/my repo"])
  })
})

describe("GitClone's destination under Local Path", () => {
  const SESSION_FOLDER = "/work/sessions/s1"

  const field = (name: string, value: string | undefined, unresolved: ReadonlyArray<string> = []) =>
    Schema.decodeUnknownSync(FieldView)({
      name,
      type: "string",
      description: { type: "root", children: [] },
      required: false,
      sensitive: false,
      validations: [],
      reviewed: false,
      linkedDefault: false,
      unresolved,
      ...(value === undefined ? {} : { value: { _tag: "Shown", value } }),
    })

  const form = (
    localPath: string | undefined,
    gitUrl: string,
    more: {
      readonly sessionFolder?: string | null
      readonly unresolved?: ReadonlyArray<string>
    } = {},
    draw: (tree: ReactElement) => unknown = render,
  ) => {
    const sessionFolder = more.sessionFolder === undefined ? SESSION_FOLDER : more.sessionFolder
    draw(
      inTheApp(
        <GitCloneView
          status={status({ _tag: "Idle" })}
          oneLine={oneLine}
          instructionMode={false}
          act={() => {}}
          lookup={() => () => {}}
          slot={(name, { node }) => <div data-testid={`slot-${name}`}>{node}</div>}
          fields={[field("localPath", localPath, more.unresolved), field("gitUrl", gitUrl)]}
          {...(sessionFolder === null ? {} : { sessionFolder })}
        />,
      ),
    )
    return screen.queryByTestId("slot-localPath")
  }

  it("says where the clone will go, as session/<Local Path>, the whole path on hover, and copies the whole path", async () => {
    const written = installClipboard()
    const under = form("infra-live", "https://github.com/acme/infra.git")
    expect(under?.textContent).toBe("session/infra-live")
    expect(under?.querySelector("code")?.title).toBe("/work/sessions/s1/infra-live")
    await act(
      async () => void fireEvent.click(screen.getByRole("button", { name: "Copy full path" })),
    )
    expect(written).toEqual(["/work/sessions/s1/infra-live"])
  })

  it("names the folder for the repository when Local Path is empty, or holds nothing yet, as a field with no default does before it is typed in", () => {
    for (const localPath of ["", undefined]) {
      const under = form(localPath, "https://github.com/acme/infra.git")
      expect(under?.textContent).toBe("session/infra")
      expect(under?.querySelector("code")?.title).toBe("/work/sessions/s1/infra")
      cleanup()
    }
  })

  it("draws nothing before the window has read the session's folder, with no Local Path and no Git URL, or while a field waits for an output", () => {
    expect(form("infra", "", { sessionFolder: null })).toBeNull()
    cleanup()
    expect(form("", "")).toBeNull()
    cleanup()
    expect(
      form("infra", "https://github.com/acme/infra.git", { unresolved: ["an output"] }),
    ).toBeNull()
  })

  it("draws nothing for a folder the run refuses", () => {
    for (const refused of ["../infra", "/tmp/infra", ".", "infra/.git"]) {
      expect(form(refused, "https://github.com/acme/infra.git")).toBeNull()
      cleanup()
    }
    const { rerender } = render(<></>)
    const url = "https://github.com/acme/infra.git"
    expect(form("infra-live", url, {}, rerender)).not.toBeNull()
    expect(form("../infra", url, {}, rerender)).toBeNull()
  })

  it("cuts the label and both tooltips at MAX_SHELL_WORD, however long Local Path is, and copies the whole path", async () => {
    const written = installClipboard()
    const names = "a/".repeat(500_000)
    const under = form(names, "")
    const code = under?.querySelector("code")
    const button = screen.getByRole("button", { name: "Copy full path" })
    expect(code?.title.length).toBe(MAX_SHELL_WORD)
    expect(code?.title.endsWith("…")).toBe(true)
    expect(button.title.endsWith(`As written: ${code?.title}`)).toBe(true)
    expect(under?.textContent?.length).toBe(MAX_SHELL_WORD)
    expect(under?.textContent?.endsWith("…")).toBe(true)
    await act(async () => void fireEvent.click(button))
    expect(written).toEqual([])
    await copyAsWritten(button)
    expect(written).toEqual([`${SESSION_FOLDER}/${names.slice(0, -1)}`])
  })

  it("draws a path that fits whole, with no cut", () => {
    const fits = `${"a/".repeat(1_000)}infra`
    const under = form(fits, "")
    expect(under?.textContent).toBe(`session/${fits}`)
    expect(under?.querySelector("code")?.title).toBe(`${SESSION_FOLDER}/${fits}`)
  })

  it("draws the label as the frame draws one line, marks the tooltip, and copies the real path", async () => {
    const written = installClipboard()
    const under = form("in\u202Efra\tlive", "")
    expect(under?.innerHTML).not.toMatch(/[\u202E\t]/u)
    expect(under?.textContent).toBe("session/in‹U+202E›fra‹U+0009›live")
    expect(under?.querySelector("code")?.title).toBe("/work/sessions/s1/in[U+202E]fra[U+0009]live")
    await copyAsWritten(screen.getByRole("button", { name: "Copy full path" }))
    expect(written).toEqual(["/work/sessions/s1/in\u202Efra\tlive"])
  })
})
