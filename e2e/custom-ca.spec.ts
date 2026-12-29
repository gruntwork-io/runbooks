import { X509Certificate } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { ElectronApplication, Page, TestInfo } from "@playwright/test"
import { readFromMain, runInMain } from "./main-process.ts"
import { expect, test, dialogPicks, trust } from "./fixtures.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const CA_FILE = path.join(ROOT, "testdata/test-fixtures/tls/ca.pem")
// The fixture CA as Node encodes it, which is how main installs it.
const CA_PEM = new X509Certificate(fs.readFileSync(CA_FILE)).toString().trim()
const CA_NAME = "Runbooks TLS Test Fixture CA"

// Start without the CA bundle variables, whatever the machine's environment has.
const ENV = { SSL_CERT_FILE: "", GIT_SSL_CAINFO: "" }

const trusted = (app: ElectronApplication) =>
  readFromMain(
    app,
    (_electron, pem) =>
      process
        .getBuiltinModule("node:tls")
        .getCACertificates("default")
        .some((cert) => cert.trim() === pem),
    CA_PEM,
  )

/** A runbook whose step appends the GIT_SSL_CAINFO it was started with, or `unset`, to `file`. */
function reporting(testInfo: TestInfo): { folder: string; file: string } {
  const folder = testInfo.outputPath("runbook")
  const file = testInfo.outputPath("git-ca-info")
  fs.mkdirSync(folder, { recursive: true })
  const command = `echo "\${GIT_SSL_CAINFO-unset}" >> "${file}"`
  fs.writeFileSync(path.join(folder, "runbook.mdx"), `<Command id="ca" command='${command}' />\n`)
  return { folder, file }
}

const reportedIn = (file: string): string[] =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").slice(0, -1) : []

async function gitCaInfo(page: Page, file: string): Promise<string | undefined> {
  const before = reportedIn(file).length
  const step = page.locator("#runbook-block-ca")
  await step.getByRole("button", { name: /^(Run|Run again)$/ }).click()
  await expect.poll(() => reportedIn(file)).toHaveLength(before + 1)
  await expect(step).toHaveAttribute("data-status", "Done")
  return reportedIn(file).at(-1)
}

const openFromMenu = (app: ElectronApplication) =>
  runInMain(
    app,
    ({ Menu }) => {
      const item = Menu.getApplicationMenu()?.getMenuItemById("custom-ca")
      if (!item) throw new Error("no Custom CA Certificate menu item")
      item.click()
    },
    undefined,
  )

test("trusts a custom CA chosen from the menu, keeps it across a relaunch, and removes it", async ({
  launch,
  userDataDir,
}, testInfo) => {
  const bundle = path.join(userDataDir, "custom-ca-bundle.pem")
  const { folder, file } = reporting(testInfo)
  const copy = testInfo.outputPath("corp-ca.pem")
  fs.copyFileSync(CA_FILE, copy)

  const first = await launch({ env: ENV, args: [folder] })
  await trust(first.page)
  expect(await trusted(first.app)).toBe(false)
  expect(await gitCaInfo(first.page, file)).toBe("unset")

  await dialogPicks(first.app, copy)

  await first.page.getByRole("button", { name: "Menu" }).click()
  await first.page.getByRole("menuitem", { name: "Custom CA Certificate…" }).click()
  const chosen = first.page.getByRole("dialog", { name: "Custom CA Certificate" })
  await expect(chosen.getByText("No custom CA certificate is set.")).toBeVisible()

  await chosen.getByRole("button", { name: "Choose File…" }).click()
  await expect(chosen.getByText(CA_NAME)).toBeVisible()
  await expect(chosen.getByTitle(copy)).toBeVisible()

  await expect.poll(() => trusted(first.app)).toBe(true)
  await chosen.getByRole("button", { name: "Done" }).click()
  await expect(chosen).toBeHidden()
  expect(await gitCaInfo(first.page, file)).toBe(bundle)
  expect(fs.readFileSync(bundle, "utf8")).toContain(CA_PEM)
  fs.rmSync(copy)
  await openFromMenu(first.app)
  await expect(chosen.getByText(CA_NAME), "listed once its file is removed").toBeVisible()
  await expect(chosen.getByText(/^Not trusted/)).toHaveCount(0)
  await chosen.getByRole("button", { name: "Done" }).click()
  fs.copyFileSync(CA_FILE, copy)
  await first.app.close()

  const second = await launch({ env: ENV, args: [folder] })
  expect(await trusted(second.app)).toBe(true)
  expect(await gitCaInfo(second.page, file)).toBe(bundle)

  await openFromMenu(second.app)
  const kept = second.page.getByRole("dialog", { name: "Custom CA Certificate" })
  await expect(kept.getByText(CA_NAME)).toBeVisible()

  await kept.getByRole("button", { name: "Remove" }).click()
  await expect(kept.getByText("No custom CA certificate is set.")).toBeVisible()

  // Back to the environment it started with, where an empty value counts as unset.
  await expect.poll(() => trusted(second.app)).toBe(false)
  await kept.getByRole("button", { name: "Done" }).click()
  expect(await gitCaInfo(second.page, file)).toBe("unset")
  expect(fs.readFileSync(bundle, "utf8")).not.toContain(CA_PEM)
})

test("lists the certificates main trusts, though the file is removed after it was chosen", async ({
  launch,
  userDataDir,
}, testInfo) => {
  const copy = path.join(userDataDir, "corp-ca.pem")
  fs.copyFileSync(CA_FILE, copy)
  const { folder, file } = reporting(testInfo)
  const { app, page } = await launch({ env: ENV, args: [folder] })
  await trust(page)
  await dialogPicks(app, copy)
  await openFromMenu(app)
  const shown = page.getByRole("dialog", { name: "Custom CA Certificate" })
  await shown.getByRole("button", { name: "Choose File…" }).click()
  await expect(shown.getByText(CA_NAME)).toBeVisible()
  await shown.getByRole("button", { name: "Done" }).click()
  await expect(shown).toBeHidden()

  fs.rmSync(copy)
  await openFromMenu(app)
  await expect(shown.getByText(CA_NAME), "listed once its file is removed").toBeVisible()
  await expect(shown.getByText(/^Not trusted/)).toHaveCount(0)
  expect(await trusted(app)).toBe(true)
  await shown.getByRole("button", { name: "Done" }).click()
  expect(await gitCaInfo(page, file)).toBe(path.join(userDataDir, "custom-ca-bundle.pem"))
})
