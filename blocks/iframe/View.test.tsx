import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { renderToStaticMarkup } from "react-dom/server"
import { assetUrl } from "@runbooks/core/document/assetUrl"
import { PAGE_MESSAGE_CHANNEL } from "@runbooks/core/document/embedMessages"
import { installDom } from "@runbooks/ui/test-dom"
import { iframeForm, iframePage } from "./block.ts"
import { IframeView } from "./View.tsx"

const uninstall = installDom()
afterAll(uninstall)
const { cleanup, fireEvent, render, screen } = await import("@testing-library/react")
afterEach(cleanup)

const decodeProps = Schema.decodeUnknownSync(iframePage.props)

const ASSET = (url: string) => assetUrl(url, "s1")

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

  it("draws the loaded page's webview with its page, title and size and no security attribute: main locks each guest down", () => {
    const { container } = render(
      <IframeView
        props={decodeProps({ src: "https://example.com/", height: 300 })}
        assetUrl={ASSET}
      />,
    )
    fireEvent.click(screen.getByText("Load page"))
    const webview = container.querySelector("webview")
    expect(webview?.getAttributeNames().sort()).toEqual(["class", "src", "style", "title"])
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

  it("marks a site with a globe and a page from the assets folder with its file icon", () => {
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

  const given = (inputs: Readonly<Record<string, string>>) =>
    ({ _tag: "Read", data: { ...inputs } }) as const
  type Given = Parameters<typeof IframeView>[0]["viewData"]

  const PAGE = decodeProps({ src: "./assets/site/index.html" })
  const frameWith = (viewData: Given) => (
    <IframeView props={PAGE} assetUrl={ASSET} {...(viewData === undefined ? {} : { viewData })} />
  )

  const loadedPage = (container: HTMLElement) => {
    fireEvent.click(screen.getByText("Load page"))
    const webview = container.querySelector("webview")
    if (webview === null) throw new Error("no webview")
    const sent: unknown[] = []
    Object.assign(webview, {
      getURL: () => ASSET("./assets/site/index.html"),
      send: (_channel: string, message: { readonly inputs: unknown }) => {
        sent.push(message.inputs)
        return Promise.resolve()
      },
    })
    const ready = () => {
      fireEvent(webview, new Event("dom-ready"))
    }
    const asks = () => {
      const args = [{ type: "runbooks:get-inputs" }]
      const event = new Event("ipc-message")
      fireEvent(webview, Object.assign(event, { channel: PAGE_MESSAGE_CHANNEL, args }))
    }
    return { sent, ready, asks }
  }

  it("draws the page in another webview on Reload, and drops what the page was refused for", () => {
    const { container } = render(frameWith(undefined))
    loadedPage(container)
    const first = container.querySelector("webview")
    const args = [{ type: "runbooks:set-outputs", outputs: { region: "eu" } }]
    const event = new Event("ipc-message")
    fireEvent(first!, Object.assign(event, { channel: PAGE_MESSAGE_CHANNEL, args }))
    expect(screen.getByRole("alert").textContent).toContain("outputs prop lists none")
    fireEvent.click(screen.getByRole("button", { name: "Reload" }))
    expect(container.querySelector("webview")).not.toBe(first)
    expect(container.querySelector("webview")).not.toBeNull()
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("sends a page loaded before its values came the values once, again when they change, and not when the same come anew", () => {
    const { container, rerender } = render(frameWith(undefined))
    const page = loadedPage(container)
    page.ready()
    expect(page.sent).toEqual([])
    rerender(frameWith(given({ env: "staging" })))
    expect(page.sent).toEqual([{ env: "staging" }])
    rerender(frameWith(given({ env: "staging" })))
    expect(page.sent).toEqual([{ env: "staging" }])
    rerender(frameWith(given({ env: "production" })))
    expect(page.sent).toEqual([{ env: "staging" }, { env: "production" }])
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("answers a page that asks for the values while it has them, and not before they come or once they are taken back", () => {
    const { container, rerender } = render(frameWith(undefined))
    const page = loadedPage(container)
    page.asks()
    expect(page.sent).toEqual([])
    rerender(frameWith(given({ env: "staging" })))
    page.asks()
    expect(page.sent).toEqual([{ env: "staging" }, { env: "staging" }])
    rerender(frameWith(undefined))
    page.asks()
    page.ready()
    expect(page.sent).toHaveLength(2)
  })

  it("says under a local page why it gets no values, and nothing of a site's", () => {
    const reasons = [
      [
        { _tag: "TooLarge" },
        "The page doesn't get the form's values: they take over 1,048,576 characters as JSON.",
      ],
      [
        { _tag: "SessionFull" },
        "The page doesn't get the form's values: the runbook's other blocks hold all the data Runbooks keeps for them, 8,388,608 characters.",
      ],
      [
        { _tag: "Unencodable" },
        "The page doesn't get the form's values: they could not be encoded.",
      ],
    ] as const
    const { rerender } = render(frameWith(undefined))
    for (const [viewData, text] of reasons) {
      rerender(frameWith(viewData))
      expect(screen.getByRole("alert").textContent).toBe(text)
    }
    rerender(
      <IframeView
        props={decodeProps({ src: "https://example.com/" })}
        assetUrl={ASSET}
        viewData={{ _tag: "TooLarge" }}
      />,
    )
    expect(screen.queryByRole("alert")).toBeNull()
  })
})
