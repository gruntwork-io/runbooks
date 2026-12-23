import type { BrowserWindow, Rectangle, Screen, Size } from "electron"

export function withinArea(bounds: Rectangle, area: Rectangle, minimum: Size): Rectangle {
  const width = Math.max(minimum.width, Math.min(bounds.width, area.width))
  const height = Math.max(minimum.height, Math.min(bounds.height, area.height))
  return {
    x: Math.max(area.x, Math.min(bounds.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - height)),
    width,
    height,
  }
}

const same = (a: Rectangle, b: Rectangle): boolean =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height

// macOS reads a window within 10 px of the screen's height as maximized.
const NOT_MAXIMIZED_BY = 20

function keepSavedPlaceUntilShown(appWindow: BrowserWindow): void {
  // A save before show() would lose the saved "maximized", and Electron saves no window without a size.
  const saveNothing = (): void => {
    appWindow.setMinimumSize(0, 0)
    appWindow.setSize(0, 0)
  }
  appWindow.on("close", saveNothing)
  // Runs before the listener that calls show().
  appWindow.once("ready-to-show", () => {
    const bounds = appWindow.getBounds()
    const filled = appWindow.isMaximized()
    // Else show() doesn't maximize it and no later size is saved; shrunk earlier, a delayed save can keep this height.
    if (filled) appWindow.setBounds({ ...bounds, height: bounds.height - NOT_MAXIMIZED_BY })
    // After show(): macOS emits "show" only once the window is uncovered.
    setImmediate(() => {
      if (appWindow.isDestroyed()) return
      appWindow.off("close", saveNothing)
      if (filled && !appWindow.isMaximized()) appWindow.setBounds(bounds)
    })
  })
}

export function placeBeforeShow(
  appWindow: BrowserWindow,
  platform: NodeJS.Platform,
  screen: Screen,
): void {
  const bounds = appWindow.getBounds()
  const [width = 0, height = 0] = appWindow.getMinimumSize()
  if (platform !== "darwin") {
    const area = screen.getDisplayMatching(bounds).workArea
    const fit = withinArea(bounds, area, { width, height })
    if (!same(fit, bounds)) appWindow.setBounds(fit)
  } else {
    keepSavedPlaceUntilShown(appWindow)
  }
}
