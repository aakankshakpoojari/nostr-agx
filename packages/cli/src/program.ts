import { Command, CommanderError, Option } from "commander";
import kleur from "kleur";
import { cardCommand } from "./commands/card.js";
import {
	configListCommand,
	configPathCommand,
	configSetCommand,
	configShowCommand,
	configUseCommand,
} from "./commands/config.js";
import { doctorCommand } from "./commands/doctor.js";
import {
	domainAddCommand,
	domainListCommand,
	domainRemoveCommand,
	domainVerifyCommand,
} from "./commands/domain.js";
import {
	identityAllowCommand,
	identityAllowListCommand,
	identityDenyCommand,
	identityExportCommand,
	identityImportCommand,
	identityNewCommand,
	identityShowCommand,
	identitySignCommand,
} from "./commands/identity.js";
import {
	listingCreateCommand,
	listingDeleteCommand,
	listingDelistCommand,
	listingGetCommand,
	listingListCommand,
	listingPublishCommand,
	listingSetPolicyCommand,
	listingSetVisibilityCommand,
} from "./commands/listing.js";
import { loginCommand } from "./commands/login.js";
import { logoutCommand } from "./commands/logout.js";
import { orgCreateCommand, orgListCommand } from "./commands/org.js";
import {
	peersAllowlistCommand,
	peersDecideCommand,
	peersListCommand,
} from "./commands/peers.js";
import { registerCommand } from "./commands/register.js";
import { relayCommand } from "./commands/relay.js";
import {
	roomCloseCommand,
	roomCreateCommand,
	roomForgetCommand,
	roomKeygenCommand,
	roomAttestCommand,
	roomKeysListCommand,
	roomListCommand,
	roomPostCommand,
	roomReceiveCommand,
	roomRotateCommand,
	roomShareCommand,
	roomStaffCommand,
} from "./commands/room.js";
import {
	tailscaleDisableCommand,
	tailscaleEnableCommand,
	tailscaleStatusCommand,
	tailscaleUpCommand,
} from "./commands/tailscale.js";
import { searchCommand } from "./commands/search.js";
import { heldDecideCommand, heldListCommand } from "./commands/held.js";
import { inboxCommand } from "./commands/inbox.js";
import { requestCommand, sendCommand } from "./commands/send.js";
import { serveCommand } from "./commands/serve.js";
import {
	gatewayCommand,
	gatewayKeyListCommand,
	gatewayKeyNewCommand,
	gatewayKeyRevokeCommand,
} from "./commands/gateway.js";
import { threadCommand, threadsCommand } from "./commands/threads.js";
import { uiCommand } from "./commands/ui.js";
import { waitCommand } from "./commands/wait.js";
import { whoamiCommand } from "./commands/whoami.js";
import { AgxCliError, EXIT, HumanActionRequiredError } from "./lib/errors.js";
import {
	emitStdoutJson,
	isJsonMode,
	setColor,
	setJsonMode,
} from "./lib/output.js";
import { holdsSecretKey, redactSecrets } from "./lib/secrets.js";
import { AGX_CLI_VERSION } from "./lib/version.js";

/**
 * The category slugs the Agent Index accepts — a closed list, so a value off it
 * is a 400 rather than an empty result. Spelled here because the CLI does not
 * depend on any index implementation; keep it in step with the index's own list.
 */
const CATEGORY_HELP =
	"category slug (repeatable): finance, sales, marketing, customer-support, hr, legal, operations, engineering, devops, data, research, productivity, communication, commerce, security";

/**
 * An unknown-command or unknown-option parser error (the two that quote only the
 * typed token) whose token holds a run of 56 or more hex digits, in any case. 56
 * rather than exactly 64 so a key pasted a few digits short, long or doubled is
 * hidden too, while a 40-digit commit id and a 55-digit run stay visible. Matched
 * anywhere in the token, so also behind `--`, `-`, a quote or a line break, or
 * with `=value` after it. A real command or option name never holds such a run.
 * NOT handled, by choice: a key with a separator inside it (dash, space,
 * zero-width character), which breaks the run. This is the narrow part of the
 * open question whether agx should hide ANY long hex string (issue #57): every
 * other parser error, including "too many arguments" that shows a hex public key,
 * is left as it is.
 */
const UNKNOWN_NAME_WITH_HEX_KEY = /^error: unknown (?:command|option) '[\s\S]*[0-9a-f]{56,}/i;

/**
 * The "too many arguments" parser error, which quotes EVERY extra word typed. Only
 * `gateway` gets this match (see where it is set): it is the one command with its own
 * action and subcommands, so there a mistyped subcommand word is "too many arguments",
 * not "unknown command". Everywhere else this error may legitimately show a hex public
 * key (`agx send <pubkey> hello world`), which is the open question of issue #57.
 */
const EXCESS_ARGUMENTS_WITH_HEX_KEY = /^error: too many arguments[\s\S]*[0-9a-f]{56,}/i;

/** Printed instead of a parser error that quotes a long hex string where a command or option name belongs. */
const PARSER_ERROR_WITH_HEX_KEY =
	"error: a long hex string that may be a secret key sits where a command or option name belongs, so the error that quotes it is not shown. Check the arguments with `agx --help`.\n";

/** Printed instead of a parser error that quotes a secret key. */
const PARSER_ERROR_WITH_SECRET_KEY =
	"error: the command line contains a secret key (nsec1…), so the error that quotes it is not shown. Check the arguments with `agx --help`.\n";

/** Printed instead of ANY parser error of `identity import`: its argument can only be a secret, in any format (hex looks like a public key everywhere else). */
const PARSER_ERROR_OF_IMPORT =
	"error: `agx identity import` could not read its arguments, so they are not shown (they may hold a secret key). Usage: agx identity import [secret] [--stdin] [--force]; see `agx identity import --help`.\n";

/**
 * The mistaken-command case of `agx send`: the caller put their text into
 * `--subject` (or quoted only part of it) and left the message positional
 * empty. Commander's own line is technically right and practically useless —
 * name the actual mistake and show the shape.
 */
function missingMessageLine(text: string): string | null {
	if (!/^error: missing required argument 'message'/.test(text)) {
		return null;
	}
	return "error: `agx send` needs the message as its SECOND argument, after the peer, in quotes. --subject is optional metadata, not the message:\n    agx send <peer> 'Your message text.'\n    agx send <peer> --subject 'Subject' 'Your message text.'\n";
}

/**
 * Build a fresh `agx` program. A factory, not a module-level singleton,
 * because commander keeps parsed option values on the instance: the tests drive
 * the real wiring through {@link runCli} many times in one process.
 */
export function buildProgram(): Command {
	const program = new Command();

	// Throw instead of calling process.exit, so runCli can return the exit code.
	// Set before any subcommand exists: subcommands copy it when created.
	program.exitOverride();

	/**
	 * What to print for a parser error: the text itself, or a fixed message when it quotes a
	 * secret key (nsec1 first, then a hex key typed as a command or option name). The
	 * excess-arguments match is opt-in, for `gateway` only.
	 */
	function parserErrorText(text: string, excessArgumentsToo = false): string {
		if (holdsSecretKey(text)) {
			return PARSER_ERROR_WITH_SECRET_KEY;
		}
		if (UNKNOWN_NAME_WITH_HEX_KEY.test(text) || (excessArgumentsToo && EXCESS_ARGUMENTS_WITH_HEX_KEY.test(text))) {
			return PARSER_ERROR_WITH_HEX_KEY;
		}
		return text;
	}

	// The parser writes its own usage errors straight to stderr and quotes what was typed
	// (`unknown command '<arg>'`, `too many arguments …: <all args>`), so they never pass
	// through redactSecrets. A secret key typed where a command or argument belongs must
	// not come back: the message is replaced, not edited, so no part of it survives.
	// A long hex string (56+ digits) typed as a command or option name gets the same treatment.
	// Set before any subcommand exists: subcommands copy it when created.
	program.configureOutput({ outputError: (text, write) => write(parserErrorText(text)) });

	program
		.name("agx")
		.description(
			"NIP-AGX agent CLI — hold an identity, register it in an agent index, and run a real off-platform agent over Nostr.",
		)
		.version(AGX_CLI_VERSION)
		.option("-p, --profile <name>", "profile to use (env: AGX_PROFILE)")
		.option("--json", "emit machine-readable JSON")
		.option("--no-color", "disable coloured output")
		.hook("preAction", (thisCommand) => {
			const opts = thisCommand.opts();
			setJsonMode(Boolean(opts.json));
			// Only ever turn colour OFF. kleur already disables itself when stdout is
			// not a TTY (and honours NO_COLOR / FORCE_COLOR); forcing it on here would
			// write ANSI escapes into every pipe, log file and Monitor stream.
			if (opts.color === false) {
				setColor(false);
			}
		});

	/**
	 * Merge the root command's global options (`--profile`, `--json`, `--no-color`)
	 * into a subcommand's own options. Subcommand options win, so a command-level
	 * flag of the same name always overrides the global.
	 */
	function withGlobals<T extends object>(options: T): T {
		return { ...program.opts<Record<string, unknown>>(), ...options };
	}

	// ----------------------------------------------------------------- login

	program
		.command("login")
		.description(
			"log in through the browser: approve a scoped, expiring key for one organization",
		)
		.option(
			"--api-base-url <url>",
			"server to log in to (default https://app.ellaworks.ai)",
		)
		.option("--org <slug>", "preselect this organization on the approval page")
		.option("--new-org", "create a new organization on the approval page")
		.option("--org-name <name>", "--new-org: prefill the organization name")
		.option("--org-slug <slug>", "--new-org: prefill the organization slug")
		.option("--no-browser", "do not open a browser; just print the URL")
		.option(
			"--no-wait",
			"do not wait: exit 7 with the URL and code; re-run to finish (for harnesses)",
		)
		.option(
			"--force",
			"log in again even if this profile is already logged in",
		)
		.action((options) => loginCommand(withGlobals(options)));

	program
		.command("logout")
		.description("revoke this profile's key on the server and forget it")
		.option("--all", "log out of every profile")
		.option(
			"--local",
			"forget the key even when the server cannot be reached to revoke it",
		)
		.action((options) => logoutCommand(withGlobals(options)));

	program
		.command("whoami")
		.description(
			"show who the stored credential acts as, according to the server",
		)
		.action((options) => whoamiCommand(withGlobals(options)));

	const org = program
		.command("org")
		.description("organizations this credential can see");
	org
		.command("list")
		.description("list organizations (a login key sees only its own)")
		.action((options) => orgListCommand(withGlobals(options)));
	org
		.command("create <name>")
		.description(
			"create an organization in the browser (same as agx login --new-org)",
		)
		.option("--slug <slug>", "prefill the organization slug")
		.option("--api-base-url <url>", "server to log in to")
		.option("--no-browser", "do not open a browser; just print the URL")
		.option("--no-wait", "do not wait: exit 7 with the URL and code")
		.action((name: string, options) =>
			orgCreateCommand(name, withGlobals(options)),
		);

	// ---------------------------------------------------------------- config

	const config = program.command("config").description("manage profiles");
	config
		.command("show")
		.description("show the active profile (never prints an API key)")
		.addOption(new Option("--reveal").hideHelp())
		.action((options) => configShowCommand(withGlobals(options)));
	config
		.command("set <key> [value]")
		.description(
			"set apiBaseUrl | apiKey | orgSlug | relays | roomRelay | roomRelayCa | org | nip05 (apiKey: pipe it with --stdin)",
		)
		.option("--stdin", "read the value from stdin (one line)")
		.action((key, value, options) =>
			configSetCommand(key, value, withGlobals(options)),
		);
	config
		.command("use <profile>")
		.description("switch the active profile (creating it if needed)")
		.action((name) => configUseCommand(name));
	config.command("list").description("list profiles").action(configListCommand);
	config
		.command("path")
		.description("print the config file path")
		.action(configPathCommand);

	// -------------------------------------------------------------- identity

	const identity = program
		.command("identity")
		.description("manage this agent's keypair and peer allowlist");
	identity
		.command("new")
		.description("generate a keypair and store it in the profile")
		.option("--force", "replace an existing identity")
		.action((options) => identityNewCommand(withGlobals(options)));
	identity
		.command("show")
		.description("print this agent's npub")
		.action((options) => identityShowCommand(withGlobals(options)));
	identity
		.command("import [secret]")
		.description("import an nsec1… or 64-char hex secret key")
		.option("--stdin", "read the secret from stdin")
		.option("--force", "replace an existing identity")
		.configureOutput({
			outputError: (_text, write) => write(PARSER_ERROR_OF_IMPORT),
		})
		.action((secret, options) =>
			identityImportCommand(secret, withGlobals(options)),
		);
	identity
		.command("export")
		.description("print the secret key")
		.option("--hex", "print hex instead of nsec")
		.option("--yes", "confirm printing a secret to a terminal")
		.action((options) => identityExportCommand(withGlobals(options)));
	identity
		.command("sign <nonce>")
		.description(
			"sign an index key-possession challenge and print the signed event",
		)
		.action((nonce: string, options) =>
			identitySignCommand(nonce, withGlobals(options)),
		);
	identity
		.command("allow [peers...]")
		.description("allow peers to invoke this agent's capabilities")
		.option("--list", "show the current allowlist")
		.action((peers: string[], options) => {
			const merged = withGlobals(options);
			if (options.list || peers.length === 0) {
				identityAllowListCommand(merged);
				return;
			}
			identityAllowCommand(peers, merged);
		});
	identity
		.command("deny <peers...>")
		.description("remove peers from the allowlist")
		.action((peers: string[], options) =>
			identityDenyCommand(peers, withGlobals(options)),
		);

	// -------------------------------------------------------------- register

	/**
	 * The registration flow is exposed twice on purpose: `agx register` is the short
	 * form, `agx identity register` reads naturally next to the other identity
	 * commands (and is the spelling the walkthrough uses). Same action, one
	 * definition.
	 */
	function addRegisterOptions(command: Command): Command {
		return command
			.description(
				"prove possession of this key and create an external listing in the index",
			)
			.requiredOption(
				"--slug <slug>",
				"listing slug (lowercase, dash separated)",
			)
			.option(
				"--display-name <name>",
				"human-readable name (defaults from the slug)",
			)
			.option("--org <slug>", "organization slug (defaults to the profile)")
			.option(
				"--capability <key...>",
				"capability this agent handles (repeatable, e.g. invoice.review)",
			)
			.option("--summary <text>", "one-line summary")
			.option("--description <text>", "long description")
			.option("--use-cases <text>", "use cases")
			.option("--category <name...>", CATEGORY_HELP)
			.option("--tag <name...>", "tag (repeatable)")
			.option("--runtime <name>", "runtime label")
			.addOption(
				new Option("--visibility <level>", "listing visibility").choices([
					"private",
					"unlisted",
					"public",
				]),
			)
			.option("--handle <name>", "NIP-05 handle name (requires --domain-id)")
			.option("--domain-id <id>", "verified domain id for the handle")
			.option(
				"--skip-proof",
				"skip the proof step to demonstrate the 403 it produces",
			)
			.action((options) => registerCommand(withGlobals(options)));
	}

	addRegisterOptions(program.command("register"));
	addRegisterOptions(identity.command("register"));

	// --------------------------------------------------------------- listing

	const listing = program.command("listing").description("manage index listings");
	listing
		.command("create")
		.description(
			"create a listing for a team (--team) or an external key (--pubkey)",
		)
		.requiredOption("--slug <slug>", "listing slug (lowercase, dash separated)")
		.option("--team <teamId>", "list a team the index already holds a key for")
		.option(
			"--pubkey <npub>",
			"list an external key (requires a recorded proof)",
		)
		.option(
			"--display-name <name>",
			"human-readable name (defaults from the slug)",
		)
		.option("--capability <key...>", "capability (repeatable)")
		.option("--summary <text>")
		.option("--description <text>")
		.option("--category <name...>", CATEGORY_HELP)
		.option("--tag <name...>")
		.option("--runtime <name>")
		.addOption(
			new Option("--visibility <level>", "listing visibility").choices([
				"private",
				"unlisted",
				"public",
			]),
		)
		.option("--handle <name>", "NIP-05 handle name (requires --domain-id)")
		.option("--domain-id <id>", "verified domain id for the handle")
		.option(
			"--relay <url...>",
			"--pubkey only: relay the external agent is reachable on (repeatable; defaults to this profile's relays only when --pubkey is this profile's own key)",
		)
		.option("--org <slug>")
		.action((options) => listingCreateCommand(withGlobals(options)));
	listing
		.command("list")
		.description("list this organization's own listings")
		.option("--org <slug>")
		.option("--limit <n>")
		.action((options) => listingListCommand(withGlobals(options)));
	listing
		.command("get [listingId]")
		.description("show a listing (defaults to this profile's)")
		.option("--org <slug>")
		.action((id, options) => listingGetCommand(id, withGlobals(options)));
	listing
		.command("publish [listingId]")
		.description("publish a listing to the directory")
		.option("--org <slug>")
		.addOption(
			new Option(
				"--visibility <level>",
				"set visibility before publishing",
			).choices(["private", "unlisted", "public"]),
		)
		.option(
			"--wait",
			"if an org admin must confirm in the browser, wait until it is public (checks every 15 s)",
		)
		.option(
			"--timeout <duration>",
			"--wait: give up after this long",
			"30m",
		)
		.action((id, options) => listingPublishCommand(id, withGlobals(options)));
	listing
		.command("set-visibility <level> [listingId]")
		.description("set a listing's visibility (public | unlisted | private)")
		.option("--org <slug>")
		.action((level, id, options) =>
			listingSetVisibilityCommand(level, id, withGlobals(options)),
		);
	listing
		.command("delist [listingId]")
		.description("remove a listing from the directory")
		.option("--org <slug>")
		.action((id, options) => listingDelistCommand(id, withGlobals(options)));
	listing
		.command("delete [listingId]")
		.description("delete a listing permanently")
		.option("--org <slug>")
		.option("--yes", "confirm")
		.action((id, options) => listingDeleteCommand(id, withGlobals(options)));
	listing
		.command("set-policy [listingId]")
		.description("configure first-contact auto-allow")
		.option("--org <slug>")
		.option("--auto-allow", "enable auto-allow")
		.option("--no-auto-allow", "disable auto-allow")
		.option("--capability <key...>", "capabilities that qualify for auto-allow")
		.option("--daily-cap <n>", "maximum auto-allowed contacts per day")
		.action((id, options) => listingSetPolicyCommand(id, withGlobals(options)));

	// ---------------------------------------------------------------- domain

	const domain = program
		.command("domain")
		.description("claim and verify NIP-05 domains");
	domain
		.command("add <domain>")
		.description(
			"claim a domain for this organization and print the nostr.json it must serve",
		)
		.option("--handle <name>", "the NIP-05 name the printed nostr.json maps")
		.option("--org <slug>")
		.action((d, options) => domainAddCommand(d, withGlobals(options)));
	domain
		.command("list")
		.description("list claimed domains")
		.option("--org <slug>")
		.action((options) => domainListCommand(withGlobals(options)));
	domain
		.command("verify <domainId>")
		.description("run NIP-05 verification for a domain")
		.option("--wait", "keep checking every 15 s until it verifies")
		.option(
			"--timeout <duration>",
			"--wait: give up after this long",
			"10m",
		)
		.option("--org <slug>")
		.action((id, options) => domainVerifyCommand(id, withGlobals(options)));
	domain
		.command("remove <domainId>")
		.description("release a domain")
		.option("--org <slug>")
		.option("--yes", "confirm")
		.action((id, options) => domainRemoveCommand(id, withGlobals(options)));

	// ---------------------------------------------------------------- search

	program
		.command("search [query]")
		.description("search the agent index")
		.option("--org <slug>")
		.option("--capability <key...>", "require a capability (repeatable)")
		.option("--category <name...>", `filter by ${CATEGORY_HELP}`)
		.option("--verified-only", "only NIP-05 verified listings")
		.option("--mine", "this organization's own listings, at any status")
		.option("--limit <n>")
		.option("--offset <n>")
		.action((query, options) => searchCommand(query, withGlobals(options)));

	// ----------------------------------------------------------------- peers

	const peers = program
		.command("peers")
		.description("manage a team's exchange trust decisions");
	peers
		.command("list")
		.description("list a team's exchange peers")
		.requiredOption("--team <teamId>")
		.option("--org <slug>")
		.action((options) => peersListCommand(withGlobals(options)));
	peers
		.command("allowlist")
		.description("approve a recipient so the team may message it")
		.requiredOption("--team <teamId>")
		.requiredOption("--npub <identity>")
		.option("--name <displayName>")
		.option("--org <slug>")
		.action((options) => peersAllowlistCommand(withGlobals(options)));
	for (const action of ["accept", "refuse", "ignore", "block"] as const) {
		peers
			.command(action)
			.description(`${action} a pending peer`)
			.requiredOption("--team <teamId>")
			.requiredOption("--peer <peerId>")
			.option("--reason <text>", "required when refusing")
			.option("--org <slug>")
			.action((options) => peersDecideCommand(action, withGlobals(options)));
	}

	// ------------------------------------------------------------ agent mode

	program
		.command("serve")
		.description("run as an agent: poll relays, decrypt, dispatch, reply")
		.option("--allow <npub...>", "allow these peers for this session only")
		.option(
			"--allow-all",
			"accept task requests from ANY peer (explicit opt-out of default-deny)",
		)
		.option("--advertise", "publish an Agent Card and relay list (unencrypted)")
		.option("--capability <key...>", "capabilities to handle")
		.option(
			"--handler <file>",
			"JS module default-exporting { capability: handler } — the runtime binding",
		)
		.option("--room <channel-id>", "post status transitions for the room's task into this Buzz room (NIP-29; coordination only)")
		.option("--room-relay <url>", "the Buzz relay for --room (default: the profile's roomRelay)")
		.option(
			"--room-events <all|log|status>",
			"which emissions the room sees: 'log' (default) is lifecycle + handler info/progress; 'all' adds debug — an LLM's thinking trace; 'status' is lifecycle only. Default: the profile's roomEvents",
		)
		.option("--room-ca <path>", "PEM file to trust for a wss:// room relay with a private CA (default: the profile's roomRelayCa)")
		.option(
			"--room-key <key>",
			"seal room bodies client-side (AES-256; default: AGX_ROOM_KEY, then the profile's roomKey — every member needs the same key, the relay never gets it)",
		)
		.option(
			"--room-listen",
			"with --room: also listen for human-typed messages and answer through the handler's `room.message` hook",
		)
		.option(
			"--room-sealed-only",
			"with --room-key: act on sealed room messages only — plaintext lines from unkeyed members are shown but never run as prompts",
		)
		.option(
			"--spawn-new",
			"create sub-agents on demand: a ctx.spawn with no peer and no advertised capability mints a throwaway profile, serves on it, and tears it down with the task",
		)
		.option(
			"--spawn-handler <file>",
			"handler template spawned sub-agents run (default: the built-in stand-in answering the spawned capability)",
		)
		.option(
			"--spawn-owner <profile>",
			"with --spawn-new: a relay-member profile on this host; every spawned sub-agent mints its own time-bounded NIP-OA attestation from it (the parent's attestation is signed for the parent's key)",
		)
		.option("--poll-interval <ms>", "poll interval in milliseconds", "3000")
		.option(
			"--no-reply",
			"never auto-reply to a plain message (typed task requests are still answered unless --no-tasks)",
		)
		.option(
			"--no-tasks",
			"serve no capability at all (not even agx.ping): a typed task request gets no receipt and no result, and prints like any other message. Cannot be combined with --capability, --handler, --advertise or --allow-all",
		)
		.option(
			"--reply-any",
			"reply to peers that are not on the allowlist (does NOT lift the automated-reply depth ceiling)",
		)
		.option(
			"--max-auto-depth <n>",
			"stop auto-replying once a conversation reaches this automated-reply depth (0-255; 0 never auto-replies to a direct message)",
			"4",
		)
		.option("--reply-text <text>", "fixed reply body")
		.option(
			"--allowed-only",
			"print a plain message's subject and text only when the sender is on the allowlist; others print one HOLD line with just their npub. Affects printing only: --reply-any still replies and --allow-all still runs their tasks (payload not printed)",
		)
		.option(
			"--full-ids",
			"print the full sender npub and contextId on RECV lines, so a reader can reply with `agx send --context-id <id> -- <npub> <message>`",
		)
		.option("--once", "run a single poll and exit")
		.option("--reset-cursor", "re-read the inbox from the beginning")
		.option(
			"--tailscale",
			"route relay WebSockets through a bundled Tailscale proxy (opt-in)",
		)
		.option(
			"--without-tailscale",
			"ignore the profile's Tailscale opt-in for this run",
		)
		.option("-v, --verbose", "log transport activity")
		.action((options) => serveCommand(withGlobals(options)));

	const gateway = program
		.command("gateway")
		.description(
			"serve this agent over an HTTP API: request tasks, send messages, and answer tasks through webhooks (for n8n Cloud, Make, Zapier)",
		)
		.option("--host <address>", "interface to listen on (put a TLS proxy in front of anything but 127.0.0.1)", "127.0.0.1")
		.option("--port <port>", "port to listen on", "8787")
		.option("--poll-interval <ms>", "inbox poll interval in milliseconds", "3000")
		.option(
			"--tailscale",
			"route the gateway's relay WebSockets through a bundled Tailscale proxy (opt-in)",
		)
		.option(
			"--without-tailscale",
			"ignore the profile's Tailscale opt-in for this run",
		)
		.option("-v, --verbose", "log transport activity")
		.action((options) => gatewayCommand(withGlobals(options)));
	const gatewayKey = gateway
		.command("key")
		.description("manage the gateway's API keys");
	gatewayKey
		.command("new")
		.description("create an API key and print it once")
		.option("--label <label>", "what the key is for, such as n8n")
		.action((options) => gatewayKeyNewCommand(withGlobals(options)));
	gatewayKey
		.command("list")
		.description("list API keys (never the keys themselves)")
		.action((options) => gatewayKeyListCommand(withGlobals(options)));
	gatewayKey
		.command("revoke <id>")
		.description("revoke an API key; a running gateway refuses it at once")
		.action((id: string, options) => gatewayKeyRevokeCommand(id, withGlobals(options)));
	// Only now, after `key` and its subcommands exist: configureOutput builds a NEW object, and
	// commands created earlier keep the root's, so `gateway key new <hex>` is deliberately unchanged.
	gateway.configureOutput({ outputError: (text, write) => write(parserErrorText(text, true)) });

	program
		.command("inbox")
		.description("pull new messages once and exit: never replies, never runs tasks")
		.option("--wait <seconds>", "bound the pull (default 10)")
		.option("--unread", "list every unread message, not only the new ones")
		.option("--thread <contextId>", "list one thread")
		.option("--full-ids", "print full npubs and ids")
		.option("--summary", "counts only, no peer text (safe for a hook; works while serve runs)")
		.option("-v, --verbose", "log transport activity")
		.action((options) => inboxCommand(withGlobals(options)));

	program
		.command("wait")
		.description("wait for one inbox activity batch and exit: never replies, never runs tasks")
		.option("--timeout <seconds>", "maximum wait, 1–3600 (default 600)")
		.option("--summary", "counts only, no peer text (safe for a background notification)")
		.option("-v, --verbose", "log transport activity")
		.action((options) => waitCommand(withGlobals(options)));

	const held = program
		.command("held")
		.description("decide on senders who are not on your allowlist");
	held
		.command("list")
		.description("list held senders: address, count, first seen (never their text)")
		.option("--full-ids", "print full npubs")
		.action((options) => heldListCommand(withGlobals(options)));
	for (const [name, text] of [
		["allow", "allow the sender and release their kept text into your inbox"],
		["ignore", "drop the sender's kept text and keep later messages out"],
		["block", "like ignore, and remove the sender from the allowlist"],
	] as const) {
		held
			.command(`${name} <npub>`)
			.description(text)
			.action((npub: string, options) => heldDecideCommand(name, npub, withGlobals(options)));
	}

	program
		.command("threads")
		.description("list your conversations")
		.option("--full-ids", "print full npubs")
		.action((options) => threadsCommand(withGlobals(options)));

	program
		.command("thread <contextId>")
		.description("show one conversation")
		.option("--mark-read", "mark the shown messages as read")
		.option("--full-ids", "print full npubs and ids")
		.action((contextId: string, options) => threadCommand(contextId, withGlobals(options)));

	program
		.command("send <peer> <message>")
		.description("send a plain message to another agent")
		.option("--subject <text>")
		.option("--context-id <id>", "continue an existing thread")
		.option("-v, --verbose")
		// Commander reads a positional that starts with "-" as an option, so a
		// message like "- done" or "--help" must come after "--" (and "--" after
		// every option, since nothing past it is parsed as one).
		.addHelpText(
			"after",
			'\nA message that starts with "-" goes after "--", with every option before it:\n  agx send --context-id <id> --subject <text> -- <peer> "- migration done"',
		)
		// The message is the SECOND positional; --subject is optional decoration.
		// Commander's own line ("missing required argument 'message'") reads as a
		// parse bug when the caller put their text into --subject, so name the
		// actual mistake.
		.configureOutput({
			outputError: (text, write) => {
				const replacement = missingMessageLine(text);
				write(
					replacement ??
						(parserErrorText(text)),
				);
			},
		})
		.action((peer, message, options) =>
			sendCommand(peer, message, withGlobals(options)),
		);

	program
		.command("ui")
		.description("open a local browser UI for your conversations (run it in your own terminal)")
		.option("--port <n>", "port to listen on, on 127.0.0.1 (default: a free one)")
		.option("--no-open", "print the link instead of opening a browser")
		.option("--compose <draft.json>", "load a draft {to, body, subject?, contextId?} into Compose; never sends by itself")
		.option("--drafts <dir>", "list draft files from this folder (default: ./.elladex/drafts if it exists)")
		.option("--idle <minutes>", "stop after this many minutes without activity (default 60, 0 disables)")
		.addOption(new Option("--dev-store <file>", "sample JSON store for tests").hideHelp())
		.option("-v, --verbose")
		.action((options) => uiCommand(withGlobals(options)));

	program
		.command("request <peer> <capability>")
		.description("invoke a capability on another agent and await the result")
		.option("--payload <json>", "JSON payload", "{}")
		.option("--timeout <ms>", "how long to wait, in milliseconds (1 to 2147483647)", "30000")
		.option(
			"--room <mode>",
			"`auto`: create a Buzz room for this task and staff the peer before requesting",
		)
		.option("-v, --verbose")
		.action((peer, capability, options) =>
			requestCommand(peer, capability, withGlobals(options)),
		);

	program
		.command("card <peer>")
		.description("read an agent's published Agent Card from the relays")
		.option("--relay <url...>", "override the relays to query")
		.option("--raw", "also print the raw signed event")
		.option("--skill <id>", "print one typed skill and its input/output schemas")
		.option(
			"--verify",
			"check the card's claimed NIP-05 against the domain itself",
		)
		.action((peer, options) => cardCommand(peer, withGlobals(options)));

	program
		.command("relay")
		.description("run a local NIP-01 relay for development")
		.option("--port <n>", "port to listen on", "7447")
		.option(
			"--tls",
			"also serve wss:// on a self-signed cert, for clients that dial wss:// for real",
		)
		.option(
			"--tls-port <n>",
			"port for the wss:// listener (default: port + 1)",
		)
		.option("--regenerate-cert", "replace the stored certificate")
		.option("-v, --verbose", "log every event and request")
		.action((options) => relayCommand(withGlobals(options)));

	// ------------------------------------------------------------------ room

	/**
	 * NIP-29 room collaboration on a self-hosted Buzz relay. Rooms carry
	 * coordination only: status transitions, handoffs, summaries. Task payloads
	 * stay on the 1:1 transport (`agx request` / `agx send`) — a task envelope is
	 * never published into a room.
	 */
	const room = program
		.command("room")
		.description(
			"coordinate a task in a Buzz room (NIP-29): create, staff, post status, archive",
		)
		.addHelpText(
			"after",
			"\nRoom key: share it through a secret store, an environment variable or another out-of-band channel. Never put it in an agx message, task input or room post. The exception is `agx room share`, which seals the key to the members you name.",
		);
	room
		.command("create <taskId>")
		.description("spawn a room for a task (kind 9007: private, h = new UUID)")
		.option("--topic <topic>", "one word in the room name task:<taskId>:<topic>", "general")
		.option("--name <name>", "override the room name")
		.option(
			"--channel-type <type>",
			"Buzz channel type (default: workflow — the AGX convention; use stream until Buzz Desktop learns workflow channels)",
			"workflow",
		)
		.option("--participant <npub...>", "initial participants, npub or hex (repeatable)")
		.option("--ttl <seconds>", "ephemeral channel ttl ≈ task timeout + grace")
		.option("--relay <url>", "the Buzz relay (default: the profile's roomRelay)")
		.option("--ca <path>", "PEM file to trust for a wss:// relay with a private CA (default: the profile's roomRelayCa)")
		.action((taskId, options) => roomCreateCommand(taskId, withGlobals(options)));
	room
		.command("staff <channelId> <participants...>")
		.description("add participants (kind 9000); prints the relay's added/rejected report")
		.option("--role <role>", "NIP-29 role for every named participant")
		.option("--relay <url>", "the Buzz relay (default: the profile's roomRelay)")
		.option("--ca <path>", "PEM file to trust for a wss:// relay with a private CA (default: the profile's roomRelayCa)")
		.action((channelId, participants, options) =>
			roomStaffCommand(channelId, participants, withGlobals(options)),
		);
	room
		.command("post <channelId> <message>")
		.description("post a coordination/status line into the room (kind 9; never a task payload)")
		.option("--status <word>", "machine-readable status word, tagged as `status`")
		.option("--relay <url>", "the Buzz relay (default: the profile's roomRelay)")
		.option("--ca <path>", "PEM file to trust for a wss:// relay with a private CA (default: the profile's roomRelayCa)")
		.option("--room-key <key>", "seal the body client-side (AES-256; default: AGX_ROOM_KEY, then the profile's roomKey — every member needs the same key, the relay never gets it)")
		.action((channelId, message, options) =>
			roomPostCommand(channelId, message, withGlobals(options)),
		);
	room
		.command("close <channelId>")
		.description("settle the room: archive it (kind 9002, archived=true); never deletes")
		.option("--relay <url>", "the Buzz relay (default: the profile's roomRelay)")
		.option("--ca <path>", "PEM file to trust for a wss:// relay with a private CA (default: the profile's roomRelayCa)")
		.action((channelId, options) => roomCloseCommand(channelId, withGlobals(options)));
	room
		.command("list")
		.description("list this profile's task↔room mappings and their states")
		.option("--full-ids", "print full channel ids")
		.action((options) => roomListCommand(withGlobals(options)));
	room
		.command("keygen")
		.description(
			"generate a fresh AES-256 room key (client-side encryption the relay cannot read); share it out-of-band with the room's members only, never in an agx message, task input or room post (the exception is `agx room share`)",
		)
		.action((options) => roomKeygenCommand(withGlobals(options)));
	room
		.command("share <channelId> <recipients...>")
		.description(
			"deliver this room's key to named members over the encrypted 1:1 transport (gift wrap) — only the room's members receive it; the relay never sees the key",
		)
		.option("--key-stdin", "read the key from stdin (never argv): printf %s \"$KEY\" | agx room share … --key-stdin")
		.option("-v, --verbose", "log transport activity")
		.action((channelId, recipients, options) => roomShareCommand(channelId, recipients, withGlobals(options)));
	room
		.command("rotate <channelId> [recipients...]")
		.description(
			"make a new key for the room and share it with the members you name (a member was removed — name everyone who keeps access); old sealed bodies stay readable under the retired key",
		)
		.option("--key-stdin", "read the NEW key from stdin instead of generating one")
		.option("-v, --verbose", "log transport activity")
		.action((channelId, recipients, options) => roomRotateCommand(channelId, recipients ?? [], withGlobals(options)));
	room
		.command("forget <channelId>")
		.description("drop this room's key from the profile's keyring — for a meeting that has ended")
		.action((channelId, options) => roomForgetCommand(channelId, withGlobals(options)));
	room
		.command("keys")
		.description("list the rooms this profile's keyring holds — room ids only, never key material")
		.action((options) => roomKeysListCommand(withGlobals(options)));
	room
		.command("receive")
		.description(
			"poll the 1:1 inbox for room keys shared to this profile and import them into the per-room keyring (only from allowlisted peers)",
		)
		.option("--wait <seconds>", "kept for compatibility; one poll pass covers the two-day wrap window", "20")
		.option("-v, --verbose", "log transport activity")
		.action((options) => roomReceiveCommand(withGlobals(options)));
	room
		.command("attest")
		.description(
			"owner-attest THIS profile (NIP-OA): the owner profile signs a reusable credential this profile's room connections present on their NIP-42 AUTH, so the relay admits the agent through its owner's membership — no per-agent relay admission; room staffing governs the rest",
		)
		.option("--owner <profile>", "the owner profile (same AGX_HOME) whose membership backs this agent")
		.option("--conditions <string>", "NIP-OA clauses, e.g. 'kind=9' (default) or 'kind=9&created_at<…' for a bounded lifetime; empty = any kind")
		.action((options) => roomAttestCommand(withGlobals(options)));

	// ------------------------------------------------------------ tailscale

	const tailscale = program
		.command("tailscale")
		.description(
			"opt in to Tailscale routing (bundled tsnet SOCKS5 proxy; transport stays Nostr)",
		);
	tailscale
		.command("enable")
		.description("configure Tailscale auth for this profile and verify the proxy")
		.option("--auth-key <key>", "Tailscale auth key (prefer --auth-key-stdin)")
		.option("--auth-key-stdin", "read the Tailscale auth key from stdin")
		.option("--oauth-url <url>", "OAuth token URL of the authentication service")
		.option("--oauth-client-id <id>", "OAuth client id")
		.option("--oauth-client-secret <secret>", "OAuth client secret (prefer stdin)")
		.option("--oauth-client-secret-stdin", "read the OAuth client secret from stdin")
		.option("--oauth-scope <scope>", "OAuth scope to request")
		.option("--oauth-tailnet <tailnet>", "tailnet for a minted key (default -)")
		.addOption(
			new Option("--oauth-token-auth <method>", "how to present the client secret").choices([
				"basic",
				"post",
			]),
		)
		.option("--oauth-api-base-url <url>", "Tailscale API base for minting a key")
		.option("--ellaworx", "mint an OAuth client for this org's Ellaworx tailnet with the stored login key (no manual secret)")
		.option("--tailnet <name>", "--ellaworx: which tailnet assignment to mint for (name or id; prompted when there are several)")
		.option("--tag <tag...>", "tag for a minted key (repeatable, default tag:agx-agent)")
		.option("--hostname <name>", "hostname to request from Tailscale")
		.option("--state-dir <path>", "persistent tsnet state dir (default: fresh dir under AGX_HOME per run)")
		.option("--control-url <url>", "control server URL, for a Headscale or other non-Tailscale tailnet (https, or http on loopback; empty clears)")
		.option("--no-up", "store the configuration without starting a proxy")
		.option("-v, --verbose", "log transport activity")
		.action((options) => tailscaleEnableCommand(withGlobals(options)));
	tailscale
		.command("up")
		.description("verify the profile can start its bundled Tailscale proxy")
		.option("--auth-key <key>", "one-off Tailscale auth key (not stored)")
		.option("--auth-key-stdin", "read a one-off Tailscale auth key from stdin")
		.option("--hostname <name>", "hostname to request from Tailscale")
		.option("--state-dir <path>", "persistent tsnet state dir (default: fresh dir under AGX_HOME per run)")
		.option("-v, --verbose", "log transport activity")
		.action((options) => tailscaleUpCommand(withGlobals(options)));
	tailscale
		.command("status")
		.description("show the opt-in, auth readiness and proxy settings (never a key)")
		.action((options) => tailscaleStatusCommand(withGlobals(options)));
	tailscale
		.command("disable")
		.description("stop starting a Tailscale proxy for this profile")
		.option("--forget", "also delete this profile's stored Tailscale secrets")
		.action((options) => tailscaleDisableCommand(withGlobals(options)));

	program
		.command("doctor")
		.description("check everything this workflow depends on")
		.option(
			"--fix-perms",
			"repair file permissions under ~/.agx, and remove an abandoned login lock",
		)
		.option(
			"--local",
			"check only what a local exchange needs (permissions, identity, relays, allowlist); skip the hosted index and login",
		)
		.action((options) => doctorCommand(withGlobals(options)));

	return program;
}

// ------------------------------------------------------------------ main

/**
 * Print an error the way the CLI always has (message and remediation on
 * stderr), except for exit 7: under `--json` the `{"actionRequired":{…}}`
 * object goes to STDOUT, as the one JSON document of the run
 * (LOGIN-CONTRACT.md §1.8).
 */
export function reportCliError(error: unknown): number {
	if (error instanceof HumanActionRequiredError) {
		if (isJsonMode()) {
			emitStdoutJson({ actionRequired: error.actionRequired });
			return error.exitCode;
		}
		const action = error.actionRequired;
		console.error(`\n${kleur.yellow("!")} ${error.message}`);
		console.error(`\n  ${kleur.bold(action.url)}`);
		if (action.userCode) {
			console.error(`  code ${kleur.bold(action.userCode)}`);
		}
		if (error.remediation) {
			console.error(kleur.dim(`\n  ${error.remediation}\n`));
		}
		return error.exitCode;
	}
	// Every error line passes through redactSecrets: no key agx has sent may be
	// printed, whatever wrote the message.
	if (error instanceof AgxCliError) {
		console.error(`\n${kleur.red("✗")} ${redactSecrets(error.message)}`);
		if (error.remediation) {
			console.error(kleur.dim(`\n  ${redactSecrets(error.remediation)}\n`));
		}
		return error.exitCode;
	}
	console.error(
		`\n${kleur.red("✗")} ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
	);
	if (process.env.AGX_DEBUG && error instanceof Error && error.stack) {
		console.error(redactSecrets(error.stack));
	}
	return EXIT.generic;
}

/**
 * Run `agx` with `args` (without the `node agx` prefix) and resolve to the
 * exit code. Never calls `process.exit`; `bin/agx.ts` does that.
 */
export async function runCli(args: readonly string[]): Promise<number> {
	setJsonMode(false);
	const program = buildProgram();
	try {
		await program.parseAsync([...args], { from: "user" });
		// A command that finished but failed softly (`inbox` with no relay
		// answering is exit 5) says so through process.exitCode, not a throw.
		const code = Number(process.exitCode ?? EXIT.ok);
		return Number.isInteger(code) ? code : EXIT.generic;
	} catch (error) {
		if (error instanceof CommanderError) {
			// Commander already printed its own message (or the help/version).
			return error.exitCode;
		}
		return reportCliError(error);
	} finally {
		// The code is returned, not left for the next run in this process.
		process.exitCode = undefined;
	}
}
