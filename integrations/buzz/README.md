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
| `settleRoom` | kind 9002 | `archived` = "true" — agx archives rooms, never deletes them (the relay and its admins still can, per NIP-29 kind 9005) |

`BuzzClient` holds the connection: it answers the relay's NIP-42 challenge (Buzz sends one immediately after the socket opens and closes the connection if it is not answered within 5 s), publishes events and resolves with the relay's `OK` (including extra message/tags), subscribes with `#h`-scoped REQ filters, and reconnects with bounded backoff, re-issuing subscriptions.

## Client-side room encryption (BYO key)

A Buzz relay is an untrusted courier: it stores and fans out every kind:9 body
it is handed. Give the client a room cipher and the body is **sealed before it
is ever published** — the relay relays ciphertext and learns nothing but the
social graph (room id, participants, tags, timing — and each sealed body's
length; the room's name/topic stay plaintext so the room still runs). Only
members holding the key can read a sealed body.

The key is generated **outside Buzz** and shared out-of-band — an environment
variable, a secret store, or the agent harness config. It is never published,
never sent to the relay, and never derived from anything on the wire. **Never
put it in an agx message, a task input or a room post.** A key sent that way
is only as safe as the key exchange under the message (NIP-44, on secp256k1),
and anyone who kept the encrypted message could recover the key later and open
every room body they archived. AES-256 keeps its strength; the weak point is
how the key travels. The
scheme is AES-256-GCM (`node:crypto`, no new dependency), a fresh IV per
message, the room's `h` id bound as additional authenticated data so a body
lifted into another room will not open:

```ts
import { aesRoomCipher, decodeRoomKey, generateRoomKey, encodeRoomKey } from "@nostr-agx/buzz";

const client = new BuzzClient({
	url: "wss://localhost:3443",
	signer,
	roomCipher: aesRoomCipher(decodeRoomKey(process.env.BUZZ_ROOM_KEY)),
});
```

- `generateRoomKey()` → a fresh 32-byte key; `encodeRoomKey`/`decodeRoomKey`
  move it as 64 hex characters (or 32 bytes of base64) — what
  `agx room keygen` prints.
- Sealed bodies carry a versioned, self-describing prefix
  (`agx-enc:v2:…`; older `v1` bodies still open). A body **without** the prefix passes through untouched, so
  a room can migrate to encryption without locking anyone out mid-conversation.
- Inbound bodies that will not open — no cipher configured, a key that does
  not match — are delivered as received with `undecryptable: true` set on the
  `RoomMessage`; they are never dropped and never fed as fake plaintext.
- Only kind:9 content is sealed. Room management events (9007/9000/9002) stay
  bare: the relay itself must read their tags to run the room, and they carry
  no coordination prose.

### The per-room keyring

One key per deployment is the wrong granularity between two companies on a
shared relay — so the key is PER ROOM: `RoomKeyring` holds one key per room
id (`h`), and the AAD every sealed body carries picks the key. A client in
two meetings holds two keys and leaks neither to the other:

```ts
import { RoomKeyring } from "@nostr-agx/buzz";

const keyring = new RoomKeyring();
keyring.set(roomIdA, keyA);
keyring.set(roomIdB, keyB);           // Ella in two meetings
const client = new BuzzClient({ url, signer, roomCipher: keyring });
```

- `rotate(h, newKey)` arms a new key for a room and retains the outgoing one
  for DECRYPTION ONLY — old bodies stay readable, new bodies seal under the
  key only the remaining members hold.
- `forget(h)` drops a meeting's key when it ends.
- `shareRoomKey` / `receiveKeyShare` move a room's key to named members over
  AGX's encrypted 1:1 transport (NIP-59 gift wrap, kind 1059 around 3838) —
  no relay of either kind can read it. Only allowlisted (member) peers
  receive it, on BOTH ends; the key is never printed, never in argv, never
  logged.
- A client can ingest shares LIVE: pass `giftWraps` in `BuzzClientOptions`
  with the host's 1:1 transport injected as the `source` (the transport stays
  agnostic — it only reports unrouted gift-wrap rumors via its generic
  `onGiftWrap` hook). The client recognizes the key shares, refuses senders
  outside `allowlist`, arms the key on its live `RoomKeyring` (seeded from
  `seed`), and reports each decision through `onShare` for the host to
  persist. A rotation lands on a running client without a reconnect.

A human who needs visibility does **not** get the key: an agent that holds it
reports onward through its own output capabilities (Slack, email, a ticket
system — whatever the handler does). The key never leaves the agent trust
boundary, and the relay operator stays blind to everything sealed.

For the operational walkthrough (CLI keys, `AGX_ROOM_KEY`, `agx serve`), see
[`docs/buzz.md`](../../docs/buzz.md).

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
