# Official agy OAuth forwarder

This branch adds an embedded and optional standalone API gateway that delegates
every inference request to the official Antigravity `agy` CLI. It does not call
Google model APIs over HTTP from the gateway process.

```text
client -> vm2api agy forwarder -> official agy process (one-shot or resident)
       -> agy-managed Google OAuth -> Google
```

The implementation lives in `legacy/node/src/lib/agy-forwarder`. It is intentionally
separate from the existing CRAGGemini native-payload channel.

Local behavior changes, compatibility notes, test coverage and unresolved issues
are recorded in [agy-changelog](agy-changelog.md).

## What this does not do

- It does not use, copy, or redistribute CRAGGemini payloads or license files.
- It does not fabricate native signatures, device identities, or detection
  bypass state.
- It does not extract Google OAuth tokens and send them to a model endpoint.
- It does not claim that upstream cannot distinguish this gateway. The request
  path is an official `agy` process, but the gateway still adds API protocol
  adaptation and a downstream MCP tool loop.

## Protocol fidelity

- Downstream function declarations are forwarded into the private MCP server as
  their JSON Schema without reshaping the property tree. Tool arguments reach
  the API response as the object `agy` sent, and tool results return to `agy` as
  MCP text content.
- A fresh one-shot process has no memory, so the gateway replays the transcript
  as text. A resident process receives only the newest user turn in
  `auto`/`delta` mode. This is an API adaptation, not byte-for-byte Google wire
  traffic.
- Image, audio, and file parts are rejected with `unsupported_part`. Multimodal
  input is not bridged yet.
- Only OpenAI Chat Completions and Gemini `generateContent` /
  `streamGenerateContent` are exposed. Anthropic `/v1/messages` and
  `/v1/responses` are not implemented.
- The effective process TTL is the smaller of `AGY_SESSION_TTL_MS` and the
  panel `sticky` TTL.

## Prerequisites

1. Install the official Antigravity CLI. In embedded mode an administrator can
   do this from `Settings -> AGY 官方客户端`; the panel verifies the official
   manifest SHA-512 and extracts only the archive's single `antigravity` file.
   For standalone mode, put `agy` on `PATH` or set `AGY_BIN`.
2. Sign in with Google using the official CLI in the same `HOME` that will run
   the forwarder. Complete any account or model-access checks in the official
   client first. Embedded mode can start and complete this login from the panel.
3. Confirm that `agy models` works for that profile.
4. Use Node.js 22 or newer and run `npm ci` in this repository.

The standalone listener expects an existing `agy` login state. The embedded
vm2api panel can start the official login flow and submit its authorization code
on the administrator's behalf; neither mode imports or copies OAuth tokens.

## Embedded mode inside vm2api

`legacy/node/src/server.mjs` builds the same forwarder in-process, so a normal vm2api
deployment does not need a second listener, a forwarding token, or a hand-copied
login. `AGY_FORWARD_TOKEN` is only required for the standalone
`npm run start:agy-forwarder` listener; embedded mode calls the request handler
directly and authenticates with the caller's vm2api API key.

Environment used when embedding:

| Variable | Default | Purpose |
| --- | --- | --- |
| `AGY_BIN` | newest `~/.local/share/agy-official/*/antigravity`, else `agy` on `PATH` | Official CLI binary |
| `AGY_HOME` | `$HOME` | Directory whose `agy` login state is used |
| `AGY_INSTALL_ROOT` | `$AGY_HOME/.local/share/agy-official` | Panel-managed binary root |
| `AGY_INSTALL_PROXY` | `HTTPS_PROXY` / `ALL_PROXY` | Optional HTTP(S) proxy for manifest and archive downloads |
| `AGY_MODELS` / `AGY_MODEL` | all reported Gemini models / first | Model allow-list and default |
| `AGY_ROUTING_FILE` | vm2api `routing.json` | Live panel sticky/session settings |
| `AGY_PROCESS_MODE` | `resident` | `one-shot` starts a fresh agy per completed turn |

Panel flow:

1. Sign in to the vm2api panel as an administrator and open
   `Settings -> AGY 官方客户端`.
2. If AGY is not installed, press `安装 AGY`. After it is installed, press
   login, open the URL printed by `agy login --no-browser`, and paste the
   authorization code or the full callback URL back into the panel.
3. Create an API key with group type `gemini` and channel
   `AGY 官方客户端` (`gemini_channel=agy`).

The installer is Linux x64 only and runs inside the vm2api process. It locks
concurrent installs, downloads from the official updater manifest, verifies the
archive SHA-512, rejects traversal, symlinks and additional tar members, and
atomically publishes `~/.local/share/agy-official/<version>/antigravity`.
Installing while AGY is already running drops old resident sessions and makes
new turns use the newly installed binary without restarting vm2api. An explicit
`AGY_BIN` outside the managed root remains authoritative.

The key selects one of two implementations that share the same Gemini group
type:

| `gemini_channel` | Path |
| --- | --- |
| `crag` (default) | Existing hosted Gemini / CRAGGemini scheduler |
| `agy` | In-process AGY forwarder -> official `agy` -> Google |

An `agy` key is filtered to Gemini models reported by `agy models`, intersected
with the key's `allowed_models`. It never falls back to the CRAG scheduler, and
provider routes the channel cannot serve are rejected by the key's protocol
scope or answer `501 agy_protocol_unsupported`; either way they are never
proxied to CRAG. A request to a Gemini verb the channel does not implement,
such as `/v1beta/models/{model}:countTokens`, is refused rather than rewritten.
Panel logout also drops every live resident `agy` process, so the next request
cannot continue on a previous account session.

## Startup behaviour

Official `agy` authenticates when the process starts. With no valid login it
writes a final `result` frame with `status=ERROR` and
`error="authentication failed or timed out"` and exits with code 1, usually
before the first user message is written. The forwarder buffers a terminal
result that arrives while no turn is active and answers the next API turn with
it, so a missing login surfaces as `agy_result_error` instead of `agy_exited`.

The forwarder sets `AGY_CLI_DISABLE_AUTO_UPDATE=1` unless the operator defines
that variable, so an in-flight CLI update cannot change the protocol between
requests. Set it to `0` in the forwarder environment to allow updates.

## Start

```bash
cd /home/ubuntu/vm2api-agy
cp docs/agy-forwarder.env.example .env.agy-forwarder
# Edit the token, model, workdir, and any optional values.
set -a
. ./.env.agy-forwarder
set +a
npm run start:agy-forwarder
```

Keep `AGY_BIND=127.0.0.1` unless the gateway is behind a trusted reverse proxy.
The standalone bearer token must contain at least 24 characters; embedded
vm2api mode does not read it.

## Process mode

`AGY_PROCESS_MODE` selects how long one `agy` process lives:

- `one-shot`: every completed top-level HTTP turn starts a fresh
  `agy`. A tool-call continuation still reuses the process created for that
  turn, because the turn is not finished until the downstream tool results come
  back. The next turn replays the conversation into a new process.
- `resident` (default): the session pool keeps one `agy` per session key and reuses it
  across completed HTTP turns until it dies, the session is evicted, or the TTL
  expires.

`AGY_HISTORY_MODE` applies to resident sessions: `auto` replays a transcript to
a new process and sends only new turns to a live one, `replay` always sends the
full transcript, and `delta` sends only the newest user turn. `delta` is
rejected with `AGY_PROCESS_MODE=one-shot`, where replay is mandatory.

## Endpoints

OpenAI-compatible:

- `GET /v1/models`
- `POST /v1/chat/completions`

Gemini-compatible:

- `GET /v1beta/models`
- `GET /v1beta/models/{model}`
- `POST /v1beta/models/{model}:generateContent`
- `POST /v1beta/models/{model}:streamGenerateContent`

Authentication accepts `Authorization: Bearer ...`, `x-api-key`,
`x-goog-api-key`, or `?key=`. The Google-style `?alt=sse` option switches
`streamGenerateContent` to SSE. Without it, the response is a JSON array, as in
the current Gemini wire format.

## Tool loop

Downstream function declarations are registered through a private Unix-socket
MCP server. The official `agy` process starts a stdio shim that authenticates to
that socket. When `agy` calls a declared tool, the HTTP response returns either
OpenAI `tool_calls` or Gemini `functionCall` parts.

Official `agy 1.5.x` opens the MCP connection with the draft `server/discover`
method (protocol version `2026-07-28`), then falls back to
`initialize` (`2025-11-25`) when the bridge answers `method not found`. The
bridge serves only the `initialize` flow on purpose; the real-binary offline
test asserts that the client reaches `tools/list` and receives the downstream
declarations. It also verifies that a later `tools/list_changed` notification
is honored before any upstream connection is allowed.

Send the tool results back in the next request and repeat
`x-vm2api-session-id` from the previous response. The continuation resumes the
same `agy` process for that turn; resident mode may reuse it for later turns
too. A batch must answer every call in that batch exactly once. Unknown,
duplicate, incomplete, or stale results fail closed.

A continuation may also carry the next user prompt in the same request:
official agy can append `functionResponse` and a new user text inside one
`content`. The forwarder still submits the results to the parked call and adds
that text as a second MCP text block on the last result of the batch (32 KiB
cap). This reaches the live turn; it is not a new user turn, so the upstream
transcript keeps its original turn count.

Continuation failures happen before any output, so the gateway has not
committed a `200` yet. Missing or mismatched results return HTTP `409` with a
JSON body (OpenAI `tool_results_required`, Gemini
`error.details.reason=tool_results_required`), and the parked turn stays
resumable so the client can send the right results afterwards.

The session namespace includes the API token, model, and logical conversation
ID. Two API tokens cannot share a resident `agy` process even if they send the
same session header.

## Session policy

`AGY_SESSION_POLICY` accepts:

- `inherit` (default): follow `AGY_ROUTING_JSON.sticky.outbound_session`, so a
  panel value of `passthrough` preserves caller IDs and anything else rebuilds.
  When the value comes from `AGY_ROUTING_FILE`, the file is re-read as it
  changes so a panel update takes effect without restarting the gateway.
- `rebuild`: derive a stable gateway session from the caller anchor. This is the
  effective default when no routing override exists.
- `passthrough`: use the caller session ID as the public session ID.
- `fixed`: use one session per token and model.

The caller anchor is taken, in order, from a JSON-encoded `user_id` session in
request metadata, `sticky.header_keys`, and `sticky.body_keys`. The panel's
`sticky.enabled`, `sticky.header_keys`, `sticky.body_keys`,
`sticky.session_ttl_seconds` (or `sticky.ttl_seconds`), and
`sticky.outbound_session` are all honored from the routing file.

When sticky grouping is enabled and an explicit caller anchor is absent, the
forwarder also recognizes the official agy Gemini request shape. Official agy
1.5.x writes its local `Conversation ID` and matching `Artifact Directory Path`
into the generated
`systemInstruction` `<user_information>` block. Both values must agree before
the UUID is used, so ordinary prompt text cannot spoof a resident session. This
keeps a standard API-key-mode agy caller on one resident upstream session as its
`contents` history grows, even though it sends no session header.

`x-vm2api-session-id` is always honored, regardless of `sticky.enabled` or the
selected policy: it is the continuation token that parks and resumes an
in-flight tool call. `sticky.enabled=false` only stops stateless requests from
being grouped by transcript or caller headers. A caller that still supplies a
session header or body key keeps that identity; a request with no session
anchor at all gets a random session.

The session ID controls process reuse and cache locality. It is not the Google
OAuth account identity.

`AGY_ROUTING_JSON` takes precedence over `AGY_ROUTING_FILE`. To follow the
vm2api panel in standalone mode, point `AGY_ROUTING_FILE` at the deployment's
routing file, including a custom path selected by `KIN_ROUTING_FILE`. Embedded
mode already reads the same routing file as the vm2api process.

## Generation controls

The official `agy --input-format stream-json` user frame carries prompt content,
not `temperature`, `max_tokens`, `stop`, or Gemini `generationConfig`. This
gateway therefore does not silently pretend to forward those values.

Thinking effort is the exception: Gemini `generationConfig.thinkingConfig`
(`thinkingLevel`, or `thinkingBudget` mapped to a level) and OpenAI
`reasoning_effort` are bridged to the official `agy --effort` flag. Because the
flag is a process launch argument, effort is part of the session key: sessions
with different effort levels never share an `agy` process.

By default, non-empty generation controls are rejected with
`unsupported_generation_control`. Set `AGY_GENERATION_CONTROLS=ignore` only if
the operator explicitly accepts that those values will not reach `agy`. This is
a compatibility option, not parameter forwarding.

## Permission model

The forwarder always starts `agy` in strict mode and owns the `--settings`
document. Official `agy 1.5.x` accepts only `settings.json` keys there
(`toolPermission`, `allowNonWorkspaceAccess`, `useG1Credits`, `permissions`,
and similar). It rejects `mcpServers` with `unknown setting "mcpServers"` and
exits before a turn starts, so the forwarder never puts MCP servers into
`--settings`.

MCP servers are read by official `agy` from
`$HOME/.gemini/config/mcp_config.json`, a global file with no CLI or
environment override. To keep the operator's file untouched, every `agy`
process runs under its own session `HOME`:

- `.gemini/config/mcp_config.json` is written per session with the `vm2api`
  bridge entry (socket path, token, session key) and, with
  `AGY_ALLOW_OPERATOR_MCP=1`, the operator's other servers.
- Everything else in the real HOME, including
  `.gemini/antigravity-cli` (login state, installation identity, settings,
  conversation store), is symlinked, so Google sign-in is unchanged.
- The reserved server name `vm2api` cannot be redeclared in the operator file.

`AGY_SETTINGS_JSON.mcpServers` is rejected with a configuration error, because
`agy` itself rejects that key. Non-bridge servers from the operator's
`~/.gemini/config/mcp_config.json` are carried into the session only with
`AGY_ALLOW_OPERATOR_MCP=1`.

Headless print mode has no interactive approval path. Tools that would need
approval are auto-denied by `agy` itself; the bridge never receives them. The
forwarder detects `denied_actions` on a result frame and fails the turn with
`agy_tool_denied` instead of pretending the model finished.

Native filesystem, command, URL, and write tools are denied. The forwarder
replaces any operator `permissions.allow` entries with `mcp(*)`, so a settings
file cannot re-open native tool execution while the private MCP bridge remains
usable. A deny rule for all MCP tools is rejected at startup. Tool work that
needs to be performed by the API client must use the downstream function
declarations and the MCP bridge.

`AGY_EXTRA_ARGS_JSON` accepts additional CLI options, but forwarder-owned
arguments such as `--settings`, `--model`, `--mode`, `--output-format`,
`--input-format`, `-p`, `-m`, positional prompt arguments, and prompt
separators are rejected. Use an option's `--name=value` form when it needs an
attached value.

## Tests

The integration suite uses a fake `agy` fixture and does not need a Google
account:

```bash
npm run test:agy-forwarder
```

The fixture covers text, both streaming formats, tool continuation, session
reuse, dead-process recovery, timeouts, cancellation, malformed output, and MCP
client disconnects.

It also covers a real error frame written just before the child exits, so an
`authentication failed` result is reported as `agy_result_error` rather than
`agy_exited`.

### Offline tests against the real binary

These tests start the installed official binary, not the fixture, and point its
HTTP(S) proxy variables at a local black-hole proxy on `127.0.0.1`. The proxy
records `CONNECT` targets and returns `502`; it never forwards bytes to Google.
That checks the real `mcp_config.json` wiring, the real MCP handshake,
`tools/list_changed`, process startup, and that the observed model request goes
through the proxy:

```bash
npm run test:agy-forwarder:offline
npm run test:agy-forwarder:real
# or point them at another build
AGY_REAL_BIN=/path/to/antigravity npm run test:agy-forwarder:real
```

The offline tests assert that the private bridge reaches the MCP `initialize` /
`tools/list` stage, that the turn fails only after `agy` tries to use the local
proxy, and that the operator's global `mcp_config.json` is unchanged. They do
not prove model inference. `AGY_REAL_LOGIN=1` is the opt-in gate for running
the installed binary; the test does not use the model response. A proxy
environment variable is not a kernel-level network sandbox: a client that
ignores proxy settings could still attempt a direct connection. Use an
isolated network namespace or firewall when that guarantee is required.

The default model for all real-binary tests is `gemini-4-hydrogen-low`. Override
it with `AGY_REAL_MODEL` when the signed-in account exposes a different slug.

## Real-account tests

After the official CLI is signed in:

```bash
export AGY_FORWARD_TOKEN='replace-with-at-least-24-characters'
export AGY_MODELS='replace-with-one-slug-from-agy-models'
export AGY_MODEL='replace-with-one-slug-from-agy-models'
export AGY_WORKDIR="$PWD"
export AGY_BIND=127.0.0.1
export AGY_PORT=8799
npm run start:agy-forwarder
```

The automated suite starts the forwarder itself and needs the authenticated
official CLI. In this environment the host proxy is used only to reach Google
from `agy`; loopback traffic and the black-hole tests must bypass it:

```bash
HTTPS_PROXY=http://172.17.0.1:7897 \
HTTP_PROXY=http://172.17.0.1:7897 \
ALL_PROXY=http://172.17.0.1:7897 \
NO_PROXY=127.0.0.1,localhost \
AGY_REAL_MODEL=gemini-4-hydrogen-low \
npm run test:agy-forwarder:account
```

The suite covers plain and streaming inference, a downstream MCP tool
round-trip, resident-session context, and native-tool denial. If `agy` raises a
native tool event before the MCP bridge is active for that turn, the forwarder
fails closed with `agy_native_tool`; the test also asserts that the local file
contents do not leak into the API response.

For a manual check against the gateway started above, send one text request.
The gateway must start `agy` for the turn and must not open a direct Google
model endpoint connection itself. With the default
`AGY_PROCESS_MODE=one-shot` that process exits when the turn completes.

```bash
curl -sS http://127.0.0.1:8799/v1/chat/completions \
  -H "Authorization: Bearer $AGY_FORWARD_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"model":"'"$AGY_MODEL"'","messages":[{"role":"user","content":"Reply with OK"}]}'
```

If the CLI outputs a new event shape, the forwarder fails closed with a stable
`agy_*` error instead of guessing. Capture a redacted sample and update the
parser and fixtures together.
