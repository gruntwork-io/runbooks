import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { MAX_ROW_NAME } from "@runbooks/core/credential/lifecycle"
import { SessionView } from "@runbooks/core/protocol"
import { HOSTILE_NAME, isGivenAsName, MARKED_NAME_START } from "../test-utils/hostileName.ts"
import { AGENT_RESULTS, markedJson } from "./agentViews.ts"

describe("markedJson", () => {
  it("marks each string and each key, however deep, and leaves a number, a boolean and null alone", () => {
    expect(
      markedJson({
        "a\u200b": ["b\u202e", { c: "d\u{e0041}", n: 1, t: true, z: null }],
      }),
    ).toEqual({
      "a[U+200B]": ["b[U+202E]", { c: "d[U+E0041]", n: 1, t: true, z: null }],
    })
  })

  it("changes nothing in a result it already marked", () => {
    const once = markedJson({ "a\u200b": "b\u202e" })
    expect(markedJson(once)).toEqual(once)
  })

  it("keeps two keys that mark alike as two, the later one's name ending in (2)", () => {
    expect(markedJson({ "a\u200b": 1, "a[U+200B]": 2 })).toEqual({
      "a[U+200B]": 1,
      "a[U+200B] (2)": 2,
    })
  })
})

const NONE = { add: 0, change: 0, destroy: 0, replace: 0, import: 0, forget: 0, move: 0 }

const summaryOf = (addresses: ReadonlyArray<string>) => ({
  units: [
    {
      name: "u\u202e",
      planned: true,
      outcome: "planned",
      counts: { ...NONE, add: addresses.length },
      resources: addresses.map((address) => ({ address, action: "create", attributes: [] })),
      outputs: [],
    },
  ],
  totals: { ...NONE, add: addresses.length },
})

const summaryMarkedAt = (marked: number) => {
  const target = marked - "[U+202E]".length + "\u202e".length
  const addresses: string[] = []
  const lengthWith = (last: string) => JSON.stringify(summaryOf([...addresses, last])).length
  while (lengthWith("a".repeat(4_000)) < target) addresses.push("a".repeat(4_000))
  addresses.push("a".repeat(target - lengthWith("")))
  return summaryOf(addresses)
}

const given = (summary: ReturnType<typeof summaryOf>) => {
  const block = { class: "task", plan: { summary } }
  const got = AGENT_RESULTS.GetBlock?.project?.(block as never) as unknown as {
    plan: { summary: typeof summary }
  }
  const waited = AGENT_RESULTS.WaitForBlock?.project?.({
    block: block as never,
    timedOut: false,
  }) as unknown as {
    block: typeof got
  }
  return { got: got.plan.summary, waited: waited.block.plan.summary }
}

describe("a task's plan, as an agent's tools give it", () => {
  it("is given whole, its marks written, at 1,048,576 characters of JSON with them", () => {
    const { got, waited } = given(summaryMarkedAt(1_048_576))
    for (const summary of [got, waited]) {
      expect(JSON.stringify(summary).length).toBe(1_048_576)
      expect(summary.units[0]?.name).toBe("u[U+202E]")
      expect(summary.units[0]?.resources.length).toBeGreaterThan(250)
      expect(summary).not.toHaveProperty("omittedUnits")
      expect(summary.units[0]).not.toHaveProperty("omittedResources")
    }
  })

  it("is cut, the totals whole, at 1,048,577", () => {
    const { got, waited } = given(summaryMarkedAt(1_048_577))
    for (const summary of [got, waited]) {
      expect(JSON.stringify(summary).length).toBeLessThanOrEqual(1_048_576)
      expect(summary.units[0]?.name).toBe("u[U+202E]")
      expect(summary.totals.add).toBe(got.totals.add)
      expect(summary.units[0]?.resources).toHaveLength(0)
      expect(summary.units[0]).toHaveProperty("omittedResources")
    }
  })
})

const HOSTILE_WARNING = `Verify\u202E the roles.\n${"w".repeat(3_000)}`

const target = (id: string) => ({ id, name: HOSTILE_NAME })
const identity = {
  principal: HOSTILE_NAME,
  kind: "user",
  method: "sso",
  targets: { tenant: target("t-1"), subscription: null },
  warnings: [{ message: HOSTILE_WARNING }],
}

const credentialBlock = (credential: unknown) => ({ class: "credential", credential })

const toolGives = (tag: keyof typeof AGENT_RESULTS, success: unknown): any =>
  (AGENT_RESULTS[tag]?.project ?? ((same: unknown) => same))(success as never)

const credentialGiven = (credential: unknown) => {
  const block = credentialBlock(credential)
  return [
    toolGives("GetBlock", block).credential,
    toolGives("WaitForBlock", { block, timedOut: false }).block.credential,
  ]
}

const expectIdentityGiven = (identityGiven: any) => {
  expect(isGivenAsName(identityGiven.principal)).toBe(true)
  expect(isGivenAsName(identityGiven.targets.tenant.name)).toBe(true)
  expect(identityGiven.targets.tenant.id).toBe("t-1")
  expect(identityGiven.targets.subscription).toBeNull()
  const [warning] = identityGiven.warnings
  expect(warning.message.startsWith("Verify[U+202E] the roles.[U+000A]w")).toBe(true)
  expect(warning.message.endsWith("characters long.")).toBe(true)
  expect(warning.message.length).toBeLessThan(2_100)
}

describe("a sign-in block's state, as an agent's tools give it", () => {
  it.each([
    ["Found", { _tag: "Found", identity, source: "env" }],
    ["Confirming", { _tag: "Confirming", identity, source: "env" }],
    ["Ready", { _tag: "Ready", identity, source: "env" }],
    ["Expired", { _tag: "Expired", identity }],
    ["RequirementNotMet", { _tag: "RequirementNotMet", identity, unmet: [] }],
    [
      "SigningInTo",
      { _tag: "SigningInTo", identity, source: "env", purpose: { _tag: "Role", role: "r" } },
    ],
    ["ChoosingTarget", { _tag: "ChoosingTarget", level: {}, options: [], chosen: {}, identity }],
    ["Switching", { _tag: "Switching", identity, source: "env", methods: [], choices: [] }],
  ])(
    "gives %s's identity with its principal and names as lines and its warnings cut",
    (_tag, state) => {
      for (const got of credentialGiven(state)) expectIdentityGiven(got.identity)
    },
  )

  it("gives the targets a choice lists, and the ones chosen, and the one that needs a sign-in, each name as a line", () => {
    for (const got of credentialGiven({
      _tag: "ChoosingTarget",
      level: { name: "tenant", label: "Tenant", chosen: "afterSignIn" },
      options: [target("t-1"), target("t-2")],
      chosen: { account: target("a-1"), role: null },
      needsSignIn: { ...target("t-2"), message: "It wants you." },
    })) {
      expect(got.options.map((option: any) => isGivenAsName(option.name))).toEqual([true, true])
      expect(got.options.map((option: any) => option.id)).toEqual(["t-1", "t-2"])
      expect(isGivenAsName(got.chosen.account.name)).toBe(true)
      expect(got.chosen.role).toBeNull()
      expect(isGivenAsName(got.needsSignIn.name)).toBe(true)
      expect(got.needsSignIn.id).toBe("t-2")
    }
  })

  it("gives the targets a sign-in form lists at each level, and each label of a field's choices, as lines", () => {
    for (const got of credentialGiven({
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
              choices: [{ value: "dev", label: HOSTILE_NAME }],
            },
            { name: "token", label: "Token", required: true, secret: true },
          ],
          defaults: {},
        },
      ],
      choices: [{ level: { name: "host" }, look: { label: "Host" }, options: [target("h-1")] }],
    })) {
      const [method] = got.methods
      expect(isGivenAsName(method.fields[0].choices[0].label)).toBe(true)
      expect(method.fields[0].choices[0].value).toBe("dev")
      expect(method.fields[1]).toEqual({
        name: "token",
        label: "Token",
        required: true,
        secret: true,
      })
      expect(isGivenAsName(got.choices[0].options[0].name)).toBe(true)
    }
  })

  it("gives the form of a switch as a signed-out form's: the login it keeps, the targets it lists at each level and each label of a field's choices, as lines", () => {
    for (const got of credentialGiven({
      _tag: "Switching",
      identity,
      source: "env",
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
              choices: [{ value: "dev", label: HOSTILE_NAME }],
            },
          ],
          defaults: {},
        },
      ],
      choices: [
        {
          level: { name: "host" },
          look: { label: "Host" },
          options: [{ ...target("h-1"), default: true }, target("h-2")],
        },
      ],
    })) {
      expectIdentityGiven(got.identity)
      expect(isGivenAsName(got.methods[0].fields[0].choices[0].label)).toBe(true)
      expect(got.methods[0].fields[0].choices[0].value).toBe("dev")
      expect(got.choices[0].options.map((option: any) => isGivenAsName(option.name))).toEqual([
        true,
        true,
      ])
      expect(got.choices[0].options.map((option: any) => option.id)).toEqual(["h-1", "h-2"])
      expect(got.choices[0].options[0].default).toBe(true)
    }
  })

  it("gives a choice's detail and why it can't be used as lines cut as its label is", () => {
    for (const got of credentialGiven({
      _tag: "SignedOut",
      methods: [
        {
          name: "gcloud",
          label: "gcloud Config",
          fields: [
            {
              name: "configuration",
              label: "gcloud configuration",
              required: false,
              secret: false,
              choices: [
                {
                  value: "dev",
                  label: HOSTILE_NAME,
                  detail: HOSTILE_NAME,
                  unavailable: HOSTILE_NAME,
                },
                { value: "", label: "No configuration" },
              ],
            },
          ],
          defaults: {},
        },
      ],
    })) {
      const [hostile, plain] = got.methods[0].fields[0].choices
      expect(isGivenAsName(hostile.detail)).toBe(true)
      expect(isGivenAsName(hostile.unavailable)).toBe(true)
      expect([hostile.detail, hostile.unavailable]).toEqual([hostile.label, hostile.label])
      expect(plain).toEqual({ value: "", label: "No configuration" })
    }
  })

  it("gives the name of each role's tenant a row lists, and of the tenant a sign-in to one more is for, as lines", () => {
    const [ready] = credentialGiven({
      _tag: "Ready",
      identity,
      source: "env",
      reach: [{ role: "billing", id: "t-1", name: HOSTILE_NAME, status: "needsMfa" }],
    })
    expect(isGivenAsName(ready.reach[0].name)).toBe(true)
    for (const got of credentialGiven({
      _tag: "SigningInTo",
      identity,
      source: "env",
      purpose: { _tag: "Choice", level: "tenant", target: target("t-2") },
      waiting: true,
      reach: [{ role: "billing", id: "t-1", name: HOSTILE_NAME, status: "needsMfa" }],
    })) {
      expect(isGivenAsName(got.purpose.target.name)).toBe(true)
      expect(got.purpose.target.id).toBe("t-2")
      expect(isGivenAsName(got.reach[0].name)).toBe(true)
    }
  })

  it("gives a sign-in's page cut to a page and its code as a name, each one line, and a usual pair as it is", () => {
    const url = `https://login.example/device?x=\u202E\n${"u".repeat(1_000_000)}`
    for (const state of [
      { _tag: "SigningIn", method: "browser", url, code: HOSTILE_NAME, waiting: true },
      {
        _tag: "SigningInTo",
        identity,
        source: "env",
        purpose: { _tag: "Role", role: "r" },
        url,
        code: HOSTILE_NAME,
        waiting: true,
      },
    ])
      for (const got of credentialGiven(state)) {
        expect(got.url.startsWith("https://login.example/device?x=[U+202E][U+000A]u")).toBe(true)
        expect(got.url.endsWith("characters long.")).toBe(true)
        expect(got.url.length).toBeLessThan(2_100)
        expect(isGivenAsName(got.code)).toBe(true)
      }
    const usual = {
      _tag: "SigningIn",
      method: "device",
      url: "https://microsoft.com/devicelogin",
      code: "ABCD-EFGH",
      waiting: false,
    }
    expect(credentialGiven(usual)).toEqual([usual, usual])
  })

  it("gives the same state in read_events' CredentialChanged, and leaves any other event as it is", () => {
    const state = { _tag: "Ready", identity, source: "env" }
    const other = { sequence: 1, event: { _tag: "BlockStatusChanged", block: "a", status: {} } }
    const page = toolGives("ReadEvents", {
      events: [{ sequence: 2, event: { _tag: "CredentialChanged", block: "a", state } }, other],
      next: 2,
    })
    expectIdentityGiven(page.events[0].event.state.identity)
    expect(page.events[1]).toEqual(other)
    expect(page.next).toBe(2)
  })

  it("leaves a state with no text from a provider's account as it is", () => {
    const state = { _tag: "Detecting" }
    expect(credentialGiven(state)).toEqual([state, state])
  })
})

describe("a sign-in block's approval, as an agent's tools give it", () => {
  const approved = {
    approval: "ap-1",
    block: "swap",
    action: "ChooseTarget",
    target: {
      level: "ten\u202Eant",
      role: "r\u200Dole",
      id: "i\nd",
      name: `Fa\u202Ek\u200De\u001B[2J\nx\uD800${"n".repeat(180)}`,
    },
  }
  const run = { approval: "ap-2", block: "build", action: "run" }

  const expectGiven = (got: any) => {
    expect(got.target.level).toBe("ten[U+202E]ant")
    expect(got.target.role).toBe("r[U+200D]ole")
    expect(got.target.id).toBe("i[U+000A]d")
    expect(got.target.name.startsWith(MARKED_NAME_START)).toBe(true)
    expect(got.target.name).toHaveLength(MAX_ROW_NAME)
    expect(got.target.name.endsWith("n…")).toBe(true)
    expect({ ...got, target: undefined }).toEqual({ ...approved, target: undefined })
  }

  it("gives each text of the target a line, in get_block, wait_for_block, get_session and open_session, and a task's approval as it is", () => {
    const credential = { class: "credential", approval: approved }
    expectGiven(toolGives("GetBlock", credential).approval)
    expectGiven(toolGives("WaitForBlock", { block: credential, timedOut: false }).block.approval)
    const session = { blocks: [credential, { class: "task", approval: run }] }
    for (const got of [
      toolGives("GetSession", session),
      toolGives("OpenSession", { _tag: "Opened", session }).session,
    ]) {
      expectGiven(got.blocks[0].approval)
      expect(got.blocks[1].approval).toEqual(run)
    }
  })

  it("gives the target of an approval a read_events page holds, a null id as it is, and a run's approval as it is", () => {
    const page = toolGives("ReadEvents", {
      events: [
        { sequence: 1, event: { _tag: "ApprovalRequested", approval: approved } },
        {
          sequence: 2,
          event: {
            _tag: "ApprovalRequested",
            approval: { ...approved, target: { level: "tenant", id: null } },
          },
        },
        { sequence: 3, event: { _tag: "ApprovalRequested", approval: run } },
      ],
    })
    expectGiven(page.events[0].event.approval)
    expect(page.events[1].event.approval.target).toEqual({ level: "tenant", id: null })
    expect(page.events[2].event.approval).toEqual(run)
  })
})

describe("AGENT_RESULTS", () => {
  it("fails the typecheck where a command is given another command's schema or projection", () => {
    // @ts-expect-error: a page of events is not a session
    const swapped: (typeof AGENT_RESULTS)["GetSession"] = AGENT_RESULTS.ReadEvents
    expect(swapped).toBeDefined()
  })

  it("fails the typecheck where a command is given a schema that requires a key its result doesn't have", () => {
    const wider = SessionView.mapFields((fields) => ({ ...fields, extra: Schema.String }))
    const widerResult = {
      schema: wider,
      encode: (session: typeof wider.Type) =>
        Schema.encodeEffect(Schema.toCodecJson(wider))(session),
    }
    // @ts-expect-error: a session has no `extra`
    const assigned: (typeof AGENT_RESULTS)["GetSession"] = widerResult
    expect(assigned).toBeDefined()
  })
})
