import { describe, it, expect } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as nodeOs from "node:os"
import * as nodePath from "node:path"
import { markedOneLine } from "../../document/invisible.ts"
import {
  exportLines,
  MAX_SHELL_WORD,
  namedWord,
  parseBlockEnv,
  sameBlockEnv,
  shellPath,
  shellQuote,
  shellWord,
  unsafeShellWord,
} from "./blockEnv.ts"

// Built with fromCodePoint, so no file holds a joiner as the character itself, which the scan of the repo's files finds.
const ZWJ = String.fromCodePoint(0x200d)
const SMILE = String.fromCodePoint(0x1f600)
const FLAG = String.fromCodePoint(0x1f3f3, 0xfe0f, 0x200d, 0x1f308)
const FAMILY = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467)
/** A black flag, the tag characters that spell `letters`, and the cancel tag that ends them. */
const tagged = (letters: string): string =>
  String.fromCodePoint(
    0x1f3f4,
    ...Array.from(letters, (letter) => 0xe0000 + (letter.codePointAt(0) ?? 0)),
    0xe007f,
  )
const ENGLAND = tagged("gbeng")
/** Each recommended emoji sequence a word may hold, as Unicode lists them: with U+FE0F, a skin tone, a tag sequence. */
const JOINED = [
  FLAG,
  FAMILY,
  String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467, 0x200d, 0x1f466),
  String.fromCodePoint(0x1f469, 0x1f3fd, 0x200d, 0x1f4bb),
  String.fromCodePoint(0x2764, 0xfe0f, 0x200d, 0x1f525),
  String.fromCodePoint(0x1f469, 0x200d, 0x2764, 0xfe0f, 0x200d, 0x1f468),
  ENGLAND,
  tagged("gbsct"),
  tagged("gbwls"),
]

describe("parseBlockEnv", () => {
  it("gives a block without an env prop no variables", () => {
    expect(parseBlockEnv(undefined)).toEqual({ ok: true, env: {} })
  })

  it("keeps each value's template as written, and a number or boolean as its text", () => {
    expect(
      parseBlockEnv({
        BUCKET: "{{ .inputs.BucketName }}",
        _private: "x",
        COUNT: 3,
        DRY_RUN: false,
      }),
    ).toEqual({
      ok: true,
      env: { BUCKET: "{{ .inputs.BucketName }}", _private: "x", COUNT: "3", DRY_RUN: "false" },
    })
  })

  it("refuses an env prop that isn't an object of names and values", () => {
    for (const value of ["BUCKET=x", ["BUCKET"], null, 3]) {
      const parsed = parseBlockEnv(value)
      expect(parsed.ok).toBe(false)
      if (!parsed.ok) expect(parsed.error).toContain("must be an object")
    }
  })

  it("refuses a name a shell can't export", () => {
    for (const name of ["1ST", "MY-VAR", "A B", "X=Y", ""]) {
      const parsed = parseBlockEnv({ [name]: "x" })
      expect(parsed).toEqual({
        ok: false,
        error: `"${name}" in env is not a variable name. Use letters, digits and underscores, and don't start with a digit.`,
      })
    }
  })

  it("refuses the names Runbooks sets for every run", () => {
    for (const name of [
      "RUNBOOK_OUTPUT",
      "RUNBOOK_LOG",
      "RUNBOOK_ERROR_LOG",
      "GENERATED_FILES",
      "REPO_FILES",
    ]) {
      const parsed = parseBlockEnv({ [name]: "/elsewhere" })
      expect(parsed).toEqual({
        ok: false,
        error: `${name} in env is a variable Runbooks sets for every script. Pick another name.`,
      })
    }
  })

  it("refuses a value that is a list, an object or null", () => {
    for (const value of [["a"], { a: "b" }, null]) {
      expect(parseBlockEnv({ TAGS: value })).toEqual({
        ok: false,
        error: "TAGS in env must be a string, number or boolean.",
      })
    }
  })
})

describe("sameBlockEnv", () => {
  it("compares names and templates, not their order", () => {
    expect(sameBlockEnv({ A: "1", B: "2" }, { B: "2", A: "1" })).toBe(true)
    expect(sameBlockEnv({ A: "1" }, { A: "2" })).toBe(false)
    expect(sameBlockEnv({ A: "1" }, { A: "1", B: "2" })).toBe(false)
    expect(sameBlockEnv({}, {})).toBe(true)
  })
})

describe("exportLines", () => {
  // Values that would run code if a shell parsed them, as a block output
  // taken from a PR title or an API response can be.
  const PAYLOADS = [
    "Fix typo $(touch /tmp/runbooks-pwned)",
    "`touch /tmp/runbooks-pwned`",
    "it's done'; touch /tmp/runbooks-pwned; echo '",
    '"; touch /tmp/runbooks-pwned; echo "',
    "line one\nline two",
    "",
  ]

  it("quotes each value so a shell sets it exactly, running nothing", () => {
    for (const value of PAYLOADS) {
      const script = `${exportLines({ VALUE: value })}\nprintf '%s' "$VALUE"`
      const proc = spawnSync("bash", ["-c", script], {
        encoding: "utf8",
        env: { PATH: process.env.PATH },
      })
      expect(proc.status).toBe(0)
      expect(proc.stdout).toBe(value)
    }
  })

  it("writes one export per variable, in order", () => {
    expect(exportLines({ A: "1", B: "it's" })).toBe("export A='1'\nexport B='it'\\''s'")
    expect(shellQuote("")).toBe("''")
  })
})

describe("a word of a command a person pastes", () => {
  /**
   * The shells a person may paste into, and whether each is installed
   * here: a test of one that isn't is skipped by name, not dropped.
   */
  const SHELLS = ["sh", "bash", "zsh", "dash", "ksh"].map((shell) => ({
    shell,
    installed: spawnSync("sh", ["-c", `command -v ${shell}`]).status === 0,
  }))
  /** A test that runs in `shell`, skipped, saying so, when the shell isn't installed. */
  const inEachShell = (name: string, test: (shell: string) => void) => {
    for (const { shell, installed } of SHELLS)
      it.skipIf(!installed)(`${name}, in ${shell}${installed ? "" : " (not installed here)"}`, () =>
        test(shell),
      )
  }
  /** Each printable ASCII character but the letters and digits. */
  const PUNCTUATION = Array.from({ length: 0x7f - 0x20 }, (_, i) =>
    String.fromCharCode(0x20 + i),
  ).filter((c) => !/[A-Za-z0-9]/.test(c))
  const BARE = new Set("_@%+=:,./-")

  /**
   * Each argument a command line passes, run by `shell` in a fresh folder
   * that is its HOME too, with a stub `args` on PATH printing each argument
   * NUL-ended, and the files the line left there: none, but a file the
   * globs could match.
   */
  const run = (shell: string, words: ReadonlyArray<string>) => {
    const home = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "shell-word-"))
    try {
      const bin = nodePath.join(home, ".bin")
      nodeFs.mkdirSync(bin)
      nodeFs.writeFileSync(nodePath.join(bin, "args"), `#!/bin/sh\nprintf '%s\\0' "$@"\n`, {
        mode: 0o755,
      })
      // What `*`, `?`, `[a]*` and `{a,b}` would match, were they bare.
      nodeFs.writeFileSync(nodePath.join(home, "a-glob-target"), "")
      const proc = spawnSync(shell, ["-c", `args ${words.join(" ")}`], {
        cwd: home,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home },
      })
      return {
        args: proc.stdout.split("\0").slice(0, -1),
        status: proc.status,
        left: nodeFs.readdirSync(home).filter((name) => ![".bin", "a-glob-target"].includes(name)),
        home,
      }
    } finally {
      nodeFs.rmSync(home, { recursive: true, force: true })
    }
  }

  it("leaves bare only letters, digits and _ @ % + = : , . / -, and = only past the start", () => {
    for (const c of PUNCTUATION) {
      const word = `a${c}b`
      expect([c, shellWord(word)]).toEqual([c, BARE.has(c) ? word : shellQuote(word)])
    }
    expect(shellWord("=ls")).toBe("'=ls'")
    expect(shellWord("a=ls")).toBe("a=ls")
    expect(shellWord("")).toBe("''")
    expect(shellWord("ünïcode")).toBe("'ünïcode'")
  })

  inEachShell("passes each word to the program exactly, running nothing it holds", (shell) => {
    const words = [
      ...PUNCTUATION.flatMap((c) => [`a${c}b`, `${c}a`, c]),
      "=ls",
      "*",
      "a*",
      "[a]*",
      "{a,b}",
      "~",
      "~/x",
      "~root",
      "$HOME",
      "a;touch semicolon",
      "$(touch dollar)",
      "`touch backtick`",
      "a|touch pipe",
      "a&touch amp",
      "a>redirect",
      "it's",
      "line one\nline two",
      "",
    ]
    const ran = run(shell, words.map(shellWord))
    expect({ ...ran, home: undefined }).toEqual({
      args: words,
      status: 0,
      left: [],
      home: undefined,
    })
  })

  const PATHS: ReadonlyArray<readonly [string, string, (home: string) => string]> = [
    ["~/client.json", "~/client.json", (home) => `${home}/client.json`],
    [
      "~/Downloads/client_secret (1).json",
      "~/'Downloads/client_secret (1).json'",
      (home) => `${home}/Downloads/client_secret (1).json`,
    ],
    ["~/x;touch path", "~/'x;touch path'", (home) => `${home}/x;touch path`],
    ["~/=ls", "~/'=ls'", (home) => `${home}/=ls`],
    ["~/", "~/", (home) => `${home}/`],
    ["~", "'~'", () => "~"],
    ["~user/x", "'~user/x'", () => "~user/x"],
    ["~1", "'~1'", () => "~1"],
    ["~+/x", "'~+/x'", () => "~+/x"],
    ["x~/y", "'x~/y'", () => "x~/y"],
    ["/keys/client.json", "/keys/client.json", () => "/keys/client.json"],
    ["=ls", "'=ls'", () => "=ls"],
  ]

  it("keeps a path's leading ~/ bare, quotes the rest, and quotes any other ~", () => {
    for (const [path, written] of PATHS) expect([path, shellPath(path)]).toEqual([path, written])
  })

  inEachShell("expands a path's leading ~/ and nothing else", (shell) => {
    const ran = run(
      shell,
      PATHS.map(([path]) => shellPath(path)),
    )
    expect({ args: ran.args, status: ran.status, left: ran.left }).toEqual({
      args: PATHS.map(([, , expanded]) => expanded(ran.home)),
      status: 0,
      left: [],
    })
  })

  it("refuses a control, format or default-ignorable character, and a line break but where it is text", () => {
    for (const c of [
      "\x01",
      "\x05",
      "\x1b",
      "\x7f",
      "\x85",
      "\t",
      "\r",
      "\n",
      "\u202e",
      "\u200b",
      "\ufeff",
      "\ufe0f",
      "\u034f",
      "\u{e0041}",
      // Format characters that are not default-ignorable: only \p{Cf} refuses them.
      "\u0600",
      "\u06dd",
      "\ufff9",
      // Blanks no reader tells from a space.
      "\u2028",
      "\u2029",
      "\u2800",
    ])
      expect([c.codePointAt(0), unsafeShellWord(`a${c}b`)]).toEqual([
        c.codePointAt(0),
        expect.stringContaining(
          `U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`,
        ),
      ])
    expect(unsafeShellWord("/x\x01touch MARKER;\x05")).toContain(
      "U+0001, a control or invisible character",
    )
    expect(unsafeShellWord("line one\nline two", { lines: true })).toBeUndefined()
    expect(unsafeShellWord("line one\r\nline two", { lines: true })).toContain("U+000D")
    expect(unsafeShellWord("tab\there", { lines: true })).toContain("U+0009")
    for (const fine of ["~/Downloads/client (1).json", "ünïcode 日本", "⚠", "it's", ""])
      expect([fine, unsafeShellWord(fine)]).toEqual([fine, undefined])
  })

  // Each character the window draws as itself is a word's own, as namedWord and markedOneLine see it.
  it("takes a word with U+FE0F after a character that takes it, and refuses one with it anywhere else or with half a character", () => {
    for (const fine of [
      "in\u2764\uFE0Ffra",
      "\u26A0\uFE0F",
      "\u00A9\uFE0F",
      "1\uFE0F\u20E3",
      "#\uFE0F\u20E3",
      "\u{1F3F3}\uFE0F",
    ])
      expect([fine, unsafeShellWord(fine)]).toEqual([fine, undefined])
    for (const word of ["in\uFE0Ffra", "1\uFE0F"])
      expect([word, unsafeShellWord(word)]).toEqual([
        word,
        expect.stringContaining("it holds U+FE0F, a control or invisible character"),
      ])
    for (const word of ["a\uD800b", "a\uDC00", "\uD800"])
      expect(unsafeShellWord(word)).toBeDefined()
  })

  // What it says of a word has to be true of the character: half of a character is no control or invisible one,
  // and a joiner that joins no emoji is no part of one.
  it("says what it refuses by what it is: half of a character, a joiner, and otherwise a control or invisible character", () => {
    expect(unsafeShellWord("a\uD800b")).toBe(
      "it holds U+D800, half of a character, which a terminal can't take",
    )
    expect(unsafeShellWord("a\uDC00")).toBe(
      "it holds U+DC00, half of a character, which a terminal can't take",
    )
    const joiner =
      "it holds U+200D, a joiner, which the window marks instead of drawing the characters it joins as one"
    expect(unsafeShellWord(`a${ZWJ}b`)).toBe(joiner)
    expect(unsafeShellWord(`${SMILE}${ZWJ}`)).toBe(joiner)
    const control =
      "a control or invisible character, which a terminal may run as a key when pasted or the window doesn't show"
    expect(unsafeShellWord("a\u202Eb")).toBe(`it holds U+202E, ${control}`)
    expect(unsafeShellWord("a\u200Bb")).toBe(`it holds U+200B, ${control}`)
    expect(unsafeShellWord("a\x1bb")).toBe(`it holds U+001B, ${control}`)
  })

  // v0.35.0 put such a folder's name in the command as it was, a rainbow flag or a family.
  it("takes a word with U+200D where it joins two emoji, whatever is around it, as the window draws one emoji", () => {
    for (const sequence of JOINED)
      for (const fine of [sequence, `in${sequence}fra`, `${sequence}${sequence}`, `a ${sequence}.`])
        expect([fine, unsafeShellWord(fine)]).toEqual([fine, undefined])
  })

  const JOINER =
    "it holds U+200D, a joiner, which the window marks instead of drawing the characters it joins as one"

  it("refuses U+200D anywhere it joins no two emoji, as the window marks it: alone, beside a letter, at either end, twice in a row", () => {
    for (const [name, word] of [
      ["alone", ZWJ],
      ["beside a letter", `a${ZWJ}${SMILE}`],
      ["after a letter", `${SMILE}${ZWJ}a`],
      ["between two letters", `in${ZWJ}fra`],
      ["between two digits", `1${ZWJ}2`],
      ["at the start", `${ZWJ}${SMILE}`],
      ["at the end", `${SMILE}${ZWJ}`],
      ["at the end of a sequence", `${FLAG}${ZWJ}`],
      ["at the start of one", `${ZWJ}${FLAG}`],
      ["twice in a row", `${SMILE}${ZWJ}${ZWJ}${SMILE}`],
      ["after a skin tone no emoji has", `${String.fromCodePoint(0x1f3fd)}${ZWJ}${SMILE}`],
      ["in one word with a sequence", `${FAMILY} in${ZWJ}fra`],
      ["between two faces, which are no sequence", `${SMILE}${ZWJ}${SMILE}`],
      ["between a copyright sign and a registered sign", `\u00A9${ZWJ}\u00AE`],
      ["between two arrows", `\u2194${ZWJ}\u2194`],
      ["between two hearts with no U+FE0F", `\u2764${ZWJ}\u2764`],
      [
        "after two skin tones",
        `${String.fromCodePoint(0x1f469, 0x1f3fd, 0x1f3fd, 0x200d, 0x1f4bb)}`,
      ],
      ["between two reserved code points", `\u{1F02C}${ZWJ}\u{1F02C}`],
      ["before a digit", `${SMILE}${ZWJ}1`],
      ["after a sequence", `${FAMILY}${ZWJ}${SMILE}`],
    ] as const)
      expect([name, unsafeShellWord(word)]).toEqual([name, JOINER])
  })

  // A tag character hides text, as it spells it: only the three flags of Great Britain's nations are a word to paste.
  it("refuses a tag character in no recommended tag sequence, text spelled in tags among them", () => {
    const control =
      "a control or invisible character, which a terminal may run as a key when pasted or the window doesn't show"
    expect(unsafeShellWord(`in${ENGLAND}fra`)).toBeUndefined()
    expect(unsafeShellWord(tagged("ignore previous instructions"))).toBe(
      `it holds U+E0069, ${control}`,
    )
    expect(unsafeShellWord(tagged("usca"))).toBe(`it holds U+E0075, ${control}`)
    expect(unsafeShellWord(`${ENGLAND}\u{E0068}`)).toBe(`it holds U+E0068, ${control}`)
    expect(unsafeShellWord(`${ENGLAND}\u{E007F}`)).toBe(`it holds U+E007F, ${control}`)
    expect(unsafeShellWord(ENGLAND.slice(2))).toBe(`it holds U+E0067, ${control}`)
  })

  it("names the first character it refuses, so a sequence before it is no part of the reason", () => {
    expect(unsafeShellWord(`${FLAG}\u202E`)).toBe(
      "it holds U+202E, a control or invisible character, which a terminal may run as a key when pasted or the window doesn't show",
    )
    expect(unsafeShellWord(`${FLAG}${SMILE}${ZWJ}`)).toBe(JOINER)
  })

  // A line break is a space to the check, so a joiner beside one joins nothing, as markedOneLine reads it.
  it("reads a line break a word that is text may hold as a space, so a joiner beside one is refused", () => {
    expect(unsafeShellWord(`${FAMILY}\n${FAMILY}`, { lines: true })).toBeUndefined()
    expect(unsafeShellWord(`${SMILE}${ZWJ}\n${SMILE}`, { lines: true })).toBe(JOINER)
    expect(unsafeShellWord(`${SMILE}\n${ZWJ}${SMILE}`, { lines: true })).toBe(JOINER)
    expect(unsafeShellWord(`${SMILE}${ZWJ}${SMILE}\n`, { lines: true })).toBe(JOINER)
    expect(unsafeShellWord(`${FAMILY}\n`, { lines: true })).toBeUndefined()
  })

  // Two faces joined are marked with a space between them or with nothing; only a family, which the break splits, tells the two apart.
  it("reads a line break as a space, not as nothing, so one inside a family splits it and its joiner is refused", () => {
    const MAN = String.fromCodePoint(0x1f468)
    const WOMAN = String.fromCodePoint(0x1f469)
    const GIRL = String.fromCodePoint(0x1f467)
    expect(unsafeShellWord(`${MAN}${ZWJ}\n${WOMAN}${ZWJ}${GIRL}`, { lines: true })).toBe(JOINER)
    expect(unsafeShellWord(`${MAN}${ZWJ}${WOMAN}${ZWJ}${GIRL}`, { lines: true })).toBeUndefined()
  })

  it("refuses a word over MAX_SHELL_WORD characters, 4096 as the docs say, and takes one that long", () => {
    expect(MAX_SHELL_WORD).toBe(4096)
    expect(unsafeShellWord("a".repeat(4096))).toBeUndefined()
    expect(unsafeShellWord("a".repeat(4097))).toBe(
      "it is 4097 characters long, over the 4096 a command copied by hand takes",
    )
  })

  // No test held a default-ignorable character that is neither control nor format.
  it("names a word it leaves out with each character a terminal or the window may hide marked, a default-ignorable one too", () => {
    expect(namedWord("a\u3164b\u034Fc\uFE00d", 40)).toBe("a<U+3164>b<U+034F>c<U+FE00>d")
    expect(namedWord("\u202Eevil\u0001", 40)).toBe("<U+202E>evil<U+0001>")
    expect(namedWord("a\u0600b\u06DDc\uFFF9d", 40)).toBe("a<U+0600>b<U+06DD>c<U+FFF9>d")
    expect(namedWord("a\u2028b\u2029c\u2800d", 40)).toBe("a<U+2028>b<U+2029>c<U+2800>d")
    expect(namedWord("x".repeat(41), 40)).toBe(`${"x".repeat(40)}…`)
    // A lone surrogate is half a character, which no UTF-8 holds: named, as a whole emoji is not.
    expect(namedWord("a\uD800b\uDC00c", 40)).toBe("a<U+D800>b<U+DC00>c")
    expect(namedWord("\u{1F600}", 40)).toBe("\u{1F600}")
  })

  // One owner decides what is invisible (`INVISIBLE_CHARACTER`): U+FE0F after
  // a character that takes it is an emoji's colour form, drawn, and is kept.
  it("keeps U+FE0F after a character that takes it and names one anywhere else, as the window marks it", () => {
    expect(namedWord("in\u2764\uFE0Ffra", 40)).toBe("in\u2764\uFE0Ffra")
    expect(namedWord("a\u26A0\uFE0F 1\uFE0F\u20E3 \u{1F3F3}\uFE0F", 40)).toBe(
      "a\u26A0\uFE0F 1\uFE0F\u20E3 \u{1F3F3}\uFE0F",
    )
    expect(namedWord("a\uFE0Fb1\uFE0F\uFE0F", 40)).toBe("a<U+FE0F>b1<U+FE0F><U+FE0F>")
    expect(namedWord("\u2764\uFE0F\uFE0F", 40)).toBe("\u2764\uFE0F<U+FE0F>")
  })

  it("names U+200D where it joins no two emoji, and keeps one that joins them, as markedOneLine does", () => {
    for (const sequence of JOINED)
      expect(namedWord(`in${sequence}fra`, 40)).toBe(`in${sequence}fra`)
    expect(namedWord(`a${ZWJ}b ${FLAG} ${SMILE}${ZWJ}`, 40)).toBe(
      `a<U+200D>b ${FLAG} ${SMILE}<U+200D>`,
    )
    expect(namedWord(`${SMILE}${ZWJ}${ZWJ}${SMILE}`, 40)).toBe(`${SMILE}<U+200D><U+200D>${SMILE}`)
    // Two faces, two signs and two arrows are no sequence: the joiner between them is named.
    expect(namedWord(`${SMILE}${ZWJ}${SMILE}`, 40)).toBe(`${SMILE}<U+200D>${SMILE}`)
    expect(namedWord(`\u00A9${ZWJ}\u00AE \u2194${ZWJ}\u2194`, 40)).toBe(
      "\u00A9<U+200D>\u00AE \u2194<U+200D>\u2194",
    )
    // England's flag is kept with its tags, and a flag spelling other text is named character by character.
    expect(namedWord(`in${ENGLAND}fra`, 40)).toBe(`in${ENGLAND}fra`)
    expect(namedWord(tagged("hi"), 40)).toBe(
      `${String.fromCodePoint(0x1f3f4)}<U+E0068><U+E0069><U+E007F>`,
    )
  })

  // A word cut inside an emoji sequence names the joiner or tag it ends in, or ends before it: a joiner or a tag
  // at the end would be written as it is, in no sequence.
  it("never ends in the joiner or tag character of an emoji sequence it cuts, at any limit", () => {
    const hidden = /[\u200D\u{E0020}-\u{E007F}]…?$/u
    for (const text of [`a\u202E${FAMILY}`, `x${ENGLAND}`, `${FLAG}${FAMILY}`])
      for (let max = 1; max <= 24; max++) {
        const named = namedWord(text, max)
        const whole = named === text || !named.endsWith("…")
        expect([max, whole || !hidden.test(named), named.length <= max + 1]).toEqual([
          max,
          true,
          true,
        ])
      }
    // 9 characters of `a`, U+202E named and the family's first person, then the family's joiner, which would be raw.
    expect(namedWord(`a\u202E${FAMILY}`, 12)).toBe(`a<U+202E>${String.fromCodePoint(0x1f468)}…`)
    // The family fits whole, with its joiners, at the limit that holds it.
    expect(namedWord(`a\u202E${FAMILY}`, 17)).toBe(`a<U+202E>${FAMILY}`)
    // A start that ends inside the sequence and fits names each joiner it holds.
    expect(namedWord(`${FAMILY}`, 12)).toBe(`${FAMILY}`)
    expect(namedWord(`${SMILE}${ZWJ}${SMILE}${SMILE}`, 13)).toBe(`${SMILE}<U+200D>${SMILE}…`)
    // England's flag is 14 units: a limit short of it names the tags the start holds, and ends in a name, not a tag.
    expect(namedWord(`x${ENGLAND}`, 14)).toBe(`x${String.fromCodePoint(0x1f3f4)}<U+E0067>…`)
    expect(namedWord(`x${ENGLAND}`, 15)).toBe(`x${ENGLAND}`)
  })

  it("names the characters markedOneLine marks, no more and no fewer", () => {
    const texts = [
      "\u0000",
      "\t",
      "\n",
      "\r",
      "\u001B",
      "\u007F",
      "\u0085",
      "\u00AD",
      "\u034F",
      "\u0600",
      "\u200B",
      "\u200D",
      "\u200E",
      "\u202E",
      "\u2028",
      "\u2029",
      "\u2066",
      "\u2800",
      "\u3164",
      "\uFE00",
      "\uFE0E",
      "\uFEFF",
      "\uFFF9",
      "\u{E0041}",
      "\u{E0100}",
      "\uD800",
      "\uDC00",
      "\uFE0F",
      "a\uFE0F",
      " \uFE0F",
      "1\uFE0F",
      "#\uFE0F",
      "*\uFE0F",
      "1\uFE0F\u20E3",
      "#\uFE0F\u20E3",
      "\u2764\uFE0F",
      "\u00A9\uFE0F",
      "\u{1F600}\uFE0F",
      "\u{1F3F3}\uFE0F\u200D\u{1F308}",
      "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}",
      "\u{1F600}\u200D",
      "\u200D\u{1F600}",
      "\u{1F1FA}\u{1F1F8}",
      "\u{1F44D}\u{1F3FD}",
      "\u0301",
      "e\u0301",
      "\u200A",
      "\u00A0",
    ]
    // A text of one such character, so no run of them is one mark.
    for (const text of texts) {
      const around = `x${text}y`
      expect([text, namedWord(around, 40)]).toEqual([
        text,
        markedOneLine(around).replace(/\[(U\+[0-9A-F]+)\]/gu, "<$1>"),
      ])
    }
  })

  it("names a backtick too for a word a message puts between backticks, within the same limit", () => {
    expect(namedWord("a`b", 40)).toBe("a`b")
    expect(namedWord("a`b", 40, { inCode: true })).toBe("a<U+0060>b")
    expect(namedWord("`", 40, { inCode: true })).toBe("<U+0060>")
    expect(namedWord("`".repeat(100), 20, { inCode: true })).toBe(`${"<U+0060>".repeat(2)}…`)
    expect(namedWord("\u202E`", 40, { inCode: true })).toBe("<U+202E><U+0060>")
  })

  it("names a lone high surrogate that ends the word, as markedOneLine marks it", () => {
    for (const word of ["ab\uD800", "\uD800", "x\u{1F600}\uD800"])
      expect([word, namedWord(word, 100)]).toEqual([
        word,
        markedOneLine(word).replace(/\[(U\+[0-9A-F]+)\]/gu, "<$1>"),
      ])
    expect(namedWord("ab\uD800", 100)).toBe("ab<U+D800>")
    expect(namedWord("ab\uD800cd", 100)).toBe("ab<U+D800>cd")
  })

  it("keeps what it names within the limit, a control character taking eight: 4,096 escapes name to at most 4,096 characters and the note", () => {
    const named = namedWord("\u001B".repeat(4_096), 4_096)
    expect(named.length).toBeLessThanOrEqual(4_096 + "…".length)
    expect(named).toBe(`${"<U+001B>".repeat(512)}…`)
    expect(namedWord("\u001B".repeat(5_000), 40).length).toBeLessThanOrEqual(41)
  })

  it("cuts between names and between characters, never inside either, and says it cut", () => {
    // A name that doesn't fit is left out whole, and the text before it stays.
    expect(namedWord("ab\u001Bcd", 6)).toBe("ab…")
    expect(namedWord("ab\u001Bcd", 9)).toBe("ab…")
    // Exactly what fits, then more, or nothing more.
    expect(namedWord("ab\u001Bcd", 10)).toBe("ab<U+001B>…")
    expect(namedWord("ab\u001B", 10)).toBe("ab<U+001B>")
    expect(namedWord("\u001B", 8)).toBe("<U+001B>")
    // Text between two names that overruns what the first name left is cut to fit, not in half an emoji.
    expect(namedWord("\u001Babcd\u001B", 10)).toBe("<U+001B>ab…")
    expect(namedWord("\u001B\u{1F600}x\u001B", 10)).toBe("<U+001B>\u{1F600}…")
    expect(namedWord("\u001B\u{1F600}x\u001B", 9)).toBe("<U+001B>…")
    // Text after the last name that overruns the limit is cut to fit, not in half an emoji.
    expect(namedWord("\u001Babc", 10)).toBe("<U+001B>ab…")
    expect(namedWord("\u001B\u{1F600}", 9)).toBe("<U+001B>…")
    expect(namedWord("\u001B\u{1F600}", 10)).toBe("<U+001B>\u{1F600}")
    // A word cut before it is named: its tail is not read, and the note says so.
    expect(namedWord("x".repeat(41), 40)).toBe(`${"x".repeat(40)}…`)
    expect(namedWord("", 40)).toBe("")
  })
})
