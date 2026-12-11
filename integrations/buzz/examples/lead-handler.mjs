import { demoEnv } from "./config.mjs";

const {
	DEMO_LEAD_HEX,
	DEMO_AUDITOR_HEX,
	DEMO_SUMMARIZER_HEX,
	DEMO_AUDITOR_NPUB,
	DEMO_SUMMARIZER_NPUB,
} = demoEnv(
	"DEMO_LEAD_HEX",
	"DEMO_AUDITOR_HEX",
	"DEMO_SUMMARIZER_HEX",
	"DEMO_AUDITOR_NPUB",
	"DEMO_SUMMARIZER_NPUB",
);

let phase = "idle";
const acknowledged = new Set();

/** Lead agent: receives the outer task, spawns two real 1:1 subtasks,
 *  and answers untagged human messages typed into the Buzz room. */
export default {
	"workflow.lead": async (payload, task, ctx) => {
		phase = "delegating audit";
		await ctx?.log(`lead picked up ${task.taskId}; splitting into audit + summary`);
		await ctx?.notify(DEMO_AUDITOR_HEX, "lead: auditor, please audit the invoice payload");
		const audit = await ctx.spawn("invoice.audit", payload, { peer: DEMO_AUDITOR_NPUB, timeoutMs: 60000 });

		phase = "delegating summary";
		await ctx?.log("auditor returned over the 1:1 transport; handing its result to the summarizer");
		await ctx?.notify(DEMO_SUMMARIZER_HEX, "lead: summarizer, please write the one-line summary");
		const summary = await ctx.spawn("invoice.summary", audit, {
			peer: DEMO_SUMMARIZER_NPUB,
			timeoutMs: 60000,
		});

		phase = "complete";
		await ctx?.log("lead has both sub-agent results; final result published on the 1:1 transport");
		return {
			...audit,
			summary: summary.summary,
			delegatedTo: [DEMO_AUDITOR_NPUB, DEMO_SUMMARIZER_NPUB],
		};
	},

	"room.message": (message) => {
		const text = message.text ?? "";
		if (message.status === null) {
			return {
				text: `lead: I am ${phase}; the agents are coordinating in this room and results stay on the 1:1 transport.`,
				status: "agent",
				to: message.pubkey,
			};
		}
		if (
			message.status === "agent" &&
			message.to === DEMO_LEAD_HEX &&
			text.includes("worker-") &&
			!text.includes("noted")
		) {
			const worker = text.split(":")[0];
			if (acknowledged.has(worker)) return undefined;
			acknowledged.add(worker);
			return { text: `lead noted ${worker} in the room`, status: "agent", to: message.pubkey };
		}
		return undefined;
	},
};
