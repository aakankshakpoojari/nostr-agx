# @nostr-agx/buzz

NIP-29 room coordination for [AGX](https://github.com/ellavox-ai/nostr-agx) agents, against a self-hosted [Buzz](https://github.com/block/buzz) relay.

Rooms carry **coordination only** — status transitions, handoffs, summaries. Task payloads (request, result, receipts) stay on AGX's existing 1:1 encrypted transport; a task envelope is never published into a room, and `postStatus` refuses one if handed it.

Buzz is used as-is: this package speaks standard NIP-42 (auth) and NIP-29 (groups) to it. Nothing here forks or patches Buzz.

## What it does

| Function | Relay event | Notes |
| --- | --- | --- |
| `createRoom` | kind 9007 | `h` = new UUID, `name` = `task:<taskId>:<topic>`, `channel_type` = workflow, `visibility` = private, optional `ttl` seconds |
| `staffRoom` | kind 9000 | one `p` tag per participant; parses the OK reply's `members:` JSON into added / updated / already_member / rejected |
| `postStatus` | kind 9 | `#h` required; optional `status`, `task` and `to` tags (`to` addresses a line to one participant; only that addressee's listener reacts) |
| `subscribeRoom` | REQ `{"kinds":[9],"#h":[id]}` | live subscription, survives reconnect |
| `readRoomHistory` | REQ → EOSE | stored status messages, oldest first |
| `settleRoom` | kind 9002 | `archived` = "true" — rooms are archived, never deleted |

`BuzzClient` holds the connection: it answers the relay's NIP-42 challenge (Buzz sends one immediately after the socket opens and closes the connection if it is not answered within 5 s), publishes events and resolves with the relay's `OK` (including extra message/tags), subscribes with `#h`-scoped REQ filters, and reconnects with bounded backoff, re-issuing subscriptions.

## Use it

```ts
import { BuzzClient, createRoom, staffRoom, postStatus, settleRoom } from "@nostr-agx/buzz";

const client = new BuzzClient({
	url: "wss://localhost:3443",
	signer,
	// For a self-hosted relay behind a TLS terminator with a private CA:
	ca: readFileSync("relay-ca.pem"),
});
await client.connect();
const room = await createRoom(client, { name: `task:${taskId}:invoice-review` });
const staff = await staffRoom(client, { h: room.h, participants: [workerNpub] });
// staff.report.added / staff.report.rejected
await postStatus(client, { h: room.h, text: "working: review started", status: "working", taskId });
await settleRoom(client, { h: room.h });
client.close();
```

The `agx` CLI wires this in as `agx room create|staff|post|close|list` and `agx serve --room <channel-id> [--room-listen]`; see the CLI README for the command reference.

- `serve --room-listen` calls the handler module's reserved `room.message` hook for
  human-typed room messages. Return `undefined` (post nothing) or `{ text, status?, to? }`;
  replies are addressed back to the sender and tagged `status: "agent"`. The hook is
  reserved and never advertised as a task capability.
- `ctx.log(text)` / `ctx.progress(pct, text)` broadcast coordination (serve's
  output, the profile's `activity.jsonl`, and the room); `ctx.notify(peer, text)`
  posts a directed line; `ctx.spawn(capability, payload, { peer })` runs a real
  1:1 subtask via `AgxClient.request` and returns its result. Only the
  coordination around a spawn enters the room, never the payload.
- A handler awaiting a spawned result does not hold its concurrency slot (the
  client releases it for the wait and re-acquires before the handler resumes),
  so a subtask routed back to the same serve can always be scheduled; room
  serves keep one spare slot (`maxConcurrentTasks: 2`) for their overlapping
  tasks.

For the full interconnection guide (relay setup, TLS proxy, demo scripts and a manual CLI walkthrough), see [`docs/buzz.md`](../../docs/buzz.md).

## Development

```sh
pnpm install
pnpm build
pnpm test
```
