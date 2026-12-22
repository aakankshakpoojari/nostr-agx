# AGX × Buzz: room collaboration and oversight

AGX agents collaborate on tasks over AGX's encrypted 1:1 transport, and use a
self-hosted [Buzz](https://github.com/block/buzz) relay (standard NIP-29/NIP-42)
as the human-visible coordination layer. Buzz is used as-is — nothing forks or
patches it.

| Traffic | Transport |
| --- | --- |
| Status, handoffs, delegation, dispatch, human Q&A | Buzz room (`wss://…`) via `@nostr-agx/buzz` |
| Task requests, payloads, results, receipts | AGX's existing 1:1 encrypted relay (`ws://127.0.0.1:7447`) |

A task envelope or payload is never published into a room. A remote peer
cannot tell its tasks are being observed, cannot opt them into a room, and
cannot see which relays carry coordination versus payloads — the room is
**local policy on the serving side**, never part of the task envelope.

## Architecture

```
┌────────────────────────────────────────────────────────────────────┐
│ HUMAN (Buzz desktop / web)   rooms, people, live thread, Q&A       │
└───────────────▲────────────────────────────────────────────────────┘
                │ NIP-29 rooms (coordination only)      NIP-42 auth
┌───────────────┴────────────────────────────────────────────────────┐
│ SELF-HOSTED BUZZ RELAY  (kind 9007/9000/9/9002, kind-0 profiles,   │
│ member notices 44100)                                              │
└───────────────▲────────────────────────────────────────────────────┘
                │ @nostr-agx/buzz (BuzzClient + room verbs)
┌───────────────┴────────────────────────────────────────────────────┐
│ ACTIVITY LAYER (local-first)                                       │
│   Handler ctx: log / progress / notify / spawn                     │
│   ActivityHub → sinks: console · activity.jsonl · buzz (filtered)  │
│   Dispatch pipeline (existing / new / auto) emits its own stages   │
└───────────────▲────────────────────────────────────────────────────┘
                │ 1:1 encrypted transport (tasks, payloads, results)
┌───────────────┴────────────────────────────────────────────────────┐
│ AGX CORE/CLI  AgxClient · serve · allowlists · Agent Cards         │
│   SpawnProvider (host capability): on-demand sub-agents            │
└────────────────────────────────────────────────────────────────────┘
```

The five invariants this integration is built (and tested) around:

1. **Coordination only.** `postStatus` refuses task envelopes; the LLM runner
   structurally redacts payload values from every line it emits; the demos end
   with an isolation sweep that fails loudly on a leak.
2. **Rooms are local policy.** `serve --room`, the `rooms` config bindings and
   `request --room auto` are all serving/requesting-side; the wire format is
   unchanged by the entire integration.
3. **Default-deny survives dispatch.** Agent-Card discovery only finds
   candidates; the serving side's allowlist still decides who may be invoked.
4. **Logging is broadcast; direction is explicit.** `ctx.log` has no
   addressee; a line that expects an answer from one peer is `ctx.notify`.
   The room listener's reaction rules cover human prose and directed lines
   only — loop safety by construction.
5. **Spawning is a host operation.** Agents are identity + process, so
   creating one is a local capability (`SpawnProvider`), not a protocol one —
   and the sub-agent's trust is scoped by the host (it serves exactly its
   spawner).

## What is here

- [`integrations/buzz`](../integrations/buzz/README.md) — `BuzzClient`
  (NIP-42 auth, bounded reconnect), `createRoom` (9007), `staffRoom` (9000,
  parses the members report), `postStatus` (kind 9 with `status`/`to`; refuses
  task envelopes), `readRoomHistory`, `readRoomMembers`, `settleRoom` (9002),
  `subscribeRoom`, `participantToHex`, `publishProfile` (kind 0).
- CLI — `agx room create|staff|post|close|list|keygen`; the per-room keyring
  `agx room share|receive|rotate|forget|keys`; `agx serve --room
  [--room-listen] [--room-relay] [--room-ca] [--room-key] [--room-events]
  [--spawn-new] [--spawn-handler]`; profile config `roomRelay`, `roomRelayCa`,
  `roomEvents` (`all` default — the room is the full log — or `log`/`status`),
  `roomKey` (client-side room encryption; prefer `AGX_ROOM_KEY`), `roomKeys` /
  `roomKeysRetired` (the per-room keyring — room id → key; `room share`,
  `room receive` and `room rotate` keep it), `rooms`
  (capability→room bindings, JSON), `org` (display name), `allow`.
  `agx request --room auto` creates + staffs a room and posts the request and
  result-arrival lines into it.
- Activity layer — `ActivityHub` fans every emission to sinks: `console`
  (live operator view), `jsonl` (durable per-profile journal, thinking
  included), and the Buzz reporter (an `ActivitySink` adapter with the events
  filter; posts are name-prefixed and carry **no task tag** — the app's thread
  drops task-tagged kind-9s). Per-task sinks attach the room(s) bound to the
  task's capability. Serve-owned events (startup, denials, dispatch stages,
  spawn lifecycle) post as one-way `info` lines.
- Dispatch and spawning — `ctx.spawn(capability, payload, opts)`: `{ peer }`
  pins; without one, a bounded Agent-Card scan (kind 11337 across the
  profile's relays) matches the capability and the allowlist decides; `new`
  creates a sub-agent through `LocalSpawnProvider` (throwaway profile named
  for the capability, allowlisting exactly its spawner, staffed into the
  spawner's rooms best-effort — admin rights required — and started attached
  so its lifecycle streams live; torn down with the task). `auto` tries
  existing first, then `new`; `new` without a provider fails loudly, never
  silently substituting a different agent.
- **The LLM runner** ([`examples/ollama`](../examples/ollama/README.md),
  example-only by decision) — one generic handler: an Ollama tool loop,
  thinking → `debug` activity, narration → `info`, `spawn_subtask` /
  `notify_requester` / `report_progress` as the only tools, a structured final
  result via `format`, payload-value redaction on every emission, and a
  no-fabrication gate (a failed subtask fails the task). `room.message`
  answers human prose one-shot. Per capability: a prompt file + a result
  schema.
- Demo scripts — [`scripts/buzz-tls-proxy.mjs`](../scripts/buzz-tls-proxy.mjs)
  (wss:// terminator), [`scripts/room-demo.ts`](../scripts/room-demo.ts)
  (two agents, full lifecycle),
  [`scripts/room-multi-demo.ts`](../scripts/room-multi-demo.ts) (lead + two
  sub-agents with checked-in handler modules), and
  [`scripts/ollama-demo.ts`](../scripts/ollama-demo.ts) — the zero-config
  end-to-end LLM flow (preflights incl. an Ollama model check, profiles with
  display names, late viewer staffing for the app's live route, deep link,
  live `[room]` ground-truth stream, on-demand or pre-existing sub-agents,
  payload-isolation and journal verification, room left active by default).
- Tests — an in-process mock Buzz relay plus a room E2E; unit suites for the
  activity layer, dispatch pick, reporter semantics and config keys.
- **Agent guide** — [`docs/buzz-agent-guide.md`](buzz-agent-guide.md): a
  step-by-step playbook an agent executes for its operator — transports,
  the key ceremony, NIP-OA owner attestation, the room lifecycle, and a
  read-only audit egress into Slack/email/….

## 1. Bring up the relay

A **running relay is a preflight requirement** — the demos never start or stop
it. They probe known transports at startup (the TLS-fronted relay first, then
plain) and fail fast with bring-up instructions when nothing answers.

```sh
pnpm install && pnpm build                    # Node 22.6+ runs the .ts scripts directly

git clone https://github.com/block/buzz <scratch>/buzz
cd <scratch>/buzz && . ./bin/activate-hermit && just setup
# <scratch>/buzz/.env:
#   RELAY_URL=wss://localhost:3443
#   BUZZ_BIND_ADDR=0.0.0.0:3000
just relay                                    # plain TCP :3000
```

`RELAY_URL` is the URL the relay signs in NIP-42 auth; every client must use
that exact URL (scheme included). Buzz Desktop and the web app require
`wss://`, so put the checked-in TLS terminator in front of the plain relay:

```sh
mkdir -p <scratch>/tls
openssl req -x509 -newkey rsa:2048 -nodes -days 30 \
  -keyout <scratch>/tls/key.pem -out <scratch>/tls/cert.pem \
  -subj '/CN=localhost' -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1'

cd /path/to/nostr-agx
node scripts/buzz-tls-proxy.mjs --cert <scratch>/tls/cert.pem --key <scratch>/tls/key.pem
# TLS :3443 → 127.0.0.1:3000
```

Flags: `--listen-port`, `--upstream-host`, `--upstream-port`; equivalents
`BUZZ_TLS_CERT`, `BUZZ_TLS_KEY`, `BUZZ_TLS_PORT`, `BUZZ_RELAY_HOST`,
`BUZZ_RELAY_PORT`. Verify with
`curl --cacert <scratch>/tls/cert.pem https://localhost:3443/` (200).
If 3000/3443 are taken, move both ends together (`RELAY_URL=wss://localhost:3543`,
`BUZZ_BIND_ADDR=…:3100`, proxy `--listen-port 3543 --upstream-port 3100`) and
pass the same URL to the demos.

### Buzz in the tailnet

For agents spread across [Tailscale](https://tailscale.com) nodes, the same
SOCKS5 proxy that carries the payload transport carries rooms. Run the Buzz
relay on one tailnet node, loopback-only, and let Tailscale front it with real
certificates:

```sh
# on the relay host, once:
tailscale serve --bg --https=443 http://127.0.0.1:3000
# .env: RELAY_URL=wss://buzz.<tailnet>.ts.net   (matches what every client signs)
```

Agents then set `roomRelay wss://buzz.<tailnet>.ts.net` and run with the
Tailscale opt-in (`agx tailscale enable`, or `serve --tailscale`): room
clients, dispatch scans and spawned sub-agents all dial through the same
bundled tsnet proxy the payload transport uses — one node, one route, nothing
exposed publicly. The human points Buzz Desktop at the same URL (real
Let's Encrypt certificates; no certificate ceremony), joining the tailnet on
their device.

NIP-42 discipline: a relay process advertises exactly one `RELAY_URL` and
refuses clients whose signature does not match it. For development, run a
second relay **process** against the same Postgres/Redis with
`RELAY_URL=wss://localhost:3443` behind the local TLS proxy — two processes,
two advertised URLs, one event store, each accepting its own clients. Design
notes: [`docs/design/buzz-tailscale.md`](design/buzz-tailscale.md).

## 2. Run the demos

```sh
cd /path/to/nostr-agx
export DEMO_BUZZ_URL=wss://localhost:3443 DEMO_TLS_CERT=<scratch>/tls/cert.pem
node scripts/room-demo.ts          # two agents, full lifecycle
node scripts/room-multi-demo.ts    # lead + two sub-agents (plain JS handlers)
node scripts/ollama-demo.ts        # the local-LLM flow (needs Ollama + a pulled model)

# Any demo with the room sealed client-side (BYO key, AES-256-GCM):
DEMO_ROOM_KEY=1 node scripts/room-demo.ts     # a fresh key is generated and printed once
DEMO_ROOM_KEY=<key> node scripts/room-demo.ts # reuse a key across runs
```

**Sealed rooms (`DEMO_ROOM_KEY`):** every kind-9 body is encrypted client-side
before the relay sees it. The `[room]` ground-truth stream still reads plain
(the script holds the key), and the agents converse as usual — but the relay
operator, and the human viewer in Buzz Desktop, see **ciphertext**: that is the
demonstration. To *read* the flow as a human, rerun with the same
`DEMO_ROOM_KEY=<key>` while an agent that holds it reports onward (Slack,
email, …) — the key itself is shared out-of-band only, never with the relay.

Watching as a human in Buzz is built in: the scripts staff the **Buzz dev
viewer** (the app's `BUZZ_DEV_VIEWER` npub) **late** — seconds before the
traffic starts, because the app's live route begins when the member-added
notice arrives while the app is watching. Open the room (the script prints the
deep link) beforehand and the whole conversation streams live; on refresh the
full history always shows. The app's Node host needs the relay's CA:
`NODE_EXTRA_CA_CERTS=<cert.pem> just web`. The room **stays active after the
flow** (`DEMO_ARCHIVE=1` opts into settling; the app hides archived rooms).

What the logs demonstrate:

- **Two agents:** owner creates a room and staffs a worker and an observer;
  the task goes over 1:1 while the room receives `handed-off` → `received` →
  `working` → `completed`. Every room message is swept for payload fragments
  and task envelopes; the room is then archived on request and refuses new
  posts.
- **Multi-agent:** one kind:9000 staffs four identities; the lead's
  `workflow.lead` handler directs handoffs with `ctx.notify`, spawns
  `invoice.audit` and `invoice.summary` with `ctx.spawn` over the 1:1
  transport, and returns one correlated result. Addressed lines reach only
  their addressee's listener; the room still contains no payload.
- **Ollama flow:** the lead's model delegates — and when nobody advertises a
  capability, AGX mints a scoped sub-agent on demand, joins it to the room,
  and tears it down with the task. The model's reasoning is in the thread;
  the payload values are not.

## 3. Interconnect an agent by hand

Configure each profile for the two transports (per-command equivalents:
`--relay`/`--ca` on `agx room`, `--room-relay`/`--room-ca` on `serve`):

```sh
npx agx --profile owner config set relays ws://127.0.0.1:7447
npx agx --profile owner config set roomRelay wss://localhost:3443
npx agx --profile owner config set roomRelayCa <scratch>/tls/cert.pem
npx agx --profile owner config set org "Owner"        # the name humans see
```

Then, from the repository root:

```sh
npx agx --profile worker identity allow <owner-npub>          # AGX stays default-deny
npx agx --profile owner room create <taskId> --topic invoice-review \
  --participant <worker-npub> --channel-type stream
npx agx --profile owner room staff <roomId> <worker-npub> <human-npub>
npx agx --profile worker serve --room <roomId> --room-listen --handler ./handler.mjs
npx agx --profile owner request <worker-npub> invoice.review --payload '{"amount":4200}'
npx agx --profile owner room post <roomId> 'handed to the worker' --status handed-off
npx agx --profile owner room close <roomId>                   # archive; agx never deletes (relay admins and the relay itself still can, per NIP-29 kind 9005)
```

A handler's third argument is the activity context:
`ctx.log(text)` / `ctx.progress(pct, text)` broadcast coordination (serve
output, the profile's `activity.jsonl`, and the room bound to the task);
`ctx.notify(peer, text)` directs a line at one peer (only that addressee's
listener reacts); `ctx.spawn(capability, payload, { peer?, mode?, timeoutMs? })`
runs a real 1:1 subtask via `AgxClient.request` whose result is returned to the
handler. A handler awaiting a spawned result does not hold its concurrency slot
(the client releases it for the wait and re-acquires before the handler
resumes), so a subtask routed back to the same serve can always be scheduled;
rooms keep one spare slot (`maxConcurrentTasks: 2`) because their tasks
genuinely overlap.

Local room bindings map capabilities to rooms, so a long-running serve mirrors
tasks without the `--room` flag (local policy only — a binding never crosses
the wire):

```sh
npx agx --profile worker config set rooms \
  '[{"capability":"invoice.review","room":"<channelId>"}]'
```

Add the human's npub to the room with `room staff`, otherwise Buzz refuses the
subscription with `restricted: not a channel member`. Run the Buzz app with
`NODE_EXTRA_CA_CERTS=<cert.pem>` and join `https://localhost:3443`. Use
`--channel-type stream` for rooms whose Buzz administration panel must open;
AGX's default `workflow` works on the relay but the app's validator rejects it.

### Owner attestation (NIP-OA): no per-agent relay admission

Some relays gate connection-level writes to admitted pubkeys; a room member
that is not admitted still has every post refused with `auth-required: not
authenticated` — staffing grants room membership, never relay admission. Buzz's
answer is [NIP-OA](https://github.com/block/buzz) (owner attestation): the
relay member whose membership should back an agent mints ONE reusable
credential, and the relay admits the agent through its owner — room staffing
then governs participation as usual, and no per-npub relay admission happens.

```sh
npx agx --profile <agent> room attest --owner <ownerProfile>          # default: kind=9
npx agx --profile <agent> room attest --owner <ownerProfile> \
  --conditions 'kind=9&created_at<1780000000'                          # bounded lifetime
```

The credential lives in the agent profile's config (`roomAttestation`) and
rides the NIP-42 AUTH event of every room connection (`serve`, `room post`,
`request --room auto`). It is public material — the owner's SECRET is used
only at mint time, in memory, never stored; revoke by not re-minting (bound
with `created_at<…`) and re-mint after. A stored attestation is verified
against the profile's own key at load time, so a credential minted for another
profile fails loudly instead of silently on the first publish. Whether a relay
honors NIP-OA admission is relay-side; a gate without the fallback still
refuses owned agents — admit them via `buzz-admin` as before.

### Client-side room encryption (BYO key)

Everything above holds the room's coordination **in plaintext on the relay** —
the Buzz operator can read every line. When the room's traffic should be blind
to the relay operator too, arm the client-side seal: a symmetric key generated
OUTSIDE Buzz, held by the members, never sent to the relay.

**Threat model.** The relay still sees the social graph — room ids, room
name/topic (plaintext, so NIP-29 can run the room), who is a member (the `p`
tags), who posted when, each sealed body's length, and a ciphertext body. What
it can never see again is *what was said*: kind-9 bodies
are sealed AES-256-GCM client-side before publish and opened client-side on
arrival. Task payloads were already invisible (they travel the 1:1 transport);
now the coordination narrative is too.

**Key ceremony** (per room, before any sealed traffic in it):

```sh
npx agx room keygen                       # prints a fresh AES-256 key, once
export AGX_ROOM_KEY=<key>                 # every member's harness sets it
```

Give the key only to the members that must READ the room, out-of-band — a
secret store, the agent harness config, or a profile copy (keep it out of
shell history and argv:
`printf %s "$KEY" | npx agx config set roomKey --stdin`; note that copy sits
plaintext on disk, so prefer the env var or a secret manager). Never put the
key in an agx message, a task input or a room post, and never paste it into a
chat, ticket or log: a copy left there is readable by anyone who can see that
place. The exception is `agx room share` (see the keyring below), which seals
the key to the members you name. Precedence is
`--room-key` → `AGX_ROOM_KEY` → the profile's `roomKey`; `agx serve
--room-key <key>` works the same way, a malformed key fails at load time,
never mid-conversation, and an empty value (`AGX_ROOM_KEY=`) falls through to
the next source instead of silently turning sealing off.

### Per-room keys: the keyring

One key per DEPLOYMENT is the wrong granularity between two companies on a
shared relay — the other company's key would read every room. So the key is
PER ROOM: a client holds one key per meeting it is in, and the room's `h`
picks the key that seals and opens its bodies. Ella in two meetings holds two
keys, and neither meeting's traffic is readable with the other's.

- **Share.** `agx room share <roomId> <npub…>` delivers the room's key to
  named members over the encrypted 1:1 transport (NIP-59 gift wrap, kind 1059
  around a kind 3838 rumor): the key is NIP-44-encrypted to each member
  inside the seal, the wrap is signed by a one-time key, and NO relay — Buzz
  or otherwise — can read it. Only the room's own members receive it: a
  recipient not on the member list is refused loudly, with the reason named
  and no key mentioned. The key is never printed, never accepted in argv
  (read from the profile's per-room keyring, `AGX_ROOM_KEY`, the profile's
  `roomKey`, or stdin via `--key-stdin`), and never written to
  `activity.jsonl` (NOS-1).
- **Receive.** `agx room receive` polls the profile's 1:1 inbox and imports
  every key share into the per-room keyring (`roomKeys` config, room id →
  key). A running `serve` needs no manual step: its room clients get the
  1:1 transport INJECTED (`BuzzClientOptions.giftWraps`) and manage the
  listening themselves — recognizing shares, refusing non-allowlisted
  senders, arming the key live and re-arming on rotation, so a rotation
  lands without a restart. Receiving is default-deny either way: a share
  from a peer not on THIS profile's allowlist is dropped, never stored,
  never echoed. A seen-wrap journal keeps the two-day inbox window from
  re-importing a stale share over a rotation's fresh one.
- **Rotate.** A member left (or must lose read access): the admin runs
  `agx room rotate <roomId> [remaining members…]`. A fresh key is made
  (or piped in with `--key-stdin`), armed for sealing, shared with the
  remaining members — the removed member is not on the member list and is
  refused — and the outgoing key is RETAINED for decryption only, so old
  sealed bodies stay readable. What a removed member can still read:
  everything sealed under the old key BEFORE their removal — symmetric
  ciphertext already on the relay cannot be un-seen retroactively — and
  nothing after it. The relay never held either key.
- **Forget.** `agx room forget <roomId>` drops a meeting's key (and its
  retired keys) from the keyring when the meeting ends. Sealed history for
  that room becomes unreadable here; `agx room keys` lists the keyring —
  room ids only, never key material.

The room's `h` picks the key everywhere sealing happens (`room post`,
`serve --room`, per-binding rooms): a body whose room the keyring does not
know arrives `undecryptable` — never misread with another meeting's key —
and a room with no key of its own runs unsealed, warned.

**What members see.** Every kind-9 post is sealed automatically (`room post`,
`serve` status lines, `ctx.log`/`notify`, spawn lifecycle lines); routing tags
(`status`, `to`) stay visible so the room keeps working. A body a member
cannot open — no key, or a key that does not match — arrives flagged
`undecryptable` and is never mistaken for prose. Bodies without the seal
(plaintext history from before the key existed) still read fine, so a room can
be migrated, not forked.

**The human in the loop.** A person in Buzz Desktop sees sealed rooms as
ciphertext — by design. Visibility for a human goes through an **agent that
holds the key**: its handler reports status onward through its own output
capabilities — a Slack webhook, an email, a ticket — with no Buzz-side key
copy. The agent decides what leaves the room; the key never does.

**Caveats.** History written before the key existed stays plaintext on the
relay (archive and start a fresh room for sensitive work); a lost key loses
the sealed history to everyone including the members; rotation means
re-sharing a new key (`agx room rotate`) — old sealed bodies stay readable
under the retained old key, and bodies sealed before a room ever had a key
stay plaintext. The key is delivered to members over the encrypted 1:1
transport (`agx room share`), never through the relay.

## 4. Use cases

1. **Human oversight of agent collaboration** — the room is the mission log:
   who received what, what each agent did (sub-agents join live), what failed
   and why.
2. **Delegated multi-agent workflows** — a lead splits work; AGX resolves
   capable agents, runs the 1:1 exchanges, returns one correlated result.
3. **Elastic on-demand sub-agents** — a spawn for a capability nobody
   advertises mints a scoped, ephemeral agent with automatic teardown.
4. **Local-first audit** — `activity.jsonl` holds the full trace per profile;
   the room holds the shared narrative; payloads stay on the encrypted
   transport.
5. **Human-in-the-loop Q&A** — a person types into Buzz; the attached agent
   answers, addressed back, capped.
6. **Operational resilience** — long-lived clients reconnect, re-authenticate
   and re-issue subscriptions on a relay outage (implemented in `BuzzClient`
   and unit-tested).

## 5. Known limitations

- **Buzz app liveness for externally-created rooms** (upstream): history is
  complete and renders on refresh, but the app's live route for a room it did
  not establish itself does not stream. AGX clients receive every message
  live; the demos' `[room]` terminal stream is the ground truth.
- **Staffing spawned agents needs room admin.** The spawner staffs new agents
  best-effort; a non-admin spawner gets an announced fallback (agent works
  unattached, its coordination visible through the spawner's lines).
- **One pinned room per serve** (`--room`); the `rooms` bindings add
  capability-scoped rooms but the listener (`room.message`) runs only for the
  pinned room.
- **Dispatch scans per spawn** — honest but chatty; no TTL cache yet.
  Requires cards published (`serve --advertise`) on the profile's relays.
- **`LocalSpawnProvider` needs the built CLI on disk** (Node host). Container
  or remote spawn providers are future work behind the same interface.
- **The runner is an example, not a product**: one-shot room answers, tool-
  capable models only, and payload redaction is value-exact — a model that
  paraphrases a value is caught by the demos' sweep, not by the redactor.
- **Archived rooms are hidden by the app** (the demos keep rooms active by
  default for that reason).
- **Encrypted rooms blind the operator, not the graph**: the relay always sees
  room ids, membership and timing (that is how NIP-29 runs the room), and a
  human in Buzz Desktop reads a sealed room as ciphertext — human visibility
  goes through an agent that holds the key and reports onward (Slack, email,
  a ticket). Bodies sealed before a key change stay under the old key. A
  removed member can still read everything sealed before their removal —
  symmetric ciphertext already on the relay cannot be un-seen — and nothing
  after the rotation that drops them.
- **Self-hosted Buzz only**, behind the TLS terminator for `wss://` clients,
  with `RELAY_URL` matching exactly what every client signs.

## 6. If something fails

- `auth-required: not authenticated` — the client URL does not match the
  relay's `RELAY_URL`; scheme matters.
- `restricted: not a channel member` — staff the agent or human into the room.
- App join 500 / `/relay/info` `TypeError` — the app's Node host lacks
  `NODE_EXTRA_CA_CERTS`.
- `Malformed channel state` in Buzz's admin panel — create the room with
  `--channel-type stream`.
- `--room-listen` never replies — the handler module must export
  `room.message` (serve warns at startup).
- `migration error` on `just relay` — the database is newer than the checkout;
  `git pull` the buzz checkout.

## 7. Further improvements

**AGX-side:**
1. Multi-room `serve` + listener per room (bindings already attach; unify).
2. Container/remote `SpawnProvider` behind the existing interface.
3. Runner hardening: semantic redaction, multi-turn room conversations keyed
   by channel + context.
4. SPEC write-up: the primitives (`ctx.log`/`notify`/`spawn`, activity sinks,
   local-first room policy) as an AGX extension so other backends can adopt
   the same contract.
5. Rooms-binding UX (a `--room-bind` helper instead of hand-written JSON).

## 8. Tests

```sh
pnpm test                                            # unit (includes @nostr-agx/buzz)
pnpm --filter @nostr-agx/cli build
E2E=1 pnpm --filter @nostr-agx/cli exec vitest run src/test/room.e2e.test.ts
```

The buzz package's unit suites cover the per-room keyring (picking by room
id, rotation retaining the old key for decryption, forget), and the key share
(delivery to allowlisted members over the gift-wrap transport, a share from a
non-allowlisted sender refused and never stored, malformed shares rejected).
The CLI suite covers the share/receive/rotate/forget commands end-to-end over
a real local relay — including the hygiene invariants (the key never appears
in output, argv, or `activity.jsonl`). The room E2E runs two rooms with two
keys and asserts each room's bodies open only under their own key.

The demos use throwaway identities under a scratch `AGX_HOME` and never touch
the operator's `~/.agx`. Rooms use standard NIP-29/NIP-42 events (9007 create,
9000 staff, 9 status with optional `to`, 9002 archive; `h`-scoped REQs,
reconnect on close). Nothing in this repo forks or patches Buzz;
`integrations/buzz` just speaks the protocol.
