import type { FieldPicker } from "@runbooks/blocks-core/contract"

/** Today's AwsAuth regions (DefaultRegionPicker.tsx), each code beside its name, in its order. */
export const AWS_REGIONS = [
  // United States
  { value: "us-east-1", label: "US East (N. Virginia)" },
  { value: "us-east-2", label: "US East (Ohio)" },
  { value: "us-west-1", label: "US West (N. California)" },
  { value: "us-west-2", label: "US West (Oregon)" },
  // AWS GovCloud (US)
  { value: "us-gov-east-1", label: "AWS GovCloud (US-East)" },
  { value: "us-gov-west-1", label: "AWS GovCloud (US-West)" },
  // Africa
  { value: "af-south-1", label: "Africa (Cape Town)" },
  // Asia Pacific
  { value: "ap-east-1", label: "Asia Pacific (Hong Kong)" },
  { value: "ap-east-2", label: "Asia Pacific (Taipei)" },
  { value: "ap-south-1", label: "Asia Pacific (Mumbai)" },
  { value: "ap-south-2", label: "Asia Pacific (Hyderabad)" },
  { value: "ap-southeast-1", label: "Asia Pacific (Singapore)" },
  { value: "ap-southeast-2", label: "Asia Pacific (Sydney)" },
  { value: "ap-southeast-3", label: "Asia Pacific (Jakarta)" },
  { value: "ap-southeast-4", label: "Asia Pacific (Melbourne)" },
  { value: "ap-southeast-5", label: "Asia Pacific (Malaysia)" },
  { value: "ap-southeast-6", label: "Asia Pacific (New Zealand)" },
  { value: "ap-southeast-7", label: "Asia Pacific (Thailand)" },
  { value: "ap-northeast-1", label: "Asia Pacific (Tokyo)" },
  { value: "ap-northeast-2", label: "Asia Pacific (Seoul)" },
  { value: "ap-northeast-3", label: "Asia Pacific (Osaka)" },
  // Canada
  { value: "ca-central-1", label: "Canada (Central)" },
  { value: "ca-west-1", label: "Canada West (Calgary)" },
  // Europe
  { value: "eu-central-1", label: "Europe (Frankfurt)" },
  { value: "eu-central-2", label: "Europe (Zurich)" },
  { value: "eu-west-1", label: "Europe (Ireland)" },
  { value: "eu-west-2", label: "Europe (London)" },
  { value: "eu-west-3", label: "Europe (Paris)" },
  { value: "eu-south-1", label: "Europe (Milan)" },
  { value: "eu-south-2", label: "Europe (Spain)" },
  { value: "eu-north-1", label: "Europe (Stockholm)" },
  // Israel
  { value: "il-central-1", label: "Israel (Tel Aviv)" },
  // Mexico
  { value: "mx-central-1", label: "Mexico (Central)" },
  // Middle East
  { value: "me-south-1", label: "Middle East (Bahrain)" },
  { value: "me-central-1", label: "Middle East (UAE)" },
  // South America
  { value: "sa-east-1", label: "South America (São Paulo)" },
] as const satisfies FieldPicker["choices"]
