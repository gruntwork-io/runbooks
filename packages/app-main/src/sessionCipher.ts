/**
 * It imports no electron value: it takes the parts of safeStorage it uses,
 * so the tests use stand-ins.
 */
import { Effect, Layer, Option, Redacted } from "effect"
import { SessionCipher } from "@runbooks/core/services/SessionCipher"

export const INSECURE_SESSION_KEY = "RUNBOOKS_TEST_INSECURE_SESSION_KEY"

export const insecureSessionKeyOn = (
  packaged: boolean,
  environment: Readonly<Record<string, string>>,
): boolean => !packaged && environment[INSECURE_SESSION_KEY] === "1"

export interface SafeStorage {
  /** Linux only: Electron's safeStorage has no such function on macOS or Windows. */
  getSelectedStorageBackend(): string
  setUsePlainTextEncryption(usePlainText: boolean): void
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
}

export interface SafeStorageCipherOptions {
  readonly platform: NodeJS.Platform
  readonly insecureKey: boolean
}

/** Build it once the app is ready: before, safeStorage can't encrypt on Linux or Windows. */
export const safeStorageCipher = (
  safeStorage: SafeStorage,
  { platform, insecureKey }: SafeStorageCipherOptions,
): Layer.Layer<SessionCipher> =>
  Layer.sync(SessionCipher, () => {
    // On basic_text, safeStorage encrypts nothing until it may use the hardcoded key.
    if (insecureKey) safeStorage.setUsePlainTextEncryption(true)
    const keyAllowed = () =>
      platform !== "linux" ||
      insecureKey ||
      safeStorage.getSelectedStorageBackend() !== "basic_text"
    /** safeStorage throws where it can't encrypt, and on a refused macOS Keychain prompt. */
    const withKey = <A>(use: () => A): Effect.Effect<Option.Option<A>> =>
      Effect.try(() => (keyAllowed() ? Option.some(use()) : Option.none<A>())).pipe(
        Effect.orElseSucceed(Option.none<A>),
      )
    return SessionCipher.of({
      encrypt: (plaintext) =>
        withKey(() => new Uint8Array(safeStorage.encryptString(Redacted.value(plaintext)))),
      decrypt: (ciphertext) =>
        withKey(() => Redacted.make(safeStorage.decryptString(Buffer.from(ciphertext)))),
    })
  })
