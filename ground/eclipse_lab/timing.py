"""Deadline benchmark: how long does Eclipse Shield take to issue each command?

Runs the same three conditions on any platform and records the decision time of every
control step, so Linux and QNX can be compared on identical work:

  idle         nominal mission, nothing else running
  overload     nominal mission + 4 busy real-time threads (priority 30) for the whole mission
  overload_ns  as overload, but Eclipse Core without its SCHED_SPORADIC CPU budget

    # Linux (local stack)
    python -m eclipse_lab.timing run --build ../flight/build --out ../results/timing/linux.json
    # QNX (stack on the QEMU target, started over ssh)
    python -m eclipse_lab.timing run --host 192.168.122.50 --out ../results/timing/qnx.json
    # figure + table
    python -m eclipse_lab.timing compare ../results/timing/linux.json ../results/timing/qnx.json \\
        --out ../results/timing --report ../docs/TIMING.md

Shield's deadline is 150 ms after the step's measurement arrives; it decides at the latest
a guard interval before that (20 ms; 10 ms in the first runs), so a healthy system shows a
hard wall near 130 ms when the planner is late, and well below it otherwise. A run can be
given a --label (e.g. "guard 20 ms"), shown next to its platform in the table and chart.
"""
from __future__ import annotations

import argparse
import json
import os
import time
from pathlib import Path

import numpy as np

DEADLINE_MS = 150.0
CONDITIONS = {
    "idle": dict(sporadic="20/100", overload=0),
    "overload": dict(sporadic="20/100", overload=4),
    "overload_ns": dict(sporadic="off", overload=4),
}
TITLES = {"idle": "No load", "overload": "CPU overload", "overload_ns": "CPU overload, planner without CPU budget"}


def run(build: str | None, host: str | None, out: Path, seeds: list[int], conditions: list[str],
        label: str | None = None) -> None:
    from eclipse_link.protocol import FlightConfig
    from eclipse_link.runner import FlightStack, RemoteStack, run_mission
    from eclipse_twin.faults import FaultEvent

    data = json.loads(out.read_text()) if out.exists() else {"conditions": {}}
    if label:
        data["label"] = label
    if not host:
        # The twin plays the outside world, not part of the system under test. On QNX it runs on
        # another machine; on one Linux box it would compete with the injected load, so lift it
        # above everything (it sleeps on its socket almost all the time).
        try:
            os.sched_setscheduler(0, os.SCHED_FIFO, os.sched_param(60))
            data["twin_priority"] = "SCHED_FIFO 60 (same machine)"
        except (PermissionError, AttributeError, OSError):
            data["twin_priority"] = "default (same machine)"
    else:
        data["twin_priority"] = "separate machine"
    for cond in conditions:
        spec = CONDITIONS[cond]
        env = {"ECLIPSE_CORE_SPORADIC": spec["sporadic"]}
        stack = RemoteStack(host, env=env) if host else FlightStack(build, env=env)
        try:
            link = stack.connect()
            data["platform"] = "QNX" if link.hello.get("on_qnx") else os.uname().sysname
            data["software"] = link.hello.get("software")
            rec = data["conditions"].setdefault(cond, {"seeds": [], "shield_ms": [], "e2e_ms": [], "plan_ms": [],
                                                       "no_command_steps": 0, "steps": 0, "fallback_steps": 0})
            for seed in seeds:
                if seed in rec["seeds"]:
                    continue
                # overload from minute 1 to 2 minutes before the end: the stack must be idle again
                # when it is stopped (on QNX the remote shell runs below the load's priority)
                extra = ([FaultEvent("cpu_overload", 60.0, 572 * 60.0, float(spec["overload"]))]
                         if spec["overload"] else None)
                t0 = time.time()
                r = run_mission(link, "nominal", seed, FlightConfig(controller="predictive"), keep_plans=False,
                                extra_faults=extra)
                sh = [h["shield_latency_ms"] for h in r.history if "shield_latency_ms" in h]
                rec["shield_ms"] += [round(x, 3) for x in sh]
                rec["e2e_ms"] += [round(h["e2e_ms"], 3) for h in r.history if "e2e_ms" in h]
                rec["plan_ms"] += [round(h["plan_ms"], 3) for h in r.history if h.get("plan_ms") is not None]
                rec["no_command_steps"] += r.link_timeouts
                rec["steps"] += len(r.history)
                rec["fallback_steps"] += sum(1 for h in r.history if h["source"] != "core_approved")
                rec["seeds"].append(seed)
                out.write_text(json.dumps(data))
                print(f"{cond:12s} seed {seed:2d}: {len(sh)} decisions, max {max(sh):6.1f} ms, "
                      f"p99 {np.percentile(sh, 99):6.1f} ms  ({time.time() - t0:.0f} s)", flush=True)
            link.close()
        finally:
            stack.stop()


def stats(v) -> dict:
    a = np.asarray(v, float)
    return {"n": int(a.size), "p50": float(np.percentile(a, 50)), "p99": float(np.percentile(a, 99)),
            "p999": float(np.percentile(a, 99.9)), "max": float(a.max()),
            "late": int((a >= DEADLINE_MS).sum())}


def compare(files: list[Path], out_dir: Path, report: Path | None) -> None:
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    runs = [json.loads(f.read_text()) for f in files]
    out_dir.mkdir(parents=True, exist_ok=True)
    conds = [c for c in CONDITIONS if any(c in r["conditions"] for r in runs)]
    colors = {"Linux": "#f47230", "QNX": "#257de0"}

    def name(r: dict) -> str:
        return r.get("platform", "?") + (f' ({r["label"]})' if r.get("label") else "")
    styles = ["-", (0, (4, 2)), (0, (1, 1.5))]

    fig, axes = plt.subplots(1, len(conds), figsize=(3.6 * len(conds), 3.3), dpi=200, sharey=True)
    axes = np.atleast_1d(axes)
    for ax, cond in zip(axes, conds):
        for i, r in enumerate(runs):
            if cond not in r["conditions"]:
                continue
            a = np.sort(np.asarray(r["conditions"][cond]["shield_ms"], float))
            ccdf = 1.0 - np.arange(a.size) / a.size  # fraction of decisions >= x
            plat = r.get("platform", "?")
            ax.step(a, ccdf, where="post", color=colors.get(plat, "#00b894"), linewidth=1.8,
                    linestyle=styles[i % 3], label=name(r))
        hi = max(200.0, ax.get_xlim()[1])
        ax.axvspan(DEADLINE_MS, hi, color="#f6e3e3", zorder=0, linewidth=0)
        ax.axvline(DEADLINE_MS, color="#222", linewidth=0.9)
        ax.text(DEADLINE_MS + 3, 2e-4, "late", fontsize=7, color="#a33", va="center")
        ax.text(DEADLINE_MS - 3, 2e-4, "150 ms deadline", fontsize=7, color="#222", va="center", ha="right")
        ax.set_yscale("log")
        ax.set_ylim(1e-4, 1.3)
        ax.set_xlim(0, hi)
        ax.set_title(TITLES[cond], fontsize=8.5, color="#222")
        ax.set_xlabel("decision time (ms)", fontsize=8, color="#555")
        ax.grid(True, color="#e6e6e6", linewidth=0.6)
        for s in ("top", "right"):
            ax.spines[s].set_visible(False)
        ax.tick_params(labelsize=7, colors="#555")
    axes[0].set_ylabel("fraction of decisions this slow or slower", fontsize=8, color="#555")
    axes[0].legend(frameon=False, fontsize=8)
    fig.suptitle("Eclipse Shield decision time per control step (log scale: the tail is what matters)",
                 fontsize=10, color="#222", x=0.01, ha="left")
    fig.tight_layout(rect=(0, 0, 1, 0.93))
    fig_path = out_dir / "deadline_ccdf.png"
    fig.savefig(fig_path)
    plt.close(fig)
    print("wrote", fig_path)

    L = ["# Deadline benchmark: Linux vs QNX\n",
         "Generated by `python -m eclipse_lab.timing compare`. Every control step's Shield decision time, "
         f"measured on the flight computer from the moment Shield is told a new measurement is ready to the "
         f"moment its command is issued. "
         f"Deadline: {DEADLINE_MS:.0f} ms. Shield decides a guard interval before it (the label says how "
         f"much), so a starved planner shows up as a wall just after the decision point.\n",
         f"![decision time]({os.path.relpath(fig_path, report.parent) if report else fig_path})\n",
         "| Platform | Condition | Decisions | Median (ms) | 99th pct (ms) | 99.9th pct (ms) | Worst (ms) | Late (≥ 150 ms) | Steps without a command | Planner not used |",
         "|---|---|---|---|---|---|---|---|---|---|"]
    for r in runs:
        for cond in conds:
            c = r["conditions"].get(cond)
            if not c:
                continue
            s = stats(c["shield_ms"])
            L.append(f'| {name(r)} | {TITLES[cond]} | {s["n"]:,} | {s["p50"]:.2f} | {s["p99"]:.1f} | '
                     f'{s["p999"]:.1f} | {s["max"]:.1f} | {s["late"]} | {c["no_command_steps"]} | '
                     f'{c["fallback_steps"]} |')
    L.append("")
    if not any(r.get("platform") == "QNX" for r in runs):
        L.append("**QNX 8.0 measurement pending.** Run `qnx/eclipse.sh timing` on the QEMU target (see "
                 "[qnx/README.md](../qnx/README.md)); the QNX curves and rows are then added here.\n")
    L.append(f'Twin (simulator) scheduling: {", ".join(sorted({r.get("twin_priority", "?") for r in runs}))}.\n')
    L.append("*Planner not used* counts steps where Shield issued its own safe command (planner late or "
             "starved); that is graceful degradation, not a failure. *Late* decisions are failures of the "
             "real-time guarantee.\n")
    text = "\n".join(L) + "\n"
    if report:
        report.write_text(text)
        print("wrote", report)
    else:
        print(text)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    g = r.add_mutually_exclusive_group(required=True)
    g.add_argument("--build")
    g.add_argument("--host")
    r.add_argument("--out", required=True)
    r.add_argument("--seeds", default="1-5")
    r.add_argument("--conditions", default=",".join(CONDITIONS))
    r.add_argument("--label", help='shown next to the platform, e.g. "guard 20 ms"')
    c = sub.add_parser("compare")
    c.add_argument("files", nargs="+")
    c.add_argument("--out", required=True)
    c.add_argument("--report")
    a = ap.parse_args(argv)
    if a.cmd == "run":
        lo, _, hi = a.seeds.partition("-")
        out = Path(a.out)
        out.parent.mkdir(parents=True, exist_ok=True)
        run(a.build, a.host, out, list(range(int(lo), int(hi or lo) + 1)), a.conditions.split(","), a.label)
    else:
        compare([Path(f) for f in a.files], Path(a.out), Path(a.report) if a.report else None)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
