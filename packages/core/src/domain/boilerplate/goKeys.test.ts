import { describe, expect, it } from "bun:test"
import { Result } from "effect"
import { readConfigFile } from "./config.ts"

const problemsOf = (...lines: ReadonlyArray<string>) => {
  const read = readConfigFile([...lines, ""].join("\n"))
  return Result.isSuccess(read)
    ? []
    : read.failure.map(({ line, column, message }) => [line, column, message])
}

const as = (copy?: string) =>
  `with no quotes, which YAML reads as a map: write it in quotes${copy === undefined ? "" : `, as \`${copy}\``}.`

const NOT_TEXT =
  "A list or a map is used as a key, which Boilerplate refuses: write the key as text."

describe("a list or a map used as a key in a boilerplate.yml", () => {
  it("is quoted whole, at its place, after a bracket at the first column", () => {
    expect(
      problemsOf(
        "variables:",
        "  - name: Zones",
        "    default: [",
        "      a",
        "]",
        "  - name: Region",
        "    default: {{ .N }}",
      ),
    ).toEqual([
      [7, 14, `The \`default\` of the field "Region" is \`{{ .N }}\` ${as('default: "{{ .N }}"')}`],
    ])
  })

  it("is named at each place it is written, with its setting and its variable or dependency", () => {
    expect(
      problemsOf(
        "variables:",
        "  - name: Region",
        "    default: {{ .N }}",
        "  - name: Zones",
        "    default:",
        "      a: [{{ .N }}]",
        "dependencies:",
        "  - name: vpc",
        "    output-folder: {{ .N }}",
        "    variables:",
        "      - name: Cidr",
        "        default: {{ .N }}",
        "skip_files:",
        "  - path: {{ .N }}",
        "{{ .N }}: x",
      ),
    ).toEqual([
      [3, 14, `The \`default\` of the field "Region" is \`{{ .N }}\` ${as('default: "{{ .N }}"')}`],
      [6, 11, `The \`default\` of the field "Zones" holds \`{{ .N }}\` ${as('"{{ .N }}"')}`],
      [
        9,
        20,
        `The \`output-folder\` of the dependency "vpc" is \`{{ .N }}\` ${as('output-folder: "{{ .N }}"')}`,
      ],
      [12, 18, `The \`default\` of the field "Cidr" is \`{{ .N }}\` ${as('default: "{{ .N }}"')}`],
      [14, 11, `The \`path\` is \`{{ .N }}\` ${as('path: "{{ .N }}"')}`],
      [15, 1, `It holds \`{{ .N }}\` ${as('"{{ .N }}"')}`],
    ])
  })

  it("is named once where aliases repeat it", () => {
    expect(problemsOf("a: &x {{ .N }}", "b: *x", "c: [*x]").map(([line]) => line)).toEqual([1])
  })

  it('is copied in single quotes when the text holds a `"` or a `\\`', () => {
    expect(problemsOf(`x: {{ index .M "it's" }}`)).toEqual([
      [1, 4, `The \`x\` is \`{{ index .M "it's" }}\` ${as(`x: '{{ index .M "it''s" }}'`)}`],
    ])
  })

  it("gives nothing to copy for a text that is cut or marked", () => {
    const long = `{{ .${"n".repeat(100)} }}`
    for (const written of [long, "{{ .a |\n    upper }}"]) {
      const [problem] = problemsOf(`x: ${written}`)
      expect(problem?.[2]).toEndWith(as())
    }
  })

  it("quotes the text, the setting and the variable's name marked and cut", () => {
    const hidden = "\\u202E" + "n".repeat(100)
    const [problem] = problemsOf(
      "variables:",
      `  - name: "${hidden}"`,
      `    "${hidden}": {{ "${hidden}" }}`,
    )
    const cut = `<U\\+202E>n+…`
    expect(problem?.[2]).toMatch(
      new RegExp(`^The \`${cut}\` of the field "${cut}" is \`\\{\\{ .+…\` with no quotes`),
    )
    expect(problem?.[2]).not.toContain("\u202E")
    expect(problem?.[2]).not.toContain("n".repeat(61))
  })

  it("is let be under a null key of the file's own map, which Boilerplate drops unread, and nowhere else", () => {
    for (const dropped of ["~: {{ .N }}", "null: { a: { [b]: c } }"])
      expect(problemsOf(dropped)).toEqual([])
    for (const read of [": {{ .N }}", "x: { ~: {{ .N }} }", '"~": {{ .N }}'])
      expect(problemsOf(read)).toHaveLength(1)
  })

  it("of any other kind is named at the key", () => {
    expect(problemsOf("x:", "  ? [a]", "  : b", "y: {{a: b}: c}")).toEqual([
      [2, 5, NOT_TEXT],
      [4, 5, NOT_TEXT],
    ])
  })
})
