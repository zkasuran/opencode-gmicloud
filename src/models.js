// The live GMI Cloud model list, turned into OpenCode model definitions.
export const DEFAULT_BASE_URL = "https://api.gmi-serving.com/v1"
const FETCH_TIMEOUT_MS = 5000
const DEFAULT_OUTPUT = 32_000

/** GET {baseURL}/models with the user's key. Returns the tolerant list. Returns undefined when GMI cannot be read. */
export async function fetchModels(baseURL, apiKey, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(`${baseURL.replace(/\/+$/, "")}/models`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (!response.ok) return undefined
    const body = await response.json()
    if (!Array.isArray(body?.data)) return undefined
    return body.data.filter((item) => item && typeof item.id === "string" && item.id)
  } catch {
    return undefined
  }
}

function perMillion(value) {
  const parsed = Number(value) * 1_000_000
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 1e6) / 1e6 : undefined
}

function whole(value, fallback) {
  const parsed = Math.trunc(Number(value))
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

function modalities(value, fallback) {
  return Array.isArray(value) && value.length && value.every((item) => typeof item === "string") ? value : fallback
}

/**
 * One OpenCode model per live GMI model. A model the catalog already knows keeps what the catalog knows (family,
 * capabilities, reasoning variants, settings) and takes GMI's live id, name, context window and prices. A model the
 * catalog lacks gets conservative defaults: GMI's list says nothing about tool calling or reasoning.
 * A catalog model GMI no longer serves is not in the result.
 */
export function deriveModels(providerID, remote, existing) {
  const templates = new Map([...existing].map((model) => [model.modelID.toLowerCase(), model]))
  return remote.map((item) => {
    const template = templates.get(item.id.toLowerCase())
    const context = whole(item.context_length, template?.limit.context ?? 200_000)
    const cost = {
      ...(template?.cost[0] ?? { input: 0, output: 0, cache: { read: 0, write: 0 } }),
      input: perMillion(item.pricing?.prompt) ?? template?.cost[0]?.input ?? 0,
      output: perMillion(item.pricing?.completion) ?? template?.cost[0]?.output ?? 0,
      cache: {
        read: perMillion(item.pricing?.input_cache_read) ?? template?.cost[0]?.cache.read ?? 0,
        write: perMillion(item.pricing?.input_cache_write) ?? template?.cost[0]?.cache.write ?? 0,
      },
    }
    const base = template ?? {
      variants: [],
      time: { released: Number.isFinite(item.created) ? item.created * 1000 : 0 },
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      limit: { context, output: Math.min(DEFAULT_OUTPUT, context) },
    }
    return {
      ...base,
      id: item.id,
      modelID: item.id,
      providerID,
      name: typeof item.name === "string" && item.name ? item.name : (template?.name ?? item.id),
      capabilities: {
        ...base.capabilities,
        input: modalities(item.input_modalities, base.capabilities.input),
        output: modalities(item.output_modalities, base.capabilities.output),
      },
      cost: [cost, ...(template?.cost.slice(1) ?? [])],
      limit: { ...base.limit, context },
      status: "active",
      enabled: item.is_ready !== false,
    }
  })
}
