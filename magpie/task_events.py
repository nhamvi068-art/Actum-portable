#!/usr/bin/env python3
"""Task event bus — the server-side counterpart of OpenTu's event stream.

OpenTu 1.1.29 publishes every task transition on an RxJS ``Subject``
(``taskQueueService.observeTaskUpdates()``) and the UI folds those events
into its store incrementally:

    taskQueueService.emitEvent(type, task)
      → taskUpdates$ (RxJS Subject)
        → useTaskQueue.applyTaskEvent → Jotai tasksAtom → React re-render
        → useTaskExecutor 订阅 → enqueue / cancel / resume
        → useTaskWorkflowSync 订阅 → 回写 workflow step 状态

Magpie has no browser runtime, so the same bus lives on the server: the
queue publishes here and the SSE endpoint forwards the events to every
connected browser. The event *shape* is kept identical to OpenTu's
``TaskEvent`` so the front-end code reads the same way as upstream.

    OpenTu ``TaskEvent`` (packages/drawnix/src/types/task.types.ts:36-46)
      type: 'taskCreated' | 'taskUpdated' | 'taskDeleted' | 'taskSynced'
          | 'taskRejected' | 'taskStatus' | 'taskCompleted' | 'taskFailed'
      task: Task
      timestamp: number
      reason?: string
"""

import json
import threading
import time
from collections import deque


# ── Event types (OpenTu task.types.ts TaskEvent) ───────────────────────

TASK_EVENT_CREATED = "taskCreated"
TASK_EVENT_UPDATED = "taskUpdated"
TASK_EVENT_DELETED = "taskDeleted"
TASK_EVENT_SYNCED = "taskSynced"
TASK_EVENT_REJECTED = "taskRejected"
TASK_EVENT_STATUS = "taskStatus"
TASK_EVENT_COMPLETED = "taskCompleted"
TASK_EVENT_FAILED = "taskFailed"

TASK_EVENT_TYPES = [
    TASK_EVENT_CREATED,
    TASK_EVENT_UPDATED,
    TASK_EVENT_DELETED,
    TASK_EVENT_SYNCED,
    TASK_EVENT_REJECTED,
    TASK_EVENT_STATUS,
    TASK_EVENT_COMPLETED,
    TASK_EVENT_FAILED,
]


def _now_ts():
    return time.time() * 1000


class TaskEventBus:
    """Fan-out bus for task lifecycle events.

    A subscriber is any object with a ``put``-style callable, or a plain
    callable. The bus keeps a bounded replay buffer so a browser that
    reconnects after a dropped connection can catch up on what it missed
    instead of waiting for the next poll.
    """

    def __init__(self, history_size=200):
        self._lock = threading.Lock()
        self._subscribers = []
        self._history = deque(maxlen=history_size)
        self._sequence = 0

    # ── subscription ────────────────────────────────────────────────

    def subscribe(self, handler):
        """Register ``handler``; returns an unsubscribe callable."""
        with self._lock:
            self._subscribers.append(handler)

        def unsubscribe():
            self.unsubscribe(handler)

        return unsubscribe

    def unsubscribe(self, handler):
        with self._lock:
            try:
                self._subscribers.remove(handler)
            except ValueError:
                pass

    # ── publishing ──────────────────────────────────────────────────

    def publish(self, event_type, task=None, reason=None, extra=None):
        """Publish a task event to every subscriber.

        ``task`` may be a task dict (as returned by ``ImageDB``) or ``None``
        for events that carry no task (a rejection, for instance).

        ``extra`` is merged into the event as it is — the queue uses it to
        attach the authoritative tab counters, so the browser never has to
        tally the rows it happens to have loaded.

        The sequence number and the history append happen **in one
        critical section**. The old code released the lock in between:
        two threads could take the numbers 7 and 8, and then append 8 to
        the history *before* 7 — so the replay handed the browser the
        events out of order, and the browser applied the older state
        last. The result was a task that went backwards.
        """
        with self._lock:
            self._sequence += 1
            sequence = self._sequence

            event = {
                "type": event_type,
                "task": task or {},
                "timestamp": _now_ts(),
                "sequence": sequence,
            }
            if reason:
                event["reason"] = reason
            if extra:
                event.update(extra)

            # The event is appended **here**, while the lock is still
            # held — so the history order and the sequence order are the
            # same order.
            self._history.append(event)
            subscribers = list(self._subscribers)

        for handler in subscribers:
            try:
                handler(event)
            except Exception:  # noqa: BLE001 - a broken subscriber must not
                #                          stop the others from being notified
                pass
        return event

    # ── replay ──────────────────────────────────────────────────────

    def replay(self, since_sequence=0):
        """Return every buffered event newer than ``since_sequence``."""
        with self._lock:
            if not since_sequence:
                return list(self._history)
            return [e for e in self._history if e.get("sequence", 0) > since_sequence]

    def current_sequence(self):
        with self._lock:
            return self._sequence

    def clear(self):
        with self._lock:
            self._history.clear()
            self._subscribers = []


# ── Helpers mirroring OpenTu's emitEvent call sites ───────────────────

def emit_created(bus, task):
    return bus.publish(TASK_EVENT_CREATED, task)


def emit_updated(bus, task):
    return bus.publish(TASK_EVENT_UPDATED, task)


def emit_deleted(bus, task):
    return bus.publish(TASK_EVENT_DELETED, task)


def emit_status(bus, task):
    return bus.publish(TASK_EVENT_STATUS, task)


def emit_completed(bus, task):
    return bus.publish(TASK_EVENT_COMPLETED, task)


def emit_failed(bus, task):
    return bus.publish(TASK_EVENT_FAILED, task)


def emit_rejected(bus, task=None, reason=""):
    return bus.publish(TASK_EVENT_REJECTED, task, reason=reason)


def emit_synced(bus, task):
    return bus.publish(TASK_EVENT_SYNCED, task)


def format_sse(event, event_name="task"):
    """Render an event as a Server-Sent Events frame."""
    payload = json.dumps(event, ensure_ascii=False, default=str)
    return f"event: {event_name}\ndata: {payload}\n\n"
