"""Fault injection.

Physical faults change the simulated spacecraft (the "ground truth"). Flight-software
faults (planner crash, CPU overload) are forwarded to the QNX side by the link layer.
Faults are *silent*: the controller is never told a fault happened. It has to notice
from measurements (residuals), exactly like a real spacecraft.
"""
from __future__ import annotations

from dataclasses import dataclass, asdict
from typing import Literal

FaultKind = Literal[
    "solar_degradation",     # magnitude = remaining fraction of solar output (0.5 = half)
    "battery_degradation",   # magnitude = remaining fraction of battery capacity
    "temp_sensor_bias",      # magnitude = bias added to the reported temperature (°C)
    "sensor_dropout",        # no fresh measurements while active
    "radio_failure",         # radio draws power but no data reaches the ground
    "camera_failure",        # camera draws power but produces no data
    "heater_stuck_on",       # thermostat failure: heater always on
    "planner_crash",         # flight software: kill Eclipse Core
    "planner_hang",          # flight software: Eclipse Core stops responding (infinite loop)
    "cpu_overload",          # flight software: competing CPU load, magnitude = threads
]

FLIGHT_FAULTS = {"planner_crash", "planner_hang", "cpu_overload"}


@dataclass
class FaultEvent:
    kind: FaultKind
    start_s: float
    end_s: float | None = None      # None = permanent
    magnitude: float = 0.0
    id: int = 0

    def active(self, t: float) -> bool:
        return t >= self.start_s and (self.end_s is None or t < self.end_s)

    @property
    def is_flight(self) -> bool:
        return self.kind in FLIGHT_FAULTS

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class HealthTruth:
    """Ground truth of hardware health. Never sent to the controller."""
    solar_factor: float = 1.0
    battery_factor: float = 1.0
    temp_bias_c: float = 0.0
    sensor_dropout: bool = False
    radio_ok: bool = True
    camera_ok: bool = True
    heater_stuck_on: bool = False


def health_at(t: float, faults: list[FaultEvent]) -> HealthTruth:
    h = HealthTruth()
    for f in faults:
        if not f.active(t):
            continue
        if f.kind == "solar_degradation":
            h.solar_factor = min(h.solar_factor, f.magnitude)
        elif f.kind == "battery_degradation":
            h.battery_factor = min(h.battery_factor, f.magnitude)
        elif f.kind == "temp_sensor_bias":
            h.temp_bias_c += f.magnitude
        elif f.kind == "sensor_dropout":
            h.sensor_dropout = True
        elif f.kind == "radio_failure":
            h.radio_ok = False
        elif f.kind == "camera_failure":
            h.camera_ok = False
        elif f.kind == "heater_stuck_on":
            h.heater_stuck_on = True
    return h
