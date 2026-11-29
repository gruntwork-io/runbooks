import { describe, expect, it } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import type { FolderView } from "@runbooks/core/protocol"
import { DirPickerView, pickedPath, pickOf, shownOf, waiting } from "./View.tsx"

// What DirPicker's view draws from the levels the engine listed, and what
// a pick asks for. Picking in a page, and the engine listing again for it,
// are e2e/dir-picker.spec.ts's.

type Props = Parameters<typeof DirPickerView>[0]["props"]
type Markdown = Parameters<typeof DirPickerView>[0]["markdown"]

const listed = (...folders: string[]) => ({ _tag: "Listed", folders }) as const

/** The view, as the window draws it, for `folders`. */
const drawn = (props: Props, folders?: FolderView, markdown: Markdown = {}) =>
  renderToStaticMarkup(
    <DirPickerView
      props={props}
      markdown={markdown}
      act={() => {}}
      {...(folders === undefined ? {} : { folders })}
    />,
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

const PROD: FolderView = {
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
    // No labels: each level is Level N.
    expect(dropdowns(drawn({}, PROD)).map(([label]) => label)).toEqual([
      "Level 1",
      "Level 2",
      "Level 3",
    ])
  })

  it("shows Select at a level whose folder the path names is not listed, as a typed path's may be", () => {
    const typed: FolderView = {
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

  it("draws no dropdown before the engine lists any: untrusted, or waiting for the repository", () => {
    expect(drawn({ dirLabels: ["Environment"] })).not.toContain("<select")
    expect(drawn({ pathLabel: "Target Path" })).toContain("Target Path")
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
    const root: FolderView = { path: "", levels: [listed("prod", "staging")] }
    const first = pickOf("prod", root, undefined)
    // Staging is picked before prod's listing comes, and then prod's comes.
    const second = pickOf("staging", root, first)
    expect(waiting(second, root)).toBe(true)
    const prod: FolderView = { path: "prod", levels: [listed("prod", "staging"), listed("vpc")] }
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
