/**
 * Iframe in the window, end to end: each of Iframe's test runbooks
 * (blocks/iframe/testdata) opened in place, as a person reads it. A frame
 * has no block frame around it: its own title bar names the page and where
 * it comes from, and its Load gate holds the page back until a click. A
 * site's Open in browser goes to the OS, through main. A loaded page is a
 * guest in the web partition, which main vets and hardens: e2e/embeds.spec.ts
 * checks those guests. A page from the assets folder loads at the URL
 * the frame makes for the runbook's session, in the local partition.
 *
 * The old app's checks, from electron/e2e/iframe.spec.ts: the gate before
 * the page loads, the location in the title bar with a long host's end in
 * view, Reload once loaded, and Open in browser. Its checks of a loaded page (focus, new windows,
 * dialogs, navigation) are embeds.spec.ts's. Those of
 * electron/e2e/iframe-messaging.spec.ts are the picker's: the page gets
 * the Inputs values, and again once they change; what it sets becomes the
 * block's outputs; and a frame inside it sets none. With this version's
 * changes: a sensitive value reaches the page `<redacted>`, the outputs
 * come once the page set every one, and Reload withdraws them.
 *
 * Runs against the build in app-out/: `just app-test-e2e` builds it first.
 */
import fs from "node:fs"
import path from "node:path"
import type { ElectronApplication, Locator, Page } from "@playwright/test"
import { readFromMain, runInMain } from "../electron/e2e/main-process.ts"
import { inGuest } from "../electron/e2e/webview-guests.ts"
import { expect, expectCleanRunbook, test, trust } from "./fixtures.ts"

const testdata = (name: string) =>
  fs.realpathSync(path.join(import.meta.dirname, "..", "blocks", "iframe", "testdata", name))

/** The block with id `id`. */
const blockOf = (page: Page, id: string) => page.locator(`#runbook-block-${id}`)

/**
 * A frame's height as the page lays it out. Its CSS height reads the same
 * when it is laid out inline, where the height doesn't apply.
 */
const laidOutHeight = async (frame: Locator) => (await frame.boundingBox())?.height

/** Has the app record each URL it would open in the browser, and returns a reader of that list. */
async function recordBrowserOpens(app: ElectronApplication): Promise<() => Promise<unknown>> {
  await runInMain(
    app,
    ({ shell }) => {
      const opened: string[] = []
      Object.assign(globalThis, { opened })
      shell.openExternal = async (url) => void opened.push(url)
    },
    undefined,
  )
  return () => readFromMain(app, () => Reflect.get(globalThis, "opened"), undefined)
}

const GATE = "This page runs its own scripts. Load it only if you trust this runbook."

/** A site whose host starts like AWS's and ends with the site it really is, too long for a title bar. */
const SPOOF = `https://console.aws.amazon.com.signin-verify-session-${"0".repeat(40)}.evil.example/`

test.describe("Iframe in the window", () => {
  test("pages: each frame names its page and where it comes from, with no frame around it, and loads nothing until asked", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("pages")] })
    await expectCleanRunbook(page)

    const docs = blockOf(page, "docs")
    await expect(docs.getByText("Command block docs", { exact: true })).toBeVisible()
    await expect(docs.getByTestId("iframe-location")).toHaveText("runbooks.gruntwork.io")
    await expect(docs.getByTestId("iframe-location")).toHaveAttribute(
      "title",
      "https://runbooks.gruntwork.io/authoring/blocks/command/",
    )
    await expect(docs.getByText(GATE)).toBeVisible()
    await expect(docs.getByRole("link", { name: "Open in browser" })).toBeVisible()
    await expect(docs.getByRole("button", { name: "Reload" })).toHaveCount(0)
    // A display block: no header, status or tag of the frame's.
    await expect(docs.locator(".block-header")).toHaveCount(0)
    await expect(docs.locator(".block-tag")).toHaveCount(0)

    await expect(blockOf(page, "half").getByTestId("iframe-location")).toHaveText(
      "runbooks.gruntwork.io",
    )
    await expect(blockOf(page, "dev_server").getByTestId("iframe-location")).toHaveText(
      "localhost:5173",
    )
    await expect(blockOf(page, "dashboard").getByText("Dashboard for staging")).toBeVisible()

    // No frame loads anything, and none is a guest, until a click.
    await expect(page.locator("webview, iframe")).toHaveCount(0)
  })

  test("pages: a page from the assets folder shows its path, and Load page draws it from the runbook's session in the local partition", async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [testdata("pages")] })
    const local = blockOf(page, "local")
    await expect(local.getByText("Local site", { exact: true })).toBeVisible()
    await expect(local.getByTestId("iframe-location")).toHaveText("./assets/site/index.html")
    await expect(local.getByRole("link", { name: "Open in browser" })).toHaveCount(0)
    await local.getByRole("button", { name: "Load page" }).click()

    // Its host is the session's id, whose runbook main serves the page from.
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
    // The other frames are still held back.
    await expect(blockOf(page, "half").getByText(GATE)).toBeVisible()

    // Reload mounts a new frame for the same page.
    await frame.evaluate((element) => element.setAttribute("data-first-load", ""))
    await docs.getByRole("button", { name: "Reload" }).click()
    await expect(frame).toHaveAttribute(
      "src",
      "https://runbooks.gruntwork.io/authoring/blocks/command/",
    )
    await expect(frame).not.toHaveAttribute("data-first-load", "")

    // A frame with no title is named by its host; 50vh is half the window's height.
    const half = blockOf(page, "half")
    await half.getByRole("button", { name: "Load page" }).click()
    await expect(half.locator("webview")).toHaveAttribute("title", "runbooks.gruntwork.io")
    const viewport = await page.evaluate(() => window.innerHeight)
    await expect(half.locator("webview")).toHaveCSS("height", `${viewport / 2}px`)
    await expect.poll(() => laidOutHeight(half.locator("webview"))).toBe(viewport / 2)

    // Each loaded frame is one guest in the web partition: the one Reload
    // replaced is gone. Whether the site answers doesn't matter here.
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
    // Whether the host's first and last characters are inside the location's box.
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
    // Cut from the start: …signin-verify-session-000….evil.example
    expect(inView).toEqual({ first: false, last: true })
  })

  test("picker: the page gets the values, a secret redacted, and sets the outputs, which come once it set each; a frame inside it sets none, and Reload withdraws them", async ({
    launch,
  }) => {
    const { app, page } = await launch({ args: [testdata("picker")] })
    await expectCleanRunbook(page)
    await trust(page)
    const picker = blockOf(page, "region_picker")
    const status = picker.locator(".block-status")
    const field = (label: string) => picker.getByRole("textbox", { name: new RegExp(`^${label}`) })
    const inPicker = <T>(code: string) =>
      inGuest<T>(app, /^runbook-asset:\/\/[^/]+\/picker\/index\.html$/, code)
    const sent = () => inPicker<string>('document.getElementById("inputs").textContent')
    const pick = (selector: string) => inPicker(`document.querySelector('${selector}').click()`)

    // A form step whose fields only the page sets.
    await expect(status).toHaveText("Needs input: Region, Zone")
    await expect(picker.getByText("(set above)")).toHaveCount(2)
    await picker.getByRole("button", { name: "Load page" }).click()
    await expect.poll(sent).toBe('{"environment":"staging","token":"<redacted>"}')

    // The nested frame posts first, so had it got through, its zone would be there first.
    await expect.poll(() => inPicker("window.nestedPosted === true")).toBe(true)
    await pick('[data-region="eu-west-1"]')
    await expect(field("Region")).toHaveValue("eu-west-1")
    await expect(field("Zone")).toHaveValue("")
    await expect(status).toHaveText("Needs input: Zone")

    // The last output the page sets submits the form, with no click on Submit.
    await pick('[data-zone="b"]')
    await expect(status).toHaveText("Done")
    await expect(field("Zone")).toHaveValue("b")
    const show = blockOf(page, "show_region")
    await show.getByRole("button", { name: "Run" }).click()
    await expect(show).toHaveAttribute("data-status", "Done")
    await expect(show).toHaveAttribute("data-outcome", "success")
    await expect(show).toContainText("Deploying to eu-west-1, zone b")

    // The page gets the values again once they change.
    const config = blockOf(page, "deploy_config")
    await config.getByRole("textbox", { name: /^Environment/ }).fill("production")
    await config.getByRole("button", { name: "Submit" }).click()
    await expect
      .poll(sent, { message: "the values again, once they change" })
      .toBe('{"environment":"production","token":"<redacted>"}')
    // And when it asks.
    await inPicker(
      'document.getElementById("inputs").textContent = "asked"; parent.postMessage({ type: "runbooks:get-inputs" }, "*")',
    )
    await expect.poll(sent).toBe('{"environment":"production","token":"<redacted>"}')

    // A message the view can't take is refused whole, and why shows under the page.
    await inPicker(
      'parent.postMessage({ type: "runbooks:set-outputs", outputs: { region: "us-east-1", zone: 7 } }, "*")',
    )
    await expect(picker.getByRole("alert")).toHaveText(
      'The page set output "zone" to a number. Outputs must be strings.',
    )
    await expect(field("Region")).toHaveValue("eu-west-1")

    // Reload withdraws the outputs, keeps the values, and the new page sets them again.
    await picker.getByRole("button", { name: "Reload" }).click()
    await expect(status).toHaveText("Ready")
    await expect(picker.getByRole("alert")).toHaveCount(0)
    await expect.poll(sent).toBe('{"environment":"production","token":"<redacted>"}')
    await pick('[data-region="us-east-1"]')
    await expect(field("Region")).toHaveValue("us-east-1")
    await expect(status).toHaveText("Ready")
    await pick('[data-zone="a"]')
    await expect(status).toHaveText("Done")
    await expect(field("Zone")).toHaveValue("a")
  })

  test("misconfigured: each error in the frame's place, and the runbook's other blocks", async ({
    launch,
  }) => {
    const { page } = await launch({ args: [testdata("misconfigured")] })
    const errorsOf = (id: string) => blockOf(page, id).getByLabel("Configuration errors")

    await expect(blockOf(page, "no_src").locator(".block-header")).toContainText("<Iframe>")
    await expect(errorsOf("no_src")).toHaveText("Line 7: <Iframe> needs the `src` prop.")
    await expect(errorsOf("plain_http")).toContainText(
      "the `src` prop of <Iframe>: use an https:// URL, an http:// URL on localhost or 127.0.0.1",
    )
    await expect(errorsOf("outside_assets")).toContainText(
      "the `src` prop of <Iframe>: a path in assets/ names a file below it as written",
    )
    await expect(errorsOf("templated")).toContainText(
      "it is a URL or a path as written, and can't read a value",
    )
    await expect(errorsOf("bad_height")).toContainText("the `height` prop of <Iframe>")
    await expect(errorsOf("site_outputs")).toContainText(
      "the `src` prop of <Iframe>: a page that sets outputs is one in the runbook's assets folder",
    )
    await expect(errorsOf("twice")).toContainText("each output named once")
    await expect(errorsOf("not_a_list")).toContainText(
      "a list of the names of the outputs the page sets",
    )
    // Nothing of a misconfigured frame is drawn: no gate, no link.
    await expect(blockOf(page, "plain_http").getByText(GATE)).toHaveCount(0)

    const fine = blockOf(page, "fine")
    await expect(
      fine.getByText("The runbook's other blocks still work", { exact: true }),
    ).toBeVisible()
    await expect(fine.getByRole("button", { name: "Load page" })).toBeVisible()
  })
})
