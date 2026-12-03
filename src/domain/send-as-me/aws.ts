/**
 * What AwsAuth will send as the signed-in user for another block: a read, to
 * an AWS API endpoint. The runbook's author chose the request, and is trusted
 * as they are for a Command, so these rules don't name services or
 * operations. They keep the request on AWS's own endpoints and, by the
 * operation's name, to reads, so a lookup doesn't change anything by mistake.
 * The name is AWS's convention, not a guarantee.
 */
import type { HttpRequest } from "../../services/HttpRequest.ts"
import { refuse, shapeRequest, isRefused, type Refused } from "./shape.ts"

/**
 * A regional endpoint, `<service>.<region>.amazonaws.com`, of exactly three
 * labels under amazonaws.com, so a bucket's or an API Gateway's host, which
 * has another label in front, never matches. The one label allowed in front
 * is `api.`, for the services in API_PREFIXED.
 */
const REGIONAL_HOST = /^(api\.)?([a-z0-9-]+)\.([a-z]{2}(?:-gov)?-[a-z]+-\d+)\.amazonaws\.com$/

/** Services whose regional API endpoint is `api.<service>.<region>.amazonaws.com`. */
const API_PREFIXED = new Set([
  "ecr",
  "ecr-public",
  "sagemaker",
  "pricing",
  "detective",
  "mediatailor",
  "iotwireless",
])

/**
 * Endpoints whose SigV4 signing name isn't the host's service label, by that
 * label. A request signed for the wrong name gets a 403 that doesn't say why,
 * so each endpoint that differs belongs here.
 */
const SIGNING_NAMES: Readonly<Record<string, string>> = {
  email: "ses",
  "bedrock-runtime": "bedrock",
  "bedrock-agent": "bedrock",
  "bedrock-agent-runtime": "bedrock",
  appstream2: "appstream",
  cloudhsmv2: "cloudhsm",
  "aps-workspaces": "aps",
}

/** A global endpoint, `<service>.amazonaws.com`, which SigV4 signs for us-east-1. */
const GLOBAL_HOST = /^([a-z0-9-]+)\.amazonaws\.com$/
const GLOBAL_REGION = "us-east-1"

/** A GovCloud global endpoint, such as `iam.us-gov.amazonaws.com`, which SigV4 signs for us-gov-west-1. */
const GOV_GLOBAL_HOST = /^([a-z0-9-]+)\.us-gov\.amazonaws\.com$/
const GOV_GLOBAL_REGION = "us-gov-west-1"

/** Operations whose names start with these only read. */
const READ_PREFIXES = ["List", "Describe", "Get"]

/** What SigV4 needs to sign a request AwsAuth agreed to send. */
export interface AwsSigning {
  readonly service: string
  readonly region: string
}

export interface AwsSendable {
  readonly request: HttpRequest
  readonly signing: AwsSigning
}

const ALLOWED_HEADERS = ["accept", "content-type", "x-amz-target"]

/** The body types of the JSON protocols, which name their operation in X-Amz-Target. */
const JSON_TYPES = ["application/x-amz-json-1.0", "application/x-amz-json-1.1", "application/json"]
/** The body type of the Query protocol, which names its operation in an Action parameter. */
const FORM_TYPE = "application/x-www-form-urlencoded"

/**
 * Whether AwsAuth will send `request`, and if so how to sign it: for the
 * service and region its host names. The request must read, as its shape
 * shows:
 *
 * - An operation in X-Amz-Target (the JSON protocols) or in one Action
 *   parameter (the Query protocol) must start with List, Describe or Get.
 * - A request that names no operation (a REST API) must be a GET.
 */
export function awsSendable(request: HttpRequest): AwsSendable | Refused {
  const shaped = shapeRequest(request, ALLOWED_HEADERS)
  if (isRefused(shaped)) return shaped
  const { url } = shaped

  const signing = signingFor(url.hostname)
  if (!signing) {
    return refuse(
      `AwsAuth sends requests only to AWS API endpoints, such as sso.us-east-2.amazonaws.com or iam.amazonaws.com, not ${url.hostname}.`,
    )
  }

  const action = operation(shaped.request, url)
  if (action !== undefined && typeof action !== "string") return action
  if (action === undefined) {
    if (shaped.request.method !== "GET") {
      return refuse(
        `AwsAuth sends only reads. A request that names no operation in X-Amz-Target or Action must be a GET.`,
      )
    }
  } else if (!READ_PREFIXES.some((prefix) => action.startsWith(prefix))) {
    return refuse(
      `AwsAuth sends only reads, whose operation starts with ${READ_PREFIXES.join(", ")}. ${action} doesn't.`,
    )
  }
  return { request: shaped.request, signing }
}

function signingFor(host: string): AwsSigning | undefined {
  const regional = REGIONAL_HOST.exec(host)
  if (regional?.[2] && regional[3]) {
    const [, api, label, region] = regional
    if (api && !API_PREFIXED.has(label)) return undefined
    return { service: signingName(label), region }
  }
  const global = GLOBAL_HOST.exec(host)
  if (global?.[1]) return { service: signingName(global[1]), region: GLOBAL_REGION }
  const govGlobal = GOV_GLOBAL_HOST.exec(host)
  if (govGlobal?.[1]) return { service: signingName(govGlobal[1]), region: GOV_GLOBAL_REGION }
  return undefined
}

/** The name SigV4 signs for at the endpoint whose service label is `label`: a FIPS endpoint's is its service's. */
function signingName(label: string): string {
  const service = label.endsWith("-fips") ? label.slice(0, -"-fips".length) : label
  return SIGNING_NAMES[service] ?? service
}

/**
 * The operation the request names, from X-Amz-Target or its Action
 * parameters, or nothing when it names none. A body must be the type its
 * protocol reads, JSON with X-Amz-Target and a form otherwise, so no body
 * can name an operation this doesn't see.
 */
function operation(request: HttpRequest, url: URL): string | Refused | undefined {
  const target = request.headers["x-amz-target"]
  const actions = url.searchParams.getAll("Action")
  // Media types are case-insensitive, and the server reads the body by its type however it's spelled.
  const type = (request.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase()
  if (request.body && type === FORM_TYPE) {
    actions.push(...new URLSearchParams(request.body).getAll("Action"))
  }
  if (target !== undefined) {
    if (actions.length > 0) {
      return refuse(
        `A request to ${url.hostname} names its operation in X-Amz-Target or in Action, not both.`,
      )
    }
    if (request.body && !JSON_TYPES.includes(type)) {
      return refuse(
        `An X-Amz-Target request to ${url.hostname} carries a JSON body, with a Content-Type such as application/x-amz-json-1.1.`,
      )
    }
    const action = target.split(".").pop()
    if (!action) {
      return refuse(
        `A request to ${url.hostname} names its operation in the X-Amz-Target header, such as Service.ListThings.`,
      )
    }
    if (url.pathname !== "/" || url.search) {
      return refuse(`An X-Amz-Target request goes to the root path, with no query string.`)
    }
    return action
  }
  if (request.body && type !== FORM_TYPE) {
    return refuse(
      `AwsAuth sends only reads. A request to ${url.hostname} with a body names its operation in X-Amz-Target with a JSON body, or in Action with a ${FORM_TYPE} body.`,
    )
  }
  if (actions.length === 0) return undefined
  const [action, ...others] = actions
  if (!action || others.length > 0) {
    return refuse(`A request to ${url.hostname} names exactly one Action parameter.`)
  }
  // A REST API ignores an Action parameter, so one on a path would hide the real operation.
  if (url.pathname !== "/") {
    return refuse(`An Action request goes to the root path, not ${url.pathname}.`)
  }
  return action
}
