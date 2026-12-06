"""Electrical Power System (EPS): solar array, battery and loads.

    P_net = P_solar − P_load
    charging:     E_{k+1} = E_k + η_c · min(P_net, P_charge,max) · Δt
    discharging:  E_{k+1} = E_k + P_net · Δt / η_d          (P_net < 0)

Energies are in watt-hours, so Δt is in hours inside this module.
"""
from __future__ import annotations

from dataclasses import dataclass

from .config import PowerConfig


@dataclass
class PowerStep:
    solar_w: float          # what the array actually delivered to the bus
    load_w: float           # what the loads asked for
    served_w: float         # what the loads actually got (< load_w during brownout)
    battery_w: float        # + charging, − discharging (at the battery terminals)
    shunted_w: float        # surplus solar that could not be stored
    loss_w: float           # charge/discharge losses (become heat)
    brownout: bool


class Battery:
    def __init__(self, cfg: PowerConfig):
        self.cfg = cfg
        self.capacity_factor = 1.0                       # 1 = healthy; fault lowers it
        self.energy_wh = cfg.battery_capacity_wh * cfg.initial_soc_pct / 100.0

    @property
    def capacity_wh(self) -> float:
        return self.cfg.battery_capacity_wh * self.capacity_factor

    @property
    def soc_pct(self) -> float:
        return 100.0 * self.energy_wh / self.capacity_wh if self.capacity_wh > 0 else 0.0

    def set_capacity_factor(self, f: float) -> None:
        self.capacity_factor = max(0.05, min(1.0, f))
        self.energy_wh = min(self.energy_wh, self.capacity_wh)


class SolarArray:
    def __init__(self, cfg: PowerConfig):
        self.cfg = cfg
        self.degradation = 1.0          # d in the brief: 1 healthy, 0.5 = half output

    def power(self, illumination: float, cos_sun: float = 1.0) -> float:
        p = self.cfg.solar_max_w * self.degradation * illumination
        if self.cfg.solar_model == "cosine":
            p *= max(0.0, cos_sun)
        return p


def step_power(battery: Battery, solar_w: float, load_w: float, dt_s: float) -> PowerStep:
    cfg = battery.cfg
    dt_h = dt_s / 3600.0
    net = solar_w - load_w
    if net >= 0:
        room_wh = battery.capacity_wh - battery.energy_wh
        charge_w = min(net, cfg.max_charge_w, room_wh / (cfg.charge_efficiency * dt_h) if dt_h > 0 else 0.0)
        charge_w = max(0.0, charge_w)
        battery.energy_wh += cfg.charge_efficiency * charge_w * dt_h
        return PowerStep(solar_w, load_w, load_w, charge_w, net - charge_w,
                         (1 - cfg.charge_efficiency) * charge_w, False)
    # discharging: the battery must supply -net at the bus, which costs more inside
    demand_w = min(-net, cfg.max_discharge_w)
    need_wh = demand_w * dt_h / cfg.discharge_efficiency
    if need_wh <= battery.energy_wh and demand_w >= -net:
        battery.energy_wh -= need_wh
        return PowerStep(solar_w, load_w, load_w, -demand_w, 0.0,
                         demand_w * (1 / cfg.discharge_efficiency - 1), False)
    # brownout: the battery cannot supply the full demand for the whole step
    avail_w = battery.energy_wh * cfg.discharge_efficiency / dt_h if dt_h > 0 else 0.0
    supplied = min(avail_w, demand_w)
    battery.energy_wh = max(0.0, battery.energy_wh - supplied * dt_h / cfg.discharge_efficiency)
    return PowerStep(solar_w, load_w, solar_w + supplied, -supplied, 0.0,
                     supplied * (1 / cfg.discharge_efficiency - 1), True)
