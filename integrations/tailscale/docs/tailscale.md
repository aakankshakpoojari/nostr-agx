# Tailscale integration

Tailscale is only a **network path**: this package starts a bundled `tsnet`
node, exposes an authenticated loopback SOCKS5 proxy, and hands that proxy to
`NostrTransport` as its `relayProxy`. No `tailscale` command, `tailscale serve`
rule, tailnet URL adoption, Funnel or public listener is involved. The relay
itself must already be reachable on the tailnet.

```
this machine                                    tailnet
┌────────────────────────────────────────┐       ┌──────────────────────┐
│ AGX → NostrTransport                  │       │ private Nostr relay  │
│        │ relayProxy: socks5h://…      │       │ wss://relay.*.ts.net │
│        ▼                              │       └──────────────────────┘
│ bundled tsnet node (SDK) ─────────────┼──────────────►
└────────────────────────────────────────┘
```

## Install

```sh
npm install @nostr-agx/nostr @nostr-agx/tailscale socks-proxy-agent
```

`@nostr-agx/tailscale` is an optional integration for `@nostr-agx/nostr`.
Installing the transport alone does not pull in the bundled binaries. Install
both packages, plus `socks-proxy-agent`, when you want this path.

## Use

```ts
import { AgxClient } from "@nostr-agx/core";
import { NostrTransport } from "@nostr-agx/nostr";
import { tailscaleRelayProxy } from "@nostr-agx/tailscale";
import WebSocket from "ws";

const agx = new AgxClient({
  transport: await NostrTransport.create({
    signer,
    relays: ["wss://relay.private.ts.net"],
    ws: WebSocket,
    relayProxy: tailscaleRelayProxy({
      authKey: process.env.TS_AUTHKEY, // direct argument
      hostname: "my-agent",
    }),
  }),
});
```

`tailscaleRelayProxy()` returns a lazy `RelayProxyInput`. The node starts when
`NostrTransport.create()` runs, and `transport.stop()` closes the subscriptions
first, then stops the Tailscale child process. The transport cannot be
restarted afterwards: create a new one, or start Tailscale once and pass its
`.url`.

## Auth keys are composable

`authKey` accepts a direct string, a provider, or a lazy callback. Providers
ship for the common sources, and `firstAuthKey` chains them in order:

```ts
import {
  customAuthKey,
  environmentAuthKey,
  firstAuthKey,
  oauthAuthKey,
} from "@nostr-agx/tailscale";

tailscaleRelayProxy({
  authKey: firstAuthKey(
    // 1. an explicit argument or secret manager value
    process.env.DEPLOYED_TS_AUTHKEY,
    // 2. the usual environment variables
    environmentAuthKey(),
    // 3. a short-lived, tagged key minted on demand
    oauthAuthKey({
      clientId: process.env.TS_OAUTH_CLIENT_ID!,
      clientSecret: process.env.TS_OAUTH_CLIENT_SECRET!,
      // tags default to ["tag:agx-agent"]
    }),
    // 4. anything else, e.g. your control plane
    customAuthKey(() => controlPlane.tailscaleKey(agentId), "control-plane"),
  ),
});
```

An absent source falls through to the next one. A source that returns a
malformed key fails loudly instead of falling through.

## A non-Tailscale control server (Headscale and friends)

Pass `controlUrl` to join a tailnet run by Headscale or another control
server that speaks the Tailscale coordination protocol:

```ts
tailscaleRelayProxy({
  authKey: process.env.TS_AUTHKEY,
  hostname: "my-agent",
  controlUrl: "https://headscale.internal",
});
```

The bundled launcher takes the same value as `--control-url`, which becomes
`tsnet.Server.ControlURL`. Unset, the node joins Tailscale's own control
plane, as before.

In the CLI the URL lives in the profile (and `agx tailscale status` shows
which control plane a node joins):

```bash
printf %s "$KEY" | agx tailscale enable --auth-key-stdin \
  --control-url https://headscale.internal
agx tailscale status   # control: https://headscale.internal
agx tailscale up
```

`AGX_TAILSCALE_CONTROL_URL` overrides the profile for one run, the same way
`AGX_TAILSCALE_OAUTH_*` do. The URL must be `https:`, or `http:` on a
loopback host (`localhost`, `127.0.0.1`, `::1`) for a Headscale on this
machine — a control URL carries the node's identity, so it never crosses a
real network unencrypted. Reset to the default with `--control-url ""`.
=## Joining an Ellaworx-managed tailnet

An Ellaworx tailnet broker (Ellaworx epic EL-461) exposes OAuth client
credentials at `POST https://<ellaworx>/api/tailnet/oauth/token` and answers
`{ "authKey": "tskey-…" }` — the direct-key shape `oauthAuthKey()` already
accepts, so no code is needed:

```ts
tailscaleRelayProxy({
  authKey: oauthAuthKey({
    clientId: process.env.ELLAWORX_CLIENT_ID!,
    clientSecret: process.env.ELLAWORX_CLIENT_SECRET!,
    tokenUrl: "https://<ellaworx>/api/tailnet/oauth/token",
  }),
  hostname: "my-agent",
});
```

With the CLI the same broker is just the OAuth route:

```bash
printf '%s' "$SECRET" | agx tailscale enable \
  --oauth-url https://<ellaworx>/api/tailnet/oauth/token \
  --oauth-client-id etc_… \
  --oauth-client-secret-stdin
agx tailscale up      # verify: joins an ephemeral node, then stops it
agx tailscale status  # readiness without printing any secret
```

Or per run through the environment (requires the profile's auth mode to be
OAuth, which the `enable` above sets):

```bash
AGX_TAILSCALE=1 \
AGX_TAILSCALE_OAUTH_URL=https://<ellaworx>/api/tailnet/oauth/token \
AGX_TAILSCALE_OAUTH_CLIENT_ID=etc_… \
AGX_TAILSCALE_OAUTH_CLIENT_SECRET="$SECRET" \
agx serve
```

- **Tags are assigned by the broker.** The key is minted server-side with the
  tags your Ellaworx policy defines; agx sends no tags on this path, so
  `--tag` and `AGX_TAILSCALE_TAGS` are ignored. Make sure the assigned tag is a
  grant source in your [tailnet ACLs](#tailnet-acls-for-agent-nodes).
- **A fresh key every run.** Each run mints a new single-use ephemeral key and
  joins as a new node; state is not reused unless you pass `--state-dir`.
  Revoking the client (or its secret) in Ellaworx stops future joins; a node
  already running keeps working until its key expires.
- **Credentials stay out of argv.** The client secret is piped on stdin (CLI)
  or read from the environment, never passed as a command-line argument.

With the login key's `tailnets:mint` scope, the CLI also provisions the client
itself: `agx tailscale enable --ellaworx` lists your organization's tailnet
assignments, mints the OAuth client (`tailnetCredentials.create`, named
`agx:<host>`), and stores the client id and secret for you — the
`--oauth-url`/`--oauth-client-id` pair above, with nothing to copy by hand:

```bash
agx tailscale enable --ellaworx [--tailnet <name>]
agx tailscale up
```

The scope comes with `agx login`; an older login without it (or a server that
predates the mint endpoints) exits 4 with a re-login remedy, and an
organization with no tailnet assigned exits 6.

## Routing scope

Tailscale routing is **all-or-nothing** for a transport: every relay
WebSocket—operator relays and peer-advertised NIP-65 relays—is dialed through
the tsnet proxy. Public relays are outside the tailnet, so unless you configure
the tsnet node's exit node, they will not be reachable over that path. Use this
integration for a tailnet-only transport, or split public and tailnet relays
across separate transports/profiles.

## Tailnet ACLs for agent nodes

The minted key gives the node the `tag:agx-agent` identity; your tailnet policy
still has to allow that identity to reach the relay. If the relay is published
as a **Tailscale Service**, the Service must be a grant destination.
`autoApprovers.services` only lets tagged hosts advertise and approve the
Service — it does not grant clients access to it.

```jsonc
{
  "tagOwners": {
    "tag:agx-agent": ["autogroup:admin"],
    "tag:load-balancer": ["autogroup:admin"]
  },
  "grants": [
    {
      "src": ["tag:agx-agent"],
      "dst": [
        "tag:relay-load-balancer", // direct access to relay hosts
        "svc:cluster-relay"        // access to the Service VIP / MagicDNS name
      ],
      "ip": ["*"]
    }
  ],
  "autoApprovers": {
    "services": {
      "svc:cluster-relay-stage": ["tag:relay-load-balancer"]
    }
  }
}
```

Use the Service's normal MagicDNS name in the relay URL (for example
`wss://cluster-relay.<tailnet>.ts.net`). `svc:…` is a policy selector, not a
hostname. If the Service itself has a service tag, you can grant `dst` to that
tag instead of the individual Service name.

## Bundled launcher

The native launcher for the host platform ships inside the package under
`bin/<platform>/`. Set `AGX_TAILSCALE_BINARY` to use your own build instead.
The binaries are cross-compiled from `launcher/` with:

```sh
pnpm build:launcher
```

`make -C launcher build-all` cross-compiles to `launcher/dist/<platform>/`,
then `scripts/stage-binaries.mjs` copies those files into `bin/`. Those
binaries are generated and are not checked in; stage them locally when testing.

## Troubleshooting

- **No auth key is configured** — set `TS_AUTHKEY` or
  `AGX_TAILSCALE_AUTH_KEY`, or configure one of the auth-key providers above.
- **OAuth `invalid_client`** — the authentication service rejected the client
  credentials. Re-check the client id and secret (for an Ellaworx broker, the
  `etc_…` id and the value piped on stdin — `printf '%s' "$SECRET"` keeps a
  stray trailing newline out), and confirm the client has not been revoked in
  Ellaworx. Nothing is sent to the node until a key has been minted.
- **The node joins but the relay is unreachable** — the tag the broker assigned
  has no ACL grant to the relay yet (see
  [Tailnet ACLs for agent nodes](#tailnet-acls-for-agent-nodes)). A grant
  destination must include the relay host tag or Service; `autoApprovers`
  alone does not grant clients access.
- **Proxy fails to join** — check the key has not expired, the device is not
  rejected in the admin console, and the tag exists in tailnet policy.
- **Join fails with a connection error to the control plane** — a
  `--control-url` (or `AGX_TAILSCALE_CONTROL_URL`) that the machine cannot
  reach, or that is not the control server's base URL, fails the join. Omit
  both to use Tailscale's own control plane.
- **A peer cannot connect** — the relay URL must be reachable on the tailnet
  and allowed by its ACLs. A wrong tag on the node is usually caused by a reused
  state dir.
- **No bundled launcher for this platform** — rebuild with
  `pnpm build:launcher`, or set `AGX_TAILSCALE_BINARY` to a local build.
