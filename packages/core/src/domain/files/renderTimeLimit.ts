import { TaskFailed } from "@runbooks/blocks-core/contract"

export const GENERATE_TIME_LIMIT_MILLIS = 60_000

export const renderTookTooLong = (millis: number): TaskFailed =>
  new TaskFailed({
    message: `The template took over ${millis / 1000} seconds to render, so Runbooks stopped it.`,
  })
