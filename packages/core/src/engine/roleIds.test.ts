import { describe, expect, it } from "bun:test"
import { MAX_REACH_ID } from "@runbooks/blocks-core/contract"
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
  const sources = (input: (path: ReadonlyArray<string>) => string | undefined) => ({
    input,
    output: () => undefined,
  })

  it("takes else for a value that has none, as an empty field, an absent map key or an unwritten output", () => {
    expect(
      roleIdOf(
        { role: "zone", id: CHOOSING },
        sources(() => undefined),
      ),
    ).toEqual({
      _tag: "Known",
      id: "dev-tenant",
    })
    expect(
      roleIdOf(
        { role: "zone", id: CHOOSING },
        sources(() => ""),
      ),
    ).toEqual({
      _tag: "Known",
      id: "dev-tenant",
    })
    expect(
      roleIdOf(
        { role: "zone", id: "{{ if .outputs.made.zone }}a{{ else }}b{{ end }}" },
        sources(() => undefined),
      ),
    ).toEqual({ _tag: "Known", id: "b" })
  })

  it("takes the arm for a value that has one, and waits for a plain read of one that has none", () => {
    expect(
      roleIdOf(
        { role: "zone", id: CHOOSING },
        sources((path) => (path[1] === "env" ? "x" : undefined)),
      ),
    ).toEqual({ _tag: "Known", id: "prod-tenant" })
    expect(
      roleIdOf(
        { role: "zone", id: "{{ .inputs.tags.env }}" },
        sources(() => undefined),
      ),
    ).toEqual({ _tag: "Pending", blocks: [], inputs: ["tags.env"] })
  })
})
