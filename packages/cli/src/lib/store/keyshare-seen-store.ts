import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Replay protection for `agx room receive`: the wrap ids this profile has
 * already taken a key share decision on. The inbox window re-covers two days
 * of gift wraps on every poll (NIP-59 backdating), so without this a room's
 * OLD share would be re-imported over the rotation's new one — whichever
 * order the relay happened to page them in.
 *
 * A wrap id is recorded once its decision is final (imported or refused) —
 * a poll that fails before deciding leaves the wrap unseen and retried. The
 * file is a JSONL log capped by compaction; ids only need to outlive the
 * two-day window, so the cap is generous and the rewrite rare.
 */

const SEEN_FILE = "keyshare-seen.jsonl";
/** Generous: well past anything a two-day wrap window can deliver. */
const MAX_IDS = 20_000;

export class KeyShareSeenStore {
	private readonly path: string;
	private readonly seen: Set<string>;

	constructor(dir: string) {
		this.path = join(dir, SEEN_FILE);
		this.seen = new Set();
		if (existsSync(this.path)) {
			for (const line of readFileSync(this.path, "utf8").split("\n")) {
				if (line !== "") {
					this.seen.add(line);
				}
			}
		}
	}

	has(id: string): boolean {
		return this.seen.has(id);
	}

	record(id: string): void {
		if (this.seen.has(id)) {
			return;
		}
		this.seen.add(id);
		try {
			appendFileSync(this.path, `${id}\n`);
		} catch {
			// Losing a seen-record only costs a re-decision on the next poll —
			// never correctness (the decision logic is deterministic).
		}
	}

	/** Compact: rewrite the tail of the log when it grows past the cap. */
	compact(): void {
		if (this.seen.size <= MAX_IDS) {
			return;
		}
		const keep = [...this.seen].slice(-MAX_IDS);
		this.seen.clear();
		for (const id of keep) {
			this.seen.add(id);
		}
		try {
			writeFileSync(this.path, `${keep.join("\n")}\n`);
		} catch {
			// Same arithmetic as record(): a failed compaction costs a
			// re-decision, not correctness.
		}
	}
}
