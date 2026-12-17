import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import { gitClientOver } from "../../test-utils/TestLayer.ts"
import { TEST_GIT_PATH } from "../../test-utils/TestFileSystem.ts"
import { makeRecordingSpawner, type SpawnResponse } from "../../test-utils/TestSpawner.ts"
import { GIT_SSL_BACKEND_DEFAULT, probeGitSslBackend } from "./cli-status.ts"

const probedWith = (response: SpawnResponse | "ENOENT") => {
  const spawner = makeRecordingSpawner(() => response, { answersGitVersion: true })
  return Effect.runPromise(
    probeGitSslBackend().pipe(Effect.provide(gitClientOver(spawner.layer))),
  ).then((answer) => ({ answer, calls: spawner.calls }))
}

describe("probeGitSslBackend", () => {
  it("reads http.sslBackend from git's config", async () => {
    const { answer, calls } = await probedWith({
      lines: [{ source: "stdout", line: "schannel" }],
      exitCode: 0,
    })
    expect(answer).toBe("schannel")
    expect(calls.map(({ command, args }) => [command, ...args])).toEqual([
      [`${TEST_GIT_PATH}/git`, "config", "--get", "http.sslBackend"],
    ])
  })

  it("answers git's default when the key is unset (exit 1) or empty", async () => {
    expect((await probedWith({ lines: [], exitCode: 1 })).answer).toBe(GIT_SSL_BACKEND_DEFAULT)
    expect(
      (await probedWith({ lines: [{ source: "stdout", line: "  " }], exitCode: 0 })).answer,
    ).toBe(GIT_SSL_BACKEND_DEFAULT)
  })

  it("answers nothing when git fails otherwise or isn't there", async () => {
    expect((await probedWith({ lines: [], exitCode: 128 })).answer).toBeUndefined()
    expect((await probedWith("ENOENT")).answer).toBeUndefined()
  })
})
