import fs from 'node:fs';
import path from 'node:path';

const EMPTY = () => ({ hosts: [], players: {}, worlds: {}, multiworlds: {}, preferences: {}, settings: {} });

// (player, mw) memberships are unique: a Discord user appears at most once
// per mw, but may be in several games. Dedupe on read as well as on write.
export function userIdsOf(mw) {
  return [...new Set(mw.userIds || [])];
}

export class Store {
  constructor(file) {
    this.file = file;
    this.data = EMPTY();
    this.load();
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data = { ...EMPTY(), ...parsed };
      this.data.preferences = this.data.preferences || {};
    } catch {
      this.data = EMPTY();
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }

  isHost(userId) {
    return this.data.hosts.includes(userId);
  }

  addHost(userId) {
    if (!this.data.hosts.includes(userId)) {
      this.data.hosts.push(userId);
      this.save();
    }
  }

  removeHost(userId) {
    this.data.hosts = this.data.hosts.filter((id) => id !== userId);
    this.save();
  }

  // A registered user can hold several worlds (slots), each from its own
  // yaml: players[userId] = { userId, slots: [slotName, ...] } and
  // worlds["<userId>:<slot>"] = { userId, slot, game }.
  getPlayer(userId) {
    const p = this.data.players[userId];
    if (!p) return null;
    const firstKey = `${userId}:${p.slots[0]}`;
    const first = this.data.worlds[firstKey] || {};
    return { userId, slots: [...p.slots], slot: p.slots[0], game: first.game };
  }

  setPlayer(userId, { slot, game }) {
    const key = `${userId}:${slot}`;
    this.data.worlds[key] = { userId, slot, game };
    const p = this.data.players[userId] || { userId, slots: [] };
    if (!p.slots.includes(slot)) p.slots.push(slot);
    this.data.players[userId] = p;
    this.save();
  }

  getWorlds(userId) {
    const p = this.data.players[userId];
    if (!p) return [];
    return p.slots.map((slot) => this.data.worlds[`${userId}:${slot}`]).filter(Boolean);
  }

  listWorlds() {
    return Object.values(this.data.worlds);
  }

  findWorldBySlot(slot) {
    return Object.values(this.data.worlds).find((w) => w.slot === slot) || null;
  }

  removeWorld(userId, slot) {
    delete this.data.worlds[`${userId}:${slot}`];
    const p = this.data.players[userId];
    if (p) {
      p.slots = p.slots.filter((s2) => s2 !== slot);
      if (!p.slots.length) delete this.data.players[userId];
    }
    this.save();
  }

  removePlayer(userId) {
    for (const slot of this.data.players[userId]?.slots || []) delete this.data.worlds[`${userId}:${slot}`];
    delete this.data.players[userId];
    this.save();
  }

  clearPlayers() {
    this.data.players = {};
    this.data.worlds = {};
    this.save();
  }

  // App-level settings set via /app-admin (override the env-based config at
  // runtime): { guildIds: [...], logChannelId: '...' }
  getSettings() {
    return this.data.settings || {};
  }

  setSettings(patch) {
    this.data.settings = { ...(this.data.settings || {}), ...patch };
    this.save();
  }

  setHosts(userIds) {
    this.data.hosts = [...new Set(userIds)];
    this.save();
  }

  getHosts() {
    return [...this.data.hosts];
  }

  getPreference(userId) {
    return this.data.preferences[userId] || {};
  }

  // The user's slots that are blocked (item-DM) in the given multiworld: the
  // global blocked flag covers every slot; blockedSlots maps mw name -> slots.
  blockedSlotsIn(userId, mw) {
    const pref = this.getPreference(userId);
    const mine = this.getWorlds(userId).map((w) => w.slot);
    if (pref.blocked === true) return mine;
    return (pref.blockedSlots?.[mw.name] || []).filter((s) => mine.includes(s));
  }

  setPreference(userId, key, value) {
    this.data.preferences[userId] = { ...(this.data.preferences[userId] || {}), [key]: value };
    this.save();
  }

  getMultiworld(name) {
    return this.data.multiworlds[name] || null;
  }

  setMultiworld(name, mw) {
    this.data.multiworlds[name] = mw;
    this.save();
  }

  removeMultiworld(name) {
    delete this.data.multiworlds[name];
    this.save();
  }

  listMultiworlds() {
    return Object.values(this.data.multiworlds);
  }
}
