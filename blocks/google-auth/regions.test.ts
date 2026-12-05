import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { googleAuth, request } from "./block.ts"

/** Today's GoogleAuth regions, each code with its name, in the order today's picker lists them. */
const TODAYS_REGIONS: ReadonlyArray<readonly [code: string, name: string]> = [
  ["us-central1", "Iowa"],
  ["us-east1", "South Carolina"],
  ["us-east4", "Northern Virginia"],
  ["us-east5", "Columbus, Ohio"],
  ["us-south1", "Dallas, Texas"],
  ["us-west1", "Oregon"],
  ["us-west2", "Los Angeles"],
  ["us-west3", "Salt Lake City"],
  ["us-west4", "Las Vegas"],
  ["northamerica-northeast1", "Montréal"],
  ["northamerica-northeast2", "Toronto"],
  ["northamerica-south1", "Querétaro, Mexico"],
  ["southamerica-east1", "São Paulo"],
  ["southamerica-west1", "Santiago"],
  ["europe-central2", "Warsaw"],
  ["europe-north1", "Hamina, Finland"],
  ["europe-north2", "Stockholm"],
  ["europe-southwest1", "Madrid"],
  ["europe-west1", "Belgium"],
  ["europe-west2", "London"],
  ["europe-west3", "Frankfurt"],
  ["europe-west4", "Netherlands"],
  ["europe-west6", "Zurich"],
  ["europe-west8", "Milan"],
  ["europe-west9", "Paris"],
  ["europe-west10", "Berlin"],
  ["europe-west12", "Turin"],
  ["me-central1", "Doha, Qatar"],
  ["me-central2", "Dammam, Saudi Arabia"],
  ["me-west1", "Tel Aviv, Israel"],
  ["africa-south1", "Johannesburg"],
  ["asia-east1", "Taiwan"],
  ["asia-east2", "Hong Kong"],
  ["asia-northeast1", "Tokyo"],
  ["asia-northeast2", "Osaka"],
  ["asia-northeast3", "Seoul"],
  ["asia-south1", "Mumbai"],
  ["asia-south2", "Delhi"],
  ["asia-southeast1", "Singapore"],
  ["asia-southeast2", "Jakarta"],
  ["australia-southeast1", "Sydney"],
  ["australia-southeast2", "Melbourne"],
]

describe("GoogleAuth's regions", () => {
  it("are today's list: each code with its name, in today's order, on all three tabs", () => {
    const looks = request(
      Schema.decodeUnknownSync(googleAuth.props)({ title: "Sign in to Google Cloud" }),
    ).methodLooks
    const lists = Object.entries(looks ?? {}).map(([method, look]) => ({
      method,
      regions: look.fields?.["defaultRegion"]?.picker?.choices.map(({ value, label }) => [
        value,
        label,
      ]),
    }))
    expect(lists).toEqual(
      ["service_account", "oauth", "gcloud"].map((method) => ({
        method,
        regions: TODAYS_REGIONS.map(([code, name]) => [code, name]),
      })),
    )
  })
})
