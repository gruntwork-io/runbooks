import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Effect, Layer, Result } from "effect"
import { isNoRepository } from "@runbooks/core/domain/git/failure"
import type { GitError, SpawnError } from "@runbooks/core/errors"
import { GitClient, type GitClientShape } from "@runbooks/core/services/GitClient"
import { ProcessSpawner, type SpawnOptions } from "@runbooks/core/services/ProcessSpawner"
import { REAL_GIT_TEST_TIMEOUT_MS } from "@runbooks/core/test-utils/realProcessTimeout"
import { isGit } from "@runbooks/core/test-utils/TestSpawner"
import { ChildProcessSpawnerLive } from "../../../layers/ChildProcessSpawner.ts"
import { GitCliClientLive } from "../../../layers/GitCliClient.ts"

setDefaultTimeout(REAL_GIT_TEST_TIMEOUT_MS)

const ENV_KEYS = [
  "HOME",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_ALLOW_PROTOCOL",
  "GIT_CEILING_DIRECTORIES",
]
const saved = new Map<string, string | undefined>()
let root = ""
const at = (...parts: string[]) => path.join(root, ...parts)

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    env: { ...process.env, GIT_CONFIG_GLOBAL: at("gitconfig"), GIT_CONFIG_NOSYSTEM: "1" },
  }).toString()

const saidBy = (cwd: string, ...args: string[]) =>
  spawnSync("git", args, { cwd, env: { ...process.env, LC_ALL: "C" } })
    .stderr.toString()
    .trim()

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

const originWithACommit = (name: string) => {
  const origin = at(`${name}.git`)
  const seed = at(`${name}-seed`)
  git(root, "init", "-q", "--bare", origin)
  git(root, "clone", "-q", origin, seed)
  write(path.join(seed, "main.tf"), "# main\n")
  git(seed, "add", ".")
  git(seed, "commit", "-q", "-m", "first")
  git(seed, "push", "-q", "origin", "main")
  return origin
}

const ownOrigin = () => at("own.git")

const pictureOf = (folder: string, config: string, origin: string, workTree: boolean) => () => ({
  head: git(at(folder), "rev-parse", "HEAD"),
  symbolicHead: git(at(folder), "symbolic-ref", "HEAD"),
  refs: git(at(folder), "for-each-ref"),
  index: git(at(folder), "ls-files", "-s"),
  status: workTree ? git(at(folder), "status", "--porcelain", "--untracked-files=all") : "",
  config: fs.readFileSync(at(config)),
  originRefs: git(at(origin), "for-each-ref"),
})

const outerPicture = pictureOf("outer", "outer/.git/config", "outer-origin.git", true)
const hubPicture = pictureOf("hub", "hub/.bare/config", "hub-origin.git", false)

beforeEach(() => {
  for (const key of ENV_KEYS) saved.set(key, process.env[key])
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-ownrepo-")))
  fs.mkdirSync(at("home"))
  fs.writeFileSync(
    at("gitconfig"),
    "[user]\n\tname = Test\n\temail = test@example.com\n[commit]\n\tgpgSign = false\n[init]\n\tdefaultBranch = main\n[maintenance]\n\tauto = false\n",
  )
  process.env.HOME = at("home")
  process.env.GIT_CONFIG_GLOBAL = at("gitconfig")
  process.env.GIT_CONFIG_NOSYSTEM = "1"
  delete process.env.GIT_CONFIG_SYSTEM
  process.env.GIT_ALLOW_PROTOCOL = "file"
  process.env.GIT_CEILING_DIRECTORIES = path.dirname(root)

  originWithACommit("own")
  git(root, "clone", "-q", originWithACommit("outer-origin"), at("outer"))
  git(at("outer"), "branch", "other")
  git(at("outer"), "commit", "-q", "--allow-empty", "-m", "unpushed")
  write(at("outer", "main.tf"), "# changed\n")
  write(at("outer", "untracked.txt"), "untracked\n")
})

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  fs.rmSync(root, { recursive: true, force: true })
})

const movingGitAtTheFirstListing = (clone: string) =>
  Layer.effect(
    ProcessSpawner,
    Effect.gen(function* () {
      const inner = yield* ProcessSpawner
      return {
        spawn: (command: string, args: string[], options?: SpawnOptions) => {
          const own = path.join(clone, ".git")
          if (isGit(command) && args.includes("ls-files") && fs.existsSync(own))
            fs.renameSync(own, at("git-aside"))
          return inner.spawn(command, args, options)
        },
      }
    }),
  ).pipe(Layer.provide(ChildProcessSpawnerLive))

const run = <A>(
  use: (client: GitClientShape) => Effect.Effect<A, GitError | SpawnError>,
  spawner = ChildProcessSpawnerLive,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* use(yield* GitClient)
    }).pipe(Effect.provide(GitCliClientLive.pipe(Layer.provide(spawner))), Effect.result),
  )

type RepoMethod = Exclude<
  keyof GitClientShape,
  "cloneSimple" | "environment" | "environmentIn" | "start" | "listRemoteRefs"
>

const METHODS: Record<
  RepoMethod,
  (client: GitClientShape, repoPath: string) => Effect.Effect<unknown, GitError | SpawnError>
> = {
  checkOwnRepository: (c, repo) =>
    Effect.flatMap(c.environment(process.env, {}), (env) => c.checkOwnRepository(repo, env)),
  push: (c, repo) => c.push(repo, "origin", "main"),
  deleteBranch: (c, repo) => c.deleteBranch(repo, "other"),
  getCurrentBranch: (c, repo) => c.getCurrentBranch(repo),
  getRemoteUrl: (c, repo) => c.getRemoteUrl(repo),
  hasLocalBranch: (c, repo) => c.hasLocalBranch(repo, "main"),
  hasRef: (c, repo) => c.hasRef(repo, "HEAD"),
  getInfo: (c, repo) => c.getInfo(repo),
  diff: (c, repo) => c.diff(repo),
  diffCounts: (c, repo) => c.diffCounts(repo, ["main.tf"]),
  status: (c, repo) => c.status(repo),
  statusOf: (c, repo) => c.statusOf(repo, ["main.tf"]),
  hasCommitsNotIn: (c, repo) => c.hasCommitsNotIn(repo, "HEAD"),
  countCommitsNotIn: (c, repo) => c.countCommitsNotIn(repo, "HEAD"),
  hasCommitsNotOnRemote: (c, repo) => c.hasCommitsNotOnRemote(repo, "origin"),
  checkIgnored: (c, repo) => c.checkIgnored(repo, ["main.tf"]),
  trackedFiles: (c, repo) => c.trackedFiles(repo, ["main.tf"]),
  createBranch: (c, repo) => c.createBranch(repo, "made"),
  stageAll: (c, repo) => c.stageAll(repo),
  commit: (c, repo) => c.commit(repo, "added", { allowEmpty: true }),
}

const answerOf = async (method: RepoMethod, repoPath: string, spawner = ChildProcessSpawnerLive) =>
  Result.match(await run((client) => METHODS[method](client, repoPath), spawner), {
    onSuccess: (value) => ({ succeeded: value }),
    onFailure: (error) => (isNoRepository(error) ? "no repository" : error),
  })

const BROKEN = [
  {
    broken: "its .git is gone",
    breakIt: (clone: string) =>
      fs.rmSync(path.join(clone, ".git"), { recursive: true, force: true }),
  },
  {
    broken: "its HEAD is empty",
    breakIt: (clone: string) => fs.writeFileSync(path.join(clone, ".git", "HEAD"), ""),
  },
  {
    broken: "it has no objects folder",
    breakIt: (clone: string) =>
      fs.renameSync(path.join(clone, ".git", "objects"), at("objects-aside")),
  },
]

const cloneAt = (...parts: string[]) => {
  const clone = at("outer", ...parts)
  git(root, "clone", "-q", ownOrigin(), clone)
  return clone
}

const linkTo = (folder: string) => {
  fs.symlinkSync(folder, at("link"), "junction")
  return at("link")
}

const colonNames = process.platform !== "win32"
const anyLetterCase = fs.existsSync(os.tmpdir().toUpperCase())
const DATA_VOLUME = "/System/Volumes/Data"
const dataVolume = fs.existsSync(path.join(DATA_VOLUME, fs.realpathSync(os.tmpdir())))

const PLACES = [
  {
    place: "reached through a symbolic link",
    here: true,
    put: () => {
      const clone = cloneAt("sub", "clone")
      return { clone, typed: linkTo(clone) }
    },
  },
  {
    place: "below a parent whose name holds a ':'",
    here: colonNames,
    put: () => {
      const clone = cloneAt("a:b", "clone")
      return { clone, typed: clone }
    },
  },
  {
    place: "typed in another letter case",
    here: anyLetterCase,
    put: () => ({ clone: cloneAt("sub", "clone"), typed: at("OUTER", "SUB", "CLONE") }),
  },
  {
    place: `typed under ${DATA_VOLUME}`,
    here: dataVolume,
    put: () => {
      const clone = cloneAt("sub", "clone")
      return { clone, typed: path.join(DATA_VOLUME, clone) }
    },
  },
]

const LAYOUTS = [
  {
    layout: "in a repository",
    put: () => ({ clone: cloneAt("sub", "clone"), picture: outerPicture }),
  },
  {
    layout: "in a bare repository that a .git file names",
    put: () => {
      git(root, "clone", "-q", "--bare", at("outer-origin.git"), at("hub-origin.git"))
      git(root, "clone", "-q", "--bare", at("outer"), at("hub", ".bare"))
      git(at("hub", ".bare"), "remote", "set-url", "origin", at("hub-origin.git"))
      write(at("hub", ".git"), "gitdir: ./.bare\n")
      const clone = at("hub", "sub", "clone")
      git(root, "clone", "-q", ownOrigin(), clone)
      return { clone, picture: hubPicture }
    },
  },
  {
    layout: "in a repository whose core.worktree names it",
    put: () => {
      const clone = cloneAt("sub", "clone")
      git(at("outer"), "config", "core.worktree", clone)
      return { clone, picture: outerPicture }
    },
  },
]

describe("fails, saying that the folder is no repository (real git)", () => {
  describe.each(LAYOUTS)("a clone $layout", ({ put }) => {
    describe.each(BROKEN)("where $broken", ({ breakIt }) => {
      it.each(Object.keys(METHODS) as RepoMethod[])("%s fails", async (method) => {
        const { clone, picture } = put()
        breakIt(clone)
        const before = picture()

        expect(await answerOf(method, clone)).toBe("no repository")
        expect(picture()).toEqual(before)
      })
    })
  })

  describe("a clone whose .git goes away while the client reads the config", () => {
    it.each(["stageAll", "commit", "createBranch", "push"] as const)("%s fails", async (method) => {
      const clone = cloneAt("sub", "clone")
      write(path.join(clone, "added.txt"), "added\n")
      const own = path.join(clone, ".git")
      fs.renameSync(own, at("git-aside"))
      const before = outerPicture()
      fs.renameSync(at("git-aside"), own)

      expect(await answerOf(method, clone, movingGitAtTheFirstListing(clone))).toBe("no repository")
      expect(fs.existsSync(at("git-aside"))).toBe(true)
      expect(outerPicture()).toEqual(before)
    })
  })

  for (const { place, here, put } of PLACES) {
    describe(`a clone ${place}`, () => {
      for (const { broken, breakIt } of BROKEN) {
        it.skipIf(!here)(`fails where ${broken}`, async () => {
          const { clone, typed } = put()
          breakIt(clone)
          const before = outerPicture()

          expect(await answerOf("getRemoteUrl", typed)).toBe("no repository")
          expect(await answerOf("stageAll", typed)).toBe("no repository")
          expect(outerPicture()).toEqual(before)
        })
      }
    })
  }
})

const linkedWorktree = () => {
  const main = at("main-repo")
  git(root, "clone", "-q", ownOrigin(), main)
  const folder = at("outer", "sub", "worktree")
  git(main, "worktree", "add", "-q", "-b", "linked", folder)
  return { folder, main, gitDir: path.join(main, ".git") }
}

const submodule = () => {
  const superproject = at("outer", "sub", "super")
  git(root, "init", "-q", superproject)
  git(superproject, "submodule", "add", "-q", ownOrigin(), "module")
  return {
    folder: path.join(superproject, "module"),
    main: path.join(superproject, ".git", "modules", "module"),
  }
}

const ELSEWHERE = [
  { kind: "a linked worktree", put: linkedWorktree },
  { kind: "a submodule", put: submodule },
]

const readsNoFileOfMode000 = process.platform !== "win32" && process.getuid?.() !== 0

const ownRepositoryQuestion = ["rev-parse", "--resolve-git-dir", ".git"]

const failsWithGitsWords = async (method: RepoMethod, folder: string, asked: string[]) => {
  const said = saidBy(folder, ...asked)
  const before = outerPicture()

  expect(await answerOf(method, folder)).toMatchObject({
    _tag: "GitError",
    stderr: expect.stringContaining(said),
  })
  expect(outerPicture()).toEqual(before)
}

describe("fails with git's own words where a .git file leads nowhere or can't be read (real git)", () => {
  describe.each(ELSEWHERE)("$kind", ({ put }) => {
    it.each(Object.keys(METHODS) as RepoMethod[])(
      "%s fails where its main repository moved",
      async (method) => {
        const { folder, main } = put()
        fs.renameSync(main, at("moved"))

        await failsWithGitsWords(method, folder, ownRepositoryQuestion)
      },
    )

    it.skipIf(!readsNoFileOfMode000).each(Object.keys(METHODS) as RepoMethod[])(
      "%s fails where its .git file has mode 000",
      async (method) => {
        const { folder } = put()
        const dotGit = path.join(folder, ".git")
        const { mode } = fs.statSync(dotGit)
        fs.chmodSync(dotGit, 0)
        try {
          const asked =
            method === "checkOwnRepository" ? ownRepositoryQuestion : ["config", "--list"]
          await failsWithGitsWords(method, folder, asked)
        } finally {
          fs.chmodSync(dotGit, mode)
        }
      },
    )
  })

  it.each([
    { holds: "rubbish", text: "rubbish\n" },
    { holds: "nothing", text: "" },
    { holds: "no path", text: "gitdir: \n" },
  ])("a linked worktree whose .git file holds $holds is no repository", async ({ text }) => {
    const { folder } = linkedWorktree()
    fs.writeFileSync(path.join(folder, ".git"), text)
    const before = outerPicture()

    expect(await answerOf("status", folder)).toBe("no repository")
    expect(await answerOf("stageAll", folder)).toBe("no repository")
    expect(outerPicture()).toEqual(before)
  })
})

const HEALTHY = [
  { healthy: "a plain clone", here: true, put: () => cloneAt("sub", "clone") },
  {
    healthy: "a clone reached through a symbolic link",
    here: true,
    put: () => linkTo(cloneAt("sub", "clone")),
  },
  {
    healthy: "a clone below a parent whose name holds a ':'",
    here: colonNames,
    put: () => cloneAt("a:b", "clone"),
  },
  {
    healthy: "a linked worktree",
    here: true,
    put: () => linkedWorktree().folder,
  },
  {
    healthy: "a submodule",
    here: true,
    put: () => submodule().folder,
  },
]

describe("acts on the repository of the folder it is given (real git)", () => {
  for (const { healthy, here, put } of HEALTHY) {
    it.skipIf(!here)(`reads and writes ${healthy}`, async () => {
      const folder = put()
      write(path.join(folder, "added.txt"), "added\n")
      const before = outerPicture()

      expect(await run((c) => c.getRemoteUrl(folder))).toEqual(Result.succeed(ownOrigin()))
      expect(await answerOf("createBranch", folder)).toEqual({ succeeded: undefined })
      expect(await answerOf("stageAll", folder)).toEqual({ succeeded: undefined })
      expect(await answerOf("commit", folder)).toEqual({ succeeded: undefined })

      expect(git(folder, "log", "--format=%D%n%s", "--name-only", "-1", "made")).toMatch(
        /^HEAD -> made\nadded\n\nadded\.txt\n$/,
      )
      expect(outerPicture()).toEqual(before)
    })
  }

  it("a healthy repository whose submodule's git directory is missing fails, and not as no repository", async () => {
    const { folder, main } = submodule()
    const superproject = path.dirname(folder)
    fs.rmSync(main, { recursive: true })

    expect(await answerOf("checkOwnRepository", superproject)).toEqual({ succeeded: undefined })
    expect(await answerOf("status", superproject)).toMatchObject({
      _tag: "GitError",
      stderr: expect.stringContaining(saidBy(superproject, "status", "--porcelain")),
    })
  })
})

describe("a clone whose core.worktree names the folder above (real git)", () => {
  const widened = () => {
    const clone = cloneAt("sub", "clone")
    git(clone, "config", "core.worktree", at("outer"))
    return clone
  }
  const held = (clone: string) => ({
    head: git(clone, "rev-parse", "HEAD"),
    index: git(clone, "ls-files", "-s"),
    originRefs: git(ownOrigin(), "for-each-ref"),
    outer: outerPicture(),
  })

  it.each(["checkOwnRepository", "stageAll", "commit", "push"] as const)(
    "%s is refused, naming core.worktree",
    async (method) => {
      const clone = widened()
      const before = held(clone)

      expect(await answerOf(method, clone)).toMatchObject({
        _tag: "GitError",
        stoppedByRunbooks: true,
        stderr: expect.stringContaining("git config --unset core.worktree"),
      })
      expect(held(clone)).toEqual(before)
    },
  )

  it("is committed to once core.worktree is unset as the message says", async () => {
    const clone = widened()
    git(clone, "config", "--unset", "core.worktree")

    expect(await answerOf("commit", clone)).toEqual({ succeeded: undefined })
  })
})

it("fails with git's own words where git can't read the repository's config (real git)", async () => {
  const clone = cloneAt("sub", "clone")
  fs.appendFileSync(path.join(clone, ".git", "config"), "[bad\n")

  expect(await answerOf("checkOwnRepository", clone)).toMatchObject({
    _tag: "GitError",
    stderr: expect.stringContaining("bad config"),
  })
})
