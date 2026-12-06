import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import {
  handleCommand, handleModal, UserError,
  globalCommandPayload, guildCommandPayload, registerAllCommands,
  registerModal, uploadApworldModal, setupGameModal, appAdminModal, manageModal, scheduleCommandRegistration, payloadHash,
  ALWAYS_MODAL, COMMAND_DEFINITIONS, MODAL_REGISTER, MODAL_UPLOAD_APWORLD, MODAL_SETUP_MULTIWORLD, MODAL_APP_ADMIN, MODAL_MANAGE, PERMISSIONS, multiworldSlots } from '../src/discord/commands.js';
import * as realAp from '../src/ap/manager.js';
import { buildZip } from './zip.js';

function makeConfig() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adb-cfg-'));
  return {
    discordOwnerId: 'owner-1',
    dataDir,
    basePort: 39000,
    publicHost: 'ap.example.com',
    maxAttachmentBytes: 25 * 1024 * 1024,
    hintsEnabled: true,
  };
}

function makeCtx(overrides = {}) {
  const config = overrides.config || makeConfig();
  const db = overrides.db || new Store(path.join(config.dataDir, 'db.json'));
  const ap = overrides.ap || realAp;
  return {
    config,
    db,
    ap,
    userId: overrides.userId || 'user-1',
    userName: 'tester',
    download: overrides.download || (async () => { throw new Error('no network in tests'); }),
    options: overrides.options || {},
    attachments: overrides.attachments || {},
    subcommand: overrides.subcommand || null,
    subOptions: overrides.subOptions || {},
    modal: overrides.modal || null,
  };
}

test('commands lists every command on its own line with a summary', async () => {
  const ctx = makeCtx();
  const out = await handleCommand('commands', ctx);
  for (const def of COMMAND_DEFINITIONS) {
    assert.ok(out.includes(`• \`/${def.name}\` — `), `missing line for /${def.name}`);
  }
  assert.match(out, /\/setup-multiworld` — \[host\]/);
});

test('help walks each role through their own steps', async () => {
  const owner = await handleCommand('help', makeCtx({ userId: 'owner-1' }));
  assert.match(owner, /role: owner/);
  assert.match(owner, /\/app-admin/);
  assert.match(owner, /\/setup-multiworld/);
  assert.match(owner, /\/multiworld multiworld: <name> action: start/);

  const hostCtx = makeCtx({ userId: 'host-1' });
  hostCtx.db.addHost('host-1');
  const host = await handleCommand('help', hostCtx);
  assert.match(host, /role: host/);
  assert.match(host, /Hosting a multiworld/);
  assert.match(host, /\/upload-apworld/);
  assert.doesNotMatch(host, /\/app-admin/);

  const playerCtx = makeCtx({ userId: 'user-1' });
  playerCtx.db.setPlayer('user-1', { slot: 'Alice', game: 'ChecksFinder' });
  const player = await handleCommand('help', playerCtx);
  assert.match(player, /role: player/);
  assert.match(player, /\/register/);
  assert.match(player, /\/hints/);

  const spectator = await handleCommand('help', makeCtx({ userId: 'nobody' }));
  assert.match(spectator, /role: spectator/);
  assert.match(spectator, /Spectating/);
  assert.match(spectator, /\/register/);
  assert.match(spectator, /\/commands/);
});

test('register validates and stores the player yaml', async () => {
  const yaml = 'name: Alice\ngame: ChecksFinder\nChecksFinder: {}\n';
  const ctx = makeCtx({
    attachments: { yaml: { filename: 'alice.yaml', size: yaml.length, url: 'https://cdn/alice.yaml' } },
    download: async () => Buffer.from(yaml),
  });
  const out = await handleCommand('register', ctx);
  assert.match(out, /Alice/);
  assert.match(out, /ChecksFinder/);
  assert.equal(ctx.db.getPlayer('user-1').slot, 'Alice');
  assert.ok(fs.existsSync(path.join(ctx.config.dataDir, 'players', 'user-1', 'Alice.yaml')));
});

test('register rejects bad yaml', async () => {
  const ctx = makeCtx({
    attachments: { yaml: { filename: 'bad.yaml', size: 5, url: 'u' } },
    download: async () => Buffer.from('foo: bar\n'),
  });
  await assert.rejects(() => handleCommand('register', ctx), UserError);
});

test('register rejects non-yaml filename', async () => {
  const ctx = makeCtx({
    attachments: { yaml: { filename: 'evil.apworld', size: 5, url: 'u' } },
    download: async () => Buffer.from('x'),
  });
  await assert.rejects(() => handleCommand('register', ctx), /not a \.yaml/);
});

test('handleModal routes the register modal to the register handler', async () => {
  const yaml = 'name: Dave\ngame: ChecksFinder\nChecksFinder: {}\n';
  const ctx = makeCtx({
    download: async () => Buffer.from(yaml),
    modal: { fields: { name: '' }, files: { yaml: [{ id: 'a1', filename: 'dave.yaml', size: yaml.length, url: 'https://cdn/dave.yaml' }] } },
  });
  const out = await handleModal(MODAL_REGISTER, ctx);
  assert.match(out, /Dave/);
  assert.equal(ctx.db.getPlayer('user-1').slot, 'Dave');
});

test('setup-multiworld creates a multiworld and /register multiworld: joins the player', async () => {
  const ctx = makeCtx({ userId: 'host-1' });
  ctx.db.addHost('host-1');
  ctx.options = { name: 'My Game', password: 'pw', admin_password: 'admin-secret' };
  const out = await handleCommand('setup-multiworld', ctx);
  assert.match(out, /my-game/);
  assert.match(out, /admin password set/);
  assert.doesNotMatch(out, /admin-secret/, 'the admin password is never echoed back');
  assert.equal(ctx.db.getMultiworld('my-game').password, 'pw');
  assert.equal(ctx.db.getMultiworld('my-game').adminPassword, 'admin-secret');

  const yaml = 'name: Alice\ngame: ChecksFinder\nChecksFinder: {}\n';
  const playerCtx = makeCtx({
    db: ctx.db, config: ctx.config, userId: 'user-1',
    options: { multiworld: 'my-game' },
    attachments: { yaml: { filename: 'alice.yaml', size: yaml.length, url: 'u' } },
    download: async () => Buffer.from(yaml),
  });
  const regOut = await handleCommand('register', playerCtx);
  assert.match(regOut, /Alice/);
  assert.match(regOut, /joined multiworld \*\*my-game\*\*/);
  assert.deepEqual(ctx.db.getMultiworld('my-game').userIds, ['user-1']);
});

test('setup-multiworld resets player registrations and yamls', async () => {
  const ctx = makeCtx({ userId: 'host-1' });
  ctx.db.addHost('host-1');
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'ChecksFinder' });
  ctx.db.setMultiworld('old', { name: 'old', status: 'stopped', userIds: ['user-1'], apworlds: [] });
  const playersDir = path.join(ctx.config.dataDir, 'players');
  fs.mkdirSync(playersDir, { recursive: true });
  fs.writeFileSync(path.join(playersDir, 'user-1.yaml'), 'name: Alice\n');

  ctx.options = { name: 'new-game' };
  const out = await handleCommand('setup-multiworld', ctx);
  assert.match(out, /new-game/);
  assert.match(out, /reset/);
  assert.equal(ctx.db.getPlayer('user-1'), null);
  assert.deepEqual(ctx.db.data.players, {});
  assert.deepEqual(ctx.db.getMultiworld('old').userIds, []);
  assert.equal(fs.existsSync(playersDir), false);
  assert.ok(ctx.db.getMultiworld('new-game'));
});

test('/register auto-joins the single active multiworld; with several active, asks for multiworld:', async () => {
  const yaml = 'name: Alice\ngame: ChecksFinder\nChecksFinder: {}\n';
  const mk = (ctx, options) => makeCtx({
    db: ctx.db, config: ctx.config,
    options,
    attachments: { yaml: { filename: 'a.yaml', size: yaml.length, url: 'u' } },
    download: async () => Buffer.from(yaml),
  });
  const ctx = makeCtx();
  ctx.db.setMultiworld('x', { name: 'x', status: 'setup', userIds: [] });
  // unknown multiworld -> error before registering
  await assert.rejects(() => handleCommand('register', mk(ctx, { multiworld: 'nope' })), /Unknown multiworld/);
  // single active multiworld, no option -> auto-joins
  let out = await handleCommand('register', mk(ctx, {}));
  assert.match(out, /joined multiworld \*\*x\*\*/);
  assert.deepEqual(ctx.db.getMultiworld('x').userIds, ['user-1']);
  // two active, no option -> registered but not joined, told to specify
  ctx.db.setMultiworld('y', { name: 'y', status: 'setup', userIds: [] });
  const ctx2 = makeCtx({ db: ctx.db, config: ctx.config });
  out = await handleCommand('register', mk(ctx2, {}));
  assert.match(out, /multiworld: <name>/);
  assert.deepEqual(ctx.db.getMultiworld('y').userIds, []);
});

test('/register cannot join a multiworld that is already running (slots are fixed at generation)', async () => {
  const yaml = 'name: Alice\ngame: ChecksFinder\nChecksFinder: {}\n';
  const mk = (ctx, options) => makeCtx({
    db: ctx.db, config: ctx.config,
    options,
    attachments: { yaml: { filename: 'a.yaml', size: yaml.length, url: 'u' } },
    download: async () => Buffer.from(yaml),
  });
  const ctx = makeCtx();
  ctx.db.setMultiworld('live', { name: 'live', status: 'running', port: 39001, userIds: [] });
  // explicit multiworld: on a running multiworld -> rejected, nothing registered/joined
  await assert.rejects(() => handleCommand('register', mk(ctx, { multiworld: 'live' })), /already in play/);
  assert.deepEqual(ctx.db.getMultiworld('live').userIds, []);
  assert.equal(ctx.db.getPlayer('user-1'), null);
  // no option with only a running multiworld existing -> registration is closed outright
  await assert.rejects(() => handleCommand('register', mk(ctx, {})), /Registration is closed/);
  assert.deepEqual(ctx.db.getMultiworld('live').userIds, []);
  assert.equal(ctx.db.getPlayer('user-1'), null);
  // a non-running multiworld is still joinable
  ctx.db.setMultiworld('open', { name: 'open', status: 'setup', userIds: [] });
  const out2 = await handleCommand('register', mk(ctx, { multiworld: 'open' }));
  assert.match(out2, /joined multiworld \*\*open\*\*/);
  assert.deepEqual(ctx.db.getMultiworld('open').userIds, ['user-1']);
});

test('/register cannot join a multiworld that has started (generating/generated); only setup games are open', async () => {
  const yaml = 'name: Alice\ngame: ChecksFinder\nChecksFinder: {}\n';
  const mk = (ctx, options) => makeCtx({
    db: ctx.db, config: ctx.config,
    options,
    attachments: { yaml: { filename: 'a.yaml', size: yaml.length, url: 'u' } },
    download: async () => Buffer.from(yaml),
  });
  const ctx = makeCtx();
  ctx.db.setMultiworld('gen', { name: 'gen', status: 'generated', multidata: '/tmp/x.zip', userIds: [] });
  // explicit multiworld: on a generated game -> rejected, nothing registered/joined
  await assert.rejects(() => handleCommand('register', mk(ctx, { multiworld: 'gen' })), /already in play/);
  assert.deepEqual(ctx.db.getMultiworld('gen').userIds, []);
  assert.equal(ctx.db.getPlayer('user-1'), null);
  // no option with only a generated multiworld existing -> registration is closed outright
  await assert.rejects(() => handleCommand('register', mk(ctx, {})), /Registration is closed/);
  assert.deepEqual(ctx.db.getMultiworld('gen').userIds, []);
  // a game mid-generation is closed too
  ctx.db.setMultiworld('busy', { name: 'busy', status: 'generating', userIds: [] });
  await assert.rejects(() => handleCommand('register', mk(ctx, { multiworld: 'busy' })), /already in play/);
  assert.deepEqual(ctx.db.getMultiworld('busy').userIds, []);
  // a game still in setup remains joinable
  ctx.db.setMultiworld('open', { name: 'open', status: 'setup', userIds: [] });
  const out2 = await handleCommand('register', mk(ctx, { multiworld: 'open' }));
  assert.match(out2, /joined multiworld \*\*open\*\*/);
  assert.deepEqual(ctx.db.getMultiworld('open').userIds, ['user-1']);
});

test('setup-multiworld stores hint_cost from the form and /start applies it on the server console', async () => {
  const ctx = makeCtx({ userId: 'host-1' });
  ctx.db.addHost('host-1');
  ctx.modal = { fields: { name: 'Hint Game', hint_cost: '20' }, files: {} };
  const out = await handleCommand('setup-multiworld', ctx);
  assert.match(out, /hint-game/);
  assert.match(out, /hint cost \*\*20%\*\*/);
  assert.equal(ctx.db.getMultiworld('hint-game').hintCost, 20);

  const startCtx = makeCtx({ db: ctx.db, config: ctx.config, userId: 'host-1' });
  startCtx.db.setPlayer('user-1', { slot: 'Alice', game: 'ChecksFinder' });
  const g = startCtx.db.getMultiworld('hint-game');
  g.userIds = ['user-1'];
  startCtx.db.setMultiworld('hint-game', g);
  const consoleCalls = [];
  startCtx.ap = {
    ...realAp,
    async generateMultiworld() {
      return { multidata: path.join(ctx.config.dataDir, 'x.zip'), spoiler: '/tmp/s.txt', seed: '1', seedNumber: 7, players: ['Alice'], log: '' };
    },
    startMultiworld: () => ({ pid: 123, logFile: '/tmp/log' }),
    waitForPort: async () => true,
    isServerProcessAlive: () => true,
    consoleCommand: async (config, mw, cmd) => { consoleCalls.push(cmd); return { ok: true, replies: ['Set option hint_cost to 20'] }; },
  };
  const startOut = await handleCommand('multiworld', Object.assign(startCtx, { options: { multiworld: 'hint-game', action: 'start' } }));
  assert.deepEqual(consoleCalls, ['option hint_cost 20']);
  assert.match(startOut, /Hint cost: ..20%.. of a check/);
  assert.match(startOut, /Server address: `ap.example.com:[0-9]+`/);
  assert.match(startOut, /Players: Alice/);
});

test('setup-multiworld defaults hint_cost to null and rejects invalid values', async () => {
  const ctx = makeCtx({ userId: 'host-1' });
  ctx.db.addHost('host-1');
  ctx.options = { name: 'plain' };
  const out = await handleCommand('setup-multiworld', ctx);
  assert.doesNotMatch(out, /hint cost/);
  assert.equal(ctx.db.getMultiworld('plain').hintCost, null);

  for (const bad of ['101', '-1', 'abc']) {
    const c = makeCtx({ userId: 'host-1' });
    c.db.addHost('host-1');
    c.modal = { fields: { name: 'g', hint_cost: bad }, files: {} };
    await assert.rejects(() => handleCommand('setup-multiworld', c), /0 and 100/);
  }
});

test('setup-multiworld takes spoilers from the command line (host default, public allowed)', async () => {
  const ctx = makeCtx({ userId: 'host-1' });
  ctx.db.addHost('host-1');
  ctx.options = { name: 'g1' };
  await handleCommand('setup-multiworld', ctx);
  assert.equal(ctx.db.getMultiworld('g1').spoilerAccess, 'host');

  const c2 = makeCtx({ userId: 'host-1' });
  c2.db.addHost('host-1');
  c2.options = { name: 'g2', spoilers: 'public' };
  await handleCommand('setup-multiworld', c2);
  assert.equal(c2.db.getMultiworld('g2').spoilerAccess, 'public');

  const c3 = makeCtx({ userId: 'host-1' });
  c3.db.addHost('host-1');
  c3.options = { name: 'g3', spoilers: 'everyone' };
  await assert.rejects(() => handleCommand('setup-multiworld', c3), /host.*public/);
});

test('upload-apworld validates zip magic and stores the file globally (not per mw)', async () => {
  const ctx = makeCtx();
  const zipBuf = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(100)]);
  ctx.attachments = { file: { filename: 'cool.apworld', size: zipBuf.length, url: 'u' } };
  ctx.download = async () => zipBuf;
  const out = await handleCommand('upload-apworld', ctx);
  assert.match(out, /cool\.apworld/);
  assert.match(out, /every multiworld/);
  assert.ok(fs.existsSync(path.join(ctx.config.dataDir, 'apworlds', 'cool.apworld')));
  assert.equal(fs.existsSync(path.join(ctx.config.dataDir, 'games')), false);

  ctx.attachments = { file: { filename: 'fake.apworld', size: 4, url: 'u' } };
  ctx.download = async () => Buffer.from('nope');
  await assert.rejects(() => handleCommand('upload-apworld', ctx), /not a valid zip/);
});

test('stats renders probe output per player', async () => {
  const ctx = makeCtx();
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'ChecksFinder' });
  ctx.db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: ['user-1'], apworlds: [] });
  ctx.ap = {
    ...realAp,
    async probe() {
      return {
        room: { seed_name: '123', games: ['ChecksFinder'], hint_cost: 5, location_check_points: 1 },
        players: [{ slot: 2, name: 'Alice', game: 'ChecksFinder', checked: [1, 2], checked_names: ['Tile 1', 'Tile 2'], missing_count: 23, total: 25, hint_points: 2, status: 20 }],
        hints: { 2: [] },
      };
    },
  };
  ctx.options = { multiworld: 'g' };
  const out = await handleCommand('stats', ctx);
  assert.match(out, /Alice/);
  assert.match(out, /2\/25 checks \(8%\)/);
  assert.match(out, /playing/);
  assert.match(out, /ap\.example\.com:39001/);
});

test('/stats shows offline for slots with only a text client connected (probe status stays set via the TextOnly socket)', async () => {
  const ctx = makeCtx();
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'ChecksFinder' });
  ctx.db.setPlayer('user-2', { slot: 'Bob', game: 'ChecksFinder' });
  ctx.db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: ['user-1', 'user-2'], apworlds: [] });
  const logDir = realAp.multiworldDir(ctx.config, ctx.db.getMultiworld('g'));
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'server.log'), [
    'Notice (all): Bob (Team #1) playing ChecksFinder has joined.',
    'Notice (all): Alice (Team #1) viewing ChecksFinder has joined.',
    '',
  ].join('\n'));
  ctx.ap = {
    ...realAp,
    async probe() {
      return {
        room: { seed_name: '123', games: ['ChecksFinder'] },
        players: [
          { slot: 1, name: 'Bob', game: 'ChecksFinder', checked: [], total: 25, hint_points: 0, status: 20 },
          { slot: 2, name: 'Alice', game: 'ChecksFinder', checked: [], total: 25, hint_points: 0, status: 5 },
        ],
        hints: {},
      };
    },
  };
  ctx.options = { multiworld: 'g' };
  const out = await handleCommand('stats', ctx);
  assert.match(out, /\*\*Bob\*\* \(ChecksFinder\): 0\/25 checks \(0%\), playing/);
  assert.match(out, /\*\*Alice\*\* \(ChecksFinder\): 0\/25 checks \(0%\), offline/);
});

test('/stats view: multiworld aggregates gamewide numbers', async () => {
  const ctx = makeCtx();
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'ChecksFinder' });
  ctx.db.setPlayer('user-2', { slot: 'Bob', game: 'ChecksFinder' });
  ctx.db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: ['user-1', 'user-2'], apworlds: [] });
  ctx.ap = {
    ...realAp,
    async probe() {
      return {
        room: { seed_name: '42', games: ['ChecksFinder'], hint_cost: 5, location_check_points: 1 },
        players: [
          { slot: 1, name: 'Bob', game: 'ChecksFinder', checked: [5], checked_names: [], missing_count: 24, total: 25, hint_points: 1, status: 30 },
          { slot: 2, name: 'Alice', game: 'ChecksFinder', checked: [1, 2], checked_names: [], missing_count: 23, total: 25, hint_points: 0, status: 20 },
        ],
        hints: { 2: [{ item: 'Map Bombs', location: 'Tile 3', finding_player_name: 'Alice', found: false }] },
      };
    },
  };
  ctx.options = { view: 'multiworld' };
  const out = await handleCommand('stats', ctx);
  assert.match(out, /3\/50\*\* \(6%\)/);
  assert.match(out, /completed \(goal\): 1/);
  assert.match(out, /Hints: 1 created, 0 found/);
});

test('hints shows only the player hints and respects HINTS_ENABLED', async () => {
  const ctx = makeCtx();
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'ChecksFinder' });
  ctx.db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: ['user-1'], apworlds: [] });
  ctx.ap = {
    ...realAp,
    async probe() {
      return {
        room: {},
        players: [{ slot: 2, name: 'Alice', game: 'ChecksFinder', checked: [], missing_count: 25, total: 25, hint_points: 0, status: 20 }],
        hints: { 2: [{ item: 'Map Bombs', location: 'Tile 3', finding_player_name: 'Alice', found: true, entrance: '' }] },
      };
    },
  };
  const out = await handleCommand('hints', ctx);
  assert.match(out, /Map Bombs/);
  assert.match(out, /Tile 3/);

  const noHints = makeCtx({ config: { ...ctx.config, hintsEnabled: false }, db: ctx.db });
  await assert.rejects(() => handleCommand('hints', noHints), /disabled/);
});

test('hints resolves the player slot before probing hints mode (daemon requires --slot)', async () => {
  const ctx = makeCtx();
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'ChecksFinder' });
  ctx.db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: ['user-1'], apworlds: [] });
  const calls = [];
  ctx.ap = {
    ...realAp,
    async probe(config, mw, mode, slot) {
      calls.push({ mode, slot });
      if (mode === 'hints' && slot == null) throw new Error('--slot is required in hints mode');
      return {
        room: {},
        players: [{ slot: 2, name: 'Alice', game: 'ChecksFinder', checked: [], missing_count: 25, total: 25, hint_points: 0, status: 20 }],
        hints: mode === 'hints' ? { 2: [{ item: 'Map Bombs', location: 'Tile 3', finding_player_name: 'Bob', found: false, entrance: '' }] } : {},
      };
    },
  };
  const out = await handleCommand('hints', ctx);
  assert.match(out, /Map Bombs/);
  assert.deepEqual(calls.map((c) => c.mode), ['stats', 'hints']);
  assert.equal(calls[1].slot, 2);
});

test('/hints slot: <name> picks that registered slot instead of the first world', async () => {
  const ctx = makeCtx();
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'ChecksFinder' });
  ctx.db.setPlayer('user-1', { slot: 'AliceHK', game: 'HollowKnight' });
  ctx.db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: ['user-1'], apworlds: [] });
  const calls = [];
  ctx.ap = {
    ...realAp,
    async probe(config, mw, mode, slot) {
      calls.push({ mode, slot });
      return {
        room: {},
        players: [
          { slot: 2, name: 'Alice', game: 'ChecksFinder', checked: [], missing_count: 25, total: 25, hint_points: 0, status: 20 },
          { slot: 3, name: 'AliceHK', game: 'HollowKnight', checked: [], missing_count: 46, total: 46, hint_points: 0, status: 20 },
        ],
        hints: { 3: [{ item: 'Mothwing Cloak', location: 'Fungal Wastes lever', finding_player_name: 'Bob', found: false, entrance: '' }] },
      };
    },
  };
  // default: first world
  let out = await handleCommand('hints', ctx);
  assert.match(out, /\*\*Alice\*\*/);
  assert.doesNotMatch(out, /Mothwing Cloak/);
  // slot: picks the other one
  ctx.options = { slot: 'AliceHK' };
  out = await handleCommand('hints', ctx);
  assert.match(out, /Hints for AliceHK/);
  assert.match(out, /Mothwing Cloak/);
  assert.equal(calls.at(-1).slot, 3);
  // unknown slot -> error listing your slots
  ctx.options = { slot: 'Nope' };
  await assert.rejects(() => handleCommand('hints', ctx), /no world\/slot named "Nope".*Alice, AliceHK/);
});

test('/received slot: <name> lists only that slot\'s items', async () => {
  const ctx = makeCtx();
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'ChecksFinder' });
  ctx.db.setPlayer('user-1', { slot: 'AliceHK', game: 'HollowKnight' });
  ctx.db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: ['user-1'] });
  const logDir = realAp.multiworldDir(ctx.config, ctx.db.getMultiworld('g'));
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'server.log'), [
    '[MultiServer at 2026-01-02 03:04:05,678]: (Team #1) Bob sent Map Bombs to Alice (Tile 3)',
    '[MultiServer at 2026-01-02 03:05:00,000]: (Team #1) Bob sent Mantis Claw to AliceHK (Crossroads bench)',
    '',
  ].join('\n'));
  ctx.options = { multiworld: 'g', scope: 'all' };
  let out = await handleCommand('received', ctx);
  assert.match(out, /Map Bombs/);
  assert.match(out, /Mantis Claw/);
  assert.match(out, /your slots \(Alice, AliceHK\)/);
  ctx.options = { multiworld: 'g', scope: 'all', slot: 'AliceHK' };
  out = await handleCommand('received', ctx);
  assert.match(out, /Mantis Claw/);
  assert.doesNotMatch(out, /Map Bombs/);
  assert.match(out, /your slots \(AliceHK\)/);
});

test('command without multiworld option and several non-running multiworlds picks one instead of crashing', async () => {
  const ctx = makeCtx();
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'ChecksFinder' });
  ctx.db.setMultiworld('g1', { name: 'g1', status: 'stopped', userIds: ['user-1'] });
  ctx.db.setMultiworld('g2', { name: 'g2', status: 'setup', userIds: ['user-1'] });
  await assert.rejects(() => handleCommand('received', ctx), /not running/);
});

test('stats on a non-running game fails with a clear message', async () => {
  const ctx = makeCtx();
  ctx.db.setMultiworld('g', { name: 'g', status: 'setup', userIds: [], apworlds: [] });
  ctx.options = { multiworld: 'g' };
  await assert.rejects(() => handleCommand('stats', ctx), /not running/);
});

test('/stats bootstraps the probe from registered/staged slots when nobody is joined to the multiworld', async () => {
  // player registered, but never joined the multiworld (userIds empty)
  const ctx = makeCtx();
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'ChecksFinder' });
  ctx.db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: [], apworlds: [] });
  const seen = [];
  ctx.ap = {
    ...realAp,
    async probe(config, mw, mode, slot, timeout, slots) {
      seen.push(slots);
      return {
        room: { seed_name: '123', games: ['ChecksFinder'] },
        players: [{ slot: 2, name: 'Alice', game: 'ChecksFinder', checked: [], total: 25, hint_points: 0, status: 20 }],
        hints: {},
      };
    },
  };
  ctx.options = { multiworld: 'g' };
  const out = await handleCommand('stats', ctx);
  assert.match(out, /Alice/);
  assert.deepEqual(seen[0], ['Alice'], 'probe gets the registered slot even though nobody joined');

  // no registered players at all: fall back to the slots staged at generation time
  const ctx2 = makeCtx();
  ctx2.db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: [], apworlds: [] });
  const playersDir = path.join(realAp.multiworldDir(ctx2.config, ctx2.db.getMultiworld('g')), 'Players');
  fs.mkdirSync(playersDir, { recursive: true });
  fs.writeFileSync(path.join(playersDir, 'Carol.yaml'), 'name: Carol\n');
  const seen2 = [];
  ctx2.ap = {
    ...realAp,
    async probe(config, mw, mode, slot, timeout, slots) {
      seen2.push(slots);
      return { room: { games: [] }, players: [], hints: {} };
    },
  };
  ctx2.options = { multiworld: 'g' };
  const out2 = await handleCommand('stats', ctx2);
  assert.match(out2, /No player slots found/);
  assert.deepEqual(seen2[0], ['Carol'], 'probe falls back to the generation-staged slots');
});

test('status lists active games by default, finished via scope, everything via all', async () => {
  const ctx = makeCtx();
  ctx.db.setMultiworld('live', { name: 'live', status: 'running', port: 39001, userIds: [] });
  ctx.db.setMultiworld('ready', { name: 'ready', status: 'generated', userIds: [] });
  ctx.db.setMultiworld('old', { name: 'old', status: 'stopped', userIds: [] });

  let out = await handleCommand('status', ctx);
  assert.match(out, /Active multiworlds/);
  assert.match(out, /\*\*live\*\*/);
  assert.match(out, /\*\*ready\*\*/);
  assert.doesNotMatch(out, /\*\*old\*\*/);

  ctx.options = { scope: 'finished' };
  out = await handleCommand('status', ctx);
  assert.match(out, /Finished multiworlds/);
  assert.match(out, /\*\*old\*\*/);
  assert.doesNotMatch(out, /\*\*live\*\*/);

  ctx.options = { scope: 'all' };
  out = await handleCommand('status', ctx);
  assert.match(out, /\*\*live\*\*/);
  assert.match(out, /\*\*old\*\*/);

  ctx.options = { multiworld: 'old' };
  out = await handleCommand('status', ctx);
  assert.match(out, /\*\*old\*\*/);
  assert.doesNotMatch(out, /\*\*live\*\*/);
});

test('status shows the Archipelago version players must match', async () => {
  const ctx = makeCtx({ config: { ...makeConfig(), apVersion: '0.6.9' } });
  ctx.db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: [] });
  const out = await handleCommand('status', ctx);
  assert.match(out, /Archipelago version: 0\.6\.9/);
});

test('status with no games explains how to create one', async () => {
  const ctx = makeCtx();
  const out = await handleCommand('status', ctx);
  assert.match(out, /No multiworlds yet/);
  assert.match(out, /\/setup-multiworld/);
});

test('/multiworld action: delete stops a running server, removes the db entry and files', async () => {
  const ctx = makeCtx({ userId: 'host-1' });
  ctx.db.addHost('host-1');
  ctx.db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: [], pid: 12345 });
  const dir = realAp.multiworldDir(ctx.config, { name: 'g' });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'server.log'), 'log');
  let stopped = false;
  ctx.ap = { ...realAp, stopMultiworld: () => { stopped = true; return true; }, isServerProcessAlive: () => true };
  ctx.options = { multiworld: 'g' };
  const out = await handleCommand('multiworld', Object.assign(ctx, { options: { ...ctx.options, action: 'delete' } }));
  assert.match(out, /Deleted multiworld \*\*g\*\*/);
  assert.equal(stopped, true);
  assert.equal(ctx.db.getMultiworld('g'), null);
  assert.equal(fs.existsSync(dir), false);
});

test('/multiworld action: delete does not touch a stopped game server but still removes it', async () => {
  const ctx = makeCtx({ userId: 'host-1' });
  ctx.db.setMultiworld('g', { name: 'g', status: 'stopped', userIds: [] });
  let stopped = false;
  ctx.ap = { ...realAp, stopMultiworld: () => { stopped = true; return true; } };
  ctx.options = { multiworld: 'g' };
  const out = await handleCommand('multiworld', Object.assign(ctx, { options: { ...ctx.options, action: 'delete' } }));
  assert.match(out, /Deleted multiworld/);
  assert.equal(stopped, false);
  assert.equal(ctx.db.getMultiworld('g'), null);
});

test('/multiworld action: delete on an unknown multiworld fails clearly', async () => {
  const ctx = makeCtx();
  ctx.options = { multiworld: 'nope' };
  await assert.rejects(() => handleCommand('multiworld', Object.assign(ctx, { options: { ...ctx.options, action: 'delete' } })), /Unknown multiworld/);
});

test('received reads item sends from the server log (what/who/when); new by default, all with scope: all', async () => {
  const ctx = makeCtx();
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'ChecksFinder' });
  ctx.db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: ['user-1'] });
  const logDir = realAp.multiworldDir(ctx.config, ctx.db.getMultiworld('g'));
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'server.log'), [
    '[MultiServer at 2026-01-02 03:04:05,678]: (Team #1) Bob sent Map Bombs to Alice (Tile 3)',
    '[MultiServer at 2026-01-02 03:05:00,000]: (Team #1) Bob sent Progressive Sword to Alice (Tile 4)',
    '[MultiServer at 2026-01-02 03:05:01,000]: (Team #1) Alice sent Map Bombs to Bob (Tile 9)',
    '[2026-01-02 03:06:00] (Team #1) Bob sent Bow to Alice (Tile 5)',
    '(Team #1) Bob sent Potion to Alice (Tile 6)',
    '',
  ].join('\n'));
  ctx.options = { multiworld: 'g' };
  let out = await handleCommand('received', ctx);
  assert.match(out, /Map Bombs/);
  assert.match(out, /Progressive Sword/);
  assert.match(out, /Bow/);
  assert.match(out, /Potion/);
  assert.match(out, /from \*\*Bob\*\*/); // by who
  assert.match(out, /2026-01-02 03:04:05,678/); // when, from the log timestamp
  assert.doesNotMatch(out, /Tile 9/); // items sent BY Alice are not hers
  assert.equal(ctx.db.getPreference('user-1').lastReceivedIndex.g, 4);

  out = await handleCommand('received', ctx); // nothing new since last check
  assert.match(out, /Nothing new/);

  ctx.options = { multiworld: 'g', scope: 'all' };
  out = await handleCommand('received', ctx);
  assert.match(out, /full list \(4\)/);
  assert.match(out, /Map Bombs/);

  // requires registration
  await assert.rejects(
    () => handleCommand('received', makeCtx({ userId: 'user-2', db: ctx.db, config: ctx.config, options: { multiworld: 'g' } })),
    /register/,
  );
  // requires a running game
  ctx.db.getMultiworld('g').status = 'stopped';
  ctx.db.setMultiworld('g', ctx.db.getMultiworld('g'));
  await assert.rejects(() => handleCommand('received', ctx), /not running/);
});

test('/block blocked: yes|no toggles the global blocked preference and /profile shows it', async () => {
  const ctx = makeCtx();
  let out = await handleCommand('profile', ctx);
  assert.match(out, /Blocked \(DM when someone sends you an item\): \*\*no \(default\)\*\*/);
  ctx.options = { blocked: 'yes' };
  out = await handleCommand('block', ctx);
  assert.match(out, /blocked/);
  assert.equal(ctx.db.getPreference('user-1').blocked, true);
  ctx.options = {};
  out = await handleCommand('profile', ctx);
  assert.match(out, /Blocked.*all your slots in every multiworld/);
  ctx.options = { blocked: 'no' };
  out = await handleCommand('block', ctx);
  assert.match(out, /unblocked/);
  assert.equal(ctx.db.getPreference('user-1').blocked, false);
  ctx.options = { blocked: 'maybe' };
  await assert.rejects(() => handleCommand('block', ctx), /blocked must be/);
});

test('/block blocked: yes multiworld: <name> slot: <slot> sets per-slot entries only', async () => {
  const ctx = makeCtx();
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'G' });
  ctx.db.setPlayer('user-1', { slot: 'Alice2', game: 'H' });
  ctx.db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: ['user-1'] });
  ctx.db.setMultiworld('h', { name: 'h', status: 'setup', userIds: ['user-1'] });

  // not in the multiworld -> error
  ctx.db.setMultiworld('other', { name: 'other', status: 'setup', userIds: [] });
  ctx.options = { blocked: 'yes', multiworld: 'other' };
  await assert.rejects(() => handleCommand('block', ctx), /not in multiworld/);

  // unknown slot -> error
  ctx.options = { blocked: 'yes', multiworld: 'g', slot: 'Nope' };
  await assert.rejects(() => handleCommand('block', ctx), /no world\/slot named "Nope"/);

  // one slot in one multiworld
  ctx.options = { blocked: 'yes', multiworld: 'g', slot: 'Alice2' };
  let out = await handleCommand('block', ctx);
  assert.match(out, /slot \*\*Alice2\*\* in multiworld \*\*g\*\*/);
  assert.deepEqual(ctx.db.getPreference('user-1').blockedSlots, { g: ['Alice2'] });
  assert.equal(ctx.db.getPreference('user-1').blocked, undefined);

  // whole multiworld (all my slots there)
  ctx.options = { blocked: 'yes', multiworld: 'h' };
  out = await handleCommand('block', ctx);
  assert.deepEqual(ctx.db.getPreference('user-1').blockedSlots, { g: ['Alice2'], h: ['Alice', 'Alice2'] });

  // unblock one slot
  ctx.options = { blocked: 'no', multiworld: 'g', slot: 'Alice2' };
  out = await handleCommand('block', ctx);
  assert.deepEqual(ctx.db.getPreference('user-1').blockedSlots, { h: ['Alice', 'Alice2'] });

  // profile shows the per-multiworld summary
  ctx.options = {};
  out = await handleCommand('profile', ctx);
  assert.match(out, /\*\*h\*\*: Alice, Alice2/);
});

test('/block blocked: yes snapshots the received cursor so only items sent from now on are DM\'d', async () => {
  const ctx = makeCtx();
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'ChecksFinder' });
  ctx.db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: ['user-1'] });
  const logDir = realAp.multiworldDir(ctx.config, ctx.db.getMultiworld('g'));
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'server.log'), [
    '[MultiServer at 2026-01-02 03:04:05,678]: (Team #1) Bob sent Map Bombs to Alice (Tile 3)',
    '[MultiServer at 2026-01-02 03:05:00,000]: (Team #1) Bob sent Key to Alice (Tile 4)',
    '[MultiServer at 2026-01-02 03:06:00,000]: (Team #1) Alice sent Potion to Bob (Tile 9)',
    '',
  ].join('\n'));
  ctx.options = { blocked: 'yes' };
  const out = await handleCommand('block', ctx);
  assert.match(out, /from now on/);
  assert.equal(ctx.db.getPreference('user-1').blocked, true);
  // everything already sent to Alice is marked seen (sends BY Alice don't count)
  assert.equal(ctx.db.getPreference('user-1').lastReceivedIndex.g, 2);
});

test('players shows the blocked marker for blocked users', async () => {
  const ctx = makeCtx();
  ctx.db.setPlayer('u1', { slot: 'Alice', game: 'ChecksFinder' });
  ctx.db.setPlayer('u2', { slot: 'Bob', game: 'ChecksFinder' });
  ctx.db.setPreference('u2', 'blocked', true);
  let out = await handleCommand('players', ctx);
  assert.match(out, /<@u1> — \*\*Alice\*\* \(ChecksFinder\)\n/);
  assert.match(out, /<@u2> — \*\*Bob\*\* \(ChecksFinder\) 🔒 blocked/);

  ctx.db.setMultiworld('g', { name: 'g', status: 'setup', userIds: ['u1', 'u2'] });
  ctx.options = { multiworld: 'g' };
  out = await handleCommand('players', ctx);
  assert.match(out, /<@u1> — slot \*\*Alice\*\* \(ChecksFinder\)\n/);
  assert.match(out, /<@u2> — slot \*\*Bob\*\* \(ChecksFinder\) 🔒 blocked/);
});

test('app-admin modal sets guilds, log channel and hosts (persisted + applied to config)', async () => {
  assert.equal(PERMISSIONS['app-admin'], 'owner');
  const ctx = makeCtx({ userId: 'owner-1' });
  ctx.modal = { fields: { guilds: '111, 222', log_channel: '333', hosts: '<@444>, 555' }, files: {} };
  const out = await handleCommand('app-admin', ctx);
  assert.deepEqual(ctx.db.getSettings(), { guildIds: ['111', '222'], logChannelId: '333' });
  assert.deepEqual(ctx.config.discordGuildIds, ['111', '222']);
  assert.equal(ctx.config.logChannelId, '333');
  assert.deepEqual(ctx.db.data.hosts, ['444', '555']);
  assert.match(out, /111, 222/);
  assert.match(out, /<#333>/);
  assert.match(out, /<@444>, <@555>/);

  // fields are pre-filled, so submitted = new value: removing one entry keeps
  // the others, and an empty field clears it entirely
  ctx.modal = { fields: { guilds: '222', log_channel: '333', hosts: '<@555>' }, files: {} };
  await handleCommand('app-admin', ctx);
  assert.deepEqual(ctx.db.getSettings(), { guildIds: ['222'], logChannelId: '333' });
  assert.deepEqual(ctx.db.data.hosts, ['555']);

  ctx.modal = { fields: { guilds: '', log_channel: '', hosts: '' }, files: {} };
  await handleCommand('app-admin', ctx);
  assert.deepEqual(ctx.db.getSettings(), { guildIds: [], logChannelId: null });
  assert.deepEqual(ctx.db.data.hosts, []);
});

test('appAdminModal pre-fills fields with current values', () => {
  const ctx = makeCtx({ userId: 'owner-1' });
  ctx.db.setSettings({ guildIds: ['111', '222'], logChannelId: '333' });
  ctx.db.setHosts(['444', '555']);
  ctx.config.discordGuildIds = ['111', '222'];
  ctx.config.logChannelId = '333';
  const modal = appAdminModal({ config: ctx.config, db: ctx.db });
  const json = modal.toJSON();
  const values = {};
  for (const comp of json.components) {
    const input = comp.component;
    if (input?.custom_id) values[input.custom_id] = input.value;
  }
  assert.equal(values.guilds, '111, 222');
  assert.equal(values.log_channel, '333');
  assert.equal(values.hosts, '<@444>, <@555>');
  // empty current values -> no pre-fill (Discord rejects empty setValue)
  const empty = appAdminModal({ config: { discordGuildIds: [], logChannelId: null }, db: ctx.db });
  ctx.db.setHosts([]);
  const json2 = appAdminModal({ config: { discordGuildIds: [], logChannelId: null }, db: ctx.db }).toJSON();
  for (const comp of json2.components) {
    const input = comp.component;
    if (input?.custom_id) assert.equal(input.value, undefined);
  }
  assert.ok(modal);
  assert.ok(empty);
});

test('app-admin rejects malformed IDs', async () => {
  const ctx = makeCtx({ userId: 'owner-1' });
  ctx.modal = { fields: { guilds: 'not-an-id' }, files: {} };
  await assert.rejects(() => handleCommand('app-admin', ctx), /guild IDs/);
  ctx.modal = { fields: { log_channel: 'abc' }, files: {} };
  await assert.rejects(() => handleCommand('app-admin', ctx), /channel ID/);
  ctx.modal = { fields: { hosts: 'nobody' }, files: {} };
  await assert.rejects(() => handleCommand('app-admin', ctx), /not a user mention or ID/);
});

test('command payloads: app-admin is user-install/DM-only globally and never in guild sets', () => {
  const global = globalCommandPayload(COMMAND_DEFINITIONS);
  assert.ok(global.length >= 15);
  for (const def of global) {
    if (def.name === 'app-admin') {
      assert.deepEqual(def.integration_types, [1], 'app-admin: user install only');
      assert.deepEqual(def.contexts, [1, 2], 'app-admin: DM contexts only, never guilds');
    } else {
      assert.deepEqual(def.integration_types, [0, 1]);
      assert.deepEqual(def.contexts, [0, 1, 2]);
    }
  }
  const guild = guildCommandPayload(COMMAND_DEFINITIONS);
  assert.ok(!guild.some((d) => d.name === 'app-admin'), 'app-admin is not pushed to guilds');
  for (const def of guild) {
    assert.deepEqual(def.integration_types, [0]);
    assert.deepEqual(def.contexts, [0]);
  }
});

test('form commands take no inline options and always open a modal', () => {
  const byName = Object.fromEntries(COMMAND_DEFINITIONS.map((d) => [d.name, d]));
  const expectedModal = {
    register: MODAL_REGISTER,
    'upload-apworld': MODAL_UPLOAD_APWORLD,
    'setup-multiworld': MODAL_SETUP_MULTIWORLD,
    'app-admin': MODAL_APP_ADMIN,
    manage: MODAL_MANAGE,
  };
  for (const [name, customId] of Object.entries(expectedModal)) {
    assert.ok(ALWAYS_MODAL[name], `${name} is always-modal`);
    // form commands take no required inline options (register's optional game: is the exception)
    const inlineOpts = (byName[name].options || []).filter((o) => o.required);
    assert.deepEqual(inlineOpts, [], `${name} has no required inline options`);
    assert.equal(ALWAYS_MODAL[name]().toJSON().custom_id, customId);
  }
  assert.deepEqual(byName.register.options.map((o) => o.name), ['multiworld']);
  // required options must precede optional ones (Discord validation rule)
  for (const def of COMMAND_DEFINITIONS) {
    const opts = def.options || [];
    const firstOptional = opts.findIndex((o) => !o.required);
    if (firstOptional !== -1) {
      assert.ok(opts.slice(firstOptional).every((o) => !o.required), `${def.name}: required option after optional`);
    }
  }
});

test('modal builders produce file-upload (type 19) and text (type 4) components inside labels', () => {
  const reg = registerModal().toJSON();
  assert.equal(reg.custom_id, 'bridge_register');
  const fileComp = reg.components.find((c) => c.component.type === 19);
  assert.ok(fileComp, 'register modal has a file upload component');
  assert.equal(fileComp.component.custom_id, 'yaml');
  assert.ok(reg.components.some((c) => c.component.type === 4 && c.component.custom_id === 'name'));

  const up = uploadApworldModal().toJSON();
  assert.equal(up.custom_id, 'bridge_upload_apworld');
  assert.ok(up.components.some((c) => c.component.type === 19 && c.component.custom_id === 'file'));
  assert.ok(up.components.every((c) => c.component.type === 19), 'apworld upload has no game field — apworlds are global');

  const setup = setupGameModal().toJSON();
  assert.equal(setup.custom_id, 'bridge_setup_multiworld');
  assert.ok(setup.components.some((c) => c.component.type === 4 && c.component.custom_id === 'name'));
  assert.ok(setup.components.some((c) => c.component.type === 4 && c.component.custom_id === 'password'));
  assert.ok(setup.components.some((c) => c.component.type === 4 && c.component.custom_id === 'admin_password'));
  assert.ok(setup.components.some((c) => c.component.type === 4 && c.component.custom_id === 'seed'));
  assert.ok(setup.components.some((c) => c.component.type === 4 && c.component.custom_id === 'hint_cost'));
  assert.ok(!setup.components.some((c) => c.component.custom_id === 'spoilers'), 'spoilers moved to the command line');
  assert.ok(setup.components.length <= 5, 'modal stays within Discord\'s 5-field limit');

  const admin = appAdminModal().toJSON();
  assert.equal(admin.custom_id, 'bridge_app_admin');
  for (const id of ['guilds', 'log_channel', 'hosts']) {
    assert.ok(admin.components.some((c) => c.component.type === 4 && c.component.custom_id === id), `app-admin modal has ${id}`);
  }

  const pl = manageModal().toJSON();
  assert.equal(pl.custom_id, 'bridge_manage');
  for (const id of ['player', 'argument', 'amount', 'multiworld']) {
    assert.ok(pl.components.some((c) => c.component.type === 4 && c.component.custom_id === id), `player modal has text field ${id}`);
  }
  const actSel0 = pl.components.find((c) => c.component.custom_id === 'action');
  assert.equal(actSel0.component.type, 3); // action is always a dropdown of the fixed actions
  assert.deepEqual(actSel0.component.options.map((o) => o.value), ['release', 'collect', 'alias', 'hint', 'send', 'send-location']);

  // with multiworlds/players present, those fields are dropdowns too (select, type 3)
  const db2 = new Store(path.join(makeConfig().dataDir, 'db.json'));
  db2.setMultiworld('alpha', { name: 'alpha', status: 'setup', userIds: [] });
  db2.setMultiworld('beta', { name: 'beta', status: 'running', userIds: [] });
  db2.setPlayer('u1', { slot: 'Alice', game: 'Minecraft' });
  db2.setPlayer('u2', { slot: 'Bob', game: 'ChecksFinder' });
  const pl2 = manageModal({ db: db2 }).toJSON();
  const mwSel = pl2.components.find((c) => c.component.custom_id === 'multiworld');
  assert.equal(mwSel.component.type, 3);
  assert.deepEqual(mwSel.component.options.map((o) => o.value), ['alpha', 'beta']);
  assert.equal(mwSel.component.required, false);
  const playerSel = pl2.components.find((c) => c.component.custom_id === 'player');
  assert.equal(playerSel.component.type, 3);
  assert.deepEqual(playerSel.component.options.map((o) => o.value), ['Alice', 'Bob']);
});

test('command names avoid the built-in /me and include commands + help', () => {
  const names = COMMAND_DEFINITIONS.map((d) => d.name);
  assert.ok(names.includes('profile'));
  assert.ok(names.includes('commands'));
  assert.ok(names.includes('help'));
  assert.ok(!names.includes('me'));
  assert.ok(!names.includes('whoami'));
});

test('profile shows role/registration and sets the private-responses preference', async () => {
  const ctx = makeCtx({ userId: 'user-1' });
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'ChecksFinder' });
  let out = await handleCommand('profile', ctx);
  assert.match(out, /Role: \*\*player\*\*/);
  assert.match(out, /Alice/);
  assert.match(out, /public/);

  ctx.options = { responses: 'private' };
  out = await handleCommand('profile', ctx);
  assert.match(out, /private \(only you can see them\)/);
  assert.equal(ctx.db.getPreference('user-1').privateResponses, true);

  ctx.options = { responses: 'public' };
  await handleCommand('profile', ctx);
  assert.equal(ctx.db.getPreference('user-1').privateResponses, false);

  ctx.options = { responses: 'banana' };
  await assert.rejects(() => handleCommand('profile', ctx), /private.*public/);
});

test('setup-multiworld modal stores name/password/seed; /start generates then runs', async () => {
  const ctx = makeCtx({ userId: 'host-1' });
  ctx.db.addHost('host-1');
  ctx.modal = { fields: { name: 'Modal Game', password: 'pw', seed: '424242' }, files: {} };
  const out = await handleCommand('setup-multiworld', ctx);
  assert.match(out, /modal-game/);
  assert.match(out, /\/start/);
  assert.equal(ctx.db.getMultiworld('modal-game').password, 'pw');
  assert.equal(ctx.db.getMultiworld('modal-game').requestedSeed, '424242');

  const startCtx = makeCtx({ db: ctx.db, config: ctx.config, userId: 'host-1' });
  startCtx.db.setPlayer('user-1', { slot: 'Alice', game: 'ChecksFinder' });
  const g = startCtx.db.getMultiworld('modal-game');
  g.userIds = ['user-1'];
  startCtx.db.setMultiworld('modal-game', g);
  let generatedWith;
  startCtx.ap = {
    ...realAp,
    async generateMultiworld(c, d, mw, seed) {
      generatedWith = seed;
      return { multidata: path.join(ctx.config.dataDir, 'x.zip'), spoiler: '/tmp/s.txt', seed: '1', seedNumber: Number(seed), players: ['Alice'], log: '' };
    },
    startMultiworld: () => ({ pid: 123, logFile: '/tmp/log' }),
    waitForPort: async () => true,
    isServerProcessAlive: () => true,
  };
  startCtx.options = { game: 'modal-game' };
  const startOut = await handleCommand('multiworld', Object.assign(startCtx, { options: { ...startCtx.options, action: 'start' } }));
  assert.equal(generatedWith, 424242);
  assert.match(startOut, /Server address: `ap.example.com:[0-9]+`/);
  assert.match(startOut, /Players: Alice/);
  assert.equal(startCtx.db.getMultiworld('modal-game').status, 'running');
  assert.equal(startCtx.db.getMultiworld('modal-game').seedNumber, 424242);

  await assert.rejects(() => handleCommand('multiworld', Object.assign(startCtx, { options: { ...startCtx.options, action: 'start' } })), /already running/);
});

test('setup-multiworld rejects a non-integer seed in the form', async () => {
  const ctx = makeCtx({ userId: 'host-1' });
  ctx.db.addHost('host-1');
  ctx.modal = { fields: { name: 'g', password: '', seed: 'abc' }, files: {} };
  await assert.rejects(() => handleCommand('setup-multiworld', ctx), /integer/);
});

test('/multiworld action: start reuses an existing generation', async () => {
  const ctx = makeCtx({ userId: 'host-1' });
  const zip = path.join(ctx.config.dataDir, 'x.zip');
  fs.writeFileSync(zip, 'PK');
  ctx.db.setMultiworld('g', { name: 'g', status: 'generated', multidata: zip, seed: '1', seedNumber: 5, userIds: [] });
  let genCalled = false;
  ctx.ap = {
    ...realAp,
    generateMultiworld: async () => { genCalled = true; throw new Error('should not be called'); },
    startMultiworld: () => ({ pid: 1, logFile: '/tmp/l' }),
    waitForPort: async () => true,
    isServerProcessAlive: () => true,
  };
  ctx.options = { multiworld: 'g' };
  const out = await handleCommand('multiworld', Object.assign(ctx, { options: { ...ctx.options, action: 'start' } }));
  assert.equal(genCalled, false);
  assert.match(out, /Server address: `ap.example.com:[0-9]+`/);
  assert.doesNotMatch(out, /Generated multiworld/);
});

test('/multiworld action: start with a bad stored seed fails clearly and stays in setup', async () => {
  const ctx = makeCtx({ userId: 'host-1' });
  ctx.db.setMultiworld('g', { name: 'g', status: 'setup', userIds: [], requestedSeed: 'abc' });
  ctx.options = { multiworld: 'g' };
  await assert.rejects(() => handleCommand('multiworld', Object.assign(ctx, { options: { ...ctx.options, action: 'start' } })), /integer/);
  assert.equal(ctx.db.getMultiworld('g').status, 'setup');
});

test('/multiworld action: start posts each member their per-player file from the generated zip (e.g. Minecraft .apmc)', async () => {
  const ctx = makeCtx({ userId: 'host-1' });
  ctx.db.addHost('host-1');
  const zip = path.join(ctx.config.dataDir, 'AP_9.zip');
  fs.writeFileSync(zip, buildZip([
    { name: 'AP_9_P1_Alice.apmc', data: Buffer.from('alice-apmc'), deflate: true },
    { name: 'AP_9_Spoiler.txt', data: Buffer.from('spoiler') },
    { name: 'data/multidata', data: Buffer.from('m') },
  ]));
  ctx.db.setMultiworld('g', { name: 'g', status: 'setup', userIds: ['user-1'] });
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'Minecraft' });
  const posts = [];
  const url = 'https://cdn.discordapp.com/attachments/1/2/AP_9_P1_Alice.apmc';
  ctx.postToChannel = async (text, files) => {
    posts.push({ text, files });
    return { attachments: new Map(files.map((f) => ['k', { name: f.name, url: url.replace(/AP_9_P1_Alice/, f.name.replace(/\.apmc$/, '')) }])) };
  };
  ctx.ap = {
    ...realAp,
    generateMultiworld: async () => ({ multidata: zip, spoiler: '/tmp/s.txt', seed: '9', seedNumber: 9, players: ['Alice'], log: '' }),
    startMultiworld: () => ({ pid: 1, logFile: '/tmp/l' }),
    waitForPort: async () => true,
    isServerProcessAlive: () => false,
  };
  ctx.options = { multiworld: 'g' };
  const out = await handleCommand('multiworld', Object.assign(ctx, { options: { ...ctx.options, action: 'start' } }));
  assert.match(out, /Player files posted in this channel/);
  assert.ok(out.includes(url), 'start reply should link the dumped file');
  assert.equal(posts.length, 1);
  assert.match(posts[0].text, /Player files for multiworld \*\*g\*\*/);
  assert.match(posts[0].text, /<@user-1>/);
  assert.equal(posts[0].files.length, 1); // spoiler txt is not posted
  assert.equal(posts[0].files[0].name, 'AP_9_P1_Alice.apmc');
  assert.equal(posts[0].files[0].attachment.toString(), 'alice-apmc');
});

test('/multiworld action: start with a zip that has no player files (or a broken zip) does not fail or post', async () => {
  const ctx = makeCtx({ userId: 'host-1' });
  ctx.db.addHost('host-1');
  const zip = path.join(ctx.config.dataDir, 'AP_1.zip');
  fs.writeFileSync(zip, buildZip([{ name: 'data/multidata', data: Buffer.from('m') }]));
  ctx.db.setMultiworld('g', { name: 'g', status: 'setup', userIds: ['user-1'] });
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'ChecksFinder' });
  const posts = [];
  ctx.postToChannel = async (...a) => { posts.push(a); };
  ctx.ap = {
    ...realAp,
    generateMultiworld: async () => ({ multidata: zip, spoiler: '/tmp/s', seed: '1', seedNumber: 1, players: ['Alice'], log: '' }),
    startMultiworld: () => ({ pid: 1, logFile: '/tmp/l' }),
    waitForPort: async () => true,
    isServerProcessAlive: () => false,
  };
  ctx.options = { multiworld: 'g' };
  const out = await handleCommand('multiworld', Object.assign(ctx, { options: { ...ctx.options, action: 'start' } }));
  assert.match(out, /Server address: `ap.example.com:[0-9]+`/);
  assert.doesNotMatch(out, /Player files posted/);
  assert.equal(posts.length, 0);
});

test('player-file matching is identical for /multiworld start and /profile files: yes, whatever the extension', async () => {
  const ctx = makeCtx({ userId: 'host-1' });
  ctx.db.addHost('host-1');
  const zip = path.join(ctx.config.dataDir, 'AP_9.zip');
  fs.writeFileSync(zip, buildZip([
    { name: 'AP_9_P1_Alice.apmc', data: Buffer.from('alice-apmc') },
    { name: 'AP_9_P2_Bob.dat', data: Buffer.from('bob-data') }, // not a Minecraft file
    { name: 'AP_9_Spoiler.txt', data: Buffer.from('spoiler') },
    { name: 'data/multidata', data: Buffer.from('m') },
  ]));
  ctx.db.setMultiworld('g', { name: 'g', status: 'setup', multidata: zip, seed: '9', seedNumber: 9, userIds: ['user-1', 'user-2'] });
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'Minecraft' });
  ctx.db.setPlayer('user-2', { slot: 'Bob', game: 'OtherGame' });
  const posts = [];
  ctx.postToChannel = async (text, files) => { posts.push({ text, files }); return { attachments: new Map() }; };
  ctx.ap = {
    ...realAp,
    startMultiworld: () => ({ pid: 1, logFile: '/tmp/l' }),
    waitForPort: async () => true,
    isServerProcessAlive: () => false,
  };
  ctx.options = { multiworld: 'g' };
  const startOut = await handleCommand('multiworld', Object.assign(ctx, { options: { ...ctx.options, action: 'start' } }));
  // start lists both players' files in the reply, whatever the extension
  assert.match(startOut, /AP_9_P1_Alice\.apmc/);
  assert.match(startOut, /AP_9_P2_Bob\.dat/);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].files.map((f) => f.name).sort(), ['AP_9_P1_Alice.apmc', 'AP_9_P2_Bob.dat']);

  // /profile files: yes finds the same non-Minecraft file for its owner
  posts.length = 0;
  const bobCtx = makeCtx({ db: ctx.db, config: ctx.config, userId: 'user-2' });
  bobCtx.postToChannel = ctx.postToChannel;
  bobCtx.options = { files: true };
  const profileOut = await handleCommand('profile', bobCtx);
  assert.match(profileOut, /Re-posted your files for \*\*g\*\*/);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].files.map((f) => f.name), ['AP_9_P2_Bob.dat']);
  assert.equal(posts[0].files[0].attachment.toString(), 'bob-data');
});

test('register does not post per-player files (they only exist after generation; start dumps them, /profile files: yes re-sends)', async () => {
  const ctx = makeCtx({ userId: 'host-1' });
  ctx.db.addHost('host-1');
  const zip = path.join(ctx.config.dataDir, 'AP_5.zip');
  fs.writeFileSync(zip, buildZip([{ name: 'AP_5_P1_Alice.apmc', data: Buffer.from('apmc!') }]));
  ctx.db.setMultiworld('g', { name: 'g', status: 'setup', multidata: zip, seed: '5', seedNumber: 5, userIds: [] });
  const yaml = 'name: Alice\ngame: Minecraft\nMinecraft: {}\n';
  const playerCtx = makeCtx({
    db: ctx.db, config: ctx.config, userId: 'user-1',
    options: { multiworld: 'g' },
    attachments: { yaml: { filename: 'alice.yaml', size: yaml.length, url: 'u' } },
    download: async () => Buffer.from(yaml),
  });
  const posts = [];
  playerCtx.postToChannel = async (text, files) => { posts.push({ text, files }); };
  const out = await handleCommand('register', playerCtx);
  assert.match(out, /joined multiworld \*\*g\*\*/);
  assert.match(out, /profile files: yes/);
  assert.equal(posts.length, 0);
  assert.doesNotMatch(out, /apmc/);
});

test('/profile files: yes re-posts the player\'s per-player files (e.g. .apmc) in the channel for active multiworlds they are in', async () => {
  const ctx = makeCtx({ userId: 'user-1' });
  const zip = path.join(ctx.config.dataDir, 'AP_5.zip');
  fs.writeFileSync(zip, buildZip([{ name: 'AP_5_P1_Alice.apmc', data: Buffer.from('apmc!') }]));
  ctx.db.setMultiworld('g', { name: 'g', status: 'generated', multidata: zip, seed: '5', seedNumber: 5, userIds: ['user-1'] });
  ctx.db.setMultiworld('old', { name: 'old', status: 'stopped', multidata: zip, userIds: ['user-1'] });
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'Minecraft' });
  const posts = [];
  ctx.postToChannel = async (text, files) => { posts.push({ text, files }); };
  ctx.options = { files: true };
  const out = await handleCommand('profile', ctx);
  assert.match(out, /Re-posted your files for \*\*g\*\*/);
  assert.match(out, /\*\*AP_5_P1_Alice\.apmc\*\* \u2192 <@user-1>/);
  assert.equal(posts.length, 1); // only the active multiworld, not the stopped one
  assert.equal(posts[0].files[0].name, 'AP_5_P1_Alice.apmc');
  assert.equal(posts[0].files[0].attachment.toString(), 'apmc!');
});

test('/profile files: yes with multiworld: targets just that one; errors when not in any active multiworld', async () => {
  const ctx = makeCtx({ userId: 'user-1' });
  const zip = path.join(ctx.config.dataDir, 'AP_7.zip');
  fs.writeFileSync(zip, buildZip([{ name: 'AP_7_P1_Alice.apmc', data: Buffer.from('x') }]));
  ctx.db.setMultiworld('g', { name: 'g', status: 'running', multidata: zip, userIds: ['user-1'] });
  ctx.db.setMultiworld('h', { name: 'h', status: 'generated', multidata: zip, userIds: ['user-1'] });
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'Minecraft' });
  const posts = [];
  ctx.postToChannel = async (text, files) => { posts.push({ text, files }); };
  ctx.options = { files: true, multiworld: 'h' };
  const out = await handleCommand('profile', ctx);
  assert.match(out, /Re-posted your files for \*\*h\*\*/);
  assert.equal(posts.length, 1);
  assert.match(posts[0].text, /multiworld \*\*h\*\*/);
  ctx.db.setMultiworld('k', { name: 'k', status: 'running', multidata: zip, userIds: ['someone-else'] });
  ctx.options = { files: true, multiworld: 'k' };
  await assert.rejects(() => handleCommand('profile', ctx), /not in multiworld/);
  const ctx2 = makeCtx({ userId: 'user-2' });
  ctx2.db.setMultiworld('g', { name: 'g', status: 'stopped', userIds: ['user-2'] });
  ctx2.options = { files: true };
  await assert.rejects(() => handleCommand('profile', ctx2), /not in any active multiworld/);
});



function mockClient({ failGuild = false, failAppEdit = false, existingGlobal = [], existingGuilds = {} } = {}) {
  const calls = [];
  const mkManager = (label, existing, fail) => ({
    fetch: async () => { calls.push(['fetch', label]); if (fail) throw new Error('403'); return existing; },
    set: async (defs) => { calls.push(['set', label, defs]); if (fail) throw new Error('403 Missing Access'); },
  });
  const client = {
    application: {
      edit: async (patch) => { if (failAppEdit) throw new Error('403'); calls.push(['app', patch]); },
      commands: mkManager('global', existingGlobal, false),
    },
    guilds: {
      fetch: async (id) => ({ commands: mkManager(`guild:${id}`, existingGuilds[id] || [], failGuild) }),
    },
  };
  return { client, calls };
}

test('registerAllCommands sets integration types, then one atomic PUT for global and each guild', async () => {
  const { client, calls } = mockClient();
  await registerAllCommands(client, { guildIds: ['g1', 'g2'], definitions: COMMAND_DEFINITIONS });
  assert.deepEqual(calls[0], ['app', { integration_types: [0, 1] }]);
  const globalSet = calls.find((c) => c[0] === 'set' && c[1] === 'global');
  assert.ok(globalSet, 'global PUT happened');
  assert.equal(globalSet[2][0].integration_types[1], 1);
  assert.deepEqual(globalSet[2][0].contexts, [0, 1, 2]);
  // one PUT per scope (full server-side replace), no GET on the rate-limited route
  assert.equal(calls.filter((c) => c[0] === 'set').length, 3);
  assert.equal(calls.filter((c) => c[0] === 'fetch').length, 0);
  const g1 = calls.find((c) => c[0] === 'set' && c[1] === 'guild:g1');
  const g2 = calls.find((c) => c[0] === 'set' && c[1] === 'guild:g2');
  assert.ok(g1 && g2);
  assert.deepEqual(g1[2][0].integration_types, [0]);
});

test('registerAllCommands without guild ids only touches the application and global commands', async () => {
  const { client, calls } = mockClient();
  await registerAllCommands(client, { guildIds: [], definitions: COMMAND_DEFINITIONS });
  assert.ok(calls.every((c) => !String(c[1]).startsWith('guild:')));
  assert.equal(calls.filter((c) => c[0] === 'set' && c[1] === 'global').length, 1);
});

test('registerAllCommands warns but succeeds when the app edit or a guild registration is denied', async () => {
  const { client } = mockClient({ failAppEdit: true, failGuild: true });
  await registerAllCommands(client, { guildIds: ['g1'], definitions: COMMAND_DEFINITIONS }); // must not throw
});

function tmpConfig() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adb-cmdstate-'));
  return { dataDir, discordToken: 'tok', discordApplicationId: 'app-1' };
}

test('scheduleCommandRegistration retries on its own timer until registration succeeds', async () => {
  const config = tmpConfig();
  const { client, calls } = mockClient();
  let n = 0;
  const origSet = client.application.commands.set;
  client.application.commands.set = async (defs) => {
    n += 1;
    if (n < 3) throw new Error('500 transient');
    return origSet(defs);
  };
  const stop = scheduleCommandRegistration(client, config, { guildIds: [], definitions: COMMAND_DEFINITIONS }, { intervalMs: 5 });
  await new Promise((r) => setTimeout(r, 200));
  stop();
  assert.ok(n >= 3, `expected at least 3 attempts, got ${n}`);
  assert.equal(calls.filter((c) => c[0] === 'set' && c[1] === 'global').length, 1);
  // success persisted the hash
  const state = JSON.parse(fs.readFileSync(path.join(config.dataDir, 'commands-state.json'), 'utf8'));
  assert.equal(state.hash, payloadHash(COMMAND_DEFINITIONS, []));
  assert.ok(state.lastSuccessAt);
});

test('scheduleCommandRegistration makes zero API calls when the persisted hash matches', async () => {
  const config = tmpConfig();
  fs.writeFileSync(path.join(config.dataDir, 'commands-state.json'), JSON.stringify({
    hash: payloadHash(COMMAND_DEFINITIONS, []),
    lastSuccessAt: Date.now(),
  }));
  const { client, calls } = mockClient();
  client.application.commands.fetch = async () => { throw new Error('must not be called'); };
  client.application.commands.set = async () => { throw new Error('must not be called'); };
  const stop = scheduleCommandRegistration(client, config, { guildIds: [], definitions: COMMAND_DEFINITIONS }, { intervalMs: 5 });
  await new Promise((r) => setTimeout(r, 50));
  stop();
  assert.equal(calls.length, 0, 'no API calls when command set is unchanged');
});

test('rate-limit failures are logged with route and retry_after (RateLimitError has empty message)', async () => {
  const config = tmpConfig();
  const { client } = mockClient();
  client.application.commands.set = async () => {
    const err = new Error(); // @discordjs/rest RateLimitError: super() with no message
    err.name = 'RateLimitError[/applications/app-1/commands]';
    err.retryAfter = 7;
    throw err;
  };
  const logs = [];
  const origError = console.error;
  console.error = (...args) => { logs.push(args.join(' ')); };
  try {
    const stop = scheduleCommandRegistration(client, config, { guildIds: [], definitions: COMMAND_DEFINITIONS }, { intervalMs: 5 });
    await new Promise((r) => setTimeout(r, 60));
    stop();
  } finally {
    console.error = origError;
  }
  assert.ok(logs.some((l) => l.includes('RateLimitError[/applications/app-1/commands]') && l.includes('retry_after 7s')), logs.join(' | '));
});

test('a failed global PUT does not block guild registration and is rethrown', async () => {
  const { client, calls } = mockClient();
  const rlErr = new Error();
  rlErr.name = 'RateLimitError[/applications/app-1/commands]';
  rlErr.retryAfter = 30050;
  client.application.commands.set = async () => { throw rlErr; };
  await assert.rejects(
    () => registerAllCommands(client, { guildIds: ['g1'], definitions: COMMAND_DEFINITIONS }),
    (err) => err === rlErr,
  );
  assert.ok(calls.some((c) => c[0] === 'set' && c[1] === 'guild:g1'), 'guild PUT still happened');
});

test('scheduler waits out a 429 cooldown, rounded up to the next tick', async () => {
  const config = tmpConfig();
  const { client } = mockClient();
  let n = 0;
  client.application.commands.set = async () => {
    n += 1;
    if (n === 1) {
      const err = new Error();
      err.name = 'RateLimitError[/applications/app-1/commands]';
      err.retryAfter = 0.2; // 200ms cooldown; intervalMs 50 -> wait 200ms (next tick after cooldown)
      throw err;
    }
  };
  const start = Date.now();
  const stop = scheduleCommandRegistration(client, config, { guildIds: [], definitions: COMMAND_DEFINITIONS }, { intervalMs: 50 });
  await new Promise((r) => setTimeout(r, 500));
  stop();
  assert.equal(n, 2);
  assert.ok(Date.now() - start >= 150, `should have waited ~200ms for the cooldown, took ${Date.now() - start}ms`);
});

test('a persisted cooldown is honored across restarts (no API call during cooldown)', async () => {
  const config = tmpConfig();
  const notBefore = Date.now() + 300;
  fs.writeFileSync(path.join(config.dataDir, 'commands-state.json'), JSON.stringify({ notBefore })); // no hash -> not a success skip
  const { client, calls } = mockClient();
  const stop = scheduleCommandRegistration(client, config, { guildIds: [], definitions: COMMAND_DEFINITIONS }, { intervalMs: 50 });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(calls.length, 0, 'no API calls while the persisted cooldown is still running');
  await new Promise((r) => setTimeout(r, 400));
  stop();
  assert.ok(calls.length > 0, 'attempt happened after the cooldown');
});

test('a 429 persists notBefore into commands-state.json', async () => {
  const config = tmpConfig();
  const { client } = mockClient();
  client.application.commands.set = async () => {
    const err = new Error();
    err.name = 'RateLimitError[/applications/app-1/commands]';
    err.retryAfter = 0.2;
    throw err;
  };
  const stop = scheduleCommandRegistration(client, config, { guildIds: [], definitions: COMMAND_DEFINITIONS }, { intervalMs: 50 });
  await new Promise((r) => setTimeout(r, 100));
  stop();
  const state = JSON.parse(fs.readFileSync(path.join(config.dataDir, 'commands-state.json'), 'utf8'));
  assert.ok(state.notBefore > Date.now(), 'cooldown persisted');
});

test('register with game: auto-joins the session; without it, no join', async () => {
  const yaml = 'name: Alice\ngame: ChecksFinder\nChecksFinder: {}\n';
  const mk = (options) => makeCtx({
    options,
    attachments: { yaml: { filename: 'alice.yaml', size: yaml.length, url: 'u' } },
    download: async () => Buffer.from(yaml),
  });
  const ctx = mk({ multiworld: 'test' });
  ctx.db.setMultiworld('test', { name: 'test', status: 'setup', userIds: [] });
  const out = await handleCommand('register', ctx);
  assert.match(out, /joined multiworld \*\*test\*\*/);
  assert.deepEqual(ctx.db.getMultiworld('test').userIds, ['user-1']);

  const ctx2 = mk({});
  const out2 = await handleCommand('register', ctx2);
  assert.match(out2, /Registered world \*\*Alice\*\*/);
  assert.doesNotMatch(out2, /joined/); // no multiworlds exist -> no join
  assert.equal(ctx2.db.listMultiworlds().length, 0);

  // unknown game fails before registering
  const ctx3 = mk({ multiworld: 'nope' });
  await assert.rejects(() => handleCommand('register', ctx3), /Unknown multiworld/);
  assert.ok(!ctx3.db.getPlayer('user-1'));
});

test('(user, multiworld) membership is unique; a user can be in multiple multiworlds via /register', async () => {
  const yaml = 'name: Alice\ngame: ChecksFinder\nChecksFinder: {}\n';
  const ctx = makeCtx();
  ctx.db.setMultiworld('g1', { name: 'g1', status: 'setup', userIds: [] });
  ctx.db.setMultiworld('g2', { name: 'g2', status: 'setup', userIds: [] });
  const mk = (options) => makeCtx({
    db: ctx.db, config: ctx.config, options,
    attachments: { yaml: { filename: 'a.yaml', size: yaml.length, url: 'u' } },
    download: async () => Buffer.from(yaml),
  });
  await handleCommand('register', mk({ multiworld: 'g1' }));
  await handleCommand('register', mk({ multiworld: 'g1' })); // again -> still once
  assert.deepEqual(ctx.db.getMultiworld('g1').userIds, ['user-1']);
  await handleCommand('register', mk({ multiworld: 'g2' }));
  assert.deepEqual(ctx.db.getMultiworld('g2').userIds, ['user-1']);
  assert.deepEqual(ctx.db.getMultiworld('g1').userIds, ['user-1']); // other multiworld untouched

  // /players game: shows the count deduped
  ctx.db.getMultiworld('g1').userIds.push('user-1'); // simulate a duplicate entry
  ctx.options = { multiworld: 'g1' };
  const out = await handleCommand('players', ctx);
  assert.match(out, /\(1\):/);
  assert.equal((out.match(/<@user-1>/g) || []).length, 1);
});

test('all command/option/choice names and descriptions fit Discord limits', () => {
  // Discord rejects the whole PUT if any description exceeds 100 chars
  const check = (d, path) => {
    assert.ok(!d.name || d.name.length <= 32, `${path} name too long`);
    assert.ok(d.description && d.description.length <= 100, `${path} description too long (${d.description?.length})`);
    for (const o of d.options || []) {
      assert.ok(o.description.length <= 100, `${path}.${o.name} option description too long (${o.description.length})`);
      for (const c of o.choices || []) assert.ok(c.name.length <= 100, `${path}.${o.name} choice name too long`);
      for (const so of o.options || []) assert.ok(so.description.length <= 100, `${path}.${o.name}.${so.name} too long`);
    }
  };
  for (const d of COMMAND_DEFINITIONS) check(d, d.name);
});

test('/manage is host-only and its form maps each action to the right console command', async () => {
  assert.equal(PERMISSIONS.manage, 'host');
  assert.ok(!PERMISSIONS.release && !PERMISSIONS.send && !PERMISSIONS.hint, 'per-action commands are not registered');
  const ctx = makeCtx();
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'G' });
  ctx.db.setPlayer('222', { slot: 'Bob', game: 'G' });
  ctx.db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: ['user-1', '222'] });
  const console = [];
  ctx.ap = { ...realAp, consoleCommand: async (config, mw, cmd) => { console.push(cmd); return { ok: true, replies: ['done'] }; } };
  const form = (fields) => { ctx.modal = { fields, files: {} }; };

  form({ player: 'Bob', action: 'release', multiworld: 'g' });
  let out = await handleCommand('manage', ctx);
  assert.deepEqual(console[0], 'release Bob');
  assert.match(out, /Released \*\*Bob\*\*/);
  assert.match(out, /Server: done/);

  form({ player: '<@222>', action: 'collect', multiworld: 'g' });
  await handleCommand('manage', ctx);
  assert.deepEqual(console[1], 'collect Bob', '@user resolves to the slot');

  form({ player: 'Bob', action: 'alias', argument: 'Bobby', multiworld: 'g' });
  out = await handleCommand('manage', ctx);
  assert.deepEqual(console[2], 'alias Bob Bobby');
  assert.match(out, /alias \*\*Bobby\*\* for \*\*Bob\*\*/);

  form({ player: 'Bob', action: 'send', argument: 'Progressive Sword', multiworld: 'g' });
  await handleCommand('manage', ctx);
  assert.deepEqual(console[3], 'send Bob "Progressive Sword"', 'names with spaces are quoted');

  form({ player: 'Bob', action: 'send', argument: 'Bombs', amount: '3', multiworld: 'g' });
  out = await handleCommand('manage', ctx);
  assert.deepEqual(console[4], 'send_multiple 3 Bob Bombs');
  assert.match(out, /\*\*3× \*\*Bombs\*\*|3× \*\*Bombs\*\*/);

  form({ player: 'Bob', action: 'send-location', argument: 'Tile 3', multiworld: 'g' });
  await handleCommand('manage', ctx);
  assert.deepEqual(console[5], 'send_location Bob "Tile 3"');

  form({ player: 'Bob', action: 'hint', argument: 'Progressive Sword', multiworld: 'g' });
  out = await handleCommand('manage', ctx);
  assert.deepEqual(console[6], 'hint Bob "Progressive Sword"');
  assert.match(out, /hint for \*\*Progressive Sword\*\* to \*\*Bob\*\*/);

  // validation
  form({ player: 'Bob', action: 'explode', multiworld: 'g' });
  await assert.rejects(() => handleCommand('manage', ctx), /action must be one of/);
  form({ player: 'Bob', action: 'send', multiworld: 'g' });
  await assert.rejects(() => handleCommand('manage', ctx), /needs the argument field/);
  form({ player: 'Bob', action: 'release', amount: '5', multiworld: 'g' });
  await assert.rejects(() => handleCommand('manage', ctx), /amount: only valid with action send/);
  form({ player: '<@999>', action: 'release', multiworld: 'g' });
  await assert.rejects(() => handleCommand('manage', ctx), /No registered player/);

  // not running
  const g = ctx.db.getMultiworld('g');
  g.status = 'stopped';
  ctx.db.setMultiworld('g', g);
  form({ player: 'Bob', action: 'release', multiworld: 'g' });
  await assert.rejects(() => handleCommand('manage', ctx), /not running/);
  g.status = 'running';
  ctx.db.setMultiworld('g', g);

  // hints disabled
  ctx.config.hintsEnabled = false;
  form({ player: 'Bob', action: 'hint', argument: 'x', multiworld: 'g' });
  await assert.rejects(() => handleCommand('manage', ctx), /HINTS_ENABLED=false/);
  ctx.config.hintsEnabled = true;
});

test('/players game: shows live connection status for a running game (single overview probe)', async () => {
  const ctx = makeCtx();
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'G' });
  ctx.db.setPlayer('222', { slot: 'Bob', game: 'G' });
  ctx.db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: ['user-1', '222'] });
  let probeCalls = 0;
  ctx.ap = {
    ...realAp,
    async probe(config, mw, mode, slot, timeout, slots) {
      probeCalls += 1;
      assert.equal(mode, 'overview');
      return { players: [
        { slot: 1, name: 'Alice', status: 20 },
        { slot: 2, name: 'Bob', status: 0 },
      ] };
    },
  };
  ctx.options = { multiworld: 'g' };
  const out = await handleCommand('players', ctx);
  assert.equal(probeCalls, 1);
  assert.match(out, /Alice.*playing/);
  assert.match(out, /Bob.*offline/);

  // non-running game: no probe, no status
  ctx.db.getMultiworld('g').status = 'setup';
  ctx.db.setMultiworld('g', ctx.db.getMultiworld('g'));
  probeCalls = 0;
  const out2 = await handleCommand('players', ctx);
  assert.equal(probeCalls, 0);
  assert.doesNotMatch(out2, /playing/);
});

test('every command has a /commands summary and a PERMISSIONS entry', async () => {
  const { COMMAND_SUMMARIES } = await import('../src/discord/commands.js');
  for (const def of COMMAND_DEFINITIONS) {
    assert.ok(COMMAND_SUMMARIES[def.name], `missing COMMAND_SUMMARIES entry for /${def.name}`);
    assert.ok(PERMISSIONS[def.name], `missing PERMISSIONS entry for /${def.name}`);
  }
});

test('a user can register multiple worlds (each with its own yaml) and join multiple multiworlds', async () => {
  const ctx = makeCtx();
  ctx.db.setMultiworld('g1', { name: 'g1', status: 'setup', userIds: [] });
  ctx.db.setMultiworld('g2', { name: 'g2', status: 'setup', userIds: [] });
  const yamlA = 'name: Alice\ngame: ChecksFinder\nChecksFinder: {}\n';
  const yamlB = 'name: Alice2\ngame: HollowKnight\nHollow Knight: {}\n';
  const mk = (yaml) => makeCtx({
    db: ctx.db, config: ctx.config,
    attachments: { yaml: { filename: 'p.yaml', size: yaml.length, url: 'u' } },
    download: async () => Buffer.from(yaml),
  });
  let out = await handleCommand('register', mk(yamlA));
  assert.match(out, /Registered world \*\*Alice\*\*/);
  out = await handleCommand('register', mk(yamlB));
  assert.match(out, /Your worlds: Alice, Alice2/);
  assert.ok(fs.existsSync(path.join(ctx.config.dataDir, 'players', 'user-1', 'Alice.yaml')));
  assert.ok(fs.existsSync(path.join(ctx.config.dataDir, 'players', 'user-1', 'Alice2.yaml')));
  assert.deepEqual(ctx.db.getPlayer('user-1').slots, ['Alice', 'Alice2']);

  // register into both multiworlds: membership is per user, slots fan out per mw
  const mkOpt = (options) => makeCtx({
    db: ctx.db, config: ctx.config, options,
    attachments: { yaml: { filename: 'p.yaml', size: yamlA.length, url: 'u' } },
    download: async () => Buffer.from(yamlA),
  });
  await handleCommand('register', mkOpt({ multiworld: 'g1' }));
  await handleCommand('register', mkOpt({ multiworld: 'g2' }));
  assert.deepEqual(ctx.db.getMultiworld('g1').userIds, ['user-1']);
  assert.deepEqual(ctx.db.getMultiworld('g2').userIds, ['user-1']);
  assert.deepEqual(multiworldSlots(ctx.db, ctx.db.getMultiworld('g1')).sort(), ['Alice', 'Alice2']);

  // register directly into a multiworld joins it
  const ctx3 = makeCtx({ db: ctx.db, config: ctx.config, options: { multiworld: 'g2' }, attachments: { yaml: { filename: 'p.yaml', size: yamlA.length, url: 'u' } }, download: async () => Buffer.from(yamlA) });
  out = await handleCommand('register', ctx3);
  assert.match(out, /joined multiworld \*\*g2\*\*/);
  assert.deepEqual(ctx.db.getMultiworld('g2').userIds, ['user-1']); // still unique
});

test('/glossary documents the terms used in the app', async () => {
  const ctx = makeCtx();
  const out = await handleCommand('glossary', ctx);
  for (const term of ['Multiworld', 'World', 'Slot', 'Seed', 'yaml', 'apworld', 'Check', 'Hint', 'Release', 'room']) {
    assert.ok(out.includes(term), `glossary mentions ${term}`);
  }
  assert.match(out, /multiworld:/); // the command option name
});

test('/unregister requires world: when you have several worlds; removes just that one', async () => {
  const ctx = makeCtx();
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'ChecksFinder' });
  ctx.db.setPlayer('user-1', { slot: 'Alice2', game: 'HollowKnight' });
  fs.mkdirSync(path.join(ctx.config.dataDir, 'players', 'user-1'), { recursive: true });
  fs.writeFileSync(path.join(ctx.config.dataDir, 'players', 'user-1', 'Alice.yaml'), 'x');
  fs.writeFileSync(path.join(ctx.config.dataDir, 'players', 'user-1', 'Alice2.yaml'), 'x');

  // several worlds, no world: -> refuse
  await assert.rejects(() => handleCommand('unregister', ctx), /several worlds.*world:/s);
  assert.deepEqual(ctx.db.getPlayer('user-1').slots, ['Alice', 'Alice2']);

  // unknown world -> refuse with the list
  ctx.options = { world: 'Nope' };
  await assert.rejects(() => handleCommand('unregister', ctx), /no world named "Nope"/);

  // specify one -> removed, other remains, yaml file gone
  ctx.options = { world: 'Alice' };
  const out = await handleCommand('unregister', ctx);
  assert.match(out, /Removed world \*\*Alice\*\*/);
  assert.match(out, /Remaining worlds: Alice2/);
  assert.deepEqual(ctx.db.getPlayer('user-1').slots, ['Alice2']);
  assert.ok(!fs.existsSync(path.join(ctx.config.dataDir, 'players', 'user-1', 'Alice.yaml')));
  assert.ok(fs.existsSync(path.join(ctx.config.dataDir, 'players', 'user-1', 'Alice2.yaml')));

  // single remaining world, no world: -> removes it (not dangerous)
  ctx.options = {};
  const out2 = await handleCommand('unregister', ctx);
  assert.match(out2, /no longer registered/);
  assert.equal(ctx.db.getPlayer('user-1'), null);

  // not registered at all
  await assert.rejects(() => handleCommand('unregister', ctx), /not registered/);
});

test('/unregister releases removed slots in running multiworlds and leaves when no worlds remain', async () => {
  const ctx = makeCtx();
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'ChecksFinder' });
  ctx.db.setMultiworld('run', { name: 'run', status: 'running', port: 39001, userIds: ['user-1'] });
  ctx.db.setMultiworld('setup', { name: 'setup', status: 'setup', userIds: ['user-1'] });
  const said = [];
  ctx.ap = { ...realAp, say: async (config, mw, slot, text) => { said.push([mw.name, slot, text]); return { ok: true, replies: [] }; } };
  const out = await handleCommand('unregister', ctx); // single world -> removed, no world: needed
  assert.match(out, /Removed world \*\*Alice\*\*/);
  assert.match(out, /released \*\*Alice\*\* in running multiworld \*\*run\*\*/);
  assert.match(out, /left multiworld \*\*run\*\*/);
  assert.match(out, /left multiworld \*\*setup\*\*/);
  assert.deepEqual(said, [['run', 'Alice', '!release']]); // only the running one
  assert.equal(ctx.db.getPlayer('user-1'), null);
  assert.deepEqual(ctx.db.getMultiworld('run').userIds, []);
  assert.deepEqual(ctx.db.getMultiworld('setup').userIds, []);
});

test('/players multiworld: marks only real game connections as connected (probe TextOnly sockets ignored)', async () => {
  const ctx = makeCtx();
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'G' });
  ctx.db.setPlayer('222', { slot: 'Bob', game: 'G' });
  ctx.db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: ['user-1', '222'] });
  const dir = path.join(ctx.config.dataDir, 'multiworlds', 'g');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'server.log'), [
    '[MultiServer at 2026-01-02 03:00:00,000]: Notice (all): Alice (Team #1) viewing Archipelago has joined. Client(0.6.9), [\'AP\', \'TextOnly\'].',
    '[MultiServer at 2026-01-02 03:00:00,000]: Notice (all): Bob (Team #1) viewing Archipelago has joined. Client(0.6.9), [\'AP\', \'TextOnly\'].',
    '[MultiServer at 2026-01-02 03:01:00,000]: Notice (all): Alice (Team #1) playing G has joined. Client(0.6.9), [\'AP\'].',
  ].join('\n') + '\n');
  ctx.ap = {
    ...realAp,
    async probe() {
      // the daemon holds a TextOnly socket per slot, so the probe alone
      // reports everyone as connected/playing
      return { players: [
        { slot: 1, name: 'Alice', status: 20 },
        { slot: 2, name: 'Bob', status: 20 },
      ] };
    },
  };
  ctx.options = { multiworld: 'g' };
  const out = await handleCommand('players', ctx);
  assert.match(out, /Alice.*— playing/);
  assert.match(out, /Bob.*— offline/);
});

test('/option is host-only and runs on the server console', async () => {
  assert.equal(PERMISSIONS.option, 'host');
  const ctx = makeCtx();
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'G' });
  ctx.db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, userIds: ['user-1'] });
  const consoleCalls = [];
  ctx.ap = { ...realAp, consoleCommand: async (config, mw, cmd) => { consoleCalls.push(cmd); return { ok: true, replies: ['Set option hint_cost to 10'] }; } };
  ctx.options = { multiworld: 'g', option: 'hint_cost', value: '10' };
  const out = await handleCommand('option', ctx);
  assert.deepEqual(consoleCalls, ['option hint_cost 10']);
  assert.match(out, /option \*\*hint_cost\*\* set to \*\*10\*\*/);
  assert.match(out, /Server: Set option hint_cost to 10/);

  const g = ctx.db.getMultiworld('g');
  g.status = 'stopped';
  ctx.db.setMultiworld('g', g);
  await assert.rejects(() => handleCommand('option', ctx), /not running/);
});

test('/multiworld routes actions to start/stop/delete and rejects unknown actions', async () => {
  assert.equal(PERMISSIONS.multiworld, 'host');
  assert.ok(!PERMISSIONS.start && !PERMISSIONS.stop && !PERMISSIONS['delete-multiworld'], 'standalone lifecycle commands are not registered');
  const byName = Object.fromEntries(COMMAND_DEFINITIONS.map((d) => [d.name, d]));
  const actionOpt = byName.multiworld.options.find((o) => o.name === 'action');
  assert.deepEqual(actionOpt.choices.map((c) => c.value), ['start', 'stop', 'delete']);

  const ctx = makeCtx({ userId: 'host-1' });
  ctx.db.addHost('host-1');
  ctx.db.setMultiworld('g', { name: 'g', status: 'running', port: 39001, pid: 12345, userIds: [] });
  let stopped = false;
  ctx.ap = { ...realAp, stopMultiworld: () => { stopped = true; return true; } };
  ctx.options = { multiworld: 'g', action: 'stop' };
  const out = await handleCommand('multiworld', ctx);
  assert.match(out, /Stopped multiworld \*\*g\*\*/);
  assert.equal(stopped, true);
  assert.equal(ctx.db.getMultiworld('g').status, 'stopped');

  ctx.options = { multiworld: 'g', action: 'explode' };
  await assert.rejects(() => handleCommand('multiworld', ctx), /Unknown action/);
});

test('/help and /commands are in sync with the actual command set (no stale command references)', async () => {
  const names = COMMAND_DEFINITIONS.map((d) => d.name);
  // /commands lists every defined command exactly once, with its summary
  const cmds = await handleCommand('commands', makeCtx());
  for (const name of names) assert.ok(cmds.includes('• `/' + name + '`'), `/commands missing /${name}`);
  // every backticked /command reference in help (all roles) and glossary must exist
  for (const roleCtx of [makeCtx({ userId: 'owner-1' }), makeCtx({ userId: 'host-1' }), makeCtx({ userId: 'user-1' }), makeCtx()]) {
    const help = await handleCommand('help', roleCtx);
    for (const m of help.matchAll(/`(\/[a-z-]+)`/g)) {
      assert.ok(names.includes(m[1].slice(1)), `help references unknown command ${m[1]}`);
    }
  }
  const glossary = await handleCommand('glossary', makeCtx());
  for (const m of glossary.matchAll(/`(\/[a-z-]+)`/g)) {
    assert.ok(names.includes(m[1].slice(1)), `glossary references unknown command ${m[1]}`);
  }
});

test('app-admin: unchanged guild list skips re-registration; changed list only PUTs guilds, never global', async () => {
  const ctx = makeCtx({ userId: 'owner-1' });
  const calls = { global: 0, guild: 0 };
  ctx.client = {
    application: {
      edit: async () => {},
      commands: { set: async () => { calls.global++; } },
    },
    guilds: { fetch: async () => ({ commands: { set: async () => { calls.guild++; } } }) },
  };
  ctx.modal = { fields: { guilds: '111', log_channel: '', hosts: '' }, files: {} };
  await handleCommand('app-admin', ctx);
  assert.equal(calls.guild, 1, 'first set pushes the guild');
  assert.equal(calls.global, 0, 'global PUT skipped — definitions unchanged');
  // submit again with the same values (pre-filled modal resubmit)
  ctx.modal = { fields: { guilds: '111', log_channel: '', hosts: '' }, files: {} };
  const out = await handleCommand('app-admin', ctx);
  assert.equal(calls.guild, 1, 'no re-registration when nothing changed');
  assert.equal(calls.global, 0);
  assert.match(out, /unchanged — no re-registration/);
  // changed list -> guild PUT again, still no global PUT
  ctx.modal = { fields: { guilds: '111, 222', log_channel: '', hosts: '' }, files: {} };
  await handleCommand('app-admin', ctx);
  assert.equal(calls.guild, 3, 'changed list re-pushes both guilds');
  assert.equal(calls.global, 0, 'global never re-PUT from /app-admin');
});
