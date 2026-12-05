"""Orbital mechanics, Sun geometry, eclipses and ground-station visibility.

Frames
------
ECI  (Earth-Centred Inertial): x towards the vernal equinox, z through the North Pole.
     Orbits are computed here.
ECEF (Earth-Centred Earth-Fixed): rotates with Earth. Ground stations are fixed here.
     ECI → ECEF is a rotation about z by the Greenwich sidereal angle θ(t).

Propagators
-----------
"circular"  analytic: u(t) = u0 + n t, optionally with the J2 drift of the node.
"numerical" RK4 integration of  r'' = -μ r/|r|^3  (+ optional J2 perturbation).
"sgp4"      a real satellite's orbit from a Two-Line Element set (e.g. from CelesTrak).

The ephemeris is precomputed once on a fixed grid. Lookups at arbitrary times use
interpolation, so the "ground" can also *predict* eclipses and contacts cheaply.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np

from .config import OrbitConfig
from .constants import (AU, DEG, J2, MU_EARTH, OMEGA_EARTH, R_EARTH, R_SUN)


# ----------------------------------------------------------------------------- helpers
def rot_x(a: float) -> np.ndarray:
    c, s = math.cos(a), math.sin(a)
    return np.array([[1, 0, 0], [0, c, -s], [0, s, c]])


def rot_z(a: float) -> np.ndarray:
    c, s = math.cos(a), math.sin(a)
    return np.array([[c, -s, 0], [s, c, 0], [0, 0, 1]])


def gmst_rad(jd: float) -> float:
    """Greenwich mean sidereal angle (low precision, < 0.1 s error over decades)."""
    d = jd - 2451545.0
    return math.radians((280.46061837 + 360.98564736629 * d) % 360.0)


def sun_position_eci(jd: float) -> np.ndarray:
    """Sun position in ECI (m). Astronomical Almanac low-precision formula (~0.01°)."""
    n = jd - 2451545.0
    L = math.radians((280.460 + 0.9856474 * n) % 360.0)
    g = math.radians((357.528 + 0.9856003 * n) % 360.0)
    lam = L + math.radians(1.915) * math.sin(g) + math.radians(0.020) * math.sin(2 * g)
    eps = math.radians(23.439 - 0.0000004 * n)
    R = (1.00014 - 0.01671 * math.cos(g) - 0.00014 * math.cos(2 * g)) * AU
    return R * np.array([math.cos(lam), math.cos(eps) * math.sin(lam), math.sin(eps) * math.sin(lam)])


def two_body_j2_accel(r: np.ndarray, include_j2: bool) -> np.ndarray:
    rn = np.linalg.norm(r)
    a = -MU_EARTH * r / rn**3
    if include_j2:
        x, y, z = r
        k = 1.5 * J2 * MU_EARTH * R_EARTH**2 / rn**5
        zz = 5 * z * z / (rn * rn)
        a = a + k * np.array([x * (zz - 1), y * (zz - 1), z * (zz - 3)])
    return a


# ----------------------------------------------------------------------------- shadow
def illumination_cylindrical(r: np.ndarray, s_hat: np.ndarray) -> float:
    """The brief's test: in shadow when behind Earth (r·ŝ < 0) AND inside the cylinder
    (|r × ŝ| < R_E). Returns 1 for sunlight, 0 for eclipse."""
    if np.dot(r, s_hat) < 0 and np.linalg.norm(np.cross(r, s_hat)) < R_EARTH:
        return 0.0
    return 1.0


def illumination_conical(r: np.ndarray, r_sun: np.ndarray) -> float:
    """Fraction of the solar disc visible (umbra = 0, penumbra between 0 and 1).
    Montenbruck & Gill, *Satellite Orbits*, §3.4.2 (overlap of two discs)."""
    d_sun = r_sun - r
    a = math.asin(min(1.0, R_SUN / np.linalg.norm(d_sun)))      # apparent Sun radius
    b = math.asin(min(1.0, R_EARTH / np.linalg.norm(r)))         # apparent Earth radius
    cos_c = float(np.dot(-r, d_sun) / (np.linalg.norm(r) * np.linalg.norm(d_sun)))
    c = math.acos(max(-1.0, min(1.0, cos_c)))                   # separation of centres
    if c >= a + b:
        return 1.0
    if c <= b - a:
        return 0.0                                               # total eclipse (umbra)
    if c <= a - b:                                               # Earth inside Sun disc
        return 1.0 - (b * b) / (a * a)
    x = (c * c + a * a - b * b) / (2 * c)
    y = math.sqrt(max(0.0, a * a - x * x))
    area = a * a * math.acos(max(-1.0, min(1.0, x / a))) + b * b * math.acos(
        max(-1.0, min(1.0, (c - x) / b))) - c * y
    return 1.0 - area / (math.pi * a * a)


# ----------------------------------------------------------------------------- stations
@dataclass
class GroundStation:
    name: str
    lat_deg: float
    lon_deg: float
    alt_m: float = 0.0

    def ecef(self) -> np.ndarray:
        lat, lon = self.lat_deg * DEG, self.lon_deg * DEG
        rr = R_EARTH + self.alt_m
        return rr * np.array([math.cos(lat) * math.cos(lon), math.cos(lat) * math.sin(lon), math.sin(lat)])


def elevation_deg(r_sat_eci: np.ndarray, station: GroundStation, theta: float) -> float:
    """Elevation of the satellite above the station's local horizon (spherical Earth)."""
    r_st = rot_z(theta) @ station.ecef()
    rho = r_sat_eci - r_st
    up = r_st / np.linalg.norm(r_st)
    return math.degrees(math.asin(float(np.dot(rho, up) / np.linalg.norm(rho))))


# ----------------------------------------------------------------------------- orbit model
class OrbitModel:
    """Precomputed ephemeris of the spacecraft and the Sun on a uniform time grid."""

    def __init__(self, cfg: OrbitConfig, duration_s: float, dt_s: float = 5.0,
                 tle: tuple[str, str] | None = None):
        self.cfg = cfg
        self.dt = dt_s
        self.tle = tle
        n_steps = int(math.ceil(duration_s / dt_s)) + 2
        self.t = np.arange(n_steps) * dt_s
        self.a = R_EARTH + cfg.altitude_m
        self.n = math.sqrt(MU_EARTH / self.a**3)              # mean motion, rad/s
        self.period_s = 2 * math.pi / self.n

        if tle is not None:
            self.r, self.v = self._propagate_sgp4(tle)
        elif cfg.propagator == "numerical":
            self.r, self.v = self._propagate_numerical()
        else:
            self.r, self.v = self._propagate_circular()

        self.jd0 = self._epoch_jd()
        self.r_sun = self._sun_positions()
        self.s_hat = self.r_sun / np.linalg.norm(self.r_sun, axis=1)[:, None]
        self.illum = np.array([self._illum(i) for i in range(n_steps)])
        self.theta = np.array([gmst_rad(self.jd0 + ti / 86400.0) for ti in self.t])

    # -- propagation ---------------------------------------------------------
    def _plane(self, raan: float) -> tuple[np.ndarray, np.ndarray]:
        """Unit vectors P (to ascending node) and Q (90° ahead, in-plane)."""
        R = rot_z(raan) @ rot_x(self.cfg.inclination_deg * DEG)
        return R @ np.array([1.0, 0, 0]), R @ np.array([0, 1.0, 0])

    def _raan_rate(self) -> float:
        if not self.cfg.include_j2:
            return 0.0
        i = self.cfg.inclination_deg * DEG
        return -1.5 * self.n * J2 * (R_EARTH / self.a) ** 2 * math.cos(i)   # rad/s

    def _propagate_circular(self):
        u = self.cfg.arg_latitude0_deg * DEG + self.n * self.t
        raan = self.cfg.raan_deg * DEG + self._raan_rate() * self.t
        r = np.empty((len(self.t), 3))
        v = np.empty_like(r)
        speed = self.a * self.n
        for k, (uk, Ok) in enumerate(zip(u, raan)):
            P, Q = self._plane(Ok)
            r[k] = self.a * (math.cos(uk) * P + math.sin(uk) * Q)
            v[k] = speed * (-math.sin(uk) * P + math.cos(uk) * Q)
        return r, v

    def _propagate_numerical(self):
        P, Q = self._plane(self.cfg.raan_deg * DEG)
        u0 = self.cfg.arg_latitude0_deg * DEG
        e = self.cfg.eccentricity
        # start at the given argument of latitude, treated as perigee for e > 0
        rp = self.a * (1 - e)
        vp = math.sqrt(MU_EARTH * (1 + e) / rp)
        r = rp * (math.cos(u0) * P + math.sin(u0) * Q)
        v = vp * (-math.sin(u0) * P + math.cos(u0) * Q)
        out_r = np.empty((len(self.t), 3))
        out_v = np.empty_like(out_r)
        sub = max(1, int(math.ceil(self.dt / 10.0)))          # internal step ≤ 10 s
        h = self.dt / sub
        f = lambda rr: two_body_j2_accel(rr, self.cfg.include_j2)  # noqa: E731
        for k in range(len(self.t)):
            out_r[k], out_v[k] = r, v
            for _ in range(sub):                              # classic RK4
                k1v, k1r = f(r), v
                k2v, k2r = f(r + 0.5 * h * k1r), v + 0.5 * h * k1v
                k3v, k3r = f(r + 0.5 * h * k2r), v + 0.5 * h * k2v
                k4v, k4r = f(r + h * k3r), v + h * k3v
                r = r + h / 6 * (k1r + 2 * k2r + 2 * k3r + k4r)
                v = v + h / 6 * (k1v + 2 * k2v + 2 * k3v + k4v)
        return out_r, out_v

    def _propagate_sgp4(self, tle):
        from sgp4.api import Satrec
        sat = Satrec.twoline2rv(tle[0], tle[1])
        self._tle_epoch_jd = sat.jdsatepoch + sat.jdsatepochF
        jd0 = self._tle_epoch_jd
        r = np.empty((len(self.t), 3))
        v = np.empty_like(r)
        for k, tk in enumerate(self.t):
            jd = jd0 + tk / 86400.0
            err, rk, vk = sat.sgp4(math.floor(jd), jd - math.floor(jd))
            if err:
                raise RuntimeError(f"SGP4 error code {err} at t={tk}s")
            r[k], v[k] = np.array(rk) * 1e3, np.array(vk) * 1e3   # TEME km → m (≈ ECI)
        self.a = float(np.mean(np.linalg.norm(r, axis=1)))
        self.n = math.sqrt(MU_EARTH / self.a**3)
        self.period_s = 2 * math.pi / sat.no_kozai * 60.0   # no_kozai is rad/min
        return r, v

    def _epoch_jd(self) -> float:
        return getattr(self, "_tle_epoch_jd", self.cfg.epoch_jd)

    # -- Sun -----------------------------------------------------------------
    def in_plane_sun_angle(self) -> float:
        """Sun direction (angle from the node, in-plane) that makes the spacecraft
        start in sunlight and enter eclipse after (360° − 2α) of travel, as in the brief."""
        alpha = math.asin(R_EARTH / self.a)
        return self.cfg.arg_latitude0_deg * DEG + math.pi - alpha

    def _sun_positions(self) -> np.ndarray:
        if self.cfg.sun_model == "in_plane" and self.tle is None:
            P, Q = self._plane(self.cfg.raan_deg * DEG)
            phi = self.in_plane_sun_angle()
            s = math.cos(phi) * P + math.sin(phi) * Q
            return np.tile(s * AU, (len(self.t), 1))
        return np.array([sun_position_eci(self.jd0 + tk / 86400.0) for tk in self.t])

    def _illum(self, k: int) -> float:
        if self.cfg.shadow_model == "conical":
            return illumination_conical(self.r[k], self.r_sun[k])
        return illumination_cylindrical(self.r[k], self.s_hat[k])

    # -- queries -------------------------------------------------------------
    def index(self, t: float) -> int:
        return int(min(max(round(t / self.dt), 0), len(self.t) - 1))

    def position(self, t: float) -> np.ndarray:
        return self.r[self.index(t)]

    def illumination(self, t: float) -> float:
        return float(self.illum[self.index(t)])

    def beta_angle_deg(self, t: float = 0.0) -> float:
        """Angle between the Sun direction and the orbital plane. Larger |β| → shorter eclipses."""
        k = self.index(t)
        h = np.cross(self.r[k], self.v[k])
        return math.degrees(math.asin(float(np.dot(h / np.linalg.norm(h), self.s_hat[k]))))

    def lat_lon_deg(self, t: float) -> tuple[float, float]:
        """Sub-satellite point (ground track), spherical Earth."""
        k = self.index(t)
        r_ecef = rot_z(-self.theta[k]) @ self.r[k]
        lat = math.degrees(math.asin(r_ecef[2] / np.linalg.norm(r_ecef)))
        lon = math.degrees(math.atan2(r_ecef[1], r_ecef[0]))
        return lat, lon

    def eclipse_intervals(self, threshold: float = 0.5) -> list[tuple[float, float]]:
        """[(start_s, end_s)] where illumination < threshold."""
        dark = self.illum < threshold
        return _intervals(self.t, dark)

    def station_elevations(self, station: GroundStation) -> np.ndarray:
        return np.array([elevation_deg(self.r[k], station, self.theta[k]) for k in range(len(self.t))])

    def contact_intervals(self, stations: list[GroundStation], min_el_deg: float
                          ) -> list[tuple[float, float, str, float]]:
        """[(start_s, end_s, station, max_elevation_deg)] sorted by start time."""
        out = []
        for st in stations:
            el = self.station_elevations(st)
            for a, b in _intervals(self.t, el >= min_el_deg):
                ka, kb = self.index(a), self.index(b)
                out.append((a, b, st.name, float(el[ka:kb + 1].max())))
        return sorted(out)


def _intervals(t: np.ndarray, mask: np.ndarray) -> list[tuple[float, float]]:
    out, start = [], None
    for k, m in enumerate(mask):
        if m and start is None:
            start = t[k]
        elif not m and start is not None:
            out.append((float(start), float(t[k])))
            start = None
    if start is not None:
        out.append((float(start), float(t[-1])))
    return out


def analytic_circular(altitude_m: float) -> dict:
    """The brief's hand calculation: speed, period and in-plane eclipse duration."""
    r = R_EARTH + altitude_m
    v = math.sqrt(MU_EARTH / r)
    T = 2 * math.pi * math.sqrt(r**3 / MU_EARTH)
    alpha = math.asin(R_EARTH / r)
    f = 2 * alpha / (2 * math.pi)
    return {"radius_m": r, "speed_m_s": v, "period_s": T, "eclipse_fraction": f,
            "eclipse_s": f * T, "sunlight_s": (1 - f) * T}
