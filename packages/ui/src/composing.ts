/** An Escape while an input method composes drops the candidate, and nothing else. */
export const unlessComposing =
  (onEscapeKeyDown?: (event: KeyboardEvent) => void) =>
  (event: KeyboardEvent): void => {
    if (event.isComposing) event.preventDefault()
    else onEscapeKeyDown?.(event)
  }
