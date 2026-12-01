// opencode-gmicloud: the live GMI Cloud model list for the gmicloud provider.
import { DEFAULT_BASE_URL, deriveModels, fetchModels } from "./models.js"
import { readOptions, registerMedia } from "./tools.js"

const REFRESH_MS = 10 * 60 * 1000
const WAIT_FOR_KEY_MS = 60 * 1000

export default {
  id: "opencode-gmicloud",
  setup: async (ctx) => {
    const providerID = ctx.options?.providerID ?? "gmicloud"
    const baseURL = ctx.options?.baseURL ?? DEFAULT_BASE_URL
    let remote
    let signature = ""

    async function apiKey() {
      try {
        const connection = await ctx.integration.connection.active(providerID)
        const credential = connection ? await ctx.integration.connection.resolve(connection) : undefined
        if (credential?.type === "key" && credential.key) return credential.key
      } catch {
        // no stored connection: fall through to the environment
      }
      return process.env.GMICLOUD_API_KEY || undefined
    }

    /** Fetch the live list; true when it changed what OpenCode should show. */
    async function load() {
      const key = await apiKey()
      if (!key) return false
      const fetched = await fetchModels(baseURL, key)
      if (!fetched?.length) return false
      const next = fetched.map((item) => item.id).sort().join("\n")
      remote = fetched
      const changed = next !== signature
      signature = next
      return changed
    }

    await load()
    await ctx.provider.transform((editor) => {
      const record = editor.get(providerID)
      if (!record || !remote) return
      editor.models.set(providerID, deriveModels(providerID, remote, record.models.values()))
    })

    const timer = setInterval(async () => {
      if (await load()) await ctx.provider.reload()
    }, remote ? REFRESH_MS : WAIT_FOR_KEY_MS)
    timer.unref?.()

    const settings = readOptions(ctx.options)
    const stopMedia = settings.media ? await registerMedia(ctx, apiKey, settings) : undefined
    return async () => {
      clearInterval(timer)
      await stopMedia?.()
    }
  },
}
