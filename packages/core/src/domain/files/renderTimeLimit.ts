import { TaskFailed } from "@runbooks/blocks-core/contract"
import { LIMITS } from "../../engine/protocol.ts"

export const RENDER_TIME_LIMIT_MILLIS = LIMITS.previewTimeLimitMillis

export const renderTookTooLong = (): TaskFailed =>
  new TaskFailed({
    message: `The template took over ${RENDER_TIME_LIMIT_MILLIS / 1000} seconds to render, so Runbooks stopped it.`,
  })
