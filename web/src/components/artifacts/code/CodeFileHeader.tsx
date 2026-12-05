import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Copy, Check } from "lucide-react"
import { useCopyToClipboard } from "@/hooks/useCopyToClipboard"

export interface CodeFileHeaderProps {
  filePath: string
  code?: string // Code content for copy functionality
  showCopyCodeButton?: boolean
  showCopyPathButton?: boolean
  className?: string
}

export const CodeFileHeader = ({
  filePath,
  code,
  showCopyCodeButton = true,
  showCopyPathButton = true,
  className = "",
}: CodeFileHeaderProps) => {
  const { didCopy: copiedCode, copy: doCopyCode } = useCopyToClipboard(2000)
  const { didCopy: copiedPath, copy: doCopyPath } = useCopyToClipboard(2000)

  const handleCopyCode = () => {
    if (code) void doCopyCode(code)
  }
  const handleCopyPath = () => void doCopyPath(filePath)

  return (
    <div
      className={`text-xs text-panel-muted-foreground border border-border px-2 -mb-2 font-sans h-8 bg-panel flex items-center justify-between ${className}`}
    >
      <div className="flex items-center gap-2">
        <div>{filePath}</div>
        {showCopyPathButton && (
          <Tooltip delayDuration={350}>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                onClick={handleCopyPath}
                className="h-5 w-5 text-muted-foreground hover:cursor-pointer shadow-none"
              >
                {copiedPath ? (
                  <Check className="h-2 w-2 text-muted-foreground" />
                ) : (
                  <Copy className="h-4 w-4" />
                )}
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              <p>{copiedPath ? "Copied!" : "Copy local path"}</p>
            </TooltipContent>
          </Tooltip>
        )}
      </div>

      <div className="flex gap-2">
        {showCopyCodeButton && (
          <Tooltip delayDuration={350}>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                onClick={handleCopyCode}
                className="h-5 w-5 text-muted-foreground hover:cursor-pointer"
              >
                {copiedCode ? (
                  <Check className="h-2 w-2 text-muted-foreground" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              <p>{copiedCode ? "Copied!" : "Copy raw file"}</p>
            </TooltipContent>
          </Tooltip>
        )}
      </div>
    </div>
  )
}
