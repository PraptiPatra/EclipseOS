"""Configuration for ECLIPSE-1 and for a mission run.

Every number here is a *hypothetical engineering assumption* taken from the EclipseOS
master brief. ECLIPSE-1 is a fictional 6U CubeSat, not a real spacecraft.
"""
from __future__ import annotations

from dataclasses import dataclass, field, asdict
from typing import Literal


@dataclass
class OrbitConfig:
    altitude_m: float = 550e3
    inclination_deg: float = 51.6
    raan_deg: float = 0.0              # right ascension of the ascending node
    arg_latitude0_deg: float = 0.0     # where on the orbit the spacecraft starts
    eccentricity: float = 0.0
    # "circular": analytic circular orbit (the brief's recommended start)
    # "numerical": RK4 integration of two-body gravity, optionally with J2
    propagator: Literal["circular", "numerical"] = "circular"
    include_j2: bool = False
    # Sun model. "in_plane" reproduces the brief's simplified 35.6-min eclipse by
    # putting the Sun in the orbital plane; "ephemeris" uses the real date.
    sun_model: Literal["in_plane", "ephemeris"] = "in_plane"
    epoch_jd: float = 2461379.5        # 2026-12-05 00:00 UTC (used by "ephemeris")
    shadow_model: Literal["cylindrical", "conical"] = "cylindrical"


@dataclass
class PowerConfig:
    battery_capacity_wh: float = 40.0
    initial_soc_pct: float = 55.0
    solar_max_w: float = 18.0           # panel output at normal incidence, beginning of life
    charge_efficiency: float = 0.95
    discharge_efficiency: float = 0.95
    max_charge_w: float = 20.0          # charge-controller limit
    max_discharge_w: float = 30.0
    # Loads (W). Instrument loads are *additional* to the essential bus load.
    load_essential_w: float = 5.0
    load_safe_w: float = 3.0
    load_camera_w: float = 8.0
    load_radio_w: float = 10.0
    load_processing_w: float = 4.0
    load_heater_w: float = 3.0
    # The brief's simplified model: power is solar_max_w * degradation in sunlight
    # and 0 in eclipse. "cosine" also accounts for the Sun angle on a body-fixed panel.
    solar_model: Literal["simple", "cosine"] = "simple"


@dataclass
class ThermalConfig:
    model: Literal["lumped", "multinode"] = "lumped"
    mass_kg: float = 10.0
    specific_heat: float = 600.0         # J/(kg K), effective
    radiator_area_m2: float = 0.12       # effective radiating area (all external faces)
    emissivity: float = 0.80
    absorptivity: float = 0.60           # average solar absorptance (solar cells + paint)
    sun_area_m2: float = 0.06            # area facing the Sun (mostly the solar panels)
    earth_area_m2: float = 0.06          # area facing Earth (receives albedo + Earth IR)
    initial_temp_c: float = 20.0
    min_temp_c: float = 0.0              # operating limits (whole-spacecraft / battery)
    max_temp_c: float = 45.0
    heater_on_below_c: float = 5.0       # thermostat (hardware) setpoint
    heater_off_above_c: float = 8.0
    # Fraction of each load's electrical power that ends up as heat inside the craft.
    # Radio: part of the RF power leaves through the antenna.
    radio_heat_fraction: float = 0.7


@dataclass
class StorageConfig:
    capacity_mb: float = 8000.0
    initial_used_mb: float = 2000.0
    downlink_mb_per_min: float = 50.0            # ≈ 6.7 Mbit/s radio link
    processing_rate_mb_per_min: float = 40.0     # raw MB processed per minute
    compression_ratio: float = 0.4               # processed size / raw size


@dataclass
class CommsConfig:
    min_elevation_deg: float = 10.0
    # Ground stations (name, lat deg, lon deg, altitude m). Default: two university-style
    # stations; change them freely.
    stations: list[tuple[str, float, float, float]] = field(default_factory=lambda: [
        ("Pilani", 28.36, 75.59, 300.0),
        ("Boston", 42.36, -71.09, 10.0),
        ("Bengaluru", 12.97, 77.59, 920.0),
    ])
    # "geometry": compute contacts from orbit + Earth rotation
    # "scheduled": fixed windows (the brief's MVP fallback)
    contact_model: Literal["geometry", "scheduled"] = "geometry"
    scheduled_windows_min: list[tuple[float, float]] = field(default_factory=lambda: [
        (40.0, 50.0), (135.0, 145.0), (230.0, 240.0), (325.0, 335.0), (420.0, 430.0), (515.0, 525.0)])


@dataclass
class SensorConfig:
    soc_noise_pct: float = 0.3
    temp_noise_c: float = 0.2
    power_noise_w: float = 0.15
    storage_noise_mb: float = 0.0


@dataclass
class SpacecraftConfig:
    name: str = "ECLIPSE-1"
    orbit: OrbitConfig = field(default_factory=OrbitConfig)
    power: PowerConfig = field(default_factory=PowerConfig)
    thermal: ThermalConfig = field(default_factory=ThermalConfig)
    storage: StorageConfig = field(default_factory=StorageConfig)
    comms: CommsConfig = field(default_factory=CommsConfig)
    sensors: SensorConfig = field(default_factory=SensorConfig)

    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, d: dict) -> "SpacecraftConfig":
        def build(kls, data):
            obj = kls()
            for k, v in (data or {}).items():
                if not hasattr(obj, k):
                    raise KeyError(f"unknown config key {kls.__name__}.{k}")
                cur = getattr(obj, k)
                if hasattr(cur, "__dataclass_fields__"):
                    setattr(obj, k, build(type(cur), v))
                elif isinstance(cur, list) and v is not None:
                    setattr(obj, k, [tuple(x) if isinstance(x, list) else x for x in v])
                else:
                    setattr(obj, k, v)
            return obj
        return build(cls, d)


@dataclass
class MissionConfig:
    duration_orbits: float = 6.0
    physics_dt_s: float = 5.0
    control_period_s: float = 60.0       # one planning step = 1 mission minute
    seed: int = 42
