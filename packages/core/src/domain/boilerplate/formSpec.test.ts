import { describe, expect, it } from "bun:test"
import path from "node:path"
import { Result } from "effect"
import {
  type Field,
  type FieldValue,
  LengthRule,
  MAX_PATTERN_CHARS,
  MAX_VALUE_DEPTH,
  suggestOf,
} from "@runbooks/blocks-core/form"
import { nodeAt, parseYaml, writtenIn, yamlData } from "../../document/yamlData.ts"
import { goRegexRule } from "./goRegex.ts"
import { keepWholeNumbers } from "./goYaml.ts"
import { parseRuleText } from "./ruleText.ts"
import { showWhenProblems } from "./showWhen.ts"
import {
  boilerplateFileIn,
  joinedPath,
  prefilledProblems,
  longFieldNames,
  longFieldNamesInFile,
  readBoilerplateFile,
  readBoilerplateForm,
  withPrefilled,
} from "./formSpec.ts"

const data = (yaml: string): unknown => {
  const { doc } = parseYaml(yaml)
  return Result.getOrThrow(yamlData(doc))
}

const read = (yaml: string) => readBoilerplateForm(data(yaml))

const common = (name: string) => ({
  name,
  description: "",
  required: false,
  validations: [],
  sensitive: false,
  locked: false,
  hidden: false,
})

const plain = (name: string, type: Exclude<Field["type"], "enum"> = "string"): Field =>
  type === "string" ? { ...common(name), type } : { ...common(name), type }

const goRule = (pattern: string, message?: string) =>
  Result.getOrThrow(goRegexRule(pattern, message))

const length = (min: number, max: number, message?: string) =>
  LengthRule.make({ kind: "length", min, max, ...(message === undefined ? {} : { message }) })

const MALFORMED = [
  "x-sections:",
  "  - { name: Where }",
  "  - { name: Nowhere }",
  "  - { name: Where, collapsed: yes }",
  "  - { collapsed: true }",
  "  - just text",
  "variables:",
  "  - name: region",
  "    x-section: Where",
  "    order: 1.5",
  "    x-locked: yes",
  "    x-hidden: 1",
  "    sensitive: maybe",
  "    x-show-when: Mode",
  "  - name: region",
  "    type: map",
  "    description: [a, list]",
  "    x-section: { a: 1 }",
  "    x-schema: [email]",
  "    x-schema-instance-label: [x]",
  "  - name: size",
  "    type: enum",
  "    options: [small, [nested], { label: no value }]",
  "    validations: required",
  "  - name: tags",
  "    type: list",
  "    x-options: not a reference",
  "    validations: [required, 3]",
  `    default: ${"[".repeat(MAX_VALUE_DEPTH + 1)}x${"]".repeat(MAX_VALUE_DEPTH + 1)}`,
].join("\n")

const WOULD_DO_NOTHING = [
  "variables:",
  "  - name: name",
  "    validations:",
  "      - { type: regex, regex: '[' }",
  "      - regex",
  "      - { type: length, min: 3 }",
  "      - { type: length, min: x, max: 9 }",
  "      - { message: no type }",
  "  - { name: tags, type: list, options: [a] }",
  "  - { name: count, type: int, options: [1], x-options: [2] }",
  "  - { name: mode, type: enum }",
  "  - { name: size, type: enum, options: [] }",
  "  - { name: hidden, x-hidden: 'true' }",
].join("\n")

const EVERY_SETTING_WRONG = [
  "variables:",
  "  - name: a",
  "    type: map",
  "    order: x",
  "    description: [1]",
  "    options: [a]",
  "    x-options: [1]",
  "    validations: 5",
  "    sensitive: maybe",
  "    x-schema: 7",
  "    x-schema-instance-label: [1]",
  "    x-section: [1]",
  "    x-locked: maybe",
  "    x-hidden: maybe",
  "    x-show-when: 3",
].join("\n")

const isClause = (text: string) => !/^\p{Lu}/u.test(text) && !/[.!?]$/.test(text)

describe("a boilerplate config's form", () => {
  it("reads each setting of a field", () => {
    const { spec, problems } = read(
      [
        "variables:",
        "  - name: Region",
        "    type: enum",
        "    description: Where to **deploy**",
        "    default: us-east-1",
        "    options:",
        "      - us-east-1",
        "      - { value: eu-west-1, label: Ireland }",
        "    sensitive: true",
        "    x-section: Where",
        "    x-locked: true",
        "    x-hidden: false",
        "    x-show-when: { Mode: [custom, other], Count: 3 }",
        "    validations:",
        "      - required",
        "      - type: Regex",
        "        regex: ^[a-z-0-9]+$",
        "        description: lowercase",
        "      - { type: length, args: [1, 20], message: short }",
        "      - { type: length, min: 2, max: 9 }",
        "  - name: Tags",
        "    type: list",
        "    x-options: [web, db]",
        "  - name: Accounts",
        "    type: map",
        "    x-schema: { email: string, id: Int, weird: nope }",
        "    x-schema-instance-label: Account name",
        "  - name: Mode",
        "    type: enum",
        "    options: [custom, other]",
        "  - name: Count",
        "    type: int",
      ].join("\n"),
    )
    expect(problems).toEqual([])
    expect(spec.fields).toEqual([
      {
        ...common("Region"),
        type: "enum",
        description: "Where to **deploy**",
        default: "us-east-1",
        options: {
          _tag: "Listed",
          values: ["us-east-1", "eu-west-1"],
          labels: { "us-east-1": "us-east-1", "eu-west-1": "Ireland" },
        },
        sensitive: true,
        section: "Where",
        locked: true,
        showWhen: { Mode: ["custom", "other"], Count: ["3"] },
        required: true,
        validations: [
          { kind: "required" },
          goRule("^[a-z-0-9]+$", "lowercase"),
          length(1, 20, "short"),
          length(2, 9),
        ],
      },
      {
        ...common("Tags"),
        type: "list",
        items: { _tag: "Choices", options: { _tag: "Listed", values: ["web", "db"] } },
      },
      {
        ...common("Accounts"),
        type: "map",
        schema: { email: "string", id: "int", weird: "unknown" },
        schemaInstanceLabel: "Account name",
      },
      { ...common("Mode"), type: "enum", options: { _tag: "Listed", values: ["custom", "other"] } },
      plain("Count", "int"),
    ])
    expect(spec.sections).toEqual([{ name: "Where", collapsed: false }])
  })

  it("refuses a name, description and order Boilerplate refuses, each at its path, and reads the rest", () => {
    const needsAName = "each variable in `variables` needs a `name`, its text"
    const { spec, problems } = read(
      [
        "variables:",
        "  - name: 7",
        "  - name:",
        "  - name: [a]",
        "  - name: {a: b}",
        "  - type: string",
        "  - name: ''",
        "  - name: D",
        "    description: 42",
        "  - name: E",
        "    description:",
        "  - name: O",
        "    order:",
        "  - name: P",
        "    options:",
        "  - name: Whole",
        "    order: 2.0",
        "    description: fine",
      ].join("\n"),
    )
    expect(problems.map(({ path: at, message }) => [at, message])).toEqual([
      [
        ["variables", 0, "name"],
        'the `name` of a variable must be text, not `7`: write it in quotes, as "7"',
      ],
      [["variables", 1], needsAName],
      [["variables", 2], needsAName],
      [["variables", 3], needsAName],
      [["variables", 4], needsAName],
      [["variables", 5], needsAName],
      [
        ["variables", 6, "description"],
        'the `description` of the field "D" must be text: write it in quotes, as "42"',
      ],
      [["variables", 7, "description"], 'the `description` of the field "E" must be text'],
      [["variables", 8, "order"], 'the `order` of the field "O" must be a whole number, such as 2'],
      [["variables", 9, "options"], expect.stringContaining("`options`")],
    ])
    expect(spec.fields.map(({ name }) => name)).toEqual(["D", "E", "O", "P", "Whole"])
    expect(spec.fields.at(-1)).toMatchObject({ name: "Whole", description: "fine" })
  })

  it("reads a fence's unquoted values as YAML 1.2, not as Boilerplate reads a file's", () => {
    const { spec, problems } = read(
      "variables:\n  - name: 1_000\n    description: 2001-12-14\n  - name: B\n    order: 1e3\n  - name: C\n    order: 1_0\n",
    )
    expect(problems.map(({ path: at }) => at)).toEqual([["variables", 2, "order"]])
    expect(spec.fields.map(({ name, description }) => [name, description])).toEqual([
      ["1_000", "2001-12-14"],
      ["C", ""],
      ["B", ""],
    ])
  })

  it("takes leniently what the docs say it takes: no type, which is string, and any validation", () => {
    const { spec, problems } = read(
      [
        "dependencies: [ignored]",
        "variables:",
        "  - name: NoType",
        '  - name: "7"',
        "    type: bool",
        '    description: "42"',
        "  - name: Size",
        "    type: enum",
        "    options: [1, true, small]",
        '    validations: [Email, digit, "length(1,5)", "Foo(1)", { type: Weird, message: none }]',
        "  - name: Plain",
        "    type: list",
        "    x-options: []",
      ].join("\n"),
    )
    expect(problems).toEqual([])
    expect(spec.fields).toEqual([
      plain("NoType"),
      { ...plain("7", "bool"), description: "42" },
      {
        ...common("Size"),
        type: "enum",
        options: { _tag: "Listed", values: ["1", "true", "small"] },
        validations: [
          { kind: "email" },
          { kind: "digit" },
          length(1, 5),
          { kind: "custom" },
          { kind: "custom", message: "none" },
        ],
      },
      plain("Plain", "list"),
    ])
    for (const config of ["", "dependencies: []", "variables:", "variables: []"])
      expect(read(config)).toEqual({
        spec: { fields: [], sections: [] },
        problems: [],
        warnings: [],
      })
  })

  it("refuses a type Boilerplate refuses, at its path, and takes each of the seven in lowercase", () => {
    const typed = (type: unknown) => readBoilerplateForm({ variables: [{ name: "a", type }] })
    for (const type of ["string", "int", "float", "bool", "list", "map"] as const) {
      const { spec, problems } = typed(type)
      expect(problems).toEqual([])
      expect(spec.fields[0]?.type).toBe(type)
    }
    const { spec, problems } = readBoilerplateForm({
      variables: [{ name: "a", type: "enum", options: ["x", "y"] }],
    })
    expect(problems).toEqual([])
    expect(spec.fields[0]?.type).toBe("enum")
    for (const type of [
      "String",
      "STRING",
      "sTrInG",
      "Enum",
      "Int",
      "nonsense",
      "",
      " string",
      null,
      5,
      true,
      ["string"],
    ])
      expect(typed(type).problems.map((problem) => problem.path)).toContainEqual([
        "variables",
        0,
        "type",
      ])
  })

  it("reads a list's `x-schema` beside an empty `x-options` as a tuple, with no problem or warning", () => {
    const { spec, problems, warnings } = read(
      [
        "variables:",
        "  - name: Pair",
        "    type: list",
        "    x-options: []",
        "    x-schema: { '0': string, '1': bool }",
      ].join("\n"),
    )
    expect([problems, warnings]).toEqual([[], []])
    expect(spec.fields).toMatchObject([
      { type: "list", items: { _tag: "Tuple", schema: { "0": "string", "1": "bool" } } },
    ])
  })

  it("reads an `x-schema` element typed `number` as a number, in a map and a tuple", () => {
    const { spec, problems } = read(
      [
        "variables:",
        "  - name: Accounts",
        "    type: map",
        "    x-schema: { email: string, count: number, ratio: Number }",
        "  - name: Pair",
        "    type: list",
        "    x-schema: { '0': string, '1': number }",
      ].join("\n"),
    )
    expect(problems).toEqual([])
    expect(spec.fields).toMatchObject([
      { schema: { email: "string", count: "number", ratio: "number" } },
      { items: { _tag: "Tuple", schema: { "0": "string", "1": "number" } } },
    ])
  })

  it("finds a config that isn't a map, variables that aren't a list, and a variable with no name", () => {
    const problems = (yaml: string) => read(yaml).problems
    expect(problems("- a list")).toEqual([
      {
        path: [],
        message: "a boilerplate config must be a map of its settings, such as `variables`",
      },
    ])
    for (const yaml of ["variables: none", "variables: { a: 1 }"])
      expect(problems(yaml)).toEqual([
        {
          path: ["variables"],
          message: "`variables` must be a list of variables, each with a `name`",
        },
      ])
    expect(
      problems(
        "variables:\n  - type: string\n  - just text\n  - name: ''\n  - name: [a]\n  - name: ok",
      ),
    ).toEqual(
      [0, 1, 2, 3].map((index) => ({
        path: ["variables", index],
        message: "each variable in `variables` needs a `name`, its text",
      })),
    )
  })

  it("gives a list with `x-options` the text of a number in its default, and any other list the number", () => {
    const { spec } = read(
      [
        "variables:",
        '  - { name: Fixed, type: list, x-options: ["10", "20"], default: [10] }',
        "  - { name: Free, type: list, default: [10] }",
      ].join("\n"),
    )
    expect(spec.fields.map((field) => field.default)).toEqual([["10"], [10]])
  })

  it.each<[type: string, written: string, read: FieldValue]>([
    ["string", "123", "123"],
    ["string", '"123"', "123"],
    ["string", "1e21", 1e21],
    ["string", "true", true],
    ["int", "443", 443],
    ["int", '"443"', 443],
    ["int", '"web"', "web"],
    ["int", '"{{ .Port }}"', "{{ .Port }}"],
    ["float", '"1.5"', 1.5],
    ["bool", "false", false],
    ["bool", '"false"', false],
    ["bool", '"no"', "no"],
  ])("reads the %s element %s of a map's and a tuple's default", (type, written, value) => {
    const { spec, problems } = read(
      [
        "variables:",
        `  - { name: Entries, type: map, x-schema: { it: ${type} }, default: { a: { it: ${written} } } }`,
        `  - { name: Row, type: list, x-schema: { "0": ${type} }, default: [${written}] }`,
      ].join("\n"),
    )
    expect(problems).toEqual([])
    expect(spec.fields.map((field) => field.default)).toEqual([{ a: { it: value } }, [value]])
  })

  it("takes options from a block's output, which the engine reads once the block runs", () => {
    const { spec, problems } = read(
      [
        "variables:",
        "  - name: Region",
        "    type: enum",
        '    options: "{{ fromJson .outputs.list_regions.regions }}"',
        "  - name: Zones",
        "    type: list",
        '    x-options: "{{ .outputs.zones.names }}"',
      ].join("\n"),
    )
    expect(problems).toEqual([])
    const regions = { _tag: "FromOutput", block: "list_regions", output: "regions" } as const
    const zones = { _tag: "FromOutput", block: "zones", output: "names" } as const
    expect(spec.fields).toEqual([
      { ...common("Region"), type: "enum", options: regions },
      { ...common("Zones"), type: "list", items: { _tag: "Choices", options: zones } },
    ])
  })

  it("orders the fields by `order`, lowest first, each order keeping the config's order", () => {
    const { spec } = read(
      [
        "variables:",
        "  - { name: c, order: 2 }",
        "  - { name: a }",
        "  - { name: d, order: -1 }",
        "  - { name: b, order: 0 }",
        "  - { name: e, order: 2 }",
      ].join("\n"),
    )
    expect(spec.fields.map((field) => field.name)).toEqual(["d", "a", "b", "c", "e"])
  })

  it("gives the sections in the order of their first field, each folded as `x-sections` says", () => {
    const { spec, problems } = read(
      [
        "x-sections:",
        "  - { name: Advanced, collapsed: true }",
        "  - { name: Where }",
        "  - { name: Where, collapsed: true }",
        "variables:",
        "  - { name: region, x-section: Where }",
        "  - { name: memory, x-section: Advanced }",
        "  - { name: name }",
        "  - { name: first, x-section: Advanced, order: -1 }",
      ].join("\n"),
    )
    expect(problems).toEqual([])
    expect(spec.sections).toEqual([
      { name: "Advanced", collapsed: true },
      { name: "Where", collapsed: true },
    ])
  })

  it.each([
    ["float", ".inf"],
    ["float", "-.Inf"],
    ["int", ".nan"],
    ["string", ".inf"],
    ["float", "1e400"],
    ["int", "9".repeat(400)],
    ["list", "[1, .inf]"],
    ["map", "{ a: { b: .nan } }"],
  ])("finds the default of a %s that is no finite number: %s", (type, written) => {
    expect(
      read(`variables:\n  - { name: n, type: ${type}, default: ${written} }`).problems,
    ).toEqual([
      {
        path: ["variables", 0, "default"],
        message: `the default of the field "n" must be text, a finite number, true or false, or a list or map of them, nested at most ${MAX_VALUE_DEPTH} levels deep`,
      },
    ])
  })

  it("finds an option that is no finite number, which Boilerplate refuses too", () => {
    expect(
      read("variables:\n  - { name: n, type: enum, options: [a, .inf, .nan] }").problems,
    ).toEqual(
      [1, 2].map((at) => ({
        path: ["variables", 0, "options", at],
        message:
          'each of the `options` of the field "n" must be text, or a map with a `value` and a `label`',
      })),
    )
  })

  it("finds each malformed setting, at its path, naming the field", () => {
    const { problems } = read(MALFORMED)
    expect(problems).toEqual([
      {
        path: ["variables", 0, "order"],
        message: 'the `order` of the field "region" must be a whole number, such as 2',
      },
      {
        path: ["variables", 0, "sensitive"],
        message: '`sensitive` on the field "region" must be true or false',
      },
      {
        path: ["variables", 0, "x-locked"],
        message: '`x-locked` on the field "region" must be true or false',
      },
      {
        path: ["variables", 0, "x-hidden"],
        message: '`x-hidden` on the field "region" must be true or false',
      },
      {
        path: ["variables", 0, "x-show-when"],
        message: 'on the field "region", x-show-when must map variable names to values',
      },
      {
        path: ["variables", 1, "name"],
        message: 'two fields are named "region": each field needs a name of its own',
      },
      {
        path: ["variables", 1, "description"],
        message: 'the `description` of the field "region" must be text',
      },
      {
        path: ["variables", 1, "x-schema"],
        message:
          'the `x-schema` of the field "region" must map each key to its type, such as { email: string }',
      },
      {
        path: ["variables", 1, "x-schema-instance-label"],
        message: 'the `x-schema-instance-label` of the field "region" must be text',
      },
      {
        path: ["variables", 1, "x-section"],
        message: 'the `x-section` of the field "region" must be text',
      },
      {
        path: ["variables", 2, "options", 1],
        message:
          'each of the `options` of the field "size" must be text, or a map with a `value` and a `label`',
      },
      {
        path: ["variables", 2, "options", 2],
        message:
          'each of the `options` of the field "size" must be text, or a map with a `value` and a `label`',
      },
      {
        path: ["variables", 2, "validations"],
        message: 'the `validations` of the field "size" must be a list',
      },
      {
        path: ["variables", 3, "default"],
        message: `the default of the field "tags" must be text, a finite number, true or false, or a list or map of them, nested at most ${MAX_VALUE_DEPTH} levels deep`,
      },
      {
        path: ["variables", 3, "x-options"],
        message:
          'the `x-options` of the field "tags" must be a list, or a block\'s output that holds one, such as "{{ fromJson .outputs.<block_id>.<output_name> }}"',
      },
      {
        path: ["variables", 3, "validations", 1],
        message:
          'each validation of the field "tags" must be a name, such as required, or a map with a `type`',
      },
      {
        path: ["x-sections", 1, "name"],
        message: '`x-sections` names the section "Nowhere", which no field is in',
      },
      {
        path: ["x-sections", 2, "collapsed"],
        message: '`collapsed` on the section "Where" must be true or false',
      },
      {
        path: ["x-sections", 3],
        message: "each section in `x-sections` needs a `name`, its text",
      },
      {
        path: ["x-sections", 4],
        message: "each section in `x-sections` needs a `name`, its text",
      },
    ])
    expect(read("x-sections: Where\nvariables: [{ name: a }]").problems).toEqual([
      {
        path: ["x-sections"],
        message: "`x-sections` must be a list of sections, each with a `name`",
      },
    ])
  })

  it("finds a field's name of more than 100 characters, an emoji counted as one, and marks what it quotes", () => {
    const problems = (name: string) => longFieldNames({ variables: [{ name: "Region" }, { name }] })
    const [face, joiner] = [String.fromCodePoint(0x1f600), String.fromCodePoint(0x200d)]
    for (const name of ["n".repeat(100), face.repeat(100)]) expect(problems(name)).toEqual([])
    expect(problems(face.repeat(101))).toEqual([
      {
        path: ["variables", 1, "name"],
        message: `the name of the field "${face.repeat(30)}…" is 101 characters long, and can have at most 100`,
      },
    ])
    expect(problems(joiner + "n".repeat(100))).toEqual([
      {
        path: ["variables", 1, "name"],
        message: `the name of the field "<U+200D>${"n".repeat(52)}…" is 101 characters long, and can have at most 100`,
      },
    ])
  })

  it("places a long name of a file at the line its value is written, and gives none for a file it can't read", () => {
    const name = "n".repeat(101)
    const why = `the name of the field "${"n".repeat(60)}…" is 101 characters long, and can have at most 100`
    const said = (line: number, column: number) => ({
      line,
      column,
      message: `The YAML in vars.yml isn't valid: ${why}.`,
    })
    const inFile = (...lines: ReadonlyArray<string>) =>
      longFieldNamesInFile("vars.yml", lines.join("\n"))
    expect(inFile("variables:", `  - name: ${name}`)).toEqual([said(2, 5)])
    expect(inFile(`x-long: &long ${name}`, "variables:", "  - name: *long")).toEqual([said(3, 5)])
    expect(inFile(`variables: [{ name: ${name} }`)).toEqual([])
    const merged = [`x-base: &base { name: ${name} }`, "variables:", "  - <<: *base"]
    expect(inFile(...merged)).toEqual([said(1, 17)])
  })

  it("gives the problems of a field with every setting wrong in the order its settings are read", () => {
    const keys = read(EVERY_SETTING_WRONG).problems.map((problem) => problem.path.at(-1))
    expect(keys).toEqual([
      "order",
      "description",
      "options",
      "x-options",
      "validations",
      "sensitive",
      "x-schema",
      "x-schema-instance-label",
      "x-section",
      "x-locked",
      "x-hidden",
      "x-show-when",
    ])
  })

  it("words each problem it finds, and each rule text's and show-when's, as a clause: no capital first, no closing period", () => {
    const messages = [
      EVERY_SETTING_WRONG,
      MALFORMED,
      WOULD_DO_NOTHING,
      "- a list",
      "variables: none",
    ]
      .flatMap((yaml) => read(yaml).problems)
      .map(({ message }) => message)
    const ruleTexts = [
      "length(1)",
      "length(a, 2)",
      "length(1, b)",
      "length(3, 1)",
      `length(1, ${"9".repeat(30)})`,
      "regex(abc)",
      'regex("a"b")',
      "regex(",
    ]
    for (const text of ruleTexts) {
      const parsed = parseRuleText(text)
      if (parsed?._tag === "Failure") messages.push(parsed.failure.problem)
      else throw new Error(`${text} is no problem`)
    }
    const text = (name: string, showWhen?: Record<string, string[]>): Field => ({
      name,
      type: "string",
      description: "",
      required: false,
      validations: [],
      sensitive: false,
      locked: false,
      hidden: false,
      ...(showWhen && { showWhen }),
    })
    const mode: Field = {
      ...text("Mode"),
      type: "enum",
      options: { _tag: "Listed", values: ["a", "b"] },
    }
    for (const problem of showWhenProblems([
      mode,
      text("Gone", { Missing: ["x"] }),
      text("Wrong", { Mode: ["c"] }),
      text("One", { Two: ["x"] }),
      text("Two", { One: ["x"] }),
    ]))
      messages.push(problem.message)
    expect(messages.filter((message) => !isClause(message))).toEqual([])
    expect(messages.length).toBeGreaterThan(ruleTexts.length)
  })

  it("finds each setting that would do nothing: a validation it can't check, options where the type takes none, an enum with no options", () => {
    const { problems } = read(WOULD_DO_NOTHING)
    const bounds =
      "needs two finite numbers, its least and greatest length, such as { type: length, min: 1, max: 20 }"
    expect(problems).toEqual([
      {
        path: ["variables", 0, "validations", 0],
        message: expect.stringMatching(
          /^the regex validation of the field "name" has the pattern `\[`, which can't be checked: ./,
        ),
      },
      {
        path: ["variables", 0, "validations", 1],
        message:
          'the regex validation of the field "name" needs a pattern, such as { type: regex, regex: ^[a-z]+$ }',
      },
      {
        path: ["variables", 0, "validations", 2],
        message: `the length validation of the field "name" ${bounds}`,
      },
      {
        path: ["variables", 0, "validations", 3],
        message: `the length validation of the field "name" ${bounds}`,
      },
      {
        path: ["variables", 0, "validations", 4],
        message:
          'each validation of the field "name" must be a name, such as required, or a map with a `type`',
      },
      {
        path: ["variables", 1, "options"],
        message:
          '`options` is only for an enum field, and "tags" has the type list: a list\'s choices are its `x-options`',
      },
      {
        path: ["variables", 2, "options"],
        message: '`options` is only for an enum field, and "count" has the type int',
      },
      {
        path: ["variables", 2, "x-options"],
        message: '`x-options` is only for a list field, and "count" has the type int',
      },
      {
        path: ["variables", 3, "options"],
        message:
          'the enum field "mode" needs `options`: a list of at least one, or a block\'s output that holds one',
      },
      {
        path: ["variables", 4, "options"],
        message:
          'the enum field "size" needs `options`: a list of at least one, or a block\'s output that holds one',
      },
      {
        path: ["variables", 5, "x-hidden"],
        message: '`x-hidden` on the field "hidden" must be true or false',
      },
    ])
  })

  it("reports a setting that does nothing as an error, worded as one, when such settings are problems", () => {
    const yaml = "variables:\n  - name: Name\n    x-schema: { first: string }\n"
    const removeIt =
      '`x-schema` is only for a list or map field, and "Name" has the type string: remove it'
    expect(readBoilerplateForm(data(yaml), "problems")).toMatchObject({
      problems: [{ path: ["variables", 0, "x-schema"], message: removeIt }],
      warnings: [],
    })
    expect(readBoilerplateFile("t/boilerplate.yml", yaml, "problems")).toEqual(
      Result.fail([
        {
          line: 3,
          column: 5,
          message: `The YAML in t/boilerplate.yml isn't valid: ${removeIt}.`,
        },
      ]),
    )
    expect(Result.getOrThrow(readBoilerplateFile("t/boilerplate.yml", yaml)).warnings).toEqual([
      {
        line: 3,
        column: 5,
        message: `The YAML in t/boilerplate.yml has a setting that does nothing: ${removeIt}.`,
      },
    ])
  })

  it("warns of an `x-schema` or `x-schema-instance-label` that does nothing where it is written, at its line, naming the type as written and saying which key to remove, and reads the form without it", () => {
    const yaml = [
      "variables:",
      "  - name: Tags",
      "    type: list",
      "    x-options: [web, db]",
      "    x-schema: { '0': string }",
      "    x-schema-instance-label: Tag",
      "  - name: Name",
      "    x-schema: { first: string }",
      "  - name: Mode",
      "    type: enum",
      "    options: [a, b]",
      "    x-schema-instance-label: Choice",
      "  - name: Kind",
      "    type: bool",
      "    x-schema: { a: string }",
      "  - name: Note",
      "    type: string",
      "    x-schema: {}",
      "  - name: Items",
      "    type: list",
      "    x-schema: {}",
      "    x-schema-instance-label: ''",
      "  - name: Pair",
      "    type: list",
      "    x-schema: { '0': string, '1': int }",
      "  - name: Accounts",
      "    type: map",
      "    x-schema: { email: string }",
      "    x-schema-instance-label: Account",
    ].join("\n")
    const ignored = "The YAML in t/boilerplate.yml has a setting that does nothing:"
    const file = Result.getOrThrow(readBoilerplateFile("t/boilerplate.yml", yaml))
    expect(file.warnings).toEqual([
      {
        line: 5,
        column: 5,
        message: `${ignored} \`x-schema\` does nothing on the list "Tags", which chooses its items from its \`x-options\`: remove \`x-schema\`, or remove \`x-options\` to make the list a tuple.`,
      },
      {
        line: 6,
        column: 5,
        message: `${ignored} \`x-schema-instance-label\` is only for a map field, and "Tags" has the type list: remove it.`,
      },
      {
        line: 8,
        column: 5,
        message: `${ignored} \`x-schema\` is only for a list or map field, and "Name" has the type string: remove it.`,
      },
      {
        line: 12,
        column: 5,
        message: `${ignored} \`x-schema-instance-label\` is only for a map field, and "Mode" has the type enum: remove it.`,
      },
      {
        line: 15,
        column: 5,
        message: `${ignored} \`x-schema\` is only for a list or map field, and "Kind" has the type bool: remove it.`,
      },
      {
        line: 18,
        column: 5,
        message: `${ignored} \`x-schema\` is only for a list or map field, and "Note" has the type string: remove it.`,
      },
      {
        line: 21,
        column: 5,
        message: `${ignored} \`x-schema\` on the list "Items" names no element, so the list takes any items: remove it, or give each element's type, such as { '0': string, '1': int }.`,
      },
      {
        line: 22,
        column: 5,
        message: `${ignored} \`x-schema-instance-label\` is only for a map field, and "Items" has the type list: remove it.`,
      },
    ])
    const [tags, name, mode, kind, note, items, pair, accounts] = file.spec.fields
    expect(tags).toMatchObject({ type: "list", items: { _tag: "Choices" } })
    expect([name, mode, kind, note, items].map((field) => field?.type)).toEqual([
      "string",
      "enum",
      "bool",
      "string",
      "list",
    ])
    for (const field of [name, mode, kind, note, items]) {
      expect(field).not.toHaveProperty("schema")
      expect(field).not.toHaveProperty("items")
      expect(field).not.toHaveProperty("schemaInstanceLabel")
    }
    expect(pair).toMatchObject({ items: { _tag: "Tuple", schema: { "0": "string", "1": "int" } } })
    expect(accounts).toMatchObject({
      schema: { email: "string" },
      schemaInstanceLabel: "Account",
    })
  })

  describe("an `x-schema` element whose type isn't known", () => {
    const message = (element: string, field: string, type: string, likely?: string) =>
      `the element "${element}" in the \`x-schema\` of the field "${field}" has ${type}, which Runbooks doesn't know, so its values aren't checked${likely === undefined ? "" : `: write \`${likely}\``}. The types are \`string\`, \`int\`, \`float\`, \`bool\`, \`list\`, \`map\`, \`enum\`, \`number\``

    it.each([
      ["boolean", "the type `boolean`", "bool"],
      ["Integer", "the type `Integer`", "int"],
      ["double", "the type `double`", "float"],
      ["text", "the type `text`", "string"],
      ["array", "the type `array`", "list"],
      ["object", "the type `object`", "map"],
      ["strng", "the type `strng`", "string"],
      ["nope", "the type `nope`", undefined],
      ["unknown", "the type `unknown`", undefined],
      ["7", "the type `7`", undefined],
      ['""', 'the type `""`', undefined],
      ["{ of: string }", "a map for its type", undefined],
      ["[string]", "a list for its type", undefined],
      ["x".repeat(61), `the type \`${"x".repeat(60)}…\``, undefined],
      ['"a\\u200cb"', "the type `a<U+200C>b`", undefined],
    ])("warns of the type %s at the element, with the likely one", (type, written, likely) => {
      const { spec, problems, warnings } = read(
        `variables:\n  - name: M\n    type: map\n    x-schema: { email: string, a: ${type} }`,
      )
      expect(problems).toEqual([])
      expect(spec.fields).toMatchObject([{ schema: { email: "string", a: "unknown" } }])
      expect(warnings).toEqual([
        {
          path: ["variables", 0, "x-schema", "a"],
          message: message("a", "M", written, likely),
          code: "unknownElementType",
        },
      ])
    })

    it("quotes the element's name and its field's marked and cut", () => {
      const name = `n\u200c${"n".repeat(90)}`
      const { warnings } = readBoilerplateForm({
        variables: [{ name, type: "map", "x-schema": { [name]: "nope" } }],
      })
      const shown = `n<U+200C>${"n".repeat(51)}…`
      expect(warnings.map((warning) => warning.message)).toEqual([
        message(shown, shown, "the type `nope`"),
      ])
    })

    it("takes a type in any case, and one left out as text, with no warning", () => {
      const { spec, warnings } = read(
        "variables:\n  - name: M\n    type: map\n    x-schema: { id: Int, email: , on: BOOL }",
      )
      expect(warnings).toEqual([])
      expect(spec.fields).toMatchObject([{ schema: { id: "int", email: "string", on: "bool" } }])
    })

    it("keeps such an element of the default as it is written, and is warned of at its line in the file", () => {
      const yaml = [
        "variables:",
        "  - name: Databases",
        "    type: map",
        "    x-schema:",
        "      on: boolean",
        "      port: integer",
        "      size: int",
        "    default: { main: { on: false, port: 443, size: 5 } }",
        "  - name: Pair",
        "    type: list",
        "    x-schema: { '0': boolean, '1': integer }",
        "    default: [false, 443]",
      ].join("\n")
      const { spec, warnings } = Result.getOrThrow(readBoilerplateFile("t/boilerplate.yml", yaml))
      expect(spec.fields).toMatchObject([
        {
          schema: { on: "unknown", port: "unknown", size: "int" },
          default: { main: { on: false, port: 443, size: 5 } },
        },
        {
          items: { _tag: "Tuple", schema: { "0": "unknown", "1": "unknown" } },
          default: [false, 443],
        },
      ])
      const warning = (line: number, column: number, said: string) => ({
        line,
        column,
        message: `The YAML in t/boilerplate.yml has a type to check: ${said}.`,
        code: "unknownElementType" as const,
      })
      expect(warnings).toEqual([
        warning(5, 7, message("on", "Databases", "the type `boolean`", "bool")),
        warning(6, 7, message("port", "Databases", "the type `integer`", "int")),
        warning(11, 17, message("0", "Pair", "the type `boolean`", "bool")),
        warning(11, 31, message("1", "Pair", "the type `integer`", "int")),
      ])
    })

    it("is warned of only where the `x-schema` does something", () => {
      const { warnings } = read(
        [
          "variables:",
          "  - { name: Tags, type: list, x-options: [web, db], x-schema: { '0': boolean } }",
          "  - { name: Name, x-schema: { first: boolean } }",
        ].join("\n"),
      )
      expect(warnings.map((warning) => [warning.path, warning.code])).toEqual([
        [["variables", 0, "x-schema"], undefined],
        [["variables", 1, "x-schema"], undefined],
      ])
    })
  })

  describe.each([
    [
      "a boilerplate.yml",
      (yaml: string) => Result.getOrThrow(readBoilerplateFile("boilerplate.yml", yaml)),
    ],
    [
      "the YAML inside a block",
      (yaml: string) => {
        const { doc, lines } = parseYaml(yaml)
        Result.getOrThrow(keepWholeNumbers(doc))
        const { spec, warnings } = readBoilerplateForm(
          Result.getOrThrow(yamlData(doc)),
          undefined,
          writtenIn(doc),
        )
        const placed = warnings.map((warning) => {
          const { line, col } = lines.linePos(nodeAt(doc.contents, warning.path)?.range?.[0] ?? 0)
          return { line, column: col, message: warning.message, code: warning.code }
        })
        return { spec, warnings: placed }
      },
    ],
  ])("an unquoted number in the default of a map or a tuple, in %s", (_, readIn) => {
    const note = (line: number, column: number, of: string, written: string, number: string) => ({
      line,
      column,
      code: "numberDefault" as const,
      message: expect.stringContaining(
        `the default of ${of} is written \`${written}\`, which YAML reads as the number ${number}. Write "${written}" to keep it as written`,
      ),
    })

    it("is warned of at its line where a text element doesn't keep it as written", () => {
      const { spec, warnings } = readIn(
        [
          "variables:",
          "  - name: Databases",
          "    type: map",
          "    x-schema: { id: string, size: enum, count: int, ratio: float }",
          "    default:",
          "      prod:",
          "        id: 012345678901",
          "        size: 1.10",
          "        count: 0x1F",
          "        ratio: 1.10",
          "      dev: { id: \"012345678901\", size: '1.10' }",
          "      test: { id: 123456789012, size: 5 }",
          "  - name: Endpoint",
          "    type: list",
          '    x-schema: { "0": int, "1": string, "2": string }',
          '    default: [0x1F, 0x1F, "0x1F"]',
        ].join("\n"),
      )
      expect(warnings).toEqual([
        note(7, 9, '"id" in "prod" of the field "Databases"', "012345678901", "12345678901"),
        note(8, 9, '"size" in "prod" of the field "Databases"', "1.10", "1.1"),
        note(16, 21, 'element 2 of the field "Endpoint"', "0x1F", "31"),
      ])
      expect(spec.fields.map((field) => field.default)).toEqual([
        {
          prod: { id: "12345678901", size: "1.1", count: 31, ratio: 1.1 },
          dev: { id: "012345678901", size: "1.10" },
          test: { id: "123456789012", size: "5" },
        },
        [31, "31", "0x1F"],
      ])
    })

    it("is warned of in an entry whose name is a number", () => {
      const { warnings } = readIn(
        [
          "variables:",
          "  - name: Accounts",
          "    type: map",
          "    x-schema: { 7: string }",
          "    default:",
          "      123: { 7: 0129 }",
        ].join("\n"),
      )
      expect(warnings).toEqual([note(6, 14, '"7" in "123" of the field "Accounts"', "0129", "129")])
    })

    it("is warned of once in a tuple whose `x-options` is empty, and not where it is a number", () => {
      const { warnings } = readIn(
        [
          "variables:",
          "  - name: Pair",
          "    type: list",
          "    x-options: []",
          '    x-schema: { "0": string, "1": int }',
          "    default: [1.10, 0x1234567890abcdef]",
        ].join("\n"),
      )
      expect(warnings).toEqual([note(6, 15, 'element 1 of the field "Pair"', "1.10", "1.1")])
    })

    it("is not warned of in a sensitive field", () => {
      const { warnings } = readIn(
        [
          "variables:",
          "  - name: Secrets",
          "    type: map",
          "    sensitive: true",
          "    x-schema: { pin: string }",
          "    default: { prod: { pin: 0129 } }",
        ].join("\n"),
      )
      expect(warnings).toEqual([])
    })

    it("keeps its digits where it is too large for a number, but in an element that holds numbers", () => {
      const large = "9007199254740993"
      const { spec, warnings } = readIn(
        [
          "variables:",
          "  - name: Databases",
          "    type: map",
          "    x-schema: &types { text: string, count: int, ratio: float, size: number }",
          `    default: { prod: { text: ${large}, count: ${large}, ratio: ${large}, size: ${large} } }`,
          "  - name: Caches",
          "    type: map",
          "    x-schema: *types",
          `    default: { prod: { text: ${large}, ratio: ${large} } }`,
          "  - name: Row",
          "    type: list",
          '    x-schema: { "0": string, "1": int, "2": float }',
          `    default: [${large}, -${large}, ${large}]`,
          "  - name: Plain",
          "    type: map",
          `    default: { count: ${large} }`,
          "  - name: Empty",
          "    type: map",
          "    x-schema: {}",
          `    default: { count: ${large} }`,
        ].join("\n"),
      )
      expect(warnings).toEqual([])
      const rounded = 9007199254740992
      expect(spec.fields.map((field) => field.default)).toEqual([
        { prod: { text: large, count: large, ratio: rounded, size: rounded } },
        { prod: { text: large, ratio: rounded } },
        [large, `-${large}`, rounded],
        { count: rounded },
        { count: rounded },
      ])
    })
  })

  describe("a length or regex rule as Boilerplate writes it", () => {
    const rulesOf = (...rules: ReadonlyArray<string>) => {
      const { spec, problems } = read(
        `variables:\n  - name: x\n    validations:\n${rules.map((rule) => `      - ${JSON.stringify(rule)}`).join("\n")}`,
      )
      return { rules: spec.fields[0]?.validations ?? [], problems }
    }

    it("reads length(min, max) and regex(...) in a string, as Boilerplate reads them", () => {
      const { rules, problems } = rulesOf(
        "length(1, 64)",
        "  length( 0 ,256 )  ",
        "length(-1,+2)",
        'regex("^[a-z0-9][a-z0-9-]{0,62}$")',
        'regex("^\\d+ \\"quoted\\" \\\\\\\\ end$")',
        'regex(`^"raw" \\d$`)',
        'regex("(a)(b)")',
      )
      expect(problems).toEqual([])
      expect(rules).toEqual([
        length(1, 64),
        length(0, 256),
        length(-1, 2),
        goRule("^[a-z0-9][a-z0-9-]{0,62}$"),
        goRule(String.raw`^\d+ "quoted" \\ end$`),
        goRule(String.raw`^"raw" \d$`),
        goRule("(a)(b)"),
      ])
    })

    it("reads either as the object form's `type`, with its message", () => {
      const { spec, problems } = read(
        [
          "variables:",
          "  - name: x",
          "    validations:",
          "      - type: length(3, 24)",
          "        message: Storage account names are 3 to 24 characters",
          '      - type: regex("^[a-z0-9]+$")',
          "        description: Lowercase letters and digits only",
        ].join("\n"),
      )
      expect(problems).toEqual([])
      expect(spec.fields[0]?.validations).toEqual([
        length(3, 24, "Storage account names are 3 to 24 characters"),
        goRule("^[a-z0-9]+$", "Lowercase letters and digits only"),
      ])
    })

    it("reads the object form's `regex` pattern in Go's syntax, as the string form's", () => {
      const { spec, problems } = read(
        "variables:\n  - name: x\n    validations:\n      - { type: regex, regex: '(?i)^[[:alpha:]]+$' }\n      - { type: regex, args: ['\\Aab\\z'] }",
      )
      expect(problems).toEqual([])
      expect(spec.fields[0]?.validations).toEqual([
        goRule("(?i)^[[:alpha:]]+$"),
        goRule(String.raw`\Aab\z`),
      ])
    })

    it("takes the name as Boilerplate does, in lowercase and with its parenthesis: others are never checked", () => {
      const { rules, problems } = rulesOf("Length(1, 5)", "REGEX(a)", "length (1, 5)", "regexp(a)")
      expect(problems).toEqual([])
      expect(rules).toEqual([
        { kind: "custom" },
        { kind: "custom" },
        { kind: "custom" },
        { kind: "custom" },
      ])
    })

    it.each([
      ["length(1)", "length", "expected length(min, max)"],
      ["length(1, 64", "length", "expected length(min, max)"],
      ["length(a, 64)", "length", `min "a" isn't an integer`],
      ["length(1, 2.5)", "length", `max "2.5" isn't an integer`],
      ["length(1, 99999999999999999999)", "length", `max "99999999999999999999" is too large`],
      ["length(5, 1)", "length", "min is more than max"],
      [
        "regex(^[a-z]+$)",
        "regex",
        'the pattern must be quoted, as in regex("pattern") or regex(`pattern`)',
      ],
      [
        'regex("a"b")',
        "regex",
        'the pattern has an unescaped "; write \\" for a literal quote, or quote the pattern with backticks',
      ],
    ])("refuses the malformed rule %s at its place, saying what is wrong", (rule, kind, why) => {
      const { rules, problems } = rulesOf("required", rule)
      expect(rules).toEqual([{ kind: "required" }])
      expect(problems).toEqual([
        {
          path: ["variables", 0, "validations", 1],
          message: `the ${kind} validation of the field "x" has the rule \`${rule}\`, which can't be read: ${why}`,
        },
      ])
    })

    it("shows a backtick in the rule or the pattern it quotes in backticks as its code point", () => {
      const rule = rulesOf("length(`1`, 64)").problems[0]?.message
      expect(rule).toStartWith(
        'the length validation of the field "x" has the rule `length(<U+0060>1<U+0060>, 64)`, which can\'t be read: ',
      )
      const pattern = rulesOf('regex("(?=`a`)")').problems[0]?.message
      expect(pattern).toStartWith(
        'the regex validation of the field "x" has the pattern `(?=<U+0060>a<U+0060>)`, which can\'t be checked: ',
      )
    })

    it("refuses a pattern Go can't compile, in either form, naming it and why", () => {
      expect(rulesOf('regex("(?=a)")').problems).toEqual([
        {
          path: ["variables", 0, "validations", 0],
          message: `the regex validation of the field "x" has the pattern \`(?=a)\`, which can't be checked: invalid or unsupported Perl syntax: \`(?=\``,
        },
      ])
      const { problems } = read(
        "variables:\n  - name: x\n    validations:\n      - { type: regex, regex: '(?<!a)b' }",
      )
      expect(problems).toEqual([
        {
          path: ["variables", 0, "validations", 0],
          message: `the regex validation of the field "x" has the pattern \`(?<!a)b\`, which can't be checked: invalid named capture: \`(?<!a)b\``,
        },
      ])
    })

    it(`refuses a pattern of more than ${MAX_PATTERN_CHARS} characters, quoting only the start of it`, () => {
      const long = "a".repeat(MAX_PATTERN_CHARS + 1)
      const { problems } = rulesOf(`regex("${long}")`)
      expect(problems).toHaveLength(1)
      expect(problems[0]?.message).toBe(
        `the regex validation of the field "x" has the pattern \`${"a".repeat(60)}…\`, which can't be checked: it is ${long.length} characters long, more than the ${MAX_PATTERN_CHARS} a pattern may have`,
      )
    })
  })

  it("finds a length validation whose least is above its greatest, which no value fits, or with an infinite bound", () => {
    const { problems } = read(
      [
        "variables:",
        "  - name: name",
        "    validations:",
        "      - { type: length, min: 10, max: 5 }",
        "      - { type: length, args: [5, 5] }",
        "      - { type: length, min: 0, max: .inf }",
      ].join("\n"),
    )
    expect(problems).toEqual([
      {
        path: ["variables", 0, "validations", 0],
        message:
          'the length validation of the field "name" puts its least length, 10, above its greatest, 5, so no value fits',
      },
      {
        path: ["variables", 0, "validations", 2],
        message:
          'the length validation of the field "name" needs two finite numbers, its least and greatest length, such as { type: length, min: 1, max: 20 }',
      },
    ])
  })

  it("finds each `x-show-when` that names no field, a value no option has, or a cycle, at the field", () => {
    const { problems } = read(
      [
        "variables:",
        "  - { name: Layout, type: enum, options: [single, caf] }",
        "  - { name: Identity, x-show-when: { Layuot: caf } }",
        "  - { name: Network, x-show-when: { Layout: [caf, CAF] } }",
        "  - { name: A, x-show-when: { B: x } }",
        "  - { name: B, x-show-when: { A: x } }",
      ].join("\n"),
    )
    expect(problems).toEqual([
      {
        path: ["variables", 1, "x-show-when", "Layuot"],
        message: 'the `x-show-when` of the field "Identity" names "Layuot", which is no field here',
      },
      {
        path: ["variables", 2, "x-show-when", "Layout"],
        message:
          'the `x-show-when` of the field "Network" gives "Layout" the value "CAF", which is not one of its options (single, caf)',
      },
      {
        path: ["variables", 3, "x-show-when"],
        message:
          "the `x-show-when` conditions of these fields depend on each other in a cycle: A → B → A",
      },
    ])
  })
})

describe("a field's `x-suggest`", () => {
  const variable = (name: string, more: Readonly<Record<string, unknown>>) => ({ name, ...more })
  const form = (...variables: ReadonlyArray<Readonly<Record<string, unknown>>>) =>
    readBoilerplateForm({ variables })
  const problemsOf = (...variables: ReadonlyArray<Readonly<Record<string, unknown>>>) =>
    form(...variables).problems
  const at = (index: number, ...keys: ReadonlyArray<string>) => [
    "variables",
    index,
    "x-suggest",
    ...keys,
  ]
  const suggestOfField = (spec: { readonly fields: ReadonlyArray<Field> }, name: string) => {
    const field = spec.fields.find((each) => each.name === name)
    return field !== undefined && (field.type === "string" || field.type === "list")
      ? field.suggest
      : "not a string or list"
  }

  it("reads `from` as the provider and the list, `value` as id unless it says name, and `parent` and `prefill: current` as written, on a string or a list", () => {
    const { spec, problems, warnings } = form(
      variable("Region", { "x-suggest": { from: "aws/region", prefill: "current" } }),
      variable("Role", {
        "x-suggest": { from: "aws/role", parent: "{{ .Account }}", value: "name" },
      }),
      variable("Zones", { type: "list", "x-suggest": { from: "google/zone" } }),
      variable("Who", { "x-suggest": { from: "azure/principal" } }),
      variable("Plain", {}),
    )
    expect({ problems, warnings }).toEqual({ problems: [], warnings: [] })
    expect(
      ["Region", "Role", "Zones", "Who", "Plain"].map((name) => suggestOfField(spec, name)),
    ).toEqual([
      { provider: "aws", list: "region", value: "id", prefill: "current" },
      { provider: "aws", list: "role", parent: "{{ .Account }}", value: "name" },
      { provider: "google", list: "zone", value: "id" },
      { provider: "azure", list: "principal", value: "id" },
      undefined,
    ])
  })

  it("refuses an `x-suggest` that isn't a map, a key it doesn't take with the nearest one, and a `from` missing or not written <provider>/<list>, each at its path", () => {
    expect(
      problemsOf(
        variable("A", { "x-suggest": "aws/region" }),
        variable("B", { "x-suggest": { from: "aws/region", prefil: "current", other: 1 } }),
        variable("C", { "x-suggest": { value: "id" } }),
        variable("D", { "x-suggest": { from: "aws" } }),
        variable("E", { "x-suggest": { from: "/region" } }),
        variable("F", { "x-suggest": { from: "aws/" } }),
        variable("G", { "x-suggest": { from: "aws/region/extra" } }),
        variable("H", { "x-suggest": { from: 3 } }),
      ),
    ).toEqual([
      {
        path: at(0),
        message:
          'the `x-suggest` of the field "A" must be a map with a `from`, such as { from: aws/region }',
      },
      {
        path: at(1, "prefil"),
        message:
          'the `x-suggest` of the field "B" has no `prefil` setting (did you mean "prefill"?): it takes from, parent, value, prefill',
      },
      {
        path: at(1, "other"),
        message:
          'the `x-suggest` of the field "B" has no `other` setting: it takes from, parent, value, prefill',
      },
      {
        path: at(2),
        message:
          'the `x-suggest` of the field "C" needs a `from`, written <provider>/<list>, such as aws/region',
      },
      ...(
        [
          ["D", "aws"],
          ["E", "/region"],
          ["F", "aws/"],
          ["G", "aws/region/extra"],
        ] as const
      ).map(([name, from], index) => ({
        path: at(3 + index, "from"),
        message: `the \`from\` of the \`x-suggest\` of the field "${name}" must be written <provider>/<list>, such as aws/region, not "${from}"`,
      })),
      {
        path: at(7, "from"),
        message:
          'the `from` of the `x-suggest` of the field "H" must be written <provider>/<list>, such as aws/region',
      },
    ])
  })

  it("refuses it on a field that isn't a string or a list, a list whose `x-options` or tuple `x-schema` fix its items, and a sensitive field, and gives none of them a suggestion", () => {
    const { spec, problems } = form(
      ...(["int", "float", "bool", "map", "enum"] as const).map((type) =>
        variable(type, {
          type,
          ...(type === "enum" ? { options: ["a"] } : {}),
          "x-suggest": { from: "aws/region" },
        }),
      ),
      variable("Picked", {
        type: "list",
        "x-options": ["a", "b"],
        "x-suggest": { from: "aws/region" },
      }),
      variable("Tuple", {
        type: "list",
        "x-options": [],
        "x-schema": { "0": "string" },
        "x-suggest": { from: "aws/region" },
      }),
      variable("Secret", { sensitive: true, "x-suggest": { from: "aws/region" } }),
    )
    expect(problems).toEqual([
      ...["int", "float", "bool", "map", "enum"].map((type, index) => ({
        path: at(index),
        message: `\`x-suggest\` is only for a string or list field, and "${type}" has the type ${type}`,
      })),
      {
        path: at(5),
        message:
          '`x-suggest` can\'t go on the list "Picked", which fixes its items with its `x-options`: remove `x-suggest`, or the `x-options`',
      },
      {
        path: at(6),
        message:
          '`x-suggest` can\'t go on the list "Tuple", which fixes its items with its `x-schema`: remove `x-suggest`, or the `x-schema`',
      },
      {
        path: at(7),
        message:
          '`x-suggest` can\'t go on the sensitive field "Secret", whose value is never offered back: remove `x-suggest`, or `sensitive`',
      },
    ])
    expect(
      ["int", "float", "bool", "map", "enum"].map((name) => suggestOfField(spec, name)),
    ).toEqual(Array.from({ length: 5 }, () => "not a string or list"))
  })

  it("refuses a sensitive field's `x-suggest` whatever it holds, and quotes none of it", () => {
    const hostile = {
      from: "from-hunter2",
      parent: "parent-hunter2",
      value: "value-hunter2",
      prefill: "prefill-hunter2",
      "key-hunter2": 1,
    }
    for (const [type, written] of [
      [undefined, hostile],
      ["int", hostile],
      ["string", "text-hunter2"],
    ] as const) {
      const { spec, problems, warnings } = form(
        variable("Secret", { type, sensitive: true, "x-suggest": written }),
      )
      expect({ problems, warnings }).toEqual({
        problems: [
          {
            path: at(0),
            message:
              '`x-suggest` can\'t go on the sensitive field "Secret", whose value is never offered back: remove `x-suggest`, or `sensitive`',
          },
        ],
        warnings: [],
      })
      expect(spec.fields[0]).not.toHaveProperty("suggest")
    }
  })

  it("quotes none of the `x-suggest` of a field whose `sensitive` is badly written", () => {
    for (const sensitive of ["true", "yes", "false", 1, 0, {}, []]) {
      const { spec, problems, warnings } = form(
        variable("Secret", {
          sensitive,
          "x-suggest": {
            from: "from-hunter2",
            parent: "parent-hunter2",
            value: "value-hunter2",
            prefill: "prefill-hunter2",
            "key-hunter2": 1,
          },
        }),
      )
      expect({ problems, warnings }).toEqual({
        problems: [
          {
            path: ["variables", 0, "sensitive"],
            message: '`sensitive` on the field "Secret" must be true or false',
          },
          {
            path: at(0),
            message:
              '`x-suggest` can\'t go on the sensitive field "Secret", whose value is never offered back: remove `x-suggest`, or `sensitive`',
          },
        ],
        warnings: [],
      })
      expect(spec.fields[0]).toMatchObject({ sensitive: false })
      expect(spec.fields[0]).not.toHaveProperty("suggest")
    }
  })

  it("reads the `x-suggest` of a field whose `sensitive` is false or absent", () => {
    for (const sensitive of [false, null, undefined])
      expect(
        problemsOf(variable("Plain", { sensitive, "x-suggest": { from: "bad" } })),
      ).toMatchObject([{ path: at(0, "from"), message: expect.stringContaining('not "bad"') }])
  })

  it("refuses a `value` but id or name, a `prefill` but current, a `parent` that isn't text, `prefill` beside a `default` or on a list, and `value` or `parent` on principal, each at its key", () => {
    expect(
      problemsOf(
        variable("A", { "x-suggest": { from: "aws/region", value: "label", prefill: "only" } }),
        variable("B", { "x-suggest": { from: "aws/role", parent: 3, value: true } }),
        variable("C", {
          default: "us-east-1",
          "x-suggest": { from: "aws/region", prefill: "current" },
        }),
        variable("D", { type: "list", "x-suggest": { from: "aws/region", prefill: "current" } }),
        variable("E", {
          "x-suggest": { from: "aws/principal", value: "name", parent: "{{ .A }}" },
        }),
      ),
    ).toEqual([
      {
        path: at(0, "value"),
        message:
          'the `value` of the `x-suggest` of the field "A" must be `id` or `name`, not `label`',
      },
      {
        path: at(0, "prefill"),
        message: 'the `prefill` of the `x-suggest` of the field "A" must be `current`, not `only`',
      },
      {
        path: at(1, "value"),
        message: 'the `value` of the `x-suggest` of the field "B" must be `id` or `name`',
      },
      {
        path: at(1, "parent"),
        message:
          'the `parent` of the `x-suggest` of the field "B" must be text, one value alone, such as "{{ .Region }}"',
      },
      {
        path: at(2, "prefill"),
        message:
          'the field "C" has a `default` and a `prefill`: `prefill` is the field\'s default, so write one of them',
      },
      {
        path: at(3, "prefill"),
        message: '`prefill` is only for a string field, and "D" is a list, which starts empty',
      },
      {
        path: at(4, "value"),
        message: '`value` does nothing on "aws/principal": it names who signed in, one value',
      },
      {
        path: at(4, "parent"),
        message: '`parent` does nothing on "aws/principal": it names who signed in, one value',
      },
    ])
  })

  it("takes as `parent` only one value alone, a field's or a block output's, and refuses text, a condition, a function, two values and a sensitive field, at the `parent`", () => {
    const parented = (parent: string) =>
      variable("Child", { "x-suggest": { from: "aws/role", parent } })
    const NOT_ONE = [
      "account-1",
      "{{ .Account }}-x",
      "x {{ .Account }}",
      "{{ .Account }}{{ .Other }}",
      "{{ if .Account }}a{{ end }}",
      "{{ upper .Account }}",
      "{{ .Account | upper }}",
      "",
    ]
    for (const parent of ["{{ .Account }}", "{{.Account}}", "{{ .outputs.mint.account }}"])
      expect(problemsOf(variable("Account", {}), parented(parent)), parent).toEqual([])
    for (const parent of NOT_ONE)
      expect(problemsOf(variable("Account", {}), parented(parent)), parent).toEqual([
        {
          path: at(1, "parent"),
          message: `the \`parent\` of the \`x-suggest\` of the field "Child" is \`${parent}\`, which is not one value alone: write one \`{{ .Field }}\` or \`{{ .outputs.<block>.<key> }}\`, with no condition, function or other text`,
        },
      ])
    expect(
      problemsOf(variable("Account", { sensitive: true }), parented("{{ .Account }}")),
    ).toEqual([
      {
        path: at(1, "parent"),
        message:
          'the `parent` of the `x-suggest` of the field "Child" reads the sensitive field "Account": a sensitive value can\'t pick what a list suggests',
      },
    ])
    for (const parent of ["{{ .Child }}", "{{ .inputs.Child }}"])
      expect(problemsOf(parented(parent))).toEqual([
        {
          path: at(0, "parent"),
          message:
            'the `parent` of the `x-suggest` of the field "Child" reads the field itself: write what holds the id of the item to list under',
        },
      ])
  })

  it("is read from YAML at the line of each setting, as any other setting is", () => {
    const { problems } = readBoilerplateForm(
      data(
        [
          "variables:",
          "  - name: Region",
          "    x-suggest:",
          "      from: aws",
          "      prefil: current",
        ].join("\n"),
      ),
    )
    expect(problems.map((problem) => problem.path)).toEqual([at(0, "prefil"), at(0, "from")])
  })
})

describe("prefilled values", () => {
  const { spec } = read(
    "variables:\n  - { name: Region, default: us-east-1 }\n  - { name: Count, type: int }",
  )

  it("are each field's default, which a field without one gets too", () => {
    expect(withPrefilled(spec, { Region: "eu-west-1", Count: 3 }).fields).toEqual([
      { ...plain("Region"), default: "eu-west-1" },
      { ...plain("Count", "int"), default: 3 },
    ])
    expect(withPrefilled(spec, undefined)).toBe(spec)
  })

  it("win over a field's `prefill: current`, and leave its suggestions", () => {
    const { spec: suggesting } = read(
      "variables:\n  - { name: Account, x-suggest: { from: aws/account, prefill: current } }\n  - { name: Other, x-suggest: { from: aws/account, prefill: current } }",
    )
    const suggest = { provider: "aws", list: "account", value: "id" as const }
    const { fields } = withPrefilled(suggesting, { Account: "111" })
    expect(fields.map((field) => [field.default, suggestOf(field)])).toEqual([
      ["111", suggest],
      [undefined, { ...suggest, prefill: "current" }],
    ])
  })

  it("name only fields the form has, a near name suggested", () => {
    expect(prefilledProblems(spec, { Regoin: "x", Count: 1, Other: 2 })).toEqual([
      {
        path: ["prefilledVariables", "Regoin"],
        message: '"Regoin" is no field of the form (did you mean "Region"?)',
      },
      { path: ["prefilledVariables", "Other"], message: '"Other" is no field of the form' },
    ])
    expect(prefilledProblems(spec, undefined)).toEqual([])
  })

  it("quote the field nearest with each control or invisible character named", () => {
    const { spec: odd } = read('variables:\n  - { name: "Re\\egion" }')
    expect(prefilledProblems(odd, { Region: "x" })).toEqual([
      {
        path: ["prefilledVariables", "Region"],
        message: '"Region" is no field of the form (did you mean "Re<U+001B>gion"?)',
      },
    ])
  })
})

describe("a boilerplate file", () => {
  it("is the file a path names, or else the folder's boilerplate.yml, then its boilerplate.yaml", () => {
    const files = new Map([
      ["vars.yml", "a"],
      ["both/boilerplate.yml", "yml"],
      ["both/boilerplate.yaml", "yaml"],
      ["yaml/boilerplate.yaml", "only yaml"],
      ["none/other.yml", "x"],
    ])
    expect(boilerplateFileIn(files, "vars.yml")).toEqual({ file: "vars.yml", text: "a" })
    expect(boilerplateFileIn(files, "both")).toEqual({ file: "both/boilerplate.yml", text: "yml" })
    expect(boilerplateFileIn(files, "yaml")).toEqual({
      file: "yaml/boilerplate.yaml",
      text: "only yaml",
    })
    expect(boilerplateFileIn(files, "none")).toBeUndefined()
  })

  it("is in its folder as path.posix.join puts it, as the files a block names are keyed", () => {
    const folders = [
      "vpc",
      "vpc/",
      "./vpc",
      ".",
      "./",
      "a/../vpc",
      "a//b/./c",
      "../up",
      "a/../..",
      "/abs",
      "/",
      "/../a",
      "/a/../..",
    ]
    for (const folder of folders)
      expect([folder, joinedPath(folder, "boilerplate.yml")]).toEqual([
        folder,
        path.posix.join(folder, "boilerplate.yml"),
      ])
    expect(joinedPath("a", "..")).toBe(path.posix.join("a", ".."))
  })

  it("gives its form, or each problem at its line and column, quoting none of the file", () => {
    expect(readBoilerplateFile("t/boilerplate.yml", "variables:\n  - name: a\n")).toEqual(
      Result.succeed({ spec: { fields: [plain("a")], sections: [] }, warnings: [] }),
    )
    const secret = "fake-secret-91ab"
    expect(
      readBoilerplateFile(
        "t/boilerplate.yml",
        `variables:\n  - name: a\n    default: ${secret}\n    default: again\n`,
      ),
    ).toEqual(
      Result.fail([
        {
          line: 4,
          column: 5,
          message: "The YAML in t/boilerplate.yml isn't valid: a key appears twice in one map.",
        },
      ]),
    )
    expect(
      readBoilerplateFile(
        "t/boilerplate.yml",
        `variables:\n  - name: a\n    default: ${secret}\n    order: x\n  - name: a\n`,
      ),
    ).toEqual(
      Result.fail([
        {
          line: 4,
          column: 5,
          message:
            'The YAML in t/boilerplate.yml isn\'t valid: the `order` of the field "a" must be a whole number, such as 2.',
        },
        {
          line: 5,
          column: 5,
          message:
            'The YAML in t/boilerplate.yml isn\'t valid: two fields are named "a": each field needs a name of its own.',
        },
      ]),
    )
    expect(readBoilerplateFile("t/boilerplate.yml", "loop: &l [*l]\n")).toEqual(
      Result.fail([
        {
          line: 1,
          column: 11,
          message:
            "The YAML in t/boilerplate.yml isn't valid: An alias names a node that holds it, so the data would hold itself.",
        },
      ]),
    )
  })
})

describe("a message that quotes what a config wrote", () => {
  const odd = (fill: string) => `a\u001b[2Jb\u202Ec${fill.repeat(250_000)}`
  const ODD = odd("x")
  const QUOTED = `a<U+001B>[2Jb<U+202E>c${"x".repeat(38)}…`
  const messages = (config: unknown) => {
    const { problems, warnings } = readBoilerplateForm(config)
    return [...problems, ...warnings].map(({ message }) => message)
  }
  const SITES: ReadonlyArray<readonly [string, () => ReadonlyArray<string>]> = [
    ["a variable's name", () => messages({ variables: [{ name: ODD, order: "first" }] })],
    [
      "a type as written",
      () => messages({ variables: [{ name: "a", type: ODD, "x-schema": { b: "string" } }] }),
    ],
    ["a name given twice", () => messages({ variables: [{ name: ODD }, { name: ODD }] })],
    [
      "the field an `x-suggest` is on",
      () => messages({ variables: [{ name: ODD, "x-suggest": 1 }] }),
    ],
    [
      "an `x-suggest` key it doesn't take",
      () => messages({ variables: [{ name: "a", "x-suggest": { from: "aws/region", [ODD]: 1 } }] }),
    ],
    [
      "an `x-suggest` `from` not written <provider>/<list>",
      () => messages({ variables: [{ name: "a", "x-suggest": { from: ODD } }] }),
    ],
    [
      "an `x-suggest` `value` but id or name",
      () =>
        messages({ variables: [{ name: "a", "x-suggest": { from: "aws/region", value: ODD } }] }),
    ],
    [
      "an `x-suggest` `parent` that isn't one value",
      () =>
        messages({ variables: [{ name: "a", "x-suggest": { from: "aws/role", parent: ODD } }] }),
    ],
    [
      "the provider of a principal given a `value`",
      () =>
        messages({
          variables: [{ name: "a", "x-suggest": { from: `${ODD}/principal`, value: "id" } }],
        }),
    ],
    [
      "an `x-sections` name no field is in",
      () => messages({ variables: [{ name: "a" }], "x-sections": [{ name: ODD }] }),
    ],
    [
      "a section's `collapsed`",
      () =>
        messages({
          variables: [{ name: "a", "x-section": ODD }],
          "x-sections": [{ name: ODD, collapsed: "maybe" }],
        }),
    ],
    [
      "an `x-show-when` name no field has",
      () => messages({ variables: [{ name: "a", "x-show-when": { [ODD]: "b" } }] }),
    ],
    [
      "the field an `x-show-when` is on",
      () => messages({ variables: [{ name: ODD, "x-show-when": { b: "1" } }] }),
    ],
    [
      "the field an `x-show-when` value is for",
      () =>
        messages({
          variables: [
            { name: ODD, type: "enum", options: ["p"] },
            { name: "a", "x-show-when": { [ODD]: "z" } },
          ],
        }),
    ],
    [
      "an `x-show-when` name given no value",
      () => messages({ variables: [{ name: "a", "x-show-when": { [ODD]: {} } }] }),
    ],
    [
      "an `x-show-when` value no option is",
      () =>
        messages({
          variables: [
            { name: "e", type: "enum", options: ["p"] },
            { name: "a", "x-show-when": { e: ODD } },
          ],
        }),
    ],
    [
      "the options an `x-show-when` value is not one of",
      () =>
        messages({
          variables: [
            { name: "e", type: "enum", options: [ODD] },
            { name: "a", "x-show-when": { e: "z" } },
          ],
        }),
    ],
    [
      "the fields of an `x-show-when` cycle",
      () =>
        messages({
          variables: [
            { name: ODD, "x-show-when": { b: "1" } },
            { name: "b", "x-show-when": { [ODD]: "1" } },
          ],
        }),
    ],
    [
      "a `prefilledVariables` key, and the field nearest it",
      () =>
        prefilledProblems(
          { fields: [{ ...common(odd("X")), type: "string" }], sections: [] },
          { [ODD]: "v" },
        ).map(({ message }) => message),
    ],
  ]

  for (const [site, quoting] of SITES)
    it(`quotes ${site} cut at 60 characters, with each control or invisible character named`, () => {
      const said = quoting()
      expect(said.join("\n")).toContain(QUOTED)
      for (const message of said) {
        expect(message.length).toBeLessThan(1_000)
        for (const character of ["\u001b", "\u202E"]) expect(message).not.toContain(character)
      }
    })
})
