import { describe, expect, it } from "bun:test"
import type { FakeScript } from "@runbooks/core/credential/fake"
import { type FakeAnswer, openFake, refusalOf } from "@runbooks/core/test-utils/fakePluginCalls"
import * as fakes from "./fakes.ts"

const TENANT = "00000000-0000-0000-0000-0000000c0501"
const HIDDEN = "(a name that is not an identifier)"
const BOTH_KINDS = [
  { kind: "scopes", scopes: ["a"] },
  { kind: "roles", roles: [{ role: "r" }] },
]

const refusals = async (script: FakeScript) => {
  const { session } = await openFake(script)
  const unconfigured = await openFake(script, { settings: { nope: "1" } })
  const rows: Array<readonly [Promise<FakeAnswer>, string, string]> = []
  const row = (answer: Promise<FakeAnswer>, message: string, kind = "invalidParams") =>
    rows.push([answer, kind, message])
  const notSignedIn = (answer: Promise<FakeAnswer>) =>
    row(answer, script.notSignedInWords ?? "Sign in first.", "notSignedIn")

  row(
    session.call("configure", {
      protocolVersion: "2",
      caller: "test",
      callTimeoutsMillis: {},
      stateDir: "/state/fake",
      settings: {},
    }),
    'this plugin speaks only protocol version "1"',
    "unsupportedProtocolVersion",
  )
  row(session.call("nope", {}), "a credential plugin has no method nope")
  row(session.call("no pe", {}), `a credential plugin has no method ${HIDDEN}`)
  row(unconfigured.session.call("nope", {}), "a credential plugin has no method nope")

  const wrong = { pins: { zone: "x" }, requirements: BOTH_KINDS }
  row(session.signIn("nope", { aaa: "1" }, wrong), "signIn: this plugin has no sign-in method nope")
  const method = script.methods[0]?.name ?? ""
  const given = (names: ReadonlyArray<string>) =>
    session.signIn(method, Object.fromEntries(names.map((name) => [name, "1"])), wrong)
  const lacks = `signIn: method ${method} has no field`
  row(given(["zzz", "c d", "aaa", "a b"]), `${lacks} ${HIDDEN}, aaa, zzz`)
  const nine = Array.from({ length: 9 }, (_, at) => `f${at + 1}`)
  row(given(nine.slice(0, 8)), `${lacks} f1, f2, f3, f4, f5, f6, f7, f8`)
  row(given(nine), `${lacks} f1, f2, f3, f4, f5, f6, f7, f8 and 1 more`)

  const pins = { zone: "x", aaa: "y" }
  row(
    session.detect([{ kind: "env" }], { pins, requirements: BOTH_KINDS }),
    "detect: this plugin has no level aaa",
  )
  row(
    session.signIn(method, {}, { pins, requirements: BOTH_KINDS }),
    "signIn: this plugin has no level aaa",
  )
  row(session.detect([], { pins: { "a b": "x" } }), `detect: this plugin has no level ${HIDDEN}`)

  row(session.call("targets", { level: "zone" }), "targets: this plugin has no level zone")
  row(session.call("select", { targets: {} }), "select: targets names no level")
  row(
    session.call("select", { targets: { zone: "x", aaa: null } }),
    "select: this plugin has no level aaa",
  )
  row(
    session.call("reach", { level: "zone", ids: [TENANT] }),
    "reach: this plugin has no level zone",
  )
  row(
    session.call("signInTo", { level: "zone", id: TENANT }),
    "signInTo: this plugin has no level zone",
  )

  for (const { name, optional, typed } of script.levels) {
    const typing = session.call("targets", { level: name, typed: "x" })
    if (typed === undefined) row(typing, `targets: level ${name} takes no typed target`)
    else notSignedIn(typing)
    const none = session.call("select", { targets: { [name]: null } })
    if (optional === true) notSignedIn(none)
    else row(none, `select: targets.${name} is null, but level ${name} is not optional`)
    const reach = session.call("reach", { level: name, ids: [TENANT] })
    const signInTo = session.call("signInTo", { level: name, id: TENANT })
    if (name === script.reach?.level) {
      notSignedIn(reach)
      notSignedIn(signInTo)
    } else {
      row(reach, `reach: level ${name} does not offer reach`)
      row(signInTo, `signInTo: level ${name} does not offer reach`)
    }
  }
  return {
    answered: await Promise.all(rows.map(async ([answer]) => refusalOf(await answer))),
    expected: rows.map(([, kind, message]) => ({ kind, message })),
  }
}

describe("the sign-in fakes' refusal of a request every plugin checks first", () => {
  it("answers in the plugins' words, ahead of each fake's own checks", async () => {
    expect(Object.keys(fakes)).toEqual(["aws", "azure", "google"])
    for (const [provider, script] of Object.entries(fakes)) {
      const { answered, expected } = await refusals(script)
      expect([provider, answered]).toEqual([provider, expected])
    }
  })
})
