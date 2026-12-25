#!/usr/bin/env python3
"""
Magpie Desktop — Lightweight cross-platform desktop wrapper.
Runs the Magpie Gallery FastAPI server in a background thread and opens a native webview window.
"""

import sys
import os
import argparse
import threading
import time
import socket

try:
    import webview
except ImportError:
    print("Error: pywebview is required for the desktop app.")
    print("Please install it with: pip install pywebview")
    sys.exit(1)

import uvicorn

# Import gallery components
# When running as a PyInstaller bundle, we need to ensure the parent dir is in sys.path
import sys

if getattr(sys, 'frozen', False):
    # Running in a PyInstaller bundle
    bundle_dir = sys._MEIPASS
    sys.path.insert(0, bundle_dir)
else:
    # Running in a normal Python environment
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from magpie.db import ImageDB
from magpie.defaults import default_library_dir
import magpie.gallery as gallery_module

def find_free_port(start_port=8899):
    """Find a free port starting from `start_port`."""
    port = start_port
    while port < 65535:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            if s.connect_ex(("127.0.0.1", port)) != 0:
                return port
        port += 1
    return start_port

def run_server(host, port):
    """Run the FastAPI server."""
    uvicorn.run(gallery_module.app, host=host, port=port, log_level="warning")

def main():
    parser = argparse.ArgumentParser(description="Magpie Desktop Application")
    parser.add_argument("--lib", default=default_library_dir(), help="Path to Magpie library")
    parser.add_argument("--port", type=int, default=None, help="Port to run the internal server on")
    parser.add_argument("--host", default="127.0.0.1", help="Host to bind the internal server to")
    args = parser.parse_args()

    lib_path = os.path.expanduser(args.lib)
    db_path = os.path.join(lib_path, "library.db")
    
    # Auto-initialize library if it doesn't exist
    if not os.path.exists(lib_path):
        os.makedirs(lib_path, exist_ok=True)

    # Initialize gallery globals
    gallery_module._db = ImageDB(db_path)
    gallery_module._lib_path = lib_path
    gallery_module._last_import_ts = time.time()

    # Initialise the AI task queue so the desktop build has queue features.
    gallery_module._get_task_queue()

    # Find a port if not specified
    port = args.port if args.port else find_free_port(8899)
    url = f"http://{args.host}:{port}"

    print("🐦 Starting Magpie Desktop...")
    print(f"   Library: {lib_path}")
    print(f"   Internal Server: {url}")

    # Start FastAPI server in a daemon thread
    server_thread = threading.Thread(target=run_server, args=(args.host, port), daemon=True)
    server_thread.start()

    # Give the server a moment to start
    time.sleep(0.5)

    # Start the native webview window
    # min_size is set to a reasonable desktop window size
    webview.create_window(
        "Magpie", 
        url, 
        width=1200, 
        height=800,
        min_size=(800, 600)
    )
    
    # This blocks until the window is closed
    webview.start()
    
    # Force exit to ensure background threads (like uvicorn/watchdog) are killed
    os._exit(0)

if __name__ == "__main__":
    main()
