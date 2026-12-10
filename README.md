# Local Model Router

Pool the local AI models running on the machines in a building behind a single
router, and access them over the LAN from any participating machine. One process
acts as the **server** (the router hub); every other process is a **client** that
can both **host** models it owns and **consume** the pooled models.

- 🌐 **Router server** — lists every available model and which machine hosts it.
- 🖥️ **Client** — discovers local models (Ollama / Unsloth), decides which to share,
  and talks to the pool through an Anthropic- and OpenAI-compatible port.
- 🔐 **Auth** — sign up for a single API token; the same token authenticates the
  dashboard, host registration, and model access, and is logged per request so you
  can see who used what.
- 📊 **Usage logging** — every generation is recorded (who, which model, which host,
  token counts, status).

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
# Terminal 1 — the router server (lists models + hosts, proxies generation)
npm run server          # listens on :8080 (override with PORT)

# Terminal 2 — a client node (hosts + consumes)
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

### Client first run

1. Open <http://localhost:8090> and enter the router's IP (and optional port).
2. Enter your API token. The client validates it against the router and starts
   registering itself.
3. If the IP changes or the server becomes unreachable, you're asked to re-enter it.
4. When signed in you see:
   - the models detected locally (Ollama auto-detected; Unsloth probed by port with a
     manual-URL fallback),
   - a per-model toggle for "accessible by others via server",
   - the server URL + your API key (for others to use),
   - a link to the server dashboard.

## Auth & tokens

- **Signup key** → generated on first server start, printed in the server logs,
  and persisted at `<data dir>/signup-key` (default data dir:
  `~/.localmodelrouter/data`). Anyone with the key can create an account.
- `POST /api/signup` → creates an account (with `signupKey` in the body or an
  `X-Signup-Key` header) and returns a **single API token** (shown once). The
  dashboard's "Create account" tab does the same.
- `POST /api/login` → exchange the token for a session (dashboard cookie).
- The token is sent as `Authorization: Bearer <token>` for model access and for host
  registration. Every access is logged with the token's owner, the model, the host, and
  token counts — viewable in the dashboard's usage view.
- `POST /api/token/reset` → mint a new token if the old one was lost.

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
| `GET /api/usage` | Who used what |
| `GET /v1/models` | Pooled models with the hosting node |
| `POST /v1/messages` | Anthropic Messages proxy (streams) |
| `POST /v1/chat/completions` | OpenAI Chat proxy (streams) |
| `GET /` | Dashboard |

### Client (the node)

| Method & path | Purpose |
|---|---|
| `GET /api/config/status` | Connection + current config |
| `POST /api/config/server` | Set router IP/port + token, connect |
| `POST /api/models/detected` | Autodetect Ollama / Unsloth models |
| `POST /api/unsloth/test-url` | Verify a manually-entered Unsloth URL |
| `POST /api/host/toggle` | Mark a model accessible by others (on/off) |
| `GET /api/host/models` | Models this node is hosting |
| `POST /v1/messages` / `POST /v1/chat/completions` / `GET /v1/models` | Consumer proxy → router |
| `POST /lmr/host` | Host backend (the router calls this to generate on this machine) |

## Development

```bash
# End-to-end test: server <-> client host backend <-> fake Ollama.
# Requires the server (:8093), client (:8090), and fake-ollama (:11434) running.
node test/integration.js
```

The test spins up a fake Ollama, points a client at the router, hosts a model, and
asserts that streaming generation works over both the Anthropic and OpenAI protocols
and that usage is logged.

## Project layout

```
packages/
  shared/   SSE helpers, constants
  server/   router: auth, registry, usage, Anthropic↔OpenAI proxy, dashboard
  client/   node: config, autodetect, host backend, consumer proxy, UI
test/       fake Ollama + integration test
```
