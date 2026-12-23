import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Schema } from "effect"
import type { ViewRequest } from "@runbooks/blocks/viewMap"
import {
  BlockId,
  NEXT_FILE_UNREADABLE,
  NextFiles,
  NextFilesVersion,
  Settings,
} from "@runbooks/core/protocol"
import { type Following, FollowingContext } from "../following.ts"
import { makeNotKeptStore } from "../hidden.ts"
import { makeLiveStore } from "../live.ts"
import { NO_NEXT_FILES } from "../nextFiles.ts"
import { makeReloadingStore } from "../reload.ts"
import { NO_SCRIPT_FILES } from "../scriptFiles.ts"
import { NO_SESSION_FOLDER } from "../sessionFolder.ts"
import { makeSettingsStore } from "../settings.ts"
import { installDom } from "../testDom.ts"
import { makeTrustingStore } from "../trust.ts"
import { PendingContext } from "./pendingStore.ts"
import type { PendingGroup } from "./pendingText.ts"

const uninstall = installDom()
afterAll(uninstall)
const { PendingTab } = await import("./pending.tsx")
const { cleanup, render, screen, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
afterEach(cleanup)

const V1 = Schema.decodeSync(NextFilesVersion)("1".repeat(32))
const VPC = Schema.decodeSync(BlockId)("vpc")
const FOLDER = "/work/s1/generated/vpc"
const ROOT = "/work/s1/generated"
const OVERRIDE = String.fromCodePoint(0x202e)

const SETTINGS = Schema.decodeUnknownSync(Settings)({
  theme: "system",
  instructionMode: false,
  runbookWidth: null,
  askAboutGeneratedFiles: true,
  autoAccept: true,
  editedFiles: "template",
  caBundleFile: null,
  proxy: null,
  agentAccess: false,
  confirmAgentRuns: true,
  hiddenInRunbooks: [],
})

const lines = (
  ...given: ReadonlyArray<readonly ["deletion" | "addition" | "context", string]>
) => ({
  _tag: "Lines",
  lines: given.map(([kind, text]) => ({ kind, text })),
})

const MAIN_TF = {
  path: "main.tf",
  change: "modified",
  additions: 1,
  deletions: 1,
  diff: lines(["deletion", 'name = "mine"'], ["addition", 'name = "edge"'], ["context", "cidr"]),
}
const PROD = {
  path: "prod.tfvars",
  change: "created",
  additions: 1,
  deletions: 0,
  diff: lines(["addition", "env"]),
}
const OLD = {
  path: "old.tf",
  change: "deleted",
  additions: 0,
  deletions: 1,
  diff: lines(["deletion", "gone"]),
}

const nextOf = (
  files: ReadonlyArray<Record<string, unknown>>,
  more: Record<string, unknown> = {},
): NextFiles => {
  const count = (name: string, listed: (file: Record<string, unknown>) => boolean) => {
    const found = files.filter(listed).length
    return found === 0 ? {} : { [name]: found }
  }
  return Schema.decodeUnknownSync(NextFiles)({
    version: V1,
    folder: FOLDER,
    files,
    total: files.length,
    ...count("edited", (file) => file.edited !== undefined),
    ...count("held", (file) => file.state === "held"),
    ...count("kept", (file) => file.state === "kept"),
    ...more,
  })
}

interface Drawn {
  readonly asked: ViewRequest[]
}

const following = (
  settings: Partial<Settings>,
  asked: ViewRequest[],
  answer: (request: ViewRequest) => string | undefined,
  instructionMode: boolean | undefined,
): Following => {
  const live = makeLiveStore()
  live.set({
    blocks: new Map(),
    shown: new Map(),
    ...(instructionMode === undefined ? {} : { instructionMode }),
  })
  return {
    live,
    settings: makeSettingsStore({ ...SETTINGS, ...settings }),
    trusting: makeTrustingStore(),
    reloading: makeReloadingStore(),
    scriptFiles: NO_SCRIPT_FILES,
    sessionFolder: NO_SESSION_FOLDER,
    nextFiles: NO_NEXT_FILES,
    act: (_block, request) =>
      Effect.sync(() => {
        asked.push(request)
        return answer(request)
      }),
    enterOutput: () => Effect.succeed(undefined),
    markDone: () => Effect.succeed(undefined),
    tick: () => Effect.void,
    enter: () => Effect.succeed({ said: undefined, sequence: undefined }),
    resolve: () => Effect.succeed(undefined),
    trust: () => Effect.void,
    forgetTrust: () => Effect.void,
    reload: () => Effect.void,
    reloadRunbook: () => {},
    hide: () => Effect.void,
    notKept: makeNotKeptStore(),
    keepWidth: () => Effect.void,
    pickPath: () => Effect.succeed({ _tag: "Cancelled" }),
    previewMarkdown: () =>
      Effect.succeed({ _tag: "Failed", said: "Couldn't preview: No engine answers previews." }),
    lookup: () => Effect.succeed({ _tag: "Failed", said: "No engine answers lookups." }),
  }
}

const draw = (
  next: NextFiles,
  {
    settings = {},
    roots = [ROOT],
    answer = () => undefined,
    instructionMode,
  }: {
    readonly settings?: Partial<Settings>
    readonly roots?: ReadonlyArray<string>
    readonly answer?: (request: ViewRequest) => string | undefined
    readonly instructionMode?: boolean
  } = {},
): Drawn => {
  const asked: ViewRequest[] = []
  const groups: ReadonlyArray<PendingGroup> = [{ block: VPC, title: "The VPC", next }]
  render(
    <FollowingContext value={following(settings, asked, answer, instructionMode)}>
      <PendingContext value={groups}>
        <PendingTab roots={roots} />
      </PendingContext>
    </FollowingContext>,
  )
  return { asked }
}

const group = () => screen.getByRole("region", { name: "Pending in The VPC" })
const entry = (path: string) => screen.getByTestId(`pending-file-vpc-${path}`)
const statusLine = () => group().querySelector(".pending-status")?.textContent
const why = () => group().querySelector(".pending-why")?.textContent
const noteOf = (path: string) => entry(path).querySelector(".pending-file-note")?.textContent
const buttonsOf = (path: string) =>
  within(entry(path))
    .queryAllByRole("button")
    .map((button) => button.textContent)
    .filter((name) => name !== null && !name.startsWith(path))
const badges = () =>
  Array.from(
    group().querySelectorAll(".pending-tag[data-tone='held'], .pending-mark"),
    (badge) => badge.textContent,
  )
const sides = (path: string) =>
  Array.from(entry(path).querySelectorAll(".pending-side"), (side) => [
    side.getAttribute("data-side"),
    Array.from(
      side.querySelectorAll("li"),
      (line) =>
        `${line.hasAttribute("data-differs") ? "*" : ""}${line.querySelector(".pending-text")?.textContent}`,
    ),
  ])

describe("the Pending tab", () => {
  it("says nothing waits when no block has changes to write or files held", () => {
    draw(nextOf([{ ...MAIN_TF, edited: "changed", state: "kept" }], { kept: 1 }))
    expect(screen.getByRole("status").textContent).toBe(
      "Nothing waits. Changes a block has not written yet, and files held for you, appear here.",
    )
  })

  it("says why a block's changes wait, and Accept all runs it at the version shown, as Accept writes only its file", async () => {
    const user = userEvent.setup()
    const { asked } = draw(nextOf([PROD, OLD], { waits: "autoAcceptOff" }), {
      settings: { autoAccept: false },
    })
    expect(why()).toBe("Auto-accept is off, so the template's changes wait for you.Accept all")
    expect(statusLine()).toBe("2 changes wait")
    expect(badges()).toEqual(["D", "A"])
    expect([noteOf("prod.tfvars"), noteOf("old.tf")]).toEqual([
      "The template adds this file.",
      "The template removes this file.",
    ])
    expect(buttonsOf("prod.tfvars")).toEqual(["Accept"])
    await user.click(within(entry("prod.tfvars")).getByRole("button", { name: "Accept" }))
    await user.click(within(group()).getByRole("button", { name: "Accept all" }))
    expect(asked).toEqual([
      { _tag: "AcceptNextFiles", nextFilesVersion: V1, files: ["prod.tfvars"] },
      { _tag: "RunBlock", nextFilesVersion: V1 },
    ])
  })

  it("says what Accept all does to a file the person changed under Always use the template's", () => {
    draw(nextOf([{ ...MAIN_TF, edited: "changed" }], { waits: "agentChange" }))
    expect(statusLine()).toBe(
      "1 change waits · an agent's change never writes until you accept it. Accept all writes the template's files over main.tf, which you changed",
    )
    expect(noteOf("main.tf")).toBe("You changed it. Accept writes the template's file over it.")
    expect(buttonsOf("main.tf")).toEqual(["Accept"])
  })

  it("shows a held file's side above the template's, with Keep my file and Use the template's file", async () => {
    const user = userEvent.setup()
    const { asked } = draw(nextOf([{ ...MAIN_TF, edited: "changed", state: "held" }]), {
      settings: { editedFiles: "ask" },
    })
    expect(why()).toBeUndefined()
    expect(statusLine()).toBe("1 file held · you changed it since the block wrote it")
    expect(badges()).toEqual(["Held"])
    expect(noteOf("main.tf")).toBe("1 line differs.")
    expect(sides("main.tf")).toEqual([
      ["yours", ['*name = "mine"', "cidr"]],
      ["template", ['*name = "edge"', "cidr"]],
    ])
    expect(buttonsOf("main.tf")).toEqual(["Keep my file", "Use the template's file"])
    await user.click(screen.getByRole("button", { name: "Keep my file" }))
    await user.click(screen.getByRole("button", { name: "Use the template's file" }))
    expect(asked).toEqual([
      { _tag: "KeepNextFiles", nextFilesVersion: V1, files: ["main.tf"] },
      { _tag: "AcceptNextFiles", nextFilesVersion: V1, files: ["main.tf"] },
    ])
  })

  it("marks a file Ask me would hold, and says Accept all holds it", () => {
    draw(nextOf([{ ...MAIN_TF, edited: "changed" }, PROD], { waits: "autoAcceptOff" }), {
      settings: { editedFiles: "ask", autoAccept: false },
    })
    expect(badges()).toEqual(["Will be held", "A"])
    expect(noteOf("main.tf")).toBe("You changed it. Accept all holds it for you.")
    expect(why()).toBe("Auto-accept is off, so the template's changes wait for you.Accept all")
  })

  it("offers Remove it for a held file the template no longer makes, showing the person's lines and no template side", async () => {
    const user = userEvent.setup()
    const { asked } = draw(nextOf([{ ...OLD, edited: "changed", state: "held" }]), {
      settings: { editedFiles: "ask" },
    })
    expect(noteOf("old.tf")).toBe("You changed it, and the template no longer makes it.")
    expect(sides("old.tf")).toEqual([["yours", ["gone"]]])
    expect(entry("old.tf").querySelector(".pending-missing")?.textContent).toBe(
      "The template's: no file. It no longer makes old.tf, so using the template's removes it.",
    )
    await user.click(screen.getByRole("button", { name: "Remove it, as the template does" }))
    expect(asked).toEqual([{ _tag: "AcceptNextFiles", nextFilesVersion: V1, files: ["old.tf"] }])
  })

  it("says a held file the person deleted has no side of theirs, with both buttons", () => {
    draw(
      nextOf([
        {
          ...PROD,
          path: "gone.tf",
          change: "created",
          edited: "deleted",
          state: "held",
        },
      ]),
      { settings: { editedFiles: "ask" } },
    )
    expect(noteOf("gone.tf")).toBe("You deleted it.")
    expect(entry("gone.tf").querySelector(".pending-missing")?.textContent).toBe(
      "Yours: no file. You deleted it.",
    )
    expect(sides("gone.tf")).toEqual([["template", ["*env"]]])
    expect(buttonsOf("gone.tf")).toEqual(["Keep my file", "Use the template's file"])
  })

  it("says why it can't show how a held file it can't read differs, with no note", () => {
    draw(
      nextOf([
        {
          ...MAIN_TF,
          diff: { _tag: "Unreadable", reason: "Permission denied." },
          edited: "changed",
          state: "held",
        },
      ]),
      { settings: { editedFiles: "ask" } },
    )
    expect(statusLine()).toBe("1 file held · Runbooks can't read it")
    expect(noteOf("main.tf")).toBeUndefined()
    expect(entry("main.tf").querySelector(".pending-unreadable")?.textContent).toBe(
      "Runbooks can't read this file (permission denied), so it can't show how it differs.",
    )
  })

  it.each([
    ["permission denied", NEXT_FILE_UNREADABLE.permissionDenied, " (permission denied)"],
    ["not a file", NEXT_FILE_UNREADABLE.notAFile, " (it is not a file)"],
    ["outside its folder", NEXT_FILE_UNREADABLE.outsideItsFolder, " (it leads outside its folder)"],
    ["not read", NEXT_FILE_UNREADABLE.notRead, ""],
  ])("words why a held file can't be read, %s, in words of its own or none", (_, reason, cause) => {
    draw(
      nextOf([
        { ...MAIN_TF, diff: { _tag: "Unreadable", reason }, edited: "changed", state: "held" },
      ]),
      { settings: { editedFiles: "ask" } },
    )
    expect(entry("main.tf").querySelector(".pending-unreadable")?.textContent).toBe(
      `Runbooks can't read this file${cause}, so it can't show how it differs.`,
    )
  })

  it("offers Use the template's for all with two held files, sending every held path, and says why the engine refused it", async () => {
    const user = userEvent.setup()
    const refused = "main.tf isn't among the changes any more: the files changed since you looked."
    const { asked } = draw(
      nextOf([
        { ...MAIN_TF, edited: "changed", state: "held" },
        { ...PROD, path: "b.tf", change: "modified", edited: "wasThere", state: "held" },
      ]),
      {
        settings: { editedFiles: "ask" },
        answer: (request) => (request._tag === "AcceptNextFiles" ? refused : undefined),
      },
    )
    expect(statusLine()).toBe("2 files held · each is not as the block last wrote it")
    await user.click(screen.getByRole("button", { name: "Use the template's for all" }))
    expect(asked).toEqual([
      { _tag: "AcceptNextFiles", nextFilesVersion: V1, files: ["main.tf", "b.tf"] },
    ])
    expect(within(group()).getByRole("alert").textContent).toBe(refused)
  })

  it("offers no Use the template's for all with one held file", () => {
    draw(nextOf([{ ...MAIN_TF, edited: "changed", state: "held" }]), {
      settings: { editedFiles: "ask" },
    })
    expect(screen.queryByRole("button", { name: "Use the template's for all" })).toBeNull()
  })

  it("puts Use the template's for all in Accept all's place when only files Ask me holds wait", () => {
    draw(
      nextOf(
        [
          { ...MAIN_TF, edited: "changed" },
          { ...PROD, path: "b.tf", change: "modified", edited: "changed" },
        ],
        { waits: "autoAcceptOff" },
      ),
      { settings: { editedFiles: "ask", autoAccept: false } },
    )
    expect(why()).toBe("Auto-accept is off, so the template's changes wait for you.")
    expect(screen.getByRole("button", { name: "Use the template's for all" })).toBeDefined()
  })

  it("writes nothing in instruction mode: no Accept all, Accept or Use the template's, and Keep my file stays", async () => {
    const user = userEvent.setup()
    const { asked } = draw(
      nextOf(
        [
          { ...MAIN_TF, edited: "changed", state: "held" },
          { ...PROD, path: "b.tf", change: "modified", edited: "changed", state: "held" },
          { ...PROD, path: "c.tf", edited: "changed" },
          OLD,
        ],
        { waits: "instructionMode" },
      ),
      { settings: { editedFiles: "ask" }, instructionMode: true },
    )
    expect(why()).toBe("Instruction mode is on, so nothing is written.")
    expect(statusLine()).toBe("4 changes wait · turn instruction mode off to accept them")
    expect(noteOf("c.tf")).toBe("You changed it.")
    expect(noteOf("main.tf")).toBe("1 line differs.")
    expect(["main.tf", "b.tf", "c.tf", "old.tf"].map((path) => [path, buttonsOf(path)])).toEqual([
      ["main.tf", ["Keep my file"]],
      ["b.tf", ["Keep my file"]],
      ["c.tf", ["Keep my file"]],
      ["old.tf", []],
    ])
    expect(within(group()).queryByRole("button", { name: /Accept|template's/ })).toBeNull()
    await user.click(within(entry("main.tf")).getByRole("button", { name: "Keep my file" }))
    expect(asked).toEqual([{ _tag: "KeepNextFiles", nextFilesVersion: V1, files: ["main.tf"] }])
  })

  it("offers no Accept all or Use the template's for all while the engine says instruction mode waits, before the window reads the setting", () => {
    draw(
      nextOf(
        [
          { ...MAIN_TF, edited: "changed", state: "held" },
          { ...PROD, path: "b.tf", change: "modified", edited: "changed", state: "held" },
          PROD,
        ],
        { waits: "instructionMode" },
      ),
      { settings: { editedFiles: "ask" }, instructionMode: false },
    )
    expect(why()).toBe("Instruction mode is on, so nothing is written.")
    expect(screen.queryByRole("button", { name: "Accept all" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Use the template's for all" })).toBeNull()
  })

  it("brings every button back once instruction mode is off", () => {
    draw(
      nextOf(
        [
          { ...MAIN_TF, edited: "changed", state: "held" },
          { ...PROD, path: "b.tf", change: "modified", edited: "changed", state: "held" },
          OLD,
        ],
        { waits: "autoAcceptOff" },
      ),
      { settings: { editedFiles: "ask", autoAccept: false }, instructionMode: false },
    )
    expect(["main.tf", "b.tf", "old.tf"].map((path) => [path, buttonsOf(path)])).toEqual([
      ["main.tf", ["Keep my file", "Use the template's file"]],
      ["b.tf", ["Keep my file", "Use the template's file"]],
      ["old.tf", ["Accept"]],
    ])
    expect(screen.getByRole("button", { name: "Use the template's for all" })).toBeDefined()
    expect(screen.getByRole("button", { name: "Accept all" })).toBeDefined()
  })

  it("lists a kept file outside the folders the panel shows, with Use the template's file", async () => {
    const user = userEvent.setup()
    const { asked } = draw(
      nextOf(
        [
          { ...MAIN_TF, edited: "changed", state: "kept" },
          { ...OLD, edited: "deleted" },
        ],
        { waits: "autoAcceptOff" },
      ),
      { roots: ["/elsewhere"], settings: { editedFiles: "mine", autoAccept: false } },
    )
    expect(group().querySelector(".pending-kept h3")?.textContent).toBe("Kept as you changed them")
    expect(noteOf("main.tf")).toBe("Yours stays. The template's, not written:")
    expect(sides("main.tf")).toEqual([["template", ['*name = "edge"', "cidr"]]])
    await user.click(
      within(entry("main.tf")).getByRole("button", { name: "Use the template's file" }),
    )
    expect(asked).toEqual([{ _tag: "AcceptNextFiles", nextFilesVersion: V1, files: ["main.tf"] }])
  })

  it("leaves a block's kept files to Changed files when the panel shows their folder", () => {
    draw(
      nextOf([{ ...MAIN_TF, edited: "changed", state: "kept" }, PROD], {
        waits: "autoAcceptOff",
      }),
      { settings: { editedFiles: "mine", autoAccept: false } },
    )
    expect(group().querySelector(".pending-kept")).toBeNull()
    expect(screen.queryByTestId("pending-file-vpc-main.tf")).toBeNull()
  })
})

describe("a file the template changes, in the Pending tab", () => {
  const rowsOf = (path: string) =>
    Array.from(
      entry(path).querySelectorAll("tbody tr"),
      (row) =>
        `${row.querySelector(".files-diff-prefix")?.textContent ?? ""}${row.querySelector(".files-diff-text")?.textContent ?? ""}`,
    )

  it("shows its lines, which its header folds", async () => {
    const user = userEvent.setup()
    draw(nextOf([MAIN_TF], { waits: "autoAcceptOff" }))
    expect(rowsOf("main.tf")).toEqual(['-name = "mine"', '+name = "edge"', " cidr"])
    await user.click(within(entry("main.tf")).getByRole("button", { name: /^main\.tf/ }))
    expect(rowsOf("main.tf")).toEqual([])
  })

  it("says how many more files it would change than it lists, and why a file has no lines", () => {
    const big = {
      ...MAIN_TF,
      path: "big.bin",
      additions: 0,
      deletions: 0,
      diff: { _tag: "TooLarge" },
    }
    draw(nextOf([big, MAIN_TF], { waits: "autoAcceptOff", total: 503 }))
    expect(statusLine()).toBe("503 changes wait")
    expect(entry("big.bin").querySelector(".files-note")?.textContent).toBe(
      "A version of this file is larger than 512.0 KB, too large to diff inline.",
    )
    expect(group().querySelector(".next-files-note")?.textContent).toBe(
      "501 more files it would change aren't shown: the view lists at most 500.",
    )
  })

  it("says how many lines of a file it lists no more of, and why a file whose lines don't fit has none", () => {
    const cut = { ...MAIN_TF, path: "long.log", diff: { ...MAIN_TF.diff, more: 4_999 } }
    const skipped = { ...PROD, path: "later.log", diff: { _tag: "Skipped" } }
    draw(nextOf([cut, skipped], { waits: "autoAcceptOff" }))
    expect(entry("long.log").querySelector(".files-note")?.textContent).toBe(
      "4,999 more lines of this file aren't shown: the view lists at most 5,000 lines of a file.",
    )
    expect(entry("later.log").querySelector(".files-note")?.textContent).toBe(
      "The view shows at most 20,000 lines and 1.0 MB of diffs at once, so this file's isn't shown.",
    )
  })

  it("says why it can't show a file's diff in words of its own, or nothing more for a file it could not read", () => {
    const unreadable = (path: string, reason: string) => ({
      ...MAIN_TF,
      path,
      diff: { _tag: "Unreadable", reason },
    })
    const REASONS = Object.values(NEXT_FILE_UNREADABLE)
    draw(
      nextOf(
        REASONS.map((reason, at) => unreadable(`${at}.tf`, reason)),
        { waits: "autoAcceptOff" },
      ),
    )
    expect(
      REASONS.map((_, at) => entry(`${at}.tf`).querySelector(".files-note")?.textContent),
    ).toEqual([
      "Can't show this file's diff: permission denied.",
      "Can't show this file's diff: it is not a file.",
      "Can't show this file's diff: it leads outside its folder.",
      "Can't show this file's diff.",
    ])
  })

  it("says a reset block's changes wait until the person runs it or accepts them, with Accept all", async () => {
    const user = userEvent.setup()
    const { asked } = draw(nextOf([PROD], { waits: "blockReset" }))
    expect(why()).toBe(
      "The block was reset, so its changes wait until you run it or accept them.Accept all",
    )
    await user.click(within(group()).getByRole("button", { name: "Accept all" }))
    expect(asked).toEqual([{ _tag: "RunBlock", nextFilesVersion: V1 }])
  })

  it("names the block's output folder as the Files panel's Generated files names it: in the session's folder", () => {
    draw(nextOf([PROD], { waits: "autoAcceptOff", folder: ROOT }))
    expect(within(group()).getByTitle(ROOT).textContent).toBe("session/generated")
    const copy = within(group()).getByRole("button", { name: "Copy folder path" })
    expect(copy.getAttribute("title")).toContain(ROOT)
  })

  it("marks an invisible character, a tab and a line break in a file's name, as the name of a file the template made may hold them", () => {
    const named = (path: string) => ({ ...PROD, path })
    draw(
      nextOf([named(`evil${OVERRIDE}txt.exe`), named("two\nlines.txt"), named("plain.txt")], {
        waits: "autoAcceptOff",
      }),
    )
    expect(
      Array.from(group().querySelectorAll(".pending-file-path"), (path) => path.textContent),
    ).toEqual(["evil[U+202E]txt.exe", "plain.txt", "two[U+000A]lines.txt"])
    expect(group().textContent).not.toContain(OVERRIDE)
    expect(group().textContent).not.toContain("\n")
  })
})
