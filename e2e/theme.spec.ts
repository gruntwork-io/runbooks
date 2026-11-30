/**
 * The theme, end to end: the `theme` setting, in the settings file the
 * engine keeps, is main's `nativeTheme.themeSource`
 * (packages/app-main/src/system/theme.ts), and the window draws it: dark,
 * light, or for system, dark while its `prefers-color-scheme` matches dark
 * (packages/app-renderer/src/system/colorScheme.ts).
 *
 * The old app's electron/e2e/theme.spec.ts picks the theme from the
 * Header's Menu, which the command palette package builds, and reads it
 * back from the window's localStorage and main's theme.json. The rebuilt
 * window keeps nothing, and the theme is a setting: its two tests are
 * ported once the Header's Menu has the theme's items, with a
 * behaviour-change patch for where the choice is kept. Until then these
 * tests set the theme as the settings file holds it.
 *
 * Runs against the build in app-out/: `just app-build` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import { readFromMain } from "../electron/e2e/main-process.ts"
import { expect, test } from "./fixtures.ts"

const isDark = (page: Page) =>
  page.evaluate(() => document.documentElement.classList.contains("dark"))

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
    await expect(page.getByRole("banner").locator(".app-title")).toHaveText("Runbooks")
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
    // `--user-data-dir` names today's app's folder as well as the rebuilt one's.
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
    await expect(page.getByRole("banner").locator(".app-title")).toHaveText("Runbooks")
    expect(await isDark(page)).toBe(true)
  })
})
