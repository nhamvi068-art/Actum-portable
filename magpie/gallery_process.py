"""Manage the Magpie gallery as a local background process."""

import os
import signal
import subprocess
import sys
import time
import urllib.request

if sys.platform == "win32":
    import ctypes
    import ctypes.wintypes

    _PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    _STILL_ACTIVE = 259

    def _pid_alive(pid):
        """Check whether a pid is alive without signalling it.

        On Windows ``os.kill(pid, 0)`` is **not** a harmless probe: CPython
        maps it onto ``TerminateProcess``, so it kills the target process
        (and raises ``SystemError`` when the caller lacks rights). Use the
        Win32 process API instead.
        """
        handle = ctypes.windll.kernel32.OpenProcess(
            _PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid)
        )
        if not handle:
            # ERROR_ACCESS_DENIED => the process exists but is not ours.
            return ctypes.get_last_error() == 5
        try:
            code = ctypes.wintypes.DWORD()
            if not ctypes.windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return False
            return code.value == _STILL_ACTIVE
        finally:
            ctypes.windll.kernel32.CloseHandle(handle)


def _paths(lib_path):
    state_dir = os.path.join(os.path.abspath(os.path.expanduser(lib_path)), ".magpie")
    os.makedirs(state_dir, exist_ok=True)
    return {
        "pid": os.path.join(state_dir, "gallery.pid"),
        "log": os.path.join(state_dir, "gallery.log"),
    }


def _is_running(pid):
    """Return True when the pid refers to a live process.

    This must never signal the target process: on Windows
    ``os.kill(pid, 0)`` terminates it.
    """
    if not pid:
        return False
    try:
        if sys.platform == "win32":
            return _pid_alive(pid)
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            # The process exists but is owned by another user.
            return True
        return True
    except OSError:
        return False


def gallery_status(lib_path, port=8899):
    paths = _paths(lib_path)
    url = f"http://127.0.0.1:{port}"
    pid = None
    if os.path.exists(paths["pid"]):
        try:
            with open(paths["pid"], "r", encoding="utf-8") as f:
                pid = int(f.read().strip())
        except Exception:
            pid = None

    ready = False
    try:
        urllib.request.urlopen(f"{url}/api/stats", timeout=1)
        ready = True
    except Exception:
        pass

    running = bool(pid and _is_running(pid))
    return {
        "running": running,
        "ready": ready,
        "pid": pid,
        "url": url,
        "pid_file": paths["pid"],
        "log_file": paths["log"],
    }


def start_gallery(lib_path, port=8899, host="127.0.0.1", watch=None, timeout=10):
    status = gallery_status(lib_path, port)
    if status["ready"]:
        return {**status, "started": False}

    paths = _paths(lib_path)
    package_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    env = os.environ.copy()
    env["PYTHONPATH"] = package_root + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    cmd = [
        sys.executable,
        "-m",
        "magpie.gallery",
        "--lib",
        os.path.abspath(os.path.expanduser(lib_path)),
        "--port",
        str(port),
        "--host",
        host,
    ]
    if watch:
        cmd += ["--watch", os.path.expanduser(watch)]

    # The log handle is inherited by the child process — on Windows the
    # handle stays open in the parent as well, and the file can then not
    # be rotated or removed. The parent closes its copy right after the
    # child has been started; the child keeps its own.
    log = open(paths["log"], "a", encoding="utf-8")
    try:
        log.write(f"\n--- starting gallery: {' '.join(cmd)} ---\n")
        log.flush()
        popen_kwargs = {}
        if sys.platform == "win32":
            # ``start_new_session`` is POSIX-only and is silently ignored on
            # Windows, which leaves the child in the parent's job object so it
            # gets torn down with the parent. DETACHED_PROCESS breaks that link.
            popen_kwargs["creationflags"] = (
                subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
            )
        else:
            popen_kwargs["start_new_session"] = True

        proc = subprocess.Popen(
            cmd,
            stdout=log,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
            env=env,
            **popen_kwargs,
        )
    finally:
        log.close()

    # The PID is written **after** the process was started — a PID file
    # that names a process that does not exist makes ``stop_gallery``
    # kill a stranger.
    with open(paths["pid"], "w", encoding="utf-8") as f:
        f.write(str(proc.pid))

    deadline = time.time() + timeout
    while time.time() < deadline:
        if proc.poll() is not None:
            # The child died — the PID file must not survive it, or the
            # next ``stop_gallery`` would try to kill a PID that the
            # system has already handed out to somebody else.
            _remove_pid_file(paths["pid"])
            return {**gallery_status(lib_path, port), "started": False, "failed": True}
        status = gallery_status(lib_path, port)
        if status["ready"]:
            return {**status, "started": True}
        time.sleep(0.25)

    return {**gallery_status(lib_path, port), "started": True, "ready": False}


def _remove_pid_file(path):
    """Remove the PID file, ignoring a missing one."""
    try:
        os.remove(path)
    except OSError:
        pass


def _terminate(pid):
    """Ask a process to shut down."""
    if sys.platform == "win32":
        # SIGTERM is not supported on Windows; taskkill /T also reaps children.
        subprocess.run(
            ["taskkill", "/PID", str(pid), "/T", "/F"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        return
    os.kill(pid, signal.SIGTERM)


def _kill(pid):
    """Forcefully kill a process."""
    if sys.platform == "win32":
        subprocess.run(
            ["taskkill", "/PID", str(pid), "/T", "/F"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        return
    os.kill(pid, signal.SIGKILL)


def stop_gallery(lib_path, port=8899, timeout=5):
    status = gallery_status(lib_path, port)
    pid = status.get("pid")
    if not pid or not status["running"]:
        return {**status, "stopped": False}

    _terminate(pid)
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not _is_running(pid):
            break
        time.sleep(0.2)
    if _is_running(pid):
        _kill(pid)

    try:
        os.unlink(status["pid_file"])
    except OSError:
        pass
    return {**gallery_status(lib_path, port), "stopped": True}
