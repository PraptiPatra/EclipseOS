"""Eclipse Twin checks against the hand calculations in the EclipseOS brief."""
import math

import numpy as np
import pytest

from eclipse_twin.config import OrbitConfig, PowerConfig, SpacecraftConfig, ThermalConfig
from eclipse_twin.faults import FaultEvent
from eclipse_twin.orbit import (OrbitModel, analytic_circular, illumination_conical,
                                illumination_cylindrical)
from eclipse_twin.payload import Storage
from eclipse_twin.power import Battery, step_power
from eclipse_twin.scenario import SCENARIOS, make_spacecraft
from eclipse_twin.spacecraft import Action, Command, Spacecraft
from eclipse_twin.thermal import LumpedThermal, radiated


def test_brief_orbit_numbers():
    a = analytic_circular(550e3)
    assert a["speed_m_s"] / 1e3 == pytest.approx(7.59, abs=0.01)
    assert a["period_s"] / 60 == pytest.approx(95.6, abs=0.1)
    assert a["eclipse_s"] / 60 == pytest.approx(35.6, abs=0.1)


@pytest.mark.parametrize("prop", ["circular", "numerical"])
def test_eclipse_timing_matches_brief(prop):
    m = OrbitModel(OrbitConfig(propagator=prop), duration_s=2 * 5739, dt_s=5)
    first = m.eclipse_intervals()[0]
    assert first[0] / 60 == pytest.approx(60.0, abs=0.3)          # enter eclipse at ~T+60
    assert (first[1] - first[0]) / 60 == pytest.approx(35.6, abs=0.3)


def test_numerical_matches_analytic_without_j2():
    a = OrbitModel(OrbitConfig(propagator="circular"), 5739, 5)
    b = OrbitModel(OrbitConfig(propagator="numerical"), 5739, 5)
    assert np.max(np.linalg.norm(a.r - b.r, axis=1)) < 50.0      # metres after one orbit


def test_shadow_models():
    s = np.array([1.0, 0, 0])
    behind = np.array([-7e6, 0, 0])
    side = np.array([0, 7e6, 0])
    assert illumination_cylindrical(behind, s) == 0.0
    assert illumination_cylindrical(side, s) == 1.0
    r_sun = s * 1.496e11
    assert illumination_conical(behind, r_sun) == 0.0
    assert illumination_conical(side, r_sun) == 1.0


def test_battery_euler_step_brief_example():
    cfg = PowerConfig(charge_efficiency=1.0, discharge_efficiency=1.0, initial_soc_pct=50)
    b = Battery(cfg)                                              # 20 Wh
    step_power(b, solar_w=18, load_w=5, dt_s=60)
    assert b.energy_wh == pytest.approx(20.2167, abs=1e-4)
    b2 = Battery(cfg)
    step_power(b2, solar_w=0, load_w=5, dt_s=60)
    assert b2.energy_wh == pytest.approx(19.9167, abs=1e-4)


def test_eclipse_survival_brief_example():
    """35% charge, 35.6 min eclipse, 5 W, η_d = 0.95 → needs 3.12 Wh, ends at 27.2%."""
    b = Battery(PowerConfig(initial_soc_pct=35))
    for _ in range(int(35.6 * 60)):
        step_power(b, 0, 5, 1.0)
    assert 14 - b.energy_wh == pytest.approx(3.12, abs=0.01)
    assert b.soc_pct == pytest.approx(27.2, abs=0.1)


def test_brownout_when_empty():
    b = Battery(PowerConfig(initial_soc_pct=0.01))
    ps = step_power(b, 0, 15, 60)
    assert ps.brownout and b.energy_wh == pytest.approx(0.0)


def test_thermal_capacitance_example():
    """6000 J/K: 10 W for 10 min raises T by 1 K (radiation removed)."""
    th = LumpedThermal(ThermalConfig())
    assert th.C == 6000
    assert 10 * 600 / th.C == pytest.approx(1.0)


def test_radiation_uses_kelvin():
    cfg = ThermalConfig(emissivity=0.8, radiator_area_m2=0.08)
    assert radiated(cfg, 293.15) == pytest.approx(26.8, abs=0.1)  # brief's chart value at 20 °C


def test_storage_fifo_and_processing():
    s = Storage(8000)
    s.add(-1, 2300, 0.0)
    s.add(1, 150, 80 / 150)
    assert s.used_mb == pytest.approx(2450)
    s.process(150, 0.4)
    assert s.used_mb == pytest.approx(2300 + 60)
    sent = s.downlink(60)                                         # processed first
    assert sent == pytest.approx(60)
    assert s.delivered_utility == pytest.approx(80, rel=1e-6)
    assert s.add(2, 8000, 1.0) > 0                                # overflow is lost


def test_energy_conservation_over_mission():
    sc = Spacecraft()
    e0 = sc.battery.energy_wh
    gen = used = loss = shunt = 0.0
    while not sc.done:
        sc.step()
        ps, h = sc.last_power, sc.mission.physics_dt_s / 3600
        gen += ps.solar_w * h
        used += ps.served_w * h
        loss += ps.loss_w * h
        shunt += ps.shunted_w * h
    assert sc.battery.energy_wh - e0 == pytest.approx(gen - used - loss - shunt, abs=0.05)


def test_scenarios_reproducible():
    for name in SCENARIOS:
        a, _ = make_spacecraft(name, 7)
        b, _ = make_spacecraft(name, 7)
        assert [t.to_dict() for t in a.tasks.values()] == [t.to_dict() for t in b.tasks.values()]
        assert [f.to_dict() for f in a.faults] == [f.to_dict() for f in b.faults]
        for _ in range(200):
            a.step(), b.step()
        assert a.measure().to_dict() == b.measure().to_dict()


def test_faults_are_silent_and_sensor_bias_applies():
    sc = Spacecraft(faults=[FaultEvent("temp_sensor_bias", 0, None, 10.0)])
    sc.step()
    m = sc.measure()
    assert "health" not in m.to_dict()
    assert m.temp_c - sc.thermal.control_temp_c() == pytest.approx(10.0, abs=1.0)


def test_solar_fault_halves_power():
    sc = Spacecraft(faults=[FaultEvent("solar_degradation", 0, None, 0.5)])
    sc.step()
    assert sc.last_power.solar_w == pytest.approx(9.0)


def test_camera_failure_produces_no_data():
    sc, _ = make_spacecraft("nominal", 3)
    task = next(iter(sc.tasks.values()))
    sc.add_fault(FaultEvent("camera_failure", 0, None))
    sc.t = task.release_s
    used0 = sc.storage.used_mb
    sc.apply_command(Command(Action.SCIENCE, task.id))
    for _ in range(10):
        sc.step()
    assert sc.storage.used_mb == used0
    assert sc.metrics.wasted_action_s > 0


def test_tle_mode_runs_and_beta_angle_rule():
    """Real ISS orbit (CelesTrak, 2026-12-05). Its β angle was ≈ −70°, beyond the
    critical β* = asin(R_E / r) ≈ 69.8°, so the ISS saw no eclipse at all that week:
    the model must reproduce that."""
    tle = ("1 25544U 98067A   26339.00491399  .00008056  00000+0  15037-3 0  9995",
           "2 25544  51.6302 174.7198 0007323  96.2338 263.9486 15.49722988598232")
    sc = Spacecraft(SpacecraftConfig(), tle=tle)
    assert sc.orbit.period_s / 60 == pytest.approx(92.9, abs=0.2)
    beta = abs(sc.orbit.beta_angle_deg())
    beta_crit = math.degrees(math.asin(6378.137e3 / sc.orbit.a))
    assert beta > beta_crit
    assert sc.orbit.eclipse_intervals() == []
