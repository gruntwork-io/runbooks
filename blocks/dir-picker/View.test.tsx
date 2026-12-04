import { describe, expect, it } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import type { ViewDataDecoded } from "@runbooks/core/protocol"
import type { DirPickerFolders } from "./block.ts"
import { DirPickerView, type Listing, pickedPath, pickOf, shownOf, waiting } from "./View.tsx"

// What DirPicker's view draws from the levels the engine listed, and what
// a pick asks for. Picking in a page, and the engine listing again for it,
// are e2e/dir-picker.spec.ts's.

type Props = Parameters<typeof DirPickerView>[0]["props"]
type Markdown = Parameters<typeof DirPickerView>[0]["markdown"]

const listed = (...folders: string[]) => ({ _tag: "Listed", folders }) as const

/** `listing` as the engine sends it, read: the view data of a block that listed it. */
function read(listing: Listing): ViewDataDecoded<DirPickerFolders> {
  const [first, ...rest] = listing.levels
  if (first === undefined) throw new Error("A listing has a level, the root's.")
  return { _tag: "Read", data: { _tag: "Folders", path: listing.path, levels: [first, ...rest] } }
}

/** The view, as the window draws it, with `viewData`, or none, as before trust. */
const drawnWith = (
  props: Props,
  viewData: ViewDataDecoded<DirPickerFolders> | undefined,
  instructionMode = false,
) =>
  renderToStaticMarkup(
    <DirPickerView
      props={props}
      markdown={{}}
      act={() => {}}
      instructionMode={instructionMode}
      {...(viewData === undefined ? {} : { viewData })}
    />,
  )

/** The view, as the window draws it, for the levels the engine listed. */
const drawn = (props: Props, folders: Listing, markdown: Markdown = {}) =>
  renderToStaticMarkup(
    <DirPickerView props={props} markdown={markdown} act={() => {}} viewData={read(folders)} />,
  )

/** What the dropdowns say: each one's label, and its selected option's text. */
const dropdowns = (markup: string) =>
  Array.from(
    markup.matchAll(
      /<label[^>]*>([^<]*)<\/label>.*?<option value="([^"]*)" selected="">([^<]*)<\/option>/g,
    ),
    ([, label, , text]) => [label, text],
  )

/** What the view says in paragraphs, each one's text, in order. */
const paragraphs = (markup: string) =>
  Array.from(markup.matchAll(/<p\b[^>]*>(.*?)<\/p>/g), ([, inner = ""]) =>
    inner.replace(/<[^>]+>/g, ""),
  )

const PROD: Listing = {
  path: "prod/us-east-1",
  levels: [listed("dev", "prod"), listed("us-east-1", "us-west-2"), listed("vpc")],
}

describe("DirPicker's view", () => {
  it("draws a dropdown for each level, labelled by dirLabels and past them Level N, showing the path's folder or Select", () => {
    const markup = drawn({ dirLabels: ["Environment", "Region"] }, PROD)
    expect(dropdowns(markup)).toEqual([
      ["Environment", "prod"],
      ["Region", "us-east-1"],
      ["Level 3", "Select level 3..."],
    ])
    expect(markup).toContain('<option value="">Select environment...</option>')
    expect(markup).toContain(
      '<option value="dev">dev</option><option value="prod" selected="">prod</option>',
    )
    // A name is picked as it is on disk, and drawn with each character a reader doesn't see marked.
    expect(drawn({}, { path: "", levels: [listed("pro\u202Ed")] })).toContain(
      '<option value="pro\u202Ed">pro[U+202E]d</option>',
    )
    // No labels: each level is Level N.
    expect(dropdowns(drawn({}, PROD)).map(([label]) => label)).toEqual([
      "Level 1",
      "Level 2",
      "Level 3",
    ])
  })

  it("shows Select at a level whose folder the path names is not listed, as a typed path's may be", () => {
    const typed: Listing = {
      path: "prod/nowhere",
      levels: [listed("dev", "prod"), listed("us-east-1")],
    }
    expect(dropdowns(drawn({ dirLabels: ["Environment", "Region"] }, typed))).toEqual([
      ["Environment", "prod"],
      ["Region", "Select region..."],
    ])
  })

  it("labels each dropdown for the person, by its own id", () => {
    const markup = drawn({ dirLabels: ["Environment"] }, PROD)
    const [, id] = /<label for="([^"]+)"[^>]*>Environment<\/label>/.exec(markup) ?? []
    expect(id).toBeDefined()
    expect(markup).toContain(`<select id="${id}"`)
    const ids = Array.from(markup.matchAll(/<select id="([^"]+)"/g), ([, one]) => one)
    expect(new Set(ids).size).toBe(3)
  })

  it("says why a level could not be listed, in its place, and when a level lists only its first folders", () => {
    const markup = drawn(
      { dirLabels: ["Environment", "Region"] },
      {
        path: "prod",
        levels: [
          { _tag: "Listed", folders: ["dev", "prod"], truncated: true },
          { _tag: "Outside", message: "envs/prod leads outside /rb." },
        ],
      },
    )
    expect(markup).toContain("Only the first 2 folders are listed: type a path for another.")
    expect(markup).toContain(
      '<p role="alert" class="m-0 text-sm text-destructive">Region: envs/prod leads outside /rb.</p>',
    )
    expect(
      drawn({}, { path: "", levels: [{ _tag: "Unreadable", message: ". could not be read." }] }),
    ).toContain(">Level 1: . could not be read.</p>")
    expect(drawn({}, PROD)).not.toContain("Only the first")
  })

  it("says a level past what the read lists lists none of its folders, not its first 0, and its one first folder in the singular", () => {
    const levelWith = (folders: ReadonlyArray<string>) =>
      drawn(
        { dirLabels: ["Environment", "Region"] },
        {
          path: "prod",
          levels: [
            { _tag: "Listed", folders: ["prod"] },
            { _tag: "Listed", folders, truncated: true },
          ],
        },
      )
    const none = levelWith([])
    expect(none).toContain(
      "None of its folders are listed, as the dropdowns above list as many names as Runbooks lists: type a path for one.",
    )
    expect(none).not.toContain("Only the first")
    expect(levelWith(["us-east-1"])).toContain(
      "Only the first folder is listed: type a path for another.",
    )
  })

  it("captions the Path box with pathLabel and pathLabelDescription, the description's markdown where it has a tree", () => {
    const both = { pathLabel: "Target Path", pathLabelDescription: "Deploys **prod**" }
    expect(drawn(both, PROD)).toContain(
      '<p class="mt-0 mb-0.5 text-sm font-semibold text-foreground">Target Path</p><p class="mt-0 mb-1.5 text-xs text-muted-foreground">Deploys **prod**</p>',
    )
    expect(drawn(both, PROD, { pathLabelDescription: <strong>prod</strong> })).toContain(
      '<p class="mt-0 mb-1.5 text-xs text-muted-foreground"><strong>prod</strong></p>',
    )
    // Under the dropdowns, the caption's label, then its description, or the label alone.
    expect(paragraphs(drawn(both, PROD))).toEqual(["Target Path", "Deploys **prod**"])
    expect(paragraphs(drawn({ pathLabel: "Target Path" }, PROD))).toEqual(["Target Path"])
    // No caption, or an empty one: nothing over the box, no words and no rule.
    expect(drawn(both, PROD)).toContain("border-t")
    for (const props of [{}, { pathLabel: "", pathLabelDescription: "" }]) {
      expect(paragraphs(drawn(props, PROD))).toEqual([])
      expect(drawn(props, PROD)).not.toContain("border-t")
    }
  })

  it("says before trust that it lists folders once the runbook is trusted, and draws no dropdown, so no empty list", () => {
    const untrusted = drawnWith({ dirLabels: ["Environment"], pathLabel: "Target Path" }, undefined)
    expect(untrusted).not.toContain("<select")
    expect(paragraphs(untrusted)).toEqual([
      "Lists folders to pick from once you trust this runbook.",
      "Target Path",
    ])
    // Instruction mode asks for no trust: folders come only from a session trusted before.
    expect(paragraphs(drawnWith({}, undefined, true))).toEqual([
      "Instruction mode lists folders only in a session you trusted before: type the path.",
    ])
  })

  it("draws only its caption while its first listing is under way, or while the repository it lists is not made", () => {
    for (const viewData of [
      { _tag: "Reading" },
      { _tag: "Read", data: { _tag: "NoRepository" } },
    ] as const) {
      const markup = drawnWith({ dirLabels: ["Environment"], pathLabel: "Target Path" }, viewData)
      expect(markup).not.toContain("<select")
      expect(paragraphs(markup)).toEqual(["Target Path"])
    }
  })

  it("says so when the engine kept no listing: too large, past the session's bound, too slow, or a fault in the read", () => {
    const alerts = (viewData: ViewDataDecoded<DirPickerFolders>) =>
      Array.from(
        drawnWith({}, viewData).matchAll(/<p role="alert"[^>]*>([^<]*)<\/p>/g),
        ([, a]) => a,
      )
    expect(alerts({ _tag: "TooLarge" })).toEqual([
      "The folders are too many to list: type the path.",
    ])
    expect(alerts({ _tag: "TookTooLong" })).toEqual([
      "Listing the folders took over 10 seconds, so it was stopped: type the path.",
    ])
    expect(alerts({ _tag: "Unencodable" })).toEqual([
      "The folders could not be listed: type the path.",
    ])
    expect(alerts({ _tag: "SessionFull" })).toEqual([
      "The folders aren&#x27;t listed: the runbook&#x27;s other blocks hold all the data Runbooks keeps for them, 8,388,608 characters. Type the path.",
    ])
    expect(alerts({ _tag: "ReadFailed" })).toEqual([
      "Listing the folders failed, a fault in the block: type the path.",
    ])
  })
})

describe("a pick", () => {
  it("sets the path to the folders above its level, and the one picked, or none for Select", () => {
    const names = ["prod", "us-east-1", "vpc"]
    expect(pickedPath(names, 0, "dev")).toBe("dev")
    expect(pickedPath(names, 1, "us-west-2")).toBe("prod/us-west-2")
    expect(pickedPath(names, 3, "main")).toBe("prod/us-east-1/vpc/main")
    expect(pickedPath(names, 1, "")).toBe("prod")
    expect(pickedPath(names, 0, "")).toBe("")
  })

  it("shows until a listing comes for it, or for a later path", () => {
    const pick = pickOf("dev", PROD, undefined)
    expect(waiting(pick, PROD)).toBe(true)
    expect(waiting(pick, { path: "dev", levels: [listed("dev", "prod")] })).toBe(false)
    // The person typed another path, and the engine listed it.
    expect(waiting(pick, { path: "staging", levels: [listed("dev", "prod")] })).toBe(false)
    // Picked before any listing came, and one came.
    expect(waiting(pickOf("dev", undefined, undefined), PROD)).toBe(false)
  })

  it("made while another waits, waits through the listing the other asked for, for its own", () => {
    const root: Listing = { path: "", levels: [listed("prod", "staging")] }
    const first = pickOf("prod", root, undefined)
    // Staging is picked before prod's listing comes, and then prod's comes.
    const second = pickOf("staging", root, first)
    expect(waiting(second, root)).toBe(true)
    const prod: Listing = { path: "prod", levels: [listed("prod", "staging"), listed("vpc")] }
    expect(waiting(second, prod)).toBe(true)
    expect(shownOf(prod, second)).toEqual({
      names: ["staging"],
      levels: [listed("prod", "staging")],
    })
    expect(waiting(second, { path: "staging", levels: [listed("prod", "staging")] })).toBe(false)
    // A path typed meanwhile still takes its place.
    expect(waiting(second, { path: "dev", levels: [listed("prod", "staging")] })).toBe(false)
    // Back to prod: its listing is the pick's own.
    expect(waiting(pickOf("prod", root, second), prod)).toBe(false)
  })

  it("while it waits, shows its folders, and only the levels above the one it changed", () => {
    expect(shownOf(PROD, undefined)).toEqual({ names: ["prod", "us-east-1"], levels: PROD.levels })
    expect(shownOf(PROD, { path: "dev", over: [PROD.path] })).toEqual({
      names: ["dev"],
      levels: [listed("dev", "prod")],
    })
    expect(shownOf(PROD, { path: "prod/us-west-2", over: [PROD.path] })).toEqual({
      names: ["prod", "us-west-2"],
      levels: [listed("dev", "prod"), listed("us-east-1", "us-west-2")],
    })
    // Picking deeper keeps every level: the listing's path is all in the pick's.
    expect(shownOf(PROD, { path: "prod/us-east-1/vpc", over: [PROD.path] }).levels).toEqual(
      PROD.levels,
    )
    expect(shownOf(undefined, undefined)).toEqual({ names: [], levels: [] })
  })
})
