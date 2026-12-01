import assert from "node:assert/strict"
import { test } from "node:test"
import { deriveModels, fetchModels } from "../src/models.js"

const json = (body, ok = true) => async () => ({ ok, json: async () => body })

test("fetchModels returns the well-formed items", async () => {
  const list = await fetchModels("https://x/v1/", "k", json({ data: [{ id: "a" }, null, { id: "" }, { name: "n" }, { id: "b" }] }))
  assert.deepEqual(list.map((item) => item.id), ["a", "b"])
})

test("fetchModels sends the key and trims the base url", async () => {
  let seen
  await fetchModels("https://x/v1//", "secret", async (url, init) => {
    seen = { url, auth: init.headers.authorization }
    return { ok: true, json: async () => ({ data: [] }) }
  })
  assert.equal(seen.url, "https://x/v1/models")
  assert.equal(seen.auth, "Bearer secret")
})

test("fetchModels returns undefined on a bad status, bad body or network error", async () => {
  assert.equal(await fetchModels("https://x", "k", json({}, false)), undefined)
  assert.equal(await fetchModels("https://x", "k", json({ data: "no" })), undefined)
  assert.equal(await fetchModels("https://x", "k", async () => { throw new Error("down") }), undefined)
  assert.equal(await fetchModels("https://x", "k", async () => ({ ok: true, json: async () => { throw new Error("bad json") } })), undefined)
})

const template = {
  id: "Qwen/Qwen3-235B",
  modelID: "Qwen/Qwen3-235B",
  providerID: "gmicloud",
  name: "Qwen3",
  family: "qwen",
  variants: [{ id: "high" }],
  time: { released: 1 },
  capabilities: { tools: true, reasoning: true, input: ["text", "image"], output: ["text"] },
  cost: [{ input: 9, output: 9, cache: { read: 1, write: 2 } }],
  limit: { context: 1000, output: 500 },
  status: "active",
  enabled: true,
}

test("a catalog model keeps its capabilities and takes the live id, context and prices", () => {
  const [model] = deriveModels(
    "gmicloud",
    [{ id: "qwen/qwen3-235b", name: "Qwen3 live", context_length: 262144, pricing: { prompt: "0.0000003", completion: "0.0000012" } }],
    [template],
  )
  assert.equal(model.modelID, "qwen/qwen3-235b")
  assert.equal(model.id, "qwen/qwen3-235b")
  assert.equal(model.name, "Qwen3 live")
  assert.equal(model.family, "qwen")
  assert.deepEqual(model.variants, [{ id: "high" }])
  assert.deepEqual(model.capabilities.input, ["text", "image"])
  assert.equal(model.capabilities.reasoning, true)
  assert.equal(model.limit.context, 262144)
  assert.equal(model.limit.output, 500)
  assert.equal(model.cost[0].input, 0.3)
  assert.equal(model.cost[0].output, 1.2)
  assert.deepEqual(model.cost[0].cache, { read: 1, write: 2 })
})

test("a catalog model that GMI no longer serves is dropped", () => {
  const models = deriveModels("gmicloud", [{ id: "new/model" }], [template])
  assert.deepEqual(models.map((model) => model.modelID), ["new/model"])
})

test("a model the catalog lacks gets conservative defaults", () => {
  const [model] = deriveModels("gmicloud", [{ id: "new/model", created: 1700000000 }], [])
  assert.equal(model.name, "new/model")
  assert.equal(model.providerID, "gmicloud")
  assert.deepEqual(model.capabilities, { tools: true, input: ["text"], output: ["text"] })
  assert.deepEqual(model.variants, [])
  assert.equal(model.limit.context, 200_000)
  assert.equal(model.limit.output, 32_000)
  assert.equal(model.time.released, 1700000000000)
  assert.deepEqual(model.cost, [{ input: 0, output: 0, cache: { read: 0, write: 0 } }])
  assert.equal(model.enabled, true)
})

test("a small context window caps the default output", () => {
  const [model] = deriveModels("gmicloud", [{ id: "tiny", context_length: 8192 }], [])
  assert.equal(model.limit.context, 8192)
  assert.equal(model.limit.output, 8192)
})

test("is_ready false disables the model and modalities come from the list", () => {
  const [model] = deriveModels(
    "gmicloud",
    [{ id: "m", is_ready: false, input_modalities: ["text", "image"], output_modalities: ["text"] }],
    [],
  )
  assert.equal(model.enabled, false)
  assert.deepEqual(model.capabilities.input, ["text", "image"])
})

test("malformed prices and context fall back instead of producing NaN", () => {
  const [model] = deriveModels(
    "gmicloud",
    [{ id: "m", context_length: "lots", pricing: { prompt: "free", completion: "-1" } }],
    [],
  )
  assert.equal(model.limit.context, 200_000)
  assert.equal(model.cost[0].input, 0)
  assert.equal(model.cost[0].output, 0)
})
