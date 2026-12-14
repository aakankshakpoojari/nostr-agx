# Activity sinks and agent spawning — design note

Status: draft for review. Follows the Buzz room integration
([`docs/buzz.md`](../buzz.md)); reshapes its handler-facing API before
more of it accretes.

Two goals, from reviewing what the integration actually required handlers to
write:

1. **Observability without Buzz.** Handlers should emit activity with no
   room/channel vocabulary at all; whether it shows up in a Buzz room, a log
   file, or both is local wiring.
2. **Spawning without plumbing.** A handler should say *what* capability it
   needs; the runtime decides *which* agent does the work (an existing one, or
   one created on demand) and handles trust, transport, and coordination.

## Principles

- **Local-first observability.** Nothing room-shaped ever crosses the AGX
  wire. The task envelope (request, result, receipt, cancel) is unchanged;
  observability is a property of the *serving side's* configuration. A remote
  peer cannot tell whether its requests are being watched, and cannot opt a
  peer's tasks into a room it does not control.
- **Buzz is a backend, not a concept.** No handler imports, mentions, or
  configures Buzz. The word "room" exists only inside the Buzz adapter and the
  human-facing CLI commands.
- **Isolation enforced per sink.** The no-task-envelope rule moves from
  "handlers are asked to behave" to the sink layer: the Buzz sink refuses
  envelope-shaped content before publishing; other sinks apply the rule that
  fits their medium.
- **Default deny survives dispatch.** Spawning resolves peers through the same
  allowlist that gates task execution today. Discovery finds candidates;
  authorization still decides.

## Part 1 — the activity primitive

Handler-facing, room-agnostic:

```ts
/** What a handler may emit. Never the task payload itself. */
interface ActivityEvent {
	level: "debug" | "info" | "progress";
	text: string;                      // human-readable line
	percent?: number;                  // progress events only
	taskId?: string;                   // filled in by the runtime
	data?: Record<string, unknown>;    // small, structured, non-payload
}

interface ActivitySink {
	emit(event: ActivityEvent): Promise<void>;
}
```

Handler API (the current third `room` argument of a task handler becomes
`ctx`):

```ts
export default {
	"workflow.lead": async (payload, task, ctx) => {
		await ctx.log("reading the invoice payload");            // info
		await ctx.progress(40, "line items checked");            // progress
		await ctx.notify(auditorNpub, "handing the audit to you"); // directed line
		const audit = await ctx.spawn("invoice.audit", payload); // Part 3
		return { … };
	},
};
```

That is the complete handler-facing surface — `ctx.log`, `ctx.progress`,
`ctx.spawn`, `ctx.notify`, and the `room.message` hook. No room vocabulary, no
Buzz names, nothing to migrate: the old terms (`postStatus`, `postTo`,
`handoffTo`, `delegate` as context methods) were born on this branch and ship
in no release, so the new names replace them outright and the demo handlers
are renamed in the same change.

Serve assembles the sink list from profile/flag config and fans every emission
out. Failures in a sink never fail the task (the rule `RoomStatusReporter`
already follows).

**`ctx.log` is broadcast-only.** A log line's audience is "whoever watches" —
`ActivityEvent` carries no `to`. If a line expects an answer or an action from
one specific peer, it is not a log: it is `ctx.notify(peer, text)`, the one
directed-line call, which the buzz sink renders with a `to` tag. The room
listener's reaction rules apply to human prose and directed lines only, never
to log output — loop safety by construction rather than by reply caps.

Built-in sinks, in this order of work:

| Sink | Behavior |
| --- | --- |
| `console` | prints the line to serve's output (today's behavior for handler prose) |
| `jsonl` | appends JSON lines to the profile directory — the durable local journal |
| `buzz` | the existing `RoomStatusReporter`, reduced to `ActivitySink` |

Config (local only):

```jsonc
"activity": {
	"sinks": ["console", { "type": "jsonl" }, { "type": "buzz", "room": "<channelId>", "events": "all" }]
}
```

`events` selects which lifecycle/activity classes reach that sink (`status`,
`log`, `all`) — the knob that replaces "did the handler call the coordination
API?".
Buzz-specific details (addressing via `to`, `status` tags, the reply cap) stay
inside the buzz sink; they are not API.

The `room.message` hook is unchanged and orthogonal: it is *inbound* human
interaction, not activity emission.

## Part 2 — room binding is local policy

`serve --room <channelId>` stays (one task, one room, adopt-on-first-task).
What is added is a declarative local binding, so long-running serves need no
room flag at all:

```jsonc
"rooms": [{ "capability": "invoice.review", "room": "<channelId>", "events": "all" }]
```

Serve consults bindings per accepted task; `agx room list` remains how a human
finds ids. Auto-creation sugar (`--room auto` on the requesting side, which
creates + staffs + binds a fresh room before sending the request) is local to
the requester and comes last.

## Part 3 — spawning

```ts
ctx.spawn(capability: string, payload: Record<string, unknown>,
          opts?: { mode?: "auto" | "existing" | "new"; peer?: string; timeoutMs?: number }): Promise<unknown>;
```

A pinned peer is an option, not a separate API: `ctx.spawn(capability, payload,
{ peer })`. A directed line that is not a task — coordination prose aimed at
one peer — is `ctx.notify(peer, text)`. There is no `delegate`, `postTo` or
`handoffTo` in the new surface; a handoff is a spawn whose result routes
onward (or an explicit notify when no task moves).

### `existing` — dispatch over Agent Cards

Resolution pipeline, each stage logged through the activity sinks:

1. **Candidates.** Agent Cards (kind 11337, `capabilities` array) on the
   profile's relays. Cards are fetched per author today; dispatch adds a
   bounded capability scan (relay REQ over card kind, client-side capability
   filter, hard caps on candidates — the SSRF/fan-out discipline of
   `packages/nostr/src/discovery.ts`).
2. **Authorization.** Only allowlisted peers survive. A card claiming a
   capability proves nothing by itself — the allowlist is the decision, the
   same as a direct `request`.
3. **Selection.** Deterministic scoring first: capability match, allowlisted,
   then most specific/verified card (NIP-05 verdict). Latency/health signals
   can join later without API change.
4. **Execute.** The chosen peer gets a normal 1:1 `AgxClient.request`; result
   returns to the handler.

### `new` — on-demand sub-agents

Agents are identity + process, so creating one is a **host** operation, not a
protocol one. The runtime delegates to a local `SpawnProvider` (the same shape
as `integrations/tailscale`: a host capability behind an interface):

```ts
interface SpawnProvider {
	start(spec: { capability: string; handler?: string; lifetime?: "task" | "long" }):
		Promise<{ npub: string; stop(): Promise<void> }>;
}
```

The CLI ships a provider that mints a throwaway profile under the serve's
home, starts `serve` with a handler template, and tears it down on task
completion (ephemeral identity, default-deny toward its spawner only). A host
without a provider gets a clear "no SpawnProvider configured" error — `new`
never silently falls back to `existing`, because "some agent answered" is not
what was asked.

### Coordination around spawns

Every spawn emits activity (dispatch stages, the delegation line, the
correlated completion) through the sinks. With the buzz sink configured, that
is exactly the room dialogue the demo handlers hand-rolled — handoff lines,
worker acknowledgements, status lines — with zero room code in the handler.
Directed lines (`to` tags) are the sink's rendering of the explicit
`ctx.notify` and spawn operations, using participants it knows (room members,
the task's parties); handler log lines themselves stay broadcast.

## Worked example — a local-LLM (Ollama) runner

AGX has no opinion about cognition, so "an Ollama agent" is a handler module —
in practice **one generic runner** shared by every LLM-backed agent, checked in
as an example handler at [`examples/ollama`](../../examples/ollama/README.md)
(not a package: AGX core ships no LLM dependency), with the model, host and
system prompt coming from per-agent config (env or profile). The demo's three
bespoke handlers (`lead`/`auditor`/`summarizer`) collapse into that runner plus
three prompt files.

```ts
// ollama-runner.mjs — the whole "LLM agent", once, for every capability
const OLLAMA = process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434";
const MODEL = process.env.OLLAMA_MODEL ?? "qwen3:8b";

export default {
	"workflow.lead": makeRunner("prompts/lead.md", { result: LeadResultSchema }),
	"invoice.audit": makeRunner("prompts/auditor.md", { result: AuditResultSchema }),
};

function makeRunner(systemPromptFile, { result }) {
	return async (payload, task, ctx) => {
		const messages = [
			{ role: "system", content: await readPrompt(systemPromptFile, { task, ctx }) },
			{ role: "user", content: JSON.stringify(payload) },
		];
		const tools = [spawnTool(ctx), notifyTool(ctx), reportProgressTool(ctx)]; // the only tools the model gets
		for (let step = 0; step < MAX_STEPS; step++) {
			const res = await chat(OLLAMA, { model: MODEL, messages, tools, think: true, format: step < MAX_STEPS - 1 ? undefined : result });
			if (res.message.thinking) await ctx.log(res.message.thinking, { level: "debug" });
			for (const call of res.message.tool_calls ?? []) {
				await ctx.log(`calling ${call.function.name}`, { level: "info" });
				const out = await executeTool(call, ctx); // spawn → AGX dispatch, not raw HTTP
				messages.push(res.message, { role: "tool", tool_name: call.function.name, content: JSON.stringify(out) });
			}
			if (!(res.message.tool_calls?.length)) return res.message.content; // parsed via `format`
		}
	};
}
```

### The mapping

| AGX concept (this note) | Ollama API |
| --- | --- |
| Task request: capability + payload + contextId/from | The `messages` array: system prompt from the capability's prompt file, the payload JSON as the user turn |
| `ctx.log(text, { level })` | Emitted around the tool loop. `message.thinking` (models that support `think`) maps to `level: "debug"`; tool-call decisions and results to `level: "info"` |
| `ctx.progress(pct, text)` | Tool-loop steps, or milestones of a `stream: true` call |
| `ctx.spawn(capability, payload)` | A **tool** exposed to the model (`spawn_subtask`). The runner never talks to peers over HTTP; the tool executes AGX dispatch and the result returns as a `role:"tool"` message |
| `ctx.notify(peer, text)` | The `notify_peer` tool: a directed room line (buzz sink renders the `to` tag) — never the payload |
| `room.message` hook | Human text from Buzz appended as one `user` turn into the running conversation (keyed by `contextId`); the next model answer returns as `{ text }` — an addressed room reply |
| Task result over 1:1 | Final assistant message, forced to the capability's result schema via `format` (structured outputs) |
| `--timeout` / depth guards | Tool-loop step budget + Ollama request timeout; `maxAutoDepth` still bounds agent-to-agent loops |
| `activity` sink config | The filter, inverted per the product decision: rooms default to `all` — the room IS the full log (thinking included). `log`/`status` quiet a shared room on demand; the `jsonl` journal always holds everything |

### Spawning in the Ollama world

- **`existing`:** each local LLM agent is its own AGX profile + `serve` with its
  own model (auditor on one model, summarizer on another); their Agent Cards
  advertise the capabilities. Dispatch's card scan + allowlist picks the peer —
  the lead model never learns npubs or relays.
- **`new`:** the `SpawnProvider` starts a fresh profile + `serve` with the
  requested runner template (`OLLAMA_MODEL` from the spec), scoped to the task,
  torn down after. "The lead created a sub-agent on demand" is the lead model
  calling the same tool with `mode: "new"` — the host decides whether that is
  allowed. The spawner also staffs the new agent into its room(s) (best-effort:
  it needs room admin) and starts it attached, so the sub-agent's statuses and
  activity stream into the room live.

### What keeps this safe

The model's only side channels are the three tools, and all are AGX-mediated:
`spawn` inherits the allowlist and default-deny trust, and tool arguments are
validated against the capability schema before anything goes on the 1:1
transport. The buzz sink's envelope guard applies to every emitted line, so a
model that recites the invoice into `ctx.log` cannot put the payload into the
room — and by product decision the room is the agent's full log by default
(thinking included): quiet it per room with `events: log` or `status` when
verbose is wrong for that space.

## Sequencing

1. `ActivitySink` + `ctx.log`/`ctx.progress`/`ctx.notify`; console, jsonl,
   buzz adapters (the buzz adapter is `RoomStatusReporter` behind the new
   interface — pure refactor, existing tests mostly stand). The demo handlers
   and their README drop the old `room.*` names in the same change.
2. `ctx.spawn` with `existing` dispatch (capability scan + allowlist + scoring).
3. `SpawnProvider` for `new`.
4. Local `rooms` bindings + `--room auto` sugar.

## Open questions

- Card scanning cadence and cache TTL for dispatch (per spawn is honest but
  chatty; a short TTL with an explicit `agx dir refresh` matches the
  doctor/listing model).

  **Decided (implementation):** per-spawn scan, no cache. A spawn is not a hot
  loop; honesty about who currently serves a capability beats a stale cache,
  and `answered: 0` is reported as UNKNOWN, never as "no agent serves this".
- Whether spawned sub-agents should appear in the room's members
  (kind 9000) automatically, or stay off-room and be represented only by the
  lead's coordination lines.

  **Decided (implementation):** yes — the spawner staffs the new agent into its
  bound room(s) and starts it attached, so its lifecycle and activity are in
  the room in real time. Staffing needs the spawner to have room admin; on
  refusal the spawn continues unattached with a room note.
- Where the generic LLM runner ships.

  **Decided:** example only — a checked-in handler module (like
  `integrations/buzz/examples/`), not a package and not documentation-only.
  A reference for host authors; AGX core ships no LLM dependency.
- Whether `ctx.log` accepts an audience hint.

  **Decided:** no — `ctx.log` stays broadcast-only (option B). Directed
  coordination is `ctx.notify(peer, text)` (a spawn's `{ peer }` option when a
  task moves); the buzz sink renders those with `to` tags. The listener
  reaction rules cover human prose and directed lines only, never log output.
4. Local `rooms` bindings + `--room auto` sugar.