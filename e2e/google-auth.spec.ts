/**
 * GoogleAuth in the window, end to end: GoogleAuth's test runbooks
 * (blocks/google-auth/testdata) opened in place, signed in as a person
 * signs in, in the app's dev mode (RUNBOOKS_FAKE_CREDENTIALS=1,
 * packages/app-main/src/engine.ts). Its blocks sign in against the fake
 * Google provider (blocks/google-auth/fake.ts), in memory: nothing starts a
 * plugin binary or contacts Google.
 *
 * A service account key pasted into the Service Account Key tab signs the
 * block in and reaches the run of a block that names it in `envFrom`; a
 * wrong one is refused. Neither is in a message the window's page gets
 * from main, recorded where its preload gets it (`recordReceivedByPage`),
 * in the page, in what main writes to its output, or in a file the app
 * leaves in its user data folder.
 *
 * Each tab's setup steps, in a question under its button. Browse… beside the Service Account Key tab's Key file, and the Google
 * Sign-In tab's OAuth client file, opens the OS's file dialog, which the
 * test makes main answer, and enters the path picked.
 *
 * The old app's GoogleAuth checks: electron/e2e/kitchen-sink.spec.ts's
 * GoogleAuth renders with no errors, on the `sign-in` runbook here. The
 * kitchen sink's list of block ids is the kitchen sink's, which this row
 * does not port.
 *
 * Runs against the build in app-out/: `just build` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import type { Page } from "@playwright/test"
import { expect, expectCleanRunbook, recordReceivedByPage, test, trust } from "./fixtures.ts"
import { readFromMain, runInMain } from "./main-process.ts"
import { filesHolding, secretsIn } from "./secrets.ts"

const testdata = (name: string) =>
  fs.realpathSync(path.join(import.meta.dirname, "..", "blocks", "google-auth", "testdata", name))

/** The fake's service account key, which comes with fake-project-prod (blocks/google-auth/fake.ts). */
const KEY = "fake-google-key-0001"

/** A key the fake knows no login for. */
const WRONG_KEY = "fake-google-wrong-key-5e1b"

/** The fake credential providers, for this launch only. */
const DEV_MODE = { RUNBOOKS_FAKE_CREDENTIALS: "1" }

/** The block with id `id`. */
const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

/** The card of who the block with id `id` signed in as: each term, then its value. */
const cardOf = (page: Page, id: string) =>
  blockOf(page, id).getByLabel("Signed in as").locator("dt, dd")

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

    // kitchen-sink: GoogleAuth renders, its own title heading it, with no errors.
    await expect(key.locator(".block-title")).toHaveText("Google Cloud Authentication (Optional)")
    await expect(key.getByLabel("Configuration errors", { exact: true })).toHaveCount(0)
    await expect(key.getByRole("alert")).toHaveCount(0)

    // A long description wraps inside the block, which stays inside the runbook.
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

    // A tab per sign-in method the provider describes, on the block's default, the project filled in.
    await expect(key.getByRole("tab")).toHaveText([
      "Service Account Key",
      "Google Sign-In",
      "gcloud Config",
    ])
    await expect(key.getByRole("tab", { selected: true })).toHaveText("Service Account Key")
    await expect(key.getByLabel(/^Project ID/)).toHaveValue("fake-project-prod")
    await expect(key.getByLabel(/^Service account key/)).toHaveAttribute("type", "password")

    // The key, pasted or as a file: one of the two, so Authenticate is off until one holds a value.
    await expect(key.getByText(/^Give one of:/)).toHaveText(
      "Give one of: Service account key (JSON), Key file.",
    )
    await expect(key.getByLabel("Key file", { exact: true })).toBeVisible()
    await expect(key.getByRole("button", { name: "Authenticate" })).toBeDisabled()

    // The deploy waits for the sign-in: its Run is drawn, and off.
    const deploy = blockOf(page, "deploy")
    await expect(deploy.getByRole("button", { name: "Run" })).toBeDisabled()

    // A key the fake knows no login for: the alert says the engine's lastError.
    await key.getByLabel(/^Service account key/).fill(WRONG_KEY)
    await key.getByRole("button", { name: "Authenticate" }).click()
    await expect(key.getByRole("alert")).toContainText(
      "Not signed in: The token is not one the fake knows.",
    )
    // The tab and the project stay as the person left them; the key goes.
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

    // The run gets the key through envFrom: its script exits 7 without one.
    await deploy.getByRole("button", { name: "Run" }).click()
    await expect(deploy).toHaveAttribute("data-status", "Done")
    await expect(deploy).toHaveAttribute("data-outcome", "success")

    // No message the window's page got holds a key; they hold the sign-in and its error.
    const secrets = [WRONG_KEY, KEY]
    const { received, unwrapped } = await read()
    // Every listener in the preload was the recorder's, and each message was text on no port: none passed it unread.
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

    // Signing out offers the tabs again.
    await key.getByRole("button", { name: "Sign out" }).click()
    await expect(key.getByRole("tab", { selected: true })).toHaveText("Service Account Key")
    await expect(key.getByLabel(/^Service account key/)).toHaveValue("")

    // Nor is either in what main wrote to its output, or in a file the app left.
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

    // The OS's file dialog can't be driven: make it pick the key file, and keep what main showed it with.
    await runInMain(
      app,
      ({ dialog }, file) => {
        const shown: Array<unknown> = []
        Object.assign(globalThis, { dialogShown: shown })
        dialog.showOpenDialog = (async (_window: unknown, options: unknown) => {
          shown.push(options)
          return { canceled: false, filePaths: [file] }
        }) as never
      },
      keyFile,
    )
    const keyBox = key.getByLabel("Key file", { exact: true })
    await expect(key.getByRole("button", { name: "Authenticate" })).toBeDisabled()
    await key.getByRole("button", { name: "Browse for Key file" }).click()
    await expect(keyBox).toHaveValue(keyFile)
    // The path is the field's value as if typed: the tab's one-of rule is met, and the project stays.
    await expect(key.getByRole("button", { name: "Authenticate" })).toBeEnabled()
    await expect(key.getByLabel(/^Project ID/)).toHaveValue("fake-project-prod")
    expect(
      await readFromMain(app, () => Reflect.get(globalThis, "dialogShown") as unknown, undefined),
    ).toEqual([{ title: "Choose a File", properties: ["openFile"] }])

    // The pasted key is secret and has no Browse…; neither has the project.
    await expect(key.getByRole("button", { name: /^Browse/ })).toHaveCount(1)

    await key.getByRole("button", { name: "Authenticate" }).click()
    await expect(key.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "key")).toHaveText([
      "signed in as",
      "fake-deployer@fake-project-prod.iam.gserviceaccount.com",
      "project",
      "Fake Production (fake-project-prod)",
    ])

    // Google Sign-In's client file has one too, and the path picked replaces the one the block filled in.
    const browser = blockOf(page, "browser")
    const clientFile = browser.getByLabel(/^OAuth client file/)
    await expect(clientFile).toHaveValue("~/fake-client-secret.json")
    await browser.getByRole("button", { name: "Browse for OAuth client file" }).click()
    await expect(clientFile).toHaveValue(keyFile)
  })

  test("help: each tab has its setup steps in questions under its button, closed until opened, with links to Google's pages", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("sign-in")], env: DEV_MODE })
    await expectCleanRunbook(page)
    await trust(page)
    const key = blockOf(page, "key")
    const questions = key.locator(".auth-help > summary")

    for (const [tab, asked] of [
      ["Service Account Key", ["How do I get a key?"]],
      [
        "Google Sign-In",
        ["How do I create an OAuth client?", "What if my project is not in an organization?"],
      ],
      ["gcloud Config", ["How do I sign in to gcloud?"]],
    ] as const) {
      await key.getByRole("tab", { name: tab }).click()
      await expect(questions).toHaveText(asked)
      await expect(key.locator("details.auth-help[open]")).toHaveCount(0)
    }

    // Opened, a question gives its steps, and a link to where each is done.
    await questions.filter({ hasText: "How do I sign in to gcloud?" }).click()
    await expect(key.getByText("gcloud auth application-default login").first()).toBeVisible()
    await expect(key.getByRole("link", { name: "install the Google Cloud CLI" })).toHaveAttribute(
      "href",
      "https://docs.cloud.google.com/sdk/docs/install",
    )

    await key.getByRole("tab", { name: "Google Sign-In" }).click()
    await questions.filter({ hasText: "How do I create an OAuth client?" }).click()
    await expect(key.getByRole("link", { name: "Cloud Resource Manager API" })).toHaveAttribute(
      "href",
      "https://console.developers.google.com/apis/api/cloudresourcemanager.googleapis.com/overview",
    )
    await expect(key.getByText("choose Desktop app")).toBeVisible()
  })

  test("sign-in: Google Sign-In asks for the project after it, and gcloud Config signs in with the configuration's", async ({
    launch,
  }) => {
    const { page } = await launch({
      args: [testdata("sign-in")],
      env: { ...DEV_MODE, GOOGLE_OAUTH_CLIENT_CREDENTIALS: "/home/someone/fake-client.json" },
    })
    await trust(page)
    const browser = blockOf(page, "browser")

    // defaultTab and oauthClientFile: the tab it opens on, its client file filled in.
    await expect(browser.getByRole("tab", { selected: true })).toHaveText("Google Sign-In")
    await expect(browser.getByLabel(/^OAuth client file/)).toHaveValue("~/fake-client-secret.json")
    await expect(browser.getByLabel(/^OAuth client secret/)).toHaveAttribute("type", "password")
    await browser.getByRole("button", { name: "Sign in with Google" }).click()

    const projects = browser.getByRole("group", { name: "Choose the Project" })
    await expect(projects.getByRole("button")).toHaveText([
      "Fake Development (fake-project-dev)",
      "Fake Production (fake-project-prod)",
    ])
    await projects.getByRole("button", { name: "Fake Development (fake-project-dev)" }).click()
    await expect(browser.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "browser")).toHaveText([
      "signed in as",
      "fake-user@example.com",
      "project",
      "Fake Development (fake-project-dev)",
    ])

    // gcloudConfiguration fills in the tab; the configuration comes with its project.
    const gcloud = blockOf(page, "gcloud")
    await expect(gcloud.getByRole("tab", { selected: true })).toHaveText("gcloud Config")
    await expect(gcloud.getByLabel(/^gcloud configuration/)).toHaveValue("dev")
    await gcloud.getByRole("button", { name: "Continue" }).click()
    await expect(gcloud.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "gcloud")).toHaveText([
      "signed in as",
      "fake-gcloud@example.com",
      "project",
      "Fake Development (fake-project-dev)",
    ])

    // The other block is still signed out.
    await expect(blockOf(page, "key").getByRole("tab", { selected: true })).toHaveText(
      "Service Account Key",
    )
  })

  test("configuration: the closed field shows what the sign-in uses, each row signs in, and one the machine lacks fails naming it and the ones it has", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("configuration")], env: DEV_MODE })
    await expectCleanRunbook(page)
    await trust(page)
    const field = (id: string) => blockOf(page, id).getByLabel(/^gcloud configuration/)
    const signIn = (id: string) => blockOf(page, id).getByRole("button", { name: "Continue" })

    // The active configuration first, then none, then the rest: the first is shown, and signs in.
    await expect(field("active").locator("option")).toHaveText([
      "default (active)",
      "No configuration",
      "dev",
      'production (another account: "ops@example.com")',
    ])
    await expect(field("active").locator("option:checked")).toHaveText("default (active)")
    await signIn("active").click()
    await expect(blockOf(page, "active").getByText("Signed in.")).toBeVisible()

    await field("none").selectOption({ label: "No configuration" })
    await signIn("none").click()
    await expect(blockOf(page, "none").getByText("Signed in.")).toBeVisible()

    // The block's configuration is shown, though the machine lacks it, and the sign-in uses it.
    await expect(field("missing").locator("option:checked")).toHaveText("prod")
    await signIn("missing").click()
    await expect(blockOf(page, "missing").getByRole("alert")).toContainText(
      "gcloud has no configuration prod; its configurations are default, dev, production",
    )
  })

  test("configuration: with no active configuration the machine has, the field shows No configuration first, and signing in with it asks for the project", async ({
    launch,
  }) => {
    const { page } = await launch({
      args: [testdata("configuration")],
      env: { ...DEV_MODE, CLOUDSDK_ACTIVE_CONFIG_NAME: "gone" },
    })
    await expectCleanRunbook(page)
    await trust(page)
    const active = blockOf(page, "active")
    const field = active.getByLabel(/^gcloud configuration/)

    await expect(field.locator("option")).toHaveText([
      "No configuration",
      "default",
      "dev",
      'production (another account: "ops@example.com")',
    ])
    await expect(field.locator("option:checked")).toHaveText("No configuration")
    // It can't be chosen again once shown, so signing in says it, as shown, not as a blank field does.
    await active.getByRole("button", { name: "Continue" }).click()
    // Without a configuration the sign-in has the application default credentials alone, which name no project.
    await expect(active.getByText(/active configuration "gone" doesn't exist/)).toBeVisible()
    await active.getByText("Fake Development (fake-project-dev)").click()
    await expect(active.getByText("Signed in.")).toBeVisible()
  })

  test("detect: a login found in the environment waits to be confirmed, unless the block pins the project it comes with; one without a required scope is gone past; a block source is waited for", async ({
    launch,
  }) => {
    const { page } = await launch({
      args: [testdata("detect")],
      env: { ...DEV_MODE, GOOGLE_CREDENTIALS: KEY, PROD_GOOGLE_CREDENTIALS: KEY },
    })
    await expectCleanRunbook(page)
    await trust(page)
    const google = blockOf(page, "google")

    await expect(
      google.getByText("Found a login in the environment Runbooks started in. Use it?"),
    ).toBeVisible()
    await expect(cardOf(page, "google")).toContainText([
      "fake-deployer@fake-project-prod.iam.gserviceaccount.com",
    ])
    // prod pins the project the key comes with: it needs no confirmation.
    await expect(blockOf(page, "prod").getByText("Signed in.")).toBeVisible()
    // admin goes past the Application Default Credentials, which lack its scope, to gcloud's.
    await expect(blockOf(page, "admin").getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "admin")).toContainText(["fake-gcloud@example.com"])

    await google.getByRole("button", { name: "Use this login" }).click()
    await expect(google.getByText("Signed in.")).toBeVisible()

    // minted waits for mint_key, and takes the key in its outputs once it has run.
    const minted = blockOf(page, "minted")
    await expect(minted.getByText("Signed in.")).toHaveCount(0)
    await blockOf(page, "mint_key").getByRole("button", { name: "Run" }).click()
    await expect(minted.getByText("Signed in.")).toBeVisible()

    const deploy = blockOf(page, "deploy")
    await deploy.getByRole("button", { name: "Run" }).click()
    await expect(deploy).toHaveAttribute("data-status", "Done")
    await expect(deploy).toHaveAttribute("data-outcome", "success")
  })

  test("values: the form's project fills the title, the Project ID and the project it pins, each as of the form's latest Submit", async ({
    launch,
  }) => {
    const { page } = await launch({
      args: [testdata("values")],
      env: {
        ...DEV_MODE,
        GOOGLE_CREDENTIALS: KEY,
        GOOGLE_OAUTH_CLIENT_CREDENTIALS: "/home/someone/fake-client.json",
      },
    })
    await expectCleanRunbook(page)
    await trust(page)
    const google = blockOf(page, "google")
    const form = blockOf(page, "where")
    await expect(google.locator(".block-title")).toHaveText("Sign in to fake-project-prod")
    // The key in the environment comes with the form's project: no confirmation.
    await expect(google.getByText("Signed in.")).toBeVisible()

    // Typed but not submitted, the form's values are not yet the block's.
    await form.getByRole("textbox", { name: "Project" }).fill("fake-project-dev")
    await expect(google.locator(".block-title")).toHaveText("Sign in to fake-project-prod")
    await expect(google.getByText("Signed in.")).toBeVisible()
    await form.getByRole("button", { name: "Submit" }).click()
    await expect(google.locator(".block-title")).toHaveText("Sign in to fake-project-dev")

    // The key can't reach the new project, so the block starts over, signed out.
    await expect(google.getByRole("tab", { selected: true })).toHaveText("Service Account Key")
    await expect(google.getByLabel(/^Project ID/)).toHaveValue("fake-project-dev")

    // The project it pins is the form's: Google Sign-In selects it without asking.
    await google.getByRole("tab", { name: "Google Sign-In" }).click()
    await google.getByRole("button", { name: "Sign in with Google" }).click()
    await expect(google.getByText("Signed in.")).toBeVisible()
    await expect(cardOf(page, "google")).toHaveText([
      "signed in as",
      "fake-user@example.com",
      "project",
      "Fake Development (fake-project-dev)",
    ])
  })
})
