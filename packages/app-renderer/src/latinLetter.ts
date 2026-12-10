/**
 * The letter a key press types, lower case: its `key` when that is a Latin
 * letter, else the letter of the key's place (`code`, KeyF for F), so the
 * shortcuts work on a layout such as Cyrillic, whose F key types "а". A
 * Latin letter wins: on Dvorak, Ctrl+F is the key that types "f", not the
 * one in QWERTY's F place.
 */
export function latinLetter(event: KeyboardEvent): string | undefined {
  if (/^[a-z]$/i.test(event.key)) return event.key.toLowerCase()
  return /^Key[A-Z]$/.test(event.code) ? event.code.slice(3).toLowerCase() : undefined
}
