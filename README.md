# archipelago-discord-bridge

A Node.js Discord app that bridges Discord roles to
[Archipelago](https://archipelago.gg) multiworld hosting.

It receives slash-command interactions over the **Discord gateway** via
[discord.js](https://discord.js.org) (a `Client` with no intents, so it never
reads message content). Heartbeats, resume, sharding and REST rate limits are
handled by the library; no public URL / HTTPS inbound endpoint is used.

Roles are assigned by Discord ID:

| Role | Who | Can do |
|---|---|---|
| **Owner** | Discord ID in `.env` (`DISCORD_OWNER_ID`) | Everything, plus `/app-admin` (app DM only) to manage command guilds, the log channel and host roles |
| **Host** | Assigned by the owner via `/app-admin` (hosts field) | `/setup-multiworld`, `/upload-apworld`, `/multiworld` (action: start|stop|delete), `/manage`, `/option` |
| **Player** | Anyone who runs `/register` with a yaml per world (joins via `multiworld:`) | `/hints` (if enabled), `/received`, `/stats`, `/unregister`, `/profile` (incl. files: yes to re-send your per-player files), `/block` (item DMs) |
| **Spectator** | Everyone (including players and hosts) | `/status`, `/stats`, `/players` |

## How it works

- The app connects to the Discord **gateway** with the bot token via discord.js and
  handles `INTERACTION_CREATE` events (no intents needed, no public URL).
  Replies use the interaction's built-in `reply`/`deferReply`/`editReply`/`followUp`
  methods; file uploads from modals are downloaded from the attachment URLs Discord
  provides.
- Hosts upload `.apworld` files and players upload player `.yaml` files as Discord
  attachments; they are validated and stored under `DATA_DIR`. `.apworld` files are
  **global** — uploaded once, they are installed at generation/server start into
  `<AP_DIR>/custom_worlds` (where Archipelago looks when its install dir is
  writable, as in this container) and into the per-multiworld XDG `Archipelago/worlds`
  fallback, so every multiworld can use them.
- Stats/hints probing goes through a **persistent per-multiworld probe daemon** (`scripts/ap_probe.py --daemon`, managed in `src/ap/manager.js`): one websocket per player slot, kept open, so the AP server only broadcasts join/leave notices when a daemon starts or a socket drops — not on every poll.
- Standalone monitor tool: `scripts/ap_probe.py --mode overview --port <port> [--password ...] --slots <one-slot-name>` connects **once** and reports room info plus every slot's hints and client status (datastorage reads are global). Per-slot check counts still need per-slot connections (`--mode stats`, via the daemon); unlocks come from the server log.
- Item unlocks need no websocket at all: the watcher (`src/watcher.js`) tails each game's MultiServer log (every send is logged with a timestamp) and DMs blocked players (`/block blocked: yes`) when new items are sent to their blocked slots; `/received` reads the same log. Only games with a blocked player are tailed, and only the recipient's last-seen index advances (keeps `/received scope: new` accurate).
- Optional **running log channel**: with the log channel set via `/app-admin`, the log feed (`src/logfeed.js`) tails each running multiworld's MultiServer log on the same poll interval and posts every new item send ("**sender** sent **item** to **receiver** (location)") to that dedicated channel, batched per poll — a running log of checks the group can scroll back through to see progress since their last session. Only sends are forwarded (no chat/join/leave noise); on a bridge restart the feed resumes at the end of the log (earlier sessions are not replayed). With a log channel set, bot errors (unexpected interaction failures, gateway errors, watcher/log-feed tick failures, boot restart failures, player-file/hint-cost failures) are also posted to that channel in a codeblock (`src/report.js`); error replies to commands are codeblocked too, so multi-line messages stay readable.
- `/multiworld action: start` runs Archipelago's `Generate.py` first if the multiworld hasn't been
  generated yet (seed from the `/setup-multiworld` form, random if empty), producing a
  `.archipelago` multidata archive, then launches `MultiServer.py` for it;
  `/stats` and
  `/hints` query the running server over its websocket protocol as a spectator
  (`scripts/ap_probe.py`) and report checks per player, completion status, hint
  points, gamewide totals and hints. Worlds that ship a per-player file in the
  seed zip (e.g. Minecraft's `.apmc`) get it **posted in the channel the `/multiworld action: start`
  was run in**, with each player mentioned (posted, not DM'd, so it also works
  for users who never opened a DM with the app) — all relevant files are dumped
  at start, since they only exist after generation; `/profile files: yes`
  re-sends yours any time.

## Setup

1. Create an application at <https://discord.com/developers/applications>.
   - Copy the **Application ID** and **Bot token**.
   - On the *Bot* page, click **Add Bot** (required for the gateway connection).
     Copy the token; no privileged intents are required.
   - Under *Installation*, enable **both** *Guild Install* and *User Install*
     (`integration_types: [0, 1]`), so the app can be added to servers **and** to
     individual users. The app also tries to set this itself via
     `PATCH /applications/@me` at boot. With both enabled, users get the "Add App"
     option in their DM list / the app's profile to install it to their account.
   - Commands are registered for both installation types and all interaction
     contexts (guild channels, the app DM, and other DMs/group DMs for user
     installs) — globally, and additionally as guild commands in each guild set
     in `/app-admin`, so changes show up instantly there. Guild registration
     does **not** restrict where the app answers; DMs and other guilds work
     regardless. Registration goes through discord.js's REST layer.
     The hash of the last successfully registered command set is persisted in
     `DATA_DIR/commands-state.json`, so steady-state boots make **no** command
     API calls at all (bulk command PUTs are heavily rate-limited); when the set
     changes, one atomic PUT per scope runs with a log line per step and a 60s
     retry loop. 429s on application routes are logged with route + retry_after, and the scheduler waits out the cooldown before the next attempt.
   - Add the app to your server with the `bot applications.commands` scopes (the bot
     user joins; the app only answers interactions and needs no channel permissions),
     and/or to your user with `applications.commands`.
   - If guild registration in an `/app-admin` guild fails (usually 403
     Missing Access), the boot log says so and tells you to add the app to that
     guild with the bot + `applications.commands` scopes; global commands are
     registered regardless (they propagate to all contexts within ~1h).
2. Copy `.env.example` to `.env` and fill in `DISCORD_TOKEN`, `DISCORD_APPLICATION_ID`,
   `DISCORD_OWNER_ID` (your Discord user ID) and
   `AP_SERVER_HOST` (the public hostname players use to reach Archipelago servers).
3. Run with Docker:

   ```sh
   docker compose up -d --build
   ```

   The compose service sets `container_name: ap-manager`, so refer to the
   container by that name: `docker logs ap-manager`, `docker restart ap-manager`,
   etc. If you build/run without compose instead: `docker build -t ap-manager .`
   and `docker run --name ap-manager ...`.

   Ports: the compose file publishes `PORT` (3000, bridge `/health` only —
   interactions from Discord arrive over the gateway websocket, so this port does
   not need to be public) **and the Archipelago game port range**
   `BASE_PORT`..`AP_PORT_RANGE_END` (default 38281–38290), because each running
   game's Archipelago server listens on the next free port from `BASE_PORT` and
   players must reach it. Adjust the range in `docker-compose.yml` if you change
   `BASE_PORT`. The game servers bind `0.0.0.0` inside the container (docker-proxy
   forwards published ports to the container over IPv4, so an IPv6-only `::` bind
   is unreachable from outside), and the compose file publishes the range on both
   IPv4 and IPv6, so players can connect via either address family of the hostname;
   the host firewall must allow the range on both stacks. On a host without IPv6,
   remove the `[::]` ports line from `docker-compose.yml`.

   The container **updates itself to the newest version on boot**: the entrypoint
   pulls the latest `main` of this repository before starting. Set `SELF_UPDATE=false`
   to disable, or override `REPO_URL`/`REPO_BRANCH` for a fork. Runtime data lives in
   `./data` (a volume), so updates never wipe multiworlds, uploads or role assignments.
   Multiworlds that are **running are restarted automatically on boot** (server
   respawned with the existing multiworld, on its assigned port or the next free one);
   multiworlds interrupted mid-generation are marked stopped.

   **Archipelago itself is not in this repo.** On boot the entrypoint clones
   [Archipelago](https://github.com/ArchipelagoMW/Archipelago) into
   `/opt/Archipelago` on first run and updates it on every boot to the newest
   *stable release tag* by default — generated seeds embed the generator's
   version and data-file format, and players run released clients/mods, so a
   seed rolled from `main` can be rejected by every released mod (e.g. the
   Minecraft mod then reports "APMC data file wrong version" /
   "incompatible randomizer version"). Set `AP_BRANCH=main` for bleeding edge,
   `AP_UPDATE=false` to keep the existing copy, `AP_REPO_URL`/`AP_BRANCH` to
   override the source. The synced AP version is auto-detected from the
   checkout (`AP_VERSION` overrides) and shown by `/status`. The image bakes in only Archipelago's *Python
   dependencies* (`docker/requirements-ap.txt`) in a venv at `/opt/ap-venv`.
   The base image is `node:22-trixie-slim` (Debian 13, Python 3.13); Archipelago
   requires Python 3.12–3.13. On every boot the app re-syncs the venv against the
   (possibly self-updated) `docker/requirements-ap.txt`, so Python-dependency
   changes apply on a plain container restart; only base-image changes
   (Dockerfile, apt packages, Python version) still need
   `docker compose up -d --build`. The Dockerfile fails the build if the venv
   Python is outside 3.12–3.13, and the entrypoint logs a warning on boot if AP
   can't be imported.

## Commands

`multiworld:` options are dropdowns of the currently existing multiworlds, and `slot:`/`world:` options are dropdowns of your registered slots (autocomplete, filtered as you type). The `/manage` form uses dropdowns for player, action and multiworld where choices exist.

- `/commands` — every command on its own line with a one-line summary
- `/glossary` — Archipelago terms used in this app (multiworld, world, slot, seed, room/server, yaml, apworld, check, hint, release, blocked)
- `/help` — short step-by-step intro for your role: hosts get create/host a multiworld (incl. `/upload-apworld`), players get register (upload a yaml per world, joins via multiworld:), spectators get what they can view
- `/register [multiworld:]` — register a world/slot (always opens a modal with a file-upload field for your `.yaml` + optional slot-name field). Repeat to register more worlds (one yaml each); with `multiworld:` you join that multiworld in the same step — joining is only possible while the multiworld is still in setup; once the host starts it, registration is closed (slots are fixed at generation). Per-player seed files like `.apmc` are posted in the channel when the multiworld is started; `/profile files: yes` re-sends yours
- `/unregister [world:]` — removes one world/yaml (`world:` required if you have several); releases the removed slot(s) in running multiworlds you're in (`!release`), and when no worlds remain, leaves all multiworlds. `/profile [responses:]`, `/players [multiworld:]` (for a running multiworld, also shows each slot's live status: offline, or ready/playing/goal reached for slots whose game client is currently connected — read from the join/leave notices in the server log, since the probe daemon's held-open TextOnly sockets would otherwise make every slot look connected)
- `/manage` — [host] manage a player on the running server; always opens a form: `player` (slot name or @user), `action` (`release`, `collect`, `alias`, `hint`, `send`, `send-location`), optional `argument` (alias/item/location/hint target — required for alias/hint/send/send-location), optional `amount` (send only, 1–100 → AP `/send_multiple`), optional `multiworld`. Maps to the AP console verbs `/release`, `/collect`, `/alias`, `/hint`, `/send`, `/send_multiple`, `/send_location`. `hint` is disabled with `HINTS_ENABLED=false`
- `/option option: value: [multiworld:]` — [host] set a server option (AP console `/option`, e.g. `hint_cost`, `release_mode`)

  `/player` and `/option` are written to the running server's **stdin console** (the bridge spawns MultiServer with a stdin pipe; replies are printed to stdout, which lands in `server.log`, and the bridge reads the new tail lines back as the command result). Running them on the console — rather than via `!admin` over a slot's websocket — means they are not broadcast to players as "<slot>: !admin …" chat and no player slot ever gets admin. (`!admin` exists only if an admin password was set in `/setup-multiworld`.) Servers are spawned with `--release_mode enabled` so players can also `!release` their own removed slots on `/unregister`.
  - `/profile` shows your role and registration; `/profile responses: private` makes **all** replies to your commands private (only you see them) — choice labels say "private — only I see the replies" / "public — everyone sees the replies (default)"
  - `/profile files: yes [multiworld: <name>]` re-posts your per-player files (e.g. Minecraft's `.apmc`) in the channel you ran it in, for every active multiworld you're in (or just the one named via `multiworld:`) — handy if you lost the original post
- `/setup-multiworld` — host: create a multiworld (always opens a modal: name + optional join password + optional admin password + optional seed + optional hint cost (% of a check per hint, 0–100, applied when the server starts), random seed if empty; optional `spoilers:` command-line option sets spoiler access, `host` (default) or `public`) and reset player registrations — everyone must `/register` again. The join password is what players use to connect (`--password`); the admin password (`--server_password`) enables `!admin` remote admin for humans — the bridge itself always uses the server console, and neither password is ever echoed back
- `/upload-apworld` — host: always opens a modal (`.apworld` file-upload field only; apworlds are global and usable in any multiworld)
- `/multiworld multiworld: action: [port:]` — host: `action: start` generates the multiworld if needed, then starts the Archipelago server (`port:` optional); `action: stop` stops the server; `action: delete` stops it if running, then deletes the multiworld and its files
- `/status [multiworld:] [scope:]` — everyone: multiworld/server status. Without `multiworld:`, lists multiworlds — **active ones by default** (started or waiting to be started); `scope: finished` shows stopped ones, `scope: all` shows everything. With `multiworld:`, shows that one regardless of scope
- `/stats [multiworld:] [view:]` — everyone: checks per slot (`found/total`, %, status, hint points) by default; `view: multiworld` shows gamewide totals, hints, seed. A slot's status shows **offline** unless a real game client is connected — text-only clients (and the bridge's own probe sockets) don't count, per the join/leave notices in the server log
- `/hints [slot:] [multiworld:]` — players: your own hints for one slot (`slot:` picks which of your registered worlds; default your first), disable with `HINTS_ENABLED=false`
- `/spoiler search text: [multiworld:]` — plain token search over the generated spoiler's Locations section: every query token must match (equal / common prefix ≥3 / substring ≥3), results ranked by similarity and limited to **unfound** matches (locations not yet sent, per the server log), 10 per reply with a "+N more" line. Host/owner always; everyone else only when the multiworld was created with `spoilers: public` in `/setup-multiworld` (default `host`)
- `/received [slot:] [multiworld:] [scope:]` — players: items sent to your slots (`slot:` to pick one) (what was unlocked for you, by whom, when). Default `scope: new` shows only items since you last ran it; `scope: all` shows the full list. "When" is read from the server log
- `/block blocked: yes|no [multiworld:] [slot:]` — while blocked, a background watcher DMs you whenever someone sends you an item to a blocked slot in a running multiworld (tails the server log every `WATCH_INTERVAL_MS`, default 30s). Without `multiworld:` it applies to all your slots in every multiworld; with `multiworld:` (and optional `slot:`) only to that multiworld/slot
- `/app-admin` — owner only, and registered for **user installs in DMs only** (never in guild command sets; Discord has no per-user registration, so owner-only is also enforced in code): opens a form to set the guild IDs commands are instantly registered in (pushes them there immediately), the running-log channel ID, and the host list (replaces it). Empty fields leave values unchanged; set values persist in `DATA_DIR` (db `settings`) — guild IDs and the log channel are configured here, never via env

Typical flow: owner runs `/app-admin` in the app's DM to set hosts/guilds/log channel → host runs `/setup-multiworld`
(resets player registrations) → players `/register multiworld: <name>` (registers + joins) → host
`/upload-apworld` (optional) → host `/multiworld action: start` (generates the multiworld if needed,
then runs the server) → everyone watches `/stats`, players check `/hints`.

## Configuration (`.env`)

See [.env.example](.env.example) for all variables: Discord credentials, owner ID,
ports, `HINTS_ENABLED`, self-update settings, and Archipelago source settings.
Command guilds and the running-log channel are configured via `/app-admin` (persisted
in `DATA_DIR`), not via env.

## Development / branch workflow

- `main` is the stable, released state. All work-in-progress lands on the **`dev`
  branch**.
- To test a WIP build with the self-updating container, point it at `dev` in
  `.env`: `REPO_BRANCH=dev` (the entrypoint pulls that branch on boot). Once
  `dev` is verified, merge it to `main` and set `REPO_BRANCH=main` (default).

## Development (local)

```sh
npm install
npm test          # unit + interaction dispatch tests (no Discord/AP needed)
npm start         # requires the env vars; AP_DIR/AP_PYTHON point at an
                  # Archipelago checkout + venv for /multiworld action: start, /stats
```

Layout: `src/index.js` (entrypoint: health server + discord.js client login and
command registration), `src/discord/` (discord.js client + interaction dispatch,
permissions, command handlers), `src/ap/manager.js`
(Archipelago process management), `src/watcher.js` (blocked-player DMs),
`src/logfeed.js` (running log channel feed), `scripts/ap_probe.py` (spectator probe),
`scripts/entrypoint.sh` + `Dockerfile` (self-updating container that also
clones/updates Archipelago at boot), `docker/requirements-ap.txt` (Archipelago's
Python dependencies).

Only two npm dependencies: `discord.js` (gateway connection, REST, interaction
handling — heartbeats, resume and reconnects included) and `yaml` (player yaml
parsing).
