// GMI Cloud media request queue: image, video, music and speech models behind one submit-and-poll API.
import { createWriteStream } from "node:fs"
import { mkdir, rename, rm } from "node:fs/promises"
import path from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"

export const MEDIA_BASE_URL = "https://console.gmicloud.ai/api/v1/ie/requestqueue/apikey"
export const MAX_DOWNLOAD_BYTES = 300 * 1024 * 1024

const INTERNAL = /capture|probe|ssrf|test|hunt|bypass/i
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MEDIA_INPUT_TYPES = new Set(["image", "first_frame_image", "last_frame_image", "video", "audio"])

export class MediaError extends Error {
  constructor(message, kind = "api_error", extra = {}) {
    super(scrub(message))
    this.kind = kind
    Object.assign(this, extra)
  }
}

/** Remove anything shaped like a credential from text that may reach the model, the terminal or a log. */
export function scrub(text) {
  return String(text)
    .replace(/authorization\s*[:=]\s*[^\r\n]+/gi, "Authorization: [redacted]")
    .replace(/bearer\s+[^\s"'<>]+/gi, "Bearer [redacted]")
    .replace(/\b(?:gmi_[a-z0-9_-]{8,}|sk-[a-z0-9_-]{16,})/gi, "[redacted]")
    .replace(/((?:api[_ -]?key|token|voucher)\s*[=:]\s*)[^\s,;]+/gi, "$1[redacted]")
}

export function isPublicModelId(id) {
  return typeof id === "string" && id.length > 0 && !INTERNAL.test(id) && !UUID.test(id)
}

/** A model a user can run: active and not hidden. */
export function isUsable(record) {
  return (
    isPublicModelId(record?.model) &&
    record.status === "active" &&
    record.model_metadata?.visibility !== "hidden"
  )
}

export function outputTypes(record) {
  return (record?.modalities?.output ?? []).map((item) => item?.type).filter(Boolean)
}

export function priceText(record) {
  const details = record?.pricing_details
  if (details) return typeof details === "string" ? details : JSON.stringify(details)
  const info = record?.price_info
  if (info && Number.isFinite(Number(info.price))) {
    const basis = typeof info.pricing_type === "string" && info.pricing_type ? info.pricing_type : `per ${info.unit ?? "unit"}`
    return `$${Number(info.price) / 1_000_000} ${basis}`
  }
  return "price unavailable"
}

/** The URLs of a finished job's output, in the order GMI lists them. */
export function mediaUrls(job) {
  const outcome = job?.outcome
  if (!outcome || typeof outcome !== "object") return []
  const urls = []
  for (const key of ["media_urls", "image_url", "video_url", "audio_url"]) {
    const value = outcome[key]
    for (const item of Array.isArray(value) ? value : value ? [value] : []) {
      const url = typeof item === "object" && item ? item.url : item
      if (typeof url === "string" && url && !urls.includes(url)) urls.push(url)
    }
  }
  if (!urls.length && typeof outcome.thumbnail_image_url === "string") urls.push(outcome.thumbnail_image_url)
  return urls
}

export function parameterSpecs(record) {
  return (record?.parameters ?? []).filter((item) => item && typeof item.name === "string")
}

function optionValues(spec) {
  return (spec.options ?? spec.enum ?? []).map((item) => (item && typeof item === "object" ? item.value : item))
}

/** One line per parameter: what the model needs to know before it builds a call. */
export function describeParameters(record) {
  return parameterSpecs(record).map((spec) => {
    const parts = [spec.type ?? "unknown", spec.required ? "required" : "optional"]
    const options = optionValues(spec)
    if (options.length) parts.push(`one of ${options.map(String).join(", ")}`)
    if (spec.min_value !== undefined || spec.max_value !== undefined) parts.push(`range ${spec.min_value ?? ""}..${spec.max_value ?? ""}`)
    if (spec.default_value !== undefined && spec.default_value !== "") parts.push(`default ${JSON.stringify(spec.default_value)}`)
    const description = String(spec.description ?? "").replace(/\s+/g, " ").trim().slice(0, 240)
    return `- ${spec.name} (${parts.join(", ")})${description ? `: ${description}` : ""}`
  })
}

/** Problems with a parameter set, checked against the model's own schema before any money is spent. */
export function validateParameters(record, input) {
  const problems = []
  if (!input || typeof input !== "object" || Array.isArray(input)) return ["parameters must be an object"]
  const specs = new Map(parameterSpecs(record).map((spec) => [spec.name, spec]))
  for (const name of Object.keys(input)) {
    if (!specs.has(name)) problems.push(`unknown parameter "${name}"`)
  }
  for (const [name, spec] of specs) {
    const value = input[name]
    if (value === undefined || value === null || value === "") {
      if (spec.required) problems.push(`missing required parameter "${name}"`)
      continue
    }
    const type = spec.type
    if (type === "enum") {
      const options = optionValues(spec)
      if (options.length && !options.some((option) => String(option) === String(value))) {
        problems.push(`"${name}" must be one of ${options.map(String).join(", ")}`)
      }
    } else if (type === "integer" || type === "float" || type === "number") {
      const number = typeof value === "number" ? value : Number.NaN
      if (!Number.isFinite(number) || (type === "integer" && !Number.isInteger(number))) {
        problems.push(`"${name}" must be ${type === "integer" ? "an integer" : "a number"}`)
      } else if (
        (spec.min_value !== undefined && number < spec.min_value) ||
        (spec.max_value !== undefined && number > spec.max_value)
      ) {
        problems.push(`"${name}" must be between ${spec.min_value ?? "-inf"} and ${spec.max_value ?? "inf"}`)
      }
    } else if (type === "boolean") {
      if (typeof value !== "boolean") problems.push(`"${name}" must be true or false`)
    } else if (type === "string" || type === "text") {
      if (typeof value !== "string") problems.push(`"${name}" must be a string`)
    } else if (MEDIA_INPUT_TYPES.has(type)) {
      const urls = Array.isArray(value) ? value : [value]
      if (!urls.length || urls.some((item) => typeof item !== "string" || !/^https?:\/\//i.test(item))) {
        problems.push(`"${name}" must be a public http or https URL or a list of them (GMI does not accept local files)`)
      } else if (Array.isArray(value) && spec.max_value !== undefined && value.length > spec.max_value) {
        problems.push(`"${name}" takes at most ${spec.max_value} URLs`)
      }
    }
  }
  return problems
}

/** HTTPS only. Never an address on the local machine or a private network. */
export function assertDownloadUrl(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new MediaError("GMI returned a media link that is not a URL.", "bad_url")
  }
  const host = url.hostname.toLowerCase()
  const literal = /^[\d.]+$/.test(host) || host.includes(":")
  if (
    url.protocol !== "https:" ||
    literal ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw new MediaError(`Refusing to download from ${url.protocol}//${host}: only public https hosts are allowed.`, "bad_url")
  }
  return url
}

const TYPE_EXTENSIONS = {
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/flac": ".flac",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
}

const sleepFor = (ms, signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true })
  })

export function createClient({ apiKey, baseURL = MEDIA_BASE_URL, fetchImpl = fetch, sleep = sleepFor, now = Date.now }) {
  const root = baseURL.replace(/\/+$/, "")

  async function request(method, route, { body, timeoutMs = 30_000, signal, model } = {}) {
    const key = await apiKey()
    if (!key) throw new MediaError("No GMI API key. Set GMICLOUD_API_KEY or sign in to the gmicloud provider.", "missing_credentials")
    const signals = [AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]
    let response
    try {
      response = await fetchImpl(`${root}/${route}`, {
        method,
        headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.any(signals),
      })
    } catch (error) {
      if (signal?.aborted) throw new MediaError("Stopped before GMI replied.", "cancelled")
      throw new MediaError(
        error?.name === "TimeoutError" ? "GMI did not answer in time." : "Could not reach GMI.",
        "network",
      )
    }
    let data = {}
    try {
      data = await response.json()
    } catch {
      // an empty or non-JSON body is handled by the status check below
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) data = {}
    if (!response.ok) {
      const detail = scrub(String(data.error ?? data.message ?? "no detail").replaceAll(key, "[redacted]"))
      if (response.status === 401 || response.status === 403) {
        throw new MediaError("GMI rejected the API key. Check that it is valid and allowed to use media models.", "auth")
      }
      if (response.status === 429) {
        throw new MediaError(`GMI rate limit reached for ${model ?? route}. Wait or choose another model. ${detail}`, "rate_limit")
      }
      throw new MediaError(
        `GMI returned HTTP ${response.status}: ${detail}`,
        response.status >= 400 && response.status < 500 ? "invalid_request" : "api_error",
      )
    }
    return data
  }

  const client = {
    async listModelIds() {
      const data = await request("GET", "models")
      return (Array.isArray(data.model_ids) ? data.model_ids : []).filter(isPublicModelId)
    },

    async getModel(id) {
      const data = await request("GET", `models/${encodeURIComponent(id)}`)
      const record = data.data ?? data
      if (!record || typeof record !== "object" || !record.model) {
        throw new MediaError(`GMI has no model "${id}".`, "invalid_request")
      }
      return record
    },

    async listJobs(limit = 10) {
      const data = await request("GET", `requests?limit=${Math.max(1, Math.min(50, limit))}`)
      return Array.isArray(data.requests) ? data.requests.filter((item) => item && typeof item === "object") : []
    },

    async getJob(id) {
      return request("GET", `requests/${encodeURIComponent(id)}`)
    },

    /**
     * Submit a job. The submit call can outlast its timeout while GMI still creates and bills the job. So after a
     * network failure the account's recent jobs are searched before the error is reported.
     */
    async submit(model, payload, { timeoutMs = 120_000, signal } = {}) {
      let data
      try {
        data = await request("POST", "requests", { body: { model, payload }, timeoutMs, signal, model })
      } catch (error) {
        if (error?.kind !== "network") throw error
        const found = await client.findSubmitted(model, payload).catch(() => undefined)
        if (!found) {
          throw new MediaError(
            "GMI did not confirm the submit. The job may still have been created and billed: run gmicloud_media_job with no id to list recent jobs before submitting again.",
            "unconfirmed",
          )
        }
        data = found
      }
      const requestId = data.request_id ?? data.id
      if (!requestId) throw new MediaError("GMI returned no request id.", "empty_response")
      return { ...data, request_id: requestId }
    },

    async findSubmitted(model, payload, maxAgeSeconds = 600) {
      const rows = await client.listJobs(20)
      const seconds = now() / 1000
      const same = JSON.stringify(payload)
      return rows
        .filter(
          (row) =>
            row.model === model &&
            JSON.stringify(row.payload) === same &&
            !["failed", "error", "cancelled"].includes(String(row.status).toLowerCase()) &&
            (typeof row.created_at !== "number" || seconds - row.created_at <= maxAgeSeconds),
        )
        .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))[0]
    },

    /** Poll until the job finishes, fails, the deadline passes or the call is stopped. */
    async wait(requestId, { timeoutMs = 300_000, signal, onStatus } = {}) {
      const deadline = now() + timeoutMs
      let delay = 1000
      for (;;) {
        const job = await client.getJob(requestId)
        const status = String(job.status ?? "").toLowerCase()
        onStatus?.(status)
        if (["failed", "error", "cancelled"].includes(status)) {
          throw new MediaError(`GMI job ${requestId} ${status}: ${job.error ?? job.message ?? "no detail"}`, "failed", { requestId })
        }
        if (status === "success" || status === "completed") {
          if (!mediaUrls(job).length) throw new MediaError(`GMI job ${requestId} finished with no media link.`, "empty_response", { requestId })
          return { ...job, request_id: requestId }
        }
        if (signal?.aborted) throw new MediaError(`Stopped while job ${requestId} was ${status || "running"}. It keeps running and is still billed.`, "cancelled", { requestId })
        if (now() + delay > deadline) {
          throw new MediaError(`Job ${requestId} is still ${status || "running"} after ${Math.round(timeoutMs / 1000)} s. It keeps running: call gmicloud_media_job with this id later.`, "timeout", { requestId })
        }
        await sleep(delay, signal)
        delay = Math.min(5000, Math.round(delay * 1.5))
      }
    },
  }

  // getJob retries a transient failure twice: polling is read-only, so it is safe to repeat.
  const getJob = client.getJob
  client.getJob = async (id) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await getJob(id)
      } catch (error) {
        if (attempt >= 2 || !["network", "api_error"].includes(error?.kind)) throw error
        await sleep(500)
      }
    }
  }
  return client
}

/** Download one https URL into `directory`, without the API key, under a size cap. Returns the file path. */
export async function download(urlText, directory, baseName, { fetchImpl = fetch, maxBytes = MAX_DOWNLOAD_BYTES, signal } = {}) {
  const url = assertDownloadUrl(urlText)
  const response = await fetchImpl(url, { redirect: "follow", signal: AbortSignal.any([AbortSignal.timeout(300_000), ...(signal ? [signal] : [])]) })
  if (!response.ok || !response.body) throw new MediaError(`Download failed with HTTP ${response.status}.`, "download")
  assertDownloadUrl(response.url || url.href)
  const length = Number(response.headers.get("content-length"))
  if (Number.isFinite(length) && length > maxBytes) throw new MediaError("The file is larger than the download limit.", "download")
  const type = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase()
  const extension = path.extname(url.pathname).toLowerCase().match(/^\.[a-z0-9]{2,5}$/)?.[0] ?? TYPE_EXTENSIONS[type] ?? ".bin"
  await mkdir(directory, { recursive: true })
  const target = path.join(directory, `${baseName}${extension}`)
  const partial = `${target}.part`
  let size = 0
  const counter = async function* (source) {
    for await (const chunk of source) {
      size += chunk.length
      if (size > maxBytes) throw new MediaError("The file is larger than the download limit.", "download")
      yield chunk
    }
  }
  try {
    await pipeline(Readable.fromWeb(response.body), counter, createWriteStream(partial, { mode: 0o644 }))
    await rename(partial, target)
  } catch (error) {
    await rm(partial, { force: true })
    throw error
  }
  return { file: target, bytes: size }
}

export function safeName(text) {
  return String(text).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 80) || "media"
}
