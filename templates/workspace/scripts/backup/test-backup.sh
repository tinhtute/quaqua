#!/usr/bin/env bash
# Usage: test-backup.sh
# Exercises backup.sh against a throwaway workspace and destination. Asserts what
# a restore depends on, not how the script is written.
#
#   1. a row committed to the WAL is in the snapshot   (a plain cp of the main
#      file loses it — that is the whole reason VACUUM INTO is used)
#   2. the archive carries no database, WAL or SHM
#   3. rerunning in the same minute replaces its snapshot instead of duplicating,
#      and a publish that fails keeps the snapshot that minute already had
#   4. retention keeps exactly KEEP_DAILY newest snapshots
#   5. a database with no tables exits non-zero and publishes nothing
#   6. a snapshot restores to the same rows
#   7. the snapshot is runs/qq.db — the file the engine opens: a stale
#      runs/quaqua.db beside it is ignored, reported and excluded from the tar,
#      archived whole once under legacy/, and a workspace that still has only
#      runs/quaqua.db is snapshotted anyway, with its MANIFEST saying which file
#      was taken and why
#
# Every run pins QUAQUA_BACKUP_STAMP, so nothing here depends on how long a run
# takes: two runs that must share a minute share a stamp, and a run that must be
# newer says so. A boundary crossed mid-test used to break case 3.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd -P)"
backup=$here/backup.sh
[ -x "$backup" ] || { echo "error: $backup is not executable" >&2; exit 1; }
command -v python3 >/dev/null || { echo "error: python3 is required for the WAL case" >&2; exit 1; }

# The live database file name, from src/db/path.ts DB_FILE.
live=runs/qq.db
live_member=qq.db.zst
old=runs/quaqua.db
old_member=quaqua.db.zst

root=$(mktemp -d "${TMPDIR:-/tmp}/qqbackup-test.XXXXXX")
cleanup() {
  [ -n "${writer_pid:-}" ] && kill "$writer_pid" 2>/dev/null
  if command -v trash >/dev/null; then trash "$root" 2>/dev/null || rm -rf "$root"
  else rm -rf "$root"; fi
}
trap cleanup EXIT

ws=$root/ws
dest=$root/dest
mkdir -p "$ws/runs" "$ws/memory" "$ws/raw"

pass=0
fail=0
check() { # check <name> <condition-command...>
  local name=$1; shift
  if "$@"; then pass=$((pass + 1)); echo "ok   $name"
  else fail=$((fail + 1)); echo "FAIL $name"; fi
}

# --- workspace with a WAL-mode database -------------------------------------
db=$ws/$live
sqlite3 "$db" "pragma journal_mode=wal; create table t (id integer primary key, v text);
               insert into t (v) values ('in-main');" >/dev/null
echo "# workspace" >"$ws/AGENTS.md"
echo "- note" >"$ws/memory/2026-01-01.md"
head -c 4000 /dev/urandom >"$ws/raw/blob.bin"

# Hold a connection open with an uncheckpointed commit in the WAL.
python3 - "$db" <<'PY' &
import sqlite3, sys, time
c = sqlite3.connect(sys.argv[1])
c.execute("pragma wal_autocheckpoint=0")
c.execute("insert into t (v) values ('wal-only')")
c.commit()
time.sleep(45)
PY
writer_pid=$!
for _ in $(seq 1 100); do
  [ -s "$db-wal" ] && break
  sleep 0.05
done

run_backup() { # run_backup [stamp]
  QUAQUA_HOME="$ws" QUAQUA_BACKUP_DIR="$dest" QUAQUA_KEEP_DAILY=2 \
    QUAQUA_BACKUP_NO_WEEKLY=1 QUAQUA_BACKUP_STAMP="${1:-}" bash "$backup"
}
# Two stamps that never collide with the fake retention directories below.
morning=20260101-0400
later=20260106-0400

# --- 2. the archive carries no database state -------------------------------
snap() { find "$dest" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*-*' | sort | tail -1; }
rows_in_snapshot() { # rows_in_snapshot <dir> <sql> [member]
  local tmp="$root/probe.db"
  rm -f "$tmp"
  zstd -d -q "$1/${3:-$live_member}" -o "$tmp" && sqlite3 -readonly "file:$tmp?mode=ro" "$2"
}

run_backup "$morning" >/dev/null || { echo "FAIL backup.sh exited non-zero"; exit 1; }
first=$(snap)
check "snapshot published" test -n "$first"
check "snapshot is named after the pinned stamp" test "$first" = "$dest/$morning"
check "MANIFEST reports db_integrity=ok" grep -qx 'db_integrity=ok' "$first/MANIFEST"
check "MANIFEST names the live database" grep -qx "db_source=$live" "$first/MANIFEST"
check "MANIFEST says no legacy database exists" grep -qx 'db_old=absent' "$first/MANIFEST"
check "snapshot member is named after the live database" test -f "$first/$live_member"

# --- 1. the WAL row is in the snapshot, not in a bare main-file copy --------
check "WAL-committed row captured by the snapshot" \
  test "$(rows_in_snapshot "$first" "select count(*) from t where v='wal-only';")" = 1
cp "$db" "$root/plain.db"
check "a plain main-file copy would have lost that row" \
  test "$(sqlite3 -readonly "file:$root/plain.db?mode=ro" "select count(*) from t where v='wal-only';")" = 0

# --- 2. exclusions ----------------------------------------------------------
entries=$root/entries.txt
tar --zstd -tf "$first/workspace.tar.zst" >"$entries"
check "no database in the archive" bash -c "! grep -qx './$live' '$entries'"
check "no WAL in the archive" bash -c "! grep -qE '\.db-(wal|shm)$' '$entries'"
check "raw dumps excluded" bash -c "! grep -qE '^\./raw/.*\.db' '$entries'"
check "workspace files included" grep -qx './AGENTS.md' "$entries"

# --- 3. rerun in the same minute is not a duplicate -------------------------
#     The old file appears first: on a real farm a dead runs/quaqua.db sits next
#     to the live one, and it must neither be snapshotted nor ride in the tar.
sqlite3 "$ws/$old" "create table dead (v text); insert into dead values ('stale');" >/dev/null
run_backup "$morning" >/dev/null
check "rerun leaves one snapshot for the minute" \
  test "$(find "$dest" -mindepth 1 -maxdepth 1 -type d -name "$morning" | wc -l)" = 1
check "rerun leaves no partial behind" \
  test "$(find "$dest" -mindepth 1 -maxdepth 1 -type d -name '.partial.*' | wc -l)" = 0

# --- 7. a stale runs/quaqua.db is ignored, reported and never archived ------
check "MANIFEST reports the stale old file as ignored" \
  grep -qx 'db_old=stale-ignored' "$first/MANIFEST"
check "MANIFEST still names the live database" grep -qx "db_source=$live" "$first/MANIFEST"
check "the snapshot still holds the live rows, not the stale file" \
  test "$(rows_in_snapshot "$first" "select count(*) from sqlite_master where name='dead';")" = 0
check "snapshot member keeps the live name" test -f "$first/$live_member"
entries2=$root/entries-old.txt
tar --zstd -tf "$first/workspace.tar.zst" >"$entries2"
check "the stale old file is not in the archive" bash -c "! grep -qx './$old' '$entries2'"
check "no WAL or SHM of either database in the archive" \
  bash -c "! grep -qE '^\./runs/(qq|quaqua)\.db-(wal|shm)$' '$entries2'"

# --- 7b. the legacy file is archived whole, once, outside the snapshots -------
legacy_member=legacy/quaqua.db.zst
check "the stale legacy database is archived once" test -f "$dest/$legacy_member"
check "MANIFEST says the legacy database was archived" grep -qx 'db_legacy=archived' "$first/MANIFEST"
check "MANIFEST names the archived member" grep -qx "db_legacy_member=$legacy_member" "$first/MANIFEST"
check "the archived legacy copy holds the stale rows" \
  test "$(rows_in_snapshot "$dest" "select count(*) from dead;" "$legacy_member")" = 1
legacy_sha=$(sha256sum "$dest/$legacy_member" | cut -d' ' -f1)

# --- 3b. a failed publish cannot leave the minute with nothing --------------
#     A shim mv fails the publish of a .partial snapshot only, which is what an
#     ENOSPC or EXDEV does inside that rename.
shim=$root/shim
mkdir -p "$shim"
cat >"$shim/mv" <<'SH'
#!/usr/bin/env bash
for a in "$@"; do case $a in *.partial.*) echo "shim: cannot publish" >&2; exit 1;; esac; done
exec /bin/mv "$@"
SH
chmod +x "$shim/mv"
manifest_before=$(sha256sum "$first/MANIFEST")
if PATH="$shim:$PATH" QUAQUA_HOME="$ws" QUAQUA_BACKUP_DIR="$dest" QUAQUA_KEEP_DAILY=2 \
   QUAQUA_BACKUP_NO_WEEKLY=1 QUAQUA_BACKUP_STAMP="$morning" bash "$backup" >/dev/null 2>&1; then
  fail=$((fail + 1)); echo "FAIL a failed publish is reported"
else
  pass=$((pass + 1)); echo "ok   a failed publish is reported"
fi
check "a failed publish keeps the minute's snapshot" test -d "$first"
check "a failed publish keeps that snapshot's MANIFEST" \
  test "$(sha256sum "$first/MANIFEST")" = "$manifest_before"
check "a failed publish leaves no partial or replaced directory" \
  test "$(find "$dest" -mindepth 1 -maxdepth 1 \( -name '.partial.*' -o -name '.replaced.*' \) | wc -l)" = 0

# --- 4. retention -----------------------------------------------------------
for stamp in 20251230-0330 20251231-0330; do
  mkdir -p "$dest/$stamp"; : >"$dest/$stamp/old"
done
run_backup "$later" >/dev/null
kept=$(find "$dest" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*-*' -printf '%f\n' | sort | tr '\n' ' ')
check "retention keeps the newest 2 ($kept)" test "$(echo $kept | wc -w)" = 2
check "retention dropped the oldest" test ! -d "$dest/20251230-0330"
check "retention kept the first snapshot" test -d "$first"
check "the legacy archive is written once, not per snapshot" \
  test "$(sha256sum "$dest/$legacy_member" | cut -d' ' -f1)" = "$legacy_sha"
check "a later snapshot reports the legacy archive as already held" \
  grep -qx 'db_legacy=already-held' "$dest/$later/MANIFEST"

# --- 6. a snapshot restores to the same rows --------------------------------
restore=$root/restore
mkdir -p "$restore/runs"
tar --zstd -xf "$first/workspace.tar.zst" -C "$restore"
zstd -d -q "$first/$live_member" -o "$restore/$live"
rm -f "$restore/$live-wal" "$restore/$live-shm"
check "restored database passes integrity_check" \
  test "$(sqlite3 -readonly "file:$restore/$live?mode=ro" 'pragma integrity_check;')" = ok
check "restored rows match the snapshot" \
  test "$(sqlite3 -readonly "file:$restore/$live?mode=ro" 'select count(*) from t;')" \
     = "$(rows_in_snapshot "$first" 'select count(*) from t;')"
check "restored tree matches the archive" cmp -s "$restore/AGENTS.md" "$ws/AGENTS.md"

# --- 5. guards --------------------------------------------------------------
bad=$root/badws
mkdir -p "$bad/runs"
: >"$bad/$live"
if QUAQUA_HOME="$bad" QUAQUA_BACKUP_DIR="$root/baddest" bash "$backup" >/dev/null 2>&1; then
  fail=$((fail + 1)); echo "FAIL tabledb-less database is refused"
else
  pass=$((pass + 1)); echo "ok   table-less database is refused"
fi
check "refused run publishes nothing" \
  test "$(find "$root/baddest" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*-*' 2>/dev/null | wc -l)" = 0

# --- a quote in the destination path does not end the SQL literal early -----
quoted="$root/it's-here"
if QUAQUA_HOME="$ws" QUAQUA_BACKUP_DIR="$quoted" QUAQUA_BACKUP_NO_WEEKLY=1 \
   bash "$backup" >/dev/null 2>&1; then
  pass=$((pass + 1)); echo "ok   a quote in QUAQUA_BACKUP_DIR still snapshots"
else
  fail=$((fail + 1)); echo "FAIL a quote in QUAQUA_BACKUP_DIR still snapshots"
fi
check "the quoted destination published a snapshot" \
  test -n "$(find "$quoted" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*-*' 2>/dev/null)"

# --- 7. a workspace that never migrated: only runs/quaqua.db ---------------
legacy=$root/legacyws
legacydest=$root/legacydest
mkdir -p "$legacy/runs"
sqlite3 "$legacy/$old" "create table t (v text); insert into t values ('pre-rename');" >/dev/null
if QUAQUA_HOME="$legacy" QUAQUA_BACKUP_DIR="$legacydest" QUAQUA_BACKUP_NO_WEEKLY=1 \
   bash "$backup" >/dev/null 2>&1; then
  pass=$((pass + 1)); echo "ok   a workspace with only $old is still snapshotted"
else
  fail=$((fail + 1)); echo "FAIL a workspace with only $old is still snapshotted"
fi
legacysnap=$(find "$legacydest" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*-*' | sort | tail -1)
check "fallback snapshot says which file it took" \
  grep -qx "db_source=$old" "${legacysnap:-/nonexistent}/MANIFEST"
check "fallback snapshot says why" \
  grep -qx 'db_old=used-as-fallback' "${legacysnap:-/nonexistent}/MANIFEST"
check "fallback member is named after the file it holds" \
  test -f "${legacysnap:-/nonexistent}/$old_member"
check "fallback snapshot holds the pre-rename rows" \
  test "$(rows_in_snapshot "$legacysnap" 'select count(*) from t;' "$old_member")" = 1

# --- a workspace with neither file is refused, not silently empty ----------
empty=$root/emptyws
mkdir -p "$empty/runs"
if QUAQUA_HOME="$empty" QUAQUA_BACKUP_DIR="$root/emptydest" bash "$backup" >/dev/null 2>&1; then
  fail=$((fail + 1)); echo "FAIL a workspace with no database is refused"
else
  pass=$((pass + 1)); echo "ok   a workspace with no database is refused"
fi

kill "$writer_pid" 2>/dev/null; writer_pid=

echo "---"
echo "passed=$pass failed=$fail"
[ "$fail" -eq 0 ]
