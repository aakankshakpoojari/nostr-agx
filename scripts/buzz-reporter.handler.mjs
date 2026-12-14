/**
 * A minimal handler that reports into the Buzz room through the activity
 * context — the same `ctx.log` pattern the room-demo's inline handler uses.
 *
 * Every `ctx.log` / `ctx.progress` line is broadcast to three sinks: serve's
 * console, the profile's `activity.jsonl` journal, and — because serve runs
 * with `--room` — the Buzz room as a kind-9 post. `ctx.notify` directs a line
 * at ONE peer instead (only that addressee's listener reacts to it). Payload
 * values stay out of the room by design: task payloads travel the 1:1
 * transport, the room carries coordination only.
 *
 * Run it (from the repository root):
 *
 *   npx agx --profile <worker> serve --room <roomId> \
 *     --handler ./scripts/buzz-reporter.handler.mjs
 *
 * Then trigger it from the owner/requester:
 *
 *   npx agx --profile <owner> request <workerNpub> invoice.review \
 *     --payload '{"amount":4200,"vendor":"Pixel Partners"}' --timeout 90000
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default {
	"invoice.review": async (payload, task, ctx) => {
		// Broadcast: lands in the Buzz room (kind 9, status `log`-ish line),
		// on the serve console, and in the profile journal.
		await ctx?.log(`review started — task ${task?.taskId ?? "?"}: reading the invoice payload`);

		await ctx?.progress?.(10, "checking the vendor");
		const vendor = payload?.vendor ?? "unknown vendor";

		await sleep(2000); // real work would happen here

		await ctx?.progress?.(60, `vendor "${vendor}" checks pass`);
		const amount = Number(payload?.amount ?? 0);

		// Directed: one peer sees this, the room does not. Keep payload values
		// out of the text — the room is the human-visible coordination layer.
		await ctx?.notify?.(task?.from, "amount is within policy — approving");

		await ctx?.log("review complete — returning the verdict");
		return { approved: amount < 10000, reviewedBy: "buzz-reporter", amount, vendor };
	},
};
