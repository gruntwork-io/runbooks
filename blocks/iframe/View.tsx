import { ExternalLink, FileCode, Globe, RotateCw } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { PAGE_MESSAGE_CHANNEL, VIEW_MESSAGE_CHANNEL } from "@runbooks/core/document/embedMessages"
import {
  type FieldView,
  LIMITS,
  markedOneLine,
  type ViewDataDecoded,
} from "@runbooks/core/protocol"
import { inputsMessage, pageMessageOf, showsPage, submitStep } from "./messages.ts"
import {
  cssHeight,
  iframeFormShape,
  iframePageShape,
  type IframeProps,
  outputsOf,
  type PageValues,
} from "./shape.ts"

interface EmbedWebview extends HTMLElement {
  /** Electron throws until the guest is attached and has fired dom-ready. */
  getURL(): string
  send(channel: string, ...args: ReadonlyArray<unknown>): Promise<void>
}

type IpcMessageEvent = Event & { readonly channel: string; readonly args: ReadonlyArray<unknown> }

type Request =
  | { readonly _tag: "SetValues"; readonly values: Readonly<Record<string, string>> }
  | { readonly _tag: "RunBlock" }
  | { readonly _tag: "ResetBlock" }

const namesIn = (names: string): ReadonlyArray<string> => (names === "" ? [] : names.split("\n"))

function urlOf(webview: EmbedWebview): string | undefined {
  try {
    return webview.getURL()
  } catch {
    return undefined
  }
}

function whyNotPassed(viewData: ViewDataDecoded<PageValues> | undefined): string | undefined {
  switch (viewData?._tag) {
    case "TooLarge":
      return `The page doesn't get the form's values: they take over ${LIMITS.maxValuesChars.toLocaleString("en-US")} characters as JSON.`
    case "SessionFull":
      return `The page doesn't get the form's values: the runbook's other blocks hold all the data Runbooks keeps for them, ${LIMITS.maxSessionViewDataChars.toLocaleString("en-US")} characters.`
    case "Unencodable":
      return "The page doesn't get the form's values: they could not be encoded."
    case undefined:
    case "Read":
    case "Waiting":
    case "Reading":
    case "TookTooLong":
    case "ReadFailed":
      return undefined
  }
}

function Problem({ text }: { readonly text: string | undefined }) {
  return text === undefined ? null : (
    <div className="border-t border-border px-3 py-2 text-sm">
      <p role="alert" className="m-0 text-destructive">
        {text}
      </p>
    </div>
  )
}

export function IframeView({
  props,
  assetUrl,
  viewData,
  fields,
  status,
  act,
}: {
  readonly props: IframeProps
  readonly assetUrl: (url: string) => string | undefined
  readonly viewData?: ViewDataDecoded<PageValues>
  readonly fields?: ReadonlyArray<FieldView>
  readonly status?: BlockStatus | undefined
  readonly act?: (request: Request) => void
}) {
  const [loaded, setLoaded] = useState(false)
  const [loads, setLoads] = useState(0)
  const [webview, setWebview] = useState<EmbedWebview | null>(null)
  const [set, setSet] = useState<Readonly<Record<string, string>>>({})
  const [refused, setRefused] = useState<string>()
  const submitting = useRef(false)
  const resetting = useRef(false)
  const source = props.src
  const url = source.kind === "web" ? source.url : assetUrl(source.src)
  const named = props.title !== undefined && props.title !== ""
  // The frame decodes the props and the view data anew, so the effects key on their text.
  const names = outputsOf(props).join("\n")
  const values = viewData?._tag === "Read" ? JSON.stringify(viewData.data) : undefined
  const form = names !== ""
  const page = source.kind === "assets" ? url : undefined

  useEffect(() => {
    if (webview === null || page === undefined || values === undefined) return
    const send = () => {
      if (!showsPage(urlOf(webview), page)) return
      webview
        .send(VIEW_MESSAGE_CHANNEL, inputsMessage(JSON.parse(values)))
        .catch((error: unknown) => {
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
      <Problem text={page === undefined ? undefined : whyNotPassed(viewData)} />
      <Problem text={refused} />
    </div>
  )
}

IframeView.shapes = [iframePageShape, iframeFormShape] as const
