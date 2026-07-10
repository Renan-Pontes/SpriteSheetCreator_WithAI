"""Thread-based background job manager with cooperative cancellation.

Job functions have the signature ``fn(report, should_stop) -> dict`` where
``report(progress: int 0-100, message: str)`` publishes progress and
``should_stop() -> bool`` turns true after ``JobManager.cancel(job_id)``.
A cooperative job notices ``should_stop()`` and raises ``CancelledError``
(any of the stdlib cancellation exceptions is also honored) — the job then
ends with status ``"cancelled"``.

Terminal jobs (done/error/cancelled) are pruned (contract 3.9 item 4):
their stop Event is dropped as soon as they finish, and the job record
itself is removed after ``TERMINAL_TTL_SECONDS`` or when more than
``MAX_TERMINAL_JOBS`` terminal records accumulate (oldest first).
``cancel()`` on a terminal job returns False (nothing to cancel).
"""
from __future__ import annotations

import threading
import time
import uuid
from typing import Any, Callable

#: Statuses a job can never leave.
TERMINAL_STATUSES = ("done", "error", "cancelled")
#: Terminal job records are dropped after this many seconds...
TERMINAL_TTL_SECONDS = 30 * 60
#: ...or earlier, when more than this many terminal records pile up.
MAX_TERMINAL_JOBS = 100


class CancelledError(Exception):
    """Raised inside a job fn when should_stop() turned true."""


def _cancel_exceptions() -> tuple:
    """Every exception type treated as a cancellation signal."""
    exceptions: list = [CancelledError]
    try:  # stdlib variants (distinct classes on some Python versions)
        from concurrent.futures import CancelledError as futures_cancelled

        exceptions.append(futures_cancelled)
    except Exception:  # pragma: no cover - stdlib always present
        pass
    try:
        from asyncio import CancelledError as asyncio_cancelled

        exceptions.append(asyncio_cancelled)
    except Exception:  # pragma: no cover
        pass
    return tuple(exceptions)


_CANCELLED = _cancel_exceptions()


class JobManager:
    """Runs functions in daemon threads and tracks their status (thread-safe)."""

    def __init__(
        self,
        terminal_ttl: float = TERMINAL_TTL_SECONDS,
        max_terminal: int = MAX_TERMINAL_JOBS,
    ) -> None:
        self._lock = threading.Lock()
        self._jobs: dict[str, dict[str, Any]] = {}
        self._stops: dict[str, threading.Event] = {}
        self._finished_at: dict[str, float] = {}
        self._terminal_ttl = float(terminal_ttl)
        self._max_terminal = int(max_terminal)

    # ------------------------------------------------------------- internals
    def _finish_locked(self, job_id: str) -> None:
        """Mark a job terminal: record the time and drop its stop Event."""
        self._finished_at[job_id] = time.monotonic()
        self._stops.pop(job_id, None)

    def _prune_locked(self) -> None:
        """Drop terminal records past the TTL and enforce the terminal cap."""
        now = time.monotonic()
        stale = [
            job_id
            for job_id, when in self._finished_at.items()
            if now - when > self._terminal_ttl
        ]
        remaining = len(self._finished_at) - len(stale)
        if remaining > self._max_terminal:
            # Oldest terminal jobs first, beyond the cap.
            alive = sorted(
                (
                    (when, job_id)
                    for job_id, when in self._finished_at.items()
                    if job_id not in stale
                ),
            )
            stale.extend(job_id for _, job_id in alive[: remaining - self._max_terminal])
        for job_id in stale:
            self._jobs.pop(job_id, None)
            self._stops.pop(job_id, None)
            self._finished_at.pop(job_id, None)

    # ------------------------------------------------------------ public API
    def submit(
        self, fn: Callable[[Callable[[int, str], None], Callable[[], bool]], dict]
    ) -> str:
        job_id = uuid.uuid4().hex
        stop_event = threading.Event()
        with self._lock:
            self._prune_locked()
            self._jobs[job_id] = {
                "id": job_id,
                "status": "queued",
                "progress": 0,
                "message": "",
                "result": None,
                "error": None,
            }
            self._stops[job_id] = stop_event

        def report(progress: int, message: str) -> None:
            with self._lock:
                job = self._jobs.get(job_id)
                if job is None:  # pruned (long TTL: effectively unreachable)
                    return
                job["progress"] = max(0, min(100, int(progress)))
                job["message"] = str(message)

        def should_stop() -> bool:
            return stop_event.is_set()

        def _set_terminal(**fields: Any) -> None:
            with self._lock:
                job = self._jobs.get(job_id)
                if job is not None:
                    job.update(fields)
                self._finish_locked(job_id)

        def runner() -> None:
            if stop_event.is_set():  # cancelled while still queued
                _set_terminal(status="cancelled", message="Cancelado.")
                return
            with self._lock:
                job = self._jobs.get(job_id)
                if job is not None:
                    job["status"] = "running"
            try:
                result = fn(report, should_stop)
            except _CANCELLED:
                _set_terminal(status="cancelled", message="Cancelado.")
            except Exception as exc:  # noqa: BLE001 - job errors become status
                _set_terminal(status="error", error=str(exc))
            else:
                _set_terminal(status="done", progress=100, result=result)

        threading.Thread(target=runner, daemon=True).start()
        return job_id

    def get(self, job_id: str) -> dict | None:
        with self._lock:
            self._prune_locked()
            job = self._jobs.get(job_id)
            return dict(job) if job is not None else None

    def cancel(self, job_id: str) -> bool:
        """Request cancellation. Returns False for unknown jobs AND for jobs
        already in a terminal state (done/error/cancelled) — there is
        nothing left to cancel. Running jobs flip to "cancelled" at their
        next should_stop() check (cooperative)."""
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None or job["status"] in TERMINAL_STATUSES:
                return False
            stop = self._stops.get(job_id)
        if stop is not None:
            stop.set()
        return True


jobs = JobManager()
