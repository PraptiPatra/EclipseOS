"""Live link between the web UI and the real EclipseOS flight software.

The browser sends a mission (which faults, with which numbers, Shield on or off); this
server flies it with the Eclipse Twin against the flight stack, on the QNX target and/or a
local Linux build, and streams every control step back as it happens (NDJSON over HTTP).
Nothing here is scripted: every command, latency and event comes from the flight software.

    # QNX VM (and the local Linux build, for comparison)
    python -m eclipse_link.live --qnx 192.168.122.240 --build ../flight/build
    # record real runs for the hosted demo (no VM needed to watch them)
    python -m eclipse_link.live record --qnx 192.168.122.240 --build ../flight/build --out ../ui/public/live

``qnx/eclipse.sh live`` and ``qnx/eclipse.sh live-record`` do both with the right settings.
"""
from __future__ import annotations

import argparse
import json
import os
import queue
import threading
import time
from pathlib import Path

import numpy as np

from eclipse_twin.config import MissionConfig
from eclipse_twin.faults import FaultEvent

from . import protocol as P
from .runner import FlightStack, LinkError, RemoteStack, run_mission

SPEC_PATH = Path(__file__).resolve().parents[2] / "ui" / "src" / "live" / "faults.json"
SPEC = json.loads(SPEC_PATH.read_text())
FAULTS = {f["id"]: f for f in SPEC["faults"]}
ORBITS = 3.0
DEADLINE_MS = 150.0
ROW_KEYS = ("step", "t", "soc_true", "soc_meas", "temp_true", "temp_meas", "illum", "in_contact", "action",
            "source", "mode", "planner_alive", "e2e_ms", "shield_latency_ms", "plan_ms", "overload",
            "reject_reasons", "health_flags", "storage_mb")


class Target:
    """One running flight stack (QNX target or local Linux build) and its link."""

    def __init__(self, name: str, host: str | None = None, build: str | None = None):
        self.name, self.host, self.build = name, host, build
        self.lock = threading.Lock()
        self.stack = None
        self.link = None
        self.sporadic = "20/100"
        self.start()

    def start(self, sporadic: str | None = None) -> None:
        """(Re)start the stack. ``sporadic``: Eclipse Core's CPU budget ("20/100") or "off"."""
        self.stop()
        self.sporadic = sporadic or self.sporadic
        env = {"ECLIPSE_CORE_SPORADIC": self.sporadic}
        self.stack = RemoteStack(self.host, env=env) if self.host else FlightStack(self.build, env=env)
        self.link = self.stack.connect()

    def stop(self) -> None:
        if self.link:
            self.link.close()
        if self.stack:
            self.stack.stop()
        self.link = self.stack = None

    def info(self) -> dict:
        h = self.link.hello if self.link else {}
        return {"name": self.name, "on_qnx": bool(h.get("on_qnx")), "software": h.get("software"),
                "where": self.host or "this computer", "budget": self.sporadic != "off"}


def mission_faults(req: dict, total_min: float) -> list[FaultEvent]:
    """Turn the browser's fault list into twin fault events, within safe bounds."""
    out = []
    for i, f in enumerate(req.get("faults", [])[:6]):
        spec = FAULTS.get(f.get("id"))
        if not spec:
            raise ValueError(f"unknown fault {f.get('id')!r}")
        start = float(np.clip(f.get("start_min", spec["start"]), 1, total_min - 10))
        end = None
        mag = 0.0
        v = spec.get("value")
        if v:
            val = float(np.clip(f.get("value", v["default"]), v["min"], v["max"]))
            if v.get("duration"):
                end = start + val
            else:
                mag = val * v.get("to_magnitude", 1)
        if spec["kind"] == "cpu_overload":
            # the load must be gone before the stack is stopped (on QNX the shell runs below it)
            end = min(start + float(f.get("duration_min", spec.get("duration", 100))), total_min - 5)
        out.append(FaultEvent(spec["kind"], start * 60.0, None if end is None else end * 60.0, mag, i + 1))
    return out


def slim(row: dict) -> dict:
    r = {}
    for k in ROW_KEYS:
        if k in row:
            v = row[k]
            r[k] = round(v, 3) if isinstance(v, float) else v
    r["min"] = round(row["t"] / 60.0, 1)
    return r


def summarize(res, deadline_ms: float) -> dict:
    s = res.summary()
    e2e = np.array([h["e2e_ms"] for h in res.history if "e2e_ms" in h] or [0.0])
    src = res.sources
    s.update({
        "decisions": int(len(res.history)),
        "late": int((e2e >= deadline_ms).sum()) + res.link_timeouts,
        "e2e_p50_ms": round(float(np.percentile(e2e, 50)), 2),
        "e2e_p99_ms": round(float(np.percentile(e2e, 99)), 2),
        "e2e_max_ms": round(float(e2e.max()), 2),
        "shield_interventions": int(sum(v for k, v in src.items() if k.startswith("shield_"))),
        "images_delivered": res.tasks.get("delivered", res.tasks.get("done")),
        "faults_detected": sum(1 for e in res.events if e.get("code") == "fault_detected"),
    })
    return s


def fly(target: Target, req: dict, emit) -> dict:
    """Fly one mission on ``target``; ``emit(kind, data)`` receives every step and event."""
    orbits = float(np.clip(req.get("orbits", ORBITS), 1, 4))
    total_min = orbits * 95.6
    deadline = float(np.clip(req.get("deadline_ms", DEADLINE_MS), 60, 400))
    ctl = req.get("controller", "predictive")
    if ctl not in P.CONTROLLERS:
        raise ValueError(f"unknown planner {ctl!r}")
    cfg = P.FlightConfig(controller=ctl, shield_enabled=bool(req.get("shield", True)),
                         margin_mode=req.get("margin", "fixed"),
                         reserve_pct=float(np.clip(req.get("reserve_pct", 25.0), 5, 60)),
                         shield_deadline_ms=deadline)
    faults = mission_faults(req, total_min)
    sporadic = "20/100" if req.get("budget", True) else "off"
    with target.lock:
        if target.link is None or target.link.closed or target.sporadic != sporadic:
            target.start(sporadic)  # the CPU budget is set when Core starts
        emit("start", {"target": target.info(), "faults": [f.to_dict() for f in faults], "orbits": orbits,
                       "deadline_ms": deadline, "shield": cfg.shield_enabled, "controller": cfg.controller,
                       "budget": sporadic != "off"})
        res = run_mission(target.link, "nominal", int(req.get("seed", 1)), cfg,
                          mission=MissionConfig(duration_orbits=orbits, seed=int(req.get("seed", 1))),
                          keep_plans=False, extra_faults=faults,
                          on_step=lambda row: emit("step", slim(row)),
                          on_event=lambda e: emit("event", {k: (round(v, 1) if isinstance(v, float) else v)
                                                             for k, v in e.items()}))
    summary = summarize(res, deadline)
    emit("summary", summary)
    return summary


def make_app(targets: dict[str, Target]):
    from fastapi import FastAPI, HTTPException
    from fastapi.middleware.cors import CORSMiddleware
    from fastapi.responses import StreamingResponse

    app = FastAPI(title="EclipseOS live link")
    app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"],
                       allow_private_network=True)

    @app.get("/api/info")
    def info():
        return {"targets": {k: t.info() for k, t in targets.items()}, "spec": SPEC}

    @app.post("/api/run")
    def run(req: dict):
        target = targets.get(req.get("platform", "qnx")) or next(iter(targets.values()))
        if target.lock.locked():
            raise HTTPException(409, f"{target.name} is busy with another run")
        try:
            mission_faults(req, 287)
            if req.get("controller", "predictive") not in P.CONTROLLERS:
                raise ValueError("unknown planner")
        except ValueError as e:
            raise HTTPException(400, str(e))
        q: queue.Queue = queue.Queue()

        def work():
            try:
                fly(target, req, lambda kind, data: q.put({"type": kind, **data} if isinstance(data, dict) else {"type": kind}))
            except (LinkError, OSError) as e:
                q.put({"type": "error", "message": f"flight link: {e}"})
                try:
                    target.start()  # get a fresh stack for the next run
                except Exception:  # noqa: BLE001
                    pass
            except Exception as e:  # noqa: BLE001
                q.put({"type": "error", "message": str(e)})
            q.put(None)

        threading.Thread(target=work, daemon=True).start()

        def stream():
            while (item := q.get()) is not None:
                yield json.dumps(item) + "\n"

        return StreamingResponse(stream(), media_type="application/x-ndjson")

    return app


def plan(available=("qnx", "linux")) -> list[dict]:
    """The recorded grid: every fault value, Shield on/off, naive and smart planner; for CPU overload,
    the planner's QNX CPU budget on/off instead (with the smart planner and Shield on)."""
    runs = []
    for f in SPEC["faults"]:
        plats = [p for p in f.get("platforms", ["qnx"]) if p in available] or [p for p in ("linux",) if p in available]
        for plat in plats:
            for val in f["grid"]:
                fault = [{"id": f["id"], **({} if val is None else {"value": val})}]
                if f["id"] == "overload":
                    for budget in (True, False):
                        runs.append({"platform": plat, "shield": True, "controller": "predictive", "budget": budget, "faults": fault})
                else:
                    for ctl in ("static", "predictive"):
                        for shield in (True, False):
                            runs.append({"platform": plat, "shield": shield, "controller": ctl, "budget": True, "faults": fault})
    return runs


def record(targets: dict[str, Target], out: Path) -> None:
    """Fly every run of the grid and store each full stream as JSON (resumable)."""
    out.mkdir(parents=True, exist_ok=True)
    index_path = out / "index.json"
    index = json.loads(index_path.read_text()) if index_path.exists() else {"runs": []}
    have = {r["file"] for r in index["runs"]}
    todo = plan(tuple(targets))
    for k, req in enumerate(todo, 1):
        f = req["faults"][0]
        val = f.get("value")
        name = (f"{req['platform']}-{f['id']}-{'x' if val is None else val}-{req['controller']}-"
                f"{'shield' if req['shield'] else 'noshield'}{'' if req['budget'] else '-nobudget'}.json")
        if name in have:
            continue
        target = targets[req["platform"]]
        log: list[dict] = []
        t0 = time.time()
        keep = ("step", "min", "soc_true", "temp_true", "temp_meas", "source", "mode", "planner_alive", "e2e_ms", "action")

        def add(kind, data):
            if kind == "step":
                data = {k: (round(v, 2) if isinstance(v, float) else v) for k, v in data.items() if k in keep}
            log.append({"type": kind, **data})

        summary = fly(target, req, add)
        when = time.strftime("%Y-%m-%d %H:%M")
        (out / name).write_text(json.dumps({"recorded": when, "request": req, "stream": log}, separators=(",", ":")))
        index["runs"].append({"file": name, "platform": req["platform"], "on_qnx": target.info()["on_qnx"], "fault": f["id"],
                              "value": val, "shield": req["shield"], "controller": req["controller"],
                              "budget": req["budget"], "recorded": when})
        index_path.write_text(json.dumps(index, indent=1))
        print(f"[{k}/{len(todo)}] {name}: lowest battery {summary['min_soc_pct']:.1f} %, brown-out "
              f"{summary['brownout_min']:.0f} min, worst decision {summary['e2e_max_ms']:.1f} ms, late {summary['late']} "
              f"({time.time() - t0:.0f} s)", flush=True)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("mode", nargs="?", default="serve", choices=["serve", "record"])
    ap.add_argument("--qnx", help="QNX target address (the flight stack is started there over ssh)")
    ap.add_argument("--build", help="local flight/build directory (Linux build, for comparison)")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--out", default=str(Path(__file__).resolve().parents[2] / "ui" / "public" / "live"))
    args = ap.parse_args(argv)
    if not (args.qnx or args.build):
        ap.error("give --qnx HOST and/or --build DIR")
    targets: dict[str, Target] = {}
    try:
        if args.qnx:
            targets["qnx"] = Target("qnx", host=args.qnx)
        if args.build:
            if not args.qnx:
                os.environ.setdefault("ECLIPSE_INSTANCE", f"live{os.getpid()}")
            targets["linux"] = Target("linux", build=args.build)
        for t in targets.values():
            i = t.info()
            print(f"{t.name}: {i['software']} on {i['where']} (QNX: {i['on_qnx']})", flush=True)
        if args.mode == "record":
            record(targets, Path(args.out))
        else:
            import uvicorn
            print(f"live link ready: http://localhost:{args.port}  (open the demo, Anomaly Lab, CUSTOM RUN)", flush=True)
            uvicorn.run(make_app(targets), host="127.0.0.1", port=args.port, log_level="warning")
    finally:
        for t in targets.values():
            t.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
