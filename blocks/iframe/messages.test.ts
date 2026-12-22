import { describe, expect, it } from "bun:test"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import type { FieldView } from "@runbooks/core/protocol"
import {
  inputsMessage,
  MAX_OUTPUT_LENGTH,
  pageMessageOf,
  showsPage,
  submitStep,
} from "./messages.ts"

const DECLARED = ["region", "zone"]

describe("pageMessageOf", () => {
  it("reads a page's ask for its values, and the outputs it sets, of those declared", () => {
    expect(pageMessageOf({ type: "runbooks:get-inputs" }, DECLARED)).toEqual({ kind: "get-inputs" })
    expect(
      pageMessageOf({ type: "runbooks:set-outputs", outputs: { region: "us-east-1" } }, DECLARED),
    ).toEqual({ kind: "set-outputs", outputs: { region: "us-east-1" } })
    const longest = "x".repeat(MAX_OUTPUT_LENGTH)
    expect(
      pageMessageOf({ type: "runbooks:set-outputs", outputs: { zone: longest } }, DECLARED),
    ).toEqual({ kind: "set-outputs", outputs: { zone: longest } })
  })

  it("takes no message of the page's own, which is no Runbooks message", () => {
    for (const data of [
      { type: "chart:resize", height: 300 },
      { type: "runbook:set-outputs", outputs: { region: "x" } },
      { type: "runbooks-chart:resize" },
      "runbooks:get-inputs",
      null,
      [],
      { type: 7 },
    ])
      expect([data, pageMessageOf(data, DECLARED)]).toEqual([data, undefined])
  })

  it("cuts a long name in each message that quotes one", () => {
    const long = "n".repeat(600)
    const cut = `${"n".repeat(59)}…`
    const errorOf = (data: unknown) => pageMessageOf(data, [long])
    const set = (value: unknown, name = long) => ({
      type: "runbooks:set-outputs",
      outputs: { [name]: value },
    })
    expect(errorOf(set("x", `${long}x`))).toEqual({
      kind: "invalid",
      error: `The page set output "${cut}", which the block's outputs prop doesn't list.`,
    })
    expect(errorOf(set(42))).toEqual({
      kind: "invalid",
      error: `The page set output "${cut}" to a number. Outputs must be strings.`,
    })
    expect(errorOf(set("x".repeat(MAX_OUTPUT_LENGTH + 1)))).toEqual({
      kind: "invalid",
      error: `The page set output "${cut}" to more than 65536 characters.`,
    })
    expect(errorOf({ type: `runbooks:${long}` })).toEqual({
      kind: "invalid",
      error: `The page sent an unknown message type, "runbooks:${"n".repeat(50)}…".`,
    })
  })

  it("refuses a message it can't take, whole, and says why", () => {
    const refused = (data: unknown, declared: ReadonlyArray<string> = DECLARED) =>
      pageMessageOf(data, declared)
    const set = (outputs: unknown) => ({ type: "runbooks:set-outputs", outputs })
    expect(refused({ type: "runbooks:no-such" })).toEqual({
      kind: "invalid",
      error: 'The page sent an unknown message type, "runbooks:no-such".',
    })
    expect(refused(set({ region: "x", secret: "y" }))).toEqual({
      kind: "invalid",
      error: "The page set output \"secret\", which the block's outputs prop doesn't list.",
    })
    expect(refused(set({ region: 42 }))).toEqual({
      kind: "invalid",
      error: 'The page set output "region" to a number. Outputs must be strings.',
    })
    expect(refused(set({ region: "x".repeat(MAX_OUTPUT_LENGTH + 1) }))).toEqual({
      kind: "invalid",
      error: 'The page set output "region" to more than 65536 characters.',
    })
    for (const outputs of [["region"], "region", null, undefined])
      expect(refused(set(outputs))).toEqual({
        kind: "invalid",
        error: "The page sent `outputs` that isn't an object of strings.",
      })
    expect(refused(set({ region: "x" }), [])).toEqual({
      kind: "invalid",
      error: "The page set outputs, but the block's outputs prop lists none.",
    })
  })

  it("keeps a declared __proto__ an output, never the result's prototype", () => {
    const data = JSON.parse('{"type":"runbooks:set-outputs","outputs":{"__proto__":"x"}}')
    const read = pageMessageOf(data, ["__proto__"])
    expect(read?.kind).toBe("set-outputs")
    if (read?.kind !== "set-outputs") return
    expect(Object.getPrototypeOf(read.outputs)).toBe(Object.prototype)
    expect(Object.hasOwn(read.outputs, "__proto__")).toBe(true)
    expect(read.outputs["__proto__"]).toBe("x")
  })
})

describe("inputsMessage", () => {
  it("hands the page the values as the engine sent them", () => {
    expect(inputsMessage({ env: "staging", token: "<redacted>", replicas: 2 })).toEqual({
      type: "runbooks:inputs",
      inputs: { env: "staging", token: "<redacted>", replicas: 2 },
    })
  })
})

describe("submitStep", () => {
  const field = (name: string, value?: string): FieldView => ({
    name,
    type: "string",
    description: { type: "root", children: [] },
    required: true,
    sensitive: false,
    validations: [],
    reviewed: true,
    linkedDefault: false,
    unresolved: [],
    readOnly: "view",
    ...(value === undefined ? {} : { value: { _tag: "Shown", value } }),
  })
  const IDLE: BlockStatus = { _tag: "Idle" }
  const step = (
    set: Record<string, string>,
    fields: ReadonlyArray<FieldView> | undefined,
    status: BlockStatus | undefined,
    resetting = false,
  ) => submitStep({ declared: DECLARED, set, fields, status, resetting })
  const both = { region: "eu-west-1", zone: "b" }
  const held = [field("region", "eu-west-1"), field("zone", "b")]

  it("submits once the form is ready and holds what the page set for every output", () => {
    expect(step(both, held, IDLE)).toBe("submit")
  })

  it("takes no name the page has not set as set, an inherited one included", () => {
    const named = (name: string) =>
      submitStep({
        declared: [name],
        set: {},
        fields: [field(name, "x")],
        status: IDLE,
        resetting: false,
      })
    for (const name of ["constructor", "toString", "__proto__", "region"])
      expect([name, named(name)]).toEqual([name, "wait"])
  })

  it("waits for the page to set every output, and for the engine to take each", () => {
    expect(step({ region: "eu-west-1" }, held, IDLE)).toBe("wait")
    expect(step(both, [field("region", "eu-west-1"), field("zone", "a")], IDLE)).toBe("wait")
    expect(step(both, [field("region", "eu-west-1")], IDLE)).toBe("wait")
    expect(step(both, undefined, IDLE)).toBe("wait")
    expect(step(both, held, { _tag: "NeedsInput", fields: ["zone"] })).toBe("wait")
    expect(step(both, held, undefined)).toBe("wait")
  })

  it("leaves a done form be, since its outputs follow its values, unless it waits on its reset", () => {
    const done: BlockStatus = { _tag: "Done", outcome: "success" }
    expect(step(both, held, done)).toBe("settled")
    expect(step({}, [], done)).toBe("settled")
    expect(step(both, held, done, true)).toBe("wait")
    expect(step(both, held, IDLE, true)).toBe("submit")
  })
})

describe("showsPage", () => {
  const PAGE = "runbook-asset://r0123456789abcdef0123456789abcdef/picker/index.html"

  it("is true of a page under the page's origin, and of no other or none", () => {
    expect(showsPage(PAGE, PAGE)).toBe(true)
    expect(
      showsPage("runbook-asset://r0123456789abcdef0123456789abcdef/other.html?x=1", PAGE),
    ).toBe(true)
    for (const shown of [
      undefined,
      "runbook-asset://rffffffffffffffffffffffffffffffff/picker/index.html",
      "runbook-asset://r0123456789abcdef0123456789abcdef.evil.example/picker/index.html",
      "https://r0123456789abcdef0123456789abcdef/picker/index.html",
      "about:blank",
    ])
      expect([shown, showsPage(shown, PAGE)]).toEqual([shown, false])
    expect(showsPage(PAGE, "not a url")).toBe(false)
  })
})
