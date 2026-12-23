import { expect, it } from "bun:test"
import { DateTime } from "effect"
import { structuredLog } from "@runbooks/app-renderer/logDownload"
import { LOGGING_FUNCTIONS } from "@runbooks/core/domain/exec/script"

it("the window's JSON log reads the level and the message of each line the log functions write", () => {
  const script = `${LOGGING_FUNCTIONS}
log_info "a plain line"
log_warn "[brackets] in it"
log_error "two  spaces"
log_debug "seen with DEBUG"`
  const ran = Bun.spawnSync(["bash", "-c", script], {
    env: { PATH: process.env.PATH, DEBUG: "true" },
  })
  const at = DateTime.makeUnsafe(0)
  const lines = ran.stderr
    .toString()
    .trimEnd()
    .split("\n")
    .map((text) => ({ stream: "stderr" as const, text, at }))
  expect(structuredLog(lines, "deploy").map(({ level, message }) => [level, message])).toEqual([
    ["INFO", "a plain line"],
    ["WARN", "[brackets] in it"],
    ["ERROR", "two  spaces"],
    ["DEBUG", "seen with DEBUG"],
  ])
})
