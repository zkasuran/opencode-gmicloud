// The four media tools. They spend GMI credits, so they exist only when the plugin option `media` is true.
import path from "node:path"
import {
  MediaError,
  createClient,
  describeParameters,
  download,
  isUsable,
  mediaUrls,
  outputTypes,
  priceText,
  safeName,
  validateParameters,
} from "./media.js"

export const PERMISSION_ACTION = "gmicloud_media"
const OUTPUT_DIR = "gmicloud-media"
const MODEL_LIST_CACHE_MS = 10 * 60 * 1000

const text = (value) => ({ content: value })

/** Parse the plugin options the user may set. */
export function readOptions(options = {}) {
  return {
    media: options.media === true,
    confirm: options.confirm === "never" ? "never" : "always",
    baseURL: typeof options.mediaBaseURL === "string" ? options.mediaBaseURL : undefined,
    maxWaitSeconds: Math.min(1800, Math.max(30, Number(options.maxWaitSeconds) || 600)),
  }
}

export function createTools({ client, directory, maxWaitSeconds, permission, fetchImpl = fetch }) {
  let ids
  let idsAt = 0
  async function modelIds() {
    if (!ids || Date.now() - idsAt > MODEL_LIST_CACHE_MS) {
      ids = await client.listModelIds()
      idsAt = Date.now()
    }
    return ids
  }

  async function mapLimit(items, limit, run) {
    const results = new Array(items.length)
    let next = 0
    await Promise.all(
      Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
          const index = next++
          results[index] = await run(items[index]).catch(() => undefined)
        }
      }),
    )
    return results
  }

  async function saveOutputs(job, signal) {
    const saved = []
    const urls = mediaUrls(job)
    const folder = path.join(directory, OUTPUT_DIR)
    for (const [index, url] of urls.entries()) {
      const name = `${safeName(job.model ?? "media")}-${String(job.request_id).slice(0, 8)}${urls.length > 1 ? `-${index + 1}` : ""}`
      saved.push(await download(url, folder, name, { fetchImpl, signal }))
    }
    return saved.map((item) => ({ ...item, relative: path.relative(directory, item.file) }))
  }

  const models = {
    name: "gmicloud_media_models",
    description:
      "Find GMI Cloud image, video, music and speech models by name. Returns each match's output type, status and price. Use gmicloud_media_model for one model's parameters.",
    input: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words that appear in the model id, such as kling, seedream, minimax-music or tts." },
        type: { type: "string", enum: ["image", "video", "audio"], description: "Keep only models with this output." },
        limit: { type: "integer", minimum: 1, maximum: 25, description: "How many matches to describe. Default 10." },
      },
      additionalProperties: false,
    },
    options: { permission: PERMISSION_ACTION },
    async execute(input) {
      const all = await modelIds()
      const words = String(input.query ?? "").toLowerCase().split(/\s+/).filter(Boolean)
      const matches = all.filter((id) => words.every((word) => id.toLowerCase().includes(word)))
      if (!words.length && !input.type) {
        return text(
          `GMI serves ${all.length} media model ids. Search by name with the query argument. Examples from the list:\n${all.slice(0, 40).join("\n")}`,
        )
      }
      const limit = Math.min(25, Math.max(1, Math.trunc(input.limit ?? 10)))
      const candidates = input.type && !words.length ? all : matches
      const rows = []
      let looked = 0
      for (let start = 0; start < candidates.length && rows.length < limit && looked < 120; start += 8) {
        const batch = candidates.slice(start, start + 8)
        looked += batch.length
        const records = await mapLimit(batch, 8, (id) => client.getModel(id))
        for (const record of records) {
          if (!record || !isUsable(record)) continue
          const outputs = outputTypes(record)
          if (input.type && !outputs.includes(input.type)) continue
          rows.push(`${record.model}  output: ${outputs.join("+") || "unknown"}  price: ${priceText(record)}`)
          if (rows.length >= limit) break
        }
      }
      if (!rows.length) return text(`No usable media model matched${words.length ? ` "${words.join(" ")}"` : ""}.`)
      const more = candidates.length > looked ? `\nThere are more candidates. Narrow the query to see them.` : ""
      return text(`${rows.join("\n")}${more}`)
    },
  }

  const model = {
    name: "gmicloud_media_model",
    description:
      "Show one GMI Cloud media model: price, what it outputs and every parameter with its type, limits and options. Read this before gmicloud_media_generate.",
    input: {
      type: "object",
      properties: { model: { type: "string", description: "A model id from gmicloud_media_models." } },
      required: ["model"],
      additionalProperties: false,
    },
    options: { permission: PERMISSION_ACTION },
    async execute(input) {
      const record = await client.getModel(input.model)
      return text(
        [
          `${record.model}: ${record.brief_description ?? record.display_name ?? ""}`.trim(),
          `status: ${record.status}  output: ${outputTypes(record).join("+") || "unknown"}`,
          `price: ${priceText(record)}`,
          "parameters:",
          ...describeParameters(record),
          "Image, video and audio inputs must be public http or https URLs.",
        ].join("\n"),
      )
    },
  }

  const generate = {
    name: "gmicloud_media_generate",
    description:
      "Generate an image, video, song or speech clip with a GMI Cloud media model and save it in the project under gmicloud-media/. This spends GMI credits. Call gmicloud_media_model first and pass parameters exactly as that schema lists them.",
    input: {
      type: "object",
      properties: {
        model: { type: "string", description: "A model id from gmicloud_media_models." },
        parameters: { type: "object", description: "The model's parameters by name, for example {\"prompt\": \"...\"}." },
        timeoutSeconds: { type: "integer", minimum: 30, maximum: 1800, description: "How long to wait for the result. Default 300." },
      },
      required: ["model", "parameters"],
      additionalProperties: false,
    },
    options: { permission: PERMISSION_ACTION },
    async execute(input, context) {
      const record = await client.getModel(input.model)
      if (!isUsable(record)) throw new MediaError(`Model ${input.model} is not available to run.`, "invalid_request")
      const problems = validateParameters(record, input.parameters)
      if (problems.length) {
        throw new MediaError(`Not submitted, nothing was spent. Fix these and call again:\n${problems.map((item) => `- ${item}`).join("\n")}`, "invalid_request")
      }
      const price = priceText(record)
      await permission.assert({
        sessionID: context.sessionID,
        agent: context.agent,
        source: { type: "tool", messageID: context.messageID, id: context.id },
        action: PERMISSION_ACTION,
        resources: [record.model],
        metadata: { model: record.model, price, parameters: input.parameters },
      })
      const signal = context.signal
      const submitted = await client.submit(record.model, input.parameters, { signal })
      const waitMs = Math.min(maxWaitSeconds, input.timeoutSeconds ?? 300) * 1000
      const job = await client.wait(submitted.request_id, {
        timeoutMs: waitMs,
        signal,
        onStatus: (status) => void context.progress?.({ status, requestId: submitted.request_id })?.catch?.(() => {}),
      })
      const files = await saveOutputs({ ...job, model: record.model }, signal)
      return {
        content: `Saved ${files.map((item) => `${item.relative} (${item.bytes} bytes)`).join(", ")}.\nModel: ${record.model}  price: ${price}  request: ${job.request_id}`,
        metadata: { model: record.model, requestId: job.request_id, files: files.map((item) => item.relative), price },
      }
    },
  }

  const job = {
    name: "gmicloud_media_job",
    description:
      "Check a GMI Cloud media job and save its output once it is done. Without a request id, lists the 10 most recent jobs. Use it after a timeout instead of submitting again, because an unfinished job is still billed.",
    input: {
      type: "object",
      properties: { requestId: { type: "string", description: "The request id from gmicloud_media_generate." } },
      additionalProperties: false,
    },
    options: { permission: PERMISSION_ACTION },
    async execute(input, context) {
      if (!input.requestId) {
        const rows = await client.listJobs(10)
        if (!rows.length) return text("No recent media jobs.")
        return text(rows.map((row) => `${row.request_id ?? row.id}  ${row.model}  ${row.status}`).join("\n"))
      }
      const data = await client.getJob(input.requestId)
      const status = String(data.status ?? "").toLowerCase()
      if (["failed", "error", "cancelled"].includes(status)) {
        throw new MediaError(`Job ${input.requestId} ${status}: ${data.error ?? data.message ?? "no detail"}`, "failed")
      }
      if (!["success", "completed"].includes(status) || !mediaUrls(data).length) return text(`Job ${input.requestId} is ${status || "unknown"}. Check again shortly.`)
      const files = await saveOutputs({ ...data, request_id: input.requestId }, context.signal)
      return {
        content: `Saved ${files.map((item) => `${item.relative} (${item.bytes} bytes)`).join(", ")}.`,
        metadata: { requestId: input.requestId, files: files.map((item) => item.relative) },
      }
    },
  }

  return [models, model, generate, job]
}

/** Register the tools and the rule that makes every billed call ask first. Returns a cleanup function. */
export async function registerMedia(ctx, apiKey, settings) {
  const client = createClient({ apiKey, baseURL: settings.baseURL })
  const tools = createTools({
    client,
    directory: ctx.location.directory,
    maxWaitSeconds: settings.maxWaitSeconds,
    permission: ctx.permission,
  })
  const toolRegistration = await ctx.tool.transform((editor) => {
    for (const tool of tools) editor.add(tool)
  })
  // The default for an unlisted action is allow. A tool that spends money should ask, unless the user opted out.
  const permissionRegistration =
    settings.confirm === "never"
      ? undefined
      : await ctx.permission.hook("evaluate", (event) => {
          if (event.action === PERMISSION_ACTION && event.effect === "allow") {
            event.effect = "ask"
            event.message = "This call spends GMI Cloud credits."
          }
        })
  return async () => {
    await toolRegistration?.dispose?.()
    await permissionRegistration?.dispose?.()
  }
}
