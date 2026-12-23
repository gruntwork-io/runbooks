export const scrollPaddingTopOf = (element: Element): number =>
  Number.parseFloat(
    element.ownerDocument.defaultView?.getComputedStyle(element).scrollPaddingTop ?? "",
  ) || 0
