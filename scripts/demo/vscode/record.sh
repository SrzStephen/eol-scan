#!/bin/bash
# Regenerates docs/demo/vscode.gif: runs real VS Code under Xvfb with the built extension and a scripted driver,
# records it with ffmpeg and converts to a GIF. Needs: code, Xvfb, ffmpeg, network (endoflife.date data).
# Run from the repo root after `npm ci`. The window is forced onto X11 so it never opens on your real desktop.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
WORK=$(mktemp -d)
trap 'kill $(jobs -p) 2>/dev/null || true; rm -rf "$WORK"' EXIT

node "$ROOT/packages/vscode/build.mjs"
node "$ROOT/packages/vscode/scripts/package.mjs" --stage-only # leaves packages/vscode/.stage

mkdir -p "$WORK/profile/User"
cp "$ROOT/scripts/demo/vscode/settings.json" "$WORK/profile/User/settings.json"

unset WAYLAND_DISPLAY
export DISPLAY=:99 XDG_SESSION_TYPE=x11
Xvfb :99 -screen 0 1600x1000x24 >/dev/null 2>&1 &
sleep 1
ffmpeg -loglevel error -y -f x11grab -framerate 12 -video_size 1600x1000 -i :99 -t 30 -pix_fmt yuv420p "$WORK/raw.mp4" &
FFPID=$!
timeout 36 code --ozone-platform=x11 --no-sandbox --disable-gpu --disable-workspace-trust \
  --user-data-dir "$WORK/profile" --extensions-dir "$WORK/ext" \
  --extensionDevelopmentPath="$ROOT/packages/vscode/.stage" \
  --extensionDevelopmentPath="$ROOT/scripts/demo/vscode/driver" \
  --new-window "$ROOT/docs/demo/project" >/dev/null 2>&1 &
wait $FFPID

# The window opens at (80,50) and is 1440x900 on this virtual screen; skip the first 3s of start-up.
ffmpeg -loglevel error -y -ss 3 -t 23 -i "$WORK/raw.mp4" \
  -vf "crop=1440:900:80:50,fps=8,scale=1000:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle" \
  "$ROOT/docs/demo/vscode.gif"
rm -rf "$ROOT/packages/vscode/.stage"
echo "wrote docs/demo/vscode.gif"
