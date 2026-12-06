"""Command line: fly Eclipse Twin missions with the EclipseOS flight software in the loop.

Local flight stack (Linux build, started automatically):
    python -m eclipse_link.fly --build ../flight/build --scenario software_faults

Flight stack already running elsewhere, e.g. QNX 8.0 on QEMU with port 7700 forwarded:
    python -m eclipse_link.fly --host 127.0.0.1 --port 7700 --scenario all --controller all
"""
from __future__ import annotations

import argparse
import json
import time
from dataclasses import asdict
from pathlib import Path

from eclipse_twin.config import MissionConfig
from eclipse_twin.scenario import SCENARIOS

from .protocol import CONTROLLERS, FlightConfig
from .runner import FlightLink, FlightStack, run_mission


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    where = ap.add_mutually_exclusive_group()
    where.add_argument("--build", help="flight/build directory: start the flight stack locally")
    where.add_argument("--host", help="connect to a running eclipse_gateway (e.g. the QNX target)")
    ap.add_argument("--port", type=int, default=7700)
    ap.add_argument("--scenario", default="nominal", help=f"one of {SCENARIOS} or 'all'")
    ap.add_argument("--controller", default="predictive", help=f"one of {list(CONTROLLERS)} or 'all'")
    ap.add_argument("--seeds", default="1", help="e.g. 1 or 1-20")
    ap.add_argument("--no-shield", action="store_true", help="ablation: commands are not checked")
    ap.add_argument("--margin", default="fixed", choices=["fixed", "adaptive"])
    ap.add_argument("--orbits", type=float, default=6.0)
    ap.add_argument("--pace-ms", type=float, default=0.0, help="wall-clock time per control step")
    ap.add_argument("--out", help="write full results (JSON) to this file")
    args = ap.parse_args(argv)

    scenarios = SCENARIOS if args.scenario == "all" else [args.scenario]
    controllers = list(CONTROLLERS) if args.controller == "all" else [args.controller]
    a, _, b = args.seeds.partition("-")
    seeds = range(int(a), int(b or a) + 1)

    stack = FlightStack(args.build, port=args.port if args.port != 7700 else None) if args.build else None
    try:
        link = stack.connect() if stack else FlightLink(args.host or "127.0.0.1", args.port)
        print(f"connected to {link.hello['software']} (native QNX IPC: {link.hello['on_qnx']})")
        results = []
        for scen in scenarios:
            for ctl in controllers:
                for seed in seeds:
                    r = run_mission(link, scen, seed, FlightConfig(controller=ctl, shield_enabled=not args.no_shield,
                                                                     margin_mode=args.margin),
                                    mission=MissionConfig(duration_orbits=args.orbits, seed=seed),
                                    pace_ms=args.pace_ms, keep_plans=bool(args.out))
                    s = r.summary()
                    print(json.dumps(s))
                    results.append(r)
        if args.out:
            Path(args.out).parent.mkdir(parents=True, exist_ok=True)
            with open(args.out, "w") as f:
                json.dump({"created": time.strftime("%Y-%m-%dT%H:%M:%S"), "missions": [asdict(r) for r in results]}, f)
            print(f"wrote {args.out}")
    finally:
        if stack:
            stack.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
