import { demoEnv } from "./config.mjs";

const { DEMO_AUDITOR_HEX, DEMO_LEAD_HEX } = demoEnv("DEMO_AUDITOR_HEX", "DEMO_LEAD_HEX");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Sub-agent A: receives `invoice.audit` over 1:1 from the lead and only
 *  announces progress in the room, addressed to the lead. */
export default {
	"invoice.audit": async (payload, _task, ctx) => {
		await ctx?.notify(DEMO_LEAD_HEX, "worker-a: acknowledged the delegated task; starting work");
		await sleep(1200);
		const amount = Number(payload?.amount ?? 0);
		const result = {
			amount,
			vendor: payload?.vendor ?? null,
			approved: amount < 10000,
			reviewedBy: "auditor",
		};
		await ctx?.notify(DEMO_LEAD_HEX, "worker-a: audit finished — threshold check complete");
		return result;
	},

	"room.message": (message) => {
		if (
			message.status === "agent" &&
			message.to === DEMO_AUDITOR_HEX &&
			(message.text ?? "").includes("lead:")
		) {
			return {
				text: "worker-a: acknowledged the lead note in the room; the task itself travels 1:1",
				status: "agent",
				to: message.pubkey,
			};
		}
		return undefined;
	},
};
