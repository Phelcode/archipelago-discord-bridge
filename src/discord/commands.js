import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { ModalBuilder, LabelBuilder, FileUploadBuilder, TextInputBuilder, TextInputStyle, StringSelectMenuBuilder } from 'discord.js';
import { roleOf, canHost, isOwner } from './permissions.js';
import { userIdsOf } from '../store.js';
import * as ap from '../ap/manager.js';
import { searchEntries } from '../search.js';
import { chainKey, chainSize, pickFewestChecks, expandChain, renderChainLines, fenceChainBlocks } from '../chains.js';

export class UserError extends Error {}

const STRING = 3;
const INTEGER = 4;
const BOOLEAN = 5;
const USER = 6;

const multiworldOption = (required) => ({
  name: 'multiworld', description: 'Multiworld (pick from the dropdown)', type: STRING, required, autocomplete: true,
});
const slotOption = {
  name: 'slot', description: 'Which of your registered slots/worlds (dropdown; default: your first)', type: STRING, required: false, autocomplete: true,
};

export const COMMAND_DEFINITIONS = [
  { name: 'commands', description: 'List all commands with a one-line summary' },
  { name: 'help', description: 'Step-by-step intro for your role (owner/host/player/spectator)' },
  { name: 'glossary', description: 'Archipelago terms used in this app (multiworld, world, slot, seed, …)' },
  { name: 'register', description: 'Register a world/slot (modal form for your .yaml); repeat for more worlds; multiworld: also joins it', options: [multiworldOption(false)] },
    {
    name: 'unregister',
    description: 'Remove a registered world and its yaml; with several worlds, world: is required',
    options: [{ name: 'world', description: 'Slot name of the world to remove (dropdown of your worlds; required if you have several)', type: STRING, required: false, autocomplete: true }],
  },
  {
    name: 'profile',
    description: 'Show your role/registration; set reply visibility, re-send your files',
    options: [
      {
        name: 'responses',
        description: 'Who can see replies to your commands',
        type: STRING,
        required: false,
        choices: [
          { name: 'private — only I see the replies', value: 'private' },
          { name: 'public — everyone sees the replies (default)', value: 'public' },
        ],
      },
      {
        name: 'files',
        description: 'Re-post your per-player files (e.g. Minecraft .apmc) in this channel for an active multiworld',
        type: BOOLEAN,
        required: false,
      },
      multiworldOption(false),
    ],
  },
  {
    name: 'block',
    description: 'Get a DM when someone sends an item to one of your slots — optionally one multiworld/slot only',
    options: [
      {
        name: 'blocked',
        description: 'DM me on incoming items?',
        type: STRING,
        required: true,
        choices: [
          { name: 'yes — DM me on incoming items', value: 'yes' },
          { name: 'no — stop the DMs', value: 'no' },
        ],
      },
      multiworldOption(false),
      slotOption,
    ],
  },
  {
    name: 'manage',
    description: '[host] Manage a player on the server (opens a form)',
    options: [],
  },
  {
    name: 'option',
    description: '[host] Set a server option (AP console /option, e.g. hint_cost, release_mode)',
    options: [
      { name: 'option', description: 'Option name', type: STRING, required: true },
      { name: 'value', description: 'Option value', type: STRING, required: true },
      multiworldOption(false),
    ],
  },
  { name: 'players', description: 'List registered players and their worlds; with multiworld: the slots in it (incl. live status)', options: [multiworldOption(false)] },
  {
    name: 'setup-multiworld',
    description: '[host] Create a new multiworld (opens a form)',
    options: [
      {
        name: 'spoilers',
        description: 'Spoiler access for this multiworld (default: host)',
        type: STRING,
        required: false,
        choices: [
          { name: 'host — only hosts/owner can /spoiler', value: 'host' },
          { name: 'public — everyone can /spoiler', value: 'public' },
        ],
      },
    ],
  },
  { name: 'upload-apworld', description: '[host] Upload a custom .apworld file (usable in every multiworld; opens an upload form)', options: [] },
  {
    name: 'multiworld',
    description: '[host] Start, stop or delete a multiworld',
    options: [
      multiworldOption(true),
      {
        name: 'action', description: 'What to do with it', type: STRING, required: true,
        choices: [
          { name: 'start — generate if needed, then run the server', value: 'start' },
          { name: 'stop — stop the server', value: 'stop' },
          { name: 'delete — stop if running, then delete the multiworld and its files', value: 'delete' },
        ],
      },
      { name: 'port', description: 'Port to listen on (start only, optional)', type: INTEGER, required: false },
    ],
  },
  {
    name: 'status',
    description: 'Show multiworlds and server status (active multiworlds by default)',
    options: [
      multiworldOption(false),
      {
        name: 'scope', description: 'Which multiworlds to list', type: STRING, required: false,
        choices: [
          { name: 'active — started or waiting to be started (default)', value: 'active' },
          { name: 'finished — stopped multiworlds', value: 'finished' },
          { name: 'all — every multiworld', value: 'all' },
        ],
      },
    ],
  },
  {
    name: 'stats',
    description: 'Checks found/total per slot, or multiworld-wide totals with view: multiworld',
    options: [
      multiworldOption(false),
      {
        name: 'view', description: 'What to show', type: STRING, required: false,
        choices: [
          { name: 'slots — per-slot checks and status (default)', value: 'slots' },
          { name: 'multiworld — gamewide totals, hints, seed', value: 'multiworld' },
        ],
      },
    ],
  },
  { name: 'hints', description: 'Show your hints (if hints are enabled)', options: [slotOption, multiworldOption(false)] },
  {
    name: 'spoiler',
    description: 'Search the multiworld spoiler (unfound matches, ranked by similarity)',
    options: [
      {
        name: 'search', description: 'Search the spoiler', type: 1,
        options: [
          { name: 'text', description: 'Item or location name to search for', type: STRING, required: true },
          { name: 'map', description: 'Also show the full requirement chain for the match that needs the fewest checks', type: BOOLEAN, required: false },
          { name: 'depth', description: 'With map:true, limit the chain to this many requirement hops (default: full chain)', type: INTEGER, required: false },
          multiworldOption(false),
        ],
      },
    ],
  },
  {
    name: 'received',
    description: 'Items sent to you in a multiworld (what was unlocked for you, by whom, when)',
    options: [
      slotOption,
      multiworldOption(false),
      {
        name: 'scope', description: 'Which items to show', type: STRING, required: false,
        choices: [
          { name: 'new — since you last ran /received (default)', value: 'new' },
          { name: 'all — everything received so far', value: 'all' },
        ],
      },
    ],
  },
  {
    name: 'app-admin',
    description: '[owner, app DM only] App settings form: command guilds, log channel, host roles',
    options: [],
  },
];

// Installation contexts (where the app can be installed) and interaction
// contexts (surfaces where commands can be used). GUILD_INSTALL=0,
// USER_INSTALL=1; GUILD=0, BOT_DM=1, PRIVATE_CHANNEL=2.
export const INTEGRATION_TYPES_BOTH = [0, 1];
export const CONTEXTS_ALL = [0, 1, 2];
// Owner-only app administration: registered for user installs only and DM
// contexts only, so it never shows up in guilds. Discord has no per-user
// command registration, so "only the owner" is additionally enforced in code
// (PERMISSIONS). GUILD_INSTALL=0, USER_INSTALL=1; BOT_DM=1, PRIVATE_CHANNEL=2.
const USER_INSTALL_ONLY = { integration_types: [1], contexts: [1, 2] };
export const USER_ONLY_COMMANDS = new Set(['app-admin']);

export function globalCommandPayload(definitions) {
  return definitions.map((def) => ({
    ...def,
    ...(USER_ONLY_COMMANDS.has(def.name) ? USER_INSTALL_ONLY : { integration_types: INTEGRATION_TYPES_BOTH, contexts: CONTEXTS_ALL }),
  }));
}

// Guild command sets never contain the user-only app-admin command.
export function guildCommandPayload(definitions) {
  return definitions.filter((def) => !USER_ONLY_COMMANDS.has(def.name))
    .map((def) => ({ ...def, integration_types: [0], contexts: [0] }));
}

// Registration goes through discord.js's REST layer, which handles 429
// cooldowns and retries itself. PUT commands is a full server-side replace
// (clears stale + registers current, atomically) — and the command routes are
// heavily rate-limited, so the scheduler only calls this when the persisted
// hash shows the command set changed. Every step is logged.
function fmtErr(err) {
  const base = err?.message || err?.name || String(err);
  return typeof err?.retryAfter === 'number' ? `${base}, retry_after ${err.retryAfter}s` : base;
}

export async function registerAllCommands(client, { guildIds = [], definitions, includeGlobal = true }) {
  if (includeGlobal) {
    try {
      await client.application.edit({ integration_types: INTEGRATION_TYPES_BOTH });
      console.log('[commands] integration types set to guild + user install');
    } catch (err) {
      console.warn(`[commands] could not set integration_types (${fmtErr(err)}); enable Guild + User install in the dev portal if needed.`);
    }
  }
  // A global PUT failure must not block guild registration: guild command
  // routes have their own, generous rate-limit buckets and are the instant
  // path. The global error is rethrown after the guild loop so the scheduler
  // keeps retrying it.
  let globalError = null;
  if (includeGlobal) {
    // The global set only depends on the definitions, not the guild list —
    // guild changes (via /app-admin) must not re-PUT it.
    console.log(`[commands] registering ${definitions.length} global commands...`);
    try {
      await client.application.commands.set(globalCommandPayload(definitions));
      console.log(`[commands] registered ${definitions.length} global commands (guild + user install, all contexts incl. DMs).`);
    } catch (err) {
      globalError = err;
      console.error(`[commands] global PUT failed: ${fmtErr(err)}`);
    }
  }
  for (const guildId of guildIds) {
    try {
      const guild = await client.guilds.fetch(guildId);
      await guild.commands.set(guildCommandPayload(definitions));
      console.log(`[commands] registered ${definitions.length} commands in guild ${guildId} (instant there).`);
    } catch (err) {
      console.warn(`[commands] guild registration in ${guildId} failed (${fmtErr(err)}); add the app to that guild with the bot + applications.commands scopes for instant guild commands. Global commands still apply.`);
    }
  }
  if (globalError) throw globalError;
}

export function payloadHash(definitions, guildIds) {
  return crypto.createHash('sha256')
    .update(JSON.stringify({ global: globalCommandPayload(definitions), guild: guildCommandPayload(definitions), guildIds }))
    .digest('hex');
}

// One-shot command registration used when /app-admin changes the guild list:
// registers now (global + the given guilds) and persists the new state hash so
// the boot scheduler doesn't re-PUT the same set.
export async function registerCommandsNow(client, config, opts) {
  await registerAllCommands(client, opts);
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.writeFileSync(registrationStateFile(config), JSON.stringify({
      hash: payloadHash(opts.definitions, opts.guildIds || []),
      lastSuccessAt: Date.now(),
      notBefore: 0,
    }));
  } catch { /* best effort */ }
}

function registrationStateFile(config) {
  return path.join(config.dataDir, 'commands-state.json');
}

// Retries on its own unref'd timer until registration succeeds, so a failed
// attempt never leaves the app commandless and never delays other timers.
// The hash of the last successfully registered command set is persisted in
// DATA_DIR, so steady-state boots make zero calls to the rate-limited
// command routes (every call there can extend Discord's cooldown window).
export function scheduleCommandRegistration(client, config, opts, { intervalMs = 60000 } = {}) {
  const hash = payloadHash(opts.definitions, opts.guildIds || []);
  let state = {};
  try {
    state = JSON.parse(fs.readFileSync(registrationStateFile(config), 'utf8'));
  } catch { /* no state yet */ }
  if (state.hash === hash && state.lastSuccessAt) {
    console.log('[commands] command set unchanged since last successful registration; no API calls made');
    return () => {};
  }
  let stopped = false;
  let timer = null;
  // notBefore: persisted across restarts. Hitting a rate-limited route during
  // its cooldown extends the window, so after a 429 we make ZERO calls until
  // the cooldown has fully elapsed (plus one interval tick of slack, since
  // network timing is never exact) — even across container restarts.
  let notBefore = state.notBefore || 0;
  const saveState = (extra) => {
    try {
      fs.mkdirSync(config.dataDir, { recursive: true });
      fs.writeFileSync(registrationStateFile(config), JSON.stringify({ ...state, ...extra }));
    } catch { /* best effort */ }
  };
  // Returns 0 on success, else the ms to wait before the next attempt.
  const attempt = async () => {
    try {
      await registerAllCommands(client, opts);
      saveState({ hash, lastSuccessAt: Date.now(), notBefore: 0 });
      return 0;
    } catch (err) {
      const retryAfterMs = typeof err?.retryAfter === 'number' ? err.retryAfter * 1000 : 0;
      if (retryAfterMs > 0) {
        notBefore = Date.now() + retryAfterMs + intervalMs;
        saveState({ notBefore });
      }
      const remaining = notBefore - Date.now();
      const wait = remaining > 0 ? Math.ceil(remaining / intervalMs) * intervalMs : intervalMs;
      console.error(`[commands] registration failed: ${fmtErr(err)}; next attempt at ${new Date(Date.now() + wait).toISOString()}`);
      return wait;
    }
  };
  const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); });
  const loop = async () => {
    if (stopped) return;
    const pending = notBefore - Date.now();
    if (pending > 0) {
      console.log(`[commands] a persisted rate-limit cooldown is still active; waiting ${Math.round(pending / 1000)}s before the next attempt`);
      await sleep(Math.ceil(pending / intervalMs) * intervalMs);
      if (stopped) return;
    }
    const wait = await attempt();
    if (!wait || stopped) return;
    timer = setTimeout(loop, wait);
    if (timer.unref) timer.unref();
  };
  console.log('[commands] registering slash commands...');
  loop();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}


export const PERMISSIONS = {
  commands: 'all',
  help: 'all',
  glossary: 'all',
  register: 'all',
  unregister: 'all',
  profile: 'all',
  block: 'all',
  manage: 'host',
  option: 'host',
  players: 'all',
  'setup-multiworld': 'host',
  'upload-apworld': 'host',
  multiworld: 'host',
  'app-admin': 'owner',
  status: 'all',
  stats: 'all',
  hints: 'all',
  spoiler: 'all',
  received: 'all',
};

export const EPHEMERAL_COMMANDS = new Set(['register', 'unregister', 'profile', 'block', 'hints', 'app-admin', 'received']);

// Modals (components v2: File Upload type 19 / Text Input type 4 inside a Label).
export const MODAL_REGISTER = 'bridge_register';
export const MODAL_UPLOAD_APWORLD = 'bridge_upload_apworld';
export const MODAL_SETUP_MULTIWORLD = 'bridge_setup_multiworld';
export const MODAL_APP_ADMIN = 'bridge_app_admin';
export const MODAL_MANAGE = 'bridge_manage';
export const MODAL_PERMISSIONS = {
  [MODAL_REGISTER]: 'all',
  [MODAL_UPLOAD_APWORLD]: 'host',
  [MODAL_SETUP_MULTIWORLD]: 'host',
  [MODAL_APP_ADMIN]: 'owner',
  [MODAL_MANAGE]: 'host',
};

const fileUploadField = (customId, labelText) =>
  new LabelBuilder()
    .setLabel(labelText)
    .setDescription('Upload the file here')
    .setFileUploadComponent(new FileUploadBuilder().setCustomId(customId).setMinValues(1).setMaxValues(1).setRequired(true));
const textField = (customId, labelText, { required = true, maxLength = 100, description, value } = {}) => {
  const label = new LabelBuilder().setLabel(labelText);
  if (description) label.setDescription(description);
  const input = new TextInputBuilder().setCustomId(customId).setStyle(TextInputStyle.Short).setRequired(required).setMaxLength(maxLength);
  if (value) input.setValue(value); // pre-fill with the current value
  return label.setTextInputComponent(input);
};

// Dropdown field for modals (select menus are allowed in modals); Discord
// caps select options at 25.
const selectField = (customId, labelText, options, { required = true, description, placeholder } = {}) => {
  const label = new LabelBuilder().setLabel(labelText);
  if (description) label.setDescription(description);
  const menu = new StringSelectMenuBuilder()
    .setCustomId(customId)
    .setRequired(required)
    .addOptions(options.slice(0, 25).map((v) => ({ label: v, value: v })));
  if (placeholder) menu.setPlaceholder(placeholder);
  return label.setStringSelectMenuComponent(menu);
};

export function registerModal() {
  return new ModalBuilder()
    .setCustomId(MODAL_REGISTER)
    .setTitle('Register a world')
    .addLabelComponents(
      fileUploadField('yaml', 'World yaml file (.yaml) — one per world/slot'),
      textField('name', 'Slot name override (optional)', { required: false }),
    );
}

export function uploadApworldModal() {
  return new ModalBuilder()
    .setCustomId(MODAL_UPLOAD_APWORLD)
    .setTitle('Upload .apworld')
    .addLabelComponents(
      fileUploadField('file', '.apworld file (usable in every multiworld)'),
    );
}

export function setupGameModal() {
  return new ModalBuilder()
    .setCustomId(MODAL_SETUP_MULTIWORLD)
    .setTitle('Create multiworld')
    .addLabelComponents(
      textField('name', 'Multiworld name'),
      textField('password', 'Join password (optional)', { required: false }),
      textField('admin_password', 'Admin password (optional)', { required: false }),
      textField('seed', 'Seed (optional, random if empty)', { required: false, maxLength: 20 }),
      textField('hint_cost', 'Hint cost (optional)', { required: false, description: 'percent of a check each hint costs, 0-100 (empty = the games\' default)' }),
    );
}

// Pre-filled with current values so editing one field keeps the others.
// Empty field = leave unchanged; "none" (or "-") = clear the list/value.
export function appAdminModal(current = {}) {
  const { config, db } = current;
  const guilds = config?.discordGuildIds?.length ? config.discordGuildIds.join(', ') : '';
  const logChannel = config?.logChannelId || '';
  const hosts = db ? db.getHosts().map((id) => `<@${id}>`).join(', ') : '';
  return new ModalBuilder()
    .setCustomId(MODAL_APP_ADMIN)
    .setTitle('App admin settings')
    .addLabelComponents(
      textField('guilds', 'Guild IDs (empty=clear)', { required: false, maxLength: 1000, value: guilds, description: 'Comma-separated guild IDs for instant command registration' }),
      textField('log_channel', 'Log channel ID', { required: false, maxLength: 100, value: logChannel, description: 'Running-log channel; empty = clear' }),
      textField('hosts', 'Hosts (empty=clear)', { required: false, maxLength: 1000, value: hosts, description: 'Comma-separated user mentions or IDs' }),
    );
}

export function manageModal({ db } = {}) {
  // Dropdowns where a fixed/known set of choices exists; a select needs at
  // least one option, so we fall back to free text when there is nothing to
  // pick from.
  const names = (db?.listMultiworlds?.() || []).map((m) => m.name);
  const multiworldField = names.length
    ? selectField('multiworld', 'Multiworld (optional)', names, { required: false, placeholder: 'Pick a multiworld' })
    : textField('multiworld', 'Multiworld (optional)', { required: false });
  const actions = ['release', 'collect', 'alias', 'hint', 'send', 'send-location'];
  const actionField = selectField('action', 'Action', actions, { placeholder: 'Pick an action', description: 'release/collect/alias/hint/send/send-location' });
  const slots = [...new Set(Object.values(db?.data?.worlds || {}).map((w) => w.slot))];
  const playerField = slots.length
    ? selectField('player', 'Player (slot)', slots, { placeholder: 'Pick a player', description: 'Slot name (was also: @user mention)' })
    : textField('player', 'Player (slot name or @user)');
  return new ModalBuilder()
    .setCustomId(MODAL_MANAGE)
    .setTitle('Manage player')
    .addLabelComponents(
      playerField,
      actionField,
      textField('argument', 'Argument (optional)', { required: false, description: 'Alias / item / location / hint target, per action' }),
      textField('amount', 'Amount (optional; send only, 1-100)', { required: false }),
      multiworldField,
    );
}

// Commands that always answer with a modal (forms support file uploads).
export const ALWAYS_MODAL = {
  register: registerModal,
  'upload-apworld': uploadApworldModal,
  'setup-multiworld': setupGameModal,
  'app-admin': appAdminModal,
  manage: manageModal,
};

const STATUS_NAMES = { 0: 'offline', 5: 'connected', 10: 'ready', 20: 'playing', 30: 'goal reached' };

export const COMMAND_SUMMARIES = {
  commands: 'List all commands with a one-line summary',
  help: 'Step-by-step intro for your role',
  glossary: 'Archipelago terms used here (multiworld, world, slot, seed, room, yaml, apworld, check, hint, release)',
  register: 'Register a world/slot (upload your .yaml in the form); repeat for more; multiworld: auto-joins it',
  unregister: 'Remove one registered world (world: required if you have several); with a single world, removes it',
  profile: 'Your role/registration; set private/public replies, re-send your per-player files (files: yes)',
  block: 'DM you when someone sends an item to your slot — /block blocked: yes [multiworld:] [slot:]',
  manage: '[host] Manage a player on the server (form: action release/collect/alias/hint/send/send-location)',
  option: '[host] Set a server option (AP console /option, e.g. hint_cost)',
  players: 'List registered players (🔒 = blocked), ; multiworld: lists its slots with live status',
  'setup-multiworld': '[host] Create a multiworld (opens a form)',
  'upload-apworld': '[host] Upload a .apworld (usable in every multiworld; opens a form)',
  multiworld: '[host] Start/stop/delete a multiworld (action: start|stop|delete, start takes port:)',
  status: 'Multiworlds and server status (active by default; scope: finished|all)',
  stats: 'Checks found/total per slot, or multiworld-wide totals with view: multiworld',
  hints: 'Your hints for one slot (slot: option, default your first world; if hints are enabled)',
  spoiler: 'Search the spoiler for unfound matches, ranked; map:true adds the full requirement chain (fewest-checks match), depth:N limits hops (host-only unless public spoilers)',
  received: 'Items sent to your slot(s) (slot: option to pick one) — new since last check by default, scope: all for the full list',
  'app-admin': '[owner, app DM only] App settings form: command guilds, log channel, host roles',
};

// "Active" games are started (running) or waiting to be started (set up /
// generating / generated). "Finished" games are stopped.
const ACTIVE_STATUSES = new Set(['setup', 'generating', 'generated', 'running']);

function formatMultiworldLine(ctx, g) {
  const alive = g.status === 'running' && ctx.ap.isServerProcessAlive(g);
  const players = userIdsOf(g).flatMap((id) => ctx.db.getWorlds(id).map((w) => w.slot)).join(', ') || 'none';
  return [
    `**${g.name}** — status: ${alive ? 'running' : g.status}${alive && g.port ? ` on ${ctx.config.publicHost}:${g.port}` : ''}`,
    `  players: ${players} | seed: ${g.seed ?? 'not generated'}`,
  ].join('\n');
}

export function statusName(status) {
  return STATUS_NAMES[status] ?? `status ${status}`;
}

function joinMultiworld(ctx, mw) {
  if (mw.status !== 'setup') {
    throw new UserError(`Multiworld **${mw.name}** is already in play (status: ${mw.status}) — its slots are fixed at generation, so you can't join it.`);
  }
  mw.userIds = mw.userIds || [];
  if (!mw.userIds.includes(ctx.userId)) mw.userIds.push(ctx.userId);
  ctx.db.setMultiworld(mw.name, mw);
}

function resolveMultiworld(ctx, name) {
  const db = ctx.db;
  const mws = db.listMultiworlds();
  if (name) {
    const mw = db.getMultiworld(ctx.ap.slugify(name));
    if (!mw) {
      throw new UserError(`Unknown multiworld "${name}".${mws.length ? ` Known multiworlds: ${mws.map((g) => g.name).join(', ')}` : ''}`);
    }
    return mw;
  }
  const running = mws.filter((g) => g.status === 'running');
  if (running.length === 1) return running[0];
  if (running.length > 1) throw new UserError(`Multiple multiworlds are running; specify one: ${running.map((g) => g.name).join(', ')}`);
  if (mws.length === 1) return mws[0];
  if (mws.length === 0) throw new UserError('No multiworlds have been set up yet. A host can create one with /setup-multiworld.');
  return mws[mws.length - 1];
}

// Generates the multiworld if it doesn't have one yet (called by
// /start). Returns the generation result when a generation ran, null when an
// existing multiworld was reused (kept across restarts, so the seed is stable).
async function ensureGenerated(ctx, mw) {
  if (mw.multidata && fs.existsSync(mw.multidata)) return null;
  let seed = mw.requestedSeed;
  if (seed !== undefined && seed !== null && String(seed).trim() !== '') {
    seed = Number(seed);
    if (!Number.isInteger(seed)) throw new UserError('Seed must be an integer.');
  }
  const prevStatus = mw.status === 'generating' ? 'setup' : mw.status;
  mw.status = 'generating';
  ctx.db.setMultiworld(mw.name, mw);
  let result;
  try {
    result = await ctx.ap.generateMultiworld(ctx.config, ctx.db, mw, seed);
  } catch (err) {
    mw.status = prevStatus;
    ctx.db.setMultiworld(mw.name, mw);
    throw err;
  }
  mw.status = 'generated';
  mw.multidata = result.multidata;
  mw.spoiler = result.spoiler;
  mw.seed = result.seed;
  mw.seedNumber = result.seedNumber;
  mw.generatedAt = new Date().toISOString();
  ctx.db.setMultiworld(mw.name, mw);
  return result;
}

export function multiworldSlots(db, mw) {
  const slots = [];
  for (const userId of userIdsOf(mw)) {
    for (const world of db.getWorlds(userId)) slots.push(world.slot);
  }
  return [...new Set(slots)];
}

// Slots used to bootstrap the probe daemon, which needs at least one known
// slot name to open its first websocket: joined members first, then any
// registered player, then the slots staged at generation time — so /stats,
// /hints and /players keep working for a running multiworld even when nobody
// is (or no longer is) joined.
function probeSlots(ctx, mw) {
  const joined = multiworldSlots(ctx.db, mw);
  if (joined.length) return joined;
  const registered = [...new Set(ctx.db.listWorlds().map((w) => w.slot))];
  if (registered.length) return registered;
  return ctx.ap.stagedSlotNames(ctx.config, mw);
}

// The caller's own slot: the slot: option if given (must be one of their
// registered worlds), else their first registered world.
function mySlot(ctx) {
  const player = ctx.db.getPlayer(ctx.userId);
  if (!player) throw new UserError('You must /register first.');
  const opt = ctx.options.slot;
  if (!opt) return { player, slot: player.slot };
  if (!player.slots.includes(opt)) {
    throw new UserError(`You have no world/slot named "${opt}". Your slots: ${player.slots.join(', ')}.`);
  }
  return { player, slot: opt };
}

// Resolves a player: option (slot name or @user mention) to that player's slot names.
function slotsOfPlayer(ctx, opt) {
  const mention = String(opt).match(/^<@!?(\d+)>$/);
  const slots = mention ? ctx.db.getWorlds(mention[1]).map((w) => w.slot) : [opt];
  if (!slots.length || !slots[0]) throw new UserError(`No registered player matches "${opt}".`);
  return slots;
}

// shlex-style quoting for console command arguments (names with spaces etc.)
const quoteArg = (s) => (/^[\w@%:.,+\-/]+$/.test(s) ? String(s) : `"${String(s).replace(/(["\\$`])/g, '\\$1')}"`);

const serverReplies = (replies) => (replies?.length ? `\nServer: ${replies.join(' ')}` : '');

// Runs a server console command (e.g. "send Bob Sword") on the multiworld's
// MultiServer stdin. Console commands are not attributed to any player slot
// in chat/log (unlike "!admin <cmd>", which the server broadcasts as
// "<slot>: !admin <cmd>"). Host-only commands are gated by PERMISSIONS.
async function consoleFor(ctx, mw, command) {
  const res = await ctx.ap.consoleCommand(ctx.config, mw, command);
  return res.replies || [];
}

// Some worlds put a per-player file at the root of the generated AP_*.zip
// (e.g. Minecraft's <slot>.apmc). Extract them and post them in the channel
// the command was run in, mentioning each player (a DM can fail for users who
// never opened a DM with the app). Returns human-readable notes about what
// was posted.
async function sendPlayerFiles(ctx, mw, onlyUserId = null) {
  const notes = [];
  if (!mw.multidata || !fs.existsSync(mw.multidata)) return notes;
  if (typeof ctx.postToChannel !== 'function') return notes;
  let files;
  try {
    files = ctx.ap.extractPlayerFiles(mw.multidata, path.join(ctx.ap.multiworldDir(ctx.config, mw), 'player-files'));
  } catch (err) {
    console.error(`[files] could not extract player files from ${mw.multidata}: ${err.message}`);
    await ctx.reportError?.('files', err);
    return notes;
  }
  // zip entries are named AP_<seed>_P<n>_<playerName>.<ext>; the player name
  // is the yaml "name", which is the slot unless overridden at registration
  const byPlayer = new Map(files.map((f) => [f.player, f]));
  const attachments = [];
  const fileNotes = [];
  const lines = [];
  for (const userId of userIdsOf(mw)) {
    if (onlyUserId && userId !== onlyUserId) continue;
    for (const world of ctx.db.getWorlds(userId)) {
      let file = byPlayer.get(world.slot);
      if (!file) {
        try {
          const doc = YAML.parse(fs.readFileSync(path.join(ctx.config.dataDir, 'players', userId, `${world.slot}.yaml`), 'utf8'));
          if (doc?.name) file = byPlayer.get(String(doc.name));
        } catch { /* no staged yaml */ }
      }
      if (!file) continue;
      attachments.push({ attachment: fs.readFileSync(file.path), name: file.entry });
      lines.push(`• **${file.entry}** → <@${userId}> (${world.slot}, ${world.game})`);
      fileNotes.push(`**${file.entry}** → <@${userId}> (${world.slot})`);
    }
  }
  if (!attachments.length) return notes;
  const header = `Player files for multiworld **${mw.name}** — load yours in your game:`;
  const postedUrls = new Map(); // zip entry name -> CDN url of the posted attachment
  for (let i = 0; i < attachments.length; i += 10) { // Discord allows 10 files per message
    try {
      const chunkLines = lines.slice(i, i + 10).join('\n');
      const msg = await ctx.postToChannel(i === 0 ? `${header}\n${chunkLines}` : chunkLines, attachments.slice(i, i + 10));
      for (const a of msg?.attachments?.values?.() ?? []) if (a?.url) postedUrls.set(a.name, a.url);
    } catch (err) {
      console.error(`[files] posting player files failed: ${err.message}`);
      await ctx.reportError?.('files', err);
      notes.push(`could not post player files (${err.message})`);
    }
  }
  // append the download link to each file note so the (ephemeral) command
  // reply links the attachment too, not just the channel post
  return [...fileNotes.map((n, i) => {
    const url = postedUrls.get(attachments[i]?.name);
    return url ? `${n} — ${url}` : n;
  }), ...notes];
}

function parsePlayerYaml(buffer, overrideName) {
  let text;
  try {
    text = buffer.toString('utf8');
  } catch {
    throw new UserError('The uploaded file is not valid UTF-8 text.');
  }
  let doc;
  try {
    doc = YAML.parse(text);
  } catch (e) {
    throw new UserError(`Could not parse yaml: ${e.message || e}`);
  }
  if (!doc || typeof doc !== 'object') throw new UserError('The yaml file must contain a mapping at the top level.');
  let game = doc.game;
  if (game && typeof game === 'object') {
    const keys = Object.keys(game);
    game = keys.length === 1 ? keys[0] : null;
  }
  if (!game || typeof game !== 'string') throw new UserError('The yaml must set "game" (e.g. `game: Hollow Knight`).');
  const slot = overrideName || doc.name;
  if (!slot || typeof slot !== 'string') throw new UserError('The yaml must set "name" (your slot name), or pass the name option.');
  return { slot: String(slot), game: String(game) };
}

function validateApworld(filename, buffer) {
  if (!filename.toLowerCase().endsWith('.apworld')) {
    throw new UserError('The file must have a .apworld extension.');
  }
  if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw new UserError('The .apworld file is not a valid zip archive.');
  }
}

function formatStats(config, mw, probeResult, connected = null) {
  const room = probeResult.room || {};
  const lines = [
    `**Stats for "${mw.name}"**${room.seed_name ? ` (seed ${room.seed_name})` : ''} — server on ${config.publicHost}:${mw.port}`,
  ];
  for (const p of probeResult.players) {
    const pct = p.total > 0 ? Math.round((p.checked.length / p.total) * 100) : 0;
    const status = connected && !connected.has(p.name) ? 'offline' : statusName(p.status);
    lines.push(`• **${p.name}** (${p.game}): ${p.checked.length}/${p.total} checks (${pct}%), ${status}, ${p.hint_points} hint points`);
  }
  if (!probeResult.players.length) lines.push('No player slots found.');
  return lines.join('\n');
}

function formatGameStats(mw, probeResult) {
  const room = probeResult.room || {};
  let total = 0;
  let checked = 0;
  let hints = 0;
  let foundHints = 0;
  let completed = 0;
  const perGame = {};
  for (const p of probeResult.players) {
    total += p.total;
    checked += p.checked.length;
    if (p.status === 30) completed += 1;
    perGame[p.game] = (perGame[p.game] || 0) + p.total;
    for (const h of probeResult.hints?.[p.slot] || []) {
      hints += 1;
      if (h.found) foundHints += 1;
    }
  }
  const pct = total > 0 ? Math.round((checked / total) * 100) : 0;
  const lines = [
    `**Multiworld-wide stats for "${mw.name}"**${room.seed_name ? ` (seed ${room.seed_name})` : ''}`,
    `Checks found: **${checked}/${total}** (${pct}%) — remaining: ${total - checked}`,
    `Players: ${probeResult.players.length}, completed (goal): ${completed}`,
    `Hints: ${hints} created, ${foundHints} found`,
    `Games in multiworld: ${Object.entries(perGame).map(([g, n]) => `${g} (${n} checks)`).join(', ') || room.games?.join(', ') || 'unknown'}`,
    `Hint cost: ${room.hint_cost ?? '?'}% of a check, check value: ${room.location_check_points ?? '?'} points`,
  ];
  return lines.join('\n');
}

// Human-readable blocked state: global flag, or the per-multiworld slot map.
function blockedSummary(db, userId) {
  const pref = db.getPreference(userId);
  if (pref.blocked === true) return 'yes — all your slots in every multiworld';
  const entries = Object.entries(pref.blockedSlots || {});
  if (!entries.length) return 'no (default)';
  return `yes — ${entries.map(([mw, slots]) => `**${mw}**: ${slots.join(', ')}`).join('; ')}`;
}

// Marks everything received so far as seen in every running multiworld, so
// enabling blocked DMs never replays old sends.
function snapshotReceived(ctx) {
  const mySlots = ctx.db.getWorlds(ctx.userId).map((w) => w.slot);
  if (!mySlots.length) return;
  const prefs = ctx.db.getPreference(ctx.userId);
  const lastReceivedIndex = { ...(prefs.lastReceivedIndex || {}) };
  for (const mw of ctx.db.listMultiworlds()) {
    if (mw.status !== 'running' || !userIdsOf(mw).includes(ctx.userId)) continue;
    const logFile = path.join(ctx.ap.multiworldDir(ctx.config, mw), 'server.log');
    const count = ctx.ap.parseItemSends(logFile).filter((s2) => mySlots.includes(s2.receiver)).length;
    lastReceivedIndex[mw.name] = Math.max(lastReceivedIndex[mw.name] || 0, count);
  }
  ctx.db.setPreference(ctx.userId, 'lastReceivedIndex', lastReceivedIndex);
}

const handlers = {
  async commands(ctx) {
    const lines = ['**Commands**'];
    for (const def of COMMAND_DEFINITIONS) {
      lines.push(`• \`/${def.name}\` — ${COMMAND_SUMMARIES[def.name] || def.description}`);
    }
    return lines.join('\n');
  },

  async help(ctx) {
    const role = roleOf(ctx.db, ctx.config, ctx.userId);
    const lines = [`**Getting started — your role: ${role}**`, ''];
    if (isOwner(ctx.config, ctx.userId)) {
      lines.push('You are the owner: `/app-admin` (in the app\'s DM) manages command guilds, the log channel and host roles.', '');
    }
    if (canHost(ctx.db, ctx.config, ctx.userId)) {
      lines.push(
        '**Hosting a multiworld**',
        '1. `/setup-multiworld` — create the multiworld (form: name, optional join + admin passwords, optional seed, optional hint cost; spoilers: on the command line)',
        '2. Players `/register multiworld: <name>` (one yaml per world/slot)',
        '3. Optional: `/upload-apworld` — add a custom AP world package (.apworld, usable in every multiworld)',
        '4. `/multiworld multiworld: <name> action: start` — generates the multiworld if needed and starts the server',
        '5. `/multiworld multiworld: <name> action: stop|delete` — stops the server or removes the multiworld',
        '6. Server commands on the running multiworld: `/manage` (form: player, action release/collect/alias/hint/send/send-location — e.g. action: release sends out a stuck player\'s remaining items) and `/option` — run as AP console commands',
      );
    } else if (ctx.db.getPlayer(ctx.userId)) {
      lines.push(
        '**Playing**',
        '1. `/register [multiworld:]` — upload a yaml per world (slot); repeat to add more worlds. With `multiworld:` you also join that multiworld',
        '2. `/stats` — watch progress (view: multiworld for totals); `/hints`, `/received` — your hints and items',
        '3. `/block blocked: yes` — get a DM when someone sends you an item (optionally one multiworld/slot)',
        '4. `/profile files: yes` — re-post your per-player files (e.g. .apmc) here if you lost them',
      );
    } else {
      lines.push(
        '**Spectating** — `/status`, `/stats`, `/players` work for everyone.',
        'To play: `/register multiworld: <name>` — upload a yaml (one per world/slot; repeat for more) and join in one step.',
      );
    }
    lines.push('', '`/commands` lists everything; `/profile` sets private vs public replies, `/block` toggles item DMs.');
    return lines.join('\n');
  },

  async glossary(ctx) {
    return [
      '**Archipelago glossary** (terms as used in this app — see https://archipelago.gg/glossary/en/)',
      '',
      '• **Multiworld** — one generated seed: all slots together with their items, locations and access rules. In this app a multiworld is what `/setup-multiworld` creates and `/multiworld action: start` hosts (option `multiworld:`).',
      '• **Server / room** — a running instance of a multiworld. `/multiworld action: start` spawns one per multiworld; you connect to it at `host:port`.',
      '• **World** — one player\'s randomized copy of a game. You bring one per slot via a yaml: `/register` (repeat to add more worlds).',
      '• **Slot** — a single world within a multiworld, identified by its **slot name** (the `name:` in your yaml). Items and checks belong to slots.',
      '• **Seed** — the random seed of a multiworld (unique item placement). Set in `/setup-multiworld` or random.',
      '• **Yaml** — a player config file; one yaml creates one world/slot. Upload via `/register`.',
      '• **APWorld (.apworld)** — a custom game package; upload via `/upload-apworld`, usable in every multiworld.',
      '• **Item** — something shuffled between worlds; sent when a **check** is done.',
      '• **Check / location** — a place to look; checking it sends the item found there to its owner. `/stats` shows found/total per slot.',
      '• **Hint** — a pointer to where an item is (see `/hints`; costs hint points).',
      '• **Release** — send out all remaining items of a slot (`/manage` with action: release, like AP `!release`).',
      '\u2022 **Blocked** \u2014 `/block blocked: yes` makes the bridge DM you when someone sends you an item (optionally `multiworld:`/`slot:` only).',
      '',
      'Roles in this app: **owner** (`DISCORD_OWNER_ID`), **host** (assigned by the owner via `/app-admin`), **player** (registered), **spectator** (everyone).',
    ].join('\n');
  },

  async register(ctx) {
    const targetMultiworld = ctx.options.multiworld ? resolveMultiworld(ctx, ctx.options.multiworld) : null;
    // Registration is closed once a game starts: from the moment the host
    // starts it (generating/generated/running), its slots are fixed at
    // generation and no one can join anymore.
    if (targetMultiworld && targetMultiworld.status !== 'setup') {
      throw new UserError(`Multiworld **${targetMultiworld.name}** is already in play (status: ${targetMultiworld.status}) — its slots are fixed at generation, so you can't join it. Join a multiworld before the host starts it.`);
    }
    // Without an explicit multiworld:, registration needs at least one game
    // still in setup — once every existing game has started, registration is closed.
    const all = ctx.db.listMultiworlds();
    const open = all.filter((m) => m.status === 'setup');
    if (!targetMultiworld && open.length === 0 && all.length > 0) {
      throw new UserError(`Registration is closed — every existing multiworld has already started (slots are fixed at generation). Wait for the host to create the next game with /setup-multiworld.`);
    }
    const att = ctx.attachments.yaml || ctx.modal?.files?.yaml?.[0];
    if (!att) throw new UserError('Attach a .yaml file in the form.');
    if (!/\.ya?ml$/i.test(att.filename)) throw new UserError(`"${att.filename}" is not a .yaml file.`);
    if (att.size > ctx.config.maxAttachmentBytes) throw new UserError('File is too large.');
    const buffer = Buffer.from(await ctx.download(att.url));
    if (buffer.length > ctx.config.maxAttachmentBytes) throw new UserError('File is too large.');
    const { slot, game } = parsePlayerYaml(buffer, ctx.options.name || ctx.modal?.fields?.name);
    const playersDir = path.join(ctx.config.dataDir, 'players', ctx.userId);
    fs.mkdirSync(playersDir, { recursive: true });
    fs.writeFileSync(path.join(playersDir, `${slot}.yaml`), buffer);
    ctx.db.setPlayer(ctx.userId, { slot, game });
    const mySlots = ctx.db.getWorlds(ctx.userId).map((w) => w.slot).join(', ');
    let target = targetMultiworld;
    // only multiworlds still in setup accept joins — once started, their slots are fixed
    const active = open;
    if (!target && active.length === 1) target = active[0];
    if (!target) {
      return `Registered world **${slot}** (${game}). Your worlds: ${mySlots}.`
        + (active.length > 1 ? ` ${active.length} multiworlds open for joining (${active.map((m) => m.name).join(', ')}) — re-run /register with multiworld: <name> to join one.` : '');
    }
    joinMultiworld(ctx, target);
    // Per-player files (e.g. .apmc) only exist once the multiworld is
    // generated: they are dumped for everyone on /multiworld action: start
    // and can be re-sent any time with /profile files: yes.
    return `Registered world **${slot}** (${game}) and joined multiworld **${target.name}** (your worlds there: ${mySlots}). Your per-player file is posted in this channel when the multiworld is started (\`/profile files: yes\` re-sends it).`;
  },

  async unregister(ctx) {
    const worlds = ctx.db.getWorlds(ctx.userId);
    if (!worlds.length) throw new UserError('You are not registered.');
    const opt = ctx.options.world;
    let targets;
    if (opt) {
      if (!worlds.some((w) => w.slot === opt)) {
        throw new UserError(`You have no world named "${opt}". Your worlds: ${worlds.map((w) => w.slot).join(', ')}.`);
      }
      targets = [opt];
    } else if (worlds.length > 1) {
      throw new UserError(`You have several worlds (${worlds.map((w) => w.slot).join(', ')}) — specify one with world: <slot>.`);
    } else {
      targets = [worlds[0].slot];
    }
    for (const slot of targets) {
      ctx.db.removeWorld(ctx.userId, slot);
      try { fs.unlinkSync(path.join(ctx.config.dataDir, 'players', ctx.userId, `${slot}.yaml`)); } catch { /* ignore */ }
    }
    // drop the per-user dir if empty
    try {
      const dir = path.join(ctx.config.dataDir, 'players', ctx.userId);
      if (fs.existsSync(dir) && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
    } catch { /* ignore */ }
    const remaining = ctx.db.getWorlds(ctx.userId).map((w) => w.slot);
    const notes = [];
    // release the removed slots in running multiworlds the user is in
    for (const mw of ctx.db.listMultiworlds()) {
      if (mw.status !== 'running' || !(mw.userIds || []).includes(ctx.userId)) continue;
      for (const slot of targets) {
        try {
          await ctx.ap.say(ctx.config, mw, slot, '!release');
          notes.push(`released **${slot}** in running multiworld **${mw.name}**`);
        } catch (err) {
          notes.push(`could not release **${slot}** in **${mw.name}** (${err.message})`);
        }
      }
    }
    // with no worlds left, leave every multiworld
    if (!remaining.length) {
      for (const mw of ctx.db.listMultiworlds()) {
        if ((mw.userIds || []).includes(ctx.userId)) {
          mw.userIds = mw.userIds.filter((id) => id !== ctx.userId);
          ctx.db.setMultiworld(mw.name, mw);
          notes.push(`left multiworld **${mw.name}**`);
        }
      }
    }
    const base = `Removed world **${targets.join(', ')}**.${remaining.length ? ` Remaining worlds: ${remaining.join(', ')}.` : ' You are no longer registered.'}`;
    return notes.length ? `${base} ${notes.join('; ')}.` : base;
  },

  async profile(ctx) {
    const role = roleOf(ctx.db, ctx.config, ctx.userId);
    const player = ctx.db.getPlayer(ctx.userId);
    const responses = ctx.options.responses;
    const notes = [];
    if (responses !== undefined && responses !== null) {
      if (!['private', 'public'].includes(responses)) throw new UserError('responses must be "private" or "public".');
      ctx.db.setPreference(ctx.userId, 'privateResponses', responses === 'private');
      notes.push(`Replies to your commands are now **${responses === 'private' ? 'private (only you can see them)' : 'public (everyone can see them)'}**.`);
    }
    if (ctx.options.files) {
      let targets = ctx.db.listMultiworlds().filter((m) => ACTIVE_STATUSES.has(m.status) && userIdsOf(m).includes(ctx.userId));
      if (ctx.options.multiworld) {
        const mw = ctx.db.getMultiworld(ctx.ap.slugify(ctx.options.multiworld));
        if (!mw) throw new UserError(`Unknown multiworld "${ctx.options.multiworld}".`);
        if (!userIdsOf(mw).includes(ctx.userId)) throw new UserError(`You are not in multiworld **${mw.name}**.`);
        if (!ACTIVE_STATUSES.has(mw.status)) throw new UserError(`Multiworld **${mw.name}** is not active (status: ${mw.status}).`);
        targets = [mw];
      }
      if (!targets.length) throw new UserError('You are not in any active multiworld.');
      for (const mw of targets) {
        if (!mw.multidata || !fs.existsSync(mw.multidata)) {
          notes.push(`Multiworld **${mw.name}** has no generated files yet (status: ${mw.status}) — nothing to re-send.`);
          continue;
        }
        try {
          const fileNotes = await sendPlayerFiles(ctx, mw, ctx.userId);
          notes.push(fileNotes.length
            ? `Re-posted your files for **${mw.name}** in this channel: ${fileNotes.join('; ')}.`
            : `No per-player files found for you in **${mw.name}** (only some games, e.g. Minecraft, produce them).`);
        } catch (err) {
          console.error(`[files] ${err.message}`);
          await ctx.reportError?.('files', err);
          notes.push(`Could not re-post your files for **${mw.name}** (${err.message}).`);
        }
      }
    }
    const current = ctx.db.getPreference(ctx.userId).privateResponses
      ? 'private (only you can see them)'
      : 'public (everyone can see them) — default';
    return [
      '**Your profile**',
      `Role: **${role}**`,
      player ? `Registered worlds: ${ctx.db.getWorlds(ctx.userId).map((w) => `**${w.slot}** (${w.game})`).join(', ')}` : 'Not registered — use /register (you can register several worlds, each with its own yaml)',
      `Replies to your commands: **${current}** — change with \`/profile responses: private|public\``,
      `Blocked (DM when someone sends you an item): **${blockedSummary(ctx.db, ctx.userId)}** — change with \`/block blocked: yes|no [multiworld:] [slot:]\``,
      'Per-player files (e.g. Minecraft .apmc): re-post yours in this channel with `/profile files: yes [multiworld: <name>]`',
      ...notes.map((n) => `✅ ${n}`),
    ].filter(Boolean).join('\n');
  },

  // /block blocked: yes|no [multiworld:] [slot:] — without multiworld: it
  // toggles the global blocked flag; with multiworld: (and optional slot:) it
  // sets/clears per-multiworld slot entries in the blockedSlots map.
  async block(ctx) {
    const opt = ctx.options.blocked;
    if (!['yes', 'no'].includes(opt)) throw new UserError('blocked must be "yes" or "no".');
    const want = opt === 'yes';
    if (!ctx.options.multiworld) {
      ctx.db.setPreference(ctx.userId, 'blocked', want);
      if (!want) ctx.db.setPreference(ctx.userId, 'blockedSlots', {});
      if (want) snapshotReceived(ctx); // only DM for items from now on
      return want
        ? 'You are now marked **blocked** in every multiworld: you get a DM only for items sent to you from now on (nothing already received is re-sent).'
        : 'You are now **unblocked** (the default): no DMs for incoming items.';
    }
    const mw = resolveMultiworld(ctx, ctx.options.multiworld);
    if (!userIdsOf(mw).includes(ctx.userId)) throw new UserError(`You are not in multiworld **${mw.name}** — join it with /register multiworld: ${mw.name} first.`);
    const player = ctx.db.getPlayer(ctx.userId);
    let slots = player.slots;
    if (ctx.options.slot) {
      if (!slots.includes(ctx.options.slot)) {
        throw new UserError(`You have no world/slot named "${ctx.options.slot}". Your slots: ${slots.join(', ')}.`);
      }
      slots = [ctx.options.slot];
    }
    const prefs = ctx.db.getPreference(ctx.userId);
    const blockedSlots = { ...(prefs.blockedSlots || {}) };
    if (want) {
      blockedSlots[mw.name] = [...new Set([...(blockedSlots[mw.name] || []), ...slots])];
      snapshotReceived(ctx);
    } else if (ctx.options.slot) {
      blockedSlots[mw.name] = (blockedSlots[mw.name] || []).filter((s2) => s2 !== ctx.options.slot);
      if (!blockedSlots[mw.name].length) delete blockedSlots[mw.name];
    } else {
      delete blockedSlots[mw.name];
    }
    ctx.db.setPreference(ctx.userId, 'blockedSlots', blockedSlots);
    const scope = ctx.options.slot ? `slot **${ctx.options.slot}**` : 'all your slots';
    return want
      ? `You are now marked **blocked** for ${scope} in multiworld **${mw.name}**: DMs only for items sent from now on.`
      : `**Unblocked** ${scope} in multiworld **${mw.name}**.`;
  },


  async received(ctx) {
    const { slot } = mySlot(ctx);
    const mw = resolveMultiworld(ctx, ctx.options.multiworld);
    if (mw.status !== 'running') throw new UserError(`Multiworld **${mw.name}** is not running (status: ${mw.status}).`);
    // Log-based: the MultiServer log records every item send with a
    // timestamp, so no websocket connection (and no join/leave notice).
    const logFile = path.join(ctx.ap.multiworldDir(ctx.config, mw), 'server.log');
    const mySlots = ctx.options.slot ? [slot] : ctx.db.getWorlds(ctx.userId).map((w) => w.slot);
    const mine = ctx.ap.parseItemSends(logFile).filter((s) => mySlots.includes(s.receiver));
    const prefs = ctx.db.getPreference(ctx.userId);
    const seen = prefs.lastReceivedIndex?.[mw.name] || 0;
    const scope = ctx.options.scope || 'new';
    const items = scope === 'all' ? mine : mine.slice(seen);
    ctx.db.setPreference(ctx.userId, 'lastReceivedIndex', { ...(prefs.lastReceivedIndex || {}), [mw.name]: mine.length });
    if (!items.length) {
      return scope === 'all'
        ? `You have not received any items yet in **${mw.name}**.`
        : `Nothing new since your last /received in **${mw.name}** (${mine.length} received in total — /received scope: all for the full list).`;
    }
    const header = scope === 'all'
      ? `**Items received by your slots (${mySlots.join(', ')})** (multiworld ${mw.name}) — full list (${mine.length}):`
      : `**Items received by your slots (${mySlots.join(', ')})** (multiworld ${mw.name}) — new since last check:`;
    const lines = [header];
    items.forEach((s, i) => {
      const idx = (scope === 'all' ? i : seen + i) + 1;
      lines.push(`• #${idx} **${s.item}** from **${s.sender}** (found at ${s.location})${s.at ? ` — ${s.at}` : ''}`);
    });
    return lines.join('\n');
  },

  // One form for all player-targeted server console commands (host-only via
  // PERMISSIONS). The action maps to the AP console verb; send with amount>1
  // becomes /send_multiple. Everything runs on the server stdin console.
  async manage(ctx) {
    const f = ctx.modal?.fields || {};
    const action = String(f.action || '').trim().toLowerCase();
    const actions = ['release', 'collect', 'alias', 'hint', 'send', 'send-location'];
    if (!actions.includes(action)) throw new UserError(`action must be one of: ${actions.join(', ')}.`);
    if (action === 'hint' && !ctx.config.hintsEnabled) throw new UserError('Hints are disabled on this bridge (HINTS_ENABLED=false).');
    const mw = resolveMultiworld(ctx, String(f.multiworld || '').trim() || ctx.options.multiworld);
    if (mw.status !== 'running') throw new UserError(`Multiworld **${mw.name}** is not running (status: ${mw.status}).`);
    const slots = slotsOfPlayer(ctx, String(f.player || '').trim());
    const arg = String(f.argument || '').trim();
    const amountRaw = String(f.amount || '').trim();
    let amount = 1;
    if (amountRaw) {
      amount = Number(amountRaw);
      if (action !== 'send' || !Number.isInteger(amount) || amount < 1 || amount > 100) {
        throw new UserError('amount: only valid with action send, as an integer 1-100.');
      }
    }
    if (['alias', 'hint', 'send', 'send-location'].includes(action) && !arg) {
      throw new UserError(`action "${action}" needs the argument field (alias/item/location/target).`);
    }
    const replies = [];
    for (const slot of slots) {
      const cmd =
        action === 'release' ? `release ${quoteArg(slot)}` :
        action === 'collect' ? `collect ${quoteArg(slot)}` :
        action === 'alias' ? `alias ${quoteArg(slot)} ${quoteArg(arg)}` :
        action === 'hint' ? `hint ${quoteArg(slot)} ${quoteArg(arg)}` :
        action === 'send-location' ? `send_location ${quoteArg(slot)} ${quoteArg(arg)}` :
        amount > 1 ? `send_multiple ${amount} ${quoteArg(slot)} ${quoteArg(arg)}` :
        `send ${quoteArg(slot)} ${quoteArg(arg)}`;
      replies.push(...await consoleFor(ctx, mw, cmd));
    }
    const verb = {
      release: `Released ${slots.map((s) => `**${s}**`).join(', ')} — all remaining items are sent out`,
      collect: `Collected all remaining items for ${slots.map((s) => `**${s}**`).join(', ')} (sent to them)`,
      alias: `Set alias **${arg}** for ${slots.map((s) => `**${s}**`).join(', ')}`,
      hint: `Sent hint for **${arg}** to ${slots.map((s) => `**${s}**`).join(', ')}`,
      send: `Sent ${amount > 1 ? `**${amount}× ` : ''}**${arg}** to ${slots.map((s) => `**${s}**`).join(', ')}`,
      'send-location': `Sent out location **${arg}** for ${slots.map((s) => `**${s}**`).join(', ')} (as if checked)`,
    }[action];
    return `✅ ${verb} in multiworld **${mw.name}**.${serverReplies(replies)}`;
  },

  async option(ctx) {
    const mw = resolveMultiworld(ctx, ctx.options.multiworld);
    if (mw.status !== 'running') throw new UserError(`Multiworld **${mw.name}** is not running (status: ${mw.status}).`);
    const opt = String(ctx.options.option || '').trim();
    const value = String(ctx.options.value ?? '').trim();
    if (!opt || !value) throw new UserError('Provide option: and value:.');
    const replies = await consoleFor(ctx, mw, `option ${quoteArg(opt)} ${quoteArg(value)}`);
    return `✅ Server option **${opt}** set to **${value}** in multiworld **${mw.name}**.${serverReplies(replies)}`;
  },



  async players(ctx) {
    const blockedTag = (userId) => {
      const pref = ctx.db.getPreference(userId);
      return (pref.blocked === true || Object.keys(pref.blockedSlots || {}).length) ? ' 🔒 blocked' : '';
    };
    if (ctx.options.multiworld) {
      const mw = resolveMultiworld(ctx, ctx.options.multiworld);
      const lines = [`**Players in "${mw.name}" (${userIdsOf(mw).length}):**`];
      // live status from one overview probe (single connection)
      let live = null;
      // real game connections from the server log's join/leave notices: the
      // probe daemon holds a TextOnly socket per slot, so datastorage status
      // alone always shows every slot as connected
      let connected = null;
      if (mw.status === 'running') {
        connected = ctx.ap.parseConnectionEvents(path.join(ctx.ap.multiworldDir(ctx.config, mw), 'server.log'));
        try {
          const ov = await ctx.ap.probe(ctx.config, mw, 'overview', null, 15000, probeSlots(ctx, mw));
          live = new Map(ov.players.map((p) => [p.name, p.status]));
        } catch { live = null; } // server unreachable — just omit statuses
      }
      for (const userId of userIdsOf(mw)) {
        for (const world of ctx.db.getWorlds(userId)) {
          let online = '';
          if (mw.status === 'running') {
            if (connected) {
              online = connected.has(world.slot)
                ? (live && live.has(world.slot) ? ` — ${statusName(live.get(world.slot))}` : ' — connected')
                : ' — offline';
            } else {
              online = live && live.has(world.slot) ? ` — ${statusName(live.get(world.slot))}` : '';
            }
          }
          const slotBlocked = ctx.db.blockedSlotsIn(userId, mw).includes(world.slot) ? ' 🔒 blocked' : '';
          lines.push(`• <@${userId}> — slot **${world.slot}** (${world.game})${slotBlocked}${online}`);
        }
      }
      if (!lines[1]) lines.push(`(none yet — players use /register multiworld: ${mw.name})`);
      return lines.join('\n');
    }
    const lines = ['**Registered players:**'];
    const entries = Object.entries(ctx.db.data.players);
    if (!entries.length) lines.push('(none yet — anyone can /register)');
    for (const userId of Object.keys(ctx.db.data.players)) {
      for (const world of ctx.db.getWorlds(userId)) {
        lines.push(`• <@${userId}> — **${world.slot}** (${world.game})${blockedTag(userId)}`);
      }
    }
    return lines.join('\n');
  },

  async 'setup-multiworld'(ctx) {
    const name = String(ctx.options.name || ctx.modal?.fields?.name || '').trim();
    if (!name) throw new UserError('Provide a multiworld name.');
    const password = ctx.options.password || ctx.modal?.fields?.password || null;
    const adminPassword = String(ctx.options.admin_password ?? ctx.modal?.fields?.admin_password ?? '').trim() || null;
    const spoilersRaw = String(ctx.options.spoilers ?? ctx.modal?.fields?.spoilers ?? '').trim().toLowerCase();
    if (spoilersRaw && !['host', 'public'].includes(spoilersRaw)) {
      throw new UserError('spoilers: must be "host" (default) or "public".');
    }
    const spoilerAccess = spoilersRaw || 'host';
    const seedRaw = String(ctx.options.seed ?? ctx.modal?.fields?.seed ?? '').trim();
    if (seedRaw !== '' && !Number.isInteger(Number(seedRaw))) throw new UserError('Seed must be an integer.');
    const hintCostRaw = String(ctx.options.hint_cost ?? ctx.modal?.fields?.hint_cost ?? '').trim();
    let hintCost = null;
    if (hintCostRaw !== '') {
      const n = Number(hintCostRaw);
      if (!Number.isInteger(n) || n < 0 || n > 100) throw new UserError('hint_cost must be an integer between 0 and 100 (percent of a check per hint).');
      hintCost = n;
    }
    const slug = ctx.ap.slugify(name);
    if (ctx.db.getMultiworld(slug)) throw new UserError(`A game named "${name}" already exists.`);
    // A new multiworld resets player registrations and their uploaded
    // yamls; everyone has to /register again for the new mw.
    ctx.db.clearPlayers();
    for (const existing of ctx.db.listMultiworlds()) {
      existing.userIds = [];
      ctx.db.setMultiworld(existing.name, existing);
    }
    fs.rmSync(path.join(ctx.config.dataDir, 'players'), { recursive: true, force: true });
    const mw = {
      name: slug,
      displayName: name,
      password: password || null,
      adminPassword,
      spoilerAccess,
      createdBy: ctx.userId,
      status: 'setup',
      userIds: [],
      requestedSeed: seedRaw || null,
      hintCost,
      multidata: null,
      seed: null,
      seedNumber: null,
      port: null,
      pid: null,
      createdAt: new Date().toISOString(),
    };
    ctx.db.setMultiworld(slug, mw);
    return `Created multiworld **${slug}** (player registrations and yamls are reset — everyone must /register again)${adminPassword ? '; admin password set (enables !admin; never shown again here)' : ''}${hintCost !== null ? `; hint cost **${hintCost}%** of a check` : ''}. Next: players /register multiworld: ${slug} to join, hosts /upload-apworld, then /start — it generates the multiworld (seed ${seedRaw || 'random'}) and starts the server.`;
  },

  async 'upload-apworld'(ctx) {
    const att = ctx.attachments.file || ctx.modal?.files?.file?.[0];
    if (!att) throw new UserError('Attach a .apworld file in the form.');
    if (att.size > ctx.config.maxAttachmentBytes) throw new UserError('File is too large.');
    const buffer = Buffer.from(await ctx.download(att.url));
    if (buffer.length > ctx.config.maxAttachmentBytes) throw new UserError('File is too large.');
    validateApworld(att.filename, buffer);
    const saved = ctx.ap.saveApworld(ctx.config, att.filename, buffer);
    const all = ctx.ap.listApworlds(ctx.config);
    return `Uploaded **${saved}** — apworlds are global and used by every multiworld (${all.length} stored: ${all.join(', ')}).`;
  },

  async multiworld(ctx) {
    const action = String(ctx.options.action || '');
    if (action === 'start') return handlers.start(ctx);
    if (action === 'stop') return handlers.stop(ctx);
    if (action === 'delete') return handlers['delete-multiworld'](ctx);
    throw new UserError(`Unknown action "${action}" (use start, stop or delete).`);
  },

  async start(ctx) {
    const mw = resolveMultiworld(ctx, ctx.options.multiworld);
    if (mw.status === 'running' && ctx.ap.isServerProcessAlive(mw)) throw new UserError('This multiworld is already running.');
    const gen = await ensureGenerated(ctx, mw);
    let port = ctx.options.port;
    if (!port) {
      const used = new Set(ctx.db.listMultiworlds().map((g) => g.port).filter(Boolean));
      port = ctx.config.basePort;
      while (used.has(port)) port += 1;
    }
    const { pid, logFile } = ctx.ap.startMultiworld(ctx.config, ctx.db, mw, port);
    const up = await ctx.ap.waitForPort(port);
    if (!up) {
      ctx.ap.stopMultiworld(ctx.config, mw);
      const tail = ctx.ap.logTail ? ctx.ap.logTail(logFile) : '';
      throw new UserError(`Server did not start listening on port ${port}. See log: ${logFile}${tail ? `\n${tail}` : ''}`);
    }
    mw.status = 'running';
    mw.port = port;
    mw.pid = pid;
    mw.startedAt = new Date().toISOString();
    ctx.db.setMultiworld(mw.name, mw);
    // Start output is deliberately just the three things players need:
    // where to connect, the hint cost, and who is in the game.
    let hintLine = 'Hint cost: not set (server default).';
    if (mw.hintCost !== null && mw.hintCost !== undefined) {
      try {
        await consoleFor(ctx, mw, `option hint_cost ${mw.hintCost}`);
        hintLine = `Hint cost: **${mw.hintCost}%** of a check.`;
      } catch (err) {
        console.error(`[hint_cost] ${err.message}`);
        await ctx.reportError?.('hint_cost', err);
        hintLine = `Hint cost: could not set to ${mw.hintCost}% (${err.message}) — set it with /option option: hint_cost value: ${mw.hintCost}.`;
      }
    }
    let fileNotes = [];
    try {
      fileNotes = await sendPlayerFiles(ctx, mw);
    } catch (err) {
      console.error(`[files] ${err.message}`);
      await ctx.reportError?.('files', err);
    }
    const players = multiworldSlots(ctx.db, mw);
    const playerList = players.length ? players : (gen?.players || []);
    return [
      `Server address: \`${ctx.config.publicHost}:${port}\`${mw.password ? ' (password required)' : ' (no password)'}.`,
      hintLine,
      `Players: ${playerList.join(', ') || '(none joined yet)'}.`,
      fileNotes.length ? `Player files posted in this channel:\n${fileNotes.map((n) => `\u2022 ${n}`).join('\n')}` : null,
    ].filter(Boolean).join('\n');
  },

  async stop(ctx) {
    const mw = resolveMultiworld(ctx, ctx.options.multiworld);
    const stopped = ctx.ap.stopMultiworld(ctx.config, mw);
    mw.status = 'stopped';
    mw.stoppedAt = new Date().toISOString();
    ctx.db.setMultiworld(mw.name, mw);
    return stopped ? `Stopped multiworld **${mw.name}**.` : `Multiworld **${mw.name}** was not running.`;
  },

  async 'delete-multiworld'(ctx) {
    const mw = resolveMultiworld(ctx, ctx.options.multiworld);
    if (mw.status === 'running') ctx.ap.stopMultiworld(ctx.config, mw);
    ctx.db.removeMultiworld(mw.name);
    fs.rmSync(ctx.ap.multiworldDir(ctx.config, mw), { recursive: true, force: true });
    return `Deleted multiworld **${mw.name}** (server stopped if it was running, multiworld and files removed).`;
  },

  async status(ctx) {
    if (ctx.options.multiworld) return formatMultiworldLine(ctx, resolveMultiworld(ctx, ctx.options.multiworld));
    const scope = ctx.options.scope || 'active';
    const all = ctx.db.listMultiworlds();
    const mws = all.filter((g) => (scope === 'all' ? true : scope === 'finished' ? g.status === 'stopped' : ACTIVE_STATUSES.has(g.status)));
    if (!all.length) return 'No multiworlds yet. A host can create one with /setup-multiworld.';
    if (!mws.length) {
      if (scope === 'finished') return 'No finished multiworlds. /status lists active multiworlds by default; /status scope: all lists everything.';
      return 'No active multiworlds (started or waiting to be started). Finished: /status scope: finished — everything: /status scope: all.';
    }
    const apworlds = ctx.ap.listApworlds(ctx.config);
    const header = scope === 'all' ? '**All multiworlds**' : scope === 'finished' ? '**Finished multiworlds**' : '**Active multiworlds** (started or waiting to be started)';
    const lines = [
      header,
      `Archipelago version: ${ctx.config.apVersion || 'unknown'} (players need clients/mods built for this version)`,
      `Available .apworld files (used by every multiworld): ${apworlds.length ? apworlds.join(', ') : 'none'}`,
    ];
    for (const g of mws) lines.push(formatMultiworldLine(ctx, g));
    return lines.join('\n');
  },

  async stats(ctx) {
    const mw = resolveMultiworld(ctx, ctx.options.multiworld);
    if (mw.status !== 'running') throw new UserError(`Multiworld **${mw.name}** is not running (status: ${mw.status}).`);
    const probeResult = await ctx.ap.probe(ctx.config, mw, 'stats', null, 30000, probeSlots(ctx, mw));
    // Real game connections from the server log's join/leave notices: the probe
    // daemon holds a TextOnly socket per slot, so the probe's datastorage
    // status shows every slot as connected even when only a text client is.
    const connected = ctx.ap.parseConnectionEvents(path.join(ctx.ap.multiworldDir(ctx.config, mw), 'server.log'));
    return ctx.options.view === 'multiworld' ? formatGameStats(mw, probeResult) : formatStats(ctx.config, mw, probeResult, connected);
  },

  async hints(ctx) {
    if (!ctx.config.hintsEnabled) throw new UserError('Hints are disabled on this bridge (HINTS_ENABLED=false).');
    const { slot: mySlotName } = mySlot(ctx);
    const mw = resolveMultiworld(ctx, ctx.options.multiworld);
    if (mw.status !== 'running') throw new UserError(`Multiworld **${mw.name}** is not running (status: ${mw.status}).`);
    const slots = probeSlots(ctx, mw);
    const stats = await ctx.ap.probe(ctx.config, mw, 'stats', null, 30000, slots);
    const me = stats.players.find((p) => p.name === mySlotName);
    if (!me) throw new UserError(`Your slot "${mySlotName}" was not found in the running multiworld.`);
    const probeResult = await ctx.ap.probe(ctx.config, mw, 'hints', me.slot, 30000, slots);
    const hints = probeResult.hints?.[me.slot] || [];
    if (!hints.length) return `No hints for **${mySlotName}** in multiworld **${mw.name}** yet.`;
    const lines = [`**Hints for ${mySlotName}** (multiworld ${mw.name}):`];
    for (const h of hints) {
      lines.push(`• ${h.found ? '✅' : '🔎'} **${h.item}** is at **${h.location}** in ${h.finding_player_name}'s world${h.entrance ? ` (${h.entrance})` : ''}`);
    }
    return lines.join('\n');
  },

  // Owner-only app administration via modal (user-install/DM only — never in
  // guilds). Empty fields leave the current value unchanged; set values are
  // persisted in the store and applied to the live config.
  // /spoiler search <text>: plain token search over the spoiler's Locations
  // section. Returns only UNFOUND matches (locations not yet sent, per the
  // server log), ranked by similarity. Host/owner always; everyone else only
  // when the multiworld was set up with spoilers: public.
  async spoiler(ctx) {
    if (ctx.subcommand !== 'search') throw new UserError('Unknown subcommand — use /spoiler search.');
    const text = String(ctx.subOptions.text || '').trim();
    if (!text) throw new UserError('Provide text: to search for.');
    const mw = resolveMultiworld(ctx, ctx.subOptions.multiworld);
    if (mw.spoilerAccess !== 'public' && !canHost(ctx.db, ctx.config, ctx.userId)) {
      throw new UserError(`Spoiler search is host-only for **${mw.name}** — set spoilers: public in /setup-multiworld to allow everyone.`);
    }
    // When mw.spoiler is not set, recover the spoiler from the output dir or
    // the multidata zip and persist it.
    if (!mw.spoiler || !fs.existsSync(mw.spoiler)) {
      const found = ctx.ap.findSpoilerFile(ctx.config, mw);
      if (found) {
        mw.spoiler = found;
        ctx.db.setMultiworld(mw.name, mw);
      }
    }
    const entries = ctx.ap.loadSpoilerIndex(ctx.config, mw).locations;
    // found = locations already sent out, per the server log (same source as /received)
    const found = new Set();
    if (mw.status === 'running') {
      const logFile = path.join(ctx.ap.multiworldDir(ctx.config, mw), 'server.log');
      for (const s of ctx.ap.parseItemSends(logFile)) found.add(s.location);
    }
    const ranked = searchEntries(entries, text);
    const unfound = ranked.filter((e) => !found.has(e.location));
    const shown = unfound.slice(0, 10);
    const lines = [
      `**Spoiler search in "${mw.name}" for "${text}"** — ${unfound.length} unfound match${unfound.length === 1 ? '' : 'es'}${ranked.length > unfound.length ? ` (${ranked.length - unfound.length} already found)` : ''}:`,
    ];
    for (const e of shown) {
      lines.push(`• **${e.item}** at \`${e.location}\`${e.finder ? ` (${e.finder}'s world)` : ''}${e.receiver ? ` → ${e.receiver}` : ''}`);
    }
    if (unfound.length > shown.length) lines.push(`… +${unfound.length - shown.length} more — refine the search text.`);
    if (!unfound.length) lines.push('(none unfound — try a broader search text)');

    if (ctx.subOptions.map && unfound.length) {
      // fewest checks: among the unfound matches, map the one whose requirement
      // chain is smallest (edges are a minimal witness per location).
      let chains = ctx.ap.loadChains(ctx.config, mw);
      const target = pickFewestChecks(chains, unfound) || unfound[0];
      const key = chainKey(target);
      chains = await ctx.ap.ensureChainEdges(ctx.config, ctx.db, mw, key);
      const depthOpt = ctx.subOptions.depth;
      const depth = Number.isInteger(depthOpt) && depthOpt >= 0 ? depthOpt : Infinity;
      const nodes = chains?.edges ? expandChain(chains, key, { depth }) : [];
      const total = chains?.edges ? chainSize(chains, key) : 0;
      const unfoundInChain = nodes.filter((n) => !n.repeated && !found.has(n.location)).length;
      lines.push('');
      lines.push(`**Chain for \`${target.location}\`${target.finder ? ` (${target.finder}'s world)` : ''}** — ${total} checks total, ${unfoundInChain} still unfound${depth !== Infinity ? `, depth ≤ ${depth}` : ''} (fewest-checks match of ${unfound.length}):`);
      if (nodes.length) {
        lines.push(fenceChainBlocks(renderChainLines(target, nodes, found)));
      } else {
        lines.push('(no chain data for this match — it may be a filler/non-progression location)');
      }
    }
    return lines.join('\n');
  },

  async 'app-admin'(ctx) {
    const f = ctx.modal?.fields || {};
    const notes = [];
    // The modal is pre-filled with current values, so the submitted value IS
    // the new value: an empty field clears it, a deleted entry is removed.
    const guildsRaw = String(f.guilds ?? '').trim();
    {
      const ids = guildsRaw.split(/[\s,]+/).filter(Boolean);
      if (!ids.every((id) => /^\d+$/.test(id))) {
        throw new UserError('guilds: must be comma-separated Discord guild IDs (numbers only).');
      }
      // Only re-register (global PUT + per-guild PUTs) when the list actually
      // changed — the modal is pre-filled, so most submits change nothing.
      const prev = [...(ctx.db.getSettings().guildIds || [])].sort();
      const changed = JSON.stringify([...ids].sort()) !== JSON.stringify(prev);
      ctx.db.setSettings({ guildIds: ids });
      ctx.config.discordGuildIds = ids;
      notes.push(ids.length ? `command guilds set to ${ids.join(', ')}` : 'command guilds cleared (global only)');
      if (changed && ctx.client) {
        try {
          // guild-list changes only need per-guild PUTs; the global set is
          // unchanged and is managed by the boot scheduler's hash check
          await registerCommandsNow(ctx.client, ctx.config, { guildIds: ids, definitions: COMMAND_DEFINITIONS, includeGlobal: false });
          notes.push('commands pushed to those guilds (instant there); global set unchanged, not re-registered');
        } catch (err) {
          notes.push(`commands not pushed yet (${err.message}) — they are registered on next boot`);
        }
      } else if (!changed) {
        notes.push('command guilds unchanged — no re-registration');
      }
    }
    const logRaw = String(f.log_channel ?? '').trim();
    if (!/^\d*$/.test(logRaw)) throw new UserError('log_channel: must be a Discord channel ID (number); empty clears it.');
    {
      const val = logRaw || null;
      ctx.db.setSettings({ logChannelId: val });
      ctx.config.logChannelId = val;
      notes.push(val ? `running-log channel set to <#${val}>` : 'running-log channel cleared');
    }
    const hostsRaw = String(f.hosts ?? '').trim();
    {
      const ids = [];
      for (const token of hostsRaw.split(/[\s,]+/).filter(Boolean)) {
        const m = token.match(/^<@!?(.+)>$/) || token.match(/^(\d+)$/);
        if (!m) throw new UserError(`hosts: "${token}" is not a user mention or ID.`);
        if (!ids.includes(m[1])) ids.push(m[1]);
      }
      ctx.db.setHosts(ids);
      notes.push(`hosts set to ${ids.map((id) => `<@${id}>`).join(', ') || '(none)'}`);
    }
    const lines = [
      '**App admin settings** (fields are pre-filled; empty = cleared)',
      `Owner: <@${ctx.config.discordOwnerId}>`,
      `Command guilds (instant registration): ${ctx.config.discordGuildIds.length ? ctx.config.discordGuildIds.join(', ') : '(none — global only; set via this form)'}`,
      `Running-log channel: ${ctx.config.logChannelId ? `<#${ctx.config.logChannelId}>` : '(none — set via this form)'}`,
      `Hosts: ${ctx.db.data.hosts.length ? ctx.db.data.hosts.map((id) => `<@${id}>`).join(', ') : '(none)'}`,
      ...(notes.length ? ['', `✅ ${notes.join('; ')}.`] : []),
    ];
    return lines.join('\n');
  },
};

export async function handleCommand(name, ctx) {
  const handler = handlers[name];
  if (!handler) throw new UserError(`Unknown command "${name}".`);
  ctx.ap = ctx.ap || ap;
  return handler(ctx);
}

export async function handleModal(customId, ctx) {
  ctx.ap = ctx.ap || ap;
  if (customId === MODAL_REGISTER) return handlers.register(ctx);
  if (customId === MODAL_UPLOAD_APWORLD) return handlers['upload-apworld'](ctx);
  if (customId === MODAL_SETUP_MULTIWORLD) return handlers['setup-multiworld'](ctx);
  if (customId === MODAL_APP_ADMIN) return handlers['app-admin'](ctx);
  if (customId === MODAL_MANAGE) return handlers.manage(ctx);
  throw new UserError('Unknown form.');
}
