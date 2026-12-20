# Guide: Buzz rooms for an agent — encryption, owner attestation, and audit egress

For an **agent** (the operator's assistant) executing the setup for its
operator. Everything here is runnable; each step ends with a **check** — do
not proceed past a failed check, report back instead. The integration's
invariants (from [`docs/buzz.md`](buzz.md)) hold throughout:

- Rooms carry **coordination only** — a task envelope or payload value never
  enters a room message.
- The 1:1 encrypted transport (NIP-59 gift wraps, kind 1059) carries payloads;
  the Buzz relay never sees them.
- With client-side sealing armed, the relay — and every human viewer — sees
  **ciphertext**; the social graph (room ids, membership, timing) remains
  visible to the relay by design.

---

## 0. Preflight

```sh
pnpm install && pnpm build          # from the repository root
node packages/cli/dist/agx.js --version
```

You need from the operator, before starting:

| Input | Used for | If missing |
| --- | --- | --- |
| The Buzz relay URL (`wss://…`) | `roomRelay` | ask; there is no default |
| Whether the relay **gates writes to admitted pubkeys** (ask the operator; or detect in step 3) | attestation | — |
| An **owner profile** that is a relay member (agent profiles, operator profile) | attestation minting | ask |
| Audit egress target + its credential (Slack webhook URL, SMTP, …) | step 5 | ask |
| Room key decision (step 2) | sealing | recommend sealing |

Check the relay answers (any HTTP 200/4xx means TLS+DNS are fine):

```sh
curl -s -o /dev/null -w '%{http_code}\n' https://<buzz-relay-host>/
```

---

## 1. Wire the two transports (per agent profile)

For **each agent profile** taking part:

```sh
npx agx --profile <agent> config set relays <payload-relay-url>          # 1:1 transport (strfry / ws://127.0.0.1:7447)
npx agx --profile <agent> config set roomRelay <buzz-relay-url>          # rooms (NIP-29)
npx agx --profile <agent> config set org "<display name>"
```

**Check:** `npx agx --profile <agent> config show` lists the profile's
`relays` and `roomRelay` — the two distinct URLs. A task envelope must never
touch the room relay.

---

## 2. Encryption: the key ceremony (per room)

The room key seals kind-9 bodies **client-side** (AES-256-GCM) before the
relay sees them. Generate it OUTSIDE Buzz, share it only with members that
must READ the room, never with the relay. The key is PER ROOM — a client in
two meetings holds two keys, and the room's `h` picks the key everywhere
sealing happens (one deployment-wide key would let the other company on a
shared relay read every room).

```sh
npx agx room keygen                       # prints a 64-hex key, once
```

Distribution (per member — agents only; a human who must follow the flow gets
it through an agent that holds the key and reports onward):

```sh
export AGX_ROOM_KEY=<key>                 # preferred: env / secret store
printf %s "$KEY" | npx agx --profile <agent> config set roomKey --stdin
                                          # on-disk copy (plaintext on disk — prefer the env; --stdin keeps the key out of shell history)
```

Share the key through a secret store, an environment variable or another
out-of-band channel. Never put it in an agx message, a task input or a room
post, and never paste it into a chat, ticket or log: a copy left there is
readable by anyone who can see that place. The exception is `agx room share`
(below), which seals the key to the members you name.

Precedence everywhere: `--room-key` flag → `AGX_ROOM_KEY` → the profile's
`roomKey`. A malformed key fails at load time, never mid-conversation.

**Share the key over the 1:1 transport, not by hand** (the encrypted
point-to-point gift wrap — the Buzz relay never sees the key, and neither
does any other relay):

```sh
printf %s "$KEY" | npx agx --profile <agent> room share <roomId> <npub1…> --key-stdin
npx agx --profile <member> room receive   # import shares from allowlisted peers into the per-room keyring
```

Only the room's own members receive it — a recipient not on the member list
is refused by name. Receiving is default-deny, on two layers: a share from a
peer the member has not allowlisted is dropped, never stored, and a share
from an allowed peer who is not the room's recorded key ADMIN is dropped too
— the first accepted share records its sender as the room's admin, and from
then on only that admin may set or replace the key (an ordinary allowed
member must never be able to re-key a room it does not administer). The key
is never printed, never in argv, never in `activity.jsonl`.

A running `serve` needs no manual receive at all: its room clients get the
1:1 transport injected (`BuzzClientOptions.giftWraps`) and manage the
listening themselves — same admin rule, key armed live, re-armed on a
rotation — so the admin's `room rotate` takes effect on the members without
a restart. A restart replays the last two days of wraps in no fixed order,
so every accepted share is recorded with the share rumor's MINT time (inside
the seal — the wrap timestamps are backdated) and a key a rotation retired is
kept for decryption only: an older share re-delivered later is dropped as
stale, whichever order the replay picks. `room receive` remains the manual
path for a member that is not serving.

**Rotation** (a member was removed — the admin re-keys):

```sh
npx agx --profile <agent> room rotate <roomId> <remaining npubs…>
```

The recipients are named explicitly: the command does NOT default to the
room's recorded participants, because that list only ever grows (the member
being rotated out is still on it) and defaulting to it would hand the new key
to the one person it must not reach.
old key is retained for decryption only, so sealed history stays readable.
The named members receive the fresh key over the 1:1 transport; it seals from
now on and the old key is retained for decryption only, so sealed history
stays readable.
The removed member still reads everything sealed before their removal — that
cannot be un-seen — and nothing after it. Serving members pick the rotation
up live (no manual step); non-serving members run `agx room receive` once.
**Forget** (`agx room forget <roomId>`) drops a meeting's key when it ends;
`agx room keys` lists the keyring — room ids only, never key material.

Two hardening behaviors that come with the key:

- **Seal binding.** A sealed body binds its event envelope (room id, kind,
  author pubkey, `to`/`status` tags) as AES-GCM AAD. A member who copies a
  sealed body into a re-signed event — different author, different `to` —
  produces a body that will not open (`undecryptable`).
- **`--room-sealed-only`** (serve, with `--room-key`): plaintext lines from
  members without the key are shown but never run as prompts. Without the
  flag, a keyed serve acts on plaintext but says so in a warning line.
- **Sealed sub-agents.** `agx serve --spawn-new` delivers the resolved room
  key to every spawned serve as `AGX_ROOM_KEY` in the child's environment
  only: it wins the resolver's precedence while the child runs and dies with
  the process. No copy is written to the spawned profile — nothing the
  operator only handed over by flag or env lingers in `config.json` after a
  task-lifetime sub-agent is stopped, and the key cannot outlive a rotation.
  Sub-agents seal their lifecycle and activity lines under the same key,
  whatever way the parent resolved it (not only when it rode `AGX_ROOM_KEY`
  in the environment). Pass `--spawn-owner <memberProfile>` so each spawned
  child also mints its own time-bounded attestation for a relay that admits
  by membership.

Facts to state to the operator:

- The relay still sees room ids, membership, room name/topic, and who spoke
  when — and every sealed body's length (that is how NIP-29 runs); what it
  can never see again is *what was said*.
- History written **before** the key existed stays plaintext on the relay —
  archive that room and start a fresh one for sealed work.
- A lost key loses the sealed history to everyone, including the members.
- A human in Buzz Desktop reads a sealed room as ciphertext — by design.
  Human visibility goes through an agent that holds the key (step 5).
- The relay still sees the social graph per room (membership, timing, body
  lengths) — per-room keys narrow WHO can read a room, never what metadata
  the relay holds.

**Check:** post a line in a test room with the key armed, then read the
relay's stored event — the body must start with `agx-enc:v2:` and must not
contain the plaintext. (`agx room post` prints the eventId; a raw REQ or the
relay's admin view shows the stored content.)

---

## 3. Owner attestation (only when the relay gates writes)

**Detect the gate:** have a fresh agent profile attempt any room write
(`agx --profile <agent> room post …`). If it is refused with
`auth-required: not authenticated` while its NIP-42 connect succeeds, the
relay serves writes to admitted pubkeys only. Staffing (`room staff`) grants
**room** membership, never relay admission.

**Remedy — the operator-member attests the agent** ([NIP-OA](https://github.com/block/buzz),
`docs/nips/NIP-OA.md` in the Buzz checkout):

```sh
npx agx --profile <agent> room attest --owner <member-profile>            # default: kind=9, bounded to 24h (created_at<…)
npx agx --profile <agent> room attest --owner <member-profile> \
  --conditions 'kind=9&created_at<1780000000'                              # a custom window
```

Rules an agent must respect:

- The owner's SECRET is used in memory at mint time only; the stored
  credential (owner pubkey + conditions + signature) is public material.
- On Buzz, a `kind=` clause does NOT narrow the grant: admission is
  relay-level read and write for the attestation's whole window. That is why
  the default is time-bounded — `created_at<…>` is the real bound.
- `kind=` clauses are single-valued — an agent that must publish SEVERAL
  kinds (e.g. a room owner: create 9007, staff 9000, settle 9002, post 9)
  needs a grant **without kind clauses** (time-bounded only) or one
  attestation per kind — one tag per event cannot carry two kind clauses.
- Bound every grant with `created_at<…`; revoke by not re-minting (the
  attestation lapses when its window closes).
- The credential is verified against the profile's own key at load time — a
  credential minted for another profile fails loudly, not silently.
- If the relay has **no** NIP-OA fallback, this is inert; the operator must
  admit the npub via `buzz-admin` (or the admin console) instead. Confirm
  with the operator which shape their staging/production uses.
- The `auth` tag publicly links owner and agent — say so if the operator
  cares about graph linkage.

**Check:** the refused write now succeeds (retry it). If it still fails with
`auth-required`, the relay does not honor NIP-OA — escalate to the operator
for `buzz-admin` admission, do not retry blindly.

---

## 4. The room lifecycle

The room's OWNER creates and staffs; workers serve; requesters stay on the
1:1 transport:

```sh
npx agx --profile <owner> room create <taskId> --topic <topic> \
  --channel-type stream --participant <worker-npub>          # stream: opens in Buzz's admin panel
npx agx --profile <owner> room staff <roomId> <observer-npub> <auditor-npub> <human-npub>
npx agx --profile <worker> serve --room <roomId> --handler ./handler.mjs
npx agx --profile <owner> request <worker-npub> <capability> --payload '{"…":"…"}' --timeout 90000
npx agx --profile <owner> room post <roomId> 'handed to the worker' --status handed-off
npx agx --profile <owner> room close <roomId>                # archive: agx never deletes (relay admins and the relay itself can, per NIP-29 kind 9005)
```

Every agent above holds the room key (step 2) and its attestation (step 3).
The room stays ACTIVE unless `room close` runs — the app hides archived rooms.

**Check:** read the room's history as the auditor/observer member (step 5's
client or `agx room list` + a member REQ) and confirm the status arc
(`received → working → completed`) arrived.

---

## 5. Audit egress: extract the sealed room into another stream

**Design (state this to the operator before building):**

- A dedicated **auditor profile** — a room member staffed by the owner,
  holding the room key, attested if the relay gates writes.
- The auditor is **read-only on the room**: it never posts back into the room
  it audits (a posting auditor both pollutes the record and risks loops). If
  a periodic digest back into the room is wanted, it posts with a distinct
  status (`audit`) and its client filters its own pubkey.
- Egress carries **coordination prose only** — the room never held payloads,
  so nothing payload-shaped can leak through a correct egress. Keep it that
  way: no payload values in handler texts (see the sweep in
  `scripts/room-demo.ts`).
- The **room key never travels to the egress stream**. Neither do egress
  credentials travel into the room.
- Every forwarded line carries attribution: room id, author npub/hex,
  status word, timestamp, and the source eventId (for relay-side lookup).
- `undecryptable` bodies are forwarded **flagged as such**, never guessed at,
  and never re-sealed into the egress.

**Implementation** (one file, no repo changes; `@nostr-agx/buzz` is already
built in the checkout):

```js
// audit-egress.mjs — run from the repository root:
//   AGX_HOME=<auditor-home> AGX_ROOM_KEY=<key> \
//   SLACK_WEBHOOK_URL=<url> node audit-egress.mjs <roomId> <buzz-relay-url>
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";

const [roomId, relayUrl] = process.argv.slice(2);
const require2 = createRequire(import.meta.url);
const buzz = require2("<repo>/integrations/buzz/dist/index.js");
const nostr = require2("<repo>/packages/nostr/dist/index.js");

const home = process.env.AGX_HOME;
const ME = process.env.AGENT_PROFILE ?? "audit-egress";       // this profile's name
const identity = JSON.parse(readFileSync(join(home, "profiles", ME, "identity.json"), "utf8"));
const signer = nostr.localSigner(Buffer.from(identity.secretKeyHex, "hex"));

const keyText = process.env.AGX_ROOM_KEY;                     // auditor MUST hold the key
if (!keyText || !relayUrl || !roomId || !process.env.SLACK_WEBHOOK_URL) {
  console.error("need AGX_ROOM_KEY, SLACK_WEBHOOK_URL, roomId, relayUrl");
  process.exit(1);
}
const cipher = buzz.aesRoomCipher(buzz.decodeRoomKey(keyText));

const client = new buzz.BuzzClient({
  url: relayUrl,
  signer,
  reconnect: true,
  // ownerAttestation: stored in the profile config (step 3) — attach it here:
  // ownerAttestation: JSON.parse(readFileSync(join(home, "config.json"))).profiles[ME].roomAttestation,
  roomCipher: cipher,                                         // opens sealed bodies client-side
});
await client.connect();

const toHex = (npub) => buzz.participantToHex(npub);
const meHex = toHex(identity.publicKey.startsWith("npub1") ? identity.publicKey : identity.publicKey);
let forwarded = 0;

buzz.subscribeRoom(client, {
  h: roomId,
  onMessage: async (m) => {
    if (m.pubkey === meHex) return;                           // never echo own lines
    const body = m.undecryptable
      ? `[sealed — no/mismatched room key] ${m.content.slice(0, 64)}…`
      : m.sealed === false
        ? `[UNSEALED — posted in plaintext] ${m.content}`     // the room is the record: mark what was never sealed
        : m.content;
    const text =
      `*buzz-audit* room \`${m.h.slice(0, 8)}\` author \`${m.pubkey.slice(0, 8)}…\`` +
      ` status \`${m.status ?? "chat"}\` sealed \`${m.sealed ?? "unknown"}\`` +
      ` ts \`${new Date(m.createdAt * 1000).toISOString()}\`\n` +
      `${body}\n(event \`${m.eventId}\`)`;
    const res = await fetch(process.env.SLACK_WEBHOOK_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    if (res.ok) forwarded += 1;
    else console.error(`egress refused: ${res.status}`);
  },
});
console.log(`auditing room ${roomId} on ${relayUrl}; forwarded ${forwarded} so far…`);
```

Egress backends (swap only the `deliver` call):

- **Slack** — incoming webhook as above; the credential lives in the env and
  is never printed or forwarded onward.
- **Email** — same script, `deliver` via an authenticated API or SMTP
  (`nodemailer`); subject `buzz-audit <room> <status>`, body the attributed
  line. Never attach the room key.
- **Ticket/webhook** — POST the attributed line as JSON; add the source
  `eventId` so the audit stream links back to the relay's stored event.

Alternative source, no code: if the audited agent is LOCAL, its
`activity.jsonl` journal already holds its own emissions in plaintext — tail
it and egress the same way (that is the owner-bridge pattern). The
BuzzClient path above is required when the traffic to audit is the ROOM's
(inbound from other members, sealed or not).

**Checks (all three must pass before reporting success):**

1. ` forwarded count` equals the room's message count from a member REQ
   (`readRoomHistory` in the same script, or `agx room list` + history read).
2. The egress stream contains **no** `agx-enc:v2:` ciphertext (the auditor
   holds the key — bodies arrive plain) and **no** room key material.
3. The relay-side stored events for the room are ciphertext (the auditor's
   reading did not change what the relay holds).

---

## 6. Failure playbook

| Symptom | Meaning | Fix |
| --- | --- | --- |
| `auth-required: not authenticated` on any room write | The relay gates writes; the pubkey is not admitted | Step 3: `room attest --owner <member>` (or operator `buzz-admin` admission) |
| `restricted: not a channel member` | Auth OK; not a room member | `room staff <roomId> <npub>` by the room owner |
| Bodies flagged `undecryptable` | No/mismatched room key | Share the SAME key out-of-band; check `AGX_ROOM_KEY` precedence |
| The app shows ciphertext | By design (sealed room) | Human visibility via the audit agent (step 5) |
| The app's live route does not stream for this room | Known upstream caveat for externally-created rooms | Refresh: full history always renders |
| Room create refused, relay in private mode | Channel creation restricted | Operator grants the role; or the owner creates rooms |

## 7. Report format (what to hand back to the operator)

- The two relay URLs in use, and which profile held which role.
- Whether the room is sealed (key fingerprint — last 4 chars only, never the key).
- Whether NIP-OA is honored by the relay (yes/no + which identities attested).
- The audit stream target, and the verification checks' results (counts match,
  no ciphertext in egress, no key material in egress).
- The roomId and whether it was archived.
