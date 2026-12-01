import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { createTools, readOptions, registerMedia, PERMISSION_ACTION } from "../src/tools.js"

const music = {
  model: "minimax-music-3.0",
  status: "active",
  pricing_details: "$0.15 per song",
  brief_description: "Music",
  modalities: { output: [{ type: "audio" }] },
  parameters: [
    { name: "lyrics", type: "string", required: true },
    { name: "format", type: "enum", options: [{ value: "mp3" }, { value: "wav" }] },
  ],
}

function setup(overrides = {}) {
  const log = { submits: [], asserts: [], getModel: [] }
  const client = {
    listModelIds: async () => ["minimax-music-3.0", "minimax-music-2.5", "kling-3.0-turbo-t2v", "seedream-5.0-pro"],
    getModel: async (id) => {
      log.getModel.push(id)
      if (id === "kling-3.0-turbo-t2v") return { ...music, model: id, modalities: { output: [{ type: "video" }] }, pricing_details: "$1 per clip" }
      if (id === "seedream-5.0-pro") return { ...music, model: id, status: "inactive" }
      return { ...music, model: id }
    },
    submit: async (model, payload) => (log.submits.push({ model, payload }), { request_id: "abcdef123456" }),
    wait: async (id) => ({ request_id: id, status: "success", outcome: { media_urls: ["https://cdn.example.com/s.mp3"] } }),
    getJob: async (id) => ({ status: "processing", request_id: id }),
    listJobs: async () => [{ request_id: "r1", model: "m", status: "success" }],
    ...overrides.client,
  }
  const permission = { assert: async (input) => void log.asserts.push(input), ...overrides.permission }
  const fetchImpl = async (url) => ({
    ok: true,
    status: 200,
    url: String(url),
    headers: new Headers({ "content-type": "audio/mpeg" }),
    body: new Response("DATA").body,
  })
  return { log, client, permission, fetchImpl }
}

const byName = (tools, name) => tools.find((tool) => tool.name === name)
const context = { sessionID: "s1", agent: "build", messageID: "m1", id: "c1", signal: new AbortController().signal }

test("readOptions: media is off unless true, confirm defaults to always", () => {
  assert.deepEqual(readOptions(undefined), { media: false, confirm: "always", baseURL: undefined, maxWaitSeconds: 600 })
  assert.equal(readOptions({ media: "yes" }).media, false)
  assert.equal(readOptions({ media: true, confirm: "never" }).confirm, "never")
  assert.equal(readOptions({ maxWaitSeconds: 99999 }).maxWaitSeconds, 1800)
  assert.equal(readOptions({ maxWaitSeconds: 1 }).maxWaitSeconds, 30)
})

test("every tool declares the gmicloud_media permission and JSON Schema input", () => {
  const { client, permission } = setup()
  const tools = createTools({ client, directory: "/x", maxWaitSeconds: 600, permission })
  assert.deepEqual(tools.map((tool) => tool.name), ["gmicloud_media_models", "gmicloud_media_model", "gmicloud_media_generate", "gmicloud_media_job"])
  for (const tool of tools) {
    assert.equal(tool.options.permission, PERMISSION_ACTION)
    assert.equal(tool.input.type, "object")
  }
})

test("models: a query returns usable matches with output and price, and skips inactive ones", async () => {
  const { client, permission } = setup()
  const tool = byName(createTools({ client, directory: "/x", maxWaitSeconds: 600, permission }), "gmicloud_media_models")
  const result = await tool.execute({ query: "music" }, context)
  assert.match(result.content, /minimax-music-3.0 {2}output: audio {2}price: \$0.15 per song/)
  const all = await tool.execute({ query: "seedream" }, context)
  assert.match(all.content, /No usable media model matched/)
})

test("models: type filter keeps only that output", async () => {
  const { client, permission } = setup()
  const tool = byName(createTools({ client, directory: "/x", maxWaitSeconds: 600, permission }), "gmicloud_media_models")
  const result = await tool.execute({ type: "video" }, context)
  assert.match(result.content, /kling-3.0-turbo-t2v/)
  assert.doesNotMatch(result.content, /minimax/)
})

test("models: no query and no type lists ids without fetching any record", async () => {
  const { client, permission, log } = setup()
  const tool = byName(createTools({ client, directory: "/x", maxWaitSeconds: 600, permission }), "gmicloud_media_models")
  const result = await tool.execute({}, context)
  assert.match(result.content, /4 media model ids/)
  assert.equal(log.getModel.length, 0)
})

test("model: shows price and parameters", async () => {
  const { client, permission } = setup()
  const tool = byName(createTools({ client, directory: "/x", maxWaitSeconds: 600, permission }), "gmicloud_media_model")
  const result = await tool.execute({ model: "minimax-music-3.0" }, context)
  assert.match(result.content, /price: \$0.15 per song/)
  assert.match(result.content, /- lyrics \(string, required\)/)
})

test("generate: invalid parameters are refused before permission or submit", async () => {
  const { client, permission, log } = setup()
  const tool = byName(createTools({ client, directory: "/x", maxWaitSeconds: 600, permission }), "gmicloud_media_generate")
  await assert.rejects(tool.execute({ model: "minimax-music-3.0", parameters: { format: "ogg" } }, context), /nothing was spent[\s\S]*lyrics[\s\S]*format/)
  assert.equal(log.asserts.length, 0)
  assert.equal(log.submits.length, 0)
})

test("generate: an inactive model is refused", async () => {
  const { client, permission, log } = setup()
  const tool = byName(createTools({ client, directory: "/x", maxWaitSeconds: 600, permission }), "gmicloud_media_generate")
  await assert.rejects(tool.execute({ model: "seedream-5.0-pro", parameters: { lyrics: "a" } }, context), /not available/)
  assert.equal(log.submits.length, 0)
})

test("generate: asks permission with the price, then submits and saves the file in the project", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmi-tool-"))
  try {
    const { client, permission, fetchImpl, log } = setup()
    const tool = byName(createTools({ client, directory: dir, maxWaitSeconds: 600, permission, fetchImpl }), "gmicloud_media_generate")
    const result = await tool.execute({ model: "minimax-music-3.0", parameters: { lyrics: "la la" } }, context)
    assert.equal(log.asserts.length, 1)
    assert.equal(log.asserts[0].action, "gmicloud_media")
    assert.deepEqual(log.asserts[0].resources, ["minimax-music-3.0"])
    assert.equal(log.asserts[0].metadata.price, "$0.15 per song")
    assert.deepEqual(log.asserts[0].source, { type: "tool", messageID: "m1", id: "c1" })
    assert.deepEqual(log.submits, [{ model: "minimax-music-3.0", payload: { lyrics: "la la" } }])
    const file = path.join(dir, "gmicloud-media", "minimax-music-3.0-abcdef12.mp3")
    assert.equal(await readFile(file, "utf8"), "DATA")
    assert.match(result.content, /gmicloud-media\/minimax-music-3.0-abcdef12.mp3 \(4 bytes\)/)
    assert.deepEqual(result.metadata.files, ["gmicloud-media/minimax-music-3.0-abcdef12.mp3"])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("generate: a refused permission means nothing is submitted", async () => {
  const { client, fetchImpl, log } = setup({ permission: { assert: async () => { throw new Error("rejected") } } })
  const tool = byName(createTools({ client, directory: "/x", maxWaitSeconds: 600, permission: { assert: async () => { throw new Error("rejected") } }, fetchImpl }), "gmicloud_media_generate")
  await assert.rejects(tool.execute({ model: "minimax-music-3.0", parameters: { lyrics: "a" } }, context), /rejected/)
  assert.equal(log.submits.length, 0)
})

test("generate: waits no longer than maxWaitSeconds", async () => {
  let waited
  const { client, permission, fetchImpl } = setup({ client: { wait: async (id, options) => { waited = options.timeoutMs; throw new Error("stop") } } })
  const tool = byName(createTools({ client, directory: "/x", maxWaitSeconds: 60, permission, fetchImpl }), "gmicloud_media_generate")
  await assert.rejects(tool.execute({ model: "minimax-music-3.0", parameters: { lyrics: "a" }, timeoutSeconds: 1800 }, context), /stop/)
  assert.equal(waited, 60_000)
})

test("job: no id lists recent jobs, a running job says so, a finished job is saved", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmi-tool-"))
  try {
    const { client, permission, fetchImpl } = setup()
    const tool = byName(createTools({ client, directory: dir, maxWaitSeconds: 600, permission, fetchImpl }), "gmicloud_media_job")
    assert.match((await tool.execute({}, context)).content, /r1 {2}m {2}success/)
    assert.match((await tool.execute({ requestId: "r2" }, context)).content, /is processing/)
    const done = setup({ client: { getJob: async () => ({ status: "success", model: "minimax-music-3.0", outcome: { media_urls: ["https://cdn.example.com/s.mp3"] } }) } })
    const finished = byName(createTools({ client: done.client, directory: dir, maxWaitSeconds: 600, permission, fetchImpl }), "gmicloud_media_job")
    assert.match((await finished.execute({ requestId: "zzzzzzzzzz" }, context)).content, /Saved gmicloud-media\//)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("job: a failed job raises its reason", async () => {
  const { client, permission } = setup({ client: { getJob: async () => ({ status: "failed", error: "policy" }) } })
  const tool = byName(createTools({ client, directory: "/x", maxWaitSeconds: 600, permission }), "gmicloud_media_job")
  await assert.rejects(tool.execute({ requestId: "r" }, context), /failed: policy/)
})

function fakeContext() {
  const state = { tools: [], hook: undefined, disposed: [] }
  return {
    state,
    ctx: {
      location: { directory: "/x" },
      permission: {
        assert: async () => {},
        hook: async (name, fn) => ((state.hook = { name, fn }), { dispose: async () => void state.disposed.push("hook") }),
      },
      tool: {
        transform: async (cb) => (cb({ add: (tool) => state.tools.push(tool) }), { dispose: async () => void state.disposed.push("tools") }),
      },
    },
  }
}

test("registerMedia adds the four tools and a hook that turns allow into ask for gmicloud_media only", async () => {
  const { ctx, state } = fakeContext()
  const stop = await registerMedia(ctx, async () => "k", readOptions({ media: true }))
  assert.equal(state.tools.length, 4)
  assert.equal(state.hook.name, "evaluate")
  const event = { action: "gmicloud_media", effect: "allow" }
  state.hook.fn(event)
  assert.equal(event.effect, "ask")
  assert.match(event.message, /spends GMI Cloud credits/)
  const other = { action: "read", effect: "allow" }
  state.hook.fn(other)
  assert.equal(other.effect, "allow")
  const denied = { action: "gmicloud_media", effect: "deny" }
  state.hook.fn(denied)
  assert.equal(denied.effect, "deny")
  await stop()
  assert.deepEqual(state.disposed.sort(), ["hook", "tools"])
})

test("confirm never registers no hook", async () => {
  const { ctx, state } = fakeContext()
  await registerMedia(ctx, async () => "k", readOptions({ media: true, confirm: "never" }))
  assert.equal(state.hook, undefined)
  assert.equal(state.tools.length, 4)
})
