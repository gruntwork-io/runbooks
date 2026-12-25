import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const at = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined)

// A test may run a script several times, each starting bash, gh and jq: about a second each on a loaded machine, past bun's 5 second default.
setDefaultTimeout(30_000)

const ROOT = path.join(import.meta.dir, "..")
const BETA_READERS = [
  ".github/scripts/release/create-draft.sh",
  ".github/scripts/release/enforce-uptick.sh",
]
const workflow: unknown = Bun.YAML.parse(
  readFileSync(path.join(ROOT, ".github/workflows/release.yml"), "utf8"),
)
const jobs = at(workflow, "jobs")

const stepsOf = (job: string): ReadonlyArray<unknown> => {
  const steps = at(at(jobs, job), "steps")
  return Array.isArray(steps) ? steps : []
}

let scratch = ""
beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "release-workflow-"))
})
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true })
})

const writeTool = (dir: string, name: string, body: string) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}\n`)
  chmodSync(path.join(dir, name), 0o755)
}

type Answer =
  | { readonly out: string }
  | { readonly json: string }
  | { readonly pages: readonly [string, ...ReadonlyArray<string>] }
  | { readonly fail: string }

const answerFile = (key: string) => key.replace(/[^A-Za-z0-9._-]/gu, "_")

const argvOf = (file: string): ReadonlyArray<ReadonlyArray<string>> => {
  const fields = readFileSync(file, "utf8").split("\0")
  const argv: Array<ReadonlyArray<string>> = []
  for (let index = 0; index < fields.length - 1; index += 1 + Number(fields[index]))
    argv.push(fields.slice(index + 1, index + 1 + Number(fields[index])))
  return argv
}

/** Its `release create` refuses a body over 125000 bytes: GitHub's 422 limit doesn't say bytes or characters. */
const runScript = (
  script: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>> = {},
  answers: Readonly<Record<string, Answer>> = {},
  {
    bash = "bash",
    tools = {},
  }: { readonly bash?: string; readonly tools?: Readonly<Record<string, string>> } = {},
) => {
  const run = mkdtempSync(path.join(scratch, "run-"))
  const bin = path.join(run, "bin")
  const dir = path.join(run, "answers")
  mkdirSync(dir)
  for (const [key, answer] of Object.entries(answers))
    if ("out" in answer) writeFileSync(path.join(dir, answerFile(key)), answer.out)
    else if ("json" in answer) writeFileSync(path.join(dir, `${answerFile(key)}.json`), answer.json)
    else if ("pages" in answer) {
      const [first, ...rest] = answer.pages
      writeFileSync(path.join(dir, answerFile(key)), first)
      writeFileSync(path.join(dir, `${answerFile(key)}.more`), rest.join("\n"))
    } else writeFileSync(path.join(dir, `${answerFile(key)}.fail`), answer.fail)
  writeTool(
    bin,
    "gh",
    [
      'printf \'%s\\n\' "$*" >>"$GH_CALLS"',
      'printf \'%s\\0\' "$#" "$@" >>"$GH_ARGV"',
      'key="$1 $2"',
      'fields=""',
      'paginate=""',
      'filter=""',
      'previous=""',
      'for arg in "$@"; do',
      '  if [[ "$1" == api && "$arg" == repos/* ]]; then key="$arg"; fi',
      '  if [[ "$previous" == --json ]]; then fields="$arg"; fi',
      '  if [[ "$arg" == --paginate ]]; then paginate=1; fi',
      '  if [[ "$previous" == --jq ]]; then filter="$arg"; fi',
      '  previous="$arg"',
      "done",
      "file=\"$GH_ANSWERS/$(printf '%s' \"$key\" | tr -c 'A-Za-z0-9._-' '_')\"",
      'if [[ -f "$file.fail" ]]; then cat "$file.fail" >&2; exit 1; fi',
      'if [[ -f "$file.json" && -n "$filter" ]]; then jq -r "$filter" "$file.json"; exit $?; fi',
      'if [[ -f "$file.json" ]]; then cat "$file.json"; exit 0; fi',
      'if [[ "$1" == release && "$2" == create ]]; then',
      '  body=""; generate=""; before=""',
      '  for arg in "$@"; do',
      '    if [[ "$before" == --notes-file && "$arg" == - ]]; then body=$(cat; printf x); body=${body%x}; fi',
      '    if [[ "$before" == --notes-file && "$arg" != - ]]; then body=$(cat "$arg"; printf x); body=${body%x}; fi',
      '    if [[ "$arg" == --generate-notes ]]; then generate=1; fi',
      '    before="$arg"',
      "  done",
      "  generated=\"$GH_ANSWERS/$(printf '%s' \"repos/$GITHUB_REPOSITORY/releases/generate-notes\" | tr -c 'A-Za-z0-9._-' '_')\"",
      '  if [[ -n "$generate" && -f "$generated.json" ]]; then body=$(jq -j .body "$generated.json"; printf x); body=${body%x}; fi',
      "  if (( $(printf '%s' \"$body\" | wc -c) > 125000 )); then",
      '    echo "HTTP 422: Validation Failed (https://api.github.com/repos/$GITHUB_REPOSITORY/releases)" >&2',
      '    echo "body is too long (maximum is 125000 characters)" >&2',
      "    exit 1",
      "  fi",
      '  printf \'%s\' "$body" >"$GH_NOTES"',
      "  exit 0",
      "fi",
      `if [[ -f "$file" && -n "$fields" ]]; then jq -c --arg fields "$fields" '($fields | split(",")) as $asked | with_entries(select(.key as $key | any($asked[]; . == $key)))' "$file" 2>/dev/null || cat "$file"; exit 0; fi`,
      'if [[ -f "$file" && -n "$paginate" && -f "$file.more" ]]; then cat "$file"; echo; cat "$file.more"; exit 0; fi',
      'if [[ -f "$file" ]]; then cat "$file"; exit 0; fi',
      'if [[ "$1" == api ]]; then echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi',
      "exit 0",
    ].join("\n"),
  )
  for (const [name, body] of Object.entries(tools)) writeTool(bin, name, body)
  const calls = path.join(run, "calls")
  const argv = path.join(run, "argv")
  const output = path.join(run, "output")
  const notes = path.join(run, "notes")
  writeFileSync(calls, "")
  writeFileSync(argv, "")
  writeFileSync(output, "")
  const result = Bun.spawnSync([bash, path.join(ROOT, script), ...args], {
    cwd: run,
    env: {
      PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      GH_TOKEN: "token",
      GITHUB_REPOSITORY: "o/r",
      GITHUB_OUTPUT: output,
      GH_CALLS: calls,
      GH_ARGV: argv,
      GH_NOTES: notes,
      GH_ANSWERS: dir,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const lines = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean)
  return {
    code: result.exitCode,
    out: result.stdout.toString(),
    err: result.stderr.toString(),
    calls: lines(calls),
    argv: argvOf(argv),
    notes: existsSync(notes) ? readFileSync(notes, "utf8") : undefined,
    outputs: Object.fromEntries(
      lines(output).map((line) => [
        line.slice(0, line.indexOf("=")),
        line.slice(line.indexOf("=") + 1),
      ]),
    ),
  }
}

const refusal = (
  result: { readonly code: number; readonly out: string },
  parts: ReadonlyArray<string>,
) => ({
  code: result.code,
  annotated: result.out.startsWith("::error"),
  missing: parts.filter((part) => !result.out.includes(part)),
})
const REFUSED = { code: 1, annotated: true, missing: [] }

describe("Validate Release in release.yml: the version is vX.Y.Z or vX.Y.Z-beta.N", () => {
  const SCRIPT = ".github/scripts/release/validate-semver.sh"

  it("is a beta by the same pattern in each script that reads one", () => {
    const betaPattern = (script: string): RegExp => {
      const found = /^readonly BETA_RE='(.+)'$/m.exec(readFileSync(path.join(ROOT, script), "utf8"))
      return new RegExp(found?.[1] ?? "(?!)")
    }
    const patterns = [SCRIPT, ...BETA_READERS].map(betaPattern)
    const versions = [
      "v0.36.0-beta.1",
      "v10.20.30-beta.123",
      "v1.0.0-beta.0",
      "v1.0.0-beta.01",
      "v1.0.0-beta",
      "v1.0.0-rc.1",
      "v1.0.0",
      "v01.0.0-beta.1",
      "v1.0.0-beta.1\n",
      "v1.0.0-beta.1-beta.1",
    ]
    for (const pattern of patterns)
      expect(versions.map((version) => pattern.test(version))).toEqual(
        versions.map((version) => patterns[0]!.test(version)),
      )
    expect(patterns[0]!.test("v0.36.0-beta.1")).toBe(true)
    expect(patterns[0]!.test("v1.0.0-rc.1")).toBe(false)
  })

  it("passes a version of the form vX.Y.Z", () => {
    for (const version of ["v0.35.1", "v1.0.0", "v10.20.30"])
      expect({ version, code: runScript(SCRIPT, [version]).code }).toEqual({ version, code: 0 })
  })

  it("passes a beta, vX.Y.Z-beta.N with N from 1, however many digits N has", () => {
    for (const version of [
      "v0.36.0-beta.1",
      "v1.0.0-beta.9",
      "v1.0.0-beta.10",
      "v10.20.30-beta.123",
    ])
      expect({ version, code: runScript(SCRIPT, [version]).code }).toEqual({ version, code: 0 })
  })

  it("refuses any other version, naming the input, its value and the forms it expects", () => {
    for (const version of [
      "v1.0.0-rc1",
      "v1.0.0-rc.1",
      "v1.0.0-alpha.1",
      "v1.0.0-Beta.1",
      "v1.0.0-beta",
      "v1.0.0-beta.",
      "v1.0.0-beta.0",
      "v1.0.0-beta.01",
      "v1.0.0-beta.-1",
      "v1.0.0-beta.1.2",
      "v1.0.0-beta.1-x",
      "v1.0.0-beta.1+build.1",
      "v1.0.0-beta1",
      "xv1.0.0-beta.1",
      "refs/tags/v1.0.0-beta.1",
      "xv1.0.0",
      "V1.0.0-beta.1",
      "1.0.0-beta.1",
      "v01.0.0-beta.1",
      "v1.0-beta.1",
      "v1.0.0+build.1",
      "1.0.0",
      "v1",
      "v01.0.0",
      "main",
    ])
      expect({
        version,
        ...refusal(runScript(SCRIPT, [version]), [
          `Input version is ${version}:`,
          "vX.Y.Z",
          "vX.Y.Z-beta.N",
        ]),
      }).toEqual({
        version,
        ...REFUSED,
      })
    expect(
      refusal(runScript(SCRIPT, [""]), ["Input version is '':", "vX.Y.Z", "vX.Y.Z-beta.N"]),
    ).toEqual(REFUSED)
  })

  it("refuses a beta with a line break after it, shown on one line so it can't start a workflow command", () => {
    const result = runScript(SCRIPT, ["v1.0.0-beta.1\n::set-output name=x::y"])
    expect(
      refusal(result, ["Input version is $'v1.0.0-beta.1\\n::set-output name=x::y':"]),
    ).toEqual(REFUSED)
    expect(result.out.split("\n").filter((line) => line.startsWith("::"))).toHaveLength(1)
  })

  it("refuses a beta with a line break before it, shown on one line", () => {
    const result = runScript(SCRIPT, ["\nv1.0.0-beta.1"])
    expect(refusal(result, ["Input version is $'\\nv1.0.0-beta.1':"])).toEqual(REFUSED)
    expect(result.out.split("\n").filter((line) => line.startsWith("::"))).toHaveLength(1)
  })
})

const SHA = "0123456789abcdef0123456789abcdef01234567"
const OTHER = "89abcdef0123456789abcdef0123456789abcdef"
const SAME_SHORT = `${SHA.slice(0, 7)}${OTHER.slice(7)}`
const NOT_A_SHA = [
  "main",
  OTHER.slice(0, 7),
  OTHER.toUpperCase(),
  OTHER.slice(0, 39),
  `${OTHER}0`,
  `${OTHER}/../x`,
]
const RELEASES = "repos/o/r/releases?per_page=100"

const release = (tag: string, state: "draft" | "published" | "prerelease", target = SHA) => ({
  tag_name: tag,
  draft: state === "draft",
  prerelease: state === "prerelease",
  target_commitish: target,
  html_url: `https://github.com/o/r/releases/${state === "draft" ? "untagged-1" : `tag/${tag}`}`,
})
const listing = (...releases: ReadonlyArray<ReturnType<typeof release>>): Answer => ({
  out: JSON.stringify(releases),
})

describe("Validate Release in release.yml: the inputs, the gates and the draft", () => {
  it("takes the version and the commit to release, both required, with no default", () => {
    const inputs = at(at(at(workflow, "on"), "workflow_dispatch"), "inputs")
    expect(
      Object.entries(isRecord(inputs) ? inputs : {}).map(([name, input]) => ({
        name,
        required: at(input, "required"),
        type: at(input, "type"),
        default: at(input, "default"),
      })),
    ).toEqual([
      { name: "version", required: true, type: "string", default: undefined },
      { name: "commit", required: true, type: "string", default: undefined },
    ])
  })

  it("tells whoever starts it that the version is vX.Y.Z or a beta, vX.Y.Z-beta.N", () => {
    const version = at(at(at(at(workflow, "on"), "workflow_dispatch"), "inputs"), "version")
    expect(at(version, "description")).toContain("vX.Y.Z (e.g. v1.0.2)")
    expect(at(version, "description")).toContain("vX.Y.Z-beta.N (e.g. v1.1.0-beta.1)")
  })

  it("runs one release of a version at a time, cancelling none, so two runs can't each create a draft", () => {
    expect(at(workflow, "concurrency")).toEqual({
      group: "release-${{ inputs.version }}",
      "cancel-in-progress": false,
    })
  })

  it("runs every gate on the inputs, in order, then creates the draft in its last step", () => {
    const gates = stepsOf("validate").flatMap((step) => {
      const run = at(step, "run")
      const found =
        typeof run === "string" ? /^\.github\/scripts\/release\/(\S+\.sh)\b/u.exec(run) : null
      return found === null ? [] : [{ script: found[1], env: at(step, "env") }]
    })
    expect(gates).toMatchObject([
      { script: "validate-semver.sh", env: { VERSION: "${{ inputs.version }}" } },
      {
        script: "enforce-commit-sha.sh",
        env: { COMMIT: "${{ inputs.commit }}", GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}" },
      },
      {
        script: "enforce-commit-on-main.sh",
        env: { COMMIT: "${{ inputs.commit }}", GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}" },
      },
      {
        script: "enforce-package-version.sh",
        env: {
          VERSION: "${{ inputs.version }}",
          COMMIT: "${{ inputs.commit }}",
          GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
        },
      },
      {
        script: "enforce-uptick.sh",
        env: { VERSION: "${{ inputs.version }}", GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}" },
      },
      {
        script: "enforce-ci-passed.sh",
        env: { COMMIT: "${{ inputs.commit }}", GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}" },
      },
      { script: "enforce-app-user-data.sh", env: { COMMIT: "${{ inputs.commit }}" } },
      {
        script: "create-draft.sh",
        env: {
          VERSION: "${{ inputs.version }}",
          COMMIT: "${{ inputs.commit }}",
          PREVIOUS: "${{ steps.uptick.outputs.previous }}",
        },
      },
    ])
    expect(
      stepsOf("validate").find((step) => String(at(step, "run")).includes("enforce-uptick.sh")),
    ).toMatchObject({ id: "uptick" })
    expect(gates.length).toBe(stepsOf("validate").length - 1)
  })

  it("creates a release in that step alone, so a refused run leaves no draft behind", () => {
    const dir = path.join(ROOT, ".github/scripts/release")
    const creating = readdirSync(dir).filter((file) =>
      readFileSync(path.join(dir, file), "utf8").includes("gh release create"),
    )
    expect(creating).toEqual(["create-draft.sh"])
    expect(JSON.stringify(workflow)).not.toContain("release create")
  })

  it("hands every later job the version and the commit it passed", () => {
    expect(at(at(jobs, "validate"), "outputs")).toEqual({
      version: "${{ inputs.version }}",
      commit: "${{ inputs.commit }}",
    })
    const checkouts = ["build-macos", "build-linux", "build-windows", "upload-assets"].map(
      (job) => ({
        job,
        ref: at(
          at(
            stepsOf(job).find((step) => String(at(step, "uses")).startsWith("actions/checkout@")),
            "with",
          ),
          "ref",
        ),
      }),
    )
    expect(checkouts).toEqual(
      checkouts.map(({ job }) => ({ job, ref: "${{ needs.validate.outputs.commit }}" })),
    )
  })
})

describe("Validate Release in release.yml: the commit is a full SHA of a commit in this repository", () => {
  const SCRIPT = ".github/scripts/release/enforce-commit-sha.sh"
  const COMMITS = `repos/o/r/commits/${SHA}`

  it("passes a full SHA that GitHub finds in the repository", () => {
    const { code, calls } = runScript(SCRIPT, [SHA], {}, { [COMMITS]: { out: `{"sha":"${SHA}"}` } })
    expect({ code, calls }).toEqual({ code: 0, calls: [`api ${COMMITS}`] })
  })

  it("refuses a full SHA that isn't a commit in the repository, with what GitHub answered", () => {
    const answer = `gh: No commit found for SHA: ${SHA} (HTTP 422)`
    expect(
      refusal(runScript(SCRIPT, [SHA], {}, { [COMMITS]: { fail: answer } }), [
        `Input commit is ${SHA}:`,
        "a commit in o/r",
        answer,
      ]),
    ).toEqual(REFUSED)
  })

  it("refuses a branch name or a short SHA, naming the input, its value and what it expects", () => {
    for (const commit of ["main", SHA.slice(0, 9), SHA.toUpperCase(), `${SHA}0`])
      expect({
        commit,
        ...refusal(runScript(SCRIPT, [commit]), [
          `Input commit is ${commit}:`,
          "the full 40-character SHA",
        ]),
      }).toEqual({ commit, ...REFUSED })
    expect(
      refusal(runScript(SCRIPT, [""]), ["Input commit is '':", "the full 40-character SHA"]),
    ).toEqual(REFUSED)
  })
})

describe("Validate Release in release.yml: each script that reads GitHub at the commit, run alone", () => {
  const SCRIPTS: Readonly<Record<string, (commit: string) => ReadonlyArray<string>>> = {
    "enforce-commit-sha.sh": (commit) => [commit],
    "enforce-commit-on-main.sh": (commit) => [commit],
    "enforce-ci-passed.sh": (commit) => [commit],
    "enforce-app-user-data.sh": (commit) => [commit],
    "enforce-package-version.sh": (commit) => ["v0.35.1", commit],
  }
  const MALFORMED: ReadonlyArray<readonly [string, string]> = [
    ["abc/../../releases", "abc/../../releases"],
    [SHA.toUpperCase(), SHA.toUpperCase()],
    [SHA.slice(0, 39), SHA.slice(0, 39)],
    [`${SHA}0`, `${SHA}0`],
    [`${SHA}/../x`, `${SHA}/../x`],
    [`${SHA}\n`, `$'${SHA}\\n'`],
    ["", "''"],
  ]

  for (const [script, args] of Object.entries(SCRIPTS))
    it(`${script} refuses a commit that isn't a full lowercase SHA before it calls gh`, () => {
      const results = MALFORMED.map(([commit, shown]) => {
        const result = runScript(`.github/scripts/release/${script}`, args(commit))
        return {
          commit,
          ...refusal(result, [`Input commit is ${shown}:`, "the full 40-character SHA"]),
          calls: result.calls,
        }
      })
      expect(results).toEqual(MALFORMED.map(([commit]) => ({ commit, ...REFUSED, calls: [] })))
    })
})

describe("Validate Release in release.yml: the commit is on main", () => {
  const SCRIPT = ".github/scripts/release/enforce-commit-on-main.sh"
  const COMPARE = `repos/o/r/compare/${SHA}...main?per_page=1`
  const onMain = (answer: Answer) => runScript(SCRIPT, [SHA], {}, { [COMPARE]: answer })
  const status = (value: string): Answer => ({ out: JSON.stringify({ status: value }) })

  it("passes a commit main is at or ahead of, as GitHub compares them", () => {
    for (const value of ["identical", "ahead"]) {
      const { code, calls } = onMain(status(value))
      expect({ value, code, calls }).toEqual({ value, code: 0, calls: [`api ${COMPARE}`] })
    }
  })

  it("refuses a commit main doesn't hold, naming the input, its value and how main compares", () => {
    for (const value of ["behind", "diverged", "unrelated"])
      expect({
        value,
        ...refusal(onMain(status(value)), [`Input commit is ${SHA}:`, "on main", value]),
      }).toEqual({ value, ...REFUSED })
  })

  it("refuses when GitHub can't compare them", () => {
    expect(
      refusal(onMain({ fail: "gh: Not Found (HTTP 404)" }), [
        `Input commit is ${SHA}:`,
        "on main",
        "could not compare",
      ]),
    ).toEqual(REFUSED)
  })
})

describe("Validate Release in release.yml: package.json's version at the commit is the version", () => {
  const SCRIPT = ".github/scripts/release/enforce-package-version.sh"
  const PACKAGE = `repos/o/r/contents/package.json?ref=${SHA}`
  const withVersion = (version: string, answer: Answer) =>
    runScript(SCRIPT, [version, SHA], {}, { [PACKAGE]: answer })
  const packageJson = (version: string): Answer => ({
    out: `${JSON.stringify({ name: "runbooks", version, private: true }, null, 2)}\n`,
  })

  it("passes when package.json's version at the commit is the version without its v", () => {
    const { code, calls } = withVersion("v0.35.1", packageJson("0.35.1"))
    expect({ code, calls }).toEqual({
      code: 0,
      calls: [`api -H Accept: application/vnd.github.raw ${PACKAGE}`],
    })
  })

  it("refuses another version, naming the input, its value, package.json's version and the one expected", () => {
    expect(
      refusal(withVersion("v0.36.0", packageJson("0.35.0")), [
        `Input version is v0.36.0`,
        `package.json's version at ${SHA} is 0.35.0`,
        "expected 0.36.0",
      ]),
    ).toEqual(REFUSED)
  })

  it("refuses a package.json version that only starts with the version", () => {
    expect(
      refusal(withVersion("v0.35.1", packageJson("0.35.10")), [
        "Input version is v0.35.1",
        "is 0.35.10",
        "expected 0.35.1",
      ]),
    ).toEqual(REFUSED)
  })

  it("refuses a pre-release of the version in package.json", () => {
    expect(
      refusal(withVersion("v0.35.1", packageJson("0.35.1-rc.1")), [
        "Input version is v0.35.1",
        "is 0.35.1-rc.1",
        "expected 0.35.1",
      ]),
    ).toEqual(REFUSED)
  })

  it("passes a beta when package.json's version at the commit is the version without its v, suffix included", () => {
    const { code, calls } = withVersion("v0.36.0-beta.1", packageJson("0.36.0-beta.1"))
    expect({ code, calls }).toEqual({
      code: 0,
      calls: [`api -H Accept: application/vnd.github.raw ${PACKAGE}`],
    })
  })

  it("refuses a beta when package.json's version is the release without its suffix, another beta, or only starts with the beta's", () => {
    for (const found of ["0.36.0", "0.36.0-beta.2", "0.36.0-beta.10", "0.36.0-rc.1", "0.35.0"])
      expect({
        found,
        ...refusal(withVersion("v0.36.0-beta.1", packageJson(found)), [
          "Input version is v0.36.0-beta.1",
          `package.json's version at ${SHA} is ${found}`,
          "expected 0.36.0-beta.1",
        ]),
      }).toEqual({ found, ...REFUSED })
  })

  it("refuses a release when package.json's version is a beta of it", () => {
    expect(
      refusal(withVersion("v0.36.0", packageJson("0.36.0-beta.1")), [
        "Input version is v0.36.0",
        "is 0.36.0-beta.1",
        "expected 0.36.0",
      ]),
    ).toEqual(REFUSED)
  })

  it("refuses when it can't read package.json at the commit, or package.json has no version", () => {
    for (const answer of [{ fail: "gh: Not Found (HTTP 404)" }, { out: "{}" }, { out: "not json" }])
      expect({
        answer,
        ...refusal(withVersion("v0.36.0", answer), [
          "Input version is v0.36.0",
          `package.json at ${SHA}`,
        ]),
      }).toEqual({ answer, ...REFUSED })
  })
})

describe("Validate Release in release.yml: the version is an uptick from the published releases", () => {
  const SCRIPT = ".github/scripts/release/enforce-uptick.sh"
  const tags = (version: string) =>
    `repos/o/r/git/matching-refs/tags/${version.replace(/-beta\.\d+$/u, "")}`
  /** The releases as GitHub lists them, newest first: v0.9.0 is the newest, v0.35.0 the highest. */
  const PUBLISHED = [
    release("v0.9.0", "published"),
    release("v0.50.0", "draft"),
    release("v0.40.0", "prerelease"),
    release("v0.35.0", "published"),
    release("beta-v1.0.0", "published"),
    release("v0.36.0-rc1", "published"),
    release("v0.34.0", "published"),
  ]
  const uptick = (
    version: string,
    releases: ReadonlyArray<ReturnType<typeof release>> = PUBLISHED,
    refs: ReadonlyArray<string> = [],
  ) =>
    runScript(
      SCRIPT,
      [version],
      {},
      {
        [RELEASES]: listing(...releases),
        [tags(version)]: { out: JSON.stringify(refs.map((ref) => ({ ref }))) },
      },
    )

  it("passes the next patch, minor or major of the highest published vX.Y.Z release by semver, and hands on its tag", () => {
    for (const version of ["v0.35.1", "v0.36.0", "v1.0.0"]) {
      const { code, outputs } = uptick(version)
      expect({ version, code, outputs }).toEqual({
        version,
        code: 0,
        outputs: { previous: "v0.35.0" },
      })
    }
  })

  it("refuses any other version, naming the input, its value, the highest published release and the three it allows", () => {
    for (const version of [
      "v0.34.9",
      "v0.37.0",
      "v0.35.2",
      "v0.10.0",
      "v0.41.0",
      "v0.51.0",
      "v2.0.0",
    ])
      expect({
        version,
        ...refusal(uptick(version), [
          `Input version is ${version}:`,
          "v0.35.0",
          "v0.35.1, v0.36.0 or v1.0.0",
        ]),
      }).toEqual({ version, ...REFUSED })
  })

  it("passes over a draft of the version, which a rerun reuses", () => {
    expect(uptick("v0.35.1", [...PUBLISHED, release("v0.35.1", "draft")]).code).toBe(0)
  })

  it("reads every page of the listing when gh prints each page's array in turn", () => {
    const pages: Answer = {
      pages: [JSON.stringify(PUBLISHED.slice(0, 1)), JSON.stringify(PUBLISHED.slice(1))],
    }
    const { code, outputs } = runScript(
      SCRIPT,
      ["v0.36.0"],
      {},
      { [RELEASES]: pages, [tags("v0.36.0")]: { out: "[]" } },
    )
    expect({ code, outputs }).toEqual({ code: 0, outputs: { previous: "v0.35.0" } })
  })

  it("refuses a version with a published release or a tag, naming it", () => {
    const published = uptick("v0.35.0")
    expect(refusal(published, ["Input version is v0.35.0:", "already published"])).toEqual(REFUSED)
    const prerelease = uptick("v0.35.1", [...PUBLISHED, release("v0.35.1", "prerelease")])
    expect(refusal(prerelease, ["Input version is v0.35.1:", "already published"])).toEqual(REFUSED)
    const tagged = uptick("v0.35.1", PUBLISHED, ["refs/tags/v0.35.1"])
    expect(refusal(tagged, ["Input version is v0.35.1:", "tag v0.35.1 already exists"])).toEqual(
      REFUSED,
    )
    expect(uptick("v0.35.1", PUBLISHED, ["refs/tags/v0.35.10"]).code).toBe(0)
  })

  it("refuses when no vX.Y.Z release is published, saying so", () => {
    const none = uptick("v0.35.1", [
      release("v0.35.0", "draft"),
      release("v0.34.0", "prerelease"),
      release("beta-v0.10.0", "published"),
    ])
    expect(refusal(none, ["Input version is v0.35.1:", "no published vX.Y.Z release"])).toEqual(
      REFUSED,
    )
  })

  it("refuses when GitHub can't list the releases or the tags", () => {
    const unlisted = runScript(
      SCRIPT,
      ["v0.35.1"],
      {},
      { [RELEASES]: { fail: "gh: HTTP 502" }, [tags("v0.35.1")]: { out: "[]" } },
    )
    expect(
      refusal(unlisted, [
        "Input version is v0.35.1:",
        "the published releases of o/r, but GitHub could not list them",
      ]),
    ).toEqual(REFUSED)
    const untagged = runScript(
      SCRIPT,
      ["v0.35.1"],
      {},
      { [RELEASES]: listing(...PUBLISHED), [tags("v0.35.1")]: { fail: "gh: HTTP 502" } },
    )
    expect(
      refusal(untagged, ["Input version is v0.35.1:", "could not list the tags of o/r"]),
    ).toEqual(REFUSED)
  })
  describe("a beta, vX.Y.Z-beta.N", () => {
    const betas = (base: string, ...numbers: ReadonlyArray<number>) =>
      numbers.map((n) => release(`${base}-beta.${n}`, "prerelease"))

    it("passes the first beta of the next patch, minor or major release, handing on the highest release as where its notes start", () => {
      for (const version of ["v0.35.1-beta.1", "v0.36.0-beta.1", "v1.0.0-beta.1"]) {
        const { code, outputs } = uptick(version)
        expect({ version, code, outputs }).toEqual({
          version,
          code: 0,
          outputs: { previous: "v0.35.0" },
        })
      }
    })

    it("passes the next beta of a version, with its notes starting from the highest published beta", () => {
      const result = uptick("v0.36.0-beta.2", [...PUBLISHED, ...betas("v0.36.0", 1)])
      expect({ code: result.code, outputs: result.outputs }).toEqual({
        code: 0,
        outputs: { previous: "v0.36.0-beta.1" },
      })
    })

    it("counts N as a number: beta.11 follows beta.10, whichever order GitHub lists them in", () => {
      const listed = [...PUBLISHED, ...betas("v0.36.0", 9, 2, 10, 3, 1, 4, 5, 6, 8, 7)]
      const next = uptick("v0.36.0-beta.11", listed)
      expect({ code: next.code, outputs: next.outputs }).toEqual({
        code: 0,
        outputs: { previous: "v0.36.0-beta.10" },
      })
      expect(
        refusal(uptick("v0.36.0-beta.10", listed), [
          "Input version is v0.36.0-beta.10:",
          "already published",
        ]),
      ).toEqual(REFUSED)
      expect(
        refusal(uptick("v0.36.0-beta.9", [...PUBLISHED, ...betas("v0.36.0", 9, 10)]), [
          "already published",
        ]),
      ).toEqual(REFUSED)
    })

    it("refuses a beta that isn't the next one, saying which it is", () => {
      const first = uptick("v0.36.0-beta.2")
      expect({
        ...refusal(first, [
          "Input version is v0.36.0-beta.2:",
          "expected v0.36.0-beta.1, the first beta of v0.36.0",
        ]),
        outputs: first.outputs,
      }).toEqual({ ...REFUSED, outputs: {} })
      const skipped = uptick("v0.36.0-beta.4", [...PUBLISHED, ...betas("v0.36.0", 1, 2)])
      expect({
        ...refusal(skipped, [
          "Input version is v0.36.0-beta.4:",
          "expected v0.36.0-beta.3, the next beta of v0.36.0, after its highest published beta, v0.36.0-beta.2",
        ]),
        outputs: skipped.outputs,
      }).toEqual({ ...REFUSED, outputs: {} })
      const behind = uptick("v0.36.0-beta.1", [...PUBLISHED, ...betas("v0.36.0", 2)])
      expect(
        refusal(behind, ["Input version is v0.36.0-beta.1:", "expected v0.36.0-beta.3"]),
      ).toEqual(REFUSED)
    })

    it("numbers the betas of each version on its own", () => {
      const listed = [...PUBLISHED, ...betas("v0.36.0", 1, 2, 3)]
      expect(uptick("v1.0.0-beta.1", listed).code).toBe(0)
      expect(uptick("v0.35.1-beta.1", listed).code).toBe(0)
      expect(
        refusal(uptick("v1.0.0-beta.4", listed), ["expected v1.0.0-beta.1, the first beta"]),
      ).toEqual(REFUSED)
    })

    it("counts a published beta that isn't marked as a pre-release, and a draft of one it doesn't", () => {
      const listed = [
        ...PUBLISHED,
        release("v0.36.0-beta.1", "published"),
        release("v0.36.0-beta.2", "draft"),
        release("v0.36.0-beta.7", "draft"),
      ]
      const { code, outputs } = uptick("v0.36.0-beta.2", listed)
      expect({ code, outputs }).toEqual({ code: 0, outputs: { previous: "v0.36.0-beta.1" } })
      expect(refusal(uptick("v0.36.0-beta.3", listed), ["expected v0.36.0-beta.2"])).toEqual(
        REFUSED,
      )
    })

    it("starts a beta's notes from the highest published release by semver, whichever was published last", () => {
      const listed = [...PUBLISHED, ...betas("v1.0.0", 1), ...betas("v0.36.0", 1)]
      const { code, outputs } = uptick("v0.36.0-beta.2", listed)
      expect({ code, outputs }).toEqual({ code: 0, outputs: { previous: "v1.0.0-beta.1" } })
    })

    it("refuses a beta of a version that isn't the next patch, minor or major of the highest release, however many betas it has", () => {
      const listed = [...PUBLISHED, ...betas("v0.36.0", 1, 2)]
      for (const version of [
        "v0.34.9-beta.1",
        "v0.37.0-beta.1",
        "v0.35.2-beta.1",
        "v0.10.0-beta.1",
        "v0.41.0-beta.1",
        "v0.51.0-beta.1",
        "v2.0.0-beta.1",
      ]) {
        const result = uptick(version, listed)
        expect({
          version,
          ...refusal(result, [
            `Input version is ${version}:`,
            "expected a beta of the next patch, minor or major of v0.35.0",
            "v0.35.1, v0.36.0 or v1.0.0",
          ]),
          outputs: result.outputs,
        }).toEqual({ version, ...REFUSED, outputs: {} })
      }
    })

    it("refuses a beta of a version that is already published as a release, naming it", () => {
      for (const version of ["v0.35.0-beta.1", "v0.34.0-beta.1"])
        expect({
          version,
          ...refusal(uptick(version), [
            `Input version is ${version}:`,
            `expected a beta of a version with no published release, but ${version.replace("-beta.1", "")} is already published`,
          ]),
        }).toEqual({ version, ...REFUSED })
      const prerelease = uptick("v0.36.0-beta.1", [...PUBLISHED, release("v0.36.0", "prerelease")])
      expect(
        refusal(prerelease, ["Input version is v0.36.0-beta.1:", "v0.36.0 is already published"]),
      ).toEqual(REFUSED)
    })

    it("refuses a beta of a version that is tagged as a release, naming the tag", () => {
      const tagged = uptick("v0.36.0-beta.1", PUBLISHED, ["refs/tags/v0.36.0"])
      expect(
        refusal(tagged, [
          "Input version is v0.36.0-beta.1:",
          "expected a beta of a version with no tag, but tag v0.36.0 already exists",
        ]),
      ).toEqual(REFUSED)
    })

    it("refuses a beta with a published release or a tag, naming it, and passes over a draft of it", () => {
      const published = uptick("v0.36.0-beta.1", [...PUBLISHED, ...betas("v0.36.0", 1)])
      expect(refusal(published, ["Input version is v0.36.0-beta.1:", "already published"])).toEqual(
        REFUSED,
      )
      const tagged = uptick("v0.36.0-beta.1", PUBLISHED, ["refs/tags/v0.36.0-beta.1"])
      expect(
        refusal(tagged, ["Input version is v0.36.0-beta.1:", "tag v0.36.0-beta.1 already exists"]),
      ).toEqual(REFUSED)
      expect(
        uptick("v0.36.0-beta.1", [...PUBLISHED, release("v0.36.0-beta.1", "draft")]).code,
      ).toBe(0)
    })

    it("tells a beta's tag from the tags that only start with it or with its version", () => {
      const refs = [
        "refs/tags/v0.36.0-beta.10",
        "refs/tags/v0.36.0-beta.11",
        "refs/tags/v0.36.00",
        "refs/tags/v0.36.01",
      ]
      expect(uptick("v0.36.0-beta.1", PUBLISHED, refs).code).toBe(0)
    })

    it("reads every page of the releases and of the tags", () => {
      const result = runScript(
        SCRIPT,
        ["v0.36.0-beta.3"],
        {},
        {
          [RELEASES]: {
            pages: [
              JSON.stringify([...betas("v0.36.0", 2), release("v0.35.0", "published")]),
              JSON.stringify(betas("v0.36.0", 1)),
            ],
          },
          [tags("v0.36.0")]: {
            pages: [JSON.stringify([{ ref: "refs/tags/v0.36.0-beta.1" }]), "[]"],
          },
        },
      )
      expect({ code: result.code, outputs: result.outputs }).toEqual({
        code: 0,
        outputs: { previous: "v0.36.0-beta.2" },
      })
      const tagged = runScript(
        SCRIPT,
        ["v0.36.0-beta.3"],
        {},
        {
          [RELEASES]: listing(release("v0.35.0", "published"), ...betas("v0.36.0", 1, 2)),
          [tags("v0.36.0")]: {
            pages: [
              JSON.stringify([{ ref: "refs/tags/v0.36.0-beta.1" }]),
              '[{"ref":"refs/tags/v0.36.0-beta.3"}]',
            ],
          },
        },
      )
      expect(refusal(tagged, ["tag v0.36.0-beta.3 already exists"])).toEqual(REFUSED)
    })

    it("refuses when no vX.Y.Z release is published, though betas are, and when GitHub can't list the releases or the tags", () => {
      const none = uptick("v0.36.0-beta.2", betas("v0.36.0", 1))
      expect(
        refusal(none, ["Input version is v0.36.0-beta.2:", "no published vX.Y.Z release"]),
      ).toEqual(REFUSED)
      const unlisted = runScript(
        SCRIPT,
        ["v0.36.0-beta.1"],
        {},
        { [RELEASES]: { fail: "gh: HTTP 502" }, [tags("v0.36.0")]: { out: "[]" } },
      )
      expect(
        refusal(unlisted, ["Input version is v0.36.0-beta.1:", "but GitHub could not list them"]),
      ).toEqual(REFUSED)
      const untagged = runScript(
        SCRIPT,
        ["v0.36.0-beta.1"],
        {},
        { [RELEASES]: listing(...PUBLISHED), [tags("v0.36.0")]: { fail: "gh: HTTP 502" } },
      )
      expect(
        refusal(untagged, ["Input version is v0.36.0-beta.1:", "could not list the tags of o/r"]),
      ).toEqual(REFUSED)
    })
  })

  describe("a release after betas", () => {
    const betas = (base: string, ...numbers: ReadonlyArray<number>) =>
      numbers.map((n) => release(`${base}-beta.${n}`, "prerelease"))

    it("is the next patch, minor or major of the highest release, which no beta raises, and starts its notes from that release", () => {
      const listed = [...betas("v1.0.0", 1), ...betas("v0.36.0", 1, 2), ...PUBLISHED]
      for (const version of ["v0.35.1", "v0.36.0", "v1.0.0"]) {
        const { code, outputs } = uptick(version, listed)
        expect({ version, code, outputs }).toEqual({
          version,
          code: 0,
          outputs: { previous: "v0.35.0" },
        })
      }
      expect(
        refusal(uptick("v0.37.0", listed), [
          "Input version is v0.37.0:",
          "expected the next patch, minor or major of v0.35.0",
          "v0.35.1, v0.36.0 or v1.0.0",
        ]),
      ).toEqual(REFUSED)
    })

    it("passes with betas of it published or tagged, and a beta published without its pre-release mark counts for no release", () => {
      const listed = [...PUBLISHED, release("v0.36.0-beta.1", "published"), ...betas("v0.36.0", 2)]
      const refs = ["refs/tags/v0.36.0-beta.1", "refs/tags/v0.36.0-beta.2"]
      const { code, outputs } = uptick("v0.36.0", listed, refs)
      expect({ code, outputs }).toEqual({ code: 0, outputs: { previous: "v0.35.0" } })
    })

    it("still refuses a release that is published or tagged", () => {
      const listed = [...PUBLISHED, ...betas("v0.36.0", 1)]
      expect(
        refusal(uptick("v0.35.0", listed), ["Input version is v0.35.0:", "already published"]),
      ).toEqual(REFUSED)
      expect(
        refusal(uptick("v0.36.0", listed, ["refs/tags/v0.36.0"]), [
          "Input version is v0.36.0:",
          "tag v0.36.0 already exists",
        ]),
      ).toEqual(REFUSED)
    })
  })
})

describe("Validate Release in release.yml: CI passed at the commit", () => {
  const SCRIPT = ".github/scripts/release/enforce-ci-passed.sh"
  const RUNS = `repos/o/r/actions/workflows/test.yml/runs?head_sha=${SHA}&event=push&branch=main&per_page=100`
  const ciRun = (id: number, status: string, conclusion: string | null) => ({
    id,
    head_sha: SHA,
    event: "push",
    head_branch: "main",
    status,
    conclusion,
    html_url: `https://github.com/o/r/actions/runs/${id}`,
  })
  const ci = (...runs: ReadonlyArray<ReturnType<typeof ciRun>>) =>
    runScript(
      SCRIPT,
      [SHA],
      {},
      {
        [RUNS]: { out: JSON.stringify({ total_count: runs.length, workflow_runs: runs }) },
      },
    )

  it("reads the runs of the workflow named CI, which is a file under .github/workflows", () => {
    const named = /^readonly CI_WORKFLOW="([^"]+)"$/m.exec(
      readFileSync(path.join(ROOT, SCRIPT), "utf8"),
    )
    const file = path.join(ROOT, ".github/workflows", named?.[1] ?? "")
    expect(named).not.toBeNull()
    expect(at(Bun.YAML.parse(readFileSync(file, "utf8")), "name")).toBe("CI")
    expect(RUNS).toContain(`/workflows/${named?.[1]}/runs`)
  })

  it("passes when CI has a run for the commit, on a push to main, that concluded success", () => {
    const { code, calls } = ci(ciRun(1, "completed", "failure"), ciRun(2, "completed", "success"))
    expect({ code, calls }).toEqual({ code: 0, calls: [`api --paginate ${RUNS}`] })
  })

  it("refuses when no such run concluded success, naming the input, its value and each run", () => {
    expect(
      refusal(ci(), [`Input commit is ${SHA}:`, "test.yml", "push to main", "no run"]),
    ).toEqual(REFUSED)
    expect(
      refusal(ci(ciRun(3, "completed", "failure"), ciRun(4, "in_progress", null)), [
        `Input commit is ${SHA}:`,
        "concluded success",
        "failure (https://github.com/o/r/actions/runs/3)",
        "in_progress (https://github.com/o/r/actions/runs/4)",
      ]),
    ).toEqual(REFUSED)
  })

  it("refuses when GitHub can't list CI's runs", () => {
    expect(
      refusal(runScript(SCRIPT, [SHA], {}, { [RUNS]: { fail: "gh: HTTP 403" } }), [
        `Input commit is ${SHA}:`,
        "could not list",
      ]),
    ).toEqual(REFUSED)
  })
})

describe("Validate Release in release.yml: create the draft, or reuse it on a rerun", () => {
  const SCRIPT = ".github/scripts/release/create-draft.sh"
  const GENERATE = "repos/o/r/releases/generate-notes"
  /** A UTF-8 locale this machine has: `C.utf8` on the Ubuntu runner, `en_US.UTF-8` on a Mac. */
  const UTF8_LOCALE = Bun.spawnSync(["locale", "-a"])
    .stdout.toString()
    .split("\n")
    .find((name) => /^(C|en_US)\.utf-?8$/iu.test(name))
  const LIMIT = 125_000
  const GENERATED =
    "## What's Changed\n* Add a block (#1)\n* Fix a crash (#2)\n\n**Full Changelog**: https://github.com/o/r/compare/v0.35.0...v0.35.1"
  const notesAs = (body: string): Answer => ({ json: JSON.stringify({ name: "A name", body }) })
  const createIn = (
    env: Readonly<Record<string, string>>,
    notes: Answer,
    ...releases: ReadonlyArray<ReturnType<typeof release>>
  ) =>
    runScript(
      SCRIPT,
      [],
      { VERSION: "v0.35.1", COMMIT: SHA, PREVIOUS: "v0.35.0", ...env },
      { [RELEASES]: listing(...releases), [GENERATE]: notes },
    )
  const createWith = (notes: Answer, ...releases: ReadonlyArray<ReturnType<typeof release>>) =>
    createIn({}, notes, ...releases)
  const create = (...releases: ReadonlyArray<ReturnType<typeof release>>) =>
    createWith(notesAs(GENERATED), ...releases)
  const created = (calls: ReadonlyArray<string>) =>
    calls.filter((call) => call.startsWith("release create"))
  const generating = (argv: ReadonlyArray<ReadonlyArray<string>>) =>
    argv.filter((args) => args.includes(GENERATE))
  const fieldsOf = (args: ReadonlyArray<string>) =>
    args.filter((_, index) => args[index - 1] === "-f").sort()
  const warnings = (out: string) => out.split("\n").filter((line) => line.startsWith("::warning"))
  const TOO_LONG = Array.from({ length: 9000 }, (_, index) => `* Add a thing (#${index})`).join(
    "\n",
  )

  it("creates a draft of the version, pinned to the commit and titled with the version, with GitHub's generated notes since the previous tag, without their trailing line breaks, when they fit a release body", () => {
    const { code, out, notes, argv, calls } = create(release("v0.35.0", "published", OTHER))
    expect({
      code,
      notes,
      generated: generating(argv).map(fieldsOf),
      created: created(calls),
      says: out.includes("GitHub's generated notes since v0.35.0"),
      warnings: warnings(out),
    }).toEqual({
      code: 0,
      notes: GENERATED,
      generated: [["previous_tag_name=v0.35.0", `tag_name=v0.35.1`, `target_commitish=${SHA}`]],
      created: [`release create v0.35.1 --draft --target ${SHA} --title v0.35.1 --notes-file -`],
      says: true,
      warnings: [],
    })
  })

  it("leaves the line breaks at the end of the generated notes out of the body, which gh prints one after", () => {
    const { code, notes } = createWith(notesAs(`${GENERATED}\n\n`))
    expect({ code, notes }).toEqual({ code: 0, notes: GENERATED })
  })

  it("creates the draft with a short body that links the changes when the generated notes are too long for a release", () => {
    const size = Buffer.byteLength(TOO_LONG)
    expect(size).toBeGreaterThan(LIMIT)
    const { code, out, notes, calls } = createWith(notesAs(TOO_LONG))
    const body = notes ?? ""
    expect({
      code,
      created: created(calls),
      missing: [
        "GitHub's generated list of changes since v0.35.0 is too long",
        `${size} bytes`,
        `${LIMIT} characters`,
        "https://github.com/o/r/compare/v0.35.0...v0.35.1",
      ].filter((part) => !body.includes(part)),
      short: body.length < 500,
      keeps: body.includes("Add a thing"),
      warned: warnings(out).map((line) => line.includes(`${size} bytes`)),
    }).toEqual({
      code: 0,
      created: [`release create v0.35.1 --draft --target ${SHA} --title v0.35.1 --notes-file -`],
      missing: [],
      short: true,
      keeps: false,
      warned: [true],
    })
  })

  it("keeps notes of exactly the limit and falls back for one byte more", () => {
    const results = [LIMIT, LIMIT + 1].map((size) => {
      const text = "x".repeat(size)
      const { code, out, notes } = createWith(notesAs(text))
      return {
        size,
        code,
        kept: notes === text,
        fellBack: (notes ?? "").includes(`${size} bytes`),
        warned: warnings(out).length,
      }
    })
    expect(results).toEqual([
      { size: LIMIT, code: 0, kept: true, fellBack: false, warned: 0 },
      { size: LIMIT + 1, code: 0, kept: false, fellBack: true, warned: 1 },
    ])
  })

  it("runs the next test in a locale where bash and wc count a character that takes two bytes as one", () => {
    const counts = Bun.spawnSync(
      [
        "bash",
        "-c",
        'x=é; echo "${#x} $(printf %s "$x" | wc -m | tr -d " ") $(printf %s "$x" | wc -c | tr -d " ")"',
      ],
      { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: UTF8_LOCALE ?? "" } },
    )
    expect({ locale: UTF8_LOCALE !== undefined, counts: counts.stdout.toString().trim() }).toEqual({
      locale: true,
      counts: "1 1 2",
    })
  })

  it("counts bytes, so notes of fewer characters than the limit but more bytes fall back", () => {
    const results = [62_500, 62_501].map((characters) => {
      const text = "é".repeat(characters)
      const { code, notes } = createIn({ LC_ALL: UTF8_LOCALE ?? "" }, notesAs(text))
      return {
        characters,
        underInCharacters: text.length <= LIMIT,
        code,
        kept: notes === text,
        fellBack: (notes ?? "").includes(`${Buffer.byteLength(text)} bytes`),
      }
    })
    expect(results).toEqual([
      { characters: 62_500, underInCharacters: true, code: 0, kept: true, fellBack: false },
      { characters: 62_501, underInCharacters: true, code: 0, kept: false, fellBack: true },
    ])
  })

  it("refuses when GitHub can't generate the notes, naming the version and the tag, creating nothing", () => {
    const result = createWith({ fail: "gh: HTTP 502" })
    expect({
      ...refusal(result, [
        "Could not generate the release notes of v0.35.1 since v0.35.0",
        "so the draft was not created",
        "Run the workflow again",
      ]),
      created: created(result.calls),
    }).toEqual({ ...REFUSED, created: [] })
  })

  it("fails when GitHub refuses the draft, and doesn't say it was created", () => {
    const result = runScript(
      SCRIPT,
      [],
      { VERSION: "v0.35.1", COMMIT: SHA, PREVIOUS: "v0.35.0" },
      {
        [RELEASES]: listing(),
        [GENERATE]: notesAs(GENERATED),
        "release create": { fail: "HTTP 422: Validation Failed" },
      },
    )
    expect({
      code: result.code,
      created: created(result.calls),
      says: result.out.includes("Created the draft release"),
    }).toEqual({
      code: 1,
      created: [`release create v0.35.1 --draft --target ${SHA} --title v0.35.1 --notes-file -`],
      says: false,
    })
  })

  it("asks GitHub for no notes when it reuses a draft or refuses", () => {
    const results = [
      create(release("v0.35.1", "draft")),
      create(release("v0.35.1", "draft", OTHER)),
      create(release("v0.35.1", "published")),
      create(release("v0.35.1", "draft"), release("v0.35.1", "draft")),
    ].map(({ argv }) => generating(argv))
    expect(results).toEqual([[], [], [], []])
  })

  it("reuses the version's draft when it targets the commit, so a failed build can run again", () => {
    const { code, out, calls } = create(release("v0.35.1", "draft"))
    expect({ code, created: created(calls), says: out.includes(SHA) }).toEqual({
      code: 0,
      created: [],
      says: true,
    })
  })

  it("reads every page of the listing when gh prints each page's array in turn", () => {
    const pages: Answer = {
      pages: [
        JSON.stringify([release("v0.35.0", "published")]),
        JSON.stringify([release("v0.35.1", "draft", OTHER)]),
      ],
    }
    const result = runScript(
      SCRIPT,
      [],
      { VERSION: "v0.35.1", COMMIT: SHA, PREVIOUS: "v0.35.0" },
      { [RELEASES]: pages },
    )
    expect({
      ...refusal(result, [`Input commit is ${SHA}`, `targets ${OTHER}`]),
      created: created(result.calls),
    }).toEqual({ ...REFUSED, created: [] })
  })

  it("refuses the version's draft when it targets another commit, naming both", () => {
    const result = create(release("v0.35.1", "draft", OTHER))
    expect({
      ...refusal(result, [`Input commit is ${SHA}`, `targets ${OTHER}`, "v0.35.1"]),
      created: created(result.calls),
    }).toEqual({ ...REFUSED, created: [] })
  })

  it("refuses when GitHub can't list the releases, creating nothing", () => {
    const unlisted = runScript(
      SCRIPT,
      [],
      { VERSION: "v0.35.1", COMMIT: SHA, PREVIOUS: "v0.35.0" },
      { [RELEASES]: { fail: "gh: HTTP 502" } },
    )
    expect({
      ...refusal(unlisted, ["Could not list the releases of o/r"]),
      created: created(unlisted.calls),
    }).toEqual({ ...REFUSED, created: [] })
  })

  it("advises building the draft's commit only when the draft targets a full SHA, which the SHA step passes", () => {
    expect(create(release("v0.35.1", "draft", OTHER)).out).toContain(`Run with commit ${OTHER}`)
    const results = NOT_A_SHA.map((target) => {
      const result = create(release("v0.35.1", "draft", target))
      return {
        target,
        ...refusal(result, [`targets ${target}`, "gh release delete v0.35.1"]),
        advises: result.out.includes("with commit"),
      }
    })
    expect(results).toEqual(NOT_A_SHA.map((target) => ({ target, ...REFUSED, advises: false })))
  })

  it("refuses a draft that targets another commit with the same short SHA", () => {
    const result = create(release("v0.35.1", "draft", SAME_SHORT))
    expect({
      ...refusal(result, [`Input commit is ${SHA}`, `targets ${SAME_SHORT}`]),
      created: created(result.calls),
    }).toEqual({ ...REFUSED, created: [] })
  })

  it("refuses a version already published, or with more than one draft", () => {
    const published = create(release("v0.35.1", "published"))
    expect({
      ...refusal(published, ["Input version is v0.35.1", "already published"]),
      created: created(published.calls),
    }).toEqual({ ...REFUSED, created: [] })
    const twice = create(release("v0.35.1", "draft"), release("v0.35.1", "draft"))
    expect({
      ...refusal(twice, ["Input version is v0.35.1", "2 draft releases"]),
      created: created(twice.calls),
    }).toEqual({ ...REFUSED, created: [] })
  })
  describe("a beta, vX.Y.Z-beta.N", () => {
    const BETA = "v0.36.0-beta.2"
    const createBetaWith = (
      notes: Answer,
      ...releases: ReadonlyArray<ReturnType<typeof release>>
    ) =>
      runScript(
        SCRIPT,
        [],
        { VERSION: BETA, COMMIT: SHA, PREVIOUS: "v0.36.0-beta.1" },
        { [RELEASES]: listing(...releases), [GENERATE]: notes },
      )
    const createBeta = (...releases: ReadonlyArray<ReturnType<typeof release>>) =>
      createBetaWith(notesAs(GENERATED), ...releases)
    const draftOf = (version: string, marked: boolean, target = SHA) => ({
      ...release(version, "draft", target),
      prerelease: marked,
    })
    const edited = (calls: ReadonlyArray<string>) =>
      calls.filter((call) => call.startsWith("release edit"))

    it("creates the draft marked as a pre-release, pinned to the commit, with notes from the tag it was given", () => {
      const { code, calls, argv, notes } = createBeta(
        release("v0.36.0-beta.1", "prerelease", OTHER),
      )
      expect({
        code,
        created: created(calls),
        from: generating(argv).map((args) => args.filter((arg) => arg.startsWith("previous_tag"))),
        notes,
      }).toEqual({
        code: 0,
        created: [
          `release create ${BETA} --draft --prerelease --target ${SHA} --title ${BETA} --notes-file -`,
        ],
        from: [["previous_tag_name=v0.36.0-beta.1"]],
        notes: GENERATED,
      })
    })

    it("creates the draft marked as a pre-release with the short body too, when the notes are too long", () => {
      const { code, out, calls, notes } = createBetaWith(notesAs(TOO_LONG))
      expect({
        code,
        created: created(calls),
        links: (notes ?? "").includes(
          "https://github.com/o/r/compare/v0.36.0-beta.1...v0.36.0-beta.2",
        ),
        warned: warnings(out).length,
      }).toEqual({
        code: 0,
        created: [
          `release create ${BETA} --draft --prerelease --target ${SHA} --title ${BETA} --notes-file -`,
        ],
        links: true,
        warned: 1,
      })
    })

    it("asks GitHub for no notes when it reuses a beta's draft, marking it as a pre-release or not", () => {
      const results = [draftOf(BETA, true), draftOf(BETA, false)].map((draft) => {
        const { code, argv, calls } = createBeta(draft)
        return { code, generated: generating(argv), created: created(calls) }
      })
      expect(results).toEqual([
        { code: 0, generated: [], created: [] },
        { code: 0, generated: [], created: [] },
      ])
    })

    it("creates a new draft for the release, not marked as a pre-release and editing no beta's, though betas of it are published", () => {
      const { code, calls } = runScript(
        SCRIPT,
        [],
        { VERSION: "v0.36.0", COMMIT: SHA, PREVIOUS: "v0.35.0" },
        {
          [RELEASES]: listing(
            release("v0.36.0-beta.2", "prerelease", OTHER),
            release("v0.36.0-beta.1", "prerelease", OTHER),
            release("v0.35.0", "published", OTHER),
          ),
          [GENERATE]: notesAs(GENERATED),
        },
      )
      expect({ code, created: created(calls), edited: edited(calls) }).toEqual({
        code: 0,
        created: [`release create v0.36.0 --draft --target ${SHA} --title v0.36.0 --notes-file -`],
        edited: [],
      })
    })

    it("reuses the beta's draft when it targets the commit and is a pre-release, changing nothing", () => {
      const { code, out, calls } = createBeta(draftOf(BETA, true))
      expect({
        code,
        created: created(calls),
        edited: edited(calls),
        says: out.includes(`Reusing the draft release ${BETA}`),
      }).toEqual({ code: 0, created: [], edited: [], says: true })
    })

    it("marks the reused draft of a beta as a pre-release when it isn't one, so publishing it can't make it the latest release", () => {
      const { code, out, calls } = createBeta(draftOf(BETA, false))
      expect({
        code,
        created: created(calls),
        edited: edited(calls),
        says: out.includes(`Marked the draft release ${BETA} as a pre-release`),
      }).toEqual({
        code: 0,
        created: [],
        edited: [`release edit ${BETA} --prerelease`],
        says: true,
      })
    })

    it("leaves a release's reused draft as it is, marked as a pre-release or not", () => {
      for (const marked of [true, false]) {
        const { code, calls } = runScript(
          SCRIPT,
          [],
          { VERSION: "v0.35.1", COMMIT: SHA, PREVIOUS: "v0.35.0" },
          { [RELEASES]: listing(draftOf("v0.35.1", marked)) },
        )
        expect({ marked, code, created: created(calls), edited: edited(calls) }).toEqual({
          marked,
          code: 0,
          created: [],
          edited: [],
        })
      }
    })

    it("refuses the beta's draft when it targets another commit, naming both, and changes nothing", () => {
      const result = createBeta(draftOf(BETA, false, OTHER))
      expect({
        ...refusal(result, [`Input commit is ${SHA}`, `targets ${OTHER}`, BETA]),
        created: created(result.calls),
        edited: edited(result.calls),
      }).toEqual({ ...REFUSED, created: [], edited: [] })
    })

    it("refuses a beta already published, or with more than one draft, creating nothing", () => {
      const published = createBeta(release(BETA, "prerelease"))
      expect({
        ...refusal(published, [`Input version is ${BETA}`, "already published"]),
        created: created(published.calls),
      }).toEqual({ ...REFUSED, created: [] })
      const twice = createBeta(draftOf(BETA, true), draftOf(BETA, true))
      expect({
        ...refusal(twice, [`Input version is ${BETA}`, "2 draft releases"]),
        created: created(twice.calls),
        edited: edited(twice.calls),
      }).toEqual({ ...REFUSED, created: [], edited: [] })
    })

    it("keys its drafts by the whole tag: another beta's draft, and the release's, are not the beta's", () => {
      const { code, calls } = createBeta(
        draftOf("v0.36.0-beta.1", true, OTHER),
        draftOf("v0.36.0-beta.20", true, OTHER),
        draftOf("v0.36.0", false, OTHER),
        release("v0.35.0", "published"),
      )
      expect({ code, created: created(calls), edited: edited(calls) }).toEqual({
        code: 0,
        created: [
          `release create ${BETA} --draft --prerelease --target ${SHA} --title ${BETA} --notes-file -`,
        ],
        edited: [],
      })
    })
  })
})

describe("Validate Release in release.yml: the released app's data folder", () => {
  const SCRIPT = ".github/scripts/release/enforce-app-user-data.sh"
  const CONTRACT = "packages/platform-node/src/mcp/contract.ts"
  const contract = readFileSync(path.join(ROOT, CONTRACT), "utf8")
  const withFolder = (value: string) =>
    contract.replace(
      /^export const APP_USER_DATA = .*$/mu,
      `export const APP_USER_DATA = "${value}"`,
    )
  const lineOf = (text: string) =>
    text.split("\n").findIndex((line) => line.startsWith("export const APP_USER_DATA = ")) + 1

  const guard = (answer: string | undefined) => {
    const bin = path.join(scratch, "bin")
    writeTool(bin, "gh", 'printf \'%s\\n\' "$@" > "$GH_ASKED"\ncat "$GH_ANSWER"')
    if (answer !== undefined) writeFileSync(path.join(scratch, "answer"), answer)
    const result = Bun.spawnSync(["bash", path.join(ROOT, SCRIPT), SHA], {
      cwd: scratch,
      env: {
        PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        GH_TOKEN: "token",
        GITHUB_REPOSITORY: "o/r",
        GH_ASKED: path.join(scratch, "asked"),
        GH_ANSWER: path.join(scratch, "answer"),
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    let asked: ReadonlyArray<string> = []
    try {
      asked = readFileSync(path.join(scratch, "asked"), "utf8").trimEnd().split("\n")
    } catch {}
    return { code: result.exitCode, out: result.stdout.toString(), asked }
  }

  it("runs on the release's commit after its SHA is enforced, and every other job waits on it", () => {
    const steps = stepsOf("validate")
    const names = steps.map((step) => at(step, "name"))
    const index = steps.findIndex((step) => {
      const run = at(step, "run")
      return typeof run === "string" && run.includes(SCRIPT)
    })
    const step = steps[index]
    expect({
      after: index > names.indexOf("Enforce commit SHA target"),
      commit: at(at(step, "env"), "COMMIT"),
      token: at(at(step, "env"), "GH_TOKEN"),
      run: at(step, "run"),
    }).toEqual({
      after: true,
      commit: "${{ inputs.commit }}",
      token: "${{ secrets.GITHUB_TOKEN }}",
      run: `${SCRIPT} "$COMMIT"`,
    })
    const needsValidate = Object.entries(isRecord(jobs) ? jobs : {})
      .filter(([name]) => name !== "validate")
      .map(([name, job]) => {
        const needs = at(job, "needs")
        return {
          name,
          waits: needs === "validate" || (Array.isArray(needs) && needs.includes("validate")),
        }
      })
    expect(needsValidate.length).toBeGreaterThan(0)
    expect(needsValidate.filter(({ waits }) => !waits)).toEqual([])
  })

  it("reads contract.ts at the release's commit, from GitHub, not the checkout", () => {
    const { asked } = guard(withFolder("runbooks"))
    expect(asked).toEqual([
      "api",
      "-H",
      "Accept: application/vnd.github.raw",
      `repos/o/r/contents/${CONTRACT}?ref=${SHA}`,
    ])
  })

  it("passes a commit whose app keeps its data in runbooks, the released app's folder", () => {
    expect(contract.match(/^export const APP_USER_DATA = "[^"]*"$/gmu)?.length).toBe(1)
    const { code, out } = guard(withFolder("runbooks"))
    expect({ code, out }).toEqual({ code: 0, out: expect.stringContaining(SHA) })
  })

  it("passes this checkout's contract.ts, so a change that moves the folder fails here before a release", () => {
    const { code, out } = guard(contract)
    expect({ code, out }).toEqual({ code: 0, out: expect.stringContaining(SHA) })
  })

  it("refuses a commit whose app keeps its data in another folder, at its line, saying what to change and why", () => {
    const text = withFolder("runbooks-rebuild")
    const { code, out } = guard(text)
    expect(code).toBe(1)
    expect(out).toStartWith(`::error file=${CONTRACT},line=${lineOf(text)}::`)
    for (const part of [
      'export const APP_USER_DATA = "runbooks-rebuild"',
      "imports each user's settings from there",
      'Set APP_USER_DATA to "runbooks"',
      "e2e/window.spec.ts",
      "docs/src/content/docs/commands/mcp.mdx",
    ])
      expect({ part, found: out.includes(part) }).toEqual({ part, found: true })
  })

  it("refuses when it can't read contract.ts, or contract.ts names no APP_USER_DATA", () => {
    const unread = guard(undefined)
    expect({ code: unread.code, out: unread.out }).toEqual({
      code: 1,
      out: expect.stringContaining(`::error::Could not read ${CONTRACT} at ${SHA}`),
    })
    const none = guard(contract.replace(/^export const APP_USER_DATA = .*$/mu, ""))
    expect({ code: none.code, out: none.out }).toEqual({
      code: 1,
      out: expect.stringContaining(
        `::error file=${CONTRACT}::No release: at ${SHA}, ${CONTRACT} has no line that starts \`export const APP_USER_DATA\``,
      ),
    })
  })

  it("refuses a contract.ts whose one line that starts `export const APP_USER_DATA` isn't the released line exactly", () => {
    const released = withFolder("runbooks")
    const line = lineOf(released)
    const refused = {
      "two lines, one in a comment": `/*\nexport const APP_USER_DATA = "runbooks"\n*/\n${withFolder("runbooks-rebuild")}`,
      "trailing text": withFolder('runbooks" + "-rebuild'),
      "a trailing comment": released.replace(
        'export const APP_USER_DATA = "runbooks"',
        'export const APP_USER_DATA = "runbooks" // the released folder',
      ),
      CRLF: released.replaceAll("\n", "\r\n"),
      indentation: released.replace(
        'export const APP_USER_DATA = "runbooks"',
        '  export const APP_USER_DATA = "runbooks"',
      ),
    }
    const results = Object.entries(refused).map(([name, text]) => {
      const { code, out } = guard(text)
      return { name, code, out }
    })
    expect(
      results.map(({ name, code, out }) => ({ name, code, error: out.split("::")[1] })),
    ).toEqual([
      { name: "two lines, one in a comment", code: 1, error: `error file=${CONTRACT},line=2` },
      { name: "trailing text", code: 1, error: `error file=${CONTRACT},line=${line}` },
      { name: "a trailing comment", code: 1, error: `error file=${CONTRACT},line=${line}` },
      { name: "CRLF", code: 1, error: `error file=${CONTRACT},line=${line}` },
      { name: "indentation", code: 1, error: `error file=${CONTRACT}` },
    ])
    const said = Object.fromEntries(results.map(({ name, out }) => [name, out]))
    expect(said["two lines, one in a comment"]).toContain(
      `has 2 lines that start \`export const APP_USER_DATA\` (lines 2, ${line + 3})`,
    )
    expect(said.CRLF).toContain(
      `${CONTRACT}:${line} has \`export const APP_USER_DATA = "runbooks"\\r\``,
    )
    expect(said.indentation).toContain("has no line that starts `export const APP_USER_DATA`")
  })
})

describe("Upload Release Assets in release.yml: a rerun replaces what an earlier run left", () => {
  const SCRIPT = ".github/scripts/release/upload-assets.sh"
  const BUILT = ["Runbooks-0.35.1-arm64.dmg", "SHA256SUMS", "latest-mac.yml"]
  const view = (draft: {
    isDraft: boolean
    targetCommitish: string
    assets: ReadonlyArray<string>
  }): Answer => ({
    out: JSON.stringify({ ...draft, assets: draft.assets.map((name) => ({ name })) }),
  })
  const upload = (
    shown: Answer,
    {
      bash = "bash",
      tools = {},
    }: { readonly bash?: string; readonly tools?: Readonly<Record<string, string>> } = {},
  ) => {
    const tmp = mkdtempSync(path.join(scratch, "tmp-"))
    const artifacts = mkdtempSync(path.join(scratch, "artifacts-"))
    for (const name of BUILT) writeFileSync(path.join(artifacts, name), `${name} of this run`)
    const result = runScript(
      SCRIPT,
      [artifacts],
      { VERSION: "v0.35.1", COMMIT: SHA, CLOBBER: "true", TMPDIR: tmp },
      { "release view": shown },
      { bash, tools },
    )
    return { ...result, left: readdirSync(tmp) }
  }
  const writes = (calls: ReadonlyArray<string>) =>
    calls.filter((call) => /^release (upload|delete-asset) /u.test(call))

  it("deletes every asset an earlier run left on the draft, then uploads this run's", () => {
    const { code, calls } = upload(
      view({
        isDraft: true,
        targetCommitish: SHA,
        assets: ["Runbooks-0.35.1-arm64.dmg", "Runbooks-0.35.1-x64.dmg", "SHA256SUMS"],
      }),
    )
    expect({ code, writes: writes(calls) }).toEqual({
      code: 0,
      writes: [
        "release delete-asset --yes -- v0.35.1 Runbooks-0.35.1-arm64.dmg",
        "release delete-asset --yes -- v0.35.1 Runbooks-0.35.1-x64.dmg",
        "release delete-asset --yes -- v0.35.1 SHA256SUMS",
        ...[...BUILT].sort().map((name) => `release upload v0.35.1 ${name} --clobber`),
      ],
    })
  })

  it("deletes each asset by its whole name, even one with spaces, a newline or a leading -", () => {
    const names = [
      "Runbooks 0.35.1.dmg",
      " leading.dmg",
      "trailing.dmg ",
      "Runbooks-0.35.1\n.dmg",
      "--help",
      "-y",
    ]
    const { code, argv } = upload(view({ isDraft: true, targetCommitish: SHA, assets: names }))
    expect({
      code,
      deletes: argv.filter(
        ([command, subcommand]) => `${command} ${subcommand}` === "release delete-asset",
      ),
    }).toEqual({
      code: 0,
      // gh reads each argument after -- as an argument, never a flag: it deletes an asset named --help.
      deletes: names.map((name) => ["release", "delete-asset", "--yes", "--", "v0.35.1", name]),
    })
  })

  it("refuses a draft with an asset that has no name, before it deletes or uploads anything", () => {
    const assets: ReadonlyArray<Readonly<Record<string, unknown>>> = [
      { name: null },
      {},
      { name: "" },
    ]
    const results = assets.map((asset) => {
      const result = upload({
        out: JSON.stringify({
          isDraft: true,
          targetCommitish: SHA,
          assets: [{ name: "SHA256SUMS" }, asset],
        }),
      })
      return {
        asset,
        ...refusal(result, ["v0.35.1", "an asset with no name", "Nothing was uploaded or deleted"]),
        writes: writes(result.calls),
      }
    })
    expect(results).toEqual(assets.map((asset) => ({ asset, ...REFUSED, writes: [] })))
  })

  it("uploads to an empty draft without deleting anything", () => {
    const { code, calls } = upload(view({ isDraft: true, targetCommitish: SHA, assets: [] }))
    expect({ code, writes: writes(calls) }).toEqual({
      code: 0,
      writes: [...BUILT].sort().map((name) => `release upload v0.35.1 ${name} --clobber`),
    })
  })

  it("uploads to an empty draft with /bin/bash, which is bash 3.2 on macOS", () => {
    // bash before 4.4 calls an empty array unbound under set -u; only macOS's /bin/bash is that old.
    const empty = view({ isDraft: true, targetCommitish: SHA, assets: [] })
    const { code, calls } = upload(empty, { bash: "/bin/bash" })
    expect({ code, writes: writes(calls) }).toEqual({
      code: 0,
      writes: [...BUILT].sort().map((name) => `release upload v0.35.1 ${name} --clobber`),
    })
  })

  it("refuses a release published, or retargeted, since validate made its draft, changing nothing", () => {
    const published = upload(view({ isDraft: false, targetCommitish: SHA, assets: ["SHA256SUMS"] }))
    expect({
      ...refusal(published, ["v0.35.1", "published"]),
      writes: writes(published.calls),
    }).toEqual({ ...REFUSED, writes: [] })
    const retargeted = upload(
      view({ isDraft: true, targetCommitish: OTHER, assets: ["SHA256SUMS"] }),
    )
    expect({
      ...refusal(retargeted, ["v0.35.1", `targets ${OTHER}`, SHA]),
      writes: writes(retargeted.calls),
    }).toEqual({ ...REFUSED, writes: [] })
  })

  it("advises building the draft's commit only when the draft was retargeted to a full SHA", () => {
    expect(upload(view({ isDraft: true, targetCommitish: OTHER, assets: [] })).out).toContain(
      `with commit ${OTHER}`,
    )
    const results = NOT_A_SHA.map((target) => {
      const result = upload(view({ isDraft: true, targetCommitish: target, assets: [] }))
      return {
        target,
        ...refusal(result, [`targets ${target}`, "gh release delete v0.35.1"]),
        advises: result.out.includes("with commit"),
        writes: writes(result.calls),
      }
    })
    expect(results).toEqual(
      NOT_A_SHA.map((target) => ({ target, ...REFUSED, advises: false, writes: [] })),
    )
  })

  it("refuses a draft retargeted to another commit with the same short SHA, changing nothing", () => {
    const result = upload(
      view({ isDraft: true, targetCommitish: SAME_SHORT, assets: ["SHA256SUMS"] }),
    )
    expect({
      ...refusal(result, [`targets ${SAME_SHORT}`, SHA]),
      writes: writes(result.calls),
    }).toEqual({ ...REFUSED, writes: [] })
  })

  it("leaves nothing in its TMPDIR, whether it uploads or refuses", () => {
    const shown = (assets: ReadonlyArray<unknown>, isDraft = true): Answer => ({
      out: JSON.stringify({ isDraft, targetCommitish: SHA, assets }),
    })
    const runs = {
      uploaded: upload(shown([{ name: "SHA256SUMS" }])),
      "an asset with no name": upload(shown([{ name: null }])),
      published: upload(shown([{ name: "SHA256SUMS" }], false)),
      "a name jq can't read": upload(shown([{ name: 5 }])),
    }
    expect(
      Object.entries(runs).map(([run, { code, left }]) => ({ run, refused: code !== 0, left })),
    ).toEqual([
      { run: "uploaded", refused: false, left: [] },
      { run: "an asset with no name", refused: true, left: [] },
      { run: "published", refused: true, left: [] },
      { run: "a name jq can't read", refused: true, left: [] },
    ])
  })

  it("makes its file for the asset names in its TMPDIR, so that test can see what it leaves", () => {
    const { code, left } = upload(view({ isDraft: true, targetCommitish: SHA, assets: [] }), {
      tools: { rm: "exit 0" },
    })
    expect({ code, left: left.map((name) => name.replace(/\..*$/u, ".*")) }).toEqual({
      code: 0,
      left: ["upload-assets.*"],
    })
  })

  it("refuses when it can't make the file for the asset names, changing nothing", () => {
    const shown = view({ isDraft: true, targetCommitish: SHA, assets: ["SHA256SUMS"] })
    const result = upload(shown, {
      tools: { mktemp: 'echo "mktemp: mkstemp failed: No space left on device" >&2; exit 1' },
    })
    expect({
      ...refusal(result, [
        "Could not make a temporary file",
        "the release v0.35.1",
        "Nothing was uploaded or deleted",
      ]),
      writes: writes(result.calls),
    }).toEqual({ ...REFUSED, writes: [] })
  })

  it("refuses when it can't read the release, changing nothing", () => {
    const unread = upload({ fail: "release not found" })
    expect({
      ...refusal(unread, ["Could not read the draft release v0.35.1"]),
      writes: writes(unread.calls),
    }).toEqual({ ...REFUSED, writes: [] })
  })

  it("refuses a release it can't read in full, naming what it couldn't read, changing nothing", () => {
    const draft = { isDraft: true, targetCommitish: SHA, assets: [{ name: "SHA256SUMS" }] }
    const { isDraft: _isDraft, ...withoutIsDraft } = draft
    const { targetCommitish: _target, ...withoutTarget } = draft
    const { assets: _assets, ...withoutAssets } = draft
    const shown: ReadonlyArray<readonly [string, string]> = [
      [JSON.stringify(withoutAssets), "assets"],
      [JSON.stringify(withoutIsDraft), "isDraft"],
      [JSON.stringify(withoutTarget), "targetCommitish"],
      [JSON.stringify(draft).slice(0, -2), "isDraft"],
      ["", "isDraft"],
    ]
    const results = shown.map(([out, field]) => {
      const result = upload({ out })
      return {
        out,
        ...refusal(result, [
          "Could not read",
          field,
          "the release v0.35.1",
          "Nothing was uploaded or deleted",
        ]),
        writes: writes(result.calls),
      }
    })
    expect(results).toEqual(shown.map(([out]) => ({ out, ...REFUSED, writes: [] })))
  })

  it("is given the commit validate passed", () => {
    const step = stepsOf("upload-assets").find((each) => String(at(each, "run")).includes(SCRIPT))
    expect(at(step, "env")).toMatchObject({
      VERSION: "${{ needs.validate.outputs.version }}",
      COMMIT: "${{ needs.validate.outputs.commit }}",
    })
  })
})

describe("release.yml's electron-builder runs", () => {
  const runsOf = (job: string): ReadonlyArray<string> =>
    stepsOf(job)
      .map((step) => at(step, "run"))
      .flatMap((run) => (typeof run === "string" ? run.split("\n") : []))
      .map((line) => line.trim())
      .filter((line) => /\b(?:electron-builder|package) --/.test(line) && !line.startsWith("#"))

  it("each pass --publish never, since Upload Release Assets is the sole uploader", () => {
    const runs = Object.keys(jobs as object).flatMap(runsOf)
    expect(runs.length).toBeGreaterThanOrEqual(3)
    expect(runs.filter((line) => !line.includes("--publish never"))).toEqual([])
  })

  it("package macOS in one job, with no matrix", () => {
    expect(jobs).toHaveProperty("build-macos")
    expect(at(at(at(jobs, "build-macos"), "strategy"), "matrix")).toBeUndefined()
  })
})

describe("Build macOS in release.yml: the installed command", () => {
  it("is checked on the packaged app, in a step with no secret that can't be skipped or fail unnoticed", () => {
    const steps = stepsOf("build-macos")
    const command =
      "just check-installed-command out/mac-arm64/Runbooks.app/Contents/MacOS/Runbooks"
    const checks = steps.filter((step) => at(step, "run") === command)
    const packaging = steps.findIndex((step) => at(step, "name") === "Package for macOS")
    expect(checks.length).toBe(1)
    expect(packaging).toBeGreaterThan(-1)
    expect(steps.indexOf(checks[0])).toBeGreaterThan(packaging)
    expect({
      keys: Object.keys(checks[0] ?? {}).sort(),
      limit: at(checks[0], "timeout-minutes"),
      jobEnv: at(at(jobs, "build-macos"), "env"),
      jobContinues: at(at(jobs, "build-macos"), "continue-on-error"),
    }).toEqual({
      keys: ["name", "run", "timeout-minutes"],
      limit: 2,
      jobEnv: undefined,
      jobContinues: undefined,
    })
  })
})

describe("release.yml's uploaded artifacts and the checksums of them", () => {
  const uploaded = Object.keys(jobs as object)
    .flatMap((job) => stepsOf(job))
    .filter((step) => String(at(step, "uses")).startsWith("actions/upload-artifact@"))
    .flatMap((step) => String(at(at(step, "with"), "path")).split("\n"))
    .map((line) => line.trim())
    .filter((line) => line !== "")

  it("are the same files: each installer and archive uploaded is checksummed, the update manifests aside", () => {
    const script = readFileSync(
      path.join(ROOT, ".github/scripts/release/generate-checksums.sh"),
      "utf8",
    )
    const checksummed = /local -a files=\(([^)]*)\)/.exec(script)?.[1]?.trim().split(/\s+/) ?? []
    expect(uploaded.length).toBeGreaterThan(0)
    expect(
      uploaded
        .filter((line) => !line.startsWith("out/latest"))
        .map((line) => line.replace("out/", ""))
        .sort(),
    ).toEqual(checksummed.sort())
  })

  it("name the update manifests by a pattern, which no checksum covers", () => {
    expect(uploaded.filter((line) => line.startsWith("out/latest"))).not.toEqual([])
  })
})

describe("release.yml's artifact bundles: Upload Release Assets unpacks them into one folder (merge-multiple)", () => {
  const build = at(
    JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as unknown,
    "build",
  )
  const builderFiles = ["builder-debug.yml", "builder-effective-config.yaml"]
  const runners = [
    {
      runsOn: "macos",
      os: "mac",
      built: [
        ["arm64", "dmg"],
        ["arm64", "zip"],
        ["x64", "dmg"],
        ["x64", "zip"],
      ],
      manifest: "latest-mac.yml",
    },
    {
      runsOn: "ubuntu",
      os: "linux",
      built: [
        ["x86_64", "AppImage"],
        ["amd64", "deb"],
      ],
      manifest: "latest-linux.yml",
    },
    { runsOn: "windows", os: "win", built: [["x64", "exe"]], manifest: "latest.yml" },
  ] as const

  const installer = (os: string, arch: string, ext: string): string =>
    Object.entries({
      productName: String(at(build, "productName")),
      version: "0.35.0",
      os,
      arch,
      ext,
    }).reduce(
      (name, [key, value]) => name.replaceAll(`\${${key}}`, value),
      String(at(build, "artifactName")),
    )

  // The builder's debug and effective-config files carry no platform in their names, so any runner may write them.
  const written = (runner: (typeof runners)[number]): ReadonlyArray<string> =>
    [
      ...runner.built.map(([arch, ext]) => installer(runner.os, arch, ext)),
      runner.manifest,
      ...builderFiles,
    ].map((name) => `out/${name}`)

  const stepsUsing = (action: string) =>
    Object.keys(jobs as object).flatMap((job) =>
      stepsOf(job)
        .filter((step) => String(at(step, "uses")).startsWith(`${action}@`))
        .map((step) => ({ job, with: at(step, "with") })),
    )

  const merging = stepsUsing("actions/download-artifact").filter(
    (step) => String(at(step.with, "merge-multiple")) === "true",
  )

  const bundles = stepsUsing("actions/upload-artifact")
    .map((step) => ({
      name: typeof at(step.with, "name") === "string" ? String(at(step.with, "name")) : "artifact",
      runner: runners.find((each) =>
        String(at(at(jobs, step.job), "runs-on")).startsWith(each.runsOn),
      ),
      globs: String(at(step.with, "path"))
        .split("\n")
        .map((line) => line.trim().replace(/^\.\//u, ""))
        .filter((line) => line !== ""),
    }))
    .filter((bundle) =>
      merging.some((download) => {
        const pattern = at(download.with, "pattern")
        const name = at(download.with, "name")
        if (typeof pattern === "string") return new Bun.Glob(pattern).match(bundle.name)
        return typeof name === "string" ? name === bundle.name : true
      }),
    )

  const held = (bundle: (typeof bundles)[number]): ReadonlyArray<string> =>
    (bundle.runner === undefined ? [] : written(bundle.runner)).filter((name) =>
      bundle.globs.some((glob) => new Bun.Glob(glob).match(name)),
    )

  it("are found: at least three, each from a runner the check knows and holding that runner's update manifest", () => {
    expect(merging.length).toBeGreaterThan(0)
    expect(bundles.length).toBeGreaterThanOrEqual(3)
    expect(
      bundles.filter((bundle) => bundle.runner === undefined).map((each) => each.name),
    ).toEqual([])
    expect(
      bundles.flatMap((bundle) => bundle.globs).filter((glob) => glob.startsWith("!")),
    ).toEqual([])
    expect(
      bundles
        .filter((bundle) => !held(bundle).includes(`out/${bundle.runner?.manifest ?? "no runner"}`))
        .map((bundle) => bundle.name),
    ).toEqual([])
  })

  it("name each installer by its OS, so no two runners write one", () => {
    expect(String(at(build, "artifactName"))).toContain("${os}")
    const names = runners.flatMap((runner) =>
      runner.built.map(([arch, ext]) => installer(runner.os, arch, ext)),
    )
    expect(new Set(names).size).toBe(names.length)
  })

  it("hold no file twice: no name two runners write is in two bundles", () => {
    const twice = bundles.flatMap((first, index) =>
      bundles.slice(index + 1).flatMap((second) =>
        held(first)
          .filter((name) => held(second).includes(name))
          .map((name) => `${first.name} and ${second.name} both hold ${name}`),
      ),
    )
    expect(twice).toEqual([])
  })

  it("hold none of the builder's own files, which every runner writes", () => {
    expect(
      bundles.flatMap((bundle) =>
        held(bundle)
          .filter((name) => builderFiles.some((file) => name === `out/${file}`))
          .map((name) => `${bundle.name} holds ${name}`),
      ),
    ).toEqual([])
  })
})

describe("Build macOS in release.yml: the signing and notarizing secrets", () => {
  const PACKAGE = "Package for macOS"
  const step = stepsOf("build-macos").find((each) => at(each, "name") === PACKAGE)
  const runOf = at(step, "run")
  const script = typeof runOf === "string" ? runOf : ""
  const envOf = at(step, "env")
  const SECRETS = Object.entries(isRecord(envOf) ? envOf : {})
    .filter(([, value]) => typeof value === "string" && value.includes("secrets."))
    .map(([name]) => name)
  const fake = (name: string) => `fake-${name}-5f3a`

  const SIGNING = [
    "CSC_LINK",
    "CSC_KEY_PASSWORD",
    "CSC_IDENTITY_AUTO_DISCOVERY",
    "APPLE_ID",
    "APPLE_APP_SPECIFIC_PASSWORD",
    "APPLE_TEAM_ID",
  ]

  const packaging = (certificate: string) => {
    const run = mkdtempSync(path.join(scratch, "run-"))
    const calls = path.join(run, "calls")
    const bin = path.join(run, "bin")
    mkdirSync(calls)
    mkdirSync(path.join(run, "out"))
    writeFileSync(path.join(run, "out", "latest-mac.yml"), "version: 0.0.0\n")
    const record = [
      'n=$(( $(cat "$CALLS/n" 2>/dev/null || echo 0) + 1 ))',
      'echo "$n" > "$CALLS/n"',
      'printf \'%s\\0\' "$(basename "$0")" "$@" > "$CALLS/$n.argv"',
      '/usr/bin/env > "$CALLS/$n.env"',
    ].join("\n")
    writeTool(bin, "just", record)
    writeTool(bin, "mise", record)
    writeTool(bin, "env", `${record}\nexec /usr/bin/env "$@"`)
    const result = Bun.spawnSync(["bash", "-e", "-c", script], {
      cwd: run,
      env: {
        PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        CALLS: calls,
        ...Object.fromEntries(SECRETS.map((name) => [name, fake(name)])),
        MACOS_CERTIFICATE: certificate,
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    expect({ code: result.exitCode, err: result.stderr.toString() }).toEqual({ code: 0, err: "" })
    const count = Number(readFileSync(path.join(calls, "n"), "utf8"))
    return Array.from({ length: count }, (_, index) => {
      const argv = readFileSync(path.join(calls, `${index + 1}.argv`), "utf8").split("\0")
      const env = new Map(
        readFileSync(path.join(calls, `${index + 1}.env`), "utf8")
          .split("\n")
          .flatMap((line) => {
            const equals = line.indexOf("=")
            return equals > 0 ? [[line.slice(0, equals), line.slice(equals + 1)] as const] : []
          }),
      )
      const args = argv.slice(0, -1)
      return { call: args.join(" "), args, env }
    })
  }

  const recorded = new Map<string, ReturnType<typeof packaging>>()
  const packageFor = (certificate: string) => {
    const calls = recorded.get(certificate) ?? packaging(certificate)
    recorded.set(certificate, calls)
    return calls
  }

  const heldBy = (env: ReadonlyMap<string, string>) =>
    SECRETS.filter((name) => [...env.values()].some((value) => value.includes(fake(name))))
  const signingIn = (env: ReadonlyMap<string, string>) =>
    Object.fromEntries(SIGNING.flatMap((name) => (env.has(name) ? [[name, env.get(name)]] : [])))
  const isBuilder = (call: string) =>
    call.startsWith("mise ") && call.includes("npx electron-builder")

  it("holds the signing and notarizing secrets, and no other build step holds one", () => {
    expect([...SECRETS].sort()).toEqual([
      "APPLE_APP_SPECIFIC_PASSWORD",
      "APPLE_ID",
      "APPLE_TEAM_ID",
      "MACOS_CERTIFICATE",
      "MACOS_CERTIFICATE_PASSWORD",
    ])
    const holding = ["build-macos", "build-linux", "build-windows"].flatMap((job) =>
      stepsOf(job)
        .filter((each) => JSON.stringify(at(each, "env") ?? {}).includes("secrets."))
        .map((each) => `${job}: ${String(at(each, "name"))}`),
    )
    expect(holding).toEqual([`build-macos: ${PACKAGE}`])
  })

  it("gives them to electron-builder alone, so compile-test-cli and every other command runs without them", () => {
    const calls = packageFor(fake("MACOS_CERTIFICATE"))
    expect(calls.filter(({ call }) => call.startsWith("just compile-test-cli")).length).toBe(2)
    expect(
      calls
        .filter(({ call }) => !isBuilder(call))
        .map(({ call, env }) => ({ call, held: heldBy(env) }))
        .filter(({ held }) => held.length > 0),
    ).toEqual([])
    const builder = calls.filter(({ call }) => isBuilder(call))
    expect(builder.length).toBe(2)
    for (const { env } of builder)
      expect(signingIn(env)).toEqual({
        CSC_LINK: fake("MACOS_CERTIFICATE"),
        CSC_KEY_PASSWORD: fake("MACOS_CERTIFICATE_PASSWORD"),
        APPLE_ID: fake("APPLE_ID"),
        APPLE_APP_SPECIFIC_PASSWORD: fake("APPLE_APP_SPECIFIC_PASSWORD"),
        APPLE_TEAM_ID: fake("APPLE_TEAM_ID"),
      })
  })

  it("passes no secret as a command's argument, which any process on the runner could read in the process list", () => {
    for (const certificate of [fake("MACOS_CERTIFICATE"), ""]) {
      const calls = packageFor(certificate)
      expect(calls.filter(({ call }) => isBuilder(call)).length).toBe(2)
      expect(
        calls
          .map(({ call, args }) => ({
            call,
            held: SECRETS.filter((name) => args.some((arg) => arg.includes(fake(name)))),
          }))
          .filter(({ held }) => held.length > 0),
      ).toEqual([])
    }
  })

  it("with no certificate, has electron-builder sign nothing and still hands no other command a secret", () => {
    const calls = packageFor("")
    expect(
      calls
        .filter(({ call }) => !isBuilder(call))
        .map(({ call, env }) => ({ call, held: heldBy(env) }))
        .filter(({ held }) => held.length > 0),
    ).toEqual([])
    for (const { env } of calls.filter(({ call }) => isBuilder(call)))
      expect(signingIn(env)).toEqual({
        CSC_IDENTITY_AUTO_DISCOVERY: "false",
        APPLE_ID: fake("APPLE_ID"),
        APPLE_APP_SPECIFIC_PASSWORD: fake("APPLE_APP_SPECIFIC_PASSWORD"),
        APPLE_TEAM_ID: fake("APPLE_TEAM_ID"),
      })
  })

  it("packages one arch at a time, each in a pass after its own boilerplate, plugins and runbooks-test are fetched and checked", () => {
    let ready: string[] = []
    const passes: Array<{ readonly ready: string[]; readonly builder: string | undefined }> = []
    for (const { call } of packageFor("")) {
      if (isBuilder(call)) {
        passes.push({ ready, builder: call.split("electron-builder ")[1] })
        ready = []
      } else if (/^just [\w-]+ darwin[ -]\w+$/.test(call)) ready.push(call)
    }
    const readyFor = (arch: string) => [
      `just fetch-boilerplate darwin ${arch}`,
      `just fetch-plugins darwin-${arch}`,
      `just check-plugins darwin-${arch}`,
      `just compile-test-cli darwin ${arch}`,
    ]
    expect(passes).toEqual([
      { ready: readyFor("arm64"), builder: "--mac --arm64 --publish never" },
      { ready: readyFor("amd64"), builder: "--mac --x64 --publish never" },
    ])
  })

  it("runs each package's runbooks-test in a step with no secret, the macOS one on the arm64 package the runner can run", () => {
    const checks = Object.keys(isRecord(jobs) ? jobs : {}).flatMap((job) =>
      stepsOf(job).flatMap((each) => {
        const run = at(each, "run")
        if (typeof run !== "string" || !/\bjust check-packaged-cli\b/u.test(run)) return []
        return [{ job, env: at(each, "env"), run }]
      }),
    )
    expect(checks.map(({ job }) => job).sort()).toEqual([
      "build-linux",
      "build-macos",
      "build-windows",
    ])
    for (const { job, env } of checks) expect({ job, env }).toEqual({ job, env: undefined })
    expect(checks.find(({ job }) => job === "build-macos")?.run).toContain(
      "just check-packaged-cli out/mac-arm64/",
    )
  })

  it("starts the packaged app on macOS and Windows after packaging it and checking its CLI, in a step with no secret that can't be skipped or fail unnoticed", () => {
    const starts = Object.keys(isRecord(jobs) ? jobs : {}).flatMap((job) => {
      const runs = stepsOf(job).map((each) => {
        const run = at(each, "run")
        return typeof run === "string" ? run : ""
      })
      const packaged = runs.findIndex((run) => /\bnpx electron-builder\b/u.test(run))
      const cliChecked = runs.findIndex((run) => /\bjust check-packaged-cli\b/u.test(run))
      return stepsOf(job).flatMap((each, index) =>
        /\bjust check-packaged-app\b/u.test(runs[index]!)
          ? [
              {
                job,
                inOrder: packaged >= 0 && packaged < cliChecked && cliChecked < index,
                env: at(each, "env"),
                if: at(each, "if"),
                continueOnError:
                  at(each, "continue-on-error") ?? at(at(jobs, job), "continue-on-error"),
              },
            ]
          : [],
      )
    })
    expect(starts).toEqual(
      ["build-macos", "build-windows"].map((job) => ({
        job,
        inOrder: true,
        env: undefined,
        if: undefined,
        continueOnError: undefined,
      })),
    )
  })
})

describe("Permissions in release.yml", () => {
  it("grants the workflow nothing, so a job holds only what it names", () => {
    expect(at(workflow, "permissions")).toEqual({})
  })

  it("lets only Validate Release and Upload Release Assets write: each calls gh release, and a draft is shown only to a token that can write", () => {
    const granted = Object.fromEntries(
      Object.entries(isRecord(jobs) ? jobs : {}).map(([name, job]) => [
        name,
        at(job, "permissions"),
      ]),
    )
    expect(granted).toEqual({
      validate: { contents: "write", actions: "read" },
      "build-macos": { contents: "read" },
      "build-linux": { contents: "read" },
      "build-windows": { contents: "read" },
      "upload-assets": { contents: "write" },
    })
  })
})
