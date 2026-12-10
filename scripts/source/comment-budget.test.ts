import { describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  BUDGET,
  DIRECTIVES,
  type DiffReport,
  type FileKind,
  type LineClass,
  NotMeasuredError,
  classifyLines,
  isCounted,
  kindOf,
  measureDiff,
  measureTree,
  shareOf,
} from "../comment-budget.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")
const COUNTER = path.join(ROOT, "scripts/comment-budget.ts")

const classes = (file: string, lines: ReadonlyArray<string>): LineClass[] =>
  classifyLines(file, lines.join("\n"))

const forOne = (kind: FileKind): number => Math.ceil(1 / BUDGET[kind])
const PROD = forOne("production")

const code = (count: number, from = 0): string =>
  Array.from({ length: count }, (_, at) => `export const v${from + at} = ${from + at}\n`).join("")

interface Repo {
  readonly root: string
  readonly write: (file: string, text: string) => void
  readonly git: (...args: ReadonlyArray<string>) => string
  readonly commit: () => string
}

const withRepo = async (check: (repo: Repo) => Promise<void> | void): Promise<void> => {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "runbooks-budget-")))
  const root = path.join(home, "repo")
  mkdirSync(root)
  writeFileSync(path.join(home, ".gitconfig"), "")
  const env = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: home,
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Budget",
    GIT_AUTHOR_EMAIL: "budget@example.com",
    GIT_COMMITTER_NAME: "Budget",
    GIT_COMMITTER_EMAIL: "budget@example.com",
  }
  const git = (...args: ReadonlyArray<string>): string => {
    const run = Bun.spawnSync(["git", ...args], { cwd: root, env, stderr: "pipe" })
    if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`)
    return run.stdout.toString().trim()
  }
  const repo: Repo = {
    root,
    write: (file, text) => {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      writeFileSync(path.join(root, file), text)
    },
    git,
    commit: () => {
      git("add", "-A")
      git("commit", "-q", "--allow-empty", "-m", "a change")
      return git("rev-parse", "HEAD")
    },
  }
  try {
    git("init", "-q", "-b", "work")
    repo.write("README.md", "# A repository\n")
    await check(repo)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

const filesOf = (report: DiffReport) =>
  [...report.files]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map(({ path: file, commentAdded, commentRemoved, codeAdded, codeRemoved }) => ({
      file,
      comment: [commentAdded, commentRemoved],
      code: [codeAdded, codeRemoved],
    }))

const counter = (repo: Repo, args: ReadonlyArray<string>, stdin?: string) => {
  const run = Bun.spawnSync([process.execPath, COUNTER, ...args], {
    cwd: repo.root,
    stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
    stdout: "pipe",
    stderr: "pipe",
  })
  return { exit: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() }
}

describe("the budget", () => {
  it("is 1% of the lines of production code and 0.5% of those of test code", () => {
    expect(BUDGET).toEqual({ production: 0.01, test: 0.005 })
  })
})

describe("a line's class", () => {
  it("is comment when nothing but comments and whitespace is on it, and code when it has code and a trailing comment", () => {
    expect(
      classes("a.ts", [
        "// one",
        "  /* two */ /* three */",
        "const a = 1 // four",
        "",
        "/**",
        " * five",
        " */",
      ]),
    ).toEqual(["comment", "comment", "code", "blank", "comment", "comment", "comment"])
  })

  it("is code for what only looks like a comment in a string, a template, a regex or JSX text", () => {
    expect(
      classes("a.tsx", [
        'const s = "// no"',
        "const t = `",
        "// in a template",
        "`",
        "const r = /\\/\\/ no/",
        "const j = <p>// JSX text</p>",
      ]),
    ).toEqual(["code", "code", "code", "code", "code", "code"])
  })

  it("is comment for a JSX `{/* */}` on its own line, and for a container that holds only a comment", () => {
    expect(
      classes("a.tsx", [
        "const j = (",
        "  <div>",
        "    {/* only a comment */}",
        "    {",
        "      // only a comment",
        "    }",
        "  </div>",
        ")",
      ]),
    ).toEqual(["code", "code", "comment", "comment", "comment", "comment", "code", "code"])
  })

  it("reads CSS with postcss's tokenizer, so a `//` in a url is code", () => {
    expect(
      classes("a.css", ["/* a */", 'a { background: url("//x"); } /* b */', "/*", " c", "*/"]),
    ).toEqual(["comment", "code", "comment", "comment", "comment"])
  })

  it("reads shell with unbash: a `#` in a heredoc is code, and a comment in a substitution is a comment", () => {
    expect(
      classes("a.sh", [
        "#!/usr/bin/env bash",
        "# a",
        "echo hi # b",
        "cat <<EOF",
        "# in a heredoc",
        "EOF",
        "x=$(",
        "  # in a substitution",
        "  echo y",
        ")",
      ]),
    ).toEqual([
      "directive",
      "comment",
      "code",
      "code",
      "code",
      "code",
      "code",
      "comment",
      "code",
      "code",
    ])
  })

  it("reads a workflow's `run:` block as shell, and its github-script `script:` block as code", () => {
    expect(
      classes(".github/workflows/x.yml", [
        "# a",
        "jobs:",
        "  j:",
        "    runs-on: x",
        "    steps:",
        "      - run: |",
        "          # in a run block",
        "          echo ${{ github.sha }} # trailing",
        "      - uses: actions/github-script@v7",
        "        with:",
        "          script: |",
        "            // a JS comment",
        "            core.info('x')",
      ]),
    ).toEqual([
      "comment",
      "code",
      "code",
      "code",
      "code",
      "code",
      "comment",
      "code",
      "code",
      "code",
      "code",
      "code",
      "code",
    ])
  })

  it("is comment in TOML for a line whose first character is `#`, inside a multi-line string too", () => {
    expect(classes("a.toml", ["# a", "k = 1 # b", 's = """', "# in a string", '"""'])).toEqual([
      "comment",
      "code",
      "code",
      "comment",
      "code",
    ])
  })

  it("is directive in the justfile for the doc line `just --list` prints, and comment for the rest", () => {
    expect(
      classes("justfile", [
        "# lists the recipes",
        "default:",
        "    just --list",
        "",
        "# a loose comment",
        "",
        "# with a default",
        'greet name="x":',
        "    echo {{name}}",
        "",
        "# not listed",
        "[private]",
        "build:",
        "    #!/usr/bin/env bash",
        "    # a body comment",
        "    echo",
        "",
        "# not listed either",
        "_hidden:",
        "    echo",
        "",
        "# replaced by its doc attribute",
        '[doc("says hello")]',
        "hello:",
        "    echo",
      ]),
    ).toEqual([
      "directive",
      "code",
      "code",
      "blank",
      "comment",
      "blank",
      "directive",
      "code",
      "code",
      "blank",
      "comment",
      "code",
      "code",
      "directive",
      "comment",
      "code",
      "blank",
      "comment",
      "code",
      "code",
      "blank",
      "comment",
      "code",
      "code",
      "code",
    ])
  })
})

const DIRECTIVE_FIXTURES: Readonly<
  Record<string, readonly [file: string, lines: ReadonlyArray<string>, at: number]>
> = {
  shebang: ["a.sh", ["#!/bin/sh", "echo"], 0],
  "@ts-": ["a.ts", [`// @ts-${"expect"}-error a reason`, "f()"], 0],
  "/// <reference": ["a.ts", ['/// <reference types="bun" />', "f()"], 0],
  "cspell:": ["a.ts", ["// cspell:ignore qwzx", "f()"], 0],
  "# shellcheck": ["a.sh", ["#!/bin/sh", `# shellcheck ${"disable"}=SC2034`, "x=1"], 1],
  "justfile recipe doc line": [
    "justfile",
    ["# lists the recipes", "default:", "    just --list"],
    0,
  ],
  "yaml-language-server:": ["a.yml", ["# yaml-language-server: $schema=x.json", "a: 1"], 0],
  "@__PURE__": ["a.ts", ["const a =", "  /* @__PURE__ */", "  make()"], 1],
  "#__PURE__": ["a.ts", ["const a =", "  /*#__PURE__*/", "  make()"], 1],
  "/*!": ["a.ts", ["/*! Copyright kept by the minifier */", "f()"], 0],
  "@license": ["a.ts", ["/** @license MIT */", "f()"], 0],
}

describe("a directive", () => {
  it("has a fixture for each kind DIRECTIVES names", () => {
    expect(Object.keys(DIRECTIVE_FIXTURES).sort()).toEqual(
      DIRECTIVES.map(({ name }) => name).sort(),
    )
  })

  it.each(Object.entries(DIRECTIVE_FIXTURES))(
    "counts neither as comment nor code: %s",
    (_, fixture) => {
      const [file, lines, at] = fixture
      expect(classes(file, lines)[at]).toBe("directive")
    },
  )

  it("is found in its other spellings: a doc comment, a reference with no space, and @ts- with another word", () => {
    expect(
      classes("a.ts", [
        `/** @ts-${"expect"}-error a reason */`,
        '///<reference types="bun" />',
        `// @ts-${"ignore"} a reason`,
        "f()",
      ]),
    ).toEqual(["directive", "directive", "directive", "code"])
  })

  it("is a `/*!` block that holds a license or copyright, in any case, and a `/**` only with @license", () => {
    expect(
      classes("a.ts", [
        "/*! LICENSE: MIT */",
        "/*! kept by the minifier */",
        "/** about the license */",
        "/** @license MIT */",
        "f()",
      ]),
    ).toEqual(["directive", "comment", "comment", "directive", "code"])
    expect(
      classes("a.css", ["/*!", " * a stylesheet", " * Licensed MIT", " */", "a { color: red }"]),
    ).toEqual(["directive", "directive", "directive", "directive", "code"])
    expect(classes("a.ts", ["/*!", " * plain words", " */", "f()"])).toEqual([
      "comment",
      "comment",
      "comment",
      "code",
    ])
  })
})

describe("the files counted", () => {
  it("are the tracked source, CSS, shell, YAML and TOML files and the justfile", () => {
    const counted = [
      ".ts",
      ".tsx",
      ".js",
      ".jsx",
      ".mjs",
      ".cjs",
      ".mts",
      ".cts",
      ".css",
      ".sh",
      ".yml",
      ".yaml",
      ".toml",
    ].map((extension) => `a/b${extension}`)
    expect([...counted, "justfile"].filter((file) => !isCounted(file))).toEqual([])
  })

  it("leave out docs/, every path with a testdata/ folder, and Markdown and patch files", () => {
    expect(
      [
        "docs/src/a.ts",
        "testdata/a.ts",
        "blocks/command/testdata/a/script.sh",
        "README.md",
        "blocks/a/docs.mdx",
        "baseline/behaviour-changes/a.patch",
      ].filter(isCounted),
    ).toEqual([])
  })

  it("are test code under e2e/, test-utils/ and integration/ or with `.test.` in the name, and production code otherwise", () => {
    const kinds: Record<string, FileKind> = {
      "a/b.test.ts": "test",
      "a/b.test.tsx": "test",
      "e2e/fixtures.ts": "test",
      "packages/core/src/test-utils/a.ts": "test",
      "packages/platform-node/src/integration/a.ts": "test",
      "packages/core/src/a.ts": "production",
      "blocks/command/block.ts": "production",
      "scripts/a.ts": "production",
    }
    expect(Object.fromEntries(Object.keys(kinds).map((file) => [file, kindOf(file)]))).toEqual(
      kinds,
    )
  })
})

describe("what a branch adds to its base", () => {
  it("is within its kind's budget of the code it adds, and over it past that, naming the file", async () => {
    await withRepo(async (repo) => {
      const base = repo.commit()
      repo.write("src/a.ts", `${code(PROD)}// one\n`)
      const within = await measureDiff(repo.root, base)
      expect([within.kinds.production, within.over]).toEqual([
        { netComment: 1, netCode: PROD, share: 1 / (PROD + 1), over: false },
        false,
      ])
      repo.write("src/a.ts", `${code(PROD)}// one\n// two\n`)
      const over = await measureDiff(repo.root, base)
      expect([over.over, filesOf(over)]).toEqual([
        true,
        [{ file: "src/a.ts", comment: [2, 0], code: [PROD, 0] }],
      ])
    })
  })

  it("is over at exactly its kind's budget, and within for a change that adds no comment line", async () => {
    await withRepo(async (repo) => {
      repo.write("src/gone.ts", `${code(10)}// a\n`)
      const base = repo.commit()
      repo.write("src/a.ts", `${code(PROD - 1)}// one\n`)
      expect((await measureDiff(repo.root, base)).kinds.production).toEqual({
        netComment: 1,
        netCode: PROD - 1,
        share: 1 / PROD,
        over: true,
      })
      rmSync(path.join(repo.root, "src/a.ts"))
      repo.write("src/gone.ts", code(2))
      expect((await measureDiff(repo.root, base)).kinds.production).toEqual({
        netComment: -1,
        netCode: -8,
        share: 0,
        over: false,
      })
    })
  })

  it("costs nothing for a comment reworded", async () => {
    await withRepo(async (repo) => {
      repo.write("src/a.ts", `${code(10)}// the old words\n`)
      const base = repo.commit()
      repo.write("src/a.ts", `${code(10)}// the new words\n`)
      const report = await measureDiff(repo.root, base)
      expect([report.over, report.kinds.production.netComment]).toEqual([false, 0])
    })
  })

  it("is over for a comment added while code goes", async () => {
    await withRepo(async (repo) => {
      repo.write("src/a.ts", code(10))
      const base = repo.commit()
      repo.write("src/a.ts", `${code(5)}// why\n`)
      const report = await measureDiff(repo.root, base)
      expect([report.kinds.production, report.over]).toEqual([
        { netComment: 1, netCode: -5, share: 1, over: true },
        true,
      ])
    })
  })

  it("counts what is committed, staged, changed and untracked", async () => {
    await withRepo(async (repo) => {
      repo.write("src/changed.ts", code(1))
      const base = repo.commit()
      repo.write("src/committed.ts", "// a\n")
      repo.commit()
      repo.write("src/staged.ts", "// a\n")
      repo.git("add", "src/staged.ts")
      repo.write("src/changed.ts", `${code(1)}// a\n`)
      repo.write("src/untracked.ts", "// a\n")
      const report = await measureDiff(repo.root, base)
      expect(filesOf(report).map(({ file, comment }) => [file, comment])).toEqual([
        ["src/changed.ts", [1, 0]],
        ["src/committed.ts", [1, 0]],
        ["src/staged.ts", [1, 0]],
        ["src/untracked.ts", [1, 0]],
      ])
    })
  })

  it("costs nothing for a directive", async () => {
    await withRepo(async (repo) => {
      const base = repo.commit()
      repo.write(
        "src/a.ts",
        `// @ts-${"expect"}-error a reason\nconst a: string = 1\n// cspell:ignore qwzx\n`,
      )
      const report = await measureDiff(repo.root, base)
      expect([report.over, report.kinds.production.netComment]).toEqual([false, 0])
    })
  })

  it("holds production and tests each to its own budget: one comment over so much code is within one and over the other", async () => {
    const overOf = async (comments: Readonly<Record<FileKind, string>>) => {
      let over: Record<FileKind, boolean> | undefined
      await withRepo(async (repo) => {
        const base = repo.commit()
        repo.write("src/a.ts", comments.production)
        repo.write("src/a.test.ts", comments.test)
        const { kinds } = await measureDiff(repo.root, base)
        over = { production: kinds.production.over, test: kinds.test.over }
      })
      return over
    }
    const looseFirst = BUDGET.production >= BUDGET.test
    const [loose, strict]: readonly [FileKind, FileKind] = looseFirst
      ? ["production", "test"]
      : ["test", "production"]
    const byKind = <A>(atLoose: A, atStrict: A): Record<FileKind, A> =>
      looseFirst ? { production: atLoose, test: atStrict } : { production: atStrict, test: atLoose }
    const oneAtLoose = `${code(forOne(loose))}// one\n`
    const oneAtStrict = `${code(forOne(strict))}// one\n`
    expect(forOne(loose)).toBeLessThan(forOne(strict))
    expect(await overOf(byKind(oneAtLoose, oneAtLoose))).toEqual(byKind(false, true))
    expect(await overOf(byKind(`${oneAtLoose}// two\n`, oneAtStrict))).toEqual(byKind(true, false))
  })

  it("takes a rename as a delete and an add", async () => {
    await withRepo(async (repo) => {
      repo.write("src/old.ts", `${code(10)}// a\n// b\n`)
      const base = repo.commit()
      repo.git("mv", "src/old.ts", "src/new.ts")
      const report = await measureDiff(repo.root, base)
      expect([filesOf(report), report.over]).toEqual([
        [
          { file: "src/new.ts", comment: [2, 0], code: [10, 0] },
          { file: "src/old.ts", comment: [0, 2], code: [0, 10] },
        ],
        false,
      ])
    })
  })

  it("reads each hunk of a file, and a last line with no newline", async () => {
    await withRepo(async (repo) => {
      repo.write("src/a.ts", `${code(30)}export const last = 1`)
      const base = repo.commit()
      repo.write(
        "src/a.ts",
        `${code(5)}// after five\n${code(20, 5)}// after twenty-five\n${code(5, 25)}export const last = 1\n// at the end\nexport const after = 2`,
      )
      const report = await measureDiff(repo.root, base)
      expect(filesOf(report)).toEqual([{ file: "src/a.ts", comment: [3, 0], code: [2, 1] }])
    })
  })

  it("counts a path git quotes, or with a space", async () => {
    await withRepo(async (repo) => {
      const base = repo.commit()
      for (const file of [
        "with space/a.ts",
        'quo"te/a.ts',
        "back\\slash/a.ts",
        "tab\there/a.ts",
        "line\nbreak/a.ts",
      ])
        repo.write(file, "// a\n")
      repo.commit()
      const report = await measureDiff(repo.root, base)
      expect(filesOf(report).map(({ file }) => file)).toEqual(
        [
          "back\\slash/a.ts",
          "line\nbreak/a.ts",
          'quo"te/a.ts',
          "tab\there/a.ts",
          "with space/a.ts",
        ].sort((a, b) => a.localeCompare(b)),
      )
    })
  })

  it("reads from its base the lines a file lost, when its path holds a line break", async () => {
    await withRepo(async (repo) => {
      const file = "line\nbreak/a.ts"
      repo.write(file, `// a\n${code(2)}`)
      const base = repo.commit()
      repo.write(file, code(2))
      expect(filesOf(await measureDiff(repo.root, base))).toEqual([
        { file, comment: [0, 1], code: [0, 0] },
      ])
    })
  })

  it("isn't measured from a base that isn't a commit, or with no base to find", async () => {
    await withRepo(async (repo) => {
      repo.commit()
      expect(measureDiff(repo.root, "no-such-base")).rejects.toBeInstanceOf(NotMeasuredError)
      expect(measureDiff(repo.root)).rejects.toBeInstanceOf(NotMeasuredError)
    })
  })

  it("counts nothing of a file it can't parse, and says which", async () => {
    await withRepo(async (repo) => {
      const base = repo.commit()
      repo.write("src/bad.ts", "export const = \n// one\n// two\n")
      repo.write("ci/bad.yml", "on: [push\n# one\n")
      const report = await measureDiff(repo.root, base)
      expect([...report.unparsedFiles].sort()).toEqual(["ci/bad.yml", "src/bad.ts"])
      expect(report.kinds.production).toEqual({ netComment: 0, netCode: 0, share: 0, over: false })
    })
  })
})

describe("the counter run as a hook", () => {
  it("says nothing within budget, reports on stderr and exits 2 over it, and exits 1 with one line when it can't measure", async () => {
    await withRepo((repo) => {
      const base = repo.commit()
      repo.write("src/a.ts", `${code(PROD)}// one\n`)
      expect(counter(repo, ["--diff", base, "--hook"])).toEqual({ exit: 0, stdout: "", stderr: "" })
      repo.write("src/a.ts", `${code(PROD)}// one\n// two\n`)
      const over = counter(repo, ["--diff", base, "--hook"])
      expect([over.exit, over.stdout, over.stderr.includes("src/a.ts")]).toEqual([2, "", true])
      const unmeasured = counter(repo, ["--diff", "no-such-base", "--hook"])
      expect([unmeasured.exit, unmeasured.stderr.trim().split("\n").length]).toEqual([1, 1])
      expect(unmeasured.stderr).toStartWith("comment budget: not measured: ")
    })
  }, 60_000)

  it("measures nothing for an edit outside the repository or to a file it doesn't count", async () => {
    await withRepo((repo) => {
      const base = repo.commit()
      repo.write("src/a.ts", `${code(PROD)}// one\n// two\n`)
      for (const file of [path.join(tmpdir(), "elsewhere.ts"), path.join(repo.root, "README.md")]) {
        const edit = JSON.stringify({ tool_name: "Edit", tool_input: { file_path: file } })
        expect(counter(repo, ["--diff", base, "--hook"], edit).exit).toBe(0)
      }
    })
  }, 60_000)

  it("exits 1 at or over budget when it measures the tree, and 0 within it", async () => {
    await withRepo((repo) => {
      repo.write("src/a.ts", `${code(PROD)}// one\n`)
      repo.commit()
      expect(counter(repo, []).exit).toBe(0)
      repo.write("src/a.ts", `${code(PROD - 1)}// one\n`)
      repo.commit()
      expect(counter(repo, []).exit).toBe(1)
      repo.write("src/a.ts", `${code(PROD)}// one\n// two\n`)
      repo.commit()
      expect(counter(repo, []).exit).toBe(1)
    })
  }, 60_000)

  it("exits 2 for a file it can't parse, measuring a diff or the tree, which counts nothing of it, and 1 with one line as a hook", async () => {
    await withRepo((repo) => {
      const base = repo.commit()
      repo.write("src/bad.ts", "export const = \n// one\n")
      expect(counter(repo, ["--diff", base]).exit).toBe(2)
      const hook = counter(repo, ["--diff", base, "--hook"])
      expect([hook.exit, hook.stderr.trim().split("\n")]).toEqual([
        1,
        ["comment budget: not measured: src/bad.ts doesn't parse"],
      ])
      repo.commit()
      expect(counter(repo, []).exit).toBe(2)
      const tree = measureTree(repo.root)
      expect([tree.unparsed.length, tree.kinds.production]).toEqual([
        1,
        { comment: 0, code: 0, directive: 0 },
      ])
    })
  }, 60_000)
})

describe("the repository", () => {
  it("keeps the comment lines of production and of test code each within its kind's budget of the lines that hold a comment or code", () => {
    const report = measureTree(ROOT)
    const over = (["production", "test"] as const).flatMap((kind) => {
      const share = shareOf(report.kinds[kind])
      if (share < BUDGET[kind]) return []
      const top = report.files
        .filter((file) => file.kind === kind)
        .sort((a, b) => b.comment - a.comment)
        .slice(0, 10)
        .map((file) => `${file.comment} ${file.path}`)
      return [{ kind, share: `${(share * 100).toFixed(2)}%`, top }]
    })
    expect({ over, unparsed: report.unparsed }).toEqual({ over: [], unparsed: [] })
  }, 120_000)
})
