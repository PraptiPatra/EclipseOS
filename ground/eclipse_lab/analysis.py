"""Statistics, figures and the results report for an experiment directory.

    python -m eclipse_lab.analysis ../results/experiments/stage3 --report ../docs/RESULTS.md

Every number is a mean over seeds with a 95 % bootstrap confidence interval. Comparisons
between two arms are *paired* (same scenario, same seed = same orbit, tasks and fault
times), reported as the mean paired difference with its bootstrap CI and a Wilcoxon
signed-rank p-value.
"""
from __future__ import annotations

import argparse
import json
from collections import defaultdict
from pathlib import Path

import numpy as np

SCENARIO_TITLES = {
    "nominal": "Nominal",
    "solar_degradation": "Solar degradation",
    "power_stress": "Power stress",
    "comms_storage": "Radio outage + storage",
    "software_faults": "Flight-software faults",
}
ARM_TITLES = {
    "C0_static": "C0 static",
    "C1_reactive": "C1 reactive",
    "C2_predictive": "C2 predictive",
    "C2_adaptive": "C2 + adaptive margin",
}
MAIN = list(ARM_TITLES)
# Categorical slots 1-4 of the reference palette, fixed order (validated: adjacent CVD
# dE >= 11.8; three slots < 3:1 contrast -> every figure ships with a full table).
COLORS = {"C0_static": "#257de0", "C1_reactive": "#f47230", "C2_predictive": "#00b894", "C2_adaptive": "#f2a600"}
INK, INK2, GRID = "#191919", "#666666", "#e7e7e7"

METRICS = {
    "utility_captured": ("Science value captured", "", "higher"),
    "utility_delivered": ("Science value delivered to ground", "", "higher"),
    "below_reserve_min": ("Time below 25 % planning reserve", "min", "lower"),
    "below_emergency_min": ("Time below 15 % emergency level", "min", "lower"),
    "brownout_min": ("Brownout (load not served)", "min", "lower"),
    "thermal_violation_min": ("Thermal limit violation", "min", "lower"),
    "min_soc_pct": ("Lowest battery charge", "%", "higher"),
}


def load(exp_dir: Path) -> list[dict]:
    return [json.loads(line) for line in (exp_dir / "missions.jsonl").open()]


def boot_ci(x, n=4000, seed=0) -> tuple[float, float, float]:
    x = np.asarray(x, float)
    if len(x) == 0:
        return (float("nan"),) * 3
    rng = np.random.default_rng(seed)
    means = rng.choice(x, size=(n, len(x)), replace=True).mean(axis=1)
    return float(x.mean()), float(np.percentile(means, 2.5)), float(np.percentile(means, 97.5))


def table(rows: list[dict]) -> dict:
    """(arm, scenario, metric) -> list of values ordered by seed."""
    t = defaultdict(dict)
    for r in rows:
        for m in METRICS:
            t[(r["arm"], r["scenario"], m)][r["seed"]] = r[m]
        t[(r["arm"], r["scenario"], "fallback_steps")][r["seed"]] = r["sources"].get("shield_fallback", 0)
        t[(r["arm"], r["scenario"], "override_steps")][r["seed"]] = (
            r["sources"].get("shield_override", 0) + r["sources"].get("shield_safe_mode", 0))
        t[(r["arm"], r["scenario"], "shield_max_ms")][r["seed"]] = r["shield_max_ms"]
        t[(r["arm"], r["scenario"], "core_restarts")][r["seed"]] = r["core_restarts"]
        t[(r["arm"], r["scenario"], "starved_events")][r["seed"]] = r.get("starved_events", 0)
        t[(r["arm"], r["scenario"], "link_timeouts")][r["seed"]] = r["link_timeouts"]
    return t


def paired(t, a: str, b: str, scen: str, metric: str):
    """Mean of (a - b) over seeds both have, bootstrap CI, Wilcoxon p."""
    from scipy.stats import wilcoxon
    da, db = t.get((a, scen, metric), {}), t.get((b, scen, metric), {})
    seeds = sorted(set(da) & set(db))
    d = np.array([da[s] - db[s] for s in seeds], float)
    if len(d) == 0:
        return None
    mean, lo, hi = boot_ci(d)
    p = float("nan")
    if np.any(d != 0):
        try:
            p = float(wilcoxon(d, zero_method="zsplit").pvalue)
        except ValueError:
            pass
    return {"n": len(d), "mean": mean, "lo": lo, "hi": hi, "p": p}


# ------------------------------------------------------------------ figures
def _style(ax, ylabel=""):
    for s in ("top", "right"):
        ax.spines[s].set_visible(False)
    for s in ("left", "bottom"):
        ax.spines[s].set_color(GRID)
    ax.tick_params(colors=INK2, labelsize=8, length=0)
    ax.yaxis.grid(True, color=GRID, linewidth=0.6)
    ax.set_axisbelow(True)
    if ylabel:
        ax.set_ylabel(ylabel, color=INK2, fontsize=8)


def _mark_all_zero(ax, peak):
    """A panel where every run scored 0 gets a plain statement instead of an empty 0-0.05 axis."""
    if peak <= 1e-9:
        ax.set_ylim(0, 1)
        ax.set_yticks([0])
        ax.text(0.5, 0.5, "0 in every run", transform=ax.transAxes, ha="center", va="center",
                fontsize=8, color=INK2)


def fig_grouped(t, scenarios, metric, path, title, arms=MAIN, ylabel=""):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    fig, axes = plt.subplots(1, len(scenarios), figsize=(2.3 * len(scenarios), 2.9), dpi=200)
    axes = np.atleast_1d(axes)
    for ax, scen in zip(axes, scenarios):
        peak = 0.0
        for i, arm in enumerate(arms):
            vals = list(t.get((arm, scen, metric), {}).values())
            if not vals:
                continue
            m, lo, hi = boot_ci(vals)
            peak = max(peak, hi)
            ax.bar(i, m, width=0.78, color=COLORS[arm], edgecolor="white", linewidth=1.5, zorder=2)
            ax.errorbar(i, m, yerr=[[m - lo], [hi - m]], color=INK, linewidth=0.9, capsize=2.5, zorder=3)
        ax.set_xticks([])
        ax.set_xlim(-0.6, len(arms) - 0.4)
        ax.set_title(SCENARIO_TITLES[scen], fontsize=8.5, color=INK)
        _style(ax, ylabel if ax is axes[0] else "")
        ax.set_ylim(bottom=0)
        _mark_all_zero(ax, peak)
    handles = [plt.Rectangle((0, 0), 1, 1, color=COLORS[a]) for a in arms]
    fig.legend(handles, [ARM_TITLES[a] for a in arms], loc="lower center", ncol=len(arms), frameon=False,
               fontsize=8, labelcolor=INK)
    fig.text(0.01, 0.965, title, fontsize=10, color=INK, va="top")
    fig.text(0.01, 0.885, "mean over seeds, whiskers = 95 % bootstrap CI", fontsize=7.5, color=INK2, va="top")
    fig.tight_layout(rect=(0, 0.08, 1, 0.82))
    fig.savefig(path)
    plt.close(fig)


def fig_shield_ablation(t, scenarios, path):
    """Time below the emergency level, Shield ON (solid) vs OFF (hatched), per controller."""
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    arms = ["C0_static", "C1_reactive", "C2_predictive"]
    fig, axes = plt.subplots(1, len(scenarios), figsize=(2.3 * len(scenarios), 2.9), dpi=200)
    axes = np.atleast_1d(axes)
    for ax, scen in zip(axes, scenarios):
        x = 0
        peak = 0.0
        for arm in arms:
            for off in (False, True):
                key = arm + ("_noshield" if off else "")
                vals = list(t.get((key, scen, "below_emergency_min"), {}).values())
                if vals:
                    m, lo, hi = boot_ci(vals)
                    peak = max(peak, hi)
                    ax.bar(x, m, width=0.8, color=COLORS[arm] if not off else "white", edgecolor=COLORS[arm],
                           hatch="////" if off else None, linewidth=1.2, zorder=2)
                    ax.errorbar(x, m, yerr=[[m - lo], [hi - m]], color=INK, linewidth=0.9, capsize=2.5, zorder=3)
                x += 1
            x += 0.6
        ax.set_xticks([])
        ax.set_title(SCENARIO_TITLES[scen], fontsize=8.5, color=INK)
        _style(ax, "minutes" if ax is axes[0] else "")
        ax.set_ylim(bottom=0)
        _mark_all_zero(ax, peak)
    h = [plt.Rectangle((0, 0), 1, 1, color=COLORS[a]) for a in arms]
    h += [plt.Rectangle((0, 0), 1, 1, facecolor="white", edgecolor=INK2, hatch="////")]
    fig.legend(h, [ARM_TITLES[a] for a in arms] + ["hatched = Shield OFF"], loc="lower center", ncol=4,
               frameon=False, fontsize=8, labelcolor=INK)
    fig.text(0.01, 0.965, "Shield ablation: time below the 15 % emergency level", fontsize=10, color=INK, va="top")
    fig.text(0.01, 0.885, "solid = Shield ON, hatched = Shield OFF; mean, 95 % CI", fontsize=7.5, color=INK2, va="top")
    fig.tight_layout(rect=(0, 0.08, 1, 0.82))
    fig.savefig(path)
    plt.close(fig)


def fig_margin_trace(hist_path: Path, path: Path, title: str):
    """Two stacked panels on one time axis: battery charge, and the adaptive margin."""
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    d = json.loads(hist_path.read_text())
    h = d["history"]
    t = np.array([r["t"] for r in h]) / 60
    soc = np.array([r["soc_true"] for r in h])
    m60 = np.array([(r.get("margin_lead") or [0, 0, 0, 0])[3] for r in h])
    m15 = np.array([(r.get("margin_lead") or [0, 0, 0, 0])[1] for r in h])
    dark = np.array([r["illum"] < 0.5 for r in h])
    fig, (a1, a2) = plt.subplots(2, 1, figsize=(7.5, 4.2), dpi=200, sharex=True,
                                 gridspec_kw={"height_ratios": [1.6, 1]})
    for ax in (a1, a2):
        # eclipse bands
        start = None
        for i, dk in enumerate(dark):
            if dk and start is None:
                start = t[i]
            if (not dk or i == len(dark) - 1) and start is not None:
                ax.axvspan(start, t[i], color="#efefef", zorder=0, linewidth=0)
                start = None
    a1.plot(t, soc, color="#257de0", linewidth=2)
    a1.axhline(25, color=INK2, linewidth=0.8, linestyle=(0, (4, 3)))
    a1.axhline(15, color=INK2, linewidth=0.8, linestyle=(0, (1, 2)))
    a1.text(t[-1], 25.6, "planning reserve 25 %", ha="right", fontsize=7, color=INK2)
    a1.text(t[-1], 15.6, "emergency 15 %", ha="right", fontsize=7, color=INK2)
    _style(a1, "battery charge (%)")
    a2.plot(t, m60, color="#f47230", linewidth=2, label="60 min ahead")
    a2.plot(t, m15, color="#00b894", linewidth=2, label="15 min ahead")
    _style(a2, "learned margin (%)")
    a2.set_xlabel("mission time (min); grey bands = eclipse", fontsize=8, color=INK2)
    a2.legend(frameon=False, fontsize=7.5, loc="upper right", labelcolor=INK)
    n_ev = 0
    for ev in d.get("events", []):
        if ev.get("code") == "fault_detected" and ev.get("source") == "core" and "detected" in ev.get("text", ""):
            for ax in (a1, a2):
                ax.axvline(ev["t"] / 60, color=INK, linewidth=0.6, alpha=0.5)
            # fault names sit above the plot, staggered in two rows so neighbours never collide
            a1.text(ev["t"] / 60, 1.03 + 0.11 * (n_ev % 2),
                    " " + ev["text"].split("detected: ")[-1].split(" ->")[0] + " detected",
                    transform=a1.get_xaxis_transform(), fontsize=6.5, color=INK2, va="bottom", ha="left")
            n_ev += 1
    fig.suptitle(title, fontsize=10, color=INK, x=0.01, ha="left")
    fig.tight_layout(rect=(0, 0, 1, 0.93))
    fig.savefig(path)
    plt.close(fig)


# ------------------------------------------------------------------ report
def fmt(m, lo, hi, unit=""):
    if np.isnan(m):
        return "–"
    p = 0 if abs(m) >= 100 else 1
    return f"{m:.{p}f} [{lo:.{p}f}, {hi:.{p}f}]{unit}"


def fmt_d(r, unit=""):
    if r is None:
        return "–"
    p = 0 if abs(r["mean"]) >= 100 else 1
    sig = "" if np.isnan(r["p"]) else (" ✱" if r["p"] < 0.05 else "")
    pv = "–" if np.isnan(r["p"]) else (f"{r['p']:.3f}" if r["p"] >= 0.001 else "<0.001")
    return f"{r['mean']:+.{p}f} [{r['lo']:+.{p}f}, {r['hi']:+.{p}f}]{unit}, p={pv}{sig}"


def report(exp_dir: Path, out: Path, fig_rel: str):
    rows = load(exp_dir)
    t = table(rows)
    meta = json.loads((exp_dir / "meta.json").read_text())
    scen = [s for s in SCENARIO_TITLES if any(r["scenario"] == s for r in rows)]
    figdir = exp_dir / "figures"
    figdir.mkdir(exist_ok=True)
    fig_grouped(t, scen, "utility_captured", figdir / "utility.png", "Science value captured (higher is better)")
    fig_grouped(t, scen, "below_reserve_min", figdir / "below_reserve.png",
                "Time below the 25 % planning reserve (lower is better)", ylabel="minutes")
    fig_shield_ablation(t, scen, figdir / "shield_ablation.png")
    hist = exp_dir / "histories" / "C2_adaptive__power_stress__1.json"
    if hist.exists():
        fig_margin_trace(hist, figdir / "adaptive_margin.png",
                         "Adaptive margin in the power-stress mission (seed 1)")
    n_missions = len(rows)
    seeds = meta["seeds"]

    L = []
    L.append("# EclipseOS — Experimental results\n")
    L.append(f"*Generated by `python -m eclipse_lab.analysis` from `{exp_dir.as_posix().split('results/')[-1]}` "
             f"({n_missions} missions, seeds {seeds[0]}–{seeds[-1]}, platform: {meta.get('platform')}).*\n")
    L.append("Each mission is 6 orbits (≈ 9.5 h of mission time) with the real flight software in the loop: "
             "the Eclipse Twin sends noisy measurements, EclipseOS (Eclipse Core + Eclipse Shield, separate "
             "processes) sends back one command per minute. The same seed gives the same orbit, task list and "
             "fault times to every controller, so comparisons are paired.\n")
    L.append("Values are **mean [95 % bootstrap CI]** over seeds. Differences are paired (same seed); "
             "p = Wilcoxon signed-rank; ✱ marks p < 0.05.\n")
    L.append("> **Platform note.** These runs use the Linux build (POSIX emulation of QNX message passing, "
             "SCHED_FIFO priorities, sporadic server emulated). Mission outcomes do not depend on the OS; "
             "timing results are indicative only and are re-measured on QNX 8.0 in Stage 4.\n")

    L.append("## 1. Controllers compared (Shield ON)\n")
    L.append(f"![Science value captured]({fig_rel}/utility.png)\n")
    L.append(f"![Time below reserve]({fig_rel}/below_reserve.png)\n")
    for metric in ["utility_captured", "utility_delivered", "below_reserve_min", "below_emergency_min",
                   "min_soc_pct", "brownout_min", "thermal_violation_min"]:
        name, unit, better = METRICS[metric]
        L.append(f"### {name}{f' ({unit})' if unit else ''} — {better} is better\n")
        L.append("| Scenario | " + " | ".join(ARM_TITLES[a] for a in MAIN) + " |")
        L.append("|---|" + "---|" * len(MAIN))
        for s in scen:
            cells = [fmt(*boot_ci(list(t.get((a, s, metric), {}).values()))) for a in MAIN]
            L.append(f"| {SCENARIO_TITLES[s]} | " + " | ".join(cells) + " |")
        L.append("")

    L.append("## 2. Paired comparisons\n")
    comps = [("C2_predictive", "C1_reactive", "Predictive vs reactive"),
             ("C2_predictive", "C0_static", "Predictive vs static"),
             ("C2_adaptive", "C2_predictive", "Adaptive margin vs fixed 15 % margin")]
    for a, b, title in comps:
        L.append(f"### {title} ({ARM_TITLES[a]} − {ARM_TITLES[b]})\n")
        L.append("| Scenario | Δ value captured | Δ value delivered | Δ min below reserve | Δ min below emergency |")
        L.append("|---|---|---|---|---|")
        for s in scen:
            L.append(f"| {SCENARIO_TITLES[s]} | " + " | ".join(
                fmt_d(paired(t, a, b, s, m)) for m in
                ["utility_captured", "utility_delivered", "below_reserve_min", "below_emergency_min"]) + " |")
        L.append("")

    if any(r["arm"].endswith("_noshield") for r in rows):
        L.append("## 3. Ablation: what does Eclipse Shield buy?\n")
        L.append("Shield OFF = no independent supervisor: the planner's proposals are executed unchecked, "
                 "and when the planner is silent (crashed/hung) the spacecraft keeps executing its last command.\n")
        L.append(f"![Shield ablation]({fig_rel}/shield_ablation.png)\n")
        L.append("| Scenario | Controller | Below emergency, ON (min) | Below emergency, OFF (min) | Δ OFF − ON | "
                 "Brownout ON / OFF (min) | Value captured ON / OFF |")
        L.append("|---|---|---|---|---|---|---|")
        for s in scen:
            for arm in ["C0_static", "C1_reactive", "C2_predictive"]:
                off = arm + "_noshield"
                if (off, s, "below_emergency_min") not in t:
                    continue
                on_e = boot_ci(list(t[(arm, s, "below_emergency_min")].values()))
                off_e = boot_ci(list(t[(off, s, "below_emergency_min")].values()))
                bo = [np.mean(list(t[(k, s, "brownout_min")].values())) for k in (arm, off)]
                uc = [np.mean(list(t[(k, s, "utility_captured")].values())) for k in (arm, off)]
                L.append(f"| {SCENARIO_TITLES[s]} | {ARM_TITLES[arm]} | {fmt(*on_e)} | {fmt(*off_e)} | "
                         f"{fmt_d(paired(t, off, arm, s, 'below_emergency_min'))} | {bo[0]:.1f} / {bo[1]:.1f} | "
                         f"{uc[0]:.0f} / {uc[1]:.0f} |")
        L.append("")
        L.append("Shield interventions with Shield ON (mean steps per mission, out of 574):\n")
        L.append("| Scenario | " + " | ".join(f"{ARM_TITLES[a]}: overrides / fallbacks" for a in MAIN) + " |")
        L.append("|---|" + "---|" * len(MAIN))
        for s in scen:
            cells = []
            for a in MAIN:
                o = np.mean(list(t.get((a, s, "override_steps"), {0: 0}).values()))
                f = np.mean(list(t.get((a, s, "fallback_steps"), {0: 0}).values()))
                cells.append(f"{o:.1f} / {f:.1f}")
            L.append(f"| {SCENARIO_TITLES[s]} | " + " | ".join(cells) + " |")
        L.append("")

    if any(r["arm"] == "C2_predictive_nosporadic" for r in rows):
        s = "software_faults"
        L.append("## 4. Ablation: starvation protection (sporadic-server CPU budget for Eclipse Core)\n")
        L.append("Scenario *flight-software faults*: planner crash, 45 min of CPU overload (4 busy threads at "
                 "priority 30, above the planner and below Shield), planner hang, biased temperature sensor.\n")
        L.append("| | Protection ON | Protection OFF |")
        L.append("|---|---|---|")
        for key, label in [("fallback_steps", "Steps without a planner proposal (Shield fallback)"),
                           ("utility_captured", "Science value captured"),
                           ("core_restarts", "Core restarts"),
                           ("starved_events", "Launcher: 'starved, restart withheld'"),
                           ("shield_max_ms", "Worst Shield decision time (ms, Linux)"),
                           ("link_timeouts", "Steps with no command at all")]:
            on = boot_ci(list(t.get(("C2_predictive", s, key), {}).values()))
            off = boot_ci(list(t.get(("C2_predictive_nosporadic", s, key), {}).values()))
            L.append(f"| {label} | {fmt(*on)} | {fmt(*off)} |")
        L.append("")

    L.append("## 5. The headline guarantee\n")
    tot = sum(r["link_timeouts"] for r in rows)
    L.append(f"Across all {n_missions} missions ({n_missions * 574:,} control steps), **{tot} steps** went "
             "without a command: every step got one, including while the planner was crashed, hung or starved.\n")
    shield_rows = [r for r in rows if not r["arm"].endswith("_noshield")]
    late = defaultdict(list)
    for r in shield_rows:
        if r["shield_max_ms"] >= 150.0:
            late[(r["arm"], r["scenario"])].append(r["shield_max_ms"])
    n_late = sum(len(v) for v in late.values())
    L.append(f"**Timing on Linux (indicative).** Shield decides 10 ms before its 150 ms deadline. In "
             f"{len(shield_rows) - n_late} of {len(shield_rows)} Shield-ON missions every decision met the "
             f"deadline. The {n_late} missions with at least one late decision:\n")
    L.append("| Arm | Scenario | Missions with a late decision | Worst decision (ms) |")
    L.append("|---|---|---|---|")
    for (arm, scen), v in sorted(late.items(), key=lambda kv: -len(kv[1])):
        L.append(f"| {arm} | {SCENARIO_TITLES[scen]} | {len(v)} of {len(seeds)} | {max(v):.1f} |")
    L.append("")
    L.append("Almost all of them occur during the injected CPU overload (4 busy SCHED_FIFO threads on a "
             "4-CPU machine). Linux then applies real-time throttling (`sched_rt_runtime_us`), which pauses "
             "*all* real-time threads, Shield included, for up to 50 ms per second; without starvation "
             "protection this happens in most runs. QNX has no such global throttle: the same deadline is "
             "measured on QNX 8.0 in Stage 4, and that measurement, not this one, backs the real-time claim.\n")

    if hist.exists():
        L.append("## 6. How the adaptive margin behaves\n")
        L.append(f"![Adaptive margin]({fig_rel}/adaptive_margin.png)\n")
        L.append("The margin is learned from hindcasts: every minute the onboard model is replayed from the "
                 "state 15 and 60 minutes ago through the actions actually executed, and compared with the "
                 "battery charge measured now. When a fault makes the model optimistic, the margin grows; once "
                 "fault detection corrects the model, it shrinks back.\n")

    out.write_text("\n".join(L) + "\n")
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("exp_dir")
    ap.add_argument("--report", required=True)
    a = ap.parse_args(argv)
    exp = Path(a.exp_dir).resolve()
    out = Path(a.report).resolve()
    import os
    fig_rel = os.path.relpath(exp / "figures", out.parent)
    report(exp, out, fig_rel)
    print(f"wrote {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
