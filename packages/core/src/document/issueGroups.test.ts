import { describe, expect, it } from "bun:test"
import { ConfigError, ConfigWarning, type Location } from "./configError.ts"
import { eachOnce, groupIssues, issueSpots, issueWhere, tallyProblems } from "./issueGroups.ts"

const RUNBOOK = "/work/demo/runbook.mdx"
const OTHER = "/work/demo/templates/a.yml"

const at = (line: number, file = RUNBOOK, column = 1): Location => ({
  file,
  span: { start: { line, column }, end: { line, column: column + 4 } },
})

const error = (line: number, fields: Partial<ConstructorParameters<typeof ConfigError>[0]> = {}) =>
  new ConfigError({
    code: "badProp",
    message: "`args` needs a list.",
    location: at(line),
    ...fields,
  })

const warning = (
  line: number,
  fields: Partial<ConstructorParameters<typeof ConfigWarning>[0]> = {},
) =>
  new ConfigWarning({
    code: "unknownProp",
    message: "<Run> has no `colour` prop.",
    location: at(line),
    ...fields,
  })

const lines = (group: { readonly places: ReadonlyArray<Location> }) =>
  group.places.map(({ span }) => span.start.line)

describe("grouping issues", () => {
  it("makes one group of the errors that say the same thing, with each place in document order", () => {
    const groups = groupIssues([error(9), error(3), error(5)], RUNBOOK)
    expect(groups).toHaveLength(1)
    expect(groups[0]?.count).toBe(3)
    expect(lines(groups[0]!)).toEqual([3, 5, 9])
  })

  it.each([
    ["message", { message: "`args` needs text." }],
    ["code", { code: "unknownBlock" as const }],
    ["suggestion", { suggestion: "arg" }],
    ["expected", { expected: "text" }],
    ["received", { received: "number" }],
  ])("keeps errors that differ in their %s apart", (_, change) => {
    expect(groupIssues([error(1), error(2, change)], RUNBOOK)).toHaveLength(2)
  })

  it("groups across files and ignores the file when it keys a group", () => {
    const groups = groupIssues(
      [error(40, { location: at(7, OTHER) }), error(12), error(2, { location: at(18, OTHER) })],
      RUNBOOK,
    )
    expect(groups).toHaveLength(1)
    expect(groups[0]?.places.map(({ file, span }) => [file, span.start.line])).toEqual([
      [RUNBOOK, 12],
      [OTHER, 7],
      [OTHER, 18],
    ])
  })

  it("counts an issue listed twice at one place once", () => {
    const groups = groupIssues([error(4), error(4), warning(4), warning(4)], RUNBOOK)
    expect(groups.map(({ severity, count }) => [severity, count])).toEqual([
      ["error", 1],
      ["warning", 1],
    ])
  })

  it("counts an error that stands for the rest as all of them", () => {
    const groups = groupIssues([error(1), error(30, { message: "And 4 more.", rest: 4 })], RUNBOOK)
    expect(groups.map(({ message, count }) => [message, count])).toEqual([
      ["`args` needs a list.", 1],
      ["And 4 more.", 4],
    ])
  })

  it("lists the errors before the warnings, each in the order of its first place", () => {
    const groups = groupIssues(
      [warning(1), error(9, { message: "Late." }), error(6, { message: "Early." })],
      RUNBOOK,
    )
    expect(groups.map(({ severity, message }) => `${severity}: ${message}`)).toEqual([
      "error: Early.",
      "error: Late.",
      "warning: <Run> has no `colour` prop.",
    ])
  })

  it("carries what a group's errors share, and nothing a warning lacks", () => {
    const [grouped] = groupIssues(
      [error(1, { expected: "a list", received: "text", suggestion: "args" })],
      RUNBOOK,
    )
    expect(grouped).toMatchObject({ expected: "a list", received: "text", suggestion: "args" })
    const [plain] = groupIssues([warning(1)], RUNBOOK)
    expect(plain && "expected" in plain).toBe(false)
    expect(plain && "suggestion" in plain).toBe(false)
  })
})

describe("the number of a runbook's problems", () => {
  it("counts a problem several blocks list once, one that stands for the rest as all of them, and errors apart from warnings", () => {
    expect(
      tallyProblems([
        error(1),
        error(1),
        error(2),
        error(30, { message: "And 4 more.", rest: 4 }),
        warning(1),
        warning(1),
        warning(40, { message: "And 9 more.", rest: 9 }),
      ]),
    ).toEqual({ errors: 6, warnings: 10 })
    expect(tallyProblems([])).toEqual({ errors: 0, warnings: 0 })
  })
})

describe("each problem once", () => {
  it("keeps the first of those that say the same at the same place, in the order given", () => {
    const other = error(1, { message: "`args` needs a list of strings." })
    expect(eachOnce([error(2), error(1), error(2), other, error(1)])).toEqual([
      error(2),
      error(1),
      other,
    ])
    expect(eachOnce([error(1), error(1, { location: at(1, OTHER) })])).toHaveLength(2)
  })
})

describe("the places of a group", () => {
  const places = (...locations: Array<Location>) =>
    ({ places: locations }) as unknown as Parameters<typeof issueSpots>[0]

  it("is one spot for each file and line, with the first block found there", () => {
    const withBlock = (line: number, id: string): Location => ({
      ...at(line),
      block: { tag: "Run", id },
    })
    expect(
      issueSpots(places(at(3), withBlock(3, "deploy"), withBlock(3, "later"), at(8, OTHER))).map(
        ({ file, line, block }) => [file, line, block?.id],
      ),
    ).toEqual([
      [RUNBOOK, 3, "deploy"],
      [OTHER, 8, undefined],
    ])
  })

  it("names each file once with its lines, the file named by nothing first", () => {
    const group = places(at(610), at(18, OTHER), at(77, OTHER), at(700), at(18, OTHER))
    expect(issueWhere(group, (file) => (file === RUNBOOK ? undefined : "templates/a.yml"))).toBe(
      "lines 610, 700, templates/a.yml lines 18, 77",
    )
  })

  it("says line, not lines, for a file with one", () => {
    expect(issueWhere(places(at(5)), () => undefined)).toBe("line 5")
    expect(issueWhere(places(at(5), at(5, OTHER)), (file) => file)).toBe(
      `${RUNBOOK} line 5, ${OTHER} line 5`,
    )
  })
})
