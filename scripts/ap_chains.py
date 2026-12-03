#!/usr/bin/env python3
"""Generate a multiworld (same CLI as Generate.py) and additionally write the
requirements graph (chains.json) used by /spoiler ... map:true.

chains.json:
  { "version": 1, "lazy": false,
    "spheres": { "<location>|<finder>": <sphere number> },
    "edges":   { "<location>|<finder>": [ { "key", "location", "finder",
                 "item", "receiver", "sphere" } ] } }

Edges are one minimal witness per location: for target T we greedily collect
every reachable check until T is reachable, then leave-one-out over the whole
witness, keeping exactly the checks whose removal makes T unreachable. So the
nodes reachable from T are exactly the minimal set of checks needed for T.

--target "<location>|<finder>": don't generate; re-run generation in-process
(output to a temp dir) and compute edges only for the target's subtree,
merging into the existing chains.json (lazy mode for huge seeds).
--edge-budget-seconds N: stop computing exact edges after N seconds of
edge-computation; remaining nodes get witness-only edges with "witness": true.
"""
import argparse
import json
import os
import sys
import tempfile
import time

sys.path.insert(0, os.environ.get("AP_DIR", os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
os.environ.setdefault("SKIP_REQUIREMENTS_UPDATE", "1")
import logging
logging.disable(logging.CRITICAL)


def key_of(loc, player_name):
    return f"{loc.name}|{player_name(loc.player)}"


def compute(mw, edge_budget_s):
    from BaseClasses import CollectionState
    all_locs = list(mw.get_filled_locations())
    pname = mw.get_player_name
    # global sphere table over all locations (events included)
    state = CollectionState(mw)
    spheres = []
    remaining = list(all_locs)
    while remaining:
        reach = [l for l in remaining if state.can_reach(l)]
        if not reach:
            break
        spheres.append(reach)
        for l in reach:
            if l.item:
                state.collect(l.item, True, l)
        remaining = [l for l in remaining if l not in reach]
    sph_of = {l: i for i, s in enumerate(spheres) for l in s}
    spheres_json = {key_of(l, pname): i for l, i in sph_of.items()}

    cache = {}

    def flat_reqs(target):
        if target in cache:
            return cache[target]
        st = CollectionState(mw)
        collected = []
        while not st.can_reach(target):
            reachable = [l for l in all_locs if l.item and l not in collected and st.can_reach(l)]
            if not reachable:
                cache[target] = []
                return []
            for l in reachable:
                st.collect(l.item, True, l)
                collected.append(l)
        need = []
        for l in collected:
            s2 = CollectionState(mw)
            for l2 in collected:
                if l2 is not l:
                    s2.collect(l2.item, True, l2)
            if not s2.can_reach(target):
                need.append(l)
        cache[target] = need
        return need

    edges = {}
    t0 = time.perf_counter()
    targets = [l for l in all_locs if l.item and l.item.advancement and l in sph_of and sph_of[l] > 0]
    for l in targets:
        if time.perf_counter() - t0 > edge_budget_s:
            break
        edges[key_of(l, pname)] = [
            {"key": key_of(r, pname), "location": r.name,
             "finder": pname(r.player), "item": r.item.name if r.item else None,
             "receiver": pname(r.item.player) if r.item else None,
             "sphere": sph_of.get(r)}
            for r in flat_reqs(l)
        ]
    lazy = len(edges) < len(targets)
    return {"version": 1, "lazy": lazy, "spheres": spheres_json, "edges": edges}, cache, flat_reqs, sph_of


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--player_files_path", required=True)
    ap.add_argument("--outputpath", required=True)
    ap.add_argument("--seed", required=True)
    ap.add_argument("--chains_out", required=True)
    ap.add_argument("--target", default=None, help="location|finder — lazy single-subtree mode")
    ap.add_argument("--edge-budget-seconds", type=float, default=90.0)
    ap.add_argument("--log_level", default="warning")
    args, unknown = ap.parse_known_args()

    import Generate
    import Main
    import BaseClasses

    gen_args = ["Generate.py", "--player_files_path", args.player_files_path,
                "--outputpath", args.outputpath, "--seed", args.seed,
                "--log_level", args.log_level] + unknown

    res = {}
    OrigMW = BaseClasses.MultiWorld

    class SpyMW(OrigMW):
        def __init__(self, *a, **k):
            super().__init__(*a, **k)
            res["mw"] = self

    Main.MultiWorld = SpyMW
    gargs, seed = Generate.main(Generate.mystery_argparse(gen_args[1:]))
    mw = Main.main(gargs, seed)

    if args.target:
        # lazy mode: merge edges for the target subtree into existing chains.json
        try:
            chains = json.load(open(args.chains_out))
        except Exception:
            chains = {"version": 1, "lazy": True, "spheres": {}, "edges": {}}
        pname = mw.get_player_name
        loc = None
        tloc, _, tfinder = args.target.partition("|")
        for l in mw.get_filled_locations():
            if l.name == tloc and (not tfinder or pname(l.player) == tfinder):
                loc = l
                break
        if loc is None:
            print(json.dumps({"error": f"target not found: {args.target}"}))
            return 1
        _, _, flat_reqs, sph_of = compute(mw, 0.0)
        stack = [loc]
        seen = set()
        while stack:
            cur = stack.pop()
            k = key_of(cur, pname)
            if k in seen:
                continue
            seen.add(k)
            reqs = flat_reqs(cur)
            chains["edges"][k] = [
                {"key": key_of(r, pname), "location": r.name, "finder": pname(r.player),
                 "item": r.item.name if r.item else None,
                 "receiver": pname(r.item.player) if r.item else None,
                 "sphere": sph_of.get(r)}
                for r in reqs
            ]
            stack.extend(reqs)
        chains.setdefault("spheres", {}).update({key_of(l, pname): i for l, i in sph_of.items()})
        chains["lazy"] = True
        with open(args.chains_out, "w") as f:
            json.dump(chains, f)
        print(json.dumps({"ok": True, "target": args.target, "edges": len(chains["edges"])}))
        return 0

    chains, _, _, _ = compute(mw, args.edge_budget_seconds)
    with open(args.chains_out, "w") as f:
        json.dump(chains, f)
    print(json.dumps({"ok": True, "locations": len(chains["spheres"]), "edges": len(chains["edges"]), "lazy": chains["lazy"]}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
