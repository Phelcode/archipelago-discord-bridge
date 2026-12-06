import fs from 'node:fs';
import path from 'node:path';
import { userIdsOf } from './store.js';

// Watches running games by tailing each game's MultiServer log — every item
// send is logged as "[MultiServer at <time>]: (Team #N) <sender> sent <item>
// to <receiver> (<location>)". No websocket connections, so no join/leave
// notices in mw. DMs blocked players only for items sent after their
// last-received cursor (the same list /received shows and advances), so
// blocking never replays old sends.
export async function pollRunningMultiworlds(config, db, apImpl, notify, reportError = async () => {}) {
  for (const mw of db.listMultiworlds()) {
    if (mw.status !== 'running' || !apImpl.isServerProcessAlive(mw)) continue;
    const blocked = userIdsOf(mw)
      .filter((id) => db.getPlayer(id) && db.blockedSlotsIn(id, mw).length)
      .map((id) => ({ id, slots: db.blockedSlotsIn(id, mw) }));
    if (!blocked.length) continue; // nobody blocked -> don't even read the log

    const logFile = path.join(apImpl.multiworldDir(config, mw), 'server.log');
    let text;
    try {
      text = fs.readFileSync(logFile, 'utf8');
    } catch {
      continue;
    }
    const lastNl = text.lastIndexOf('\n');
    if (lastNl < 0) continue;
    const complete = text.slice(0, lastNl + 1); // ignore a partially written last line
    mw.logOffset = lastNl + 1;
    db.setMultiworld(mw.name, mw);

    // lastReceivedIndex is a per-user cursor into the full list of sends to
    // that user's slots; only sends past the cursor are DM'd. The log offset
    // alone can't express this (it only advances while someone is blocked),
    // so the whole log is re-parsed and filtered per user.
    const sends = apImpl.parseItemSendsText(complete);
    for (const { id, slots } of blocked) {
      const mine = sends.filter((s) => slots.includes(s.receiver));
      const prefs = db.getPreference(id);
      const cursor = prefs.lastReceivedIndex?.[mw.name];
      // No cursor yet (first block): jump to the end of the log so a blocked
      // player is only DM'd about new sends.
      const seen = cursor === undefined ? mine.length : Math.min(cursor, mine.length);
      for (const s of mine.slice(seen)) {
        await notify(id, `\ud83d\udd14 You are marked blocked — **${s.sender}** sent you **${s.item}** (found at ${s.location}) in multiworld **${mw.name}**${s.at ? ` — ${s.at}` : ''}.`).catch((err) => {
          console.error(`[watch] could not DM ${id}: ${err.message}`);
          reportError('watch DM', err);
        });
      }
      if (cursor !== mine.length) {
        db.setPreference(id, 'lastReceivedIndex', { ...(prefs.lastReceivedIndex || {}), [mw.name]: mine.length });
      }
    }
  }
}

export function startWatcher(config, db, apImpl, notify, intervalMs = config.watchIntervalMs || 30000, reportError = async () => {}) {
  const timer = setInterval(() => {
    pollRunningMultiworlds(config, db, apImpl, notify, reportError).catch((err) => {
      console.error('[watch] tick failed:', err.message);
      return reportError('watch tick', err);
    });
  }, intervalMs);
  if (timer.unref) timer.unref();
  return () => clearInterval(timer);
}
