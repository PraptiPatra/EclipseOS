"""Scientific tasks and onboard data storage.

A task is an observation opportunity: a target is only reachable between its release
time and its deadline (when the ground track passes over it), the camera needs
sunlight, and the imaging takes `duration_s` with the camera drawing extra power.

Storage is a FIFO of data chunks so the simulator can tell *which* science reached the
ground:  S_{k+1} = S_k + D_generated − D_downlinked.
"""
from __future__ import annotations

from dataclasses import dataclass, field, asdict

import numpy as np


@dataclass
class Task:
    id: int
    name: str
    kind: str
    release_s: float
    deadline_s: float
    duration_s: float
    power_w: float
    data_mb: float
    utility: float
    needs_sunlight: bool = True
    # runtime state
    progress_s: float = 0.0
    status: str = "pending"        # pending | active | done | missed | failed

    def to_dict(self) -> dict:
        return asdict(self)


KINDS = [("forest", 80), ("ocean", 60), ("coast", 70), ("crop", 65), ("glacier", 75),
         ("urban", 50), ("wildfire", 120), ("flood", 110)]


def generate_tasks(rng: np.random.Generator, duration_s: float,
                   sunlit: list[tuple[float, float]], n_tasks: int = 20,
                   power_w: float = 8.0) -> list[Task]:
    """Random but reproducible observation opportunities. Most windows sit inside
    sunlit arcs; a few straddle eclipse so the planner must notice they are partly
    unusable."""
    tasks = []
    for i in range(n_tasks):
        kind, base_u = KINDS[int(rng.integers(len(KINDS)))]
        if sunlit and rng.random() < 0.85:
            a, b = sunlit[int(rng.integers(len(sunlit)))]
            centre = rng.uniform(a, b)
        else:
            centre = rng.uniform(0, duration_s)
        width = rng.uniform(12, 30) * 60
        release = max(0.0, centre - width / 2)
        deadline = min(duration_s, centre + width / 2)
        dur = float(rng.integers(2, 6)) * 60
        if deadline - release < dur:
            deadline = min(duration_s, release + dur + 120)
        tasks.append(Task(
            id=i + 1, name=f"OBS-{i + 1:03d}", kind=kind,
            release_s=round(release), deadline_s=round(deadline), duration_s=dur,
            power_w=power_w, data_mb=float(rng.integers(100, 260)),
            utility=float(round(base_u * rng.uniform(0.7, 1.3))),
        ))
    return sorted(tasks, key=lambda t: t.release_s)


@dataclass
class Chunk:
    task_id: int          # -1 = pre-existing / housekeeping data
    mb: float
    processed: bool
    utility_per_mb: float


@dataclass
class Storage:
    capacity_mb: float
    chunks: list[Chunk] = field(default_factory=list)
    delivered_mb: float = 0.0
    delivered_utility: float = 0.0
    overflow_mb: float = 0.0

    @property
    def used_mb(self) -> float:
        return sum(c.mb for c in self.chunks)

    @property
    def raw_mb(self) -> float:
        return sum(c.mb for c in self.chunks if not c.processed)

    @property
    def processed_mb(self) -> float:
        return sum(c.mb for c in self.chunks if c.processed)

    def free_mb(self) -> float:
        return max(0.0, self.capacity_mb - self.used_mb)

    def add(self, task_id: int, mb: float, utility_per_mb: float) -> float:
        """Store data; returns MB that did not fit (lost)."""
        fit = min(mb, self.free_mb())
        if fit > 0:
            if self.chunks and self.chunks[-1].task_id == task_id and not self.chunks[-1].processed:
                self.chunks[-1].mb += fit
            else:
                self.chunks.append(Chunk(task_id, fit, False, utility_per_mb))
        lost = mb - fit
        self.overflow_mb += lost
        return lost

    def _by_value(self) -> list[Chunk]:
        """Most valuable data (utility per MB) first; oldest first among equals."""
        return sorted(self.chunks, key=lambda c: -c.utility_per_mb)

    def process(self, raw_mb: float, ratio: float) -> float:
        """Compress up to raw_mb of the most valuable raw data. Value is preserved; size shrinks."""
        done = 0.0
        for c in self._by_value():
            if done >= raw_mb:
                break
            if c.processed:
                continue
            take = min(c.mb, raw_mb - done)
            c.mb -= take
            done += take
            self.chunks.append(Chunk(c.task_id, take * ratio, True, c.utility_per_mb / ratio))
        self.chunks = [c for c in self.chunks if c.mb > 1e-9]
        return done

    def downlink(self, mb: float) -> float:
        """Send up to mb: processed data first, most valuable first. Returns MB sent."""
        sent = 0.0
        for want_processed in (True, False):
            for c in self._by_value():
                if sent >= mb:
                    break
                if c.processed != want_processed:
                    continue
                take = min(c.mb, mb - sent)
                c.mb -= take
                sent += take
                self.delivered_mb += take
                self.delivered_utility += take * c.utility_per_mb
        self.chunks = [c for c in self.chunks if c.mb > 1e-9]
        return sent
