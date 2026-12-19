@echo off
rem Serves the dashboard at http://localhost:8000 and opens it in the default browser.
rem Use Chrome or Edge: USB serial (Web Serial) only works there.
cd /d "%~dp0"
set PORT=8000
where py >nul 2>nul && (set PY=py) || (set PY=python)
start "" "http://localhost:%PORT%/dashboard.html"
echo Serving the EchoWatch dashboard on http://localhost:%PORT%/dashboard.html  (close this window to stop)
%PY% -m http.server %PORT% --bind 127.0.0.1
