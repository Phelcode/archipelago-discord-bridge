import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { handleCommand, PERMISSIONS, COMMAND_DEFINITIONS } from '../src/discord/commands.js';
import * as realAp from '../src/ap/manager.js';
import { multiworldDir } from '../src/ap/manager.js';
import { chainKey, chainSize, pickFewestChecks, expandChain, renderChainLines, fenceChainBlocks } from '../src/chains.js';

// Minimal chains.json: A requires B and C; B requires D; C requires D (shared).
const CHAINS = {
  version: 1,
  lazy: false,
  spheres: {},
  edges: {
    'Loc A|Alice': [
      { key: 'Loc B|Alice', location: 'Loc B', finder: 'Alice', item: 'Item B', receiver: 'Alice', sphere: 1 },
      { key: 'Loc C|Bob', location: 'Loc C', finder: 'Bob', item: 'Item C', receiver: 'Bob', sphere: 2 },
    ],
    'Loc B|Alice': [
      { key: 'Loc D|Bob', location: 'Loc D', finder: 'Bob', item: 'Item D', receiver: 'Bob', sphere: 0 },
    ],
    'Loc C|Bob': [
      { key: 'Loc D|Bob', location: 'Loc D', finder: 'Bob', item: 'Item D', receiver: 'Bob', sphere: 0 },
    ],
    'Loc D|Bob': [],
    'Loc E|Alice': [],
  },
};

test('chainSize counts unique checks in the requirement subtree (shared nodes once)', () => {
  assert.equal(chainSize(CHAINS, 'Loc A|Alice'), 4); // A, B, C, D
  assert.equal(chainSize(CHAINS, 'Loc B|Alice'), 2); // B, D
  assert.equal(chainSize(CHAINS, 'Loc E|Alice'), 1);
});

test('pickFewestChecks picks the candidate with the smallest chain', () => {
  const a = { location: 'Loc A', finder: 'Alice' };
  const e = { location: 'Loc E', finder: 'Alice' };
  assert.equal(pickFewestChecks(CHAINS, [a, e]), e);
  assert.equal(pickFewestChecks(null, [a, e]), a); // no data -> first
});

test('expandChain is DFS, dedups shared nodes with repeated flag, honors depth', () => {
  const nodes = expandChain(CHAINS, 'Loc A|Alice');
  assert.deepEqual(nodes.map((n) => n.key), ['Loc B|Alice', 'Loc D|Bob', 'Loc C|Bob', 'Loc D|Bob']);
  assert.deepEqual(nodes.map((n) => !!n.repeated), [false, false, false, true]);
  const d0 = expandChain(CHAINS, 'Loc A|Alice', { depth: 0 });
  assert.deepEqual(d0.map((n) => n.key), ['Loc B|Alice', 'Loc C|Bob']); // D not expanded
});

test('renderChainLines indents by depth, marks found and repeated', () => {
  const root = { location: 'A', finder: 'Alice', item: 'Item A', receiver: 'Alice' };
  const nodes = expandChain(CHAINS, 'Loc A|Alice');
  const lines = renderChainLines(root, nodes, new Set(['Loc D']));
  assert.equal(lines[0], 'A (Alice) -> Item A -> Alice');
  assert.match(lines[1], /^  Loc B \(Alice\) -> Item B -> Alice/);
  assert.match(lines[2], /^    Loc D \(Bob\) -> Item D -> Bob ✅/);
  assert.match(lines[4], /^    Loc D ↩/);
});

test('fenceChainBlocks keeps every block self-contained (chunker-safe)', () => {
  const lines = Array.from({ length: 75 }, (_, i) => `line ${i}`);
  const out = fenceChainBlocks(lines, 30);
  const blocks = out.split('\n\n');
  assert.equal(blocks.length, 3);
  for (const b of blocks) assert.ok(b.startsWith('```\n') && b.endsWith('\n```'));
  assert.equal(blocks[0].split('\n').length - 2, 30);
});

const SPOILER = [
  'Locations:',
  '',
  'Loc A (Alice): Relic A (Alice)',
  'Loc B (Alice): Item B (Alice)',
  'Loc C (Bob): Item C (Bob)',
  'Loc D (Bob): Item D (Bob)',
  'Loc E (Alice): Item E (Alice)',
].join('\n');

function makeCtx() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adb-chains-'));
  const config = { discordOwnerId: 'owner-1', dataDir, basePort: 39000, publicHost: 'ap.example.com', hintsEnabled: true, maxAttachmentBytes: 1e6 };
  const db = new Store(path.join(dataDir, 'db.json'));
  return {
    config, db, ap: realAp, userId: 'user-1', userName: 't',
    options: {}, attachments: {}, subcommand: null, subOptions: {}, modal: null,
  };
}

test('/spoiler search map:true shows the full chain of the fewest-checks unfound match', async () => {
  assert.equal(PERMISSIONS.spoiler, 'all');
  assert.ok(COMMAND_DEFINITIONS.some((d) => d.name === 'spoiler'));
  const ctx = makeCtx();
  const mw = { name: 'g', status: 'running', port: 39001, userIds: ['user-1'], spoilerAccess: 'public', seed: '1', seedNumber: 1 };
  ctx.db.setMultiworld('g', mw);
  ctx.db.setPlayer('user-1', { slot: 'Alice', game: 'Schedule I' });
  ctx.db.addHost('user-1');
  const dir = multiworldDir(ctx.config, mw);
  fs.mkdirSync(path.join(dir, 'output'), { recursive: true });
  mw.spoiler = path.join(dir, 'output', 'AP_1_Spoiler.txt');
  fs.writeFileSync(mw.spoiler, SPOILER);
  fs.writeFileSync(path.join(dir, 'chains.json'), JSON.stringify(CHAINS));
  ctx.db.setMultiworld('g', mw);

  const out = await handleCommand('spoiler', { ...ctx, subcommand: 'search', subOptions: { text: 'item', multiworld: 'g', map: true } });
  assert.match(out, /Chain for `Loc [DE]`/); // smallest chains (1 check each), fewest-checks pick
  assert.match(out, /1 checks total/);

  const outA = await handleCommand('spoiler', { ...ctx, subcommand: 'search', subOptions: { text: 'relic', multiworld: 'g', map: true } });
  assert.match(outA, /Chain for `Loc A`/);
  assert.match(outA, /4 checks total/);
  assert.match(outA, /Item B/);
  assert.match(outA, /D ↩/); // shared node shown once in full
  assert.ok(outA.includes('```')); // fenced for chunking
});
