"""Start the EchoWatch dashboard.

Run:  python start_dashboard.py      (or double-click it)

Serves this folder at http://localhost:8000/dashboard.html, only on this
computer, and opens it in Microsoft Edge or Google Chrome. USB serial
(Web Serial) works only in those two browsers, not in Firefox-based ones.

Press Ctrl+C (or close the window) to stop.
"""

import functools
import http.server
import os
import socket
import subprocess
import sys
import urllib.request
import webbrowser

HOST = "127.0.0.1"
# Fixed on purpose: saved trials live in the browser per address, so another
# port would open an empty dashboard.
PORT = 8000
PAGE = "dashboard.html"
URL = f"http://localhost:{PORT}/{PAGE}"
FOLDER = os.path.dirname(os.path.abspath(__file__))

BROWSERS = [
    r"%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe",
    r"%ProgramFiles%\Microsoft\Edge\Application\msedge.exe",
    r"%ProgramFiles%\Google\Chrome\Application\chrome.exe",
    r"%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe",
    r"%LocalAppData%\Google\Chrome\Application\chrome.exe",
]


class DashboardHandler(http.server.SimpleHTTPRequestHandler):
    # Windows sometimes maps .js to text/plain, which stops the dashboard's
    # modules from loading, so the types are set explicitly.
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".mjs": "text/javascript",
        ".css": "text/css",
        ".html": "text/html",
        ".json": "application/json",
        ".svg": "image/svg+xml",
        ".woff2": "font/woff2",
        ".glb": "model/gltf-binary",
    }

    def end_headers(self):
        # Always serve the newest files: no Ctrl+F5 needed after an edit.
        self.send_header("Cache-Control", "no-store")
        # When the page itself loads, also drop any copies the browser saved
        # earlier (e.g. from an older server). "cache" clears only cached files,
        # never the saved trials (those live in localStorage).
        if self.path.split("?")[0].endswith((".html", "/")):
            self.send_header("Clear-Site-Data", '"cache"')
        super().end_headers()

    def log_message(self, format, *args):
        pass  # keep the window quiet


def open_browser():
    for path in BROWSERS:
        exe = os.path.expandvars(path)
        if os.path.isfile(exe):
            subprocess.Popen([exe, URL])
            print(f"Opened in {os.path.basename(exe)}.")
            return
    webbrowser.open(URL)
    print("Edge/Chrome not found - opened your default browser.")
    print("USB connections need Edge or Chrome.")


def already_running():
    try:
        with urllib.request.urlopen(URL, timeout=1) as response:
            return response.status == 200
    except OSError:
        return False


def port_in_use():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        return s.connect_ex((HOST, PORT)) == 0


def main():
    if not os.path.isfile(os.path.join(FOLDER, PAGE)):
        sys.exit(f"{PAGE} not found next to this script ({FOLDER}).")

    if port_in_use():
        if already_running():
            print(f"The dashboard is already running at {URL}")
            open_browser()
            return
        sys.exit(f"Port {PORT} is used by another program. Close it and try again.")

    handler = functools.partial(DashboardHandler, directory=FOLDER)
    server = http.server.ThreadingHTTPServer((HOST, PORT), handler)

    print(f"EchoWatch dashboard running at {URL}")
    print("Press Ctrl+C or close this window to stop.")
    open_browser()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
