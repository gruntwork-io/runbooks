import { Fragment } from "react"
import { markedOneLine } from "@runbooks/core/protocol"
import { ScriptText } from "../scriptText.tsx"

const RIGHT_TO_LEFT = /[\p{sc=Arab}\p{sc=Hebr}\p{sc=Syrc}\p{sc=Thaa}\p{sc=Nkoo}\p{sc=Adlm}]/u

export function CardPath({ path }: { readonly path: string }) {
  return (
    <span
      className="files-card-path files-card-cut"
      data-testid="files-card-path"
      title={markedOneLine(path)}
    >
      <bdi dir="ltr">
        {RIGHT_TO_LEFT.test(path) ? (
          path.split("/").map((name, at, names) => (
            <Fragment key={names.slice(0, at + 1).join("/")}>
              {at === 0 ? null : "/"}
              <bdi>
                <ScriptText text={name} oneLine />
              </bdi>
            </Fragment>
          ))
        ) : (
          <ScriptText text={path} oneLine />
        )}
      </bdi>
    </span>
  )
}
