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
