import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Schema } from "effect"
import type { ViewRequest } from "@runbooks/blocks/viewMap"
import { BlockView, DocumentBlock } from "@runbooks/core/protocol"
import type { Following } from "./following.ts"
import { makeLiveStore } from "./live.ts"
import { makeReloadingStore } from "./reload.ts"
import { NO_NEXT_FILES } from "./nextFiles.ts"
import { NO_SCRIPT_FILES } from "./scriptFiles.ts"
import { NO_SESSION_FOLDER } from "./sessionFolder.ts"
import { NOTHING_PRESSED } from "./pressed.ts"
import { makeSettingsStore } from "./settings.ts"
import { installDom } from "./testDom.ts"
import { SETTINGS } from "./test-utils/settings.ts"
import { makeTrustingStore } from "./trust.ts"
import { makeNotKeptStore } from "./hidden.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { FollowingContext } = await import("./following.ts")
const { RunbookMarkdown: Markdown } = await import("./runbookMarkdown.tsx")
afterEach(cleanup)

const placed = (kind: "form" | "task") =>
  Schema.decodeUnknownSync(DocumentBlock)({
    _tag: "Configured",
    index: 0,
    id: "config",
    tag: "Example",
    block: "Example",
    class: kind,
    span: { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } },
    step: true,
    effects: [],
  })

const actionButtons = () =>
  screen.queryAllByRole("button").filter((b) => b.closest(".block-corner") === null)

const regionField = (value?: string) => ({
  name: "region",
  type: "string",
  description: { type: "root", children: [] },
  required: true,
  sensitive: false,
  validations: [],
  reviewed: false,
  linkedDefault: false,
  unresolved: [],
  ...(value === undefined ? {} : { value: { _tag: "Shown", value } }),
})

const suggestingField = () => ({
  ...regionField(),
  suggest: { block: "login", list: "region", value: "id" },
})

const viewOf = (
  status: Record<string, unknown>,
  actions: ReadonlyArray<string>,
  rest: Record<string, unknown> = {},
) =>
  Schema.decodeUnknownSync(BlockView)({
    block: "config",
    tag: "Example",
    class: "form",
    status,
    actions,
    outputs: {},
    fields: [regionField()],
    ...rest,
  })

function page(view: BlockView, instructionMode = false, said?: string) {
  const asked: ViewRequest[] = []
  const suggested: Array<unknown> = []
  let logged = view.sequence ?? -1
  const live = makeLiveStore()
  live.set({ blocks: new Map([[view.block, view]]), instructionMode })
  const following: Following = {
    live,
    settings: makeSettingsStore({ ...SETTINGS, instructionMode }),
    trusting: makeTrustingStore(),
    reloading: makeReloadingStore(),
    scriptFiles: NO_SCRIPT_FILES,
    nextFiles: NO_NEXT_FILES,
    sessionFolder: NO_SESSION_FOLDER,
    pressed: NOTHING_PRESSED,
    act: (_, request) => Effect.sync(() => (asked.push(request), undefined)),
    enterOutput: () => Effect.succeed(undefined),
    markDone: () => Effect.succeed(undefined),
    tick: () => Effect.void,
    enter: (_, values) =>
      Effect.sync(() => {
        asked.push({ _tag: "SetValues", values })
        logged += 1
        return { said, sequence: logged }
      }),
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
    suggest: (block, ask) =>
      Effect.sync(() => {
        suggested.push([block, ask])
        return { _tag: "Waiting", on: ["zone"] }
      }),
  }
  render(
    <FollowingContext value={following}>
      <Markdown
        document={{
          tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
          blocks: [placed(view.class === "task" ? "task" : "form")],
        }}
        runbook="/work/runbook.mdx"
        session="00000000-0000-7000-8000-000000000001"
      />
    </FollowingContext>,
  )
  return { asked, live, suggested }
}

describe("a form block's frame", () => {
  it("sends the values typed, then Submit as a run and Undo Submit as a reset", async () => {
    const user = userEvent.setup()
    const { asked } = page(
      viewOf({ _tag: "Done", outcome: "success" }, ["run", "reset", "setValues"]),
    )
    expect(screen.getByText("Done").className).toBe("block-status")
    await user.type(screen.getByRole("textbox", { name: "Region*" }), "eu")
    await user.click(screen.getByRole("button", { name: "Submit" }))
    await user.click(screen.getByRole("button", { name: "Undo Submit" }))
    expect(asked).toEqual([
      { _tag: "SetValues", values: { region: "e" } },
      { _tag: "SetValues", values: { region: "eu" } },
      { _tag: "RunBlock" },
      { _tag: "ResetBlock" },
    ])
  })

  it("in instruction mode, takes the values typed and offers no Submit or Reset, but Mark as done", async () => {
    const user = userEvent.setup()
    const { asked } = page(viewOf({ _tag: "Idle" }, ["run", "setValues"]), true)
    await user.type(screen.getByRole("textbox", { name: "Region*" }), "e")
    expect(actionButtons()).toEqual([])
    expect(screen.getByRole("button", { name: "Mark as done: config" })).toBeDefined()
    expect(asked).toEqual([{ _tag: "SetValues", values: { region: "e" } }])
  })

  it("says what the engine answered the values typed with", async () => {
    const user = userEvent.setup()
    page(viewOf({ _tag: "Idle" }, ["run", "setValues"]), false, "region: It is read-only.")
    await user.type(screen.getByRole("textbox", { name: "Region*" }), "e")
    expect(screen.getByText("region: It is read-only.").className).toBe("block-said")
  })

  it.each(["form", "task"])(
    "shows, in a %s's fields, another writer's value once a view is read at or after the answer to what was typed",
    async (kind) => {
      const user = userEvent.setup()
      const viewAt = (sequence: number, fields?: ReadonlyArray<unknown>) =>
        viewOf({ _tag: "Idle" }, ["run", "setValues"], {
          class: kind,
          sequence,
          ...(fields === undefined ? {} : { fields }),
        })
      const { live } = page(viewAt(4))
      const box = screen.getByRole("textbox", { name: "Region*" }) as HTMLInputElement
      await user.type(box, "e")
      const shown = (sequence: number) =>
        act(() =>
          live.set({ blocks: new Map([["config", viewAt(sequence, [regionField("us")])]]) }),
        )
      shown(4)
      expect(box.value).toBe("e")
      shown(5)
      expect(box.value).toBe("us")
    },
  )
})

describe("the suggestions of a block's field", () => {
  it.each(["form", "task"])("are asked for as the block's, for a %s", async (kind) => {
    const user = userEvent.setup()
    const fields = [suggestingField()]
    const { suggested } = page(
      viewOf({ _tag: "Idle" }, ["run", "setValues"], { class: kind, fields }),
    )
    await user.click(screen.getByRole("combobox", { name: "Region*" }))
    expect((await screen.findAllByText("Waiting for Zone.")).length).toBeGreaterThan(0)
    expect(suggested).toEqual([["config", { field: "region", query: "", refresh: false }]])
  })

  it("are not offered in instruction mode, in which the engine asks no provider", async () => {
    const user = userEvent.setup()
    const { asked, suggested } = page(
      viewOf({ _tag: "Idle" }, ["run", "setValues"], { fields: [suggestingField()] }),
      true,
    )
    await user.type(screen.getByRole("textbox", { name: "Region*" }), "e")
    expect(asked).toEqual([{ _tag: "SetValues", values: { region: "e" } }])
    expect(suggested).toEqual([])
  })
})

describe("a task's own form", () => {
  it("draws the task's fields above Run, and sends their values and the run", async () => {
    const user = userEvent.setup()
    const { asked } = page(viewOf({ _tag: "Idle" }, ["run", "setValues"], { class: "task" }))
    const region = screen.getByRole("textbox", { name: "Region*" })
    const run = screen.getByRole("button", { name: "Run" })
    expect(region.compareDocumentPosition(run) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Submit" })).toBeNull()
    await user.type(region, "e")
    await user.click(run)
    expect(asked).toEqual([{ _tag: "SetValues", values: { region: "e" } }, { _tag: "RunBlock" }])
  })

  it("in instruction mode, draws the fields above the instruction and takes their values", async () => {
    const user = userEvent.setup()
    const instruction = [{ kind: "code", language: "bash", code: "deploy --region eu" }]
    const { asked } = page(
      viewOf({ _tag: "Idle" }, ["run", "setValues"], { class: "task", instruction }),
      true,
    )
    const region = screen.getByRole("textbox", { name: "Region*" })
    const command = screen.getByText("deploy --region eu")
    expect(region.compareDocumentPosition(command) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(actionButtons()).toEqual([])
    await user.type(region, "e")
    expect(asked).toEqual([{ _tag: "SetValues", values: { region: "e" } }])
  })
})
