import { describe, expect, it } from "bun:test"
import { Result } from "effect"
import { parentsIn, splitParents } from "./suggestParents.ts"
import { templateReferences } from "./templateReferences.ts"
import { readYamlData } from "./yamlData.ts"

const DATA = {
  variables: [
    {
      name: "Role",
      default: { parent: "{{ .inputs.kept }}" },
      "x-suggest": { from: "aws/role", parent: "{{ .inputs.first }}" },
    },
    { name: "Zone", "x-suggest": { from: "google/zone", parent: "{{ .inputs.second }}" } },
  ],
}

const CONFIG = [
  "variables:",
  '  - { name: Role, default: { parent: "{{ .inputs.kept }}" } }',
  "  - name: Zone",
  "    description: '{{ .inputs.before }}'",
  "    x-suggest:",
  "      from: google/zone",
  "      parent: >-",
  "        {{ .inputs.first }}",
  "  - name: Subnet",
  "    x-suggest: { parent: '{{ .inputs.second }}', from: '{{ .inputs.after }}' }",
  "    default: { x-suggest: { parent: '{{ .inputs.inDefault }}' } }",
  "elsewhere:",
  "  x-suggest: { parent: '{{ .inputs.outside }}' }",
].join("\n")

const READ = "'{{ .inputs.a }}'"

const ANCHORED: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  [
    "the `parent`",
    [
      "variables:",
      `  - x-suggest: { parent: &a ${READ} }`,
      "    default: *a",
      "  - x-suggest: { parent: '{{ .inputs.own }}' }",
    ],
  ],
  ["the `x-suggest`", ["variables:", `  - x-suggest: &s { parent: ${READ} }`, "    default: *s"]],
  [
    "the variable",
    ["variables:", `  - &v { x-suggest: { parent: ${READ} } }`, "other: { <<: *v }"],
  ],
  ["the variables", ["variables: &all", `  - x-suggest: { parent: ${READ} }`, "other: *all"]],
  [
    "a `default` that the `parent` is an alias of",
    ["variables:", `  - default: &a ${READ}`, "    x-suggest: { parent: *a }"],
  ],
]

describe("the `parent` of an `x-suggest`", () => {
  it("is taken out of a form's data, and nothing else is, not another key of that name", () => {
    const { rest, parents } = splitParents(DATA)
    expect(parents).toEqual(["{{ .inputs.first }}", "{{ .inputs.second }}"])
    expect(rest).toEqual({
      variables: [
        {
          name: "Role",
          default: { parent: "{{ .inputs.kept }}" },
          "x-suggest": { from: "aws/role" },
        },
        { name: "Zone", "x-suggest": { from: "google/zone" } },
      ],
    })
  })

  it("is found in a config nested 6,000 deep", () => {
    const config = [
      `deep: ${"[".repeat(6_000)}${"]".repeat(6_000)}`,
      "variables:",
      "  - x-suggest: { parent: '{{ .inputs.a }}' }",
    ].join("\n")
    expect(parentsIn(config)(templateReferences(config)[0]!.span)).toBe(true)
  })

  it("is taken out of a form whose data is nested too deep to walk", () => {
    let deep: unknown = "x"
    for (let level = 0; level < 100_000; level++) deep = { deep }
    const { parents } = splitParents({
      variables: [{ default: deep, "x-suggest": { parent: "{{ .a }}" } }],
      deep,
    })
    expect(parents).toEqual(["{{ .a }}"])
  })

  it("is told apart by its place in a config's text, whatever way YAML writes it", () => {
    const inParent = parentsIn(CONFIG)
    const read = templateReferences(CONFIG).map((reference) => [
      reference._tag === "Input" ? reference.path : reference.key,
      inParent(reference.span),
    ])
    expect(read).toEqual([
      ["kept", false],
      ["before", false],
      ["first", true],
      ["second", true],
      ["after", false],
      ["inDefault", false],
      ["outside", false],
    ])
    expect(parentsIn("variables: []")(templateReferences("{{ .inputs.a }}")[0]!.span)).toBe(false)
  })

  it.each(ANCHORED)("is read like any value where an anchor is on %s", (_, lines) => {
    const config = lines.join("\n")
    const inParent = parentsIn(config)
    const read = templateReferences(config).map(({ span }) => inParent(span))
    expect(read).toEqual(config.includes(".own") ? [false, true] : [false])
  })

  it.each(ANCHORED)("is still read from a form's data where an anchor is on %s", (_, lines) => {
    const { rest } = splitParents(Result.getOrThrow(readYamlData(lines.join("\n"))))
    expect(JSON.stringify(rest)).toContain("{{ .inputs.a }}")
  })
})
