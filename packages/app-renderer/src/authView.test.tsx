import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { Effect, Redacted, Schema } from "effect"
import type { ViewRequest } from "@runbooks/blocks/viewMap"
import {
  APPROVED_CREDENTIAL_ACTIONS,
  BlockView,
  MAX_TYPED_TARGET,
  MAX_UNMET_NAME,
  NEVER_WAITING_CREDENTIAL_ACTIONS,
} from "@runbooks/core/protocol"
import type { PathBrowse, Picked as PathPicked } from "./pickPath.ts"
import { installDom } from "./testDom.ts"

// The common auth view as a person uses it: each state the engine sends,
// drawn, and the actions its buttons and fields send, in a jsdom page.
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
afterEach(cleanup)

type State = NonNullable<Extract<BlockView, { readonly class: "credential" }>["credential"]>
type Taken = ReadonlyArray<
  NonNullable<Extract<BlockView, { readonly class: "credential" }>["credentialActions"]>[number]
>

/** Every credential action: a view drawn with it shows each button its state has. */
const EVERY_ACTION: Taken = [...APPROVED_CREDENTIAL_ACTIONS, ...NEVER_WAITING_CREDENTIAL_ACTIONS]

/** A state as it crosses from the engine: decoded from JSON, in a credential block's view. */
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

/** Regions to pick from, as a block's look lists them for a field. */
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

/** The blocks on the page: `aws`, the block drawn, and `keys`, a block it may read. */
const ON_PAGE = new Set(["aws", "keys"])

/** AWS SSO as the fake AWS provider describes it, with the block's start URL. */
const SSO = {
  name: "sso",
  label: "AWS SSO",
  fields: [
    { name: "ssoStartUrl", label: "SSO Start URL", required: true, secret: false },
    { name: "ssoRegion", label: "SSO Region", required: false, secret: false },
  ],
  defaults: { ssoStartUrl: "https://my-org.awsapps.com/start" },
}

/**
 * The view of block `aws` in the state `json`, each request its buttons and
 * fields send, and `move`, which draws the next state the engine sends. A
 * request whose answer the view shows itself gets what `answer` says of it.
 * The engine takes `takes` from the block, every action unless it says.
 */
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
      act={(request) => sent.push(request)}
      ask={(request) =>
        Effect.sync(() => {
          sent.push(request)
          return answer(request)
        })
      }
      pickPath={pick}
      block="aws"
      onPage={ON_PAGE}
    />
  )
  const { rerender } = render(view(json))
  return { sent, move: (next: Record<string, unknown>) => rerender(view(next)) }
}

/** The view of `json`, as block `aws`, and each request its buttons and fields send. */
const drawn = (json: Record<string, unknown>) => lived(json).sent

/** What each action sent, by its tag and what it chose. */
const actions = (sent: ReadonlyArray<ViewRequest>) =>
  sent.map((request) =>
    request._tag === "ActOnCredential" && request.action._tag === "ChooseTarget"
      ? `ChooseTarget ${request.action.level} ${request.action.id}`
      : request._tag === "ActOnCredential"
        ? request.action._tag
        : request._tag,
  )

const click = async (name: string) => userEvent.setup().click(screen.getByRole("button", { name }))

/** Each CheckAgain sent: the targets it looks at, or "everywhere" for none. */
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

  it("says it is confirming a login once the person uses it, still showing who it is, and offers Cancel alone", async () => {
    const { sent, move } = lived({ _tag: "Found", identity: IDENTITY, source: "env" })
    await click("Use this login")
    move({ _tag: "Confirming", identity: IDENTITY, source: "env" })
    expect(document.querySelector(".auth-found .block-status")?.textContent).toBe("Confirming…")
    expect(
      document.querySelector('.auth-found dl[aria-label="Signed in as"] dd')?.textContent,
    ).toBe("arn:aws:iam::111111111111:user/dev")
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Cancel"])
    await click("Cancel")
    expect(actions(sent)).toEqual(["Confirm", "Cancel"])
  })

  it("says where it found a login: the environment, a block's outputs, the login it had, or a source of the provider's", () => {
    const said = (source: string) => {
      drawn({ _tag: "Found", identity: IDENTITY, source })
      const line = document.querySelector(".block-status")
      const words = { text: line?.textContent, links: line?.querySelectorAll("a").length }
      cleanup()
      return words
    }
    expect(said("env")).toEqual({
      text: "Found a login in the environment Runbooks started in. Use it?",
      links: 0,
    })
    // A block on the page is a link that scrolls to it.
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

  it("draws a tab per method, the chosen one's fields with their defaults, and why one can't be used", async () => {
    drawn({ _tag: "SignedOut", methods: METHODS, defaultMethod: "profile" })
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Static Credentials",
      "Local Profile",
      "AWS SSO",
    ])
    // The block's default method is the tab it opens on.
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

  it("draws a field with a picker as today's region picker: its value beside its name, a search over both, a check by the one picked, and signs in with it", async () => {
    const user = userEvent.setup()
    // As AwsAuth's: the method fills the field, and the picker has no row that empties it.
    const { none: _none, ...withoutNone } = PICKER
    const regions = {
      ...CREDENTIALS,
      look: {
        help: [],
        fields: { defaultRegion: { placeholder: "Select region...", picker: withoutNone } },
      },
    }
    const sent = drawn({ _tag: "SignedOut", methods: [regions, SSO], defaultMethod: "credentials" })
    // Its method fills it, so it can't be emptied: not optional, as today's AwsAuth.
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
    // The picker has no row that empties it.
    expect(options()).toEqual([
      ["us-east-1US East (N. Virginia)", "false"],
      ["us-west-2US West (Oregon)", "false"],
      ["eu-west-1Europe (Ireland)", "true"],
    ])
    // The search matches a name, or a value.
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

    // The pick stays while the block is drawn, as a typed field's text does.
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
    // A row is named, for a screen reader, by its value and name as marks.
    expect(
      screen.getAllByRole("option").map((option) => option.getAttribute("aria-label")),
    ).toEqual(["a[U+202E]b L[U+200B]x", "c C[U+2066]"])
    // Nothing drawn is the character: a hidden input holds the value as it is sent, and its note says it.
    expect(document.body.textContent).not.toMatch(/[\u202E\u200B\u2066]/u)
  })

  it("opens a picker with nothing searched for, whether its last search ended in Escape or in a pick", async () => {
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
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("dialog")).toBeNull()
    await user.click(picker)
    expect([search().value, rows()]).toEqual(["", 3])

    await user.type(search(), "oregon")
    await user.click(screen.getByRole("option", { name: "us-west-2 US West (Oregon)" }))
    expect(screen.queryByRole("dialog")).toBeNull()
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
    // Nothing is picked yet: there is nothing to empty.
    expect(screen.queryByRole("option", { name: "No default region" })).toBeNull()
    await user.click(screen.getByRole("option", { name: "us-east-1 US East (N. Virginia)" }))
    await user.click(picker)
    await user.click(screen.getByRole("option", { name: "No default region" }))
    expect(picker.textContent).toBe("Select region...")
    await click("Authenticate")
    const [request] = sent
    if (request?._tag !== "ActOnCredential" || request.action._tag !== "SignIn")
      throw new Error(`sent ${JSON.stringify(sent)}`)
    // Present and empty says "no region from the block"; a field left out says nothing.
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
    /** The gcloud Config method, its configuration field listing `choices` as the Google plugin does. */
    const gcloud = (
      choices: ReadonlyArray<{ readonly value: string; readonly label: string }>,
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
    /** What an absent field uses, first; then none; then the rest. */
    const ACTIVE_FIRST = [
      { value: "dev", label: "dev (active)" },
      { value: "", label: "No configuration" },
      { value: "default", label: "default" },
    ]
    /** No active configuration that exists: none is first. */
    const NONE_FIRST = [
      { value: "", label: "No configuration" },
      { value: "default", label: "default" },
      { value: "dev", label: "dev" },
    ]
    /** What each sign-in sent in its fields, by name. */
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
    /** The row the closed select shows. */
    const closed = () => select().selectedOptions[0]?.textContent

    it("shows the choice an untouched field uses, which is its first, and signs in without the field until the person picks a row", async () => {
      const user = userEvent.setup()
      const sent = drawn({ _tag: "SignedOut", methods: [gcloud(ACTIVE_FIRST)] })
      expect(select().selectedIndex).toBe(0)
      expect(closed()).toBe("dev (active)")
      await click("Authenticate")
      expect(signedIn(sent)).toEqual([{}])
      // Picked: said, the first row too, and the empty one present and empty.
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
      // One row for none, the provider's, not a second one of the form's own.
      expect(Array.from(select().options, (option) => [option.value, option.textContent])).toEqual([
        ["", "No configuration"],
        ["default", "default"],
        ["dev", "dev"],
      ])
      expect(select().selectedIndex).toBe(0)
      expect(closed()).toBe("No configuration")
      // The row is shown picked and can't be picked again, so it is said as shown.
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
    // A required field the block fills in counts as filled.
    cleanup()
    lived({ _tag: "SignedOut", methods: [SSO], defaultMethod: "sso" })
    expect(button()).toHaveProperty("disabled", false)
    // One field of a oneOf group will do; a method of its own words names its button so.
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
    // Found a login it was told not to use, or looks nowhere: it says nothing of what it found.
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
    /** Today's Service Account Key tab: a key to paste or a key file to name, one of the two. */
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
      // The path counts as the field's value: the method's one-of rule is met.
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
      // A later pick clears it.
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
      // The key, which is secret, and the project have none.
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
      // A hover that lightens the fill, as today's `/90`, reads at 4.14:1 in light.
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

  it("shows a secret field's text while the person asks, with today's eye button beside it, a toggle that sends nothing", async () => {
    const user = userEvent.setup()
    const block = lived({ _tag: "SignedOut", methods: [CREDENTIALS] })
    const secret = screen.getByLabelText(/^Secret Access Key/) as HTMLInputElement
    // A toggle keeps its name, and says whether it is on (WAI-ARIA's button pattern).
    const eye = screen.getByRole("button", { name: "Show Secret Access Key" })
    await user.type(secret, "typed-secret-9c2e")
    expect([secret.type, eye.getAttribute("aria-pressed")]).toEqual(["password", "false"])
    await user.click(eye)
    expect([secret.type, eye.getAttribute("aria-pressed")]).toEqual(["text", "true"])
    expect(secret.value).toBe("typed-secret-9c2e")
    await user.click(eye)
    expect([secret.type, eye.getAttribute("aria-pressed")]).toEqual(["password", "false"])
    // A field that isn't secret has no such button.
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
    // Back on the first: what was typed there, though not its secret, which the page doesn't keep.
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
            // A text field with a default can still be emptied, and stays optional.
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
    // No row empties it, and the method fills it: it is never empty.
    expect(labelsOf({ defaultRegion: "eu-west-1" }, keepsOne)).toEqual([
      "Default Region",
      "Zone (optional)",
    ])
    // A row empties it, with a default or none.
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

  it("names each field of a oneOf group by its label", () => {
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
      ],
      oneOf: [["clientSecret", "clientCertificatePath", "federatedToken"]],
      defaults: {},
    }
    drawn({ _tag: "SignedOut", methods: [servicePrincipal] })
    expect(screen.getByText(/^Give one of:/).textContent).toBe(
      "Give one of: Client Secret, Certificate (PEM file path), Federated Token.",
    )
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

  // A block with detectCredentials={false} offered Check again signed out, and the engine refused it
  // NotAllowed: the button did nothing. Fails if a state draws Check again the engine's list leaves out,
  // or none it lists.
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
      // What else it offers stays.
      for (const label of without.includes("SignOut") ? ["Sign out"] : [])
        expect(screen.getByRole("button", { name: label })).toBeDefined()
      cleanup()
      const { sent } = lived(json, undefined, undefined, [...without, "CheckAgain"])
      await click("Check again")
      expect(actions(sent)).toEqual(["CheckAgain"])
    },
  )

  it("reads a field's default, and sends what was typed, under the field's own name, whatever the name", async () => {
    // Names an object has from its prototype: neither is a default, and each is sent as typed.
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
    // A block's props fill from a form: its Submit sends the methods again, with new defaults.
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
    // No default method: the first tab.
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
    const said = () =>
      Array.from(document.querySelectorAll("p.block-status"), (line) => line.textContent)
    drawn(wanting({ level: "tenant", id: "T-2", name: "Fake Fabrikam" }))
    expect(said()).toEqual(["Sign in to Fake Fabrikam below."])
    cleanup()
    drawn(wanting({ level: "tenant", id: "T-2", name: "Fake\u202eFabrikam" }))
    // The window draws a mark's brackets in its style sheet: the mark's text is the code point.
    expect(said()).toEqual(["Sign in to FakeU+202EFabrikam below."])
    expect(document.querySelector("p.block-status mark")?.textContent).toBe("U+202E")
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

    it("draws at most 100 targets, and says how many more match, which a narrower search brings", async () => {
      drawn(ACCOUNTS(1_050))
      expect(names()).toHaveLength(100)
      expect(screen.getByText("and 950 more: type to find one")).toBeDefined()
      const user = userEvent.setup()
      await user.type(
        screen.getByRole("searchbox", { name: "Search the AWS account" }),
        "Account 10",
      )
      // Account 10, 100 to 109 and 1000 to 1049: 61 match, all drawn.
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
      // Another choice at the same level, or the picker saying why it did not go through, keeps the focus where it is.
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
    })

    it("takes the focus nowhere when the block signs out instead of going back", () => {
      const { move } = lived({
        ...CHOOSING,
        current: TENANTS[0]!.id,
      })
      move({ _tag: "SignedOut", methods: METHODS })
      expect(document.activeElement).toBe(document.body)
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
      // What was typed stays, to correct, and the refusal goes as the person corrects it.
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
    // The alert keeps the card's own sentence alone, as the e2e fixtures read it.
    expect(screen.getByRole("alert").textContent).toBe(
      "The login lacks what the block requires: scopes repo.",
    )
    const words = document.querySelector(".auth-provider-words")
    expect(words?.querySelectorAll("b, a, img, h1, li")).toHaveLength(0)
    expect([...(words?.querySelectorAll("mark") ?? [])].map((mark) => mark.textContent)).toEqual([
      "U+001B",
      "U+001B",
      "U+202E",
    ])
    expect(words?.textContent).toBe(
      "<b>bold</b> [a link](https://evil.example) ![i](https://evil.example/i.png)\nU+001B[31mredU+001B[0m and U+202Eesrever\nline two",
    )
    cleanup()

    // A megabyte, as a plugin's line may be, draws a page of it, 2,000 code units, and says where it stops.
    const note = "… cut here: the provider's text is 1,048,000 characters long."
    drawn({ _tag: "RequirementNotMet", unmet, message: "x".repeat(1_048_000) })
    expect(document.querySelector(".auth-provider-words")?.textContent).toBe(
      `${"x".repeat(2_000 - note.length)}${note}`,
    )
    cleanup()

    // A character past U+FFFF that the cut falls inside is left out whole, not drawn half.
    const straddling = `${"x".repeat(2_000 - note.length - 1)}\u{1f600}${"x".repeat(1_048_000)}`
    drawn({ _tag: "RequirementNotMet", unmet, message: straddling })
    expect(document.querySelector(".auth-provider-words")?.textContent).toBe(
      `${"x".repeat(2_000 - note.length - 1)}… cut here: the provider's text is ${(2_000 - note.length + 1_048_000).toLocaleString("en-US")} characters long.`,
    )
  })

  describe("a hostile provider's words, wherever the card draws them", () => {
    /** Markup, an escape sequence, a bidi override and a line break, as a plugin may send them. */
    const HOSTILE =
      "<b>bold</b> [a link](https://evil.example) \x1b[31mred\x1b[0m \u202eesrever\nline two"
    /** HOSTILE as the card draws it: the markup as text, each invisible character a mark naming it. */
    const DRAWN =
      "<b>bold</b> [a link](https://evil.example) U+001B[31mredU+001B[0m U+202Eesrever\nline two"
    /** A megabyte of words, as a plugin's line may hold, and the page of them the card draws. */
    const MEGABYTE = "x".repeat(1_048_000)
    const PAGE = (note: string) => `${"x".repeat(2_000 - note.length)}${note}`
    const NOTE = "… cut here: the provider's text is 1,048,000 characters long."

    /** Expects `element` to draw `text` between the card's own `before` and `after`, with no markup and the marks HOSTILE holds. */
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
      // The picker stays, for another choice or Cancel.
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
      const reason = () => screen.getByRole("tabpanel").querySelector(".form-error")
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

    // The card cut the joined names to a page, so 20 long ones hid the count after them.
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
        act={() => {}}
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

  /**
   * The person types a key and its secret, then picks AWS SSO, types over
   * its start URL and signs in: the engine moves the block to SigningIn.
   */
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

  /** The tab the person chose and the text they typed, in each tab, and no secret. */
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

  it("opens on the block's default method when the one the person chose is no longer offered", async () => {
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

  /** The rows' text, one per role, in order. */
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
    // A block on the page is a link that scrolls to it.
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
    // The button that signs in to it says which tenant, the same way.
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

  it("is still Ready when the sign-in ended well: the tenant answers, and offers no sign-in", () => {
    drawn({
      _tag: "Ready",
      identity: IDENTITY,
      source: "env",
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

  it("is still Ready when the sign-in failed, the row saying why and offering the sign-in again", async () => {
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
  /** A paragraph of markdown, as the engine parses a block's words. */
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
  /** The host the engine marks, as a form starts on it. */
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
  /** GitAuth locked to GitLab, signed out with nothing found, as the engine sends it. */
  const GITLAB = {
    _tag: "SignedOut",
    methods: [PAT],
    defaultMethod: "pat",
    nothingFound: true,
    nothingFoundHint:
      "Sign in below, set GITLAB_TOKEN, or run 'glab auth login' (install the GitLab CLI first if you don't have it).",
    choices: [GITLAB_HOST],
  }
  /** GitAuth locked to GitHub: no field of its own for a typed host. */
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
  /** What each SignIn sent: its method, its fields' values, and its targets. */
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

  it("draws today's host picker above the tabs, with the chosen host's badges, Other instance… and Reload in place of Check again, after the block's hint", async () => {
    const { sent } = lived(GITLAB)
    const select = picker("GitLab host:")
    expect(optionsOf(select)).toEqual(["gitlab.com", "gitlab.corp.example", "Other instance…"])
    expect(badges()).toEqual([])
    await userEvent.setup().selectOptions(select, "gitlab.corp.example")
    expect(badges()).toEqual(["glab"])
    // The pick looks for a login at the host picked alone.
    expect(looks(sent)).toEqual([{ host: "https://gitlab.corp.example" }])
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull()
    const reload = screen.getByRole("button", { name: "Reload" })
    expect(reload.getAttribute("title")).toBe(
      "Re-read the CLI's config, refresh trust, and re-check credentials",
    )
    expect(document.querySelector(".auth-check-again")?.textContent).toBe(
      "No existing credentials found. Sign in below, set GITLAB_TOKEN, or run 'glab auth login' (install the GitLab CLI first if you don't have it).",
    )
    // Above the hint and the tabs, as today's.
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

  // Today's GitAuth looked for a login at a host picked above its tabs. Fails if a pick sends no
  // CheckAgain, or one that names no host, or one for Other instance… or in a switch's form.
  it("looks for a login at a host picked from the list, signed out, and at none for Other instance…, a switch's form, or a block whose engine takes no CheckAgain", async () => {
    const user = userEvent.setup()
    const { sent, move } = lived(GITLAB)
    await user.selectOptions(picker("GitLab host:"), "gitlab.corp.example")
    // The engine looks while the block is Detecting, and draws the form again with the host picked.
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

  // GitLabAuth with detectCredentials={false} and no host pinned draws the picker, whose Reload sent a
  // CheckAgain the engine refused. Fails if the picker draws Reload while the engine takes no CheckAgain.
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
    expect(document.querySelector(".auth-check-again")).toBeNull()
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
    expect(field.getAttribute("aria-invalid")).toBe("true")
    await user.type(field, "x")
    expect(screen.queryByRole("alert")).toBeNull()
  })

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
    // The token typed before there was a host went with the change: it is typed again for this one.
    expect(screen.getByLabelText(/^Token/)).toHaveProperty("value", "")
    await user.type(screen.getByLabelText(/^Token/), "ghp_one")
    await click("Authenticate")
    // Back to a listed host: the field goes, and what was typed with it.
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
    // The token is the host's, and was typed before there was one.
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
    // The listing changes with no Detecting between: the host picked is gone.
    block.move({ ...GITLAB, choices: [{ ...GITLAB_HOST, options: [GITLAB_COM] }] })
    const select = picker("GitLab host:") as HTMLSelectElement
    expect(select.value).toBe("")
    expect(badges()).toEqual([])
    expect(token().value).toBe("")
    expect(authenticate()).toHaveProperty("disabled", true)
    // The person picks a host, and types its token.
    await user.selectOptions(select, "gitlab.com")
    expect(token().value).toBe("")
    await user.type(token(), "glpat-FOR-COM")
    await click("Authenticate")
    // Picking another host takes the token typed with it.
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
      expect(reloads[0]?.closest(".auth-choice")).toBe(picker("Group:").closest(".auth-choice"))
    })

    it("keeps Authenticate off until each level that offers several shows a target, and sends each level's", async () => {
      const { sent } = lived(TWO)
      const user = userEvent.setup()
      await user.type(token(), "glpat-one")
      // The host starts on the one marked; the group on none.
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
    /** What each SignIn sent: its token, the target it picked and the host it typed. */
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
      // No text: the host picked, which the token typed for the URL was not for.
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
      // The same length, and no empty box between: one change event, as a paste over a selection sends.
      fireEvent.change(field(), { target: { value: "gitlab.two.example" } })
      expect(token().value).toBe("")
      expect(authenticate()).toHaveProperty("disabled", true)
      await user.type(token(), "glpat-FOR-TWO")
      await click("Authenticate")
      expect(sentTo(sent)).toEqual([["glpat-FOR-TWO", undefined, { host: "gitlab.two.example" }]])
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

  it("keeps the person's pick through a Reload that still lists it, and after one that dropped it shows no host until they pick again", async () => {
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
    // glab no longer lists the host picked: today's stale detection went on with it.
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
    const noted = () => document.querySelector(".auth-choice .auth-more")?.textContent
    lived({ ...GITLAB, choices: [{ ...GITLAB_HOST, optionsMore: 20 }] })
    expect(noted()).toBe("and 20 more not listed: type one in the GitLab Instance URL field")
    cleanup()
    lived({ ...GITLAB, choices: [GITLAB_HOST] })
    expect(noted()).toBeUndefined()
    cleanup()
    // A level that takes a typed target but has no field of its own offers it in the select.
    lived({
      ...GITLAB,
      choices: [{ ...GITLAB_HOST, look: { label: "GitLab host" }, optionsMore: 1 }],
    })
    expect(noted()).toBe("and 1 more not listed: choose Other instance…")
    cleanup()
    // One that takes none says only that some were left out.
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

  // The login is made at one host, so another is a new sign-in: the block keeps the one it has until it works.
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
      // A block that offers none has none, and Change tenant and Switch host sit before Sign out.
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
      expect(document.querySelector(".block-status")?.textContent).toBe(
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
      // The pick stays, and the token goes: it is typed again for the host.
      expect((picker("GitLab host:") as HTMLSelectElement).selectedOptions[0]?.textContent).toBe(
        "gitlab.corp.example",
      )
      expect(screen.getByLabelText(/^Token/)).toHaveProperty("value", "")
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
    expect(screen.queryByRole("button", { name: /^Sign in to/ })).toBeNull()
    expect(screen.getByText(HINT)).toBeDefined()
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Check again",
      "Sign out",
    ])
  })

  it("says nothing of it when every tenant answers, and a user's login still offers the sign-in", () => {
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
  /** Fake Fabrikam, with each of the three characters a reader can't see in its name. */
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
  /** The marks a hostile text is drawn with: one per character, each naming its code point. */
  const MARKS = ["U+202E", "U+200B", "U+0007"]

  /** Whether the page holds none of the three characters, and `count` marks of each. */
  const marked = (count: number) => {
    const text = document.body.textContent ?? ""
    for (const character of HOSTILE) expect(text).not.toContain(character)
    const marks = Array.from(document.querySelectorAll("mark"), (mark) => mark.textContent)
    for (const name of MARKS) expect(marks.filter((mark) => mark === name)).toHaveLength(count)
  }

  it("marks the characters in the principal, the targets and the warnings of a login it found", () => {
    drawn({ _tag: "Found", identity: IDENTITY_OF, source: "env" })
    // The principal, a tenant, a subscription and a warning: four texts.
    marked(4)
  })

  it("marks them in a signed-in card's identity, and in the tenant a row names, and the sign-in to it", () => {
    drawn({
      _tag: "Ready",
      identity: IDENTITY_OF,
      source: "env",
      reach: [{ role: "billing", ...TENANT, status: "needsMfa", message: "It wants MFA." }],
    })
    // The card's four, the row's name and the button's.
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
      needsSignIn: { ...TENANT, message: "It wants you." },
    })
    // The card's four, the option's, the sentence's and the button's.
    marked(7)
  })

  /** The value of each attribute and the text of each text node on the page, which a reader or a screen reader takes in. */
  const readable = () => {
    const found: Array<string> = []
    for (const element of document.body.querySelectorAll("*")) {
      for (const name of element.getAttributeNames()) found.push(element.getAttribute(name) ?? "")
      // Node type 3 is a text node.
      for (const node of element.childNodes)
        if (node.nodeType === 3) found.push(node.textContent ?? "")
    }
    return found
  }

  it("draws a provider whose principal, tenant, subscription and warning hold invisible characters marked in every state that shows them, with none raw in any text or attribute", () => {
    const SUBSCRIPTION = IDENTITY_OF.targets.subscription
    const SUBSCRIPTIONS = { name: "subscription", label: "Subscription", chosen: "afterSignIn" }
    const TENANTS = { ...SUBSCRIPTIONS, name: "tenant", label: "Tenant", reach: true }
    // Each state that draws the identity, with how many texts of the hostile four, the card's,
    // and of the targets it lists and the sign-in it offers, it draws of each character.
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
    /** Each of the three characters, with the code point its mark names. */
    const RAW = Array.from(HOSTILE, (character, at) => [character, MARKS[at]] as const)
    const problems: Array<string> = []
    for (const [which, json, count] of states) {
      drawn(json)
      for (const text of readable())
        for (const [character, name] of RAW)
          if (text.includes(character)) {
            // Said by code point: the failure's own text holds no raw character.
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
    // What a sign-in sends is the value, which names the profile as the machine does.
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
    // The page's address, drawn as text, and the code: two texts.
    marked(2)
    // Each is drawn as one line: its line break and tab are marked too.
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
