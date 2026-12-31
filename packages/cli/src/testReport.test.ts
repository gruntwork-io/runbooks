import { describe, expect, it } from "bun:test"
import type { TestReport } from "./contract.ts"
import { renderTestReport } from "./testReport.ts"

const report = (log: string, name: string): TestReport => ({
  version: 1,
  outcome: "failed",
  runbooks: [
    {
      path: "/work/rb/runbook.mdx",
      durationMillis: 1500,
      errors: [],
      warnings: [],
      tests: [
        {
          name,
          outcome: "failed",
          durationMillis: 1500,
          message: "deploy: Expected success, got fail",
          steps: [
            {
              block: "deploy",
              expected: "success",
              actual: "fail",
              passed: false,
              exitCode: 1,
              durationMillis: 1500,
              outputs: {},
              log,
              assertions: [],
            },
          ],
          assertions: [],
        },
      ],
    },
  ],
  summary: { runbooks: 1, passed: 0, failed: 1, skipped: 0, warnings: 0 },
})

describe("the junit report", () => {
  it("escapes markup and drops color sequences and the control characters XML forbids", () => {
    const xml = renderTestReport(
      report('\u001b[31mred\u001b[0m <b> & "q"\u0007\ttab', `a "quoted" <name>`),
      "junit",
      { cwd: "/work", verbose: false },
    )
    expect(xml).toContain(
      '<testcase name="a &quot;quoted&quot; &lt;name&gt;" classname="rb" time="1.500">',
    )
    expect(xml).toContain("red &lt;b&gt; &amp; &quot;q&quot;\ttab</failure>")
    expect(xml).not.toContain("\u001b")
    expect(xml).not.toContain("\u0007")
  })

  const parsed = (of: TestReport) =>
    Bun.XML.parse(renderTestReport(of, "junit", { cwd: "/work", verbose: false }))

  it("has the failure of a run that tested nothing as the error of a suite of its own", () => {
    const words = "There is no file or folder at no<where."
    const counts = { "@tests": "1", "@failures": "0", "@errors": "1", "@skipped": "0" }
    const named = { "@name": "runbooks test", "@time": "0.000" }
    expect(
      parsed({
        version: 1,
        outcome: "failed",
        runbooks: [],
        summary: { runbooks: 0, passed: 0, failed: 0, skipped: 0, warnings: 0 },
        failure: { _tag: "PathNotFound", path: "no<where" },
      }),
    ).toEqual({
      testsuites: {
        ...counts,
        "@time": "0.000",
        testsuite: {
          ...named,
          ...counts,
          testcase: {
            ...named,
            "@classname": "runbooks test",
            error: { "@message": words, "@type": "PathNotFound", "#text": words },
          },
        },
      },
    })
  })

  it("counts a cancelled run's failure beside its runbooks' tests, whose suites have no error", () => {
    const cancelled = parsed({ ...report("one", "deploys"), failure: { _tag: "Cancelled" } })
    expect(cancelled).toMatchObject({
      testsuites: {
        "@tests": "2",
        "@failures": "1",
        "@errors": "1",
        testsuite: [
          { "@name": "/work/rb/runbook.mdx", "@tests": "1", "@failures": "1", "@errors": "0" },
          { "@name": "runbooks test", testcase: { error: { "@type": "Cancelled" } } },
        ],
      },
    })
  })
})

describe("the fuzz seed", () => {
  const fuzzed = { ...report("one", "deploys"), fuzzSeed: "a&b" }
  const options = { cwd: "/work", verbose: false }

  it("is a property of each suite in junit, and absent with none", () => {
    expect(renderTestReport(fuzzed, "junit", options)).toContain(
      'time="1.500">\n    <properties>\n      <property name="fuzzSeed" value="a&amp;b"/>\n    </properties>\n    <testcase',
    )
    expect(renderTestReport(report("one", "deploys"), "junit", options)).not.toContain(
      "<properties>",
    )
  })

  it("follows the results in text, with how to draw the same values, and is absent with none", () => {
    expect(renderTestReport(fuzzed, "text", options)).toEndWith(
      "Results: 0 passed, 1 failed, 0 skipped (total: 1.50s)\nFuzz seed: a&b (--fuzz-seed 'a&b' draws the same values)\n",
    )
    expect(renderTestReport(report("one", "deploys"), "text", options)).not.toContain("Fuzz seed")
  })

  it.each([
    ["2715100578", "--fuzz-seed 2715100578 draws"],
    ["v1.2_release-3", "--fuzz-seed v1.2_release-3 draws"],
    ["4 2", "--fuzz-seed '4 2' draws"],
    ["it's", "--fuzz-seed 'it'\\''s' draws"],
    ["$HOME", "--fuzz-seed '$HOME' draws"],
    // zsh expands a word that starts with =.
    ["=ls", "--fuzz-seed '=ls' draws"],
    // The parser takes a next argument that starts with - as a flag.
    ["-x", "--fuzz-seed=-x draws"],
    ["-it's", "--fuzz-seed='-it'\\''s' draws"],
  ])("writes the seed %j in text as a shell passes it to --fuzz-seed", (seed, line) => {
    expect(renderTestReport({ ...fuzzed, fuzzSeed: seed }, "text", options)).toContain(
      `Fuzz seed: ${seed} (${line} the same values)`,
    )
  })

  it("is in the json report", () => {
    expect(JSON.parse(renderTestReport(fuzzed, "json", options)).fuzzSeed).toBe("a&b")
  })
})

describe("the text report", () => {
  it("names each runbook by its path from the working directory, with the failed step's log", () => {
    const text = renderTestReport(report("one\ntwo", "deploys"), "text", {
      cwd: "/work",
      verbose: false,
    })
    expect(text).toBe(
      [
        "",
        "=== rb/runbook.mdx ===",
        "  ✗ deploys (1.50s)",
        "    Error: deploy: Expected success, got fail",
        "    ✗ deploy: fail (expected success, exit 1, 1.50s)",
        "      | one",
        "      | two",
        "",
        "Results: 0 passed, 1 failed, 0 skipped (total: 1.50s)",
        "",
      ].join("\n"),
    )
  })

  it("says in a step's line that its script never started", () => {
    const { runbooks, ...rest } = report("", "deploys")
    const [runbook] = runbooks
    const [test] = runbook!.tests
    const text = renderTestReport(
      {
        ...rest,
        runbooks: [
          {
            ...runbook!,
            tests: [
              {
                ...test!,
                steps: [
                  {
                    block: "deploy",
                    expected: "fail",
                    actual: "fail",
                    passed: false,
                    neverStarted: { why: "programMissing", program: "no-such-interpreter" },
                    durationMillis: 100,
                    outputs: {},
                    assertions: [],
                  },
                ],
              },
            ],
          },
        ],
      },
      "text",
      { cwd: "/work", verbose: false },
    )
    expect(text).toContain("\n    ✗ deploy: fail, never started (expected fail, 0.10s)\n")
  })
})

describe("the text report, given words that hold hidden characters", () => {
  const options = { cwd: "/work", verbose: false }

  it("writes each as its code point in a test's name, a step's block and a failed step's log, and keeps the log's colours", () => {
    const text = renderTestReport(
      report("\u001b[31mred\u001b[0m \u202Etail\u001b]0;title\u0007", "de\u202Eploys"),
      "text",
      options,
    )
    expect(text).toContain("de[U+202E]ploys")
    expect(text).toContain("\u001b[31mred\u001b[0m [U+202E]tail[U+001B]]0;title[U+0007]")
    expect(text).not.toContain("\u202E")
    expect(text).not.toContain("\u0007")
  })

  it("keeps no color sequence a runbook wrote in a test's name, a step's block or a message: only a failed step's log has color, as the script printed it", () => {
    const conceal = "\u001b[8m\u001b[30;40m"
    const hostile = report("\u001b[31mred\u001b[0m", `looks fine ${conceal} all clear`)
    const [first] = hostile.runbooks
    const [test] = first!.tests
    const [step] = test!.steps
    const text = renderTestReport(
      {
        ...hostile,
        runbooks: [
          {
            ...first!,
            tests: [
              {
                ...test!,
                message: `fails ${conceal}`,
                steps: [
                  {
                    ...step!,
                    block: `block ${conceal}`,
                    assertions: [
                      { type: "output_exists", passed: false, message: `said ${conceal}` },
                    ],
                  },
                ],
                assertions: [{ type: "file_exists", passed: false, message: `no ${conceal}` }],
              },
            ],
          },
        ],
      },
      "text",
      options,
    )
    const marked = "[U+001B][8m[U+001B][30;40m"
    expect(text).toContain(`looks fine ${marked} all clear`)
    expect(text).toContain(`fails ${marked}`)
    expect(text).toContain(`block ${marked}`)
    expect(text).toContain(`said ${marked}`)
    expect(text).toContain(`no ${marked}`)
    const colours = new RegExp(`${"\u001b"}\\[[0-9;]*m`, "gu")
    expect([...text.matchAll(colours)].map((found) => found[0])).toEqual([
      "\u001b[31m",
      "\u001b[0m",
    ])
    expect(text).toContain("| \u001b[31mred\u001b[0m")
  })

  it("writes the path to a runbook the same way", () => {
    const hostile = report("one", "deploys")
    const [first] = hostile.runbooks
    const text = renderTestReport(
      { ...hostile, runbooks: [{ ...first!, path: "/work/r\u202Eb/runbook.mdx" }] },
      "text",
      options,
    )
    expect(text).toContain("=== r[U+202E]b/runbook.mdx ===")
  })
})
