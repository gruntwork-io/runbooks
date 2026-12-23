import { afterEach, describe, expect, it } from "bun:test"
import { DateTime, Schema } from "effect"
import { CredentialError } from "@runbooks/blocks-core/contract"
import { MASK } from "../domain/exec/outputValues.ts"
import { clearRegisteredSecrets, registerSecret } from "../domain/vcs/redact.ts"
import { firstLeak } from "../test-utils/secretLeaks.ts"
import {
  CredentialState,
  type CredentialStateTag,
  type LevelChoice,
  type MethodView,
  type ReachRow,
} from "./lifecycle.ts"
import type { Identity, Level, Target } from "./provider.ts"
import { newPlaces, shownState } from "./shownState.ts"

const SECRET = "acct-SECRET-12345678"

const encode = Schema.encodeSync(CredentialState)

const textOf = (state: CredentialState): string => JSON.stringify(encode(state))

const target = (id = SECRET, name = `name of ${SECRET}`): Target => ({ id, name })

const identity = (more: Partial<Identity> = {}): Identity => ({
  principal: `arn:cloud::${SECRET}:role/Admin`,
  kind: "role",
  method: "sso",
  targets: {
    account: { ...target(), foundIn: [`found in ${SECRET}`, "profile dev"] },
    role: null,
  },
  warnings: [{ message: `expires soon for ${SECRET}` }],
  ...more,
})

const failure = (message = `denied for ${SECRET}`, more = {}): CredentialError =>
  new CredentialError({ kind: "accessDenied", message, ...more })

const level: Level = { name: "account", label: "Account", chosen: "afterSignIn" }

const row = (status: ReachRow["status"] = "reachable"): ReachRow => ({
  role: "prod",
  id: SECRET,
  name: `tenant ${SECRET}`,
  status,
  message: `checked ${SECRET}`,
})

const method = (unavailable?: CredentialError): MethodView => ({
  name: "sso",
  label: "SSO",
  fields: [],
  defaults: {},
  ...(unavailable === undefined ? {} : { unavailable }),
})

const choice = (): LevelChoice => ({
  level,
  look: { label: "Account" },
  options: [target(), target("plain-id", "plain name")],
})

const shown = (state: CredentialState, values: ReadonlyArray<string> = [SECRET]) =>
  shownState(state, values)

type StateOf<T extends CredentialStateTag> = Extract<CredentialState, { readonly _tag: T }>

const as = <T extends CredentialStateTag>(state: CredentialState, tag: T): StateOf<T> => {
  expect(state._tag).toBe(tag)
  return state as StateOf<T>
}

afterEach(clearRegisteredSecrets)

describe("shownState", () => {
  it("leaves a state with nothing held, and one with no text of the block's reading, as it is", () => {
    const detecting: CredentialState = { _tag: "Detecting" }
    const signingIn: CredentialState = {
      _tag: "SigningIn",
      method: "sso",
      url: "https://login.example/device",
      code: "ABCD-1234",
      waiting: true,
    }
    expect(textOf(shown(detecting))).toBe(textOf(detecting))
    expect(textOf(shown(signingIn))).toBe(textOf(signingIn))
    const ready: CredentialState = { _tag: "Ready", identity: identity(), source: "env" }
    expect(textOf(shown(ready, []))).toBe(textOf(ready))
  })

  it("masks a held value in a Found identity: principal, targets' ids, names and foundIn, warnings and source", () => {
    const state: CredentialState = {
      _tag: "Found",
      identity: identity(),
      source: `named ${SECRET}`,
    }
    const result = as(shown(state), "Found")
    expect(firstLeak(textOf(result), [SECRET])).toBeUndefined()
    expect(result.identity.principal).toBe(`arn:cloud::${MASK}:role/Admin`)
    expect(result.identity.targets["account"]).toEqual({
      id: MASK,
      name: `name of ${MASK}`,
      foundIn: [`found in ${MASK}`, "profile dev"],
    })
    expect(result.identity.targets["role"]).toBeNull()
    expect(result.identity.warnings).toEqual([{ message: `expires soon for ${MASK}` }])
    expect(result.identity.kind).toBe("role")
    expect(result.identity.method).toBe("sso")
    expect(result.source).toBe(`named ${MASK}`)
  })

  it("masks a held value in an identity's method", () => {
    const state: CredentialState = {
      _tag: "Found",
      identity: identity({ method: `sso ${SECRET}` }),
      source: "env",
    }
    expect(as(shown(state), "Found").identity.method).toBe(`sso ${MASK}`)
  })

  it("masks a Confirming identity and keeps its expiry and the levels it has no target at", () => {
    const expiresAt = DateTime.makeUnsafe("2030-01-01T00:00:00Z")
    const state: CredentialState = {
      _tag: "Confirming",
      identity: identity({ expiresAt, noTarget: ["role"] }),
      source: "env",
    }
    const result = as(shown(state), "Confirming")
    expect(firstLeak(textOf(result), [SECRET])).toBeUndefined()
    expect(result.identity.noTarget).toEqual(["role"])
    expect(result.identity.expiresAt).toEqual(expiresAt)
    expect(result.source).toBe("env")
  })

  it("cuts a masked foundIn to the length a target may have", () => {
    const state: CredentialState = {
      _tag: "Found",
      identity: identity({
        targets: { account: { ...target(), foundIn: [`${SECRET} ${"x".repeat(40)}`] } },
      }),
      source: "env",
    }
    const found = as(shown(state), "Found").identity.targets["account"]?.foundIn?.[0] ?? ""
    expect(found.length).toBeLessThanOrEqual(32)
    expect(found.startsWith(MASK)).toBe(true)
  })

  it("masks a SignedOut state's unavailable method, choices' options and last error", () => {
    const unavailable = failure(`not configured for ${SECRET}`)
    const state: CredentialState = {
      _tag: "SignedOut",
      methods: [method(unavailable), method()],
      choices: [choice()],
      lastError: failure(`last: ${SECRET}`),
      nothingFound: true,
    }
    const result = as(shown(state), "SignedOut")
    expect(firstLeak(textOf(result), [SECRET])).toBeUndefined()
    expect(result.methods[0]?.unavailable?.message).toBe(`not configured for ${MASK}`)
    expect(result.methods[1]?.unavailable).toBeUndefined()
    expect(result.choices?.[0]?.options).toEqual([
      { id: MASK, name: `name of ${MASK}` },
      { id: "plain-id", name: "plain name" },
    ])
    expect(result.lastError?.message).toBe(`last: ${MASK}`)
    expect(result.lastError?.kind).toBe("accessDenied")
    expect(result.nothingFound).toBe(true)
  })

  it("masks a ChoosingTarget state's options, chosen, current, identity, note, needsSignIn and last error", () => {
    const state: CredentialState = {
      _tag: "ChoosingTarget",
      level,
      options: [target(), target("plain-id", "plain name")],
      chosen: { account: target(), role: null },
      current: SECRET,
      identity: identity(),
      note: `note ${SECRET}`,
      hint: "pick one",
      needsSignIn: { ...target(), message: `needs ${SECRET}` },
      lastError: failure(),
    }
    const result = as(shown(state), "ChoosingTarget")
    expect(firstLeak(textOf(result), [SECRET])).toBeUndefined()
    expect(result.options.map(({ id }) => id)).toEqual([MASK, "plain-id"])
    expect(result.chosen["account"]).toEqual({ id: MASK, name: `name of ${MASK}` })
    expect(result.chosen["role"]).toBeNull()
    expect(result.current).toBe(MASK)
    expect(result.note).toBe(`note ${MASK}`)
    expect(result.hint).toBe("pick one")
    expect(result.needsSignIn).toEqual({
      id: MASK,
      name: `name of ${MASK}`,
      message: `needs ${MASK}`,
    })
  })

  it("keeps a ChoosingTarget's current of null or absent as it is", () => {
    const base = { _tag: "ChoosingTarget" as const, level, options: [], chosen: {} }
    expect(as(shown({ ...base, current: null }), "ChoosingTarget").current).toBeNull()
    expect("current" in as(shown(base), "ChoosingTarget")).toBe(false)
  })

  it("masks a chosen and a current built from a pin the same way as the options offered", () => {
    const state: CredentialState = {
      _tag: "ChoosingTarget",
      level,
      options: [target()],
      chosen: { account: target() },
      current: SECRET,
    }
    const result = as(shown(state), "ChoosingTarget")
    expect(result.chosen["account"]?.id).toBe(result.options[0]?.id)
    expect(result.current).toBe(result.options[0]?.id)
    expect(result.current).toBe(MASK)
  })

  it("masks a RequirementNotMet state's unmet scopes and roles with their scopes, its identity and message", () => {
    const state: CredentialState = {
      _tag: "RequirementNotMet",
      identity: identity(),
      unmet: [
        { kind: "scopes", scopes: [`read:${SECRET}`, "write"] },
        {
          kind: "roles",
          roles: [{ role: `role-${SECRET}`, scope: `scope-${SECRET}` }, { role: "Reader" }],
        },
      ],
      message: `lacks ${SECRET}`,
    }
    const result = as(shown(state), "RequirementNotMet")
    expect(firstLeak(textOf(result), [SECRET])).toBeUndefined()
    expect(result.unmet).toEqual([
      { kind: "scopes", scopes: [`read:${MASK}`, "write"] },
      {
        kind: "roles",
        roles: [{ role: `role-${MASK}`, scope: `scope-${MASK}` }, { role: "Reader" }],
      },
    ])
    expect(result.message).toBe(`lacks ${MASK}`)
  })

  it("masks a Ready state's identity, source and each reach row's id, name and message, keeping its status and role", () => {
    const state: CredentialState = {
      _tag: "Ready",
      identity: identity(),
      source: `from ${SECRET}`,
      reach: [row("needsSignIn"), { role: "dev", status: "pending" }],
    }
    const result = as(shown(state), "Ready")
    expect(firstLeak(textOf(result), [SECRET])).toBeUndefined()
    expect(result.reach).toEqual([
      {
        role: "prod",
        id: MASK,
        name: `tenant ${MASK}`,
        status: "needsSignIn",
        message: `checked ${MASK}`,
      },
      { role: "dev", status: "pending" },
    ])
    expect(result.source).toBe(`from ${MASK}`)
  })

  it("masks a Switching state's identity, source, methods, choices and last error", () => {
    const state: CredentialState = {
      _tag: "Switching",
      identity: identity(),
      source: SECRET,
      methods: [method(failure())],
      choices: [choice()],
      lastError: failure(),
    }
    const result = as(shown(state), "Switching")
    expect(firstLeak(textOf(result), [SECRET])).toBeUndefined()
    expect(result.source).toBe(MASK)
    expect(result.choices[0]?.options[0]?.id).toBe(MASK)
  })

  describe("a sign-in form's defaults", () => {
    const filled = (): MethodView => ({
      ...method(),
      defaults: { tenantId: SECRET, region: "us-east-1", note: `for ${SECRET}` },
    })

    it("shows a held tenant id in a SignedOut state's defaults as <redacted>, and leaves the rest of them as they are", () => {
      const result = as(shown({ _tag: "SignedOut", methods: [filled(), method()] }), "SignedOut")
      expect(result.methods[0]?.defaults).toEqual({
        tenantId: MASK,
        region: "us-east-1",
        note: `for ${MASK}`,
      })
      expect(result.methods[1]?.defaults).toEqual({})
    })

    it("shows it in a Switching state's defaults the same way", () => {
      const result = as(
        shown({
          _tag: "Switching",
          identity: identity(),
          source: "env",
          methods: [filled()],
          choices: [],
        }),
        "Switching",
      )
      expect(result.methods[0]?.defaults).toEqual({
        tenantId: MASK,
        region: "us-east-1",
        note: `for ${MASK}`,
      })
    })

    it("leaves a default as it is when it holds none of the values, and when nothing is held", () => {
      const plain: MethodView = { ...method(), defaults: { tenantId: "contoso.example" } }
      const state: CredentialState = { _tag: "SignedOut", methods: [plain] }
      expect(as(shown(state), "SignedOut").methods[0]?.defaults).toEqual({
        tenantId: "contoso.example",
      })
      expect(as(shown(state, []), "SignedOut").methods[0]?.defaults).toEqual({
        tenantId: "contoso.example",
      })
    })

    it("keeps each method's other words, and the held default in another case or under 8 characters", () => {
      const result = as(
        shown(
          {
            _tag: "SignedOut",
            methods: [
              {
                ...method(failure(`no tool for ${SECRET}`)),
                defaults: { upper: SECRET.toUpperCase(), short: " US " },
              },
            ],
          },
          [SECRET, "us"],
        ),
        "SignedOut",
      )
      expect(result.methods[0]?.defaults).toEqual({ upper: MASK, short: ` ${MASK} ` })
      expect(result.methods[0]?.unavailable?.message).toBe(`no tool for ${MASK}`)
      expect(result.methods[0]?.name).toBe("sso")
    })
  })

  describe("the choices of a sign-in form's field", () => {
    const profiled = (): MethodView => ({
      ...method(),
      fields: [
        {
          name: "profile",
          label: "Profile",
          required: true,
          secret: false,
          choices: [
            { value: SECRET, label: `${SECRET} (default)` },
            { value: "plain-profile", label: "plain profile" },
          ],
        },
        { name: "region", label: "Region", required: false, secret: false },
      ],
    })

    it("shows a held value in a choice's value and label as <redacted>, and the real value appears nowhere", () => {
      const result = as(shown({ _tag: "SignedOut", methods: [profiled()] }), "SignedOut")
      expect(result.methods[0]?.fields[0]?.choices).toEqual([
        { value: MASK, label: `${MASK} (default)` },
        { value: "plain-profile", label: "plain profile" },
      ])
      expect(firstLeak(textOf(result), [SECRET])).toBeUndefined()
    })

    it("shows a held value in a choice's detail and why it can't be used as <redacted>", () => {
      const described: MethodView = {
        ...profiled(),
        fields: [
          {
            name: "profile",
            label: "Profile",
            required: true,
            secret: false,
            choices: [
              {
                value: "plain-profile",
                label: "plain profile",
                detail: `Project ${SECRET}`,
                unavailable: `Set up for another account: "${SECRET}"`,
              },
            ],
          },
        ],
      }
      const result = as(shown({ _tag: "SignedOut", methods: [described] }), "SignedOut")
      expect(result.methods[0]?.fields[0]?.choices).toEqual([
        {
          value: "plain-profile",
          label: "plain profile",
          detail: `Project ${MASK}`,
          unavailable: `Set up for another account: "${MASK}"`,
        },
      ])
      expect(firstLeak(textOf(result), [SECRET])).toBeUndefined()
    })

    it("does the same in a Switching state, and leaves a field without choices as it is", () => {
      const result = as(
        shown({
          _tag: "Switching",
          identity: identity(),
          source: "env",
          methods: [profiled()],
          choices: [],
        }),
        "Switching",
      )
      expect(result.methods[0]?.fields[0]?.choices?.[0]).toEqual({
        value: MASK,
        label: `${MASK} (default)`,
      })
      expect(result.methods[0]?.fields[1]).toEqual(profiled().fields[1])
    })

    it("shows a choice in another case, and leaves the choices as they are when nothing is held", () => {
      const upper: MethodView = {
        ...profiled(),
        fields: [
          {
            name: "profile",
            label: "Profile",
            required: true,
            secret: false,
            choices: [{ value: SECRET.toUpperCase(), label: SECRET.toLowerCase() }],
          },
        ],
      }
      const result = as(shown({ _tag: "SignedOut", methods: [upper] }), "SignedOut")
      expect(result.methods[0]?.fields[0]?.choices).toEqual([{ value: MASK, label: MASK }])
      const nothing = as(shown({ _tag: "SignedOut", methods: [profiled()] }, []), "SignedOut")
      expect(nothing.methods[0]?.fields[0]?.choices?.[0]?.value).toBe(SECRET)
    })
  })

  it("masks a SigningInTo state's chosen target, and leaves a role purpose, its url and its code as they are", () => {
    const base = {
      _tag: "SigningInTo" as const,
      identity: identity(),
      source: "env",
      waiting: true,
      url: "https://login.example/device",
      code: "WXYZ-9999",
      reach: [row()],
    }
    const choosing = as(
      shown({ ...base, purpose: { _tag: "Choice", level: "account", target: target() } }),
      "SigningInTo",
    )
    expect(firstLeak(textOf(choosing), [SECRET])).toBeUndefined()
    expect(choosing.purpose).toEqual({
      _tag: "Choice",
      level: "account",
      target: { id: MASK, name: `name of ${MASK}` },
    })
    expect(choosing.url).toBe(base.url)
    expect(choosing.code).toBe(base.code)
    const role = as(shown({ ...base, purpose: { _tag: "Role", role: "prod" } }), "SigningInTo")
    expect(role.purpose).toEqual({ _tag: "Role", role: "prod" })
    expect(role.reach?.[0]?.id).toBe(MASK)
  })

  it("masks an Expired state's identity", () => {
    const result = as(shown({ _tag: "Expired", identity: identity() }), "Expired")
    expect(firstLeak(textOf(result), [SECRET])).toBeUndefined()
    expect(result.identity.principal).toBe(`arn:cloud::${MASK}:role/Admin`)
  })

  it("masks an Unavailable state's error", () => {
    const result = as(shown({ _tag: "Unavailable", error: failure() }), "Unavailable")
    expect(result.error.message).toBe(`denied for ${MASK}`)
  })

  it("masks an error's interaction id and name, and its checked targets, cut to the length a target may have", () => {
    const state: CredentialState = {
      _tag: "Unavailable",
      error: new CredentialError({
        kind: "interactionRequired",
        message: "sign in first",
        interaction: { level: "account", id: SECRET, name: `name of ${SECRET}` },
        checked: {
          refused: [SECRET, "plain"],
          unchecked: [{ target: SECRET, limit: "count" }],
        },
      }),
    }
    const { error } = as(shown(state), "Unavailable")
    expect(firstLeak(textOf(shown(state)), [SECRET])).toBeUndefined()
    expect(error.interaction).toEqual({ level: "account", id: MASK, name: `name of ${MASK}` })
    expect(error.checked?.refused).toEqual([MASK, "plain"])
    expect(error.checked?.unchecked).toEqual([{ target: MASK, limit: "count" }])
    expect(error.kind).toBe("interactionRequired")
  })

  it("keeps an error's interaction with no name as one with none", () => {
    const state: CredentialState = {
      _tag: "Unavailable",
      error: new CredentialError({
        kind: "interactionRequired",
        message: "sign in first",
        interaction: { level: "account", id: "plain" },
      }),
    }
    const { error } = as(shown(state), "Unavailable")
    expect(error.interaction).toEqual({ level: "account", id: "plain" })
  })

  it("masks a value in another case, and a value of under 8 characters only where it is the whole text", () => {
    const state: CredentialState = {
      _tag: "Ready",
      identity: identity({ principal: "us", targets: { account: target("US ", "us-east-1") } }),
      source: `from ${SECRET.toUpperCase()}`,
    }
    const result = as(shown(state, [SECRET, "us"]), "Ready")
    expect(result.identity.principal).toBe(MASK)
    expect(result.identity.targets["account"]?.id).toBe(`${MASK} `)
    expect(result.identity.targets["account"]?.name).toBe("us-east-1")
    expect(result.source).toBe(`from ${MASK}`)
  })

  it("masks a registered known secret and a token= parameter without the state naming either", () => {
    registerSecret("registered-KNOWN-secret-1")
    const state: CredentialState = {
      _tag: "Found",
      identity: identity({
        principal: "who registered-KNOWN-secret-1",
        targets: {},
        warnings: [{ message: "see https://host.example/p?token=abcdefghijkl" }],
      }),
      source: "env",
    }
    const result = as(shown(state, []), "Found")
    const text = textOf(result)
    expect(firstLeak(text, ["registered-KNOWN-secret-1", "abcdefghijkl"])).toBeUndefined()
    expect(result.identity.principal).toBe(`who ${MASK}`)
    expect(result.identity.warnings?.[0]?.message).toContain(MASK)
  })
})

describe("shownState of ids that mask alike", () => {
  const LOUD = SECRET.toUpperCase()
  const choosing = (ids: ReadonlyArray<string>, current?: string): CredentialState => ({
    _tag: "ChoosingTarget",
    level,
    options: ids.map((id) => target(id, id)),
    chosen: {},
    ...(current === undefined ? {} : { current }),
  })
  const view = (state: CredentialState, places = newPlaces()) => {
    const result = as(shownState(state, [SECRET], places), "ChoosingTarget")
    return { ids: result.options.map(({ id }) => id), current: result.current, result }
  }

  it("numbers them, gives a name that is the id the same text, and shows current as its option", () => {
    const { ids, current, result } = view(choosing([SECRET, "plain", LOUD], LOUD))
    expect(ids).toEqual([`${MASK} (1)`, "plain", `${MASK} (2)`])
    expect(result.options.map(({ name }) => name)).toEqual(ids)
    expect(current).toBe(`${MASK} (2)`)
  })

  it("leaves one alone, and one listed twice, unnumbered", () => {
    expect(view(choosing([SECRET, "plain"], SECRET)).ids).toEqual([MASK, "plain"])
    expect(view(choosing([SECRET, SECRET])).ids).toEqual([MASK, MASK])
    expect(view(choosing([SECRET, LOUD, SECRET])).ids).toEqual([
      `${MASK} (1)`,
      `${MASK} (2)`,
      `${MASK} (1)`,
    ])
  })

  it("numbers a current that is not listed apart from the option that masks like it", () => {
    const { ids, current } = view(choosing([LOUD], SECRET))
    expect(ids).toEqual([MASK])
    expect(current).toBe(`${MASK} (1)`)
    expect(view(choosing(["plain"], SECRET)).current).toBe(MASK)
  })

  it("keeps each number with its value in a later view, whatever the order", () => {
    const places = newPlaces()
    expect(view(choosing([SECRET, LOUD]), places).ids).toEqual([`${MASK} (1)`, `${MASK} (2)`])
    expect(view(choosing([LOUD, SECRET]), places).ids).toEqual([`${MASK} (2)`, `${MASK} (1)`])
  })

  it("keeps a plain <redacted> for the first value shown as it, and numbers any later one", () => {
    const places = newPlaces()
    expect(view(choosing([SECRET]), places).ids).toEqual([MASK])
    expect(view(choosing([LOUD]), places).ids).toEqual([`${MASK} (1)`])
    expect(view(choosing([SECRET, SECRET]), places).ids).toEqual([MASK, MASK])
    expect(view(choosing([LOUD]), places).ids).toEqual([`${MASK} (1)`])
  })

  it("gives each list its own first value: another level's lone one is plain too", () => {
    const places = newPlaces()
    expect(view(choosing([SECRET]), places).ids).toEqual([MASK])
    const tenants = { ...choosing([LOUD]), level: { ...level, name: "tenant" } } as CredentialState
    expect(view(tenants, places).ids).toEqual([MASK])
  })

  it("keeps it for a current that is not listed too", () => {
    const places = newPlaces()
    expect(view(choosing(["plain"], SECRET), places).current).toBe(MASK)
    expect(view(choosing([LOUD]), places).ids).toEqual([`${MASK} (1)`])
  })

  it("numbers a target to sign in to that would read as another value's plain <redacted>", () => {
    const places = newPlaces()
    view(choosing([SECRET]), places)
    const state = { ...choosing([]), needsSignIn: target(LOUD, LOUD) } as CredentialState
    const result = as(shownState(state, [SECRET], places), "ChoosingTarget")
    expect(result.needsSignIn).toMatchObject({ id: `${MASK} (1)`, name: `${MASK} (1)` })
  })

  it("numbers a later value in one typed field's default, and leaves another field's plain", () => {
    const places = newPlaces()
    const filled = (name: string, value: string): CredentialState => ({
      _tag: "SignedOut",
      methods: [{ ...method(), defaults: { [name]: value } }],
    })
    const shownDefaults = (name: string, value: string) =>
      as(shownState(filled(name, value), [SECRET], places), "SignedOut").methods[0]?.defaults
    expect(shownDefaults("tenantId", SECRET)).toEqual({ tenantId: MASK })
    expect(shownDefaults("tenantId", LOUD)).toEqual({ tenantId: `${MASK} (1)` })
    expect(shownDefaults("clientId", LOUD)).toEqual({ clientId: MASK })
  })

  const fieldChoices = (
    choices: ReadonlyArray<readonly [string, string]>,
    values: ReadonlyArray<string> = [SECRET],
  ) => {
    const state: CredentialState = {
      _tag: "SignedOut",
      methods: [
        {
          ...method(),
          fields: [
            {
              name: "profile",
              label: "Profile",
              required: true,
              secret: false,
              choices: choices.map(([value, label]) => ({ value, label })),
            },
          ],
        },
      ],
    }
    const result = as(shownState(state, values), "SignedOut")
    return result.methods[0]?.fields[0]?.choices?.map(({ label }) => label)
  }

  it("gives a numbered choice's label the number too, where the label is the value", () => {
    expect(
      fieldChoices([
        [SECRET, SECRET],
        [LOUD, LOUD],
      ]),
    ).toEqual([`${MASK} (1)`, `${MASK} (2)`])
  })

  it("changes only the value in a label that holds more: once, twice, or in another case", () => {
    expect(
      fieldChoices([
        [SECRET, `${SECRET} (default)`],
        [LOUD, `${SECRET} and ${LOUD}`],
      ]),
    ).toEqual([`${MASK} (1) (default)`, `${MASK} (2) and ${MASK} (2)`])
  })

  it("adds the number to a label that doesn't hold the value, so that two rows differ", () => {
    expect(
      fieldChoices([
        [SECRET, "Work account"],
        [LOUD, "Work account"],
        ["plain", "Work account"],
      ]),
    ).toEqual(["Work account (1)", "Work account (2)", "Work account"])
  })

  it("puts the number in as written when the value holds a $ pattern", () => {
    const values = [`$' $& ${SECRET}`, `$' $& ${LOUD}`]
    expect(fieldChoices(values.map((value) => [value, `${value}!`] as const))).toEqual([
      `$' $& ${MASK} (1)!`,
      `$' $& ${MASK} (2)!`,
    ])
  })
})
