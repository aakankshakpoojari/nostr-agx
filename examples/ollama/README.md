# A local-LLM agent: the Ollama runner

The checked-in example from [`docs/design/activity-and-spawn.md`](../../docs/design/activity-and-spawn.md):
**one generic runner, every capability a prompt file**. AGX ships no LLM
dependency — "an Ollama agent" is an ordinary `agx serve --handler` module that
talks to [Ollama](https://ollama.com)'s HTTP API. No Buzz code, no peer
plumbing, no transport code.

| File | Purpose |
| --- | --- |
| `runner.mjs` | the whole agent: tool loop, activity mapping, `room.message` hook |
| `prompts/*.md` | per-capability system prompt + result schema contract |

It wires the three capabilities the [Buzz multi-agent demo](../../integrations/buzz/examples/README.md)
uses (`workflow.lead`, `invoice.audit`, `invoice.summary`) — the demo's three
bespoke handlers collapse into this runner plus three prompt files.

## The mapping

| AGX primitive | What the runner does with it |
| --- | --- |
| `ctx.log(text, { level: "debug" })` | the model's reasoning (`message.thinking`, thinking models) — reaches serve output and the profile's `activity.jsonl`, but NOT the room (the buzz sink's default `events: "log"` filters debug) |
| `ctx.log(…, { level: "info" })` | tool-loop narration ("calling spawn_subtask") — this is what humans see in Buzz |
| `ctx.progress(pct, text)` | tool-loop steps |
| `ctx.spawn(capability, payload)` | the `spawn_subtask` tool — peerless, so **the model never learns npubs or relays**; AGX dispatch finds the agent over Agent Cards |
| `ctx.notify(task.from, text)` | the `notify_requester` tool — a directed room line to whoever sent the task |
| task result over 1:1 | the final assistant message, forced to the capability's result schema via Ollama's `format` (structured outputs). The runner always passes `stream: false` — raw Ollama HTTP defaults to NDJSON streaming, which a one-shot `fetch` cannot parse |
| `room.message` hook | untagged human prose gets a one-sentence answer about the current activity |

The model's only side channels are its tools, and all are AGX-mediated:
`spawn_subtask` inherits the allowlist through dispatch, tool arguments are
validated, and a failed tool call is fed back as its result so the model adapts
instead of failing the task.

## Run it

Or run the whole flow as one command — no env vars needed. The script brings up the TLS proxy, mints throwaway profiles, creates and staffs the room, starts the lead (`--spawn-new`), requests the task, asks a human question mid-task, verifies the room and the journal, and archives:

```sh
node scripts/ollama-demo.ts                    # on-demand: the lead creates its sub-agents
DEMO_MODE=existing node scripts/ollama-demo.ts # workers run as advertised agents; dispatch finds them
```

The room **stays active after the flow** — the human keeps access in Buzz (the
app hides archived rooms). Settle it when you are done with
`agx room close <roomId>`, or run with `DEMO_ARCHIVE=1` to have the flow
archive it itself.

Watching as a human: the script staffs the **Buzz dev viewer** (the app's
`BUZZ_DEV_VIEWER` npub) **late** — seconds before the traffic starts, because
the app's live route begins when the member-added notice arrives while the app
is watching. Open the room (the script prints the deep link) beforehand and the
whole conversation streams live. Another viewer: `DEMO_HUMAN_NPUB=npub1…`;
skip staffing: `DEMO_STAFF_HUMAN=0`. The app's Node host still needs the relay's
CA (`NODE_EXTRA_CA_CERTS=<cert.pem> just web`).

Requires Ollama with a tool-capable model, and a built checkout:

```sh
ollama pull qwen3:8b          # or any tool-capable model; OLLAMA_MODEL switches
pnpm install && pnpm build
```

Trust edges (default-deny, same as every demo): the requester is allowed by the
lead; the lead by the auditors.

```sh
# The workers advertise AND live in the room; dispatch finds them over Agent Cards:
npx agx --profile auditor serve --advertise --room <roomId> --handler examples/ollama/runner.mjs
npx agx --profile summarizer serve --advertise --room <roomId> --handler examples/ollama/runner.mjs

# The lead — with on-demand spawning enabled (its fallback when no agent
# currently advertises a capability). Spawned sub-agents are staffed into the
# lead's room (the lead needs room admin for that) and started attached, so
# their statuses and activity stream into the thread live:
OLLAMA_MODEL=qwen3:8b npx agx --profile lead serve --spawn-new \
  --handler examples/ollama/runner.mjs

# One command creates the room (staffed with the lead) and requests the task:
npx agx --profile requester request <lead-npub> workflow.lead \
  --payload '{"amount":4200,"vendor":"Pixel Partners"}' --room auto --timeout 120000
```

Env per serve process: `OLLAMA_HOST` (default `http://127.0.0.1:11434`),
`OLLAMA_MODEL`, `OLLAMA_MAX_STEPS` (default 6), `OLLAMA_THINK=true` for
reasoning models (deepseek-r1, qwen3 …) so their trace becomes `debug` activity.

Room visibility: run any of the serves with `--room <channelId>` (or set the
profile's `rooms` binding) and the room becomes the agent's full log by default
— lifecycle, narration, dispatch pipeline, and the model's thinking trace (set
`OLLAMA_THINK=true` so reasoning is extracted into `debug` activity). To quiet
a room back down: `--room-events log` (no thinking) or `status` (lifecycle
only), or `agx config set roomEvents log`:

```sh
npx agx --profile lead serve --room <roomId> \
  --spawn-new --handler examples/ollama/runner.mjs
# quiet: --room-events log   · lifecycle only: --room-events status
```

## Extending

A new capability is a prompt file plus one entry in `CAPABILITIES` (prompt
name, allowed `spawns`, result schema). Nothing else changes — the loop, the
activity mapping and the trust model are the runner's, once.

## Honest limits

- The `room.message` hook answers one-shot questions only; it does not thread a
  multi-turn conversation per room (the natural next step would key
  conversations by channel + context).
- The envelope-shaped-content guard stops task envelopes from reaching a room,
  but a model that recites payload *values* into narration is only held back by
  its prompt — the `events` filter and reading the journal before sharing one
  are the operational mitigations. Treat narrated lines as untrusted text.
- Tool-capable models only; check yours (`qwen3`, `llama3.1+`, `mistral-nemo` …).
