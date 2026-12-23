import fs from "node:fs"
import path from "node:path"
import type { Locator, Page } from "@playwright/test"
import { readFromMain } from "./main-process.ts"
import { expect, expectFirstDraw, type Launched, test } from "./fixtures.ts"

const isDark = (page: Page) =>
  page.evaluate(() => document.documentElement.classList.contains("dark"))

const savedTheme = (userDataDir: string): unknown => {
  const file = path.join(userDataDir, "settings.json")
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).settings?.theme : undefined
}

const nativeThemeOf = (app: Launched["app"]) =>
  readFromMain(app, ({ nativeTheme }) => nativeTheme.themeSource, undefined)

async function pickTheme(page: Page, theme: "Light" | "Dark") {
  await page.getByRole("button", { name: "Menu" }).click()
  await page.getByRole("menuitemradio", { name: theme }).click()
}

test.describe("The theme from the Header menu", () => {
  test("Dark draws dark, is kept in the settings file and main's native theme across a reload, and Light draws light", async ({
    launch,
    userDataDir,
  }) => {
    const { app, page } = await launch()
    await page.emulateMedia({ colorScheme: "light" })
    await expect.poll(() => isDark(page)).toBe(false)

    await pickTheme(page, "Dark")
    await expect.poll(() => isDark(page)).toBe(true)
    await expect.poll(() => savedTheme(userDataDir)).toBe("dark")
    await expect.poll(() => nativeThemeOf(app)).toBe("dark")

    await page.reload()
    await expectFirstDraw(page)
    await expect.poll(() => isDark(page)).toBe(true)

    await pickTheme(page, "Light")
    await expect.poll(() => isDark(page)).toBe(false)
    await expect.poll(() => savedTheme(userDataDir)).toBe("light")
    await expect.poll(() => nativeThemeOf(app)).toBe("light")
    expect(fs.existsSync(path.join(userDataDir, "theme.json"))).toBe(false)
    expect(await page.evaluate(() => localStorage.getItem("runbooks-theme"))).toBeNull()
  })

  test("Dark is main's native theme at the next launch, which draws dark", async ({
    launch,
    userDataDir,
  }) => {
    const first = await launch()
    await first.page.emulateMedia({ colorScheme: "light" })
    await pickTheme(first.page, "Dark")
    await expect.poll(() => isDark(first.page)).toBe(true)
    await expect.poll(() => savedTheme(userDataDir)).toBe("dark")
    await first.app.close()

    const second = await launch()
    expect(await nativeThemeOf(second.app)).toBe("dark")
    await expect.poll(() => isDark(second.page)).toBe(true)
  })
})

test.describe("A row of the Header menu chosen with Enter held down", () => {
  test("changes its setting once, a theme and a mode, and the repeats leave the menu closed", async ({
    launch,
    userDataDir,
  }) => {
    const { page } = await launch()
    const menu = page.getByRole("button", { name: "Menu" })
    const holdEnterOn = async (row: Locator) => {
      await menu.click()
      await row.focus()
      await expect(row).toBeFocused()
      await page.keyboard.down("Enter")
      // A second down of a key already down is a repeat: here while the menu fades, then on the button.
      await page.keyboard.down("Enter")
      await expect(page.getByRole("menu")).toHaveCount(0)
      await expect(menu).toBeFocused()
      await page.keyboard.down("Enter")
      await expect(page.getByRole("menu")).toHaveCount(0)
      await page.keyboard.up("Enter")
    }

    await holdEnterOn(page.getByRole("menuitemradio", { name: "Dark" }))
    await expect.poll(() => savedTheme(userDataDir)).toBe("dark")

    const instructions = page.getByRole("menuitemcheckbox", { name: "Instruction mode" })
    await holdEnterOn(instructions)
    await menu.click()
    await expect(instructions).toBeChecked()
  })
})

test.describe("The theme", () => {
  test("a dark theme in the settings: the window draws dark from launch, and so does main's native theme", async ({
    launch,
  }) => {
    const { app, page } = await launch({ settings: { theme: "dark" } })
    await expect.poll(() => isDark(page)).toBe(true)
    expect(await readFromMain(app, ({ nativeTheme }) => nativeTheme.themeSource, undefined)).toBe(
      "dark",
    )
    await page.reload()
    await expectFirstDraw(page)
    await expect.poll(() => isDark(page)).toBe(true)
  })

  test("a light theme in the settings: the window draws light, and so does main's native theme", async ({
    launch,
  }) => {
    const { app, page } = await launch({ settings: { theme: "light" } })
    expect(await readFromMain(app, ({ nativeTheme }) => nativeTheme.themeSource, undefined)).toBe(
      "light",
    )
    await expect.poll(() => isDark(page)).toBe(false)
  })

  test("0.35's theme.json, with no settings file yet: the first launch draws its theme and keeps it in the settings", async ({
    launch,
    userDataDir,
  }) => {
    fs.writeFileSync(path.join(userDataDir, "theme.json"), JSON.stringify({ theme: "dark" }))
    const { app, page } = await launch()
    expect(await readFromMain(app, ({ nativeTheme }) => nativeTheme.themeSource, undefined)).toBe(
      "dark",
    )
    await expect.poll(() => isDark(page)).toBe(true)
    const saved = JSON.parse(fs.readFileSync(path.join(userDataDir, "settings.json"), "utf8"))
    expect(saved).toMatchObject({ settings: { theme: "dark" } })
  })

  test("the system theme follows the OS's color scheme as it changes", async ({ launch }) => {
    const { app, page } = await launch()
    expect(await readFromMain(app, ({ nativeTheme }) => nativeTheme.themeSource, undefined)).toBe(
      "system",
    )
    // Main's themeSource does not change `prefers-color-scheme` on Linux, so Chromium's emulation drives this test.
    await page.emulateMedia({ colorScheme: "dark" })
    await expect.poll(() => isDark(page)).toBe(true)
    await page.emulateMedia({ colorScheme: "light" })
    await expect.poll(() => isDark(page)).toBe(false)
    await page.emulateMedia({ colorScheme: "dark" })
    await expect.poll(() => isDark(page)).toBe(true)
  })

  test("a dark theme in the settings stays dark while the OS's color scheme is light", async ({
    launch,
  }) => {
    const { page } = await launch({ settings: { theme: "dark" } })
    await expect.poll(() => isDark(page)).toBe(true)
    await page.emulateMedia({ colorScheme: "light" })
    await expect(
      page.getByRole("banner").getByRole("img", { name: "Gruntwork Runbooks" }),
    ).toBeVisible()
    expect(await isDark(page)).toBe(true)
  })
})
