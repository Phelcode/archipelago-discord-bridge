// Requirements graph over a multiworld, stored as chains.json next to the
// multiworld (written by scripts/ap_chains.py at generation time, or lazily
// per target on first use). Edges are "location X requires the item found at
// location Y" — one minimal witness per location (see ap_chains.py), so the
// set of nodes reachable from a target is exactly its minimal requirement
// chain, and its size is the "fewest checks" cost of unlocking the target.
//
// chains.json shape:
// { version: 1, lazy: bool,
//   spheres: { "<location>|<finder>": sphereNumber },
//   edges:   { "<location>|<finder>": [ { key, location, finder, item, receiver, sphere } ] } }

export function chainKey(entry) {
  return `${entry.location}|${entry.finder ?? ''}`;
}

export function parseChainKey(key) {
  const i = key.lastIndexOf('|');
  return { location: key.slice(0, i), finder: key.slice(i + 1) || null };
}

// Number of unique checks in the requirement subtree of key (memoized).
// This is the fewest-checks cost: edges are a minimal witness, so the
// reachable set equals the minimal set of checks needed for key.
export function chainSize(chains, key, memo = new Map()) {
  if (memo.has(key)) return memo.get(key);
  memo.set(key, 0); // cycle guard
  const seen = new Set([key]);
  const stack = [key];
  while (stack.length) {
    const k = stack.pop();
    for (const e of chains.edges?.[k] ?? []) {
      const ck = e.key ?? chainKey(e);
      if (!seen.has(ck)) { seen.add(ck); stack.push(ck); }
    }
  }
  const n = seen.size;
  memo.set(key, n);
  return n;
}

// Among candidate entries, pick the one with the fewest checks to unlock
// (ties broken by original order). Falls back to the first candidate when no
// chain data exists.
export function pickFewestChecks(chains, candidates) {
  if (!candidates.length) return null;
  if (!chains?.edges) return candidates[0];
  const memo = new Map();
  let best = null;
  let bestSize = Infinity;
  for (const c of candidates) {
    const size = chainSize(chains, chainKey(c), memo);
    if (size < bestSize) { best = c; bestSize = size; }
  }
  return best;
}

// Expand the requirement chain of key into a display tree.
// depth: max edge depth (Infinity = full chain). Returns a flat list of
// { key, location, finder, item, receiver, depth, repeated } in DFS order;
// `repeated` marks a node already expanded earlier in the tree (a back-ref,
// not hidden data — every unique check is printed once in full).
export function expandChain(chains, key, { depth = Infinity } = {}) {
  const out = [];
  const seen = new Set();
  const walk = (k, d) => {
    const edges = chains.edges?.[k] ?? [];
    for (const e of edges) {
      const ck = e.key ?? chainKey(e);
      const node = { key: ck, location: e.location ?? parseChainKey(ck).location,
        finder: e.finder ?? parseChainKey(ck).finder, item: e.item, receiver: e.receiver, depth: d };
      if (seen.has(ck)) { out.push({ ...node, repeated: true }); continue; }
      seen.add(ck);
      out.push(node);
      if (d < depth) walk(ck, d + 1);
    }
  };
  const rootEdges = chains.edges?.[key] ?? [];
  for (const e of rootEdges) {
    const ck = e.key ?? chainKey(e);
    const node = { key: ck, location: e.location ?? parseChainKey(ck).location,
      finder: e.finder ?? parseChainKey(ck).finder, item: e.item, receiver: e.receiver, depth: 0 };
    if (seen.has(ck)) { out.push({ ...node, repeated: true }); continue; }
    seen.add(ck);
    out.push(node);
    if (depth > 0) walk(ck, 1);
  }
  return out;
}

// Render a chain tree as text lines (one per node, indented by depth).
// found: Set of location names already sent (marked ✅). Each line is
// "<location> (<finder>) -> <item> -> <receiver>"; repeated nodes get ↩.
export function renderChainLines(root, nodes, found) {
  const lines = [`${root.location}${root.finder ? ` (${root.finder})` : ''}` +
    (root.item ? ` -> ${root.item}${root.receiver ? ` -> ${root.receiver}` : ''}` : '')];
  for (const n of nodes) {
    const pad = '  '.repeat(n.depth + 1); // root's direct requirements sit at depth 1
    const mark = !n.repeated && found?.has(n.location) ? ' ✅' : '';
    const item = n.item ? ` -> ${n.item}${n.receiver ? ` -> ${n.receiver}` : ''}` : '';
    lines.push(n.repeated
      ? `${pad}${n.location} ↩${mark}`
      : `${pad}${n.location}${n.finder ? ` (${n.finder})` : ''}${item}${mark}`);
  }
  return lines;
}

// Wrap chain lines into self-contained fenced code blocks of at most
// `perBlock` lines, so the dispatcher's 1900-char chunker (which cuts at
// newlines) never splits a fence. Returns the blocks joined by blank lines.
export function fenceChainBlocks(lines, perBlock = 30) {
  const blocks = [];
  for (let i = 0; i < lines.length; i += perBlock) {
    blocks.push('```\n' + lines.slice(i, i + perBlock).join('\n') + '\n```');
  }
  return blocks.join('\n\n');
}
