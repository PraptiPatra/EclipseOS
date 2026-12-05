"""Reproducible mission scenarios.

The same (scenario, seed) always produces the same tasks, fault times and sensor noise,
so every controller can be compared under identical conditions.

The five primary scenarios follow the brief's experiment matrix:
3 controllers × 5 scenarios × 20 seeds × 6 orbits = 300 runs.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import zlib

import numpy as np

from .config import MissionConfig, SpacecraftConfig
from .faults import FaultEvent
from .payload import generate_tasks
from .spacecraft import Spacecraft

MIN = 60.0


@dataclass
class Scenario:
    name: str
    title: str
    description: str
    n_tasks: int = 30
    initial_soc_pct: float = 55.0
    initial_storage_mb: float = 2000.0
    faults: list[FaultEvent] = field(default_factory=list)
    cfg_overrides: dict = field(default_factory=dict)


def _jitter(rng: np.random.Generator, t_min: float, spread_min: float = 15.0) -> float:
    return max(5 * MIN, (t_min + rng.uniform(-spread_min, spread_min)) * MIN)


def build_scenario(name: str, seed: int) -> Scenario:
    rng = np.random.default_rng(seed * 7919 + zlib.crc32(name.encode()) % 10_000)
    if name == "nominal":
        return Scenario(name, "Nominal operations",
                        "Healthy spacecraft, dense task list. Measures pure planning quality.",
                        n_tasks=36)
    if name == "solar_degradation":
        mag = float(rng.uniform(0.4, 0.6))
        return Scenario(name, "Solar array degradation",
                        f"Solar output silently drops to {mag:.0%} early in the mission.",
                        n_tasks=34, initial_soc_pct=45.0,
                        faults=[FaultEvent("solar_degradation", _jitter(rng, 90), None, mag)])
    if name == "power_stress":
        return Scenario(name, "Power stress",
                        "Low initial charge, partially failed solar string, battery fade, heater stuck on.",
                        n_tasks=40, initial_soc_pct=30.0,
                        faults=[FaultEvent("solar_degradation", 0.0, None, float(rng.uniform(0.65, 0.75))),
                                FaultEvent("battery_degradation", _jitter(rng, 120), None, float(rng.uniform(0.5, 0.6))),
                                FaultEvent("heater_stuck_on", _jitter(rng, 200), _jitter(rng, 380), 0.0)])
    if name == "comms_storage":
        a = _jitter(rng, 150)
        return Scenario(name, "Radio outage with storage pressure",
                        "Storage nearly full and the radio fails for about three hours.",
                        n_tasks=36, initial_storage_mb=7000.0,
                        faults=[FaultEvent("radio_failure", a, a + rng.uniform(150, 200) * MIN, 0.0)])
    if name == "software_faults":
        overload = _jitter(rng, 200)
        return Scenario(name, "Flight-software faults",
                        "Planner crash, CPU overload, planner hang and a biased temperature sensor.",
                        n_tasks=34,
                        faults=[FaultEvent("planner_crash", _jitter(rng, 100), None, 0.0),
                                FaultEvent("cpu_overload", overload, overload + 45 * MIN, 4.0),
                                FaultEvent("temp_sensor_bias", _jitter(rng, 280), None, float(rng.uniform(6, 10))),
                                FaultEvent("planner_hang", _jitter(rng, 420), None, 0.0)])
    raise KeyError(f"unknown scenario {name!r}; choose from {SCENARIOS}")


SCENARIOS = ["nominal", "solar_degradation", "power_stress", "comms_storage", "software_faults"]


def make_spacecraft(name: str, seed: int, cfg: SpacecraftConfig | None = None,
                    mission: MissionConfig | None = None,
                    tle: tuple[str, str] | None = None) -> tuple[Spacecraft, Scenario]:
    sc_def = build_scenario(name, seed)
    cfg = cfg or SpacecraftConfig()
    cfg.power.initial_soc_pct = sc_def.initial_soc_pct
    cfg.storage.initial_used_mb = sc_def.initial_storage_mb
    for path, value in sc_def.cfg_overrides.items():
        obj = cfg
        *parts, last = path.split(".")
        for p in parts:
            obj = getattr(obj, p)
        setattr(obj, last, value)
    mission = mission or MissionConfig(seed=seed)
    mission.seed = seed
    sc = Spacecraft(cfg, mission, tasks=[], faults=[], tle=tle)
    tasks = generate_tasks(np.random.default_rng(seed), sc.duration_s, sc.sunlit_intervals(),
                           n_tasks=sc_def.n_tasks, power_w=cfg.power.load_camera_w)
    for t in tasks:
        sc.tasks[t.id] = t
    for i, f in enumerate(sc_def.faults):
        f.id = i + 1
        sc.faults.append(f)
    return sc, sc_def
