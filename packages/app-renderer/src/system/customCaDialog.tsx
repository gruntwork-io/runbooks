/**
 * The Custom CA Certificate dialog, as today's
 * (web/src/components/layout/CustomCaDialog.tsx): the file the custom CA
 * setting names, and its certificates or why they aren't trusted
 * (`GetCustomCa`, read again after each change to the settings). The
 * `customCa` window command opens it.
 *
 * - Choose File… asks main (the `chooseCustomCa` app command), which shows
 *   the OS's file dialog, trusts the file and saves the setting, or says in
 *   its own message box why it didn't. The dialog then shows the setting
 *   main saved.
 * - Remove clears the setting; main stops trusting the file as the
 *   settings change.
 * - It shows what main trusts: the file as main read it when the setting
 *   changed, which a file changed or removed since doesn't change.
 * - It is the shared dialog (@runbooks/ui/dialog), not modal to Radix, as
 *   the AI Agent Access dialog is (agentAccess.tsx says why: the CSP). Radix
 *   moves focus into it as it opens, and Escape, its X, a click on the
 *   backdrop (in the portal with it, out of any block frame's clip) or
 *   focus leaving it close it. So it says it is modal
 *   (`aria-modal`). As it closes, focus goes back to what had it as it
 *   opened, unless the person moved focus out of it: Radix gives a dialog
 *   that isn't modal's focus back only to a Radix trigger, and the menu,
 *   which opens this one, isn't one.
 */
import { Effect, Stream } from "effect"
import { Loader2, ShieldAlert, ShieldCheck } from "lucide-react"
import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import type {
  CaCertificateSummary,
  CustomCaView,
  EngineClient,
  Forbidden,
} from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogPortal,
  DialogTitle,
} from "@runbooks/ui/dialog"
import type { RpcClientError } from "effect/rpc"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"
import { FIND_IGNORE } from "../find/matches.ts"
import type { CommandSource } from "../palette/commands.ts"

/** Whether the dialog is open, for main.tsx to open it from the window command. */
export interface DialogOpener {
  readonly open: () => void
  readonly close: () => void
  readonly isOpen: () => boolean
  readonly subscribe: (listener: () => void) => () => void
}

export function makeDialogOpener(): DialogOpener {
  let opened = false
  const listeners = new Set<() => void>()
  const set = (next: boolean) => {
    if (opened === next) return
    opened = next
    for (const listener of listeners) listener()
  }
  return {
    open: () => set(true),
    close: () => set(false),
    isOpen: () => opened,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

/**
 * The `customCa` window command, which opens the dialog: the application
 * menu's Custom CA Certificate… item runs it, and the palette lists it in
 * its Certificates group and the Header menu in its Connections section,
 * as today's do (CommandPalette.tsx, Header.tsx).
 */
export const customCaCommands =
  (opener: DialogOpener): CommandSource =>
  () => [
    {
      _tag: "Action",
      id: "customCa",
      group: "Certificates",
      label: "Custom CA Certificate…",
      icon: ShieldCheck,
      keywords: ["tls", "ssl", "https", "trust", "pem", "root", "authority"],
      headerMenu: "Connections",
      run: opener.open,
    },
  ]

const NOT_READ = failureLines(", so the dialog can't show the custom CA")
const NOT_DONE = failureLines(", so nothing changed")

/**
 * Gives `show` the custom CA as the engine reads it, after each change to
 * the settings, the first at once, until interrupted. A failure goes to
 * `fail`, and the dialog shows no more changes.
 */
export const followCustomCa = (
  engine: EngineClient,
  show: (view: CustomCaView) => void,
  fail: (message: string) => void,
): Effect.Effect<void> =>
  Stream.runForEach(engine.WatchSettings(), () =>
    Effect.flatMap(engine.GetCustomCa(), (view) => Effect.sync(() => show(view))),
  ).pipe(
    Effect.catchTags({
      Forbidden: (error) => Effect.sync(() => fail(NOT_READ.refused(error.command))),
      RpcClientError: (error) => Effect.sync(() => fail(NOT_READ.unanswered(error))),
    }),
    catchUnlessInterrupted((cause) => Effect.sync(() => fail(NOT_READ.failed(cause)))),
  )

/** Why asking the engine to change something failed, as the dialog says it. */
const notDone = (
  error:
    | Forbidden
    | RpcClientError.RpcClientError
    | { readonly _tag: "SettingsNotSaved"; readonly message: string },
): string => {
  switch (error._tag) {
    case "Forbidden":
      return NOT_DONE.refused(error.command)
    case "RpcClientError":
      return NOT_DONE.unanswered(error)
    case "SettingsNotSaved":
      return `The setting can't be saved: ${error.message}`
  }
}

/** Why the settings file took no change, as the dialog says it. */
const readOnly = (
  problem: { readonly _tag: "Newer" } | { readonly _tag: "Unreadable"; readonly reason: string },
): string =>
  problem._tag === "Newer"
    ? "The setting can't be saved: a newer Runbooks wrote the settings file."
    : `The setting can't be saved: the settings file can't be read: ${problem.reason}`

const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })

export function CustomCaDialog({
  engine,
  opener,
}: {
  readonly engine: EngineClient
  readonly opener: DialogOpener
}) {
  const open = useSyncExternalStore(opener.subscribe, opener.isOpen)
  return (
    <Dialog
      modal={false}
      open={open}
      onOpenChange={(next) => (next ? opener.open() : opener.close())}
    >
      {open ? (
        <>
          {/* In the portal, as the dialog is: inline, a block frame's
              clip-path would clip it, leaving the page undimmed and the
              header under it clickable. */}
          <DialogPortal>
            <div
              aria-hidden
              data-testid="custom-ca-backdrop"
              className="fixed inset-0 z-50 bg-black/50"
            />
          </DialogPortal>
          <OpenDialog engine={engine} close={opener.close} />
        </>
      ) : null}
    </Dialog>
  )
}

function OpenDialog({
  engine,
  close,
}: {
  readonly engine: EngineClient
  readonly close: () => void
}) {
  const [view, setView] = useState<CustomCaView | undefined>(undefined)
  // When `view` arrived, which the certificates' expiry is shown against.
  const [now, setNow] = useState(0)
  const [problem, setProblem] = useState<string | undefined>(undefined)
  // What had focus as the dialog opened (Radix moves it in after this
  // render), and whether the person has since moved focus out of it.
  const [returnTo] = useState(() => document.activeElement)
  const focusLeft = useRef(false)
  useEffect(() => {
    const fiber = Effect.runFork(
      followCustomCa(
        engine,
        (next) => {
          setView(next)
          setNow(Date.now())
        },
        setProblem,
      ),
    )
    return () => fiber.interruptUnsafe()
  }, [engine])

  const ask = <A,>(
    effect: Effect.Effect<
      A,
      | Forbidden
      | RpcClientError.RpcClientError
      | { readonly _tag: "SettingsNotSaved"; readonly message: string }
    >,
  ) => {
    setProblem(undefined)
    Effect.runFork(
      effect.pipe(
        Effect.catch((error) => Effect.sync(() => setProblem(notDone(error)))),
        catchUnlessInterrupted((cause) => Effect.sync(() => setProblem(NOT_DONE.failed(cause)))),
      ),
    )
  }
  const choose = () => ask(engine.SendAppCommand({ command: "chooseCustomCa" }))
  const remove = () =>
    ask(
      Effect.flatMap(engine.ChangeSettings({ changes: { caBundleFile: null } }), (result) =>
        result._tag === "ReadOnly"
          ? Effect.sync(() => setProblem(readOnly(result.problem)))
          : Effect.void,
      ),
    )
  const set = view?.path !== undefined

  return (
    <DialogContent
      aria-modal="true"
      {...FIND_IGNORE}
      onFocusOutside={() => {
        focusLeft.current = true
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault()
        if (!focusLeft.current && returnTo instanceof HTMLElement && returnTo.isConnected)
          returnTo.focus()
      }}
      className="grid-cols-[minmax(0,1fr)] space-y-0 text-foreground sm:max-w-xl"
    >
      <DialogHeader className="min-w-0 pr-6">
        <DialogTitle>Custom CA Certificate</DialogTitle>
        <DialogDescription>
          Trust a certificate authority that isn't publicly trusted, such as your organization's
          private root CA. Runbooks trusts it in addition to the certificates it already trusts, for
          its own connections and for the scripts and tools it runs.
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-3 text-sm">
        {view === undefined && problem === undefined && (
          <p className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> Loading…
          </p>
        )}
        {view !== undefined && view.path === undefined && (
          <p className="text-muted-foreground">No custom CA certificate is set.</p>
        )}
        {view?.path !== undefined && (
          <>
            <p className="truncate font-mono text-xs text-muted-foreground" title={view.path}>
              {view.path}
            </p>
            {view.error !== undefined && (
              <p className="flex items-start gap-2 text-destructive">
                <ShieldAlert className="mt-0.5 size-4 shrink-0" />
                <span>Not trusted: {view.error}</span>
              </p>
            )}
            {view.certificates.length > 0 && (
              <ul className="max-h-[50vh] space-y-2 overflow-y-auto">
                {view.certificates.map((cert) => (
                  <CertificateRow key={cert.fingerprint256} cert={cert} now={now} />
                ))}
              </ul>
            )}
          </>
        )}
        {problem !== undefined && (
          <p role="alert" className="text-destructive">
            {problem}
          </p>
        )}
      </div>

      <div className="flex justify-between gap-2">
        <div>
          {set && (
            <Button type="button" variant="outline" className="text-destructive" onClick={remove}>
              Remove
            </Button>
          )}
        </div>
        <div className="flex gap-2">
          <Button type="button" variant="outline" onClick={close}>
            Done
          </Button>
          <Button type="button" disabled={view === undefined} onClick={choose}>
            {set ? "Choose Another File…" : "Choose File…"}
          </Button>
        </div>
      </div>
    </DialogContent>
  )
}

/** One of the file's certificates: who it is, who issued it, and until when, as of `now`. */
function CertificateRow({
  cert,
  now,
}: {
  readonly cert: CaCertificateSummary
  readonly now: number
}) {
  const expired = Date.parse(cert.validTo) < now
  return (
    <li className="flex items-start gap-2 rounded-md border border-border p-3">
      {expired ? (
        <ShieldAlert className="mt-0.5 size-4 shrink-0 text-destructive" />
      ) : (
        <ShieldCheck className="mt-0.5 size-4 shrink-0 text-success" />
      )}
      <div className="min-w-0 space-y-0.5">
        <p className="font-medium text-foreground">{cert.subject}</p>
        <p className="text-xs text-muted-foreground">
          {cert.issuer === cert.subject ? "Self-signed" : `Issued by ${cert.issuer}`}
          {" · "}
          {expired ? (
            <span className="text-destructive">Expired {formatDate(cert.validTo)}</span>
          ) : (
            `Expires ${formatDate(cert.validTo)}`
          )}
          {!cert.isCa && " · Not a CA certificate"}
        </p>
        <p
          className="break-all font-mono text-[11px] text-muted-foreground"
          title="SHA-256 fingerprint"
        >
          {cert.fingerprint256}
        </p>
      </div>
    </li>
  )
}
