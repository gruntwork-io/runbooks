type Within = ParentNode | null | undefined

const withId = (id: string) => `[data-testid="${id}"]`

/** The first part of the window with this test id, for a part that has no role or name to find it by. */
export const partIn = (within: Within, id: string): HTMLElement | null =>
  within?.querySelector<HTMLElement>(withId(id)) ?? null

export const partsIn = (within: Within, id: string): ReadonlyArray<HTMLElement> => [
  ...(within?.querySelectorAll<HTMLElement>(withId(id)) ?? []),
]

/** What stands where the text has a character that a reader doesn't see. */
export const marksIn = (within: Within): ReadonlyArray<HTMLElement> => [
  ...(within?.querySelectorAll<HTMLElement>("mark[data-code-point]") ?? []),
]

/** The markup without the window's own class names: what is left says which icon, language or button it is, or who hears it. */
export const unstyled = (markup: string): string =>
  markup.replace(/(<[^>]*?) class="([^"]*)"/g, (tag, before: string, names: string) => {
    if (before.includes(' data-slot="button"')) return tag
    const kept = names.split(" ").filter((name) => /^(lucide|language-|sr-only$)/.test(name))
    return kept.length === 0 ? before : `${before} class="${kept.join(" ")}"`
  })

export const saysItIsCut = (within: Element | null | undefined): boolean =>
  within?.textContent?.includes("[The rest isn't drawn: ") === true

/** A browser takes the focus from a `disabled` button and jsdom doesn't, so it is a state of its own. */
export const stateOf = (button: HTMLButtonElement): "on" | "off" | "disabled" =>
  button.disabled ? "disabled" : button.getAttribute("aria-disabled") === "true" ? "off" : "on"
