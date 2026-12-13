#!/usr/bin/env sh
# Install the Tasks plugin into a Hermes home (default ~/.hermes).
#   ./install.sh                 install / update
#   ./install.sh --owner "Sam"   also set the name used in task bodies
set -eu

HERMES_HOME="${HERMES_HOME:-$HOME/.hermes}"
here="$(cd "$(dirname "$0")" && pwd)"
owner=""
[ "${1:-}" = "--owner" ] && owner="${2:?--owner needs a name}"

[ -d "$HERMES_HOME" ] || { echo "No Hermes home at $HERMES_HOME" >&2; exit 1; }

mkdir -p "$HERMES_HOME/plugins/tasks" "$HERMES_HOME/desktop-plugins/tasks" "$HERMES_HOME/tasks"
cp -R "$here/backend/tasks/." "$HERMES_HOME/plugins/tasks/"
find "$HERMES_HOME/plugins/tasks" -name __pycache__ -type d -prune -exec rm -rf {} +
cp "$here/desktop/tasks/plugin.js" "$HERMES_HOME/desktop-plugins/tasks/plugin.js"

if [ -n "$owner" ]; then
  python3 - "$HERMES_HOME/tasks/settings.json" "$owner" <<'PY'
import json, sys, pathlib
p = pathlib.Path(sys.argv[1])
d = json.loads(p.read_text()) if p.exists() else {}
d["owner"] = sys.argv[2]
p.write_text(json.dumps(d, indent=2) + "\n")
PY
fi

if command -v hermes >/dev/null 2>&1; then
  hermes plugins enable tasks >/dev/null 2>&1 || true
fi

echo "Installed. Restart the gateway (/restart) and reload desktop plugins."
