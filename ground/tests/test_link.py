"""Twin <-> flight-software link: wire format and end-to-end missions (Linux build)."""
import json
import subprocess
from pathlib import Path

import pytest

from eclipse_link import protocol as P
from eclipse_twin.config import MissionConfig
from eclipse_twin.faults import FaultEvent
from eclipse_twin.scenario import make_spacecraft

BUILD = Path(__file__).resolve().parents[2] / "flight" / "build"
needs_flight = pytest.mark.skipif(not (BUILD / "eclipse_launcher").exists(), reason="flight/ not built")


@pytest.mark.skipif(not (BUILD / "eclipse_layout").exists(), reason="flight/ not built")
def test_struct_sizes_match_cpp():
    cpp = json.loads(subprocess.check_output([str(BUILD / "eclipse_layout")], text=True))
    assert cpp == P.SIZES


def test_pack_context_and_meas():
    sc, _ = make_spacecraft("nominal", 3)
    b = P.pack_context(7, sc, 60.0)
    assert len(b) == P.CONTEXT_SIZE
    head = P.CONTEXT_HEAD.unpack(b[:P.CONTEXT_HEAD.size])
    assert head[0] == 7 and head[1] == len(sc.tasks) and head[5] == pytest.approx(sc.orbit.period_s)
    m = sc.measure()
    v = P.MEAS.unpack(P.pack_meas(5, m))
    assert v[0] == 5 and v[6] == pytest.approx(m.soc_pct)


def test_cmd_roundtrip():
    plan = P.PLAN.pack(2.5, 10.0, 99, 60, 0, 3, *([50.0, 49.0, 48.0] + [0.0] * 61), *([20.0] * 64),
                       *([1, 1, 3] + [0] * 61), *([7, 7, 0] + [0] * 61), *([0.5] * 4), *([-0.2] * 4))
    head = P.CMD_HEAD.pack(12, 1, 2, 1, 1, 7, (1 << 1) | (1 << 8), 1 << 3, 3, 2, 0, 0, 0.6, 1.0, 1.2, 1.5, 30.0, 200.0)
    c = P.unpack_cmd(head + plan)
    assert c["step"] == 12 and c["source"] == "shield_override" and c["mode"] == "DEGRADED"
    assert c["reject_reasons"] == ["energy", "no_contact"] and c["health_flags"] == ["radio"]
    assert c["controller"] == "predictive" and c["plan"]["pred_soc"] == [50.0, 49.0, 48.0]


@needs_flight
def test_end_to_end_nominal_short():
    from eclipse_link.runner import FlightStack, run_mission
    with FlightStack(BUILD) as fs:
        link = fs.connect()
        r = run_mission(link, "nominal", 2, mission=MissionConfig(duration_orbits=1.0, seed=2))
    assert r.link_timeouts == 0
    assert r.sources.get("core_approved", 0) >= 0.95 * len(r.history)
    assert r.tasks["done"] >= 1
    assert all(row["plan_depth"] > 0 for row in r.history[1:] if row["source"] == "core_approved")


@needs_flight
def test_end_to_end_planner_crash_is_covered_by_shield():
    """A real SIGSEGV in eclipse_core: every step still gets a command, the launcher
    restarts Core and planning resumes."""
    from eclipse_link.runner import FlightStack, run_mission
    import time
    with FlightStack(BUILD) as fs:
        link = fs.connect()
        time.sleep(2.5)  # past Shield's start-up grace period, so Core's heartbeat is established
        r = run_mission(link, "nominal", 2, mission=MissionConfig(duration_orbits=1.0, seed=2),
                        extra_faults=[FaultEvent("planner_crash", 20 * 60.0)])
    codes = [e["code"] for e in r.events]
    assert r.link_timeouts == 0                      # Shield never missed a step
    assert r.sources.get("shield_fallback", 0) >= 3  # it covered for the dead planner
    assert "planner_down" in codes and "planner_up" in codes
    after = [row for row in r.history if row["t"] > 40 * 60]
    assert any(row["source"] == "core_approved" for row in after)  # planning resumed
    assert max(row["shield_latency_ms"] for row in r.history) < 1000
    assert r.core_restarts >= 1
