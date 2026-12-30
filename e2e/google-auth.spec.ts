import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import {
  expect,
  expectCleanRunbook,
  recordReceivedByPage,
  test,
  trust,
  dialogPicks,
  dialogShown,
  cardOf,
} from "./fixtures.ts"
import { filesHolding, secretsIn } from "./secrets.ts"
import { seenAs } from "./seenAs.ts"

const testdata = (name: string) =>
  fs.realpathSync(path.join(import.meta.dirname, "..", "blocks", "google-auth", "testdata", name))

const KEY = "fake-google-key-0001"

const WRONG_KEY = "fake-google-wrong-key-5e1b"

const DEV_MODE = { RUNBOOKS_FAKE_CREDENTIALS: "1" }

const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

test.describe("GoogleAuth in the window", () => {
  test("sign-in: a wrong key is refused and the right one signs the block in, in its project, and reaches the run; neither is in a message the window gets, main's output or the user data folder", async ({
    launch,
    userDataDir,
  }, testInfo) => {
    const launched = await launch({ args: [testdata("sign-in")], env: DEV_MODE })
    const { app, page, output } = launched
    await expectCleanRunbook(page)
    const read = await recordReceivedByPage(launched, testInfo.outputPath())
    await trust(page)
    const key = blockOf(page, "key")

    await expect(key.locator(".block-title")).toHaveText("Google Cloud Authentication (Optional)")
    await expect(key.getByLabel("Configuration errors", { exact: true })).toHaveCount(0)
    await expect(key.getByRole("alert")).toHaveCount(0)

    const description = key.locator(".block-description")
    await expect(description).toContainText("/very/long/path/")
    const fits = await description.evaluate((element) => {
      const box = element.getBoundingClientRect()
      const column = element.closest(".runbook-body")?.getBoundingClientRect()
      return {
        inside: element.scrollWidth <= element.clientWidth,
        within: column !== undefined && box.right <= column.right + 0.5,
      }
    })
    expect(fits).toEqual({ inside: true, within: true })

    await expect(key.getByRole("tab")).toHaveText([
      "Service Account Key",
      "Google Sign-In",
      "gcloud Config",
    ])
    await expect(key.getByRole("tab", { selected: true })).toHaveText("Service Account Key")
    await expect(key.getByLabel(/^Project ID/)).toHaveValue("fake-project-prod")
    await expect(key.getByLabel(/^Service account key/)).toHaveAttribute("type", "password")

    await expect(key.getByText(/^Give one of:/)).toHaveText(
      "Give one of: Service account key (JSON), Key file.",
    )
    await expect(key.getByLabel("Key file", { exact: true })).toBeVisible()
    await expect(key.getByRole("button", { name: "Authenticate" })).toBeDisabled()

    const deploy = blockOf(page, "deploy")
    await expect(deploy.getByRole("button", seenAs("Run"))).toBeDisabled()

    await key.getByLabel(/^Service account key/).fill(WRONG_KEY)
    await key.getByRole("button", { name: "Authenticate" }).click()
    await expect(key.getByRole("alert")).toContainText(
      "Not signed in: The token is not one the fake knows.",
    )
    await expect(key.getByRole("tab", { selected: true })).toHaveText("Service Account Key")
    await expect(key.getByLabel(/^Project ID/)).toHaveValue("fake-project-prod")
    await expect(key.getByLabel(/^Service account key/)).toHaveValue("")

    await key.getByLabel(/^Service account key/).fill(KEY)
    await key.getByRole("button", { name: "Authenticate" }).click()
    await expect(key.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "key")).toHaveText([
      "signed in as",
      "fake-deployer@fake-project-prod.iam.gserviceaccount.com",
      "project",
      "Fake Production (fake-project-prod)",
    ])

    await deploy.getByRole("button", seenAs("Run")).click()
    await expect(deploy).toHaveAttribute("data-status", "Done")
    await expect(deploy).toHaveAttribute("data-outcome", "success")

    const secrets = [WRONG_KEY, KEY]
    const { received, unwrapped } = await read()
    expect(unwrapped).toEqual([])
    expect(
      received.filter(
        ({ ports, args }) => ports > 0 || args.some((arg) => typeof arg !== "string"),
      ),
    ).toEqual([])
    const messages = received.flatMap(({ args }) =>
      args.filter((arg): arg is string => typeof arg === "string"),
    )
    expect(messages.some((message) => message.includes("fake-deployer@"))).toBe(true)
    expect(messages.some((message) => message.includes("not one the fake knows"))).toBe(true)
    expect(messages.filter((message) => secretsIn(message, secrets).length > 0)).toEqual([])
    expect(secretsIn(await page.content(), secrets)).toEqual([])

    await key.getByRole("button", { name: "Sign out" }).click()
    await expect(key.getByRole("tab", { selected: true })).toHaveText("Service Account Key")
    await expect(key.getByLabel(/^Service account key/)).toHaveValue("")

    await app.close()
    expect(secretsIn(output(), secrets)).toEqual([])
    expect(filesHolding(userDataDir, secrets)).toEqual([])
  })

  test("browse: Browse… beside Key file and OAuth client file asks for a file and enters the path picked, and the key file signs the block in", async ({
    launch,
  }, testInfo) => {
    const keyFile = testInfo.outputPath("key.json")
    fs.writeFileSync(keyFile, KEY)
    const { app, page } = await launch({ args: [testdata("sign-in")], env: DEV_MODE })
    await expectCleanRunbook(page)
    await trust(page)
    const key = blockOf(page, "key")

    await dialogPicks(app, keyFile)
    const keyBox = key.getByLabel("Key file", { exact: true })
    await expect(key.getByRole("button", { name: "Authenticate" })).toBeDisabled()
    await key.getByRole("button", { name: "Browse for Key file" }).click()
    await expect(keyBox).toHaveValue(keyFile)
    await expect(key.getByRole("button", { name: "Authenticate" })).toBeEnabled()
    await expect(key.getByLabel(/^Project ID/)).toHaveValue("fake-project-prod")
    expect(await dialogShown(app)).toEqual([{ title: "Choose a File", properties: ["openFile"] }])

    await expect(key.getByRole("button", { name: /^Browse/ })).toHaveCount(1)

    await key.getByRole("button", { name: "Authenticate" }).click()
    await expect(key.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "key")).toHaveText([
      "signed in as",
      "fake-deployer@fake-project-prod.iam.gserviceaccount.com",
      "project",
      "Fake Production (fake-project-prod)",
    ])

    const browser = blockOf(page, "browser")
    const clientFile = browser.getByLabel(/^OAuth client file/)
    await expect(clientFile).toHaveValue("~/fake-client-secret.json")
    await browser.getByRole("button", { name: "Browse for OAuth client file" }).click()
    await expect(clientFile).toHaveValue(keyFile)
  })
})
