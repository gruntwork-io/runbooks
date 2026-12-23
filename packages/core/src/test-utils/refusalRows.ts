import type { Level } from "../plugin/generated/credential.ts"

const TENANT = "00000000-0000-0000-0000-0000000c0501"
const HIDDEN = "(a name that is not an identifier)"
const BOTH_KINDS = [
  { kind: "scopes", scopes: ["a"] },
  { kind: "roles", roles: [{ role: "r" }] },
]

export interface RefusalRow {
  readonly method: string
  readonly params: unknown
  readonly kind: string
  readonly message: string
}

export const refusalRows = (
  offered: {
    readonly methods: ReadonlyArray<{ readonly name: string }>
    readonly levels: ReadonlyArray<Level>
  },
  notSignedInWords: string,
): ReadonlyArray<RefusalRow> => {
  const rows: Array<RefusalRow> = []
  const row = (method: string, params: unknown, message: string, kind = "invalidParams") =>
    rows.push({ method, params, kind, message })
  const notSignedIn = (method: string, params: unknown) =>
    row(method, params, notSignedInWords, "notSignedIn")
  const detect = (sources: ReadonlyArray<unknown>, pins: object, message: string) =>
    row("detect", { sources, pins, requirements: BOTH_KINDS }, message)

  row(
    "configure",
    {
      protocolVersion: "2",
      caller: "test",
      callTimeoutsMillis: {},
      stateDir: "/state/fake",
      settings: {},
    },
    'this plugin speaks only protocol version "1"',
    "unsupportedProtocolVersion",
  )
  row("nope", {}, "a credential plugin has no method nope")
  row("no pe", {}, `a credential plugin has no method ${HIDDEN}`)

  const signIn = (method: string, fields: object, pins: object, message: string) =>
    row("signIn", { method, fields, pins, requirements: BOTH_KINDS }, message)
  signIn("nope", { aaa: "1" }, { zone: "x" }, "signIn: this plugin has no sign-in method nope")
  const method = offered.methods[0]?.name ?? ""
  const given = (names: ReadonlyArray<string>, shown: string) =>
    signIn(
      method,
      Object.fromEntries(names.map((name) => [name, "1"])),
      { zone: "x" },
      `signIn: method ${method} has no field ${shown}`,
    )
  given(["zzz", "c d", "aaa", "a b"], `${HIDDEN}, aaa, zzz`)
  const nine = Array.from({ length: 9 }, (_, at) => `f${at + 1}`)
  given(nine.slice(0, 8), "f1, f2, f3, f4, f5, f6, f7, f8")
  given(nine, "f1, f2, f3, f4, f5, f6, f7, f8 and 1 more")

  const pins = { zone: "x", aaa: "y" }
  detect([{ kind: "env" }], pins, "detect: this plugin has no level aaa")
  signIn(method, {}, pins, "signIn: this plugin has no level aaa")
  row(
    "detect",
    { sources: [], pins: { "a b": "x" }, requirements: [] },
    `detect: this plugin has no level ${HIDDEN}`,
  )

  row("targets", { level: "zone" }, "targets: this plugin has no level zone")
  row("select", { targets: {} }, "select: targets names no level")
  row("select", { targets: { zone: "x", aaa: null } }, "select: this plugin has no level aaa")
  row("reach", { level: "zone", ids: [TENANT] }, "reach: this plugin has no level zone")
  row("signInTo", { level: "zone", id: TENANT }, "signInTo: this plugin has no level zone")
  row("choices", { list: "policy" }, "choices: this plugin has no list policy")
  row("choices", { list: "no pe" }, `choices: this plugin has no list ${HIDDEN}`)

  for (const { name, optional, typed, reach } of offered.levels) {
    const typing = { level: name, typed: "x" }
    if (typed === undefined) row("targets", typing, `targets: level ${name} takes no typed target`)
    else notSignedIn("targets", typing)
    const none = { targets: { [name]: null } }
    if (optional === true) notSignedIn("select", none)
    else row("select", none, `select: targets.${name} is null, but level ${name} is not optional`)
    const reaching = { level: name, ids: [TENANT] }
    const signingIn = { level: name, id: TENANT }
    if (reach === true) {
      notSignedIn("reach", reaching)
      notSignedIn("signInTo", signingIn)
    } else {
      row("reach", reaching, `reach: level ${name} does not offer reach`)
      row("signInTo", signingIn, `signInTo: level ${name} does not offer reach`)
    }
  }
  return rows
}
