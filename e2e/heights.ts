import type { Locator, Page } from "@playwright/test"

export const paneOf = (page: Page) => page.locator(".app-main")

export const nextFrame = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((done) => {
        requestAnimationFrame(() => requestAnimationFrame(() => done()))
      }),
  )

export async function heightOf(page: Page, target: Locator, edge: "top" | "bottom" = "top") {
  const [box, pane] = await Promise.all([target.boundingBox(), paneOf(page).boundingBox()])
  if (box === null || pane === null) throw new Error("the element has no box")
  return box.y + (edge === "bottom" ? box.height : 0) - pane.y
}

export async function putAt(page: Page, target: Locator, height: number) {
  const by = (await heightOf(page, target)) - height
  await paneOf(page).evaluate((pane, delta) => {
    pane.scrollTop += delta
  }, by)
  await nextFrame(page)
}
