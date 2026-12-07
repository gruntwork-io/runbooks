/**
 * The theme, end to end: the `theme` setting, in the settings file the
 * engine keeps, is main's `nativeTheme.themeSource`
 * (packages/app-main/src/system/theme.ts), and the window draws it: dark,
 * light, or for system, dark while its `prefers-color-scheme` matches dark
 * (packages/app-renderer/src/system/colorScheme.ts).
 *
 * The old app's electron/e2e/theme.spec.ts has two tests, ported here
 * ("from the Header menu"): Dark picked from the Header menu draws dark,
 * across a reload, and Light after; and main's native theme is Dark at
 * the next launch. No behaviour-change patch applies to them: the one
 * change in their area, `themeInSettings` (baseline/behaviour-changes.ts),
 * changes only where the choice is kept and read back, the first
 * difference below. What differs:
 *
 * - The old spec read the choice back from the window's localStorage and
 *   main's theme.json. This app's window keeps nothing: the theme is a
 *   setting, in the settings file the engine keeps, so the tests read it
 *   there, and main's native theme follows it as it changes. Neither
 *   theme.json nor the window's localStorage gets it.
 * - The window starts in a light color scheme, so Dark draws a change on
 *   an OS whose colors are dark too.
 * - The app launches through fixtures.ts.
 *
 * The other tests set the theme as the settings file holds it.
 *
 * Runs against the build in app-out/: `just build` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import { readFromMain } from "./main-process.ts"
import { expect, expectFirstDraw, type Launched, test } from "./fixtures.ts"

const isDark = (page: Page) =>
  page.evaluate(() => document.documentElement.classList.contains("dark"))

/** The theme the settings file in `userDataDir` holds: none before the engine writes it. */
const savedTheme = (userDataDir: string): unknown => {
  const file = path.join(userDataDir, "settings.json")
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).settings?.theme : undefined
}

const nativeThemeOf = (app: Launched["app"]) =>
  readFromMain(app, ({ nativeTheme }) => nativeTheme.themeSource, undefined)

/** Picks `theme` from the Header menu's Theme items. */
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

    // A reload draws dark again, from the setting.
    await page.reload()
    await expectFirstDraw(page)
    await expect.poll(() => isDark(page)).toBe(true)

    await pickTheme(page, "Light")
    await expect.poll(() => isDark(page)).toBe(false)
    await expect.poll(() => savedTheme(userDataDir)).toBe("light")
    await expect.poll(() => nativeThemeOf(app)).toBe("light")
    // Where today's kept it: an earlier version reads neither.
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

    // The same user data folder: main reads the setting before it makes the window.
    const second = await launch()
    expect(await nativeThemeOf(second.app)).toBe("dark")
    await expect.poll(() => isDark(second.page)).toBe(true)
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
    // A reload draws dark again, with nothing kept in the window.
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

  test("today's app's theme.json, with no settings file yet: the first launch draws its theme and keeps it in the settings", async ({
    launch,
    userDataDir,
  }) => {
    // `--user-data-dir` names the data folder of 0.35 and earlier as well as this app's.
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
    // Chromium's emulation changes the page's `prefers-color-scheme`, the
    // query an OS change changes, on every platform. Main's themeSource
    // does not change it on Linux, so it can't drive this test there.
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
