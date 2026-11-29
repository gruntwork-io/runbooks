import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { renderToStaticMarkup } from "react-dom/server"
import { assetUrl } from "@runbooks/core/document/assetUrl"
import { iframeForm, iframePage } from "./block.ts"
import { IframeView } from "./View.tsx"

// What Iframe's view draws from its props before the person loads the page.
// Loading and reloading it, which need a click, and what it says to its
// page, are e2e/iframe.spec.ts's; the rules of what it says are
// messages.test.ts's.

const decodeProps = Schema.decodeUnknownSync(iframePage.props)

/** The window's asset URLs for the session `s1` (the frame binds the core's `assetUrl`). */
const ASSET = (url: string) => assetUrl(url, "s1")

/** The view of `props`, with the asset URLs `asset` gives. */
const drawnWith = (props: unknown, asset: (url: string) => string | undefined) =>
  renderToStaticMarkup(<IframeView props={decodeProps(props)} assetUrl={asset} />)

const drawn = (props: unknown) => drawnWith(props, ASSET)

describe("Iframe's view", () => {
  it("names the page and the host it comes from, and loads nothing until asked", () => {
    const html = drawn({ src: "https://console.example.com:8443/home", title: "Console" })
    expect(html).toContain(
      '<span class="min-w-0 truncate font-medium text-foreground">Console</span>',
    )
    expect(html).toContain('title="https://console.example.com:8443/home"')
    expect(html).toContain('<bdi dir="ltr">console.example.com:8443</bdi>')
    expect(html).toContain(
      "This page runs its own scripts. Load it only if you trust this runbook.",
    )
    expect(html).toContain(">Load page</button>")
    expect(html).not.toContain("<webview")
    expect(html).not.toContain("<iframe")
    expect(html).not.toContain('aria-label="Reload"')
  })

  it("keeps a long host's end in view: its location is drawn right to left", () => {
    const location = /<span class="([^"]*)" title="[^"]*" data-testid="iframe-location">/.exec(
      drawn({ src: "https://console.aws.amazon.com.signin.evil.example/" }),
    )?.[1]
    expect(location).toContain("[direction:rtl]")
    expect(location).toContain("text-ellipsis")
  })

  it("offers a site in the browser, in a new window the app hands the OS", () => {
    expect(drawn({ src: "http://localhost:3000/" })).toMatch(
      /<a href="http:\/\/localhost:3000\/" target="_blank" rel="noopener noreferrer" class="[^"]*" aria-label="Open in browser" title="Open in browser"><svg [^>]*aria-hidden="true"/,
    )
    expect(drawn({ src: "./assets/site/index.html" })).not.toContain("Open in browser")
  })

  it("marks a site with today's globe and a page from the assets folder with its file icon", () => {
    const site = drawn({ src: "https://example.com/" })
    expect(site).toContain("lucide-globe")
    expect(site).not.toContain("lucide-file-code")
    const local = drawn({ src: "./assets/site/index.html" })
    expect(local).toContain("lucide-file-code")
    expect(local).not.toContain("lucide-globe")
  })

  it("shows a page from the assets folder by its path, at the URL the window gives it", () => {
    const html = drawn({ src: "./assets/site/index.html", title: "Local site" })
    expect(html).toContain('<bdi dir="ltr">./assets/site/index.html</bdi>')
    expect(html).toContain('title="runbook-asset://s1/site/index.html"')
    expect(html).toContain(">Load page</button>")
  })

  it("says the file isn't served, and offers no load, when the window gives a page no URL", () => {
    const html = drawnWith({ src: "./assets/site/index.html" }, () => undefined)
    expect(html).toContain(
      "Runbooks serves no file at this path in the runbook&#x27;s assets folder.",
    )
    expect(html).not.toContain("Load page")
  })

  it("draws a page that sets outputs as any local page, and nothing the page has yet to refuse", () => {
    const props = Schema.decodeUnknownSync(iframeForm.props)({
      src: "./assets/picker/index.html",
      title: "Picker",
      outputs: ["region"],
    })
    const html = renderToStaticMarkup(
      <IframeView
        props={props}
        assetUrl={ASSET}
        status={{ _tag: "NeedsInput", fields: ["region"] }}
        act={() => {}}
      />,
    )
    expect(html).toBe(drawn({ src: "./assets/picker/index.html", title: "Picker" }))
    expect(html).not.toContain('role="alert"')
  })

  it("draws no title when it has none, or an empty one", () => {
    for (const title of [undefined, ""]) {
      const html = drawn(
        title === undefined
          ? { src: "https://example.com/" }
          : { src: "https://example.com/", title },
      )
      expect(html).not.toContain("truncate font-medium")
      expect(html).toContain('<bdi dir="ltr">example.com</bdi>')
    }
  })
})
