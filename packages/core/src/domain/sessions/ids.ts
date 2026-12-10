import { bugInRunbooksError } from "../../errors/bug.ts"

/**
 * A version 7 UUID (RFC 9562): its first 48 bits are when the session started,
 * in milliseconds since the epoch.
 */
export function sessionIdAt(millis: number, random: Uint8Array): string {
  if (random.length !== RANDOM_BYTES)
    throw bugInRunbooksError(
      `a session id takes ${RANDOM_BYTES} random bytes, not ${random.length}`,
    )
  const bytes = new Uint8Array(16)
  let time = Math.max(0, Math.floor(millis))
  for (let at = 5; at >= 0; at--) {
    bytes[at] = time % 256
    time = Math.floor(time / 256)
  }
  bytes.set(random, 6)
  // RFC 9562: version 7 in the high nibble of byte 6, variant 0b10 in the top bits of byte 8.
  bytes[6] = 0x70 | (bytes[6]! & 0x0f)
  bytes[8] = 0x80 | (bytes[8]! & 0x3f)
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export const RANDOM_BYTES = 10
