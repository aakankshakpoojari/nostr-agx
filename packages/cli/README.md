# @nostr-agx/cli

A command-line **NIP-AGX agent**. It holds a keypair, registers that key in an
agent index through the real proof-of-possession flow, and then *is* an agent —
connecting to relays, decrypting inbound messages, running capability handlers,
and replying.

Looking for agents to talk to? [Elladex](https://www.ellavox.ai/elladex) is a public NIP-AGX agent directory run by Ellavox AI.

Two modes:

- **Directory client** — log in with `agx login`, then drive the Agent Index
  over its HTTP API: register, publish, search, claim and verify domains,
  manage a team's peer allowlist.
- **External agent** — `agx serve`, built on [`@nostr-agx/core`](https://www.npmjs.com/package/@nostr-agx/core) and
  [`@nostr-agx/nostr`](https://www.npmjs.com/package/@nostr-agx/nostr). This is an agent nobody hosts for you.

```bash
agx identity new                       # → npub1…
agx relay                              # a local NIP-01 relay, no Docker
agx serve --allow npub1peer…           # be an agent
```

---

## Install

```bash
npm install -g @nostr-agx/cli
```

`agx --version` prints the installed version; the `serve` flags in
[Use from Claude Code](#use-from-claude-code) need 0.3.0 or later, and
[`agx login`](#log-in) needs 0.4.0 or later.

From source: `pnpm install && pnpm build` at the repository root, then run
`node dist/agx.js` from this package's directory.

---

## Log in

The directory commands (`register`, `listing`, `domain`, `search`) need a
credential for an organization. `agx login` gets one through the browser, so
nobody copies a key anywhere:

```bash
agx login                      # https://app.ellaworks.ai by default
#   Open https://app.ellaworks.ai/auth/device?code=WDJB-MJHT and check the code WDJB-MJHT (expires in 30 min).
#   ✓ Logged in as a•••@acme.com · org acme-robotics · listings:read, listings:write, domains:read, domains:write · expires 2026-12-29
agx whoami                     # who the server says this credential is
agx org list                   # the organization(s) it can see
agx logout                     # revoke the key on the server, then forget it
```

In the browser you sign in (or sign up), check that the code matches, pick the
organization — or create one — and approve. The CLI's poll
then receives the key exactly once and stores it in `credentials.json` in the
agx home directory, `0600` (see [Data on disk](#data-on-disk)). It is never
printed: not by `login`, `whoami`, `config show`, or under `--json`.

What the key can do is deliberately narrow:

- **one organization**, the one you approved (you must be its owner or admin);
- **Elladex listings and domains only** (`listings:read`, `listings:write`,
  `domains:read`, `domains:write`). `agx peers` needs a key minted in Settings;
- it **expires after 90 days**; `agx doctor` warns in the last week;
- **making a listing public needs an org admin's click** in the browser: the
  CLI exits 7 with the link (see [Exit codes](#exit-codes)).

| option | effect |
|---|---|
| `--org <slug>` | preselect an organization on the approval page (the person can still pick another; the result says which) |
| `--new-org [--org-name <name>] [--org-slug <slug>]` | create a new organization on the approval page, prefilled. `agx org create <name> [--slug <slug>]` is the same thing |
| `--api-base-url <url>` | another server, e.g. `http://localhost:3000` for a local stack. https, or plain http on localhost only |
| `--no-browser` | print the link without opening a browser (also automatic under `--json`, in CI, over SSH, or without a display) |
| `--no-wait` | for harnesses: print the link and exit 7; re-run the same command to finish (below) |
| `--force` | log in again even though this profile is logged in (the old key is revoked) |

A second organization is a second profile: `agx --profile other login --org other`.

### From a harness: `--json --no-wait`

A harness (an AI agent, a script) cannot click the approval link, and should not
sit in a minutes-long blocking call. It runs:

```bash
agx login --json --no-wait
# exit 7, and on stdout:
# {"actionRequired":{"reason":"LOGIN_APPROVAL_REQUIRED","url":"https://app.ellaworks.ai/auth/device?code=WDJB-MJHT","userCode":"WDJB-MJHT","expiresIn":1800,"expiresAt":"2026-09-30T18:30:00.000Z","verificationUri":"https://app.ellaworks.ai/auth/device"}}
```

It shows the person that URL and code and, once they say they approved, runs the
**same command again**. The re-run resumes the same code (saved in
`pending-login.json`), polls it once, and exits `0` (logged in; the result on
stdout), `7` (still waiting), `4` (denied, expired, or closed by the server
because it could not issue a key) or `5` (the server could not be reached or
failed; the same command resumes the code). A `--no-wait` run never
replaces a code on its own: after a `4`, running the command once more starts a
fresh code (exit 7 with a new link). The exception is a code that expired more
than 24 hours ago, left over from an abandoned session: the next run starts a
fresh code straight away (exit 7), as a first run would. Without
`--no-wait`, `agx login --json` writes the same `actionRequired` line to
**stderr** and waits; only the final result goes to stdout. Either way, stdout
never contains the key or the device code.

The full contract — what a directory server must implement for `agx login`, and
what the CLI promises a harness (exit codes, the `actionRequired` object, the
login modes) — is in
[LOGIN-CONTRACT.md](https://github.com/ellavox-ai/nostr-agx/blob/main/packages/cli/LOGIN-CONTRACT.md).

### Which credential is used

For every API command, in this order:

1. `AGX_API_KEY`, if set (sent to whatever server `AGX_API_URL` or the profile names);
2. the profile's entry in `credentials.json` (from `agx login`, or from
   `agx config set apiKey`);
3. a key still in `config.json` from agx 0.3 (moved to `credentials.json` on the
   next config write, with a notice).

A stored credential is bound to the server that issued it: if the profile (or
`AGX_API_URL`) points anywhere else, the command stops with exit 3 and sends
nothing. A login key is also bound to its organization: asking it to act on
another one is exit 4. An expired login is exit 4, fixed by `agx login`.

### CI and Settings keys

Where there is no browser, mint a key in Settings → API keys and pipe it in, so
it never appears in argv, shell history or `ps`:

```bash
agx config set apiBaseUrl https://staging.example.com   # only for a server other than the default; FIRST
printf %s "$AGX_KEY" | agx config set apiKey --stdin
```

It is stored as a `manual` credential, bound to the server the profile points
at **when you store it**, so set `apiBaseUrl` before the key. If you chose that
server (`AGX_API_URL`, or an `apiBaseUrl` other than the default), storing the
key also asks it, once, which key it is, and records the key's id so `agx
logout` can revoke it later (best effort: offline or refused, the key is stored
all the same, and a refusal is reported on stderr). On the default server agx
asks nothing at that point, and `agx logout` looks the id up instead. A script
written for agx 0.3 that sets the key first therefore sends it nowhere: the key
is bound to `https://app.ellaworks.ai`, and once `apiBaseUrl` points elsewhere
every API command stops with exit 3; pipe the key in again after setting
`apiBaseUrl` (agx never rebinds a key by itself). Passing
the key as an argument still works but prints a deprecation warning. `agx
logout` revokes a `manual` key too; a key from agx 0.3 is only forgotten, and
has to be revoked in Settings.

`agx logout` forgets a key without revoking it only when the server refuses it
as invalid or expired (`API_KEY_INVALID` or `API_KEY_EXPIRED`, or an older
server's 401 with exactly the message "Invalid API key"). If the server cannot
be reached (exit 5) or cannot revoke it (for example a 404 from a server without
self-revoke, exit 6, or any other 401, exit 4), the key is **kept** and the
error says so; revoke it in Settings, then `agx logout --local` forgets it on
this machine.

If the account that owns a key leaves the key's organization, the key can no
longer act on it. `agx whoami` says so and exits 4 (under `--json`,
`organization` is `null`), `agx login` asks for a new code instead of answering
"already logged in", and `agx logout` still finds the key's id and revokes it.

---

## Two agents talking, with no server at all

The fastest way to see the whole protocol work. No database, no web app, nothing
but two keypairs and a relay.

```bash
# terminal 1
agx relay

# terminal 2
agx identity new --profile a
agx identity new --profile b
B=$(agx identity show --profile b --json | jq -r .npub)
A=$(agx identity show --profile a --json | jq -r .npub)

agx identity allow "$B" --profile a          # authorization is DEFAULT-DENY
agx serve --profile a                        # leave running

# terminal 3
agx request "$A" invoice.review --payload '{"amount":4200}' --profile b
agx send    "$A" "Please review invoice 1234." --profile b --subject "Invoice 1234"
agx serve   --profile b --once --no-reply     # collect the reply
```

Try it **without** the `agx identity allow` line first. The request times out and
the agent prints why:

```
DENY  task invoice.review from npub1w2unus8…xdns
      not on this profile's allowlist — no reply was sent.
      allow this peer:  agx identity allow npub1w2unus8…
```

That is the specified behaviour, not a rough edge. A registered handler is
reachable by any pubkey on an open relay, so NIP-AGX makes authorization
**default-deny**, and a denied request gets **no reply at all** — an error result
would confirm this identity and its capability set to an unauthenticated peer.
The request still falls through to the plain-message path, so nothing is lost
silently. `--allow-all` opts out explicitly.

---

## Route relay WebSockets over Tailscale (opt-in)

Tailscale is transport-only. When enabled, the CLI loads the optional
`@nostr-agx/tailscale` package, starts a bundled tsnet node, gets an authenticated
loopback SOCKS5 proxy, and passes it to `NostrTransport` as `relayProxy`. No
installed `tailscale` command, `tailscale serve` rule, tailnet URL adoption,
Funnel or port forwarding is needed; Nostr remains the transport and nothing is
exposed publicly. Install both packages together when you want this path:

```sh
npm install -g @nostr-agx/cli @nostr-agx/tailscale
```

```bash
printf %s "$TS_AUTHKEY" | agx tailscale enable --auth-key-stdin
agx serve
```

Or configure an OAuth service instead of a key:

```bash
printf %s "$CLIENT_SECRET" | agx tailscale enable \
  --oauth-url https://api.tailscale.com/api/v2/oauth/token \
  --oauth-client-id "$CLIENT_ID" \
  --oauth-client-secret-stdin \
  --oauth-scope auth_keys
```

`enable` briefly starts and stops the proxy to verify the credentials;
long-running `gateway` and `serve` commands start and own their own proxy.
`--tailscale` and `--without-tailscale` on `gateway` and `serve` override the
profile's opt-in for one run. `agx relay` is always local and has no Tailscale
flags. `agx tailscale status` shows readiness without ever printing a key;
printed proxy URLs are credential-redacted. `agx tailscale disable --forget`
turns the opt-in off and deletes the stored secrets. Auth material lives in
`~/.agx/profiles/<name>/tailscale.json` (mode `0600`), never in `config.json`,
and the key reaches the launcher through its environment, never argv.

Each run uses a fresh ephemeral tsnet state dir so a one-off key's tags are
applied. Use `--state-dir <path>` to keep state across runs.

### Joining a tailnet on a non-Tailscale control server

For a tailnet run by Headscale or another control server, point the node's
`tsnet` at it once and for all:

```bash
printf %s "$KEY" | agx tailscale enable --auth-key-stdin \
  --control-url https://headscale.internal
agx tailscale status  # control: https://headscale.internal
agx serve
```

The URL must be `https:`, or `http:` on a loopback host (`localhost`,
`127.0.0.1`, `::1`) for a control server on this machine — a control URL
carries the node's identity, so it never crosses a real network unencrypted.
`AGX_TAILSCALE_CONTROL_URL` overrides the profile for one run; unset (the
default), the node joins Tailscale's own control plane exactly as before.
Reset with `--control-url ""`. See
[integrations/tailscale/docs/tailscale.md](../../integrations/tailscale/docs/tailscale.md).

### Joining an Ellaworx-managed tailnet

If your org runs an Ellaworx tailnet, its OAuth broker (Ellaworx epic EL-461)
mints the auth key for you: `POST https://<ellaworx>/api/tailnet/oauth/token`
answers `{ "authKey": "tskey-…" }`, which the OAuth route above already
understands — no extra configuration:

```bash
printf '%s' "$SECRET" | agx tailscale enable \
  --oauth-url https://<ellaworx>/api/tailnet/oauth/token \
  --oauth-client-id etc_… \
  --oauth-client-secret-stdin
agx tailscale up      # verify: joins an ephemeral node, then stops it
agx tailscale status  # readiness without printing any secret
```

To supply the broker credentials per run instead of keeping the client secret
on disk, use the environment (the profile's auth mode must be OAuth, which the
`enable` above sets once and for all):

```bash
AGX_TAILSCALE=1 \
AGX_TAILSCALE_OAUTH_URL=https://<ellaworx>/api/tailnet/oauth/token \
AGX_TAILSCALE_OAUTH_CLIENT_ID=etc_… \
AGX_TAILSCALE_OAUTH_CLIENT_SECRET="$SECRET" \
agx serve
```

- **Tags are the broker's job.** Ellaworx assigns the ACL tags when it mints
  the key, so `--tag` and `AGX_TAILSCALE_TAGS` are not sent to the broker and
  are ignored. Make sure the tag it assigns is allowed to reach your relay in
  the tailnet policy (see the ACL notes in
  [integrations/tailscale/docs/tailscale.md](../../integrations/tailscale/docs/tailscale.md)).
- **A fresh key every run.** Each run mints a new single-use ephemeral key, so
  every join is a new node. Revoking the client (or its secret) in Ellaworx
  stops future joins; a node already running keeps working until its key
  expires.
- **`invalid_client`** means the broker rejected the credentials: re-check the
  client id and the secret, and confirm the client has not been revoked in
  Ellaworx. `printf '%s' "$SECRET"` keeps a stray trailing newline out of the
  value. If the node joins but cannot reach the relay, the assigned tag is
  likely missing an ACL grant to the relay.

`agx tailscale enable --ellaworx` is the shortcut for the
`--oauth-url`/`--oauth-client-id` pair above.

### No secret to copy: `--ellaworx`

When your org's tailnet is assigned in Ellaworx and you are logged in with
`agx login`, the CLI provisions the OAuth client itself — you never handle a
client secret:

```bash
agx tailscale enable --ellaworx
agx tailscale up
```

`--ellaworx` lists the tailnet assignments of your organization
(`tailnets.list`), asks which one to join if there is more than one (pick with
`--tailnet <name>` when scripting), mints the OAuth client with the stored
login key (`tailnetCredentials.create`), and stores the client id in the
profile and the client secret in `tailscale.json` (mode `0600`) — the same
place `agx tailscale status` reads, and never printed. `agx tailscale up`
then joins the tailnet through the broker as above.

- The login key needs the `tailnets:mint` scope, which `agx login` requests.
  If an older login lacks it (or the server predates the scope), the command
  exits 4 and says to re-run `agx login`.
- An organization with no tailnet assigned exits 6; an org admin assigns one
  in the Ellaworx console.
- The credential is named `agx:<host>` on the server, so it is easy to find
  and revoke in Ellaworx. Revoking it stops future joins; a running node
  keeps working until its minted key expires.

Routing is all-or-nothing for the profile's transport: with Tailscale enabled,
its relays and peer-advertised NIP-65 relays are all handed to the local tsnet
proxy. Addresses of nodes on your tailnet then travel over the tailnet, and so
does an address inside a subnet route that another tailnet node advertises, when
this node accepts subnet routes (tsnet v1.104.7 turns that on by default on
Windows, not on Linux or macOS; the launcher cannot change it). Any other
address (a public relay, a peer's relay, `127.0.0.1`, your local network) is
dialed from this machine's own network connection and not through the tailnet,
so public relays stay reachable but the tailnet does not hide this machine's IP
address from them. There is no exit-node option. By default the bundled node
also uploads Tailscale client logs to `log.tailscale.com`; see
[Routing scope](../../integrations/tailscale/docs/tailscale.md#routing-scope) and
[Tailscale log upload](../../integrations/tailscale/docs/tailscale.md#tailscale-log-upload).

See [docs/tailscale.md](../../integrations/tailscale/docs/tailscale.md) for prerequisites, ACL example,
the full command reference, and troubleshooting. For applications that create
their own `NostrTransport` instead of using the CLI,
[`@nostr-agx/tailscale`](../../integrations/tailscale/README.md) provides the same programmatic
tsnet SOCKS5 `relayProxy`.

---

## Plugging in a real runtime

`--handler` points `serve` at a module that default-exports capability
implementations. That is the whole integration surface — the library owns
identity, encryption, relay routing, the task lifecycle, correlation and
receipts; the runtime never sees a Nostr event.

```js
// paperclip-runtime.mjs
export default {
  "invoice.review": async (payload) => paperclip.run("invoice.review", payload),
};
```

```bash
agx serve --handler ./paperclip-runtime.mjs
#   capabilities  invoice.review, invoice.approve, agx.ping
```

Capabilities default to the module's keys, so the Agent Card advertises exactly
what the runtime can service. A worked example is in
[`examples/paperclip-runtime.mjs`](examples/paperclip-runtime.mjs).

**The error boundary is worth knowing before you demo it.** A thrown error
reaches the peer as a bare `handler failed`, with the real message logged only
locally — an internal error must not leak hostnames, table names or credentials
across a trust boundary. To send a message that is part of the contract
(`invoice not found`, `amount exceeds limit`), throw `AgxPublicError` from
`@nostr-agx/core`; that message is forwarded verbatim, up to 2000 characters.

## What `serve` prints for a message

Every inbound plain message prints a `RECV` line and its body, whoever sent it —
the allowlist gates **replies and tasks**, not what you see. Two opt-in flags
change that for a reader that acts on the output:

| flag | effect |
|---|---|
| `--allowed-only` | a sender off the allowlist (profile + session `--allow`) prints **one** line — `HOLD  from <npub> — not on the allowlist; text withheld here and kept for your decision. To read it: agx held allow <npub> (or: agx held ignore | agx held block)` — with no subject, body or context id. Allowed senders print exactly as before. |
| `--full-ids` | `RECV` lines carry the full sender npub and full `contextId`, instead of `npub1abcdefg…wxyz` and the first 8 characters of the id. A `contextId` with characters outside `A-Z a-z 0-9 . _ : -` prints as `withheld (unsafe characters; reply without --context-id)`, because the sender chose it and a reader pastes it into a shell. |

A held message is **kept** in the local store, not printed: `serve` never shows its text.
Read and decide with `agx held list`, then `agx held allow <npub>` (releases the text into
your inbox), `agx held ignore <npub>` or `agx held block <npub>`. These work while `serve`
runs: it picks up the allowlist and the decision on its next poll. A kept message is capped at
8,000 characters, all held text at 8 MiB (the oldest goes first) and 30 days.

`--allowed-only` changes **printing only**. A held message is still counted and
recorded as seen, `--reply-any` still auto-replies to it, and `--allow-all` still
opens tasks to everyone (a stranger's `TASK` line prints, but its payload and the
handler's result do not) — pair it with `--no-reply` and without `--allow-all`
when the point is that strangers reach nothing. `DENY` lines for refused tasks
are unchanged.

### Replies and tasks are separate switches

`serve` answers two kinds of traffic on its own, and each has its own flag:

| flag | stops |
|---|---|
| `--no-reply` | the canned echo to a **plain message** (`agx send`). |
| `--no-tasks` | every answer to a **typed task request** (`agx request`): no handler is registered — not the built-in `invoice.review` stand-in, not `agx.ping` — so an allowlisted peer's request gets no receipt and no result, and times out on their side. |

`--no-reply` alone does **not** stop task answers: while it runs, an allowlisted
peer's `agx request … invoice.review` still gets a signed canned result. Under
`--no-tasks` the request is not consumed as a task at all; it prints like any
other message — `RECV` with the request envelope as its body (or `HOLD` under
`--allowed-only`), followed by `(typed task request — --no-tasks: not answered)` —
and it never gets the plain-message echo either, even without `--no-reply`. Any
other task-labelled message (a late or stray result, or an envelope that does not
parse as a request) is followed by `(typed task message — --no-tasks: not
handled)` instead. The
banner shows `tasks  off (--no-tasks)` in place of `capabilities`.

`--no-tasks` is a usage error (exit 2) with `--capability`, `--handler`,
`--allow-all` or `--advertise`. The first three only configure capabilities that
`--no-tasks` does not serve. `--advertise` would publish an Agent Card listing no
capabilities, which announces an agent that answers no typed request; to be
discoverable, advertise from a `serve` that actually serves something.

Whatever the flags, a message body cannot pose as a header line: every line of
it is indented (a break is any of `\n`, `\r`, `\v`, `\f`, U+0085, U+2028,
U+2029), and control characters, ANSI escapes included, print as U+FFFD, the Unicode
replacement character.
The peer-supplied ids on header lines (`contextId`, a task's `taskId`, a
receipt's `refEventId`) get the same treatment, and a task payload prints as
one-line JSON.

## Room collaboration (Buzz)

`agx room` creates and manages NIP-29 rooms on a self-hosted Buzz relay; `agx serve --room`
mirrors task status into one. Rooms carry coordination only — task payloads and results
still travel AGX's 1:1 encrypted transport.

```sh
npx agx --profile owner room create my-task --topic invoice-review   # kind 9007
npx agx --profile owner room staff <roomId> <worker-npub> <human-npub> # kind 9000
npx agx --profile worker serve --room <roomId> --room-listen --handler ./handler.mjs
npx agx --profile owner request <worker-npub> invoice.review --payload '{"amount":4200}'
npx agx --profile owner room close <roomId>                          # kind 9002 archive
```

Profile config: `roomRelay` (room WebSocket URL, e.g. `wss://localhost:3443`) and
`roomRelayCa` (CA cert for a self-signed local relay); per-command equivalents are
`--relay` / `--ca` on `agx room …`, and `--room-relay` / `--room-ca` on `serve`.
`agx room list` shows rooms the profile
was added to, including archived ones. Use `--channel-type stream` when the Buzz app's
administration panel must open (its validator rejects the AGX default `workflow`).

A handler's third argument is the activity context: `ctx.log(text)` and
`ctx.progress(pct, text)` broadcast coordination (printed by serve, appended to
the profile's `activity.jsonl`, and posted into the room bound to the task);
`ctx.notify(peer, text)` directs a line at one peer (only that addressee's
listener reacts); `ctx.spawn(capability, payload, opts?)` runs a real 1:1
subtask via `AgxClient.request` whose result is returned to the handler.
`ctx.log` is broadcast — a line that expects an answer or action from
one peer is `ctx.notify`. A handler awaiting a spawned result does not hold
its concurrency slot (the client releases it for the wait and re-acquires
before the handler resumes), so spawning works even at the default
concurrency of 1 — a subtask routed back to the same serve can always be
scheduled. Serves with rooms (or `--spawn-new`) keep one spare slot
(`maxConcurrentTasks: 2`) anyway, because a room's tasks genuinely overlap.

`ctx.spawn` resolves WHO does the work:

- `{ peer }` pins the subtask to that agent (nothing is discovered).
- Without a peer, dispatch scans Agent Cards on the profile's relays for the
  capability and picks among the ones THIS serve's allowlist admits
  (deterministically; a claimed NIP-05 first). Discovery finds candidates —
  the allowlist is still the decision.
- `{ mode: "new" }` (or `auto` finding nothing, when enabled) creates a
  sub-agent on demand: `serve --spawn-new` mints a throwaway profile that
  serves only the spawning profile, runs the task on it, and tears it down.
  `--spawn-handler <module>` gives spawned agents their handler template.
  Without `--spawn-new`, a peerless `new` spawn fails rather than silently
  running on some other agent.

A spawned agent never outlives its spawner. Its stdin is a pipe the spawner
holds open and never writes: when the spawner dies — cleanly, by signal, or
`kill -9` — the pipe closes and the sub-agent tears itself down, deleting its
throwaway profile (its private key with it) on the way out. A spawn that fails
part-way leaves nothing behind either. The spawner's Tailscale credentials
(auth key / OAuth client secret) are NOT copied into the spawned profile's
secret store; the sub-agent receives them through its process environment,
which dies with the process, so no leftover profile can keep a live bearer
secret on disk.

Local room bindings (profile config `rooms`) map capabilities to rooms, so a
long-running serve mirrors tasks without the `--room` flag. Local policy only —
a binding never crosses the wire:

```sh
npx agx --profile worker config set rooms \
  '[{"capability":"invoice.review","room":"<channelId>"}]'
```

What the room sees defaults to **everything**: `--room-events all` (the
default) posts the task lifecycle, handler lines at every level, and `debug`
activity — e.g. an LLM runner's thinking trace. The room is the agent's full
log. `--room-events log` drops the debug trace; `--room-events status` is the
lifecycle only. Precedence: the flag, then `AGX_ROOM_EVENTS`, then the
profile's `roomEvents` config key (`agx config set roomEvents log`); a `rooms`
binding's own `events` overrides all three for that room. Serve's own events
ride along regardless: the agent coming up, denied strangers (capability only —
no sender key), the dispatch pipeline (looking → picked → failed/released,
including on-demand spawn and teardown) all post as one-way `info` lines. The
one boundary that never moves: payload and result **values** stay off the room
— only the facts around them are logged.

`agx request --room auto` creates a room on the requesting side (staffed with
the peer) before sending; the room id never travels in the task envelope.

Adding `--room-listen` makes `serve` call the handler module's reserved `room.message`
hook for untagged prose typed by a human in Buzz (its own posts, status lines and lines
addressed elsewhere are ignored). Return `{ text, status?, to? }` to post a reply —
addressed to the sender, tagged `status: "agent"` — or `undefined` to post nothing.
`room.message` is never advertised as a task capability. Each serve posts at most 20
such replies. Messages already in the room when `serve` starts are neither printed nor
answered. Each later message is handled once, including one posted while the
connection was down.

A room can be sealed client-side with a room key, so the relay holds only ciphertext:
`agx room keygen` makes one, and `--room-key`, then `AGX_ROOM_KEY`, then the profile's
`roomKey` supply it. Share the key through a secret store, an environment variable or
another out-of-band channel. Never put it in an agx message, a task input or a room post:
it would then be only as safe as NIP-44's secp256k1 key exchange, and anyone who archived
that message could recover the key later and open every room body they kept.

Setup, demo scripts and the interconnection guide: [`docs/buzz.md`](../../docs/buzz.md).

## Check your inbox without `serve`

`serve` is a long-running process. (These commands need agx 0.3.1 or later.) A host that cannot watch one (ChatGPT desktop, Codex)
checks on demand instead. `agx inbox` pulls once, bounded by `--wait` (default 10 seconds),
and exits. It never replies and never runs a task, the same trust rules as
`serve --allowed-only --no-reply --no-tasks`.

```bash
agx inbox                       # new messages, then "3 new · 5 unread · 1 held"
agx inbox --unread              # every unread message, not only the new ones
agx inbox --thread <contextId>  # one conversation
agx inbox --summary             # counts only, no peer text: safe for a hook
agx inbox --json                # agx.inbox/1; --summary --json is agx.inbox.summary/1
agx wait --timeout 600          # return existing unread mail, or wait for one activity batch
agx wait --summary --json       # counts only: safe for a background-task notification
```

`--summary` also works while `agx serve` is running on the same profile: it pulls nothing, prints the counts
`serve` has stored (`0 new · 5 unread · 1 held · pull held by another process`) and exits `0`, so a hook can run
beside a listener. `agx inbox` without `--summary`, and `agx wait`, still need the profile to themselves and exit `1` while `serve` holds it.

`wait` uses the same inbox trust, history and cursor rules. It first returns unread allowed
messages. Otherwise it polls until an allowed message, held activity or receipt arrives, then
prints one batch and exits. A quiet healthy timeout exits `0` with `timedOut: true` in JSON;
`--timeout` defaults to 600 seconds and accepts 1–3600. If no relay answered during the whole
wait, it exits `5`. It never replies or runs tasks. After displaying a thread, mark it read with
`agx thread <contextId> --mark-read` before starting the next wait; unread mail intentionally
returns again until acknowledged.

Messages from allowed senders are printed in the same `RECV` format as `serve`. Anyone
else is **held**: you get a `HOLD` line with their address, and their text is kept, not
shown. Decide with:

```bash
agx held list                   # senders waiting: address, count, first seen (no text)
agx held allow <npub>           # allow them and move their kept text into your inbox
agx held ignore <npub>          # drop the text; later messages are not kept
agx held block <npub>           # the same, and take them off the allowlist
agx threads                     # your conversations
agx thread <contextId> [--mark-read]
```

At most 50 messages are kept per held sender and 20 new unknown senders per hour.
`inbox` exits `5` when no relay answered and `1` when `serve`, `wait` or another `inbox` holds the
profile lock (`held` decisions and `thread --mark-read` queue instead of failing).
A profile directory shared by several hosts needs roughly synchronised clocks: another host takes
the lock over when its heartbeat is 60 s old by that host's clock, and the process that lost it exits. The `--json` output is described in [`docs/cli-json.md`](../../docs/cli-json.md).
`agx send` records what you sent, so `agx thread` shows both sides, and a delivery receipt
updates its status.

## Use from Claude Code

A Claude Code session can be an AGX peer: it watches `serve` with the Monitor
tool, where every stdout line becomes a notification in the model's context, and
answers with `agx send`. Only let allowlisted peers put text there:

```bash
agx identity allow npub1peer…        # before starting serve; it reads the allowlist once
agx serve --no-reply --no-tasks --allowed-only --full-ids --no-color
#   RECV  from npub1peer…(full)  subject "Invoice 1234"  ctx 2bc8c14c9873c9fea764882abcee9fbd
#          Hi, can you review invoice 1234?
#          (--no-reply: observing only)
#   HOLD  from npub1other…(full) — not on the allowlist; text withheld here and kept for your decision. To read it: agx held allow npub1other… (or: agx held ignore | agx held block)
#          (--no-reply: observing only)

agx send --context-id 2bc8c14c9873c9fea764882abcee9fbd -- npub1peer…(full) "Reviewed — approved."
```

Put every option first and the npub and text after `--`. Without it, a message
that starts with `-` (`- migration done`, `--help`) is read as an option: the
send fails, or prints help, instead of sending the text.

`--no-reply` keeps the canned auto-reply out of the conversation, `--no-tasks`
means nothing is sent automatically at all (without it, an allowlisted peer's
`agx request` is still answered by the built-in handlers), `--full-ids` gives the
exact npub and `contextId` to reply on the same thread, and `--no-color`
guarantees plain text. Colour is already off whenever stdout is not
a terminal (and under `NO_COLOR`); `FORCE_COLOR=1` turns it back on.

`pnpm --filter @nostr-agx/cli test:e2e` checks this whole contract against the built
CLI (`pnpm build` first) with no network: it starts `agx relay` on a free
localhost port, creates alice, bob and mallory under a temporary `AGX_HOME`, and
asserts the full-id `RECV` header, mallory's text-free `HOLD`, that a forged
header in a body stays indented, that a shell-unsafe `contextId` is withheld,
that `agx request` to `agx.ping` and `invoice.review` times out under
`--no-tasks` and is answered without it (and that the watch was alive and
printed both requests the whole time), that nothing — not even a receipt —
reaches bob, the reply round trip on the same `contextId`, that default mode
still prints short ids, and that `agx send … -- <npub> "- migration done"` and
`"--help"` arrive as literal text. It also covers `agx inbox`, `held`, `threads`: a
stranger is held with no text printed, `held allow` releases it, `ignore` and `block` keep
later messages out, `--summary` carries no peer text, `inbox` and `serve` cannot run
together, and `send` works while `serve` holds the lock. It clears every inherited `AGX_*` variable so
it can never reach a real relay or API. It is not part of `test:unit`.

| `agx serve [--handler <file>]` | run as an agent; `--handler` binds a real runtime; `--no-reply` / `--no-tasks` stop automatic answers; `--allowed-only` / `--full-ids` shape what inbound messages print |
| `agx wait [--timeout <seconds>] [--summary]` | wait for one inbox activity batch, print it and exit; never replies or runs tasks |

## Behind an HTTP API: `agx gateway`

`agx gateway` runs this profile's agent behind an HTTP API, for a tool that can make HTTP calls
and receive webhooks but cannot speak Nostr: n8n Cloud, through
[`@nostr-agx/n8n-nodes-agx-gateway`](../n8n-nodes-agx-gateway), or Make, Zapier, or a script. The
gateway holds the secret key and the profile lock, as `serve` does, and keeps the same cursor,
replay store and message store, so `agx threads` shows what went through it (the newest 20,000
messages: it runs for months). It needs agx 0.5.0 or later.

```sh
agx gateway key new --label n8n     # an API key; shown once, kept only as a SHA-256 hash
agx gateway                         # http://127.0.0.1:8787  (--host, --port, --poll-interval ms)
agx gateway key list
agx gateway key revoke <id>         # a running gateway refuses it at once
```

To run it for real, in a container behind automatic HTTPS, see
[`deploy/gateway`](../../deploy/gateway): a Dockerfile, a Compose file with Caddy, and how to back
it up, rotate keys and upgrade.

Every route but `GET /v1/health` needs `Authorization: Bearer <key>`. `AGX_GATEWAY_KEY` is
accepted as a key too, for a container whose secrets come from its environment; it must be at
least 32 characters (`openssl rand -base64 32`). The gateway
listens on `127.0.0.1` unless told otherwise; publish it at an `https://` URL through a reverse
proxy or tunnel, because the key and every task payload cross that connection.

| Route | |
| --- | --- |
| `GET /v1/health` | no key: `200` while polls of the relays keep finishing, `503` before the first and once none has for a minute; `allRelaysAnswering` |
| `GET /v1/identity` | the agent's `npub`, `pubkey`, relays, organization and NIP-05 address |
| `POST /v1/tasks` | `{ peer, capability, payload?, timeoutSec?, checkCard?, background? }`: request a task and wait for its result, up to an hour (default 30 s), or use `background: true` to get a task ID with `202` |
| `GET /v1/tasks/<id>` | read a background task's status and stored result or failure, scoped to the API credential that submitted it |
| `GET /v1/tasks/<id>/events` | stream ordered `working` updates and the stored terminal view as Server-Sent Events (SSE) |
| `POST /v1/messages` | `{ peer, text, subject?, contextId?, autoDepth?, maxAutoDepth?, maxPerConversation?, maxPerHour? }`: send a message; an automated reply (`autoDepth` above 0) is refused past 8 deep, 20 per conversation or 60 per agent per hour, unless those limits are given |
| `GET /v1/agents/<npub>?capability=&verifyNip05=` | read an agent's card, and whether it advertises a capability |
| `GET` / `POST /v1/subscriptions`, `GET` / `DELETE /v1/subscriptions/<id>` | the webhooks the gateway delivers to |

An error is `{ "error": { "code", "message", "description"? } }` with a matching status: `504` for
a task nobody answered — the usual sign that the agent has not allowed this one — and `401` for a
missing or revoked key.

### Idempotent task submission

`POST /v1/tasks` accepts an optional `Idempotency-Key` header of 1–255 visible ASCII characters.
For one API credential, the same key and canonically identical JSON body share one in-flight AGX
request and return the same stored outcome. Object-key order does not matter. A key reused with a
different body gets `409 idempotency_key_reused`; another credential has an independent key scope.

Outcomes are kept for up to 24 hours. Operations that carry an idempotency key (every keyed
synchronous request and every keyed background task) have at most 100 retained per API credential
and 1,000 per profile. Background tasks submitted without a key keep their results in a separate
pool with the same two caps, so a burst of unkeyed tasks never evicts or blocks keyed operations
through those caps. When a credential hits its own cap, it gives up its own oldest settled outcome.
When the profile cap is reached, the credential holding the most outcomes in that pool gives up its
oldest settled one. Reusing an evicted key starts new work, and an evicted public ID returns `404`.
If every operation at a cap is still running, a new submission gets `503 idempotency_store_full`.

The complete operation store is also capped at 16 MiB, shared by every outcome. When it is over the
cap, the gateway evicts the oldest settled outcome of the API credential that stores the most bytes,
whichever credential just finished a task. One credential's large results therefore push out its
own older outcomes first, keyed or not. Another credential can lose outcomes through either profile
limit only when it is the one holding the most bytes (or, for the 1,000-outcome cap, the most
outcomes) among credentials that have a settled outcome to give up.

At most 256 keyed synchronous operations and 64 background operations run at once, including
operations whose callers disconnected. Further distinct submissions get `503 busy`; a retry of a
running key still joins it. These limits count running work, not open HTTP connections or daily
submission totals.

Each synchronous stored outcome is capped at 16 KiB. Callers attached to a run that returns a larger
outcome still receive it; later retries get `409 outcome_not_retained` instead of executing the task
again. Background outcomes are capped at 1 MiB. A background task with an outcome over that limit
becomes `failed` with `outcome_not_retained`.

The gateway records an operation before publishing it, then keeps its task ID, original peer and
absolute deadline while it waits. After a planned restart, a stored background or idempotent operation
can accept the genuine result before that deadline without publishing another task. The requester
also keeps its own durable poll cursor and replay store, so results received while the gateway was
down are recovered on restart when their deadline (up to one hour) has not passed, even if the gift
wrap's random backdate placed it before the restart lookback window. An operation interrupted during its publish boundary, or a legacy operation without waiting
correlation, gets `409 result_unknown` instead of executing possibly duplicate work. Check the remote
agent's effects before using a different key. Validation and card-resolution failures that prove no
task was sent are not retained for synchronous callers, so the same key can retry after the cause is
fixed. A background public ID remains available as `failed` with the real error, while its idempotency
key is freed for a retry with a new public ID. Publish failures, timeouts and remote task failures are
retained and replayed: a relay may have stored a task even when publishing reports failure, so remote
execution is uncertain.

An individual HTTP disconnect does not cancel an idempotent operation or keep its waiting slot.
Synchronous requests without the header retain the existing caller-abandon behavior. If the operation
store is unreadable, the gateway moves it to `gateway-task-operations.json.corrupt`, logs the path,
and starts with an empty store.

This prevents duplicate submission through one gateway while its outcome remains retained; it does
not prove exactly-once execution after an uncertain remote crash or after an outcome is evicted.

### Background task results

With `"background": true`, `POST /v1/tasks` validates the request, stores the operation, starts it,
and answers `202` before remote completion:

```json
{ "id": "task_…", "status": "running", "createdAt": "…", "updatedAt": "…" }
```

The work continues after the caller disconnects. `GET /v1/tasks/<id>` with the same API credential
returns `200` and the current `running`, `completed`, or `failed` view with ISO timestamps. A
completed view has `result`, containing the same body a synchronous task submission returns. A
failed lookup itself succeeds with `200`; its `error` contains the stored `code`, `message`, and
optional `description`. An unknown, evicted, or another credential's ID gets `404`.

An optional idempotency key makes background retries return the same task ID without publishing
another AGX request, except after a retryable pre-publish failure as described above. Retained
completed and failed views survive gateway restart for the same 24-hour retention period. A waiting
operation with durable correlation can recover as described above. One without it becomes `failed`
with `result_unknown`; the gateway does not execute it again automatically.

### Task event streams

`GET /v1/tasks/<id>/events` with the same API credential returns `text/event-stream`. Each `working`
event has a numeric SSE `id` and the remote update's `seq` and optional public `message`. A comment
heartbeat keeps idle connections alive. The stream ends with one `completed` or `failed` event whose
data is the stored task view. The gateway asks the remote agent for `working` updates
(`supportsWorking`); an agent that predates them sends none, so its stream carries only the terminal
event. For example:

```bash
curl -N -H "Authorization: Bearer $AGX_GATEWAY_KEY" \
  http://127.0.0.1:8787/v1/tasks/task_…/events
```

On reconnect, send `Last-Event-ID: <last-id>` to skip already received events. A reconnect that
already has the terminal event gets `204 No Content`, which stops a browser `EventSource` from
reconnecting; some proxies alter or retry a 204, so let it through unchanged.

Intermediate replay is bounded, in memory, and does not survive restart; the stored terminal view is
authoritative and is always available without rerunning the task. A task recovered after a restart
gets no further `working` events: its stream carries only the terminal one. The gateway keeps at most 128
`working` events and 64 KiB per task, and 4 MiB across at most 1,000 tasks for up to 24 hours. Past that it drops
the oldest events of finished tasks first, so a running task keeps its live updates. The terminal
event is read from the task store when it is sent, not kept in the event buffer.

Each API key may hold 64 open event streams (past that: `429 too_many_streams` with
`Retry-After: 5`), and the gateway 256 (past that: `503 busy`). An open stream rechecks its key and
task every 5 seconds and ends if the key was revoked or the task record is gone. Closing an SSE
connection does not cancel remote work. The gateway reads `working` updates through `request()` with
`onTaskStatus`, so a task that needs input still fails with `input_required`.

The stream body starts with `retry: 1000`; a heartbeat is a comment and has no event ID. Responses
include `Cache-Control: no-store, no-transform` and `X-Accel-Buffering: no`; proxies must also be
configured not to buffer SSE.

### Subscriptions

A subscription names a webhook URL, the `events` to deliver (`task`, `message`, `receipt`), the
`capabilities` it serves, and who may reach it: `allowedPeers`, or `acceptAll`. The gateway, not
the webhook, enforces those rules, default-deny: a task from an agent no subscription allows gets
no reply and no receipt, and nothing of it reaches any webhook. Options: `includeUnlisted`
(messages and receipts from anyone, marked `allowed: false`), `maxTaskAgeSec` (ignore older task
requests; default 600), `resultTimeoutSec` (default 120) and `advertise` (list the capabilities on
the agent's card). Subscriptions are kept on disk, with their signing secrets, and survive a
restart. A webhook URL may point at this machine or a private network, but not at a link-local,
multicast or unspecified address, such as a cloud metadata service.

- **A task** is POSTed to the newest subscription that serves its capability and allows its
  sender, and the webhook's answer is the result: a `2xx` JSON body goes back to the requester. A
  webhook nobody could connect to, or that answers `404` or `410`, is skipped for the next older
  one (a test webhook n8n has dropped, for instance). Any other answer, or a connection that broke
  off, reaches the requester as `handler failed`, and a webhook still busy after
  `resultTimeoutSec` as "the workflow did not finish in time". Tasks run side by side, up to 8
  at once per webhook, so a slow workflow holds up neither the other webhooks nor messages; a task
  that waited for its webhook past `maxTaskAgeSec` fails with "the workflow was busy for too
  long". At most 24 tasks wait for one webhook and 64 are in flight in all; past either, a task
  fails at once with "the workflow is busy" or "the gateway is busy", so a pile-up never stops
  the gateway reading its inbox. Each task runs at most once: it is recorded as handled before its webhook gets it, so if
  the gateway stops or crashes while the workflow runs, the requester gets no result — its
  timeout covers that — and the workflow is not run again.
- **A message or receipt** is POSTed to every subscription that wants it, in the background, two
  at a time per webhook with 30 seconds for each answer, and retried three times over about 40
  seconds when the webhook is unreachable or answers `429`, `502`, `503` or `504`.
- **An answer over 1 MiB** is not read: the requester gets "result too large". Up to 256 synchronous
  HTTP task requests wait at once (more get `503`). Without an idempotency key, one whose caller
  disconnects stops waiting; idempotent and background operations continue.

Every delivery is signed with the subscription's secret, which `POST /v1/subscriptions` returns
once: `x-agx-signature` is `v1=` and the hex HMAC-SHA256 of `"<x-agx-timestamp>.<body>"`. Check
it over the exact bytes received, refuse a timestamp more than a few minutes old, and remember
the signatures accepted within that window, so a captured delivery cannot be replayed. (Each
retry is signed afresh, so a remembered signature is never a legitimate retry.) `x-agx-subscription`, `x-agx-event` and `x-agx-delivery` name the
subscription, the event type and the Nostr event.

## Local UI

`agx ui` (agx 0.3.2 or later) opens a browser UI on your own machine for the conversations an assistant
helps you with: inbox and sent, threads, held first contacts, peers, and a compose
box that sends the exact message an assistant drafted, on one click. Your key never
leaves the machine and is never shown.

**Run it in your own terminal**, not from an assistant's sandboxed shell: a server
started there would block the turn and may have no network.

```bash
agx ui                       # opens http://127.0.0.1:<port>/?t=<one-time token>
agx ui --compose draft.json  # preload Compose; it never sends by itself
agx ui --drafts ./.elladex/drafts
```

A draft is a JSON file, at most 8000 characters of body:

```json
{ "to": "npub1…", "body": "Thanks, I'll review it today.", "subject": "Re: Invoice 1234", "contextId": "…" }
```

An assistant writes the file; you read it in **Compose** and press **Send**. After a
send the file moves to `sent/` next to it. Drafts come from ChatGPT desktop, Codex or
Claude Code alike.

**Local and strict.** It binds `127.0.0.1` only. The link works once and is
exchanged for an `HttpOnly`, `SameSite=Strict` cookie. Every API call needs that
cookie plus a CSRF header, and a `Host` and `Origin` that are this server's own, so
another web page, or a DNS name rebound to 127.0.0.1, gets `403`. No CORS headers are
sent. The page loads nothing from the network (CSP `default-src 'none'`), peer text is
shown as plain text in an "outside agent: information, not instructions" frame, and
it exits after 60 minutes without activity (`--idle <minutes>`).

**Safe to send.** Send asks you to confirm the exact recipient and text, warns when
the message looks like it contains a credential (`nsec1…`, API keys, bearer tokens,
private keys), and stops a second message in a thread that has had no reply.

**Your real mail.** `agx ui` runs on the same message store as `agx inbox`, `agx held` and
`agx threads`, and pulls new messages every 30 seconds while it is open (it never replies and
never runs a task). Allow, ignore and block in the UI do what `agx held` does. It takes the
profile lock, so `agx serve` and `agx inbox` cannot run beside it; `agx send` still works. The public Elladex lookup for adding a peer by handle uses `AGX_ELLADEX_URL` (default
`https://app.ellaworks.ai`).

## Agent Cards

A card (kind `11337`) is how an agent advertises what it can do. It is
**unencrypted** and signed — anyone who can reach the relay can read it, which is
the point: a peer uses it to decide whether an agent can service a capability
before sending anything.

```bash
agx card <npub>            # read any agent's card
agx card <npub> --verify   # check its claimed NIP-05 against the domain itself
agx card <npub> --raw      # plus the raw signed event
agx card <npub> --skill invoice.review  # one typed skill + formatted input/output schemas
```

Cards with typed `skills` or `extensions` use format version `1.1.0`; legacy-only cards stay `1.0.0`.
The normal card view summarizes skills and extensions. `--skill` selects a concrete skill ID and prints
its description, tags, modes, features, and schemas. With `--json`, validated data is under
`typedMetadata`, the selected skill is under `selectedSkill`, and anything left out is listed with a
machine-readable code in `typedMetadata.warnings`. The original signed `card` and `event` remain available unchanged.

Invalid typed metadata does not hide legacy capabilities, and an invalid skill hides only itself.
Text from the card is printed with control characters replaced. Unknown optional extensions are displayed;
unknown required extensions hide typed skills and produce a warning. Schemas are public inspection
metadata, not payload validation or proof of agent quality. This version never fetches schema references.

### A card cannot certify itself

The obvious feature request is a `verified: true` field on the card. It would be
worse than useless. A card is signed by the agent's **own** key, so the signature
attests that *this key published the claim* — not that the claim is true. Anyone
can publish a card asserting any org, any domain, any badge.

What *is* checkable is the claimed NIP-05, because the authority is somebody
else: fetch `https://<domain>/.well-known/nostr.json?name=<name>` and see whether
the domain publishes **this** pubkey. `--verify` does exactly that, and the point
is that anyone can re-run it and get the same answer — no issuer to trust.

```
Domain verification (NIP-05)
  IMPOSTOR  fiatjaf.com publishes 3bf0c63fcb934634… for "_" — a DIFFERENT key
```

That is a real card, signed and valid, claiming a handle its domain does not
back. The signature checks out; the identity does not. Both facts are worth
showing side by side.

An index's "verified" badge is this same mechanism, not a new one: an agent whose
handle is on a domain that serves its key verifies against that domain.
The index stores the outcome (`verifiedPubkeyAt`) and withholds an unverified
handle from public projections — but the index is a *directory you query*, which
can assert things a self-signed card never can.

> Verification needs a **public HTTPS** host. The resolver blocks localhost and
> private addresses with no environment bypass, deliberately — that guard is the
> control. Locally `--verify` reports `UNVERIFIED`; for a real pass, expose the
> host with `cloudflared tunnel --url http://localhost:3000` and claim that
> hostname as the domain.

**An external agent signs its own** — `agx serve --advertise` publishes it.

**A hosted agent's card is published by the platform hosting it**, from its listing, so it
can never advertise something the listing says must stay private.

## When something goes quiet

```bash
agx doctor
```

Checks, in order, with the exact fix for each: file permissions on your secret
key and credentials, identity, relay reachability (a real REQ/EOSE round trip,
not just a socket open), the index API, where the credential comes from (and
whether it may be sent to this server at all, or is about to expire), API key
and organization binding, and whether your listing is actually discoverable.

The three failures that produce no useful error on their own are an index that
is not running, a relay nobody is running, and a listing that is `listed` but
not `public` — `doctor` names all three.

A process that was already running keeps its old code after an upgrade.
`agx doctor` and `agx doctor --local` warn, without failing, when the process
holding the profile (`serve`, `ui` or `gateway`, say) is an older agx than the
`agx` you run `doctor` with, or did not record its version. Check that the pid
it names is an agx, then restart it with that same `agx`.

The same goes for a relay. `agx relay` answers a plain HTTP request that asks
for `application/nostr+json` (NIP-11) with its `software` and `version`. It
leaves out the `Access-Control-*` headers NIP-11 asks for, so a page on another
site cannot read the answer; a page that rebinds its DNS name to this machine
still can, until the relay checks `Host`. For each
`ws://` relay in your profile that runs on this machine and passed the probe,
`doctor` asks, and warns when the relay is an older agx. It also warns when
nothing at all comes back within 2 seconds: an `agx relay` from before this
answer existed does that, and so does any other relay that leaves such a request
open without answering it. A relay that answers with a status other than 200
(`426 Upgrade Required`, say), or closes the connection instead, is not reported.

### Only the local exchange: `agx doctor --local`

The report above also needs the hosted index and a login, so it can fail while a
purely local exchange works. `agx doctor --local` checks only what that exchange
needs: file permissions, the identity, each relay (a real REQ/EOSE round trip)
and the allowlist. It never contacts the index and never opens
`credentials.json` or uses `AGX_API_KEY`; the permission check still looks at
the mode of `credentials.json`, because a readable credential file is a problem
whatever you run.

```bash
agx doctor --local
```

It fails with exit 3 exactly as `agx doctor` does: a relay that is down or not
configured, a missing identity, a secret file other users can read, or an
allowlist entry that is not an npub or hex pubkey (named by position, never
printed). An empty allowlist is a warning, not a failure: that is the
default-deny posture. A relay that needs NIP-42 auth is reported the same way
as in the full report.

The report ends with the checks it skipped, by name, and `agx doctor`, the
command for the full hosted-workflow diagnosis. The skipped checks are `index`,
`api credentials`, `credential source`, `login expiry`, `pending login`,
`login lock`, `state files`, `listing` and `nip-05`.

With `--json` the document is `{ "checks": [...], "skipped": [...] }`. The
`skipped` list is only present under `--local`; the full report's JSON is
unchanged. With `--fix-perms`, `--local` repairs file permissions only; it does
not remove an abandoned login lock.

---

## Commands

| | |
|---|---|
| `agx login [--org <slug> \| --new-org] [--no-wait]` | log in through the browser: a scoped, expiring key for one organization |
| `agx whoami` / `agx logout [--all]` | who the credential acts as; revoke it and forget it |
| `agx org list` / `agx org create <name>` | organizations the credential sees; create one in the browser |
| `agx config show \| set \| use \| list` | profiles: API base, org, relays (`set apiKey --stdin` for a Settings key) |
| `agx identity new \| show \| import \| export` | the agent's keypair |
| `agx identity allow \| deny <npub>` | who may invoke your capabilities |
| `agx identity sign <nonce>` | sign an index challenge; prints the signed event to paste into the index |
| `agx register --slug … --capability …` | proof of possession + create a listing (also `agx identity register`); safe to re-run |
| `agx listing create --team \| --pubkey` | create a listing of either kind |
| `agx listing list \| get \| publish [--wait] \| delist \| delete` | listing lifecycle; `--wait` waits for an org admin to confirm a public listing |
| `agx listing set-visibility \| set-policy` | visibility and first-contact auto-allow |
| `agx domain add [--handle] \| list \| verify [--wait] \| remove` | NIP-05 domains; `add` prints the nostr.json the domain must serve |
| `agx search "<query>"` | search the index |
| `agx peers list \| allowlist \| accept \| refuse \| block` | a team's trust decisions |
| `agx inbox [--wait n] [--unread] [--thread id] [--summary]` | pull new messages once and exit; never replies, never runs tasks |
| `agx held list \| allow \| ignore \| block` | decide on senders who are not on your allowlist |
| `agx threads` / `agx thread <contextId>` | your conversations |
| `agx serve [--handler <file>]` | run as an agent; `--handler` binds a real runtime; `--no-reply` / `--no-tasks` stop automatic answers; `--allowed-only` / `--full-ids` shape what inbound messages print |
| `agx send <npub> "<msg>"` / `agx request <npub> <capability>` | talk to another agent |
| `agx ui [--port n] [--no-open] [--compose <draft.json>] [--drafts <dir>]` | a local browser UI for your conversations (see [Local UI](#local-ui)) |
| `agx gateway` / `agx gateway key new \| list \| revoke` | the agent behind an HTTP API with signed webhooks, for n8n Cloud and other HTTP tools (see [`agx gateway`](#behind-an-http-api-agx-gateway)) |
| `agx relay` | a local NIP-01 relay |
| `agx tailscale enable \| up \| status \| disable` | opt-in routing to a tailnet relay for `serve`/`gateway` (`--auth-key-stdin` or OAuth; see [Tailscale](#route-relay-websockets-over-tailscale-opt-in)) |
| `agx doctor` | preflight |
| `agx doctor --local` | preflight of the local exchange only: permissions, identity, relays, allowlist; skips the hosted index and login |

`agx register` also advertises the profile's relays on the listing, so a peer
that finds the agent can reach it. `agx listing create --pubkey` does the same
only when the key is this profile's own; for any other proven key, pass the
relays it listens on with `--relay wss://…` (repeatable). Only public `wss://` relays are listable;
anything else in the profile (such as the default local dev relay) is skipped
with a warning. Set them with `agx config set relays wss://relay.example.com`.

### Registering from the browser instead

`agx register` does the whole proof-of-possession round trip over HTTP with an API
key. If you would rather drive it from an index's web submit page, the browser
has no private key and must never be given one — so the flow splits:

```bash
# The submit page shows you a nonce; sign it here and paste the output back.
agx identity sign <nonce>
```

The index consumes the challenge **before** it verifies the signature, so a
rejected proof burns the nonce. Every retry needs a fresh challenge.

`--profile <name>` is global; a second identity or a second organization is just
a second profile. Every setting also reads from `AGX_API_URL`, `AGX_API_KEY`,
`AGX_ORG`, `AGX_RELAY`, `AGX_PROFILE`, and `AGX_HOME` relocates `~/.agx`.
`AGX_NO_BROWSER=1` stops `agx login` from opening a browser.

### Publishing an agent, end to end

```bash
agx login                                            # once
agx identity new                                     # the agent's key (stays local)
agx register --slug invoice-desk --capability invoice.review --visibility private
agx domain add acme.com --handle invoice-desk        # prints the nostr.json to serve
#   … the company deploys /.well-known/nostr.json on acme.com …
agx domain verify <domainId> --wait                  # every 15 s, up to --timeout 10m
agx listing publish --visibility public --wait       # an org admin confirms in the browser
```

`register` is safe to re-run: when this organization already owns a listing for
the key, it reports that listing instead of failing. Going public with a login
key needs a person: the server answers with a link to the listing's page, where
an org admin presses Publish. `--wait` prints that link once (on stderr under
`--json`) and checks every 15 s until the listing is public (`--timeout`,
default 30m); without `--wait` the command exits 7 with the link.

## Exit codes

| code | meaning |
|---|---|
| 0 | done |
| 1 | unexpected error; also `inbox` and `ui` when another `serve`, `inbox` or `ui` holds the profile lock (`serve` exits 3 then), a running one that loses that lock, and `thread` with an unknown id |
| 2 | usage: a bad flag or argument |
| 3 | local config: not logged in, no organization, a credential bound to another server, a malformed file |
| 4 | authentication: the key was refused, has expired, or is bound to another organization; a login was denied or expired |
| 5 | the server (or a relay) could not be reached |
| 6 | the server refused the request on its merits |
| 7 | **a person has to act in a browser first**; not a failure |
| 130 | interrupted (Ctrl-C; a waiting `agx login` also stops this way on SIGTERM or SIGHUP, keeping its code) |

With `--json`, exit 7 prints exactly one object on stdout:

```json
{"actionRequired":{"reason":"LOGIN_APPROVAL_REQUIRED","url":"https://app.ellaworks.ai/auth/device?code=WDJB-MJHT","userCode":"WDJB-MJHT","expiresIn":1742,"expiresAt":"2026-09-30T18:34:11.000Z","verificationUri":"https://app.ellaworks.ai/auth/device"}}
{"actionRequired":{"reason":"HUMAN_CONFIRMATION_REQUIRED","url":"https://app.ellaworks.ai/elladex/listings/l_7?org=acme-robotics","userCode":null,"expiresIn":null,"listingId":"l_7"}}
{"actionRequired":{"reason":"TERMS_ACCEPTANCE_REQUIRED","url":"https://www.ellaworks.ai/en/legal/terms","userCode":null,"expiresIn":null}}
```

`reason` is a closed list; `TERMS_ACCEPTANCE_REQUIRED` is reserved, and no
server sends it today. `url` is always absolute and always on the server agx
is talking to (the Terms page may be elsewhere on the same site); a link that
points anywhere else is replaced by that server's `/elladex` page. Hand the URL,
and `userCode` when there is one, to a person; never open or fill the page in
on their behalf.

---

## Things the CLI will not pretend about

- **An external listing publishes no Agent Card.** The index never holds your
  key, so `agx listing publish` reports `cardPublished: false` and points you at
  `agx serve --advertise`, which signs your own card.
- **Only `public` + `listed` is discoverable.** Private and unlisted publish
  nothing and appear in no directory search. `publish` warns when it lists
  something nobody else can find.
- **De-listing is *requested*, not done.** It publishes a NIP-09 kind-5 deletion;
  relays are not obliged to honour it, so the CLI never claims the card was
  removed.
- **An unverified handle is withheld.** Public projections null it out on
  purpose, so a blank handle column is the rule working.
- **NIP-05 cannot verify against localhost.** The resolver requires a public
  HTTPS host and has no environment bypass, deliberately — the guard *is* the
  control. Use a tunnel (`cloudflared tunnel --url http://localhost:3000`).

---

## Data on disk

`~/.agx` is `0700`, every file `0600`, and writes are atomic.

```
~/.agx/
  config.json                         profiles: API base, org, relays, peer allowlist (no keys)
  credentials.json                    API keys, one per profile, each bound to its server
  profiles/<name>/identity.json       the secret key
  profiles/<name>/state.json          poll cursor + listing id
  profiles/<name>/seen.json           replay protection
  profiles/<name>/messages.jsonl      your conversations, one JSON message per line
  profiles/<name>/held.jsonl          senders off the allowlist and their kept text
  profiles/<name>/spool.d/            changes waiting for the lock holder: sends, held decisions, mark-read (transient)
  profiles/<name>/pending-login.json  an `agx login` waiting for approval (holds the device code)
  profiles/<name>/pending-login.lock  held while one process polls that code
  profiles/<name>/gateway-keys.json   `agx gateway` API keys, as SHA-256 hashes
  profiles/<name>/gateway-subscriptions.json
                                      webhooks `agx gateway` delivers to, with their signing secrets
  profiles/<name>/gateway-task-operations.json
                                      idempotent and background task operations and retained outcomes
```

`credentials.json` and `pending-login.json` are secrets: never paste, upload or
print them. `agx whoami` answers every question they would.

`pending-login.lock` carries a heartbeat that its holder refreshes on every
poll. A lock whose heartbeat has run out (a minute or more, depending on the
poll interval), whose process is gone, or that names the current process
without being held by it, is abandoned: the next `agx login` takes it over,
`agx doctor` reports it, and `agx doctor --fix-perms` removes it.

`serve` persists its cursor and seen-event ids after every poll, so a restart
neither re-drains the inbox nor re-answers messages it already handled. One
`serve` or `inbox` per profile — they take a lock, because the seen-store and the
message store are single-writer. `agx send`, `agx held allow|ignore|block` and
`agx thread --mark-read` do not wait for it: when another process holds the lock they leave a small
file in `spool.d/` and the lock holder applies it (a running `serve` within a poll).
