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
 *   the title. A long host loses its start, not its end, so the part that
 *   names the site stays in view. Reload loads `src` again; a site also
 *   has Open in browser.
 */
import { useState } from "react"
import { cssHeight, type IframeProps } from "./block.ts"

export function IframeView({
  props,
  assetUrl,
}: {
  readonly props: IframeProps
  /**
   * The URL main serves a file in the runbook's assets folder at, given
   * its `./assets/` path, or nothing for a path it serves no file at: the
   * window's `assetUrl` for the block's session.
   *
   * Special case: optional because the frame passes a view no session and
   * no way to make an asset's URL (the Iframe row's request R-asset, which
   * adds this to every view's props). Without it, a page from the assets
   * folder says it can't be shown.
   */
  readonly assetUrl?: (url: string) => string | undefined
}) {
  const [loaded, setLoaded] = useState(false)
  // Each reload mounts a new guest, which loads `src` again.
  const [loads, setLoads] = useState(0)
  const source = props.src
  const url = source.kind === "web" ? source.url : assetUrl?.(source.src)
  const named = props.title !== undefined && props.title !== ""
  return (
    <div className="mb-5 overflow-hidden rounded-md border border-zinc-300">
      <div className="flex items-center gap-2 border-b border-zinc-300 bg-zinc-100 px-3 py-1.5 text-sm text-zinc-600">
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          {named ? (
            <span className="min-w-0 truncate font-medium text-zinc-900">{props.title}</span>
          ) : null}
          {/* rtl puts the ellipsis on the left, so the end of a host shows
              (…signin.evil.example, not console.aws.amazon.com…); bdi keeps
              the text itself left to right. */}
          <span
            className="max-w-[70%] shrink-0 overflow-hidden text-left font-mono text-xs text-ellipsis whitespace-nowrap [direction:rtl]"
            title={url ?? source.location}
            data-testid="iframe-location"
          >
            <bdi dir="ltr">{source.location}</bdi>
          </span>
        </div>
        {loaded && url !== undefined ? (
          <button
            type="button"
            className="shrink-0 cursor-pointer hover:text-zinc-900"
            onClick={() => setLoads((count) => count + 1)}
          >
            Reload
          </button>
        ) : null}
        {source.kind === "web" ? (
          <a
            href={source.url}
            target="_blank"
            rel="noopener noreferrer"
            className="shrink-0 hover:text-zinc-900"
          >
            Open in browser
          </a>
        ) : null}
      </div>
      {url === undefined ? (
        <p className="m-0 px-6 py-8 text-center text-sm text-zinc-600">
          This version of Runbooks can&apos;t show a page from the runbook&apos;s assets folder.
        </p>
      ) : loaded ? (
        // A page that sets no background expects a white one. A webview
        // lays its page out with display: flex, so display is left alone.
        <webview
          key={loads}
          src={url}
          title={named ? props.title : source.location}
          className="w-full bg-white"
          style={{ height: cssHeight(props.height) }}
        />
      ) : (
        <div className="flex flex-col items-center gap-3 px-6 py-8 text-center text-sm text-zinc-600">
          <p className="m-0">
            This page runs its own scripts. Load it only if you trust this runbook.
          </p>
          <button
            type="button"
            className="cursor-pointer rounded-md border border-zinc-300 bg-white px-4 py-2 font-medium text-zinc-900 hover:bg-zinc-100"
            onClick={() => setLoaded(true)}
          >
            Load page
          </button>
        </div>
      )}
    </div>
  )
}

/** This block's line in the view map (`blocks/views.ts`), under its tag. */
export const view = { Iframe: IframeView }
