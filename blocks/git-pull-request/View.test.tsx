import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import { Schema } from "effect"
import { BlockStatus } from "@runbooks/blocks-core/status"
import type { LookedUp } from "@runbooks/ui/lookup"
import { installDom } from "@runbooks/ui/test-dom"
import { codePointName, FieldView } from "@runbooks/core/protocol"
import type { ChangesReply, PullRequestReply } from "./asks.ts"

// The view draws with Radix and cmdk through the kit, which decide as they
// load whether there is a page: it loads once a page is installed
// (test-dom.ts). The view in the window, with its form, is
// e2e/git-pull-request.spec.ts's.
const uninstall = installDom()
afterAll(uninstall)
const { GitPullRequestView } = await import("./View.tsx")
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
afterEach(cleanup)
beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

// What GitPullRequest's view asks its block's lookup for, and what it gives
// the form's Labels field from the answers. It sees only the lookup and the
// slot the frame gives it: here a lookup the test answers when it chooses,
// and a slot that notes what the view gave.

const status = Schema.decodeUnknownSync(BlockStatus)
const IDLE = status({ _tag: "Idle" })
// Written by code point: a formatter turns an escape in a string into the character itself.
const RLO = String.fromCodePoint(0x202e)
const ZWSP = String.fromCodePoint(0x200b)
const BLOCKED = status({
  _tag: "Blocked",
  by: [{ _tag: "Untrusted" }],
})
const MISCONFIGURED = status({ _tag: "Misconfigured" })

/** What the view gave the Labels field's slot, as the slot the test draws noted it. */
interface Given {
  readonly placeholder?: string
  readonly options?: ReadonlyArray<string>
}

/** A lookup that records each ask and holds its answer until the test gives it. */
const makeLookup = () => {
  const asked: Array<{ readonly request: unknown; readonly done: (outcome: LookedUp) => void }> = []
  const stopped: Array<unknown> = []
  const lookup = (request: unknown, done: (outcome: LookedUp) => void) => {
    asked.push({ request, done })
    return () => void stopped.push(request)
  }
  return { asked, stopped, lookup: lookup as never }
}

/** The frame's one-line drawing (`ViewProps.oneLine`) as these tests see it: U+202E, U+200B, a tab and a line break each as ‹U+XXXX›. */
const oneLine = (text: string) =>
  text.replace(/[\u202E\u200B\t\r\n]/gu, (found) => `‹${codePointName(found.codePointAt(0) ?? 0)}›`)

const replied = (reply: PullRequestReply): LookedUp => ({ _tag: "Replied", reply })

/** The form's Base Branch field, holding `value`: the one field the view reads. */
const baseField = (value: string | undefined) =>
  Schema.decodeUnknownSync(FieldView)({
    name: "baseBranch",
    type: "string",
    description: { type: "root", children: [] },
    required: false,
    sensitive: false,
    validations: [],
    reviewed: false,
    linkedDefault: false,
    unresolved: [],
    ...(value === undefined ? {} : { value: { _tag: "Shown", value } }),
  })

/** What the view is drawn with, which the test changes between draws. */
interface Drawn {
  readonly status: BlockStatus | undefined
  readonly instructionMode: boolean
  /** The Base Branch typed: none when the field holds no value. */
  readonly base: string | undefined
  readonly provider: "github" | "gitlab" | undefined
}

/** Draws the view as its block is in `shown`, its slots divs that note what the view gave them. */
const draw = (
  look: ReturnType<typeof makeLookup>,
  shown: BlockStatus | undefined,
  instructionMode = false,
  provider?: Drawn["provider"],
) => {
  const element = (now: Drawn) => (
    <GitPullRequestView
      props={now.provider === undefined ? {} : { provider: now.provider }}
      status={now.status}
      instructionMode={now.instructionMode}
      oneLine={oneLine}
      lookup={look.lookup}
      fields={[baseField(now.base)]}
      slot={(field, { node, placeholder, options }) => (
        <div
          data-slot={field}
          {...(placeholder === undefined ? {} : { "data-placeholder": placeholder })}
          {...(options === undefined ? {} : { "data-options": JSON.stringify(options) })}
        >
          {node}
        </div>
      )}
      sectionSlot={(section, { node }) => <div data-section-slot={section}>{node}</div>}
    />
  )
  let now: Drawn = { status: shown, instructionMode, base: undefined, provider }
  const view = render(element(now))
  return {
    /** What the view gave the Labels field's slot now: undefined when it drew none. */
    given: (): Given | undefined => {
      const slot = document.querySelector("[data-slot='labels']")
      if (slot === null) return undefined
      const options = slot.getAttribute("data-options")
      return {
        ...(slot.hasAttribute("data-placeholder")
          ? { placeholder: slot.getAttribute("data-placeholder") ?? "" }
          : {}),
        ...(options === null ? {} : { options: JSON.parse(options) as ReadonlyArray<string> }),
      }
    },
    /** Draws the view again, with what the block now has. */
    again: (current: BlockStatus | undefined, instructed = false) => {
      now = { ...now, status: current, instructionMode: instructed }
      view.rerender(element(now))
    },
    /** The person types `base` in the form's Base Branch. */
    types: (base: string | undefined) => {
      now = { ...now, base }
      view.rerender(element(now))
    },
  }
}

describe("GitPullRequest's view asks for the repository's labels", () => {
  it("asks once for them, when its block can run, and says it is loading in the box that is still there to type in", () => {
    const look = makeLookup()
    const { given } = draw(look, IDLE)
    expect(look.asked.map(({ request }) => request)).toEqual([{ _tag: "Labels" }])
    expect(given()).toEqual({ placeholder: "Loading labels..." })
  })

  it("gives the names it was answered with to choose from, so the form draws a dropdown", () => {
    const look = makeLookup()
    const { given } = draw(look, IDLE)
    act(() =>
      look.asked[0]?.done(replied({ _tag: "Labels", names: ["bug", "docs"], truncated: false })),
    )
    expect(given()).toEqual({ options: ["bug", "docs"], placeholder: "Select labels..." })
    expect(look.asked).toHaveLength(1)
  })

  it("says only some were listed when the list was cut, naming the most it lists", () => {
    const look = makeLookup()
    const { given } = draw(look, IDLE)
    act(() => look.asked[0]?.done(replied({ _tag: "Labels", names: ["bug"], truncated: true })))
    expect(given()?.options).toEqual(["bug"])
    expect(screen.getByText("Only the first 1,000 labels are listed.")).not.toBeNull()
  })

  it("gives an empty list, which is not none, for a repository with no labels", () => {
    const look = makeLookup()
    const { given } = draw(look, IDLE)
    act(() => look.asked[0]?.done(replied({ _tag: "Labels", names: [], truncated: false })))
    expect(given()?.options).toEqual([])
    expect(screen.queryByText(/Couldn't list/)).toBeNull()
  })

  it("gives the form nothing when there is nothing to list from, and says so in the run's words for another host alone", () => {
    for (const why of ["noCredential", "otherProvider", "noRepository", "noOrigin"] as const) {
      const look = makeLookup()
      const { given } = draw(look, IDLE)
      act(() => look.asked[0]?.done(replied({ _tag: "NoLabels", why })))
      expect(given()).toBeUndefined()
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull()
      cleanup()
    }
    const look = makeLookup()
    draw(look, IDLE)
    act(() =>
      look.asked[0]?.done(
        replied({
          _tag: "NoLabels",
          why: "otherHost",
          said: "The GitHub token is for another host.",
        }),
      ),
    )
    expect(screen.getByText("The GitHub token is for another host.")).not.toBeNull()
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull()
  })

  it("says why it couldn't list them, leaving the box to type in, and asks again when the person says Try again", () => {
    const look = makeLookup()
    const { given } = draw(look, IDLE)
    act(() =>
      look.asked[0]?.done({
        _tag: "Failed",
        said: "GitHub at github.com answered 401: Bad credentials",
      }),
    )
    // The box to type in: the failure gives no names and no words for it.
    expect(given()?.options).toBeUndefined()
    expect(given()?.placeholder).toBeUndefined()
    expect(
      screen.getByText(
        "Couldn't list the repository's labels: GitHub at github.com answered 401: Bad credentials",
      ),
    ).not.toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    expect(look.asked).toHaveLength(2)
    expect(look.asked[1]?.request).toEqual({ _tag: "Labels" })
    // Loading again, with no note.
    expect(given()).toEqual({ placeholder: "Loading labels..." })
    expect(screen.queryByText(/Couldn't list/)).toBeNull()
    act(() => look.asked[1]?.done(replied({ _tag: "Labels", names: ["bug"], truncated: false })))
    expect(given()?.options).toEqual(["bug"])
  })

  it("never takes the answer to an ask it has moved on from", () => {
    const look = makeLookup()
    const { given } = draw(look, IDLE)
    act(() => look.asked[0]?.done({ _tag: "Failed", said: "first" }))
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    act(() => look.asked[0]?.done({ _tag: "Failed", said: "late answer to the first" }))
    expect(given()).toEqual({ placeholder: "Loading labels..." })
    expect(screen.queryByText(/late answer/)).toBeNull()
  })

  it("says the window can't read an answer that fits no reply, with Try again", () => {
    const look = makeLookup()
    draw(look, IDLE)
    act(() => look.asked[0]?.done({ _tag: "Replied", reply: { _tag: "Owners" } }))
    expect(
      screen.getByText("Couldn't list the repository's labels: the window can't read the answer."),
    ).not.toBeNull()
    expect(screen.getByRole("button", { name: "Try again" })).not.toBeNull()
  })

  it("draws the forge's words and the host's with the characters a reader doesn't see marked", () => {
    const look = makeLookup()
    draw(look, IDLE)
    act(() => look.asked[0]?.done({ _tag: "Failed", said: `GitHub said a${RLO}b${ZWSP}c` }))
    expect(document.body.innerHTML).not.toMatch(new RegExp(`[${RLO}${ZWSP}]`, "u"))
    expect(document.body.textContent).toContain("GitHub said a‹U+202E›b‹U+200B›c")
  })

  it("draws the run's words about another host as one line, a line break and the characters a reader doesn't see marked, as it draws a failure's", () => {
    const look = makeLookup()
    draw(look, IDLE)
    act(() =>
      look.asked[0]?.done(
        replied({
          _tag: "NoLabels",
          why: "otherHost",
          said: `The token is for a${RLO}b${ZWSP}c.\nName a block.`,
        }),
      ),
    )
    expect(document.body.innerHTML).not.toMatch(new RegExp(`[${RLO}${ZWSP}\\n]`, "u"))
    expect(document.body.textContent).toContain(
      "The token is for a‹U+202E›b‹U+200B›c.‹U+000A›Name a block.",
    )
  })

  it("asks nothing before it knows its block's status, while its block waits (which it does before trust), once it is misconfigured, or in instruction mode", () => {
    for (const [shown, instructed] of [
      [undefined, false],
      [BLOCKED, false],
      [MISCONFIGURED, false],
      [IDLE, true],
    ] as const) {
      const look = makeLookup()
      const { given } = draw(look, shown, instructed)
      expect(look.asked).toEqual([])
      expect(given()).toBeUndefined()
      cleanup()
    }
  })

  it("asks when its block is ready, once, as it goes on to run, and again after it waits and is ready again, as for a clone made again", () => {
    const look = makeLookup()
    const { again } = draw(look, BLOCKED)
    expect(look.asked).toHaveLength(0)
    again(IDLE)
    expect(look.asked).toHaveLength(1)
    again(status({ _tag: "Running" }))
    again(status({ _tag: "Done", outcome: "success" }))
    expect(look.asked).toHaveLength(1)
    again(BLOCKED)
    expect(look.stopped).toEqual([{ _tag: "Labels" }])
    again(IDLE)
    expect(look.asked).toHaveLength(2)
    again(IDLE, true)
    expect(look.stopped).toHaveLength(2)
  })

  it("stops the ask it has out when it is drawn no more", () => {
    const look = makeLookup()
    draw(look, IDLE)
    cleanup()
    expect(look.stopped).toEqual([{ _tag: "Labels" }])
  })
})

describe("GitPullRequest's view draws what the request would commit", () => {
  const NAME = "What files will be committed?"
  const changes = (
    over: Partial<Extract<ChangesReply, { readonly _tag: "Changes" }>> = {},
  ): LookedUp =>
    replied({
      _tag: "Changes",
      files: 0,
      counted: 0,
      additions: 0,
      deletions: 0,
      nested: [],
      nestedCount: 0,
      ahead: 0,
      ...over,
    })
  const toggle = () => screen.getByRole("button", { name: NAME })
  /** Each Changes ask made so far, with the base it carries. */
  const changesAsked = (look: ReturnType<typeof makeLookup>) =>
    look.asked.flatMap(({ request }) =>
      (request as { _tag: string })._tag === "Changes" ? [request] : [],
    )
  /** What the disclosure says: its paragraph, as a reader reads it. */
  const said = () => toggle().nextElementSibling?.textContent ?? undefined
  /** Opens the disclosure and answers its first ask with `looked`. */
  const opened = (looked: LookedUp, provider?: Drawn["provider"]) => {
    const look = makeLookup()
    const view = draw(look, IDLE, false, provider)
    fireEvent.click(toggle())
    act(() =>
      look.asked
        .find(({ request }) => (request as { _tag: string })._tag === "Changes")
        ?.done(looked),
    )
    return { look, view }
  }

  it("is a folded disclosure with its help icon, drawn in the slot after Customize commit, and asks nothing until it is opened", () => {
    const look = makeLookup()
    draw(look, IDLE)
    const slot = document.querySelector("[data-section-slot]")
    expect(slot?.getAttribute("data-section-slot")).toBe("Customize commit")
    expect(slot?.contains(toggle())).toBe(true)
    expect(toggle().getAttribute("aria-expanded")).toBe("false")
    expect(
      toggle().querySelector("svg.lucide-circle-help, svg.lucide-circle-question-mark"),
    ).not.toBeNull()
    expect(said()).toBeUndefined()
    expect(changesAsked(look)).toEqual([])
  })

  it("asks once it is opened, one ask at a time, again 3 seconds after each answer, and stops when it is folded", () => {
    const look = makeLookup()
    draw(look, IDLE)
    fireEvent.click(toggle())
    expect(toggle().getAttribute("aria-expanded")).toBe("true")
    expect(changesAsked(look)).toEqual([{ _tag: "Changes" }])
    // While the answer is out, no second ask is made, however long it takes.
    act(() => void jest.advanceTimersByTime(10_000))
    expect(changesAsked(look)).toHaveLength(1)
    expect(said()).toBe("Reading the repository's changes...")
    const answer = (at: number) =>
      look.asked.filter(({ request }) => (request as { _tag: string })._tag === "Changes")[at]
    act(() => answer(0)?.done(changes()))
    act(() => void jest.advanceTimersByTime(2_999))
    expect(changesAsked(look)).toHaveLength(1)
    act(() => void jest.advanceTimersByTime(1))
    expect(changesAsked(look)).toHaveLength(2)
    act(() => answer(1)?.done(changes()))
    act(() => void jest.advanceTimersByTime(3_000))
    expect(changesAsked(look)).toHaveLength(3)
    // Folded, the ask out is stopped and no more is made.
    fireEvent.click(toggle())
    expect(look.stopped).toEqual([{ _tag: "Changes" }])
    act(() => void jest.advanceTimersByTime(30_000))
    expect(changesAsked(look)).toHaveLength(3)
    // Opened again, it asks at once.
    fireEvent.click(toggle())
    expect(changesAsked(look)).toHaveLength(4)
  })

  it("waits twice as long after each answer that failed, up to 30 seconds, and 3 seconds again after one that came", () => {
    const look = makeLookup()
    draw(look, IDLE)
    fireEvent.click(toggle())
    const answer = (at: number, looked: LookedUp) =>
      act(() =>
        look.asked
          .filter(({ request }) => (request as { _tag: string })._tag === "Changes")
          [at]?.done(looked),
      )
    const failed: LookedUp = { _tag: "Failed", said: "git stopped" }
    // Each wait that follows a failed answer, then the cap held.
    const waits = [6_000, 12_000, 24_000, 30_000, 30_000]
    answer(0, failed)
    waits.forEach((wait, at) => {
      act(() => void jest.advanceTimersByTime(wait - 1))
      expect(changesAsked(look)).toHaveLength(at + 1)
      act(() => void jest.advanceTimersByTime(1))
      expect(changesAsked(look)).toHaveLength(at + 2)
      answer(at + 1, failed)
    })
    // An answer that comes: the next ask is 3 seconds after it, and a failure after it waits 6 again.
    act(() => void jest.advanceTimersByTime(30_000))
    expect(changesAsked(look)).toHaveLength(7)
    answer(6, changes())
    act(() => void jest.advanceTimersByTime(2_999))
    expect(changesAsked(look)).toHaveLength(7)
    act(() => void jest.advanceTimersByTime(1))
    expect(changesAsked(look)).toHaveLength(8)
    answer(7, failed)
    act(() => void jest.advanceTimersByTime(5_999))
    expect(changesAsked(look)).toHaveLength(8)
    act(() => void jest.advanceTimersByTime(1))
    expect(changesAsked(look)).toHaveLength(9)
  })

  it("says how many files it will commit, with the lines, and where to review them", () => {
    opened(changes({ files: 3, counted: 3, additions: 12, deletions: 4 }))
    expect(said()).toBe(
      "This pull request will commit 3 files (+12, \u22124) from the Changed files tab in the workspace panel. Review your changes there before creating the pull request.",
    )
  })

  it("colours the lines added green and the lines deleted red, and the files neither", () => {
    opened(changes({ files: 3, counted: 3, additions: 12, deletions: 4 }))
    const paragraph = toggle().nextElementSibling
    const span = (text: string) =>
      [...(paragraph?.querySelectorAll("span") ?? [])].find((each) => each.textContent === text)
    expect(span("+12")?.className).toContain("text-success-muted-foreground")
    expect(span("+12")?.className).not.toContain("text-destructive")
    expect(span("\u22124")?.className).toContain("text-destructive")
    expect(span("\u22124")?.className).not.toContain("text-success")
    expect(span("3")?.className).not.toMatch(/text-(success|destructive)/)
  })

  // Earlier versions (web/src/components/mdx/GitPullRequest/components/PRForm.tsx
  // at v0.35.0) left out a side of zero, and the parentheses when both were.
  it("says only the side of the lines that is not zero, and no parentheses when neither is, as earlier versions did", () => {
    const sentence = (counts: { additions: number; deletions: number }, files = 1) => {
      opened(changes({ files, counted: files, ...counts }))
      const text = said()
      cleanup()
      return text
    }
    const rest =
      " from the Changed files tab in the workspace panel. Review your changes there before creating the pull request."
    expect(sentence({ additions: 0, deletions: 0 })).toBe(
      `This pull request will commit 1 file${rest}`,
    )
    expect(sentence({ additions: 5, deletions: 0 }, 2)).toBe(
      `This pull request will commit 2 files (+5)${rest}`,
    )
    expect(sentence({ additions: 0, deletions: 3 })).toBe(
      `This pull request will commit 1 file (\u22123)${rest}`,
    )
    // Counted for fewer files than changed, it still says so, with no zero beside it.
    opened(changes({ files: 1200, counted: 500, additions: 0, deletions: 0 }))
    expect(said()).toBe(
      `This pull request will commit 1200 files (lines counted for the first 500)${rest}`,
    )
  })

  it("says it for a merge request on GitLab, and adds the commits already on the branch", () => {
    opened(changes({ files: 1, counted: 1, additions: 1, ahead: 2 }), "gitlab")
    expect(said()).toBe(
      "This merge request will commit 1 file (+1) from the Changed files tab in the workspace panel. Review your changes there before creating the merge request. It will also include the 2 commits already on this branch that the base branch does not have.",
    )
  })

  it("says the commits alone when no file changed, one as one", () => {
    opened(changes({ ahead: 1 }))
    expect(said()).toBe(
      "There are no uncommitted file changes. This pull request will include the 1 commit already on this branch that the base branch does not have.",
    )
    cleanup()
    opened(changes({ ahead: 5 }))
    expect(said()).toBe(
      "There are no uncommitted file changes. This pull request will include the 5 commits already on this branch that the base branch does not have.",
    )
  })

  it("says nothing was detected, and what to do, when there are no changes and no commits", () => {
    opened(changes())
    expect(said()).toBe(
      "No file changes detected yet. Run a command that modifies files in the cloned repository, then check the Changed files tab in the workspace panel.",
    )
  })

  it("says the total and the lines it counted when more files changed than it counts the lines of", () => {
    opened(changes({ files: 1200, counted: 500, additions: 800, deletions: 90 }))
    expect(said()).toBe(
      "This pull request will commit 1200 files (+800, \u221290, lines counted for the first 500) from the Changed files tab in the workspace panel. Review your changes there before creating the pull request.",
    )
  })

  it("lets a long folder name break anywhere, so no name of 255 characters pushes the line past the form", () => {
    opened(
      changes({ files: 1, counted: 1, additions: 1, nested: ["x".repeat(255)], nestedCount: 1 }),
    )
    expect(toggle().nextElementSibling?.className).toContain("[overflow-wrap:anywhere]")
  })

  it("names the folders that are repositories of their own, which it leaves out, and how many more there are", () => {
    opened(changes({ files: 1, counted: 1, additions: 1, nested: ["vendor"], nestedCount: 1 }))
    expect(said()).toContain("It leaves out 1 folder that is a git repository of its own: vendor.")
    cleanup()
    opened(changes({ nested: ["a", "b"], nestedCount: 2 }))
    expect(said()).toContain(
      "It leaves out 2 folders that are git repositories of their own: a, b.",
    )
    cleanup()
    opened(changes({ nested: ["a", "b"], nestedCount: 25 }))
    expect(said()).toContain(
      "It leaves out 25 folders that are git repositories of their own: a, b, and 23 more.",
    )
    // With no file changed, it still says why a folder isn't counted.
    expect(said()).toMatch(/^No file changes detected yet\./)
  })

  it("says why it couldn't read the changes, and keeps asking", () => {
    const { look } = opened({
      _tag: "Failed",
      said: "git could not list the changes in /work/s/infra: fatal",
    })
    expect(said()).toBe(
      "Runbooks couldn't read the repository's changes: git could not list the changes in /work/s/infra: fatal",
    )
    // After a failed answer it waits 6 seconds, twice the 3 it waits after one that came.
    act(() => void jest.advanceTimersByTime(5_999))
    expect(changesAsked(look)).toHaveLength(1)
    act(() => void jest.advanceTimersByTime(1))
    expect(changesAsked(look)).toHaveLength(2)
    act(() =>
      look.asked
        .filter(({ request }) => (request as { _tag: string })._tag === "Changes")[1]
        ?.done(changes({ files: 1, counted: 1, additions: 1 })),
    )
    expect(said()).toContain("will commit 1 file")
  })

  it("says it can't read an answer that is another's, and one with no repository as none to read", () => {
    opened({ _tag: "Replied", reply: { _tag: "Labels", names: [], truncated: false } })
    expect(said()).toBe(
      "Runbooks couldn't read the repository's changes: the window can't read the answer.",
    )
    cleanup()
    opened(replied({ _tag: "NoRepository" }))
    expect(said()).toBe(
      "No file changes detected yet. Run a command that modifies files in the cloned repository, then check the Changed files tab in the workspace panel.",
    )
  })

  it("carries the Base Branch typed once the typing has settled for 300 ms, and asks again at once for it", () => {
    const look = makeLookup()
    const view = draw(look, IDLE)
    fireEvent.click(toggle())
    act(() => look.asked[look.asked.length - 1]?.done(changes()))
    view.types("rel")
    view.types("release")
    act(() => void jest.advanceTimersByTime(299))
    expect(changesAsked(look)).toHaveLength(1)
    act(() => void jest.advanceTimersByTime(1))
    expect(changesAsked(look)).toEqual([{ _tag: "Changes" }, { _tag: "Changes", base: "release" }])
    // The ask for the old base is stopped, and its answer is never taken.
    expect(look.stopped).toEqual([{ _tag: "Changes" }])
    // Cleared, the base is the repository's branch again.
    view.types("   ")
    act(() => void jest.advanceTimersByTime(300))
    expect(changesAsked(look).at(-1)).toEqual({ _tag: "Changes" })
  })

  it("is not drawn while its block waits or runs, once it is misconfigured, before its status is known, or in instruction mode, and asks nothing then", () => {
    for (const [shown, instructed] of [
      [undefined, false],
      [BLOCKED, false],
      [status({ _tag: "Running" }), false],
      [MISCONFIGURED, false],
      [IDLE, true],
    ] as const) {
      const look = makeLookup()
      draw(look, shown, instructed)
      expect(screen.queryByRole("button", { name: NAME })).toBeNull()
      expect(changesAsked(look)).toEqual([])
      cleanup()
    }
  })

  it("keeps the disclosure as it was through a run, which draws none, and asks again where it is drawn again", () => {
    const look = makeLookup()
    const view = draw(look, IDLE)
    fireEvent.click(toggle())
    expect(changesAsked(look)).toHaveLength(1)
    view.again(status({ _tag: "Running" }))
    expect(screen.queryByRole("button", { name: NAME })).toBeNull()
    expect(look.stopped).toContainEqual({ _tag: "Changes" })
    view.again(status({ _tag: "Done", outcome: "success" }))
    expect(toggle().getAttribute("aria-expanded")).toBe("true")
    expect(changesAsked(look)).toHaveLength(2)
  })

  it("draws the folders' names and the failure with the characters a reader doesn't see marked", () => {
    opened(changes({ nested: ["a\u202Eb"], nestedCount: 1 }))
    expect(said()).toContain("a‹U+202E›b")
    expect(document.body.innerHTML).not.toMatch(/[\u202E\u200B]/u)
    cleanup()
    opened({ _tag: "Failed", said: "bad\u200Bpath" })
    expect(said()).toContain("bad‹U+200B›path")
    expect(document.body.innerHTML).not.toMatch(/[\u202E\u200B]/u)
  })
})
