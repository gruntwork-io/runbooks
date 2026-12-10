import { Context, type Effect, type Option, type Redacted } from "effect"

export interface SessionCipherShape {
  readonly encrypt: (
    plaintext: Redacted.Redacted<string>,
  ) => Effect.Effect<Option.Option<Uint8Array>>
  readonly decrypt: (
    ciphertext: Uint8Array,
  ) => Effect.Effect<Option.Option<Redacted.Redacted<string>>>
}

export class SessionCipher extends Context.Service<SessionCipher, SessionCipherShape>()(
  "@runbooks/core/services/SessionCipher",
) {}
