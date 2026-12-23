import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { endsWithTerminal } from "./hangup.ts"

const HANGUP = path.join(import.meta.dirname, "hangup.ts")

describe("endsWithTerminal", () => {
  const asked = (under: ReadonlyArray<string>) => {
    const code = `import { endsWithTerminal } from ${JSON.stringify(HANGUP)}
console.log(endsWithTerminal(process.platform))`
    const [program, ...argv] = [...under, process.execPath, "-e", code]
    return spawnSync(program!, argv, { encoding: "utf8" }).stdout.trim()
  }

  it.skipIf(process.platform === "win32")(
    "is true of a process, and false of one that nohup started or whose shell ignores SIGHUP",
    () => {
      expect(asked([])).toBe("true")
      expect(asked(["nohup"])).toBe("false")
      expect(asked(["sh", "-c", 'trap "" HUP; exec "$@"', "sh"])).toBe("false")
      expect(asked(["sh", "-c", 'trap "" INT TERM; exec "$@"', "sh"])).toBe("true")
    },
  )

  it("is true on Windows, which has no nohup, and false where it can't tell", () => {
    expect(endsWithTerminal("win32")).toBe(true)
    expect(endsWithTerminal(process.platform === "darwin" ? "linux" : "darwin")).toBe(false)
  })
})
