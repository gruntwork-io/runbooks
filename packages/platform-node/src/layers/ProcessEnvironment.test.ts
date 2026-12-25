import { describe, expect, it } from "bun:test"
import { scriptEnvironment } from "./ProcessEnvironment.ts"

const NAME = "NoDefaultCurrentDirectoryInExePath"

describe("scriptEnvironment", () => {
  it("on Windows, sets the variable in the environment and leaves it out of the scripts' copy", () => {
    const env: NodeJS.ProcessEnv = { PATH: "/bin" }
    const copy = scriptEnvironment("win32", env)
    expect(env).toEqual({ PATH: "/bin", [NAME]: "1" })
    expect(copy).toEqual({ PATH: "/bin" })
  })

  it("on Windows, keeps a person's own value in the scripts' copy", () => {
    const env: NodeJS.ProcessEnv = { [NAME]: "theirs" }
    expect(scriptEnvironment("win32", env)).toEqual({ [NAME]: "theirs" })
  })

  for (const platform of ["darwin", "linux"] as const)
    it(`on ${platform}, leaves the environment as it was and copies what it holds`, () => {
      const env: NodeJS.ProcessEnv = { PATH: "/bin", EMPTY: "" }
      const copy = scriptEnvironment(platform, env)
      expect(env).toEqual({ PATH: "/bin", EMPTY: "" })
      expect(copy).toEqual({ PATH: "/bin", EMPTY: "" })
      expect(copy).not.toBe(env)
    })

  it("leaves out what names the repository of the hook that started Runbooks, and keeps the config a person hands git", () => {
    const config = {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.proxy",
      GIT_CONFIG_VALUE_0: "http://proxy.example.com",
      GIT_CONFIG_PARAMETERS: "'http.sslverify'='true'",
      GIT_CONFIG_GLOBAL: "/home/me/.gitconfig",
      GIT_SSL_CAINFO: "/etc/corp.pem",
    }
    const env: NodeJS.ProcessEnv = {
      PATH: "/bin",
      GIT_DIR: "/theirs/.git",
      GIT_INDEX_FILE: "/theirs/.git/index.lock",
      GIT_WORK_TREE: ".",
      GIT_PREFIX: "",
      GIT_QUARANTINE_PATH: "/theirs/.git/objects/incoming",
      ...config,
    }
    const given = { ...env }
    expect(scriptEnvironment("linux", env)).toEqual({ PATH: "/bin", ...config })
    expect(env).toEqual(given)
  })

  it("copies a variable named `__proto__`", () => {
    const env: NodeJS.ProcessEnv = Object.fromEntries([["__proto__", "theirs"]])
    expect(Object.entries(scriptEnvironment("linux", env))).toEqual([["__proto__", "theirs"]])
  })

  it("leaves an undefined value out of the copy", () => {
    const copy = scriptEnvironment("linux", { PATH: "/bin", GONE: undefined })
    expect(Object.keys(copy)).toEqual(["PATH"])
  })
})
