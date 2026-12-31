import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { Effect, Schema } from "effect"
import YAML from "yaml"
import { MAX_VALUE_DEPTH } from "@runbooks/blocks-core/form"
import type { Registry } from "@runbooks/blocks-core/registry"
import { parseRunbook } from "@runbooks/core/document/parse"
import { errorsOf } from "@runbooks/core/test-utils/blockNode"
import { makeTestFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import {
  boundTestFile,
  expandEnvValue,
  FuzzConfig,
  kindOf,
  MAX_TEST_FILE_BYTES,
  millisOfDuration,
  parseTestFile,
  readTestFile,
  targetNamed,
  targetsOf,
  TestFile,
} from "./testFile.ts"

const run = TOY_REGISTRY.Run
if (run === undefined || !("class" in run) || run.class !== "task") throw new Error("no toy Run")
const clone = TOY_REGISTRY.Clone
if (clone === undefined || !("class" in clone) || clone.class !== "task")
  throw new Error("no toy Clone")

const REGISTRY: Registry = {
  ...TOY_REGISTRY,
  Fresh: {
    ...clone,
    name: "Fresh",
    question: {
      choices: [
        { key: "delete", label: "Delete & Clone", personOnly: true, destructive: true },
        { key: "use", label: "Use existing", does: "It uses the folder already there, as it is." },
      ],
      ask: () => Effect.succeedNone,
    },
  },
  Publish: { ...run, name: "Publish", effects: ["process", "push"] },
  Seeding: {
    ...clone,
    name: "Seeding",
    question: {
      choices: [
        { key: "delete", label: "Delete & Clone", personOnly: true, destructive: true },
        { key: "use", label: "Use existing", does: "It uses the folder already there, as it is." },
        { key: "seed", label: "Create default branch", personOnly: true, effects: ["push"] },
      ],
      ask: () => Effect.succeedNone,
    },
  },
}

const RUNBOOK = [
  "# Deploy",
  '<Note id="intro" title="About" />',
  '<Form id="config">\n```yaml\n- name: region\n  type: string\n```\n</Form>',
  '<Run id="build-it" command="make" outputs={["artifact"]} />',
  '<GitLogin id="git" />',
  '<Publish id="publish" command="push" />',
  '<Ask id="shown" question="Shown?" />',
  '<Ask id="asked" question="Region?" answers={["region"]} />',
  '<Fresh id="fresh" url="https://git.example.com/acme/infra.git" />',
  '<Seeding id="seeding" url="https://git.example.com/acme/empty.git" />',
].join("\n\n")

const document = (() => {
  const parsed = parseRunbook(RUNBOOK, REGISTRY, { file: "/rb/runbook.mdx", appVersion: "0.31.0" })
  if (parsed._tag !== "Parsed") throw new Error("the test runbook does not parse")
  return parsed.document
})()
const bound = boundTestFile(targetsOf(document))

function decode(text: string, schema: Schema.Codec<TestFile, unknown> = bound) {
  const result = Effect.runSync(Effect.result(parseTestFile("runbook_test.yml", text, schema)))
  return result._tag === "Success"
    ? { file: result.success, message: undefined }
    : { file: undefined, message: result.failure.message }
}

const withSteps = (steps: string) =>
  `version: 1\ntests:\n  - name: one\n    steps:\n${steps
    .split("\n")
    .map((line) => `      ${line}`)
    .join("\n")}\n`

const withEnvValue = (value: string) => `tests: [{ name: a, env: { X: '${value}' } }]\n`

const FULL = `version: 1
settings:
  use_temp_working_dir: true
  output_path: generated
  timeout: 30s
  parallelizable: false
tests:
  - name: everything
    description: Every key the format has
    env:
      STAGE: test
      PATH: \${RUNBOOKS_TEST_DIR}/test-stubs/bin:/usr/bin:/bin
      LITERAL: $\${HOME} costs $5
    inputs:
      config.region: us-west-2
      config.count: 3
      config.tags: [a, b]
      config.labels: { team: platform }
      config.name:
        fuzz: { type: string, minLength: 3, maxLength: 9 }
      config.size:
        fuzz:
          type: int
          min: 1
          max:
    steps:
      - block: intro
      - block: config
        assertions:
          - { type: output_exists, block: config, output: region }
      - block: config
        set_outputs: { region: eu-west-1 }
      - block: build-it
        expect: blocked
        missing_outputs: [outputs.config.region]
      - block: build-it
        expect: config_error
        error_contains: no such file
      - block: git
        env_prefix: TEST_
      - block: publish
        expect: skip
      - block: fresh
        answer: use
    assertions:
      - { type: file_exists, path: out.txt }
      - { type: file_not_exists, path: gone.txt }
      - { type: dir_exists, path: out }
      - { type: dir_not_exists, path: gone }
      - { type: file_contains, path: out.txt, contains: hello }
      - { type: file_not_contains, path: out.txt, contains: secret }
      - { type: file_matches, path: out.txt, pattern: "^hello" }
      - { type: file_equals, path: out.txt, value: "hello\\n" }
      - { type: output_equals, block: build-it, output: artifact, value: app.tar }
      - { type: output_matches, block: build-it, output: artifact, pattern: "\\\\.tar$" }
      - { type: files_generated, block: build-it, min_count: 2 }
      - { type: script, command: test -f out.txt }
    cleanup:
      - command: rm -f out.txt
      - path: cleanup.sh
  - name: defaults
    steps:
`

describe("a block's kind", () => {
  it("is its class, or external when it declares push: a choice of its question that pushes leaves it its class", () => {
    const kinds = Object.fromEntries(
      Object.entries(REGISTRY).flatMap(([tag, entry]) =>
        "class" in entry ? [[tag, kindOf(entry)]] : [],
      ),
    )
    expect(kinds).toMatchObject({
      Note: "display",
      Form: "form",
      Run: "task",
      Clone: "task",
      GitLogin: "credential",
      Publish: "external",
      Seeding: "task",
    })
  })
})

describe("the blocks a test names", () => {
  it("are each id's first block, as the parser and the graph take it: a later one is a duplicateId error", () => {
    const parsed = parseRunbook(
      [
        '<Form id="x">\n```yaml\n- name: region\n  type: string\n```\n</Form>',
        '<Run id="x" command="echo hi" />',
      ].join("\n\n"),
      REGISTRY,
      { file: "/rb/runbook.mdx", appVersion: "0.31.0" },
    )
    if (parsed._tag !== "Parsed") throw new Error("the runbook does not parse")
    expect(errorsOf(parsed.document.blocks[1]).map((error) => error.code)).toEqual(["duplicateId"])
    expect(targetNamed(targetsOf(parsed.document), "x")).toMatchObject({
      tag: "Form",
      kind: "form",
      takesInputs: true,
    })
  })
})

describe("a block named with a hyphen in the runbook and an underscore in the test file, or the other way", () => {
  const SPELLED = [
    '<Form id="my-config">\n```yaml\n- name: region\n  type: string\n```\n</Form>',
    '<Run id="build_it" command="make" />',
    '<GitLogin id="my-git" />',
  ].join("\n\n")
  const spelled = (() => {
    const parsed = parseRunbook(SPELLED, REGISTRY, {
      file: "/rb/runbook.mdx",
      appVersion: "0.31.0",
    })
    if (parsed._tag !== "Parsed") throw new Error("the spelled runbook does not parse")
    return boundTestFile(targetsOf(parsed.document))
  })()
  const read = (text: string) => decode(text, spelled).message

  it("holds a step to its block's kind, whichever way the step spells the id", () => {
    expect(read(withSteps("- block: my_git\n  env_prefix: X_"))).toBeUndefined()
    expect(read(withSteps("- block: my-git\n  env_prefix: X_"))).toBeUndefined()
    expect(read(withSteps("- block: build-it\n  env_prefix: X_"))).toContain(
      'A step for <Run> "build-it" cannot have env_prefix',
    )
    expect(read(withSteps("- block: my_config\n  expect: ready"))).toContain(
      '<Form> "my_config" cannot be expected to be ready',
    )
    expect(read(withSteps("- block: my_config\n  expect: warn"))).toContain(
      '<Form> "my_config" cannot be expected to be warn',
    )
  })

  it("gives a block one env_prefix across steps that spell its id both ways", () => {
    expect(
      read(withSteps("- block: my-git\n  env_prefix: CI_\n- block: my_git\n  env_prefix: CI_")),
    ).toBeUndefined()
    expect(
      read(withSteps("- block: my-git\n  env_prefix: CI_\n- block: my_git\n  env_prefix: TEST_")),
    ).toBe(
      'runbook_test.yml:8:9: tests[0].steps[1].env_prefix: <GitLogin> "my_git" has env_prefix CI_ in an earlier step of this test case. A block looks for a login once, as its test case starts, so its steps give it one prefix',
    )
  })

  it("takes an input for a form whichever way its key spells the id, and refuses one for a block the runbook has under no spelling", () => {
    const answers = (key: string) =>
      read(`version: 1\ntests:\n  - name: a\n    inputs:\n      ${key}: x\n`)
    expect(answers("my-config.region")).toBeUndefined()
    expect(answers("my_config.region")).toBeUndefined()
    expect(answers("build-it.region")).toBe(
      'runbook_test.yml:5:7: tests[0].inputs["build-it.region"]: <Run> "build-it" has no fields for inputs to answer',
    )
    expect(answers("my_confg.region")).toContain('No block in the runbook has the id "my_confg"')
  })

  it("finds each block by the id a step spells, with a hyphen and an underscore the same", () => {
    const parsed = parseRunbook(SPELLED, REGISTRY, {
      file: "/rb/runbook.mdx",
      appVersion: "0.31.0",
    })
    if (parsed._tag !== "Parsed") throw new Error("the spelled runbook does not parse")
    const targets = targetsOf(parsed.document)
    for (const written of ["my-config", "my_config"])
      expect(targetNamed(targets, written)).toMatchObject({ tag: "Form", kind: "form" })
    for (const written of ["build_it", "build-it"])
      expect(targetNamed(targets, written)).toMatchObject({ tag: "Run", kind: "task" })
    expect(targetNamed(targets, "my config")).toBeUndefined()
    expect(targetNamed(targets, "")).toBeUndefined()
    expect(targetNamed(targets, "nowhere")).toBeUndefined()
  })
})

describe("runbook_test.yml", () => {
  it("decodes a file with every key the format has", () => {
    const { file, message } = decode(FULL)
    expect(message).toBeUndefined()
    expect(file?.tests[0]?.steps).toHaveLength(8)
    expect(file?.tests[0]?.steps?.[7]).toEqual({ block: "fresh", answer: "use" })
    expect(file?.tests[0]?.inputs?.["config.name"]).toEqual({
      fuzz: { type: "string", minLength: 3, maxLength: 9 },
    })
    expect(file?.tests[0]?.inputs?.["config.size"]).toEqual({
      fuzz: { type: "int", min: 1, max: null },
    })
    expect(file?.tests[1]?.steps).toBeNull()
  })

  it("refuses a key the format does not have, naming it and its line", () => {
    const { message } = decode(withSteps("- block: build-it\n  expects: fail"))
    expect(message).toBe(
      "runbook_test.yml:6:9: tests[0].steps[0].expects: there is no key expects here. Did you mean expect?",
    )
  })

  it("refuses unknown keys at every level", () => {
    const { message } = decode(
      "version: 1\nsetings: {}\ntests:\n  - name: a\n    step: []\n    assertions:\n      - { type: file_exists, path: a, contain: b }\n",
    )
    expect(message).toContain("runbook_test.yml:2:1: setings: there is no key setings here.")
    expect(message).toContain("runbook_test.yml:5:5: tests[0].step: there is no key step here.")
    expect(message).toContain("tests[0].assertions[0].contain: there is no key contain here.")
  })

  it("lets an external block's step only skip, expect it blocked or expect it ready, and say so", () => {
    expect(decode(withSteps("- block: publish\n  expect: skip")).message).toBeUndefined()
    expect(decode(withSteps("- block: publish\n  expect: blocked")).message).toBeUndefined()
    expect(decode(withSteps("- block: publish\n  expect: ready")).message).toBeUndefined()
    expect(decode(withSteps("- block: publish\n  expect: success")).message).toBe(
      'runbook_test.yml:6:9: tests[0].steps[0].expect: <Publish> "publish" declares push, so a test never runs it: say expect: ready, expect: blocked, or expect: skip',
    )
  })

  it("refuses expect: ready on a block a test runs, or that has no run, at its line", () => {
    expect(decode(withSteps("- block: build-it\n  expect: ready")).message).toBe(
      'runbook_test.yml:6:9: tests[0].steps[0].expect: <Run> "build-it" cannot be expected to be ready. Expected one of "success", "fail", "warn", "blocked", "skip", "hidden", "config_error"',
    )
    expect(decode(withSteps("- block: config\n  expect: ready")).message).toContain(
      '<Form> "config" cannot be expected to be ready',
    )
    expect(decode(withSteps("- block: git\n  expect: ready")).message).toContain(
      '<GitLogin> "git" cannot be expected to be ready',
    )
    expect(decode(withSteps("- block: intro\n  expect: ready")).message).toContain(
      '<Note> "intro" cannot be expected to be ready',
    )
  })

  it("holds each step to what its block's kind allows", () => {
    expect(decode(withSteps("- block: config\n  expect: warn")).message).toContain(
      '<Form> "config" cannot be expected to be warn. Expected one of "success", "fail", "skip", "config_error"',
    )
    expect(decode(withSteps("- block: intro\n  expect: fail")).message).toContain(
      '<Note> "intro" cannot be expected to be fail. Expected one of "success", "skip", "hidden", "config_error"',
    )
    expect(decode(withSteps("- block: build-it\n  env_prefix: TEST_")).message).toBe(
      'runbook_test.yml:6:9: tests[0].steps[0].env_prefix: A step for <Run> "build-it" cannot have env_prefix',
    )
    expect(decode(withSteps("- block: git\n  set_outputs: { a: b }")).message).toContain(
      'A step for <GitLogin> "git" cannot have set_outputs',
    )
    expect(
      decode(withSteps("- block: publish\n  expect: skip\n  assertions: []")).message,
    ).toContain('A step for <Publish> "publish" cannot have assertions')
  })

  it("refuses an env_prefix no provider reads, at its line", () => {
    expect(decode(withSteps("- block: git\n  env_prefix: ci_")).message).toBe(
      "runbook_test.yml:6:9: tests[0].steps[0].env_prefix: a prefix is upper-case letters, digits and `_`, starting with a letter and ending with `_`, such as PROD_",
    )
  })

  it("refuses a second env_prefix for a block in one test case, at its line: the block's detection starts once", () => {
    expect(
      decode(
        withSteps(
          "- block: git\n  env_prefix: CI_\n- block: git\n- block: git\n  env_prefix: CI_\n- block: git\n  env_prefix: TEST_",
        ),
      ).message,
    ).toBe(
      'runbook_test.yml:11:9: tests[0].steps[3].env_prefix: <GitLogin> "git" has env_prefix CI_ in an earlier step of this test case. A block looks for a login once, as its test case starts, so its steps give it one prefix',
    )
    expect(
      decode(
        `${withSteps("- block: git\n  env_prefix: CI_")}  - name: two\n    steps:\n      - block: git\n        env_prefix: TEST_\n`,
      ).message,
    ).toBeUndefined()
  })

  it("holds a chooser's step to the variant its block is", () => {
    expect(
      decode(withSteps("- block: asked\n  set_outputs: { region: eu-west-1 }")).message,
    ).toBeUndefined()
    expect(decode(withSteps("- block: asked\n  set_outputs: { zone: a }")).message).toContain(
      '"zone"',
    )
    expect(
      decode(withSteps("- block: shown\n  set_outputs: { region: eu-west-1 }")).message,
    ).toContain('A step for <Ask> "shown" cannot have set_outputs')
  })

  it("takes answer, one of the choices its block's question offers, only for a task that asks one", () => {
    for (const choice of ["delete", "use"])
      expect(decode(withSteps(`- block: fresh\n  answer: ${choice}`)).message).toBeUndefined()
    expect(decode(withSteps("- block: fresh\n  answer: keep")).message).toBe(
      'runbook_test.yml:6:9: tests[0].steps[0].answer: <Fresh> "fresh" offers "delete" | "use", not "keep"',
    )
    expect(
      decode(withSteps("- block: fresh\n  answer: use\n- block: fresh\n  answer: remove")).message,
    ).toBe(
      'runbook_test.yml:8:9: tests[0].steps[1].answer: <Fresh> "fresh" offers "delete" | "use", not "remove"',
    )
    expect(decode(withSteps("- block: build-it\n  answer: use")).message).toBe(
      'runbook_test.yml:6:9: tests[0].steps[0].answer: <Run> "build-it" asks no question, so it takes no answer',
    )
    expect(decode(withSteps("- block: config\n  answer: use")).message).toContain(
      'A step for <Form> "config" cannot have answer',
    )
    expect(decode(withSteps("- block: seeding\n  answer: use")).message).toBeUndefined()
    expect(decode(withSteps("- block: seeding\n  answer: seed")).message).toBe(
      'runbook_test.yml:6:9: tests[0].steps[0].answer: <Seeding> "seeding"\'s choice "seed" declares push, so a test never gives it: what it does, a test can\'t undo. Give "delete" | "use", or leave answer out',
    )
    expect(decode(withSteps("- block: fresh\n  existing_folder: use")).message).toBe(
      "runbook_test.yml:6:9: tests[0].steps[0].existing_folder: there is no key existing_folder here: use answer:, as answer: delete or answer: use",
    )
  })

  it("keeps error_contains with config_error and missing_outputs with blocked", () => {
    expect(decode(withSteps("- block: build-it\n  error_contains: boom")).message).toBe(
      "runbook_test.yml:6:9: tests[0].steps[0].error_contains: error_contains goes with expect: config_error",
    )
    expect(
      decode(withSteps("- block: build-it\n  expect: fail\n  missing_outputs: [x]")).message,
    ).toBe(
      "runbook_test.yml:7:9: tests[0].steps[0].missing_outputs: missing_outputs goes with expect: blocked",
    )
  })

  it("takes exit_code only for a task a step expects to fail, and no code that isn't a failure's", () => {
    const step = (rest: string) => decode(withSteps(`- block: build-it\n  ${rest}`)).message
    expect(step("expect: fail\n  exit_code: 3")).toBeUndefined()
    expect(step("exit_code: 3")).toBe(
      "runbook_test.yml:6:9: tests[0].steps[0].exit_code: exit_code goes with expect: fail",
    )
    expect(step("expect: warn\n  exit_code: 2")).toBe(
      "runbook_test.yml:7:9: tests[0].steps[0].exit_code: exit_code goes with expect: fail",
    )
    expect(step("expect: fail\n  exit_code: 0")).toBe(
      "runbook_test.yml:7:9: tests[0].steps[0].exit_code: a script that exits with 0 succeeds: write expect: success, with no exit_code",
    )
    expect(step("expect: fail\n  exit_code: 2")).toBe(
      "runbook_test.yml:7:9: tests[0].steps[0].exit_code: a script that exits with 2 warns: write expect: warn, with no exit_code",
    )
    for (const written of ["one", "1.5", "-1"])
      expect(step(`expect: fail\n  exit_code: ${written}`)).toStartWith(
        "runbook_test.yml:7:9: tests[0].steps[0].exit_code: Expected ",
      )
    expect(decode(withSteps("- block: config\n  exit_code: 3")).message).toBe(
      'runbook_test.yml:6:9: tests[0].steps[0].exit_code: A step for <Form> "config" cannot have exit_code',
    )
  })

  it("sets only the outputs a form declares", () => {
    expect(decode(withSteps("- block: config\n  set_outputs: { regoin: x }")).message).toBe(
      'runbook_test.yml:6:24: tests[0].steps[0].set_outputs.regoin: <Form> "config" declares no output "regoin". It declares "region"',
    )
  })

  it("answers only a block with fields, by an id the runbook has", () => {
    const answers = (key: string) =>
      decode(`version: 1\ntests:\n  - name: a\n    inputs:\n      ${key}: x\n`).message
    expect(answers("config.region")).toBeUndefined()
    expect(answers("build-it.region")).toBe(
      'runbook_test.yml:5:7: tests[0].inputs["build-it.region"]: <Run> "build-it" has no fields for inputs to answer',
    )
    expect(answers("confg.region")).toContain('No block in the runbook has the id "confg"')
    expect(answers("region")).toBe(
      "runbook_test.yml:5:7: tests[0].inputs.region: an input is written <block id>.<field>, as config.region",
    )
  })

  it("takes an input as a form value, and refuses one no form holds, at its line", () => {
    const input = (value: string) =>
      decode(`version: 1\ntests:\n  - name: a\n    inputs:\n      config.region: ${value}\n`)
    const nested = (levels: number) => `${"[".repeat(levels)}x${"]".repeat(levels)}`
    expect(input("[a, { b: [1, true] }]").file?.tests[0]?.inputs?.["config.region"]).toEqual([
      "a",
      { b: [1, true] },
    ])
    expect(input("").file?.tests[0]?.inputs?.["config.region"]).toBeNull()
    expect(input("[a, ~]").message).toContain(
      'runbook_test.yml:5:26: tests[0].inputs["config.region"][1]: Expected string | number | boolean | array | object',
    )
    expect(input(".inf").message).toContain(
      'runbook_test.yml:5:7: tests[0].inputs["config.region"]: Expected a finite number',
    )
    expect(input(nested(MAX_VALUE_DEPTH)).message).toBeUndefined()
    expect(input(nested(MAX_VALUE_DEPTH + 1)).message).toContain(
      `runbook_test.yml:5:7: tests[0].inputs["config.region"]: Expected a value nested at most ${MAX_VALUE_DEPTH} levels deep`,
    )
  })

  it("leaves a step that names no block to the run, which fails it", () => {
    expect(decode(withSteps("- block: nowhere\n  expect: warn")).message).toBeUndefined()
  })

  it("refuses a step or an assertion whose block is not an id, at its line", () => {
    expect(decode(withSteps("- block: ../x\n  expect: warn")).message).toContain(
      "runbook_test.yml:5:9: tests[0].steps[0].block: an id is letters, digits, `-` and `_`",
    )
    const assertion = withSteps(
      "- block: build-it\n  assertions:\n    - type: output_exists\n      block: a b\n      output: x",
    )
    expect(decode(assertion).message).toContain(
      "tests[0].steps[0].assertions[0].block: an id is letters, digits, `-` and `_`",
    )
  })

  it("knows a block by its id as written and as templates write it", () => {
    expect(decode(withSteps("- block: build_it\n  expect: warn")).message).toBeUndefined()
    expect(decode(withSteps("- block: build_it\n  env_prefix: X_")).message).toContain(
      'A step for <Run> "build_it" cannot have env_prefix',
    )
  })

  it("takes each fuzz setting left empty as unset", () => {
    const settings = Object.keys(FuzzConfig.fields).filter((key) => key !== "type")
    expect(settings).toHaveLength(22)
    const { file, message } = decode(
      `version: 1\ntests:\n  - name: a\n    inputs:\n      config.region:\n        fuzz:\n          type: string\n${settings.map((key) => `          ${key}:\n`).join("")}`,
    )
    expect(message).toBeUndefined()
    expect(file?.tests[0]?.inputs?.["config.region"]).toEqual({
      fuzz: { type: "string", ...Object.fromEntries(settings.map((key) => [key, null])) },
    })
  })

  it("refuses a fuzz size over its cap at its line, naming the cap, and takes one at the cap", () => {
    const line = (settings: string) => `        fuzz: { type: string, ${settings} }`
    const fuzzed = (settings: string) =>
      decode(
        `version: 1\ntests:\n  - name: a\n    inputs:\n      config.region:\n${line(settings)}\n`,
      )
    const at = (key: string, settings: string) =>
      `runbook_test.yml:6:${line(settings).indexOf(`${key}: `) + 1}: tests[0].inputs["config.region"].fuzz.${key}: `
    const caps = [
      ...["length", "minLength", "maxLength", "wordCount", "minWordCount", "maxWordCount"].map(
        (key) => [key, 1024] as const,
      ),
      ...["count", "minCount", "maxCount"].map((key) => [key, 100] as const),
    ]
    for (const [key, cap] of caps) {
      expect([key, fuzzed(`${key}: ${cap}`).message]).toEqual([key, undefined])
      const over = `${key}: ${cap + 1}`
      expect(fuzzed(over).message).toContain(`${at(key, over)}at most ${cap}`)
    }
    const names = (n: number) =>
      `schema: [${Array.from({ length: n }, (_, i) => `f${i}`).join(", ")}]`
    expect(fuzzed(names(100)).message).toBeUndefined()
    expect(fuzzed(names(101)).message).toContain(`${at("schema", names(101))}at most 100 names`)
  })

  it("reads a timeout in each of its units", () => {
    expect(["500ms", "30s", "5m", "1h"].map(millisOfDuration)).toEqual([
      500, 30_000, 300_000, 3_600_000,
    ])
  })

  it("refuses a value of the wrong type with its line", () => {
    const { message } = decode(
      "version: 2\nsettings:\n  timeout: 5 minutes\ntests:\n  - name: a\n    env:\n      PORT: 8080\n    inputs:\n      config.region: { fuzz: { type: strng } }\n",
    )
    expect(message).toContain("runbook_test.yml:1:1: version: Expected 1")
    expect(message).toContain(
      "runbook_test.yml:3:3: settings.timeout: Expected a string matching the RegExp",
    )
    expect(message).toContain("runbook_test.yml:7:7: tests[0].env.PORT: Expected string")
    expect(message).toContain('tests[0].inputs["config.region"].fuzz.type: Expected "string"')
    expect(message).not.toContain("there is no key fuzz")
  })

  it("takes ${RUNBOOKS_TEST_DIR} and $${ in an env value, and refuses any other ${ there at its line, naming the one token", () => {
    const { message } = decode(
      [
        "version: 1",
        "tests:",
        "  - name: one",
        "    description: ${NOT_AN_ENV_VALUE}",
        "    env:",
        "      PATH: ${RUNBOOKS_TEST_DIR}/test-stubs/bin:${RUNBOOKS_TEST_DIR}/more",
        "      LITERAL: $${HOME} costs $5, $$ and a$b",
        "      HOME_DIR: ${HOME}/bin",
        "      LOWER: ${runbooks_test_dir}",
        "      OPEN: x${RUNBOOKS_TEST_DIR",
        "      TWO: ${A}:$${ok}:${B}",
        "    inputs:",
        "      config.region: ${AWS_REGION}",
        "",
      ].join("\n"),
    )
    const refused = (name: string, tokens: string) =>
      `tests[0].env.${name}: ${tokens} can't be used: an env value expands only \${RUNBOOKS_TEST_DIR}, the folder runbook_test.yml is in. Write $\${ for a literal \${.`
    expect(message).toBe(
      [
        `runbook_test.yml:8:7: ${refused("HOME_DIR", "${HOME}")}`,
        `runbook_test.yml:9:7: ${refused("LOWER", "${runbooks_test_dir}")}`,
        `runbook_test.yml:10:7: ${refused("OPEN", "${RUNBOOKS_TEST_DIR")}`,
        `runbook_test.yml:11:7: ${refused("TWO", "${A}, ${B}")}`,
      ].join("\n"),
    )
  })

  it("refuses an alias that names a node that holds it, at the alias, and throws nothing", () => {
    expect(decode("version: 1\ntests:\n  - &t [*t]\n").message).toBe(
      "runbook_test.yml:3:9: An alias names a node that holds it, so the data would hold itself.",
    )
  })

  it("needs at least one test case", () => {
    expect(decode("version: 1\ntests: []\n").message).toBe(
      "runbook_test.yml:2:1: tests: Expected a value with a length of at least 1",
    )
  })

  it("refuses YAML that does not parse, or names a key twice", () => {
    expect(decode("tests:\n  - name: a\n   steps: [\n").message).toMatch(
      /^runbook_test\.yml:\d+:\d+: /,
    )
    expect(decode("version: 1\nversion: 1\ntests: [{ name: a }]\n").message).toContain(
      "runbook_test.yml:2:1: a key appears twice in one map.",
    )
  })
})

describe("a test case's env value", () => {
  it("has each ${RUNBOOKS_TEST_DIR} replaced by the folder and each $${ by ${, and the rest as written", () => {
    const dir = "/real/rb"
    expect(expandEnvValue("${RUNBOOKS_TEST_DIR}/test-stubs/bin:/usr/bin:/bin", dir)).toBe(
      "/real/rb/test-stubs/bin:/usr/bin:/bin",
    )
    expect(
      expandEnvValue("url.${RUNBOOKS_TEST_DIR}/a.bundle.insteadOf=${RUNBOOKS_TEST_DIR}", dir),
    ).toBe("url./real/rb/a.bundle.insteadOf=/real/rb")
    expect(expandEnvValue("$${RUNBOOKS_TEST_DIR} and $${HOME}", dir)).toBe(
      "${RUNBOOKS_TEST_DIR} and ${HOME}",
    )
    expect(expandEnvValue("$$${RUNBOOKS_TEST_DIR}", dir)).toBe("$${RUNBOOKS_TEST_DIR}")
    expect(expandEnvValue("$HOME costs $5, $$ and a$b {x}", dir)).toBe(
      "$HOME costs $5, $$ and a$b {x}",
    )
    expect(expandEnvValue("", dir)).toBe("")
    expect(expandEnvValue("${HOME}:${RUNBOOKS_TEST_DIR}", dir)).toBe("${HOME}:/real/rb")
    expect(expandEnvValue("${RUNBOOKS_TEST_DIR}/x", "/a/$${b}/$&")).toBe("/a/$${b}/$&/x")
  })
})

describe("reading runbook_test.yml", () => {
  it("refuses a file larger than it reads", async () => {
    const big = `version: 1\n# ${"x".repeat(MAX_TEST_FILE_BYTES)}\ntests: [{ name: a }]\n`
    const result = await Effect.runPromise(
      Effect.result(readTestFile("/rb/runbook_test.yml")).pipe(
        Effect.provide(makeTestFileSystem({ "/rb/runbook_test.yml": big })),
      ),
    )
    expect(result._tag === "Failure" && result.failure.message).toBe(
      `/rb/runbook_test.yml is larger than ${MAX_TEST_FILE_BYTES} bytes.`,
    )
  })

  it("says when there is none", async () => {
    const result = await Effect.runPromise(
      Effect.result(readTestFile("/rb/runbook_test.yml")).pipe(
        Effect.provide(makeTestFileSystem({})),
      ),
    )
    expect(result._tag === "Failure" && result.failure.message).toBe(
      "/rb/runbook_test.yml does not exist.",
    )
  })
})

describe("what TestFile takes", () => {
  const verdict = (text: string) =>
    Schema.decodeUnknownResult(TestFile)(YAML.parse(text), { onExcessProperty: "error" })._tag

  const FIXTURES = [
    ...new Bun.Glob("testdata/**/runbook_test.yml").scanSync(
      path.resolve(import.meta.dir, "../../.."),
    ),
  ]

  it("accepts every fixture and a file with every key", () => {
    expect(FIXTURES.length).toBeGreaterThanOrEqual(37)
    for (const fixture of FIXTURES) {
      const text = readFileSync(path.resolve(import.meta.dir, "../../..", fixture), "utf8")
      expect([fixture, verdict(text)]).toEqual([fixture, "Success"])
    }
    expect(verdict(FULL)).toBe("Success")
  })

  it.each([
    ["an unknown step key", withSteps("- block: a\n  expects: fail")],
    ["an unknown top-level key", "version: 1\nsetings: {}\ntests: [{ name: a }]\n"],
    ["an expect no block has", withSteps("- block: a\n  expect: done")],
    [
      "a timeout that is not a duration",
      "settings: { timeout: 5 minutes }\ntests: [{ name: a }]\n",
    ],
    ["an input key without a block id", "tests: [{ name: a, inputs: { region: x } }]\n"],
    [
      "an input with an empty value in a list",
      "tests: [{ name: a, inputs: { a.b: [x, null] } }]\n",
    ],
    [
      "a fuzz type that does not exist",
      "tests: [{ name: a, inputs: { a.b: { fuzz: { type: strng } } } }]\n",
    ],
    [
      "a fuzz configuration with a key it lacks",
      "tests: [{ name: a, inputs: { a.b: { fuzz: { type: int, step: 2 } } } }]\n",
    ],
    [
      "a fuzz length over its cap",
      "tests: [{ name: a, inputs: { a.b: { fuzz: { type: string, maxLength: 1025 } } } }]\n",
    ],
    [
      "a fuzz word count over its cap",
      "tests: [{ name: a, inputs: { a.b: { fuzz: { type: words, wordCount: 1025 } } } }]\n",
    ],
    [
      "a fuzz count over its cap",
      "tests: [{ name: a, inputs: { a.b: { fuzz: { type: list, minCount: 101 } } } }]\n",
    ],
    [
      "a fuzz map schema over its cap",
      `tests: [{ name: a, inputs: { a.b: { fuzz: { type: map, schema: [${Array.from({ length: 101 }, (_, i) => `f${i}`).join(", ")}] } } } }]\n`,
    ],
    [
      "an assertion missing a key",
      "tests: [{ name: a, assertions: [{ type: file_contains, path: a }] }]\n",
    ],
    [
      "an assertion type that does not exist",
      "tests: [{ name: a, assertions: [{ type: file_is, path: a }] }]\n",
    ],
    ["a cleanup with neither key", "tests: [{ name: a, cleanup: [{ run: x }] }]\n"],
    ["an env value that is not text", "tests: [{ name: a, env: { PORT: 8080 } }]\n"],
    ["an env value with another ${", withEnvValue("${HOME}/bin")],
    ["an env value with a ${ left open", withEnvValue("a${RUNBOOKS_TEST_DIR")],
    ["an env value with an empty ${}", withEnvValue("${}")],
    ["an env value with another ${ after an escape", withEnvValue("$${A}${B}")],
    ["no test case", "version: 1\ntests: []\n"],
    ["another version", "version: 2\ntests: [{ name: a }]\n"],
    ["a test case with no name", "tests: [{ description: a }]\n"],
  ])("refuses %s", (_, text) => {
    expect(verdict(text)).toBe("Failure")
  })

  it.each([
    "${RUNBOOKS_TEST_DIR}${RUNBOOKS_TEST_DIR}",
    "$${HOME}",
    "$$${RUNBOOKS_TEST_DIR}",
    "$$$${X}",
    "a$b costs $5, $$ {x}",
    "$",
  ])("accepts the env value %s", (value) => {
    expect(verdict(withEnvValue(value))).toBe("Success")
  })
})
