import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { Schema } from "effect"
import { RunbookPath } from "@runbooks/blocks-core/contract"
import * as registry from "@runbooks/blocks"
import type { Entry, Registry } from "@runbooks/blocks-core/registry"
import { ContentHash } from "@runbooks/core/document/contentHash"
import type { ConfigError, ConfigWarning } from "@runbooks/core/document/configError"
import type { ParseResult } from "@runbooks/core/document/document"
import { INVISIBLE_CHARACTER, markedOneLine } from "@runbooks/core/document/invisible"
import { parseRunbook, type WrittenProp, writtenProps } from "@runbooks/core/document/parse"
import { SAID_CHARS, SAID_PATH_CHARS } from "@runbooks/core/domain/boilerplate/said"
import { shrinkOnly } from "@runbooks/core/test-utils/shrinkOnly"

const MAX_CHARACTERS = 2_000

const LONG = 10_000

const long = (character: string): string => character.repeat(LONG)

const MARK = String.fromCodePoint(0x202e, 0x200b, 0x0a, 0x09)

const marked = (character: string): string => `${character}${MARK}${long(character)}`

const OUTPUT_TEMPLATE = `{{ .outputs.${long("m")}.${long("o")} }}`

const VALUES: Readonly<Record<string, string>> = {
  text: `"${marked("v")}"`,
  long: `"${long("v")}"`,
  http: `"http://${marked("h")}"`,
  httpTemplateMarked: `"http://{{ .outputs.mint.host${MARK} }}"`,
  httpTemplateLong: `"http://{{ .outputs.mint.host ${long("t")} }}"`,
  HTTPS: `"HTTPS://${long("s")}{{ .outputs.mint.host }}"`,
  template: `"${OUTPUT_TEMPLATE}"`,
  list: `{["${long("l")}", "ok"]}`,
  markedList: `{[${JSON.stringify(marked("l"))}, "ok"]}`,
}

const MINT = `<Command id="mint" command="make" outputs={["host"]} />`

const runbook = (...blocks: ReadonlyArray<string>): string => `${blocks.join("\n\n")}\n`

interface Case {
  readonly name: string
  readonly runbook: string
}

const distinctProps = (props: ReadonlyArray<WrittenProp>): ReadonlyArray<WrittenProp> => [
  ...new Map(
    props.map((prop) => [prop.kind === "id" ? "id" : `${prop.kind} ${prop.name}`, prop]),
  ).values(),
]

const propsOf = (entries: Registry, entry: Entry): ReadonlyArray<WrittenProp> => {
  if ("variants" in entry)
    return distinctProps(entry.variants.flatMap((block) => writtenProps(entries, block)))
  if ("of" in entry) {
    const named = Object.hasOwn(entries, entry.of) ? entries[entry.of] : undefined
    return named === undefined ? [] : propsOf(entries, named)
  }
  return writtenProps(entries, entry)
}

const propCases = (tag: string, props: ReadonlyArray<WrittenProp>): ReadonlyArray<Case> =>
  props.flatMap((prop) =>
    prop.kind === "id"
      ? []
      : Object.entries(VALUES).flatMap(([shape, value]) => {
          const name = `${prop.kind} ${prop.name} ${shape}`
          const untitled = {
            name,
            runbook: runbook(MINT, `<${tag} id="${long("b")}" ${prop.name}=${value} />`),
          }
          return prop.name === "title"
            ? [untitled]
            : [
                untitled,
                {
                  name: `${name} titled`,
                  runbook: runbook(MINT, `<${tag} id="b" title="t" ${prop.name}=${value} />`),
                },
              ]
        }),
  )

const otherCases = (tag: string): ReadonlyArray<Case> => [
  // Twice, so the parser lists the id as taken: one alone lists nothing for a block with no required prop.
  {
    name: "long id",
    runbook: runbook(`<${tag} id="${long("b")}" />`, `<${tag} id="${long("b")}" />`),
  },
  {
    name: "dependsOn cycle",
    runbook: runbook(
      `<${tag} id="${long("a")}" dependsOn={["${long("c")}"]} />`,
      `<Command id="${long("c")}" command="ls" dependsOn={["${long("a")}"]} />`,
    ),
  },
  {
    name: "outputs named",
    runbook: runbook(
      `<Command id="${long("q")}" command="ls" outputs={["${long("o")}", "ok"]} />`,
      `<${tag} id="b" title="{{ .outputs.${long("q")}.other }}" />`,
    ),
  },
  {
    name: "unknown prop name",
    runbook: runbook(`<${tag} id="b1" ${`p${String.fromCodePoint(0x200c)}${long("a")}`}="v" />`),
  },
]

const DEPRECATED_IDS: ReadonlyArray<Case> = [
  {
    name: "githubAuthId names a long id",
    runbook: runbook(
      `<GitClone id="g" title="t" githubAuthId="${long("x")}" />`,
      `<GitHubAuth id="${long("x")}" title="t" />`,
    ),
  },
  {
    name: "awsAuthId names a long id",
    runbook: runbook(
      `<Command id="a" title="t" command="ls" awsAuthId="${long("x")}" githubAuthId="gh" />`,
      `<AwsAuth id="${long("x")}" title="t" />`,
      `<GitHubAuth id="gh" title="t" />`,
    ),
  },
]

type Problem = ConfigError | ConfigWarning

const problemsOf = (result: ParseResult): ReadonlyArray<Problem> =>
  result._tag === "Invalid"
    ? [...result.errors, ...result.warnings]
    : [
        ...result.document.blocks.flatMap((node) =>
          node._tag === "Misconfigured" ? node.errors : [],
        ),
        ...result.document.warnings,
      ]

interface Listed {
  readonly name: string
  readonly problems: ReadonlyArray<Problem> | Error
}

const listed = ({ name, runbook: source }: Case): Listed => {
  try {
    const result = parseRunbook(source, registry, { file: "/rb/runbook.mdx", appVersion: "9.9.9" })
    return { name, problems: problemsOf(result) }
  } catch (cause) {
    return { name, problems: new Error(`parsing the case threw: ${String(cause)}`, { cause }) }
  }
}

const stringsIn = (value: unknown, at: string): ReadonlyArray<readonly [string, string]> =>
  typeof value === "string"
    ? [[at, value]]
    : typeof value === "object" && value !== null
      ? Object.entries(value).flatMap(([key, inner]) => stringsIn(inner, `${at}.${key}`))
      : []

const textsOf = (problem: Problem): ReadonlyArray<readonly [string, string]> => [
  ...stringsIn(problem.message, "message"),
  ...stringsIn(problem.location, "location"),
  ...stringsIn(problem.suggestion, "suggestion"),
  ...stringsIn("expected" in problem ? problem.expected : undefined, "expected"),
]

const excerptOf = (text: string): string => {
  const at = Math.max(0, (INVISIBLE_CHARACTER.exec(text)?.index ?? 0) - 40)
  return markedOneLine(Array.from(text.slice(at)).slice(0, 120).join(""))
}

const wrongWith = (text: string): ReadonlyArray<string> => [
  ...(text.length > MAX_CHARACTERS ? [`${text.length} characters`] : []),
  ...(INVISIBLE_CHARACTER.test(text) ? ["an invisible character as it is"] : []),
  ...(/[\n\r\t]/.test(text) ? ["a line break or a tab"] : []),
]

const badTexts = (
  tag: string,
  name: string,
  problems: ReadonlyArray<Problem>,
): ReadonlyArray<string> => [
  ...new Set(
    problems.flatMap((problem) =>
      textsOf(problem).flatMap(([field, text]) =>
        wrongWith(text).map(
          (wrong) =>
            `${problem.code} at ${field} of ${tag} ${name}: ${wrong}, from "${excerptOf(text)}"`,
        ),
      ),
    ),
  ),
]

const FIX =
  "Quote the author's words where this message is built with said() (packages/core/src/domain/boilerplate/said.ts) or markedOneLine/markedOneLineWithin (packages/core/src/document/invisible.ts)."

const check = (tag: string, test: Listed): void => {
  const name = `${tag} ${test.name}`
  if (test.problems instanceof Error) throw test.problems
  if (test.problems.length === 0)
    throw new Error(
      `${name} reaches no message: change the case so the parser lists an error or a warning for it, or drop it`,
    )
  const bad = badTexts(tag, test.name, test.problems)
  if (bad.length > 0) throw new Error(`${bad.join("\n")}\n${FIX}`)
}

const reachesMessage = ({ problems }: Listed): boolean =>
  problems instanceof Error || problems.length > 0

const DROPPED_LIST = "configErrors.dropped.txt"

const TAG_LINE = "tag "

const DROPPED_LINES: ReadonlyArray<string> = readFileSync(
  resolve(import.meta.dirname, DROPPED_LIST),
  "utf8",
)
  .split("\n")
  .filter((line) => line !== "" && !line.startsWith("#"))

const HELD_TAGS: ReadonlyArray<string> = DROPPED_LINES.filter((line) =>
  line.startsWith(TAG_LINE),
).map((line) => line.slice(TAG_LINE.length))

const LISTED_DROPPED: ReadonlyArray<string> = DROPPED_LINES.filter(
  (line) => !line.startsWith(TAG_LINE),
)

const DROPPED = new Map<string, string>()

const PROP_CASES = new Set<string>()

for (const [tag, entry] of Object.entries(registry satisfies Registry)) {
  describe(tag, () => {
    const props = propCases(tag, propsOf(registry, entry)).map(listed)
    for (const test of props) {
      PROP_CASES.add(`${tag} ${test.name}`)
      if (!reachesMessage(test)) DROPPED.set(`${tag} ${test.name}`, tag)
    }
    const tests = [...props.filter(reachesMessage), ...otherCases(tag).map(listed)]
    for (const test of tests) {
      it(test.name, () => check(tag, test))
    }
  })
}

describe("deprecated ids", () => {
  for (const test of DEPRECATED_IDS.map(listed)) {
    it(test.name, () => check("deprecated ids", test))
  }
})

describe("a dependency in a cloned repository", () => {
  const at = "{{ .outputs.g.clone_path }}"
  const config = [
    "dependencies:",
    `  - name: ${JSON.stringify(marked("n"))}`,
    `    template-url: ${JSON.stringify(`${at}/${marked("u")}`)}`,
    '    output-folder: "./out"',
  ].join("\n")
  const file = "t/boilerplate.yml"
  const bytes = new TextEncoder().encode(config)
  const files = new Map([
    [
      Schema.decodeSync(RunbookPath)("t"),
      {
        _tag: "Found" as const,
        hash: Schema.decodeSync(ContentHash)(`sha256:${"0".repeat(64)}`),
        texts: [{ path: file, text: config, bytes, mode: 0o644 }],
      },
    ],
  ])

  it("quotes its name and url marked and cut", () => {
    const source = runbook('<GitClone id="g" title="t" />', '<Template id="b" path="t" />')
    const result = parseRunbook(
      source,
      registry,
      { file: "/rb/runbook.mdx", appVersion: "9.9.9" },
      files,
    )
    const problems = problemsOf(result)
    expect(problems.map((problem) => problem.code)).toContain("badFile")
    check("Template", { name: "cloned dependency", problems })
  })
})

describe("a dependency on the web", () => {
  const at = "https://example.com"
  const config = [
    "dependencies:",
    `  - name: ${JSON.stringify(marked("n"))}`,
    `    template-url: ${JSON.stringify(`${at}/${marked("u")}`)}`,
    '    output-folder: "./out"',
  ].join("\n")
  const file = "t/boilerplate.yml"
  const bytes = new TextEncoder().encode(config)
  const files = new Map([
    [
      Schema.decodeSync(RunbookPath)("t"),
      {
        _tag: "Found" as const,
        hash: Schema.decodeSync(ContentHash)(`sha256:${"0".repeat(64)}`),
        texts: [{ path: file, text: config, bytes, mode: 0o644 }],
      },
    ],
  ])

  it("quotes its name and url marked and cut", () => {
    const source = runbook('<Template id="b" path="t" />')
    const result = parseRunbook(
      source,
      registry,
      { file: "/rb/runbook.mdx", appVersion: "9.9.9" },
      files,
    )
    const problems = problemsOf(result)
    expect(problems.map((problem) => problem.code)).toContain("badFile")
    check("Template", { name: "dependency on the web", problems })
  })
})

describe("a sign-in no block names", () => {
  it("cuts the long ids of the sign-in and the script", () => {
    const source = runbook(
      `<AwsAuth id="${long("a")}" title="t" />`,
      `<Command id="${long("c")}" command="ls" />`,
    )
    const problems = problemsOf(
      parseRunbook(source, registry, { file: "/rb/runbook.mdx", appVersion: "9.9.9" }),
    )
    expect(problems.map((problem) => problem.code)).toContain("unusedSignIn")
    check("AwsAuth", { name: "unnamed sign-in", problems })
  })
})

describe("a script that reads $REPO_FILES and names no repository", () => {
  it("quotes its id and its file's path marked and cut", () => {
    const path = `${marked("s")}.sh`
    const text = 'cd "$REPO_FILES"'
    const bytes = new TextEncoder().encode(text)
    const files = new Map([
      [
        Schema.decodeSync(RunbookPath)(path),
        {
          _tag: "Found" as const,
          hash: Schema.decodeSync(ContentHash)(`sha256:${"0".repeat(64)}`),
          texts: [{ path, text, bytes, mode: 0o755 }],
        },
      ],
    ])
    const source = runbook(
      '<GitClone id="g" title="t" />',
      `<Command id="${long("c")}" path={${JSON.stringify(path)}} />`,
    )
    const problems = problemsOf(
      parseRunbook(source, registry, { file: "/rb/runbook.mdx", appVersion: "9.9.9" }, files),
    )
    expect(problems.map((problem) => problem.code)).toContain("unnamedRepository")
    check("Command", { name: "unnamed repository", problems })
  })
})

describe("a path in a cloned repository", () => {
  const at = "{{ .outputs.g.clone_path }}/x"
  const missing = new Map([[Schema.decodeSync(RunbookPath)(at), { _tag: "Missing" as const }]])

  it.each(["Check", "Command", "Finish", "Inputs", "Template"])(
    "says to copy what %s names into the runbook's folder",
    (tag) => {
      const result = parseRunbook(
        runbook('<GitClone id="g" title="t" />', `<${tag} id="b" title="t" path="${at}" />`),
        registry,
        { file: "/rb/runbook.mdx", appVersion: "9.9.9" },
        missing,
      )
      const errors = problemsOf(result).filter(({ code }) => code === "badFile")
      expect(errors.map(({ message }) => message)).toEqual([
        `\`path\` on <${tag} id="b"> names ${at}, which is in the repository <GitClone id="g"> makes. A block may use only the files that are in the runbook's folder when it opens, the ones a person trusts. Copy it into the runbook's folder, and set \`path\` to its path there.`,
      ])
    },
  )
})

describe("cases that list no message", () => {
  it(`are no more than ${DROPPED_LIST} lists: an entry leaves with its case, and none joins`, () => {
    shrinkOnly(LISTED_DROPPED, 290)
  })

  it(`are each listed in ${DROPPED_LIST}, for each tag it names`, () => {
    const held = new Set(HELD_TAGS)
    const onTheList = new Set(LISTED_DROPPED)
    const fresh = [...DROPPED]
      .filter(([name, tag]) => held.has(tag) && !onTheList.has(name))
      .map(([name]) => `${name} now lists no message: restore the check that gave it`)
    if (fresh.length > 0) throw new Error(fresh.join("\n"))
  })

  it(`are each still dropped, for each case ${DROPPED_LIST} lists`, () => {
    const held = new Set(HELD_TAGS)
    const registered = new Set(Object.keys(registry))
    const stale = [
      ...HELD_TAGS.filter((tag) => !registered.has(tag)).map(
        (tag) =>
          `remove this entry from ${DROPPED_LIST}: ${TAG_LINE}${tag} is no longer registered`,
      ),
      ...LISTED_DROPPED.filter((name) => !DROPPED.has(name)).map((name) =>
        PROP_CASES.has(name)
          ? `remove this entry from ${DROPPED_LIST}: ${name} lists a message now`
          : `remove this entry from ${DROPPED_LIST}: ${name} is no longer a case`,
      ),
      ...LISTED_DROPPED.flatMap((name) => {
        const tag = DROPPED.get(name)
        return tag !== undefined && !held.has(tag)
          ? [`add ${TAG_LINE}${tag} to ${DROPPED_LIST}, which lists ${name}`]
          : []
      }),
    ]
    const ordered = (lines: ReadonlyArray<string>) =>
      [...new Set(lines)].sort().join("\n") === lines.join("\n")
    if (!ordered(HELD_TAGS) || !ordered(LISTED_DROPPED))
      stale.push(`sort the tags and the cases of ${DROPPED_LIST}, and list each once`)
    if (stale.length > 0) throw new Error(stale.join("\n"))
  })
})

describe("the limits of a message", () => {
  it("holds a path and a name quoted, and is shorter than the values the cases write", () => {
    expect(SAID_PATH_CHARS + SAID_CHARS).toBeLessThanOrEqual(MAX_CHARACTERS)
    expect(MAX_CHARACTERS).toBeLessThan(LONG)
  })
})
