import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { renderToStaticMarkup } from "react-dom/server"
import { iframe } from "./block.ts"
import { IframeView } from "./View.tsx"

// What Iframe's view draws from its props before the person loads the page.
// Loading and reloading it, which need a click, are e2e/iframe.spec.ts's.

const decodeProps = Schema.decodeUnknownSync(iframe.props)

/** The window's asset URL for the session `s1`, as `assetUrl` makes it. */
const ASSET = (url: string) => `runbook-asset://s1/${url.slice("./assets/".length)}`

/** The view of `props`, with the asset URLs `asset` gives, or none. */
const drawnWith = (props: unknown, asset: ((url: string) => string | undefined) | undefined) =>
  renderToStaticMarkup(
    asset === undefined ? (
      <IframeView props={decodeProps(props)} />
    ) : (
      <IframeView props={decodeProps(props)} assetUrl={asset} />
    ),
  )

const drawn = (props: unknown) => drawnWith(props, ASSET)

describe("Iframe's view", () => {
  it("names the page and the host it comes from, and loads nothing until asked", () => {
    const html = drawn({ src: "https://console.example.com:8443/home", title: "Console" })
    expect(html).toContain(
      '<span class="min-w-0 truncate font-medium text-zinc-900">Console</span>',
    )
    expect(html).toContain('title="https://console.example.com:8443/home"')
    expect(html).toContain('<bdi dir="ltr">console.example.com:8443</bdi>')
    expect(html).toContain(
      "This page runs its own scripts. Load it only if you trust this runbook.",
    )
    expect(html).toContain(">Load page</button>")
    expect(html).not.toContain("<webview")
    expect(html).not.toContain("<iframe")
    expect(html).not.toContain(">Reload<")
  })

  it("keeps a long host's end in view: its location is drawn right to left", () => {
    const location = /<span class="([^"]*)" title="[^"]*" data-testid="iframe-location">/.exec(
      drawn({ src: "https://console.aws.amazon.com.signin.evil.example/" }),
    )?.[1]
    expect(location).toContain("[direction:rtl]")
    expect(location).toContain("text-ellipsis")
  })

  it("offers a site in the browser, in a new window the app hands the OS", () => {
    expect(drawn({ src: "http://localhost:3000/" })).toContain(
      '<a href="http://localhost:3000/" target="_blank" rel="noopener noreferrer" class="shrink-0 hover:text-zinc-900">Open in browser</a>',
    )
    expect(drawn({ src: "./assets/site/index.html" })).not.toContain("Open in browser")
  })

  it("shows a page from the assets folder by its path, at the URL the window gives it", () => {
    const html = drawn({ src: "./assets/site/index.html", title: "Local site" })
    expect(html).toContain('<bdi dir="ltr">./assets/site/index.html</bdi>')
    expect(html).toContain('title="runbook-asset://s1/site/index.html"')
    expect(html).toContain(">Load page</button>")
  })

  it("says a page from the assets folder can't be shown when the window gives it no URL", () => {
    for (const asset of [undefined, () => undefined]) {
      const html = drawnWith({ src: "./assets/site/index.html" }, asset)
      expect(html).toContain(
        "This version of Runbooks can&#x27;t show a page from the runbook&#x27;s assets folder.",
      )
      expect(html).not.toContain("Load page")
    }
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
