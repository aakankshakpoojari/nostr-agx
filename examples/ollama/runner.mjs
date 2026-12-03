/**
 * A local-LLM AGX agent: one generic runner, every capability a prompt file.
 *
 * This is the checked-in example from docs/design/activity-and-spawn.md. AGX
 * ships no LLM dependency — "an Ollama agent" is just a handler module that
 * talks to Ollama's HTTP API, and everything around it (transport, receipts,
 * trust, rooms) is AGX's job.
 *
 * The mapping:
 *   - the model's reasoning (`message.thinking`, thinking models) → ctx.log
 *     level "debug" — it reaches the profile's activity.jsonl, not the room
 *   - tool-loop narration → ctx.log level "info" — serve output, journal, room
 *   - loop steps → ctx.progress
 *   - the only tools the model gets are AGX-mediated: spawn_subtask (peerless
 *     — dispatch finds the agent, the model never learns npubs or relays),
 *     notify_requester (a directed room line to whoever sent the task), and
 *     report_progress
 *   - the task result is the final assistant message, forced to the
 *     capability's result schema via Ollama's `format` (structured outputs)
 *
 * Configuration (env): OLLAMA_HOST, OLLAMA_MODEL, OLLAMA_MAX_STEPS,
 * OLLAMA_THINK=true for reasoning models (they expose `message.thinking`).
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OLLAMA_HOST = process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434";
const MODEL = process.env.OLLAMA_MODEL ?? "qwen3:8b";
const MAX_STEPS = Number.parseInt(process.env.OLLAMA_MAX_STEPS ?? "6", 10) || 6;
/** Non-thinking models reject `think: true`; reasoning models need it for the
 * trace that makes `ctx.log(debug)` worthwhile. Opt-in for that reason. */
const THINK = process.env.OLLAMA_THINK === "true";

const PROMPTS_DIR = join(dirname(fileURLToPath(import.meta.url)), "prompts");

/** Per capability: a prompt file and the JSON schema the FINAL answer must
 * match (Ollama's `format`). `spawns` names the capabilities this one may
 * delegate — nothing else is exposed to the model. */
const CAPABILITIES = {
	"workflow.lead": {
		prompt: "workflow-lead.md",
		spawns: ["invoice.audit", "invoice.summary"],
		result: {
			type: "object",
			properties: {
				approved: { type: "boolean" },
				reviewedBy: { type: "string" },
				summary: { type: "string" },
			},
			required: ["approved", "reviewedBy", "summary"],
		},
	},
	"invoice.audit": {
		prompt: "invoice-audit.md",
		spawns: [],
		result: {
			type: "object",
			properties: {
				amount: { type: "number" },
				vendor: { type: "string" },
				approved: { type: "boolean" },
				reviewedBy: { type: "string" },
			},
			required: ["amount", "approved", "reviewedBy"],
		},
	},
	"invoice.summary": {
		prompt: "invoice-summary.md",
		spawns: [],
		result: {
			type: "object",
			properties: {
				summary: { type: "string" },
				writtenBy: { type: "string" },
			},
			required: ["summary", "writtenBy"],
		},
	},
};

/** Coarse activity state, read by the room.message hook to answer humans. */
const state = { capability: "idle", phase: "idle" };

/**
 * Structural payload hygiene: the runner KNOWS the payload, so it scrubs the
 * payload's values out of every line it emits. Models narrate their plans and
 * quote the data while doing it ("the amount is 4200 for Pixel Partners…") —
 * that prose must never reach the room. The room is a log of the WORK, never
 * of the data. Applied to log, progress and notify text.
 */
function makeRedactor(payload) {
	const values = [];
	const walk = (value) => {
		if (value == null) return;
		if (typeof value === "string") {
			if (value.length >= 3) values.push(value);
			return;
		}
		if (typeof value === "number" || typeof value === "boolean") {
			values.push(String(value));
			return;
		}
		if (Array.isArray(value)) {
			value.forEach(walk);
			return;
		}
		if (typeof value === "object") {
			Object.values(value).forEach(walk);
		}
	};
	walk(payload);
	// The payload as a whole, too (a narration that quotes the JSON verbatim).
	try {
		const flat = JSON.stringify(payload);
		if (flat && flat.length >= 3) values.push(flat);
	} catch {
		// non-serializable payload: the walked values still apply
	}
	return (text) => {
		let out = String(text ?? "");
		for (const value of values) {
			out = out.split(value).join("…");
		}
		return out;
	};
}

async function chat(body) {
	// `stream: false` is REQUIRED on the raw HTTP API: Ollama defaults to
	// streaming (NDJSON), which a single `res.json()` cannot parse.
	const res = await fetch(`${OLLAMA_HOST}/api/chat`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ stream: false, ...body }),
	});
	if (!res.ok) {
		throw new Error(`ollama ${res.status}: ${(await res.text()).slice(0, 300)}`);
	}
	return (await res.json()).message;
}

/** The model's only side channels — all AGX-mediated. `redact` scrubs payload
 * values out of every emitted line (models narrate their data). */
function buildTools(capability, task, ctx, redact) {
	const tools = [];
	const add = (fn, run) => tools.push({ function: fn, run });

	add(
		{
			name: "report_progress",
			description: "Report a progress milestone (percent 0-100) with a short human-readable line.",
			parameters: {
				type: "object",
				properties: { percent: { type: "number" }, text: { type: "string" } },
				required: ["percent", "text"],
			},
		},
		async (args) => {
			await ctx?.progress(Number(args.percent) || 0, redact(String(args.text ?? "")));
			return { ok: true };
		},
	);

	const spawns = CAPABILITIES[capability]?.spawns ?? [];
	if (spawns.length > 0) {
		add(
			{
				name: "spawn_subtask",
				description:
					"Run a sub-capability on another agent and await its result. AGX picks the agent; you never address one.",
				parameters: {
					type: "object",
					properties: {
						capability: { type: "string", enum: spawns },
						payload: { type: "object" },
					},
					required: ["capability", "payload"],
				},
			},
			async (args) => {
				if (!ctx) throw new Error("spawn_subtask needs the activity context (serve provides it)");
				return ctx.spawn(String(args.capability), args.payload ?? {}, { timeoutMs: 90_000 });
			},
		);
	}

	add(
		{
			name: "notify_requester",
			description:
				"Send one short coordination line to whoever sent this task. Coordination only — never include payload values.",
			parameters: {
				type: "object",
				properties: { text: { type: "string" } },
				required: ["text"],
			},
		},
		async (args) => {
			await ctx?.notify(task.from, redact(String(args.text ?? "")).slice(0, 200));
			return { ok: true };
		},
	);

	return tools;
}

async function executeTool(call, tools) {
	const name = call.function?.name;
	const impl = tools.find((tool) => tool.function.name === name)?.run;
	if (!impl) {
		throw new Error(`unknown tool "${name}"`);
	}
	const args =
		typeof call.function.arguments === "string"
			? JSON.parse(call.function.arguments)
			: (call.function.arguments ?? {});
	return impl(args);
}

function makeRunner(capability) {
	const spec = CAPABILITIES[capability];
	return async (payload, task, ctx) => {
		state.capability = capability;
		state.phase = "started";
		const redact = makeRedactor(payload);
		const system = readFileSync(join(PROMPTS_DIR, spec.prompt), "utf8");
		const messages = [
			{ role: "system", content: system },
			{ role: "user", content: JSON.stringify(payload) },
		];
		const tools = buildTools(capability, task, ctx, redact);
		const wire = tools.map(({ function: fn }) => ({ type: "function", function: fn }));
		/** A spawn that came back as an error (thrown, or an `{error}` result).
		 * The lead must NOT fabricate success over failed subtasks. */
		let subtaskFailures = 0;

		for (let step = 0; step < MAX_STEPS; step++) {
			state.phase = `step ${step + 1}`;
			await ctx?.progress(Math.round(((step + 1) / (MAX_STEPS + 1)) * 100), `step ${step + 1}`);
			const message = await chat({
				model: MODEL,
				messages,
				tools: wire,
				...(THINK ? { think: true } : {}),
			});
			if (message.thinking) {
				await ctx?.log(redact(message.thinking), { level: "debug" });
			}
			const calls = message.tool_calls ?? [];
			if (calls.length === 0) {
				break; // the model is done planning; the format-forced call finishes it
			}
			if (message.content) {
				// The narration that accompanies the tool calls. Models think in
				// this text — and quote the payload while doing it — so it goes
				// through the redactor like every other line.
				await ctx?.log(redact(message.content), { level: "info" });
			}
			messages.push(message);
			for (const call of calls) {
				await ctx?.log(`calling ${call.function?.name}`, { level: "info" });
				state.phase = `running ${call.function?.name}`;
				// A failed tool is fed back as its result: the model adapts or
				// finishes instead of failing the task outright.
				const output = await executeTool(call, tools).catch((error) => {
					if (call.function?.name === "spawn_subtask") {
						subtaskFailures += 1;
					}
					return { error: String(error?.message ?? error) };
				});
				if (
					call.function?.name === "spawn_subtask" &&
					output &&
					typeof output === "object" &&
					"error" in output
				) {
					subtaskFailures += 1;
				}
				messages.push({
					role: "tool",
					tool_name: call.function?.name,
					content: JSON.stringify(output),
				});
			}
		}

		// A spawn error is a FACT, not a hiccup to talk the model past: a lead
		// that "succeeds" over failed subtasks is fabricating. Fail the task
		// instead — the requester can retry with real information.
		if (subtaskFailures > 0) {
			throw new Error(
				`${subtaskFailures} subtask(s) failed — refusing to fabricate a result for ${capability}`,
			);
		}

		// Structured finish: one format-forced call with no tools.
		const final = await chat({
			model: MODEL,
			messages,
			format: spec.result,
			...(THINK ? { think: true } : {}),
		});
		if (final.thinking) {
			await ctx?.log(redact(final.thinking), { level: "debug" });
		}
		state.phase = "complete";
		try {
			const result = JSON.parse(final.content);
			// The redactor scrubs the values the model may have echoed into its
			// "structured" answer (it did once: the audit's own fields are the
			// payload's). The result travels 1:1 where the payload is allowed.
			return result;
		} catch {
			throw new Error(`the model's final answer is not the result JSON: ${String(final.content).slice(0, 200)}`);
		}
	};
}

/** `--room-listen`: untagged human prose from the room gets a one-sentence
 * answer about the current activity. Addressed agent lines are ignored — the
 * runner does not hold multi-turn room conversations (see the README). */
async function roomMessageHook(message) {
	if (message.status !== null) {
		return undefined;
	}
	const question = String(message.text ?? "").trim().slice(0, 500);
	if (!question) {
		return undefined;
	}
	try {
		const answer = await chat({
			model: MODEL,
			messages: [
				{
					role: "system",
					content:
						`You are an AGX agent in a team chat room. Current activity: ${state.capability} — ${state.phase}. ` +
						"Answer in one short sentence. Results travel a separate encrypted channel; never include task payload values in the room.",
				},
				{ role: "user", content: question },
			],
		});
		const text = String(answer.content ?? "").trim();
		return text ? { text, status: "agent", to: message.pubkey } : undefined;
	} catch {
		return undefined; // a room answer is garnish, never a failure
	}
}

export default Object.fromEntries([
	...Object.keys(CAPABILITIES).map((capability) => [capability, makeRunner(capability)]),
	["room.message", roomMessageHook],
]);
