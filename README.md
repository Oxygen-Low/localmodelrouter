# Local Model Router

Pool the local AI models running on the machines in a building behind a single
router, and access them over the LAN from any participating machine. One process
acts as the **server** (the router hub); every other process is a **client** that
can both **host** models it owns and **consume** the pooled models.

- 🌐 **Router server**: lists every available model and which machine hosts it.
- 🖥️ **Client**: discovers local models (Ollama / Unsloth), decides which to share,
  and talks to the pool through an Anthropic- and OpenAI-compatible port.
- 🔐 **Auth**: sign up for a single API token; the same token authenticates the
  dashboard and host registration. Model access is scoped per account: a token
  only reaches models hosted by that account's own nodes.
- 📊 **Usage logging**: every generation is recorded (who, which model, which host,
  token counts, status) plus a guess at what it was used for: a known coding agent
  (Claude Code, Cline, Opencode, …), generic agentic tool use, or plain chat.
- 🎨 **Image, audio, and video**: models are pooled by modality; the router exposes
  OpenAI-style generation endpoints and streams the host's response back unchanged.

## Requirements

- Node.js 18+

## Install

```bash
npm install
```

This installs the npm workspaces under `packages/` (`shared`, `server`, `client`).

## Run

Two independent processes. Open two terminals.

```bash
# Terminal 1: the router server (lists models + hosts, proxies generation)
npm run server          # listens on :8080 (override with PORT)

# Terminal 2: a client node (hosts + consumes)
npm run client          # listens on :8090
```

The server serves a dashboard at <http://localhost:8080>. On startup it prints
a **signup key** to the logs:

```
[server] signup key: lmr_signup_…
```

Open the dashboard, choose **Create account**, enter the signup key, pick a
username, and you'll get your API token. The key is also saved in the server's
data directory (`signup-key`) so it survives restarts and updates; hand it to
whoever should be allowed to join.

Once signed in, the dashboard has an **Overview** tab (hosts, pooled models,
usage) and a **Chat / Test** tab: pick an online model, optionally add a system
prompt, and chat with the pool right from the browser to verify a model works.

## How it works

```
client (hosts your models) ──┐
client (hosts your models) ──┼──▶  server  ──▶  Anthropic / OpenAI compatible port
client (hosts your models) ──┘   (routes,   (:8090 on each client)
                                converts,
                                logs usage)
```

The **server never generates**. A request to the router is converted to the host's
format, forwarded to whichever client is hosting the model, streamed back, converted
to the requested format (Anthropic ↔ OpenAI), and logged.

### Modalities

Every hosted model has a **modality**: `chat` (default), `image`, `audio`, or
`video`. The router only sends a request to a host that advertises the model for
that modality. Chat requests stream token deltas; media requests are forwarded
to the host unchanged and the host's answer is passed back as-is (JSON for
images/video, raw audio bytes for speech). Pick the modality next to a model in
the client UI before sharing it.

Hosts can serve media models from any **OpenAI-compatible** inference server
(image generators, TTS engines, video models) pointed at through the client's
Unsloth / OpenAI-compatible URL field. Ollama is chat-only. Media requests get a
longer timeout than chat (`MEDIA_TIMEOUT_MS`, default 10 minutes) because video
generation is slow.

### Client first run

1. Open <http://localhost:8090>, enter the router's IP (and optional port) and
   your API token, then press **Connect**. The server address stays editable
   afterwards, so a changed/wrong IP can be fixed without resetting the client.
2. The client validates the token against the router and starts registering
   itself. You must be connected before models can be shared with the pool.
3. If the IP changes or the server becomes unreachable, edit the address in the
   client and reconnect.
4. When signed in you see:
   - the models detected locally (Ollama auto-detected; Unsloth Desktop/Studio
     probed on its default port `8888` plus fallbacks, with URL/API-key fields
     for manual setup),
   - a per-model toggle for "accessible by others via server",
   - the router URL (for tools and other clients).

### Unsloth

Unsloth Desktop serves an OpenAI-compatible API on `127.0.0.1:8888` by default
(`UNSLOTH_DESKTOP_PORT` overrides it, and a busy port moves to the next free
one). Its API requires a `sk-unsloth-…` key: create one in Unsloth under
**Settings → API**, then paste it into the client's Unsloth API-key field. The
key is stored in the client config and sent only to Unsloth, never to the
router.

## Auth & tokens

- **Signup key** → generated on first server start, printed in the server logs,
  and persisted at `<data dir>/signup-key` (default data dir:
  `~/.localmodelrouter/data`). Anyone with the key can create an account.
- `POST /api/signup` → creates an account (with `signupKey` in the body or an
  `X-Signup-Key` header) and returns a **single API token** (shown once). The
  dashboard's "Create account" tab does the same.
- `POST /api/login` → exchange the token for a session (dashboard cookie).
- The token is sent as `Authorization: Bearer <token>` for model access and for host
  registration. Every access is logged with the token's owner, the model, the host,
  token counts, and a usage guess (which coding agent, agentic tool use, or chat),
  viewable in the dashboard's usage view.
- **A token only reaches the models its owner hosts.** Models advertised by one
  user's client nodes are served to that user's token; another user's token gets
  `403` for them, and `/v1/models` lists only what it can use. The dashboard's
  Chat / Test tab uses the session cookie instead of a token and can still test
  every model in the pool.
- `POST /api/token/reset` → mint a new token if the old one was lost.

## Remote access (Cloudflare tunnel)

The Server Config tab has a **Remote Access** card. Enabling it starts a second,
loopback-only listener (`127.0.0.1:REMOTE_PORT`, default `PORT + 1`) and exposes
it through a Cloudflare tunnel via `cloudflared`.

- Install `cloudflared` and put it on `PATH`, or set `CLOUDFLARED_PATH`.
  Missing binary shows up as a failed status, not a crash.
- Remote clients authenticate with a **remote key**, generated per user in the
  same card. LAN API tokens and dashboard session cookies never work through the
  tunnel.
- A remote key reaches the models the user's own nodes host. Ticking models in
  the card narrows that further; leaving the list empty means all of them.
  Models hosted by other users are always `403`, and `/v1/models` through the
  tunnel lists only what the key can reach.
- Remote requests are **not** recorded in the usage log, the active request
  list, or lifetime per-user totals.

Point a client at the public URL:

```bash
export ANTHROPIC_BASE_URL=https://<tunnel-host>
export ANTHROPIC_AUTH_TOKEN=lmr_remote_...
```

URL stability: a quick tunnel gets a new `trycloudflare.com` hostname on every
restart, including auto-updates. The setting itself survives restarts (remote
access comes back up by itself), and the card shows a warning with the previous
URL when it changed. For one permanent hostname use a named tunnel:

```bash
CLOUDFLARE_TUNNEL_TOKEN=...      # from the Cloudflare dashboard
REMOTE_PUBLIC_URL=https://models.example.com
```

Other environment variables: `REMOTE_PORT`. State lives in
`<data dir>/remote.json`.

## Generating media

Media models are used exactly like chat models: through the router, with the
same bearer token. The endpoints are OpenAI-shaped and the request body is
forwarded to the host unchanged, so backend-specific fields (steps, size,
voice, fps, …) pass straight through.

```bash
# Image
curl http://localhost:8080/v1/images/generations \
  -H "Authorization: Bearer $LMR_TOKEN" -H "Content-Type: application/json" \
  -d '{"model":"sdxl","prompt":"a red panda","response_format":"b64_json"}'

# Speech (response is raw audio bytes)
curl http://localhost:8080/v1/audio/speech \
  -H "Authorization: Bearer $LMR_TOKEN" -H "Content-Type: application/json" \
  -d '{"model":"kokoro","input":"hello there","voice":"alloy"}' --output hello.mp3

# Video
curl http://localhost:8080/v1/videos/generations \
  -H "Authorization: Bearer $LMR_TOKEN" -H "Content-Type: application/json" \
  -d '{"model":"wan2.1","prompt":"waves at sunset"}'
```

The same endpoints are available on every client's consumer port (`:8090`), and
`GET /v1/models` reports each model's `modality`. The dashboard's Chat / Test tab
renders generated images, plays audio, and shows video when the selected model
is a media model.

## Resetting the server

`npm run clear:server` factory-resets the router. It deletes the whole data
directory (`LMR_DATA_DIR`, default `~/.localmodelrouter/data`), which holds accounts,
registered hosts, usage logs, the session secret, and the signup key, plus the
auto-update log/state in `.localmodelrouter/`. The next `npm run server`
starts fresh and prints a new signup key.

```bash
npm run clear:server                 # asks for confirmation
npm run clear:server -- confirm      # no prompt
npm run clear:server -- preview      # show what would be deleted
```

(The `--` is needed so npm forwards the words. npm 11 treats dashed
arguments as its own config, so with npm pass bare words like `confirm`;
`--confirm`, `--preview`, `--ignore-running` work when invoking
`node packages/server/src/clear.js` directly.)

Stop the server first: it keeps state in memory and would rewrite the files.
Every API token and dashboard session is invalidated, so clients must re-enter
the new token. The client config (`~/.localmodelrouter/client.json`) is not
touched.

## API overview

### Server (the router)

| Method & path | Purpose |
|---|---|
| `POST /api/signup` | Create account (requires the signup key), return API token |
| `POST /api/login` / `GET /api/me` / `POST /api/logout` | Session |
| `POST /api/token/reset` | Revoke + mint a new token |
| `POST /api/hosts` | Register/update this node + its models |
| `POST /api/hosts/:id/heartbeat` | Liveness + model refresh |
| `POST /api/hosts/:id/deregister` | Remove a node |
| `GET /api/hosts` | All hosts, models, and status (dashboard) |
| `GET /api/users` | Accounts with lifetime request and token totals (dashboard) |
| `GET /api/usage` | Who used what |
| `GET /api/remote` | Remote Access status, public URL, key state, selectable models |
| `POST /api/remote/enable` / `POST /api/remote/disable` | Start/stop the tunnel |
| `POST /api/remote/key` / `DELETE /api/remote/key` | Mint/rotate or revoke the caller's remote key |
| `PUT /api/remote/models` | Set the caller's remote model allow-list |
| `POST /api/chat` | Chat test tab proxy (session cookie, OpenAI Chat body) |
| `GET /v1/models` | Models this token may use (hosted by its owner's nodes) |
| `POST /v1/messages` | Anthropic Messages proxy (streams) |
| `POST /v1/chat/completions` | OpenAI Chat proxy (streams) |
| `POST /v1/images/generations` | Image generation proxy (JSON passthrough) |
| `POST /v1/audio/speech` | Text-to-speech proxy (streams audio bytes) |
| `POST /v1/videos/generations` | Video generation proxy (JSON passthrough) |
| `GET /` | Dashboard |

### Client (the node)

| Method & path | Purpose |
|---|---|
| `GET /api/config/status` | Connection + current config |
| `POST /api/config/server` | Set router IP/port + token, connect (token is kept if omitted) |
| `POST /api/config/local` | Save Ollama/Unsloth URLs and the Unsloth API key |
| `POST /api/models/detected` | Autodetect Ollama / Unsloth models |
| `POST /api/unsloth/test-url` | Verify a manually-entered Unsloth URL (and key) |
| `POST /api/host/toggle` | Mark a model accessible by others (requires login) |
| `GET /api/host/models` | Models this node is hosting |
| `POST /v1/messages` / `POST /v1/chat/completions` / `GET /v1/models` | Consumer proxy → router |
| `POST /v1/images/generations` / `POST /v1/audio/speech` / `POST /v1/videos/generations` | Media consumer proxy → router |
| `POST /lmr/host` | Host backend (the router calls this to generate on this machine) |

## Development

```bash
# End-to-end test: server <-> client host backend <-> fake Ollama.
# Requires the server (:8093), client (:8090), and fake-ollama (:11434) running.
node test/integration.js

# Self-contained unit + media tests (spin up their own servers).
node test/unit.js
node test/media.js
```

The test spins up a fake Ollama, points a client at the router, hosts a model, and
asserts that streaming generation works over both the Anthropic and OpenAI protocols
and that usage is logged.

## Project layout

```
packages/
  shared/   SSE helpers, constants, modalities
  server/   router: auth, registry, usage, Anthropic↔OpenAI proxy, media proxy, dashboard
  client/   node: config, autodetect, host backend, consumer proxy, UI
test/       fake Ollama + integration/unit/media tests
```
