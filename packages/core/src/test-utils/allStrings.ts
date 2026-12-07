/**
 * Every string of up to `maxLength` characters from `alphabet`, shortest
 * first, the empty string among them: `alphabet.length ** maxLength` and
 * the shorter ones, for a test that holds a new reading of a text to the
 * old one's on each.
 */
export function* allStrings(alphabet: ReadonlyArray<string>, maxLength: number): Generator<string> {
  const last = alphabet.length - 1
  // With no characters there is the empty string only: no digit could ever carry.
  for (let length = 0; length <= (last < 0 ? 0 : maxLength); length++) {
    const digits = Array.from({ length }, () => 0)
    while (true) {
      yield digits.map((digit) => alphabet[digit]).join("")
      let place = length - 1
      while (place >= 0 && digits[place] === last) digits[place--] = 0
      if (place < 0) break
      digits[place] = digits[place]! + 1
    }
  }
}
