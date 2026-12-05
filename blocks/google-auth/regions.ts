import type { FieldPicker } from "@runbooks/blocks-core/contract"

/** Today's GoogleAuth regions (RegionPicker.tsx), each code beside its name, in its order. */
export const GOOGLE_REGIONS = [
  // North America: United States
  { value: "us-central1", label: "Iowa" },
  { value: "us-east1", label: "South Carolina" },
  { value: "us-east4", label: "Northern Virginia" },
  { value: "us-east5", label: "Columbus, Ohio" },
  { value: "us-south1", label: "Dallas, Texas" },
  { value: "us-west1", label: "Oregon" },
  { value: "us-west2", label: "Los Angeles" },
  { value: "us-west3", label: "Salt Lake City" },
  { value: "us-west4", label: "Las Vegas" },
  // North America: Canada and Mexico
  { value: "northamerica-northeast1", label: "Montréal" },
  { value: "northamerica-northeast2", label: "Toronto" },
  { value: "northamerica-south1", label: "Querétaro, Mexico" },
  // South America
  { value: "southamerica-east1", label: "São Paulo" },
  { value: "southamerica-west1", label: "Santiago" },
  // Europe
  { value: "europe-central2", label: "Warsaw" },
  { value: "europe-north1", label: "Hamina, Finland" },
  { value: "europe-north2", label: "Stockholm" },
  { value: "europe-southwest1", label: "Madrid" },
  { value: "europe-west1", label: "Belgium" },
  { value: "europe-west2", label: "London" },
  { value: "europe-west3", label: "Frankfurt" },
  { value: "europe-west4", label: "Netherlands" },
  { value: "europe-west6", label: "Zurich" },
  { value: "europe-west8", label: "Milan" },
  { value: "europe-west9", label: "Paris" },
  { value: "europe-west10", label: "Berlin" },
  { value: "europe-west12", label: "Turin" },
  // Middle East
  { value: "me-central1", label: "Doha, Qatar" },
  { value: "me-central2", label: "Dammam, Saudi Arabia" },
  { value: "me-west1", label: "Tel Aviv, Israel" },
  // Africa
  { value: "africa-south1", label: "Johannesburg" },
  // Asia
  { value: "asia-east1", label: "Taiwan" },
  { value: "asia-east2", label: "Hong Kong" },
  { value: "asia-northeast1", label: "Tokyo" },
  { value: "asia-northeast2", label: "Osaka" },
  { value: "asia-northeast3", label: "Seoul" },
  { value: "asia-south1", label: "Mumbai" },
  { value: "asia-south2", label: "Delhi" },
  { value: "asia-southeast1", label: "Singapore" },
  { value: "asia-southeast2", label: "Jakarta" },
  // Australia
  { value: "australia-southeast1", label: "Sydney" },
  { value: "australia-southeast2", label: "Melbourne" },
] as const satisfies FieldPicker["choices"]
