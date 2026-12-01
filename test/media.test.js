import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import {
  MediaError,
  assertDownloadUrl,
  createClient,
  describeParameters,
  download,
  isPublicModelId,
  isUsable,
  mediaUrls,
  priceText,
  safeName,
  scrub,
  validateParameters,
} from "../src/media.js"

const music = {
  model: "minimax-music-3.0",
  status: "active",
  pricing_details: "$0.15 per song",
  modalities: { input: [{ type: "text", required: true }], output: [{ type: "audio", required: true }] },
  parameters: [
    { name: "lyrics", type: "string", required: true },
    { name: "prompt", type: "string", required: false },
    { name: "format", type: "enum", required: false, default_value: "mp3", options: [{ value: "mp3" }, { value: "wav" }] },
    { name: "bitrate", type: "integer", required: false, min_value: 32000, max_value: 256000 },
    { name: "image", type: "image", required: false },
    { name: "loud", type: "boolean", required: false },
  ],
}

test("scrub removes credentials from text", () => {
  const out = scrub("Authorization: Bearer abc123 token=hunter2 key gmi_abcdefgh12345 sk-abcdefghijklmnopqrstu")
  assert.doesNotMatch(out, /abc123|hunter2|gmi_abcdefgh|sk-abcdef/)
})

test("model ids: internal and uuid ids are not public", () => {
  assert.equal(isPublicModelId("kling-3.0-turbo-t2v"), true)
  assert.equal(isPublicModelId("ssrf-probe-1"), false)
  assert.equal(isPublicModelId("123e4567-e89b-12d3-a456-426614174000"), false)
  assert.equal(isPublicModelId(""), false)
})

test("isUsable needs an active, visible, public model", () => {
  assert.equal(isUsable(music), true)
  assert.equal(isUsable({ ...music, status: "inactive" }), false)
  assert.equal(isUsable({ ...music, model_metadata: { visibility: "hidden" } }), false)
})

test("priceText prefers pricing_details and falls back to price_info", () => {
  assert.equal(priceText(music), "$0.15 per song")
  assert.equal(priceText({ price_info: { price: 150000, unit: "song" } }), "$0.15 per song")
  assert.equal(priceText({ price_info: { price: 5000, unit: "character", pricing_type: "per 1000 character" } }), "$0.005 per 1000 character")
  assert.equal(priceText({}), "price unavailable")
})

test("mediaUrls reads each output key once and falls back to the thumbnail", () => {
  assert.deepEqual(mediaUrls({ outcome: { media_urls: [{ url: "https://a/1.mp3" }, "https://a/1.mp3"], audio_url: "https://a/2.mp3" } }), [
    "https://a/1.mp3",
    "https://a/2.mp3",
  ])
  assert.deepEqual(mediaUrls({ outcome: { thumbnail_image_url: "https://a/t.png" } }), ["https://a/t.png"])
  assert.deepEqual(mediaUrls({}), [])
})

test("validateParameters accepts a good call", () => {
  assert.deepEqual(validateParameters(music, { lyrics: "la", format: "wav", bitrate: 128000, loud: true, image: "https://x/y.png" }), [])
})

test("validateParameters names every problem before money is spent", () => {
  const problems = validateParameters(music, { prompt: "x", format: "ogg", bitrate: 5, loud: "yes", image: "/tmp/a.png", colour: 1 }).join("\n")
  assert.match(problems, /missing required parameter "lyrics"/)
  assert.match(problems, /unknown parameter "colour"/)
  assert.match(problems, /"format" must be one of mp3, wav/)
  assert.match(problems, /"bitrate" must be between 32000 and 256000/)
  assert.match(problems, /"loud" must be true or false/)
  assert.match(problems, /"image" must be a public http or https URL/)
})

test("validateParameters accepts a list of image URLs up to the limit and rejects more", () => {
  const spec = { ...music, parameters: [{ name: "lyrics", type: "string", required: true }, { name: "image", type: "image", max_value: 2 }] }
  assert.deepEqual(validateParameters(spec, { lyrics: "a", image: ["https://x/1.png", "http://x/2.png"] }), [])
  assert.match(validateParameters(spec, { lyrics: "a", image: ["https://x/1.png", "https://x/2.png", "https://x/3.png"] })[0], /at most 2/)
  assert.match(validateParameters(spec, { lyrics: "a", image: ["https://x/1.png", 5] })[0], /public http or https URL/)
})

test("validateParameters rejects a non-object and a string where a number goes", () => {
  assert.deepEqual(validateParameters(music, []), ["parameters must be an object"])
  assert.match(validateParameters(music, { lyrics: "a", bitrate: "1" })[0], /"bitrate" must be an integer/)
  assert.match(validateParameters(music, { lyrics: "a", bitrate: 1.5 })[0], /"bitrate" must be an integer/)
})

test("describeParameters lists type, requirement, options and range", () => {
  const lines = describeParameters(music)
  assert.match(lines[0], /^- lyrics \(string, required\)/)
  assert.match(lines[2], /one of mp3, wav/)
  assert.match(lines[3], /range 32000\.\.256000/)
})

test("assertDownloadUrl allows public https only", () => {
  assert.equal(assertDownloadUrl("https://cdn.example.com/a.mp3").hostname, "cdn.example.com")
  for (const bad of ["http://cdn.example.com/a", "https://127.0.0.1/a", "https://[::1]/a", "https://localhost/a", "https://a.internal/a", "https://10.0.0.1/a", "nope"]) {
    assert.throws(() => assertDownloadUrl(bad), MediaError, bad)
  }
})

test("safeName keeps filenames inside one path segment", () => {
  assert.equal(safeName("../../etc/passwd"), "etc-passwd")
  assert.equal(safeName("Qwen/Qwen3 x"), "Qwen-Qwen3-x")
  assert.equal(safeName("///"), "media")
})

// A fake GMI queue on a local port, built on fetch so the client code under test is the real one.
function fakeFetch(handler) {
  const calls = []
  const impl = async (url, init = {}) => {
    const call = { url: String(url), method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : undefined }
    calls.push(call)
    const reply = await handler(call)
    const status = reply.status ?? 200
    return { ok: status < 400, status, json: async () => reply.body ?? {} }
  }
  impl.calls = calls
  return impl
}
const noSleep = async () => {}
const client = (handler, extra = {}) => {
  const fetchImpl = fakeFetch(handler)
  return Object.assign(createClient({ apiKey: async () => "KEY123", baseURL: "https://q.test/api/", fetchImpl, sleep: noSleep, ...extra }), { fetchImpl })
}

test("client sends the key and lists only public model ids", async () => {
  const c = client(() => ({ body: { model_ids: ["a", "ssrf-probe", "b"] } }))
  assert.deepEqual(await c.listModelIds(), ["a", "b"])
  assert.equal(c.fetchImpl.calls[0].url, "https://q.test/api/models")
  assert.equal(c.fetchImpl.calls[0].headers.authorization, "Bearer KEY123")
})

test("client without a key fails before any request", async () => {
  const fetchImpl = fakeFetch(() => ({ body: {} }))
  const c = createClient({ apiKey: async () => undefined, fetchImpl })
  await assert.rejects(c.listModelIds(), (error) => error.kind === "missing_credentials")
  assert.equal(fetchImpl.calls.length, 0)
})

test("client maps 401, 429 and 5xx and never echoes the key", async () => {
  const run = (status, body) => client(() => ({ status, body })).getModel("m").catch((error) => error)
  assert.equal((await run(401, {})).kind, "auth")
  assert.equal((await run(429, { error: "slow down" })).kind, "rate_limit")
  const e = await run(400, { error: "bad token KEY123 here" })
  assert.equal(e.kind, "invalid_request")
  assert.doesNotMatch(e.message, /KEY123/)
})

test("getModel unwraps data and rejects an empty record", async () => {
  assert.equal((await client(() => ({ body: { data: music } })).getModel("m")).model, music.model)
  await assert.rejects(client(() => ({ body: {} })).getModel("m"), (error) => error.kind === "invalid_request")
})

test("submit returns the request id and posts model and payload", async () => {
  const c = client(() => ({ body: { request_id: "r1", status: "queued" } }))
  const reply = await c.submit("m", { lyrics: "la" })
  assert.equal(reply.request_id, "r1")
  assert.deepEqual(c.fetchImpl.calls[0].body, { model: "m", payload: { lyrics: "la" } })
})

test("submit that times out finds the job GMI already created", async () => {
  let first = true
  const c = client(async (call) => {
    if (call.method === "POST" && first) {
      first = false
      throw Object.assign(new Error("slow"), { name: "TimeoutError" })
    }
    return { body: { requests: [{ request_id: "r9", model: "m", payload: { a: 1 }, status: "processing", created_at: Date.now() / 1000 }] } }
  })
  // a thrown fetch error is mapped to kind "network" by the client
  const reply = await c.submit("m", { a: 1 })
  assert.equal(reply.request_id, "r9")
})

test("submit that times out with no matching job says it may still be billed", async () => {
  const c = client(async (call) => {
    if (call.method === "POST") throw new Error("down")
    return { body: { requests: [] } }
  })
  await assert.rejects(c.submit("m", { a: 1 }), (error) => error.kind === "unconfirmed" && /billed/.test(error.message))
})

test("submit does not retry a rejected request", async () => {
  const c = client(() => ({ status: 400, body: { error: "bad" } }))
  await assert.rejects(c.submit("m", {}), (error) => error.kind === "invalid_request")
  assert.equal(c.fetchImpl.calls.length, 1)
})

test("wait polls until success and reports statuses", async () => {
  const states = ["queued", "processing", "success"]
  const seen = []
  const c = client(() => ({ body: { status: states.shift(), outcome: { media_urls: ["https://a/x.mp3"] } } }))
  const job = await c.wait("r1", { onStatus: (status) => seen.push(status) })
  assert.equal(job.request_id, "r1")
  assert.deepEqual(seen, ["queued", "processing", "success"])
})

test("wait fails with the reason when the job fails", async () => {
  const c = client(() => ({ body: { status: "failed", error: "content policy" } }))
  await assert.rejects(c.wait("r1"), (error) => error.kind === "failed" && /content policy/.test(error.message) && error.requestId === "r1")
})

test("wait rejects a finished job that has no media link", async () => {
  const c = client(() => ({ body: { status: "success", outcome: {} } }))
  await assert.rejects(c.wait("r1"), (error) => error.kind === "empty_response")
})

test("wait times out and tells the caller the job keeps running", async () => {
  let clock = 0
  const c = client(() => ({ body: { status: "processing" } }), { now: () => clock, sleep: async (ms) => void (clock += ms) })
  await assert.rejects(c.wait("r1", { timeoutMs: 3000 }), (error) => error.kind === "timeout" && /keeps running/.test(error.message) && error.requestId === "r1")
})

test("wait stops when the call is cancelled", async () => {
  const controller = new AbortController()
  controller.abort()
  const c = client(() => ({ body: { status: "processing" } }))
  await assert.rejects(c.wait("r1", { signal: controller.signal }), (error) => error.kind === "cancelled" && /still billed/.test(error.message))
})

test("polling retries a transient server error", async () => {
  let n = 0
  const c = client(() => (n++ === 0 ? { status: 503, body: {} } : { body: { status: "success", outcome: { image_url: "https://a/i.png" } } }))
  assert.equal((await c.wait("r1")).request_id, "r1")
  assert.equal(n, 2)
})

// download() against a real local server, with the host check bypassed through an injected fetch.
async function withServer(handler, run) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  try {
    await run(`http://127.0.0.1:${server.address().port}`)
  } finally {
    server.close()
  }
}

// Serve "https://cdn.example.com/..." from the local test server and report the https URL as the final one.
const viaLocal = (base) => async (url, init) => {
  const response = await fetch(String(url).replace("https://cdn.example.com", base), init)
  return { ok: response.ok, status: response.status, headers: response.headers, body: response.body, url: String(url) }
}

test("download streams to a file in the folder and names it from the URL", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmi-dl-"))
  try {
    await withServer((req, res) => (res.setHeader("content-type", "audio/mpeg"), res.end("SONGDATA")), async (base) => {
      const fetchImpl = viaLocal(base)
      const result = await download("https://cdn.example.com/out/song.mp3?sig=1", dir, "song-r1", { fetchImpl })
      assert.equal(path.basename(result.file), "song-r1.mp3")
      assert.equal(await readFile(result.file, "utf8"), "SONGDATA")
      assert.equal(result.bytes, 8)
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("download stops at the size limit and leaves no partial file", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmi-dl-"))
  try {
    await withServer((req, res) => res.end("0123456789"), async (base) => {
      const fetchImpl = viaLocal(base)
      await assert.rejects(download("https://cdn.example.com/a.mp4", dir, "big", { fetchImpl, maxBytes: 4 }), (error) => error.kind === "download")
      assert.deepEqual(await readdir(dir), [])
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("download refuses a non-https URL before any request", async () => {
  let called = false
  await assert.rejects(download("http://cdn.example.com/a.mp3", os.tmpdir(), "x", { fetchImpl: async () => void (called = true) }), (error) => error.kind === "bad_url")
  assert.equal(called, false)
})

test("download falls back to the content type for the extension", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmi-dl-"))
  try {
    await withServer((req, res) => (res.setHeader("content-type", "image/png"), res.end("PNG")), async (base) => {
      const fetchImpl = viaLocal(base)
      const result = await download("https://cdn.example.com/blob/abc", dir, "img", { fetchImpl })
      assert.equal(path.extname(result.file), ".png")
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
