import { createHash } from "node:crypto"
import path from "node:path"
import { Effect, Option } from "effect"
import { type BlockId, CredentialError } from "@runbooks/blocks-core/contract"
import { errorMessage } from "../errors/message.ts"
import { FileSystem } from "../services/FileSystem.ts"

export const stateDirOf = (sessionFolder: string, id: BlockId): string =>
  path.join(
    sessionFolder,
    `${id.toLowerCase()}-${createHash("sha256").update(id).digest("hex").slice(0, 12)}`,
  )

const STATE_DIR_MODE = 0o700

export const OWNER_ONLY_FILE_MODE = 0o600

/** Windows has no POSIX permission bits, so a folder with no mode counts as owner-only; no ACL is read. */
export const isOwnerOnly = (mode: Option.Option<number>): boolean =>
  Option.match(mode, { onNone: () => true, onSome: (bits) => (bits & 0o077) === 0 })

export const modeText = (mode: Option.Option<number>): string =>
  Option.match(mode, { onNone: () => "none", onSome: (bits) => bits.toString(8) })

const failed = (message: string) => new CredentialError({ kind: "providerFailed", message })

export const prepareStateDir = (dir: string): Effect.Effect<void, CredentialError, FileSystem> =>
  Effect.gen(function* () {
    const files = yield* FileSystem
    yield* files
      .mkdir(dir, { recursive: true, mode: STATE_DIR_MODE })
      .pipe(Effect.mapError(() => failed(`The credential state folder ${dir} could not be made.`)))
    const stat = yield* files
      .stat(dir)
      .pipe(
        Effect.mapError((error) =>
          failed(
            error._tag === "FileNotFoundError"
              ? `The credential state folder ${dir} is not there.`
              : `The credential state folder ${dir} can't be read: ${errorMessage(error.cause)}`,
          ),
        ),
      )
    if (!stat.isDirectory)
      return yield* failed(`The credential state folder ${dir} is a file, not a folder.`)
    if (!isOwnerOnly(stat.mode))
      return yield* failed(
        `Others can read the credential state folder ${dir} (mode ${modeText(stat.mode)}), so no credential is kept in it. Run chmod 700 on it, then check again.`,
      )
  })
