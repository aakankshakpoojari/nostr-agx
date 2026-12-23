# Changelog

## Unreleased

### Added

- `@nostr-agx/n8n-nodes-agx`: added the optional **Validate Against Skill Schema** (`validate`, off by default) option under `Task → Request → Options` to preflight payloads against the peer's advertised `inputSchema` before sending, surfacing `AgxInvalidInputError` as a `NodeOperationError` without publishing.
- Agent Cards can say which encryption schemes their agent can receive, and a send reads that list. `@nostr-agx/core`'s `AgxPeerCard` has an optional `encryption` list, `@nostr-agx/nostr` exports `chooseEncryption`, `SUPPORTED_ENCRYPTION` and `AgxNoCommonEncryptionError`, and `@nostr-agx/core` exports `AgxPublishRefusedError` and the `AgxPublishRefusalCode` type. The `publishMessage` result can carry `code: "no_common_encryption"`.

### Changed

- A message goes out with the first scheme, in this agent's own order, that the recipient's card also lists. `nip44` is the only scheme today, so a recipient with no card, a card without the field, or a card that lists `nip44` is sent to exactly as before. The list is read entry by entry: an entry that is not a short string is skipped without hiding the entries next to it, and only the first 16 readable entries are kept. A card whose list has no scheme this agx can send (an empty list, a value that is not a list, or only schemes this version does not know) is refused: nothing is published, and the message is never sent as `nip44` instead. `agx send` exits 6 and says to update agx or ask the peer to list `nip44`; `agx gateway` answers HTTP 409 `no_common_encryption`; `AgxClient.request` rejects with `AgxPublishRefusedError`.
- A peer's Agent Card is now looked up at most once per ten minutes for each identity and relay set, and the answer is shared by every `NostrTransport` in the process. Two exceptions are read from the relays every time: this agent's own card, and a card that lists no scheme this agx can send, so a refused peer that starts listing `nip44` is sent to on the next try.
- Capability dispatch (`ctx.spawn` in `existing` mode under `agx serve`) skips an agent whose card lists no scheme this agx can send, and picks another agent that serves the capability instead. An agent whose card has no `encryption` field is still picked as before.
- `agx room keygen` prints one more line, on stderr and not with `--json`: never put the room key in an agx message, task input or room post, and share it through a secret store, an environment variable or another out-of-band channel. The exception is `agx room share`, which seals the key to the members you name. The key and the JSON on stdout are unchanged. `agx room --help` and `agx room keygen --help`, the Buzz README, `docs/buzz.md`, `docs/buzz-agent-guide.md` and the CLI README say the same.

### Fixed

- A relay's NIP-42 AUTH challenge could end the whole Node process using `@nostr-agx/nostr` (`agx send`, `agx inbox`, `agx serve` and other hosts). With nostr-tools 2.25.0 to 2.25.2 it ended when the relay refused our AUTH reply, sent an AUTH frame with no challenge, or had not answered our reply when the connection closed or within about 4 seconds. Later versions printed `automatic auth failed:` with a stack trace in those cases, and up to 2.26.0 a reply signed after the connection closed still ended the process. The `@nostr-agx/n8n-nodes-agx` nodes, built with 2.25.0, carry the same code and are fixed too. The AUTH reply is still signed and sent. A refused or unanswered AUTH reply is no longer printed; a relay that then refuses the event or the subscription is reported as before. Where the caller gave a logger (an inbox poll or the live listener), the reason is passed to its `debug` method with the relay's address.

## 0.10.0

Released with `@nostr-agx/core`, `@nostr-agx/nostr`, `@nostr-agx/tailscale` and `@nostr-agx/buzz` 0.10.0. A Buzz room's key can now be shared, rotated and forgotten per meeting over the encrypted 1:1 transport, `AgxClient` requests can be cancelled with an `AbortSignal`, and `agx relay` keeps one copy of a replaceable event and honours NIP-09 deletions. A minor release rather than a patch, because several commands behave differently: see Changed.

### Added

- `agx room share`, `agx room receive`, `agx room rotate`, `agx room forget` and `agx room keys`: a per-room keyring holds one key per meeting, picked by room id. `share` delivers a room's key to named members inside a NIP-59 gift wrap, `agx serve` imports shares live, `rotate` makes a new key and shares it with the members you name, and `forget` drops a room's key.
- Per-meeting room key sharing, hardened on the receiving side: a share is accepted only from a peer on the profile's allowlist who is ALSO the room's recorded key admin (the first accepted share records its sender as the room's admin; `agx serve` enforces the same rule live, and a room's local record's `requester` stands in until an admin is recorded). A rotation's outgoing key is retired for decryption on import, and every accepted share is recorded with the share rumor's mint time — the two-day replay window re-covers old wraps in no fixed order and the wrap timestamps are backdated, so a re-delivered retired or older share is dropped as stale instead of re-arming an old key over the current one, across restarts included. A room client seeded from the profile's keyring is also never broken by a share for a DIFFERENT room: the keyring takes over the cipher only when it holds a key for the client's own room.
- `AgxClient.request()` and `streamRequest()` take an `AbortSignal` (`signal`). An abort rejects the caller with an `AbortError` (or the signal's reason), sends the peer a cancel once the request has been published, and never sends a request that was aborted before it went out. Handlers see the requester's cancellation through the optional `HandlerContext.signal`.
- `agx relay` keeps only the newest replaceable event per author and kind (kinds 0, 3 and 10000–19999, with NIP-01's lowest-id tie-break) and honours NIP-09 deletions by `e` and `a` tag, including for events republished after the deletion. It now checks every event's id and signature, and answers `OK false` for an invalid, deleted or superseded event; an exact duplicate still gets `OK true`, as NIP-01 says.

### Changed

- `agx room rotate` names its recipients: `agx room rotate <roomId>` with no recipients exits 2 with a usage error instead of sharing the new key with the room's recorded participants. That list only ever grows (`RoomStore` can add a member, never remove one), so the member being rotated out was still on it — the one person the new key must not reach. Name everyone who keeps access.
- The client now verifies a stored `roomAttestation`'s signature, not only its shape: `agx config set roomAttestation` refuses a well-formed attestation minted for another profile's key (exit 2), and `agx serve --room` and the per-binding room connections verify it against this profile's key at startup instead of leaving the refusal to the relay mid-run. A stored attestation that does not verify now stops `serve` with a configuration error where it used to start and fail at the relay.
- `agx serve` bounds automated replies per peer as well as per conversation: at most 60 in any rolling hour for each peer. `--max-auto-depth 0` now means no automated replies (it used to become 4), and a value that is not a whole number from 0 to 255 exits 2 at startup instead of quietly running with 4.
- `agx config show --json` leaves out `allow` entries that are not valid peer keys, the same entries `serve` and the gateway already ignore, and lists their places in the saved list as `invalidPositions`.
- `agx identity new` and `agx identity import` create the identity file only if none is there, so two commands run at once can no longer both write one. Without `--force`, this needs a disk that supports hard links.

### Fixed

- `agx gateway`: a task request ended by the gateway's own planned stop is now treated as `503 gateway_stopping`, not as `502 task_failed` saying the remote agent reported a failure. No HTTP caller sees either today, because connections and the task store are closed before the requester stops.
- `AgxClient`: a restart stop (`stop({ preservePending: true })`) that lands during a request's first save no longer leaves a record for a task that was never sent, when the record is stored under the task ID. With a store whose `remove()` is asynchronous, the stop also waits for a genuine result whose record is being removed, and that result reaches its caller instead of the request being rejected; a `remove()` that never settles for such a result now holds the stop. That does not hold for a request made with `spawnOf`: if the stop starts before such a request has taken its handler's task slot back, it is still rejected, and the result whose record was removed is lost.
- `agx serve --room-sealed-only` without a room key now exits 2 with a usage error: with no key, every room message arrives UNSEALED and the flag would still run the plaintext room lines as prompts, the opposite of what it asks for. Before, it warned at startup and ran anyway.
- `agx room attest --conditions kind=9` (no `created_at<` clause) printed `expires: 1970-01-01T00:00:00.000Z`; a grant without a `created_at<` bound has no expiry, and the human output now says so.
- A secret key given as the `agx search` text, a `peers` decision's peer or a listing id is refused with a usage error (exit 2) before anything is sent or saved, and is not printed back.
- Gift-wrap proof-of-work is mined with `node:crypto`'s SHA-256 when it is available, about ten times faster, and the JavaScript hash remains the fallback. The mined events are byte-for-byte the same.

## 0.9.0

Released with `@nostr-agx/core`, `@nostr-agx/nostr`, `@nostr-agx/tailscale` and `@nostr-agx/buzz` 0.9.0. Buzz rooms can be sealed with a room key the relay never sees, `agx gateway`'s requester keeps its place across restarts, and `agx relay` tells `agx doctor` its version. A minor release rather than a patch, because a relay proxy now refuses a WebSocket class that bypasses it and several commands behave differently: see Changed.

A note for library callers that has applied since 0.7.0 and is not new in this release: `NostrTransport.create()` no longer sets a process-wide WebSocket for `nostr-tools` (0.6.0 did). The functions that dial relays by themselves (`fetchByAuthor`, `fetchByAuthorWithStatus`, `resolvePeerCard`, `resolvePeerCardWithStatus`, `resolvePeerRelays`, `resolveNip05`) take the class as their `ws` argument, for example `resolvePeerCard(pubkey, relays, signer, ws)`. Without it they use the runtime's global WebSocket: Node 22 and later have one, and use it instead of `ws`; Node 20 has none, and there a lookup finds nothing and reports no error. Pass `ws`, or call `configureWebSocket(ws)` once, if your code runs on Node 20.

### Added

- Client-side room encryption (`@nostr-agx/buzz`, CLI): room bodies can be sealed with AES-256-GCM under a room key that every member holds and the relay never gets, so the relay operator and keyless members see only `agx-enc:v2:` ciphertext. The seal is bound to the event that carries it (room, kind, author, recipient and status), so a body copied into another event, signed again by another member, or given another status does not open. `agx room keygen` makes a key; `--room-key` on `agx room post` and `agx serve`, then `AGX_ROOM_KEY`, then the profile's `roomKey` supply it. A sealed message this agent cannot open is shown as sealed and never reaches the handler. `agx serve --room-sealed-only` acts only on sealed room messages; without it, a plaintext line acted on while a key is held is flagged. Spawned agents get the key through their environment only, never in their profile.
- `agx room attest` and `agx serve --spawn-owner <profile>`: mint NIP-OA owner attestations, so an agent (and each agent `serve` spawns) can write to a relay that admits writers by membership.
- `agx gateway`'s outbound requester keeps its poll cursor and replay store on disk, per profile. Results published while the gateway was down are picked up when it starts again, and a restart does not open the same events again.
- `agx relay` answers a NIP-11 request (`Accept: application/nostr+json`) with its software and version. `agx doctor` asks each relay of the profile that runs on this machine and warns when it reports an older agx, a version that cannot be read, or nothing at all.

### Changed

- A relay proxy can no longer be combined with the runtime's built-in WebSocket (Node 22 and later) or a class that extends it. That class ignores the proxy agent, so it dialed the relay directly and the proxy was never used, with no error. `createProxyWebSocket`, `wrapWebSocket` and `NostrTransport.create({ relayProxy })` now refuse it with a `RelayProxyError` that says to pass the `ws` class. If your code passed the built-in `WebSocket` together with `relayProxy`, its traffic was not going through the proxy; pass the `WebSocket` class of the `ws` package instead (the CLI and the n8n nodes already do).
- `wrapWebSocket`, and so `createProxyWebSocket`, now checks the WebSocket class when it wraps it, if an agent is given: it builds one extra instance of the class, with a stand-in agent and a local socket path, and no network is used. A class that drops the agent on every construction makes `wrapWebSocket` throw a `RelayProxyError` at that point, and `createProxyWebSocket` rejects where the first dial used to throw. A class that counts its instances, or does work in its constructor, sees one more construction for each proxy class.
- The error shown when `socks-proxy-agent` cannot be loaded has new text: "could not load the optional socks-proxy-agent package: <reason>" instead of "requires the optional socks-proxy-agent package". Code that matches the old wording has to change; `error.cause` still holds the original error.
- `socks://` as a relay proxy URL: for relays a peer advertises, the proxy is now asked for the address that was looked up and checked on this machine, not the host name, as `socks5://` already did. For your own relays `socks://` still lets the proxy resolve the name.
- `--profile <name>` no longer makes that profile the active one when a command saves it: on a fresh home, `agx --profile work login` used to make `work` the default. Switch with `agx config use <name>`.
- `AGX_HOME` set but empty, or only spaces, is now a configuration error (exit 3) instead of meaning the default location.
- `agx serve --room-listen` ignores the room messages a relay replays when the subscription opens or reopens, and handles each later message once. A message posted while serve was not running is no longer answered when it starts, and replayed messages no longer use up the 20 replies a run may send.
- Saving `config.json` keeps the keys this version does not know, at the top level, in each profile and in nested objects, so a newer agx's settings survive an older agx writing the file.
- Bidirectional formatting controls (U+202A–202E, U+2066–2069) in peer text are replaced like other control characters, including in messages already stored. `--json` writes them as `\u…` escapes, which parse back to the same text.
- `agx request --timeout` accepts only whole milliseconds from 1 to 2147483647 and exits 2 for anything else. `AgxClient` keeps a request timeout within what `setTimeout` can run, treats a value that is not a positive number as no deadline, and sends only a whole number on the wire.
- `AgxClient` asks `authorize` again before a task that waited goes on: before a queued task starts, after the requester's answer to `ctx.requestInput`, and when a subtask from `request()` with `spawnOf` ends. A peer taken off the allowlist during the wait gets no further work done.

### Fixed

- `agx serve` could stop running new tasks, run fewer at once than it should, or leave a task waiting forever, when a handler had more than one `ctx.spawn` waiting at once, or finished or failed while one was still unanswered. The same applied to `request()` with `spawnOf` in `@nostr-agx/core`. A task now takes back at most one slot, and none after it has finished.
- `agx serve --room` posted a failed handler's raw error message to the room, where every member could read it, even for a sender whose payload and result are withheld under `--allowed-only`. The error could echo the payload or carry hostnames, paths or credentials. The room now gets the text the peer gets: an `AgxPublicError`'s message, "declined" for `AgxTaskDeclined`, or "handler failed" for anything else; a withheld sender's failure is always "handler failed". The real error is still printed locally.
- The `two-agents` example's requester did not find the reviewer's card on Node 20, which has no built-in WebSocket.
- A WebSocket class that drops the proxy agent on every construction (a subclass that does not pass its options on) is refused when the proxy class is created. Before, a relay given as a bare IP address saw a direct connection from this host before the class was refused on the first dial. A class that drops the agent only for some addresses, or only after its first construction, still starts that direct connection to a relay given as a bare IP address: it is stopped by the check on each dial, which comes after the connection has started.
- When `socks-proxy-agent` could not be loaded, the error said the package was required even if it was installed, for example when a bundler copied it into the bundle (`Dynamic require of "events" is not supported`). The error now says why loading failed.
- A secret key typed where it does not belong is refused or not printed: in a command or option name (hex), as a profile name (`-p`, `AGX_PROFILE`, `config use`), in the gateway's paths, capabilities, webhooks and conversation ids, and in the n8n nodes' agent, capability, number and relay fields.
- Text from peers and relays is printed with control characters replaced: `agx card`, `agx listing` and `agx search` (`card --raw` escapes them, so the printed event still verifies), a relay's refusal reason and address, the context id in `agx send`, and an id that `thread` or `gateway key revoke` did not find.
- `agx identity allow --list` no longer prints an entry that is not a valid peer key; it says where in the list it is.
- The SSRF check classifies an IPv4-mapped IPv6 address written in hex (for example `::ffff:7f00:1`) by its IPv4 address.
- `agx inbox --summary` works while `agx serve` holds the profile; it reads the counts without taking the lock.
- `agx thread`, `agx threads` and the held list could miss a change `agx serve` saved while they read.
- `agx serve`: a new agent that `auto` creates keeps its parent task.
- `agx serve --room-listen` said nothing when the relay ended the room subscription (for example after the agent was removed from the room); it now says so.
- `AgxPublicError` and `AgxTaskDeclined` thrown from another copy of `@nostr-agx/core` are recognised, so their text and declines reach the peer as intended.
- `nip44PaddedLen` returned the wrong size above 2^30 bytes.

## 0.8.0

Released with `@nostr-agx/core`, `@nostr-agx/nostr` and `@nostr-agx/tailscale` 0.8.0, and the first release of `@nostr-agx/buzz`. Agent Cards can carry typed task contracts (format 1.1.0), tasks can stream `working` progress, agents can coordinate in NIP-29 rooms on a Buzz relay, and Tailscale nodes can join a Headscale control server or an Ellaworx-managed tailnet.

### Added

- Typed task contracts (`@nostr-agx/core`, `@nostr-agx/nostr`): `handle()` takes optional JSON Schema input and output contracts, published as typed skills on the Agent Card (format 1.1.0). `request(..., { validate: true })` checks the payload against the peer's input schema before sending and throws `AgxInvalidInputError`. The receiver enforces the contract without showing a validation result to a peer it denies. Legacy `org`, `nip05` and `capabilities` are unchanged. `agx card` shows typed skills.
- Task progress (`@nostr-agx/core`): a handler reports progress with `ctx.report(message?)`. A requester that opts in receives ordered `working` updates through `streamRequest()` or `onTaskStatus` on `request()`. `agx gateway` streams a background task's events at `GET /v1/tasks/:id/events` (Server-Sent Events), with per-key and gateway-wide connection caps.
- `@nostr-agx/buzz` (first release): a NIP-42/NIP-29 client for self-hosted Buzz relays, to create, staff, post to and archive rooms. In the CLI: `agx room …`, `serve --room [--room-listen]`, `request --room auto`, `--room-events` and `--spawn-new`. Handlers get `ctx.log`, `ctx.progress`, `ctx.notify` and `ctx.spawn`, with console, `activity.jsonl` and room sinks. Task payloads stay point-to-point. See `docs/buzz.md`.
- `agx tailscale enable --control-url <url>` and `AGX_TAILSCALE_CONTROL_URL`: join a tailnet run by a non-Tailscale control server (Headscale or a custom one). The URL is stored in the profile, passed to the bundled tsnet launcher as its control server, and shown by `agx tailscale status` and the JSON output of `enable`/`up`. It must be `https:`, or `http:` on a loopback host for a control server on this machine; unset (the default), behaviour is unchanged and the node joins Tailscale's own control plane.
- `agx tailscale enable --ellaworx [--tailnet <name>]`: mint an OAuth client for your organization's Ellaworx tailnet with the stored `agx login` key, so joining a tailnet needs no client secret copied by hand. The command lists the org's tailnet assignments (`tailnets.list`, LOGIN-CONTRACT.md §1.11), prompts when there is more than one, mints the credential (`tailnetCredentials.create`, named `agx:<host>` server-side), stores the client id and token URL in the profile with `authMode: "oauth"`, and the client secret in `tailscale.json` (mode `0600`) — never printed or logged. `agx tailscale up` then joins the tailnet as before.
- `agx login` requests the new `tailnets:mint` scope in addition to the four it always asked for. A server that predates the scope refuses the extended request — the index answers 400 `invalid_scope`, and any 4xx whose error code or description blames the scope triggers the same fallback — and agx retries the code request without it, so logins against such servers still work; `--ellaworx` then refuses (exit 4) until a login on a server that grants the scope is stored.
- `agx doctor` warns when the process holding the profile lock runs an older agx than the one installed, so a `serve`, `ui` or `gateway` started before an upgrade is noticed.

### Changed

- A JSON Schema whose bounds can never both hold (for example `exclusiveMinimum` at or above `maximum`) is now invalid, which drops its skill (SPEC.md).
- `agx tailscale enable --ellaworx` refuses `--control-url` and clears a control server stored earlier: an Ellaworx tailnet joins through Tailscale's own control plane, and the minted key must not go to another server.

### Fixed

- `agx wait` no longer reports `truncated: true` after a quiet timeout when its last sleep ends a moment before the deadline.
- `agx card` found no Agent Card on Node 20, which has no built-in WebSocket.

## 0.7.1

Released with `@nostr-agx/core`, `@nostr-agx/nostr` and `@nostr-agx/tailscale` 0.7.1. Only `@nostr-agx/tailscale` changes; the others are released at the same version, as always.

### Fixed

- `@nostr-agx/tailscale` 0.7.0 shipped its macOS and Linux launchers without the executable bit, so `agx tailscale enable`, `serve --tailscale` and `gateway --tailscale` failed with `spawn … EACCES`. The launchers are packed `0755` again, `check:packages` refuses a tarball where they are not, and the package restores the bit itself if an install lost it. Upgrade both packages: `npm install -g @nostr-agx/cli@0.7.1 @nostr-agx/tailscale@0.7.1`.

## 0.7.0

Released with `@nostr-agx/core` and `@nostr-agx/nostr` 0.7.0 and the first release of `@nostr-agx/tailscale`. `NostrTransport` can dial relays through a SOCKS5 proxy (`relayProxy`; see "Private relays" in the nostr `README.md`), and `@nostr-agx/tailscale` supplies one from a bundled tsnet node, so agents can exchange tasks over a private relay on a tailnet without exposing anything publicly. `AgxClient` takes an optional `pendingRequests` store (`PendingRequestStore`), so a requester that restarts can still accept the result of a task it already sent.

### Added

- `agx tailscale enable | up | status | disable`: opt a profile into routing its relay WebSockets over Tailscale, with an auth key (`--auth-key-stdin`) or an OAuth client. `serve` and `gateway` start and own their own proxy, and take `--tailscale` / `--without-tailscale` to override the opt-in for one run. Install `@nostr-agx/tailscale` alongside the CLI to use it (`npm install -g @nostr-agx/cli @nostr-agx/tailscale`); it is an optional peer, and nothing changes without it. Secrets live in `tailscale.json` (mode `0600`), are never printed, and reach the launcher through its environment, not argv.
- `agx wait [--timeout <seconds>] [--summary]`: return unread allowed mail, or wait for one batch of inbox activity, print it and exit. It never replies or runs tasks. A quiet timeout exits `0` (`timedOut: true` in JSON); no relay answering for the whole wait exits `5`.
- `agx doctor --local`: check only what a local exchange needs (file permissions, identity, a real round trip to each relay, the allowlist), without the hosted index or a login. JSON adds a `skipped` list.
- `agx gateway`: a background or idempotent task that was waiting during a planned restart accepts its genuine result before its original deadline, without publishing the task again. One interrupted while publishing still gets `409 result_unknown`.

### Changed

- `inbox` exits `5` when no relay answered.
- `agx gateway`: a task request that is still in flight when the gateway stops, and has no idempotency key or background handle, now gets a task cancel sent to the remote agent. Before, the gateway's requester client was never stopped, so that agent kept running a task nobody was waiting for. Requests with a key or a handle that were already sent get no cancel: after the restart they are picked up again. One that was still being sent when the gateway stopped gets a cancel if its send finishes before the gateway exits, and is answered with `409 result_unknown`.

### Fixed

- A secret key (`nsec1…`, hex, or encrypted `ncryptsec1…`) given where a peer, agent or path belongs is refused without being printed, repeated in a gateway error, stored or sent to the index. `identity import` and command-parser errors no longer echo a mistyped key.
- `--json` output escapes C1 control characters and the Unicode line and paragraph separators.
- `serve --allowed-only` no longer prints a stranger's receipt.
- The gateway's shutdown counts the requester's stop in its budget and survives a failing stop; a store problem before new work is reported as the gateway's; the requester's idle clock resets after it replaces its relay client, so a stale record is not reported as the peer's failure; full waiting capacity is restored after recovery.
- A request's timeout could be lost to garbage collection when combined with another abort signal.
- n8n nodes and the gateway's discovery calls pass their WebSocket implementation to each transport instead of relying on a global one.

## 0.6.0

Released with `@nostr-agx/core` and `@nostr-agx/nostr` 0.6.0, which add interactive input to tasks: a handler can call `ctx.requestInput(...)` to ask its requester a question, and a requester that opts in through `streamRequest()` answers it (see "Task lifecycle" in the core `SPEC.md`). `NostrTransport` can also receive over live relay subscriptions instead of only polling.

### Added

- `agx gateway`: `POST /v1/tasks` accepts an optional `Idempotency-Key` header. For one API credential, the same key and the same JSON body share one run and get the same stored outcome for up to 24 hours; a key reused with a different body gets `409 idempotency_key_reused`, and work the gateway could not finish recording before a restart gets `409 result_unknown` instead of running again.
- `agx gateway`: `"background": true` on `POST /v1/tasks` answers `202` with a `task_<id>` handle, and `GET /v1/tasks/<id>` reads its status and stored result, scoped to the API credential that submitted it.
- `agx relay` speaks standard relay subscriptions, so agents using live subscriptions can be tested against it.

### Changed

- `agx request`, the gateway (`422 input_required`) and the n8n Task → Request operation say so plainly when a peer asks for interactive input, which they cannot answer. `serve` and the gateway keep polling and do not use live dispatch.
- `serve`, `inbox`, `doctor`, `register` and `listing` stop with exit 3 and advice when `state.json` or `seen.json` cannot be read or does not match its format, instead of crashing or silently starting from empty. A missing file still starts empty, and `doctor` still prints its full report with the failed check.
- `agx gateway`: a peer's task failure is always `502 task_failed`, whatever its text. Before, a failure whose text looked like a local error got that error's status, for example `504 timeout` for text starting "AGX request timed out".

### Fixed

- A peer's failure text could pose as the gateway's own `413 payload_too_large`, which frees the idempotency key, so a retry with the same key sent the task again.
- When a background task's key was freed after a retryable failure, its record moved to the unkeyed pool without making room there, so that pool could stay over its per-credential and profile limits.
- An `AgxPublicError` message over 2000 characters made the requester drop the result and wait for its timeout; through the gateway that showed as a `504 timeout`. The message is now cut to 2000 characters.
- The live listener refuses a gift wrap older than the replay window, so an old wrap a relay replays after the seen store has forgotten it is not handled twice.
- On stop, `serve` fails tasks still waiting for a slot or for input with a `failed` result, and waits (up to 10 seconds) for running handlers to publish theirs before exiting.

## 0.5.0

Released with `@nostr-agx/core` and `@nostr-agx/nostr` 0.5.0, which add the optional `evidence` member to the message payload (see "Evidence" in the core `SPEC.md`) and a `read` receipt status with an optional `readAt` (see "Receipt statuses"). `agx` does not send or show evidence yet, and does not send `read` receipts.

### Added

- `agx gateway`: the profile's agent behind an HTTP API, for tools that make HTTP calls but cannot speak Nostr, such as n8n Cloud through `@nostr-agx/n8n-nodes-agx-gateway`. Routes to request a task, send a message, read an Agent Card and show the identity, behind API keys kept as SHA-256 hashes (`agx gateway key new | list | revoke`, or `AGX_GATEWAY_KEY`). Webhook subscriptions carry their own allowlist and capabilities, which the gateway enforces default-deny; a task's result is the webhook's answer, tasks run side by side, up to 8 at once per webhook with up to 24 more waiting, and 64 in all; past those a task is refused at once as busy, so a slow workflow holds up nothing else, and each runs at most once, even across a crash; messages and receipts are delivered in the background with retries. Every delivery is HMAC-signed. Sent messages are kept in the history, as `agx send` keeps them. Listens on 127.0.0.1 by default (`--host`, `--port`, `--poll-interval`).

### Changed

- A sent message's delivery status only moves forward (sent, quarantined, delivered, read), so a `delivered` receipt that arrives after a `read` one no longer marks the message unread again.
- A receipt with a status this version does not know is ignored instead of being logged as a malformed gift wrap.

### Fixed

- A task request whose timeout passed while its message was still being published (a slow or hung relay) ended the process with an unhandled rejection; `agx gateway` would stop. The fix is in `@nostr-agx/core`'s `AgxClient.request`.
- A relay that accepts the connection but never answers the WebSocket upgrade no longer holds one more socket on every poll; the upgrade gives up after 7 seconds. Long-running `serve` and `gateway` processes could run out of file descriptors.
- While a relay that does not answer holds the inbox position back, the replay store keeps every id the poll can still return. Before, after three days it forgot them and `serve` (and the gateway) handled those messages again. Failure counts are dropped once an event is handled, and the store is written compactly.

For code that calls `@nostr-agx/nostr` directly: `exchangeMessagePlaintextBytes` now throws `AgxEvidenceInvalidError` when given evidence outside the schema. Check it with `exchangeEvidenceProblem` first, as `NostrTransport.publishMessage` does.

## 0.4.0

### Added

- `agx login`: log in through the browser with the device flow (RFC 8628). A person approves on the server and picks or creates the organization; agx stores a key scoped to that organization's listings and domains, which expires after 90 days on Elladex and is never printed. Flags `--org`, `--new-org` (`--org-name`, `--org-slug`), `--api-base-url`, `--no-browser`, `--force`. With `--json --no-wait` it exits 7 with the link and code, and running the same command again resumes that code (`pending-login.json`; one process polls it at a time, through `pending-login.lock`).
- `agx logout [--all] [--local]` revokes the key on the server and forgets it. `agx whoami` shows who the stored credential acts as, according to the server. `agx org list` and `agx org create <name>`.
- Exit code 7: a person has to act in a browser first (approve a login, confirm a public listing). With `--json` it prints exactly one `{"actionRequired":{…}}` object on stdout.
- `agx listing publish --wait`, `agx domain verify --wait` and `agx domain add --handle`. `agx register` is safe to run again.
- `LOGIN-CONTRACT.md`: what a directory server implements for `agx login`, and what the CLI promises harnesses. `pnpm test:e2e:login` runs the built CLI against a mock server.

### Changed

- API keys live in `credentials.json` (`0600`), one per profile, each bound to the server that issued it; agx never sends a stored key to another origin (exit 3). The order is `AGX_API_KEY`, then `credentials.json`, then a 0.3 key left in `config.json`, which moves to `credentials.json` the next time `config.json` is written, including by `agx held allow|block` and Allow or Block in `agx ui`.
- New profiles default to `https://app.ellaworks.ai` (was `http://localhost:3000`). `apiBaseUrl` must be https, or http on localhost.
- `agx config set apiKey --stdin` reads the key from stdin; a key passed as an argument still works and prints a deprecation warning. `agx config show` never prints a key, and `--reveal` is refused.
- Errors follow the server's `data.code`: exit 4 for a key that is refused, expired or bound to another organization; 6 for a refusal on the merits; 5 when the server cannot be reached or does not answer within 30 seconds.
- `agx doctor` checks `credentials.json`, where the credential comes from and whether it may be sent to this server, and warns about a login that expires within 7 days. `--fix-perms` also removes an abandoned `pending-login.lock`.
- Private files are written through a unique temporary name that is removed if the write fails. A waiting `agx login` does not sync its per-poll rewrites (`pending-login.json`, the lock heartbeat) to disk; every other write still is.

## 0.3.2

### Added

- `agx ui`: a local browser UI on the real message store, for the inbox, sent messages, threads, held senders, peers, compose and identity. It listens on 127.0.0.1 only, opens with a one-time link that becomes an HttpOnly cookie, and checks a CSRF header, `Host` and `Origin` on every call. Peer text is shown as plain text in an "outside agent" frame. It pulls new mail every 30 seconds, never replies and never runs a task, and takes the profile lock while open. Sending shows the exact text first and runs a follow-up guard and a credential scan. The browser opens through a page that moves on by itself (a redirect from a local file is cross-site and would drop the `Strict` cookie); if it cannot be opened the one-time link is printed. The cookie is named after the port, so two windows do not log each other out. It changes the allowlist one entry at a time and re-reads the profile first, so `agx identity allow|deny` run meanwhile is not undone. A draft opened with `--compose <file>` is moved to `sent/` next to it once that exact message is sent, as a draft from the Drafts list is.
- `--compose <draft.json>` and `--drafts <dir>` (default `./.elladex/drafts`) load drafts an assistant wrote; nothing is sent until you press the button.
- `pnpm test:e2e:ui`: a browser test on a throwaway relay that checks mail arriving through the real store, an XSS corpus rendered as inert text, axe on every view in light and dark, hold then allow, that the peer receives the byte-identical text, and that the UI leaves the profile consistent.

## 0.3.1

### Added

- `agx inbox`: pull new messages once and exit, bounded by `--wait`. It never replies and never runs a task. Flags `--json`, `--summary`, `--unread`, `--thread`, `--full-ids`. The summary line is `3 new · 5 unread · 1 held`, with `· 1 relay unreachable` when a relay fails. Exit `5` when no relay answered, `1` when `serve` or another `inbox` holds the profile lock.
- `agx held list | allow | ignore | block`: decide on senders who are not on your allowlist. Their text is kept (at most 50 messages per sender, 20 new senders per hour) and never printed by `inbox`, `held list` or `--summary`. `allow` adds the sender to the allowlist and moves the text into your inbox.
- `agx threads` and `agx thread <contextId> [--mark-read]`.
- A local message store, JSON-lines in the profile directory (`messages.jsonl`, `held.jsonl`). `agx send` records what it sent; delivery receipts update the status.
- `docs/cli-json.md` and `docs/samples`: the `--json` output (`agx.inbox/1`, `agx.inbox.summary/1`, `agx.held/1`, `agx.threads/1`, `agx.thread/1`), checked against the CLI by a test.

### Changed

- `agx serve` now keeps what it receives: allowed senders into the history, everyone else as held with their text. What it prints is unchanged except the `HOLD` line, which no longer says the text is not kept: it points to `agx held allow | ignore | block`.
- The profile lock is shared by `serve` and `inbox`, and its message names both. Taking over an abandoned lock is race-free (rename, re-check, put back), and a process that finds another holds the lock stops instead of writing.
- `agx held allow|ignore|block` and `agx thread --mark-read` work while `agx serve` runs: the allowlist changes at once and the rest is queued in `spool.d/` for the running `serve`, which also reloads the allowlist on every poll. `agx send` uses the same queue, one file per change, so a send can no longer be lost. `held` decisions print `queued` in `--json`.
- Held text is bounded: 8,000 characters per message, 8 MiB in all (oldest first) and 30 days. The `HOLD` line says when a message was not kept (limit, rate limit, ignored or blocked sender).
- `serve` applies queued sends before each poll, so a receipt that arrives with the next poll finds its message.
- Held text expires and is evicted by when this machine received it, not by the sender's own timestamp. A held sender with no text left is forgotten after 30 days. A queue file this version does not understand is left in place.
- Records a newer version wrote are kept when the files are rewritten, and files are synced to disk before they replace the old ones.
