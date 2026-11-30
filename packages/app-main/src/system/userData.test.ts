import { describe, expect, it } from "bun:test"
import { todaysUserDataFolder } from "./userData.ts"

describe("today's app's user data folder", () => {
  it("is runbooks in the OS's app data folder", () => {
    expect(
      todaysUserDataFolder({
        userDataDirGiven: false,
        userData: "/Users/me/Library/Application Support/Electron",
        appData: "/Users/me/Library/Application Support",
      }),
    ).toBe("/Users/me/Library/Application Support/runbooks")
  })

  it("is the one --user-data-dir names, when the launch gives one", () => {
    expect(
      todaysUserDataFolder({
        userDataDirGiven: true,
        userData: "/tmp/e2e-user-data",
        appData: "/Users/me/Library/Application Support",
      }),
    ).toBe("/tmp/e2e-user-data")
  })
})
