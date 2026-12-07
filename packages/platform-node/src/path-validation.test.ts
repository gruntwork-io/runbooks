import { describe, it, expect, beforeAll, afterAll } from "bun:test"
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
  symlinkSync,
  rmSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { isContainedIn } from "@runbooks/core/path-validation"
import { isContainedInReal } from "./path-validation.ts"

describe("isContainedInReal", () => {
  let root: string
  let container: string
  let outside: string

  beforeAll(() => {
    // os.tmpdir() is itself often a symlink (e.g. macOS /var -> /private/var),
    // which is exactly the case where lexical comparison breaks and realpath
    // resolution is required on both sides.
    root = mkdtempSync(path.join(tmpdir(), "rb-pathtest-"))
    container = path.join(root, "session")
    outside = path.join(root, "outside")
    mkdirSync(container)
    mkdirSync(outside)
    writeFileSync(path.join(container, "real.txt"), "inside")
    writeFileSync(path.join(outside, "secret.txt"), "secret")
    // A symlink inside the container pointing OUT to the sibling dir.
    symlinkSync(outside, path.join(container, "escape-dir"))
    // A symlink inside the container pointing to a real file inside it.
    symlinkSync(path.join(container, "real.txt"), path.join(container, "inside-link"))
    // A dangling symlink inside the container pointing OUT (write-through escape).
    symlinkSync(path.join(outside, "ghost.txt"), path.join(container, "dangling-escape"))

    // Relative-target fixtures. The kernel resolves a relative link target
    // against the link's *real* parent and applies `..` after dereferencing
    // the prefix, so neither may be resolved lexically.
    mkdirSync(path.join(container, "deep", "a", "b"), { recursive: true })
    mkdirSync(path.join(outside, "deep"))
    // deep/a/b/up really is deep/.
    symlinkSync("../..", path.join(container, "deep", "a", "b", "up"))
    // Dangling, relative: from deep/ this is <root>/escaped-up.txt.
    symlinkSync("../../escaped-up.txt", path.join(container, "deep", "escape-up"))
    // Dangling, relative, stays inside: from deep/ this is <container>/future.txt.
    symlinkSync("../future.txt", path.join(container, "deep", "inside-dangling"))
    // s really is <root>/outside/deep, so s/.. is <root>/outside, not the container.
    symlinkSync("../outside/deep", path.join(container, "s"))
    symlinkSync("s/../escaped-dotdot.txt", path.join(container, "dangling-dotdot"))
    // A self-referencing symlink cycle.
    symlinkSync("loop", path.join(container, "loop"))
    // down-link really is a/b/c, so down-link/../.. is a/ for the kernel but
    // the container's parent once `..` is collapsed lexically.
    mkdirSync(path.join(container, "a", "b", "c"), { recursive: true })
    symlinkSync("a/b/c", path.join(container, "down-link"))
    // Dangling, relative, with `..` after a symlink in the target. POSIX
    // dereferences down-link before each `..` (<container>/future.txt);
    // Windows collapses the target lexically first (<root>/../future.txt).
    symlinkSync("down-link/../../../future.txt", path.join(container, "dangling-via-down-link"))
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it("allows a real file inside the container", async () => {
    expect(await isContainedInReal(path.join(container, "real.txt"), container)).toBe(true)
  })

  it("allows the container itself", async () => {
    expect(await isContainedInReal(container, container)).toBe(true)
  })

  it("allows a not-yet-existing write target inside the container", async () => {
    expect(await isContainedInReal(path.join(container, "new-output.txt"), container)).toBe(true)
  })

  it("allows a symlink inside the container that points to a file inside it", async () => {
    expect(await isContainedInReal(path.join(container, "inside-link"), container)).toBe(true)
  })

  it("rejects a path that escapes via a symlink to an existing outside target", async () => {
    const escaped = path.join(container, "escape-dir", "secret.txt")
    // The lexical check is fooled — this is the bug the realpath guard closes.
    expect(isContainedIn(escaped, container)).toBe(true)
    expect(await isContainedInReal(escaped, container)).toBe(false)
  })

  it("rejects a write through a dangling symlink that points outside", async () => {
    expect(await isContainedInReal(path.join(container, "dangling-escape"), container)).toBe(false)
  })

  it("rejects a plainly out-of-container path", async () => {
    expect(await isContainedInReal(path.join(outside, "secret.txt"), container)).toBe(false)
  })

  it("rejects a relative dangling symlink reached through a directory symlink", async () => {
    // Lexically the link sits in deep/a/b/up/, so ../../escaped-up.txt would be
    // deep/a/escaped-up.txt; a write actually lands in <root>/.
    const viaUp = path.join(container, "deep", "a", "b", "up", "escape-up")
    expect(await isContainedInReal(viaUp, container)).toBe(false)
  })

  it("rejects a dangling symlink whose target has `..` after a directory symlink", async () => {
    // s/../escaped-dotdot.txt collapses lexically to <container>/escaped-dotdot.txt,
    // but s/.. is <root>/outside.
    expect(await isContainedInReal(path.join(container, "dangling-dotdot"), container)).toBe(false)
  })

  it("rejects an input path with `..` after a directory symlink that points outside", async () => {
    // String concatenation keeps the `..` that path.join would collapse.
    const input = `${container}${path.sep}escape-dir${path.sep}..${path.sep}escaped.txt`
    expect(await isContainedInReal(input, container)).toBe(false)
  })

  it("rejects a symlink reached after `..` pops a not-yet-existing segment", async () => {
    // mkdir -p creates not-yet/, after which s is followed to <root>/outside/deep,
    // so s/.. is <root>/outside and the write lands in <root>/outside/x/.
    // Lexically this is <container>/x/new.txt, so only a walk that resumes
    // dereferencing once `..` empties the missing tail rejects it.
    const sep = path.sep
    const input = `${container}${sep}not-yet${sep}..${sep}s${sep}..${sep}x${sep}new.txt`
    expect(isContainedIn(input, container)).toBe(true)
    expect(await isContainedInReal(input, container)).toBe(false)
  })

  it("rejects an input path whose `..` escapes only once collapsed lexically", async () => {
    // The kernel reads this as <container>/a/secret.txt, but callers that
    // path.join/path.resolve before reading land on <root>/secret.txt.
    const input = `${container}${path.sep}down-link${path.sep}..${path.sep}..${path.sep}secret.txt`
    expect(await isContainedInReal(input, container)).toBe(false)
  })

  it("allows `..` after a directory symlink when both readings stay inside", async () => {
    // Kernel: <container>/a/b/new.txt. Lexical: <container>/new.txt.
    const input = `${container}${path.sep}down-link${path.sep}..${path.sep}new.txt`
    expect(await isContainedInReal(input, container)).toBe(true)
  })

  it("allows a relative dangling symlink that stays inside the container", async () => {
    expect(
      await isContainedInReal(path.join(container, "deep", "inside-dangling"), container),
    ).toBe(true)
    const viaUp = path.join(container, "deep", "a", "b", "up", "inside-dangling")
    expect(await isContainedInReal(viaUp, container)).toBe(true)
  })

  it("applies `..` in a relative link target the way the host OS does", async () => {
    const link = path.join(container, "dangling-via-down-link")
    expect(await isContainedInReal(link, container)).toBe(process.platform !== "win32")
  })

  // On POSIX `\` is an ordinary filename character, so `x\..` is one
  // component, not `x` followed by `..`. Splitting on `\` there would pop the
  // missing `x` and judge <container>/new.txt, while a write follows the
  // `x\..` symlink outside.
  const itPosix = process.platform === "win32" ? it.skip : it
  itPosix("treats `\\` as a filename character on POSIX", async () => {
    symlinkSync(outside, path.join(container, "x\\.."))
    const input = `${container}/x\\../new.txt`
    expect(await isContainedInReal(input, container)).toBe(false)
  })

  // The walk lstats the fully dereferenced spelling, which can exceed
  // PATH_MAX (4096 on Linux) while the caller's short, symlinked spelling
  // still resolves, so the kernel follows a link the walk never saw.
  const itLinux = process.platform === "linux" ? it : it.skip
  itLinux("fails closed when a dereferenced prefix exceeds PATH_MAX", async () => {
    const parts: string[] = []
    let deep = container
    while (deep.length < 3990) {
      const name = "d".repeat(Math.min(200, 3995 - deep.length))
      parts.push(name)
      deep = path.join(deep, name)
    }
    mkdirSync(deep, { recursive: true })
    symlinkSync(parts.join("/"), path.join(container, "long-alias"))
    const seg = "x".repeat(120)
    symlinkSync(path.join(outside, "long-ghost.txt"), path.join(container, "long-alias", seg))
    expect(await isContainedInReal(path.join(container, "long-alias", seg), container)).toBe(false)
  })

  // Bun's realpath on macOS takes a `\` in a name for a separator: on
  // `a\b` it fails, or, when `a/b` exists, gives `a/b`. Its lstat and
  // readlink take the name as it is, and so does the walk.
  describe("a link whose name holds a backslash", () => {
    beforeAll(() => {
      mkdirSync(path.join(container, "bs", "a"), { recursive: true })
      writeFileSync(path.join(container, "bs", "a", "b"), "the a/b file")
      symlinkSync(path.join(outside, "secret.txt"), path.join(container, "bs", "a\\b"))
      symlinkSync(path.join(outside, "secret.txt"), path.join(container, "bs", "c\\d"))
      symlinkSync(path.join(container, "real.txt"), path.join(container, "bs", "e\\f"))
    })

    it("is refused when it leads outside, whatever the runtime's realpath makes of the name", async () => {
      expect(await isContainedInReal(path.join(container, "bs", "a\\b"), container)).toBe(false)
      expect(await isContainedInReal(path.join(container, "bs", "c\\d"), container)).toBe(false)
    })

    it("inside, is allowed only where the runtime's realpath resolves the name: there and with none, it fails closed", async () => {
      const link = path.join(container, "bs", "e\\f")
      const resolves = (() => {
        try {
          return realpathSync(link) === realpathSync(path.join(container, "real.txt"))
        } catch {
          return false
        }
      })()
      expect(await isContainedInReal(link, container)).toBe(resolves)
    })
  })

  it("fails closed on a symlink cycle", async () => {
    expect(await isContainedInReal(path.join(container, "loop", "x.txt"), container)).toBe(false)
  })

  // The same directory has two spellings on a case-insensitive filesystem
  // (the macOS and Windows defaults); both must canonicalize to one.
  const caseInsensitive = tmpdir().toUpperCase() !== tmpdir() && existsSync(tmpdir().toUpperCase())
  const itCaseInsensitive = caseInsensitive ? it : it.skip
  itCaseInsensitive("matches a differently-cased spelling of the container", async () => {
    const target = path.join(container.toUpperCase(), "new-output.txt")
    expect(await isContainedInReal(target, container)).toBe(true)
  })
})
