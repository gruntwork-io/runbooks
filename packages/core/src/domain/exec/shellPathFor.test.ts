import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { MAX_SHELL_WORD, type ShellPathForm, shellPathFor } from "./blockEnv.ts"

const word = (text: string): ShellPathForm => ({ _tag: "Word", word: text })

const tagOf = (form: ShellPathForm) => form._tag

const POSIX = ["darwin", "linux"] as const

describe("shellPathFor on macOS and Linux", () => {
  it("writes a path of plain characters as it is, and quotes any other so a shell reads it back whole", () => {
    for (const platform of POSIX) {
      expect(shellPathFor(platform, "/work/deploy/runbook.mdx")).toEqual(
        word("/work/deploy/runbook.mdx"),
      )
      expect(shellPathFor(platform, "/work/my deploy/x")).toEqual(word("'/work/my deploy/x'"))
      expect(shellPathFor(platform, "/work/it's")).toEqual(word(`'/work/it'\\''s'`))
      expect(shellPathFor(platform, "/work/$(calc)")).toEqual(word("'/work/$(calc)'"))
      expect(shellPathFor(platform, "C:\\Users\\a b")).toEqual(word("'C:\\Users\\a b'"))
    }
  })

  it("gives a path that starts with a dash a ./ so a command takes it for a file, not an option", () => {
    for (const platform of POSIX) {
      expect(shellPathFor(platform, "-x")).toEqual(word("./-x"))
      expect(shellPathFor(platform, "-x y")).toEqual(word("'./-x y'"))
    }
  })

  it("is read back as the path by a POSIX shell, whatever it holds that the shell would act on", () => {
    const paths = [
      "/work/deploy",
      "/work/my deploy",
      "/work/it's",
      "/work/$(touch nope)",
      "/work/`touch nope`",
      "/work/a;b|c&d>e",
      "/work/*",
      "~/x",
      "-x",
      "=ls",
    ]
    for (const path of paths) {
      const form = shellPathFor("linux", path)
      if (form._tag !== "Word") throw new Error(`${path} is not a word`)
      const ran = spawnSync("sh", ["-c", `printf '%s' ${form.word}`], {
        cwd: "/",
        encoding: "utf8",
      })
      expect([path, ran.stdout]).toEqual([path, path.startsWith("-") ? `./${path}` : path])
    }
  })
})

describe("shellPathFor on Windows", () => {
  it("writes a path of letters, digits and _ + : . / \\ - as it is", () => {
    for (const path of ["C:\\", "C:\\Users\\ada\\a-b_c+d.txt", "C:/work/x", "\\\\host\\share\\x"])
      expect([path, shellPathFor("win32", path)]).toEqual([path, word(path)])
  })

  it("puts a path with a space or another character that is safe in double quotes in double quotes", () => {
    expect(shellPathFor("win32", "C:\\Program Files (x86)\\x")).toEqual(
      word('"C:\\Program Files (x86)\\x"'),
    )
    expect(shellPathFor("win32", "C:\\Users\\José\\a b")).toEqual(word('"C:\\Users\\José\\a b"'))
    expect(shellPathFor("win32", "C:\\a'b&c;d")).toEqual(word('"C:\\a\'b&c;d"'))
  })

  it("gives a path that starts with a dash a ./", () => {
    expect(shellPathFor("win32", "-x")).toEqual(word("./-x"))
    expect(shellPathFor("win32", "-x y")).toEqual(word('"./-x y"'))
  })

  it("refuses a path that PowerShell or Command Prompt would act on inside double quotes, or that ends the quoted word", () => {
    const unsafe = [
      "C:\\x$(calc)",
      "C:\\a`b",
      "C:\\a%PATH%",
      "C:\\a!b",
      "C:\\a\u201Cb",
      "C:\\a\u201Db",
      "C:\\a\u201Eb",
      'C:\\a"b',
      "C:\\a b\\",
      "C:\\a*b",
      "C:\\a?b",
      "C:\\a[1]",
      "C:\\a]b",
    ]
    for (const path of unsafe)
      expect([path, tagOf(shellPathFor("win32", path))]).toEqual([path, "Unsafe"])
  })

  it("says in the reason which character it refused", () => {
    const reasonOf = (path: string) => {
      const form = shellPathFor("win32", path)
      return form._tag === "Unsafe" ? form.reason : ""
    }
    expect(reasonOf("C:\\x$(calc)")).toContain("$")
    expect(reasonOf("C:\\a%PATH%")).toContain("%")
    expect(reasonOf("C:\\a b\\")).toContain("backslash")
    expect(reasonOf("C:\\a*b")).toContain("wildcard")
  })

  it("takes a trailing backslash only when the path needs no quotes", () => {
    expect(shellPathFor("win32", "C:\\")).toEqual(word("C:\\"))
    expect(shellPathFor("win32", "C:\\Users\\")).toEqual(word("C:\\Users\\"))
    expect(tagOf(shellPathFor("win32", "C:\\Program Files\\"))).toBe("Unsafe")
  })
})

describe("shellPathFor on every platform", () => {
  const PLATFORMS = ["darwin", "linux", "win32"] as const

  it("refuses a path with a control or an invisible character, whichever way the shell would quote it", () => {
    const hidden = [
      "\u0000",
      "\u001B",
      "\t",
      "\n",
      "\r",
      "\u007F",
      "\u202E",
      "\u200B",
      "\u200D",
      "\uD800",
    ]
    for (const platform of PLATFORMS)
      for (const c of hidden) {
        const path = `/work/a${c}b`
        expect([platform, path, tagOf(shellPathFor(platform, path))]).toEqual([
          platform,
          path,
          "Unsafe",
        ])
      }
  })

  it("refuses a path over MAX_SHELL_WORD characters, and takes one of exactly that many", () => {
    for (const platform of PLATFORMS) {
      expect(tagOf(shellPathFor(platform, "a".repeat(MAX_SHELL_WORD)))).toBe("Word")
      expect(tagOf(shellPathFor(platform, "a".repeat(MAX_SHELL_WORD + 1)))).toBe("Unsafe")
    }
  })

  it("gives a refusal a reason a person reads", () => {
    for (const platform of PLATFORMS) {
      const form = shellPathFor(platform, "/work/a\u202Eb")
      expect(form._tag).toBe("Unsafe")
      if (form._tag === "Unsafe") expect(form.reason).toContain("U+202E")
    }
  })
})
