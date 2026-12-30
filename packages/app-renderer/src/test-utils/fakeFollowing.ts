import { Effect } from "effect"
import type { Following } from "../following.ts"
import { makeNotKeptStore } from "../hidden.ts"
import { makeLiveStore } from "../live.ts"
import { NO_NEXT_FILES } from "../nextFiles.ts"
import { NOTHING_PRESSED } from "../pressed.ts"
import { makeReloadingStore } from "../reload.ts"
import { NO_SCRIPT_FILES } from "../scriptFiles.ts"
import { NO_SESSION_FOLDER } from "../sessionFolder.ts"
import { makeSettingsStore } from "../settings.ts"
import { makeTrustingStore } from "../trust.ts"

/** A window that follows no engine: each command succeeds and does nothing, but for what a test gives. */
export const fakeFollowing = (overrides: Partial<Following> = {}): Following => ({
  live: makeLiveStore(),
  settings: makeSettingsStore(undefined),
  trusting: makeTrustingStore(),
  reloading: makeReloadingStore(),
  scriptFiles: NO_SCRIPT_FILES,
  nextFiles: NO_NEXT_FILES,
  notKept: makeNotKeptStore(),
  sessionFolder: NO_SESSION_FOLDER,
  pressed: NOTHING_PRESSED,
  act: () => Effect.succeed(undefined),
  enter: () => Effect.succeed({ said: undefined, refused: {}, sequence: undefined }),
  enterOutput: () => Effect.succeed(undefined),
  markDone: () => Effect.succeed(undefined),
  tick: () => Effect.void,
  resolve: () => Effect.succeed(undefined),
  trust: () => Effect.void,
  forgetTrust: () => Effect.void,
  reload: () => Effect.void,
  reloadRunbook: () => {},
  hide: () => Effect.void,
  keepWidth: () => Effect.void,
  pickPath: () => Effect.succeed({ _tag: "Cancelled" }),
  previewMarkdown: () =>
    Effect.succeed({ _tag: "Failed", said: "Couldn't preview: No engine answers previews." }),
  lookup: () => Effect.succeed({ _tag: "Failed", said: "No engine answers lookups." }),
  suggest: () => Effect.succeed({ _tag: "NotOffered" }),
  ...overrides,
})
