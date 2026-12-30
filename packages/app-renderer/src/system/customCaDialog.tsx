import { Effect, Stream } from "effect"
import { Loader2, ShieldAlert, ShieldCheck } from "lucide-react"
import { useEffect, useState, useSyncExternalStore } from "react"
import { createPortal } from "react-dom"
import type {
  CaCertificateSummary,
  CustomCaView,
  EngineClient,
  Forbidden,
} from "@runbooks/core/protocol"
import { AppModal } from "@runbooks/ui/app-modal"
import { Button } from "@runbooks/ui/button"
import { DialogDescription, DialogHeader, DialogTitle } from "@runbooks/ui/dialog"
import type { RpcClientError } from "effect/rpc"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"
import { FIND_IGNORE } from "../find/matches.ts"
import type { CommandSource } from "../palette/commands.ts"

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

export const customCaCommands =
  (opener: DialogOpener): CommandSource =>
  () => [
    {
      _tag: "Action",
      id: "customCa",
      group: "Preferences",
      label: "Custom CA Certificate…",
      icon: ShieldCheck,
      keywords: ["tls", "ssl", "https", "trust", "pem", "root", "authority"],
      headerMenu: "Preferences",
      run: opener.open,
    },
  ]

const NOT_READ = failureLines(", so the dialog can't show the custom CA")
const NOT_DONE = failureLines(", so nothing changed")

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
  const [footer, setFooter] = useState<HTMLElement | null>(null)
  return (
    <AppModal
      open={open}
      onClose={opener.close}
      backdrop="custom-ca-backdrop"
      {...FIND_IGNORE}
      className="text-foreground sm:max-w-xl"
      bodyClassName="flex flex-col"
      footer={<div ref={setFooter} />}
    >
      <OpenDialog engine={engine} close={opener.close} footer={footer} />
    </AppModal>
  )
}

function OpenDialog({
  engine,
  close,
  footer,
}: {
  readonly engine: EngineClient
  readonly close: () => void
  readonly footer: HTMLElement | null
}) {
  const [view, setView] = useState<CustomCaView | undefined>(undefined)
  const [now, setNow] = useState(0)
  const [problem, setProblem] = useState<string | undefined>(undefined)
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
    <>
      <DialogHeader className="min-w-0 pr-6">
        <DialogTitle>Custom CA Certificate</DialogTitle>
        <DialogDescription>
          Trust a certificate authority that isn't publicly trusted, such as your organization's
          private root CA. Runbooks trusts it in addition to the certificates it already trusts, for
          its own connections and for the scripts and tools it runs.
        </DialogDescription>
      </DialogHeader>

      <div className="contents text-sm [&>*+*]:-mt-1">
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
                <span className="min-w-0 wrap-anywhere">Not trusted: {view.error}</span>
              </p>
            )}
            {view.certificates.length > 0 && (
              <ul
                aria-label="Certificates"
                tabIndex={0}
                className="max-h-[50vh] min-h-16 space-y-2 overflow-y-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
              >
                {view.certificates.map((cert) => (
                  <CertificateRow key={cert.fingerprint256} cert={cert} now={now} />
                ))}
              </ul>
            )}
          </>
        )}
        {problem !== undefined && (
          <p role="alert" className="wrap-anywhere text-destructive">
            {problem}
          </p>
        )}
      </div>

      {footer !== null &&
        createPortal(
          <div className="flex justify-between gap-2">
            <div>
              {set && (
                <Button
                  type="button"
                  variant="outline"
                  className="text-destructive"
                  onClick={remove}
                >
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
          </div>,
          footer,
        )}
    </>
  )
}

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
      <div className="min-w-0 space-y-0.5 wrap-anywhere">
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
