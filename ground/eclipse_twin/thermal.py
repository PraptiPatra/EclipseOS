"""Thermal Control System model.

Lumped model (one temperature for the whole spacecraft):

    C dT/dt = Q_sun + Q_albedo + Q_earth + Q_internal − Q_rad
    Q_rad   = ε σ A (T⁴ − T_space⁴)                 (T in kelvin!)

Multi-node model: each component i has its own temperature and

    C_i dT_i/dt = Q_i_ext + Q_i_int + Σ_j G_ij (T_j − T_i) − Q_i_rad

Avoiding double counting: sunlight absorbed by the solar cells is partly turned into
electricity. That electrical energy reappears as heat wherever it is consumed (the
loads), so it is subtracted from the absorbed solar heat here.
"""
from __future__ import annotations

from dataclasses import dataclass, field

from .config import ThermalConfig
from .constants import (EARTH_ALBEDO, EARTH_IR_FLUX, KELVIN, R_EARTH, SIGMA_SB,
                        SOLAR_CONSTANT, T_SPACE)


@dataclass
class Environment:
    illumination: float      # 0..1
    cos_sun_nadir: float     # cos(angle between Sun and local vertical) for albedo
    radius_m: float          # distance from Earth's centre


@dataclass
class HeatLoads:
    """Electrical power dissipated inside each component (W)."""
    bus: float = 0.0          # OBC + EPS + essential electronics
    payload: float = 0.0
    radio: float = 0.0
    processing: float = 0.0   # extra OBC work
    heater: float = 0.0       # battery heater
    battery_loss: float = 0.0

    def total(self) -> float:
        return self.bus + self.payload + self.radio + self.processing + self.heater + self.battery_loss


def external_heat(cfg: ThermalConfig, env: Environment, solar_electric_w: float) -> dict:
    view = (R_EARTH / env.radius_m) ** 2                 # Earth view factor (approx.)
    q_sun = cfg.absorptivity * SOLAR_CONSTANT * cfg.sun_area_m2 * env.illumination
    q_sun = max(0.0, q_sun - solar_electric_w)           # electricity leaves as work
    q_alb = (cfg.absorptivity * SOLAR_CONSTANT * EARTH_ALBEDO * cfg.earth_area_m2 * view
             * max(0.0, env.cos_sun_nadir))
    q_ir = cfg.emissivity * EARTH_IR_FLUX * cfg.earth_area_m2 * view
    return {"sun": q_sun, "albedo": q_alb, "earth_ir": q_ir}


def radiated(cfg: ThermalConfig, t_k: float, area: float | None = None) -> float:
    a = cfg.radiator_area_m2 if area is None else area
    return cfg.emissivity * SIGMA_SB * a * (t_k**4 - T_SPACE**4)


class LumpedThermal:
    def __init__(self, cfg: ThermalConfig):
        self.cfg = cfg
        self.C = cfg.mass_kg * cfg.specific_heat
        self.T = cfg.initial_temp_c + KELVIN
        self.last: dict = {}

    @property
    def temps_c(self) -> dict[str, float]:
        return {"spacecraft": self.T - KELVIN}

    def control_temp_c(self) -> float:
        return self.T - KELVIN

    def step(self, env: Environment, solar_electric_w: float, loads: HeatLoads, dt_s: float) -> None:
        ext = external_heat(self.cfg, env, solar_electric_w)
        q_in = sum(ext.values()) + loads.total()
        q_out = radiated(self.cfg, self.T)
        self.T += (q_in - q_out) / self.C * dt_s          # forward Euler
        self.last = {**ext, "internal": loads.total(), "radiated": q_out, "net": q_in - q_out}


@dataclass
class Node:
    name: str
    C: float                     # J/K
    G_to_structure: float        # W/K
    min_c: float
    max_c: float
    T: float = field(default=293.15)


class MultiNodeThermal:
    """Five-node network: structure (exterior, radiates) + four internal components."""

    def __init__(self, cfg: ThermalConfig):
        self.cfg = cfg
        T0 = cfg.initial_temp_c + KELVIN
        total_C = cfg.mass_kg * cfg.specific_heat
        self.nodes = {
            "battery": Node("battery", 0.10 * total_C, 0.6, 0.0, 40.0, T0),
            "obc": Node("obc", 0.05 * total_C, 0.8, -20.0, 70.0, T0),
            "payload": Node("payload", 0.10 * total_C, 0.7, -10.0, 40.0, T0),
            "radio": Node("radio", 0.07 * total_C, 0.7, -20.0, 60.0, T0),
        }
        self.structure = Node("structure", total_C - sum(n.C for n in self.nodes.values()),
                              0.0, -40.0, 80.0, T0)
        self.last: dict = {}

    @property
    def temps_c(self) -> dict[str, float]:
        d = {k: n.T - KELVIN for k, n in self.nodes.items()}
        d["structure"] = self.structure.T - KELVIN
        return d

    def control_temp_c(self) -> float:
        return self.nodes["battery"].T - KELVIN          # the heater thermostat sits here

    def step(self, env: Environment, solar_electric_w: float, loads: HeatLoads, dt_s: float) -> None:
        ext = external_heat(self.cfg, env, solar_electric_w)
        internal = {
            "battery": loads.heater + loads.battery_loss,
            "obc": loads.bus * 0.6 + loads.processing,
            "payload": loads.payload,
            "radio": loads.radio,
        }
        s = self.structure
        q_s = sum(ext.values()) + loads.bus * 0.4 - radiated(self.cfg, s.T)
        dT = {}
        for k, n in self.nodes.items():
            q_link = n.G_to_structure * (s.T - n.T)
            dT[k] = (internal[k] + q_link) / n.C * dt_s
            q_s -= q_link
        s.T += q_s / s.C * dt_s
        for k, n in self.nodes.items():
            n.T += dT[k]
        self.last = {**ext, "internal": loads.total(), "radiated": radiated(self.cfg, s.T)}

    def violations(self) -> list[str]:
        out = []
        for n in list(self.nodes.values()) + [self.structure]:
            tc = n.T - KELVIN
            if tc < n.min_c or tc > n.max_c:
                out.append(n.name)
        return out
