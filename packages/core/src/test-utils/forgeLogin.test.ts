import { describe, expect, it } from "bun:test"
import { redactSecrets } from "../domain/vcs/redact.ts"
import { COMMON_ACCOUNTS } from "./forgeLogin.ts"

describe("the forge accounts the lookup tests share", () => {
  it("gives ghplain and glplain tokens no shape the redaction knows, so only a lookup's own check hides them", () => {
    for (const { token } of [COMMON_ACCOUNTS.ghplain, COMMON_ACCOUNTS.glplain])
      expect(redactSecrets(token)).toBe(token)
  })
})
