# opencode-gmicloud

GMI Cloud for OpenCode, as one plugin.

- **Live model list.** The `gmicloud` provider shows the models GMI serves right now, with GMI's own context windows and prices. The list refreshes every 10 minutes.
- **Media tools (opt in).** Image, video, music and speech generation from a session. Files are saved in your project.

This is an unofficial plugin. It is written and maintained by a GMI Cloud Clouder (ambassador), not by GMI Cloud or the OpenCode team. Licensed Apache-2.0.

Tested with OpenCode 2.4.2 on 1 December 2026, including an install from npm. It targets the OpenCode 2 plugin API.

## Install

```bash
export GMICLOUD_API_KEY=...   # your GMI Cloud key
opencode plugin add opencode-gmicloud
```

`opencode plugin add` installs the package and writes it to your global config. Writing the name into `opencode.jsonc` by hand does not install it, so use the command first. There are no runtime dependencies. Node 20.3 or later is needed when the plugin runs under Node.

The key comes from the stored `gmicloud` connection if you signed in. Otherwise it comes from `GMICLOUD_API_KEY`.

To run from a clone instead, use the folder path in the config: `"plugins": ["/home/you/opencode-gmicloud"]`.

## The model list

OpenCode's built-in catalog for `gmicloud` is a snapshot. On 1 December 2026 it had 17 models. Five of them were not served any more. 58 of the 70 models GMI listed were missing.

With the plugin, `opencode models` shows the 70 models from `GET https://api.gmi-serving.com/v1/models`. For each one:

- A model the catalog already knows keeps what the catalog knows (capabilities, reasoning variants, settings, output limit) and takes GMI's live id, name, context window and prices.
- A model the catalog does not know gets conservative defaults. GMI's list does not say whether a model supports tool calls or reasoning, so new models are marked as tool-capable text models with a 32,000 token output limit. Change that for a model in your own `provider` config if it is wrong.
- A catalog model GMI no longer serves is removed.
- Prices are the list prices GMI returns, per million tokens. Any account discount is not applied.
- When there is no key or GMI cannot be reached, the catalog is left as it is.

## Media tools

Media tools spend GMI credits, so they are off unless you turn them on. After `opencode plugin add`, change the entry in your config to the object form:

```jsonc
{
  "plugins": [
    { "package": "opencode-gmicloud", "options": { "media": true } }
  ]
}
```

| Tool | What it does |
|---|---|
| `gmicloud_media_models` | Find media models by name. Shows output type and price. |
| `gmicloud_media_model` | Show one model's price and every parameter with its type, limits and options. |
| `gmicloud_media_generate` | Run a model and save the result under `gmicloud-media/` in the project. |
| `gmicloud_media_job` | Check a job and save its output. With no id, lists recent jobs. |

How a generation goes:

1. The agent reads the model with `gmicloud_media_model`, then calls `gmicloud_media_generate` with `model` and `parameters` exactly as that schema lists them.
2. The call is checked against the model's schema first: unknown names, missing required values, values outside an enum or a range. Nothing is submitted and nothing is spent if the check fails.
3. OpenCode asks you to approve the call. The request shows the model, its price and the parameters.
4. The plugin submits the job and polls until it finishes. Then it downloads the result over HTTPS into `gmicloud-media/`.

### Approval

Every `gmicloud_media_generate` call asks first, even when your permission rules would allow it. The plugin turns an `allow` for the `gmicloud_media` action into an `ask`. A saved "always allow" does not skip the question either. To make the tools run without asking:

```jsonc
{ "package": "opencode-gmicloud", "options": { "media": true, "confirm": "never" } }
```

A `deny` rule always wins. It also hides the four tools: `"permission": { "gmicloud_media": "deny" }`.

In a non-interactive run (`opencode run`) there is nobody to ask, so the call is rejected and nothing is spent. `opencode run --auto` approves it.

### Options

| Option | Default | Meaning |
|---|---|---|
| `media` | `false` | Register the four media tools. |
| `confirm` | `"always"` | `"never"` skips the approval prompt. |
| `maxWaitSeconds` | `600` | The longest a single call waits for a result (30 to 1800). |
| `providerID` | `"gmicloud"` | The provider the model list is written to. |
| `baseURL` | `https://api.gmi-serving.com/v1` | The model list endpoint. |
| `mediaBaseURL` | GMI's request queue | The media endpoint. |

### Things to know

- Image, video and audio inputs must be public `http` or `https` URLs. GMI does not take local files.
- A job that is still running when the wait ends keeps running and is still billed. The error carries the request id. Use `gmicloud_media_job` with that id to fetch the result. Do not submit again.
- If a submit times out, the plugin looks for the job GMI may already have created before it reports an error.
- Downloads accept public `https` hosts only (no IP addresses, no `localhost`), stop at 300 MB and never carry your API key.
- Only models that are `active` and not hidden can be run. GMI's internal test endpoints are filtered out.

## What was run

| Check | Result |
|---|---|
| Unit tests (`npm test`, no network) | 54 pass |
| `opencode models` with the plugin | 70 `gmicloud/` models, 0 of the 5 stale Claude and Kimi ids |
| Template inheritance | `zai-org/GLM-5.2-FP8` keeps its 2 variants and 131,072 output limit |
| Read-only tools in an agent run | Found `minimax-music-3.0` and read its schema |
| Approval gate, `opencode run` without `--auto` | Request rejected before any API call |
| Music, `minimax-music-3.0` through `opencode run --auto` | 2,077,560 byte MP3 (44.1 kHz stereo), $0.15 |
| Speech, `inworld-tts-1.5-mini` through `opencode run --auto` | 38,016 byte MP3 (48 kHz mono) |
| Image, `hy-image-v3.5-preview` through the tool code | 2048 by 2048 PNG, $0.024 |

## What was not checked

- Video was not run through this plugin. It uses the same queue and the same code path as the other three kinds, but no video job was submitted.
- The approval prompt was not seen in the interactive terminal UI. The gate was verified in a non-interactive run, where the request is rejected.
- `seedream-5.0-lite` returned "Backend error (400)" on 1 December 2026, both through the plugin and with a plain `curl` against the queue. The plugin reported the failure and saved nothing.
- Only OpenCode 2.4.2 was tested. OpenCode 1 plugins use a different API and this plugin does not load there.
- Model defaults for tool use and reasoning are assumptions. See "The model list".
- The download host check looks at the URL and the final redirect target. It does not pin the resolved IP address.

## Develop

```bash
npm test
```

The tests use fake servers and need no key or network.
