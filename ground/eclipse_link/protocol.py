"""Byte-exact mirror of flight/include/eclipse/protocol.hpp (TCP frames only).

All structs are packed and little-endian. ``tests/test_link.py`` checks every size
against the C++ compiler's ``sizeof`` (via the ``eclipse_layout`` tool) so the two sides
can never silently drift apart.
"""
from __future__ import annotations

import struct
from dataclasses import dataclass, field

MAGIC = 0x504C4345
VERSION = 1
MAX_TASKS = 64
MAX_WINDOWS = 48
MAX_HORIZON = 64


class FrameType:
    HELLO = 1
    CONTEXT = 2
    MEAS = 3
    CMD = 4
    FAULT = 5
    CONFIG = 6
    RUNTIME = 7
    RESET = 8
    EVENT = 9


class FlightFault:
    PLANNER_CRASH = 1
    PLANNER_HANG = 2
    CPU_OVERLOAD = 3
    CLEAR_OVERLOAD = 4


CONTROLLERS = {"static": 0, "reactive": 1, "predictive": 2}
CONTROLLER_NAMES = {v: k for k, v in CONTROLLERS.items()}
MARGIN_MODES = {"fixed": 0, "adaptive": 1}
SOURCES = {0: "core_approved", 1: "shield_fallback", 2: "shield_override", 3: "shield_safe_mode", 4: "unchecked"}
MODES = {0: "NOMINAL", 1: "DEGRADED", 2: "SAFE", 3: "RECOVERY"}
EVENT_CODES = {0: "info", 1: "task_scheduled", 2: "task_deferred", 3: "replanned", 4: "fault_detected",
               5: "shield_reject", 6: "mode_change", 7: "planner_down", 8: "planner_up", 9: "fallback"}
REJECT_REASONS = ["stale", "energy", "thermal", "storage", "payload_health", "mode", "invalid_meas",
                  "task_invalid", "no_contact", "planner_down", "no_proposal"]
HEALTH_FLAGS = ["solar_low", "battery_fade", "temp_sensor", "radio", "camera", "sensor_dropout", "heater_stuck"]


def bits(mask: int, names: list[str]) -> list[str]:
    return [n for i, n in enumerate(names) if mask & (1 << i)]


HEADER = struct.Struct("<IHHI")
HELLO = struct.Struct("<32sB3xI")
TASK = struct.Struct("<ii6d")
WINDOW = struct.Struct("<2d")
CONTEXT_HEAD = struct.Struct("<I4H29d")
MEAS = struct.Struct("<I4B10dii2Q")
CONFIG = struct.Struct("<BBBxIII11d")
FAULT = struct.Struct("<II2d")
PLAN = struct.Struct(f"<ddIHBB{MAX_HORIZON}f{MAX_HORIZON}f{MAX_HORIZON}B{MAX_HORIZON}h4f4f")
CMD_HEAD = struct.Struct("<I4BiIIBBHi6d")
LATENCY = struct.Struct("<II5d")
RUNTIME_HEAD = struct.Struct("<4B4I4id")
EVENT = struct.Struct("<IHBBi116s")

CONTEXT_SIZE = CONTEXT_HEAD.size + MAX_TASKS * TASK.size + 2 * MAX_WINDOWS * WINDOW.size
CMD_SIZE = CMD_HEAD.size + PLAN.size
RUNTIME_SIZE = RUNTIME_HEAD.size + 4 * LATENCY.size

SIZES = {  # name in eclipse_layout output -> Python size
    "FrameHeader": HEADER.size, "Hello": HELLO.size, "TaskSpec": TASK.size, "Window": WINDOW.size,
    "ContextMsg": CONTEXT_SIZE, "MeasMsg": MEAS.size, "ConfigMsg": CONFIG.size, "FaultMsg": FAULT.size,
    "PlanSummary": PLAN.size, "CmdMsg": CMD_SIZE, "LatencySummary": LATENCY.size,
    "RuntimeMsg": RUNTIME_SIZE, "EventMsg": EVENT.size,
}


def frame(ftype: int, payload: bytes = b"") -> bytes:
    return HEADER.pack(MAGIC, ftype, VERSION, len(payload)) + payload


# ------------------------------------------------------------------ twin -> flight
@dataclass
class FlightConfig:
    """Controller selection and tuning (ConfigMsg). Defaults match default_config() in C++."""
    controller: str = "predictive"
    shield_enabled: bool = True
    margin_mode: str = "fixed"        # "fixed" (15 % solar margin) or "adaptive" (hindcast-calibrated)
    beam_width: int = 16
    horizon_steps: int = 60
    solar_margin: float = 0.15
    temp_margin_c: float = 3.0
    reserve_pct: float = 25.0
    emergency_pct: float = 15.0
    plan_budget_ms: float = 80.0
    shield_deadline_ms: float = 150.0
    heartbeat_period_ms: float = 200.0
    heartbeat_timeout_ms: float = 1000.0
    lambda_energy: float = 0.5
    lambda_risk: float = 40.0
    lambda_switch: float = 0.5

    def pack(self) -> bytes:
        return CONFIG.pack(CONTROLLERS[self.controller], int(self.shield_enabled),
                           MARGIN_MODES[self.margin_mode], self.beam_width,
                           self.horizon_steps, 0, self.solar_margin, self.temp_margin_c, self.reserve_pct,
                           self.emergency_pct, self.plan_budget_ms, self.shield_deadline_ms,
                           self.heartbeat_period_ms, self.heartbeat_timeout_ms, self.lambda_energy,
                           self.lambda_risk, self.lambda_switch)


def pack_context(version: int, sc, control_period_s: float) -> bytes:
    """ContextMsg from a Spacecraft: ground predictions + nominal spacecraft parameters."""
    from eclipse_twin.constants import R_EARTH
    ctx = sc.plan_context()
    p, s, th = sc.cfg.power, sc.cfg.storage, sc.cfg.thermal
    tasks = sorted(ctx.tasks, key=lambda t: t["id"])[:MAX_TASKS]
    ecl = ctx.eclipses[:MAX_WINDOWS]
    con = ctx.contacts[:MAX_WINDOWS]
    head = CONTEXT_HEAD.pack(
        version, len(tasks), len(ecl), len(con), 0,
        ctx.period_s, control_period_s, sc.duration_s,
        p.battery_capacity_wh, p.solar_max_w, p.charge_efficiency, p.discharge_efficiency, p.max_charge_w,
        p.load_essential_w, p.load_safe_w, p.load_camera_w, p.load_radio_w, p.load_processing_w, p.load_heater_w,
        s.capacity_mb, s.downlink_mb_per_min, s.processing_rate_mb_per_min, s.compression_ratio,
        th.mass_kg * th.specific_heat, th.emissivity, th.radiator_area_m2, th.absorptivity, th.sun_area_m2,
        th.earth_area_m2, th.min_temp_c, th.max_temp_c, th.heater_on_below_c, th.radio_heat_fraction,
        R_EARTH + sc.cfg.orbit.altitude_m,
    )
    out = bytearray(head)
    for i in range(MAX_TASKS):
        if i < len(tasks):
            t = tasks[i]
            out += TASK.pack(t["id"], int(t["needs_sunlight"]), t["release_s"], t["deadline_s"], t["duration_s"],
                             t["power_w"], t["data_mb"], t["utility"])
        else:
            out += bytes(TASK.size)
    for wins in (ecl, con):
        for i in range(MAX_WINDOWS):
            out += WINDOW.pack(*wins[i]) if i < len(wins) else bytes(WINDOW.size)
    assert len(out) == CONTEXT_SIZE
    return bytes(out)


def pack_meas(step: int, m) -> bytes:
    return MEAS.pack(step, int(m.valid), int(m.link_up), int(m.heater_on), int(m.brownout),
                     m.t, m.soc_pct, m.solar_w, m.load_w, m.temp_c, m.storage_used_mb, m.raw_mb,
                     m.processed_mb, m.sun_sensor, m.task_progress_s, m.active_task_id, 0,
                     m.done_mask & 0xFFFFFFFFFFFFFFFF, m.lost_mask & 0xFFFFFFFFFFFFFFFF)


def pack_fault(kind: int, magnitude: float = 0.0, duration_s: float = 0.0) -> bytes:
    return FAULT.pack(kind, 0, magnitude, duration_s)


# ------------------------------------------------------------------ flight -> twin
def unpack_hello(b: bytes) -> dict:
    sw, on_qnx, pid = HELLO.unpack(b)
    return {"software": sw.split(b"\0", 1)[0].decode(), "on_qnx": bool(on_qnx), "pid": pid}


def unpack_plan(b: bytes) -> dict:
    v = PLAN.unpack(b)
    compute_ms, score, expansions, depth, truncated, n = v[:6]
    H = MAX_HORIZON
    o = 6
    soc, temp = v[o:o + H], v[o + H:o + 2 * H]
    act, task = v[o + 2 * H:o + 3 * H], v[o + 3 * H:o + 4 * H]
    margin, bias = v[o + 4 * H:o + 4 * H + 4], v[o + 4 * H + 4:o + 4 * H + 8]
    return {"margin_lead": list(margin), "bias_lead": list(bias),"compute_ms": compute_ms, "score": score, "expansions": expansions, "depth": depth,
            "truncated": bool(truncated), "pred_soc": list(soc[:n]), "pred_temp": list(temp[:n]),
            "plan_action": list(act[:n]), "plan_task": list(task[:n])}


def unpack_cmd(b: bytes) -> dict:
    v = CMD_HEAD.unpack(b[:CMD_HEAD.size])
    (step, action, source, mode, alive, task_id, reasons, health, proposed, controller, _pad, proposed_task,
     solar_est, batt_est, shield_ms, e2e_ms, hb_age, hb_int) = v
    return {"step": step, "action": action, "source": SOURCES.get(source, str(source)), "source_code": source,
            "mode": MODES.get(mode, str(mode)), "planner_alive": bool(alive), "task_id": task_id,
            "reject_reasons": bits(reasons, REJECT_REASONS), "reject_mask": reasons,
            "health_flags": bits(health, HEALTH_FLAGS),
            "proposed_action": None if proposed == 255 else proposed, "proposed_task_id": proposed_task,
            "controller": CONTROLLER_NAMES.get(controller, str(controller)),
            "solar_factor_est": solar_est, "battery_factor_est": batt_est,
            "shield_latency_ms": shield_ms, "e2e_ms": e2e_ms,
            "heartbeat_age_ms": hb_age, "heartbeat_interval_ms": hb_int,
            "plan": unpack_plan(b[CMD_HEAD.size:CMD_SIZE])}


def _latency(b: bytes) -> dict:
    c, m, mean, p50, p95, p99, mx = LATENCY.unpack(b)
    return {"count": c, "misses": m, "mean_ms": mean, "p50_ms": p50, "p95_ms": p95, "p99_ms": p99, "max_ms": mx}


def unpack_runtime(b: bytes) -> dict:
    v = RUNTIME_HEAD.unpack(b[:RUNTIME_HEAD.size])
    out = {"on_qnx": bool(v[0]), "overload_active": bool(v[1]), "planner_alive": bool(v[2]),
           "core_restarts": v[4], "core_pid": v[5], "shield_pid": v[6], "gateway_pid": v[7],
           "prio_core": v[8], "prio_shield": v[9], "prio_gateway": v[10], "prio_load": v[11],
           "heartbeat_age_ms": v[12]}
    o = RUNTIME_HEAD.size
    for name in ("plan", "shield", "e2e", "heartbeat"):
        out[name] = _latency(b[o:o + LATENCY.size])
        o += LATENCY.size
    return out


def unpack_event(b: bytes) -> dict:
    step, code, source, _pad, task_id, text = EVENT.unpack(b)
    return {"step": step, "code": EVENT_CODES.get(code, str(code)), "source": ["core", "shield", "gateway", "launcher"][source]
            if source < 4 else str(source), "task_id": task_id,
            "text": text.split(b"\0", 1)[0].decode(errors="replace")}
