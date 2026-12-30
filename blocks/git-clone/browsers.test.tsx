import { afterAll, afterEach, describe, expect, it, jest } from "bun:test"
import { Schema } from "effect"
import { type ReactNode, useState } from "react"
import { BlockStatus } from "@runbooks/blocks-core/status"
import { FieldView } from "@runbooks/core/protocol"
import type { LookedUp } from "@runbooks/ui/lookup"
import { installDom } from "@runbooks/ui/test-dom"
import { type BrowseReply, BrowseRequest } from "./browse.ts"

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
const { GitCloneView } = await import("./View.tsx")
afterEach(cleanup)
afterEach(() => jest.useRealTimers())

interface ViewRequest {
  readonly _tag: "SetValues"
  readonly values: Readonly<Record<string, string>>
}

const status = Schema.decodeUnknownSync(BlockStatus)
const IDLE = status({ _tag: "Idle" })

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

type Answers = Account | ((request: BrowseRequest) => LookedUp)

type Reply = (request: BrowseRequest) => LookedUp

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
  readonly locked?: boolean
  readonly holds?: (request: BrowseRequest) => boolean
  readonly refusesUrl?: boolean
}

interface Drawn {
  readonly sent: ViewRequest[]
  readonly asked: BrowseRequest[]
  readonly stopped: BrowseRequest[]
  readonly reply: (matches: (request: BrowseRequest) => boolean, answer: Reply) => Promise<void>
  readonly redraw: (options: DrawOptions) => void
}

const slotted = (name: string, content: { node?: ReactNode; placeholder?: string }) => (
  <div data-testid={`slot-${name}`} data-placeholder={content.placeholder}>
    {content.node}
  </div>
)

function draw(answers: Answers, options: DrawOptions = {}): Drawn {
  const sent: ViewRequest[] = []
  const { lookup, asked, stopped, reply } = lookingUp(answers, options.holds ?? (() => false))
  function View({
    urlValue = "",
    refValue = "",
    prefilled,
    shown = IDLE,
    instructionMode = false,
    locked = false,
    refusesUrl = false,
  }: DrawOptions) {
    const [entered, setEntered] = useState<{ readonly over: string; readonly url: string }>()
    return (
      <GitCloneView
        status={shown}
        oneLine={(text) => text}
        instructionMode={instructionMode}
        locked={locked}
        act={(request: ViewRequest) => {
          sent.push(request)
          const url = request.values["gitUrl"]
          if (url !== undefined && !refusesUrl) setEntered({ over: urlValue, url })
        }}
        lookup={lookup}
        fields={[
          field("gitUrl", entered?.over === urlValue ? entered.url : urlValue, prefilled),
          field("ref", refValue),
        ]}
        slot={slotted}
      >
        <p>Clone it.</p>
      </GitCloneView>
    )
  }
  const { rerender } = render(<View {...options} />)
  return { sent, asked, stopped, reply, redraw: (next) => rerender(<View {...next} />) }
}

const sentValues = (sent: ReadonlyArray<ViewRequest>) => sent.map((request) => request.values)

const browserButton = (name: RegExp | string) => screen.findByRole("button", { name })

async function pickIn(user: ReturnType<typeof userEvent.setup>, name: RegExp, option: RegExp) {
  await user.click(await screen.findByRole("combobox", { name }))
  await user.click(await screen.findByRole("option", { name: option }))
}

describe("the GitHub browser", () => {
  it("draws nothing until the account is signed in, and nothing for a block with no forge to browse", async () => {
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

  it("asks which forge it is for once the block can run, and draws a collapsed button under the Git URL, with the host's URL in its box", async () => {
    const { asked } = draw(GITHUB)
    expect(await browserButton("Browse GitHub repositories")).toBeTruthy()
    expect(asked).toEqual([{ _tag: "Source" }])
    const slot = screen.getByTestId("slot-gitUrl")
    expect(slot.getAttribute("data-placeholder")).toBe("https://github.com/org/repo.git")
    expect(inside(slot).getByRole("button", { name: "Browse GitHub repositories" })).toBeTruthy()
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
    expect(screen.getByTestId("slot-gitUrl").querySelector(".block-frame")).toBeNull()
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
    const count = sent.length
    await pickIn(user, /infra/, /infra/)
    expect(sent).toHaveLength(count)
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

  it("keeps the focus on the browser's button while the form is locked, and opens nothing by click or key", async () => {
    const user = userEvent.setup()
    const { asked, redraw } = draw(GITHUB, { locked: true })
    const button = (await browserButton("Browse GitHub repositories")) as HTMLButtonElement
    expect([button.disabled, button.getAttribute("aria-disabled")]).toEqual([false, "true"])
    await user.click(button)
    expect(document.activeElement).toBe(button)
    await user.keyboard("{Enter}")
    await user.keyboard(" ")
    expect(screen.queryByRole("combobox")).toBeNull()
    expect(asked).toEqual([{ _tag: "Source" }])
    redraw({})
    expect(button.getAttribute("aria-disabled")).toBeNull()
    await user.click(button)
    expect(await screen.findByRole("combobox", { name: /Select organization/ })).toBeTruthy()
  })

  it.each([
    ["organization", /^Organization/],
    ["repository", /^Repository/],
    ["ref", /^Ref/],
  ])(
    "closes the open %s list as the form locks, keeps it shut, and opens it again only when asked",
    async (_list, name) => {
      const user = userEvent.setup()
      const { redraw, sent } = draw(GITHUB)
      await user.click(await browserButton("Browse GitHub repositories"))
      await pickIn(user, /Select organization/, /^acme$/)
      await pickIn(user, /Select repository/, /infra/)
      await waitFor(() => expect(sentValues(sent)).toContainEqual({ ref: "main" }))
      const count = sent.length
      const closed = (await screen.findByRole("combobox", { name })) as HTMLButtonElement
      await user.click(closed)
      await user.keyboard("zz")
      expect(screen.getByRole("dialog")).toBeTruthy()
      redraw({ locked: true })
      expect(screen.queryByRole("dialog")).toBeNull()
      expect([closed.disabled, closed.getAttribute("aria-disabled")]).toEqual([false, "true"])
      await user.click(closed)
      expect(document.activeElement).toBe(closed)
      await user.keyboard("{Enter}")
      await user.keyboard(" ")
      await user.keyboard("{ArrowDown}")
      expect(screen.queryByRole("dialog")).toBeNull()
      redraw({})
      expect(screen.queryByRole("dialog")).toBeNull()
      expect(sent).toHaveLength(count)
      await user.click(closed)
      const search = inside(screen.getByRole("dialog")).getByRole("combobox")
      expect((search as HTMLInputElement).value).toBe("")
    },
  )

  it("takes a default branch that arrives while the form is locked once, when the lock ends, and leaves a Ref picked since alone after a later lock", async () => {
    const user = userEvent.setup()
    const { redraw, reply, sent } = draw(GITHUB, { holds: (request) => request._tag === "Refs" })
    await user.click(await browserButton("Browse GitHub repositories"))
    await pickIn(user, /Select organization/, /^acme$/)
    await pickIn(user, /Select repository/, /infra/)
    const taken = { urlValue: "https://github.com/acme/infra" }
    redraw({ ...taken, locked: true })
    await reply(ofRefs("acme/infra"), fromAccount(GITHUB))
    expect(sentValues(sent)).not.toContainEqual({ ref: "main" })
    const count = sent.length
    redraw(taken)
    expect(sentValues(sent).slice(count)).toEqual([{ ref: "main" }])
    await pickIn(user, /^Ref/, /^release$/)
    const picked = sent.length
    redraw({ ...taken, locked: true })
    redraw(taken)
    expect(sent).toHaveLength(picked)
  })

  it("drops an owed default branch when the form's Git URL isn't the picked repository", async () => {
    const user = userEvent.setup()
    const { redraw, reply, sent } = draw(GITHUB, { holds: (request) => request._tag === "Refs" })
    const refused = { urlValue: "https://github.com/acme/app", refusesUrl: true }
    redraw(refused)
    await user.click(await browserButton("Browse GitHub repositories"))
    await pickIn(user, /Select organization/, /^acme$/)
    await pickIn(user, /Select repository/, /infra/)
    redraw({ ...refused, locked: true })
    await reply(ofRefs("acme/infra"), fromAccount(GITHUB))
    const count = sent.length
    redraw(refused)
    expect(sent.slice(count)).toEqual([])
  })

  it.each([
    ["the Git URL names it and then its refs are listed", ["url", "refs"]],
    ["its refs are listed and then the Git URL names it", ["refs", "url"]],
  ])("takes a picked repository's default branch once, when %s", async (_order, events) => {
    const user = userEvent.setup()
    const holds = (request: BrowseRequest) => request._tag === "Refs"
    const before = { urlValue: "https://github.com/acme/app", refusesUrl: true, holds }
    const { redraw, reply, sent } = draw(GITHUB, before)
    await user.click(await browserButton("Browse GitHub repositories"))
    await pickIn(user, /Select organization/, /^acme$/)
    await pickIn(user, /Select repository/, /infra/)
    const count = sent.length
    for (const [at, event] of events.entries()) {
      if (event === "url") redraw({ ...before, urlValue: "https://github.com/acme/infra" })
      else await reply(ofRefs("acme/infra"), fromAccount(GITHUB))
      if (at === 0) expect(sent.slice(count)).toEqual([])
    }
    expect(sentValues(sent).slice(count)).toEqual([{ ref: "main" }])
  })

  it.each([
    ["the default branch", undefined, "main"],
    ["a branch picked since", /^release$/, "release"],
  ])(
    "enters %s with the URL when a repository whose URL was refused is picked again",
    async (_which, branch, ref) => {
      const user = userEvent.setup()
      const { redraw, sent } = draw(GITHUB, { refusesUrl: true })
      await user.click(await browserButton("Browse GitHub repositories"))
      await pickIn(user, /Select organization/, /^acme$/)
      await pickIn(user, /Select repository/, /infra/)
      await waitFor(() => expect(screen.getByRole("combobox", { name: /^Ref/ })).toBeTruthy())
      if (branch !== undefined) await pickIn(user, /^Ref/, branch)
      const count = sent.length
      await pickIn(user, /^Repository/, /infra/)
      const url = "https://github.com/acme/infra"
      expect(sentValues(sent).slice(count)).toEqual([{ gitUrl: url }, { ref }])
      redraw({ urlValue: url })
      expect(sent).toHaveLength(count + 2)
    },
  )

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

  it.each([
    ["tag", "v1.0.0", /^v1\.0\.0$/],
    ["branch", "release", /^release$/],
  ])(
    "keeps a %s picked from the ref search when the full list of refs is shown again",
    async (_kind, ref, option) => {
      const user = userEvent.setup()
      const { sent } = draw((request) =>
        request._tag === "Refs"
          ? {
              _tag: "Replied",
              reply: {
                _tag: "Refs",
                refs: (GITHUB.refs[request.path] ?? []).filter(
                  ({ name }) => request.search === undefined || name.includes(request.search),
                ),
                truncated: request.search === undefined,
              },
            }
          : answerOf(GITHUB, request),
      )
      await user.click(await browserButton("Browse GitHub repositories"))
      await pickIn(user, /Select organization/, /^acme$/)
      await pickIn(user, /Select repository/, /infra/)
      await waitFor(() => expect(sentValues(sent)).toContainEqual({ ref: "main" }))
      await user.click(screen.getByRole("combobox", { name: /^Ref/ }))
      jest.useFakeTimers()
      await act(
        async () =>
          void fireEvent.change(screen.getByPlaceholderText("Search branches and tags..."), {
            target: { value: ref },
          }),
      )
      await act(async () => void jest.advanceTimersByTime(300))
      jest.useRealTimers()
      await user.click(await screen.findByRole("option", { name: option }))
      await act(async () => {})
      expect(sentValues(sent).at(-1)).toEqual({ ref })
      expect(screen.getByRole("combobox", { name: /^Ref/ }).textContent).toBe(ref)
    },
  )

  it("keeps a Ref typed into the form while the refs are on the way", async () => {
    const user = userEvent.setup()
    const { redraw, reply, sent } = draw(GITHUB, { holds: (request) => request._tag === "Refs" })
    await user.click(await browserButton("Browse GitHub repositories"))
    await pickIn(user, /Select organization/, /^acme$/)
    await pickIn(user, /Select repository/, /infra/)
    redraw({ refValue: "v2" })
    await reply(ofRefs("acme/infra"), fromAccount(GITHUB))
    expect(sentValues(sent)).not.toContainEqual({ ref: "main" })
  })

  it("takes the default branch while the form still holds the Ref of the repository before", async () => {
    const user = userEvent.setup()
    const { redraw, reply, sent } = draw(GITHUB, { holds: (request) => request._tag === "Refs" })
    await user.click(await browserButton("Browse GitHub repositories"))
    await pickIn(user, /Select organization/, /^acme$/)
    await pickIn(user, /Select repository/, /infra/)
    redraw({ refValue: "main" })
    await pickIn(user, /^Repository/, /secrets/)
    await reply(ofRefs("acme/secrets"), fromAccount(GITHUB))
    expect(sentValues(sent).at(-1)).toEqual({ ref: "trunk" })
  })

  it("keeps the Ref of the repository before when you type it again for the one picked now", async () => {
    const user = userEvent.setup()
    const { redraw, reply, sent } = draw(GITHUB, { holds: (request) => request._tag === "Refs" })
    await user.click(await browserButton("Browse GitHub repositories"))
    await pickIn(user, /Select organization/, /^acme$/)
    await pickIn(user, /Select repository/, /infra/)
    redraw({ refValue: "main" })
    await pickIn(user, /^Repository/, /secrets/)
    redraw({ refValue: "" })
    redraw({ refValue: "main" })
    await reply(ofRefs("acme/secrets"), fromAccount(GITHUB))
    expect(sentValues(sent)).not.toContainEqual({ ref: "trunk" })
  })

  it("keeps a Ref typed into the form when the full list of refs is shown again", async () => {
    const user = userEvent.setup()
    const { redraw, sent } = draw((request) =>
      request._tag === "Refs"
        ? {
            _tag: "Replied",
            reply: {
              _tag: "Refs",
              refs: (GITHUB.refs[request.path] ?? []).filter(
                ({ name }) => request.search === undefined || name.includes(request.search),
              ),
              truncated: request.search === undefined,
            },
          }
        : answerOf(GITHUB, request),
    )
    await user.click(await browserButton("Browse GitHub repositories"))
    await pickIn(user, /Select organization/, /^acme$/)
    await pickIn(user, /Select repository/, /infra/)
    await waitFor(() => expect(sentValues(sent)).toContainEqual({ ref: "main" }))
    redraw({ refValue: "v2" })
    await user.click(screen.getByRole("combobox", { name: /^Ref/ }))
    const searchFor = async (value: string) => {
      await act(
        async () =>
          void fireEvent.change(screen.getByPlaceholderText("Search branches and tags..."), {
            target: { value },
          }),
      )
      await act(async () => void jest.advanceTimersByTime(300))
    }
    jest.useFakeTimers()
    await searchFor("v1")
    await searchFor("")
    jest.useRealTimers()
    await act(async () => {})
    expect(sentValues(sent).filter(({ ref }) => ref === "main")).toHaveLength(1)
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

describe("the note under the Git URL, while the form is locked", () => {
  it("keeps the focus on the HTTPS URL's button, sends nothing by click or key, and sends it once unlocked", async () => {
    const user = userEvent.setup()
    const ssh = { urlValue: "git@gitlab.acme.dev:acme/platform/vpc.git" }
    const { redraw, sent } = draw(GITLAB, { ...ssh, locked: true })
    const button = (await screen.findByRole("button", {
      name: "Use HTTPS URL",
    })) as HTMLButtonElement
    expect([button.disabled, button.getAttribute("aria-disabled")]).toEqual([false, "true"])
    await user.click(button)
    expect(document.activeElement).toBe(button)
    await user.keyboard("{Enter}")
    await user.keyboard(" ")
    expect(sent).toEqual([])
    redraw(ssh)
    expect(button.getAttribute("aria-disabled")).toBeNull()
    await user.click(button)
    expect(sentValues(sent)).toEqual([{ gitUrl: "https://gitlab.acme.dev/acme/platform/vpc.git" }])
  })
})

describe("the browsers, for names a forge gives", () => {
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
    const ref = () => screen.getByRole("combobox", { name: /^Ref/ })
    await waitFor(() => expect(ref().textContent).toBe("maindefault"))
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

describe("a browser's list, as it opens", () => {
  const INFRA = "https://github.com/acme/infra"
  const SECRETS = "https://github.com/acme/secrets"

  const box = (name: RegExp) => screen.findByRole("combobox", { name })
  const highlighted = () =>
    screen.queryAllByRole("option", { selected: true }).map((option) => option.textContent)
  const texts = (...boxes: ReadonlyArray<HTMLElement>) => boxes.map((each) => each.textContent)

  async function browsing(options: DrawOptions = {}, account: Account = GITHUB) {
    const user = userEvent.setup()
    const drawn = draw(account, options)
    await user.click(await browserButton("Browse GitHub repositories"))
    return { ...drawn, user }
  }
  const on = (url: string, account?: Account) =>
    browsing({ urlValue: url, prefilled: url }, account)

  it("highlights the picked organization, and Enter changes nothing", async () => {
    const { user, sent } = await on("https://github.com/zeta/site")
    const repositoryBox = await box(/^Repository site$/)
    const ref = await box(/^Ref Select ref/)
    const before = texts(repositoryBox, ref)
    await user.click(await box(/^Organization zeta$/))
    expect(highlighted()).toEqual(["zeta"])
    await user.keyboard("{Enter}")
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(texts(repositoryBox, ref)).toEqual(before)
    expect(sent).toEqual([])
  })

  it("highlights the picked repository, and Enter changes nothing", async () => {
    const { user, sent } = await on(SECRETS)
    const organization = await box(/^Organization acme$/)
    const ref = await box(/^Ref Select ref/)
    const before = texts(organization, ref)
    await user.click(await box(/^Repository secrets$/))
    expect(highlighted()).toEqual(["secrets"])
    await user.keyboard("{Enter}")
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(texts(organization, ref)).toEqual(before)
    expect(sent).toEqual([])
  })

  it("highlights the picked Ref, and Enter sends that Ref again and nothing else", async () => {
    const { user, sent } = await browsing()
    await pickIn(user, /Select organization/, /^acme$/)
    await pickIn(user, /Select repository/, /infra/)
    await waitFor(() => expect(sentValues(sent)).toContainEqual({ ref: "main" }))
    await pickIn(user, /^Ref/, /^release$/)
    const organization = await box(/^Organization/)
    const repositoryBox = await box(/^Repository/)
    const before = texts(organization, repositoryBox)
    const count = sent.length
    await user.click(await box(/^Ref release$/))
    expect(highlighted()).toEqual(["release"])
    await user.keyboard("{Enter}")
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(sentValues(sent).slice(count)).toEqual([{ ref: "release" }])
    expect(texts(organization, repositoryBox)).toEqual(before)
  })

  it("highlights no row where nothing is picked, and Enter picks nothing", async () => {
    const { user, sent } = await browsing()
    const nothing = async (name: RegExp) => {
      const closed = await box(name)
      const before = closed.textContent
      await user.click(closed)
      expect((await screen.findAllByRole("option")).length).toBeGreaterThan(0)
      expect(highlighted()).toEqual([])
      await user.keyboard("{Enter}")
      expect(screen.queryByRole("dialog")).not.toBeNull()
      expect(closed.textContent).toBe(before)
      await user.keyboard("{Escape}")
    }
    await nothing(/Select organization/)
    await pickIn(user, /Select organization/, /^acme$/)
    await nothing(/Select repository/)
    expect(sent).toEqual([])
    cleanup()
    const seeded = await on(INFRA)
    await box(/Select ref/)
    await nothing(/Select ref/)
    expect(seeded.sent).toEqual([])
  })

  it.each([
    ["organization", "https://github.com/gone/app", /^Organization gone$/],
    ["repository", "https://github.com/acme/gone", /^Repository gone$/],
  ])("highlights no row for a picked %s that isn't listed", async (_list, url, name) => {
    const { user, sent } = await on(url)
    const closed = await box(name)
    await waitFor(() => expect((closed as HTMLButtonElement).disabled).toBe(false))
    await user.click(closed)
    expect((await screen.findAllByRole("option")).length).toBeGreaterThan(0)
    expect(highlighted()).toEqual([])
    await user.keyboard("{Enter}")
    expect(screen.queryByRole("dialog")).not.toBeNull()
    expect(sent).toEqual([])
  })

  it.each([`${INFRA}.git`, "https://github.com/Acme/Infra"])(
    "leaves the Git URL %s as it is on Enter, as it names the repository picked",
    async (url) => {
      const { user, sent } = await browsing({ urlValue: url, prefilled: `${INFRA}.git` })
      await user.click(await box(/^Repository infra$/))
      await user.keyboard("{Enter}")
      expect(screen.queryByRole("dialog")).toBeNull()
      expect(sent).toEqual([])
    },
  )

  it("sends the picked repository's URL once the Git URL was edited to name another", async () => {
    const { user, sent } = await browsing({
      urlValue: "https://github.com/acme/empty",
      prefilled: INFRA,
    })
    await user.click(await box(/^Repository infra$/))
    await user.keyboard("{Enter}")
    expect(sentValues(sent)).toEqual([{ gitUrl: INFRA }])
  })

  it.each([/^Organization acme$/, /^Repository secrets$/, /^Ref Select ref/])(
    "opens %p on ArrowDown, without scrolling the page",
    async (name) => {
      await on(SECRETS)
      const closed = await box(name)
      await waitFor(() => expect((closed as HTMLButtonElement).disabled).toBe(false))
      closed.focus()
      const press = createEvent.keyDown(closed, { key: "ArrowDown" })
      await act(async () => void fireEvent(closed, press))
      expect(press.defaultPrevented).toBe(true)
      expect(screen.getByRole("dialog")).toBeTruthy()
    },
  )

  it("closes its list on a press beside it, which only closes, and gives the focus back", async () => {
    const { user, sent } = await on(SECRETS)
    const closed = await box(/^Repository secrets$/)
    await user.click(closed)
    const cover = document.querySelector('[data-slot="press-cover"]')
    expect(cover).not.toBeNull()
    await user.click(cover as Element)
    expect(screen.queryByRole("dialog")).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(closed))
    expect(sent).toEqual([])
  })

  it("opens no list on ArrowDown while it is disabled", async () => {
    await browsing()
    const closed = await box(/Select an organization first/)
    await act(async () => void fireEvent.keyDown(closed, { key: "ArrowDown" }))
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it.each([
    ["the window", GITHUB],
    ["the forge", { ...GITHUB, truncated: { repositories: true } } satisfies Account],
  ])("picks the first match on Enter in a list %s searches", async (_searcher, account) => {
    const { user, sent } = await on(SECRETS, account)
    await user.click(await box(/^Repository secrets$/))
    await user.type(screen.getByPlaceholderText("Search repositories..."), "emp")
    await waitFor(() =>
      expect(screen.queryAllByRole("option").map((option) => option.textContent)).toEqual([
        "empty",
      ]),
    )
    await waitFor(() => expect(highlighted()).toEqual(["empty"]))
    await user.keyboard("{Enter}")
    expect(sentValues(sent)[0]).toEqual({ gitUrl: "https://github.com/acme/empty" })
  })
})

describe("a browser's list, for the room the window has", () => {
  const height = Object.getOwnPropertyDescriptor(window, "innerHeight") as PropertyDescriptor
  afterEach(() => void Object.defineProperty(window, "innerHeight", height))

  async function openAt(top: number, how: "click" | "ArrowDown") {
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 600 })
    const user = userEvent.setup()
    draw(GITHUB, {
      urlValue: "https://github.com/acme/secrets",
      prefilled: "https://github.com/acme/secrets",
    })
    await user.click(await browserButton("Browse GitHub repositories"))
    const closed = await screen.findByRole("combobox", { name: /^Repository secrets$/ })
    await waitFor(() => expect((closed as HTMLButtonElement).disabled).toBe(false))
    closed.getBoundingClientRect = () => DOMRect.fromRect({ y: top, width: 350, height: 36 })
    if (how === "click") await user.click(closed)
    else await act(async () => void fireEvent.keyDown(closed, { key: "ArrowDown" }))
    return user
  }
  const placed = () => {
    const list = screen.getByRole("dialog")
    return [list.getAttribute("data-side"), list.style.height, list.style.maxHeight]
  }

  describe.each(["click", "ArrowDown"] as const)("opened by %s", (how) => {
    it.each([
      ["room below", 100, "bottom", "", "338px"],
      ["room only above", 500, "top", "338px", ""],
      ["room on neither side, more above", 320, "top", "308px", ""],
      ["room on neither side, more below", 250, "bottom", "", "302px"],
    ])("with %s, opens on that side and fits its room", async (_room, top, side, fixed, max) => {
      await openAt(top, how)
      await waitFor(() => expect(placed()).toEqual([side, fixed, max]))
    })
  })

  it.each([
    [100, "bottom", "", "338px"],
    [320, "top", "308px", ""],
  ])(
    "keeps its side and height when a search leaves one row or none, and when it's cleared (top %i)",
    async (top, side, fixed, max) => {
      const user = await openAt(top, "click")
      const search = screen.getByPlaceholderText("Search repositories...")
      const rows = () => screen.queryAllByRole("option").length
      for (const [text, count] of [
        ["sec", 1],
        ["zzz", 0],
        ["", 3],
      ] as const) {
        await user.clear(search)
        if (text !== "") await user.type(search, text)
        await waitFor(() => expect(rows()).toBe(count))
        expect(placed()).toEqual([side, fixed, max])
      }
    },
  )
})
