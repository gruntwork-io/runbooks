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
    ["assets/a\u202eb\u{e0041}.png", `${ASSETS}/a%E2%80%AEb%F3%A0%81%81.png`],
    ["assets/.\t./runbook.mdx", undefined],
    ["assets/a.png\n", undefined],
    ["assets/a.png ", undefined],
    ["", undefined],
  ])("takes %j to %j", (url, asset) => {
    expect(assetUrl(url, SESSION)).toBe(asset)
  })

  it("writes each character a reader doesn't see in the path percent-encoded, which names the file as it was written", () => {
    const url = assetUrl("./assets/a\u200bb.html", SESSION) ?? ""
    expect(url).toBe(`${ASSETS}/a%E2%80%8Bb.html`)
    expect(decodeURIComponent(new URL(url).pathname)).toBe("/a\u200bb.html")
  })

  // A name that holds a family or England's flag is drawn as it is, so it is written as it is; two faces and a joiner
  // are no sequence, and the joiner is encoded.
  it("writes a joiner or a tag character in a recommended emoji sequence as it is, and any other encoded", () => {
    const family = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467)
    const england = String.fromCodePoint(
      0x1f3f4,
      0xe0067,
      0xe0062,
      0xe0065,
      0xe006e,
      0xe0067,
      0xe007f,
    )
    const faces = String.fromCodePoint(0x1f600, 0x200d, 0x1f600)
    expect(assetUrl(`assets/${family}.png`, SESSION)).toBe(`${ASSETS}/${family}.png`)
    expect(assetUrl(`assets/${england}.png`, SESSION)).toBe(`${ASSETS}/${england}.png`)
    expect(assetUrl(`assets/${faces}.png`, SESSION)).toBe(
      `${ASSETS}/${String.fromCodePoint(0x1f600)}%E2%80%8D${String.fromCodePoint(0x1f600)}.png`,
    )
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
