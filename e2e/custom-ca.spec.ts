/**
 * The custom CA certificate setting, end to end: the Custom CA Certificate
 * menu item opens the window's dialog, Choose File… asks main, which shows
 * the OS's file dialog (stubbed in main to pick the fixture CA), trusts it
 * in main's node:tls and hands it on to scripts through the CA bundle
 * variables, and saves the setting. A relaunch trusts it from start, and
 * Remove stops trusting it (packages/app-main/src/system/trust.ts,
 * customCaChoice.ts; packages/app-renderer/src/system/customCaDialog.tsx).
 * New: the dialog lists what main trusts, though the file is removed after
 * it was chosen.
 *
 * Ported from the old app's electron/e2e/custom-ca.spec.ts. As there, the
 * first launch opens the dialog from the Header's Menu, and the second
 * from the native menu's item. The old dialog shows the path shortened
 * (~/...); the rebuilt one shows it in full, and in full on hover too,
 * which is what both check.
 *
 * Runs against the build in app-out/: `just app-build` builds it first.
 */
import { X509Certificate } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { ElectronApplication } from "@playwright/test"
import { readFromMain, runInMain } from "../electron/e2e/main-process.ts"
import { expect, test } from "./fixtures.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const CA_FILE = path.join(ROOT, "test/fixtures/tls/ca.pem")
// The fixture CA as Node encodes it, which is how main installs it.
const CA_PEM = new X509Certificate(fs.readFileSync(CA_FILE)).toString().trim()
const CA_NAME = "Runbooks TLS Test Fixture CA"

// Start without the CA bundle variables, whatever the machine's environment has.
const ENV = { SSL_CERT_FILE: "", GIT_SSL_CAINFO: "" }

/** What main trusts and hands on: whether its default CA list has the fixture CA, and GIT_SSL_CAINFO. */
const mainTrust = (app: ElectronApplication) =>
  readFromMain(
    app,
    (_electron, pem) => {
      const tls = process.getBuiltinModule("node:tls")
      return {
        trusted: tls.getCACertificates("default").some((cert) => cert.trim() === pem),
        gitCaInfo: process.env.GIT_SSL_CAINFO ?? null,
      }
    },
    CA_PEM,
  )

/** Clicks the native menu's Custom CA Certificate… item. */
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
}) => {
  const bundle = path.join(userDataDir, "custom-ca-bundle.pem")

  const first = await launch({ env: ENV })
  expect(await mainTrust(first.app)).toEqual({ trusted: false, gitCaInfo: "" })

  // The native file dialog can't be driven: make it pick the fixture CA.
  await runInMain(
    first.app,
    ({ dialog }, file) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [file] })) as never
    },
    CA_FILE,
  )

  await first.page.getByRole("button", { name: "Menu" }).click()
  await first.page.getByRole("menuitem", { name: "Custom CA Certificate…" }).click()
  const chosen = first.page.getByRole("dialog", { name: "Custom CA Certificate" })
  await expect(chosen.getByText("No custom CA certificate is set.")).toBeVisible()

  await chosen.getByRole("button", { name: "Choose File…" }).click()
  await expect(chosen.getByText(CA_NAME)).toBeVisible()
  await expect(chosen.getByTitle(CA_FILE)).toBeVisible()

  await expect.poll(() => mainTrust(first.app)).toEqual({ trusted: true, gitCaInfo: bundle })
  expect(fs.readFileSync(bundle, "utf8")).toContain(CA_PEM)
  await first.app.close()

  const second = await launch({ env: ENV })
  // Trusted from start: main serves the window's launch once it is.
  expect(await mainTrust(second.app)).toEqual({ trusted: true, gitCaInfo: bundle })

  await openFromMenu(second.app)
  const kept = second.page.getByRole("dialog", { name: "Custom CA Certificate" })
  await expect(kept.getByText(CA_NAME)).toBeVisible()

  await kept.getByRole("button", { name: "Remove" }).click()
  await expect(kept.getByText("No custom CA certificate is set.")).toBeVisible()

  // Back to the environment it started with, where an empty value counts as unset.
  await expect.poll(() => mainTrust(second.app)).toEqual({ trusted: false, gitCaInfo: null })
  // Kept for scripts that are still running, without the custom CA.
  expect(fs.readFileSync(bundle, "utf8")).not.toContain(CA_PEM)
})

test("lists the certificates main trusts, though the file is removed after it was chosen", async ({
  launch,
  userDataDir,
}) => {
  const copy = path.join(userDataDir, "corp-ca.pem")
  fs.copyFileSync(CA_FILE, copy)
  const { app, page } = await launch({ env: ENV })
  await runInMain(
    app,
    ({ dialog }, file) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [file] })) as never
    },
    copy,
  )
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
  expect(await mainTrust(app)).toEqual({
    trusted: true,
    gitCaInfo: path.join(userDataDir, "custom-ca-bundle.pem"),
  })
})
