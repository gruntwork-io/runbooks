import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import { readFileSync } from "node:fs"
import { Effect, Schema } from "effect"
import { useState, useSyncExternalStore } from "react"
import {
  BlockId,
  BlockView,
  DocumentBlock,
  DocumentView,
  FieldView,
  LIMITS,
  MAX_MARKS,
  ValueLine,
} from "@runbooks/core/protocol"
import type { FieldValue } from "./formView.tsx"
import { makeLiveStore } from "./live.ts"
import { withCanRun } from "./test-utils/canRun.ts"
import { fakeFollowing } from "./test-utils/fakeFollowing.ts"
import type { PathBrowse, Picked } from "./pickPath.ts"
import type { Previewed } from "./previewMarkdown.ts"
import { partIn, saysItIsCut } from "./test-utils/parts.ts"
import { installDom } from "./testDom.ts"
import { CAP_SAID, overAsJson } from "./test-utils/valuesCap.ts"
import { quickTimers } from "./test-utils/quickTimers.ts"
import { secondClickArrives } from "./test-utils/secondClick.ts"
import { seenAs } from "./test-utils/seenAs.ts"

const uninstall = installDom()
afterAll(uninstall)
const {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within: inside,
} = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { FormView } = await import("./formView.tsx")
const { followStepFocus } = await import("./stepFocus.ts")
const { FollowingContext } = await import("./following.ts")
const { RunbookMarkdown } = await import("./runbookMarkdown.tsx")
quickTimers()
afterEach(cleanup)

/** As a browser does: each keydown nobody prevents clicks what has the focus. */
const pressEnter = (repeat: boolean) => {
  const on = document.activeElement ?? document.body
  if (fireEvent.keyDown(on, { key: "Enter", repeat })) fireEvent.click(on)
}
const holdEnter = () => {
  for (let turn = 0; turn < 8; turn++) pressEnter(turn > 0)
}

type TreeNode = FieldView["description"]
type Section = NonNullable<Extract<BlockView, { readonly class: "form" }>["sections"]>[number]
const NO_DESCRIPTION: TreeNode = { type: "root", children: [] }
const described = (text: string): TreeNode => ({
  type: "root",
  children: [{ type: "paragraph", children: [{ type: "text", value: text }] }],
})

type ViewOf<T extends FieldView["type"]> = FieldView extends infer V
  ? V extends { readonly type: infer U }
    ? [T] extends [U]
      ? V
      : never
    : never
  : never

type Rest<T extends FieldView["type"]> = Partial<Omit<ViewOf<T>, "name" | "type">>

const field = <T extends FieldView["type"]>(name: string, type: T, rest: Rest<T> = {}) =>
  Schema.decodeUnknownSync(FieldView)(
    {
      name,
      type,
      description: NO_DESCRIPTION,
      required: false,
      sensitive: false,
      validations: [],
      reviewed: false,
      linkedDefault: false,
      unresolved: [],
      ...rest,
    },
    { onExcessProperty: "error" },
  )
const shown = (value: FieldValue) => ({ _tag: "Shown" as const, value })

const OFFERED = {
  _tag: "Items" as const,
  more: false,
  items: [{ value: "eu-west-1", label: "eu-west-1" }],
}

function lateEngine(
  first: ReadonlyArray<FieldView>,
  sections: ReadonlyArray<Section> = [],
  onPage: ReadonlySet<string> = new Set(),
) {
  let view: {
    readonly fields: ReadonlyArray<FieldView>
    readonly sequence: number | undefined
    readonly locked: boolean
  } = { fields: first, sequence: undefined, locked: false }
  let logged = 0
  const listeners = new Set<() => void>()
  const sent: Array<Readonly<Record<string, FieldValue>>> = []
  const partsSent: Array<unknown> = []
  const waiting: Array<(effect: Effect.Effect<number | undefined>) => void> = []
  let picked: Picked = { _tag: "Cancelled" }
  const browsed: Array<PathBrowse> = []
  let dialog: Promise<void> | undefined
  let previewAnswer: Previewed = { _tag: "Previewed", tree: { type: "root", children: [] } }
  const previewed: Array<string> = []
  let held: Promise<void> | undefined
  const preview = (text: string) =>
    Effect.suspend(() => {
      previewed.push(text)
      return held === undefined
        ? Effect.succeed(previewAnswer)
        : Effect.promise(() => held!).pipe(Effect.map(() => previewAnswer))
    })
  const pick = (browse: PathBrowse) =>
    Effect.suspend(() => {
      browsed.push(browse)
      return dialog === undefined
        ? Effect.succeed(picked)
        : Effect.promise(() => dialog!).pipe(Effect.map(() => picked))
    })
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  const enter = (values: Readonly<Record<string, FieldValue>>, parts?: unknown) =>
    Effect.callback<number | undefined>((resume) => {
      if (parts === undefined) sent.push(values)
      else partsSent.push(parts)
      waiting.push(resume)
    })
  function Page({ asked }: { readonly asked: boolean }) {
    const now = useSyncExternalStore(subscribe, () => view)
    const [left, setLeft] = useState<ReadonlySet<string>>(new Set())
    return (
      <FormView
        shownErrors={asked ? { _tag: "All" } : { _tag: "Left", fields: left }}
        onLeave={(name) => setLeft((before) => new Set(before).add(name))}
        fields={now.fields}
        sections={sections}
        sequence={now.sequence}
        enter={enter}
        pick={pick}
        preview={preview}
        locked={now.locked}
        suggest={() => Effect.succeed(OFFERED)}
        runbook="/work/runbook.mdx"
        session="00000000-0000-7000-8000-000000000001"
        onPage={onPage}
      />
    )
  }
  const settle = () =>
    new Promise((done) => {
      setTimeout(done, 0)
    })
  return {
    sent,
    partsSent,
    waiting: () => waiting.length,
    browsed,
    previewed,
    previews: (answer: Previewed) => {
      previewAnswer = answer
    },
    holdsPreviews: () => {
      let release = () => {}
      held = new Promise<void>((resolve) => {
        release = resolve
      })
      return release
    },
    picks: (answer: Picked) => {
      picked = answer
    },
    holdsDialog: () => {
      let close = () => {}
      dialog = new Promise<void>((resolve) => {
        close = resolve
      })
      return close
    },
    page: (asked = false, container?: HTMLElement, live?: ReturnType<typeof makeLiveStore>) => {
      const form = <Page asked={asked} />
      return render(
        live === undefined ? (
          form
        ) : (
          <FollowingContext value={fakeFollowing({ live })}>{form}</FollowingContext>
        ),
        container === undefined ? undefined : { container },
      )
    },
    lock: (locked: boolean) =>
      act(() => {
        view = { ...view, locked }
        for (const listener of listeners) listener()
      }),
    answer: () =>
      act(async () => {
        logged += 1
        waiting.shift()?.(Effect.succeed(logged))
        await settle()
      }),
    die: () =>
      act(async () => {
        waiting.shift()?.(Effect.die(new Error("the engine's call died")))
        await settle()
      }),
    show: (next: ReadonlyArray<FieldView>, sequence?: number) =>
      act(async () => {
        view = { ...view, fields: next, sequence }
        for (const listener of listeners) listener()
        await settle()
      }),
  }
}

const box = (name: string) => screen.getByRole("textbox", { name }) as HTMLInputElement

describe("FormView", () => {
  it("shows a field's error when a Submit that can't be used is pressed from the field", async () => {
    const user = userEvent.setup()
    const block = { id: "config", tag: "Example", class: "form" as const }
    const view = Schema.decodeUnknownSync(BlockView)(
      withCanRun({
        ...block,
        block: "config",
        status: { _tag: "Blocked", by: [{ _tag: "Untrusted" }] },
        actions: ["run", "setValues"],
        outputs: {},
        fields: [field("Region", "string", { error: "Region is required" })],
      }),
    )
    const live = makeLiveStore()
    live.set({ blocks: new Map([["config", view]]) })
    const span = { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } }
    render(
      <FollowingContext value={fakeFollowing({ live })}>
        <RunbookMarkdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [
              Schema.decodeUnknownSync(DocumentBlock)({
                ...block,
                _tag: "Configured",
                index: 0,
                block: "Example",
                span,
                step: true,
                effects: [],
              }),
            ],
          }}
          runbook="/work/runbook.mdx"
          session="00000000-0000-7000-8000-000000000001"
        />
      </FollowingContext>,
    )
    await user.click(box("Region"))
    const held = screen.getByRole("button", seenAs("Submit"))
    expect(held.getAttribute("aria-disabled")).toBe("true")
    expect(screen.queryByTestId("form-error")).toBeNull()
    // jsdom has no :active, which a browser gives a button while the mouse holds it down.
    const matches = held.matches.bind(held)
    Object.defineProperty(held, "matches", {
      value: (selector: string) => selector === ":active" || matches(selector),
    })
    await user.pointer({ keys: "[MouseLeft>]", target: held })
    expect(document.activeElement).toBe(held)
    expect(screen.getByTestId("form-error").textContent).toBe("Region is required")
  })

  it("draws a field's label, whether it is required, its description and its error", () => {
    lateEngine([
      field("GitHubOrgName", "string", {
        required: true,
        description: described("The org that holds the repos."),
        error: "GitHub Org Name is required.",
      }),
      field("ProjectName", "string"),
    ]).page(true)
    expect(box("GitHub Org Name*").value).toBe("")
    expect(box("Project Name").value).toBe("")
    const org = screen.getByTestId("field-GitHubOrgName")
    expect(org.textContent).toContain("The org that holds the repos.")
    expect(org.textContent).toContain("GitHub Org Name is required.")
    expect(screen.getByTestId("field-ProjectName").textContent).toBe("Project Name")
  })

  it("says under a field that what its options or default read is from an earlier run, linking each block, and says nothing under a field that reads none", () => {
    lateEngine(
      [
        field("subscription", "enum", {
          options: ["sub-old"],
          fromEarlierRun: [Schema.decodeSync(BlockId)("read_landing_zone")],
        }),
        field("tags", "string", {
          fromEarlierRun: [
            Schema.decodeSync(BlockId)("read_landing_zone"),
            Schema.decodeSync(BlockId)("read_owner"),
          ],
        }),
        field("plain", "string"),
      ],
      [],
      new Set(["read_landing_zone"]),
    ).page()
    const hint = (name: string) =>
      partIn(screen.getByTestId(`field-${name}`), "form-earlier-run")?.textContent
    expect(hint("subscription")).toBe(
      "From an earlier run of read_landing_zone. Run it again to refresh.",
    )
    expect(hint("tags")).toBe(
      "From an earlier run of read_landing_zone, read_owner. Run it again to refresh.",
    )
    expect(hint("plain")).toBeUndefined()
    expect(
      inside(screen.getByTestId("field-tags"))
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["read_landing_zone"])
  })

  it("draws the invisible characters of a field that reads outputs from an earlier run as marks, beside a hint that holds only the blocks' ids", () => {
    const earlier = [Schema.decodeSync(BlockId)("read_landing_zone")] as const
    lateEngine(
      [
        field("Name", "string", { value: shown("web\u202Es"), fromEarlierRun: earlier }),
        field("Size", "enum", {
          options: ["s\u200Bm", "xl"],
          value: shown("xl"),
          fromEarlierRun: earlier,
        }),
      ],
      [],
      new Set(["read_landing_zone"]),
    ).page()
    const name = screen.getByTestId("field-Name")
    const size = screen.getByTestId("field-Size")
    expect(inside(name).getByRole("note").textContent).toBe(
      "This value holds characters no one can see: web[U+202E]s",
    )
    expect([name, size].map((card) => partIn(card, "form-earlier-run")?.textContent)).toEqual(
      Array(2).fill("From an earlier run of read_landing_zone. Run it again to refresh."),
    )
    expect(
      [...inside(size).getByRole<HTMLSelectElement>("combobox").options].map(
        (option) => option.value,
      ),
    ).toEqual(["s[U+200B]m", "xl"])
    expect([name, size].map((card) => /[\u202E\u200B]/u.test(card.textContent ?? ""))).toEqual([
      false,
      false,
    ])
  })

  it("marks a field's control invalid while the field has an error, and a valid one not", () => {
    lateEngine([
      field("repoOrg", "string", { error: "Repo Org is required" }),
      field("notes", "string", { multiline: true, error: "Notes is required" }),
      field("count", "int", { error: "Count is required" }),
      field("size", "enum", { options: ["s", "m"], error: "Size is required" }),
      field("token", "string", { sensitive: true, error: "Token is required" }),
      field("repoName", "string"),
    ]).page(true)
    const invalid = (name: string) =>
      screen
        .getByTestId(`field-${name}`)
        .querySelector("input, select, textarea")
        ?.getAttribute("aria-invalid")
    expect(
      ["repoOrg", "notes", "count", "size", "token", "repoName"].map((name) => [
        name,
        invalid(name),
      ]),
    ).toEqual([
      ["repoOrg", "true"],
      ["notes", "true"],
      ["count", "true"],
      ["size", "true"],
      ["token", "true"],
      ["repoName", "false"],
    ])
  })

  it("shows each field's error, a rule's too, only once the person leaves the field or presses the block's run", async () => {
    const user = userEvent.setup()
    const fields = [
      field("gitUrl", "string", { required: true, error: "Git URL is required" }),
      field("ref", "string", { required: true, error: "Ref is required" }),
      field("port", "int", { value: shown(0), error: "Must be between 1 and 10" }),
    ]
    const shownError = (name: string) =>
      partIn(screen.getByTestId(`field-${name}`), "form-error")?.textContent
    const invalid = (name: string) =>
      screen.getByTestId(`field-${name}`).querySelector("input")?.getAttribute("aria-invalid")
    const each = () => ["gitUrl", "ref", "port"].map((name) => [shownError(name), invalid(name)])
    lateEngine(fields).page()
    expect(each()).toEqual([
      [undefined, "false"],
      [undefined, "false"],
      [undefined, "false"],
    ])
    await user.click(screen.getByRole("textbox", { name: /^Git URL/ }))
    await user.click(screen.getByRole("spinbutton", { name: "Port" }))
    await user.click(globalThis.document.body)
    expect(each()).toEqual([
      ["Git URL is required", "true"],
      [undefined, "false"],
      ["Must be between 1 and 10", "true"],
    ])
    cleanup()
    lateEngine(fields).page(true)
    expect(each()).toEqual([
      ["Git URL is required", "true"],
      ["Ref is required", "true"],
      ["Must be between 1 and 10", "true"],
    ])
  })

  it("doesn't count focus moving within a field, from its box to its Reset and back, as leaving it", async () => {
    const user = userEvent.setup()
    lateEngine([
      field("bucketName", "string", {
        default: "logs",
        value: shown("Logs"),
        error: "Must be lowercase",
      }),
    ]).page()
    const shownError = () =>
      partIn(screen.getByTestId("field-bucketName"), "form-error")?.textContent
    await user.click(screen.getByRole("textbox", { name: /^Bucket Name/ }))
    await user.tab({ shift: true })
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Reset Bucket Name to its default" }),
    )
    await user.tab()
    expect(shownError()).toBeUndefined()
    await user.click(document.body)
    expect(shownError()).toBe("Must be lowercase")
  })

  it("shows a text field's placeholder in its empty box, and none where the field has none", () => {
    lateEngine([
      field("gitUrl", "string", { placeholder: "https://github.com/org/repo.git" }),
      field("ref", "string"),
    ]).page()
    expect(box("Git URL").placeholder).toBe("https://github.com/org/repo.git")
    expect(box("Ref").placeholder).toBe("")
  })

  it("draws Browse… beside the box of a field that takes a path, and none beside another", () => {
    lateEngine([
      field("localCheckout", "string", { browse: { kind: "folder", relativeTo: "working" } }),
      field("ref", "string"),
    ]).page()
    const browse = inside(screen.getByTestId("field-localCheckout")).getByRole("button", {
      name: "Browse for Local Checkout",
    })
    expect(browse.textContent).toBe("Browse…")
    expect(browse.parentElement).toBe(box("Local Checkout").parentElement)
    expect(inside(screen.getByTestId("field-ref")).queryByRole("button")).toBeNull()
  })

  it("enters the path picked as if it were typed, sending it, and shows the field's error at once, as a field the person left", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("localCheckout", "string", { browse: { kind: "folder", relativeTo: "working" } }),
    ])
    engine.page()
    engine.picks({ _tag: "Picked", text: "/Users/me/src/infra" })
    await user.click(screen.getByRole("button", { name: "Browse for Local Checkout" }))
    expect(engine.browsed).toEqual([{ kind: "folder", relativeTo: "working" }])
    expect(engine.sent).toEqual([{ localCheckout: "/Users/me/src/infra" }])
    expect(box("Local Checkout").value).toBe("/Users/me/src/infra")
    await engine.answer()
    await engine.show(
      [
        field("localCheckout", "string", {
          browse: { kind: "folder", relativeTo: "working" },
          value: shown("/Users/me/src/infra"),
          error: "Local Checkout is a folder in the session's working folder.",
        }),
      ],
      1,
    )
    expect(partIn(screen.getByTestId("field-localCheckout"), "form-error")?.textContent).toBe(
      "Local Checkout is a folder in the session's working folder.",
    )
  })

  it("enters nothing when the person cancels the dialog, and says why when no path came, under the field, until a path is picked", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([field("keyFile", "string", { browse: { kind: "file" } })])
    engine.page()
    const browse = screen.getByRole("button", { name: "Browse for Key File" })
    await user.click(browse)
    expect(engine.sent).toEqual([])
    expect(screen.queryByRole("alert")).toBeNull()
    engine.picks({ _tag: "Failed", said: "The dialog couldn't open: the window is gone" })
    await user.click(browse)
    expect(engine.sent).toEqual([])
    expect(screen.getByRole("alert").textContent).toBe(
      "The dialog couldn't open: the window is gone",
    )
    engine.picks({ _tag: "Picked", text: "/Users/me/keys/sa.json" })
    await user.click(browse)
    expect(engine.sent).toEqual([{ keyFile: "/Users/me/keys/sa.json" }])
    expect(screen.queryByRole("alert")).toBeNull()
    expect(engine.browsed).toEqual([{ kind: "file" }, { kind: "file" }, { kind: "file" }])
  })

  it("draws a field's Browse… off while the dialog shows, so a second click opens no second dialog, and on again once it closes", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([field("keyFile", "string", { browse: { kind: "file" } })])
    engine.page()
    const browse = screen.getByRole("button", { name: "Browse for Key File" }) as HTMLButtonElement
    const closeDialog = engine.holdsDialog()
    await user.click(browse)
    expect([browse.disabled, browse.getAttribute("aria-disabled")]).toEqual([false, "true"])
    await user.click(browse)
    expect(engine.browsed).toEqual([{ kind: "file" }])
    await act(async () => closeDialog())
    await waitFor(() =>
      expect([browse.disabled, browse.getAttribute("aria-disabled")]).toEqual([false, null]),
    )
  })

  it("draws no Browse… for a secret field, whatever it takes: a path picked would enter as text, and the box hides its text", () => {
    lateEngine([
      field("keyFile", "string", { sensitive: true, browse: { kind: "file" } }),
      field("keyPath", "string", { browse: { kind: "file" } }),
    ]).page()
    expect(inside(screen.getByTestId("field-keyFile")).queryByRole("button")).toBeNull()
    expect(
      inside(screen.getByTestId("field-keyPath")).getByRole("button", {
        name: "Browse for Key Path",
      }),
    ).toBeTruthy()
  })

  it("draws a field's Browse… disabled while the field takes no typing", () => {
    lateEngine([
      field("localCheckout", "string", {
        browse: { kind: "folder", relativeTo: "working" },
        readOnly: "locked",
        value: shown("infra-live"),
      }),
    ]).page()
    expect(
      (screen.getByRole("button", { name: "Browse for Local Checkout" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
  })

  it("shows a description as a tip behind an (i) beside the label, not under the field, and another under its field", async () => {
    lateEngine([
      field("ref", "string", {
        description: described("The branch or tag to clone."),
        descriptionAsTip: true,
      }),
      field("repoPath", "string", { description: described("One folder of it.") }),
    ]).page()
    const ref = screen.getByTestId("field-ref")
    expect(ref.textContent).not.toContain("The branch or tag to clone.")
    expect(box("Ref").value).toBe("")
    const tip = inside(ref).getByRole("button", { name: "More information about Ref" })
    act(() => tip.focus())
    await waitFor(() =>
      expect(screen.getByRole("tooltip").textContent).toContain("The branch or tag to clone."),
    )
    expect(screen.getByTestId("field-repoPath").textContent).toContain("One folder of it.")
    expect(inside(screen.getByTestId("field-repoPath")).queryByRole("button")).toBeNull()
  })

  it("draws a multiline string as a box of several lines, and sends its line breaks", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("PRDescription", "string", { multiline: true, value: shown("## Summary\n- a VPC") }),
      field("PRTitle", "string", { value: shown("Add a VPC") }),
    ])
    engine.page()
    const description = box("PR Description")
    expect(description.tagName).toBe("TEXTAREA")
    expect(description.value).toBe("## Summary\n- a VPC")
    expect(box("PR Title").tagName).toBe("INPUT")

    await user.type(description, "{Enter}- its subnets")
    expect(engine.sent.at(-1)).toEqual({ PRDescription: "## Summary\n- a VPC\n- its subnets" })
  })

  it("sends each change as its type takes it, and shows what the engine holds", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("Name", "string", { value: shown("web") }),
      field("Replicas", "int", { value: shown(2) }),
      field("Ratio", "float"),
      field("AddAdditionalCommonVariables", "bool"),
      field("DefaultRegion", "enum", {
        options: ["us-east-1", "eu-west-1"],
        optionLabels: { "eu-west-1": "Ireland" },
        value: shown("us-east-1"),
      }),
    ])
    engine.page()
    expect(box("Name").value).toBe("web")
    const replicas = screen.getByRole("spinbutton", { name: "Replicas" }) as HTMLInputElement
    expect(replicas.value).toBe("2")
    const ratio = screen.getByRole("spinbutton", { name: "Ratio" }) as HTMLInputElement
    expect(ratio.value).toBe("")
    const region = screen.getByRole("combobox", { name: "Default Region" }) as HTMLSelectElement
    expect(region.value).toBe("us-east-1")
    expect([...region.options].map((option) => option.text)).toEqual(["us-east-1", "Ireland"])

    await user.type(box("Name"), "s")
    await user.clear(replicas)
    await user.type(replicas, "3")
    await user.type(ratio, "0.5")
    // user-event drops a trailing zero after a decimal point, which a person can type.
    fireEvent.change(ratio, { target: { value: "0.50" } })
    await user.click(screen.getByRole("checkbox", { name: "Add Additional Common Variables" }))
    await user.selectOptions(region, "Ireland")
    const last = (name: string) => engine.sent.filter((values) => name in values).at(-1)?.[name]
    expect(
      ["Name", "Replicas", "Ratio", "AddAdditionalCommonVariables", "DefaultRegion"].map(last),
    ).toEqual(["webs", 3, 0.5, true, "eu-west-1"])
    expect(engine.sent.slice(0, 3)).toEqual([{ Name: "webs" }, { Replicas: "" }, { Replicas: 3 }])
    expect(engine.sent.every((values) => typeof (values["Ratio"] ?? 0) === "number")).toBe(true)
    expect(ratio.value).toBe("0.50")
    expect(replicas.value).toBe("3")
  })

  it("keeps every keystroke and the cursor while the engine answers late and its views lag", async () => {
    const user = userEvent.setup()
    const name = (value?: string) =>
      field("Name", "string", value === undefined ? {} : { value: shown(value) })
    const engine = lateEngine([name()])
    engine.page()
    await user.type(box("Name"), "abc")
    await engine.answer()
    await engine.show([name("a")], 1)
    expect(box("Name").value).toBe("abc")
    await user.keyboard("{ArrowLeft}X")
    expect(box("Name").value).toBe("abXc")
    expect(box("Name").selectionStart).toBe(3)
    await engine.answer()
    await engine.answer()
    await engine.answer()
    await engine.show([name("ab")], 2)
    expect(box("Name").value).toBe("abXc")
    await user.keyboard("Y")
    expect(box("Name").value).toBe("abXYc")
    expect(box("Name").selectionStart).toBe(4)
    await engine.answer()
    await engine.show([name("abXc")], 4)
    expect(box("Name").value).toBe("abXYc")
    await engine.show([name("abXYc")], 5)
    expect(box("Name").value).toBe("abXYc")
    expect(box("Name").selectionStart).toBe(4)
    expect(engine.sent.map((values) => values["Name"])).toEqual(["a", "ab", "abc", "abXc", "abXYc"])
    await engine.show([name("set elsewhere")], 6)
    expect(box("Name").value).toBe("set elsewhere")
  })

  it("keeps a value typed back to one the engine showed until the engine answers it", async () => {
    const user = userEvent.setup()
    const name = (value: string) => field("Name", "string", { value: shown(value) })
    const engine = lateEngine([name("a")])
    engine.page()
    await user.type(box("Name"), "b")
    await engine.answer()
    await user.keyboard("{Backspace}")
    await engine.show([name("a")])
    await engine.show([name("ab")], 1)
    expect(box("Name").value).toBe("a")
    await engine.answer()
    expect(box("Name").value).toBe("a")
    await engine.show([name("a")], 2)
    expect(box("Name").value).toBe("a")
    expect(engine.sent).toEqual([{ Name: "ab" }, { Name: "a" }])
  })

  it.each([3, 4])(
    "shows another writer's value in a view read at or after the last answer, here %d, and not before",
    async (at) => {
      const user = userEvent.setup()
      const name = (value: string) => field("Name", "string", { value: shown(value) })
      const engine = lateEngine([field("Name", "string")])
      engine.page()
      await user.type(box("Name"), "bar")
      while (engine.waiting() > 0) await engine.answer()
      await engine.show([name("ba")], 2)
      expect(box("Name").value).toBe("bar")
      await engine.show([name("foo")], at)
      expect(box("Name").value).toBe("foo")
    },
  )

  it("shows the engine's value again once a value it never answered has ended", async () => {
    const user = userEvent.setup()
    const name = (value: string) => field("Name", "string", { value: shown(value) })
    const engine = lateEngine([name("a")])
    engine.page()
    await user.type(box("Name"), "b")
    await engine.die()
    expect(box("Name").value).toBe("a")
    await engine.show([name("ab")])
    await engine.show([name("set elsewhere")])
    expect(box("Name").value).toBe("set elsewhere")
  })

  it("waits, after a value the engine never answered, for a view of the last one it answered", async () => {
    const user = userEvent.setup()
    const name = (value: string) => field("Name", "string", { value: shown(value) })
    const engine = lateEngine([name("a")])
    engine.page()
    await user.type(box("Name"), "b")
    await engine.answer()
    await user.type(box("Name"), "c")
    await engine.die()
    await engine.show([name("a")])
    expect(box("Name").value).toBe("abc")
    await engine.show([name("ab")], 1)
    expect(box("Name").value).toBe("ab")
  })

  it("shows what the engine holds once a field the person emptied is empty, or turns read-only", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("Name", "string", { value: shown("a") }),
      field("Region", "string"),
    ])
    engine.page()
    await user.clear(box("Name"))
    await user.type(box("Region"), "x")
    while (engine.waiting() > 0) await engine.answer()
    await engine.show([
      field("Name", "string"),
      field("Region", "string", { readOnly: "inherited", value: shown("eu-west-1") }),
    ])
    expect(box("Region (inherited)").value).toBe("eu-west-1")
    await engine.show([field("Name", "string", { value: shown("b") }), field("Region", "string")])
    expect([box("Name").value, box("Region").value]).toEqual(["b", ""])
  })

  it("says whether a read-only field is inherited or locked, and shows its value, and the engine's error on it, in a control that can't change", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("Region", "string", { readOnly: "inherited", value: shown("eu-west-1") }),
      field("Replicas", "int", {
        readOnly: "locked",
        value: shown(0),
        error: "Replicas must be at least 1.",
      }),
      field("Public", "bool", { readOnly: "locked", required: true, value: shown(true) }),
    ])
    engine.page(true)
    const region = box("Region (inherited)")
    expect(region.value).toBe("eu-west-1")
    expect(region.disabled).toBe(true)
    await user.type(region, "x")
    expect(region.value).toBe("eu-west-1")
    const replicas = screen.getByRole("spinbutton", { name: "Replicas (locked)" })
    expect((replicas as HTMLInputElement).disabled).toBe(true)
    expect(screen.getByTestId("field-Replicas").textContent).toContain(
      "Replicas must be at least 1.",
    )
    const visible = screen.getByRole("checkbox", { name: "Public (locked)" }) as HTMLInputElement
    expect([visible.checked, visible.disabled]).toEqual([true, true])
    await user.click(visible)
    expect(engine.sent).toEqual([])
  })

  it("draws a field the block's view sets read-only, saying it is set above, with no Reset and no required mark", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("region", "string", { readOnly: "view", required: true, value: shown("eu-west-1") }),
      field("zone", "string", { readOnly: "view", required: true }),
    ])
    engine.page()
    const region = box("Region (set above)")
    expect([region.value, region.disabled]).toEqual(["eu-west-1", true])
    await user.type(region, "x")
    expect(region.value).toBe("eu-west-1")
    expect(box("Zone (set above)").value).toBe("")
    expect(screen.getByTestId("field-zone").textContent).not.toContain("*")
    expect(screen.queryByRole("button", { name: /reset/i })).toBeNull()
    expect(engine.sent).toEqual([])
  })

  it("never shows a sensitive field's value, and sends what the person types in it", async () => {
    const user = userEvent.setup()
    const hidden = { _tag: "Hidden" as const }
    const engine = lateEngine([
      field("DbPassword", "string", { sensitive: true, value: hidden }),
      field("Pin", "int", { sensitive: true }),
      field("Secrets", "map", { sensitive: true, value: hidden }),
    ])
    const { container } = engine.page()
    const password = screen.getByLabelText("DB Password") as HTMLInputElement
    expect([password.type, password.value, password.placeholder]).toEqual([
      "password",
      "",
      "Hidden: it is sensitive.",
    ])
    await user.type(password, "hu")
    await user.type(screen.getByLabelText("Pin"), "42")
    while (engine.waiting() > 0) await engine.answer()
    await engine.show([
      field("DbPassword", "string", { sensitive: true, value: hidden }),
      field("Pin", "int", { sensitive: true, value: hidden }),
      field("Secrets", "map", { sensitive: true, value: hidden }),
    ])
    expect(password.value).toBe("hu")
    expect(container.textContent).not.toContain("hu")
    expect(engine.sent).toEqual([
      { DbPassword: "h" },
      { DbPassword: "hu" },
      { Pin: 4 },
      { Pin: 42 },
    ])
    expect(screen.getByTestId("field-Secrets").textContent).toBe(
      "SecretsHidden: it is sensitive. The window can't enter a sensitive map yet.",
    )
    expect(container.querySelectorAll("input").length).toBe(2)
  })

  it("reads a number typed in a sensitive field as a number box reads it: nothing until it is one", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("Plain", "int"),
      field("Pin", "int", { sensitive: true }),
      field("Rate", "float", { sensitive: true }),
      field("Big", "float", { sensitive: true }),
      field("Code", "int", { sensitive: true }),
    ])
    engine.page()
    await user.type(screen.getByLabelText("Plain"), "-5")
    await user.type(screen.getByLabelText("Pin"), "-5")
    await user.type(screen.getByLabelText("Rate"), "-.5e-1")
    await user.type(screen.getByLabelText("Big"), "2.5e999")
    await user.type(screen.getByLabelText("Code"), "5-5")
    while (engine.waiting() > 0) await engine.answer()
    const read = (name: string, typed: ReadonlyArray<readonly [string, number | ""]>) =>
      typed.map(([, value]) => ({ [name]: value }))
    expect(engine.sent).toEqual([
      { Plain: -5 },
      ...read("Pin", [
        ["-", ""],
        ["-5", -5],
      ]),
      ...read("Rate", [
        ["-", ""],
        ["-.", ""],
        ["-.5", -0.5],
        ["-.5e", ""],
        ["-.5e-", ""],
        ["-.5e-1", -0.05],
      ]),
      ...read("Big", [
        ["2", 2],
        ["2.", ""],
        ["2.5", 2.5],
        ["2.5e", ""],
        ["2.5e9", 2.5e9],
        ["2.5e99", 2.5e99],
        ["2.5e999", ""],
      ]),
      ...read("Code", [
        ["5", 5],
        ["5-", ""],
        ["5-5", ""],
      ]),
    ])
  })

  it("shows an enum's empty option as chosen when the field holds it", () => {
    lateEngine([field("Suffix", "enum", { options: ["", "-dev"], value: shown("") })]).page()
    const suffix = screen.getByRole("combobox", { name: "Suffix" }) as HTMLSelectElement
    expect([...suffix.options].map((option) => option.text)).toEqual(["", "-dev"])
    expect(suffix.value).toBe("")
  })

  it("chooses an enum's option, and says so when the field holds none of them", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("Size", "enum", { options: ["s", "m"] }),
      field("Tier", "enum", { options: ["free", "paid"], value: shown("legacy") }),
    ])
    engine.page()
    const size = screen.getByRole("combobox", { name: "Size" }) as HTMLSelectElement
    expect([size.value, size.selectedOptions[0]?.text]).toEqual(["", "Select…"])
    const tier = screen.getByRole("combobox", { name: "Tier" }) as HTMLSelectElement
    expect([...tier.options].map((option) => [option.text, option.disabled])).toEqual([
      ["legacy", true],
      ["free", false],
      ["paid", false],
    ])
    expect(tier.value).toBe("legacy")
    await user.selectOptions(size, "m")
    expect(engine.sent).toEqual([{ Size: "m" }])
    expect(size.value).toBe("m")
  })

  it("draws a field's invisible characters as marks in a note under it, and an enum's options' values as marks, sending the option as it is written", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("Name", "string", { value: shown("web\u202Es") }),
      field("Plain", "string", { value: shown("webs") }),
      field("Size", "enum", { options: ["s\u200Bm", "xl"], value: shown("xl") }),
    ])
    engine.page()
    const notes = screen.getAllByRole("note").map((note) => note.textContent)
    expect(notes).toEqual(["This value holds characters no one can see: web[U+202E]s"])
    const size = screen.getByRole("combobox", { name: "Size" }) as HTMLSelectElement
    expect([...size.options].map((option) => option.value)).toEqual(["s[U+200B]m", "xl"])
    await user.selectOptions(size, "s[U+200B]m")
    expect(engine.sent).toEqual([{ Size: "s\u200Bm" }])
  })

  it("says nothing of what is typed in a sensitive field, which holds a character no one sees, where a field that isn't sensitive does", async () => {
    const engine = lateEngine([
      field("Token", "string", { sensitive: true, value: { _tag: "Hidden" } }),
      field("Name", "string", { value: shown("web") }),
    ])
    engine.page()
    fireEvent.change(screen.getByLabelText("Token"), { target: { value: "s3cr3t\u200Bkey" } })
    expect(screen.queryAllByRole("note")).toEqual([])
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "web\u202Es" } })
    expect(screen.getAllByRole("note").map((note) => note.textContent)).toEqual([
      "This value holds characters no one can see: web[U+202E]s",
    ])
  })

  it("names a field's test id, and selects the option its value is, by the field's name and the option as marks, where a name or option holds a character no one sees", () => {
    const engine = lateEngine([
      field("so\u202Eurce", "enum", {
        options: ["clone", "local"],
        tabs: { icons: {}, label: "Repository source" },
        value: shown("local"),
      }),
      field("Size", "enum", { options: ["xl", "s\u200Bm"], value: shown("s\u200Bm") }),
    ])
    engine.page()
    expect(screen.getByTestId("field-so[U+202E]urce")).toBeDefined()
    expect((screen.getByRole("combobox", { name: "Size" }) as HTMLSelectElement).value).toBe(
      "s[U+200B]m",
    )
  })

  it("draws an enum as tabs when its view asks: a tab per option with its icon, the chosen one selected, no label or Reset over them, named as the view says, and sends the one clicked", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("source", "enum", {
        options: ["clone", "local"],
        optionLabels: { clone: "Clone from remote", local: "Use local checkout" },
        tabs: { icons: { clone: "cloud" }, label: "Repository source" },
        required: true,
        default: "local",
        value: shown("clone"),
        description: described("Where the repository comes from."),
        descriptionAsTip: true,
      }),
    ])
    engine.page()
    const tabs = screen.getByRole("tablist", { name: "Repository source" })
    expect(
      inside(tabs)
        .getAllByRole("tab")
        .map((tab) => [
          tab.textContent,
          tab.getAttribute("aria-selected"),
          tab.querySelector("svg") !== null,
        ]),
    ).toEqual([
      ["Clone from remote", "true", true],
      ["Use local checkout", "false", false],
    ])
    expect(screen.queryByRole("combobox")).toBeNull()
    const drawn = screen.getByTestId("field-source")
    expect(drawn.querySelector("label")).toBeNull()
    expect(inside(drawn).queryByRole("button")).toBeNull()
    await user.click(inside(tabs).getByRole("tab", { name: "Use local checkout" }))
    expect(engine.sent).toEqual([{ source: "local" }])
    expect(inside(tabs).getByRole("tab", { name: "Use local checkout" })).toHaveProperty(
      "ariaSelected",
      "true",
    )
    cleanup()
    lateEngine([field("source", "enum", { options: ["clone"], tabs: { icons: {} } })]).page()
    expect(screen.getByRole("tablist", { name: "Source" })).toBeDefined()
  })
})

describe("FormView's read-only tabs", () => {
  it("draws a read-only enum's tabs, locked or set by the block's view, each off, and a click sends nothing", async () => {
    const user = userEvent.setup()
    for (const readOnly of ["locked", "view"] as const) {
      const engine = lateEngine([
        field("source", "enum", {
          options: ["clone", "local"],
          tabs: { icons: {} },
          readOnly,
          value: shown("clone"),
        }),
      ])
      engine.page()
      const tabs = screen.getAllByRole("tab")
      expect(tabs.map((tab) => tab.hasAttribute("disabled"))).toEqual([true, true])
      await user.click(screen.getByRole("tab", { name: "local" }))
      expect(engine.sent).toEqual([])
      cleanup()
    }
  })
})

describe("FormView's options from a block's output that has not run", () => {
  const blocks = (...ids: ReadonlyArray<string>) =>
    ids.map((id) => Schema.decodeSync(BlockId)(id)) as [BlockId, ...Array<BlockId>]
  const WORDS = "Waiting for list_regions to be done. The options come from its output."
  const waits = (name: string) => screen.queryByTestId(`options-waiting-${name}`)

  it("draws the line in place of a drop-down, linking the block, and the drop-down once the block has run", async () => {
    const waiting = field("Region", "enum", { optionsWaitFor: blocks("list_regions") })
    const engine = lateEngine([waiting], [], new Set(["list_regions"]))
    engine.page()
    expect(waits("Region")?.textContent).toBe(WORDS)
    expect(inside(waits("Region")!).getByRole("link", { name: "list_regions" })).toBeDefined()
    expect(screen.queryByRole("combobox")).toBeNull()
    expect(screen.getByTestId("field-Region").textContent).toContain("Region")
    await engine.show([field("Region", "enum", { options: ["eastus", "westus2"] })])
    expect(waits("Region")).toBeNull()
    expect(
      [...screen.getByRole<HTMLSelectElement>("combobox", { name: "Region" }).options].map(
        (option) => option.value,
      ),
    ).toEqual(["", "eastus", "westus2"])
  })

  it("draws the line in place of a list's picker, not a box to type items in that the engine would refuse", async () => {
    const engine = lateEngine(
      [
        field("AllowedRegions", "list", {
          items: { _tag: "Choices" },
          optionsWaitFor: blocks("list_regions"),
        }),
      ],
      [],
      new Set(["list_regions"]),
    )
    engine.page()
    expect(waits("AllowedRegions")?.textContent).toBe(WORDS)
    expect(screen.queryByRole("textbox")).toBeNull()
    expect(screen.queryByRole("combobox")).toBeNull()
    expect(screen.queryByRole("button", { name: "Add" })).toBeNull()
    await engine.show([
      field("AllowedRegions", "list", {
        items: { _tag: "Choices", options: ["eastus", "westus2"] },
        value: shown([]),
      }),
    ])
    expect(waits("AllowedRegions")).toBeNull()
    expect(screen.getByRole("combobox", { name: "Allowed Regions" }).textContent).toBe(
      "Select options...",
    )
  })

  it("draws it in place of tabs and of a sensitive choice, and not for a field whose options are listed", () => {
    lateEngine([
      field("source", "enum", {
        tabs: { icons: {}, label: "Source" },
        optionsWaitFor: blocks("list_regions"),
      }),
      field("token", "enum", { sensitive: true, optionsWaitFor: blocks("list_regions") }),
      field("Size", "enum", { options: ["s", "m"] }),
    ]).page()
    expect(waits("source")?.textContent).toBe(WORDS)
    expect(waits("token")?.textContent).toBe(WORDS)
    expect(waits("Size")).toBeNull()
    expect(screen.queryByRole("tablist")).toBeNull()
    expect(globalThis.document.querySelector("input[type=password]")).toBeNull()
    expect(screen.getAllByRole("combobox")).toHaveLength(1)
  })

  it("names each block it waits for in the order given, a link for each the page draws and text for the rest", () => {
    lateEngine(
      [field("Region", "enum", { optionsWaitFor: blocks("list_regions", "list_zones") })],
      [],
      new Set(["list_regions"]),
    ).page()
    expect(waits("Region")?.textContent).toBe(
      "Waiting for list_regions, list_zones to be done. The options come from its output.",
    )
    expect(
      inside(waits("Region")!)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["list_regions"])
  })

  it("goes to the block when its link is clicked, and focuses its frame", async () => {
    const user = userEvent.setup()
    const frame = globalThis.document.createElement("section")
    frame.id = "runbook-block-list_regions"
    globalThis.document.body.append(frame)
    const element = globalThis.window.Element.prototype
    const ownScroll = element.scrollIntoView
    const scrolled: Array<string> = []
    element.scrollIntoView = function (this: Element) {
      scrolled.push(this.id)
    }
    try {
      lateEngine(
        [field("Region", "enum", { optionsWaitFor: blocks("list_regions") })],
        [],
        new Set(["list_regions"]),
      ).page()
      await user.click(inside(waits("Region")!).getByRole("link", { name: "list_regions" }))
      expect(scrolled).toEqual(["runbook-block-list_regions"])
      expect(globalThis.document.activeElement).toBe(frame)
    } finally {
      element.scrollIntoView = ownScroll
      frame.remove()
    }
  })
})

describe("FormView's Write and Preview", () => {
  const words = (value: string): TreeNode => ({ type: "text", value })
  const paragraph = (...children: TreeNode[]): TreeNode => ({ type: "paragraph", children })
  const root = (...children: TreeNode[]): Previewed => ({
    _tag: "Previewed",
    tree: { type: "root", children },
  })
  const SUMMARY = root(
    { type: "heading", depth: 2, children: [words("Summary")] },
    {
      type: "list",
      ordered: false,
      start: null,
      spread: false,
      children: [
        {
          type: "listItem",
          spread: false,
          checked: null,
          children: [paragraph(words("Adds the VPC module"))],
        },
      ],
    },
  )
  const TEXT = "## Summary\n- Adds the VPC module"
  const description = (rest: Rest<"string"> = {}) =>
    field("PRDescription", "string", { multiline: true, markdown: true, ...rest })
  const tab = (name: string) => screen.getByRole("tab", { name })
  const chosen = () =>
    screen
      .getAllByRole("tab")
      .filter((each) => each.getAttribute("aria-selected") === "true")
      .map((each) => each.textContent)
  const panel = () => screen.getByRole("tabpanel")

  it("draws Write and Preview over the box of a multiline markdown string, Write chosen, and the box is named by its label", () => {
    const engine = lateEngine([description({ value: shown(TEXT) })])
    engine.page()
    expect(
      inside(screen.getByRole("tablist", { name: "Write or preview" }))
        .getAllByRole("tab")
        .map((each) => each.textContent),
    ).toEqual(["Write", "Preview"])
    expect(chosen()).toEqual(["Write"])
    expect(box("PR Description").tagName).toBe("TEXTAREA")
    expect(box("PR Description").value).toBe(TEXT)
    expect(engine.previewed).toEqual([])
  })

  it("draws Write and Preview over any multiline markdown string, whatever its name", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("ReleaseNotes", "string", { multiline: true, markdown: true, value: shown(TEXT) }),
    ])
    engine.previews(SUMMARY)
    engine.page()
    expect(
      inside(screen.getByRole("tablist", { name: "Write or preview" }))
        .getAllByRole("tab")
        .map((each) => each.textContent),
    ).toEqual(["Write", "Preview"])
    await user.click(tab("Preview"))
    expect(await screen.findByRole("heading", { name: "Summary", level: 2 })).toBeDefined()
    expect(engine.previewed).toEqual([TEXT])
  })

  it("draws no tabs on a string that is not both multiline and markdown, nor on a secret", () => {
    lateEngine([
      field("Title", "string", { markdown: true }),
      field("Notes", "string", { multiline: true }),
      field("Token", "string", { multiline: true, markdown: true, sensitive: true }),
      field("Count", "int"),
    ]).page()
    expect(screen.queryAllByRole("tab").length).toBe(0)
  })

  it("shows what the engine gives for the box's text in place of the box, once for each click of Preview", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([description({ value: shown(TEXT) })])
    engine.previews(SUMMARY)
    engine.page()
    await user.click(tab("Preview"))
    expect(chosen()).toEqual(["Preview"])
    expect(await screen.findByRole("heading", { name: "Summary", level: 2 })).toBeDefined()
    expect(inside(panel()).getByRole("listitem").textContent).toBe("Adds the VPC module")
    expect(screen.queryByRole("textbox", { name: "PR Description" })).toBeNull()
    expect(engine.previewed).toEqual([TEXT])
    await user.click(tab("Preview"))
    expect(engine.previewed).toEqual([TEXT])
  })

  it("gives the box back with its text on Write, asks nothing, and asks again for the next Preview", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([description({ value: shown(TEXT) })])
    engine.previews(SUMMARY)
    engine.page()
    await user.click(tab("Preview"))
    await screen.findByRole("heading", { name: "Summary" })
    await user.click(tab("Write"))
    expect(chosen()).toEqual(["Write"])
    expect(box("PR Description").value).toBe(TEXT)
    expect(screen.queryByRole("heading", { name: "Summary" })).toBeNull()
    expect(engine.previewed).toEqual([TEXT])
    await user.click(tab("Preview"))
    await waitFor(() => expect(engine.previewed).toEqual([TEXT, TEXT]))
  })

  it("previews the text the person typed, which the engine has not answered yet", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([description({ value: shown("## Summary") })])
    engine.page()
    await user.type(box("PR Description"), "{Enter}- Adds the VPC module")
    await user.click(tab("Preview"))
    await waitFor(() => expect(engine.previewed).toEqual([TEXT]))
  })

  it("previews what a value with {{ }} comes to, as the run sends it, a linked default's and a typed one's, until the person types over it", async () => {
    const user = userEvent.setup()
    const written = "Fixes {{ .inputs.ticket }}"
    const linked = lateEngine([
      description({
        default: written,
        linkedDefault: true,
        value: shown(written),
        resolvedValue: shown("Fixes ACME-1"),
      }),
    ])
    linked.page()
    await user.click(tab("Preview"))
    await waitFor(() => expect(linked.previewed).toEqual(["Fixes ACME-1"]))
    cleanup()
    const typed = lateEngine([
      description({ value: shown(written), resolvedValue: shown("Fixes ACME-1") }),
    ])
    typed.page()
    await user.click(tab("Preview"))
    await waitFor(() => expect(typed.previewed).toEqual(["Fixes ACME-1"]))
    await user.click(tab("Write"))
    await user.type(box("PR Description"), " now")
    await user.click(tab("Preview"))
    await waitFor(() => expect(typed.previewed).toEqual(["Fixes ACME-1", `${written} now`]))
  })

  it("asks again for the text it shows when the text changes under it, so it never shows an older one", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([description({ value: shown("one") })])
    engine.page()
    await user.click(tab("Preview"))
    await waitFor(() => expect(engine.previewed).toEqual(["one"]))
    engine.previews(root(paragraph(words("two"))))
    await engine.show([description({ value: shown("two") })])
    await waitFor(() => expect(engine.previewed).toEqual(["one", "two"]))
    expect(await screen.findByText("two")).toBeDefined()
  })

  it("shows no preview of an older text while the engine reads the newer one", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([description({ value: shown("one") })])
    engine.previews(root(paragraph(words("what one comes to"))))
    engine.page()
    await user.click(tab("Preview"))
    expect(await screen.findByText("what one comes to")).toBeDefined()
    const answer = engine.holdsPreviews()
    engine.previews(root(paragraph(words("what two comes to"))))
    await engine.show([description({ value: shown("two") })])
    await waitFor(() => expect(engine.previewed).toEqual(["one", "two"]))
    expect(screen.queryByText("what one comes to")).toBeNull()
    expect(panel().getAttribute("aria-busy")).toBe("true")
    answer()
    expect(await screen.findByText("what two comes to")).toBeDefined()
    expect(panel().getAttribute("aria-busy")).toBe("false")
  })

  it("says there is nothing to preview for an empty text or one of spaces and line breaks, and asks the engine nothing", async () => {
    const user = userEvent.setup()
    for (const value of [undefined, shown(""), shown("  \n ")]) {
      const engine = lateEngine([description(value === undefined ? {} : { value })])
      engine.page()
      await user.click(tab("Preview"))
      expect(screen.getByText("Nothing to preview")).toBeDefined()
      expect(engine.previewed).toEqual([])
      cleanup()
    }
  })

  it("says there is nothing to preview in italics", async () => {
    const user = userEvent.setup()
    lateEngine([description({})]).page()
    await user.click(tab("Preview"))
    const drawnWith = [...screen.getByText("Nothing to preview").classList]
    const css = readFileSync(new URL("./app.css", import.meta.url), "utf8")
    const applied = Array.from(css.matchAll(/([^{};]+)\{([^{}]*)\}/g), ([, selector, body]) =>
      drawnWith.some((name) => selector!.trim() === `.${name}`) ? body!.split(/[\s;]+/) : [],
    )
    expect(applied.flat()).toContain("italic")
  })

  it("says why a text is not previewed, in the engine's words, and why no preview came", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([description({ value: shown(TEXT) })])
    const refused =
      "The text holds more than 1,000 list items, the most a preview reads, so it isn't previewed. It is sent as written."
    engine.previews({ _tag: "Refused", said: refused })
    engine.page()
    await user.click(tab("Preview"))
    expect(await screen.findByText(refused)).toBeDefined()
    expect(screen.queryByRole("heading")).toBeNull()
    await user.click(tab("Write"))
    const failed =
      "Couldn't preview: Runbooks stopped responding. Quit and open it again. Details: the connection closed"
    engine.previews({ _tag: "Failed", said: failed })
    await user.click(tab("Preview"))
    expect((await screen.findByRole("alert")).textContent).toBe(failed)
  })

  it("draws the tree as the walk draws a text with no runbook: HTML as text, and an image, remote or in assets/, as its alt text and address", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([description({ value: shown(TEXT) })])
    engine.previews(
      root(
        paragraph(
          { type: "html", value: "<img src=x onerror=alert(1)>" },
          { type: "image", url: "https://example.com/logo.png", alt: "Logo" },
          { type: "image", url: "assets/diagram.png", alt: "Diagram" },
        ),
      ),
    )
    engine.page()
    await user.click(tab("Preview"))
    await screen.findByText(/Logo/)
    expect(panel().querySelector("img")).toBeNull()
    expect(panel().textContent).toContain("<img src=x onerror=alert(1)>")
    expect(panel().textContent).toContain("Image: Logo (https://example.com/logo.png)")
    expect(panel().textContent).toContain("Image: Diagram (assets/diagram.png)")
  })

  it("moves between Write and Preview with the arrow keys, Home and End, and holds one tab in the tab order", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([description({ value: shown(TEXT) })])
    engine.previews(SUMMARY)
    engine.page()
    const order = () => screen.getAllByRole("tab").map((each) => [each.textContent, each.tabIndex])
    expect(order()).toEqual([
      ["Write", 0],
      ["Preview", -1],
    ])
    expect(tab("Write").getAttribute("aria-controls")).toBe(panel().id)
    expect(tab("Preview").hasAttribute("aria-controls")).toBe(false)
    tab("Write").focus()
    await user.keyboard("{ArrowRight}")
    expect(chosen()).toEqual(["Preview"])
    expect(document.activeElement).toBe(tab("Preview"))
    expect(order()).toEqual([
      ["Write", -1],
      ["Preview", 0],
    ])
    expect(await screen.findByRole("heading", { name: "Summary" })).toBeDefined()
    await user.keyboard("{ArrowRight}")
    expect(chosen()).toEqual(["Write"])
    expect(document.activeElement).toBe(tab("Write"))
    await user.keyboard("{ArrowLeft}")
    expect(chosen()).toEqual(["Preview"])
    await user.keyboard("{Home}")
    expect(chosen()).toEqual(["Write"])
    await user.keyboard("{End}")
    expect(chosen()).toEqual(["Preview"])
    expect(tab("Preview").getAttribute("aria-controls")).toBe(panel().id)
    expect(tab("Write").hasAttribute("aria-controls")).toBe(false)
  })

  it("draws Preview as tall as the box it takes the place of", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([description({ value: shown(TEXT) })])
    engine.previews(SUMMARY)
    engine.page()
    // The test's page has no layout: give the box's panel a window's height.
    Object.defineProperty(panel(), "offsetHeight", { configurable: true, value: 180 })
    await user.click(tab("Preview"))
    expect(panel().style.height).toBe("180px")
  })

  it("draws a task list's boxes ticked or not, and not to be ticked, in the preview", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([description({ value: shown("- [x] done\n- [ ] to do") })])
    const item = (checked: boolean, value: string): TreeNode => ({
      type: "listItem",
      spread: false,
      checked,
      children: [paragraph(words(value))],
    })
    engine.previews(
      root({
        type: "list",
        ordered: false,
        start: null,
        spread: false,
        children: [item(true, "done"), item(false, "to do")],
      }),
    )
    engine.page()
    await user.click(tab("Preview"))
    const boxes = await inside(panel()).findAllByRole("checkbox")
    expect(
      boxes.map((each) => [
        (each as HTMLInputElement).checked,
        (each as HTMLInputElement).disabled,
      ]),
    ).toEqual([
      [true, true],
      [false, true],
    ])
  })

  it("previews a read-only description too, whose box takes no typing", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([description({ value: shown(TEXT), readOnly: "locked" })])
    engine.previews(SUMMARY)
    engine.page()
    expect(box("PR Description (locked)").disabled).toBe(true)
    await user.click(tab("Preview"))
    expect(await screen.findByRole("heading", { name: "Summary" })).toBeDefined()
  })
})

describe("FormView's lists and maps", () => {
  const within = (name: string) => screen.getByTestId(`field-${name}`)
  const entries = (name: string) =>
    [...within(name).querySelectorAll("li")].map((li) => li.textContent)
  const removes = (name: string) =>
    [...within(name).querySelectorAll("li button")].map((button) =>
      button.getAttribute("aria-label"),
    )

  it("adds a list's entries with Enter or Add, trimmed, and removes them", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([field("AllowedIPs", "list", { value: shown(["10.0.0.0/8"]) })])
    engine.page()
    const entry = screen.getByPlaceholderText("Type an entry and press Enter...")
    expect(screen.getByLabelText("Allowed IPs")).toBe(entry)
    await user.type(entry, " 10.1.0.0/16 ")
    fireEvent.keyDown(entry, { key: "Enter", isComposing: true })
    expect(engine.sent).toEqual([])
    await user.keyboard("{Enter}")
    expect(engine.sent).toEqual([{ AllowedIPs: ["10.0.0.0/8", "10.1.0.0/16"] }])
    await user.type(entry, "   ")
    await user.click(screen.getByRole("button", { name: "Add" }))
    await user.type(entry, "10.2.0.0/16")
    await user.click(screen.getByRole("button", { name: "Add" }))
    expect(entries("AllowedIPs")).toEqual(["10.0.0.0/8", "10.1.0.0/16", "10.2.0.0/16"])
    expect(removes("AllowedIPs")).toEqual([
      "Remove 10.0.0.0/8",
      "Remove 10.1.0.0/16",
      "Remove 10.2.0.0/16",
    ])
    expect(entry).toHaveProperty("value", "")
    await user.click(screen.getByRole("button", { name: "Remove 10.1.0.0/16" }))
    expect(engine.sent).toEqual([
      { AllowedIPs: ["10.0.0.0/8", "10.1.0.0/16"] },
      { AllowedIPs: ["10.0.0.0/8", "10.1.0.0/16", "10.2.0.0/16"] },
      { AllowedIPs: ["10.0.0.0/8", "10.2.0.0/16"] },
    ])
  })

  it("chooses a list's options in a popover that searches their labels and values, kept in the options' order, and shows each chosen as a chip after it", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("AllowedRegions", "list", {
        items: {
          _tag: "Choices",
          options: ["us-east-1", "eu-west-1", "ap-south-1"],
          optionLabels: { "eu-west-1": "Ireland" },
        },
        value: shown(["eu-west-1"]),
      }),
    ])
    engine.page()
    const sent = () => engine.sent.map((values) => values["AllowedRegions"])
    const picker = screen.getByRole("combobox", { name: "Allowed Regions" })
    expect([picker.textContent, picker.getAttribute("aria-expanded")]).toEqual([
      "1 selected",
      "false",
    ])
    expect(entries("AllowedRegions")).toEqual(["Ireland"])
    expect(removes("AllowedRegions")).toEqual(["Remove Ireland"])
    const group = screen.getByRole("group", { name: "Allowed Regions" })
    expect([group.contains(picker), group.querySelectorAll("li").length]).toEqual([true, 1])
    expect(group.querySelector("button") === picker).toBe(true)
    expect(screen.queryByRole("option")).toBeNull()

    await user.click(picker)
    const dialog = screen.getByRole("dialog", { name: "Allowed Regions" })
    expect(dialog.className.split(" ").filter((each) => each.includes(":animate-"))).toEqual([
      "data-[state=closed]:animate-none",
      "data-[state=open]:animate-none",
    ])
    const search = screen.getByRole("combobox", { name: "Search Allowed Regions" })
    expect(document.activeElement).toBe(search)
    expect(search.getAttribute("placeholder")).toBe("Search options...")
    const options = () =>
      screen
        .getAllByRole("option")
        .map((option) => [option.textContent, option.getAttribute("aria-checked")])
    expect(options()).toEqual([
      ["us-east-1", "false"],
      ["✓Ireland", "true"],
      ["ap-south-1", "false"],
    ])
    expect(screen.getByRole("listbox", { name: "Allowed Regions" })).toBeTruthy()
    const last = screen.getByRole("option", { name: "ap-south-1" })
    const still = createEvent.pointerMove(last)
    Object.defineProperties(still, { movementX: { value: 0 }, movementY: { value: 0 } })
    fireEvent(last, still)
    expect(last.getAttribute("aria-selected")).toBe("false")
    await user.type(search, "irel")
    expect(options()).toEqual([["✓Ireland", "true"]])
    await user.clear(search)
    await user.type(search, "south")
    expect(options()).toEqual([["ap-south-1", "false"]])
    await user.click(screen.getByRole("option", { name: "ap-south-1" }))
    await user.clear(search)
    await user.type(search, "nowhere")
    expect(screen.queryByRole("option")).toBeNull()
    expect(dialog.textContent).toContain("No match found.")
    await user.clear(search)
    await user.type(search, "us-east{Enter}")
    expect(sent()).toEqual([
      ["eu-west-1", "ap-south-1"],
      ["us-east-1", "eu-west-1", "ap-south-1"],
    ])
    expect(picker.textContent).toBe("3 selected")
    expect(entries("AllowedRegions")).toEqual(["us-east-1", "Ireland", "ap-south-1"])
    expect(removes("AllowedRegions")).toEqual([
      "Remove us-east-1",
      "Remove Ireland",
      "Remove ap-south-1",
    ])
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(document.activeElement).toBe(picker)
    await user.click(screen.getByRole("button", { name: "Remove Ireland" }))
    expect(sent().at(-1)).toEqual(["us-east-1", "ap-south-1"])
    await user.click(picker)
    expect(
      (screen.getByRole("combobox", { name: "Search Allowed Regions" }) as HTMLInputElement).value,
    ).toBe("")
    expect(options()).toEqual([
      ["✓us-east-1", "true"],
      ["Ireland", "false"],
      ["✓ap-south-1", "true"],
    ])
    const ireland = screen.getByRole("option", { name: "Ireland" })
    fireEvent.click(ireland, { detail: 1 })
    expect(ireland.getAttribute("aria-checked")).toBe("true")
    fireEvent.click(ireland, { detail: 2 })
    expect(ireland.getAttribute("aria-checked")).toBe("false")
    expect(screen.getByRole("dialog", { name: "Allowed Regions" })).toBeDefined()
    expect(sent().at(-1)).toEqual(["us-east-1", "ap-south-1"])
  })

  it("unchecks an option of several choices at the second press of a double click on it", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("AllowedRegions", "list", {
        items: { _tag: "Choices", options: ["us-east-1", "eu-west-1"] },
        value: shown([]),
      }),
    ])
    engine.page()
    await user.click(screen.getByRole("combobox", { name: "Allowed Regions" }))
    const option = screen.getByRole("option", { name: "eu-west-1" })
    await user.click(option)
    expect(secondClickArrives(option)).toBe(true)
    expect(option.getAttribute("aria-checked")).toBe("false")
  })

  it("removes one entry at three quick presses on its ×", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([field("AllowedIPs", "list", { value: shown(["a", "b", "c"]) })])
    engine.page()
    const remove = screen.getByRole("button", { name: "Remove a" })
    await user.click(remove)
    expect(secondClickArrives(remove)).toBe(false)
    expect(secondClickArrives(remove)).toBe(false)
    expect(entries("AllowedIPs")).toEqual(["b", "c"])
  })

  it("removes one entry while Enter is held on its ×", () => {
    const engine = lateEngine([field("AllowedIPs", "list", { value: shown(["a", "b", "c"]) })])
    engine.page()
    screen.getByRole("button", { name: "Remove a" }).focus()
    holdEnter()
    expect(entries("AllowedIPs")).toEqual(["b", "c"])
  })

  it("opens the options from the keyboard, and chooses one with the arrow keys and Enter", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("AllowedRegions", "list", {
        items: { _tag: "Choices", options: ["us-east-1", "eu-west-1"] },
        value: shown([]),
      }),
    ])
    engine.page()
    const picker = screen.getByRole("combobox", { name: "Allowed Regions" })
    expect(picker.textContent).toBe("Select options...")
    await user.tab()
    expect(document.activeElement).toBe(picker)
    await user.keyboard("{Enter}")
    expect(document.activeElement).toBe(
      screen.getByRole("combobox", { name: "Search Allowed Regions" }),
    )
    await user.keyboard("{ArrowDown}{Enter}")
    expect(engine.sent).toEqual([{ AllowedRegions: ["eu-west-1"] }])
    expect(screen.getByRole("option", { name: "eu-west-1" }).getAttribute("aria-checked")).toBe(
      "true",
    )
    const search = screen.getByRole("combobox", { name: "Search Allowed Regions" })
    fireEvent.keyDown(search, { key: "Escape", isComposing: true })
    expect(screen.getByRole("combobox", { name: "Search Allowed Regions" })).toBe(search)
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("gives the focus back to the picker on Escape, and closes the options on a press beside them, which only closes", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("AllowedRegions", "list", {
        items: { _tag: "Choices", options: ["us-east-1", "eu-west-1"] },
        value: shown(["us-east-1"]),
      }),
    ])
    engine.page()
    const picker = screen.getByRole("combobox", { name: "Allowed Regions" })
    await user.click(picker)
    await user.keyboard("west{Escape}")
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(document.activeElement).toBe(picker)

    await user.click(picker)
    expect(screen.getByRole("combobox", { name: "Search Allowed Regions" })).toHaveProperty(
      "value",
      "",
    )
    const cover = document.querySelector('[data-slot="press-cover"]')
    expect(cover).not.toBeNull()
    await user.click(cover as Element)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(document.activeElement).toBe(picker)
    expect(engine.sent).toEqual([])
  })

  it("stores an option that holds invisible characters as it is written when it is picked, in a list with x-options", async () => {
    const user = userEvent.setup()
    const hostile = "us\u202Eeast\u200B1"
    const engine = lateEngine([
      field("Regions", "list", {
        items: { _tag: "Choices", options: [hostile, "eu-west-1"] },
        value: shown([]),
      }),
    ])
    engine.page()
    await user.click(screen.getByRole("combobox", { name: "Regions" }))
    await user.click(screen.getAllByRole("option")[0] as HTMLElement)
    expect(engine.sent).toEqual([{ Regions: [hostile] }])
    await user.click(screen.getAllByRole("option")[1] as HTMLElement)
    expect(engine.sent.at(-1)).toEqual({ Regions: [hostile, "eu-west-1"] })
  })

  it("shows a chosen value the options don't list as a chip, keeps it, and removes it", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("Regions", "list", {
        items: { _tag: "Choices", options: ["us-east-1", "eu-west-1"] },
        value: shown(["ap-south-1", "us-east-1"]),
      }),
    ])
    engine.page()
    expect(entries("Regions")).toEqual(["ap-south-1 (not an option)", "us-east-1"])
    expect(removes("Regions")).toEqual(["Remove ap-south-1", "Remove us-east-1"])
    await user.click(screen.getByRole("combobox", { name: "Regions" }))
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "✓us-east-1",
      "eu-west-1",
    ])
    await user.click(screen.getByRole("option", { name: "eu-west-1" }))
    await user.keyboard("{Escape}")
    await user.click(screen.getByRole("button", { name: "Remove ap-south-1" }))
    expect(engine.sent).toEqual([
      { Regions: ["us-east-1", "eu-west-1", "ap-south-1"] },
      { Regions: ["us-east-1", "eu-west-1"] },
    ])
  })

  it("leaves empty a map's new box named as a member of every object", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("Types", "map", { schema: { constructor: "string" as const } }),
    ])
    engine.page()
    await user.click(screen.getByRole("button", { name: "Add" }))
    const unset = screen.getByRole("textbox", { name: /^constructor\b/ }) as HTMLInputElement
    expect(unset.value).toBe("")
    await user.type(screen.getByRole("textbox", { name: /Entry name/ }), "prod")
    await user.click(screen.getByRole("button", { name: "Save Entry" }))
    expect(engine.sent).toEqual([{ Types: { prod: {} } }])
  })

  it("adds a map's entry once it has a key and a value, trimmed, and removes it", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([field("Tags", "map", { value: shown({ team: "core" }) })])
    engine.page()
    const key = screen.getByPlaceholderText("Key")
    const value = screen.getByPlaceholderText("Value")
    await user.type(key, " env ")
    await user.click(screen.getByRole("button", { name: "Add" }))
    expect(engine.sent).toEqual([])
    await user.type(value, " prod ")
    await user.click(screen.getByRole("button", { name: "Add" }))
    expect(entries("Tags")).toEqual(["team: core", "env: prod"])
    expect(removes("Tags")).toEqual(["Remove team", "Remove env"])
    expect([key, value].map((input) => (input as HTMLInputElement).value)).toEqual(["", ""])
    await user.click(screen.getByRole("button", { name: "Remove team" }))
    expect(engine.sent).toEqual([
      { Tags: { team: "core", env: "prod" } },
      { Tags: { env: "prod" } },
    ])
  })

  describe("a map whose default is one template for the whole map", () => {
    const IDS = "{{ .outputs.read_subscription.SubscriptionIds }}"
    const READ = { app_dev: "1111", app_prod: "2222" }
    const chip = (state: unknown) =>
      Schema.decodeUnknownSync(Schema.Array(ValueLine))([
        {
          value: [
            {
              _tag: "Part",
              key: "outputs.read_subscription.SubscriptionIds",
              label: "read_subscription.SubscriptionIds",
              written: IDS,
              sensitive: false,
              state,
            },
          ],
        },
      ])
    const ids = (rest: Rest<"map"> = {}) =>
      field("SubscriptionIds", "map", {
        default: IDS,
        linkedDefault: true,
        value: shown(IDS),
        ...rest,
      })
    const waiting = ids({
      unresolved: [
        "Waits for read_subscription to run: the default reads its output SubscriptionIds.",
      ],
      parts: chip({ _tag: "Waiting", block: "read_subscription", key: "SubscriptionIds" }),
    })
    const resolved = ids({
      resolvedValue: shown(READ),
      parts: chip({ _tag: "Ready", value: { _tag: "Shown", value: JSON.stringify(READ) } }),
    })

    it("draws a chip while the output waits, then one row for each entry it comes to", async () => {
      const engine = lateEngine([waiting])
      engine.page()
      expect(entries("SubscriptionIds")).toEqual([])
      expect(within("SubscriptionIds").querySelector('[data-state="waiting"]')?.textContent).toBe(
        "read_subscription.SubscriptionIds",
      )
      await engine.show([resolved])
      expect(within("SubscriptionIds").querySelector("[data-state]")).toBeNull()
      expect(entries("SubscriptionIds")).toEqual(["app_dev: 1111", "app_prod: 2222"])
      expect(removes("SubscriptionIds")).toEqual(["Remove app_dev", "Remove app_prod"])
      expect(
        screen.queryByRole("button", { name: "Reset Subscription Ids to its default" }),
      ).toBeNull()
    })

    it("sends the whole map, one entry changed, as the person's own value, which Reset links again", async () => {
      const user = userEvent.setup()
      const engine = lateEngine([resolved])
      engine.page()
      await user.type(screen.getByPlaceholderText("Key"), "app_dev")
      await user.type(screen.getByPlaceholderText("Value"), "3333")
      await user.click(screen.getByRole("button", { name: "Add" }))
      expect(engine.sent).toEqual([{ SubscriptionIds: { app_dev: "3333", app_prod: "2222" } }])
      expect(entries("SubscriptionIds")).toEqual(["app_dev: 3333", "app_prod: 2222"])
      await engine.answer()
      const edited = { app_dev: "3333", app_prod: "2222" }
      await engine.show(
        [
          field("SubscriptionIds", "map", {
            default: IDS,
            linkedDefault: true,
            value: shown(edited),
          }),
        ],
        1,
      )
      expect(entries("SubscriptionIds")).toEqual(["app_dev: 3333", "app_prod: 2222"])
      await user.click(screen.getByRole("button", { name: "Remove app_prod" }))
      expect(engine.sent.at(-1)).toEqual({ SubscriptionIds: { app_dev: "3333" } })
      await user.click(
        screen.getByRole("button", { name: "Reset Subscription Ids to its default" }),
      )
      expect(engine.sent.at(-1)).toEqual({ SubscriptionIds: IDS })
    })

    it("keeps the chip when what the default comes to is no map, and for a read-only field", () => {
      lateEngine([
        ids({
          resolvedValue: shown("not a map"),
          parts: chip({ _tag: "Ready", value: { _tag: "Shown", value: "not a map" } }),
        }),
        field("LockedIds", "map", {
          default: IDS,
          linkedDefault: true,
          value: shown(IDS),
          readOnly: "locked",
          resolvedValue: shown(READ),
          parts: chip({ _tag: "Ready", value: { _tag: "Shown", value: JSON.stringify(READ) } }),
        }),
      ]).page()
      expect(within("SubscriptionIds").querySelector('[data-state="linked"]')).not.toBeNull()
      expect(within("LockedIds").querySelector('[data-state="linked"]')).not.toBeNull()
      expect(entries("LockedIds")).toEqual([])
    })
  })

  it("adds a structured map's entry from its schema's fields, each sent by its type", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("AWSAccounts", "map", {
        schema: { email: "string", id: "int", enabled: "bool" },
        schemaInstanceLabel: "AWS Account Name",
      }),
    ])
    engine.page()
    await user.click(screen.getByRole("button", { name: "Add" }))
    const save = screen.getByRole("button", { name: "Save Entry" }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    await user.type(screen.getByRole("textbox", { name: /AWS Account Name/ }), " prod ")
    await user.type(screen.getByRole("textbox", { name: /^email\b/i }), "ops@example.com")
    await user.type(screen.getByRole("spinbutton", { name: "id (int)" }), "123")
    expect(
      (screen.getByRole("combobox", { name: "enabled (bool)" }) as HTMLSelectElement).value,
    ).toBe("false")
    await user.click(save)
    expect(screen.queryByRole("button", { name: "Save Entry" })).toBeNull()
    await user.click(screen.getByRole("button", { name: "Add" }))
    await user.type(screen.getByRole("textbox", { name: /AWS Account Name/ }), "dev")
    await user.selectOptions(screen.getByRole("combobox", { name: "enabled (bool)" }), "true")
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    expect(screen.queryByRole("button", { name: "Save Entry" })).toBeNull()
    expect(engine.sent).toEqual([
      { AWSAccounts: { prod: { email: "ops@example.com", id: 123, enabled: false } } },
    ])
    expect(entries("AWSAccounts")).toEqual([
      "prod: email: ops@example.com, id: 123, enabled: false",
    ])
    expect(removes("AWSAccounts")).toEqual(["Remove prod"])
    expect(
      within("AWSAccounts").contains(screen.getByRole("group", { name: "AWS Accounts" })),
    ).toBe(true)
  })

  const inNewEntry = async (
    schema: NonNullable<Rest<"map">["schema"]>,
    fill: (labelled: (name: RegExp) => HTMLElement) => void,
  ) => {
    const user = userEvent.setup()
    const engine = lateEngine([field("Accounts", "map", { schema })])
    engine.page()
    await user.click(screen.getByRole("button", { name: "Add" }))
    await user.type(screen.getByRole("textbox", { name: /Entry name/ }), "prod")
    fill((name) => screen.getByLabelText(name))
    await user.click(screen.getByRole("button", { name: "Save Entry" }))
    return engine.sent
  }

  it.each([
    ["bool", "true", true],
    ["list", '["a", 1]', ["a", 1]],
    ["map", '{"a": [1, 2]}', { a: [1, 2] }],
    ["int", "1.5", "1.5"],
    ["list", "a, b", "a, b"],
    ["map", "[1]", "[1]"],
  ] as const)(
    "sends a map's %s element entered as %s by its type, or as typed where it isn't one",
    async (type, text, value) => {
      const sent = await inNewEntry({ element: type }, (labelled) =>
        fireEvent.change(labelled(/^element/), { target: { value: text } }),
      )
      expect(sent).toEqual([{ Accounts: { prod: { element: value } } }])
    },
  )

  it("leaves out of a map's entry each element typed and then cleared, but for a string", async () => {
    const schema = {
      count: "int",
      ratio: "float",
      size: "number",
      tier: "enum",
      zones: "list",
      tags: "map",
      note: "string",
    } as const
    const sent = await inNewEntry(schema, (labelled) => {
      for (const name of Object.keys(schema))
        for (const text of ["1", ""])
          fireEvent.change(labelled(new RegExp(`^${name}`)), { target: { value: text } })
    })
    expect(sent).toEqual([{ Accounts: { prod: { note: "" } } }])
  })

  it("counts a list's and a map's entries, and says a map that can take entries has none yet", async () => {
    const user = userEvent.setup()
    const NONE_YET = "No entries added yet."
    lateEngine([
      field("AllowedIPs", "list", { value: shown(["10.0.0.0/8", "10.1.0.0/16"]) }),
      field("Zones", "list", { value: shown(["a"]) }),
      field("Ports", "list"),
      field("Tags", "map"),
      field("AWSAccounts", "map", { schema: { email: "string" } }),
      field("Owners", "map", { readOnly: "locked", value: shown({}) }),
    ]).page()
    const said = (name: string) =>
      [...within(name).querySelectorAll("p")].map((line) => line.textContent)
    expect(said("AllowedIPs")).toEqual(["2 entries"])
    expect(said("Zones")).toEqual(["1 entry"])
    expect(said("Ports")).toEqual([])
    expect(said("Tags")).toEqual([`${NONE_YET} Add key-value pairs above to get started.`])
    expect(said("AWSAccounts")).toEqual([`${NONE_YET} Click "Add" above to get started.`])
    expect(said("Owners")).toEqual([])

    await user.type(screen.getByRole("textbox", { name: "Tags" }), "team")
    await user.type(screen.getByPlaceholderText("Value"), "core")
    await user.click(inside(within("Tags")).getByRole("button", { name: "Add" }))
    expect(said("Tags")).toEqual(["1 entry"])
  })

  it("enters a tuple's elements in position order, each as its type takes it", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("Endpoint", "list", {
        items: { _tag: "Tuple", schema: { "1": "int", "0": "string", "2": "bool" } },
      }),
    ])
    engine.page()
    const group = screen.getByRole("group", { name: "Endpoint" })
    expect([...group.querySelectorAll("label")].map((label) => label.textContent)).toEqual([
      "Enter a string",
      "Enter an integer",
      "Enter a boolean",
    ])
    await user.type(screen.getByRole("textbox", { name: "Enter a string" }), "db")
    await user.type(screen.getByRole("spinbutton", { name: "Enter an integer" }), "5432")
    await user.selectOptions(screen.getByRole("combobox", { name: "Enter a boolean" }), "true")
    expect(engine.sent.at(-1)).toEqual({ Endpoint: ["db", 5432, true] })
    expect(engine.sent[0]).toEqual({ Endpoint: ["d", "", false] })
  })

  it("draws an element typed `number` as a number box, which sends a number, in a map's entry and a tuple", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("Accounts", "map", { schema: { count: "number" } }),
      field("Pair", "list", { items: { _tag: "Tuple", schema: { "0": "number" } } }),
    ])
    engine.page()
    await user.type(screen.getByRole("spinbutton", { name: "Enter a number" }), "1.5")
    expect(engine.sent.at(-1)).toEqual({ Pair: [1.5] })
    await user.click(screen.getByRole("button", { name: "Add" }))
    await user.type(screen.getByRole("textbox", { name: /Entry name/ }), "prod")
    await user.type(screen.getByRole("spinbutton", { name: "count (number)" }), "2.5")
    await user.click(screen.getByRole("button", { name: "Save Entry" }))
    expect(engine.sent.at(-1)).toEqual({ Accounts: { prod: { count: 2.5 } } })
  })

  it("draws an element of a type that isn't known as a string's text box, which sends the text typed, in a map's entry and a tuple", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("Accounts", "map", { schema: { on: "unknown", port: "unknown" } }),
      field("Pair", "list", {
        items: { _tag: "Tuple", schema: { "0": "unknown", "1": "unknown" } },
        value: shown([false, 443]),
      }),
    ])
    engine.page()
    const [first] = screen.getAllByRole<HTMLInputElement>("textbox", { name: "Enter a string" })
    expect(first?.value).toBe("false")
    fireEvent.change(first!, { target: { value: "true" } })
    expect(engine.sent.at(-1)).toEqual({ Pair: ["true", 443] })

    await user.click(screen.getByRole("button", { name: "Add" }))
    await user.type(screen.getByRole("textbox", { name: /Entry name/ }), "prod")
    await user.type(screen.getByRole("textbox", { name: "on (string)" }), "5")
    const port = screen.getByRole("textbox", { name: "port (string)" })
    await user.type(port, "443")
    await user.clear(port)
    await user.click(screen.getByRole("button", { name: "Save Entry" }))
    expect(engine.sent.at(-1)).toEqual({ Accounts: { prod: { on: "5", port: "" } } })
  })

  it("labels each box of a map's new entry by its own, whatever a field of the schema is named, so a field named key is not the entry's name", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("Accounts", "map", { schema: { key: "string", "a b": "string", "": "string" } }),
    ])
    engine.page()
    await user.click(screen.getByRole("button", { name: "Add" }))
    const boxes = screen.getAllByRole("textbox")
    expect(boxes.map(({ id }) => id)).toHaveLength(new Set(boxes.map(({ id }) => id)).size)
    await user.type(screen.getByRole("textbox", { name: /Entry name/ }), "prod")
    await user.type(screen.getByRole("textbox", { name: "key (string)" }), "k")
    await user.click(screen.getByRole("button", { name: "Save Entry" }))
    expect(engine.sent.at(-1)).toEqual({ Accounts: { prod: { key: "k" } } })
  })

  it("shows in a tuple's int element the whole number it sends", async () => {
    const engine = lateEngine([
      field("Endpoint", "list", { items: { _tag: "Tuple", schema: { "0": "int" } } }),
    ])
    engine.page()
    const port = screen.getByRole("spinbutton", { name: "Enter an integer" }) as HTMLInputElement
    fireEvent.change(port, { target: { value: "1.5" } })
    expect(engine.sent).toEqual([{ Endpoint: [1] }])
    expect(port.value).toBe("1")
  })

  it.each([
    ["list", "[1, 2]", [1, 2], [3], "[3]"],
    ["map", '{"a": 1}', { a: 1 }, { b: 2 }, '{"b":2}'],
    ["list", "a, b", "a, b", [3], "[3]"],
  ] as const)(
    "sends a tuple's %s element typed as %s as what it holds, and shows it as typed until another value is held",
    async (type, text, value, other, otherText) => {
      const tuple = (held?: FieldValue) =>
        field("Pair", "list", {
          items: { _tag: "Tuple", schema: { "0": type } },
          ...(held === undefined ? {} : { value: shown([held]) }),
        })
      const engine = lateEngine([tuple()])
      engine.page()
      const element = box(`Enter a ${type}`)
      fireEvent.change(element, { target: { value: text } })
      expect(engine.sent).toEqual([{ Pair: [value] }])
      expect(element.value).toBe(text)
      await engine.answer()
      await engine.show([tuple(value)], 1)
      expect(element.value).toBe(text)
      await engine.show([tuple(other)], 2)
      expect(element.value).toBe(otherText)
    },
  )

  it("shows a read-only tuple's values in controls that can't change, and an options list's as chips with no picker", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("Endpoint", "list", {
        readOnly: "locked",
        items: { _tag: "Tuple", schema: { "0": "string" } },
        value: shown(["db"]),
      }),
      field("Regions", "list", {
        readOnly: "locked",
        items: { _tag: "Choices", options: ["us-east-1", "eu-west-1"] },
        value: shown(["us-east-1"]),
      }),
    ])
    engine.page()
    const host = screen.getByRole("textbox", { name: "Enter a string" }) as HTMLInputElement
    expect([host.value, host.disabled]).toEqual(["db", true])
    await user.type(host, "x")
    expect(entries("Regions")).toEqual(["us-east-1"])
    expect(screen.getByRole("group", { name: "Regions (locked)" }).textContent).toBe(
      "1 entryus-east-1",
    )
    expect(screen.queryByRole("combobox")).toBeNull()
    expect(screen.queryAllByRole("button")).toEqual([])
    expect(engine.sent).toEqual([])
  })

  it("shows a read-only list's and map's entries with nothing to add or remove", () => {
    lateEngine([
      field("AllowedIPs", "list", { readOnly: "locked", value: shown(["10.0.0.0/8"]) }),
      field("Tags", "map", { readOnly: "locked", value: shown({ team: "core" }) }),
      field("AWSAccounts", "map", {
        readOnly: "locked",
        schema: { email: "string" },
        value: shown({ prod: { email: "ops@example.com" } }),
      }),
    ]).page()
    expect(entries("AllowedIPs")).toEqual(["10.0.0.0/8"])
    expect(entries("Tags")).toEqual(["team: core"])
    expect(entries("AWSAccounts")).toEqual(["prod: email: ops@example.com"])
    expect(screen.queryAllByRole("button")).toEqual([])
    expect(screen.queryAllByRole("textbox")).toEqual([])
  })
})

describe("FormView's sections and resets", () => {
  it("draws each section under its heading, one that starts folded opening and closing from it", async () => {
    const user = userEvent.setup()
    lateEngine(
      [
        field("Name", "string"),
        field("Port", "int", { section: "Network" }),
        field("Retries", "int", { section: "Advanced", error: "Retries must be at least 1." }),
        field("Timeout", "int", { section: "Advanced" }),
      ],
      [
        { name: "Network", collapsed: false },
        { name: "Advanced", collapsed: true },
      ],
    ).page(true)
    expect(screen.getAllByRole("heading").map((heading) => heading.textContent)).toEqual([
      "Network",
      "Advanced A field in it has an error.",
    ])
    expect(screen.queryByRole("button", { name: "Network" })).toBeNull()
    expect(screen.getByRole("spinbutton", { name: "Port" })).toBeTruthy()
    const advanced = screen.getByRole("button", { name: "Advanced" })
    const chevron = () => advanced.querySelector("svg")?.getAttribute("class")
    expect(advanced.getAttribute("aria-expanded")).toBe("false")
    expect(chevron()).toContain("lucide-chevron-right")
    expect(screen.queryByRole("spinbutton", { name: "Retries" })).toBeNull()
    await user.click(advanced)
    expect(advanced.getAttribute("aria-expanded")).toBe("true")
    expect(chevron()).toContain("lucide-chevron-down")
    expect(screen.getByTestId("field-Retries").textContent).toContain("Retries must be at least 1.")
    expect(screen.getByRole("spinbutton", { name: "Timeout" })).toBeTruthy()
    expect(screen.getAllByRole("heading")[1]?.textContent).toBe("Advanced")
    await user.click(advanced)
    expect(screen.queryByRole("spinbutton", { name: "Timeout" })).toBeNull()
  })

  it("draws a section that folds but starts open (`foldable`) with an open toggle, which folds it", async () => {
    const user = userEvent.setup()
    lateEngine(
      [field("Name", "string"), field("Ref", "string", { section: "Additional Settings" })],
      [{ name: "Additional Settings", collapsed: false, foldable: true }],
    ).page()
    const settings = screen.getByRole("button", { name: "Additional Settings" })
    expect(settings.getAttribute("aria-expanded")).toBe("true")
    expect(settings.querySelector("svg")?.getAttribute("class")).toContain("lucide-chevron-down")
    expect(screen.getByRole("textbox", { name: "Ref" })).toBeTruthy()
    await user.click(settings)
    expect(settings.getAttribute("aria-expanded")).toBe("false")
    expect(screen.queryByRole("textbox", { name: "Ref" })).toBeNull()
  })

  it("offers a Reset that sends a field's default while the field holds another value", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("BucketName", "string", { default: "logs", value: shown("logs") }),
      field("Replicas", "int", { default: 2 }),
      field("Region", "string", {
        default: "us-east-1",
        readOnly: "locked",
        value: shown("eu-west-1"),
      }),
      field("Owner", "string", { value: shown("me") }),
    ])
    engine.page()
    const reset = (label: string) =>
      screen.queryByRole("button", { name: `Reset ${label} to its default` })
    expect([reset("Bucket Name"), reset("Region"), reset("Owner")]).toEqual([null, null, null])
    expect(reset("Replicas")).not.toBeNull()
    await user.type(box("Bucket Name"), "-old")
    await user.click(reset("Bucket Name") as HTMLElement)
    expect(box("Bucket Name").value).toBe("logs")
    expect(reset("Bucket Name")).toBeNull()
    await user.click(reset("Replicas") as HTMLElement)
    expect((screen.getByRole("spinbutton", { name: "Replicas" }) as HTMLInputElement).value).toBe(
      "2",
    )
    expect(engine.sent.slice(-2)).toEqual([{ BucketName: "logs" }, { Replicas: 2 }])
  })

  it("puts a field's Reset in its label's row: a box's before the box, a check box's after its label", async () => {
    const user = userEvent.setup()
    lateEngine([
      field("BucketName", "string", { default: "logs", value: shown("old-logs") }),
      field("Public", "bool", { default: true, value: shown(false) }),
    ]).page()
    const bucket = screen.getByTestId("field-BucketName")
    const label = (inField: HTMLElement) => inField.querySelector("label") as HTMLElement
    const resetBucket = screen.getByRole("button", { name: "Reset Bucket Name to its default" })
    const resetPublic = screen.getByRole("button", { name: "Reset Public to its default" })
    expect(label(bucket).nextElementSibling).toBe(resetBucket)
    expect(resetBucket.parentElement?.querySelector("input")).toBeNull()
    expect(label(screen.getByTestId("field-Public")).nextElementSibling).toBe(resetPublic)
    const reached: Array<Element | null> = []
    for (let step = 0; step < 4; step += 1) {
      await user.tab()
      reached.push(document.activeElement)
    }
    const inOrder: typeof reached = [
      resetBucket,
      box("Bucket Name"),
      screen.getByRole("checkbox", { name: "Public" }),
      resetPublic,
    ]
    expect(reached.map((stop) => inOrder.indexOf(stop))).toEqual([0, 1, 2, 3])
  })
})

describe("FormView's labels", () => {
  const odd = (word: string) => `${word}\u202Ea\u200Bb\tc\nd`
  const said = (word: string) => `${word}[U+202E]a[U+200B]b[U+0009]c[U+000A]d`

  it("marks each invisible character, tab and line break in a field's label, wherever the form draws or names it", async () => {
    const user = userEvent.setup()
    lateEngine([
      field(odd("region"), "string", {
        default: "us-east-1",
        description: described("Where it runs."),
        descriptionAsTip: true,
      }),
      field(odd("source"), "enum", { options: ["clone"], tabs: { icons: {} } }),
      field("kind", "enum", { options: ["clone"], tabs: { icons: {}, label: odd("Repo") } }),
      field(odd("zones"), "list", { items: { _tag: "Choices", options: ["us-east-1a"] } }),
    ]).page()
    const region = screen.getByTestId(`field-${said("region")}`)
    const label = region.querySelector("label")
    const named = (role: string) => screen.getByRole(role).getAttribute("aria-label")
    const tablists = screen.getAllByRole("tablist").map((tabs) => tabs.getAttribute("aria-label"))
    expect([label?.textContent, label?.querySelectorAll("mark").length]).toEqual([
      "RegionU+202EaU+200BbU+0009cU+000Ad",
      4,
    ])
    expect([
      inside(region)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
      tablists,
    ]).toEqual([
      [`More information about ${said("Region")}`, `Reset ${said("Region")} to its default`],
      [said("Source"), said("Repo")],
    ])
    await user.click(screen.getByRole("combobox", { name: /^Zones/ }))
    expect([named("dialog"), named("listbox")]).toEqual([said("Zones"), said("Zones")])
    expect(screen.getByRole("combobox", { name: `Search ${said("Zones")}` })).toBe(
      document.activeElement as HTMLElement,
    )
  })

  it("says at most 1,000 marks of a label in a name, then a note, as it draws at most 1,000", () => {
    const long = "a\u200B".repeat(50 * MAX_MARKS)
    lateEngine([
      field(long, "string", {
        default: "us-east-1",
        description: described("Where it runs."),
        descriptionAsTip: true,
      }),
      field("kind", "enum", { options: ["clone"], tabs: { icons: {}, label: long } }),
    ]).page()
    const note = `[The rest isn't shown: it holds more invisible characters than are marked, ${MAX_MARKS.toLocaleString("en-US")}.]`
    const most = MAX_MARKS * "a[U+200B]".length + note.length + 100
    const names = Array.from(document.body.querySelectorAll("[aria-label]"), (element) =>
      element.getAttribute("aria-label"),
    ).filter((name): name is string => name?.includes("[U+200B]") === true)
    expect(names.map((name) => [name.length <= most, name.includes(note)])).toEqual([
      [true, true],
      [true, true],
      [true, true],
    ])
  })

  const drawn = (word: string) => `${word}U+202EaU+200BbU+0009cU+000Ad`
  const readable = (): ReadonlyArray<string> => {
    const texts: string[] = []
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode())
      texts.push(node.textContent ?? "")
    for (const element of document.body.querySelectorAll("*"))
      for (const name of ["aria-label", "title", "placeholder"]) {
        const value = element.getAttribute(name)
        if (value !== null) texts.push(value)
      }
    return texts
  }

  it("marks each invisible character, tab and line break in an option, an entry, a map's entry name, a template's part, a section's name and a placeholder, wherever the form draws or names them", async () => {
    const user = userEvent.setup()
    const written =
      "{{ .Project }}{{ .outputs.make_id.account }}{{ .Owner }}{{ .outputs.deploy.url }}"
    const parts = Schema.decodeUnknownSync(Schema.Array(ValueLine))([
      {
        value: [
          {
            _tag: "Part",
            key: "inputs.Project",
            label: odd("Project"),
            written: "{{ .Project }}",
            sensitive: false,
            state: { _tag: "Failed" },
          },
          {
            _tag: "Part",
            key: "outputs.make_id.account",
            label: odd("make_id.account"),
            written: "{{ .outputs.make_id.account }}",
            sensitive: false,
            state: { _tag: "Waiting", block: "make_id", key: "account" },
          },
          {
            _tag: "Part",
            key: "inputs.Owner",
            label: odd("Owner"),
            written: "{{ .Owner }}",
            sensitive: false,
            state: { _tag: "Entered", value: { _tag: "Shown", value: "me" } },
          },
          {
            _tag: "Part",
            key: "outputs.deploy.url",
            label: odd("deploy.url"),
            written: "{{ .outputs.deploy.url }}",
            sensitive: false,
            state: { _tag: "Waiting", block: "deploy", key: "url" },
          },
        ],
      },
    ])
    const zone = Schema.decodeUnknownSync(Schema.Array(ValueLine))([
      {
        value: [
          {
            _tag: "Part",
            key: "inputs.Region",
            label: odd("Region"),
            written: "{{ .Region }}",
            sensitive: false,
            state: { _tag: "Ready", value: { _tag: "Shown", value: "us" } },
          },
        ],
      },
    ])
    lateEngine(
      [
        field("size", "enum", {
          options: [odd("a"), "b"],
          optionLabels: { b: odd("Bee") },
          value: shown(odd("c")),
        }),
        field("source", "enum", { options: [odd("clone")], tabs: { icons: {} } }),
        field("zones", "list", {
          items: {
            _tag: "Choices",
            options: [odd("us"), "eu"],
            optionLabels: { eu: odd("Ireland") },
          },
          value: shown([odd("us"), odd("x")]),
        }),
        field("tags", "list", { value: shown([odd("t")]) }),
        field("env", "map", { value: shown({ [odd("k")]: odd("v") }) }),
        field("accounts", "map", {
          schema: { [odd("email")]: "string" },
          schemaInstanceLabel: odd("Account"),
          value: shown({ [odd("a")]: { [odd("email")]: odd("m") } }),
        }),
        field("bucket", "string", {
          default: written,
          linkedDefault: true,
          value: shown(written),
          parts,
        }),
        field("note", "string", { section: odd("Where"), placeholder: odd("e.g.") }),
        field("notes", "string", { multiline: true, placeholder: odd("one per line") }),
        field("port", "int", { section: odd("Advanced") }),
        field("zone", "string", {
          default: "{{ .Region }}",
          linkedDefault: true,
          value: shown("{{ .Region }}"),
          readOnly: "locked",
          parts: zone,
        }),
      ],
      [{ name: odd("Advanced"), collapsed: false, foldable: true }],
      new Set(["deploy"]),
    ).page()
    const within = (name: string) => screen.getByTestId(`field-${name}`)
    const entries = (name: string) =>
      Array.from(within(name).querySelectorAll("li > span"), (span) => span.textContent)
    const removes = (name: string) =>
      Array.from(within(name).querySelectorAll("li button"), (button) =>
        button.getAttribute("aria-label"),
      )
    expect([
      Array.from(within("size").querySelectorAll("option"), (option) => option.textContent),
      screen.getByRole("tab").textContent,
      [entries("zones"), removes("zones")],
      [entries("tags"), removes("tags")],
      [entries("env"), removes("env")],
      [entries("accounts"), removes("accounts")],
    ]).toEqual([
      [said("c"), said("a"), said("Bee")],
      drawn("clone"),
      [
        [drawn("us"), `${drawn("x")} (not an option)`],
        [`Remove ${said("us")}`, `Remove ${said("x")}`],
      ],
      [[drawn("t")], [`Remove ${said("t")}`]],
      [[`${drawn("k")}: ${drawn("v")}`], [`Remove ${said("k")}`]],
      [[`${drawn("a")}: ${drawn("email")}: ${drawn("m")}`], [`Remove ${said("a")}`]],
    ])
    const chip = within("bucket")
    const link = chip.querySelector('a[href="#runbook-block-deploy"]')
    expect([
      chip.querySelector('[data-state="failed"]')?.textContent,
      inside(chip).getByRole("button", {
        name: `${said("Project")}: It has no value: the field's error says why.`,
      }).title,
      chip.querySelector('[data-state="waiting"] [title]')?.getAttribute("title"),
      inside(chip).getByRole("button", {
        name: `Enter a value in place of ${said("make_id.account")}`,
      }).title,
      inside(chip)
        .getByRole("textbox", { name: `Value for ${said("Owner")}` })
        .getAttribute("placeholder"),
      inside(chip).getByRole("button", { name: `Reset ${said("Owner")}` }).title,
      link?.getAttribute("title"),
      link?.getAttribute("aria-label"),
      within("zone").querySelector('[data-state="linked"]')?.getAttribute("title"),
    ]).toEqual([
      drawn("Project"),
      `${said("Project")}: It has no value: the field's error says why. Click to enter a value.`,
      `${said("make_id.account")}: Waiting for make_id to be done. Its block is hidden.`,
      `Enter a value in place of ${said("make_id.account")}`,
      said("Owner"),
      `Use ${said("Owner")} again`,
      `${said("deploy.url")}: Waiting for deploy to be done. Click to go to it.`,
      `${said("deploy.url")}: Waiting for deploy to be done.`,
      `${said("Region")}: The value of ${said("Region")}.`,
    ])
    const several = "one per line[U+202E]a[U+200B]b\tc\nd"
    expect([
      screen.getAllByRole("heading", { level: 3 }).map((name) => name.textContent),
      screen.getByRole("textbox", { name: "Note" }).getAttribute("placeholder"),
      screen.getByRole("textbox", { name: "Notes" }).getAttribute("placeholder"),
    ]).toEqual([[drawn("Where"), drawn("Advanced")], said("e.g."), several])
    await user.click(screen.getByRole("combobox", { name: "Zones" }))
    const list = screen.getByRole("dialog", { name: "Zones" })
    expect(
      inside(list)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual([`✓${drawn("us")}`, drawn("Ireland")])
    await user.click(inside(within("accounts")).getByRole("button", { name: "Add" }))
    expect(
      Array.from(
        within("accounts").querySelectorAll("fieldset label"),
        (label) => label.textContent,
      ),
    ).toEqual([`${drawn("Account")} *`, `${drawn("email")} (string)`])
    expect(
      readable().filter((text) => text !== several && /[\u202E\u200B\t\n]/u.test(text)),
    ).toEqual([])
  })

  const prose = (word: string) => `${word}U+202EaU+200Bb\tc\nd`

  it("marks each invisible character in a field's description and a default's text, keeping their line breaks, and in a part's value as one line", () => {
    const written = `{{ .Project }}${odd("-")}`
    const parts = Schema.decodeUnknownSync(Schema.Array(ValueLine))([
      {
        value: [
          {
            _tag: "Part",
            key: "inputs.Project",
            label: "Project",
            written: "{{ .Project }}",
            sensitive: false,
            state: { _tag: "Ready", value: { _tag: "Shown", value: odd("acme") } },
          },
          { _tag: "Text", text: odd("-") },
        ],
      },
    ])
    lateEngine([
      field("region", "string", { description: described(odd("Where")) }),
      field("bucket", "string", {
        default: written,
        linkedDefault: true,
        value: shown(written),
        parts,
      }),
    ]).page()
    const description = partIn(screen.getByTestId("field-region"), "form-description")
    const bucket = screen.getByTestId("field-bucket")
    const piece = bucket.querySelector(".whitespace-pre-wrap")
    expect([
      [description?.textContent, description?.querySelectorAll("mark").length],
      [piece?.textContent, piece?.querySelectorAll("mark").length],
      inside(bucket).getByRole("group").getAttribute("title"),
      inside(bucket).getByRole("button", { name: `Project: ${said("acme")}` }).textContent,
    ]).toEqual([
      [prose("Where"), 2],
      [prose("-"), 2],
      `{{ .Project }}-[U+202E]a[U+200B]b\tc\nd`,
      drawn("acme"),
    ])
    expect(readable().filter((named) => /[\u202E\u200B]/u.test(named))).toEqual([])
  })

  it("draws at most 1,000 marks of a field's description, then says the rest isn't drawn", () => {
    lateEngine([
      field("region", "string", { description: described("a\u200B".repeat(50 * MAX_MARKS)) }),
    ]).page()
    const description = partIn(screen.getByTestId("field-region"), "form-description")
    expect([description?.querySelectorAll("mark").length, saysItIsCut(description)]).toEqual([
      MAX_MARKS,
      true,
    ])
  })
})

describe("FormView's templates as chips", () => {
  const linked = <T extends FieldView["type"]>(
    name: string,
    type: T,
    written: FieldValue,
    rest: Rest<T> = {},
  ) => field(name, type, { default: written, linkedDefault: true, value: shown(written), ...rest })
  const group = (name: string) => screen.getByRole("group", { name })
  const lines = (...each: ReadonlyArray<unknown>): NonNullable<FieldView["parts"]> =>
    Schema.decodeUnknownSync(Schema.Array(ValueLine))(each)
  const text = (value: string) => ({ _tag: "Text", text: value })
  const part = (
    key: string,
    label: string,
    written: string,
    state: unknown,
    sensitive = false,
  ) => ({
    _tag: "Part",
    key,
    label,
    written,
    sensitive,
    state,
  })
  const ready = (value: string) => ({ _tag: "Ready", value: { _tag: "Shown", value } })
  const typedIn = (value: string) => ({ _tag: "Entered", value: { _tag: "Shown", value } })
  const project = (state: unknown) =>
    part("inputs.ProjectName", "Project Name", "{{ .ProjectName }}", state)
  const BUCKET = "{{ .ProjectName }}-state"
  const bucket = (state: unknown, rest: Partial<Omit<FieldView, "name" | "type">> = {}) =>
    linked("BucketName", "string", BUCKET, {
      parts: lines({ value: [project(state), text("-state")] }),
      ...rest,
    })
  const chips = (name: string) =>
    Array.from(group(name).querySelectorAll("[data-state]"), (chip) => [
      chip.getAttribute("data-state"),
      chip instanceof HTMLInputElement ? chip.value : chip.textContent,
    ])

  it("draws a linked default's text and a grey chip for each part, with what it comes to, and the template on hover", () => {
    lateEngine([bucket(ready("acme"))]).page()
    const value = group("Bucket Name")
    expect(value.textContent).toBe("acme-state")
    expect(value.title).toBe(BUCKET)
    expect(chips("Bucket Name")).toEqual([["linked", "acme"]])
    const chip = inside(value).getByRole("button", { name: "Project Name: acme" })
    expect(chip.title).toBe("Project Name: The value of Project Name. Click to enter a value.")
    expect(chip.className).toContain("font-mono")
    expect(chip.className).toContain("bg-muted")
    expect(chip.querySelector("svg")).not.toBeNull()
    expect(screen.queryByRole("textbox", { name: "Bucket Name" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Reset Bucket Name to its default" })).toBeNull()
  })

  const ALIAS = "acme-{{ .outputs.make_id.account_id }}"
  const alias = (
    state: unknown,
    rest: Partial<Omit<FieldView, "name" | "type">> = {},
    name = "AccountAlias",
  ) =>
    linked(name, "string", ALIAS, {
      parts: lines({
        value: [
          text("acme-"),
          part("outputs.make_id.account_id", "make_id.account_id", ALIAS.slice(5), state),
        ],
      }),
      ...rest,
    })
  const WAITING = { _tag: "Waiting", block: "make_id", key: "account_id" }
  const goTo = () =>
    inside(group("Account Alias")).getByRole("link", {
      name: "make_id.account_id: Waiting for make_id to be done.",
    })

  it("names the step by its title in a linked value's descriptions and where options wait for it", () => {
    const live = makeLiveStore()
    live.set({
      blocks: new Map(),
      document: Schema.decodeUnknownSync(DocumentView)({
        hash: `sha256:${"0".repeat(64)}`,
        tree: { type: "root", children: [] },
        blocks: [
          {
            _tag: "Configured",
            index: 0,
            id: "make_id",
            tag: "Example",
            block: "Example",
            class: "task",
            title: "Make the ID",
            step: true,
            effects: [],
            span: { start: { line: 1, column: 1 }, end: { line: 2, column: 1 } },
          },
        ],
        warnings: [],
      }),
    })
    const region = field("Region", "enum", {
      optionsWaitFor: [Schema.decodeSync(BlockId)("make_id")],
    })
    lateEngine(
      [alias(WAITING), alias(ready("1"), {}, "Read"), alias(typedIn("2"), {}, "Typed"), region],
      [],
      new Set(["make_id"]),
    ).page(false, undefined, live)
    const link = inside(group("Account Alias")).getByRole("link", {
      name: "make_id.account_id: Waiting for Make the ID to be done.",
    })
    expect(link.title).toBe(
      "make_id.account_id: Waiting for Make the ID to be done. Click to go to it.",
    )
    expect(inside(group("Read")).getByRole("button", { name: "make_id.account_id: 1" }).title).toBe(
      "make_id.account_id: The output of Make the ID. Click to enter a value.",
    )
    expect([
      inside(group("Typed")).getByRole("textbox").title,
      inside(group("Typed")).getByRole("button", { name: "Reset make_id.account_id" }).title,
    ]).toEqual([
      "make_id.account_id: Entered by hand in place of the output of Make the ID.",
      "Use the output of Make the ID again",
    ])
    expect(screen.getByTestId("options-waiting-Region").textContent).toBe(
      "Waiting for Make the ID to be done. The options come from its output.",
    )
  })

  it("draws a part that waits as a yellow chip naming the output it reads, a link to its block, then grey with its value", async () => {
    const engine = lateEngine([alias(WAITING)], [], new Set(["make_id"]))
    engine.page()
    expect(group("Account Alias").textContent).toBe("acme-make_id.account_id")
    expect(chips("Account Alias")).toEqual([["waiting", "make_id.account_id"]])
    const link = goTo()
    expect(link.getAttribute("href")).toBe("#runbook-block-make_id")
    expect(link.title).toBe(
      "make_id.account_id: Waiting for make_id to be done. Click to go to it.",
    )
    expect(link.className).toContain("bg-warning-muted")
    expect(link.className).toContain("font-mono")
    expect(link.className).toContain("cursor-pointer")
    expect(link.className).toContain("focus-visible:ring-2")
    expect(link.className).toContain("hover:no-underline")
    expect(link.querySelector("svg")).not.toBeNull()
    await engine.show([alias(ready("123456789012"))])
    expect(chips("Account Alias")).toEqual([["linked", "123456789012"]])
    expect(inside(group("Account Alias")).queryByRole("link")).toBeNull()
  })

  it("goes to the block a waiting chip names, clicked or by Enter, and focuses it; its pencil types over the part", async () => {
    const user = userEvent.setup()
    const frame = globalThis.document.createElement("section")
    frame.id = "runbook-block-make_id"
    globalThis.document.body.append(frame)
    const element = globalThis.window.Element.prototype
    const ownScroll = element.scrollIntoView
    const scrolled: Array<readonly [string, unknown]> = []
    element.scrollIntoView = function (this: Element, options?: unknown) {
      scrolled.push([this.id, options])
    }
    try {
      const engine = lateEngine([alias(WAITING)], [], new Set(["make_id"]))
      engine.page()
      const toBlock: readonly [string, unknown] = [
        "runbook-block-make_id",
        { behavior: "smooth", block: "center" },
      ]
      await user.click(goTo())
      expect(scrolled).toEqual([toBlock])
      expect(globalThis.document.activeElement).toBe(frame)
      goTo().focus()
      await user.keyboard("{Enter}")
      expect(scrolled).toEqual([toBlock, toBlock])
      expect(globalThis.document.activeElement).toBe(frame)
      expect(engine.partsSent).toEqual([])
      await user.click(
        screen.getByRole("button", { name: "Enter a value in place of make_id.account_id" }),
      )
      const typing = box("Value for make_id.account_id")
      expect(globalThis.document.activeElement).toBe(typing)
      expect(typing.value).toBe("")
      await user.keyboard("{Escape}")
      expect(engine.partsSent).toEqual([])
      expect(goTo()).toBeDefined()
      await user.click(
        screen.getByRole("button", { name: "Enter a value in place of make_id.account_id" }),
      )
      await user.keyboard("111111111111{Enter}")
      expect(engine.partsSent).toEqual([
        { AccountAlias: [{ key: "outputs.make_id.account_id", value: "111111111111" }] },
      ])
      expect(chips("Account Alias")).toEqual([["entered", "111111111111"]])
    } finally {
      element.scrollIntoView = ownScroll
      frame.remove()
    }
  })

  it("draws a waiting chip as text where the page has no frame for its block, and a locked field's with no pencil", () => {
    lateEngine([alias(WAITING), alias(WAITING, { readOnly: "locked" }, "LockedAlias")]).page()
    const chip = group("Account Alias").querySelector<HTMLElement>("span[title]")
    expect(chip?.textContent).toBe("make_id.account_id")
    expect(chip?.title).toBe(
      "make_id.account_id: Waiting for make_id to be done. Its block is hidden.",
    )
    expect(chip?.className).toContain("bg-warning-muted")
    expect(chip?.className).not.toContain("cursor-pointer")
    expect(inside(group("Account Alias")).queryByRole("link")).toBeNull()
    expect(
      inside(group("Account Alias")).getByRole("button", {
        name: "Enter a value in place of make_id.account_id",
      }),
    ).toBeDefined()
    expect(inside(group("Locked Alias (locked)")).queryByRole("button")).toBeNull()
  })

  it("types over one part, kept on Enter and shown at once, dropped on Escape; its reset links it again, and the field's Reset the whole value", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([bucket(ready("acme"))])
    engine.page()
    await user.click(
      inside(group("Bucket Name")).getByRole("button", { name: "Project Name: acme" }),
    )
    const typing = box("Value for Project Name")
    expect(globalThis.document.activeElement).toBe(typing)
    await user.keyboard("zzz{Escape}")
    expect(engine.partsSent).toEqual([])
    expect(chips("Bucket Name")).toEqual([["linked", "acme"]])
    await user.click(
      inside(group("Bucket Name")).getByRole("button", { name: "Project Name: acme" }),
    )
    await user.keyboard("web{Enter}")
    expect(engine.partsSent).toEqual([
      { BucketName: [{ key: "inputs.ProjectName", value: "web" }] },
    ])
    expect(chips("Bucket Name")).toEqual([["entered", "web"]])
    expect(box("Value for Project Name").className).toContain("bg-info-muted")
    const fieldReset = () =>
      screen.queryByRole("button", { name: "Reset Bucket Name to its default" })
    expect(fieldReset()).not.toBeNull()
    await engine.answer()
    await engine.show([bucket(ready("acme"))])
    expect(chips("Bucket Name")).toEqual([["entered", "web"]])
    await engine.show([bucket(typedIn("web"))], 1)
    expect(chips("Bucket Name")).toEqual([["entered", "web"]])
    await user.click(screen.getByRole("button", { name: "Reset Project Name" }))
    expect(engine.partsSent.at(-1)).toEqual({
      BucketName: [{ key: "inputs.ProjectName", value: null }],
    })
    await engine.answer()
    await engine.show([bucket(ready("acme"))], 2)
    expect(chips("Bucket Name")).toEqual([["linked", "acme"]])
    await engine.show([bucket(typedIn("web"))], 2)
    await user.click(fieldReset()!)
    expect(engine.sent.at(-1)).toEqual({ BucketName: BUCKET })
  })

  describe("in a step that hands the focus on", () => {
    let unfollow = () => {}
    beforeEach(() => {
      // jsdom has no checkVisibility: this answers as Chromium does for `hidden`.
      Element.prototype.checkVisibility = function (this: Element) {
        return this.closest("[hidden]") === null
      }
      unfollow = followStepFocus(document)
    })
    afterEach(() => {
      unfollow()
      Reflect.deleteProperty(Element.prototype, "checkVisibility")
    })

    const step = () => {
      const section = document.body.appendChild(document.createElement("section"))
      section.dataset["blockIndex"] = "0"
      section.dataset["class"] = "form"
      return section
    }
    const after = ["Region", "Owner", "Team"].map((name) => field(name, "string"))
    const pressOn = async (name: string) => {
      screen.getByRole("button", { name }).focus()
      await act(() => userEvent.setup().keyboard("{Enter}"))
    }
    const inBucket = () => screen.getByTestId("field-Bucket").contains(document.activeElement)
    const drawn = (state: unknown) =>
      linked("Bucket", "string", BUCKET, {
        parts: lines({ value: [project(state), text("-state")] }),
      })

    it("leaves the focus in the field on Enter on a chip's Reset", async () => {
      const engine = lateEngine([drawn(typedIn("web")), ...after])
      engine.page(false, step())
      await pressOn("Reset Project Name")
      await engine.answer()
      await engine.show([drawn(ready("acme")), ...after], 1)
      expect(chips("Bucket")).toEqual([["linked", "acme"]])
      expect(inBucket()).toBe(true)
    })

    it("leaves the focus in the field on Enter on its Reset to the default, after text of one's own", async () => {
      const engine = lateEngine([drawn(ready("acme")), ...after])
      engine.page(false, step())
      await pressOn("Clear linked value")
      await userEvent.setup().keyboard("mine")
      await pressOn("Reset Bucket to its default")
      expect(chips("Bucket")).toEqual([["linked", "acme"]])
      expect(inBucket()).toBe(true)
    })
  })

  it("keeps what is typed over a part on the Escape or the Enter of an unfinished composition", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([bucket(ready("acme"))])
    engine.page()
    await user.click(
      inside(group("Bucket Name")).getByRole("button", { name: "Project Name: acme" }),
    )
    const typing = box("Value for Project Name")
    await user.keyboard("web")
    for (const key of ["Escape", "Enter"]) {
      fireEvent.keyDown(typing, { key, isComposing: true })
      expect(document.activeElement).toBe(typing)
      expect(typing).toHaveProperty("value", "web")
    }
    expect(engine.partsSent).toEqual([])
    await user.keyboard("{Enter}")
    expect(engine.partsSent).toEqual([
      { BucketName: [{ key: "inputs.ProjectName", value: "web" }] },
    ])
    const again = box("Value for Project Name")
    await user.clear(again)
    await user.keyboard("api{Escape}")
    expect(engine.partsSent).toHaveLength(1)
    expect(document.activeElement).not.toBe(again)
  })

  it("draws a list's items and a map's entries a line each, and a part that reads a secret as its label, typed over in a box that starts empty", async () => {
    const user = userEvent.setup()
    lateEngine([
      linked("Repositories", "list", ["github.com/{{ .ProjectName }}/modules", "shared"], {
        parts: lines(
          { value: [text("github.com/"), project(ready("acme")), text("/modules")] },
          { value: [text("shared")] },
        ),
      }),
      linked(
        "Tags",
        "map",
        { "{{ .ProjectName }}:Team": "DevOps" },
        {
          parts: lines({ key: [project(ready("acme")), text(":Team")], value: [text("DevOps")] }),
        },
      ),
      linked("Endpoint", "string", "https://ci:{{ .token }}@example.com", {
        parts: lines({
          value: [
            text("https://ci:"),
            part(
              "inputs.token",
              "Token",
              "{{ .token }}",
              { _tag: "Ready", value: { _tag: "Hidden" } },
              true,
            ),
            text("@example.com"),
          ],
        }),
      }),
    ]).page()
    const each = (name: string) =>
      Array.from(group(name).firstElementChild?.children ?? [], (line) => line.textContent)
    expect(each("Repositories")).toEqual(["github.com/acme/modules", "shared"])
    expect(each("Tags")).toEqual(["acme:Team: DevOps"])
    expect(group("Endpoint").textContent).toBe("https://ci:Token@example.com")
    await user.click(inside(group("Endpoint")).getByRole("button", { name: /^Token: / }))
    const secret = group("Endpoint").querySelector("input")
    expect(secret?.type).toBe("password")
    expect(secret?.value).toBe("")
  })

  it("notes each character a reader doesn't see under a part's box, and keeps a value too long to enter there, saying why", async () => {
    const user = userEvent.setup()
    const reverse = String.fromCodePoint(0x202e)
    const engine = lateEngine([bucket(typedIn(`we${reverse}b`))])
    engine.page()
    const notes = () =>
      Array.from(
        group("Bucket Name").querySelectorAll("[data-value-note]"),
        (note) => note.textContent,
      )
    expect(notes()).toEqual(["This value holds characters no one can see: we[U+202E]b"])
    await user.click(box("Value for Project Name"))
    await user.keyboard("{End}{Backspace}")
    expect(notes()).toEqual(["This value holds characters no one can see: we[U+202E]"])
    await user.keyboard("{Backspace}")
    expect(notes()).toEqual([])
    const pasted = overAsJson("\\")
    expect([
      pasted.length < LIMITS.maxValuesChars,
      JSON.stringify(pasted).length > LIMITS.maxValuesChars,
    ]).toEqual([true, true])
    await user.paste(pasted)
    await user.keyboard("{Enter}")
    expect(engine.partsSent).toEqual([])
    expect(inside(group("Bucket Name")).getByRole("alert").textContent).toStartWith(
      "Too long to enter: it comes to ",
    )
    expect(inside(group("Bucket Name")).getByRole("alert").textContent).toEndWith(
      ` characters as JSON, more than the ${CAP_SAID} Runbooks takes at once. A quote or a backslash counts as two.`,
    )
  })

  it("types over a part that reads a secret in a password box, Enter sends it, and nothing draws what was typed, a locked field's chip neither", async () => {
    const user = userEvent.setup()
    const SECRET = "s3cr3t-typed-never-shown"
    const ENDPOINT = "https://ci:{{ .outputs.mint.key }}@example.com"
    const HIDDEN = { _tag: "Ready", value: { _tag: "Hidden" } }
    const endpoint = (rest: Partial<Omit<FieldView, "name" | "type">> = {}) =>
      linked("Endpoint", "string", ENDPOINT, {
        parts: lines({
          value: [
            text("https://ci:"),
            part("outputs.mint.key", "mint.key", "{{ .outputs.mint.key }}", HIDDEN, true),
            text("@example.com"),
          ],
        }),
        ...rest,
      })
    const engine = lateEngine([endpoint()])
    const { container } = engine.page()
    await user.click(inside(group("Endpoint")).getByRole("button", { name: /^mint\.key: / }))
    const typing = () => group("Endpoint").querySelector("input")
    expect([typing()?.type, typing()?.value, typing()?.getAttribute("aria-label")]).toEqual([
      "password",
      "",
      "Value for mint.key",
    ])
    expect(globalThis.document.activeElement).toBe(typing())
    await user.keyboard(`${SECRET}{Enter}`)
    expect(engine.partsSent).toEqual([{ Endpoint: [{ key: "outputs.mint.key", value: SECRET }] }])
    expect(chips("Endpoint")).toEqual([["entered", ""]])
    expect(typing()?.type).toBe("password")
    expect(container.innerHTML).not.toContain(SECRET)
    await engine.show([endpoint({ readOnly: "locked" })])
    expect(chips("Endpoint (locked)")).toEqual([["entered", "mint.key"]])
    expect(container.innerHTML).not.toContain(SECRET)
  })

  it("types over a secret part that waits, or that the engine is working out, in a password box", async () => {
    const user = userEvent.setup()
    const reads = (name: string, state: unknown) =>
      linked(name, "string", "{{ .outputs.mint.key }}", {
        parts: lines({
          value: [part("outputs.mint.key", "mint.key", "{{ .outputs.mint.key }}", state, true)],
        }),
      })
    lateEngine([
      reads("Waits", { _tag: "Waiting", block: "mint", key: "key" }),
      reads("Working", { _tag: "Rendering" }),
    ]).page()
    await user.click(
      inside(group("Waits")).getByRole("button", { name: "Enter a value in place of mint.key" }),
    )
    expect(group("Waits").querySelector("input")?.type).toBe("password")
    await user.click(inside(group("Working")).getByRole("button", { name: /^mint\.key: / }))
    expect(group("Working").querySelector("input")?.type).toBe("password")
  })

  it("drops a value typed over a part once a view shows it, so the engine's next view shows, whichever field it is in", async () => {
    const user = userEvent.setup()
    const region = field("Region", "string", { value: shown("us-east-1") })
    const engine = lateEngine([region, bucket(ready("acme"))])
    engine.page()
    await user.click(
      inside(group("Bucket Name")).getByRole("button", { name: "Project Name: acme" }),
    )
    await user.keyboard("web{Enter}")
    await engine.answer()
    await engine.show([region, bucket(typedIn("web"))])
    await engine.show([region, bucket(ready("acme"))])
    expect(chips("Bucket Name")).toEqual([["linked", "acme"]])
  })

  it.each([1, 2])(
    "shows another writer's value for a part typed over in a view read at or after the answer to it, here %d, and not before",
    async (at) => {
      const user = userEvent.setup()
      const engine = lateEngine([bucket(ready("acme"))])
      engine.page()
      await user.click(
        inside(group("Bucket Name")).getByRole("button", { name: "Project Name: acme" }),
      )
      await user.keyboard("web{Enter}")
      await engine.answer()
      await engine.show([bucket(typedIn("other"))], 0)
      expect(chips("Bucket Name")).toEqual([["entered", "web"]])
      await engine.show([bucket(typedIn("other"))], at)
      expect(chips("Bucket Name")).toEqual([["entered", "other"]])
    },
  )

  it("draws a part that can't come to a value red, an empty value as (empty) in italics, and one typed over with a pencil, a locked field's too", () => {
    lateEngine([
      linked("Alias", "string", "{{ .Name }}-{{ .Region }}", {
        parts: lines({
          value: [
            part("inputs.Name", "Name", "{{ .Name }}", {
              _tag: "Failed",
              error: "The value reads itself.",
            }),
            text("-"),
            part("inputs.Region", "Region", "{{ .Region }}", ready("")),
          ],
        }),
        readOnly: "locked",
      }),
      linked("Bucket", "string", BUCKET, {
        parts: lines({ value: [project(typedIn("web")), text("-state")] }),
        readOnly: "locked",
      }),
    ]).page()
    expect(chips("Alias (locked)")).toEqual([
      ["failed", "Name"],
      ["linked", "(empty)"],
    ])
    const [failed, empty] = group("Alias (locked)").querySelectorAll("[data-state]")
    expect(failed?.className).toContain("bg-destructive-muted")
    expect(failed?.querySelector("svg")?.getAttribute("class")).toContain("lucide-link-2")
    expect(empty?.querySelector("span")?.className).toContain("italic")
    const entered = group("Bucket (locked)").querySelector("[data-state]")
    expect([entered?.getAttribute("data-state"), entered?.textContent]).toEqual(["entered", "web"])
    expect(entered?.className).toContain("bg-info-muted")
    expect(entered?.querySelector("svg")?.getAttribute("class")).toContain("lucide-pencil")
  })

  it("draws a part the engine is working out grey, with its label, busy", () => {
    lateEngine([
      linked("Upper", "string", "{{ .Name | upper }}", {
        parts: lines({
          value: [
            part("={{ .Name | upper }}", "Set automatically", "{{ .Name | upper }}", {
              _tag: "Rendering",
            }),
          ],
        }),
      }),
    ]).page()
    expect(chips("Upper")).toEqual([["linked", "Set automatically"]])
    const chip = inside(group("Upper")).getByRole("button", {
      name: "Set automatically: Being worked out.",
    })
    expect(chip.getAttribute("aria-busy")).toBe("true")
    expect(chip.className).toContain("bg-muted")
  })

  it("holds a list's or a map's linked default when its value is an equal copy, as a decoded view gives it", () => {
    const hosts = ["{{ .ProjectName }}.example.com"]
    const tags = { "{{ .ProjectName }}:Team": "DevOps" }
    lateEngine([
      field("Hosts", "list", {
        default: hosts,
        linkedDefault: true,
        value: shown([...hosts]),
        parts: lines({ value: [project(ready("acme")), text(".example.com")] }),
      }),
      field("Tags", "map", {
        default: tags,
        linkedDefault: true,
        value: shown({ ...tags }),
        parts: lines({ key: [project(ready("acme")), text(":Team")], value: [text("DevOps")] }),
      }),
    ]).page()
    expect(group("Hosts").textContent).toBe("acme.example.com")
    expect(group("Tags").textContent).toBe("acme:Team: DevOps")
    expect(screen.queryByRole("textbox", { name: "Hosts" })).toBeNull()
    expect(screen.queryByRole("textbox", { name: "Tags" })).toBeNull()
  })

  it("draws a value typed with {{ }} as chips once the person leaves its box, and keeps the box while they type; a list's keeps its editor", async () => {
    const user = userEvent.setup()
    const typed = "Hello {{ .Name | upper }}"
    const greeting = (rest: Partial<Omit<FieldView, "name" | "type">> = {}) =>
      field("Greeting", "string", rest)
    const rendered = greeting({
      value: shown(typed),
      parts: lines({
        value: [part(`=${typed}`, "Based on Name", typed, ready("Hello WORLD"))],
      }),
    })
    const hosts = field("Hosts", "list", {
      value: shown(["{{ .Name }}.example.com"]),
      parts: lines({
        value: [part("inputs.Name", "Name", "{{ .Name }}", ready("web")), text(".example.com")],
      }),
    })
    const engine = lateEngine([greeting(), hosts])
    engine.page()
    expect(box("Hosts")).toBeDefined()
    await user.click(box("Greeting"))
    await user.paste(typed)
    expect(engine.sent).toEqual([{ Greeting: typed }])
    await engine.answer()
    await engine.show([rendered, hosts], 1)
    expect(box("Greeting").value).toBe(typed)
    await user.tab()
    expect(group("Greeting").textContent).toBe("Hello WORLD")
    expect(group("Greeting").title).toBe(typed)
    expect(chips("Greeting")).toEqual([["linked", "Hello WORLD"]])
    await user.click(inside(group("Greeting")).getByRole("button", { name: "Clear linked value" }))
    expect(engine.sent.at(-1)).toEqual({ Greeting: "" })
    expect(box("Greeting").value).toBe("")
  })

  it("draws no part of the template a field held while its Reset waits for the engine", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("BucketName", "string", {
        default: BUCKET,
        linkedDefault: true,
        value: shown("{{ .ProjectName }}-own"),
        parts: lines({ value: [project(ready("acme")), text("-own")] }),
      }),
    ])
    engine.page()
    expect(group("Bucket Name").textContent).toBe("acme-own")
    await user.click(screen.getByRole("button", { name: "Reset Bucket Name to its default" }))
    expect(engine.sent).toEqual([{ BucketName: BUCKET }])
    expect(group("Bucket Name").textContent).toBe("")
    await engine.answer()
    await engine.show([bucket(ready("acme"))], 1)
    expect(group("Bucket Name").textContent).toBe("acme-state")
  })

  it("clears for a value of the person's own, and Reset links it again at once", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      bucket(ready("acme")),
      linked("Replicas", "int", "{{ .Count }}", {
        parts: lines({ value: [part("inputs.Count", "Count", "{{ .Count }}", ready("3"))] }),
      }),
      linked("Hosts", "list", ["{{ .ProjectName }}.example.com"], {
        parts: lines({ value: [project(ready("acme")), text(".example.com")] }),
      }),
    ])
    engine.page()
    await user.click(
      inside(group("Bucket Name")).getByRole("button", { name: "Clear linked value" }),
    )
    expect(box("Bucket Name").value).toBe("")
    await user.type(box("Bucket Name"), "mine")
    expect(engine.sent).toEqual([
      { BucketName: "" },
      { BucketName: "m" },
      { BucketName: "mi" },
      { BucketName: "min" },
      { BucketName: "mine" },
    ])
    await user.click(inside(group("Replicas")).getByRole("button", { name: "Clear linked value" }))
    expect(engine.sent.at(-1)).toEqual({ Replicas: "" })
    await user.click(inside(group("Hosts")).getByRole("button", { name: "Clear linked value" }))
    expect(engine.sent.at(-1)).toEqual({ Hosts: [] })
    const own = field("BucketName", "string", {
      default: BUCKET,
      linkedDefault: true,
      value: shown("mine"),
    })
    const emptied = field("Replicas", "int", { default: "{{ .Count }}", linkedDefault: true })
    await engine.show([own, emptied])
    await user.click(screen.getByRole("button", { name: "Reset Bucket Name to its default" }))
    expect(engine.sent.at(-1)).toEqual({ BucketName: BUCKET })
    expect(screen.queryByRole("textbox", { name: "Bucket Name" })).toBeNull()
    expect(group("Bucket Name").textContent).toBe("")
    await engine.show([bucket(ready("acme"))])
    expect(group("Bucket Name").textContent).toBe("acme-state")
  })

  it("puts the focus in the control that takes the value's place on Clear, for the next keys typed", async () => {
    const user = userEvent.setup()
    lateEngine([
      linked("BucketName", "string", "{{ .ProjectName }}-state", {
        resolvedValue: shown("acme-state"),
      }),
      linked("Replicas", "int", "{{ .Count }}", { resolvedValue: shown(3) }),
      linked("Hosts", "list", ["{{ .ProjectName }}.example.com"], {
        resolvedValue: shown(["acme.example.com"]),
      }),
      linked(
        "Tags",
        "map",
        { "{{ .ProjectName }}:Team": "DevOps" },
        {
          resolvedValue: shown({ "acme:Team": "DevOps" }),
        },
      ),
      linked(
        "AWSAccounts",
        "map",
        { "{{ .ProjectName }}": { email: "ops@{{ .ProjectName }}.com" } },
        {
          schema: { email: "string" },
          resolvedValue: shown({ acme: { email: "ops@acme.com" } }),
        },
      ),
    ]).page()
    const clear = async (name: string) => {
      inside(group(name)).getByRole("button", { name: "Clear linked value" }).focus()
      await user.keyboard("{Enter}")
    }
    await clear("Bucket Name")
    expect(globalThis.document.activeElement).toBe(box("Bucket Name"))
    await user.keyboard("mine")
    expect(box("Bucket Name").value).toBe("mine")
    await clear("Replicas")
    expect(globalThis.document.activeElement).toBe(screen.getByLabelText("Replicas"))
    await clear("Hosts")
    expect(globalThis.document.activeElement).toBe(box("Hosts"))
    await clear("Tags")
    expect(globalThis.document.activeElement).toBe(box("Tags"))
    await clear("AWS Accounts")
    expect(globalThis.document.activeElement).toBe(
      inside(group("AWS Accounts")).getByRole("button", { name: "Add" }),
    )
  })

  it("draws a field that holds another value, or a default that uses nothing, as its control, and a locked linked field with no Clear", () => {
    lateEngine([
      field("BucketName", "string", {
        default: "{{ .ProjectName }}-state",
        linkedDefault: true,
        value: shown("mine"),
      }),
      field("ProjectName", "string", { default: "acme", value: shown("acme") }),
      linked("Region", "string", "{{ .outputs.whoami.region }}", {
        readOnly: "locked",
        parts: lines({
          value: [
            part(
              "outputs.whoami.region",
              "whoami.region",
              "{{ .outputs.whoami.region }}",
              ready("eu-west-1"),
            ),
          ],
        }),
      }),
    ]).page()
    expect(box("Bucket Name").value).toBe("mine")
    expect(box("Project Name").value).toBe("acme")
    expect(group("Region (locked)").textContent).toBe("eu-west-1")
    expect(screen.queryByRole("button", { name: "Clear linked value" })).toBeNull()
    expect(chips("Region (locked)")).toEqual([["linked", "eu-west-1"]])
    expect(inside(group("Region (locked)")).queryByRole("button")).toBeNull()
  })
})

describe("FormView while its step runs", () => {
  type Engine = ReturnType<typeof lateEngine>
  type User = ReturnType<typeof userEvent.setup>
  interface Way {
    readonly way: string
    readonly does: "sends" | "redraws"
    readonly prepare?: (user: User) => Promise<void>
    readonly tries: (user: User, engine: Engine) => Promise<void>
  }
  interface Kind {
    readonly kind: string
    readonly fields: ReadonlyArray<FieldView>
    readonly ways: ReadonlyArray<Way>
  }

  const the = (role: "textbox" | "button" | "combobox" | "checkbox" | "tab", name: string) =>
    screen.getByRole(role, { name })
  const numberBox = (name: string) => screen.getByRole("spinbutton", { name })
  const focus = (element: Element) => act(async () => (element as HTMLElement).focus())
  const settle = () => act(() => Bun.sleep(5))

  const clicks = (
    way: string,
    find: () => Element,
    does: Way["does"] = "sends",
    prepare?: Way["prepare"],
  ): Way => ({
    way: `${way}, by mouse`,
    does,
    ...(prepare === undefined ? {} : { prepare }),
    tries: (user) => user.click(find()),
  })
  const keys = (
    way: string,
    find: () => Element,
    typed: string,
    does: Way["does"] = "sends",
    prepare?: Way["prepare"],
  ): Way => ({
    way: `${way}, by keyboard (${typed})`,
    does,
    ...(prepare === undefined ? {} : { prepare }),
    tries: async (user) => {
      await focus(find())
      await user.keyboard(typed)
    },
  })
  const pressed = (
    way: string,
    find: () => Element,
    does: Way["does"] = "sends",
    prepare?: Way["prepare"],
  ): ReadonlyArray<Way> => [
    clicks(way, find, does, prepare),
    keys(way, find, "{Enter}", does, prepare),
    keys(way, find, " ", does, prepare),
  ]
  const typedInto = (
    way: string,
    find: () => Element,
    text: string,
    does: Way["does"] = "sends",
    prepare?: Way["prepare"],
  ): ReadonlyArray<Way> => [
    {
      way: `${way}, typed after a click`,
      does,
      ...(prepare === undefined ? {} : { prepare }),
      tries: (user) => user.type(find(), text),
    },
    {
      way: `${way}, pasted from the keyboard`,
      does,
      ...(prepare === undefined ? {} : { prepare }),
      tries: async (user) => {
        await focus(find())
        await user.paste(text)
      },
    },
  ]
  const cleared = (way: string, find: () => Element): Way => ({
    way: `${way}, cleared from the keyboard`,
    does: "sends",
    tries: async (user) => {
      await focus(find())
      ;(find() as HTMLInputElement).select()
      await user.keyboard("{Backspace}")
    },
  })
  const selects = (
    way: string,
    name: string,
    option: string,
    does: Way["does"] = "sends",
    prepare?: Way["prepare"],
  ): Way => ({
    way: `${way}, picked by mouse`,
    does,
    ...(prepare === undefined ? {} : { prepare }),
    tries: (user) => user.selectOptions(the("combobox", name), option),
  })

  const part = (name: string, state: object) => ({
    _tag: "Part",
    key: `inputs.${name}`,
    label: name,
    written: `{{ .${name} }}`,
    sensitive: false,
    state,
  })
  const ready = { _tag: "Ready", value: { _tag: "Shown", value: "acme" } }
  const entered = { _tag: "Entered", value: { _tag: "Shown", value: "me" } }
  const linkedText = (name: string, state: object) => {
    const written = "x-{{ .Project }}"
    return field(name, "string", {
      default: written,
      linkedDefault: true,
      value: shown(written),
      parts: Schema.decodeUnknownSync(Schema.Array(ValueLine))([
        { value: [part("Project", state)] },
      ]),
    })
  }
  const linkedList = field("Repos", "list", {
    default: ["{{ .Project }}"],
    linkedDefault: true,
    value: shown(["{{ .Project }}"]),
    parts: Schema.decodeUnknownSync(Schema.Array(ValueLine))([{ value: [part("Project", ready)] }]),
  })
  const linkedMap = field("Tags", "map", {
    default: { team: "{{ .Project }}" },
    linkedDefault: true,
    value: shown({ team: "{{ .Project }}" }),
    parts: Schema.decodeUnknownSync(Schema.Array(ValueLine))([
      { key: [{ _tag: "Text", text: "team" }], value: [part("Project", ready)] },
    ]),
  })
  const overChip = (name: string): ReadonlyArray<Way> => [
    {
      way: `${name}, by mouse`,
      does: "sends",
      tries: async (user) => {
        await user.click(the("button", name))
        await user.keyboard("web{Enter}")
      },
    },
    {
      way: `${name}, by keyboard`,
      does: "sends",
      tries: async (user) => {
        await focus(the("button", name))
        await user.keyboard("{Enter}")
        await user.keyboard("web{Enter}")
      },
    },
  ]
  const clears = pressed("Clear linked value", () => the("button", "Clear linked value"))

  const SUGGEST = {
    suggest: { block: BlockId.make("login"), list: "region", value: "id" as const },
  }
  const pickSuggestion = (find: () => Element): ReadonlyArray<Way> => [
    {
      way: "a suggestion, by mouse",
      does: "sends",
      tries: async (user) => {
        await user.click(find())
        await settle()
        const option = screen.queryByRole("option", { name: "eu-west-1" })
        if (option !== null) await user.click(option)
      },
    },
    {
      way: "a suggestion, by keyboard",
      does: "sends",
      tries: async (user) => {
        await focus(find())
        await user.keyboard("{ArrowDown}")
        await settle()
        await user.keyboard("{ArrowDown}{Enter}")
      },
    },
  ]

  const SCHEMA = { account: "string", count: "int", public: "bool" } as const
  const entriesMap = field("accounts", "map", {
    schema: SCHEMA,
    value: shown({ old: { account: "1" } }),
  })
  const opened = async (user: User) => {
    await user.click(inside(screen.getByTestId("field-accounts")).getByText("Add"))
    await user.type(screen.getByRole("textbox", { name: /^Entry name/ }), "dev")
  }

  const mapFilled = async (user: User) => {
    await user.type(screen.getByPlaceholderText("Key"), "env")
    await user.type(screen.getByPlaceholderText("Value"), "dev")
  }
  const listFilled = (user: User) =>
    user.type(screen.getByRole("textbox", { name: "Ips" }), "10.2.0.0")

  const KINDS: Record<FieldView["type"], ReadonlyArray<Kind>> = {
    string: [
      {
        kind: "a text field",
        fields: [field("Name", "string", { value: shown("web") })],
        ways: [
          ...typedInto("typing", () => the("textbox", "Name"), "zz"),
          cleared("the text", () => the("textbox", "Name")),
        ],
      },
      {
        kind: "a box of several lines",
        fields: [field("Notes", "string", { multiline: true, value: shown("a\nb") })],
        ways: [
          ...typedInto("typing", () => the("textbox", "Notes"), "zz"),
          cleared("the text", () => the("textbox", "Notes")),
        ],
      },
      {
        kind: "a Markdown box",
        fields: [field("Body", "string", { multiline: true, markdown: true, value: shown("# a") })],
        ways: [
          ...typedInto("typing", () => the("textbox", "Body"), "zz"),
          cleared("the text", () => the("textbox", "Body")),
        ],
      },
      {
        kind: "a secret",
        fields: [field("Token", "string", { sensitive: true, value: { _tag: "Hidden" } })],
        ways: typedInto("typing", () => screen.getByLabelText("Token"), "zz"),
      },
      {
        kind: "a path with Browse…",
        fields: [field("Dir", "string", { browse: { kind: "folder" } })],
        ways: pressed("Browse…", () => the("button", "Browse for Dir")),
      },
      {
        kind: "a field with Reset",
        fields: [field("Name", "string", { default: "web", value: shown("api") })],
        ways: pressed("Reset", () => the("button", "Reset Name to its default")),
      },
      {
        kind: "a text field with suggestions",
        fields: [field("Region", "string", SUGGEST)],
        ways: [
          ...typedInto("typing", () => the("combobox", "Region"), "zz"),
          ...pickSuggestion(() => the("combobox", "Region")),
        ],
      },
      {
        kind: "a linked value",
        fields: [linkedText("Bucket", ready)],
        ways: [...overChip("Project: acme"), ...clears],
      },
      {
        kind: "a linked value typed over",
        fields: [linkedText("Bucket", entered)],
        ways: [
          ...typedInto("its box", () => the("textbox", "Value for Project"), "zz{Enter}").slice(
            0,
            1,
          ),
          ...pressed("Reset", () => the("button", "Reset Project")),
          ...clears,
        ],
      },
      {
        kind: "a linked value that waits for a block",
        fields: [linkedText("Bucket", { _tag: "Waiting", block: "make_id", key: "id" })],
        ways: [...overChip("Enter a value in place of Project"), ...clears],
      },
    ],
    int: [
      {
        kind: "a whole number",
        fields: [field("Count", "int", { value: shown(3) })],
        ways: [
          ...typedInto("typing", () => numberBox("Count"), "5"),
          cleared("the number", () => numberBox("Count")),
        ],
      },
    ],
    float: [
      {
        kind: "a decimal number",
        fields: [field("Ratio", "float", { value: shown(1.5) })],
        ways: [
          ...typedInto("typing", () => numberBox("Ratio"), "5"),
          cleared("the number", () => numberBox("Ratio")),
        ],
      },
    ],
    bool: [
      {
        kind: "a check box",
        fields: [field("Public", "bool", { value: shown(false) })],
        ways: [
          clicks("ticking", () => the("checkbox", "Public")),
          clicks("ticking on its label", () => screen.getByText("Public")),
          keys("ticking", () => the("checkbox", "Public"), " "),
        ],
      },
    ],
    enum: [
      {
        kind: "a drop-down",
        fields: [field("Size", "enum", { options: ["s", "m"], value: shown("s") })],
        ways: [selects("another option", "Size", "m")],
      },
      {
        kind: "tabs",
        fields: [
          field("Source", "enum", {
            options: ["clone", "local"],
            tabs: { icons: {} },
            value: shown("clone"),
          }),
        ],
        ways: pressed("the other tab", () => the("tab", "local")),
      },
    ],
    list: [
      {
        kind: "a list",
        fields: [field("Ips", "list", { value: shown(["10.0.0.0"]) })],
        ways: [
          clicks("Add", () => the("button", "Add"), "sends", listFilled),
          keys("Add", () => the("button", "Add"), "{Enter}", "sends", listFilled),
          keys("its box", () => the("textbox", "Ips"), "{Enter}", "sends", listFilled),
          ...typedInto("typing", () => the("textbox", "Ips"), "zz", "redraws"),
          ...pressed("removing an entry", () => the("button", "Remove 10.0.0.0")),
        ],
      },
      {
        kind: "a list with options",
        fields: [
          field("Regions", "list", {
            items: { _tag: "Choices", options: ["us-east-1", "eu-west-1"] },
            value: shown(["us-east-1"]),
          }),
        ],
        ways: [
          {
            way: "an option, by mouse",
            does: "sends",
            tries: async (user) => {
              await user.click(the("combobox", "Regions"))
              const option = screen.queryByRole("option", { name: "eu-west-1" })
              if (option !== null) await user.click(option)
            },
          },
          keys("an option", () => the("combobox", "Regions"), "{Enter}{Enter}"),
          ...pressed("removing an entry", () => the("button", "Remove us-east-1")),
        ],
      },
      {
        kind: "a list with suggestions",
        fields: [field("Zones", "list", SUGGEST)],
        ways: [
          ...typedInto("typing", () => the("combobox", "Zones"), "zz", "redraws"),
          ...pickSuggestion(() => the("combobox", "Zones")),
          clicks(
            "Add",
            () => the("button", "Add"),
            "sends",
            (user) => user.type(the("combobox", "Zones"), "zz"),
          ),
        ],
      },
      {
        kind: "a tuple",
        fields: [
          field("Triple", "list", {
            items: { _tag: "Tuple", schema: { "0": "int", "1": "bool", "2": "string" } },
            value: shown([1, false, "a"]),
          }),
        ],
        ways: [
          ...typedInto("its number", () => numberBox("Enter an integer"), "5"),
          selects("its choice", "Enter a boolean", "true"),
          ...typedInto("its text", () => the("textbox", "Enter a string"), "zz"),
        ],
      },
      {
        kind: "a list of linked values",
        fields: [linkedList],
        ways: [...overChip("Project: acme"), ...clears],
      },
    ],
    map: [
      {
        kind: "a map",
        fields: [field("Tags", "map", { value: shown({ team: "a" }) })],
        ways: [
          ...pressed("Add", () => the("button", "Add"), "sends", mapFilled),
          ...typedInto("its key", () => screen.getByPlaceholderText("Key"), "zz", "redraws"),
          ...typedInto("its value", () => screen.getByPlaceholderText("Value"), "zz", "redraws"),
          ...pressed("removing an entry", () => the("button", "Remove team")),
        ],
      },
      {
        kind: "a map with a schema",
        fields: [entriesMap],
        ways: [
          ...pressed("Add", () => the("button", "Add"), "redraws"),
          ...pressed("removing an entry", () => the("button", "Remove old")),
          ...pressed("Save Entry", () => the("button", "Save Entry"), "sends", opened),
          ...pressed("Cancel", () => the("button", "Cancel"), "redraws", opened),
          ...typedInto(
            "the entry's name",
            () => screen.getByRole("textbox", { name: /^Entry name/ }),
            "zz",
            "redraws",
            opened,
          ),
          ...typedInto(
            "the entry's text",
            () => the("textbox", "account (string)"),
            "zz",
            "redraws",
            opened,
          ),
          ...typedInto(
            "the entry's number",
            () => numberBox("count (int)"),
            "5",
            "redraws",
            opened,
          ),
          selects("the entry's choice", "public (bool)", "true", "redraws", opened),
        ],
      },
      {
        kind: "a map of linked values",
        fields: [linkedMap],
        ways: [...overChip("Project: acme"), ...clears],
      },
    ],
  }

  const form = () => screen.getByTestId("form")
  const onScreen = () => [
    form().textContent,
    Array.from(form().querySelectorAll("input, textarea, select"), (each) => [
      (each as HTMLInputElement).value,
      (each as HTMLInputElement).checked,
    ]),
    Array.from(form().querySelectorAll("[aria-selected], [aria-checked]"), (each) => [
      each.getAttribute("aria-selected"),
      each.getAttribute("aria-checked"),
    ]),
  ]
  const STILL_WORKS = '[aria-label^="More information about "], h3 button, [role="tab"]'
  const open = () =>
    Array.from(form().querySelectorAll<HTMLInputElement>("input, textarea, select, button"))
      .filter((each) => !each.matches(STILL_WORKS))
      .filter(
        (each) =>
          each.disabled ||
          !(each.readOnly === true || each.getAttribute("aria-disabled") === "true"),
      )
      .map((each) => each.outerHTML)

  const CASES = Object.values(KINDS)
    .flat()
    .flatMap(({ kind, fields, ways }) =>
      ways.map((way) => [`${kind}: ${way.way}`, fields, way] as const),
    )

  it.each(CASES)("changes nothing until the run ends, in %s", async (_, fields, way) => {
    const user = userEvent.setup()
    const engine = lateEngine(fields)
    engine.picks({ _tag: "Picked", text: "/work/repo" })
    engine.page()
    await way.prepare?.(user)
    const calls = () => engine.sent.length + engine.partsSent.length + engine.browsed.length
    engine.lock(true)
    const before = onScreen()
    expect(open()).toEqual([])
    await way.tries(user, engine)
    await settle()
    expect(calls()).toBe(0)
    expect(onScreen()).toEqual(before)
    expect(open()).toEqual([])
    engine.lock(false)
    await way.tries(user, engine)
    await settle()
    switch (way.does) {
      case "sends":
        expect(calls()).toBeGreaterThan(0)
        break
      case "redraws":
        expect(onScreen()).not.toEqual(before)
        break
    }
  })

  it("leaves a drop-down's own keys and clicks doing nothing, in a form and in a new entry, but still lets the person tab away and copy", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([
      field("Size", "enum", { options: ["s", "m"], value: shown("s") }),
      field("Pair", "list", {
        items: { _tag: "Tuple", schema: { "0": "bool" } },
        value: shown([false]),
      }),
      entriesMap,
    ])
    engine.page()
    await opened(user)
    const all = () => [
      the("combobox", "Size"),
      the("combobox", "Enter a boolean"),
      the("combobox", "public (bool)"),
    ]
    const stopped = (select: Element) => ({
      mouse: !fireEvent.mouseDown(select),
      keys: ["Enter", " ", "s", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].map(
        (key) => !fireEvent.keyDown(select, { key }),
      ),
      free: [{ key: "Tab" }, { key: "c", metaKey: true }, { key: "c", ctrlKey: true }].map(
        (key) => !fireEvent.keyDown(select, key),
      ),
    })
    engine.lock(true)
    for (const select of all()) {
      expect(stopped(select)).toEqual({
        mouse: true,
        keys: Array.from({ length: 9 }, () => true),
        free: [false, false, false],
      })
      expect(document.activeElement).toBe(select)
    }
    engine.lock(false)
    for (const select of all())
      expect(stopped(select)).toEqual({
        mouse: false,
        keys: Array.from({ length: 9 }, () => false),
        free: [false, false, false],
      })
  })

  const regions = () =>
    field("Regions", "list", {
      items: { _tag: "Choices", options: ["us-east-1", "eu-west-1"] },
      value: shown(["us-east-1"]),
    })
  const picker = () => the("combobox", "Regions")
  const options = () => screen.queryAllByRole("option")

  it.each([
    ["a click", null],
    ["Enter", "{Enter}"],
    ["Space", " "],
    ["Arrow Down", "{ArrowDown}"],
  ])("keeps the choices of a list shut to %s", async (_, key) => {
    const user = userEvent.setup()
    const engine = lateEngine([regions()])
    engine.page()
    engine.lock(true)
    if (key === null) await user.click(picker())
    else {
      await focus(picker())
      await user.keyboard(key)
    }
    expect(options()).toEqual([])
    expect(picker().getAttribute("aria-expanded")).toBe("false")
    engine.lock(false)
    expect(options()).toEqual([])
    await user.click(picker())
    expect(options()).toHaveLength(2)
  })

  it("shuts the open choices when the run starts, leaves them shut when it ends, then opens and picks as before", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([regions()])
    engine.page()
    await user.click(picker())
    expect(options()).toHaveLength(2)
    engine.lock(true)
    expect(options()).toEqual([])
    expect(picker().getAttribute("aria-expanded")).toBe("false")
    engine.lock(false)
    expect(options()).toEqual([])
    expect(picker().getAttribute("aria-expanded")).toBe("false")
    expect(engine.sent).toEqual([])
    await user.click(picker())
    await user.click(screen.getByRole("option", { name: "eu-west-1" }))
    expect(engine.sent).toEqual([{ Regions: ["us-east-1", "eu-west-1"] }])
  })

  const FOCUSED: ReadonlyArray<
    readonly [string, FieldView, () => Element, readonly [number, number] | undefined]
  > = [
    [
      "a text box",
      field("Name", "string", { value: shown("webapp") }),
      () => the("textbox", "Name"),
      [1, 4],
    ],
    [
      "a box of several lines",
      field("Notes", "string", { multiline: true, value: shown("one\ntwo") }),
      () => the("textbox", "Notes"),
      [2, 5],
    ],
    [
      "a number box",
      field("Count", "int", { value: shown(3) }),
      () => numberBox("Count"),
      undefined,
    ],
    [
      "a drop-down",
      field("Size", "enum", { options: ["s"] }),
      () => the("combobox", "Size"),
      undefined,
    ],
    ["a check box", field("Public", "bool"), () => the("checkbox", "Public"), undefined],
    [
      "a tab",
      field("Source", "enum", { options: ["clone"], tabs: { icons: {} } }),
      () => the("tab", "clone"),
      undefined,
    ],
    ["a list's choices button", regions(), picker, undefined],
    [
      "Browse…",
      field("Dir", "string", { browse: { kind: "folder" } }),
      () => the("button", "Browse for Dir"),
      undefined,
    ],
    ["Add", field("Ips", "list"), () => the("button", "Add"), undefined],
    [
      "a value typed over a linked one",
      linkedText("Bucket", { _tag: "Entered", value: { _tag: "Shown", value: "mine" } }),
      () => the("textbox", "Value for Project"),
      [1, 3],
    ],
  ]

  it.each(FOCUSED)(
    "leaves the focus and the selection where they were, on %s",
    async (_, one, find, range) => {
      const engine = lateEngine([one])
      engine.page()
      const element = find() as HTMLInputElement
      await focus(element)
      if (range !== undefined) element.setSelectionRange(...range)
      const held = () => {
        expect(element.isConnected).toBe(true)
        expect(document.activeElement).toBe(element)
        if (range !== undefined)
          expect([element.selectionStart, element.selectionEnd]).toEqual([...range])
      }
      engine.lock(true)
      held()
      await act(() => Bun.sleep(320))
      held()
      engine.lock(false)
      held()
    },
  )

  it("keeps text typed and not yet added, in a list, a map and a new entry", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([field("Ips", "list"), field("Tags", "map"), entriesMap])
    engine.page()
    const within = (name: string) => inside(screen.getByTestId(`field-${name}`))
    await user.type(screen.getByRole("textbox", { name: "Ips" }), "10.0")
    await mapFilled(user)
    await opened(user)
    await user.type(the("textbox", "account (string)"), "42")
    const typed = () => Array.from(document.querySelectorAll("input"), (each) => each.value)
    const before = typed()
    expect(before).toEqual(["10.0", "env", "dev", "dev", "42", ""])
    engine.lock(true)
    expect(typed()).toEqual(before)
    engine.lock(false)
    expect(typed()).toEqual(before)
    await user.click(within("Ips").getByRole("button", { name: "Add" }))
    expect(engine.sent).toEqual([{ Ips: ["10.0"] }])
  })

  const chipBox = () => the("textbox", "Value for Project") as HTMLInputElement
  const sentValue = (value: string) => ({ Bucket: [{ key: "inputs.Project", value }] })

  async function halfTyped() {
    const user = userEvent.setup()
    const engine = lateEngine([linkedText("Bucket", entered)])
    engine.page()
    await user.clear(chipBox())
    await user.type(chipBox(), "web")
    engine.lock(true)
    return { user, engine }
  }

  it("leaves a half-typed value over a linked one as it is while it is focused, then sends it when left after the run", async () => {
    const { user, engine } = await halfTyped()
    expect([chipBox().value, document.activeElement === chipBox()]).toEqual(["web", true])
    await user.keyboard("zz")
    engine.lock(false)
    expect(chipBox().value).toBe("web")
    expect(engine.partsSent).toEqual([])
    await user.tab()
    expect(engine.partsSent).toEqual([sentValue("web")])
  })

  it.each([
    ["by tabbing away", "tab"],
    ["by Enter", "enter"],
  ])(
    "sends nothing for a half-typed value left %s during the run, and sends it once when the run ends",
    async (_, how) => {
      const { user, engine } = await halfTyped()
      if (how === "tab") await user.tab()
      else await user.keyboard("{Enter}")
      expect(engine.partsSent).toEqual([])
      expect(chipBox().value).toBe("web")
      engine.lock(false)
      expect(engine.partsSent).toEqual([sentValue("web")])
      engine.lock(true)
      engine.lock(false)
      expect(engine.partsSent).toEqual([sentValue("web")])
    },
  )

  it("drops a half-typed value left with Escape during the run, and sends nothing", async () => {
    const { user, engine } = await halfTyped()
    await user.keyboard("{Escape}")
    engine.lock(false)
    expect(chipBox().value).toBe("me")
    expect(engine.partsSent).toEqual([])
  })

  it("keeps a value dropped with Escape dropped when its box is focused again before the run ends", async () => {
    const { user, engine } = await halfTyped()
    await user.keyboard("{Escape}")
    await focus(chipBox())
    engine.lock(false)
    await user.tab()
    expect(engine.partsSent).toEqual([])
    expect(chipBox().value).toBe("me")
  })

  it("changes nothing when a value typed over a linked one is focused and left during the run", async () => {
    const user = userEvent.setup()
    const engine = lateEngine([linkedText("Bucket", entered)])
    engine.page()
    engine.lock(true)
    const before = onScreen()
    await user.click(chipBox())
    expect(onScreen()).toEqual(before)
    await user.tab()
    engine.lock(false)
    expect(onScreen()).toEqual(before)
    expect(engine.partsSent).toEqual([])
  })

  const EVERY_FIELD = Object.values(KINDS)
    .flat()
    .flatMap(({ fields }) => fields)
    .map((one, index) => ({ ...one, name: `${one.name}_${index}` }))

  const gray = () => form().hasAttribute("data-gray")
  const wait = (millis: number) =>
    act(() => {
      jest.advanceTimersByTime(millis)
    })

  it("grays the values 0.3 seconds into a run and not before, ends the gray at once, and never grays a shorter run", () => {
    jest.useFakeTimers()
    try {
      const engine = lateEngine([field("Name", "string", { value: shown("web") })])
      engine.page()
      for (const _ of ["a short run", "and another right after"]) {
        engine.lock(true)
        wait(299)
        expect(gray()).toBe(false)
        engine.lock(false)
        wait(1000)
        expect(gray()).toBe(false)
      }
      engine.lock(true)
      wait(299)
      expect(gray()).toBe(false)
      wait(1)
      expect(gray()).toBe(true)
      engine.lock(false)
      expect(gray()).toBe(false)
      engine.lock(true)
      expect(gray()).toBe(false)
    } finally {
      jest.useRealTimers()
    }
  })

  it("moves nothing and adds no (locked) mark: the same elements before, during and after the run", () => {
    jest.useFakeTimers()
    try {
      const engine = lateEngine(EVERY_FIELD)
      engine.page()
      const markup = () => {
        const copy = form().cloneNode(true) as HTMLElement
        for (const each of [copy, ...copy.querySelectorAll("*")])
          for (const name of ["data-gray", "aria-disabled", "readonly"]) each.removeAttribute(name)
        return copy.outerHTML
      }
      const before = markup()
      engine.lock(true)
      expect(markup()).toBe(before)
      wait(300)
      expect(gray()).toBe(true)
      expect(markup()).toBe(before)
      expect(form().textContent).not.toContain("(locked)")
      engine.lock(false)
      expect(markup()).toBe(before)
    } finally {
      jest.useRealTimers()
    }
  })

  it("grays no value by fading it, and resizes nothing, by the classes the gray form carries", () => {
    jest.useFakeTimers()
    try {
      const engine = lateEngine(EVERY_FIELD)
      engine.page()
      engine.lock(true)
      wait(300)
      const whileGray = Array.from(form().querySelectorAll("*"), (element) => ({
        element,
        utilities: (element.getAttribute("class") ?? "")
          .split(/\s+/)
          .filter((name) => name.startsWith("in-data-gray:"))
          .map((name) => name.split(":").at(-1)!),
      }))
      expect(whileGray.some(({ utilities }) => utilities.length > 0)).toBe(true)
      const faded = whileGray.filter(
        ({ element, utilities }) =>
          utilities.some((name) => name.startsWith("opacity-")) &&
          (!element.matches("button") || element.matches("[data-state], [role='tab']")),
      )
      expect(faded.map(({ element }) => element.outerHTML)).toEqual([])
      const SIZES =
        /^-?(?:[mp][trblxy]?-|(?:min-|max-)?[wh]-|size-|gap-|space-|leading-|font-|text-(?:xs|sm|base|lg|\d?xl)$|border(?:-[trblxy])?(?:-\d+)?$)/
      expect(
        whileGray.flatMap(({ utilities }) => utilities).filter((name) => SIZES.test(name)),
      ).toEqual([])
    } finally {
      jest.useRealTimers()
    }
  })

  it("still folds a section, previews Markdown and shows a tip", async () => {
    const user = userEvent.setup()
    const engine = lateEngine(
      [
        field("Body", "string", { multiline: true, markdown: true, value: shown("# a") }),
        field("Name", "string", {
          section: "More",
          description: described("What it is called."),
          descriptionAsTip: true,
        }),
      ],
      [{ name: "More", collapsed: true }],
    )
    engine.page()
    engine.lock(true)
    await user.click(the("button", "More"))
    expect(the("textbox", "Name")).toBeDefined()
    await user.hover(the("button", "More information about Name"))
    expect((await screen.findByRole("tooltip")).textContent).toContain("What it is called.")
    await user.click(the("button", "More"))
    expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull()
    await user.click(the("tab", "Preview"))
    expect(screen.queryByRole("textbox", { name: "Body" })).toBeNull()
    await waitFor(() => expect(engine.previewed).toEqual(["# a"]))
    await user.click(the("tab", "Write"))
    expect(the("textbox", "Body")).toBeDefined()
  })

  it("still goes to another block from its link", async () => {
    const user = userEvent.setup()
    const block = document.createElement("div")
    block.id = "runbook-block-make_id"
    block.tabIndex = -1
    document.body.append(block)
    try {
      const engine = lateEngine(
        [linkedText("Bucket", { _tag: "Waiting", block: "make_id", key: "id" })],
        [],
        new Set(["make_id"]),
      )
      engine.page()
      engine.lock(true)
      await user.click(
        screen.getByRole("link", { name: "Project: Waiting for make_id to be done." }),
      )
      expect(document.activeElement).toBe(block)
    } finally {
      block.remove()
    }
  })

  it.each([
    ["a text box", field("Name", "string", { readOnly: "locked", value: shown("web") })],
    ["a check box", field("Public", "bool", { readOnly: "locked", value: shown(true) })],
    ["a drop-down", field("Size", "enum", { readOnly: "locked", options: ["s"] })],
    [
      "tabs",
      field("Source", "enum", { readOnly: "locked", options: ["clone"], tabs: { icons: {} } }),
    ],
    ["a list", field("Ips", "list", { readOnly: "locked", value: shown(["10.0.0.0"]) })],
    ["a path", field("Dir", "string", { readOnly: "locked", browse: { kind: "folder" } })],
  ])("draws a locked field as it always did, run or no run: %s", async (_, one) => {
    const user = userEvent.setup()
    const engine = lateEngine([one])
    engine.page()
    const controls = () =>
      Array.from(
        form().querySelectorAll<HTMLInputElement>("input, textarea, select, button"),
        (each) => each.disabled,
      )
    const text = form().textContent
    const before = controls()
    expect(before).toEqual(before.map(() => true))
    engine.lock(true)
    expect(controls()).toEqual(before)
    expect(form().textContent).toBe(text)
    for (const each of form().querySelectorAll("input, button")) await user.click(each)
    engine.lock(false)
    expect(controls()).toEqual(before)
    expect([engine.sent, engine.browsed]).toEqual([[], []])
    if (one.type !== "enum" || one.tabs === undefined) expect(text).toContain("(locked)")
  })
})
