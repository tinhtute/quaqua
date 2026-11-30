#!/usr/bin/env bash
# Usage: install.sh [--check]
#   Copies the canonical units from ./systemd into ~/.config/systemd/user, reloads
#   the user manager, and enables + starts quaqua-backup.timer.
#   --check compares the installed copies against the canonical ones and asserts
#   the timer is enabled (exit 1 on drift). Units are copied, not symlinked: the
#   backup must keep working when the workspace it backs up is the thing that
#   broke, and a symlink into ~/quaqua is the first casualty of a restore.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd -P)"
src="$here/systemd"
dst="$HOME/.config/systemd/user"
units=(quaqua-backup.service quaqua-backup.timer)

check=0
case ${1:-} in
  --check) check=1 ;;
  "") ;;
  *) echo "usage: $(basename "$0") [--check]" >&2; exit 2 ;;
esac

for unit in "${units[@]}"; do
  [ -f "$src/$unit" ] || { echo "error: missing $src/$unit" >&2; exit 1; }
done

if ((check)); then
  rc=0
  for unit in "${units[@]}"; do
    if [ ! -e "$dst/$unit" ]; then
      echo "missing: $dst/$unit"; rc=1
    elif ! cmp -s "$src/$unit" "$dst/$unit"; then
      echo "drift: $dst/$unit differs from $src/$unit"; rc=1
    fi
  done
  systemctl --user is-enabled quaqua-backup.timer >/dev/null 2>&1 \
    || { echo "not enabled: quaqua-backup.timer"; rc=1; }
  ((rc == 0)) && echo "ok: units installed and timer enabled"
  exit "$rc"
fi

mkdir -p "$dst"
for unit in "${units[@]}"; do
  install -m 644 "$src/$unit" "$dst/$unit"
  echo "installed $dst/$unit"
done
systemctl --user daemon-reload
systemctl --user enable --now quaqua-backup.timer
systemctl --user list-timers quaqua-backup.timer --no-pager
