import { describe, expect, it } from "bun:test"
import { Result } from "effect"
import { boilerplateOptionsConfig } from "./boilerplateOptions.ts"
import { readConfigFile } from "./config.ts"

const written = (name: string, folder = "./o") =>
  `{name: ${name}, template-url: ./parts, output-folder: ${folder}}`

const foldersOf = (text: string) => {
  const read = readConfigFile(text)
  return Result.isSuccess(read)
    ? (read.success.dependencies ?? []).map((d) => `${d.name} ${d["output-folder"]}`)
    : read.failure.map(({ line, message }) => `${line}: ${message}`)
}

const [A, B] = [written("a"), written("b")]
const HIDDEN = `dependencies: [${A}]`
const BASE = `x: &b\n  dependencies: [${A}]\n`
const ONE = `  - name: d\n    template-url: ./parts\n`

describe("a boilerplate.yml's dependencies, as Boilerplate reads them", () => {
  it.each([
    ["merged at the top", `${BASE}<<: *b\n`, ["a ./o"]],
    ["merged from a map written there", `<<: {dependencies: [${A}]}\n`, ["a ./o"]],
    ["merged, then written", `${BASE}<<: *b\ndependencies: [${B}]\n`, ["b ./o"]],
    ["written, then merged", `${BASE}dependencies: [${B}]\n<<: *b\n`, ["b ./o"]],
    ["written empty, and merged", `${BASE}dependencies:\n<<: *b\n`, []],
    ["in two maps of a list", `${BASE}y: &c\n  dependencies: [${B}]\n<<: [*b, *c]\n`, ["a ./o"]],
    ["merged in a merged map", `${BASE}y: &c\n  <<: *b\n<<: *c\n`, ["a ./o"]],
    [
      "written in a map that merges them",
      `${BASE}y: &c\n  <<: *b\n  dependencies: [${B}]\n<<: *c\n`,
      ["b ./o"],
    ],
    ["under an anchored <<", `${BASE}&q <<: *b\n`, ["a ./o"]],
    ["under a quoted <<", `${BASE}"<<": *b\n`, []],
    ["under an alias of <<", `k: &k <<\n${BASE}*k : *b\n`, []],
    ["an alias of a list", `x: &b [${A}]\ndependencies: *b\n`, ["a ./o"]],
    ["an alias of an item", `x: &b ${A}\ndependencies: [*b, ${B}]\n`, ["a ./o", "b ./o"]],
    ["under an alias of their key", `x: &k dependencies\n*k : [${A}]\n`, ["a ./o"]],
    [
      "an anchor written again before its alias",
      `x: &b []\ny: &b [${A}]\ndependencies: *b\n`,
      ["a ./o"],
    ],
    [
      "an anchor written again after its alias",
      `x: &b [${A}]\ndependencies: *b\ny: &b []\n`,
      ["a ./o"],
    ],
    ["a folder merged", `x: &b {output-folder: ./m}\ndependencies:\n${ONE}    <<: *b\n`, ["d ./m"]],
    [
      "a folder merged and written",
      `x: &b {output-folder: ./m}\ndependencies:\n${ONE}    <<: *b\n    output-folder: ./o\n`,
      ["d ./o"],
    ],
    [
      "a folder that is an alias",
      `x: &b ../../out\ndependencies:\n${ONE}    output-folder: *b\n`,
      ["d ../../out"],
    ],
    [
      "a folder in a block text the file ends in",
      `dependencies:\n${ONE}    output-folder: |\n      ..`,
      ["d .."],
    ],
    [
      "a folder in a block text with a line feed after it",
      `dependencies:\n${ONE}    output-folder: |\n      ..\n`,
      ["d ..\n"],
    ],
    [
      "a folder in a block text that keeps its line feeds",
      `dependencies:\n${ONE}    output-folder: |+\n      ..\n\n`,
      ["d ..\n\n"],
    ],
    [
      "in an item whose first key has an anchor, above a block text",
      `dependencies:\n- &item name: d\n  template-url: ./parts\n  output-folder: >-\n    ./o\n`,
      ["d ./o"],
    ],
    [
      "in an item whose first key is an alias, above a block text",
      `x: &k name\ndependencies:\n- *k : d\n  template-url: ./parts\n  output-folder: >-\n    ./o\n`,
      ["d ./o"],
    ],
    ["in braces, with a space after each colon", `{x: , ${HIDDEN}, y: }\n`, ["a ./o"]],
    ["in braces, under a quoted key", `{"x":, ${HIDDEN}}\n`, ["a ./o"]],
    ["in a file with CRLF", `${BASE}<<: *b\n`.replaceAll("\n", "\r\n"), ["a ./o"]],
    ["in a file that starts with a byte order mark", `\uFEFF${BASE}<<: *b\n`, ["a ./o"]],
  ])("%s", (_, text, folders) => {
    expect(foldersOf(text)).toEqual([...folders])
  })

  it("has the settings a variable merges, with the text a number written there is", () => {
    const read = readConfigFile(
      "x: &b {type: enum, options: [p, q], order: 1_0}\nvariables:\n  - name: V\n    <<: *b\n",
    )
    expect(Result.isSuccess(read) && read.success.variables).toMatchObject([
      { name: "V", type: "enum", options: ["p", "q"], order: 10 },
    ])
  })

  it("gives a merged setting that is wrong the line it is written on", () => {
    const read = foldersOf(`x: &b\n  output-folder: 1_0\ndependencies:\n${ONE}    <<: *b\n`)
    expect(read).toEqual([expect.stringMatching(/^2: the `output-folder`/)])
  })
})

const LINE_ENDS =
  "which ends a line for Boilerplate and not for Runbooks: take it out, or write it as"

describe("a boilerplate.yml Boilerplate and Runbooks would read as different data is refused", () => {
  it.each([
    ...["0085", "2028", "2029"].map((code) => [
      `with U+${code} in a comment`,
      `variables: []\n# c${String.fromCodePoint(Number.parseInt(code, 16))}${HIDDEN}\n`,
      `2: It holds the character U+${code}, ${LINE_ENDS} \`\\u${code}\` in double quotes.`,
    ]),
    [
      "with a carriage return alone",
      `variables: []\n# c\r${HIDDEN}\n`,
      "2: It holds the character U+000D with no U+000A after it, which ends a line for Boilerplate and not for Runbooks: end each line with a line feed.",
    ],
    [
      "written as UTF-16",
      new TextDecoder().decode(Buffer.from("\uFEFF#\n", "utf16le")),
      "1: It holds the character U+0000, which text doesn't hold: save the file as UTF-8.",
    ],
    [
      "with a byte order mark further on",
      `variables: []\n\uFEFF${HIDDEN}\n`,
      "2: It holds the character U+FEFF, a byte order mark, past the start of the file: take it out.",
    ],
    [
      "with a directive",
      `# c\n%YAML 1.1\n---\n${HIDDEN}\n`,
      "2: It starts with a `%` directive, and Runbooks reads none: take it out.",
    ],
    [
      "with an anchor's name Boilerplate ends sooner",
      `dependencies:\n${ONE}    output-folder: &a:/../../x ./o\n`,
      "4: The anchor name `a:/../../x` holds more than letters, digits, `-` and `_`, and Boilerplate ends it there: rename it.",
    ],
    [
      "with a tag",
      `!!merge ${HIDDEN}\n`,
      "1: It holds the tag `!!merge`, and Runbooks reads no tags: take it out, and write a text in quotes.",
    ],
    [
      "with a question mark in braces",
      `{?${HIDDEN}}\n`,
      "1: A value inside `[ ]` or `{ }` starts with a `?`, which Boilerplate reads as the mark of a key: write the value in quotes.",
    ],
    ...["dependencies:,", "dependencies :,", "dependencies:"].map((key) => [
      `with \`${key}\` in braces, beside a merge that gives them`,
      `{<<: {${HIDDEN}}, ${key}}\n`,
      "1: A key inside `[ ]` or `{ }` has a `:` with no space after it, which Boilerplate reads as part of the key: put a space after the `:`.",
    ]),
    [
      "with a single quote Runbooks would take for the last",
      `dependencies:\n${ONE}    output-folder: 'x''\n#/../../../y'\n`,
      "4: A value in quotes isn't closed before a line indented too little: close it, or indent the line.",
    ],
    [
      "with a double quote Runbooks would take for the last",
      `dependencies:\n${ONE}    output-folder: "\\"\n#/../../../y"\n`,
      "4: A value in quotes isn't closed before a line indented too little: close it, or indent the line.",
    ],
    [
      "with a comment that hides how far a text is indented",
      `dependencies:\n${ONE}    output-folder: o\n    for_each:\n      -\n#c\n        foo\n      - ".."\n`,
      "8: A text takes in a line indented too little, which Boilerplate reads as what comes after it: put a space after the `#` of the comment above the text.",
    ],
    [
      "with a merge of a text",
      "<<: x\n",
      "1: A `<<` merges a map or a list of maps, and what it is given here is neither.",
    ],
    [
      "with a merge of an alias of a list",
      `x: &b [{${HIDDEN}}]\n<<: *b\n`,
      "1: A `<<` merges a map or a list of maps, and what it is given here is neither.",
    ],
  ])("%s", (_, text = "", problem = "") => {
    expect(foldersOf(text)).toEqual([problem])
  })

  it.each([
    [
      "a list repeated",
      `a0: &a0 [x, x]\n${Array.from({ length: 9 }, (_, i) => `a${i + 1}: &a${i + 1} [${Array(9).fill(`*a${i}`).join(", ")}]\n`).join("")}`,
      "too large to read",
    ],
    [
      "a merge repeated",
      `a0: &a0 {k: v}\n${Array.from({ length: 30 }, (_, i) => `a${i + 1}: &a${i + 1} {p: {<<: *a${i}}, q: {<<: *a${i}}}\n`).join("")}`,
      "too large to read",
    ],
    ["a merge of the map it is in", "x: &b\n  y:\n    <<: *b\n", "would hold itself"],
    ["lists 20,000 deep", `a: ${"[".repeat(20_000)}${"]".repeat(20_000)}\n`, "too deep to read"],
  ])("within a moment, for %s", (_, text, says) => {
    const start = performance.now()
    expect(foldersOf(text)[0]).toContain(says)
    expect(performance.now() - start).toBeLessThan(2_000)
  })
})

it("copies 10,000 nodes for a file's aliases, and no more", () => {
  const most = `a: &a [${Array(4_999).fill("x").join(", ")}]\nb: *a\nc: *a\n`
  expect(foldersOf(most)).toEqual([])
  expect(foldersOf(`${most}d: &d x\ne: *d\n`)).toEqual([
    expect.stringMatching(/^5: .*too large to read/),
  ])
})

describe("the config Boilerplate gets for an enum's options from an output", () => {
  it("changes them in the variable that has them merged, and in no other", () => {
    const rewritten = boilerplateOptionsConfig(
      'x: &b\n  type: enum\n  options: "{{ fromJson .outputs.a.b }}"\nvariables:\n  - name: V\n    <<: *b\n  - &w {name: W, type: enum, options: [p]}\n',
    )
    const read = readConfigFile(rewritten ?? "")
    expect(Result.isSuccess(read) && read.success.variables).toMatchObject([
      { name: "V", type: "string" },
      { name: "W", type: "enum", options: ["p"] },
    ])
  })
})
