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

function shrinkSoThatMaximizeIsReportedAndSavingResumes(
  appWindow: BrowserWindow,
  height: number,
): void {
  const bounds = appWindow.getBounds()
  appWindow.setBounds({ ...bounds, height })
  appWindow.once("show", () => {
    if (!appWindow.isMaximized()) appWindow.setBounds(bounds)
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
  } else if (appWindow.isMaximized()) {
    shrinkSoThatMaximizeIsReportedAndSavingResumes(appWindow, height)
  }
}
