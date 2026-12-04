import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import YAML from 'yaml';
import { userIdsOf } from '../store.js';

// Archipelago accepts seeds in [0, 10^20); we stay well inside safe-integer
// range. A random seed is always picked explicitly when none is given.
export function resolveSeed(seed) {
  if (seed !== undefined && seed !== null && seed !== '') return Number(seed);
  return crypto.randomInt(1, 2 ** 48);
}

export function slugify(name) {
  const slug = name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'multiworld';
}

export function multiworldDir(config, mw) {
  return path.join(config.dataDir, 'multiworlds', slugify(mw.name));
}

export function multiServerSupportsLogtime(config) {
  try {
    return fs.readFileSync(path.join(config.apDir, 'MultiServer.py'), 'utf8').includes('--logtime');
  } catch {
    return false;
  }
}

export function logTail(logFile, maxChars = 2000) {
  try {
    return fs.readFileSync(logFile, 'utf8').slice(-maxChars);
  } catch {
    return '';
  }
}

function ensureDirs(dir) {
  fs.mkdirSync(path.join(dir, 'apworlds'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'Players'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'output'), { recursive: true });
}

function apEnv(config, mw) {
  return {
    ...process.env,
    SKIP_REQUIREMENTS_UPDATE: '1',
    XDG_DATA_HOME: path.join(config.dataDir, 'xdg', slugify(mw.name)),
  };
}

function runProcess(config, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(config.apPython, args, {
      cwd: config.apDir,
      env: options.env || apEnv(config, options.multiworld || { name: 'default' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    const timer = options.timeoutMs
      ? setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Process timed out')); }, options.timeoutMs)
      : null;
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`Process exited with code ${code}\n${stdout.slice(-2000)}\n${stderr.slice(-2000)}`));
    });
  });
}

const appRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');

export function apRequirementsPath() {
  return path.join(appRoot, 'docker', 'requirements-ap.txt');
}

// The boot self-update can change docker/requirements-ap.txt without an image
// rebuild, while the venv is baked into the image — so re-sync the venv against
// the requirements file on every boot. pip is a fast no-op when everything is
// already installed. Core worlds import some of these packages at load time
// (e.g. worlds/osrs imports requests); a missing package makes that world fail
// to load and its game ungeneratable ("No world found to handle game ...").
export async function ensureApRequirements(config, reqPath = apRequirementsPath()) {
  if (!fs.existsSync(config.apPython) || !fs.existsSync(reqPath)) return false;
  await runProcess(config, ['-m', 'pip', 'install', '--quiet', '--no-cache-dir', '-r', reqPath], { timeoutMs: 300000 });
  return true;
}

// Worlds can ship per-player files at the root of the generated AP_*.zip
// (e.g. Minecraft's AP_<seed>_P1_<player>.apmc) that the player must load
// in their game. Extracts every root-level file except subfolders (data/),
// the spoiler/hints logs and the multidata archive itself, into outDir.
// Returns a list of { entry, player, path } where `player` is parsed from
// AP's "<zipbase>_P<n>_<name>.<ext>" entry naming (falling back to the plain
// basename). Pure JS (zlib) so no extra dependency is needed; handles stored
// (0) and deflated (8) entries.
// Read one entry from a zip archive (central directory + local header).
// Returns the inflated Buffer, or null when the entry is absent.
export function extractZipEntry(zipPath, entryName) {
  const buf = fs.readFileSync(zipPath);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65536); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error(`${zipPath} is not a zip archive`);
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('corrupt zip central directory');
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    off += 46 + nameLen + extraLen + commentLen;
    if (name !== entryName) continue;
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataOff = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataOff, dataOff + compSize);
    if (method === 0) return Buffer.from(raw);
    if (method === 8) return zlib.inflateRawSync(raw);
    return null;
  }
  return null;
}

// Locate the spoiler for a multiworld: the persisted mw.spoiler path, else the
// output dir, else the *_Spoiler.txt entry extracted from the multidata zip.
// Returns the path or null.
export function findSpoilerFile(config, mw) {
  if (mw.spoiler && fs.existsSync(mw.spoiler)) return mw.spoiler;
  const outDir = path.join(multiworldDir(config, mw), 'output');
  try {
    const files = fs.readdirSync(outDir);
    const zipBase = mw.multidata ? path.basename(mw.multidata).replace(/\.zip$/i, '') : null;
    const spoilers = files.filter((f) => /_Spoiler\.txt$/i.test(f));
    const pick = spoilers.find((f) => zipBase && f.startsWith(zipBase)) || spoilers.sort().pop();
    if (pick) return path.join(outDir, pick);
    if (zipBase && mw.multidata && fs.existsSync(mw.multidata)) {
      const data = extractZipEntry(mw.multidata, `${zipBase}_Spoiler.txt`);
      if (data) {
        const dest = path.join(outDir, `${zipBase}_Spoiler.txt`);
        fs.writeFileSync(dest, data);
        return dest;
      }
    }
  } catch { /* fall through */ }
  return null;
}

export function extractPlayerFiles(zipPath, outDir) {
  const buf = fs.readFileSync(zipPath);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65536); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error(`${zipPath} is not a zip archive`);
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  fs.mkdirSync(outDir, { recursive: true });
  const skipName = /_(spoiler|hints)\.txt$/i;
  const skipExt = new Set(['zip', 'archipelago', 'yaml', 'yml']);
  const out = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('corrupt zip central directory');
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    off += 46 + nameLen + extraLen + commentLen;
    const dot = name.lastIndexOf('.');
    if (name.endsWith('/') || name.includes('/') || dot <= 0) continue;
    if (skipName.test(name)) continue;
    if (skipExt.has(name.slice(dot + 1).toLowerCase())) continue;
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataOff = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataOff, dataOff + compSize);
    let data = null;
    if (method === 0) data = raw;
    else if (method === 8) data = zlib.inflateRawSync(raw);
    if (!data) continue;
    const dest = path.join(outDir, name);
    fs.writeFileSync(dest, data);
    const stem = name.slice(0, dot);
    const m = stem.match(/^(?:.+)_P\d+_(.+)$/);
    out.push({ entry: name, player: m ? m[1] : stem, path: dest });
  }
  return out;
}

// .apworld files are global: uploaded once, they are installed into every
// multiworld's world directory at generation time.
export function apworldDir(config) {
  return path.join(config.dataDir, 'apworlds');
}

export function listApworlds(config) {
  try {
    return fs.readdirSync(apworldDir(config)).filter((f) => f.toLowerCase().endsWith('.apworld')).sort();
  } catch {
    return [];
  }
}

export function saveApworld(config, filename, buffer) {
  const dir = apworldDir(config);
  fs.mkdirSync(dir, { recursive: true });
  const safeName = path.basename(filename);
  fs.writeFileSync(path.join(dir, safeName), buffer);
  return safeName;
}

// AP loads custom apworlds from <apDir>/custom_worlds when the install dir is
// writable (our container runs as root, so it always is), and from
// $XDG_DATA_HOME/Archipelago/worlds otherwise. Install into both so the
// apworlds are found either way.
export function installApworlds(config, mw) {
  const srcDir = apworldDir(config);
  const files = listApworlds(config);
  const targets = [
    path.join(config.apDir, 'custom_worlds'),
    path.join(config.dataDir, 'xdg', slugify(mw.name), 'Archipelago', 'worlds'),
  ];
  for (const dir of targets) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    for (const file of files) {
      fs.copyFileSync(path.join(srcDir, file), path.join(dir, file));
    }
  }
  return targets[0];
}

export function stagePlayers(config, db, mw) {
  const playersDir = path.join(multiworldDir(config, mw), 'Players');
  fs.rmSync(playersDir, { recursive: true, force: true });
  fs.mkdirSync(playersDir, { recursive: true });
  const staged = [];
  for (const userId of userIdsOf(mw)) {
    for (const world of db.getWorlds(userId)) {
      const src = path.join(config.dataDir, 'players', userId, `${world.slot}.yaml`);
      if (!fs.existsSync(src)) continue;
      const dest = path.join(playersDir, `${world.slot}.yaml`);
      // AP takes the slot name from the yaml's "name" field, not the file
      // name — rewrite it so a custom slot name chosen at /register is the
      // slot name in the generated multiworld (the uploaded original in
      // dataDir/players is left untouched).
      try {
        const doc = YAML.parse(fs.readFileSync(src, 'utf8'));
        if (doc && typeof doc === 'object' && String(doc.name ?? '') !== world.slot) {
          doc.name = world.slot;
          fs.writeFileSync(dest, YAML.stringify(doc));
        } else {
          fs.copyFileSync(src, dest);
        }
      } catch {
        fs.copyFileSync(src, dest);
      }
      staged.push(world.slot);
    }
  }
  return staged;
}

// Slot names staged at generation time (Players/<slot>.yaml) — the slots the
// generated multiworld actually contains, even when nobody is joined anymore.
export function stagedSlotNames(config, mw) {
  try {
    return fs.readdirSync(path.join(multiworldDir(config, mw), 'Players'))
      .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'))
      .map((f) => f.replace(/\.ya?ml$/i, ''));
  } catch {
    return [];
  }
}

export async function generateMultiworld(config, db, mw, seed) {
  ensureDirs(multiworldDir(config, mw));
  installApworlds(config, mw);
  const staged = stagePlayers(config, db, mw);
  if (staged.length === 0) {
    throw new Error(`No players joined this multiworld yet. Players must /register multiworld: ${mw.name} first.`);
  }
  const outputDir = path.join(multiworldDir(config, mw), 'output');
  const seedNumber = resolveSeed(seed);
  // scripts/ap_chains.py runs the same generation as Generate.py and also
  // writes chains.json (the requirements graph for /spoiler ... map:true).
  const args = [
    path.join(appRoot, 'scripts', 'ap_chains.py'),
    '--player_files_path', path.join(multiworldDir(config, mw), 'Players'),
    '--outputpath', outputDir,
    '--chains_out', path.join(multiworldDir(config, mw), 'chains.json'),
    '--log_level', 'warning',
    '--seed', String(seedNumber),
  ];
  const { stdout } = await runProcess(config, args, { env: apEnv(config, mw), game: mw, timeoutMs: 30 * 60 * 1000 });
  const files = fs.readdirSync(outputDir).filter((f) => f.endsWith('.zip'));
  if (files.length === 0) throw new Error(`Generation produced no .zip output.\n${stdout.slice(-2000)}`);
  files.sort();
  const zipFile = files[files.length - 1];
  const match = zipFile.match(/^AP_(\d+)\.zip$/);
  return {
    multidata: path.join(outputDir, zipFile),
    spoiler: path.join(outputDir, zipFile.replace(/\.zip$/, '_Spoiler.txt')),
    seed: match ? match[1] : zipFile,
    seedNumber,
    players: staged,
    log: stdout,
  };
}

const runningServers = new Map();

export function startMultiworld(config, db, mw, port) {
  ensureDirs(multiworldDir(config, mw));
  installApworlds(config, mw);
  if (!mw.multidata || !fs.existsSync(mw.multidata)) {
    throw new Error('Game has not been generated yet.');
  }
  const logFile = path.join(multiworldDir(config, mw), 'server.log');
  const logStream = fs.openSync(logFile, 'a');
  const args = [
    path.join(config.apDir, 'MultiServer.py'),
    mw.multidata,
    '--host', '0.0.0.0',
    '--port', String(port),
    '--auto_shutdown', '0',
    '--loglevel', 'info',
    '--release_mode', 'enabled', // lets players /unregister release their own removed slots via !release
  ];
  if (multiServerSupportsLogtime(config)) args.push('--logtime');
  if (mw.password) args.push('--password', mw.password);
  // optional admin password (set in /setup-multiworld): enables !admin remote
  // admin for humans; the bridge itself runs console commands on stdin and
  // never needs it. Stored per multiworld, never sent to Discord.
  if (mw.adminPassword) args.push('--server_password', mw.adminPassword);
  const child = spawn(config.apPython, args, {
    cwd: config.apDir,
    env: apEnv(config, mw),
    // stdin stays a pipe: host console commands (/send, /option, ...) are
    // written there by consoleCommand(); stdout/stderr go to the log file
    stdio: ['pipe', logStream, logStream],
    detached: false,
  });
  child.unref();
  runningServers.set(mw.name, child);
  return { pid: child.pid, logFile };
}

export function stopMultiworld(config, mw) {
  closeProbeDaemon(mw);
  const child = runningServers.get(mw.name);
  if (child) {
    try { child.kill('SIGTERM'); } catch { /* already dead */ }
    runningServers.delete(mw.name);
    return true;
  }
  if (mw.pid) {
    try { process.kill(mw.pid, 'SIGTERM'); return true; } catch { return false; }
  }
  return false;
}

// One long-lived probe process per mw, holding one websocket per player
// slot. Reusing the connections means the AP server sees a join/leave notice
// only when the daemon starts or a socket drops — not on every poll.
const probeDaemons = new Map(); // "name:port" -> daemon handle

export function closeProbeDaemon(mw) {
  const key = `${mw.name}:${mw.port}`;
  const d = probeDaemons.get(key);
  if (d) {
    try { d.proc.kill(); } catch { /* already dead */ }
    probeDaemons.delete(key);
  }
}

async function daemonRequest(config, mw, req, timeoutMs, knownSlots) {
  const key = `${mw.name}:${mw.port}`;
  let d = probeDaemons.get(key);
  if (!d || d.dead) {
    const args = [config.apProbeScript, '--daemon', '--host', 'localhost', '--port', String(mw.port), '--ap-version', config.apVersion, '--timeout', '20'];
    if (mw.password) args.push('--password', mw.password);
    if (knownSlots.length) args.push('--slots', knownSlots.join(','));
    const proc = spawn(config.apPython, args, { env: { ...process.env, SKIP_REQUIREMENTS_UPDATE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
    d = { proc, dead: false, buf: '', waiters: [] };
    proc.stdout.on('data', (chunk) => {
      d.buf += chunk.toString();
      let idx;
      while ((idx = d.buf.indexOf('\n')) >= 0) {
        const line = d.buf.slice(0, idx);
        d.buf = d.buf.slice(idx + 1);
        const w = d.waiters.shift();
        if (w) { try { w.resolve(JSON.parse(line)); } catch { w.resolve({ error: 'bad probe response' }); } }
      }
    });
    proc.stderr.on('data', (c) => console.error(`[probe:${mw.name}] ${String(c).trimEnd()}`));
    proc.on('exit', (code) => {
      d.dead = true;
      if (probeDaemons.get(key) === d) probeDaemons.delete(key);
      for (const w of d.waiters.splice(0)) w.resolve({ error: `probe daemon exited (${code})` });
    });
    probeDaemons.set(key, d);
  }
  return new Promise((resolve) => {
    const w = { resolve };
    d.waiters.push(w);
    try {
      d.proc.stdin.write(JSON.stringify(req) + '\n');
    } catch {
      d.proc.kill();
      resolve({ error: 'probe daemon not writable' });
      return;
    }
    setTimeout(() => {
      const i = d.waiters.indexOf(w);
      if (i >= 0) {
        d.waiters.splice(i, 1);
        d.proc.kill(); // stuck daemon; next request respawns it
        resolve({ error: 'probe request timed out' });
      }
    }, timeoutMs);
  });
}

export function isServerProcessAlive(mw) {
  if (!mw.pid) return false;
  try { process.kill(mw.pid, 0); return true; } catch { return false; }
}

function probePort(port, host, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect(port, host);
    socket.once('connect', () => { socket.end(); resolve(true); });
    socket.once('error', () => resolve(false));
    setTimeout(() => { socket.destroy(); resolve(false); }, timeoutMs);
  });
}

export function isPortListening(port, host = null, timeoutMs = 1000) {
  const hosts = host ? [host] : ['127.0.0.1', '::1'];
  return Promise.all(hosts.map((h) => probePort(port, h, timeoutMs))).then((rs) => rs.some(Boolean));
}

export async function waitForPort(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isPortListening(port, null, 1000)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

// MultiServer logs item sends as "(Team #N) <sender> sent <item> to <receiver> (<location>)";
// AP's own log files prefix that with "[Server at <time>]: ", stdout with "[<time>] " when run
// with --logtime (the bridge passes it) and with no prefix at all otherwise.
export function parseItemSendsText(text) {
  const sends = [];
  const re = /^(?:(?:\[[^\]]+ at ([^\]]+)\]|\[([^\]]+)\]):?)?\s*\(Team #\d+\) (.+) sent (.+) to (.+) \((.+)\)$/gm;
  let m;
  while ((m = re.exec(text)) !== null) {
    sends.push({ at: m[1] || m[2] || '', sender: m[3], item: m[4], receiver: m[5], location: m[6] });
  }
  return sends;
}

export function parseItemSends(logFile) {
  try {
    return parseItemSendsText(fs.readFileSync(logFile, 'utf8'));
  } catch {
    return [];
  }
}

// Join/leave notices are broadcast (and logged) as
// "Notice (all): <name> (Team #N) <verb> <game> has joined. Client(v), [tags]."
// resp. "... has left the game." / "... has stopped <verb> the game." Clients
// with a TextOnly/HintGame/Tracker tag log "viewing"/"hinting"/"tracking"
// instead of "playing" — only plain "playing" joins count as a real game
// connection. The probe daemon holds one TextOnly socket per slot, so the
// datastorage client_status stays set even after the real client leaves; the
// log is the only reliable source for "currently connected".
export function parseConnectionEventsText(text) {
  const prefix = '^(?:(?:\\[[^\\]]+ at [^\\]]+\\]|\\[[^\\]]+\\]):?)?\\s*Notice \\(all\\): ';
  const reJoin = new RegExp(`${prefix}(.+) \\(Team #\\d+\\) (playing|viewing|hinting|tracking) .+ has joined\\.`, 'gm');
  const rePart = new RegExp(`${prefix}(.+) \\(Team #\\d+\\) has (left|stopped \\w+) the game\\.`, 'gm');
  const events = [];
  let m;
  while ((m = reJoin.exec(text)) !== null) events.push({ i: m.index, name: m[1], real: m[2] === 'playing', join: true });
  // "left" and "stopped playing" end a real game connection (a goal-reached
  // client that keeps a TextOnly socket for chat logs "stopped playing", not
  // "left"); "stopped viewing/hinting/tracking" is a text-only socket and must
  // not remove a real game connection the same slot may still hold.
  while ((m = rePart.exec(text)) !== null) events.push({ i: m.index, name: m[1], real: m[2] === 'left' || m[2] === 'stopped playing', join: false });
  events.sort((a, b) => a.i - b.i);
  const connected = new Set();
  for (const e of events) {
    if (e.join) { if (e.real) connected.add(e.name); }
    else if (e.real) connected.delete(e.name);
  }
  return connected;
}

// Slot names with a real game client currently connected, parsed from the
// server log; null when the log can't be read (caller falls back to probe).
export function parseConnectionEvents(logFile) {
  try {
    return parseConnectionEventsText(fs.readFileSync(logFile, 'utf8'));
  } catch {
    return null;
  }
}

// AP spoiler entry lines are "<location> (<finder>): <item> (<receiver>)" with
// multiple players, or "<location>: <item>" with one player. Item names can
// themselves contain ": " (e.g. "Bundle: X"), so the player suffixes are the
// reliable anchors.
function parseSpoilerEntryLine(line) {
  let m = line.match(/^\s*(.*?) \(([^)]+)\): (.*?) \(([^)]+)\)\s*$/); // loc (finder): item (receiver)
  if (m) return { location: m[1], finder: m[2], item: m[3], receiver: m[4] };
  m = line.match(/^\s*(.*?): (.*?) \(([^)]+)\)\s*$/); // loc: item (receiver)
  if (m) return { location: m[1], finder: null, item: m[2], receiver: m[3] };
  m = line.match(/^\s*(.*?): (.*?)\s*$/); // loc: item (single player)
  if (m && m[1] && m[2]) return { location: m[1], finder: null, item: m[2], receiver: null };
  return null;
}

export function parseSpoilerLocations(text) {
  const lines = String(text).split('\n');
  const start = lines.findIndex((l) => l.trim() === 'Locations:');
  const entries = [];
  if (start >= 0) {
    for (let i = start + 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) {
        if (entries.length) break; // blank line after entries ends the section
        continue;
      }
      if (/^[A-Za-z][A-Za-z ]*:$/.test(line.trim())) break; // next section header, e.g. "Playthrough:"
      const e = parseSpoilerEntryLine(line);
      if (e) entries.push(e);
    }
  }
  return entries;
}

// The Playthrough section is "Sphere N: { <entry lines> }" — sphere N holds the
// locations reachable once all earlier spheres' items are collected, so the
// spheres are the recursive "what unlocks what" map.
export function parseSpoilerPlaythrough(text) {
  const lines = String(text).split('\n');
  const start = lines.findIndex((l) => l.trim() === 'Playthrough:');
  const spheres = [];
  if (start >= 0) {
    let current = null;
    for (let i = start + 1; i < lines.length; i++) {
      const line = lines[i];
      const head = line.match(/^(\d+): \{\s*$/);
      if (head) {
        current = { sphere: Number(head[1]), entries: [] };
        spheres.push(current);
        continue;
      }
      if (current && line.trim() === '}') { current = null; continue; }
      if (current) {
        const e = parseSpoilerEntryLine(line);
        if (e) current.entries.push(e);
      }
    }
  }
  return spheres;
}

// Requirements graph for a multiworld (chains.json, written at generation
// time). Returns null when the file is absent.
export function loadChains(config, mw) {
  try {
    return JSON.parse(fs.readFileSync(path.join(multiworldDir(config, mw), 'chains.json'), 'utf8'));
  } catch {
    return null;
  }
}

// Make sure the edges for one chain key exist. Huge seeds are generated in
// lazy mode (spheres only); the first map query for an uncovered target pays
// one regeneration in a Python subprocess, merged into chains.json.
export async function ensureChainEdges(config, db, mw, key) {
  const chains = loadChains(config, mw);
  if (!chains || chains.edges?.[key]) return chains;
  // Multiworlds without a stored seedNumber fall back to the spoiler header line
  // "Archipelago Version X - Seed: N" carries the true numeric seed (the zip
  // name can be a custom seed_name, so mw.seed is not reliable here).
  let seed = mw.seedNumber ?? null;
  if (seed == null && mw.spoiler && fs.existsSync(mw.spoiler)) {
    const m = fs.readFileSync(mw.spoiler, 'utf8').match(/Seed:\s*(\d+)/);
    if (m) seed = Number(m[1]);
  }
  if (seed == null || !Number.isFinite(seed)) {
    throw new Error(`Cannot rebuild the requirements graph for "${mw.name}": no seed stored.`);
  }
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-chains-'));
  try {
    await runProcess(config, [
      path.join(appRoot, 'scripts', 'ap_chains.py'),
      '--player_files_path', path.join(multiworldDir(config, mw), 'Players'),
      '--outputpath', tmpOut,
      '--chains_out', path.join(multiworldDir(config, mw), 'chains.json'),
      '--seed', String(seed),
      '--target', key,
      '--log_level', 'warning',
    ], { env: apEnv(config, mw), multiworld: mw, timeoutMs: 30 * 60 * 1000 });
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
  return loadChains(config, mw);
}

// Parsed spoiler for a multiworld, cached as spoiler.json next to the
// multiworld dir; re-indexed lazily when missing. Returns { locations, playthrough }.
export function loadSpoilerIndex(config, mw) {
  const indexFile = path.join(multiworldDir(config, mw), 'spoiler.json');
  try {
    const cached = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    if (Array.isArray(cached)) return { locations: cached, playthrough: [] }; // array-only cache (locations, no playthrough)
    return cached;
  } catch { /* re-index below */ }
  if (!mw.spoiler || !fs.existsSync(mw.spoiler)) {
    throw new Error(`No spoiler for multiworld "${mw.name}" — generate it first (/multiworld action: start).`);
  }
  const text = fs.readFileSync(mw.spoiler, 'utf8');
  const index = { locations: parseSpoilerLocations(text), playthrough: parseSpoilerPlaythrough(text) };
  try {
    fs.writeFileSync(indexFile, JSON.stringify(index));
  } catch { /* best effort */ }
  return index;
}

export async function probe(config, mw, mode, slot, timeoutMs, knownSlots, onlySlots) {
  const slots = knownSlots || [];
  const req = { mode, slot: slot ?? null, only: onlySlots?.length ? onlySlots : null };
  let response = await daemonRequest(config, mw, req, timeoutMs, slots);
  if (response.error) response = await daemonRequest(config, mw, req, timeoutMs, slots);
  if (response.error) throw new Error(response.error);
  return response;
}

// Sends a text command (e.g. "!release") as the given slot over the multiworld's
// persistent probe daemon. Used by /release.
export async function say(config, mw, slotName, text) {
  const req = { mode: 'say', name: slotName, text };
  let response = await daemonRequest(config, mw, req, 15000, [slotName]);
  if (response.error) response = await daemonRequest(config, mw, req, 15000, [slotName]);
  if (response.error) throw new Error(response.error);
  return response;
}

// Runs a server console command (e.g. "send Bob Sword") on the multiworld's
// MultiServer process via its stdin — the same console a human would use, so
// nothing is attributed to a player slot in chat (unlike "!admin <cmd>",
// which the server broadcasts as "<slot>: !admin <cmd>"). Console replies are
// printed to stdout, which the bridge redirects into server.log; the new tail
// lines after the command are collected and returned as the reply.
export async function consoleCommand(config, mw, command, waitMs = 2000) {
  const child = runningServers.get(mw.name);
  if (!child || !child.stdin || !child.stdin.writable) {
    throw new Error(`The server process for "${mw.name}" is not running in this bridge process (restart it with /start).`);
  }
  const logFile = path.join(multiworldDir(config, mw), 'server.log');
  let lastSize = null;
  try { lastSize = fs.statSync(logFile).size; } catch { /* no log yet */ }
  child.stdin.write(`/${command}\n`);
  const deadline = Date.now() + waitMs;
  let lastGrow = Date.now();
  let tail = '';
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    let size;
    try { size = fs.statSync(logFile).size; } catch { continue; }
    if (lastSize === null) { lastSize = size; continue; } // skip pre-existing log content
    if (size > lastSize) {
      const fd = fs.openSync(logFile, 'r');
      const buf = Buffer.alloc(size - lastSize);
      fs.readSync(fd, buf, 0, buf.length, lastSize);
      fs.closeSync(fd);
      tail += buf.toString('utf8');
      lastSize = size;
      lastGrow = Date.now();
    } else if (tail && Date.now() - lastGrow > 400) break; // reply settled
  }
  const replies = tail.split('\n').map((l) => l.trim()).filter(Boolean);
  return { ok: true, replies };
}
