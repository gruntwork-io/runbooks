import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import { readFileSync } from "node:fs"
import { Effect, Redacted, Schema } from "effect"
import { DocumentView } from "@runbooks/core/protocol"
import type { ViewRequest } from "@runbooks/blocks/viewMap"
import {
  APPROVED_CREDENTIAL_ACTIONS,
  BlockView,
  MAX_FORM_TARGETS,
  MAX_TYPED_TARGET,
  MAX_UNMET_NAME,
  NEVER_WAITING_CREDENTIAL_ACTIONS,
  providerWords,
} from "@runbooks/core/protocol"
import type { PathBrowse, Picked as PathPicked } from "./pickPath.ts"
import { makeLiveStore } from "./live.ts"
import { fakeFollowing } from "./test-utils/fakeFollowing.ts"
import { installDom } from "./testDom.ts"
import { quickTimers, realTimers } from "./test-utils/quickTimers.ts"
import { secondClickArrives } from "./test-utils/secondClick.ts"

const uninstall = installDom()
afterAll(uninstall)
const {
  act: inReact,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  within,
} = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { AuthView } = await import("./authView.tsx")
const { FollowingContext } = await import("./following.ts")
quickTimers()
afterEach(cleanup)

type State = NonNullable<Extract<BlockView, { readonly class: "credential" }>["credential"]>
type Taken = ReadonlyArray<
  NonNullable<Extract<BlockView, { readonly class: "credential" }>["credentialActions"]>[number]
>

const PAGE_LENGTH = providerWords("x".repeat(1_048_000)).length

const EVERY_ACTION: Taken = [...APPROVED_CREDENTIAL_ACTIONS, ...NEVER_WAITING_CREDENTIAL_ACTIONS]

const state = (json: Record<string, unknown>): State => {
  const view = Schema.decodeUnknownSync(Schema.toCodecJson(BlockView))({
    block: "aws",
    tag: "Example",
    class: "credential",
    status: { _tag: "Idle" },
    actions: ["credential"],
    outputs: {},
    credential: json,
  })
  if (view.class !== "credential" || view.credential === undefined) throw new Error("no state")
  return view.credential
}

const IDENTITY = {
  principal: "arn:aws:iam::111111111111:user/dev",
  kind: "user",
  method: "credentials",
  targets: {
    account: { id: "111111111111", name: "production" },
    role: { id: "Admin", name: "Admin" },
  },
  expiresAt: "2026-11-28T12:00:00.000Z",
  warnings: [{ message: "The region us-west-9 is not enabled." }],
}

const CREDENTIALS = {
  name: "credentials",
  label: "Static Credentials",
  fields: [
    { name: "accessKeyId", label: "Access Key ID", required: true, secret: false },
    { name: "secretAccessKey", label: "Secret Access Key", required: true, secret: true },
    { name: "defaultRegion", label: "Default Region", required: false, secret: false },
  ],
  defaults: { defaultRegion: "eu-west-1" },
}

const METHODS = [
  CREDENTIALS,
  {
    name: "profile",
    label: "Local Profile",
    fields: [
      {
        name: "profile",
        label: "Profile",
        required: true,
        secret: false,
        choices: [
          { value: "dev", label: "dev" },
          { value: "prod", label: "prod" },
        ],
      },
    ],
    defaults: {},
  },
  {
    name: "sso",
    label: "AWS SSO",
    fields: [],
    defaults: {},
    unavailable: { _tag: "CredentialError", kind: "toolMissing", message: "No browser." },
  },
]

const PICKER = {
  choices: [
    { value: "us-east-1", label: "US East (N. Virginia)" },
    { value: "us-west-2", label: "US West (Oregon)" },
    { value: "eu-west-1", label: "Europe (Ireland)" },
  ],
  search: "Search regions...",
  noMatch: "No region found.",
  none: "No default region",
}

const ON_PAGE = new Set(["aws", "keys"])

const SSO = {
  name: "sso",
  label: "AWS SSO",
  fields: [
    { name: "ssoStartUrl", label: "SSO Start URL", required: true, secret: false },
    { name: "ssoRegion", label: "SSO Region", required: false, secret: false },
  ],
  defaults: { ssoStartUrl: "https://my-org.awsapps.com/start" },
}

const lived = (
  json: Record<string, unknown>,
  answer: (request: ViewRequest) => string | undefined = () => undefined,
  pick: (browse: PathBrowse) => Effect.Effect<PathPicked> = () =>
    Effect.succeed({ _tag: "Cancelled" }),
  takes: Taken = EVERY_ACTION,
) => {
  const sent: ViewRequest[] = []
  const view = (next: Record<string, unknown>) => (
    <AuthView
      state={state(next)}
      takes={takes}
      act={(request) =>
        Effect.sync(() => {
          sent.push(request)
        })
      }
      ask={(request) =>
        Effect.sync(() => {
          sent.push(request)
          return answer(request)
        })
      }
      pickPath={pick}
      block="aws"
      onPage={ON_PAGE}
      noun={{ one: "tenant", many: "tenants" }}
    />
  )
  const { rerender } = render(view(json))
  return { sent, move: (next: Record<string, unknown>) => rerender(view(next)) }
}

const drawn = (json: Record<string, unknown>) => lived(json).sent

const askedOf = (json: Record<string, unknown>) => {
  const answers: Array<(line: string | undefined) => void> = []
  render(
    <AuthView
      state={state(json)}
      takes={EVERY_ACTION}
      act={() => Effect.void}
      ask={() =>
        Effect.callback<string | undefined>((resume) => {
          answers.push((line) => resume(Effect.succeed(line)))
        })
      }
      pickPath={() => Effect.succeed({ _tag: "Cancelled" })}
      block="aws"
      onPage={ON_PAGE}
    />,
  )
  return (at: number, line: string | undefined) => inReact(async () => answers[at]?.(line))
}

const OLDER_ANSWERS = [
  ["is taken", undefined],
  ["is refused", "The first was refused."],
] as const

const actions = (sent: ReadonlyArray<ViewRequest>) =>
  sent.map((request) =>
    request._tag === "ActOnCredential" && request.action._tag === "ChooseTarget"
      ? `ChooseTarget ${request.action.level} ${request.action.id}`
      : request._tag === "ActOnCredential"
        ? request.action._tag
        : request._tag,
  )

const click = async (name: string) => userEvent.setup().click(screen.getByRole("button", { name }))

const looks = (sent: ReadonlyArray<ViewRequest>) =>
  sent.flatMap((request) =>
    request._tag === "ActOnCredential" && request.action._tag === "CheckAgain"
      ? [request.action.targets ?? "everywhere"]
      : [],
  )

describe("the common auth view", () => {
  it("asks to confirm a login it found, and shows who it is, what it selects and when it expires", async () => {
    const sent = drawn({ _tag: "Found", identity: IDENTITY, source: "env" })
    expect(
      screen.getByText("Found a login in the environment Runbooks started in. Use it?"),
    ).toBeDefined()
    const card = document.querySelector('dl[aria-label="Signed in as"]')
    expect(Array.from(card?.querySelectorAll("dt, dd") ?? [], (part) => part.textContent)).toEqual([
      "signed in as",
      "arn:aws:iam::111111111111:user/dev",
      "account",
      "production (111111111111)",
      "role",
      "Admin",
      "expires",
      "2026-11-28T12:00:00.000Z",
    ])
    expect(screen.getByText("The region us-west-9 is not enabled.")).toBeDefined()
    await click("Use this login")
    await click("Sign in another way")
    expect(actions(sent)).toEqual(["Confirm", "Decline"])
  })

  it("says it is confirming a login once the person uses it, showing who it is, and offers Cancel alone", async () => {
    const { sent, move } = lived({ _tag: "Found", identity: IDENTITY, source: "env" })
    await click("Use this login")
    move({ _tag: "Confirming", identity: IDENTITY, source: "env" })
    expect(screen.getByTestId("block-status").textContent).toBe("Confirming…")
    expect(document.querySelector('dl[aria-label="Signed in as"] dd')?.textContent).toBe(
      "arn:aws:iam::111111111111:user/dev",
    )
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Cancel"])
    await click("Cancel")
    expect(actions(sent)).toEqual(["Confirm", "Cancel"])
  })

  it("says where it found a login: the environment, a block's outputs, the login it had, or a source of the provider's", () => {
    const said = (source: string) => {
      drawn({ _tag: "Found", identity: IDENTITY, source })
      const line = screen.getByTestId("block-status")
      const words = { text: line.textContent, links: line.querySelectorAll("a").length }
      cleanup()
      return words
    }
    expect(said("env")).toEqual({
      text: "Found a login in the environment Runbooks started in. Use it?",
      links: 0,
    })
    expect(said("keys")).toEqual({
      text: "Found a login in the outputs of keys. Use it?",
      links: 1,
    })
    expect(said("aws")).toEqual({
      text: "Found the login this block had before. Use it?",
      links: 0,
    })
    expect(said("cli")).toEqual({ text: "Found a login in the cli source. Use it?", links: 0 })
  })

  it("names by its title the step whose outputs held a login, on the page or not", () => {
    const titled = [
      ["keys", "Make the keys"],
      ["apart", "Read the keys"],
    ] as const
    const live = makeLiveStore()
    const document = Schema.decodeUnknownSync(DocumentView)({
      hash: `sha256:${"0".repeat(64)}`,
      tree: {
        type: "root",
        children: titled.map((_, index) => ({ type: "block", index, children: [] })),
      },
      blocks: titled.map(([id, title], index) => ({
        _tag: "Configured",
        props: {},
        index,
        tag: "Step",
        block: "Step",
        class: "task",
        id,
        title,
        step: true,
        effects: [],
        span: { start: { line: 1, column: 1 }, end: { line: 2, column: 1 } },
      })),
      warnings: [],
    })
    live.set({ blocks: new Map(), document, shown: new Map() })
    const said = (source: string) => {
      render(
        <FollowingContext value={fakeFollowing({ live })}>
          <AuthView
            state={state({ _tag: "Found", identity: IDENTITY, source })}
            takes={EVERY_ACTION}
            act={() => Effect.void}
            ask={() => Effect.succeed(undefined)}
            pickPath={() => Effect.succeed({ _tag: "Cancelled" })}
            block="aws"
            onPage={ON_PAGE}
          />
        </FollowingContext>,
      )
      const line = screen.getByTestId("block-status")
      const words = { text: line.textContent, links: line.querySelectorAll("a").length }
      cleanup()
      return words
    }
    expect(said("keys")).toEqual({
      text: "Found a login in the outputs of Make the keys. Use it?",
      links: 1,
    })
    expect(said("apart")).toEqual({
      text: "Found a login in the Read the keys source. Use it?",
      links: 0,
    })
  })

  it("draws a tab per method, the chosen one's fields with their defaults, and why one can't be used", async () => {
    drawn({ _tag: "SignedOut", methods: METHODS, defaultMethod: "profile" })
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Static Credentials",
      "Local Profile",
      "AWS SSO",
    ])
    expect(screen.getByRole("tab", { selected: true }).textContent).toBe("Local Profile")
    expect(
      Array.from(screen.getByLabelText(/^Profile/).querySelectorAll("option"), (o) => o.value),
    ).toEqual(["dev", "prod"])
    await userEvent.setup().click(screen.getByRole("tab", { name: "Static Credentials" }))
    expect(screen.getByLabelText("Default Region (optional)")).toHaveProperty("value", "eu-west-1")
    expect(screen.getByLabelText(/^Secret Access Key/)).toHaveProperty("type", "password")
    await userEvent.setup().click(screen.getByRole("tab", { name: "AWS SSO" }))
    expect(screen.getByText("AWS SSO can't be used: No browser.")).toBeDefined()
    expect(screen.queryByRole("button", { name: "Authenticate" })).toBeNull()
  })

  it("draws why a method is not set up as a note beside it, keeps its button, and signs in with what is typed", async () => {
    const NOT_SET_UP = {
      name: "oauth",
      label: "Google Sign-In",
      fields: [{ name: "clientFile", label: "OAuth client file", required: false, secret: false }],
      defaults: {},
      unavailable: {
        _tag: "CredentialError",
        kind: "notConfigured",
        message: "Google sign-in is not set up: it needs a Desktop app OAuth client.",
      },
    }
    const sent = drawn({ _tag: "SignedOut", methods: [NOT_SET_UP], defaultMethod: "oauth" })
    expect(screen.getByRole("note").textContent).toBe(
      "Google sign-in is not set up: it needs a Desktop app OAuth client.",
    )
    expect(screen.queryByText(/can't be used/)).toBeNull()
    await userEvent.setup().type(screen.getByLabelText(/OAuth client file/), "/home/me/client.json")
    await click("Authenticate")
    const [request] = sent
    if (request?._tag !== "ActOnCredential" || request.action._tag !== "SignIn")
      throw new Error(`sent ${JSON.stringify(sent)}`)
    expect(request.action.fields).toEqual({ clientFile: Redacted.make("/home/me/client.json") })
  })

  describe("a method that is not set up", () => {
    const field = (name: string, secret = false, choices?: ReadonlyArray<string>) => ({
      name,
      label: name,
      required: false,
      secret,
      ...(choices === undefined
        ? {}
        : { choices: choices.map((value) => ({ value, label: value })) }),
    })
    const method = (
      name: string,
      fields: ReadonlyArray<ReturnType<typeof field>>,
      why?: string,
    ) => ({
      name,
      label: `Method ${name}`,
      fields,
      defaults: {},
      ...(why === undefined
        ? {}
        : { unavailable: { _tag: "CredentialError", kind: "notConfigured", message: why } }),
    })
    const REGION = field("defaultRegion")
    const WHY = "It is not set up."
    const BLOCKS = {
      "an AWS SSO method": {
        methods: [
          method("credentials", [field("accessKeyId"), field("secretAccessKey", true), REGION]),
          method("sso", [field("ssoStartUrl"), field("ssoRegion"), REGION], WHY),
        ],
        notSetUp: "sso",
        own: ["ssoStartUrl", "ssoRegion"],
        shared: ["defaultRegion"],
      },
      "an Azure service principal method": {
        methods: [
          method("cli", [field("tenantId")]),
          method(
            "service_principal",
            [field("clientId"), field("tenantId"), field("clientSecret", true)],
            WHY,
          ),
        ],
        notSetUp: "service_principal",
        own: ["clientId", "clientSecret"],
        shared: ["tenantId"],
      },
      "a Google OAuth method": {
        methods: [
          method("gcloud", [field("configuration"), REGION]),
          method(
            "oauth",
            [field("clientId"), field("clientSecret", true), field("clientFile"), REGION],
            WHY,
          ),
        ],
        notSetUp: "oauth",
        own: ["clientId", "clientSecret", "clientFile"],
        shared: ["defaultRegion"],
      },
    }

    const open = async (block: keyof typeof BLOCKS) => {
      const { methods, notSetUp } = BLOCKS[block]
      drawn({ _tag: "SignedOut", methods, defaultMethod: notSetUp })
      const user = userEvent.setup()
      await user.click(screen.getByRole("tab", { name: `Method ${notSetUp}` }))
      return user
    }
    const input = (name: string) => screen.getByLabelText(new RegExp(`^${name}`))
    const note = () => screen.queryByRole("note")?.textContent

    for (const block of Object.keys(BLOCKS) as Array<keyof typeof BLOCKS>)
      describe(`for ${block}`, () => {
        it("says why beside the fields, with its button", async () => {
          await open(block)
          expect(note()).toBe(WHY)
          expect(screen.getByRole("button", { name: "Authenticate" })).toBeDefined()
        })

        for (const name of BLOCKS[block].own)
          it(`drops the note once ${name} is filled in, and brings it back once it is emptied`, async () => {
            const user = await open(block)
            await user.type(input(name), "typed")
            expect(note()).toBeUndefined()
            await user.clear(input(name))
            expect(note()).toBe(WHY)
          })

        for (const name of BLOCKS[block].shared)
          it(`keeps the note when only ${name}, which other methods have too, is filled in`, async () => {
            const user = await open(block)
            await user.type(input(name), "typed")
            expect(note()).toBe(WHY)
          })

        it("keeps the note when what is typed is in another method's own field", async () => {
          const { methods, notSetUp } = BLOCKS[block]
          const user = await open(block)
          const [other] = methods.filter((each) => each.name !== notSetUp)
          await user.click(screen.getByRole("tab", { name: `Method ${other?.name}` }))
          const [first] = other?.fields ?? []
          await user.type(input(first?.name ?? ""), "typed")
          await user.click(screen.getByRole("tab", { name: `Method ${notSetUp}` }))
          expect(note()).toBe(WHY)
        })
      })

    it("drops the note once a choice in one of its own fields is made", async () => {
      const user = userEvent.setup()
      drawn({
        _tag: "SignedOut",
        methods: [method("sso", [field("ssoRegion", false, ["a", "b"])], WHY)],
        defaultMethod: "sso",
      })
      await user.selectOptions(input("ssoRegion"), "b")
      expect(note()).toBeUndefined()
    })

    it("keeps the note for a method that gives no field, which can't be used", async () => {
      const github = method("oauth", [], "Sign in with GitHub needs a client.")
      const token = method("pat", [field("token", true)])
      const user = userEvent.setup()
      drawn({ _tag: "SignedOut", methods: [github, token], defaultMethod: "pat" })
      await user.type(input("token"), "typed")
      await user.click(screen.getByRole("tab", { name: "Method oauth" }))
      expect(
        screen.getByText("Method oauth can't be used: Sign in with GitHub needs a client."),
      ).toBeDefined()
      expect(screen.queryByRole("note")).toBeNull()
      expect(screen.queryByRole("button", { name: "Authenticate" })).toBeNull()
    })
  })

  it("draws a field's choices as the provider gives them: each label as the text of an option, with its value", () => {
    const CHOICES = [
      { value: "other", label: String.raw`other (active, another account: "ana@example.com")` },
      { value: "", label: "No configuration" },
      { value: "dev", label: "dev" },
    ]
    const gcloud = {
      name: "gcloud",
      label: "gcloud Config",
      fields: [
        {
          name: "configuration",
          label: "gcloud configuration",
          required: false,
          secret: false,
          choices: CHOICES,
        },
      ],
      defaults: {},
    }
    drawn({ _tag: "SignedOut", methods: [gcloud], defaultMethod: "gcloud" })
    const options = Array.from(
      screen.getByLabelText(/^gcloud configuration/).querySelectorAll("option"),
      (option) => [option.value, option.textContent],
    )
    expect(options).toEqual(CHOICES.map(({ value, label }) => [value, label]))
  })

  it("sends what the person typed, the secret as a Redacted, and keeps no secret in the page", async () => {
    const sent = drawn({ _tag: "SignedOut", methods: METHODS, defaultMethod: "credentials" })
    const user = userEvent.setup()
    await user.type(screen.getByLabelText(/Access Key ID/), "AKIAEXAMPLE")
    await user.type(screen.getByLabelText(/^Secret Access Key/), "typed-secret-9c2e")
    await click("Authenticate")
    const [request] = sent
    if (request?._tag !== "ActOnCredential" || request.action._tag !== "SignIn")
      throw new Error(`sent ${JSON.stringify(sent)}`)
    expect(request.action.method).toBe("credentials")
    expect(
      Object.fromEntries(
        Object.entries(request.action.fields).map(([name, value]) => [
          name,
          Redacted.isRedacted(value) ? Redacted.value(value) : "not redacted",
        ]),
      ),
    ).toEqual({
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "typed-secret-9c2e",
      defaultRegion: "eu-west-1",
    })
    expect(screen.getByLabelText(/^Secret Access Key/)).toHaveProperty("value", "")
    expect(document.body.innerHTML).not.toContain("typed-secret-9c2e")
  })

  it("draws a field with a picker as a combobox: its value beside its name, a search over both, a check by the one picked, and signs in with it", async () => {
    const user = userEvent.setup()
    const { none: _none, ...withoutNone } = PICKER
    const regions = {
      ...CREDENTIALS,
      look: {
        help: [],
        fields: { defaultRegion: { placeholder: "Select region...", picker: withoutNone } },
      },
    }
    const sent = drawn({ _tag: "SignedOut", methods: [regions, SSO], defaultMethod: "credentials" })
    const picker = screen.getByRole("combobox", { name: "Default Region" })
    expect([picker.textContent, picker.getAttribute("aria-expanded")]).toEqual([
      "eu-west-1Europe (Ireland)",
      "false",
    ])

    await user.click(picker)
    const search = screen.getByRole("combobox", { name: "Search Default Region" })
    expect(document.activeElement).toBe(search)
    expect(search.getAttribute("placeholder")).toBe("Search regions...")
    const options = () =>
      screen
        .getAllByRole("option")
        .map((option) => [option.textContent, option.getAttribute("aria-checked")])
    expect(options()).toEqual([
      ["us-east-1US East (N. Virginia)", "false"],
      ["us-west-2US West (Oregon)", "false"],
      ["eu-west-1Europe (Ireland)", "true"],
    ])
    const other = screen.getByRole("option", { name: "us-west-2 US West (Oregon)" })
    const still = createEvent.pointerMove(other)
    Object.defineProperties(still, { movementX: { value: 0 }, movementY: { value: 0 } })
    fireEvent(other, still)
    expect(other.getAttribute("aria-selected")).toBe("false")
    await user.type(search, "oregon")
    expect(options()).toEqual([["us-west-2US West (Oregon)", "false"]])
    await user.clear(search)
    await user.type(search, "nowhere")
    expect(screen.queryByRole("option")).toBeNull()
    expect(screen.getByRole("dialog", { name: "Default Region" }).textContent).toContain(
      "No region found.",
    )
    await user.clear(search)
    await user.click(screen.getByRole("option", { name: "us-west-2 US West (Oregon)" }))
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(picker.textContent).toBe("us-west-2US West (Oregon)")

    await user.click(screen.getByRole("tab", { name: "AWS SSO" }))
    await user.click(screen.getByRole("tab", { name: "Static Credentials" }))
    expect(screen.getByRole("combobox", { name: "Default Region" }).textContent).toBe(
      "us-west-2US West (Oregon)",
    )
    await user.type(screen.getByLabelText(/Access Key ID/), "AKIAEXAMPLE")
    await user.type(screen.getByLabelText(/^Secret Access Key/), "typed-secret-9c2e")
    await click("Authenticate")
    const [request] = sent
    if (request?._tag !== "ActOnCredential" || request.action._tag !== "SignIn")
      throw new Error(`sent ${JSON.stringify(sent)}`)
    expect(Object.keys(request.action.fields)).toEqual([
      "accessKeyId",
      "secretAccessKey",
      "defaultRegion",
    ])
    // toEqual can't tell two Redacted values apart: compare what each holds.
    const region = request.action.fields["defaultRegion"]
    expect(region === undefined ? undefined : Redacted.value(region)).toBe("us-west-2")
  })

  it("writes each character a reader doesn't see in a picker's value, name and rows as its code point, where a provider's words or a default holds some, and signs in with the value as it is", async () => {
    const user = userEvent.setup()
    const { none: _none, ...withoutNone } = PICKER
    const hostile = {
      ...withoutNone,
      choices: [
        { value: "a\u202Eb", label: "L\u200Bx" },
        { value: "c", label: "C\u2066" },
      ],
    }
    const regions = {
      ...CREDENTIALS,
      defaults: { defaultRegion: "a\u202Eb" },
      look: {
        help: [],
        fields: { defaultRegion: { placeholder: "Select region...", picker: hostile } },
      },
    }
    drawn({ _tag: "SignedOut", methods: [regions, SSO], defaultMethod: "credentials" })
    const picker = screen.getByRole("combobox", { name: "Default Region" })
    expect(picker.textContent).toBe("aU+202EbLU+200Bx")
    await user.click(picker)
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "aU+202EbLU+200Bx",
      "cCU+2066",
    ])
    expect(
      screen.getAllByRole("option").map((option) => option.getAttribute("aria-label")),
    ).toEqual(["a[U+202E]b L[U+200B]x", "c C[U+2066]"])
    expect(document.body.textContent).not.toMatch(/[\u202E\u200B\u2066]/u)
  })

  it("opens a picker with nothing searched for, whether its last search ended in Escape, a click beside it or a pick", async () => {
    const user = userEvent.setup()
    const { none: _none, ...withoutNone } = PICKER
    const regions = {
      ...CREDENTIALS,
      look: {
        help: [],
        fields: { defaultRegion: { placeholder: "Select region...", picker: withoutNone } },
      },
    }
    drawn({ _tag: "SignedOut", methods: [regions, SSO], defaultMethod: "credentials" })
    const picker = screen.getByRole("combobox", { name: "Default Region" })
    const search = () =>
      screen.getByRole("combobox", { name: "Search Default Region" }) as HTMLInputElement
    const rows = () => screen.queryAllByRole("option").length

    await user.click(picker)
    await user.type(search(), "oregon")
    expect(rows()).toBe(1)
    fireEvent.keyDown(search(), { key: "Escape", isComposing: true })
    expect([search().value, rows()]).toEqual(["oregon", 1])
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(document.activeElement).toBe(picker)
    await user.click(picker)
    expect([search().value, rows()]).toEqual(["", 3])

    await user.type(search(), "oregon")
    await user.click(document.body)
    expect(screen.queryByRole("dialog")).toBeNull()
    await user.click(picker)
    expect([search().value, rows()]).toEqual(["", 3])

    await user.type(search(), "oregon")
    await user.click(screen.getByRole("option", { name: "us-west-2 US West (Oregon)" }))
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(secondClickArrives()).toBe(false)
    await user.click(picker)
    expect([search().value, rows()]).toEqual(["", 3])
  })

  it("offers the picker's row that empties a field while its method has no default, and signs in with the field present and empty once it is", async () => {
    const user = userEvent.setup()
    const regions = {
      name: "key",
      label: "Service Account Key",
      fields: [{ name: "defaultRegion", label: "Default Region", required: false, secret: false }],
      defaults: {},
      look: {
        help: [],
        fields: { defaultRegion: { placeholder: "Select region...", picker: PICKER } },
      },
    }
    const sent = drawn({ _tag: "SignedOut", methods: [regions] })
    const picker = screen.getByRole("combobox", { name: "Default Region (optional)" })
    expect(picker.textContent).toBe("Select region...")
    await user.click(picker)
    expect(screen.queryByRole("option", { name: "No default region" })).toBeNull()
    await user.click(screen.getByRole("option", { name: "us-east-1 US East (N. Virginia)" }))
    await user.click(picker)
    await user.click(screen.getByRole("option", { name: "No default region" }))
    expect(picker.textContent).toBe("Select region...")
    await click("Authenticate")
    const [request] = sent
    if (request?._tag !== "ActOnCredential" || request.action._tag !== "SignIn")
      throw new Error(`sent ${JSON.stringify(sent)}`)
    expect(Object.keys(request.action.fields)).toEqual(["defaultRegion"])
    expect(
      Redacted.value(request.action.fields["defaultRegion"] as Redacted.Redacted<string>),
    ).toBe("")
  })

  it("signs in without a picker's field when the person never touched it", async () => {
    const regions = {
      name: "key",
      label: "Service Account Key",
      fields: [{ name: "defaultRegion", label: "Default Region", required: false, secret: false }],
      defaults: {},
      look: {
        help: [],
        fields: { defaultRegion: { placeholder: "Select region...", picker: PICKER } },
      },
    }
    const sent = drawn({ _tag: "SignedOut", methods: [regions] })
    await click("Authenticate")
    const [request] = sent
    if (request?._tag !== "ActOnCredential" || request.action._tag !== "SignIn")
      throw new Error(`sent ${JSON.stringify(sent)}`)
    expect(request.action.fields).toEqual({})
  })

  describe("a field that lists choices", () => {
    const gcloud = (
      choices: ReadonlyArray<{
        readonly value: string
        readonly label: string
        readonly detail?: string
        readonly unavailable?: string
      }>,
      defaults: Record<string, string> = {},
    ) => ({
      name: "gcloud",
      label: "gcloud Config",
      fields: [
        {
          name: "configuration",
          label: "gcloud configuration",
          required: false,
          secret: false,
          choices,
        },
      ],
      defaults,
    })
    const ACTIVE_FIRST = [
      { value: "dev", label: "dev (active)" },
      { value: "", label: "No configuration" },
      { value: "default", label: "default" },
    ]
    const NONE_FIRST = [
      { value: "", label: "No configuration" },
      { value: "default", label: "default" },
      { value: "dev", label: "dev" },
    ]
    const signedIn = (sent: ReadonlyArray<ViewRequest>) =>
      sent.flatMap((request) =>
        request._tag === "ActOnCredential" && request.action._tag === "SignIn"
          ? [
              Object.fromEntries(
                Object.entries(request.action.fields).map(
                  ([name, value]) => [name, Redacted.value(value)] as const,
                ),
              ),
            ]
          : [],
      )
    const select = () => screen.getByLabelText(/^gcloud configuration/) as HTMLSelectElement
    const closed = () => select().selectedOptions[0]?.textContent

    it("shows the choice an untouched field uses, which is its first, and signs in without the field until the person picks a row", async () => {
      const user = userEvent.setup()
      const sent = drawn({ _tag: "SignedOut", methods: [gcloud(ACTIVE_FIRST)] })
      expect(select().selectedIndex).toBe(0)
      expect(closed()).toBe("dev (active)")
      await click("Authenticate")
      expect(signedIn(sent)).toEqual([{}])
      await user.selectOptions(select(), "No configuration")
      expect(closed()).toBe("No configuration")
      await click("Authenticate")
      await user.selectOptions(select(), "default")
      await click("Authenticate")
      await user.selectOptions(select(), "dev (active)")
      expect(closed()).toBe("dev (active)")
      await click("Authenticate")
      expect(signedIn(sent)).toEqual([
        {},
        { configuration: "" },
        { configuration: "default" },
        { configuration: "dev" },
      ])
    })

    it("signs in with the field present and empty when the provider's row for none is the first, which is what the closed select shows", async () => {
      const user = userEvent.setup()
      const sent = drawn({ _tag: "SignedOut", methods: [gcloud(NONE_FIRST)] })
      expect(Array.from(select().options, (option) => [option.value, option.textContent])).toEqual([
        ["", "No configuration"],
        ["default", "default"],
        ["dev", "dev"],
      ])
      expect(select().selectedIndex).toBe(0)
      expect(closed()).toBe("No configuration")
      await click("Authenticate")
      await user.selectOptions(select(), "default")
      await click("Authenticate")
      await user.selectOptions(select(), "No configuration")
      await click("Authenticate")
      expect(signedIn(sent)).toEqual([
        { configuration: "" },
        { configuration: "default" },
        { configuration: "" },
      ])
    })

    it("shows the configuration a block fills in, though the provider does not list it, and signs in with that one", async () => {
      const sent = drawn({
        _tag: "SignedOut",
        methods: [gcloud(ACTIVE_FIRST, { configuration: "prod" })],
      })
      expect(closed()).toBe("prod")
      await click("Authenticate")
      expect(signedIn(sent)).toEqual([{ configuration: "prod" }])
    })

    it("keeps the row of a configuration a block fills in that the provider does not list, once another is picked, so the person can return to it", async () => {
      const user = userEvent.setup()
      const sent = drawn({
        _tag: "SignedOut",
        methods: [gcloud(ACTIVE_FIRST, { configuration: "prod" })],
      })
      await user.selectOptions(select(), "default")
      expect(Array.from(select().options, (option) => option.textContent)).toContain("prod")
      await user.selectOptions(select(), "prod")
      expect(closed()).toBe("prod")
      await click("Authenticate")
      expect(signedIn(sent)).toEqual([{ configuration: "prod" }])
    })

    it("shows the row a block fills in when the provider lists it, and signs in with it", async () => {
      const sent = drawn({
        _tag: "SignedOut",
        methods: [gcloud(ACTIVE_FIRST, { configuration: "default" })],
      })
      expect(closed()).toBe("default")
      await click("Authenticate")
      expect(signedIn(sent)).toEqual([{ configuration: "default" }])
    })

    it("offers None for an optional field whose provider lists no empty choice, and leaves the field out for it", async () => {
      const user = userEvent.setup()
      const sent = drawn({
        _tag: "SignedOut",
        methods: [
          gcloud([
            { value: "default", label: "default" },
            { value: "dev", label: "dev" },
          ]),
        ],
      })
      expect(Array.from(select().options, (option) => option.textContent)).toEqual([
        "None",
        "default",
        "dev",
      ])
      expect(closed()).toBe("None")
      await click("Authenticate")
      await user.selectOptions(select(), "dev")
      await click("Authenticate")
      await user.selectOptions(select(), "None")
      await click("Authenticate")
      expect(signedIn(sent)).toEqual([{}, { configuration: "dev" }, {}])
    })

    it("shows two masked choices as two rows, and signs in with the one picked", async () => {
      const user = userEvent.setup()
      const rows = ["<redacted> (1)", "<redacted> (2)"]
      const sent = drawn({
        _tag: "SignedOut",
        methods: [gcloud(rows.map((value) => ({ value, label: value })))],
      })
      expect(Array.from(select().options, (option) => option.textContent)).toEqual([
        "None",
        ...rows,
      ])
      for (const row of rows) {
        await user.selectOptions(select(), row)
        await click("Authenticate")
      }
      expect(signedIn(sent)).toEqual(rows.map((configuration) => ({ configuration })))
    })

    it("signs in with the first choice of a required field, which the select shows, with one choice to pick", async () => {
      const profile = {
        name: "profile",
        label: "Local Profile",
        fields: [
          {
            name: "profile",
            label: "Profile",
            required: true,
            secret: false,
            choices: [{ value: "dev", label: "dev" }],
          },
        ],
        defaults: {},
      }
      const sent = drawn({ _tag: "SignedOut", methods: [profile] })
      expect(screen.getByLabelText(/^Profile/)).toHaveProperty("value", "dev")
      expect(screen.getByRole("button", { name: "Authenticate" })).toHaveProperty("disabled", false)
      await click("Authenticate")
      expect(signedIn(sent)).toEqual([{ profile: "dev" }])
    })

    const OPS = 'Set up for another account: "ops@example.com"'
    const DETAILED = [
      { value: "dev", label: "dev (active)", detail: "Project acme-dev · us-central1" },
      { value: "", label: "No configuration" },
      { value: "prod", label: "prod", detail: "Project acme-prod", unavailable: OPS },
      { value: "stage", label: "stage", detail: "Project acme-staging-dev" },
    ]
    const list = () => screen.getByRole("combobox", { name: /^gcloud configuration/ })
    const search = () =>
      screen.getByRole("combobox", { name: "Search gcloud configuration" }) as HTMLInputElement
    const names = () =>
      screen.queryAllByRole("option").map((option) => option.getAttribute("aria-label"))
    const described = () =>
      (list().getAttribute("aria-describedby")?.split(" ") ?? []).map(
        (id) => document.getElementById(id)?.textContent,
      )
    const lines = (option: Element) =>
      Array.from(option.querySelectorAll(":scope > span > span"), (line) => line.textContent)

    it.each(["detail", "unavailable"] as const)(
      "draws one whose choices have a %s as a combobox that opens a list with a search",
      async (text) => {
        drawn({
          _tag: "SignedOut",
          methods: [
            gcloud([
              { value: "dev", label: "dev" },
              { value: "prod", label: "prod", [text]: "more" },
            ]),
          ],
          defaultMethod: "gcloud",
        })
        expect(list().tagName).toBe("BUTTON")
        await userEvent.setup().click(list())
        expect(search().getAttribute("placeholder")).toBe("Search…")
        expect(names()).toEqual(["None", "dev", "prod, more"])
      },
    )

    it("shows each row's label, detail and reason on lines of their own, after the rows a select would add, and the picked row's label and detail when closed, and signs in with a filled-in one the machine lacks", async () => {
      const user = userEvent.setup()
      const sent = drawn({
        _tag: "SignedOut",
        methods: [gcloud(DETAILED.slice(2), { configuration: "gone" })],
        defaultMethod: "gcloud",
      })
      expect(list().textContent).toBe("gone")
      await click("Authenticate")
      expect(signedIn(sent)).toEqual([{ configuration: "gone" }])
      await user.click(list())
      expect(names()).toEqual([
        "gone",
        "None",
        `prod, Project acme-prod, ${OPS}`,
        "stage, Project acme-staging-dev",
      ])
      expect(screen.getAllByRole("option").map(lines)).toEqual([
        ["gone"],
        ["None"],
        ["prod", "Project acme-prod", OPS],
        ["stage", "Project acme-staging-dev"],
      ])
      await user.click(screen.getByRole("option", { name: /^stage/ }))
      expect(screen.queryByRole("dialog")).toBeNull()
      expect(list().textContent).toBe("stageProject acme-staging-dev")
    })

    it("leaves only the rows whose label, detail or reason holds what is typed, in their order, and says when none does", async () => {
      const user = userEvent.setup()
      drawn({ _tag: "SignedOut", methods: [gcloud(DETAILED)], defaultMethod: "gcloud" })
      await user.click(list())
      const found = async (typed: string) => {
        await user.clear(search())
        await user.type(search(), typed)
        return screen.queryAllByRole("option").map((option) => lines(option)[0])
      }
      expect(await found("acme-de")).toEqual(["dev (active)"])
      expect(await found("ACME-")).toEqual(["dev (active)", "prod", "stage"])
      expect(await found("ops@ex")).toEqual(["prod"])
      expect(await found(" (active) ")).toEqual(["dev (active)"])
      expect(await found("configuration")).toEqual(["No configuration"])
      expect(await found("nowhere")).toEqual([])
      expect(screen.getByRole("dialog").textContent).toContain("Nothing matches.")
    })

    it("checks the first row alone in a list opened with nothing typed and nothing picked", async () => {
      drawn({ _tag: "SignedOut", methods: [gcloud(DETAILED)], defaultMethod: "gcloud" })
      await userEvent.setup().click(list())
      const rows = screen.getAllByRole("option")
      expect(rows.map((row) => row.getAttribute("aria-checked"))).toEqual(
        rows.map((_, at) => String(at === 0)),
      )
    })

    it("finds a row by its value where its label doesn't hold it", async () => {
      const user = userEvent.setup()
      drawn({
        _tag: "SignedOut",
        methods: [
          gcloud([
            { value: "a1", label: "Alpha", detail: "d" },
            { value: "b2", label: "Beta" },
          ]),
        ],
        defaultMethod: "gcloud",
      })
      await user.click(list())
      await user.type(search(), "b2")
      expect(names()).toEqual(["Beta"])
    })

    it("signs in without an untouched field whose first row is a configuration, and with it empty where the first is No configuration", async () => {
      const [dev, none] = DETAILED as [(typeof DETAILED)[number], (typeof DETAILED)[number]]
      for (const [choices, sends] of [
        [[dev, none], {}],
        [[none, dev], { configuration: "" }],
      ] as const) {
        const sent = drawn({
          _tag: "SignedOut",
          methods: [gcloud(choices)],
          defaultMethod: "gcloud",
        })
        await click("Authenticate")
        expect(signedIn(sent)).toEqual([sends])
        cleanup()
      }
    })

    it("picks No configuration with the arrow keys and Enter, after another row", async () => {
      const user = userEvent.setup()
      const sent = drawn({
        _tag: "SignedOut",
        methods: [gcloud(DETAILED)],
        defaultMethod: "gcloud",
      })
      await user.click(list())
      await user.click(screen.getByRole("option", { name: /^stage/ }))
      await user.click(list())
      await user.keyboard("{Home}{ArrowDown}{Enter}")
      expect(screen.queryByRole("dialog")).toBeNull()
      expect(list().textContent).toBe("No configuration")
      await click("Authenticate")
      expect(signedIn(sent)).toEqual([{ configuration: "" }])
    })

    it("picks a row marked with a reason, shows the reason under the field and gives it, beside the field's help, as the field's description", async () => {
      const user = userEvent.setup()
      const method = {
        ...gcloud(DETAILED),
        look: {
          help: [],
          fields: {
            configuration: {
              help: { type: "root", children: [{ type: "text", value: "As gcloud lists them." }] },
            },
          },
        },
      }
      const sent = drawn({ _tag: "SignedOut", methods: [method], defaultMethod: "gcloud" })
      expect(described()).toEqual(["As gcloud lists them."])
      await user.click(list())
      await user.click(screen.getByRole("option", { name: /^prod/ }))
      expect(described()).toEqual([OPS, "As gcloud lists them."])
      expect(screen.getByText(OPS).tagName).toBe("P")
      await click("Authenticate")
      expect(signedIn(sent)).toEqual([{ configuration: "prod" }])
      await user.click(list())
      await user.click(screen.getByRole("option", { name: /^dev/ }))
      expect(described()).toEqual(["As gcloud lists them."])
      expect(screen.queryByText(OPS)).toBeNull()
    })

    it("keeps a picked row picked over a change of tab", async () => {
      const user = userEvent.setup()
      const sent = drawn({
        _tag: "SignedOut",
        methods: [gcloud(DETAILED), SSO],
        defaultMethod: "gcloud",
      })
      await user.click(list())
      await user.click(screen.getByRole("option", { name: /^stage/ }))
      await user.click(screen.getByRole("tab", { name: "AWS SSO" }))
      await user.click(screen.getByRole("tab", { name: "gcloud Config" }))
      expect(list().textContent).toBe("stageProject acme-staging-dev")
      await click("Authenticate")
      expect(signedIn(sent)).toEqual([{ configuration: "stage" }])
    })

    it("shows the first row, and signs in with it, once a new reading no longer holds the picked one", async () => {
      const user = userEvent.setup()
      const read = (choices: typeof DETAILED) => ({
        _tag: "SignedOut",
        methods: [gcloud(choices)],
        defaultMethod: "gcloud",
      })
      const { sent, move } = lived(read(DETAILED))
      await user.click(list())
      await user.click(screen.getByRole("option", { name: /^stage/ }))
      move(read(DETAILED.slice(0, 3)))
      expect(list().textContent).toBe("dev (active)Project acme-dev · us-central1")
      await click("Authenticate")
      expect(signedIn(sent)).toEqual([{ configuration: "dev" }])
    })

    it("writes each character a reader doesn't see in a label, a detail and a reason as its code point, in the list, the closed control and under it", async () => {
      const user = userEvent.setup()
      drawn({
        _tag: "SignedOut",
        methods: [
          gcloud([{ value: "p", label: "L\u200B", detail: "D\u202E", unavailable: "R\u2066" }]),
        ],
        defaultMethod: "gcloud",
      })
      expect(list().textContent).toBe("None")
      await user.click(list())
      expect(screen.getAllByRole("option").map(lines).at(-1)).toEqual([
        "LU+200B",
        "DU+202E",
        "RU+2066",
      ])
      expect(names().at(-1)).toBe("L[U+200B], D[U+202E], R[U+2066]")
      await user.click(screen.getByRole("option", { name: /^L/ }))
      expect(list().textContent).toBe("LU+200BDU+202E")
      expect(described()).toEqual(["RU+2066"])
      expect(document.body.textContent).not.toMatch(/[\u200B\u202E\u2066]/u)
    })

    it("moves over its rows with the arrow keys, Home and End, tells a screen reader which one it is on, and Escape leaves the picked row", async () => {
      const user = userEvent.setup()
      const sent = drawn({
        _tag: "SignedOut",
        methods: [gcloud(DETAILED)],
        defaultMethod: "gcloud",
      })
      list().focus()
      await user.keyboard("{Enter}")
      const on = () => {
        const row = document.getElementById(search().getAttribute("aria-activedescendant") ?? "")
        expect(row?.getAttribute("aria-selected")).toBe("true")
        return row?.getAttribute("aria-label")
      }
      const steps: Array<string | null | undefined> = []
      for (const key of ["{End}", "{ArrowUp}", "{Home}", "{ArrowDown}"]) {
        await user.keyboard(key)
        steps.push(on())
      }
      expect(steps).toEqual([
        "stage, Project acme-staging-dev",
        `prod, Project acme-prod, ${OPS}`,
        "dev (active), Project acme-dev · us-central1",
        "No configuration",
      ])
      await user.keyboard("staging")
      expect(names()).toEqual(["stage, Project acme-staging-dev"])
      await user.keyboard("{Escape}")
      expect(screen.queryByRole("dialog")).toBeNull()
      expect(document.activeElement).toBe(list())
      expect(list().textContent).toBe("dev (active)Project acme-dev · us-central1")
      expect(sent).toEqual([])
    })

    it("doesn't sign in on Enter in the search, with a row found or none", async () => {
      const user = userEvent.setup()
      const sent = drawn({
        _tag: "SignedOut",
        methods: [gcloud(DETAILED)],
        defaultMethod: "gcloud",
      })
      await user.click(list())
      await user.type(search(), "nowhere{Enter}")
      expect(screen.getByRole("dialog").textContent).toContain("Nothing matches.")
      await user.clear(search())
      await user.type(search(), "staging{Enter}")
      expect(screen.queryByRole("dialog")).toBeNull()
      expect(list().textContent).toBe("stageProject acme-staging-dev")
      expect(sent).toEqual([])
    })

    it("tells apart two rows that read alike, and takes a search's quotes and brackets as they are", async () => {
      const user = userEvent.setup()
      const sent = drawn({
        _tag: "SignedOut",
        methods: [
          gcloud([
            { value: "a", label: "same", detail: "Project p" },
            { value: "b", label: "same", detail: "Project p" },
            { value: 'q"[.*]\\', label: 'q"[.*]\\', detail: "Project p" },
          ]),
        ],
        defaultMethod: "gcloud",
      })
      await user.click(list())
      await user.click(screen.getAllByRole("option", { name: "same, Project p" })[1] as HTMLElement)
      await user.click(list())
      expect(
        screen.getAllByRole("option").map((option) => option.getAttribute("aria-checked")),
      ).toEqual(["false", "false", "true", "false"])
      await user.type(search(), ".*")
      expect(names()).toEqual(['q"[.*]\\, Project p'])
      await user.clear(search())
      await user.type(search(), '"[[.')
      await user.keyboard("{Enter}")
      await click("Authenticate")
      expect(signedIn(sent)).toEqual([{ configuration: 'q"[.*]\\' }])
    })

    it("keeps a picked row picked over a sign-in that is refused", async () => {
      const user = userEvent.setup()
      const form = { _tag: "SignedOut", methods: [gcloud(DETAILED)], defaultMethod: "gcloud" }
      const { sent, move } = lived(form)
      await user.click(list())
      await user.click(screen.getByRole("option", { name: /^prod/ }))
      await click("Authenticate")
      move({ _tag: "SigningIn", method: "gcloud", waiting: false })
      move({
        ...form,
        lastError: { _tag: "CredentialError", kind: "notSignedIn", message: "Refused." },
      })
      expect(list().textContent).toBe("prodProject acme-prod")
      expect(described()).toEqual([OPS])
      await click("Authenticate")
      expect(signedIn(sent)).toEqual([{ configuration: "prod" }, { configuration: "prod" }])
    })
  })

  describe("a list with a search", () => {
    type Kind = "picker" | "choices"
    const DEEP = [
      { value: "dev", label: "dev" },
      { value: "", label: "No configuration" },
      { value: "prod", label: "prod" },
      { value: "stage", label: "stage", detail: "d" },
    ]
    const method = (kind: Kind, value: string | undefined) =>
      kind === "picker"
        ? {
            ...CREDENTIALS,
            fields: CREDENTIALS.fields.filter((field) => field.name === "defaultRegion"),
            defaults: value === undefined ? {} : { defaultRegion: value },
            look: {
              help: [],
              fields: { defaultRegion: { placeholder: "Select region...", picker: PICKER } },
            },
          }
        : {
            name: "gcloud",
            label: "gcloud Config",
            fields: [
              {
                name: "configuration",
                label: "gcloud configuration",
                required: false,
                secret: false,
                choices: DEEP,
              },
            ],
            defaults: value === undefined ? {} : { configuration: value },
          }
    const opened = (kind: Kind, value?: string) => {
      const sent = drawn({ _tag: "SignedOut", methods: [method(kind, value)] })
      const field = screen.getByRole("combobox", {
        name: kind === "picker" ? /^Default Region/ : /^gcloud configuration/,
      })
      return { sent, field }
    }
    const searching = () => screen.getByRole("combobox", { name: /^Search / })
    const highlighted = () =>
      screen
        .queryAllByRole("option", { selected: true })
        .map((option) => option.getAttribute("aria-label"))
    const named = () => {
      const id = searching().getAttribute("aria-activedescendant") ?? ""
      return document.getElementById(id)?.getAttribute("aria-label")
    }
    const sentFields = async (sent: ReadonlyArray<ViewRequest>) => {
      await click("Authenticate")
      const [request] = sent
      if (request?._tag !== "ActOnCredential" || request.action._tag !== "SignIn")
        throw new Error("No sign-in was sent.")
      return Object.fromEntries(
        Object.entries(request.action.fields).map(([name, field]) => [name, Redacted.value(field)]),
      )
    }

    it.each([
      ["picker", "its first row", "us-east-1", ["us-east-1 US East (N. Virginia)"]],
      ["picker", "a row further down", "eu-west-1", ["eu-west-1 Europe (Ireland)"]],
      ["picker", "nothing", undefined, []],
      ["picker", "a value no row has", "ap-nowhere-9", []],
      ["choices", "its first row", undefined, ["dev"]],
      ["choices", "a row further down", "stage", ["stage, d"]],
    ] as const)(
      "%s with %s picked highlights that on opening, and Enter changes nothing",
      async (kind, _case, value, expected) => {
        const user = userEvent.setup()
        const { sent, field } = opened(kind, value)
        const before = field.textContent
        await user.click(field)
        expect(highlighted()).toEqual([...expected])
        await user.keyboard("{Enter}")
        expect(field.textContent).toBe(before)
        expect(screen.queryByRole("dialog") === null).toBe(expected.length > 0)
        await user.keyboard("{Escape}")
        const name = kind === "picker" ? "defaultRegion" : "configuration"
        expect((await sentFields(sent))[name]).toBe(
          kind === "picker" || value !== undefined ? value : undefined,
        )
      },
    )

    it.each([
      ["picker", "eu-west-1", "eu-west-1 Europe (Ireland)"],
      ["choices", "stage", "stage, d"],
    ] as const)(
      "%s opens on ArrowDown, its picked row highlighted, without scrolling the page",
      async (kind, value, row) => {
        const { field } = opened(kind, value)
        field.focus()
        const press = createEvent.keyDown(field, { key: "ArrowDown" })
        await inReact(async () => {
          fireEvent(field, press)
        })
        expect(press.defaultPrevented).toBe(true)
        expect(highlighted()).toEqual([row])
      },
    )

    it.each([
      ["picker", "eu-west-1", "us"],
      ["choices", "stage", "d"],
    ] as const)(
      "%s picks the first match on Enter once something is typed",
      async (kind, value, typed) => {
        const user = userEvent.setup()
        const { field } = opened(kind, value)
        await user.click(field)
        await user.type(searching(), typed)
        const first = screen.getAllByRole("option")[0] as HTMLElement
        const text = first.textContent
        expect(first.getAttribute("aria-selected")).toBe("true")
        await user.keyboard("{Enter}")
        expect(field.textContent).toBe(text)
      },
    )

    it("ranks the rows afresh for a search replaced whole at once, and Enter picks the first", async () => {
      const choices = [
        { value: "eu-central-1", label: "Europe (Frankfurt)" },
        { value: "ap-south-1", label: "Asia Pacific (Mumbai), peered with eu-west" },
        { value: "eu-west-1", label: "Europe (Ireland)" },
      ]
      const look = { help: [], fields: { defaultRegion: { picker: { ...PICKER, choices } } } }
      drawn({ _tag: "SignedOut", methods: [{ ...CREDENTIALS, defaults: {}, look }] })
      const field = screen.getByRole("combobox", { name: /^Default Region/ })
      const user = userEvent.setup()
      await user.click(field)
      await user.type(searching(), "frank")
      await inReact(async () => {
        fireEvent.change(searching(), { target: { value: "eu-west" } })
      })
      const [first] = screen.getAllByRole("option")
      expect(first?.getAttribute("aria-label")).toBe("eu-west-1 Europe (Ireland)")
      expect(first?.getAttribute("aria-selected")).toBe("true")
      await user.keyboard("{Enter}")
      expect(field.textContent).toBe("eu-west-1Europe (Ireland)")
    })

    it.each(["picker", "choices"] as const)(
      "%s says that nothing matches in a status line that is there from the start",
      async (kind) => {
        const user = userEvent.setup()
        await user.click(opened(kind).field)
        const status = within(screen.getByRole("dialog")).getByRole("status")
        expect(status.textContent).toBe("")
        await user.type(searching(), "zzzz")
        expect(within(screen.getByRole("dialog")).getByRole("status")).toBe(status)
        expect(status.textContent).toBe(kind === "picker" ? "No region found." : "Nothing matches.")
        await user.clear(searching())
        expect(status.textContent).toBe("")
      },
    )

    it.each([
      ["picker", "eu-west-1", "us"],
      ["choices", "stage", "d"],
    ] as const)(
      "%s names the highlighted row to the search field, on opening and as it changes",
      async (kind, value, typed) => {
        const user = userEvent.setup()
        await user.click(opened(kind, value).field)
        const same = () => {
          expect(highlighted()).toHaveLength(1)
          expect(named()).toBe(highlighted()[0])
        }
        same()
        await user.type(searching(), typed)
        same()
        await user.clear(searching())
        same()
        const before = named()
        await user.keyboard("{ArrowDown}")
        expect(named()).not.toBe(before)
        same()
        await user.type(searching(), "zzzz")
        expect(searching().getAttribute("aria-activedescendant")).toBeFalsy()
      },
    )

    it.each([
      ["picker", "top", 0, "250px"],
      ["choices", "top", 0, "250px"],
      ["picker", "bottom", 0, ""],
      ["picker", "top", -40, ""],
    ] as const)(
      "%s open on the %s with its top at %p holds its height at %p while one types, until it closes",
      async (kind, side, top, held) => {
        const user = userEvent.setup()
        const { field } = opened(kind)
        await user.click(field)
        const open = screen.getByRole("dialog")
        open.dataset["side"] = side
        open.getBoundingClientRect = () => new DOMRect(0, top, 400, 250)
        await user.type(searching(), "s")
        expect(open.style.height).toBe(held)
        await user.keyboard("{Escape}")
        await user.click(field)
        expect(screen.getByRole("dialog").style.height).toBe("")
      },
    )
  })

  it("names its button Authenticate, or the method's own words, and keeps it off until each required field and one field of each oneOf group holds a value", async () => {
    const user = userEvent.setup()
    const block = lived({ _tag: "SignedOut", methods: [CREDENTIALS], defaultMethod: "credentials" })
    const button = () => screen.getByRole("button", { name: "Authenticate" })
    expect(button()).toHaveProperty("disabled", true)
    await user.type(screen.getByLabelText(/Access Key ID/), "AKIAEXAMPLE")
    expect(button()).toHaveProperty("disabled", true)
    await user.type(screen.getByLabelText(/^Secret Access Key/), "typed-secret-9c2e")
    expect(button()).toHaveProperty("disabled", false)
    await user.clear(screen.getByLabelText(/Access Key ID/))
    expect(button()).toHaveProperty("disabled", true)
    cleanup()
    lived({ _tag: "SignedOut", methods: [SSO], defaultMethod: "sso" })
    expect(button()).toHaveProperty("disabled", false)
    cleanup()
    const principal = {
      name: "service_principal",
      label: "Service Principal",
      fields: [
        { name: "clientId", label: "Client ID", required: true, secret: false },
        { name: "clientSecret", label: "Client Secret", required: false, secret: true },
        { name: "certificate", label: "Certificate", required: false, secret: false },
      ],
      oneOf: [["clientSecret", "certificate"]],
      defaults: {},
      look: { submit: "Sign in", help: [], fields: {} },
    }
    lived({ _tag: "SignedOut", methods: [principal] })
    const signIn = () => screen.getByRole("button", { name: "Sign in" })
    await user.type(screen.getByLabelText(/Client ID/), "00000000")
    expect(signIn()).toHaveProperty("disabled", true)
    await user.type(screen.getByLabelText("Certificate"), "/tmp/sp.pem")
    expect(signIn()).toHaveProperty("disabled", false)
    expect(block.sent).toEqual([])
  })

  it("says it found no login beside Check again, draws each tab's icon, and the chosen method's words under the tabs", () => {
    const keys = {
      ...CREDENTIALS,
      look: {
        icon: "key-round",
        description: {
          type: "root",
          children: [
            {
              type: "paragraph",
              children: [
                { type: "text", value: "Signs in with " },
                { type: "strong", children: [{ type: "text", value: "access keys" }] },
                { type: "text", value: "." },
              ],
            },
          ],
        },
        help: [],
        fields: {},
      },
    }
    lived({
      _tag: "SignedOut",
      methods: [keys, SSO],
      defaultMethod: "credentials",
      nothingFound: true,
    })
    const check = screen.getByRole("button", { name: "Check again" })
    expect(check.parentElement?.textContent).toBe(
      "No existing credentials found. Sign in below.Check again",
    )
    expect(
      screen.getByRole("tab", { name: "Static Credentials" }).querySelector("svg.lucide-key-round"),
    ).not.toBeNull()
    expect(screen.getByRole("tab", { name: "AWS SSO" }).querySelector("svg")).toBeNull()
    const panel = screen.getByRole("tabpanel")
    expect(panel.firstElementChild?.textContent).toBe("Signs in with access keys.")
    expect(panel.querySelector("strong")?.textContent).toBe("access keys")
    cleanup()
    lived({ _tag: "SignedOut", methods: [SSO] })
    expect(screen.getByRole("button", { name: "Check again" }).parentElement?.textContent).toBe(
      "Check again",
    )
    expect(screen.getByRole("tabpanel").firstElementChild?.tagName).toBe("DIV")
  })

  it("gives each field the placeholder and help line its block gives, and the method's questions as disclosures", async () => {
    const words = (...children: ReadonlyArray<Record<string, unknown>>) => ({
      type: "root",
      children: [{ type: "paragraph", children }],
    })
    const keys = {
      ...CREDENTIALS,
      look: {
        help: [
          {
            question: "Where are my keys?",
            answer: {
              type: "root",
              children: [
                {
                  type: "list",
                  ordered: true,
                  children: [
                    {
                      type: "listItem",
                      children: [
                        {
                          type: "paragraph",
                          children: [{ type: "text", value: "Open the console." }],
                        },
                      ],
                    },
                    {
                      type: "listItem",
                      children: [
                        { type: "paragraph", children: [{ type: "text", value: "Create a key." }] },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        ],
        fields: {
          accessKeyId: { placeholder: "AKIAIOSFODNN7EXAMPLE" },
          secretAccessKey: { placeholder: "wJalrEXAMPLEKEY" },
          defaultRegion: {
            help: words(
              { type: "text", value: "Sets " },
              { type: "inlineCode", value: "AWS_REGION" },
              { type: "text", value: "." },
            ),
          },
        },
      },
    }
    lived({ _tag: "SignedOut", methods: [keys] })
    const key = screen.getByLabelText(/Access Key ID/)
    expect(key.getAttribute("placeholder")).toBe("AKIAIOSFODNN7EXAMPLE")
    expect(screen.getByLabelText(/^Secret Access Key/).getAttribute("placeholder")).toBe(
      "wJalrEXAMPLEKEY",
    )
    expect(key.getAttribute("aria-describedby")).toBeNull()
    const region = screen.getByLabelText(/Default Region/)
    expect(region.getAttribute("placeholder")).toBeNull()
    const help = document.getElementById(region.getAttribute("aria-describedby") ?? "")
    expect(help?.textContent).toBe("Sets AWS_REGION.")
    expect(help?.querySelector("code")?.textContent).toBe("AWS_REGION")
    const question = screen.getByText("Where are my keys?")
    expect(question.tagName).toBe("SUMMARY")
    const disclosure = question.closest("details")
    expect(disclosure?.open).toBe(false)
    await userEvent.setup().click(question)
    expect(disclosure?.open).toBe(true)
    expect(
      [...(disclosure?.querySelectorAll("ol > li") ?? [])].map((item) => item.textContent),
    ).toEqual(["Open the console.", "Create a key."])
  })

  describe("a field that takes a path", () => {
    const SERVICE_ACCOUNT = {
      name: "service_account",
      label: "Service Account Key",
      fields: [
        { name: "key", label: "Service account key (JSON)", required: false, secret: true },
        { name: "keyFile", label: "Key file", required: false, secret: false },
        { name: "project", label: "Project ID", required: false, secret: false },
      ],
      oneOf: [["key", "keyFile"]],
      defaults: {},
      look: {
        help: [],
        fields: {
          keyFile: { placeholder: "/path/to/key.json", browse: { kind: "file" } },
          key: { placeholder: "Paste the key JSON" },
        },
      },
    }
    const SIGNED_OUT = { _tag: "SignedOut", methods: [SERVICE_ACCOUNT] }

    it("has a Browse… beside its box, asks for a file, and enters the path picked as if it were typed, which the sign-in then sends", async () => {
      const asked: PathBrowse[] = []
      const { sent } = lived(
        SIGNED_OUT,
        () => undefined,
        (browse) =>
          Effect.sync(() => {
            asked.push(browse)
            return { _tag: "Picked", text: "/Users/me/Downloads/key.json" } as const
          }),
      )
      expect(screen.getByRole("button", { name: "Authenticate" })).toHaveProperty("disabled", true)
      await click("Browse for Key file")
      expect(asked).toEqual([{ kind: "file" }])
      expect(screen.getByLabelText(/^Key file/)).toHaveProperty(
        "value",
        "/Users/me/Downloads/key.json",
      )
      expect(screen.getByRole("button", { name: "Authenticate" })).toHaveProperty("disabled", false)
      await click("Authenticate")
      const [request] = sent
      if (request?._tag !== "ActOnCredential" || request.action._tag !== "SignIn")
        throw new Error(`sent ${JSON.stringify(sent)}`)
      expect(request.action.fields).toEqual({
        keyFile: Redacted.make("/Users/me/Downloads/key.json"),
      })
    })

    it("keeps the path it had when the person cancels the dialog, and says why none came when the dialog failed", async () => {
      let answer: PathPicked = { _tag: "Cancelled" }
      lived(
        SIGNED_OUT,
        () => undefined,
        () => Effect.sync(() => answer),
      )
      await userEvent.setup().type(screen.getByLabelText(/^Key file/), "/old/key.json")
      await click("Browse for Key file")
      expect(screen.getByLabelText(/^Key file/)).toHaveProperty("value", "/old/key.json")
      expect(screen.queryByRole("alert")).toBeNull()
      answer = { _tag: "Failed", said: "The dialog could not be shown." }
      await click("Browse for Key file")
      expect(screen.getByRole("alert").textContent).toBe("The dialog could not be shown.")
      expect(screen.getByLabelText(/^Key file/)).toHaveProperty("value", "/old/key.json")
      answer = { _tag: "Picked", text: "/new/key.json" }
      await click("Browse for Key file")
      expect(screen.queryByRole("alert")).toBeNull()
      expect(screen.getByLabelText(/^Key file/)).toHaveProperty("value", "/new/key.json")
    })

    it("asks for no second dialog while the first shows, and draws a Browse… for no other field", async () => {
      let finish: (() => void) | undefined
      lived(
        SIGNED_OUT,
        () => undefined,
        () =>
          Effect.callback<PathPicked>((resume) => {
            finish = () => resume(Effect.succeed({ _tag: "Cancelled" }))
          }),
      )
      await click("Browse for Key file")
      expect(screen.getByRole("button", { name: "Browse for Key file" })).toHaveProperty(
        "disabled",
        true,
      )
      await inReact(async () => finish?.())
      expect(screen.getByRole("button", { name: "Browse for Key file" })).toHaveProperty(
        "disabled",
        false,
      )
      expect(
        screen.getAllByRole("button", { name: /^Browse/ }).map((button) => button.textContent),
      ).toEqual(["Browse…"])
    })
  })

  it("draws every sign-in button and the found-login button in the info pair, and a help answer in muted-foreground, each at 4.5:1 (theme.test.ts)", () => {
    const signIns = [CREDENTIALS, SSO].map((method) => {
      cleanup()
      lived({ _tag: "SignedOut", methods: [method] })
      return screen.getByRole("button", { name: "Authenticate" }).className
    })
    cleanup()
    lived({ _tag: "Found", identity: IDENTITY, source: "env" })
    const found = screen.getByRole("button", { name: "Use this login" }).className
    for (const classes of [...signIns, found]) {
      expect(classes.split(" ")).toEqual(
        expect.arrayContaining(["bg-info", "text-info-foreground"]),
      )
      // A hover that lightens the fill reads at 4.14:1 in light.
      expect(classes).not.toMatch(/bg-warning|text-white|hover:bg-info\//)
    }
    const answer = /\.auth-help > div \{\s*@apply ([^;]+);/.exec(
      readFileSync(new URL("./app.css", import.meta.url), "utf8"),
    )?.[1]
    expect(answer?.split(" ")).toEqual(
      expect.arrayContaining(["bg-muted", "text-muted-foreground"]),
    )
  })

  it("draws the chosen tab's words in the amber that reads at 4.5:1 on a sign-in block (theme.test.ts), not the brighter one", () => {
    lived({ _tag: "SignedOut", methods: METHODS })
    expect(
      screen.getByRole("tab", { name: "Static Credentials" }).getAttribute("aria-selected"),
    ).toBe("true")
    const chosen = /\.auth-tabs \[aria-selected="true"\] \{\s*@apply ([^;]+);/.exec(
      readFileSync(new URL("./app.css", import.meta.url), "utf8"),
    )?.[1]
    const classes = chosen?.split(" ") ?? []
    expect(classes).toEqual(
      expect.arrayContaining(["text-warning-foreground", "hover:text-warning-foreground"]),
    )
    // text-warning reads at 2.55:1 on the block's amber in light.
    expect(classes).not.toContain("text-warning")
  })

  it("draws an unselected tab's words in muted-foreground, which reads at 4.5:1 on a sign-in block (theme.test.ts)", () => {
    lived({ _tag: "SignedOut", methods: METHODS })
    expect(screen.getByRole("tab", { name: "Local Profile" }).getAttribute("aria-selected")).toBe(
      "false",
    )
    const tab = /\.auth-tabs \[role="tab"\] \{\s*@apply ([^;]+);/.exec(
      readFileSync(new URL("./app.css", import.meta.url), "utf8"),
    )?.[1]
    const classes = tab?.split(" ") ?? []
    expect(classes).toEqual(
      expect.arrayContaining(["text-muted-foreground", "hover:text-foreground"]),
    )
  })

  it("shows a secret field's text while the person asks, with an eye button beside it, a toggle that sends nothing", async () => {
    const user = userEvent.setup()
    const block = lived({ _tag: "SignedOut", methods: [CREDENTIALS] })
    const secret = screen.getByLabelText(/^Secret Access Key/) as HTMLInputElement
    const eye = screen.getByRole("button", { name: "Show Secret Access Key" })
    await user.type(secret, "typed-secret-9c2e")
    expect([secret.type, eye.getAttribute("aria-pressed")]).toEqual(["password", "false"])
    await user.click(eye)
    expect([secret.type, eye.getAttribute("aria-pressed")]).toEqual(["text", "true"])
    expect(secret.value).toBe("typed-secret-9c2e")
    await user.click(eye)
    expect([secret.type, eye.getAttribute("aria-pressed")]).toEqual(["password", "false"])
    expect(screen.queryByRole("button", { name: /Access Key ID/ })).toBeNull()
    expect(block.sent).toEqual([])
  })

  it("forgets a secret it sent: its box is empty, and the button off until the person types one again", async () => {
    const user = userEvent.setup()
    const block = lived({ _tag: "SignedOut", methods: [CREDENTIALS] })
    const button = () => screen.getByRole("button", { name: "Authenticate" })
    await user.type(screen.getByLabelText(/^Access Key ID/), "AKIAEXAMPLE")
    await user.type(screen.getByLabelText(/^Secret Access Key/), "typed-secret-9c2e")
    await user.click(button())
    expect(actions(block.sent)).toEqual(["SignIn"])
    expect(screen.getByLabelText(/^Secret Access Key/)).toHaveProperty("value", "")
    expect(button()).toHaveProperty("disabled", true)
    await user.type(screen.getByLabelText(/^Secret Access Key/), "x")
    expect(button()).toHaveProperty("disabled", false)
  })

  it("asks the browser to fill or keep nothing in a secret field, as in any field of its own", () => {
    lived({ _tag: "SignedOut", methods: [CREDENTIALS] })
    expect(screen.getByLabelText(/^Secret Access Key/).getAttribute("autocomplete")).toBe("off")
  })

  it("hides a secret field again once it is sent, so the next secret typed doesn't show", async () => {
    const user = userEvent.setup()
    const block = lived({ _tag: "SignedOut", methods: [CREDENTIALS] })
    await user.type(screen.getByLabelText(/^Access Key ID/), "AKIAEXAMPLE")
    await user.type(screen.getByLabelText(/^Secret Access Key/), "typed-secret-9c2e")
    await user.click(screen.getByRole("button", { name: "Show Secret Access Key" }))
    expect(screen.getByLabelText(/^Secret Access Key/)).toHaveProperty("type", "text")
    await user.click(screen.getByRole("button", { name: "Authenticate" }))
    expect(actions(block.sent)).toEqual(["SignIn"])
    const secret = screen.getByLabelText(/^Secret Access Key/) as HTMLInputElement
    expect([secret.value, secret.type]).toEqual(["", "password"])
    expect(
      screen.getByRole("button", { name: "Show Secret Access Key" }).getAttribute("aria-pressed"),
    ).toBe("false")
  })

  it("points a secret field at its line of help, as any other", () => {
    lived({
      _tag: "SignedOut",
      methods: [
        {
          ...CREDENTIALS,
          look: {
            help: [],
            fields: {
              secretAccessKey: {
                help: { type: "root", children: [{ type: "text", value: "Shown once." }] },
              },
            },
          },
        },
      ],
    })
    const secret = screen.getByLabelText(/^Secret Access Key/)
    expect(
      document.getElementById(secret.getAttribute("aria-describedby") ?? "")?.textContent,
    ).toBe("Shown once.")
  })

  it("draws each method's own fields: what was typed in one doesn't show in another's field of the same name", async () => {
    const user = userEvent.setup()
    const method = (name: string) => ({
      name,
      label: name,
      fields: [
        { name: "region", label: "Region", required: false, secret: false },
        { name: "token", label: "Token", required: true, secret: true },
      ],
      defaults: {},
    })
    const block = lived({ _tag: "SignedOut", methods: [method("first"), method("second")] })
    await user.type(screen.getByLabelText(/^Region/), "eu-west-2")
    await user.type(screen.getByLabelText(/^Token/), "typed-secret-9c2e")
    expect(screen.getByRole("button", { name: "Authenticate" })).toHaveProperty("disabled", false)
    await user.click(screen.getByRole("tab", { name: "second" }))
    expect(screen.getByLabelText(/^Region/)).toHaveProperty("value", "")
    expect(screen.getByLabelText(/^Token/)).toHaveProperty("value", "")
    expect(screen.getByRole("button", { name: "Authenticate" })).toHaveProperty("disabled", true)
    await user.click(screen.getByRole("tab", { name: "first" }))
    expect(screen.getByLabelText(/^Region/)).toHaveProperty("value", "eu-west-2")
    expect(block.sent).toEqual([])
  })

  it("marks a field the method signs in without as optional, and no required field or field of a oneOf group", () => {
    const key = {
      name: "key",
      label: "Key",
      fields: [
        { name: "json", label: "Key JSON", required: false, secret: true },
        { name: "file", label: "Key file", required: false, secret: false },
        { name: "project", label: "Project ID", required: false, secret: false },
        { name: "account", label: "Account", required: true, secret: false },
      ],
      oneOf: [["json", "file"]],
      defaults: {},
    }
    drawn({ _tag: "SignedOut", methods: [key] })
    const labels = Array.from(document.querySelectorAll("label"), (label) => label.textContent)
    expect(labels).toEqual(["Key JSON", "Key file", "Project ID (optional)", "Account*"])
  })

  it("marks a picker optional only while the person can empty it: not when its method fills it and the picker has no row that empties it", () => {
    const region = {
      name: "defaultRegion",
      label: "Default Region",
      required: false,
      secret: false,
    }
    const zone = { name: "zone", label: "Zone", required: false, secret: false }
    const { none: _none, ...keepsOne } = PICKER
    const labelsOf = (
      defaults: Record<string, string>,
      picker: typeof PICKER | typeof keepsOne,
    ) => {
      cleanup()
      drawn({
        _tag: "SignedOut",
        methods: [
          {
            name: "keys",
            label: "Keys",
            fields: [region, zone],
            defaults: { ...defaults, zone: "eu-west-1a" },
            look: {
              help: [],
              fields: { defaultRegion: { placeholder: "Select region...", picker } },
            },
          },
        ],
      })
      return Array.from(document.querySelectorAll("label"), (label) => label.textContent)
    }
    expect(labelsOf({ defaultRegion: "eu-west-1" }, keepsOne)).toEqual([
      "Default Region",
      "Zone (optional)",
    ])
    expect(labelsOf({ defaultRegion: "eu-west-1" }, PICKER)).toEqual([
      "Default Region (optional)",
      "Zone (optional)",
    ])
    expect(labelsOf({}, PICKER)).toEqual(["Default Region (optional)", "Zone (optional)"])
  })

  it("offers the picker's row that empties a field though its method fills a default, and signs in with the field present and empty once it is", async () => {
    const user = userEvent.setup()
    const regions = {
      name: "key",
      label: "Service Account Key",
      fields: [{ name: "defaultRegion", label: "Default Region", required: false, secret: false }],
      defaults: { defaultRegion: "eu-west-1" },
      look: {
        help: [],
        fields: { defaultRegion: { placeholder: "Select region...", picker: PICKER } },
      },
    }
    const sent = drawn({ _tag: "SignedOut", methods: [regions] })
    const picker = screen.getByRole("combobox", { name: "Default Region (optional)" })
    expect(picker.textContent).toBe("eu-west-1Europe (Ireland)")
    await user.click(picker)
    await user.click(screen.getByRole("option", { name: "No default region" }))
    expect(picker.textContent).toBe("Select region...")
    await click("Authenticate")
    const [request] = sent
    if (request?._tag !== "ActOnCredential" || request.action._tag !== "SignIn")
      throw new Error(`sent ${JSON.stringify(sent)}`)
    expect(Object.keys(request.action.fields)).toEqual(["defaultRegion"])
    expect(
      Redacted.value(request.action.fields["defaultRegion"] as Redacted.Redacted<string>),
    ).toBe("")
  })

  it("names each field of a oneOf group by its label, and draws a secret field as a password box, optional or not", () => {
    const servicePrincipal = {
      name: "service_principal",
      label: "Service Principal",
      fields: [
        { name: "clientId", label: "Client ID", required: true, secret: false },
        { name: "clientSecret", label: "Client Secret", required: false, secret: true },
        {
          name: "clientCertificatePath",
          label: "Certificate (PEM file path)",
          required: false,
          secret: false,
        },
        { name: "federatedToken", label: "Federated Token", required: false, secret: true },
        { name: "otherSecret", label: "Other Secret", required: false, secret: true },
      ],
      oneOf: [["clientSecret", "clientCertificatePath", "federatedToken"]],
      defaults: {},
    }
    drawn({ _tag: "SignedOut", methods: [servicePrincipal] })
    expect(screen.getByText(/^Give one of:/).textContent).toBe(
      "Give one of: Client Secret, Certificate (PEM file path), Federated Token.",
    )
    expect(screen.getByLabelText(/^Client Secret/)).toHaveProperty("type", "password")
    expect(screen.getByLabelText(/^Other Secret/)).toHaveProperty("type", "password")
  })

  it("names each role it lacks at its scope, and a role with no scope by its name", () => {
    drawn({
      _tag: "RequirementNotMet",
      unmet: [
        {
          kind: "roles",
          roles: [
            { role: "User Access Administrator", scope: "/" },
            { role: "Owner", scope: "/subscriptions/00000000-0000-0000-0000-00000000a001" },
            { role: "Reader" },
          ],
        },
      ],
    })
    expect(screen.getByRole("alert").textContent).toBe(
      "The login lacks what the block requires: roles User Access Administrator at /, Owner at /subscriptions/00000000-0000-0000-0000-00000000a001, Reader.",
    )
  })

  it("offers Check again above the tabs while signed out", async () => {
    const sent = drawn({ _tag: "SignedOut", methods: METHODS })
    const again = screen.getByRole("button", { name: "Check again" })
    const tabs = screen.getByRole("tablist", { name: "Sign-in methods" })
    expect(again.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await click("Check again")
    expect(actions(sent)).toEqual(["CheckAgain"])
  })

  it.each([
    ["signed out", { _tag: "SignedOut", methods: METHODS }, ["SignIn"]],
    [
      "lacking what it requires",
      { _tag: "RequirementNotMet", unmet: [{ kind: "scopes", scopes: ["repo"] }] },
      ["SignIn", "SignOut"],
    ],
    ["expired", { _tag: "Expired", identity: IDENTITY }, ["SignIn", "SignOut"]],
    [
      "unable to sign in",
      {
        _tag: "Unavailable",
        error: { _tag: "CredentialError", kind: "toolMissing", message: "Install az." },
      },
      [],
    ],
  ] as const)(
    "offers Check again %s only while the engine takes it",
    async (_, json, without: Taken) => {
      lived(json, undefined, undefined, without)
      expect(screen.queryByRole("button", { name: "Check again" })).toBeNull()
      for (const label of without.includes("SignOut") ? ["Sign out"] : [])
        expect(screen.getByRole("button", { name: label })).toBeDefined()
      cleanup()
      const { sent } = lived(json, undefined, undefined, [...without, "CheckAgain"])
      await click("Check again")
      expect(actions(sent)).toEqual(["CheckAgain"])
    },
  )

  it("reads a field's default, and sends what was typed, under the field's own name, whatever the name", async () => {
    const odd = {
      name: "odd",
      label: "Odd",
      fields: [
        { name: "constructor", label: "Constructor", required: false, secret: false },
        { name: "__proto__", label: "Proto", required: false, secret: false },
      ],
      defaults: {},
    }
    const sent = drawn({ _tag: "SignedOut", methods: [odd], defaultMethod: "odd" })
    expect(screen.getByLabelText("Constructor (optional)")).toHaveProperty("value", "")
    expect(screen.getByLabelText("Proto (optional)")).toHaveProperty("value", "")
    const user = userEvent.setup()
    await user.type(screen.getByLabelText("Constructor (optional)"), "one")
    await user.type(screen.getByLabelText("Proto (optional)"), "two")
    await click("Authenticate")
    const [request] = sent
    if (request?._tag !== "ActOnCredential" || request.action._tag !== "SignIn")
      throw new Error(`sent ${JSON.stringify(sent)}`)
    const { fields } = request.action
    expect(Object.keys(fields)).toEqual(["constructor", "__proto__"])
    expect(Object.values(fields).map((value) => Redacted.value(value))).toEqual(["one", "two"])
  })

  it("draws a field's new default once the engine sends one, and keeps what the person typed over a default", async () => {
    const block = lived({ _tag: "SignedOut", methods: [CREDENTIALS, SSO], defaultMethod: "sso" })
    await userEvent.setup().type(screen.getByLabelText("SSO Region (optional)"), "eu-north-1")
    block.move({
      _tag: "SignedOut",
      methods: [
        CREDENTIALS,
        {
          ...SSO,
          defaults: { ssoStartUrl: "https://other-org.awsapps.com/start", ssoRegion: "us-east-2" },
        },
      ],
      defaultMethod: "sso",
    })
    expect(screen.getByLabelText(/SSO Start URL/)).toHaveProperty(
      "value",
      "https://other-org.awsapps.com/start",
    )
    expect(screen.getByLabelText("SSO Region (optional)")).toHaveProperty("value", "eu-north-1")
  })

  it("leaves a field the person left blank out of the sign-in", async () => {
    const sent = drawn({ _tag: "SignedOut", methods: METHODS, defaultMethod: "credentials" })
    const user = userEvent.setup()
    await user.type(screen.getByLabelText(/Access Key ID/), "AKIAEXAMPLE")
    await user.type(screen.getByLabelText(/^Secret Access Key/), "typed-secret-9c2e")
    await user.clear(screen.getByLabelText("Default Region (optional)"))
    await click("Authenticate")
    const [request] = sent
    if (request?._tag !== "ActOnCredential" || request.action._tag !== "SignIn")
      throw new Error(`sent ${JSON.stringify(sent)}`)
    expect(Object.keys(request.action.fields)).toEqual(["accessKeyId", "secretAccessKey"])
  })

  it("offers to look again when signed out, and says why the last attempt failed", async () => {
    const sent = drawn({
      _tag: "SignedOut",
      methods: METHODS,
      lastError: { _tag: "CredentialError", kind: "accessDenied", message: "The key is wrong." },
    })
    expect(screen.getByRole("alert").textContent).toBe("Not signed in: The key is wrong.")
    expect(screen.getByRole("tab", { selected: true }).textContent).toBe("Static Credentials")
    await click("Check again")
    expect(actions(sent)).toEqual(["CheckAgain"])
  })

  it("names the target a failed detection wants the person to sign in to, each invisible character in its name marked, and names none the provider gives none", () => {
    const wanting = (interaction: Record<string, unknown>) => ({
      _tag: "SignedOut",
      methods: METHODS,
      lastError: {
        _tag: "CredentialError",
        kind: "interactionRequired",
        message: "It wants multi-factor authentication.",
        interaction,
      },
    })
    const said = () => screen.queryAllByTestId("block-status").map((line) => line.textContent)
    drawn(wanting({ level: "tenant", id: "T-2", name: "Fake Fabrikam" }))
    expect(said()).toEqual(["Sign in to Fake Fabrikam below."])
    cleanup()
    drawn(wanting({ level: "tenant", id: "T-2", name: "Fake\u202eFabrikam" }))
    expect(said()).toEqual(["Sign in to FakeU+202EFabrikam below."])
    expect(screen.getByTestId("block-status").querySelector("mark")?.textContent).toBe("U+202E")
    cleanup()
    drawn(wanting({ level: "tenant", id: "contoso.example" }))
    expect(said()).toEqual([])
  })

  it("shows a sign-in's page and code while it waits, and offers Cancel", async () => {
    const sent = drawn({
      _tag: "SigningIn",
      method: "sso",
      url: "https://device.sso.example.com/",
      code: "ABCD-EFGH",
      waiting: true,
    })
    expect(screen.getByRole("link", { name: "Open the sign-in page" })).toHaveProperty(
      "href",
      "https://device.sso.example.com/",
    )
    expect(screen.getByText("ABCD-EFGH").tagName).toBe("CODE")
    expect(screen.getByText("Waiting for you to finish signing in.")).toBeDefined()
    await click("Cancel")
    expect(actions(sent)).toEqual(["Cancel"])
  })

  it("shows a sign-in page or an install page that is not a web page as text, not as a link", () => {
    drawn({ _tag: "SigningIn", method: "sso", url: "javascript:alert(1)", waiting: false })
    expect(screen.getByText("Open javascript:alert(1) in your browser.")).toBeDefined()
    expect(document.querySelectorAll("a")).toHaveLength(0)
    cleanup()

    drawn({
      _tag: "Unavailable",
      error: {
        _tag: "CredentialError",
        kind: "toolMissing",
        message: "The Azure CLI is not installed.",
        tool: { name: "az", installUrl: "javascript:alert(1)" },
      },
    })
    expect(screen.getByText("It needs az: javascript:alert(1)")).toBeDefined()
    expect(document.querySelectorAll("a")).toHaveLength(0)
  })

  it("draws the tool a provider needs and where to get it as one line, each invisible character marked and a name past a page cut, as a link's text too", () => {
    const missing = (name: string, installUrl: string) => ({
      _tag: "Unavailable",
      error: {
        _tag: "CredentialError",
        kind: "toolMissing",
        message: "The CLI is not installed.",
        tool: { name, installUrl },
      },
    })
    drawn(missing("a\u202Eb\nc", "not a link\u200B"))
    expect(document.querySelector("p:has(mark)")?.textContent).toBe(
      "It needs aU+202EbU+000Ac: not a linkU+200B",
    )
    cleanup()
    drawn(missing("a\u202Eb", "https://example.com/get"))
    expect(document.querySelector("p:has(a)")?.textContent).toBe(
      "It needs aU+202Eb: install aU+202Eb",
    )
    expect(document.querySelector("a")?.getAttribute("href")).toBe("https://example.com/get")
    cleanup()
    drawn(missing("x".repeat(1_000_000), "https://example.com/get"))
    expect(document.body.textContent?.length).toBeLessThan(10_000)
    expect(document.body.innerHTML).not.toMatch(/[\u202E\u200B]/u)
  })

  it("draws a picker of the targets at one level, None at an optional one", async () => {
    const sent = drawn({
      _tag: "ChoosingTarget",
      level: { name: "role", label: "Role", chosen: "afterSignIn", optional: true },
      options: [
        { id: "Admin", name: "Admin" },
        { id: "ReadOnly", name: "Read only" },
      ],
      chosen: { account: { id: "111111111111", name: "production" } },
    })
    const picker = screen.getByRole("group", { name: "Choose the Role" })
    expect(Array.from(picker.querySelectorAll("button"), (b) => b.textContent)).toEqual([
      "Admin",
      "Read only (ReadOnly)",
      "None",
    ])
    await click("Read only (ReadOnly)")
    await click("None")
    expect(actions(sent)).toEqual(["ChooseTarget role ReadOnly", "ChooseTarget role null"])
  })

  it("says under Choose the level what the level is for, where the state has a hint, and nothing where it has none", () => {
    const choosing = {
      _tag: "ChoosingTarget",
      level: { name: "project", label: "Project", chosen: "afterSignIn" },
      options: [{ id: "dev", name: "Development" }],
      chosen: {},
    }
    drawn({ ...choosing, hint: "The project is the default project of the runbook's commands." })
    const picker = screen.getByRole("group", { name: "Choose the Project" })
    expect(Array.from(picker.querySelectorAll("p"), (p) => p.textContent)).toEqual([
      "Choose the Project:",
      "The project is the default project of the runbook's commands.",
    ])
    cleanup()
    drawn(choosing)
    expect(
      Array.from(
        screen.getByRole("group", { name: "Choose the Project" }).querySelectorAll("p"),
        (p) => p.textContent,
      ),
    ).toEqual(["Choose the Project:"])
  })

  describe("at a level with many targets", () => {
    const accounts = (count: number) =>
      Array.from({ length: count }, (_, at) => ({
        id: String(100_000_000_000 + at),
        name: at === 3 ? "Data platform" : `Account ${at}`,
      }))
    const ACCOUNTS = (count: number) => ({
      _tag: "ChoosingTarget",
      level: { name: "account", label: "AWS account", chosen: "afterSignIn" },
      options: accounts(count),
      chosen: {},
    })
    const names = () =>
      Array.from(
        screen.getByRole("group", { name: "Choose the AWS account" }).querySelectorAll("button"),
        (b) => b.textContent,
      )

    it("offers no search for a few targets, and a search for more than eight", () => {
      drawn(ACCOUNTS(8))
      expect(screen.queryByRole("searchbox")).toBeNull()
      cleanup()
      drawn(ACCOUNTS(9))
      expect(screen.getByRole("searchbox", { name: "Search the AWS account" })).toBeDefined()
    })

    it("narrows the targets to those whose name or id holds what is typed, and says when none does", async () => {
      const sent = drawn(ACCOUNTS(40))
      const user = userEvent.setup()
      const search = screen.getByRole("searchbox", { name: "Search the AWS account" })
      await user.type(search, "data PLAT")
      expect(names()).toEqual(["Data platform (100000000003)"])
      await user.clear(search)
      await user.type(search, "100000000017")
      expect(names()).toEqual(["Account 17 (100000000017)"])
      await user.clear(search)
      await user.type(search, "nothing like it")
      expect(names()).toEqual([])
      expect(screen.getByText('No AWS account matches "nothing like it".')).toBeDefined()
      await user.clear(search)
      await user.type(search, "platform")
      await user.click(screen.getByRole("button", { name: "Data platform (100000000003)" }))
      expect(actions(sent)).toEqual(["ChooseTarget account 100000000003"])
    })

    it("draws at most one page of targets, and says how many more match, which a narrower search brings", async () => {
      drawn(ACCOUNTS(1_050))
      expect(names()).toHaveLength(MAX_FORM_TARGETS)
      expect(
        screen.getByText(`and ${1_050 - MAX_FORM_TARGETS} more: type to find one`),
      ).toBeDefined()
      const user = userEvent.setup()
      await user.type(
        screen.getByRole("searchbox", { name: "Search the AWS account" }),
        "Account 10",
      )
      expect(names()).toHaveLength(61)
      expect(screen.queryByText(/more: type to find one/)).toBeNull()
    })
  })

  describe("changing a ready block's target", () => {
    const TENANTS = [
      { id: "00000000-0000-0000-0000-0000000c0501", name: "Fake Contoso" },
      { id: "00000000-0000-0000-0000-0000000fab01", name: "Fake Fabrikam" },
    ]
    const TENANT = { name: "tenant", label: "Tenant", chosen: "afterSignIn" }
    const CHOOSING = {
      _tag: "ChoosingTarget",
      level: TENANT,
      options: TENANTS,
      chosen: {},
      identity: IDENTITY,
    }

    it("puts Change tenant beside Sign out on a Ready block that names the tenant as its level, and sends ChangeTarget for it", async () => {
      const sent = drawn({
        _tag: "Ready",
        identity: IDENTITY,
        source: "env",
        change: { level: "tenant", label: "Tenant" },
      })
      expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
        "Change tenant",
        "Sign out",
      ])
      await click("Change tenant")
      expect(sent).toEqual([
        { _tag: "ActOnCredential", action: { _tag: "ChangeTarget", level: "tenant" } },
      ])
    })

    it("says Change subscription when the subscription is the level, and draws no change button for a block that names none", async () => {
      drawn({
        _tag: "Ready",
        identity: IDENTITY,
        source: "env",
        change: { level: "subscription", label: "Subscription" },
      })
      expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
        "Change subscription",
        "Sign out",
      ])
      cleanup()
      drawn({ _tag: "Ready", identity: IDENTITY, source: "env" })
      expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Sign out"])
    })

    it("moves the focus into the picker a change opens, and back to the Change button where Cancel closes it", async () => {
      const READY = {
        _tag: "Ready",
        identity: IDENTITY,
        source: "env",
        change: { level: "tenant", label: "Tenant" },
      }
      const { move } = lived(READY)
      await click("Change tenant")
      move({ ...CHOOSING, current: TENANTS[0]!.id })
      expect(document.activeElement).toBe(screen.getByRole("group", { name: "Choose the Tenant" }))
      // The repeats of the Enter that pressed Change press nothing where the focus went.
      const held = () => fireEvent.keyDown(document.activeElement!, { key: "Enter", repeat: true })
      expect(held()).toBe(false)
      fireEvent.keyDown(document.activeElement!, { key: "Tab" })
      const first = screen.getAllByRole("button")[0] ?? null
      first?.focus()
      move({
        ...CHOOSING,
        current: TENANTS[0]!.id,
        lastError: { _tag: "CredentialError", kind: "accessDenied", message: "No." },
      })
      expect(document.activeElement).toBe(first)
      move(READY)
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Change tenant" }))
      expect(held()).toBe(false)
    })

    it("takes the focus nowhere when the block signs out instead of going back", () => {
      const { move } = lived({
        ...CHOOSING,
        current: TENANTS[0]!.id,
      })
      move({ _tag: "SignedOut", methods: METHODS })
      expect(document.activeElement).toBe(document.body)
    })

    describe("when the engine shows a target's value as <redacted>", () => {
      const MASKED = [
        { id: "<redacted>", name: "Fake <redacted>" },
        { id: "00000000-0000-0000-0000-0000000fab01", name: "Fake Fabrikam" },
      ]

      it("marks the option that holds the masked ID as the current one, and no other", () => {
        drawn({ ...CHOOSING, options: MASKED, current: "<redacted>" })
        const buttons = Array.from(
          screen.getByRole("group", { name: "Choose the Tenant" }).querySelectorAll("button"),
        )
        expect(buttons.map((b) => b.textContent)).toEqual([
          "Fake <redacted> (<redacted>) current",
          "Fake Fabrikam (00000000-0000-0000-0000-0000000fab01)",
        ])
        expect(buttons.map((b) => b.getAttribute("aria-current"))).toEqual(["true", null])
      })

      it("sends the masked ID of the option the person picks, which the engine maps back", async () => {
        const sent = drawn({ ...CHOOSING, options: MASKED, current: MASKED[1]!.id })
        await click("Fake <redacted> (<redacted>)")
        expect(actions(sent)).toEqual(["ChooseTarget tenant <redacted>"])
      })
    })

    it("marks the target the block has among the options, by its name and ID, and None when it has none", async () => {
      drawn({ ...CHOOSING, current: TENANTS[0]!.id })
      const picker = screen.getByRole("group", { name: "Choose the Tenant" })
      const buttons = Array.from(picker.querySelectorAll("button"))
      expect(buttons.map((b) => b.textContent)).toEqual([
        `Fake Contoso (${TENANTS[0]!.id}) current`,
        `Fake Fabrikam (${TENANTS[1]!.id})`,
      ])
      expect(buttons.map((b) => b.getAttribute("aria-current"))).toEqual(["true", null])
      cleanup()

      drawn({
        ...CHOOSING,
        level: {
          name: "subscription",
          label: "Subscription",
          chosen: "afterSignIn",
          optional: true,
        },
        options: [{ id: "sub-1", name: "Management" }],
        current: null,
      })
      const none = Array.from(
        screen.getByRole("group", { name: "Choose the Subscription" }).querySelectorAll("button"),
      )
      expect(none.map((b) => b.getAttribute("aria-current"))).toEqual([null, "true"])
      expect(none.map((b) => b.textContent)).toEqual(["Management (sub-1)", "None current"])
    })

    it("marks nothing when the block is choosing for the first time, and Cancel gives the change up", async () => {
      const sent = drawn(CHOOSING)
      const picker = screen.getByRole("group", { name: "Choose the Tenant" })
      expect(
        Array.from(picker.querySelectorAll("button")).map((b) => b.getAttribute("aria-current")),
      ).toEqual([null, null])
      await click("Cancel")
      expect(actions(sent)).toEqual(["Cancel"])
    })
  })

  describe("at a level that takes a typed target", () => {
    const HOST = {
      _tag: "ChoosingTarget",
      level: {
        name: "host",
        label: "Host",
        chosen: "beforeSignIn",
        typed: { label: "Other instance…", placeholder: "gitlab.example.com" },
      },
      options: [{ id: "https://gitlab.com", name: "gitlab.com" }],
      chosen: { provider: { id: "gitlab", name: "GitLab" } },
    }
    const NOT_A_HOST = "That is not a GitLab host, such as gitlab.example.com."

    it("offers its label last, which opens a field labelled with the level and its placeholder, by keyboard alone", async () => {
      const sent = drawn(HOST)
      const picker = screen.getByRole("group", { name: "Choose the Host" })
      expect(Array.from(picker.querySelectorAll("button"), (b) => b.textContent)).toEqual([
        "gitlab.com (https://gitlab.com)",
        "Other instance…",
      ])
      expect(screen.queryByRole("textbox")).toBeNull()
      const other = screen.getByRole("button", { name: "Other instance…" })
      expect(other.getAttribute("aria-expanded")).toBe("false")
      const user = userEvent.setup()
      other.focus()
      await user.keyboard("{Enter}")
      expect(other.getAttribute("aria-expanded")).toBe("true")
      const field = screen.getByRole("textbox", { name: "Host" })
      expect(field.getAttribute("placeholder")).toBe("gitlab.example.com")
      expect(other.getAttribute("aria-controls")).toBe(field.closest("form")?.id ?? "no form")
      expect(document.activeElement).toBe(field)
      await user.keyboard("gitlab.acme.dev{Enter}")
      await user.tab()
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Use" }))
      await user.keyboard("{Enter}")
      expect(actions(sent)).toEqual([
        "ChooseTarget host gitlab.acme.dev",
        "ChooseTarget host gitlab.acme.dev",
      ])
    })

    it("offers None at an optional one after its targets, and before its typed label", () => {
      const level = { ...HOST.level, optional: true, typed: { label: "Other project…" } }
      drawn({ ...HOST, level })
      const picker = screen.getByRole("group", { name: "Choose the Host" })
      expect(Array.from(picker.querySelectorAll("button"), (b) => b.textContent)).toEqual([
        "gitlab.com (https://gitlab.com)",
        "None",
        "Other project…",
      ])
    })

    it("shows the engine's refusal of what was typed at the field, and none once it takes one", async () => {
      const sent = lived(HOST, (request) =>
        request._tag === "ActOnCredential" &&
        request.action._tag === "ChooseTarget" &&
        request.action.id === "not a host"
          ? NOT_A_HOST
          : undefined,
      ).sent
      const user = userEvent.setup()
      await user.click(screen.getByRole("button", { name: "Other instance…" }))
      const field = screen.getByRole("textbox", { name: "Host" })
      await user.type(field, "not a host{Enter}")
      const refusal = await screen.findByRole("alert")
      expect(refusal.textContent).toBe(NOT_A_HOST)
      expect(field.getAttribute("aria-invalid")).toBe("true")
      expect(field.getAttribute("aria-describedby")).toBe(refusal.id)
      expect((field as HTMLInputElement).value).toBe("not a host")
      await user.type(field, "{Backspace}")
      expect(screen.queryByRole("alert")).toBeNull()
      expect(field.getAttribute("aria-invalid")).toBe("false")
      expect(field.hasAttribute("aria-describedby")).toBe(false)
      await user.clear(field)
      await user.type(field, "gitlab.acme.dev{Enter}")
      await inReact(async () => {})
      expect(screen.queryByRole("alert")).toBeNull()
      expect(actions(sent)).toEqual([
        "ChooseTarget host not a host",
        "ChooseTarget host gitlab.acme.dev",
      ])
    })

    it.each(OLDER_ANSWERS)(
      "keeps the second host's refusal when the first %s after it",
      async (_, older) => {
        const answer = askedOf(HOST)
        const user = userEvent.setup()
        await user.click(screen.getByRole("button", { name: "Other instance…" }))
        const field = screen.getByRole("textbox", { name: "Host" })
        await user.type(field, "one{Enter}")
        await user.clear(field)
        await user.type(field, "two{Enter}")
        await answer(1, "The second was refused.")
        await answer(0, older)
        expect(screen.getByRole("alert").textContent).toBe("The second was refused.")
      },
    )

    it("submits in place, the page not navigating, and sends nothing for an empty field", async () => {
      const sent = drawn(HOST)
      const user = userEvent.setup()
      await user.click(screen.getByRole("button", { name: "Other instance…" }))
      await user.click(screen.getByRole("button", { name: "Use" }))
      expect(actions(sent)).toEqual([])
      await user.type(screen.getByRole("textbox", { name: "Host" }), "gitlab.acme.dev")
      const form = screen.getByRole("textbox", { name: "Host" }).closest("form")
      if (form === null) throw new Error("The field is in no form.")
      const submitted = createEvent.submit(form)
      fireEvent(form, submitted)
      expect(submitted.defaultPrevented).toBe(true)
      expect(actions(sent)).toEqual(["ChooseTarget host gitlab.acme.dev"])
    })

    it("takes no more than the engine does", async () => {
      drawn(HOST)
      const user = userEvent.setup()
      await user.click(screen.getByRole("button", { name: "Other instance…" }))
      const field = screen.getByRole("textbox", { name: "Host" }) as HTMLInputElement
      await user.paste("a".repeat(MAX_TYPED_TARGET + 10))
      expect(field.value).toHaveLength(MAX_TYPED_TARGET)
    })

    it("closes the field on Escape, back at the choice that opened it, and opens it again empty", async () => {
      lived(HOST, () => NOT_A_HOST)
      const user = userEvent.setup()
      const other = screen.getByRole("button", { name: "Other instance…" })
      await user.click(other)
      await user.type(screen.getByRole("textbox", { name: "Host" }), "not a host{Enter}")
      await screen.findByRole("alert")
      await user.keyboard("{Escape}")
      expect(screen.queryByRole("textbox")).toBeNull()
      expect(screen.queryByRole("alert")).toBeNull()
      expect(other.getAttribute("aria-expanded")).toBe("false")
      expect(document.activeElement).toBe(other)
      await user.keyboard("{Enter}")
      const field = screen.getByRole("textbox", { name: "Host" }) as HTMLInputElement
      expect(field.value).toBe("")
      expect(field.getAttribute("aria-invalid")).toBe("false")
    })

    it("keeps what is typed on the Escape of an unfinished composition", async () => {
      lived(HOST)
      const user = userEvent.setup()
      await user.click(screen.getByRole("button", { name: "Other instance…" }))
      const field = screen.getByRole("textbox", { name: "Host" })
      await user.type(field, "gitlab.acme.dev")
      fireEvent.keyDown(field, { key: "Escape", isComposing: true })
      expect(screen.getByRole("textbox", { name: "Host" })).toBe(field)
      expect(field).toHaveProperty("value", "gitlab.acme.dev")
      await user.keyboard("{Escape}")
      expect(screen.queryByRole("textbox")).toBeNull()
    })

    it("opens the next level closed, with nothing typed at the last one", async () => {
      const { move } = lived(HOST)
      const user = userEvent.setup()
      await user.click(screen.getByRole("button", { name: "Other instance…" }))
      await user.type(screen.getByRole("textbox", { name: "Host" }), "gitlab.acme.dev")
      move({
        ...HOST,
        level: {
          name: "project",
          label: "Project",
          chosen: "afterSignIn",
          typed: { label: "Other project…" },
        },
        options: [{ id: "acme/infra", name: "acme/infra" }],
      })
      expect(screen.getByRole("group", { name: "Choose the Project" })).toBeDefined()
      expect(screen.queryByRole("textbox")).toBeNull()
      expect(
        screen.getByRole("button", { name: "Other project…" }).getAttribute("aria-expanded"),
      ).toBe("false")
    })
  })

  it("says it is signed in, or expired, or what the login lacks, each with the actions it takes", async () => {
    expect(actions(drawn({ _tag: "Ready", identity: IDENTITY, source: "env" }))).toEqual([])
    expect(screen.getByText("Signed in.")).toBeDefined()
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Sign out"])
    cleanup()

    drawn({ _tag: "Expired", identity: IDENTITY })
    expect(screen.getByRole("alert").textContent).toContain(
      "The login has expired or is about to. Sign out, then sign in again.",
    )
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
      "Check again",
      "Sign out",
    ])
    cleanup()

    drawn({
      _tag: "RequirementNotMet",
      unmet: [
        { kind: "scopes", scopes: ["repo", "admin"] },
        { kind: "roles", roles: [{ role: "Owner" }] },
      ],
    })
    expect(screen.getByRole("alert").textContent).toBe(
      "The login lacks what the block requires: scopes repo, admin; roles Owner.",
    )
  })

  it("draws the provider's words under the card's own sentence as plain text, each invisible character marked, cut past a page", () => {
    const unmet = [{ kind: "scopes", scopes: ["repo"] }]
    const hostile = [
      "<b>bold</b> [a link](https://evil.example) ![i](https://evil.example/i.png)",
      "\x1b[31mred\x1b[0m and \u202eesrever",
      "line two",
    ].join("\n")
    drawn({ _tag: "RequirementNotMet", unmet, message: hostile })
    expect(screen.getByRole("alert").textContent).toBe(
      "The login lacks what the block requires: scopes repo.",
    )
    const words = screen.getByTestId("auth-provider-words")
    expect(words.querySelectorAll("b, a, img, h1, li")).toHaveLength(0)
    expect([...words.querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual([
      "U+001B",
      "U+001B",
      "U+202E",
    ])
    expect(words?.textContent).toBe(
      "<b>bold</b> [a link](https://evil.example) ![i](https://evil.example/i.png)\nU+001B[31mredU+001B[0m and U+202Eesrever\nline two",
    )
    cleanup()

    const note = "… cut here: the provider's text is 1,048,000 characters long."
    drawn({ _tag: "RequirementNotMet", unmet, message: "x".repeat(1_048_000) })
    expect(screen.getByTestId("auth-provider-words").textContent).toBe(
      `${"x".repeat(PAGE_LENGTH - note.length)}${note}`,
    )
    cleanup()

    const straddling = `${"x".repeat(PAGE_LENGTH - note.length - 1)}\u{1f600}${"x".repeat(1_048_000)}`
    drawn({ _tag: "RequirementNotMet", unmet, message: straddling })
    expect(screen.getByTestId("auth-provider-words").textContent).toBe(
      `${"x".repeat(PAGE_LENGTH - note.length - 1)}… cut here: the provider's text is ${(PAGE_LENGTH - note.length + 1_048_000).toLocaleString("en-US")} characters long.`,
    )
  })

  describe("a hostile provider's words, wherever the card draws them", () => {
    const HOSTILE =
      "<b>bold</b> [a link](https://evil.example) \x1b[31mred\x1b[0m \u202eesrever\nline two"
    const DRAWN =
      "<b>bold</b> [a link](https://evil.example) U+001B[31mredU+001B[0m U+202Eesrever\nline two"
    const MEGABYTE = "x".repeat(1_048_000)
    const PAGE = (note: string) => `${"x".repeat(PAGE_LENGTH - note.length)}${note}`
    const NOTE = "… cut here: the provider's text is 1,048,000 characters long."

    const expectDrawn = (element: Element | null, before: string, after: string) => {
      expect(element?.querySelectorAll("b, a, img")).toHaveLength(0)
      expect(
        [...(element?.querySelectorAll("mark") ?? [])].map((mark) => mark.textContent),
      ).toEqual(["U+001B", "U+001B", "U+202E"])
      expect(element?.textContent).toBe(`${before}${DRAWN}${after}`)
    }

    it("draws a signed-out block's last error in its alert as plain text, marked and cut to a page", () => {
      const signedOut = (message: string) => ({
        _tag: "SignedOut",
        methods: METHODS,
        lastError: { _tag: "CredentialError", kind: "accessDenied", message },
      })
      drawn(signedOut(HOSTILE))
      expectDrawn(screen.getByRole("alert"), "Not signed in: ", "")
      cleanup()
      drawn(signedOut(MEGABYTE))
      expect(screen.getByRole("alert").textContent).toBe(`Not signed in: ${PAGE(NOTE)}`)
    })

    it("draws why a change of target did not go through in the picker's alert as plain text, marked and cut to a page", () => {
      const choosing = (message: string) => ({
        _tag: "ChoosingTarget",
        level: { name: "tenant", label: "Tenant", chosen: "afterSignIn" },
        options: [{ id: "tenant-1", name: "Fake Contoso" }],
        chosen: {},
        identity: IDENTITY,
        current: "tenant-1",
        lastError: { _tag: "CredentialError", kind: "accessDenied", message },
      })
      drawn(choosing(HOSTILE))
      expectDrawn(screen.getByRole("alert"), "Not changed: ", "")
      expect(screen.getByRole("group", { name: "Choose the Tenant" })).toBeTruthy()
      cleanup()
      drawn(choosing(MEGABYTE))
      expect(screen.getByRole("alert").textContent).toBe(`Not changed: ${PAGE(NOTE)}`)
    })

    it("draws an unavailable block's error in its alert as plain text, marked and cut to a page", () => {
      const unavailable = (message: string) => ({
        _tag: "Unavailable",
        error: { _tag: "CredentialError", kind: "toolMissing", message },
      })
      drawn(unavailable(HOSTILE))
      expectDrawn(screen.getByRole("alert"), "Can't sign in: ", "")
      cleanup()
      drawn(unavailable(MEGABYTE))
      expect(screen.getByRole("alert").textContent).toBe(`Can't sign in: ${PAGE(NOTE)}`)
    })

    it("draws why a method can't be used as plain text, marked and cut to a page", () => {
      const unusable = (message: string) => ({
        _tag: "SignedOut",
        methods: [
          {
            name: "sso",
            label: "AWS SSO",
            fields: [],
            defaults: {},
            unavailable: { _tag: "CredentialError", kind: "toolMissing", message },
          },
        ],
      })
      drawn(unusable(HOSTILE))
      const reason = () => screen.getByTestId("form-error")
      expectDrawn(reason(), "AWS SSO can't be used: ", "")
      cleanup()
      drawn(unusable(MEGABYTE))
      expect(reason()?.textContent).toBe(`AWS SSO can't be used: ${PAGE(NOTE)}`)
    })

    it("draws the scopes and roles a login lacks in the alert's sentence as plain text, marked, each cut as the engine cuts it", () => {
      drawn({ _tag: "RequirementNotMet", unmet: [{ kind: "scopes", scopes: [HOSTILE] }] })
      expectDrawn(
        screen.getByRole("alert"),
        "The login lacks what the block requires: scopes ",
        ".",
      )
      cleanup()
      drawn({
        _tag: "RequirementNotMet",
        unmet: [
          { kind: "scopes", scopes: [MEGABYTE] },
          { kind: "roles", roles: [{ role: MEGABYTE, scope: `/${MEGABYTE}` }, { role: MEGABYTE }] },
        ],
      })
      const cut = `${"x".repeat(MAX_UNMET_NAME - 1)}…`
      expect(screen.getByRole("alert").textContent).toBe(
        `The login lacks what the block requires: scopes ${cut}; roles ${cut} at /${"x".repeat(MAX_UNMET_NAME - 2)}…, ${cut}.`,
      )
    })

    it("draws every name of what a login lacks, so the count of the rest at the end shows", () => {
      const names = Array.from({ length: 20 }, (_, at) => `${at}`.padEnd(MAX_UNMET_NAME, "s"))
      drawn({ _tag: "RequirementNotMet", unmet: [{ kind: "scopes", scopes: names }], unmetMore: 6 })
      expect(screen.getByRole("alert").textContent).toBe(
        `The login lacks what the block requires: scopes ${names.join(", ")}, and 6 more.`,
      )
    })

    it("draws the refusal of a typed target in its alert as plain text, marked and cut to a page", async () => {
      const refusing = async (words: string) => {
        lived(
          {
            _tag: "ChoosingTarget",
            level: {
              name: "host",
              label: "Host",
              chosen: "beforeSignIn",
              typed: { label: "Other instance…", placeholder: "gitlab.example.com" },
            },
            options: [],
            chosen: {},
          },
          () => words,
        )
        const user = userEvent.setup()
        await user.click(screen.getByRole("button", { name: "Other instance…" }))
        await user.type(screen.getByRole("textbox", { name: "Host" }), "gitlab.acme.dev{Enter}")
        return screen.findByRole("alert")
      }
      expectDrawn(await refusing(HOSTILE), "", "")
      cleanup()
      expect((await refusing(MEGABYTE)).textContent).toBe(PAGE(NOTE))
    })
  })

  it("says why it can't sign in, with a link to the tool it needs, and offers to look again", async () => {
    const sent = drawn({
      _tag: "Unavailable",
      error: {
        _tag: "CredentialError",
        kind: "toolMissing",
        message: "The Azure CLI is not installed.",
        tool: { name: "az", installUrl: "https://aka.ms/azcli" },
      },
    })
    expect(screen.getByRole("alert").textContent).toBe(
      "Can't sign in: The Azure CLI is not installed.",
    )
    expect(screen.getByRole("link", { name: "install az" })).toHaveProperty(
      "href",
      "https://aka.ms/azcli",
    )
    await click("Check again")
    expect(actions(sent)).toEqual(["CheckAgain"])
  })

  it("says it is looking, and draws nothing before the engine sends a state", () => {
    drawn({ _tag: "Detecting" })
    expect(screen.getByText("Looking for a login.")).toBeDefined()
    cleanup()
    const { container } = render(
      <AuthView
        state={undefined}
        takes={[]}
        act={() => Effect.void}
        ask={() => Effect.succeed(undefined)}
        pickPath={() => Effect.succeed({ _tag: "Cancelled" })}
        block="aws"
        onPage={ON_PAGE}
      />,
    )
    expect(container.innerHTML).toBe("")
  })
})

describe("the common auth view, signed out again", () => {
  const TYPED = "https://my-org.awsapps.com/strat"
  const SIGNED_OUT = {
    _tag: "SignedOut",
    methods: [CREDENTIALS, SSO],
    defaultMethod: "credentials",
  }

  const signIn = async () => {
    const block = lived(SIGNED_OUT)
    const user = userEvent.setup()
    await user.type(screen.getByLabelText(/Access Key ID/), "AKIAEXAMPLE")
    await user.type(screen.getByLabelText(/^Secret Access Key/), "typed-secret-9c2e")
    await user.click(screen.getByRole("tab", { name: "AWS SSO" }))
    await user.clear(screen.getByLabelText(/SSO Start URL/))
    await user.type(screen.getByLabelText(/SSO Start URL/), TYPED)
    await click("Authenticate")
    block.move({ _tag: "SigningIn", method: "sso", url: "https://device.example/", waiting: true })
    return block
  }

  const expectKept = async () => {
    expect(screen.getByRole("tab", { selected: true }).textContent).toBe("AWS SSO")
    expect(screen.getByLabelText(/SSO Start URL/)).toHaveProperty("value", TYPED)
    await userEvent.setup().click(screen.getByRole("tab", { name: "Static Credentials" }))
    expect(screen.getByLabelText(/Access Key ID/)).toHaveProperty("value", "AKIAEXAMPLE")
    expect(screen.getByLabelText(/^Secret Access Key/)).toHaveProperty("value", "")
    expect(document.body.innerHTML).not.toContain("typed-secret-9c2e")
  }

  it("keeps the tab the person chose and what they typed after a sign-in that failed", async () => {
    const block = await signIn()
    block.move({
      ...SIGNED_OUT,
      lastError: {
        _tag: "CredentialError",
        kind: "accessDenied",
        message: "The start URL is wrong.",
      },
    })
    expect(screen.getByRole("alert").textContent).toBe("Not signed in: The start URL is wrong.")
    await expectKept()
    expect(actions(block.sent)).toEqual(["SignIn"])
  })

  it("keeps them after the person cancels the sign-in", async () => {
    const block = await signIn()
    await click("Cancel")
    block.move({
      ...SIGNED_OUT,
      lastError: {
        _tag: "CredentialError",
        kind: "cancelled",
        message: "The sign-in was cancelled.",
      },
    })
    await expectKept()
    expect(actions(block.sent)).toEqual(["SignIn", "Cancel"])
  })

  it("keeps them after the login expires and the person signs out", async () => {
    const block = await signIn()
    block.move({ _tag: "Ready", identity: IDENTITY, source: "aws" })
    block.move({ _tag: "Expired", identity: IDENTITY })
    await click("Sign out")
    block.move(SIGNED_OUT)
    await expectKept()
    expect(actions(block.sent)).toEqual(["SignIn", "SignOut"])
  })

  it("opens on the block's default method when the one the person chose is not offered", async () => {
    const block = lived({ _tag: "SignedOut", methods: METHODS, defaultMethod: "credentials" })
    await userEvent.setup().click(screen.getByRole("tab", { name: "Local Profile" }))
    await click("Check again")
    block.move({ _tag: "Detecting" })
    block.move({ _tag: "SignedOut", methods: [CREDENTIALS, SSO], defaultMethod: "sso" })
    expect(screen.getByRole("tab", { selected: true }).textContent).toBe("AWS SSO")
  })
})

describe("the tenant rows of a signed-in block", () => {
  const ROWS = [
    { role: "landing zone", id: "t-1", name: "Fake Contoso", status: "reachable" },
    {
      role: "billing",
      label: "Billing",
      when: "creating subscriptions",
      id: "t-2",
      name: "Fake Fabrikam",
      status: "needsMfa",
      message: "The tenant wants multi-factor authentication: sign in to it.",
    },
    { role: "later", status: "pending", pendingOn: ["keys"] },
    { role: "unused", status: "notNeeded" },
    { role: "denied", id: "t-3", status: "noAccess", message: "The sign-in has no access to it." },
    { role: "fresh", id: "t-4", status: "unchecked" },
    { role: "broken", id: "t-5", name: "Fake Broken", status: "unknown", message: "No answer." },
  ]
  const READY = { _tag: "Ready", identity: IDENTITY, source: "env", reach: ROWS }

  const rowsText = () =>
    Array.from(
      screen
        .getByRole("list", { name: "Tenants this runbook uses" })
        .querySelectorAll(":scope > li"),
      (row) => row.textContent,
    )

  it("lists each role with its tenant, how it stands and when the runbook needs it, one waiting for a block linking to it", () => {
    drawn(READY)
    const [zone, billing, later, unused, denied, fresh, broken] = rowsText()
    expect(zone).toContain("landing zone")
    expect(zone).toContain("Fake Contoso (t-1)")
    expect(zone).toContain("Ready")
    expect(billing).toContain("Billing")
    expect(billing).toContain("Fake Fabrikam (t-2)")
    expect(billing).toContain("Needs MFA")
    expect(billing).toContain("Needed when creating subscriptions")
    expect(billing).toContain("The tenant wants multi-factor authentication: sign in to it.")
    expect(later).toContain("Pending: set by keys")
    expect(unused).toContain("Not needed")
    expect(denied).toContain("No access")
    expect(fresh).toContain("t-4")
    expect(fresh).toContain("Checking")
    expect(broken).toContain("Couldn't check")
    expect(
      within(screen.getByRole("list", { name: "Tenants this runbook uses" })).getAllByRole("link"),
    ).toHaveLength(1)
  })

  it("offers Sign in to a tenant where signing in may fix it, and sends its role", async () => {
    const sent = drawn(READY)
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Sign in to Fake Fabrikam",
      "Sign in to Fake Broken",
      "Check again",
      "Sign out",
    ])
    await click("Sign in to Fake Fabrikam")
    expect(sent).toEqual([
      { _tag: "ActOnCredential", action: { _tag: "SignInTo", role: "billing" } },
    ])
  })

  it("says a role's id that is no tenant, in the row's words, and offers no sign-in to it", () => {
    drawn({
      ...READY,
      reach: [
        {
          role: "billing",
          status: "invalid",
          message: 'The ID of the role "billing", "--help", is not a tenant ID or a domain name.',
        },
      ],
    })
    const [row] = rowsText()
    expect(row).toContain("billing")
    expect(row).toContain("Bad ID")
    expect(row).toContain("is not a tenant ID or a domain name")
    expect(screen.queryByRole("button", { name: /Sign in to/ })).toBeNull()
  })

  it("draws a tenant's name and ID, wherever they show, as text it did not write: each invisible character marked", async () => {
    const sent = drawn({
      ...READY,
      reach: [
        {
          role: "billing",
          id: "t-\u202e2",
          name: "Fake\u200bFabrikam",
          status: "needsMfa",
          message: "Needs MFA.",
        },
      ],
    })
    const row = screen
      .getByRole("list", { name: "Tenants this runbook uses" })
      .querySelector(":scope > li")
    expect(Array.from(row?.querySelectorAll("mark") ?? [], (mark) => mark.textContent)).toEqual([
      "U+200B",
      "U+202E",
    ])
    const button = screen.getByRole("button", { name: /^Sign in to/ })
    expect(Array.from(button.querySelectorAll("mark"), (mark) => mark.textContent)).toEqual([
      "U+200B",
    ])
    await userEvent.setup().click(button)
    expect(actions(sent)).toEqual(["SignInTo"])
  })

  it("offers one Check again for the rows, and none without them", async () => {
    const sent = drawn(READY)
    await click("Check again")
    expect(actions(sent)).toEqual(["CheckAgain"])
    cleanup()
    drawn({ _tag: "Ready", identity: IDENTITY, source: "env" })
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull()
    cleanup()
    lived(READY, undefined, undefined, ["SignOut"])
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull()
    expect(screen.getByRole("button", { name: "Sign out" })).toBeDefined()
  })

  it("shows no list for a block that lists no roles", () => {
    drawn({ _tag: "Ready", identity: IDENTITY, source: "env" })
    expect(screen.queryByRole("list", { name: "Tenants this runbook uses" })).toBeNull()
  })

  it("shows a sign-in to a tenant as a sign-in is shown: its page and code, that it waits, and Cancel", async () => {
    const sent = drawn({
      _tag: "SigningInTo",
      identity: IDENTITY,
      source: "env",
      purpose: { _tag: "Role", role: "billing" },
      url: "https://fake.invalid/device",
      code: "FAKE-CODE",
      waiting: true,
      reach: ROWS,
    })
    expect(screen.getByText("Signing in to Fake Fabrikam.")).toBeDefined()
    expect(screen.getByText("FAKE-CODE")).toBeDefined()
    expect(screen.getByText("Waiting for you to finish signing in.")).toBeDefined()
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Cancel"])
    await click("Cancel")
    expect(actions(sent)).toEqual(["Cancel"])
  })
})

describe("a choice that names a target to sign in to", () => {
  const FABRIKAM = { id: "00000000-0000-0000-0000-0000000fab01", name: "Fake Fabrikam" }
  const CHOOSING = {
    _tag: "ChoosingTarget",
    level: { name: "tenant", label: "Tenant", chosen: "afterSignIn", reach: true },
    options: [{ id: "00000000-0000-0000-0000-0000000c0501", name: "Fake Contoso" }, FABRIKAM],
    chosen: {},
    identity: IDENTITY,
    needsSignIn: { ...FABRIKAM, message: "Sign in to Fake Fabrikam to use it." },
  }

  it("says the tenant needs the person to sign in again, with the provider's words, and sends a sign-in to it", async () => {
    const sent = drawn(CHOOSING)
    expect(screen.getByText("Fake Fabrikam needs you to sign in again.")).toBeDefined()
    expect(screen.getByText("Sign in to Fake Fabrikam to use it.")).toBeDefined()
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Fake Contoso (00000000-0000-0000-0000-0000000c0501)",
      `Fake Fabrikam (${FABRIKAM.id})`,
      "Sign in to Fake Fabrikam",
      "Cancel",
    ])
    await click("Sign in to Fake Fabrikam")
    expect(sent).toEqual([
      {
        _tag: "ActOnCredential",
        action: { _tag: "SignInTo", level: "tenant", id: FABRIKAM.id },
      },
    ])
  })

  it("draws no sign-in for a choice that names none", () => {
    const { needsSignIn: _none, ...plain } = CHOOSING
    drawn(plain)
    expect(screen.queryByRole("button", { name: /^Sign in to/ })).toBeNull()
    expect(screen.queryByText(/needs you to sign in again/)).toBeNull()
  })

  it("shows a sign-in to the tenant a choice named as a sign-in is shown, and Cancel", async () => {
    const sent = drawn({
      _tag: "SigningInTo",
      identity: IDENTITY,
      source: "cli",
      purpose: { _tag: "Choice", level: "tenant", target: FABRIKAM },
      code: "FAKE-CODE",
      waiting: true,
    })
    expect(screen.getByText("Signing in to Fake Fabrikam.")).toBeDefined()
    expect(screen.getByText("FAKE-CODE")).toBeDefined()
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Cancel"])
    await click("Cancel")
    expect(actions(sent)).toEqual(["Cancel"])
  })
})

describe("a block after a sign-in to one more tenant", () => {
  const TENANTS = [
    { id: "t-1", name: "Fake Contoso" },
    { id: "t-2", name: "Fake Fabrikam" },
  ]
  const ROW = (more: object) => ({
    role: "billing",
    id: "t-2",
    name: "Fake Fabrikam",
    status: "needsMfa",
    ...more,
  })

  it("is Ready when the sign-in ended well: the tenant answers, and offers no sign-in", () => {
    drawn({
      _tag: "Ready",
      identity: IDENTITY,
      source: "service_principal",
      reach: [
        { role: "landing zone", id: "t-1", status: "reachable" },
        ROW({ status: "reachable" }),
      ],
    })
    expect(screen.getByText("Signed in.")).toBeDefined()
    expect(screen.queryByRole("button", { name: /^Sign in to/ })).toBeNull()
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Check again",
      "Sign out",
    ])
  })

  it("asks for the choice again when the provider has none after it, saying why, and offers every tenant", async () => {
    const sent = drawn({
      _tag: "ChoosingTarget",
      level: { name: "tenant", label: "Tenant", chosen: "afterSignIn", reach: true },
      options: TENANTS,
      chosen: {},
      identity: { ...IDENTITY, targets: {} },
      note: "What you had chosen is gone from the sign-in: choose again.",
    })
    expect(
      screen.getByText("What you had chosen is gone from the sign-in: choose again."),
    ).toBeDefined()
    expect(screen.getByRole("group", { name: "Choose the Tenant" })).toBeDefined()
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Fake Contoso (t-1)",
      "Fake Fabrikam (t-2)",
      "Cancel",
    ])
    await click("Fake Contoso (t-1)")
    expect(sent).toEqual([
      { _tag: "ActOnCredential", action: { _tag: "ChooseTarget", level: "tenant", id: "t-1" } },
    ])
  })

  it("is Ready when the sign-in failed, the row saying why and offering the sign-in again", async () => {
    const sent = drawn({
      _tag: "Ready",
      identity: IDENTITY,
      source: "env",
      reach: [ROW({ message: "Signing in to it did not finish: The page was closed." })],
    })
    expect(screen.getByText("Signed in.")).toBeDefined()
    expect(screen.getByText(/Signing in to it did not finish: The page was closed\./)).toBeDefined()
    await click("Sign in to Fake Fabrikam")
    expect(sent).toEqual([
      { _tag: "ActOnCredential", action: { _tag: "SignInTo", role: "billing" } },
    ])
  })
})

describe("the common auth view, at the levels its sign-in form asks", () => {
  const words = (value: string) => ({
    type: "root",
    children: [{ type: "paragraph", children: [{ type: "text", value }] }],
  })
  const PAT = {
    name: "pat",
    label: "Personal Access Token",
    fields: [{ name: "token", label: "Token", required: true, secret: true }],
    defaults: {},
  }
  const HOST = {
    name: "host",
    label: "Host",
    chosen: "beforeSignIn",
    typed: { label: "Other instance…", placeholder: "gitlab.example.com" },
  }
  const GITLAB_COM = { id: "https://gitlab.com", name: "gitlab.com" }
  const CORP = { id: "https://gitlab.corp.example", name: "gitlab.corp.example", foundIn: ["glab"] }
  const marked = <T extends object>(target: T) => ({ ...target, default: true })
  const GITLAB_HOST = {
    level: HOST,
    look: {
      label: "GitLab host",
      typed: {
        label: "GitLab Instance URL",
        placeholder: "https://gitlab.com",
        help: words("Leave blank for the GitLab host above."),
      },
    },
    options: [marked(GITLAB_COM), CORP],
  }
  const GITLAB = {
    _tag: "SignedOut",
    methods: [PAT],
    defaultMethod: "pat",
    nothingFound: true,
    nothingFoundHint:
      "Sign in below, set GITLAB_TOKEN, or run 'glab auth login' (install the GitLab CLI first if you don't have it).",
    choices: [GITLAB_HOST],
  }
  const GITHUB = {
    ...GITLAB,
    nothingFoundHint:
      "Sign in below, set GITHUB_TOKEN, or run 'gh auth login' (install the GitHub CLI first if you don't have it).",
    choices: [
      {
        level: { ...HOST, typed: { label: "Other instance…", placeholder: "github.example.com" } },
        look: { label: "GitHub host" },
        options: [{ id: "github.com", name: "github.com", foundIn: ["gh"] }],
      },
    ],
  }
  const picker = (name: string) => screen.getByRole("combobox", { name })
  const optionsOf = (select: HTMLElement) =>
    Array.from(select.querySelectorAll("option"), (option) => option.textContent)
  const badges = () =>
    Array.from(
      document.querySelectorAll('ul[aria-label="Found in"] > li'),
      (badge) => badge.textContent,
    )
  const signIns = (sent: ReadonlyArray<ViewRequest>) =>
    sent.flatMap((request) =>
      request._tag === "ActOnCredential" && request.action._tag === "SignIn"
        ? [
            {
              method: request.action.method,
              fields: Object.fromEntries(
                Object.entries(request.action.fields).map(([name, value]) => [
                  name,
                  Redacted.value(value),
                ]),
              ),
              targets: request.action.targets,
              typed: request.action.typed,
            },
          ]
        : [],
    )

  it("draws the host picker above the tabs, with the chosen host's badges, Other instance… and Reload in place of Check again, after the block's hint", async () => {
    const { sent } = lived(GITLAB)
    const select = picker("GitLab host:")
    expect(optionsOf(select)).toEqual(["gitlab.com", "gitlab.corp.example", "Other instance…"])
    expect(badges()).toEqual([])
    await userEvent.setup().selectOptions(select, "gitlab.corp.example")
    expect(badges()).toEqual(["glab"])
    expect(looks(sent)).toEqual([{ host: "https://gitlab.corp.example" }])
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull()
    const reload = screen.getByRole("button", { name: "Reload" })
    expect(reload.getAttribute("title")).toBe(
      "Re-read the CLI's config, refresh trust, and re-check credentials",
    )
    expect(screen.getByTestId("auth-check-again").textContent).toBe(
      "No existing credentials found. Sign in below, set GITLAB_TOKEN, or run 'glab auth login' (install the GitLab CLI first if you don't have it).",
    )
    const tabs = screen.getByRole("tablist")
    expect(select.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeGreaterThan(
      0,
    )
    const field = screen.getByLabelText("GitLab Instance URL")
    expect(screen.getByRole("tabpanel").contains(field)).toBe(true)
    expect(field.getAttribute("placeholder")).toBe("https://gitlab.com")
    expect(document.getElementById(field.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
      "Leave blank for the GitLab host above.",
    )
    await click("Reload")
    expect(looks(sent)).toEqual([{ host: "https://gitlab.corp.example" }, "everywhere"])
  })

  it("looks for a login at a host picked from the list, signed out, and at none for Other instance…, a switch's form, or a block whose engine takes no CheckAgain", async () => {
    const user = userEvent.setup()
    const { sent, move } = lived(GITLAB)
    await user.selectOptions(picker("GitLab host:"), "gitlab.corp.example")
    move({ _tag: "Detecting" })
    move(GITLAB)
    expect((picker("GitLab host:") as HTMLSelectElement).selectedOptions[0]?.textContent).toBe(
      "gitlab.corp.example",
    )
    await user.selectOptions(picker("GitLab host:"), "gitlab.com")
    await user.selectOptions(picker("GitLab host:"), "Other instance…")
    expect(looks(sent)).toEqual([
      { host: "https://gitlab.corp.example" },
      { host: "https://gitlab.com" },
    ])
    cleanup()
    const off = lived(GITLAB, undefined, undefined, ["SignIn"])
    await user.selectOptions(picker("GitLab host:"), "gitlab.corp.example")
    expect(off.sent).toEqual([])
    cleanup()
    const switching = lived({
      _tag: "Switching",
      identity: IDENTITY,
      source: "env",
      methods: [PAT],
      defaultMethod: "pat",
      choices: [GITLAB_HOST],
    })
    await user.selectOptions(picker("GitLab host:"), "gitlab.corp.example")
    expect(switching.sent).toEqual([])
  })

  it("draws the picker with no Reload while the engine takes no CheckAgain, and the hint's row not at all", () => {
    const { nothingFound: _, nothingFoundHint: __, ...off } = GITLAB
    lived(off, undefined, undefined, ["SignIn"])
    expect(optionsOf(picker("GitLab host:"))).toEqual([
      "gitlab.com",
      "gitlab.corp.example",
      "Other instance…",
    ])
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull()
    expect(screen.queryByTestId("auth-check-again")).toBeNull()
  })

  it("signs in at the host picked, or at the Instance URL typed in its place, and shows the engine's refusal of a typed one at its field", async () => {
    const refusal =
      "Runbooks sends a typed host's token only over https://. The runbook's author can pin an http:// instance with instanceUrl and allowPlainHttp."
    const { sent } = lived(GITLAB, (request) =>
      request._tag === "ActOnCredential" &&
      request.action._tag === "SignIn" &&
      request.action.typed?.["host"]?.startsWith("http://") === true
        ? refusal
        : undefined,
    )
    const user = userEvent.setup()
    await user.selectOptions(picker("GitLab host:"), "gitlab.corp.example")
    await user.type(screen.getByLabelText(/^Token/), "glpat-one")
    await click("Authenticate")
    const field = screen.getByLabelText("GitLab Instance URL")
    await user.type(field, "http://gitlab.example.com")
    await user.type(screen.getByLabelText(/^Token/), "glpat-two")
    await click("Authenticate")
    expect(signIns(sent)).toEqual([
      {
        method: "pat",
        fields: { token: "glpat-one" },
        targets: { host: "https://gitlab.corp.example" },
        typed: undefined,
      },
      {
        method: "pat",
        fields: { token: "glpat-two" },
        targets: undefined,
        typed: { host: "http://gitlab.example.com" },
      },
    ])
    expect(screen.getByRole("alert").textContent).toBe(refusal)
    expect(screen.getByLabelText(/^Token/)).toHaveProperty("value", "")
    expect(field.getAttribute("aria-invalid")).toBe("true")
    expect(field.getAttribute("aria-describedby")?.split(" ")).toContain(
      screen.getByRole("alert").id,
    )
    await user.type(field, "x")
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it.each(OLDER_ANSWERS)(
    "keeps a later sign-in's refusal at the Instance URL when an earlier one %s after it",
    async (_, older) => {
      const answer = askedOf(GITLAB)
      const user = userEvent.setup()
      await user.type(screen.getByLabelText("GitLab Instance URL"), "one.example")
      for (const token of ["glpat-one", "glpat-two"]) {
        await user.type(screen.getByLabelText(/^Token/), token)
        await click("Authenticate")
      }
      await answer(1, "The second was refused.")
      await answer(0, older)
      expect(screen.getByRole("alert").textContent).toBe("The second was refused.")
    },
  )

  it("focuses the Instance URL field on Other instance…, leaving the host picked", async () => {
    lived(GITLAB)
    const user = userEvent.setup()
    const select = picker("GitLab host:")
    await user.selectOptions(select, "gitlab.corp.example")
    await user.selectOptions(select, "Other instance…")
    expect(document.activeElement).toBe(screen.getByLabelText("GitLab Instance URL"))
    expect((select as HTMLSelectElement).selectedOptions[0]?.textContent).toBe(
      "gitlab.corp.example",
    )
  })

  it("opens a field labelled as the picker on a block that gives none, and signs in only once it holds a host", async () => {
    const { sent } = lived(GITHUB)
    const user = userEvent.setup()
    const select = picker("GitHub host:")
    expect(optionsOf(select)).toEqual(["github.com", "Other instance…"])
    expect(badges()).toEqual(["gh"])
    expect(screen.queryByLabelText("GitHub host")).toBeNull()
    await user.selectOptions(select, "Other instance…")
    const field = screen.getByLabelText("GitHub host")
    expect(document.activeElement).toBe(field)
    expect(field.getAttribute("placeholder")).toBe("github.example.com")
    expect(badges()).toEqual([])
    await user.type(screen.getByLabelText(/^Token/), "ghp_one")
    expect(screen.getByRole("button", { name: "Authenticate" })).toHaveProperty("disabled", true)
    await user.type(field, " ghe.example.com ")
    expect(screen.getByLabelText(/^Token/)).toHaveProperty("value", "")
    await user.type(screen.getByLabelText(/^Token/), "ghp_one")
    await click("Authenticate")
    await user.selectOptions(select, "github.com")
    expect(screen.queryByLabelText("GitHub host")).toBeNull()
    await user.type(screen.getByLabelText(/^Token/), "ghp_two")
    await click("Authenticate")
    expect(signIns(sent).map(({ targets, typed }) => [targets, typed])).toEqual([
      [undefined, { host: "ghe.example.com" }],
      [{ host: "github.com" }, undefined],
    ])
  })

  it("starts on the host the engine marks as the default, and signs in at it", async () => {
    const { sent } = lived({
      ...GITLAB,
      choices: [{ ...GITLAB_HOST, options: [GITLAB_COM, marked(CORP)] }],
    })
    const select = picker("GitLab host:")
    expect((select as HTMLSelectElement).selectedOptions[0]?.textContent).toBe(
      "gitlab.corp.example",
    )
    expect(badges()).toEqual(["glab"])
    const user = userEvent.setup()
    await user.type(screen.getByLabelText(/^Token/), "glpat-corp")
    await click("Authenticate")
    expect(signIns(sent).map(({ targets }) => targets)).toEqual([
      { host: "https://gitlab.corp.example" },
    ])
  })

  it("selects no host when none is marked and several are listed, and keeps Authenticate off until one is picked", async () => {
    const { sent } = lived({
      ...GITLAB,
      choices: [{ ...GITLAB_HOST, options: [GITLAB_COM, CORP] }],
    })
    const select = picker("GitLab host:") as HTMLSelectElement
    expect(select.value).toBe("")
    expect(badges()).toEqual([])
    const user = userEvent.setup()
    await user.type(screen.getByLabelText(/^Token/), "glpat-one")
    expect(screen.getByRole("button", { name: "Authenticate" })).toHaveProperty("disabled", true)
    await user.selectOptions(select, "gitlab.corp.example")
    await user.type(screen.getByLabelText(/^Token/), "glpat-two")
    await click("Authenticate")
    expect(signIns(sent).map(({ targets }) => targets)).toEqual([
      { host: "https://gitlab.corp.example" },
    ])
  })

  it("never sends a token typed for one host to another: the host dropped by the listing leaves nothing selected, and a new host asks for the token again", async () => {
    const block = lived(GITLAB)
    const user = userEvent.setup()
    const token = () => screen.getByLabelText(/^Token/) as HTMLInputElement
    const authenticate = () => screen.getByRole("button", { name: "Authenticate" })
    await user.selectOptions(picker("GitLab host:"), "gitlab.corp.example")
    await user.type(token(), "glpat-FOR-CORP")
    expect(authenticate()).toHaveProperty("disabled", false)
    block.move({ ...GITLAB, choices: [{ ...GITLAB_HOST, options: [GITLAB_COM] }] })
    const select = picker("GitLab host:") as HTMLSelectElement
    expect(select.value).toBe("")
    expect(badges()).toEqual([])
    expect(token().value).toBe("")
    expect(authenticate()).toHaveProperty("disabled", true)
    await user.selectOptions(select, "gitlab.com")
    expect(token().value).toBe("")
    await user.type(token(), "glpat-FOR-COM")
    await click("Authenticate")
    block.move(GITLAB)
    await user.selectOptions(picker("GitLab host:"), "gitlab.corp.example")
    await user.type(token(), "glpat-FOR-CORP-AGAIN")
    await user.selectOptions(picker("GitLab host:"), "gitlab.com")
    expect(token().value).toBe("")
    expect(authenticate()).toHaveProperty("disabled", true)
    expect(
      signIns(block.sent).map(({ fields, targets }) => [fields["token"], targets?.["host"]]),
    ).toEqual([["glpat-FOR-COM", "https://gitlab.com"]])
  })

  it("never sends the token typed for a listed host to a host typed under Other instance…: choosing it draws the token field anew", async () => {
    const { sent } = lived(GITHUB)
    const user = userEvent.setup()
    const token = () => screen.getByLabelText(/^Token/) as HTMLInputElement
    await user.type(token(), "ghp_FOR_GITHUB_COM")
    expect(screen.getByRole("button", { name: "Authenticate" })).toHaveProperty("disabled", false)
    await user.selectOptions(picker("GitHub host:"), "Other instance…")
    expect(token().value).toBe("")
    await user.type(screen.getByLabelText("GitHub host"), "ghe.example.com")
    await user.type(token(), "ghp_FOR_GHE")
    await click("Authenticate")
    expect(
      signIns(sent).map(({ fields, targets, typed }) => [fields["token"], targets, typed]),
    ).toEqual([["ghp_FOR_GHE", undefined, { host: "ghe.example.com" }]])
  })

  it("takes a token typed while no host was shown when the person chooses Other instance… instead of one", async () => {
    lived({
      ...GITHUB,
      choices: [
        {
          ...GITHUB.choices[0],
          options: [
            { id: "github.com", name: "github.com" },
            { id: "ghe.corp.example", name: "ghe.corp.example" },
          ],
        },
      ],
    })
    const user = userEvent.setup()
    const token = () => screen.getByLabelText(/^Token/) as HTMLInputElement
    await user.type(token(), "ghp_FOR_NO_HOST")
    await user.selectOptions(picker("GitHub host:"), "Other instance…")
    expect(token().value).toBe("")
  })

  describe("with two levels in one form", () => {
    const GROUP = {
      level: { name: "group", label: "Group", chosen: "beforeSignIn" },
      look: { label: "Group" },
      options: [
        { id: "platform", name: "Platform" },
        { id: "data", name: "Data" },
      ],
    }
    const TWO = { ...GITLAB, choices: [GITLAB_HOST, GROUP] }
    const token = () => screen.getByLabelText(/^Token/) as HTMLInputElement
    const authenticate = () => screen.getByRole("button", { name: "Authenticate" })

    it("draws a picker for each level, and Reload once, with the last", () => {
      lived(TWO)
      expect((picker("GitLab host:") as HTMLSelectElement).selectedOptions[0]?.textContent).toBe(
        "gitlab.com",
      )
      expect((picker("Group:") as HTMLSelectElement).value).toBe("")
      const reloads = screen.getAllByRole("button", { name: "Reload" })
      expect(reloads).toHaveLength(1)
      expect(reloads[0]?.closest('[data-testid="auth-choice"]')).toBe(
        picker("Group:").closest('[data-testid="auth-choice"]'),
      )
    })

    it("keeps Authenticate off until each level that offers several shows a target, and sends each level's", async () => {
      const { sent } = lived(TWO)
      const user = userEvent.setup()
      await user.type(token(), "glpat-one")
      expect(authenticate()).toHaveProperty("disabled", true)
      await user.selectOptions(picker("Group:"), "Data")
      await user.type(token(), "glpat-two")
      expect(authenticate()).toHaveProperty("disabled", false)
      await click("Authenticate")
      expect(
        signIns(sent).map(({ fields, targets, typed }) => [fields["token"], targets, typed]),
      ).toEqual([["glpat-two", { host: "https://gitlab.com", group: "data" }, undefined]])
    })

    it("sends the text typed at one level in place of its target, and the other level's target beside it", async () => {
      const { sent } = lived(TWO)
      const user = userEvent.setup()
      await user.selectOptions(picker("Group:"), "Platform")
      await user.type(screen.getByLabelText("GitLab Instance URL"), "gitlab.example.com")
      await user.type(token(), "glpat-typed")
      await click("Authenticate")
      expect(
        signIns(sent).map(({ fields, targets, typed }) => [fields["token"], targets, typed]),
      ).toEqual([["glpat-typed", { group: "platform" }, { host: "gitlab.example.com" }]])
    })

    it("takes the token typed when either level changes what it shows", async () => {
      lived(TWO)
      const user = userEvent.setup()
      await user.selectOptions(picker("Group:"), "Data")
      await user.type(token(), "glpat-one")
      await user.selectOptions(picker("GitLab host:"), "gitlab.corp.example")
      expect(token().value).toBe("")
      await user.type(token(), "glpat-two")
      await user.selectOptions(picker("Group:"), "Platform")
      expect(token().value).toBe("")
    })
  })

  describe("a token typed while one host shows", () => {
    const token = () => screen.getByLabelText(/^Token/) as HTMLInputElement
    const authenticate = () => screen.getByRole("button", { name: "Authenticate" })
    const field = () => screen.getByLabelText("GitLab Instance URL")
    const sentTo = (sent: ReadonlyArray<ViewRequest>) =>
      signIns(sent).map(({ fields, targets, typed }) => [fields["token"], targets, typed])

    it("never goes to an Instance URL edited in after it: the token goes with the change, and Authenticate asks for it again", async () => {
      const { sent } = lived(GITLAB)
      const user = userEvent.setup()
      await user.selectOptions(picker("GitLab host:"), "gitlab.corp.example")
      await user.type(token(), "glpat-FOR-CORP")
      expect(authenticate()).toHaveProperty("disabled", false)
      await user.type(field(), "gitlab.example.com")
      expect(token().value).toBe("")
      expect(authenticate()).toHaveProperty("disabled", true)
      await user.type(token(), "glpat-FOR-EXAMPLE")
      await click("Authenticate")
      expect(sentTo(sent)).toEqual([
        ["glpat-FOR-EXAMPLE", undefined, { host: "gitlab.example.com" }],
      ])
    })

    it("never goes from one Instance URL to another, nor back to a listed host once the box is cleared", async () => {
      const { sent } = lived(GITLAB)
      const user = userEvent.setup()
      await user.type(field(), "gitlab.one.example")
      await user.type(token(), "glpat-FOR-ONE")
      await user.clear(field())
      await user.type(field(), "gitlab.two.example")
      expect(token().value).toBe("")
      await user.type(token(), "glpat-FOR-TWO")
      await user.clear(field())
      expect(token().value).toBe("")
      await user.type(token(), "glpat-FOR-COM")
      await click("Authenticate")
      expect(sentTo(sent)).toEqual([["glpat-FOR-COM", { host: "https://gitlab.com" }, undefined]])
    })

    it("stays gone when the URL is edited back to what it was", async () => {
      lived(GITLAB)
      const user = userEvent.setup()
      await user.type(field(), "gitlab.one.example")
      await user.type(token(), "glpat-FOR-ONE")
      await user.type(field(), "x")
      expect(token().value).toBe("")
      await user.type(field(), "{Backspace}")
      expect((field() as HTMLInputElement).value).toBe("gitlab.one.example")
      expect(token().value).toBe("")
      expect(authenticate()).toHaveProperty("disabled", true)
    })

    it("never goes to an Instance URL put in place of another by one change, such as a paste over the text selected", async () => {
      const { sent } = lived(GITLAB)
      const user = userEvent.setup()
      await user.type(field(), "gitlab.one.example")
      await user.type(token(), "glpat-FOR-ONE")
      // One change event with no empty box between, as a paste over a selection sends.
      fireEvent.change(field(), { target: { value: "gitlab.two.example" } })
      expect(token().value).toBe("")
      expect(authenticate()).toHaveProperty("disabled", true)
      await user.type(token(), "glpat-FOR-TWO")
      await click("Authenticate")
      expect(sentTo(sent)).toEqual([["glpat-FOR-TWO", undefined, { host: "gitlab.two.example" }]])
    })

    it("goes when a host typed under Other instance… changes too, with nothing sent", async () => {
      const { sent } = lived(GITHUB)
      const user = userEvent.setup()
      await user.selectOptions(picker("GitHub host:"), "Other instance…")
      const host = screen.getByLabelText("GitHub host")
      await user.type(host, "ghe.one.example")
      await user.type(token(), "ghp_FOR_ONE")
      await user.type(host, "x")
      expect(token().value).toBe("")
      expect(sent).toEqual([])
    })

    it("stays while the URL changes only by the blanks around it", async () => {
      const { sent } = lived(GITLAB)
      const user = userEvent.setup()
      await user.type(field(), "gitlab.one.example")
      await user.type(token(), "glpat-FOR-ONE")
      await user.type(field(), " ")
      expect(token().value).toBe("glpat-FOR-ONE")
      await click("Authenticate")
      expect(sentTo(sent)).toEqual([["glpat-FOR-ONE", undefined, { host: "gitlab.one.example" }]])
    })
  })

  it("keeps the person's pick through a Reload that lists it, and after one that dropped it shows no host until they pick again", async () => {
    const block = lived(GITLAB)
    const user = userEvent.setup()
    await user.selectOptions(picker("GitLab host:"), "gitlab.corp.example")
    await click("Reload")
    block.move({ _tag: "Detecting" })
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull()
    block.move(GITLAB)
    expect((picker("GitLab host:") as HTMLSelectElement).selectedOptions[0]?.textContent).toBe(
      "gitlab.corp.example",
    )
    await click("Reload")
    block.move({ _tag: "Detecting" })
    block.move({ ...GITLAB, choices: [{ ...GITLAB_HOST, options: [GITLAB_COM] }] })
    expect((picker("GitLab host:") as HTMLSelectElement).value).toBe("")
    await user.type(screen.getByLabelText(/^Token/), "glpat-one")
    expect(screen.getByRole("button", { name: "Authenticate" })).toHaveProperty("disabled", true)
    expect(signIns(block.sent)).toEqual([])
    expect(looks(block.sent)).toEqual([
      { host: "https://gitlab.corp.example" },
      "everywhere",
      "everywhere",
    ])
  })

  it("says how many targets the listing left out, and where to type one of them", () => {
    const noted = () => screen.queryByTestId("auth-more")?.textContent
    lived({ ...GITLAB, choices: [{ ...GITLAB_HOST, optionsMore: 20 }] })
    expect(noted()).toBe("and 20 more not listed: type one in the GitLab Instance URL field")
    cleanup()
    lived({ ...GITLAB, choices: [GITLAB_HOST] })
    expect(noted()).toBeUndefined()
    cleanup()
    lived({
      ...GITLAB,
      choices: [{ ...GITLAB_HOST, look: { label: "GitLab host" }, optionsMore: 1 }],
    })
    expect(noted()).toBe("and 1 more not listed: choose Other instance…")
    cleanup()
    lived({
      ...GITLAB,
      choices: [
        {
          ...GITLAB_HOST,
          look: { label: "GitLab host" },
          level: { name: "host", label: "Host", chosen: "beforeSignIn" },
          optionsMore: 1,
        },
      ],
    })
    expect(noted()).toBe("and 1 more not listed")
  })

  it("draws the picker and Reload after an error from detection, above the error, with no Check again", async () => {
    const { sent } = lived({
      _tag: "SignedOut",
      methods: [PAT],
      defaultMethod: "pat",
      lastError: {
        _tag: "CredentialError",
        kind: "notSignedIn",
        message: "It checks at most 5 hosts for a provider in a source, so it didn't check 4.",
      },
      choices: [GITLAB_HOST],
    })
    expect(screen.getByRole("alert").textContent).toBe(
      "Not signed in: It checks at most 5 hosts for a provider in a source, so it didn't check 4.",
    )
    expect(
      picker("GitLab host:").compareDocumentPosition(screen.getByRole("alert")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeGreaterThan(0)
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull()
    expect(screen.getByLabelText("GitLab Instance URL")).toBeDefined()
    await click("Reload")
    expect(actions(sent)).toEqual(["CheckAgain"])
  })

  it("draws no picker for a level that offers no choice, keeps Check again, and sends no target for it", async () => {
    const { sent } = lived({
      ...GITLAB,
      choices: [
        {
          level: { name: "host", label: "Host", chosen: "beforeSignIn" },
          look: { label: "GitLab host" },
          options: [GITLAB_COM],
        },
      ],
    })
    expect(screen.queryByRole("combobox")).toBeNull()
    expect(screen.getByRole("button", { name: "Check again" })).toBeDefined()
    await userEvent.setup().type(screen.getByLabelText(/^Token/), "glpat-one")
    await click("Authenticate")
    expect(signIns(sent)).toEqual([
      { method: "pat", fields: { token: "glpat-one" }, targets: undefined, typed: undefined },
    ])
  })

  describe("when the block is signed in", () => {
    const ME = {
      principal: "alice",
      kind: "user",
      method: "pat",
      targets: { host: { id: "https://gitlab.com", name: "gitlab.com" } },
    }
    const READY = {
      _tag: "Ready",
      identity: ME,
      source: "env",
      switch: { level: "host", label: "Host" },
    }
    const SWITCHING = {
      _tag: "Switching",
      identity: ME,
      source: "env",
      methods: [PAT],
      defaultMethod: "pat",
      choices: [{ ...GITLAB_HOST, options: [marked(GITLAB_COM), CORP] }],
    }

    it("offers Switch host beside Sign out, which sends the level", async () => {
      const { sent } = lived(READY)
      expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
        "Switch host",
        "Sign out",
      ])
      await click("Switch host")
      expect(sent).toEqual([{ _tag: "ActOnCredential", action: { _tag: "Switch", level: "host" } }])
      cleanup()
      lived({ _tag: "Ready", identity: ME, source: "env" })
      expect(screen.queryByRole("button", { name: "Switch host" })).toBeNull()
      cleanup()
      lived({ ...READY, change: { level: "tenant", label: "Tenant" } })
      expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
        "Change tenant",
        "Switch host",
        "Sign out",
      ])
    })

    it("draws the form with the login it has, starting on the host the block has, with no Reload, and Cancel", async () => {
      const { sent } = lived(SWITCHING)
      expect(screen.getByTestId("block-status").textContent).toBe(
        "Sign in at another GitLab host below. The login you have stays until the new sign-in is accepted.",
      )
      expect(
        Array.from(
          document.querySelectorAll('dl[aria-label="Signed in as"] dd'),
          (item) => item.textContent,
        )[0],
      ).toBe("alice")
      const select = picker("GitLab host:")
      expect((select as HTMLSelectElement).selectedOptions[0]?.textContent).toBe("gitlab.com")
      expect(optionsOf(select)).toEqual(["gitlab.com", "gitlab.corp.example", "Other instance…"])
      expect(screen.queryByRole("button", { name: "Reload" })).toBeNull()
      expect(screen.queryByRole("button", { name: "Check again" })).toBeNull()
      expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull()
      await click("Cancel")
      expect(actions(sent)).toEqual(["Cancel"])
    })

    it("focuses the host picker when the switch opens, and Switch host again where it closes", async () => {
      const { move } = lived(READY)
      move(SWITCHING)
      expect(document.activeElement).toBe(picker("GitLab host:"))
      move(READY)
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Switch host" }))
    })

    it("signs in at the host picked, or typed in its place, as a signed-out form does", async () => {
      const { sent } = lived(SWITCHING)
      const user = userEvent.setup()
      await user.selectOptions(picker("GitLab host:"), "gitlab.corp.example")
      await user.type(screen.getByLabelText(/^Token/), "glpat-new")
      await click("Authenticate")
      await user.type(screen.getByLabelText("GitLab Instance URL"), "gitlab.example.com")
      await user.type(screen.getByLabelText(/^Token/), "glpat-typed")
      await click("Authenticate")
      expect(signIns(sent)).toEqual([
        {
          method: "pat",
          fields: { token: "glpat-new" },
          targets: { host: "https://gitlab.corp.example" },
          typed: undefined,
        },
        {
          method: "pat",
          fields: { token: "glpat-typed" },
          targets: undefined,
          typed: { host: "gitlab.example.com" },
        },
      ])
    })

    it("says why a sign-in did not switch, keeping the host picked and the form it was on", async () => {
      const { move } = lived(SWITCHING)
      const user = userEvent.setup()
      await user.selectOptions(picker("GitLab host:"), "gitlab.corp.example")
      await user.type(screen.getByLabelText(/^Token/), "glpat-bad")
      await click("Authenticate")
      move({ _tag: "SigningIn", method: "pat", waiting: false })
      expect(screen.getByText("Signing in.")).toBeDefined()
      move({
        ...SWITCHING,
        lastError: {
          _tag: "CredentialError",
          kind: "accessDenied",
          message: "The host refused it.",
        },
      })
      expect(screen.getByRole("alert").textContent).toBe("Not switched: The host refused it.")
      expect((picker("GitLab host:") as HTMLSelectElement).selectedOptions[0]?.textContent).toBe(
        "gitlab.corp.example",
      )
      expect(screen.getByLabelText(/^Token/)).toHaveProperty("value", "")
      move(READY)
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Switch host" }))
    })

    it("starts a switch on the host the block has, not on one picked before it was signed in", async () => {
      const { move } = lived(GITLAB)
      await userEvent.setup().selectOptions(picker("GitLab host:"), "gitlab.corp.example")
      move(READY)
      move(SWITCHING)
      expect((picker("GitLab host:") as HTMLSelectElement).selectedOptions[0]?.textContent).toBe(
        "gitlab.com",
      )
    })
  })
})

describe("the tenant rows of a service principal", () => {
  const SERVICE_PRINCIPAL = { ...IDENTITY, kind: "servicePrincipal" }
  const ROWS = [
    { role: "landing zone", id: "t-1", name: "Fake Contoso", status: "reachable" },
    {
      role: "billing",
      id: "t-2",
      name: "Fake Fabrikam",
      status: "needsMfa",
      message: "It wants MFA.",
    },
    { role: "other", id: "t-3", name: "Fake Other", status: "unknown", message: "No answer." },
    { role: "denied", id: "t-4", status: "noAccess", message: "No access." },
  ]
  const HINT =
    "A service principal can't sign in to another tenant here. Give it access to the tenants it needs, then Check again."

  it("offers no sign-in to a tenant, which has no user to sign in, and says why", () => {
    drawn({ _tag: "Ready", identity: SERVICE_PRINCIPAL, source: "env", reach: ROWS })
    expect(screen.getByText("Signed in.")).toBeDefined()
    expect(screen.queryByRole("button", { name: /^Sign in to/ })).toBeNull()
    expect(screen.getByText(HINT)).toBeDefined()
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Check again",
      "Sign out",
    ])
  })

  it.each([
    ["role", "A role"],
    ["serviceAccount", "A service account"],
  ])("offers no sign-in to a login of the kind %s either, and names it", (kind, named) => {
    drawn({ _tag: "Ready", identity: { ...IDENTITY, kind }, source: "env", reach: ROWS })
    expect(screen.queryByRole("button", { name: /^Sign in to/ })).toBeNull()
    expect(screen.getByText(HINT.replace("A service principal", named))).toBeDefined()
  })

  it("says nothing of it when every tenant answers, and a user's login offers the sign-in", () => {
    drawn({
      _tag: "Ready",
      identity: SERVICE_PRINCIPAL,
      source: "env",
      reach: [ROWS[0]],
    })
    expect(screen.queryByText(HINT)).toBeNull()
    cleanup()
    drawn({ _tag: "Ready", identity: IDENTITY, source: "env", reach: ROWS })
    expect(screen.queryByText(HINT)).toBeNull()
    expect(screen.getByRole("button", { name: "Sign in to Fake Fabrikam" })).toBeDefined()
  })
})

describe("names and words a provider gives, drawn in the card", () => {
  const HOSTILE = "\u202e\u200b\u0007"
  const TENANT = { id: "00000000-0000-0000-0000-0000000fab01", name: `Fake${HOSTILE}Fabrikam` }
  const IDENTITY_OF = {
    ...IDENTITY,
    principal: `user${HOSTILE}@fabrikam.example`,
    targets: {
      tenant: TENANT,
      subscription: { id: "00000000-0000-0000-0000-00000000b001", name: `Prod${HOSTILE}uction` },
    },
    warnings: [{ message: `Verify${HOSTILE} the roles.` }],
  }
  const MARKS = ["U+202E", "U+200B", "U+0007"]

  const marked = (count: number) => {
    const text = document.body.textContent ?? ""
    for (const character of HOSTILE) expect(text).not.toContain(character)
    const marks = Array.from(document.querySelectorAll("mark"), (mark) => mark.textContent)
    for (const name of MARKS) expect(marks.filter((mark) => mark === name)).toHaveLength(count)
  }

  it("marks the characters in the principal, the targets and the warnings of a login it found", () => {
    drawn({ _tag: "Found", identity: IDENTITY_OF, source: "env" })
    marked(4)
  })

  it("marks them in a signed-in card's identity, and in the tenant a row names, and the sign-in to it", () => {
    drawn({
      _tag: "Ready",
      identity: IDENTITY_OF,
      source: "env",
      reach: [{ role: "billing", ...TENANT, status: "needsMfa", message: "It wants MFA." }],
    })
    marked(6)
    expect(screen.getByRole("button", { name: /^Sign in to Fake/ })).toBeDefined()
  })

  it("marks them in the targets it lists to choose from, and in the one that needs a sign-in", () => {
    drawn({
      _tag: "ChoosingTarget",
      level: { name: "tenant", label: "Tenant", chosen: "afterSignIn", reach: true },
      options: [TENANT],
      chosen: {},
      identity: IDENTITY_OF,
      current: "00000000-0000-0000-0000-0000000c0501",
      needsSignIn: { ...TENANT, message: "It wants you." },
    })
    marked(7)
  })

  const readable = () => {
    const found: Array<string> = []
    for (const element of document.body.querySelectorAll("*")) {
      for (const name of element.getAttributeNames()) found.push(element.getAttribute(name) ?? "")
      for (const node of element.childNodes)
        if (node.nodeType === 3) found.push(node.textContent ?? "")
    }
    return found
  }

  it("draws a provider whose principal, tenant, subscription and warning hold invisible characters marked in every state that shows them, with none raw in any text or attribute", () => {
    const SUBSCRIPTION = IDENTITY_OF.targets.subscription
    const SUBSCRIPTIONS = { name: "subscription", label: "Subscription", chosen: "afterSignIn" }
    const TENANTS = { ...SUBSCRIPTIONS, name: "tenant", label: "Tenant", reach: true }
    const states: ReadonlyArray<readonly [string, Record<string, unknown>, number]> = [
      ["Found", { _tag: "Found", identity: IDENTITY_OF, source: "env" }, 4],
      ["Confirming", { _tag: "Confirming", identity: IDENTITY_OF, source: "env" }, 4],
      ["Ready", { _tag: "Ready", identity: IDENTITY_OF, source: "env" }, 4],
      ["Expired", { _tag: "Expired", identity: IDENTITY_OF, source: "env" }, 4],
      [
        "RequirementNotMet",
        {
          _tag: "RequirementNotMet",
          identity: IDENTITY_OF,
          unmet: [{ kind: "scopes", scopes: ["repo"] }],
        },
        4,
      ],
      [
        "ChoosingTarget, at the subscription",
        {
          _tag: "ChoosingTarget",
          level: SUBSCRIPTIONS,
          options: [SUBSCRIPTION],
          chosen: { tenant: TENANT },
          identity: IDENTITY_OF,
        },
        5,
      ],
      [
        "ChoosingTarget, at a tenant that wants a sign-in",
        {
          _tag: "ChoosingTarget",
          level: TENANTS,
          options: [TENANT],
          chosen: {},
          identity: IDENTITY_OF,
          needsSignIn: { ...TENANT, message: "It wants you." },
        },
        7,
      ],
    ]
    const RAW = Array.from(HOSTILE, (character, at) => [character, MARKS[at]] as const)
    const problems: Array<string> = []
    for (const [which, json, count] of states) {
      drawn(json)
      for (const text of readable())
        for (const [character, name] of RAW)
          if (text.includes(character)) {
            const shown = RAW.reduce((cut, [raw]) => cut.replaceAll(raw, "?"), text.slice(0, 40))
            problems.push(`${which}: ${name} raw in "${shown}"`)
          }
      const marks = Array.from(document.querySelectorAll("mark"), (mark) => mark.textContent)
      for (const name of MARKS)
        if (marks.filter((mark) => mark === name).length !== count)
          problems.push(`${which}: not ${count} of ${name}`)
      cleanup()
    }
    expect(problems).toEqual([])
  })

  it("marks the characters in the labels of a field's choices, which a select draws as text, and signs in with the value as the provider gave it", async () => {
    const user = userEvent.setup()
    const profile = `dev${HOSTILE}`
    const sent = drawn({
      _tag: "SignedOut",
      methods: [
        {
          name: "profile",
          label: "Local Profile",
          fields: [
            {
              name: "profile",
              label: "Profile",
              required: true,
              secret: false,
              choices: [
                { value: profile, label: `Dev${HOSTILE} profile` },
                { value: "prod", label: "prod" },
              ],
            },
          ],
          defaults: {},
        },
      ],
    })
    const select = screen.getByLabelText(/^Profile/) as HTMLSelectElement
    expect(Array.from(select.options, (option) => option.textContent)).toEqual([
      "Dev[U+202E][U+200B][U+0007] profile",
      "prod",
    ])
    await user.selectOptions(select, "prod")
    await user.selectOptions(select, profile)
    await click("Authenticate")
    const signIn = sent.find(
      (request) => request._tag === "ActOnCredential" && request.action._tag === "SignIn",
    )
    if (signIn?._tag !== "ActOnCredential" || signIn.action._tag !== "SignIn")
      throw new Error(`sent ${JSON.stringify(sent)}`)
    expect(Redacted.value(signIn.action.fields["profile"] ?? Redacted.make("none"))).toBe(profile)
  })

  it("marks the characters in the page and the code a sign-in shows, whether or not the page is one a link opens", () => {
    drawn({
      _tag: "SigningIn",
      method: "sso",
      url: `javascript:${HOSTILE}\n\t`,
      code: `AB${HOSTILE}\n\tCD`,
      waiting: true,
    })
    marked(2)
    const marks = Array.from(document.querySelectorAll("mark"), (mark) => mark.textContent)
    expect(marks.filter((mark) => mark === "U+000A")).toHaveLength(2)
    expect(marks.filter((mark) => mark === "U+0009")).toHaveLength(2)
  })

  it.each([
    ["a role's tenant", { _tag: "Role", role: "billing" }],
    ["the tenant a choice waits on", { _tag: "Choice", level: "tenant", target: TENANT }],
  ])(
    "marks them in the name of %s, in the sentence that says the sign-in to it is under way",
    (_which, purpose) => {
      drawn({
        _tag: "SigningInTo",
        identity: IDENTITY,
        source: "env",
        purpose,
        code: "FAKE-CODE",
        waiting: true,
        reach: [{ role: "billing", ...TENANT, status: "needsMfa" }],
      })
      const sentence = screen.getByText(/^Signing in to /)
      expect(Array.from(sentence.querySelectorAll("mark"), (mark) => mark.textContent)).toEqual(
        MARKS,
      )
      marked(1)
    },
  )
})

describe("a sign-in that moves on while the person types in another block", () => {
  const TENANT = { name: "tenant", label: "Tenant", chosen: "afterSignIn" }
  const TARGET = { id: "00000000-0000-0000-0000-0000000c0501", name: "Fake Contoso" }
  const READY = {
    _tag: "Ready",
    identity: IDENTITY,
    source: "env",
    change: { level: "tenant", label: "Tenant" },
    switch: { level: "tenant", label: "Host" },
  }
  const CHOOSING = {
    _tag: "ChoosingTarget",
    level: TENANT,
    options: [TARGET],
    chosen: {},
    current: TARGET.id,
    identity: IDENTITY,
  }
  const SWITCHING = {
    _tag: "Switching",
    identity: IDENTITY,
    source: "env",
    methods: METHODS,
    choices: [
      { level: TENANT, look: { label: "Tenant" }, options: [TARGET, { id: "2", name: "Two" }] },
    ],
  }
  const TYPING = {
    _tag: "SignedOut",
    methods: METHODS,
    choices: [
      {
        level: { ...TENANT, typed: { label: "Other tenant…", placeholder: "contoso" } },
        look: { label: "Tenant" },
        options: [{ ...TARGET, default: true }],
      },
    ],
  }

  const inItsBlock = (json: Record<string, unknown>) => {
    const view = (next: Record<string, unknown>) => (
      <>
        <section data-class="credential">
          <input aria-label="Its own field" />
          <AuthView
            state={state(next)}
            takes={EVERY_ACTION}
            act={() => Effect.void}
            ask={() => Effect.succeed(undefined)}
            pickPath={() => Effect.succeed({ _tag: "Cancelled" })}
            block="aws"
            onPage={ON_PAGE}
          />
        </section>
        <section data-class="form">
          <input aria-label="Another block's field" />
        </section>
      </>
    )
    const { rerender } = render(view(json))
    return (next: Record<string, unknown>) => rerender(view(next))
  }

  const field = (name: string) => screen.getByRole("textbox", { name })

  it.each([
    ["the picker opens", READY, CHOOSING],
    ["the picker closes", CHOOSING, READY],
    ["the switch opens", READY, SWITCHING],
    ["the switch closes", SWITCHING, READY],
  ])("leaves the focus there when %s, and holds back no key", (_move, from, to) => {
    const move = inItsBlock(from)
    const elsewhere = field("Another block's field")
    elsewhere.focus()
    // Ends a hold an earlier test left.
    fireEvent.keyDown(elsewhere, { key: "Tab" })
    move(to)
    expect(document.activeElement).toBe(elsewhere)
    expect(fireEvent.keyDown(elsewhere, { key: "Enter", repeat: true })).toBe(true)
  })

  it("moves the focus from a field of its own", () => {
    const move = inItsBlock(READY)
    field("Its own field").focus()
    move(CHOOSING)
    expect(document.activeElement).toBe(screen.getByRole("group", { name: "Choose the Tenant" }))
  })

  it("leaves the focus there when a failed sign-in draws the typed target's field again", async () => {
    const move = inItsBlock(TYPING)
    await userEvent
      .setup()
      .selectOptions(screen.getByRole("combobox", { name: "Tenant:" }), "Other tenant…")
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Tenant" }))
    move({ _tag: "SigningIn", method: "credentials", waiting: true })
    const elsewhere = field("Another block's field")
    elsewhere.focus()
    move(TYPING)
    expect(document.activeElement).toBe(elsewhere)
  })
})

describe("the auth view while the login signs out", () => {
  const realImmediate = globalThis.setImmediate
  beforeEach(() => {
    realTimers()
    jest.useFakeTimers()
  })
  afterEach(() => {
    cleanup()
    jest.useRealTimers()
  })

  const SIGNING_OUT = "Signing out…"
  const turn = () =>
    new Promise<void>((done) => {
      realImmediate(() => done())
    })

  const wait = (millis: number) =>
    inReact(async () => {
      jest.advanceTimersByTime(millis)
      await turn()
    })

  const READY = {
    _tag: "Ready",
    identity: IDENTITY,
    source: "env",
    change: { level: "role", label: "Role" },
    switch: { level: "account", label: "Account" },
  }
  const WAITING = {
    method: "sso",
    url: "https://device.sso.example.com/",
    code: "ABCD-EFGH",
    waiting: true,
  }
  const HELD: Readonly<Record<string, Record<string, unknown>>> = {
    Ready: READY,
    Expired: { _tag: "Expired", identity: IDENTITY },
    RequirementNotMet: {
      _tag: "RequirementNotMet",
      unmet: [{ kind: "scopes", scopes: ["repo"] }],
    },
    ChoosingTarget: {
      _tag: "ChoosingTarget",
      level: { name: "role", label: "Role", chosen: "afterSignIn", optional: true },
      options: [{ id: "Admin", name: "Admin" }],
      chosen: {},
    },
    SigningIn: { _tag: "SigningIn", ...WAITING },
    SigningInTo: {
      _tag: "SigningInTo",
      identity: IDENTITY,
      source: "env",
      purpose: { _tag: "Role", role: "billing" },
      ...WAITING,
    },
  }
  const WITH_A_LINE = {
    Ready: "Signed in.",
    SigningIn: "Signing in.",
    SigningInTo: "Signing in to billing.",
  }
  const SIGNS_OUT_HERE = ["Ready", "Expired", "RequirementNotMet"]

  const held = (name: string, signingOut = false) => {
    const sent: string[] = []
    const answers: Array<() => void> = []
    const view = (json: Record<string, unknown> | undefined, leaving: boolean) => (
      <section data-class="credential">
        <input aria-label="elsewhere in the block" />
        <AuthView
          state={json === undefined ? undefined : state(json)}
          takes={EVERY_ACTION}
          signingOut={leaving}
          act={(request) =>
            Effect.suspend(() => {
              sent.push(...actions([request]))
              return Effect.callback<void>((resume) => {
                answers.push(() => resume(Effect.void))
              })
            })
          }
          ask={(request) =>
            Effect.sync(() => {
              sent.push(...actions([request]))
              return undefined
            })
          }
          pickPath={() => Effect.succeed({ _tag: "Cancelled" })}
          block="aws"
          onPage={ON_PAGE}
        />
      </section>
    )
    const { rerender } = render(view(HELD[name], signingOut))
    return {
      sent,
      move: (json: Record<string, unknown> | undefined, leaving = false) =>
        inReact(async () => {
          rerender(view(json, leaving))
          await turn()
        }),
      answer: () =>
        inReact(async () => {
          for (const resume of answers.splice(0)) resume()
          await turn()
        }),
    }
  }

  const buttons = () => Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
  const signOut = () => buttons().find((button) => button.textContent === "Sign out")!
  const line = () => screen.queryByTestId("auth-leaving")
  const unseen = (element: Element) => {
    const part = element.closest<HTMLElement>("[inert]")
    return part !== null && part.style.visibility === "hidden"
  }
  const heard = () =>
    screen.queryAllByRole("status").filter((region) => region.textContent === SIGNING_OUT)

  const checkGone = (name: string, before: ReadonlyArray<HTMLButtonElement>) => {
    expect(line()?.textContent).toBe(SIGNING_OUT)
    expect(line()?.querySelector("svg.animate-spin")?.getAttribute("aria-hidden")).toBe("true")
    expect(line()?.closest("[inert]")).toBeNull()
    expect(buttons().map((button) => before.indexOf(button))).toEqual([...before.keys()])
    expect(before.map(unseen)).toEqual(before.map(() => true))
    expect(before.some((button) => button.closest("[aria-hidden]") !== null)).toBe(false)
    const kept = WITH_A_LINE[name as keyof typeof WITH_A_LINE]
    const inLine = line()?.parentElement
    if (kept === undefined) {
      expect(inLine?.className).toBe("auth-over")
      expect(inLine?.nextElementSibling?.getAttribute("data-testid")).toBe("block-actions")
    } else {
      expect(inLine?.dataset["testid"]).toBe("block-status")
      expect(inLine?.classList.contains("auth-holds")).toBe(true)
      const old = inLine?.firstElementChild as HTMLElement
      expect([old.textContent, old.style.visibility]).toEqual([kept, "hidden"])
    }
    const prompt = screen.queryByText("Code:", { exact: false })
    if (prompt !== null) expect(unseen(prompt)).toBe(true)
    const targets = screen.queryByTestId("auth-targets")
    if (targets !== null) expect(unseen(targets)).toBe(true)
  }

  for (const name of Object.keys(HELD))
    it(`says so after 0.3 seconds in place of the buttons, when another started it: ${name}`, async () => {
      const { sent, move } = held(name)
      const before = buttons()
      await move(HELD[name], true)
      for (const button of buttons()) fireEvent.click(button)
      await wait(299)
      expect(line()).toBeNull()
      expect(before.some(unseen)).toBe(false)
      await wait(1)
      checkGone(name, before)
      expect(sent).toEqual([])
      await move(HELD[name])
      expect(line()).toBeNull()
      expect(before.some(unseen)).toBe(false)
    })

  for (const name of SIGNS_OUT_HERE)
    it(`says so after 0.3 seconds in place of the buttons, for a Sign out pressed here: ${name}`, async () => {
      const { sent, move } = held(name)
      const before = buttons()
      fireEvent.click(signOut())
      for (const button of buttons()) fireEvent.click(button)
      await wait(150)
      await move(HELD[name], true)
      for (const button of buttons()) fireEvent.click(button)
      await wait(149)
      expect(line()).toBeNull()
      await wait(1)
      checkGone(name, before)
      expect(sent).toEqual(["SignOut"])
    })

  it("shows nothing of a sign-out that ends within 0.3 seconds, and says nothing", async () => {
    const { move, answer } = held("Ready")
    fireEvent.click(signOut())
    await wait(299)
    await move({ _tag: "SignedOut", methods: METHODS })
    await answer()
    await wait(1_000)
    expect(line()).toBeNull()
    expect(heard()).toHaveLength(0)
  })

  it("shows the line alone for a block that starts over and is blocked", async () => {
    const { move } = held("Ready")
    await move(undefined, true)
    expect(document.body.textContent).toBe("")
    await wait(300)
    expect(line()?.textContent).toBe(SIGNING_OUT)
    await move(undefined)
    expect(line()).toBeNull()
  })

  for (const name of SIGNS_OUT_HERE)
    it(`gives the line the focus and Sign out has it back when the request is refused: ${name}`, async () => {
      const { answer } = held(name)
      const button = signOut()
      button.focus()
      fireEvent.click(button)
      await wait(300)
      expect(document.activeElement).toBe(line())
      await wait(100)
      expect(heard()).toHaveLength(0)
      await answer()
      expect(line()).toBeNull()
      expect(document.activeElement).toBe(button)
      expect(unseen(button)).toBe(false)
    })

  it("gives the new line the focus when the state changes during the sign-out", async () => {
    const { move } = held("Ready")
    signOut().focus()
    fireEvent.click(signOut())
    await wait(300)
    await move(HELD.Expired, true)
    expect(document.activeElement).toBe(line())
  })

  for (const name of ["ChoosingTarget", "SigningIn", "SigningInTo"])
    it(`gives the line the focus of a button that goes: ${name}`, async () => {
      const { move } = held(name)
      const cancel = buttons().find((button) => button.textContent === "Cancel")!
      cancel.focus()
      await move(HELD[name], true)
      await wait(300)
      expect(document.activeElement).toBe(line())
      await move({ _tag: "SignedOut", methods: METHODS })
      expect(line()).toBeNull()
      expect(document.activeElement).toBe(document.body)
    })

  it("leaves the focus of a person who has moved on, before the line or after it", async () => {
    for (const movedAt of [0, 300]) {
      const { answer } = held("Ready")
      signOut().focus()
      fireEvent.click(signOut())
      await wait(movedAt)
      const elsewhere = screen.getByLabelText("elsewhere in the block")
      elsewhere.focus()
      await wait(300 - movedAt)
      expect(document.activeElement).toBe(elsewhere)
      await answer()
      expect(document.activeElement).toBe(elsewhere)
      cleanup()
    }
  })

  it("sends no typed target while the login signs out", async () => {
    const { sent, move } = held("ChoosingTarget")
    const typed = {
      ...HELD["ChoosingTarget"],
      level: {
        name: "role",
        label: "Role",
        chosen: "afterSignIn",
        typed: { label: "Other role…", placeholder: "Admin" },
      },
    }
    await move(typed)
    fireEvent.click(screen.getByRole("button", { name: "Other role…" }))
    fireEvent.change(screen.getByRole("textbox", { name: "Role" }), {
      target: { value: "Auditor" },
    })
    const use = screen.getByRole("button", { name: "Use" })
    await move(typed, true)
    fireEvent.click(use)
    await wait(0)
    expect(sent).toEqual([])
    await move(typed)
    fireEvent.click(use)
    await wait(0)
    expect(sent).toEqual(["ChooseTarget role Auditor"])
  })

  it("has Signing out heard once where the line didn't take the focus", async () => {
    const { move } = held("Ready")
    await move(READY, true)
    await wait(300)
    expect(heard()).toHaveLength(0)
    await wait(100)
    expect(heard()).toHaveLength(1)
    const [region] = heard()
    await move({ _tag: "Detecting" }, true)
    expect(heard().map((now) => now === region)).toEqual([true])
    expect(line()?.textContent).toBe(SIGNING_OUT)
  })

  it("keeps the focus on the line, and says nothing more, when a block starts over", async () => {
    const { move } = held("Ready")
    signOut().focus()
    fireEvent.click(signOut())
    await wait(300)
    await move({ _tag: "Detecting" }, true)
    expect(document.activeElement).toBe(line())
    await wait(100)
    expect(heard()).toHaveLength(0)
  })
})
