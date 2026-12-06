"""Fly an Eclipse Twin mission with the real EclipseOS flight software in the loop.

Each control step (one mission minute):

    twin.measure() ──MEAS(step)──▶ eclipse_gateway ─▶ Shield / Core (QNX processes)
    twin.apply()   ◀──CMD(step)──  eclipse_gateway ◀─ Shield's checked command
    twin.step() × 12  (5 s physics steps)

The twin never tells the flight software about faults: it only sends noisy measurements.
Flight-software faults (planner crash / hang, CPU overload) are *real* faults injected
into the running processes, forwarded as FAULT frames at their mission time.
"""
from __future__ import annotations

import os
import queue
import shlex
import shutil
import signal
import socket
import subprocess
import tempfile
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

from eclipse_twin.scenario import make_spacecraft
from eclipse_twin.spacecraft import Action, Command

from . import protocol as P


class LinkError(RuntimeError):
    pass


class FlightLink:
    """TCP connection to eclipse_gateway. A reader thread turns frames into a queue."""

    def __init__(self, host: str = "127.0.0.1", port: int = 7700, connect_timeout_s: float = 10.0):
        deadline = time.monotonic() + connect_timeout_s
        while True:
            try:
                self.sock = socket.create_connection((host, port), timeout=2.0)
                break
            except OSError:
                if time.monotonic() > deadline:
                    raise LinkError(f"cannot reach eclipse_gateway at {host}:{port}")
                time.sleep(0.1)
        self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self.sock.settimeout(None)
        self.inbox: queue.Queue = queue.Queue()
        self.closed = False
        self.core_restarts = 0  # latest value reported by the flight stack (cumulative)
        self._tx = threading.Lock()
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()
        ftype, payload = self.inbox.get(timeout=5.0)
        if ftype != P.FrameType.HELLO:
            raise LinkError(f"expected HELLO, got frame type {ftype}")
        self.hello = P.unpack_hello(payload)

    def _recv_exact(self, n: int) -> bytes:
        buf = bytearray()
        while len(buf) < n:
            chunk = self.sock.recv(n - len(buf))
            if not chunk:
                raise ConnectionError("gateway closed the link")
            buf += chunk
        return bytes(buf)

    def _read_loop(self) -> None:
        try:
            while True:
                magic, ftype, _ver, length = P.HEADER.unpack(self._recv_exact(P.HEADER.size))
                if magic != P.MAGIC:
                    raise ConnectionError(f"bad magic 0x{magic:08x}")
                self.inbox.put((ftype, self._recv_exact(length) if length else b""))
        except (OSError, ConnectionError, ValueError):
            self.closed = True
            self.inbox.put((None, b""))

    def send(self, ftype: int, payload: bytes = b"") -> None:
        with self._tx:
            self.sock.sendall(P.frame(ftype, payload))

    def close(self) -> None:
        try:
            self.sock.close()
        except OSError:
            pass


@dataclass
class MissionResult:
    scenario: str
    seed: int
    controller: str
    shield_enabled: bool
    flight: dict
    metrics: dict
    tasks: dict
    history: list[dict] = field(default_factory=list)
    events: list[dict] = field(default_factory=list)
    runtime: list[dict] = field(default_factory=list)
    twin_events: list[dict] = field(default_factory=list)
    sources: dict = field(default_factory=dict)
    link_timeouts: int = 0
    core_restarts: int = 0
    wall_s: float = 0.0
    margin_mode: str = "fixed"

    def summary(self) -> dict:
        rt = self.runtime[-1] if self.runtime else {}
        return {
            "scenario": self.scenario, "seed": self.seed, "controller": self.controller,
            "shield": self.shield_enabled, "margin": self.margin_mode, "on_qnx": self.flight.get("on_qnx"),
            "utility_captured": round(self.tasks["captured_utility"], 2),
            "utility_delivered": round(self.tasks["delivered_utility"], 2),
            "tasks_done": f'{self.tasks["done"]}/{self.tasks["total"]}',
            "min_soc_pct": round(self.metrics["min_soc_pct"], 2),
            "below_reserve_min": round(self.metrics["time_below_reserve_s"] / 60, 1),
            "below_emergency_min": round(self.metrics["time_below_emergency_s"] / 60, 1),
            "brownout_min": round(self.metrics["brownout_s"] / 60, 1),
            "thermal_violation_min": round(self.metrics["thermal_violation_s"] / 60, 1),
            "sources": self.sources, "link_timeouts": self.link_timeouts,
            "core_restarts": self.core_restarts,
            "shield_p99_ms": round(rt.get("shield", {}).get("p99_ms", 0.0), 2),
            "shield_max_ms": round(rt.get("shield", {}).get("max_ms", 0.0), 2),
            "wall_s": round(self.wall_s, 1),
        }


_context_version = 0


def run_mission(link: FlightLink, scenario: str, seed: int, flight_cfg: P.FlightConfig | None = None,
                cfg=None, mission=None, tle=None, pace_ms: float = 0.0, cmd_timeout_s: float = 2.0,
                on_step=None, keep_plans: bool = True, extra_faults=None, on_event=None) -> MissionResult:
    """Run one complete mission. ``on_step(row)`` is called after every control step and
    ``on_event(event)`` for every flight-software event as it arrives.
    ``extra_faults`` (FaultEvent list) are added to the scenario's own faults."""
    global _context_version
    flight_cfg = flight_cfg or P.FlightConfig()
    sc, scen = make_spacecraft(scenario, seed, cfg=cfg, mission=mission, tle=tle)
    for f in extra_faults or []:
        sc.add_fault(f)
    control = sc.mission.control_period_s
    n_sub = max(1, round(control / sc.mission.physics_dt_s))

    # drain anything left over from an earlier mission
    while not link.inbox.empty():
        link.inbox.get_nowait()
    _context_version += 1
    link.send(P.FrameType.RESET)
    link.send(P.FrameType.CONFIG, flight_cfg.pack())
    link.send(P.FrameType.CONTEXT, P.pack_context(_context_version, sc, control))

    # flight-software faults: (mission time, kind, magnitude)
    schedule: list[tuple[float, int, float]] = []
    for f in sc.faults:
        if f.kind == "planner_crash":
            schedule.append((f.start_s, P.FlightFault.PLANNER_CRASH, 0.0))
        elif f.kind == "planner_hang":
            schedule.append((f.start_s, P.FlightFault.PLANNER_HANG, 0.0))
        elif f.kind == "cpu_overload":
            schedule.append((f.start_s, P.FlightFault.CPU_OVERLOAD, f.magnitude or 4.0))
            if f.end_s is not None:
                schedule.append((f.end_s, P.FlightFault.CLEAR_OVERLOAD, 0.0))
    schedule.sort()

    res = MissionResult(scenario, seed, flight_cfg.controller, flight_cfg.shield_enabled, dict(link.hello),
                        {}, {}, margin_mode=flight_cfg.margin_mode)
    overload_on = False
    restarts0 = link.core_restarts
    step = 0
    t0 = time.monotonic()
    last_cmd: dict | None = None
    try:
        while not sc.done:
            while schedule and schedule[0][0] <= sc.t:
                _, kind, mag = schedule.pop(0)
                link.send(P.FrameType.FAULT, P.pack_fault(kind, mag))
                overload_on = {P.FlightFault.CPU_OVERLOAD: True, P.FlightFault.CLEAR_OVERLOAD: False}.get(kind, overload_on)
                res.events.append({"step": step + 1, "t": sc.t, "code": "fault_injected", "source": "twin",
                                   "task_id": 0, "text": f"flight fault {kind} injected"})
                if on_event:
                    on_event(res.events[-1])
            step += 1
            meas = sc.measure()
            t_send = time.monotonic()
            link.send(P.FrameType.MEAS, P.pack_meas(step, meas))

            cmd = None
            deadline = t_send + cmd_timeout_s
            while cmd is None:
                try:
                    ftype, payload = link.inbox.get(timeout=max(0.0, deadline - time.monotonic()))
                except queue.Empty:
                    break
                if ftype is None:
                    raise LinkError("flight link lost")
                if ftype == P.FrameType.CMD:
                    c = P.unpack_cmd(payload)
                    if c["step"] == step:
                        cmd = c
                elif ftype == P.FrameType.EVENT:
                    e = P.unpack_event(payload)
                    e["t"] = sc.t
                    res.events.append(e)
                    if on_event:
                        on_event(e)
                elif ftype == P.FrameType.RUNTIME:
                    r = P.unpack_runtime(payload)
                    r["t"] = sc.t
                    res.runtime.append(r)
                    link.core_restarts = r["core_restarts"]
            rtt_ms = (time.monotonic() - t_send) * 1e3

            if cmd is None:  # no command at all: the spacecraft keeps doing what it did
                res.link_timeouts += 1
                src = "link_timeout"
            else:
                src = cmd["source"]
                sc.apply_command(Command(Action(cmd["action"]), cmd["task_id"], step, src, sc.t))
                last_cmd = cmd
            res.sources[src] = res.sources.get(src, 0) + 1

            row = {
                "step": step, "t": sc.t, "soc_true": sc.battery.soc_pct, "soc_meas": meas.soc_pct,
                "temp_true": sc.thermal.control_temp_c(), "temp_meas": meas.temp_c,
                "storage_mb": sc.storage.used_mb, "illum": float(sc.orbit.illumination(sc.t)),
                "in_contact": sc.visible, "action": sc.command.action.name, "task_id": sc.command.task_id,
                "source": src, "rtt_ms": rtt_ms, "overload": overload_on,
            }
            if cmd is not None:
                row.update({
                    "mode": cmd["mode"], "planner_alive": cmd["planner_alive"],
                    "proposed_action": cmd["proposed_action"], "proposed_task_id": cmd["proposed_task_id"],
                    "reject_reasons": cmd["reject_reasons"], "health_flags": cmd["health_flags"],
                    "solar_factor_est": cmd["solar_factor_est"], "battery_factor_est": cmd["battery_factor_est"],
                    "shield_latency_ms": cmd["shield_latency_ms"], "e2e_ms": cmd["e2e_ms"],
                    "heartbeat_age_ms": cmd["heartbeat_age_ms"],
                    "plan_ms": cmd["plan"]["compute_ms"], "plan_depth": cmd["plan"]["depth"],
                    "plan_truncated": cmd["plan"]["truncated"],
                    "margin_lead": [round(x, 3) for x in cmd["plan"]["margin_lead"]],
                    "bias_lead": [round(x, 3) for x in cmd["plan"]["bias_lead"]],
                })
                if keep_plans and cmd["proposed_action"] is not None:
                    row["pred_soc"] = [round(x, 2) for x in cmd["plan"]["pred_soc"]]
                    row["pred_temp"] = [round(x, 2) for x in cmd["plan"]["pred_temp"]]
                    row["plan_action"] = cmd["plan"]["plan_action"]
            res.history.append(row)
            if on_step:
                on_step(row)

            for _ in range(n_sub):
                sc.step()
                if sc.done:
                    break
            if pace_ms > 0:
                time.sleep(max(0.0, pace_ms / 1e3 - (time.monotonic() - t_send)))
    finally:
        if overload_on and not link.closed:
            link.send(P.FrameType.FAULT, P.pack_fault(P.FlightFault.CLEAR_OVERLOAD))
    # collect the remaining runtime frames
    end = time.monotonic() + 0.2
    while time.monotonic() < end:
        try:
            ftype, payload = link.inbox.get(timeout=0.05)
        except queue.Empty:
            continue
        if ftype == P.FrameType.RUNTIME:
            res.runtime.append(P.unpack_runtime(payload))
            link.core_restarts = res.runtime[-1]["core_restarts"]
        elif ftype == P.FrameType.EVENT:
            res.events.append(P.unpack_event(payload))
    res.core_restarts = link.core_restarts - restarts0
    res.metrics = sc.metrics.to_dict()
    res.tasks = sc.task_summary()
    res.twin_events = sc.events
    res.wall_s = time.monotonic() - t0
    return res


class FlightStack:
    """Starts eclipse_launcher (which starts gateway, Shield and Core) on this machine.

    Used on Linux for development and tests. On QNX the stack is started on the target
    (QEMU) and the twin connects to it with ``FlightLink(host, port)`` instead.
    """

    def __init__(self, build_dir: str | os.PathLike, port: int | None = None, instance: str | None = None,
                 log_path: str | os.PathLike | None = None, env: dict | None = None):
        self.build_dir = Path(build_dir).resolve()
        launcher = self.build_dir / "eclipse_launcher"
        if not launcher.exists():
            raise FileNotFoundError(f"{launcher} not found: build flight/ first")
        self.port = port or _free_port()
        self.instance = instance or f"py{os.getpid()}_{self.port}"
        self.ipc_dir = tempfile.mkdtemp(prefix="eclipseos_")
        env = dict(os.environ, **(env or {}), ECLIPSE_INSTANCE=self.instance, ECLIPSE_IPC_DIR=self.ipc_dir)
        self.log = open(log_path, "w") if log_path else subprocess.DEVNULL
        self.proc = subprocess.Popen([str(launcher), "--port", str(self.port)], env=env,
                                     stdout=self.log, stderr=subprocess.STDOUT, start_new_session=True)

    def connect(self, timeout_s: float = 10.0) -> FlightLink:
        return FlightLink("127.0.0.1", self.port, timeout_s)

    def stop(self) -> None:
        if self.proc.poll() is None:
            self.proc.send_signal(signal.SIGTERM)
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
        try:  # whatever is left in the process group (e.g. a hung Core)
            os.killpg(self.proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        if self.log is not subprocess.DEVNULL:
            self.log.close()
        shutil.rmtree(self.ipc_dir, ignore_errors=True)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.stop()


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class RemoteStack:
    """Starts and stops the flight stack on a QNX target (e.g. the QEMU VM) over ssh.

    The target must hold the binaries in ``bindir`` (``qnx/target.sh deploy`` puts them
    there). The launcher runs as root so that it can use real-time priorities and
    SCHED_SPORADIC; the twin then connects to ``host:port`` over TCP.
    """

    NAMES = ("eclipse_launcher", "eclipse_core", "eclipse_shield", "eclipse_gateway", "eclipse_load")

    def __init__(self, host: str, port: int = 7700, user: str = "root", bindir: str = "/data/eclipse/bin",
                 env: dict | None = None, ssh_opts: list[str] | None = None, log: str = "/tmp/eclipse_stack.log"):
        self.host, self.port, self.bindir = host, port, bindir
        if ssh_opts is None:
            ssh_opts = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=10"]
            # the key and known-hosts file that qnx/eclipse.sh sets up for the QEMU target
            key = Path(os.environ.get("ECLIPSE_SSH_KEY", Path.home() / ".ssh" / "eclipse_qnx"))
            if key.exists():
                ssh_opts += ["-i", str(key)]
            kh = Path(os.environ.get("ECLIPSE_VM_DIR", Path.home() / "eclipse-qnx-vm")) / "known_hosts"
            if kh.exists():
                ssh_opts += ["-o", f"UserKnownHostsFile={kh}"]
        self.ssh = ["ssh", *ssh_opts, f"{user}@{host}"]
        self.stop(quiet=True)  # nothing left over from an earlier run
        envs = " ".join(f"{k}={shlex.quote(str(v))}" for k, v in (env or {}).items())
        cmd = (f"{envs} nohup {bindir}/eclipse_launcher --bindir {bindir} --port {port} "
               f"> {log} 2>&1 < /dev/null &")
        subprocess.run(self.ssh + [cmd], check=True, timeout=30)
        time.sleep(1.0)  # let the gateway bind its port

    def remote(self, cmd: str, timeout: float = 60.0) -> str:
        return subprocess.run(self.ssh + [cmd], capture_output=True, text=True, timeout=timeout).stdout

    def connect(self, timeout_s: float = 15.0) -> FlightLink:
        return FlightLink(self.host, self.port, timeout_s)

    def stop(self, quiet: bool = False) -> None:
        # SIGTERM lets the launcher stop its children; then make sure nothing is left.
        kill = "; ".join(f"slay -f -Q {n} 2>/dev/null" for n in self.NAMES)
        kill9 = "; ".join(f"slay -f -Q -s KILL {n} 2>/dev/null" for n in self.NAMES)
        try:
            subprocess.run(self.ssh + [f"{kill}; sleep 1; {kill9}; true"], capture_output=quiet, timeout=30)
        except subprocess.TimeoutExpired:
            pass

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.stop()
