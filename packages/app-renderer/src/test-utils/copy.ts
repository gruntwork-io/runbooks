/**
 * What a page puts on the clipboard when a copy is fired at an element, for
 * the window's tests: `fire` is Testing Library's `fireEvent.copy` on that
 * element, given the clipboard data the page writes to. `text` is what the
 * page wrote, none when it wrote nothing, and `leftToBrowser` whether the
 * page left the copy to the browser.
 */
export function copyFired(
  fire: (init: {
    readonly clipboardData: {
      readonly setData: (type: string, data: string) => void
      readonly getData: (type: string) => string
    }
  }) => boolean,
): { readonly text: string | undefined; readonly leftToBrowser: boolean } {
  const held = new Map<string, string>()
  const leftToBrowser = fire({
    clipboardData: {
      setData: (type, data) => void held.set(type, data),
      getData: (type) => held.get(type) ?? "",
    },
  })
  return { text: held.get("text/plain"), leftToBrowser }
}
