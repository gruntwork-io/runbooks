/**
 * Iframe's view: a title bar that names the page and where it comes from,
 * and the page under it once the person asks for it, as today's app draws
 * it. The frame draws nothing around it, as for any display block.
 *
 * - The page loads only after a click on Load page, so opening a runbook
 *   runs none of its pages' scripts. The choice lasts while the runbook is
 *   drawn: the window keeps nothing (the plan's "The window persists
 *   nothing"), so reopening the runbook asks again.
 * - The page runs in a `<webview>`, a web contents of its own, as today's
 *   does, not in an `<iframe>`: a cross-origin iframe can move keyboard
 *   focus into itself without a click and read what the person types into
 *   the window's fields. Main decides each guest's session and locks it
 *   down before it attaches; the tag asks for nothing.
 * - The title bar shows the site's host, or the `./assets/` path, beside
 *   the title, after today's globe or file icon. A long host loses its
 *   start, not its end, so the part that names the site stays in view.
 *   Reload loads `src` again; a site also has Open in browser. Both are
 *   today's icon buttons, named for what they do. The colours are the
 *   theme's, so the view follows dark mode.
 * - A local page talks to the view (`messages.ts`): it gets `values`, the
 *   values of the forms the block's `inputsId` names, once it has loaded,
 *   each time they change, and when it asks. An Iframe with outputs is a
 *   form whose fields only this view sets, from what the page sets; the
 *   frame lists them below this view as outputs, as today's footer does,
 *   with no fields and no Submit. The view submits them once the page set
 *   every one, as today's app takes them with no Submit click. Reload
 *   resets the form first, so its outputs are withdrawn until the page
 *   sets them again. A message the view can't take is refused whole, and
 *   why shows under the page.
 */
import { ExternalLink, FileCode, Globe, RotateCw } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { PAGE_MESSAGE_CHANNEL, VIEW_MESSAGE_CHANNEL } from "@runbooks/core/document/embedMessages"
import { type FieldView, markedOneLine, type ShownView } from "@runbooks/core/protocol"
import { cssHeight, type IframeProps, outputsOf } from "./block.ts"
import { inputsMessage, pageMessageOf, showsPage, submitStep } from "./messages.ts"

/** The parts of Electron's `<webview>` element the view uses. */
interface EmbedWebview extends HTMLElement {
  /** The guest's URL. Throws until the guest exists. */
  getURL(): string
  /** Sends a message to the guest's preload: the relay. */
  send(channel: string, ...args: ReadonlyArray<unknown>): Promise<void>
}

/** A webview's `ipc-message` event: what the guest's relay sent with sendToHost. */
type IpcMessageEvent = Event & { readonly channel: string; readonly args: ReadonlyArray<unknown> }

/** What the view asks the engine for: its form's values, a submit, or a reset. */
type Request =
  | { readonly _tag: "SetValues"; readonly values: Readonly<Record<string, string>> }
  | { readonly _tag: "RunBlock" }
  | { readonly _tag: "ResetBlock" }

/** The output names `names` holds, one per line. */
const namesIn = (names: string): ReadonlyArray<string> => (names === "" ? [] : names.split("\n"))

/** The guest's URL, or undefined before it has one. */
function urlOf(webview: EmbedWebview): string | undefined {
  try {
    return webview.getURL()
  } catch {
    return undefined
  }
}

export function IframeView({
  props,
  assetUrl,
  values,
  fields,
  status,
  act,
}: {
  readonly props: IframeProps
  /**
   * The URL main serves a file in the runbook's assets folder at, for the
   * block's session, given its `./assets/` path: `blocks/viewMap.ts`'s
   * `ViewProps.assetUrl`. The block checks `src` with the same rule, so it
   * gives one for every page the block takes.
   */
  readonly assetUrl: (url: string) => string | undefined
  /** The values for a local page, as the engine last sent them: absent when it gets none. */
  readonly values?: ShownView["values"]
  /** The form's fields, for an Iframe with outputs. */
  readonly fields?: ReadonlyArray<FieldView>
  /** The form's status, for an Iframe with outputs. */
  readonly status?: BlockStatus | undefined
  readonly act?: (request: Request) => void
}) {
  const [loaded, setLoaded] = useState(false)
  // Each reload mounts a new guest, which loads `src` again.
  const [loads, setLoads] = useState(0)
  const [webview, setWebview] = useState<EmbedWebview | null>(null)
  // What the page set since it loaded, and why the view refused a message.
  const [set, setSet] = useState<Readonly<Record<string, string>>>({})
  const [refused, setRefused] = useState<string>()
  // Whether a submit waits on what the page set, and whether a reset of a
  // done form has yet to reach the view.
  const submitting = useRef(false)
  const resetting = useRef(false)
  const source = props.src
  const url = source.kind === "web" ? source.url : assetUrl(source.src)
  const named = props.title !== undefined && props.title !== ""
  // The frame decodes the props at each draw, so the effects key the names on their text.
  const names = outputsOf(props).join("\n")
  const form = names !== ""
  // Only a local page talks to the view: a site's guest has no relay.
  const page = source.kind === "assets" ? url : undefined

  // The page gets the values once it has loaded, each time they change, and when it asks.
  useEffect(() => {
    if (webview === null || page === undefined || values === undefined) return
    const send = () => {
      if (!showsPage(urlOf(webview), page)) return
      webview.send(VIEW_MESSAGE_CHANNEL, inputsMessage(values)).catch((error: unknown) => {
        setRefused(`Couldn't send the values to the page: ${String(error)}`)
      })
    }
    send()
    webview.addEventListener("dom-ready", send)
    const onMessage = (event: Event) => {
      const { channel, args } = event as IpcMessageEvent
      if (channel === PAGE_MESSAGE_CHANNEL && showsPage(urlOf(webview), page)) {
        if (pageMessageOf(args[0], namesIn(names))?.kind === "get-inputs") send()
      }
    }
    webview.addEventListener("ipc-message", onMessage)
    return () => {
      webview.removeEventListener("dom-ready", send)
      webview.removeEventListener("ipc-message", onMessage)
    }
  }, [webview, page, values, names])

  // What the page sets goes in the form's fields, and is refused whole when the view can't take it.
  useEffect(() => {
    if (webview === null || page === undefined) return
    const onMessage = (event: Event) => {
      const { channel, args } = event as IpcMessageEvent
      if (channel !== PAGE_MESSAGE_CHANNEL || !showsPage(urlOf(webview), page)) return
      const message = pageMessageOf(args[0], namesIn(names))
      if (message === undefined || message.kind === "get-inputs") return
      if (message.kind === "invalid") {
        setRefused(message.error)
        return
      }
      setRefused(undefined)
      if (Object.keys(message.outputs).length === 0) return
      setSet((earlier) => ({ ...earlier, ...message.outputs }))
      submitting.current = true
      act?.({ _tag: "SetValues", values: message.outputs })
    }
    webview.addEventListener("ipc-message", onMessage)
    return () => webview.removeEventListener("ipc-message", onMessage)
  }, [webview, page, names, act])

  // Once the form holds every value the page set, it is submitted: there is no Submit to click.
  useEffect(() => {
    if (resetting.current && status?._tag !== "Done") resetting.current = false
    if (!submitting.current) return
    const declared = namesIn(names)
    const step = submitStep({ declared, set, fields, status, resetting: resetting.current })
    if (step === "wait") return
    submitting.current = false
    if (step === "submit") act?.({ _tag: "RunBlock" })
  }, [names, set, fields, status, act])

  const reload = () => {
    // The form's outputs are withdrawn until the page sets them again.
    if (form) {
      resetting.current = status?._tag === "Done"
      submitting.current = false
      act?.({ _tag: "ResetBlock" })
    }
    setSet({})
    setRefused(undefined)
    setLoads((count) => count + 1)
  }
  return (
    <div className="mb-5 overflow-hidden rounded-md border border-border">
      <div className="flex items-center gap-2 border-b border-border bg-muted px-3 py-1.5 text-sm text-muted-foreground">
        {source.kind === "web" ? (
          <Globe aria-hidden="true" className="size-4 shrink-0" />
        ) : (
          <FileCode aria-hidden="true" className="size-4 shrink-0" />
        )}
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          {named ? (
            <span className="min-w-0 truncate font-medium text-foreground">
              {markedOneLine(props.title ?? "")}
            </span>
          ) : null}
          {/* rtl puts the ellipsis on the left, so the end of a host shows
              (…signin.evil.example, not console.aws.amazon.com…); bdi keeps
              the text itself left to right. */}
          <span
            className="max-w-[70%] shrink-0 overflow-hidden text-left font-mono text-xs text-ellipsis whitespace-nowrap [direction:rtl]"
            title={markedOneLine(url ?? source.location)}
            data-testid="iframe-location"
          >
            <bdi dir="ltr">{markedOneLine(source.location)}</bdi>
          </span>
        </div>
        {loaded && url !== undefined ? (
          <button
            type="button"
            className="shrink-0 cursor-pointer transition-colors hover:text-foreground"
            aria-label="Reload"
            title="Reload"
            onClick={reload}
          >
            <RotateCw aria-hidden="true" className="size-4" />
          </button>
        ) : null}
        {source.kind === "web" ? (
          <a
            href={source.url}
            target="_blank"
            rel="noopener noreferrer"
            className="shrink-0 transition-colors hover:text-foreground"
            aria-label="Open in browser"
            title="Open in browser"
          >
            <ExternalLink aria-hidden="true" className="size-4" />
          </a>
        ) : null}
      </div>
      {url === undefined ? (
        <p className="m-0 px-6 py-8 text-center text-sm text-muted-foreground">
          Runbooks serves no file at this path in the runbook&apos;s assets folder.
        </p>
      ) : loaded ? (
        // A page that sets no background expects a white one. Electron
        // makes a webview display: flex, without which it ignores its
        // height, with a <style> in its shadow root that the window's CSP
        // allows by its hash (WEBVIEW_STYLE, app-main's contentSecurityPolicy.ts).
        <webview
          key={loads}
          ref={(element) => setWebview(element as EmbedWebview | null)}
          src={url}
          title={markedOneLine(named ? props.title : source.location)}
          className="w-full bg-white"
          style={{ height: cssHeight(props.height) }}
        />
      ) : (
        <div className="flex flex-col items-center gap-3 px-6 py-8 text-center text-sm text-muted-foreground">
          <p className="m-0">
            This page runs its own scripts. Load it only if you trust this runbook.
          </p>
          <button
            type="button"
            className="cursor-pointer rounded-md border border-border bg-background px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted"
            onClick={() => setLoaded(true)}
          >
            Load page
          </button>
        </div>
      )}
      {refused === undefined ? null : (
        <div className="border-t border-border px-3 py-2 text-sm">
          <p role="alert" className="m-0 text-destructive">
            {refused}
          </p>
        </div>
      )}
    </div>
  )
}
