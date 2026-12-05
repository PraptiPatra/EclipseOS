"""Eclipse Twin: the whole virtual spacecraft.

    x_{k+1} = f(x_k, u_k, w_k)        (state, command, disturbances/faults)
    y_k     = h(x_k) + v_k            (what the flight computer measures, with noise)

The flight software only ever sees `Measurement` (y) and the uplinked `PlanContext`.
`truth()` is for the dashboard and for scoring experiments, never for the controller.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field, asdict
from enum import IntEnum

import numpy as np

from .config import MissionConfig, SpacecraftConfig
from .faults import FaultEvent, HealthTruth, health_at
from .orbit import GroundStation, OrbitModel
from .payload import Storage, Task, generate_tasks
from .power import Battery, PowerStep, SolarArray, step_power
from .thermal import Environment, HeatLoads, LumpedThermal, MultiNodeThermal

PLANNING_RESERVE_PCT = 25.0
EMERGENCY_PCT = 15.0
BACKLOG_UTILITY_PER_MB = 0.3   # science value of data already onboard at mission start


class Action(IntEnum):
    IDLE = 0
    SCIENCE = 1
    PROCESS = 2
    DOWNLINK = 3
    SAFE = 4


@dataclass
class Command:
    action: Action = Action.IDLE
    task_id: int = 0
    seq: int = 0
    source: str = "init"        # core | shield_fallback | static | ground ...
    issued_t: float = 0.0


@dataclass
class Measurement:
    t: float
    valid: bool
    soc_pct: float
    solar_w: float
    load_w: float
    temp_c: float                  # control temperature (battery / lumped)
    temps_c: dict[str, float]
    storage_used_mb: float
    raw_mb: float
    processed_mb: float
    storage_capacity_mb: float
    sun_sensor: float              # measured illumination 0..1
    link_up: bool                  # radio reports a ground lock
    heater_on: bool
    active_task_id: int
    task_progress_s: float
    done_mask: int                 # bit (id-1) set when task completed
    lost_mask: int                 # bit set when task missed or failed
    brownout: bool

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class PlanContext:
    """Predictions uplinked from the ground: what the spacecraft *expects*."""
    eclipses: list[tuple[float, float]]
    contacts: list[tuple[float, float]]
    tasks: list[dict]
    period_s: float

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class Metrics:
    min_soc_pct: float = 100.0
    time_below_reserve_s: float = 0.0
    time_below_emergency_s: float = 0.0
    brownout_s: float = 0.0
    unmet_energy_wh: float = 0.0
    thermal_violation_s: float = 0.0
    max_temp_c: float = -273.0
    min_temp_c: float = 1000.0
    overflow_mb: float = 0.0
    shunted_wh: float = 0.0
    safe_mode_s: float = 0.0
    science_s: float = 0.0
    wasted_action_s: float = 0.0     # instrument on but nothing useful happened

    def to_dict(self) -> dict:
        return asdict(self)


class Spacecraft:
    def __init__(self, cfg: SpacecraftConfig | None = None, mission: MissionConfig | None = None,
                 tasks: list[Task] | None = None, faults: list[FaultEvent] | None = None,
                 tle: tuple[str, str] | None = None):
        self.cfg = cfg or SpacecraftConfig()
        self.mission = mission or MissionConfig()
        self.rng = np.random.default_rng(self.mission.seed + 1_000_003)  # sensor noise stream
        self.orbit = OrbitModel(self.cfg.orbit, duration_s=self._duration_guess(), dt_s=self.mission.physics_dt_s, tle=tle)
        self.duration_s = self.mission.duration_orbits * self.orbit.period_s
        self.battery = Battery(self.cfg.power)
        self.solar = SolarArray(self.cfg.power)
        self.thermal = (MultiNodeThermal(self.cfg.thermal) if self.cfg.thermal.model == "multinode"
                        else LumpedThermal(self.cfg.thermal))
        self.storage = Storage(self.cfg.storage.capacity_mb)
        if self.cfg.storage.initial_used_mb > 0:
            self.storage.add(-1, self.cfg.storage.initial_used_mb, BACKLOG_UTILITY_PER_MB)
        self.stations = [GroundStation(*s) for s in self.cfg.comms.stations]
        self._contacts = self._compute_contacts()
        if tasks is None:
            tasks = generate_tasks(np.random.default_rng(self.mission.seed), self.duration_s,
                                   self.sunlit_intervals(), power_w=self.cfg.power.load_camera_w)
        self.tasks = {t.id: t for t in tasks}
        self.faults = list(faults or [])
        self.t = 0.0
        self.command = Command()
        self.heater_on = False
        self.health = HealthTruth()
        self.metrics = Metrics()
        self.last_power: PowerStep | None = None
        self.link_up = False
        self.visible = False
        self.events: list[dict] = []
        self._last_meas: Measurement | None = None

    # ------------------------------------------------------------------ setup
    def _duration_guess(self) -> float:
        a = self.cfg.orbit.altitude_m + 6378.137e3
        period = 2 * math.pi * math.sqrt(a**3 / 398600.4418e9)
        return (self.mission.duration_orbits + 0.5) * period * 1.1   # margin for TLE orbits

    def sunlit_intervals(self) -> list[tuple[float, float]]:
        out, prev = [], 0.0
        for a, b in self.orbit.eclipse_intervals():
            if a > prev:
                out.append((prev, a))
            prev = b
        if prev < self.duration_s:
            out.append((prev, self.duration_s))
        return out

    def _compute_contacts(self) -> list[tuple[float, float, str, float]]:
        c = self.cfg.comms
        if c.contact_model == "scheduled":
            return [(a * 60, b * 60, "scheduled", 90.0) for a, b in c.scheduled_windows_min]
        return self.orbit.contact_intervals(self.stations, c.min_elevation_deg)

    def contacts(self) -> list[tuple[float, float, str, float]]:
        return self._contacts

    def plan_context(self) -> PlanContext:
        """What the ground predicts and uplinks. Uses the nominal model: the ground does
        not know about faults either."""
        return PlanContext(
            eclipses=[(a, b) for a, b in self.orbit.eclipse_intervals() if a < self.duration_s],
            contacts=[(a, b) for a, b, *_ in self._contacts if a < self.duration_s],
            tasks=[{k: v for k, v in t.to_dict().items() if k not in ("progress_s", "status")}
                   for t in self.tasks.values()],
            period_s=self.orbit.period_s,
        )

    def add_fault(self, f: FaultEvent) -> None:
        f.id = f.id or (len(self.faults) + 1)
        self.faults.append(f)
        self.events.append({"t": self.t, "type": "fault_injected", **f.to_dict()})

    def add_task(self, task: Task) -> None:
        self.tasks[task.id] = task
        self.events.append({"t": self.t, "type": "task_added", "task": task.to_dict()})

    def apply_command(self, cmd: Command) -> None:
        if (cmd.action, cmd.task_id) != (self.command.action, self.command.task_id):
            self.events.append({"t": self.t, "type": "command", "action": cmd.action.name,
                                "task_id": cmd.task_id, "source": cmd.source, "seq": cmd.seq})
        self.command = cmd

    @property
    def done(self) -> bool:
        return self.t >= self.duration_s

    # ------------------------------------------------------------------ physics
    def step(self, dt: float | None = None) -> None:
        dt = dt or self.mission.physics_dt_s
        p = self.cfg.power
        t = self.t
        self.health = h = health_at(t, self.faults)
        self.solar.degradation = h.solar_factor
        if abs(self.battery.capacity_factor - h.battery_factor) > 1e-12:
            self.battery.set_capacity_factor(h.battery_factor)

        k = self.orbit.index(t)
        r = self.orbit.r[k]
        illum = float(self.orbit.illum[k])
        cos_nadir = float(np.dot(r / np.linalg.norm(r), self.orbit.s_hat[k]))
        self.visible = any(a <= t < b for a, b, *_ in self._contacts)

        # --- loads requested by the current command
        act = self.command.action
        base = p.load_safe_w if act == Action.SAFE else p.load_essential_w
        camera = p.load_camera_w if act == Action.SCIENCE else 0.0
        radio = p.load_radio_w if act == Action.DOWNLINK else 0.0
        proc = p.load_processing_w if act == Action.PROCESS else 0.0
        ctrl_t = self.thermal.control_temp_c()
        if h.heater_stuck_on:
            self.heater_on = True
        elif ctrl_t < self.cfg.thermal.heater_on_below_c:
            self.heater_on = True
        elif ctrl_t > self.cfg.thermal.heater_off_above_c:
            self.heater_on = False
        heater = p.load_heater_w if self.heater_on else 0.0
        load = base + camera + radio + proc + heater

        solar_w = self.solar.power(illum, cos_nadir)
        ps = step_power(self.battery, solar_w, load, dt)
        self.last_power = ps
        powered = not ps.brownout
        frac = ps.served_w / load if load > 0 else 1.0

        # --- what the activity achieves
        useful = False
        if powered and act == Action.SCIENCE:
            task = self.tasks.get(self.command.task_id)
            if (task and h.camera_ok and task.status in ("pending", "active")
                    and task.release_s <= t < task.deadline_s
                    and (illum > 0.5 or not task.needs_sunlight)):
                task.status = "active"
                step_s = min(dt, task.duration_s - task.progress_s)
                lost = self.storage.add(task.id, task.data_mb * step_s / task.duration_s,
                                        task.utility / task.data_mb)
                task.progress_s += step_s
                useful = True
                if lost > 0:
                    task.status = "failed"
                    self.events.append({"t": t, "type": "task_failed", "task_id": task.id, "reason": "storage_full"})
                elif task.progress_s >= task.duration_s - 1e-9:
                    task.status = "done"
                    self.events.append({"t": t, "type": "task_done", "task_id": task.id, "utility": task.utility})
            self.metrics.science_s += dt
        elif powered and act == Action.PROCESS:
            mb = self.cfg.storage.processing_rate_mb_per_min * dt / 60
            useful = self.storage.process(mb, self.cfg.storage.compression_ratio) > 0
        elif powered and act == Action.DOWNLINK:
            self.link_up = h.radio_ok and self.visible
            if self.link_up:
                useful = self.storage.downlink(self.cfg.storage.downlink_mb_per_min * dt / 60) > 0
        if act != Action.DOWNLINK or not powered:
            self.link_up = False
        if act in (Action.SCIENCE, Action.PROCESS, Action.DOWNLINK) and not useful:
            self.metrics.wasted_action_s += dt

        # tasks whose window has closed
        for task in self.tasks.values():
            if task.status in ("pending", "active") and t + dt > task.deadline_s and task.progress_s < task.duration_s:
                task.status = "missed"
                self.events.append({"t": t, "type": "task_missed", "task_id": task.id})

        # --- thermal
        rf = self.cfg.thermal.radio_heat_fraction
        loads = HeatLoads(bus=base * frac, payload=camera * frac, radio=radio * rf * frac,
                          processing=proc * frac, heater=heater * frac, battery_loss=ps.loss_w)
        # electricity actually drawn from the array leaves the panels as work; shunted
        # surplus stays on the panels as heat
        self.thermal.step(Environment(illum, cos_nadir, float(np.linalg.norm(r))),
                          solar_w - ps.shunted_w, loads, dt)

        # --- metrics
        m = self.metrics
        soc = self.battery.soc_pct
        m.min_soc_pct = min(m.min_soc_pct, soc)
        if soc < PLANNING_RESERVE_PCT:
            m.time_below_reserve_s += dt
        if soc < EMERGENCY_PCT:
            m.time_below_emergency_s += dt
        if ps.brownout:
            m.brownout_s += dt
            m.unmet_energy_wh += (load - ps.served_w) * dt / 3600
        temps = self.thermal.temps_c
        m.max_temp_c = max(m.max_temp_c, max(temps.values()))
        m.min_temp_c = min(m.min_temp_c, min(temps.values()))
        if self._thermal_violation():
            m.thermal_violation_s += dt
        m.overflow_mb = self.storage.overflow_mb
        m.shunted_wh += ps.shunted_w * dt / 3600
        if act == Action.SAFE:
            m.safe_mode_s += dt
        self.t = t + dt

    def _thermal_violation(self) -> bool:
        if isinstance(self.thermal, MultiNodeThermal):
            return bool(self.thermal.violations())
        tc = self.thermal.control_temp_c()
        return tc < self.cfg.thermal.min_temp_c or tc > self.cfg.thermal.max_temp_c

    # ------------------------------------------------------------------ sensing
    def measure(self) -> Measurement:
        """y = h(x) + v: noisy, possibly biased or stale sensor readings."""
        h, s, rng = self.health, self.cfg.sensors, self.rng
        if h.sensor_dropout and self._last_meas is not None:
            stale = Measurement(**{**self._last_meas.to_dict(), "valid": False})
            stale.t = self.t
            return stale
        ps = self.last_power
        temps = {k: v + h.temp_bias_c + rng.normal(0, s.temp_noise_c) for k, v in self.thermal.temps_c.items()}
        done = lost = 0
        for t in self.tasks.values():
            if t.id <= 0 or t.id > 64:
                continue
            if t.status == "done":
                done |= 1 << (t.id - 1)
            elif t.status in ("missed", "failed"):
                lost |= 1 << (t.id - 1)
        active = self.command.task_id if self.command.action == Action.SCIENCE else 0
        task = self.tasks.get(active)
        m = Measurement(
            t=self.t, valid=True,
            soc_pct=float(np.clip(self.battery.soc_pct + rng.normal(0, s.soc_noise_pct), 0, 100)),
            solar_w=max(0.0, (ps.solar_w if ps else 0.0) + rng.normal(0, s.power_noise_w)),
            load_w=max(0.0, (ps.served_w if ps else 0.0) + rng.normal(0, s.power_noise_w)),
            temp_c=self.thermal.control_temp_c() + h.temp_bias_c + rng.normal(0, s.temp_noise_c),
            temps_c=temps,
            storage_used_mb=self.storage.used_mb, raw_mb=self.storage.raw_mb,
            processed_mb=self.storage.processed_mb, storage_capacity_mb=self.storage.capacity_mb,
            sun_sensor=float(np.clip(self.orbit.illumination(self.t) + rng.normal(0, 0.01), 0, 1)),
            link_up=self.link_up, heater_on=self.heater_on,
            active_task_id=active, task_progress_s=task.progress_s if task else 0.0,
            done_mask=done, lost_mask=lost,
            brownout=bool(ps.brownout) if ps else False,
        )
        self._last_meas = m
        return m

    # ------------------------------------------------------------------ truth
    def truth(self) -> dict:
        lat, lon = self.orbit.lat_lon_deg(self.t)
        k = self.orbit.index(self.t)
        ps = self.last_power
        return {
            "t": self.t,
            "position_km": (self.orbit.r[k] / 1e3).tolist(),
            "sun_hat": self.orbit.s_hat[k].tolist(),
            "lat_deg": lat, "lon_deg": lon,
            "gmst_rad": float(self.orbit.theta[k]),
            "illumination": float(self.orbit.illum[k]),
            "in_contact": self.visible,
            "link_up": self.link_up,
            "battery_wh": self.battery.energy_wh,
            "battery_capacity_wh": self.battery.capacity_wh,
            "soc_pct": self.battery.soc_pct,
            "solar_w": ps.solar_w if ps else 0.0,
            "load_w": ps.load_w if ps else 0.0,
            "battery_w": ps.battery_w if ps else 0.0,
            "brownout": bool(ps.brownout) if ps else False,
            "temps_c": self.thermal.temps_c,
            "heat_flows_w": self.thermal.last,
            "heater_on": self.heater_on,
            "storage_used_mb": self.storage.used_mb,
            "storage_raw_mb": self.storage.raw_mb,
            "storage_processed_mb": self.storage.processed_mb,
            "delivered_mb": self.storage.delivered_mb,
            "delivered_utility": self.storage.delivered_utility,
            "action": self.command.action.name,
            "task_id": self.command.task_id,
            "command_source": self.command.source,
            "health": asdict(self.health),
        }

    def task_summary(self) -> dict:
        ts = list(self.tasks.values())
        done = [t for t in ts if t.status == "done"]
        return {
            "total": len(ts),
            "done": len(done),
            "missed": sum(t.status == "missed" for t in ts),
            "failed": sum(t.status == "failed" for t in ts),
            "captured_utility": sum(t.utility for t in done),
            "available_utility": sum(t.utility for t in ts),
            "delivered_utility": self.storage.delivered_utility,
            "delivered_mb": self.storage.delivered_mb,
        }
