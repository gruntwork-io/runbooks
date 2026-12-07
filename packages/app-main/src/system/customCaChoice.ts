/**
 * The Custom CA Certificate menu item, and its dialog's Choose File…, in
 * main, as today's app has them (electron/main/menu.ts
 * buildSettingsMenuItems, electron/main/ipc/custom-ca.ts):
 *
 * - The item opens the window's dialog: it sends the `customCa` window
 *   command. It is in the app menu's settings on macOS, and Help's
 *   elsewhere, with today's id, `custom-ca`.
 * - Choose File… (`chooseCustomCa`, which the window asks for with the
 *   `chooseCustomCa` app command) shows the OS's file dialog, then trusts
 *   the file's certificates in main and hands them on to scripts before it
 *   saves the setting, as today's setCustomCaFile does. When the file gives
 *   no certificate, the bundle can't be written or the setting can't be
 *   saved, nothing changes, and main's message box says why.
 *
 * Only `import type` from electron, so bun tests it with stand-ins.
 */
import path from "node:path"
import type { BrowserWindow, Dialog, OpenDialogOptions } from "electron"
import { Effect, type Scope } from "effect"
import { readCustomCa } from "@runbooks/core/domain/system/customCa"
import { errorMessage } from "@runbooks/core/errors/message"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { EngineServed } from "@runbooks/core/protocol"
import type { FileSystem } from "@runbooks/core/services/FileSystem"
import type { MenuEntry } from "./menu.ts"
import { type MainTrust, trustedFrom } from "./trust.ts"

/** The Custom CA Certificate item on `platform`: the app menu's settings on macOS, Help's elsewhere. */
export function customCaMenu(platform: NodeJS.Platform): MenuEntry[] {
  return [
    {
      menu: platform === "darwin" ? "app" : "Help",
      section: "settings",
      command: "customCa",
      item: { id: "custom-ca", label: "Custom CA Certificate…" },
    },
  ]
}

/** The OS's file dialog for a certificate file, starting in the folder of the one set now. */
export const chooseDialogOptions = (current: string | null): OpenDialogOptions => ({
  title: "Choose a CA Certificate",
  buttonLabel: "Trust",
  properties: ["openFile"],
  ...(current === null ? {} : { defaultPath: path.dirname(current) }),
  filters: [
    { name: "Certificates", extensions: ["pem", "crt", "cer", "cert"] },
    { name: "All Files", extensions: ["*"] },
  ],
})

/** The message box's title when the file chosen changed nothing. */
export const NOT_TRUSTED = "The certificate file wasn't trusted"

/**
 * Asks for a certificate file in the OS's dialog over `window`, and makes
 * it the custom CA: in main and in scripts, then in the settings. Cancelled,
 * it does nothing. What keeps it from changing anything goes to a message
 * box over `window`.
 */
export const chooseCustomCa = ({
  window,
  dialog,
  trust,
}: {
  readonly window: BrowserWindow
  readonly dialog: Pick<Dialog, "showOpenDialog" | "showMessageBox">
  readonly trust: MainTrust
}): Effect.Effect<void, never, Scope.Scope | EngineServed | FileSystem> =>
  Effect.gen(function* () {
    const refuse = (detail: string) =>
      Effect.promise(() =>
        dialog.showMessageBox(window, { type: "error", message: NOT_TRUSTED, detail }),
      ).pipe(Effect.asVoid)
    const client = yield* makeInProcessClient("person")
    const { settings } = yield* client.GetSettings()
    const { canceled, filePaths } = yield* Effect.promise(() =>
      dialog.showOpenDialog(window, chooseDialogOptions(settings.caBundleFile)),
    )
    const file = filePaths[0]
    if (canceled || file === undefined) return
    const parsed = yield* readCustomCa(file)
    if (!parsed.ok) return yield* refuse(parsed.error)
    const before = trust.custom()
    /** Puts back the custom CA trusted before, as far as it can, and says why nothing changed. */
    const undo = (detail: string) =>
      Effect.andThen(
        Effect.sync(() => {
          try {
            trust.trustCustom(before)
          } catch {
            // The bundle is what failed: main's own trust is back by then.
          }
        }),
        refuse(detail),
      )
    try {
      trust.trustCustom(trustedFrom(file, parsed))
    } catch (error) {
      return yield* undo(
        `The certificate bundle for scripts can't be written: ${errorMessage(error)}`,
      )
    }
    const saved = yield* client
      .ChangeSettings({ changes: { caBundleFile: file } })
      .pipe(Effect.catchTag("SettingsNotSaved", (error) => Effect.succeed(error)))
    if (saved._tag === "SettingsNotSaved")
      return yield* undo(`The setting can't be saved: ${saved.message}`)
    if (saved._tag === "ReadOnly")
      return yield* undo(
        saved.problem._tag === "Newer"
          ? "The setting can't be saved: a newer Runbooks wrote the settings file."
          : `The setting can't be saved: the settings file can't be read: ${saved.problem.reason}`,
      )
  }).pipe(
    // Refused (Forbidden) or the engine gone: nothing was asked of the person to answer.
    Effect.catch(() => Effect.void),
  )
