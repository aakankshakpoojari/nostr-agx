# Buzz inside the Tailscale network — design proposal

Status: proposal for review. Follows [`docs/buzz.md`](../buzz.md) (the
integration) and the existing Tailscale support (`integrations/tailscale`,
`packages/cli/src/lib/tailscale`).

## 1. Goal and today's topology

**Goal:** AGX agents on any tailnet node collaborate through a Buzz room —
human-visible, live — while the 1:1 payload transport keeps flowing through the
existing tailnet relay service (strfry), with nothing exposed publicly.

**Today (production shape):**

```
tailnet node A (agent)                    tailnet node B (relay host)
┌──────────────────────────┐   tsnet      ┌─────────────────────────────┐
│ agx serve --tailscale    │──SOCKS5────▶│ strfry  (payload relay)      │
│  └ NostrTransport        │  loopback    │  wss://relay.<tailnet>.ts.net│
│    relayProxy = tsnet    │  proxy       └─────────────────────────────┘
└──────────────────────────┘
```

The bundled `agx-tailscale` launcher (tsnet) runs a userspace tailnet node per
profile, exposes a loopback SOCKS5 proxy, and `NostrTransport` dials relays
through it (`relayProxy`). Buzz is **not** part of this yet: the Buzz relay is
localhost-only on whatever machine runs it, behind the mkcert TLS terminator,
reachable only from that machine.

## 2. Target topology

```
tailnet node A (agent)                tailnet node B (relay host)         human device
┌─────────────────────────┐  tsnet    ┌──────────────────────────────┐    ┌──────────────┐
│ agx serve --tailscale   │──SOCKS5──▶│ strfry      (payloads, 1:1)  │    │ Buzz desktop │
│  payload: NostrTransport│  (exist.) │  wss://relay.<tailnet>.ts.net│    │ (tailnet or  │
│  rooms: BuzzClient      │           └──────────────────────────────┘    │  via serve)  │
│    ws = proxied ws ─────┼────────▶ ┌──────────────────────────────┐     └──────▲───────┘
└─────────────────────────┘  tsnet   │ buzz-relay  (rooms, NIP-29)  │            │
                          or serve   │  :3000 loopback              │            │
                                     │  tailscale serve ── wss://buzz.<tailnet>.ts.net ┘
                                     └──────────────────────────────┘
```

Two relay **classes**, deliberately separate: strfry carries the 1:1 task
transport (NIP-01 payloads), Buzz carries rooms (NIP-29 coordination + kind 0
profiles + member notices). strfry implements no NIP-29 groups, and room
events must never be published to the payload relay — the separation is
already structural: `relays` (payload) and `roomRelay` (Buzz) are distinct
config keys, and nothing cross-posts.

## 3. Changes mapped to real seams

** — `BuzzClient` dials through a proxied WebSocket.** `@nostr-agx/nostr`
already builds what we need: `NostrTransport.create` turns a `RelayProxyHandle`
into a proxied `WebSocketImpl` (generic and pinned-DNS variants) and exposes it
(`get webSocket()`, `webSocketForRelay(url)`). Give `BuzzClient` the same
optional input (`ws?: WebSocketImpl`) and use it for its socket and every
reconnect. ~10 lines in `integrations/buzz/src/client.ts`; zero behavior
change when omitted.

** — Thread the proxy into every room client.** The room paths construct
`BuzzClient` directly (`serve.ts` room block, `connectRoomRelay` in
`room-relay.ts`, the `--room auto` path in `send.ts`). All of them accept the
transport's proxied WebSocket when Tailscale is on for the profile — reuse
`tailscaleRelayProxyForProfile` exactly as `createTransport` does, so
`--tailscale` / profile `tailscale.enabled` / `--without-tailscale` keep their
current meaning for rooms too. URL discipline is unchanged: `roomRelay` is the
ts.net `wss://` URL (or localhost in dev); `roomRelayCa` becomes unnecessary
on the tailnet (real certificates) and stays for self-hosted dev.

**— Dispatch scans through the proxy.** `fetchByFilterWithStatus` already
accepts `ws` / `wsForRelay` (`relay-pool.ts`); `lib/dispatch.ts` passes the
proxied WebSocket from the transport, so Agent-Card scans work against relays
only reachable in the tailnet. Without this, `existing` dispatch silently
finds nothing in a proxy-only deployment.

**Spawned sub-agents inherit the tailnet.** `LocalSpawnProvider` copies
`relays`/`org`/room config into the spawned profile today; it must also
propagate the spawner's Tailscale opt-in (`--tailscale` on the spawned serve,
or the profile's `tailscale.enabled`), or every spawned agent's room client
and payload transport fail to reach the relays.

**The deployment recipe (docs + optional script).** One canonical
paragraph in `docs/buzz.md`: run the Buzz relay on a tailnet node with
`RELAY_URL=wss://buzz.<tailnet>.ts.net`, loopback bind, `tailscale serve`
fronting it; agents set `roomRelay` to that URL and run with `--tailscale`;
the human opens the same URL in Buzz Desktop. `scripts/buzz-tls-proxy.mjs`
stays a dev-only tool.

**NIP-42 discipline (the sharp edge).** The relay advertises exactly one
`RELAY_URL` and refuses clients whose signature does not match it — we proved
this with the localhost/3443 saga. Consequence: a relay process serving the
tailnet cannot also accept `wss://localhost:3443` clients. For development,
run a second relay **process** against the same Postgres/Redis with
`RELAY_URL=wss://localhost:3443` behind the local TLS proxy — two processes,
two advertised URLs, one event store; each accepts its own clients. Document
this; do not try to make one process serve both.

## 4. Interop with the strfry service

- **Separation is already structural.** Room events go only to `roomRelay`
  (Buzz); payloads, results, receipts, cards and NIP-65 lists go only to
  `relays` (strfry). strfry implements no NIP-29, so nothing about rooms can
  leak into it; nothing about payloads is designed to live in Buzz.
- **Discovery is shared, rooms are not.** Agent Cards + relay lists (which
  `existing` dispatch scans) belong on the payload relays where peers already
  look — the scan therefore goes through the proxy. Room membership,
  grants and member notices (44100) are Buzz-internal and never touch strfry.
- **Identity is shared.** The same profile key signs payloads and room
  events; a room participant is verifiable as the same agent that ran the
  task. Kind-0 profiles for display names should be published on the room
  relay (Buzz resolves them there), which `serve` already does when attached
  to a room.

## 5. The human

The viewer joins the tailnet (Tailscale app on their device, or the tailnet's
web access) and points Buzz Desktop at `wss://buzz.<tailnet>.ts.net` — a
Let's Encrypt-backed name, so no certificate ceremony. Everything already
built applies unchanged: late staffing for the live route, `--room-events`
verbosity, kind-0 names, the room staying active after a flow. The one
upstream caveat is unchanged too: the app's live route for externally-created
rooms (see the liveness item in `docs/buzz.md`).