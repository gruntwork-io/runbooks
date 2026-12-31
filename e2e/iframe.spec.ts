import fs from "node:fs"
import path from "node:path"
import type { Locator, Page } from "@playwright/test"
import { readFromMain } from "./main-process.ts"
import { inGuest } from "./webview-guests.ts"
import { expect, expectCleanRunbook, recordBrowserOpens, test, trust } from "./fixtures.ts"
import { seenAs } from "./seenAs.ts"

const testdata = (name: string) =>
  fs.realpathSync(path.join(import.meta.dirname, "..", "blocks", "iframe", "testdata", name))

const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

/** A frame's CSS height reads the same when it is laid out inline, where the height doesn't apply. */
const laidOutHeight = async (frame: Locator) => (await frame.boundingBox())?.height

const GATE = "This page runs its own scripts. Load it only if you trust this runbook."

const SPOOF = `https://console.aws.amazon.com.signin-verify-session-${"0".repeat(40)}.evil.example/`

test.describe("Iframe in the window", () => {
  test("pages: a page from the assets folder shows its path, and Load page draws it from the runbook's session in the local partition", async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [testdata("pages")] })
    const local = blockOf(page, "local")
    await expect(local.getByText("Local site", { exact: true })).toBeVisible()
    await expect(local.getByTestId("iframe-location")).toHaveText("./assets/site/index.html")
    await expect(local.getByRole("link", { name: "Open in browser" })).toHaveCount(0)
    await local.getByRole("button", { name: "Load page" }).click()

    const frame = local.locator("webview")
    await expect(frame).toHaveAttribute(
      "src",
      /^runbook-asset:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/site\/index\.html$/,
    )
    await expect(frame).toHaveAttribute("title", "Local site")
    // Electron's own style, by its hash in the window's policy: laid out inline, it ignores its height.
    await expect(frame).toHaveCSS("display", "flex")
    await expect(frame).toHaveCSS("height", "260px")
    await expect.poll(() => laidOutHeight(frame)).toBe(260)
    const src = (await frame.getAttribute("src")) ?? ""
    await expect
      .poll(() =>
        readFromMain(
          app,
          async ({ session, webContents }, shown) => {
            const guest = webContents
              .getAllWebContents()
              .find((contents) => contents.getType() === "webview")
            if (guest === undefined || guest.getURL() !== shown) return "no guest yet"
            const status = (await guest.executeJavaScript(
              'document.getElementById("status")?.textContent',
            )) as string
            const partition = guest.session === session.fromPartition("persist:embed-local")
            return `${status} ${partition ? "local" : "not local"}`
          },
          src,
        ),
      )
      .toBe("The script ran. local")
  })

  test("pages: Load page draws the page in a guest at its height, and Reload draws it in a new one", async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [testdata("pages")] })
    const docs = blockOf(page, "docs")
    await docs.getByRole("button", { name: "Load page" }).click()

    const frame = docs.locator("webview")
    await expect(frame).toHaveAttribute(
      "src",
      "https://runbooks.gruntwork.io/authoring/blocks/command/",
    )
    await expect(frame).toHaveAttribute("title", "Command block docs")
    await expect(frame).toHaveCSS("height", "600px")
    await expect.poll(() => laidOutHeight(frame)).toBe(600)
    await expect(docs.getByText(GATE)).toHaveCount(0)
    await expect(blockOf(page, "half").getByText(GATE)).toBeVisible()

    await frame.evaluate((element) => element.setAttribute("data-first-load", ""))
    await docs.getByRole("button", { name: "Reload" }).click()
    await expect(frame).toHaveAttribute(
      "src",
      "https://runbooks.gruntwork.io/authoring/blocks/command/",
    )
    await expect(frame).not.toHaveAttribute("data-first-load", "")

    const half = blockOf(page, "half")
    await half.getByRole("button", { name: "Load page" }).click()
    await expect(half.locator("webview")).toHaveAttribute("title", "runbooks.gruntwork.io")
    const viewport = await page.evaluate(() => window.innerHeight)
    await expect(half.locator("webview")).toHaveCSS("height", `${viewport / 2}px`)
    await expect.poll(() => laidOutHeight(half.locator("webview"))).toBe(viewport / 2)

    await expect
      .poll(() =>
        readFromMain(
          app,
          ({ session, webContents }) =>
            webContents
              .getAllWebContents()
              .filter((contents) => contents.getType() === "webview")
              .map((contents) => contents.session === session.fromPartition("persist:embed-web")),
          undefined,
        ),
      )
      .toEqual([true, true])
  })

  test("pages: Open in browser hands the site to the OS, and the window stays on its page", async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [testdata("pages")] })
    const opened = await recordBrowserOpens(app)
    const before = page.url()
    await blockOf(page, "docs").getByRole("link", { name: "Open in browser" }).click()
    await expect.poll(opened).toEqual(["https://runbooks.gruntwork.io/authoring/blocks/command/"])
    expect(page.url()).toBe(before)
    expect(app.windows()).toHaveLength(1)
  })

  test("a long host loses its start in the title bar, so its end, which names the site, stays in view", async ({
    launch,
  }, testInfo) => {
    const runbook = testInfo.outputPath("long-host")
    fs.mkdirSync(runbook, { recursive: true })
    fs.writeFileSync(
      path.join(runbook, "runbook.mdx"),
      `# A long host\n\n<Iframe id="spoof" src="${SPOOF}" title="AWS sign-in" />\n`,
    )
    const { page } = await launch({ args: [runbook] })
    await expectCleanRunbook(page)
    const location = blockOf(page, "spoof").getByTestId("iframe-location")
    await expect(location).toHaveText(new URL(SPOOF).host)
    const inView = await location.evaluate((element) => {
      const text = element.querySelector("bdi")?.firstChild
      if (!(text instanceof Text)) throw new Error("the location shows no text")
      const box = element.getBoundingClientRect()
      const charBox = (at: number) => {
        const range = document.createRange()
        range.setStart(text, at)
        range.setEnd(text, at + 1)
        return range.getBoundingClientRect()
      }
      return {
        first: charBox(0).left >= box.left,
        last: charBox(text.length - 1).right <= box.right + 0.5,
      }
    })
    expect(inView).toEqual({ first: false, last: true })
  })

  test("picker: the page gets the values, a secret redacted, and sets the outputs, which come once it set each; a frame inside it sets none, and Reload withdraws them", async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [testdata("picker")] })
    await expectCleanRunbook(page)
    const picker = blockOf(page, "region_picker")
    const status = picker.locator(".block-status")
    const outputs = picker.locator("dl.block-outputs")
    const listed = picker.getByRole("button", { name: /^View Outputs/ })
    const inPicker = <T>(code: string) =>
      inGuest<T>(app, /^runbook-asset:\/\/[^/]+\/picker\/index\.html$/, code)
    const sent = () => inPicker<string>('document.getElementById("inputs").textContent')
    const pick = (selector: string) => inPicker(`document.querySelector('${selector}').click()`)

    await picker.getByRole("button", { name: "Load page" }).click()
    // The nested frame posts first, so had it got through, its zone would be there first.
    await expect.poll(() => inPicker("window.nestedPosted === true")).toBe(true)
    expect(await sent()).toBe("nothing yet")

    await trust(page)
    await expect(picker).toHaveAttribute("data-status", "NeedsInput")
    await expect(listed).toHaveCount(0)
    await expect(picker.getByRole("textbox")).toHaveCount(0)
    await expect.poll(sent).toBe('{"environment":"staging","token":"<redacted>"}')

    await pick('[data-region="eu-west-1"]')
    await expect(outputs).toContainText("eu-west-1")
    await expect(outputs).not.toContainText("zone")
    await expect(picker).toHaveAttribute("data-status", "NeedsInput")

    await pick('[data-zone="b"]')
    await expect(status).toHaveText("Done")
    await expect(outputs).toContainText("zone")
    const show = blockOf(page, "show_region")
    await show.getByRole("button", seenAs("Run")).click()
    await expect(show).toHaveAttribute("data-status", "Done")
    await expect(show).toHaveAttribute("data-outcome", "success")
    await expect(show).toContainText("Deploying to eu-west-1, zone b")

    const config = blockOf(page, "deploy_config")
    await config.getByRole("textbox", { name: /^Environment/ }).fill("production")
    await config.getByRole("button", seenAs("Submit")).click()
    await expect
      .poll(sent, { message: "the values again, once they change" })
      .toBe('{"environment":"production","token":"<redacted>"}')
    await inPicker(
      'document.getElementById("inputs").textContent = "asked"; parent.postMessage({ type: "runbooks:get-inputs" }, "*")',
    )
    await expect.poll(sent).toBe('{"environment":"production","token":"<redacted>"}')

    await inPicker(
      'parent.postMessage({ type: "runbooks:set-outputs", outputs: { region: "us-east-1", zone: 7 } }, "*")',
    )
    await expect(picker.getByRole("alert")).toHaveText(
      'The page set output "zone" to a number. Outputs must be strings.',
    )
    await expect(outputs).toContainText("eu-west-1")

    await picker.getByRole("button", { name: "Reload" }).click()
    await expect(picker).toHaveAttribute("data-status", "Idle")
    await expect(picker.getByRole("alert")).toHaveCount(0)
    await expect.poll(sent).toBe('{"environment":"production","token":"<redacted>"}')
    await expect(listed).toHaveCount(0)
    await pick('[data-region="us-east-1"]')
    await expect(picker).toHaveAttribute("data-status", "Idle")
    await pick('[data-zone="a"]')
    await expect(status).toHaveText("Done")
    await expect(outputs).toContainText("us-east-1")
    await expect(outputs).toContainText("a")
  })
})
