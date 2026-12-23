import { Effect, Layer, Option, Redacted } from "effect"
import { SessionCipher } from "../services/SessionCipher.ts"

const MARK = 0xec

const scramble = (key: number, i: number): number => (key * 31 + i * 7 + 13) & 0xff

export function testCiphertext(plaintext: string, key = 1): Uint8Array {
  const bytes = new TextEncoder().encode(plaintext)
  return Uint8Array.from([MARK, key, ...bytes.map((byte, i) => byte ^ scramble(key, i))])
}

export function testPlaintext(ciphertext: Uint8Array, key = 1): Option.Option<string> {
  if (ciphertext[0] !== MARK || ciphertext[1] !== key) return Option.none()
  const bytes = ciphertext.subarray(2).map((byte, i) => byte ^ scramble(key, i))
  try {
    return Option.some(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
  } catch {
    return Option.none()
  }
}

export interface TestCipherOptions {
  readonly key?: number
  readonly available?: boolean | (() => boolean)
  readonly yields?: (plaintext: string) => number
  readonly onDecrypt?: () => void
}

export const testSessionCipher = (options: TestCipherOptions = {}): Layer.Layer<SessionCipher> => {
  const key = options.key ?? 1
  return Layer.succeed(
    SessionCipher,
    SessionCipher.of({
      encrypt: (plaintext) =>
        Effect.gen(function* () {
          const turns = options.yields?.(Redacted.value(plaintext)) ?? 0
          for (let turn = 0; turn < turns; turn++) yield* Effect.yieldNow
          const { available = true } = options
          return (typeof available === "function" ? !available() : !available)
            ? Option.none()
            : Option.some(testCiphertext(Redacted.value(plaintext), key))
        }),
      decrypt: (ciphertext) =>
        Effect.sync(() => {
          options.onDecrypt?.()
          return Option.map(testPlaintext(ciphertext, key), Redacted.make)
        }),
    }),
  )
}
