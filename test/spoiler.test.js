import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { handleCommand, PERMISSIONS, COMMAND_DEFINITIONS } from '../src/discord/commands.js';
import * as realAp from '../src/ap/manager.js';
import { parseSpoilerLocations, loadSpoilerIndex, multiworldDir } from '../src/ap/manager.js';
// realAp already imported as * as realAp
import { tokenize, tokenScore, searchEntries } from '../src/search.js';

const SPOILER = [
  'Archipelago Version: 0.6.9',
  '',
  'Player 1: Alice',
  'Game:                            Schedule I',
  '',
  '',
  'Locations:',
  '',
  'Hyland Point|Stash at fountain (Alice): M1911 Mag Unlock (Alice)',
  'Hyland Point|Stash at canal (Alice): M1911 Mag Unlock (Bob)',
  'Downtown|Deal to dealer (Bob): M1911 Mag Unlock (Alice)',
  'Downtown|Mixer shelf (Bob): Mixing Station (Bob)',
  'Hyland Point|Mixer shelf (Alice): Mixing Station (Alice)',
  'Hyland Point|Gun store (Alice): Golden M1911 (Alice)',
  'Hyland Point|Gun store (Alice): Bundle: Blue Power Slug (Bob)',
  '',
  '',
  'Playthrough:',
  '',
  'Sphere 1: {',
  '  Hyland Point|Stash at fountain (Alice): M1911 Mag Unlock (Alice)',
  '}',
].join('\n');

test('parseSpoilerLocations reads the Locations section (multiplayer and single-player forms)', () => {
  const entries = parseSpoilerLocations(SPOILER);
  assert.equal(entries.length, 7);
  assert.deepEqual(entries[0], { location: 'Hyland Point|Stash at fountain', finder: 'Alice', item: 'M1911 Mag Unlock', receiver: 'Alice' });
  assert.deepEqual(entries[6], { location: 'Hyland Point|Gun store', finder: 'Alice', item: 'Bundle: Blue Power Slug', receiver: 'Bob' });
  // single-player form: "loc: item"
  const single = parseSpoilerLocations('Locations:\n\nSome Place: Progressive Sword\n\n\nPlaythrough:\n');
  assert.deepEqual(single, [{ location: 'Some Place', finder: null, item: 'Progressive Sword', receiver: null }]);
  // no Locations section -> empty
  assert.deepEqual(parseSpoilerLocations('nothing here\n'), []);
});

test('token matching: equal, common prefix >=3, substring >=3', () => {
  assert.equal(tokenScore('1911', '1911'), 2);
  assert.equal(tokenScore('mag', 'magazine'), 1);
  assert.equal(tokenScore('mixer', 'mixing'), 1);
  assert.equal(tokenScore('1911', 'm1911'), 0.5);
  assert.equal(tokenScore('mag', 'm1911'), -1);
  assert.deepEqual(tokenize("Where's my 1911 mag unlock?"), ['1911', 'mag', 'unlock']);
});

test('searchEntries requires all query tokens and ranks by similarity (1911 returns all M1911 items+unlocks)', () => {
  const entries = parseSpoilerLocations(SPOILER);
  const r1 = searchEntries(entries, '1911');
  assert.equal(r1.length, 4);
  assert.ok(r1.every((e) => e.item.includes('1911')));
  assert.ok(r1.filter((e) => e.item === 'M1911 Mag Unlock').length === 3);
  const r2 = searchEntries(entries, '1911 mag unlock');
  assert.equal(r2.length, 3);
  assert.ok(r2.every((e) => e.item === 'M1911 Mag Unlock'));
  const r3 = searchEntries(entries, 'mixer');
  assert.equal(r3.length, 2);
  assert.ok(r3.every((e) => e.item === 'Mixing Station'));
  assert.deepEqual(searchEntries(entries, 'where is my'), []); // stopwords only
});

function makeCtx(overrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adb-spoiler-'));
  const config = { discordOwnerId: 'owner-1', dataDir, basePort: 39000, publicHost: 'ap.example.com', hintsEnabled: true, maxAttachmentBytes: 1e6, ...(overrides.config || {}) };
  const db = overrides.db || new Store(path.join(dataDir, 'db.json'));
  return {
    config, db, ap: realAp, userId: overrides.userId || 'user-1', userName: 't',
    options: {}, attachments: {}, subcommand: overrides.subcommand || null,
    subOptions: overrides.subOptions || {}, modal: null,
  };
}

function setupMw(ctx, { spoilerAccess = 'host', status = 'running', withLog = true } = {}) {
  const mw = { name: 'g', status, port: 39001, userIds: ['user-1', '222'], spoilerAccess, seed: '1' };
  ctx.db.setMultiworld('g', mw);
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'Schedule I' });
  ctx.db.setPlayer('222', { slot: 'Bob', game: 'Schedule I' });
  const dir = multiworldDir(ctx.config, mw);
  fs.mkdirSync(path.join(dir, 'output'), { recursive: true });
  mw.spoiler = path.join(dir, 'output', 'AP_1_Spoiler.txt');
  fs.writeFileSync(mw.spoiler, SPOILER);
  ctx.db.setMultiworld('g', mw);
  if (withLog && status === 'running') {
    fs.writeFileSync(path.join(dir, 'server.log'), [
      '[MultiServer at 2026-01-02 03:04:05,678]: (Team #1) Alice sent M1911 Mag Unlock to Alice (Hyland Point|Stash at fountain)',
      '',
    ].join('\n'));
  }
  return mw;
}

test('/spoiler search: host-only by default, unfound matches ranked, found ones excluded', async () => {
  assert.equal(PERMISSIONS.spoiler, 'all');
  assert.ok(COMMAND_DEFINITIONS.some((d) => d.name === 'spoiler'));

  const ctx = makeCtx();
  setupMw(ctx, { spoilerAccess: 'host' });
  // non-host denied
  await assert.rejects(
    () => handleCommand('spoiler', { ...ctx, subcommand: 'search', subOptions: { text: '1911', multiworld: 'g' } }),
    /host-only/,
  );
  // host can search
  ctx.db.addHost('user-1');
  const out = await handleCommand('spoiler', { ...ctx, subcommand: 'search', subOptions: { text: '1911', multiworld: 'g' } });
  assert.match(out, /3 unfound matches \(1 already found\)/);
  assert.match(out, /M1911 Mag Unlock/);
  assert.match(out, /Golden M1911/);
  assert.doesNotMatch(out, /Stash at fountain/); // already sent -> excluded
  assert.match(out, /Downtown\|Deal to dealer/); // still unfound, receiver shown
});

test('/spoiler search: public multiworld allows everyone; multiword AND-gate; cap with +N more', async () => {
  const ctx = makeCtx({ userId: 'user-1' }); // not a host
  setupMw(ctx, { spoilerAccess: 'public' });
  const out = await handleCommand('spoiler', { ...ctx, subcommand: 'search', subOptions: { text: 'mixer', multiworld: 'g' } });
  assert.match(out, /2 unfound matches/);
  assert.match(out, /Mixing Station/);
  // AND-gate: "1911 mag unlock" only matches M1911 Mag Unlock entries
  const out2 = await handleCommand('spoiler', { ...ctx, subcommand: 'search', subOptions: { text: '1911 mag unlock' } });
  assert.match(out2, /2 unfound matches/); // 3 ranked, 1 already found
  assert.ok(!out2.includes('Golden'));
  // no match
  const out3 = await handleCommand('spoiler', { ...ctx, subcommand: 'search', subOptions: { text: 'zzzz' } });
  assert.match(out3, /none unfound/);
});

test('/spoiler search on an ungenerated multiworld fails clearly', async () => {
  const ctx = makeCtx();
  ctx.db.setMultiworld('g', { name: 'g', status: 'setup', userIds: [], spoilerAccess: 'public' });
  await assert.rejects(
    () => handleCommand('spoiler', { ...ctx, subcommand: 'search', subOptions: { text: 'x', multiworld: 'g' } }),
    /generate it first/,
  );
});

test('loadSpoilerIndex parses and caches spoiler.json', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adb-sidx-'));
  const config = { dataDir, apDir: dataDir };
  const mw = { name: 'g' };
  const dir = multiworldDir(config, mw);
  fs.mkdirSync(dir, { recursive: true });
  mw.spoiler = path.join(dir, 's.txt');
  fs.writeFileSync(mw.spoiler, SPOILER);
  const index = loadSpoilerIndex(config, mw);
  assert.equal(index.locations.length, 7);
  assert.ok(Array.isArray(index.playthrough));
  assert.ok(fs.existsSync(path.join(dir, 'spoiler.json')));
  // second call reads the cache
  fs.writeFileSync(mw.spoiler, 'Locations:\n\nOther: Thing\n');
  assert.equal(loadSpoilerIndex(config, mw).locations.length, 7);
});

test('/setup-multiworld spoilers field validates and stores spoilerAccess', async () => {
  const ctx = makeCtx({ userId: 'owner-1' });
  ctx.modal = { fields: { name: 'g', spoilers: 'public' }, files: {} };
  await handleCommand('setup-multiworld', ctx);
  assert.equal(ctx.db.getMultiworld('g').spoilerAccess, 'public');
  const ctx2 = makeCtx({ userId: 'owner-1' });
  ctx2.modal = { fields: { name: 'h', spoilers: 'everyone' }, files: {} };
  await assert.rejects(() => handleCommand('setup-multiworld', ctx2), /spoilers: must be/);
  const ctx3 = makeCtx({ userId: 'owner-1' });
  ctx3.modal = { fields: { name: 'i' }, files: {} };
  await handleCommand('setup-multiworld', ctx3);
  assert.equal(ctx3.db.getMultiworld('i').spoilerAccess, 'host');
});

test('multiworld without mw.spoiler: spoiler is recovered from the output dir and persisted', async () => {
  const ctx = makeCtx();
  const mw = setupMw(ctx, { spoilerAccess: 'public' });
  mw.spoiler = undefined; // db entry without a spoiler path
  ctx.db.setMultiworld('g', mw);
  ctx.db.addHost('user-1');
  const out = await handleCommand('spoiler', { ...ctx, subcommand: 'search', subOptions: { text: 'mixer', multiworld: 'g' } });
  assert.match(out, /2 unfound matches/);
  assert.ok(ctx.db.getMultiworld('g').spoiler.endsWith('AP_1_Spoiler.txt'));
});

test('findSpoilerFile extracts the spoiler from the multidata zip when no txt exists on disk', async () => {
  const { buildZip } = await import('./zip.js');
  const ctx = makeCtx();
  const mw = setupMw(ctx, { spoilerAccess: 'public' });
  const dir = multiworldDir(ctx.config, mw);
  const zipPath = path.join(dir, 'output', 'AP_9.zip');
  fs.writeFileSync(zipPath, buildZip([{ name: 'AP_9_Spoiler.txt', data: Buffer.from(SPOILER), deflate: true }]));
  fs.rmSync(mw.spoiler);
  mw.spoiler = undefined;
  mw.multidata = zipPath;
  ctx.db.setMultiworld('g', mw);
  const found = realAp.findSpoilerFile(ctx.config, mw);
  assert.ok(found && found.endsWith('AP_9_Spoiler.txt'));
  assert.match(fs.readFileSync(found, 'utf8'), /Locations:/);
  // and the command works end to end
  ctx.db.addHost('user-1');
  const out = await handleCommand('spoiler', { ...ctx, subcommand: 'search', subOptions: { text: 'mixer', multiworld: 'g' } });
  assert.match(out, /Mixing Station/);
});
