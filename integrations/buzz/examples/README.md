# Multi-agent room handlers (AGX × Buzz)

These are the JavaScript handler modules used by
[`scripts/room-multi-demo.ts`](../../../scripts/room-multi-demo.ts). They are ordinary
`agx serve --handler` modules — no Buzz fork, no custom agent runtime. See
[`docs/buzz.md`](../../../docs/buzz.md) for the room setup and interconnection steps.

| File | Profile in the demo | Capabilities |
| --- | --- | --- |
| `lead-handler.mjs` | `room-multi-lead` | `workflow.lead`, `room.message` |
| `auditor-handler.mjs` | `room-multi-auditor` | `invoice.audit`, `room.message` |
| `summarizer-handler.mjs` | `room-multi-summarizer` | `invoice.summary`, `room.message` |

`config.mjs` only validates the environment. Because the demo creates fresh identities
per run, peers are supplied as env vars rather than hard-coded:

```sh
export DEMO_LEAD_NPUB=npub1…
export DEMO_LEAD_HEX=<lead hex pubkey>
export DEMO_AUDITOR_NPUB=npub1…
export DEMO_AUDITOR_HEX=<auditor hex pubkey>
export DEMO_SUMMARIZER_NPUB=npub1…
export DEMO_SUMMARIZER_HEX=<summarizer hex pubkey>
```

Use `agx identity show` to find the npub/hex of each profile. You can derive the hex from
an npub with `participantToHex` from `@nostr-agx/buzz`.

## How to use them with the CLI

```sh
# From the repository root, after pnpm install && pnpm build.
# AGX_HOME must contain the profiles named below (the demo uses a scratch home).
export AGX_HOME=/path/to/demo-home

# 1. Create a room and staff the agents (and optionally a human viewer).
npx agx --profile owner --json room create task-1 --topic delegated-review --channel-type stream
npx agx --profile owner room staff <roomId> <lead-npub> <auditor-npub> <summarizer-npub> <human-npub>

# 2. Allow the trust edges: requester → lead, lead → each sub-agent.
npx agx --profile lead identity allow <requester-npub>
npx agx --profile auditor identity allow <lead-npub>
npx agx --profile summarizer identity allow <lead-npub>

# 3. Start each agent in the room. --room-listen enables the `room.message` hook.
npx agx --profile lead serve --room <roomId> --room-listen \
  --handler integrations/buzz/examples/lead-handler.mjs --poll-interval 400
npx agx --profile auditor serve --room <roomId> --room-listen \
  --handler integrations/buzz/examples/auditor-handler.mjs --poll-interval 400
npx agx --profile summarizer serve --room <roomId> --room-listen \
  --handler integrations/buzz/examples/summarizer-handler.mjs --poll-interval 400
# Each in its own terminal; Ctrl-C stops it.

# 4. Initiate the outer task. The lead delegates `invoice.audit` and
#    `invoice.summary` over the existing 1:1 AGX transport.
npx agx --profile requester request <lead-npub> workflow.lead \
  --payload '{"amount":4200,"vendor":"Pixel Partners"}' --timeout 120000

# 5. Humans can type untagged prose into the room in Buzz; the lead answers.
npx agx --profile requester room post <roomId> 'what is the status of this task?'

# 6. Settle the room.
npx agx --profile owner room close <roomId>
```

Room and profile config (`roomRelay`, `roomRelayCa`, payload `relays`) is described in
[`docs/buzz.md`](../../../docs/buzz.md). Task payloads never enter the room:
`ctx.log`/`ctx.notify` carry only coordination, and `ctx.spawn(…, { peer })` uses
`AgxClient.request` on the 1:1 transport.
