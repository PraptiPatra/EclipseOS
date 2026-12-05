"""Eclipse Twin: physics-based virtual spacecraft (ECLIPSE-1, a fictional 6U CubeSat).

All quantities are SI unless the name says otherwise (``_wh``, ``_mb``, ``_min``, ``_c``).
Mission time is simulated time in seconds since mission start; it is never wall-clock time.
"""
from .config import SpacecraftConfig, MissionConfig  # noqa: F401
from .spacecraft import Spacecraft  # noqa: F401
