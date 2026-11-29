import { describe, expect, it } from "bun:test"
import { assetPath, assetUrl } from "./assetUrl.ts"

const SESSION = "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed"
const ASSETS = `runbook-asset://${SESSION}`

describe("assetUrl", () => {
  it.each([
    ["./assets/a.png", `${ASSETS}/a.png`],
    ["assets/a.png", `${ASSETS}/a.png`],
    ["./assets/icons/tiny pixel.png", `${ASSETS}/icons/tiny pixel.png`],
    ["assets/my%20image.png", `${ASSETS}/my%20image.png`],
    ["./assets/clip.webm#t=2", `${ASSETS}/clip.webm#t=2`],
    ["./assets/site/index.html?tab=2", `${ASSETS}/site/index.html?tab=2`],
    ["https://example.com/assets/a.png", undefined],
    ["//example.com/assets/a.png", undefined],
    ["/assets/a.png", undefined],
    ["../assets/a.png", undefined],
    ["./a.png", undefined],
    ["data:image/png;base64,iVBORw0KGgo=", undefined],
    ["file:///work/demo/assets/a.png", undefined],
    ["runbook-asset://other/a.png", undefined],
    ["./ASSETS/a.png", undefined],
    ["assets/", undefined],
    ["assets/../runbook.mdx", undefined],
    ["assets/./a.png", undefined],
    ["assets//a.png", undefined],
    ["assets/a/", undefined],
    ["assets/%2e%2E/runbook.mdx", undefined],
    ["assets/a%2F..%2F..%2Frunbook.mdx", undefined],
    ["assets/..%5Crunbook.mdx", undefined],
    ["assets\\..\\runbook.mdx", undefined],
    ["assets/%E0%A4%A.png", undefined],
    ["assets/.\t./runbook.mdx", undefined],
    ["assets/a.png\n", undefined],
    ["assets/a.png ", undefined],
    ["", undefined],
  ])("takes %j to %j", (url, asset) => {
    expect(assetUrl(url, SESSION)).toBe(asset)
  })

  it("names the file as the session's, whatever the session", () => {
    const other = "6ec0bd7f-11c0-43da-975e-2a8ad9ebae0b"
    expect(assetUrl("./assets/a.png", other)).toBe(`runbook-asset://${other}/a.png`)
  })
})

describe("assetPath", () => {
  it("gives the path below assets/ as written, for any session's URL", () => {
    expect(assetPath("./assets/site/index.html#top")).toBe("site/index.html#top")
    expect(assetPath("assets/my%20image.png")).toBe("my%20image.png")
    expect(assetPath("assets/../runbook.mdx")).toBeUndefined()
  })
})
