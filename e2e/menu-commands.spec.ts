import type { Page } from "@playwright/test"
import { readFromMain } from "./main-process.ts"
import { clickMenuItem, expect, sizeWindow, test } from "./fixtures.ts"

const menuButton = (page: Page) => page.getByRole("button", { name: "Menu", exact: true })

test.describe("the Menu and the palette's commands", () => {
  test("Find is off on the start screen: grey in the Menu, not in the palette, and Edit and its keys do nothing", async ({
    launch,
  }) => {
    const { app, page } = await launch()

    await page.keyboard.press("ControlOrMeta+f")
    await page.keyboard.press("ControlOrMeta+g")
    await page.keyboard.press("ControlOrMeta+Shift+g")
    for (const item of ["Find in Runbook…", "Find Next", "Find Previous"])
      await clickMenuItem(app, ["Edit", item])

    await menuButton(page).click()
    await expect(page.getByRole("menuitem", { name: /^Find in Runbook…/ })).toBeDisabled()
    await page.keyboard.press("Escape")

    await page.keyboard.press("ControlOrMeta+k")
    await page.getByRole("combobox").fill("find")
    await expect(page.getByRole("dialog", { name: "Command Palette" })).toBeVisible()
    await expect(page.getByRole("option", { name: /^Find / })).toHaveCount(0)
    await expect(page.getByRole("search")).toHaveCount(0)
  })

  for (const theme of ["light", "dark", "system"] as const)
    test(`Preferences… puts the focus on the ${theme} theme, in view at 1024x600`, async ({
      launch,
    }) => {
      test.skip(process.platform !== "darwin", "Only macOS has a Preferences… menu item.")
      const { app, page } = await launch({ settings: { theme } })
      await sizeWindow(app, page, 1024, 600)
      const appName = await readFromMain(app, ({ app: electron }) => electron.name, undefined)

      await clickMenuItem(app, [appName, "Preferences…"])
      const themeRow = page.getByRole("group", { name: "Theme" })
      const inUse = themeRow.getByRole("menuitemradio", { checked: true })
      await expect(inUse).toHaveText(new RegExp(theme, "i"))
      await expect(inUse).toBeFocused()
      await expect(inUse).toBeInViewport({ ratio: 1 })

      const themes = ["light", "dark", "system"]
      for (const next of themes.slice(themes.indexOf(theme) + 1)) {
        await page.keyboard.press("ArrowDown")
        await expect(page.getByRole("menuitemradio", { name: new RegExp(next, "i") })).toBeFocused()
      }
      await page.keyboard.press("ArrowDown")
      const instruction = page.getByRole("menuitemcheckbox", { name: "Instruction mode" })
      await expect(instruction).toBeFocused()
      await expect(instruction).toBeInViewport({ ratio: 1 })
    })
})
