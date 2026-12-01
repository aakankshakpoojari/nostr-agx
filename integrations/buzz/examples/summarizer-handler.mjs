import { demoEnv } from "./config.mjs";

const { DEMO_SUMMARIZER_HEX, DEMO_LEAD_HEX } = demoEnv("DEMO_SUMMARIZER_HEX", "DEMO_LEAD_HEX");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Sub-agent B: receives `invoice.summary` over 1:1 from the lead and only
 *  announces progress in the room, addressed to the lead. */
export default {
	"invoice.summary": async (payload, _task, ctx) => {
		await ctx?.notify(DEMO_LEAD_HEX, "worker-b: acknowledged the delegated task; starting work");
		await sleep(1200);
		const result = {
			summary: `invoice from ${payload?.vendor ?? "unknown vendor"} is ${
				payload?.approved ? "approved" : "rejected"
			}`,
			writtenBy: "summarizer",
		};
		await ctx?.notify(DEMO_LEAD_HEX, "worker-b: summary finished — result published on the 1:1 transport");
		return result;
	},

	"room.message": (message) => {
		if (
			message.status === "agent" &&
			message.to === DEMO_SUMMARIZER_HEX &&
			(message.text ?? "").includes("lead:")
		) {
			return {
				text: "worker-b: acknowledged the lead note in the room; the task itself travels 1:1",
				status: "agent",
				to: message.pubkey,
			};
		}
		return undefined;
	},
};
