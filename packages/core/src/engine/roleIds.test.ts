import { describe, expect, it } from "bun:test"
import { MAX_REACH_ID } from "@runbooks/blocks-core/contract"
import { Redacted } from "effect"
import type { BlockId } from "@runbooks/blocks-core/contract"
import { type FillSources, NOT_DONE } from "../document/fill.ts"
import { quoted, roleIdOf } from "./roleIds.ts"

const NO_SOURCES = { input: () => undefined, output: () => undefined }

const idOf = (id: string, idProblem?: (id: string) => string | undefined) =>
  roleIdOf({ role: "landing zone", id }, NO_SOURCES, idProblem)

describe("a role id that is no target", () => {
  it("is reported with its start quoted and cut, never the whole, whether the block or the provider refuses it", () => {
    const rest = "TAIL-ONLY-IN-THE-WHOLE"
    const refusals = [
      idOf(`${"a".repeat(MAX_REACH_ID)}${rest}`),
      idOf(`${"b".repeat(MAX_REACH_ID)}${rest}`, () => "is no tenant"),
      idOf(`${"c".repeat(100)}${rest}`, () => "is no tenant"),
    ]
    for (const refusal of refusals) {
      expect(refusal._tag).toBe("Invalid")
      expect(JSON.stringify(refusal)).not.toContain(rest)
    }
    expect(refusals.map((refusal) => (refusal._tag === "Invalid" ? refusal.quoted : ""))).toEqual([
      quoted(`${"a".repeat(MAX_REACH_ID)}${rest}`),
      quoted(`${"b".repeat(MAX_REACH_ID)}${rest}`),
      quoted(`${"c".repeat(100)}${rest}`),
    ])
    expect(quoted("short")).toBe('"short"')
    expect(quoted("x".repeat(100))).toMatch(/^"x+…"$/)
    expect(quoted("x".repeat(100)).length).toBeLessThan(60)
  })
})

describe("a role id that chooses with a condition", () => {
  const CHOOSING = "{{ if .inputs.tags.env }}prod-tenant{{ else }}dev-tenant{{ end }}"
  const OUTPUT_CHOOSING = "{{ if .outputs.made.zone }}a{{ else }}b{{ end }}"
  const exists = (value: string | undefined) => (decides: boolean) =>
    value ?? (decides ? "" : undefined)
  const sources = (
    input: FillSources["input"],
    output: FillSources["output"] = () => undefined,
  ): FillSources => ({ input, output })
  const idFor = (id: string, from: FillSources) => roleIdOf({ role: "zone", id }, from)

  it("takes else for a value that exists and is empty, as an empty field, an absent map key or an unwritten output", () => {
    expect(
      idFor(
        CHOOSING,
        sources(() => ""),
      ),
    ).toEqual({ _tag: "Known", id: "dev-tenant" })
    expect(
      idFor(
        CHOOSING,
        sources((_path, decides) => exists(undefined)(decides)),
      ),
    ).toEqual({
      _tag: "Known",
      id: "dev-tenant",
    })
    expect(
      idFor(
        OUTPUT_CHOOSING,
        sources(
          (_path, decides) => exists(undefined)(decides),
          (_block, _key, decides) => exists(undefined)(decides),
        ),
      ),
    ).toEqual({
      _tag: "Known",
      id: "b",
    })
  })

  it("takes the arm for a value that has one, and waits for a plain read of one that has none", () => {
    expect(
      idFor(
        CHOOSING,
        sources((path) => (path[1] === "env" ? "x" : undefined)),
      ),
    ).toEqual({ _tag: "Known", id: "prod-tenant" })
    expect(
      idFor(
        "{{ .inputs.tags.env }}",
        sources(() => undefined),
      ),
    ).toEqual({
      _tag: "Pending",
      blocks: [],
      inputs: ["tags.env"],
    })
  })

  it("waits on the field of a condition when no form has it, and on the block of an output not published, whatever the arms hold", () => {
    expect(
      idFor(
        CHOOSING,
        sources(() => undefined),
      ),
    ).toEqual({ _tag: "Pending", blocks: [], inputs: ["tags.env"] })
    expect(
      idFor(
        OUTPUT_CHOOSING,
        sources(
          (_path, decides) => exists(undefined)(decides),
          () => NOT_DONE,
        ),
      ),
    ).toEqual({
      _tag: "Pending",
      blocks: ["made" as BlockId],
      inputs: [],
    })
  })

  it("lists the inputs whose field is not done as waited, the blocks of outputs not published as blocks, and each in a mix, apart from the inputs that don't exist", () => {
    const id =
      "{{ if .inputs.slow }}a{{ end }}{{ if .outputs.made.zone }}b{{ end }}{{ .inputs.gone }}"
    expect(
      idFor(
        CHOOSING,
        sources(() => NOT_DONE),
      ),
    ).toEqual({ _tag: "Pending", blocks: [], inputs: [], waited: ["tags.env"] })
    expect(
      idFor(
        OUTPUT_CHOOSING,
        sources(
          () => undefined,
          () => NOT_DONE,
        ),
      ),
    ).toEqual({ _tag: "Pending", blocks: ["made" as BlockId], inputs: [] })
    expect(
      idFor(
        id,
        sources(
          (path) => (path[0] === "slow" ? NOT_DONE : undefined),
          () => NOT_DONE,
        ),
      ),
    ).toEqual({
      _tag: "Pending",
      blocks: ["made" as BlockId],
      inputs: ["gone"],
      waited: ["slow"],
    })
  })

  it("lists in Pending only what is absent, not a map key or an output a condition read as empty", () => {
    const id =
      "{{ if .inputs.tags.env }}a{{ end }}{{ if .outputs.made.zone }}b{{ end }}{{ .inputs.gone }}{{ .outputs.later.zone }}"
    const from = sources(
      (path) => (path[0] === "gone" ? undefined : exists(undefined)(true)),
      (block) => (block === "made" ? "" : undefined),
    )
    expect(idFor(id, from)).toEqual({
      _tag: "Pending",
      blocks: ["later" as BlockId],
      inputs: ["gone"],
    })
  })

  it("is Known and sensitive when it read a sensitive value, and names no value when it is refused", () => {
    const secret = sources(() => Redacted.make("tenant-FAKE-1"))
    const known = idFor("{{ .inputs.tenant }}", secret)
    expect(known._tag).toBe("Known")
    if (known._tag !== "Known") return
    expect(Redacted.isRedacted(known.id) ? Redacted.value(known.id) : known.id).toBe(
      "tenant-FAKE-1",
    )
    const refused = roleIdOf(
      { role: "zone", id: "{{ .inputs.tenant }}" },
      secret,
      () => "is no tenant",
    )
    expect(refused).toEqual({ _tag: "Invalid", problem: "is no tenant" })
    expect(JSON.stringify(refused)).not.toContain("FAKE")
    expect(
      idFor(
        "{{ .inputs.tenant }}",
        sources(() => "plain-1"),
      ),
    ).toEqual({
      _tag: "Known",
      id: "plain-1",
    })
  })
})
