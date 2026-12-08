import { afterAll, afterEach, describe, expect, it, jest } from "bun:test"
import { Schema } from "effect"
import type { ReactNode } from "react"
import { BlockStatus } from "@runbooks/blocks-core/status"
import { FieldView } from "@runbooks/core/protocol"
import type { LookedUp } from "@runbooks/ui/lookup"
import { installDom } from "@runbooks/ui/test-dom"
import { type BrowseReply, BrowseRequest } from "./browse.ts"

// GitClone's repository browsers, and the note under its Git URL, as a person
// uses them in a jsdom page (test-dom.ts): the view asks its block's lookup
// for what the account can see, over a fake that answers as a test says,
// and sets the Git URL and Ref through SetValues. The engine's side of the
// lookup is lookup.test.ts's; the form they are drawn in, the frame's.
const uninstall = installDom()
afterAll(uninstall)
const {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within: inside,
} = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { GitCloneView } = await import("./View.tsx")
afterEach(cleanup)
afterEach(() => jest.useRealTimers())

/** What the view sets in the form (`ViewProps.act`). */
interface ViewRequest {
  readonly _tag: "SetValues"
  readonly values: Readonly<Record<string, string>>
}

const status = Schema.decodeUnknownSync(BlockStatus)
const IDLE = status({ _tag: "Idle" })

/** The form's field `name`, as the engine sends it, holding `value` and the runbook's `fallback`. */
const field = (name: string, value: string, fallback?: string) =>
  Schema.decodeUnknownSync(FieldView)({
    name,
    type: "string",
    description: { type: "root", children: [] },
    required: false,
    sensitive: false,
    validations: [],
    reviewed: false,
    linkedDefault: false,
    unresolved: [],
    value: { _tag: "Shown", value },
    ...(fallback === undefined ? {} : { default: fallback }),
  })

const SOURCE_GITHUB = { _tag: "Forge", forge: "github", host: "github.com" } as const
const SOURCE_GITLAB = { _tag: "Forge", forge: "gitlab", host: "gitlab.acme.dev" } as const

const owner = (
  path: string,
  id: number,
  kind = "organization" as "organization" | "group" | "user",
) => ({ id, kind, path }) as const
const repository = (
  path: string,
  id: number,
  more: { private?: boolean; defaultBranch?: string; url?: string } = {},
) => ({
  id,
  path,
  url: more.url ?? `https://github.com/${path}`,
  private: more.private ?? false,
  ...(more.defaultBranch === undefined ? {} : { defaultBranch: more.defaultBranch }),
})

/** What a fake account holds: each owner's repositories, and each repository's refs. */
interface Account {
  readonly source: BrowseReply
  readonly owners: ReadonlyArray<ReturnType<typeof owner>>
  readonly repositories: Readonly<Record<string, ReadonlyArray<ReturnType<typeof repository>>>>
  readonly refs: Readonly<Record<string, ReadonlyArray<{ name: string; type: "branch" | "tag" }>>>
  readonly truncated?: { readonly repositories?: true; readonly owners?: true }
}

const GITHUB: Account = {
  source: SOURCE_GITHUB,
  owners: [owner("acme", 1), owner("zeta", 2)],
  repositories: {
    acme: [
      repository("acme/infra", 10, { defaultBranch: "main" }),
      repository("acme/secrets", 11, { private: true, defaultBranch: "trunk" }),
      repository("acme/empty", 12),
    ],
    zeta: [repository("zeta/site", 20, { defaultBranch: "main" })],
  },
  refs: {
    "acme/infra": [
      { name: "main", type: "branch" },
      { name: "release", type: "branch" },
      { name: "v1.0.0", type: "tag" },
    ],
    "acme/secrets": [{ name: "trunk", type: "branch" }],
    "acme/empty": [],
    "zeta/site": [{ name: "main", type: "branch" }],
  },
}

const GITLAB: Account = {
  source: SOURCE_GITLAB,
  owners: [owner("ada", 1, "user"), owner("acme", 2, "group"), owner("acme/platform", 3, "group")],
  repositories: {
    acme: [
      repository("acme/app", 30, {
        defaultBranch: "main",
        url: "https://gitlab.acme.dev/acme/app.git",
      }),
      repository("acme/platform/vpc", 31, {
        private: true,
        defaultBranch: "main",
        url: "https://gitlab.acme.dev/acme/platform/vpc.git",
      }),
    ],
    "acme/platform": [
      repository("acme/platform/vpc", 31, {
        private: true,
        defaultBranch: "main",
        url: "https://gitlab.acme.dev/acme/platform/vpc.git",
      }),
    ],
    ada: [],
  },
  refs: {
    "acme/app": [{ name: "main", type: "branch" }],
    "acme/platform/vpc": [
      { name: "main", type: "branch" },
      { name: "v2", type: "tag" },
    ],
  },
}

/** The reply of `account` to `request`, as the block's lookup gives it. */
const answerOf = (account: Account, request: BrowseRequest): LookedUp => {
  switch (request._tag) {
    case "Source":
      return { _tag: "Replied", reply: account.source }
    case "Owners":
      return {
        _tag: "Replied",
        reply: {
          _tag: "Owners",
          owners: account.owners.filter(
            ({ path }) => request.search === undefined || path.includes(request.search),
          ),
          truncated: account.truncated?.owners === true,
        },
      }
    case "Repositories":
      return {
        _tag: "Replied",
        reply: {
          _tag: "Repositories",
          repositories: (account.repositories[request.owner.path] ?? []).filter(
            ({ path }) => request.search === undefined || path.includes(request.search),
          ),
          truncated: account.truncated?.repositories === true && request.search === undefined,
        },
      }
    case "Refs":
      return {
        _tag: "Replied",
        reply: { _tag: "Refs", refs: account.refs[request.path] ?? [], truncated: false },
      }
  }
}

/** What answers each request the view asks of its block's lookup: an account, or a test's own answers. */
type Answers = Account | ((request: BrowseRequest) => LookedUp)

/** What a held request is answered with, from the request it was. */
type Reply = (request: BrowseRequest) => LookedUp

/**
 * A fake of the block's lookup: answers each request from `answers`, a turn
 * later, and keeps each one asked and each one the view stopped waiting
 * for. A request `holds` names is not answered until the test says
 * (`reply`), which may be after the view moved on.
 */
const lookingUp = (answers: Answers, holds: (request: BrowseRequest) => boolean) => {
  const asked: BrowseRequest[] = []
  const stopped: BrowseRequest[] = []
  const held: Array<{ readonly request: BrowseRequest; readonly done: (_: LookedUp) => void }> = []
  const lookup = (json: unknown, done: (outcome: LookedUp) => void) => {
    const request = Schema.decodeUnknownSync(BrowseRequest)(json)
    asked.push(request)
    if (holds(request)) held.push({ request, done })
    else {
      queueMicrotask(() => {
        if (!stopped.includes(request))
          done(typeof answers === "function" ? answers(request) : answerOf(answers, request))
      })
    }
    return () => {
      stopped.push(request)
    }
  }
  const reply = (matches: (request: BrowseRequest) => boolean, answer: Reply) =>
    act(async () => {
      for (const { request, done } of held) if (matches(request)) done(answer(request))
    })
  return { lookup, asked, stopped, reply }
}

interface DrawOptions {
  readonly urlValue?: string
  readonly refValue?: string
  readonly prefilled?: string
  readonly shown?: BlockStatus
  readonly instructionMode?: boolean
  /** The requests the lookup holds until the test answers them. */
  readonly holds?: (request: BrowseRequest) => boolean
}

interface Drawn {
  readonly sent: ViewRequest[]
  readonly asked: BrowseRequest[]
  /** The requests the view stopped waiting for, in the order it stopped. */
  readonly stopped: BrowseRequest[]
  /** Answers each held request `matches` finds, as a forge's answer that comes now, though the view stopped waiting for it. */
  readonly reply: (matches: (request: BrowseRequest) => boolean, answer: Reply) => Promise<void>
  /** Draws the view again as `options` say, as the frame does when the block's status changes. */
  readonly redraw: (options: DrawOptions) => void
}

/** The view over `answers`, its form holding `urlValue` and `refValue`, its block as `shown` and the runbook's URL `prefilled`. */
function draw(answers: Answers, options: DrawOptions = {}): Drawn {
  const sent: ViewRequest[] = []
  const { lookup, asked, stopped, reply } = lookingUp(answers, options.holds ?? (() => false))
  const view = ({
    urlValue = "",
    refValue = "",
    prefilled,
    shown = IDLE,
    instructionMode = false,
  }: DrawOptions) => (
    <GitCloneView
      status={shown}
      oneLine={(text) => text}
      instructionMode={instructionMode}
      act={(request) => sent.push(request)}
      lookup={lookup}
      fields={[field("gitUrl", urlValue, prefilled), field("ref", refValue)]}
      slot={(name, content: { node?: ReactNode; placeholder?: string }) => (
        <div data-testid={`slot-${name}`} data-placeholder={content.placeholder}>
          {content.node}
        </div>
      )}
    >
      <p>Clone it.</p>
    </GitCloneView>
  )
  const { rerender } = render(view(options))
  return { sent, asked, stopped, reply, redraw: (next) => rerender(view(next)) }
}

const sentValues = (sent: ReadonlyArray<ViewRequest>) => sent.map((request) => request.values)

const browserButton = (name: RegExp | string) => screen.findByRole("button", { name })

/** Opens the combobox that says `name` and picks the option `option` in its list. */
async function pickIn(user: ReturnType<typeof userEvent.setup>, name: RegExp, option: RegExp) {
  await user.click(await screen.findByRole("combobox", { name }))
  await user.click(await screen.findByRole("option", { name: option }))
}

describe("the GitHub browser", () => {
  it("draws nothing until the account is signed in, and nothing for a block with no forge to browse", async () => {
    // Waiting for the git credential the block names: its lookup would be refused.
    const { asked: askedBlocked } = draw(GITHUB, {
      shown: status({
        _tag: "Blocked",
        by: [{ _tag: "WaitingFor", block: "git", capability: "git-credential" }],
      }),
    })
    await Promise.resolve()
    expect(screen.queryByRole("button", { name: /Browse GitHub repositories/ })).toBeNull()
    expect(askedBlocked).toEqual([])
    cleanup()
    const { asked } = draw({ ...GITHUB, source: { _tag: "NoForge" } })
    await waitFor(() => expect(asked).toEqual([{ _tag: "Source" }]))
    expect(screen.queryByRole("button", { name: /Browse/ })).toBeNull()
  })

  it("asks which forge it is for once the block can run, and draws today's collapsed button under the Git URL, with the host's URL in its box", async () => {
    const { asked } = draw(GITHUB)
    expect(await browserButton("Browse GitHub repositories")).toBeTruthy()
    expect(asked).toEqual([{ _tag: "Source" }])
    const slot = screen.getByTestId("slot-gitUrl")
    expect(slot.getAttribute("data-placeholder")).toBe("https://github.com/org/repo.git")
    expect(inside(slot).getByRole("button", { name: "Browse GitHub repositories" })).toBeTruthy()
    // Nothing is listed until it opens.
    expect(asked).toHaveLength(1)
  })

  it("lists the organizations when it opens, then the repositories of the one picked", async () => {
    const user = userEvent.setup()
    const { asked } = draw(GITHUB)
    await user.click(await browserButton("Browse GitHub repositories"))
    await user.click(await screen.findByRole("combobox", { name: /Select organization/ }))
    expect(await screen.findAllByRole("option")).toHaveLength(2)
    await user.click(screen.getByRole("option", { name: "acme" }))
    await user.click(await screen.findByRole("combobox", { name: /Select repository/ }))
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([
      "infra",
      "secrets",
      "empty",
    ])
    expect(asked.map(({ _tag }) => _tag)).toEqual(["Source", "Owners", "Repositories"])
    // The window's `.block` is a block's own frame, a card: nothing of the browser may take its class.
    expect(screen.getByTestId("slot-gitUrl").querySelector(".block")).toBeNull()
  })

  it("fills the Git URL with the repository picked, clears the Ref, and fills the Ref with the repository's default branch once its refs are listed", async () => {
    const user = userEvent.setup()
    const { sent } = draw(GITHUB, { refValue: "old-branch" })
    await user.click(await browserButton("Browse GitHub repositories"))
    await pickIn(user, /Select organization/, /^acme$/)
    await pickIn(user, /Select repository/, /infra/)
    await waitFor(() =>
      expect(sentValues(sent)).toEqual([
        { gitUrl: "https://github.com/acme/infra" },
        { ref: "" },
        { ref: "main" },
      ]),
    )
    // The ref is listed: branches, then tags, the default branch badged.
    await user.click(await screen.findByRole("combobox", { name: /main/ }))
    const [heading, ...rest] = await screen.findAllByRole("option")
    expect(heading?.textContent).toContain("main")
    expect(heading?.textContent).toContain("default")
    expect(rest.map((option) => option.textContent)).toEqual(["release", "v1.0.0"])
  })

  it("leaves the Ref empty for a repository with no commits, which has no default branch to take", async () => {
    const user = userEvent.setup()
    const { sent } = draw(GITHUB)
    await user.click(await browserButton("Browse GitHub repositories"))
    await pickIn(user, /Select organization/, /^acme$/)
    await pickIn(user, /Select repository/, /empty/)
    await waitFor(() => expect(sentValues(sent)).toContainEqual({ ref: "" }))
    expect(sentValues(sent)).not.toContainEqual({ ref: "main" })
  })

  it("keeps the Ref when the repository picked is the one it already has, and takes another repository's default branch for another", async () => {
    const user = userEvent.setup()
    const { sent } = draw(GITHUB)
    await user.click(await browserButton("Browse GitHub repositories"))
    await pickIn(user, /Select organization/, /^acme$/)
    await pickIn(user, /Select repository/, /infra/)
    await waitFor(() => expect(sentValues(sent)).toContainEqual({ ref: "main" }))
    await user.click(await screen.findByRole("combobox", { name: /main/ }))
    await user.click(await screen.findByRole("option", { name: "release" }))
    await pickIn(user, /infra/, /infra/)
    // The URL is set again, and the Ref left as the person set it.
    expect(sentValues(sent).at(-1)).toEqual({ gitUrl: "https://github.com/acme/infra" })
    expect(
      sentValues(sent)
        .filter((values) => "ref" in values)
        .at(-1),
    ).toEqual({ ref: "release" })
    await pickIn(user, /infra/, /secrets/)
    await waitFor(() => expect(sentValues(sent).at(-1)).toEqual({ ref: "trunk" }))
  })

  it("starts on the organization and repository of the runbook's URL, and leaves its Git URL and Ref as they are", async () => {
    const user = userEvent.setup()
    const { sent } = draw(GITHUB, {
      urlValue: "https://github.com/acme/infra",
      prefilled: "https://github.com/acme/infra",
      refValue: "release",
    })
    await user.click(await browserButton("Browse GitHub repositories"))
    expect(await screen.findByRole("combobox", { name: /acme$/ })).toBeTruthy()
    expect(await screen.findByRole("combobox", { name: /infra$/ })).toBeTruthy()
    expect(await screen.findByRole("combobox", { name: /Select ref/ })).toBeTruthy()
    expect(sent).toEqual([])
  })

  it("marks a private repository with a lock, in the list and once picked", async () => {
    const user = userEvent.setup()
    draw(GITHUB)
    await user.click(await browserButton("Browse GitHub repositories"))
    await pickIn(user, /Select organization/, /^acme$/)
    await user.click(await screen.findByRole("combobox", { name: /Select repository/ }))
    const options = await screen.findAllByRole("option")
    expect(options[0]?.querySelector("svg.lucide-lock")).toBeNull()
    expect(options[1]?.querySelector("svg.lucide-lock")).not.toBeNull()
  })

  it("says why a list is empty when the lookup fails, under the list's own box, and not as an empty list", async () => {
    const user = userEvent.setup()
    draw((request) =>
      request._tag === "Source"
        ? { _tag: "Replied", reply: SOURCE_GITHUB }
        : { _tag: "Failed", said: "GitHub at github.com answered 403: Forbidden." },
    )
    await user.click(await browserButton("Browse GitHub repositories"))
    expect(await screen.findByText("GitHub at github.com answered 403: Forbidden.")).toBeTruthy()
  })

  it("says in GitClone's own words when the lookup answers with something that is no list of GitClone's", async () => {
    const user = userEvent.setup()
    draw((request) =>
      request._tag === "Source"
        ? { _tag: "Replied", reply: SOURCE_GITHUB }
        : { _tag: "Replied", reply: { _tag: "Labels", names: ["bug"], truncated: false } },
    )
    await user.click(await browserButton("Browse GitHub repositories"))
    expect(await screen.findByText("The window can't read what GitClone listed.")).toBeTruthy()
  })

  it("disables the browser while the block clones", async () => {
    draw(GITHUB, { shown: status({ _tag: "Running" }) })
    const button = await browserButton("Browse GitHub repositories")
    expect((button as HTMLButtonElement).disabled).toBe(true)
  })

  it("draws no browser in instruction mode, which asks for no trust and so lists nothing", () => {
    const { asked } = draw(GITHUB, { instructionMode: true })
    expect(screen.queryByRole("button", { name: /Browse/ })).toBeNull()
    expect(asked).toEqual([])
  })
})

describe("the GitHub browser, for a list too long to list", () => {
  it("says it lists the first of them and searches the forge for what is typed, after the typing settles", async () => {
    const user = userEvent.setup()
    const { asked } = draw({ ...GITHUB, truncated: { repositories: true } })
    await user.click(await browserButton("Browse GitHub repositories"))
    await pickIn(user, /Select organization/, /^acme$/)
    await user.click(await screen.findByRole("combobox", { name: /Select repository/ }))
    expect(
      await screen.findByText(/Showing the first .* repositories\. Type to search all of them\./),
    ).toBeTruthy()
    await user.type(screen.getByPlaceholderText("Search repositories..."), "sec")
    await waitFor(
      () =>
        expect(asked.at(-1)).toEqual({
          _tag: "Repositories",
          owner: { id: 1, kind: "organization", path: "acme" },
          search: "sec",
        }),
      { timeout: 2000 },
    )
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([
      "secrets",
    ])
  })
})

const ofRepositories = (path: string) => (request: BrowseRequest) =>
  request._tag === "Repositories" && request.owner.path === path
const ofRefs = (path: string) => (request: BrowseRequest) =>
  request._tag === "Refs" && request.path === path
const fromAccount =
  (account: Account): Reply =>
  (request) =>
    answerOf(account, request)

describe("the browsers, while a list is on the way", () => {
  // The frame stops the ask of a list the view moved on from, and is told nothing after. An
  // answer that lands between the view drawing the new list and that stop is still not its.
  it("shows the repositories of the organization picked last, not those an answer for the one before brings", async () => {
    const user = userEvent.setup()
    const { reply } = draw(GITHUB, {
      urlValue: "https://github.com/acme/infra",
      prefilled: "https://github.com/acme/infra",
      holds: (request) => request._tag === "Repositories",
    })
    await user.click(await browserButton("Browse GitHub repositories"))
    await pickIn(user, /^Organization/, /^zeta$/)
    await reply(ofRepositories("acme"), fromAccount(GITHUB))
    const box = () => screen.getByRole("combobox", { name: /^Repository/ })
    expect(box().textContent).toBe("Loading repositories...")
    await reply(ofRepositories("zeta"), fromAccount(GITHUB))
    await user.click(box())
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([
      "site",
    ])
  })

  it("shows the refs of the repository picked last, and takes its default branch, not what an answer for the one before brings", async () => {
    const user = userEvent.setup()
    const { reply, sent } = draw(GITHUB, { holds: (request) => request._tag === "Refs" })
    await user.click(await browserButton("Browse GitHub repositories"))
    await pickIn(user, /Select organization/, /^acme$/)
    await pickIn(user, /Select repository/, /infra/)
    await pickIn(user, /^Repository/, /secrets/)
    await reply(ofRefs("acme/infra"), fromAccount(GITHUB))
    expect(screen.getByRole("combobox", { name: /^Ref/ }).textContent).toBe("Loading refs...")
    expect(sentValues(sent)).not.toContainEqual({ ref: "main" })
    await reply(ofRefs("acme/secrets"), fromAccount(GITHUB))
    await waitFor(() => expect(sentValues(sent)).toContainEqual({ ref: "trunk" }))
    await user.click(screen.getByRole("combobox", { name: /^Ref/ }))
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([
      "trunkdefault",
    ])
  })

  it("leaves the Ref alone when the refs of a repository come after another organization was picked", async () => {
    const user = userEvent.setup()
    const { reply, sent } = draw(GITHUB, { holds: (request) => request._tag === "Refs" })
    await user.click(await browserButton("Browse GitHub repositories"))
    await pickIn(user, /Select organization/, /^acme$/)
    await pickIn(user, /Select repository/, /infra/)
    await pickIn(user, /^Organization/, /^zeta$/)
    await reply(ofRefs("acme/infra"), fromAccount(GITHUB))
    expect(sentValues(sent)).not.toContainEqual({ ref: "main" })
    expect(screen.queryByRole("combobox", { name: /^Ref/ })).toBeNull()
    expect(screen.getByRole("combobox", { name: /^Repository/ }).textContent).toContain(
      "Select repository",
    )
  })

  it("stops asking for a list the person moved on from, and for each list when the browser closes", async () => {
    const user = userEvent.setup()
    const { asked, stopped } = draw(GITHUB, {
      holds: (request) => request._tag === "Repositories",
    })
    await user.click(await browserButton("Browse GitHub repositories"))
    await pickIn(user, /Select organization/, /^acme$/)
    await pickIn(user, /^Organization/, /^zeta$/)
    const requested = (path: string) =>
      asked.filter((request) => ofRepositories(path)(request))[0] as BrowseRequest
    expect(stopped).toContainEqual(requested("acme"))
    expect(stopped).not.toContainEqual(requested("zeta"))
    await user.click(screen.getByRole("button", { name: "Browse GitHub repositories" }))
    expect(stopped).toContainEqual(requested("zeta"))
  })

  it("asks nothing of the forge for the repository the runbook names until the browser opens", async () => {
    const user = userEvent.setup()
    const { asked } = draw(GITHUB, {
      urlValue: "https://github.com/acme/infra",
      prefilled: "https://github.com/acme/infra",
    })
    await user.click(await browserButton("Browse GitHub repositories"))
    expect(asked.slice(0, 1)).toEqual([{ _tag: "Source" }])
    expect(asked.length).toBeGreaterThan(1)
    cleanup()
    const closed = draw(GITHUB, {
      urlValue: "https://github.com/acme/infra",
      prefilled: "https://github.com/acme/infra",
    })
    await browserButton("Browse GitHub repositories")
    await act(async () => {})
    expect(closed.asked).toEqual([{ _tag: "Source" }])
  })

  it("starts again, closed and on nothing, when the sign-in's forge changes under it", async () => {
    const user = userEvent.setup()
    let sources = 0
    const { redraw, reply } = draw(GITHUB, {
      holds: (request) => request._tag === "Source" && ++sources > 1,
    })
    await user.click(await browserButton("Browse GitHub repositories"))
    // The block waits for its sign-in, and then can run: the forge is asked again.
    redraw({
      shown: status({
        _tag: "Blocked",
        by: [{ _tag: "WaitingFor", block: "git", capability: "git-credential" }],
      }),
    })
    redraw({})
    await user.click(await browserButton("Browse GitHub repositories"))
    expect(await screen.findByRole("combobox", { name: /Select organization/ })).toBeTruthy()
    await reply(
      (request) => request._tag === "Source",
      () => ({ _tag: "Replied", reply: SOURCE_GITLAB }),
    )
    expect(await browserButton("Browse GitLab projects")).toBeTruthy()
    expect(screen.queryByRole("combobox", { name: /Select group/ })).toBeNull()
    expect(screen.queryByRole("combobox", { name: /Select organization/ })).toBeNull()
  })
})

describe("the browsers' search, over a list the lookup cut and one it did not", () => {
  /** Opens the repositories of `acme`, with the clock the test's. */
  async function openRepositories(account: Account) {
    const user = userEvent.setup()
    const drawn = draw(account)
    await user.click(await browserButton("Browse GitHub repositories"))
    await pickIn(user, /Select organization/, /^acme$/)
    await user.click(await screen.findByRole("combobox", { name: /Select repository/ }))
    await screen.findAllByRole("option")
    jest.useFakeTimers()
    return drawn
  }
  const type = (text: string) =>
    act(
      async () =>
        void fireEvent.change(screen.getByPlaceholderText("Search repositories..."), {
          target: { value: text },
        }),
    )
  const wait = (ms: number) => act(async () => void jest.advanceTimersByTime(ms))
  const searches = (asked: ReadonlyArray<BrowseRequest>) =>
    asked.filter((request) => "search" in request)

  it("asks the forge to search 300 milliseconds after the last keystroke, and not before", async () => {
    const { asked } = await openRepositories({ ...GITHUB, truncated: { repositories: true } })
    await type("s")
    await wait(200)
    await type("se")
    await wait(299)
    expect(searches(asked)).toEqual([])
    await wait(1)
    expect(searches(asked)).toEqual([
      { _tag: "Repositories", owner: { id: 1, kind: "organization", path: "acme" }, search: "se" },
    ])
  })

  it("narrows a list the lookup did not cut itself, and never asks the forge", async () => {
    const { asked } = await openRepositories(GITHUB)
    await type("sec")
    await wait(5_000)
    expect(searches(asked)).toEqual([])
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([
      "secrets",
    ])
  })
})

describe("the note under the Git URL, while the block runs", () => {
  it("offers the HTTPS URL's button disabled while it clones, and enabled otherwise", async () => {
    const ssh = { urlValue: "git@gitlab.acme.dev:acme/platform/vpc.git" }
    draw(GITLAB, { ...ssh, shown: status({ _tag: "Running" }) })
    expect(
      ((await screen.findByRole("button", { name: "Use HTTPS URL" })) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    cleanup()
    draw(GITLAB, ssh)
    expect(
      ((await screen.findByRole("button", { name: "Use HTTPS URL" })) as HTMLButtonElement)
        .disabled,
    ).toBe(false)
  })
})

describe("the browsers, for names a forge gives", () => {
  // Anyone with push access names a branch or a tag, and a forge's own
  // rules let a name hold characters no reader sees or that reorder what is
  // read around them. The list and the box that shows a name mark each,
  // as a form's `<select>` of a folder's names does; the form is filled with
  // the name as the forge gave it.
  const ORGANIZATION = "ac\u202Eme"
  const REPOSITORY = `${ORGANIZATION}/in\u200Bfra`
  const REVERSED_BRANCH = "rel\u202Ee-gnp"
  const SPLIT_TAG = "v1\u200B.0"
  const LINED_TAG = "v2\nrelease"
  const FORGE: Account = {
    source: SOURCE_GITHUB,
    owners: [owner(ORGANIZATION, 1)],
    repositories: { [ORGANIZATION]: [repository(REPOSITORY, 10, { defaultBranch: "main" })] },
    refs: {
      [REPOSITORY]: [
        { name: "main", type: "branch" },
        { name: REVERSED_BRANCH, type: "branch" },
        { name: SPLIT_TAG, type: "tag" },
        { name: LINED_TAG, type: "tag" },
      ],
    },
  }

  const optionsListed = async () =>
    (await screen.findAllByRole("option")).map((option) => option.textContent)

  it("marks the characters it can't show in an organization's and a repository's name, in the list and in the box that holds the pick", async () => {
    const user = userEvent.setup()
    draw(FORGE)
    await user.click(await browserButton("Browse GitHub repositories"))
    await user.click(await screen.findByRole("combobox", { name: /Select organization/ }))
    expect(await optionsListed()).toEqual(["ac[U+202E]me"])
    await user.click(screen.getByRole("option"))
    expect(screen.getByRole("combobox", { name: /^Organization/ }).textContent).toBe("ac[U+202E]me")
    await user.click(await screen.findByRole("combobox", { name: /Select repository/ }))
    expect(await optionsListed()).toEqual(["in[U+200B]fra"])
    await user.click(screen.getByRole("option"))
    expect(screen.getByRole("combobox", { name: /^Repository/ }).textContent).toBe("in[U+200B]fra")
  })

  it("marks the characters it can't show in a branch's and a tag's name, in the list and in the box that holds the pick, and fills the Ref with the name the forge gave", async () => {
    const user = userEvent.setup()
    const { sent } = draw(FORGE)
    await user.click(await browserButton("Browse GitHub repositories"))
    await pickIn(user, /Select organization/, /^ac/)
    await pickIn(user, /Select repository/, /in/)
    await waitFor(() => expect(sentValues(sent)).toContainEqual({ ref: "main" }))
    const ref = () => screen.getByRole("combobox", { name: /^Ref/ })
    await user.click(ref())
    expect((await optionsListed()).slice(1)).toEqual([
      "rel[U+202E]e-gnp",
      "v1[U+200B].0",
      "v2[U+000A]release",
    ])
    await user.click(screen.getByRole("option", { name: "rel[U+202E]e-gnp" }))
    expect(ref().textContent).toBe("rel[U+202E]e-gnp")
    await pickIn(user, /^Ref/, /^v1/)
    expect(ref().textContent).toBe("v1[U+200B].0")
    await pickIn(user, /^Ref/, /^v2/)
    expect(ref().textContent).toBe("v2[U+000A]release")
    expect(
      sentValues(sent)
        .filter((values) => "ref" in values)
        .slice(-3),
    ).toEqual([{ ref: REVERSED_BRANCH }, { ref: SPLIT_TAG }, { ref: LINED_TAG }])
  })
})

describe("the GitLab browser", () => {
  it("is GitLab's: its words, and its instance's URL in the Git URL's box", async () => {
    draw(GITLAB)
    expect(await browserButton("Browse GitLab projects")).toBeTruthy()
    expect(screen.getByTestId("slot-gitUrl").getAttribute("data-placeholder")).toBe(
      "https://gitlab.acme.dev/group/project.git",
    )
    expect(screen.queryByRole("button", { name: /GitHub/ })).toBeNull()
  })

  it("lists the personal namespace marked, and each group, then the projects by their path in the group, a private one locked, and fills the URL the instance gave", async () => {
    const user = userEvent.setup()
    const { sent } = draw(GITLAB)
    await user.click(await browserButton("Browse GitLab projects"))
    await user.click(await screen.findByRole("combobox", { name: /Select group/ }))
    const groups = await screen.findAllByRole("option")
    // The personal namespace carries its mark.
    expect(groups.map((option) => option.textContent)).toEqual([
      "adapersonal",
      "acme",
      "acme/platform",
    ])
    await user.click(screen.getByRole("option", { name: /^acme$/ }))
    await user.click(await screen.findByRole("combobox", { name: /Select project/ }))
    const projects = await screen.findAllByRole("option")
    expect(projects.map((option) => option.textContent)).toEqual(["app", "platform/vpc"])
    expect(projects[1]?.querySelector("svg.lucide-lock")).not.toBeNull()
    await user.click(projects[1] as HTMLElement)
    await waitFor(() =>
      expect(sentValues(sent)).toEqual([
        { gitUrl: "https://gitlab.acme.dev/acme/platform/vpc.git" },
        { ref: "" },
        { ref: "main" },
      ]),
    )
  })

  it("starts on the deepest group that holds the runbook's project, and the project", async () => {
    const user = userEvent.setup()
    draw(GITLAB, {
      urlValue: "https://gitlab.acme.dev/acme/platform/vpc.git",
      prefilled: "https://gitlab.acme.dev/acme/platform/vpc.git",
    })
    await user.click(await browserButton("Browse GitLab projects"))
    expect(await screen.findByRole("combobox", { name: /acme\/platform$/ })).toBeTruthy()
    expect(await screen.findByRole("combobox", { name: /vpc$/ })).toBeTruthy()
  })

  it("starts on nothing for a URL on another host, as its path means nothing on this instance", async () => {
    const user = userEvent.setup()
    draw(GITLAB, {
      urlValue: "https://github.com/acme/app",
      prefilled: "https://github.com/acme/app",
    })
    await user.click(await browserButton("Browse GitLab projects"))
    expect(await screen.findByRole("combobox", { name: /Select group/ })).toBeTruthy()
  })
})

describe("the note under the Git URL, for an SSH URL on the sign-in's host", () => {
  it("says the URL uses SSH keys, not the sign-in, and offers the HTTPS URL, which the button puts in the Git URL", async () => {
    const user = userEvent.setup()
    const { sent } = draw(GITLAB, { urlValue: "git@gitlab.acme.dev:acme/platform/vpc.git" })
    expect(
      await screen.findByText(/This URL uses your SSH keys, not your GitLab sign-in/),
    ).toBeTruthy()
    await user.click(screen.getByRole("button", { name: "Use HTTPS URL" }))
    expect(sentValues(sent)).toEqual([{ gitUrl: "https://gitlab.acme.dev/acme/platform/vpc.git" }])
  })

  it("names GitHub for a GitHub sign-in, and offers no button where no HTTPS URL maps across", async () => {
    draw(GITHUB, { urlValue: "git@github.com:/srv/git/infra.git" })
    expect(await screen.findByText(/not your GitHub sign-in/)).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Use HTTPS URL" })).toBeNull()
  })

  it("says nothing for an HTTPS URL, another host's SSH URL, or before the account is known", async () => {
    for (const url of ["https://gitlab.acme.dev/acme/app.git", "git@github.com:acme/app.git", ""]) {
      draw(GITLAB, { urlValue: url })
      await browserButton("Browse GitLab projects")
      expect(screen.queryByText(/SSH keys/)).toBeNull()
      cleanup()
    }
    draw(() => ({ _tag: "Failed", said: "No credential." }), {
      urlValue: "git@gitlab.acme.dev:acme/app.git",
    })
    await waitFor(() => expect(screen.queryByText(/SSH keys/)).toBeNull())
  })
})
