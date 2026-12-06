"""Run the EclipseOS experiment grid with the real flight software in the loop.

    python -m eclipse_lab.experiments --build ../flight/build --out ../results/experiments/main --seeds 1-20

Arms (what is compared):
  C0 static, C1 reactive, C2 predictive (fixed 15 % solar margin), C2+ predictive with the
  adaptive (hindcast-calibrated) margin — all with Eclipse Shield ON;
  ablation: C0/C1/C2 with Shield OFF (no independent supervisor);
  ablation: C2 in the flight-software-fault scenario without starvation protection
  (no sporadic-server CPU budget for Eclipse Core).

Missions run in parallel on several independent flight stacks (separate processes and
IPC names). The flight-software-fault scenario injects a real CPU overload, which would
disturb the timing of neighbouring stacks, so those missions run one at a time.
"""
from __future__ import annotations

import argparse
import json
import multiprocessing as mp
import os
import time
from dataclasses import dataclass, asdict
from pathlib import Path

from eclipse_twin.scenario import SCENARIOS

ARMS = {
    "C0_static": dict(controller="static"),
    "C1_reactive": dict(controller="reactive"),
    "C2_predictive": dict(controller="predictive", margin_mode="fixed"),
    "C2_adaptive": dict(controller="predictive", margin_mode="adaptive"),
    "C0_static_noshield": dict(controller="static", shield_enabled=False),
    "C1_reactive_noshield": dict(controller="reactive", shield_enabled=False),
    "C2_predictive_noshield": dict(controller="predictive", margin_mode="fixed", shield_enabled=False),
    "C2_predictive_nosporadic": dict(controller="predictive", margin_mode="fixed", sporadic="off"),
}
MAIN_ARMS = ["C0_static", "C1_reactive", "C2_predictive", "C2_adaptive"]
SHIELD_ABLATION = ["C0_static_noshield", "C1_reactive_noshield", "C2_predictive_noshield"]
SERIAL_SCENARIOS = {"software_faults"}


@dataclass
class Job:
    arm: str
    scenario: str
    seed: int
    keep_history: bool = False


_stack = None
_link = None


def _worker_init(build: str, sporadic: str, host: str | None = None):
    global _stack, _link
    from eclipse_link.runner import FlightStack, RemoteStack
    env = {"ECLIPSE_CORE_SPORADIC": sporadic}
    # --host: the flight stack runs on a QNX target (one stack, one mission at a time)
    _stack = RemoteStack(host, env=env) if host else FlightStack(build, env=env)
    _link = _stack.connect()
    import atexit
    atexit.register(_stack.stop)


def _run(job: Job) -> dict:
    from eclipse_link.protocol import FlightConfig
    from eclipse_link.runner import run_mission
    cfg = {k: v for k, v in ARMS[job.arm].items() if k != "sporadic"}
    t0 = time.time()
    r = run_mission(_link, job.scenario, job.seed, FlightConfig(**cfg), keep_plans=job.keep_history)
    rt = r.runtime[-1] if r.runtime else {}
    out = {
        "arm": job.arm, "scenario": job.scenario, "seed": job.seed, **r.summary(),
        "metrics": r.metrics, "tasks": r.tasks,
        "runtime": {k: rt.get(k) for k in ("plan", "shield", "e2e", "heartbeat", "on_qnx")},
        "events": {},
        "wall_s": time.time() - t0,
    }
    for e in r.events:
        out["events"][e["code"]] = out["events"].get(e["code"], 0) + 1
    out["starved_events"] = sum(1 for e in r.events if "starved" in e.get("text", ""))
    if job.keep_history:
        out["history"] = r.history
        out["event_log"] = r.events
    return out


def run_grid(build: str | None, out_dir: Path, seeds: list[int], arms: list[str], scenarios: list[str],
             workers: int = 3, history_seed: int = 1, host: str | None = None) -> Path:
    out_dir.mkdir(parents=True, exist_ok=True)
    path = out_dir / "missions.jsonl"
    done = set()
    if path.exists():  # resume
        for line in path.open():
            d = json.loads(line)
            done.add((d["arm"], d["scenario"], d["seed"]))
    jobs = [Job(a, s, seed, keep_history=(seed == history_seed))
            for a in arms for s in scenarios for seed in seeds
            if (a, s, seed) not in done and not (a == "C2_predictive_nosporadic" and s != "software_faults")]

    # group: (sporadic setting, parallel?) -> jobs
    groups: dict[tuple[str, bool], list[Job]] = {}
    for j in jobs:
        sp = ARMS[j.arm].get("sporadic", "20/100")
        groups.setdefault((sp, j.scenario not in SERIAL_SCENARIOS), []).append(j)

    hist_dir = out_dir / "histories"
    hist_dir.mkdir(exist_ok=True)
    n_total, n_done, t0 = len(jobs), 0, time.time()
    ctx = mp.get_context("spawn")
    with path.open("a") as f:
        for (sporadic, parallel), group in sorted(groups.items(), key=lambda kv: (not kv[0][1], kv[0][0])):
            n = workers if parallel and not host else 1
            with ctx.Pool(n, initializer=_worker_init, initargs=(build, sporadic, host)) as pool:
                for res in pool.imap_unordered(_run, group):
                    hist = res.pop("history", None)
                    elog = res.pop("event_log", None)
                    if hist is not None:
                        with (hist_dir / f'{res["arm"]}__{res["scenario"]}__{res["seed"]}.json').open("w") as h:
                            json.dump({"history": hist, "events": elog}, h)
                    f.write(json.dumps(res) + "\n")
                    f.flush()
                    n_done += 1
                    el = time.time() - t0
                    print(f'[{n_done}/{n_total} {el / 60:5.1f} min] {res["arm"]:26s} {res["scenario"]:18s} seed {res["seed"]:2d} '
                          f'util {res["utility_captured"]:7.1f} below-res {res["below_reserve_min"]:5.1f} min', flush=True)
    return path


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--build", help="local flight/build directory (Linux)")
    g.add_argument("--host", help="QNX target address; the stack is started there over ssh")
    ap.add_argument("--out", required=True)
    ap.add_argument("--seeds", default="1-20")
    ap.add_argument("--arms", default="all", help="comma list, 'main', 'ablation' or 'all'")
    ap.add_argument("--scenarios", default="all")
    ap.add_argument("--workers", type=int, default=3)
    a = ap.parse_args(argv)
    lo, _, hi = a.seeds.partition("-")
    seeds = list(range(int(lo), int(hi or lo) + 1))
    arms = {"main": MAIN_ARMS, "ablation": SHIELD_ABLATION + ["C2_predictive_nosporadic"],
            "all": list(ARMS)}.get(a.arms, a.arms.split(","))
    scen = SCENARIOS if a.scenarios == "all" else a.scenarios.split(",")
    meta = {"started": time.strftime("%Y-%m-%dT%H:%M:%S"), "seeds": seeds, "arms": arms, "scenarios": scen,
            "arm_config": {k: ARMS[k] for k in arms}, "platform": "QNX (target " + a.host + ")" if a.host else os.uname().sysname}
    Path(a.out).mkdir(parents=True, exist_ok=True)
    (Path(a.out) / "meta.json").write_text(json.dumps(meta, indent=2))
    run_grid(a.build, Path(a.out), seeds, arms, scen, a.workers, host=a.host)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
