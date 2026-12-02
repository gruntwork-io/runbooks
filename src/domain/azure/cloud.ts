/** An Azure cloud, spelled as ARM_ENVIRONMENT takes it. */
export type AzureCloud = "public" | "usgovernment"

/** The name `az cloud set --name` takes for each cloud. */
export const AZ_CLOUD_NAMES: Record<AzureCloud, string> = {
  public: "AzureCloud",
  usgovernment: "AzureUSGovernment",
}

export const AZURE_CLOUDS = Object.keys(AZ_CLOUD_NAMES) as AzureCloud[]

export const isAzureCloud = (value: unknown): value is AzureCloud =>
  typeof value === "string" && Object.hasOwn(AZ_CLOUD_NAMES, value)

/** The cloud az calls `azName`, if it is one Runbooks supports. */
export const cloudOfAzName = (azName: string): AzureCloud | undefined =>
  AZURE_CLOUDS.find((cloud) => AZ_CLOUD_NAMES[cloud] === azName)
