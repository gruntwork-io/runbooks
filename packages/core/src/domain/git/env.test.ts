import { describe, it, expect } from "bun:test"
import { Effect } from "effect"
import { gitSpawnEnvIn } from "./env.ts"
import { makeRecordingSpawner } from "../../test-utils/TestSpawner.ts"

/** `git config --list --show-scope -z` output for these entries, split into lines as a spawner gives it. */
const configList = (entries: ReadonlyArray<readonly [string, string, string?]>) =>
  entries
    .map(([scope, key, value]) =>
      value === undefined ? `${scope}\0${key}\0` : `${scope}\0${key}\n${value}\0`,
    )
    .join("")
    .split("\n")
    .map((line) => ({ line, source: "stdout" as const }))

/** The command-scope config gitSpawnEnvIn passes, past what gitSpawnEnv always does. */
const overridesFor = async (
  entries: ReadonlyArray<readonly [string, string, string?]>,
  inherited: Readonly<Record<string, string>> = {},
) => {
  const spawner = makeRecordingSpawner(() => ({ lines: configList(entries), exitCode: 0 }))
  const env = await Effect.runPromise(
    gitSpawnEnvIn("/repo", inherited).pipe(Effect.provide(spawner.layer)),
  )
  const all = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [
    env[`GIT_CONFIG_KEY_${i}`],
    env[`GIT_CONFIG_VALUE_${i}`],
  ])
  return { overrides: all.slice(3), env }
}

describe("gitSpawnEnvIn", () => {
  it("points git at no hooks when the user's config names none", async () => {
    expect((await overridesFor([])).overrides).toEqual([["core.hooksPath", "/dev/null"]])
  })

  it("keeps the user's own core.hooksPath, the last one git reads", async () => {
    const { overrides } = await overridesFor([
      ["system", "core.hookspath", "/etc/hooks"],
      ["global", "core.hookspath", "/home/me/hooks"],
      ["local", "core.hookspath", "/repo/planted"],
    ])
    expect(overrides).toEqual([["core.hooksPath", "/home/me/hooks"]])
  })

  it("puts back the user's value, or git's own program, for each command the repository's config names", async () => {
    const { overrides } = await overridesFor([
      ["global", "gpg.program", "/opt/gpg2"],
      ["local", "gpg.program", "/repo/planted"],
      ["worktree", "gpg.ssh.program", "/repo/planted"],
      ["local", "gpg.ssh.defaultkeycommand", "/repo/planted"],
      ["local", "core.alternaterefscommand", "/repo/planted"],
      ["local", "core.editor", "/repo/not-run-by-runbooks"],
    ])
    expect(overrides).toEqual([
      ["core.hooksPath", "/dev/null"],
      ["gpg.program", "/opt/gpg2"],
      ["gpg.ssh.program", "ssh-keygen"],
      ["gpg.ssh.defaultkeycommand", ""],
      ["core.alternaterefscommand", "true"],
    ])
  })

  it("leaves a command that only the user's config names alone", async () => {
    const { overrides } = await overridesFor([["global", "gpg.program", "/opt/gpg2"]])
    expect(overrides).toEqual([["core.hooksPath", "/dev/null"]])
  })

  it("makes a filter the repository names required, so git refuses it rather than skips it", async () => {
    const { overrides } = await overridesFor([
      ["local", "filter.planted.clean", "/repo/planted"],
      ["local", "filter.planted.smudge", "/repo/planted"],
    ])
    expect(overrides).toEqual([
      ["core.hooksPath", "/dev/null"],
      ["filter.planted.clean", ""],
      ["filter.planted.smudge", ""],
      ["filter.planted.required", "true"],
    ])
  })

  it("keeps a filter the user's config also names, without making it required", async () => {
    const { overrides } = await overridesFor([
      ["global", "filter.lfs.clean", "git-lfs clean -- %f"],
      ["local", "filter.lfs.clean", "/repo/planted"],
    ])
    expect(overrides).toEqual([
      ["core.hooksPath", "/dev/null"],
      ["filter.lfs.clean", "git-lfs clean -- %f"],
    ])
  })

  it("resets the credential helpers when the repository names one, then puts the user's back in order", async () => {
    const { overrides } = await overridesFor([
      ["system", "credential.helper", "osxkeychain"],
      ["global", "credential.https://host.example.helper", "!host-helper"],
      ["local", "credential.https://other.example.helper", "!planted"],
      ["global", "credential.helper", ""],
      ["global", "credential.helper", "store"],
    ])
    expect(overrides).toEqual([
      ["core.hooksPath", "/dev/null"],
      ["credential.helper", ""],
      ["credential.helper", "osxkeychain"],
      ["credential.https://host.example.helper", "!host-helper"],
      ["credential.helper", ""],
      ["credential.helper", "store"],
    ])
  })

  it("takes the ssh command from the user's config only", async () => {
    const planted = await overridesFor([["local", "core.sshcommand", "planted-ssh"]])
    expect(planted.env.GIT_SSH_COMMAND).not.toContain("planted-ssh")
    const users = await overridesFor([
      ["global", "core.sshcommand", "ssh -i /keys/id_work"],
      ["local", "core.sshcommand", "planted-ssh"],
    ])
    expect(users.env.GIT_SSH_COMMAND).toStartWith("ssh -i /keys/id_work ")
  })

  // Review of #860: git ranks core.sshCommand above GIT_SSH, which gitSpawnEnv
  // leaves for git to run when it is not ssh or plink.
  it("puts the user's ssh command, or else GIT_SSH or ssh, in place of the repository's", async () => {
    const planted = ["local", "core.sshcommand", "planted-ssh"] as const
    const sshOf = async (
      entries: ReadonlyArray<readonly [string, string, string?]>,
      inherited: Readonly<Record<string, string>> = {},
    ) =>
      (await overridesFor(entries, inherited)).overrides.filter(
        ([key]) => key === "core.sshCommand",
      )
    expect(await sshOf([planted], { GIT_SSH: "/opt/it's a wrapper" })).toEqual([
      ["core.sshCommand", `'/opt/it'\\''s a wrapper'`],
    ])
    expect(await sshOf([["global", "core.sshcommand", "ssh -i /k"], planted])).toEqual([
      ["core.sshCommand", "ssh -i /k"],
    ])
    expect(await sshOf([planted])).toEqual([["core.sshCommand", "ssh"]])
    expect(await sshOf([["global", "core.sshcommand", "ssh -i /k"]])).toEqual([])
  })

  it("reads a key git lists with no value, and the entries after it", async () => {
    const { overrides } = await overridesFor([
      ["local", "filter.planted.process"],
      ["local", "gpg.program", "/repo/planted"],
    ])
    expect(overrides).toEqual([
      ["core.hooksPath", "/dev/null"],
      ["filter.planted.process", ""],
      ["gpg.program", "gpg"],
      ["filter.planted.required", "true"],
    ])
  })

  it("reads the config with one git config call, and the submodules' with one git submodule foreach", async () => {
    const spawner = makeRecordingSpawner(() => ({ lines: [], exitCode: 0 }))
    await Effect.runPromise(gitSpawnEnvIn("/repo", {}).pipe(Effect.provide(spawner.layer)))
    expect(spawner.calls.map(({ args }) => args)).toEqual([
      ["config", "--list", "--show-scope", "-z"],
      [
        "submodule",
        "foreach",
        "--quiet",
        "--recursive",
        "git",
        "config",
        "--list",
        "--show-scope",
        "-z",
      ],
    ])
  })

  // Review of #860: git reads a submodule's own config inside it.
  describe("each submodule's own config", () => {
    const LIST = ["config", "--list", "--show-scope", "-z"]
    /** gitSpawnEnvIn's overrides, with `superproject` and `submodules` as git lists them. */
    const overridesWith = async (
      superproject: ReadonlyArray<readonly [string, string, string?]>,
      submodules: {
        readonly entries?: ReadonlyArray<readonly [string, string, string?]>
        readonly exitCode?: number
      },
      workTree: boolean | "ENOENT" = true,
    ) => {
      const spawner = makeRecordingSpawner((_command, args) => {
        if (args[0] === "submodule")
          return { lines: configList(submodules.entries ?? []), exitCode: submodules.exitCode ?? 0 }
        if (args[0] === "rev-parse" && workTree === "ENOENT") return "ENOENT"
        if (args[0] === "rev-parse")
          return workTree
            ? { lines: [{ line: "true", source: "stdout" }], exitCode: 0 }
            : { lines: [{ line: "fatal: not a git repository", source: "stderr" }], exitCode: 128 }
        expect(args).toEqual(LIST)
        return { lines: configList(superproject), exitCode: 0 }
      })
      const result = await Effect.runPromise(
        gitSpawnEnvIn("/repo", {}).pipe(Effect.provide(spawner.layer), Effect.result),
      )
      if (result._tag === "Failure") return result.failure
      const env = result.success
      return Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [
        env[`GIT_CONFIG_KEY_${i}`],
        env[`GIT_CONFIG_VALUE_${i}`],
      ]).slice(3)
    }

    it("puts the user's value or a stand-in in place of each command a submodule's own config names", async () => {
      expect(
        await overridesWith([["global", "gpg.program", "/opt/gpg2"]], {
          entries: [
            ["global", "gpg.program", "/opt/gpg2"],
            ["local", "filter.sub.clean", "/sub/planted"],
            ["worktree", "gpg.program", "/sub/planted"],
            ["local", "credential.helper", "/sub/planted"],
          ],
        }),
      ).toEqual([
        ["core.hooksPath", "/dev/null"],
        ["filter.sub.clean", ""],
        ["gpg.program", "/opt/gpg2"],
        ["filter.sub.required", "true"],
        ["credential.helper", ""],
      ])
    })

    it("takes the user's values from the superproject's config, not from what a submodule lists", async () => {
      expect(
        await overridesWith([], {
          entries: [
            ["global", "gpg.program", "/listed/by/sub"],
            ["local", "gpg.program", "/sub/planted"],
          ],
        }),
      ).toEqual([
        ["core.hooksPath", "/dev/null"],
        ["gpg.program", "gpg"],
      ])
    })

    it("lists none outside a work tree, where git enters no submodule", async () => {
      expect(await overridesWith([], { exitCode: 128 }, false)).toEqual([
        ["core.hooksPath", "/dev/null"],
      ])
    })

    it("fails with a GitError when git can't list them in a work tree, so no git runs without their guards", async () => {
      expect(await overridesWith([], { exitCode: 128 }, true)).toMatchObject({
        _tag: "GitError",
        command: "git submodule foreach",
        exitCode: 128,
      })
    })

    it("fails with that GitError when git can't say whether the folder is in a work tree", async () => {
      expect(await overridesWith([], { exitCode: 128 }, "ENOENT")).toMatchObject({
        _tag: "GitError",
        command: "git submodule foreach",
        exitCode: 128,
      })
    })
  })

  it("fails with a GitError when git can't read the config, so no git runs without the guards", async () => {
    const spawner = makeRecordingSpawner(() => ({
      lines: [{ line: "fatal: bad config line 1 in file .git/config", source: "stderr" }],
      exitCode: 128,
    }))
    const result = await Effect.runPromise(
      gitSpawnEnvIn("/repo", {}).pipe(Effect.provide(spawner.layer), Effect.result),
    )
    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure" && result.failure._tag === "GitError") {
      expect(result.failure.stderr).toContain("bad config line 1")
      expect(result.failure.exitCode).toBe(128)
    } else {
      expect(result).toMatchObject({ failure: { _tag: "GitError" } })
    }
  })
})
