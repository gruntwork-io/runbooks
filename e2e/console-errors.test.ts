import { describe, expect, it } from "bun:test"
import { type LoggedError, verdictOf } from "./console-errors.ts"

const refused: LoggedError = {
  kind: "console",
  text: "Refused to execute inline script because it violates the following Content Security Policy directive",
  url: "runbooks-app://window/index.html",
  page: "runbooks-app://window/index.html",
}
const thrown: LoggedError = {
  kind: "uncaught",
  text: "TypeError: Cannot read properties of undefined (reading 'session')",
  url: "runbooks-app://window/assets/index.js",
  page: "runbooks-app://window/index.html",
}
/** What a `<webview>` guest's page, a site's, logged. */
const guests: LoggedError = {
  kind: "console",
  text: "Failed to load resource: the server responded with a status of 404 ()",
  url: "https://runbooks.gruntwork.io/favicon.ico",
  page: "https://runbooks.gruntwork.io/authoring/blocks/command/",
}

describe("verdictOf", () => {
  it("passes a window that logged nothing, when nothing is expected", () => {
    expect(verdictOf([], [])).toEqual({ unexpected: [], unmatched: [] })
  })

  it("names each error no pattern matches, the console's and an uncaught one's alike", () => {
    expect(verdictOf([refused, thrown], [])).toEqual({
      unexpected: [refused, thrown],
      unmatched: [],
    })
    expect(verdictOf([refused, thrown], [/^Refused/])).toEqual({
      unexpected: [thrown],
      unmatched: [],
    })
  })

  it("names each expected pattern no error matched", () => {
    const missing = /Failed to load resource/
    expect(verdictOf([refused], [/^Refused/, missing])).toEqual({
      unexpected: [],
      unmatched: [missing],
    })
  })

  it("takes one pattern as matching every error it matches", () => {
    const again = { ...refused, url: "runbooks-app://window/assets/index.js" }
    expect(verdictOf([refused, again], [/Content Security Policy/])).toEqual({
      unexpected: [],
      unmatched: [],
    })
  })

  it("matches with a /g pattern every time, not from where its last match left off", () => {
    expect(verdictOf([refused, refused, thrown], [/inline script/g, /TypeError/g])).toEqual({
      unexpected: [],
      unmatched: [],
    })
  })

  it("tries a pattern on the error's text, not on where it came from", () => {
    expect(verdictOf([thrown], [/index\.js/])).toEqual({
      unexpected: [thrown],
      unmatched: [/index\.js/],
    })
  })

  it("counts only what the app's own page logged: a guest's error is neither unexpected nor a match", () => {
    expect(verdictOf([guests, refused], [])).toEqual({ unexpected: [refused], unmatched: [] })
    expect(verdictOf([guests], [/Failed to load resource/])).toEqual({
      unexpected: [],
      unmatched: [/Failed to load resource/],
    })
    expect(verdictOf([{ ...refused, page: "" }], [])).toEqual({ unexpected: [], unmatched: [] })
  })
})
