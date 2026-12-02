import { LogIn } from "lucide-react"
import { Instruction } from "@/components/mdx/_shared"
import { useTemplateContext } from "@/contexts/useRunbook"
import { resolveTemplateReferences } from "@/lib/templateUtils"
import type { AzureAuthProps } from "./types"
import { AZ_CLOUD_NAMES, isAzureCloud } from "../../../../../src/domain/azure/cloud.ts"

export function AzureAuthInstruction({
  id,
  description,
  cloud,
  tenantId,
  subscriptionId,
  requiredRoles,
  inputsId,
  autoCollapse,
}: AzureAuthProps) {
  const templateCtx = useTemplateContext(inputsId)
  const resolve = (value: string | undefined) =>
    value ? resolveTemplateReferences(value, templateCtx) : undefined

  const resolvedCloud = resolve(cloud)?.trim()
  const tenant = resolve(tenantId)
  const subscription = resolve(subscriptionId)
  const hints: { label: string; value: string }[] = []
  if (isAzureCloud(resolvedCloud) && resolvedCloud !== "public") {
    hints.push({ label: "Cloud", value: `az cloud set --name ${AZ_CLOUD_NAMES[resolvedCloud]}` })
  }
  if (tenant) hints.push({ label: "Tenant", value: tenant })
  if (subscription) hints.push({ label: "Subscription", value: subscription })
  for (const role of requiredRoles ?? []) {
    hints.push({ label: "Required role", value: `${role.role} at ${role.scope ?? "subscription"}` })
  }

  return (
    <Instruction
      id={id}
      autoCollapse={autoCollapse}
      icon={LogIn}
      title={tenant ? `Sign in to Azure in tenant \`${tenant}\`` : "Sign in to Azure"}
      description={resolve(description)}
      note={
        hints.length > 0 ? (
          <ul className="list-disc ml-5 space-y-0.5">
            {hints.map(({ label, value }) => (
              <li key={`${label}:${value}`}>
                {label}: <code className="font-mono">{value}</code>
              </li>
            ))}
          </ul>
        ) : undefined
      }
    />
  )
}
