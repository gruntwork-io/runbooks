import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { awsAuth, request } from "./block.ts"

/** Today's AwsAuth regions, each code with its name, in the order today's picker lists them. */
const TODAYS_REGIONS: ReadonlyArray<readonly [code: string, name: string]> = [
  ["us-east-1", "US East (N. Virginia)"],
  ["us-east-2", "US East (Ohio)"],
  ["us-west-1", "US West (N. California)"],
  ["us-west-2", "US West (Oregon)"],
  ["us-gov-east-1", "AWS GovCloud (US-East)"],
  ["us-gov-west-1", "AWS GovCloud (US-West)"],
  ["af-south-1", "Africa (Cape Town)"],
  ["ap-east-1", "Asia Pacific (Hong Kong)"],
  ["ap-east-2", "Asia Pacific (Taipei)"],
  ["ap-south-1", "Asia Pacific (Mumbai)"],
  ["ap-south-2", "Asia Pacific (Hyderabad)"],
  ["ap-southeast-1", "Asia Pacific (Singapore)"],
  ["ap-southeast-2", "Asia Pacific (Sydney)"],
  ["ap-southeast-3", "Asia Pacific (Jakarta)"],
  ["ap-southeast-4", "Asia Pacific (Melbourne)"],
  ["ap-southeast-5", "Asia Pacific (Malaysia)"],
  ["ap-southeast-6", "Asia Pacific (New Zealand)"],
  ["ap-southeast-7", "Asia Pacific (Thailand)"],
  ["ap-northeast-1", "Asia Pacific (Tokyo)"],
  ["ap-northeast-2", "Asia Pacific (Seoul)"],
  ["ap-northeast-3", "Asia Pacific (Osaka)"],
  ["ca-central-1", "Canada (Central)"],
  ["ca-west-1", "Canada West (Calgary)"],
  ["eu-central-1", "Europe (Frankfurt)"],
  ["eu-central-2", "Europe (Zurich)"],
  ["eu-west-1", "Europe (Ireland)"],
  ["eu-west-2", "Europe (London)"],
  ["eu-west-3", "Europe (Paris)"],
  ["eu-south-1", "Europe (Milan)"],
  ["eu-south-2", "Europe (Spain)"],
  ["eu-north-1", "Europe (Stockholm)"],
  ["il-central-1", "Israel (Tel Aviv)"],
  ["mx-central-1", "Mexico (Central)"],
  ["me-south-1", "Middle East (Bahrain)"],
  ["me-central-1", "Middle East (UAE)"],
  ["sa-east-1", "South America (São Paulo)"],
]

describe("AwsAuth's regions", () => {
  it("are today's list: each code with its name, in today's order, on all three tabs", () => {
    const looks = request(
      Schema.decodeUnknownSync(awsAuth.props)({ title: "Sign in to AWS" }),
    ).methodLooks
    const lists = Object.entries(looks ?? {}).map(([method, look]) => ({
      method,
      regions: look.fields?.["defaultRegion"]?.picker?.choices.map(({ value, label }) => [
        value,
        label,
      ]),
    }))
    expect(lists).toEqual(
      ["credentials", "sso", "profile"].map((method) => ({
        method,
        regions: TODAYS_REGIONS.map(([code, name]) => [code, name]),
      })),
    )
  })
})
