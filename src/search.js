// Plain token search over spoiler entries — no NLP. A query token matches a
// candidate token when they are equal, share a common prefix of >= 3 chars
// (mixer~mixing, mag~magazine), or one contains the other with length >= 3
// (1911~M1911). A spoiler entry matches when every query token matches some
// token of its item or location name; results are ranked by similarity
// (exact token matches first, then prefix, then substring, then shorter name).
const STOPWORDS = new Set([
  'where', 'is', 'my', 'the', 'at', 'what', 'who', 'has', 'a', 'an', 's', 'to',
  'for', 'in', 'of', 'get', 'me', 'i', 'need', 'want', 'find', 'do', 'does',
  'how', 'cant', 'locate', 'search', 'look', 'much', 'many', 'still', 'left',
]);

export function tokenize(text) {
  return String(text).toLowerCase().split(/[^a-z0-9]+/).filter((t) => t && !STOPWORDS.has(t));
}

function commonPrefixLen(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  return i;
}

// 2 = exact, 1 = prefix, 0.5 = substring; -1 = no match
export function tokenScore(queryTok, candTok) {
  if (queryTok === candTok) return 2;
  if (commonPrefixLen(queryTok, candTok) >= 3) return 1;
  if (queryTok.length >= 3 && candTok.includes(queryTok)) return 0.5;
  if (candTok.length >= 3 && queryTok.includes(candTok)) return 0.5;
  return -1;
}

// entries: [{ item, location, ... }]; returns ranked [{ ...entry, score }]
export function searchEntries(entries, query) {
  const queryToks = tokenize(query);
  if (!queryToks.length) return [];
  const scored = [];
  for (const entry of entries) {
    const candToks = tokenize(`${entry.item} ${entry.location}`);
    let score = 0;
    let ok = true;
    for (const qt of queryToks) {
      let best = -1;
      for (const ct of candToks) best = Math.max(best, tokenScore(qt, ct));
      if (best < 0) { ok = false; break; }
      score += best;
    }
    if (ok) scored.push({ ...entry, score });
  }
  scored.sort((a, b) =>
    b.score - a.score ||
    Math.min(a.item.length, a.location.length) - Math.min(b.item.length, b.location.length) ||
    a.item.localeCompare(b.item));
  return scored;
}
