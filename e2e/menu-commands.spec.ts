import { readFromMain } from "./main-process.ts"
import { clickMenuItem, expect, sizeWindow, test } from "./fixtures.ts"

test.describe("the Menu and the palette's commands", () => {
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
