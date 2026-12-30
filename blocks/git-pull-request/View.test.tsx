import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import { Schema } from "effect"
import { BlockStatus } from "@runbooks/blocks-core/status"
import type { LookedUp } from "@runbooks/ui/lookup"
import { installDom } from "@runbooks/ui/test-dom"
import { markedOneLine } from "@runbooks/core/document/invisible"
import { codePointName, FieldView } from "@runbooks/core/protocol"
import type { ChangesReply, PullRequestReply } from "./asks.ts"
import type { PullRequestFindings } from "./findings.ts"

const uninstall = installDom()
afterAll(uninstall)
const { GitPullRequestView } = await import("./View.tsx")
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
afterEach(cleanup)
beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

const status = Schema.decodeUnknownSync(BlockStatus)
const IDLE = status({ _tag: "Idle" })
const RLO = String.fromCodePoint(0x202e)
const ZWSP = String.fromCodePoint(0x200b)
const BLOCKED = status({
  _tag: "Blocked",
  by: [{ _tag: "Untrusted" }],
})
const MISCONFIGURED = status({ _tag: "Misconfigured" })

interface Given {
  readonly placeholder?: string
  readonly options?: ReadonlyArray<string>
}

const makeLookup = () => {
  const asked: Array<{ readonly request: unknown; readonly done: (outcome: LookedUp) => void }> = []
  const stopped: Array<unknown> = []
  const lookup = (request: unknown, done: (outcome: LookedUp) => void) => {
    asked.push({ request, done })
    return () => void stopped.push(request)
  }
  return { asked, stopped, lookup: lookup as never }
}

const oneLine = (text: string) =>
  text.replace(/[\u202E\u200B\t\r\n]/gu, (found) => `‹${codePointName(found.codePointAt(0) ?? 0)}›`)

const replied = (reply: PullRequestReply): LookedUp => ({ _tag: "Replied", reply })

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

interface Drawn {
  readonly status: BlockStatus | undefined
  readonly instructionMode: boolean
  readonly base: string | undefined
  readonly provider: "github" | "gitlab" | undefined
  readonly findings: PullRequestFindings | undefined
  readonly locked: boolean
}

const draw = (
  look: ReturnType<typeof makeLookup>,
  shown: BlockStatus | undefined,
  instructionMode = false,
  provider?: Drawn["provider"],
  findings?: PullRequestFindings,
) => {
  const acted: Array<unknown> = []
  const element = (now: Drawn) => (
    <GitPullRequestView
      props={now.provider === undefined ? {} : { provider: now.provider }}
      status={now.status}
      {...(now.findings === undefined ? {} : { findings: now.findings })}
      instructionMode={now.instructionMode}
      oneLine={oneLine}
      heard={(word) => word}
      act={(...requests) => void acted.push(requests)}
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
      locked={now.locked}
      resultLine={(words, busy) => (
        <p data-testid="line" data-busy={busy}>
          {words}
        </p>
      )}
      belowLine={(content) => <div data-below>{content}</div>}
      rowButton={({ does, label, off, press }) => (
        <button
          type="button"
          data-row={does}
          aria-disabled={off || undefined}
          onClick={off ? undefined : press}
        >
          {label}
        </button>
      )}
    />
  )
  let now: Drawn = {
    status: shown,
    instructionMode,
    base: undefined,
    provider,
    findings,
    locked: false,
  }
  const view = render(element(now))
  return {
    acted,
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
    again: (current: BlockStatus | undefined, instructed = false) => {
      now = { ...now, status: current, instructionMode: instructed }
      view.rerender(element(now))
    },
    locks: (locked: boolean) => {
      now = { ...now, locked }
      view.rerender(element(now))
    },
    types: (base: string | undefined) => {
      now = { ...now, base }
      view.rerender(element(now))
    },
    finds: (found: PullRequestFindings | undefined, current: BlockStatus | undefined) => {
      now = { ...now, findings: found, status: current }
      view.rerender(element(now))
    },
  }
}

describe("GitPullRequest's view asks for the repository's labels", () => {
  it("is given a one-line drawing that marks U+202E, U+200B, a tab and a line break as the frame's does", () => {
    for (const text of ["a\u202Eb", "a\u200Bb", "a\tb", "a\nb", "a\r\nb", "plain"])
      expect(oneLine(text)).toBe(markedOneLine(text).replaceAll("[", "‹").replaceAll("]", "›"))
  })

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
      listed: [],
      ahead: 0,
      ...over,
    })
  const toggle = () => screen.getByRole("button", { name: NAME })
  const changesAsked = (look: ReturnType<typeof makeLookup>) =>
    look.asked.flatMap(({ request }) =>
      (request as { _tag: string })._tag === "Changes" ? [request] : [],
    )
  const said = () => toggle().nextElementSibling?.textContent ?? undefined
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
    fireEvent.click(toggle())
    expect(look.stopped).toEqual([{ _tag: "Changes" }])
    act(() => void jest.advanceTimersByTime(30_000))
    expect(changesAsked(look)).toHaveLength(3)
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
    const waits = [6_000, 12_000, 24_000, 30_000, 30_000]
    answer(0, failed)
    waits.forEach((wait, at) => {
      act(() => void jest.advanceTimersByTime(wait - 1))
      expect(changesAsked(look)).toHaveLength(at + 1)
      act(() => void jest.advanceTimersByTime(1))
      expect(changesAsked(look)).toHaveLength(at + 2)
      answer(at + 1, failed)
    })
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

  it("says only the side of the lines that is not zero, and no parentheses when neither is", () => {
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
    expect(look.stopped).toEqual([{ _tag: "Changes" }])
    view.types("   ")
    act(() => void jest.advanceTimersByTime(300))
    expect(changesAsked(look).at(-1)).toEqual({ _tag: "Changes" })
  })

  it("is not drawn while its block waits, once it is misconfigured, before its status is known, or in instruction mode, and asks nothing then", () => {
    for (const [shown, instructed] of [
      [undefined, false],
      [BLOCKED, false],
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

  it("stays in place through a run, open or closed as it was, and goes on reading the changes", () => {
    const look = makeLookup()
    const view = draw(look, IDLE)
    fireEvent.click(toggle())
    const drawn = toggle()
    act(() => look.asked.at(-1)?.done(changes({ files: 1, counted: 1, additions: 1 })))
    view.again(status({ _tag: "Running" }))
    expect(toggle()).toBe(drawn)
    expect(said()).toContain("will commit 1 file")
    act(() => void jest.advanceTimersByTime(3_000))
    expect(changesAsked(look)).toHaveLength(2)
    view.again(status({ _tag: "Failed", error: { _tag: "TaskFailed", message: "git stopped" } }))
    expect(toggle()).toBe(drawn)
    expect(drawn.getAttribute("aria-expanded")).toBe("true")
    expect(look.stopped).not.toContainEqual({ _tag: "Changes" })
  })

  it("opens and closes while its block runs", () => {
    const look = makeLookup()
    draw(look, status({ _tag: "Running" }))
    expect(changesAsked(look)).toEqual([])
    fireEvent.click(toggle())
    act(() => look.asked.at(-1)?.done(changes({ files: 2, counted: 2, additions: 1 })))
    expect(said()).toContain("will commit 2 files")
    fireEvent.click(toggle())
    expect(toggle().getAttribute("aria-expanded")).toBe("false")
    act(() => void jest.advanceTimersByTime(10_000))
    expect(changesAsked(look)).toHaveLength(1)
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

describe("GitPullRequest's view draws the request a run opened in the form's place", () => {
  const DONE = status({ _tag: "Done", outcome: "success" })
  const RUNNING = status({ _tag: "Running" })
  const OPENED: PullRequestFindings = {
    provider: "github",
    number: 42,
    url: "https://github.com/acme/infra/pull/42",
    branch: "runbook/1764400000",
    alreadyOpen: false,
    changed: true,
  }
  const PUSH_NAME = "What will Git Push commit?"
  const card = () => document.querySelector("[role='status']")
  const button = (name: string | RegExp) => screen.queryByRole("button", { name })
  const changes = (over: Partial<Extract<ChangesReply, { readonly _tag: "Changes" }>> = {}) =>
    replied({
      _tag: "Changes",
      files: 0,
      counted: 0,
      additions: 0,
      deletions: 0,
      nested: [],
      nestedCount: 0,
      listed: [],
      ahead: 0,
      ...over,
    })
  const STATE_ASK = { _tag: "State", number: 42, branch: "runbook/1764400000" }
  const withoutState = (look: ReturnType<typeof makeLookup>) =>
    look.asked.filter(({ request }) => (request as { _tag: string })._tag !== "State")
  const summarized = (looked: LookedUp, found = OPENED) => {
    const look = makeLookup()
    draw(look, DONE, false, undefined, found)
    fireEvent.click(screen.getByRole("button", { name: PUSH_NAME }))
    const [ask] = withoutState(look)
    act(() => ask?.done(looked))
    return {
      asked: withoutState(look).map(({ request }) => request),
      said: screen.getByRole("button", { name: PUSH_NAME }).nextElementSibling?.textContent,
    }
  }

  it("draws the request opened, its link and its branch, with Git Push and or create another, once a run is done with a pass and findings, and nothing of the form's", () => {
    const look = makeLookup()
    draw(look, DONE, false, undefined, OPENED)
    expect(card()?.textContent).toContain("PR #42 opened successfully")
    const link = screen.getByRole("link")
    expect(link.getAttribute("href")).toBe("https://github.com/acme/infra/pull/42")
    expect(link.getAttribute("target")).toBe("_blank")
    expect(card()?.textContent).toContain("Branch: runbook/1764400000")
    expect(button("Git Push")).not.toBeNull()
    expect(button("or create another PR")).not.toBeNull()
    expect(button(PUSH_NAME)?.getAttribute("aria-expanded")).toBe("false")
    expect(document.querySelector("[data-slot='labels'], [data-section-slot]")).toBeNull()
    expect(look.asked.map(({ request }) => request)).toEqual([STATE_ASK])
  })

  it("says the request was updated, and why, when it was already open, in a merge request's words on GitLab", () => {
    draw(makeLookup(), DONE, false, undefined, {
      ...OPENED,
      provider: "gitlab",
      number: 7,
      url: "https://gitlab.com/acme/infra/-/merge_requests/7",
      alreadyOpen: true,
    })
    expect(card()?.textContent).toContain("MR !7 updated")
    expect(card()?.textContent).toContain(
      "A merge request from this branch was already open, so the commits were pushed to it instead of opening a new one.",
    )
    expect(button("or create another MR")).not.toBeNull()
  })

  const PUSHED = [
    [
      {
        _tag: "SetValues",
        values: { branchName: "runbook/1764400000", replaceExistingBranch: false },
      },
      { _tag: "RunBlock" },
    ],
  ]
  const stateReply = (state: "open" | "merged" | "closed" | undefined, branchLocal = true) =>
    replied({ _tag: "State", ...(state === undefined ? {} : { state }), branchLocal })
  const clickPush = (look: ReturnType<typeof makeLookup>, answer: LookedUp | undefined) => {
    fireEvent.click(screen.getByRole("button", { name: "Git Push" }))
    if (answer !== undefined) act(() => look.asked.at(-1)?.done(answer))
  }

  it("Git Push asks the request's state, and when it is open enters its branch in Branch Name and clears Replace Existing Branch, then runs the block, so the run commits and pushes to that branch and never deletes it", () => {
    const look = makeLookup()
    const view = draw(look, DONE, false, undefined, OPENED)
    clickPush(look, undefined)
    expect(view.acted).toEqual([])
    expect(look.asked.at(-1)?.request).toEqual(STATE_ASK)
    act(() => look.asked.at(-1)?.done(stateReply("open")))
    expect(view.acted).toEqual(PUSHED)
  })

  it("Git Push runs the block when the state can't be read, so the run itself decides", () => {
    for (const answer of [
      { _tag: "Failed", said: "GitHub said no" } as const,
      stateReply(undefined),
    ]) {
      cleanup()
      const look = makeLookup()
      const view = draw(look, DONE, false, undefined, OPENED)
      clickPush(look, answer)
      expect(view.acted).toEqual(PUSHED)
    }
  })

  it("draws a merged or closed request as that, with no Git Push and only Create another, when Git Push finds it so", () => {
    for (const state of ["merged", "closed"] as const) {
      cleanup()
      const look = makeLookup()
      const view = draw(look, DONE, false, undefined, OPENED)
      clickPush(look, stateReply(state))
      expect(view.acted).toEqual([])
      expect(card()?.textContent).toContain(`PR #42 was ${state}`)
      expect(button("Git Push")).toBeNull()
      expect(button(PUSH_NAME)).toBeNull()
      fireEvent.click(screen.getByRole("button", { name: "Create another PR" }))
      expect(view.acted).toEqual([
        [{ _tag: "SetValues", values: { branchName: "" } }, { _tag: "ResetBlock" }],
      ])
    }
  })

  it("draws a merged or closed request as that as soon as its state is read, in a merge request's words on GitLab", () => {
    const look = makeLookup()
    draw(look, DONE, false, undefined, {
      ...OPENED,
      provider: "gitlab",
      number: 7,
      url: "https://gitlab.com/acme/infra/-/merge_requests/7",
    })
    expect(card()?.textContent).toContain("MR !7 opened successfully")
    act(() => look.asked[0]?.done(stateReply("merged")))
    expect(card()?.textContent).toContain("MR !7 was merged")
    expect(button("Git Push")).toBeNull()
    expect(button("Create another MR")).not.toBeNull()
  })

  it("offers no Git Push for a request whose branch is no longer in the repository, and says so", () => {
    const look = makeLookup()
    draw(look, DONE, false, undefined, OPENED)
    act(() => look.asked[0]?.done(stateReply("open", false)))
    expect(card()?.textContent).toContain("PR #42 opened successfully")
    expect(document.body.textContent).toContain("branch isn't in the repository")
    expect(button("Git Push")).toBeNull()
    expect(button("Create another PR")).not.toBeNull()
  })

  it("keeps Git Push for an open request whose state can't be read", () => {
    const look = makeLookup()
    draw(look, DONE, false, undefined, OPENED)
    act(() => look.asked[0]?.done({ _tag: "Failed", said: "GitHub said no" }))
    expect(button("Git Push")).not.toBeNull()
    expect(card()?.textContent).toContain("PR #42 opened successfully")
  })

  it("keeps the request a run was refused for on its card, with its state, when the run failed", () => {
    const look = makeLookup()
    const refused = status({ _tag: "Failed", error: { _tag: "TaskFailed", message: "was merged" } })
    draw(look, refused, false, undefined, OPENED)
    expect(card()?.textContent).toContain("Branch: runbook/1764400000")
    act(() => look.asked[0]?.done(stateReply("merged")))
    expect(card()?.textContent).toContain("PR #42 was merged")
  })

  const REFUSED = status({ _tag: "Failed", error: { _tag: "TaskFailed", message: "was merged" } })
  const GITLAB_OPENED: PullRequestFindings = {
    ...OPENED,
    provider: "gitlab",
    number: 7,
    url: "https://gitlab.com/acme/infra/-/merge_requests/7",
  }

  it("draws a request the push guard found merged or closed as that, with no Git Push, whether the state can't be read or says none, on GitHub and GitLab", () => {
    for (const [found, label] of [
      [OPENED, "PR #42"],
      [GITLAB_OPENED, "MR !7"],
    ] as const)
      for (const ended of ["merged", "closed"] as const)
        for (const answer of [
          undefined,
          { _tag: "Failed", said: "GitHub said no" } as const,
          stateReply(undefined),
        ]) {
          cleanup()
          const look = makeLookup()
          draw(look, REFUSED, false, found.provider, { ...found, ended })
          if (answer !== undefined) act(() => look.asked[0]?.done(answer))
          const where = `${label} ${ended} ${JSON.stringify(answer)}`
          expect(card()?.textContent, where).toContain(`${label} was ${ended}`)
          expect(button("Git Push"), where).toBeNull()
          expect(button(PUSH_NAME), where).toBeNull()
          expect(
            button(`Create another ${found.provider === "gitlab" ? "MR" : "PR"}`),
            where,
          ).not.toBeNull()
        }
  })

  it("draws the request the lookup says is open as open, with Git Push, whatever its findings say of how a run ended", () => {
    const look = makeLookup()
    draw(look, REFUSED, false, undefined, { ...OPENED, ended: "merged" })
    expect(card()?.textContent).toContain("PR #42 was merged")
    act(() => look.asked[0]?.done(stateReply("open")))
    expect(card()?.textContent).toContain("PR #42 opened successfully")
    expect(card()?.textContent).not.toContain("was merged")
    expect(button("Git Push")).not.toBeNull()
    expect(button("Create another PR")).toBeNull()
  })

  it("draws the state the lookup gives over the findings', merged or closed for open findings", () => {
    const look = makeLookup()
    draw(look, REFUSED, false, undefined, { ...OPENED, ended: "merged" })
    act(() => look.asked[0]?.done(stateReply("closed")))
    expect(card()?.textContent).toContain("PR #42 was closed")
    expect(button("Git Push")).toBeNull()
  })

  it("keeps what it said of the request through a Git Push that changed nothing, and says nothing changed", () => {
    const view = draw(makeLookup(), DONE, false, undefined, OPENED)
    const unchanged = { ...OPENED, alreadyOpen: true, changed: false }
    view.finds(OPENED, RUNNING)
    view.finds(unchanged, DONE)
    expect(card()?.textContent).toContain("PR #42 opened successfully")
    expect(card()?.textContent).toContain(
      "Nothing changed: there were no new changes to commit and no commits to push, so the pull request is as it was.",
    )
    expect(card()?.textContent).not.toContain("pushed to it")
    view.finds({ ...OPENED, alreadyOpen: true }, DONE)
    expect(card()?.textContent).toContain("PR #42 updated")
    view.finds(unchanged, DONE)
    expect(card()?.textContent).toContain("PR #42 updated")
    expect(card()?.textContent).toContain("Nothing changed")
    cleanup()
    draw(makeLookup(), DONE, false, undefined, unchanged)
    expect(card()?.textContent).toContain("PR #42 is open")
    expect(card()?.textContent).toContain("Nothing changed")
  })

  it("or create another empties Branch Name, then resets the block, so its next run opens a request from a new branch", () => {
    const view = draw(makeLookup(), DONE, false, undefined, OPENED)
    fireEvent.click(screen.getByRole("button", { name: "or create another PR" }))
    expect(view.acted).toEqual([
      [{ _tag: "SetValues", values: { branchName: "" } }, { _tag: "ResetBlock" }],
    ])
  })

  const offered = (name: string | RegExp) => {
    const found = screen.getByRole("button", { name })
    return {
      unavailable: found.getAttribute("aria-disabled") === "true",
      disabled: found.hasAttribute("disabled"),
    }
  }
  const UNAVAILABLE = { unavailable: true, disabled: false }

  const line = () => screen.queryByTestId("line")
  const inRow = () => [...document.querySelectorAll("[data-row]")].map((found) => found.textContent)
  const wait = (millis: number) =>
    act(() => {
      jest.advanceTimersByTime(millis)
    })
  const pressPush = (view: ReturnType<typeof draw>, look: ReturnType<typeof makeLookup>) => {
    clickPush(look, undefined)
    view.locks(true)
  }

  it("keeps the card through the run Git Push started, saying Pushing… with no or create another and no disclosure, and gives the form back once the block is reset", () => {
    const look = makeLookup()
    const view = draw(look, DONE, false, undefined, OPENED)
    view.finds(OPENED, RUNNING)
    expect(card()?.textContent).toContain("PR #42 opened successfully")
    expect(line()?.textContent).toBe("Pushing…")
    expect(inRow()).toEqual(["Git Push"])
    expect(button(PUSH_NAME)).toBeNull()
    expect(withoutState(look)).toEqual([])
    view.finds(undefined, IDLE)
    expect(card()).toBeNull()
    expect(line()).toBeNull()
    expect(document.querySelector("[data-section-slot]")).not.toBeNull()
  })

  it("keeps Git Push off, sending nothing more, with no or create another, from its press until the run shows", () => {
    const look = makeLookup()
    const view = draw(look, DONE, false, undefined, OPENED)
    pressPush(view, look)
    const asked = look.asked.length
    const heldOff = () => {
      expect(offered("Git Push")).toEqual(UNAVAILABLE)
      expect(inRow()).toEqual(["Git Push"])
      fireEvent.click(screen.getByRole("button", { name: "Git Push" }))
      expect(look.asked).toHaveLength(asked)
    }
    heldOff()
    expect(view.acted).toEqual([])
    act(() => look.asked.at(-1)?.done(stateReply("open")))
    heldOff()
    expect(view.acted).toEqual(PUSHED)
  })

  it("gives Git Push and or create another back when the run Git Push asked for doesn't start", () => {
    const look = makeLookup()
    const view = draw(look, DONE, false, undefined, OPENED)
    pressPush(view, look)
    act(() => look.asked.at(-1)?.done(stateReply("open")))
    view.locks(false)
    expect(offered("Git Push").unavailable).toBe(false)
    expect(inRow()).toEqual(["Git Push", "or create another PR"])
  })

  it("says it is checking the request only once the check has taken 500 ms, and goes from that to Pushing…, in a merge request's words on GitLab", () => {
    for (const [found, words] of [
      [OPENED, "Checking the pull request…"],
      [GITLAB_OPENED, "Checking the merge request…"],
    ] as const) {
      cleanup()
      const look = makeLookup()
      const view = draw(look, DONE, false, undefined, found)
      pressPush(view, look)
      wait(499)
      expect(line()).toBeNull()
      wait(1)
      expect(line()?.textContent).toBe(words)
      expect(line()?.getAttribute("data-busy")).toBe("true")
      act(() => look.asked.at(-1)?.done(stateReply("open")))
      expect(line()?.textContent).toBe(words)
      view.again(RUNNING)
      view.locks(false)
      expect(line()?.textContent).toBe("Pushing…")
      expect(line()?.hasAttribute("data-busy")).toBe(false)
    }
  })

  it("says nothing of a check that answered before 500 ms, however long the run takes to show", () => {
    const look = makeLookup()
    const view = draw(look, DONE, false, undefined, OPENED)
    pressPush(view, look)
    wait(450)
    act(() => look.asked.at(-1)?.done(stateReply("open")))
    wait(5000)
    expect(line()).toBeNull()
  })

  it("puts What will Git Push commit? below the line, outside the card, and not while it pushes", () => {
    const view = draw(makeLookup(), DONE, false, undefined, OPENED)
    const below = () => document.querySelector("[data-below]")
    expect(below()?.textContent).toBe(PUSH_NAME)
    expect(card()?.parentElement?.textContent).not.toContain(PUSH_NAME)
    view.finds(OPENED, RUNNING)
    expect(below()?.textContent).toBe("")
    expect(button(PUSH_NAME)).toBeNull()
  })

  it("keeps the card's own buttons after a failed run, off while Git Push checks, and hands the row and the space below the line nothing", () => {
    const look = makeLookup()
    const view = draw(look, REFUSED, false, undefined, OPENED)
    const handed = () => {
      expect(inRow()).toEqual([])
      expect(document.querySelector("[data-below]")).toBeNull()
    }
    handed()
    expect(button("Git Push")).not.toBeNull()
    expect(button("or create another PR")).not.toBeNull()
    expect(button(PUSH_NAME)).not.toBeNull()
    pressPush(view, look)
    const asked = look.asked.length
    for (const name of ["Git Push", "or create another PR"]) {
      expect(offered(name)).toEqual(UNAVAILABLE)
      fireEvent.click(screen.getByRole("button", { name }))
    }
    expect(look.asked).toHaveLength(asked)
    expect(view.acted).toEqual([])
    handed()
    wait(500)
    expect(line()?.textContent).toBe("Checking the pull request…")
  })

  it("hands no Create another to the row while the block runs", () => {
    const merged: PullRequestFindings = { ...OPENED, ended: "merged" }
    const view = draw(makeLookup(), DONE, false, undefined, merged)
    expect(inRow()).toEqual(["Create another PR"])
    view.finds(merged, RUNNING)
    expect(inRow()).toEqual([])
    expect(button("Create another PR")).toBeNull()
  })

  it("draws no card for a run that ended with a warning, before its status is known, or in instruction mode", () => {
    for (const [shown, instructed] of [
      [status({ _tag: "Done", outcome: "warning" }), false],
      [undefined, false],
      [DONE, true],
    ] as const) {
      cleanup()
      draw(makeLookup(), shown, instructed, undefined, OPENED)
      expect(button("Git Push")).toBeNull()
    }
  })

  it("asks once its disclosure is opened for the changes against the request's branch, and says what Git Push will commit and push to it", () => {
    const { asked, said } = summarized(
      changes({
        files: 3,
        counted: 3,
        additions: 12,
        deletions: 4,
        listed: [
          { path: "a.tf", change: "created" },
          { path: "b.tf", change: "modified" },
          { path: "c.tf", change: "deleted" },
        ],
      }),
    )
    expect(asked).toEqual([{ _tag: "Changes", base: "runbook/1764400000" }])
    expect(said).toStartWith(
      "Git Push will commit and push 3 files (+12, \u22124) to the runbook/1764400000 branch. Review your changes in the Changed files tab of the workspace panel.",
    )
  })

  it("says there are no new changes, and what Git Push does with more, when there are none, and names the folders it leaves out", () => {
    expect(summarized(changes()).said).toBe(
      "No new file changes detected. If you make more changes to the cloned repository, use Git Push to add them to the open pull request on the runbook/1764400000 branch.",
    )
    cleanup()
    expect(
      summarized(
        changes({
          files: 1,
          counted: 1,
          nested: ["vendor"],
          nestedCount: 1,
          listed: [{ path: "a.tf", change: "modified" }],
        }),
      ).said,
    ).toBe(
      "Git Push will commit and push 1 file to the runbook/1764400000 branch. Review your changes in the Changed files tab of the workspace panel. It leaves out 1 folder that is a git repository of its own: vendor.modified a.tf",
    )
  })

  it("lists the files Git Push will commit, each with how it changed, the first 50 and how many more, the names drawn as one line", () => {
    const listed = [
      { path: ".env", change: "created" },
      { path: "main.tf", change: "modified" },
      { path: "old.tf", change: "deleted" },
      { path: `link${RLO}`, change: "created" },
    ] as const
    const { said } = summarized(changes({ files: 4, counted: 4, additions: 3, listed }))
    expect(said).toStartWith(
      "Git Push will commit and push 4 files (+3) to the runbook/1764400000 branch. Review your changes in the Changed files tab of the workspace panel.",
    )
    expect(said).not.toContain("more")
    const items = screen.getByRole("list", { name: "Files Git Push will commit" })
    expect([...items.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
      "added .env",
      "modified main.tf",
      "deleted old.tf",
      "added link\u2039U+202E\u203a",
    ])
    cleanup()
    const fifty = Array.from({ length: 50 }, (_, at) => ({
      path: `f${String(at).padStart(2, "0")}.tf`,
      change: "created" as const,
    }))
    summarized(changes({ files: 120, counted: 120, additions: 120, listed: fifty }))
    const many = screen.getByRole("list", { name: "Files Git Push will commit" })
    const lines = [...many.querySelectorAll("li")].map((item) => item.textContent)
    expect(lines).toHaveLength(51)
    expect(lines.at(-1)).toBe("and 70 more")
  })

  it("draws no list when nothing changed", () => {
    summarized(changes())
    expect(screen.queryByRole("list")).toBeNull()
  })

  it("links only an http or https URL, whatever the scheme's case, opening it apart from the window", () => {
    for (const [url, links] of [
      ["https://github.com/acme/infra/pull/42", true],
      ["HTTPS://GITHUB.COM/acme/infra/pull/42", true],
      ["http://ghe.acme.com/acme/infra/pull/42", true],
      ["javascript:alert(document.cookie)", false],
      ["JAVASCRIPT:alert(1)", false],
      ["data:text/html,<script>alert(1)</script>", false],
      ["file:///etc/passwd", false],
      ["https://github.com/acme/infra/pull/42 https://evil.example", false],
    ] as const) {
      cleanup()
      draw(makeLookup(), DONE, false, undefined, { ...OPENED, url })
      const link = screen.queryByRole("link")
      expect([url, link?.getAttribute("href") ?? null]).toEqual([url, links ? url : null])
      if (link !== null) {
        expect(link.getAttribute("target")).toBe("_blank")
        expect(link.getAttribute("rel")).toBe("noopener noreferrer")
      } else expect(card()?.textContent).toContain(url)
    }
  })

  it("draws a URL that is not a plain http link, and the branch, as one line, the characters a reader doesn't see marked, and links nothing", () => {
    draw(makeLookup(), DONE, false, undefined, {
      ...OPENED,
      url: `https://github.com/acme/infra/pull/42${RLO}`,
      branch: `runbook/${ZWSP}1`,
    })
    expect(screen.queryByRole("link")).toBeNull()
    expect(card()?.textContent).toContain("https://github.com/acme/infra/pull/42\u2039U+202E\u203a")
    expect(card()?.textContent).toContain("Branch: runbook/\u2039U+200B\u203a1")
  })
})
