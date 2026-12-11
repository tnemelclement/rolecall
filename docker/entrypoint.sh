#!/bin/sh
# Live mode: a virtual display the browser draws on, shared over noVNC on port 6080.
set -e
if [ "$LIVE" = "1" ]; then
  Xvfb :99 -screen 0 1280x800x24 >/dev/null 2>&1 &
  sleep 1
  x11vnc -display :99 -forever -shared -nopw -quiet >/dev/null 2>&1 &
  websockify --web /usr/share/novnc 6080 localhost:5900 >/dev/null 2>&1 &
fi
exec "$@"
