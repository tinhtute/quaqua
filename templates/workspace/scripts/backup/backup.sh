#!/usr/bin/env bash
# Snapshot a quaqua workspace: the tree as one tar.zst plus a consistent copy of
# the SQLite database, into a dated directory. Run by quaqua-backup.timer.
#
# The DB is never copied with cp/tar/rsync: the workspace DB runs in WAL mode, so
# the main file lags the -wal by up to a few hundred KiB of committed rows. cp
# yields a stale DB that opens clean, with no error and missing rows. VACUUM INTO
# takes a read snapshot instead, and the -wal/-shm are excluded from the tar so a
# restored DB never sits next to a foreign WAL.
#
# The database snapshotted is runs/qq.db, the file the engine opens. runs/quaqua.db
# is the pre-rename file: the engine only reads it for import, so a snapshot of it
# is a snapshot of a dead database once qq.db exists. Both names live here once. A
# stale one is archived whole, once, under $DEST/legacy/ — see step 1b.
#
# Re-running is safe: the snapshot is built in .partial.<stamp>.<pid> and renamed
# into place only once every part and the MANIFEST exist, so a crash at any point
# leaves either a complete snapshot or a directory the next run sweeps away. A
# same-minute rerun moves the existing snapshot aside and deletes it only after the
# new one is in place, so a failed rename never leaves that minute with nothing.
set -uo pipefail

WS=${QUAQUA_HOME:-$HOME/quaqua}
DEST=${QUAQUA_BACKUP_DIR:-$HOME/backups/quaqua}
KEEP_DAILY=${QUAQUA_KEEP_DAILY:-7}
KEEP_WEEKLY=${QUAQUA_KEEP_WEEKLY:-4}
umask 077

# DB_NAME is src/db/path.ts DB_FILE, OLD_DB_NAME its OLD_DB_FILE; every path,
# tar exclude and snapshot member below is derived from these two, never retyped.
DB_NAME=qq.db
OLD_DB_NAME=quaqua.db
DB_REL=runs/$DB_NAME
OLD_DB_REL=runs/$OLD_DB_NAME

log() { printf '%s %s\n' "$(date -Is)" "$*"; }
die() { log "FAIL: $*"; exit 1; }

command -v sqlite3 >/dev/null || die "sqlite3 not on PATH"
command -v zstd >/dev/null || die "zstd not on PATH"
[ -d "$WS" ] || die "workspace not found: $WS"

# Which file holds the farm? The live one, unless it has never existed here: a
# workspace from before the rename still has only its old file, and refusing to
# snapshot that would leave the history with no copy at all. A stale old file
# next to a live one is ignored and said so — it is not the engine's database.
DB=$WS/$DB_REL
DB_SOURCE=$DB_REL
DB_OLD=absent
[ -f "$WS/$OLD_DB_REL" ] && DB_OLD=present
if [ ! -f "$DB" ]; then
  if [ "$DB_OLD" = present ]; then
    DB=$WS/$OLD_DB_REL
    DB_SOURCE=$OLD_DB_REL
    DB_OLD=used-as-fallback
  else
    die "no database at $WS/$DB_REL and no legacy $OLD_DB_REL; nothing to snapshot"
  fi
elif [ "$DB_OLD" = present ]; then
  DB_OLD=stale-ignored
fi
DB_BASE=${DB##*/}
DB_MEMBER=$DB_BASE.zst
mkdir -p "$DEST" || die "cannot create $DEST"
chmod 700 "$DEST" 2>/dev/null

# One snapshot at a time: a manual `systemctl start` can race the timer.
exec 9>>"$DEST/.lock" || die "cannot open $DEST/.lock"
flock -n 9 || { log "another snapshot holds $DEST/.lock; nothing to do"; exit 0; }

# One line saying which database this run snapshots and why that one.
case $DB_OLD in
  stale-ignored) log "database $DB_SOURCE -> $DB_MEMBER; ignoring the stale $OLD_DB_REL (the engine writes $DB_REL)" ;;
  used-as-fallback) log "WARN: database $DB_SOURCE -> $DB_MEMBER; there is no $DB_REL, so the legacy $OLD_DB_REL is snapshotted — the engine does not open it" ;;
  *) log "database $DB_SOURCE -> $DB_MEMBER (no legacy $OLD_DB_REL)" ;;
esac

stamp=${QUAQUA_BACKUP_STAMP:-$(date +%Y%m%d-%H%M)}
# The stamp becomes a path component and a SQL-adjacent name, so an injected one is
# validated rather than trusted. It exists so the test can pin a minute instead of
# racing the clock.
case $stamp in
  [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9]) ;;
  *) die "bad stamp '$stamp' (want YYYYMMDD-HHMM)" ;;
esac
final=$DEST/$stamp
partial=$DEST/.partial.$stamp.$$
replaced=   # set when a same-minute rerun moves the existing snapshot aside
trap 'rm -rf -- "${partial:?}" ${replaced:+"$replaced"}' EXIT

# A killed run leaves a .partial.* (or a half-replaced .replaced.*) behind; both are
# recognisable by name and by age.
find "$DEST" -maxdepth 1 -type d \( -name '.partial.*' -o -name '.replaced.*' \) -mmin +60 -exec rm -rf {} + 2>/dev/null

mkdir -p "$partial" || die "cannot create $partial"

# 1. Consistent DB copy.
#    A wrong DB path makes VACUUM INTO create an empty database and succeed, so
#    the live DB is read first and the copy must agree with it on table count.
live_tables=$(sqlite3 -readonly "$DB" \
  "select count(*) from sqlite_master where type='table' and name not like 'sqlite_%';") \
  || die "cannot read $DB"
[ "${live_tables:-0}" -gt 0 ] || die "live DB reports no tables; refusing to snapshot"

rawdb=$partial/$DB_BASE
rm -f -- "$rawdb"   # VACUUM INTO refuses an existing target
# A single quote in the path would end the SQL string literal early, so it is doubled
# in the literal while the shell keeps the real path.
rawdb_sql=${rawdb//\'/\'\'}
# The source is opened read-only: VACUUM INTO only reads it, and a read-only
# connection cannot checkpoint, so the backup never writes to the live database.
sqlite3 -readonly -cmd ".timeout 30000" "$DB" "VACUUM INTO '$rawdb_sql'" \
  || die "VACUUM INTO failed"

chk=$(sqlite3 -readonly "file:$rawdb?mode=ro" "pragma integrity_check;" 2>&1 | head -1)
[ "$chk" = ok ] || die "integrity_check on the copy: $chk"
pages=$(sqlite3 -readonly "file:$rawdb?mode=ro" "pragma page_count;")
snap_tables=$(sqlite3 -readonly "file:$rawdb?mode=ro" \
  "select count(*) from sqlite_master where type='table' and name not like 'sqlite_%';")
[ "${pages:-0}" -gt 0 ] || die "snapshot has 0 pages"
[ "$snap_tables" = "$live_tables" ] \
  || die "snapshot has $snap_tables tables, live DB has $live_tables"
zstd -3 -T0 -q "$rawdb" -o "$partial/$DB_MEMBER" || die "zstd on the DB copy failed"
rm -f -- "$rawdb"

# 1b. A stale legacy database is history the engine imports from, and the tar excludes
#     it, so it is archived whole, once, into $DEST/legacy/: a write-once member that
#     retention never prunes and no later snapshot has to carry again. Snapshotted with
#     VACUUM INTO like the live file, so a legacy file with its own -wal is read
#     consistently instead of copied raw.
legacy_member=-
legacy_state=absent
if [ "$DB_OLD" = stale-ignored ]; then
  legacy_member=legacy/$OLD_DB_NAME.zst
  if [ -f "$DEST/$legacy_member" ]; then
    legacy_state=already-held
  else
    legacy_raw=$partial/$OLD_DB_NAME
    legacy_raw_sql=${legacy_raw//\'/\'\'}
    rm -f -- "$legacy_raw" "$partial/$OLD_DB_NAME.zst"
    if sqlite3 -readonly -cmd ".timeout 30000" "$WS/$OLD_DB_REL" "VACUUM INTO '$legacy_raw_sql'" \
      && [ "$(sqlite3 -readonly "file:$legacy_raw?mode=ro" 'pragma integrity_check;' 2>&1 | head -1)" = ok ] \
      && zstd -3 -T0 -q "$legacy_raw" -o "$partial/$OLD_DB_NAME.zst" \
      && mkdir -p "$DEST/legacy" && chmod 700 "$DEST/legacy" 2>/dev/null \
      && mv -- "$partial/$OLD_DB_NAME.zst" "$DEST/$legacy_member"; then
      legacy_state=archived
      log "archived the legacy $OLD_DB_REL once to $DEST/$legacy_member"
    else
      legacy_state=failed
      log "WARN: could not archive the legacy $OLD_DB_REL to $DEST/$legacy_member; no snapshot holds that history"
    fi
    rm -f -- "$legacy_raw" "$partial/$OLD_DB_NAME.zst"
  fi
fi

# 2. Tree. tar exits 1 when a file changes while it is read, which is normal on a
#    live workspace; 2 is a real failure. PIPESTATUS[0] is tar's status, not zstd's.
#    Both database names are excluded with their sidecars: the snapshot above is
#    the only copy of either, so no raw file (or its WAL) rides along.
db_excludes=()
for name in "$DB_NAME" "$OLD_DB_NAME"; do
  for sidecar in "" -wal -shm -journal; do
    db_excludes+=(--exclude="./runs/$name$sidecar")
  done
done
tar --warning=no-file-changed \
    "${db_excludes[@]}" \
    --exclude='./raw/*.db' \
    --exclude='./raw/*.db.bak' \
    --exclude='./raw/*.db-wal' \
    --exclude='./raw/*.db-shm' \
    -cf - -C "$WS" . | zstd -3 -T0 -q >"$partial/workspace.tar.zst"
rc=${PIPESTATUS[0]}
[ "$rc" -le 1 ] || die "tar rc=$rc"

entries=$(tar --zstd -tf "$partial/workspace.tar.zst" | wc -l)
tops=$(find "$WS" -mindepth 1 -maxdepth 1 | wc -l)
# Nothing top-level is excluded, so every top-level entry must be in the archive;
# a short archive means tar read a tree it could not finish.
[ "${entries:-0}" -gt 0 ] || die "archive is empty"
[ "$entries" -ge "$tops" ] \
  || die "archive lists $entries entries, workspace has $tops top-level entries"

# 3. Manifest: what a restore is checked against.
{
  echo "taken=$(date -Is)"
  echo "host=$(hostname)"
  echo "workspace=$WS"
  echo "engine=$(sed -n 's/.*"engine": *"\([^"]*\)".*/\1/p' "$WS/.quaqua/template.lock" 2>/dev/null | head -1)"
  echo "db_source=$DB_SOURCE"
  echo "db_old=$DB_OLD"
  echo "db_member=$DB_MEMBER"
  echo "db_legacy=$legacy_state"
  echo "db_legacy_member=$legacy_member"
  echo "db_pages=$pages"
  echo "db_tables=$snap_tables"
  echo "db_integrity=ok"
  echo "tree_entries=$entries"
} >"$partial/MANIFEST" || die "cannot write MANIFEST"
( cd "$partial" && sha256sum workspace.tar.zst "$DB_MEMBER" >>MANIFEST ) \
  || die "cannot checksum the snapshot"

# 4. Publish atomically. A same-minute rerun replaces its own snapshot, but the old one
#    is moved aside rather than deleted: if the rename of the new one fails (ENOSPC,
#    EXDEV), the minute still holds the snapshot it had, and the old one is only
#    deleted once the new one is in place.
replaced=
if [ -e "$final" ]; then
  replaced=$DEST/.replaced.$stamp.$$
  mv -- "$final" "$replaced" || die "cannot move the previous $final aside"
fi
if ! mv -- "$partial" "$final"; then
  [ -n "$replaced" ] && mv -- "$replaced" "$final" 2>/dev/null
  die "cannot publish $final"
fi
trap - EXIT
[ -n "$replaced" ] && rm -rf -- "$replaced"
log "snapshot $final $(du -sk "$final" | cut -f1) KiB"

# 5. One weekly keep per ISO week, taken from the first complete daily of that week,
#    so a laptop asleep on the chosen day still gets its weekly.
week=$DEST/weekly/$(date +%G-W%V)
if [ "${QUAQUA_BACKUP_NO_WEEKLY:-0}" != 1 ] && [ ! -d "$week" ]; then
  mkdir -p "$DEST/weekly" && chmod 700 "$DEST/weekly"
  rm -rf -- "$week.tmp"
  if cp -a -- "$final" "$week.tmp" && mv -- "$week.tmp" "$week"; then
    log "weekly $week"
  else
    rm -rf -- "$week.tmp"; log "WARN: weekly copy failed"
  fi
fi

# 6. Retention. Danger lives in a glob, so every candidate must be a directory
#    directly under the snapshot root whose name starts with a digit.
prune() {
  local dir=$1 keep=$2 n i name path
  [ -d "$dir" ] || return 0
  local -a all=()
  while IFS= read -r name; do all+=("$name"); done < <(
    find "$dir" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*-*' -printf '%f\n' | sort
  )
  n=${#all[@]}
  (( n > keep )) || return 0
  for ((i = 0; i < n - keep; i++)); do
    path=$dir/${all[$i]}
    case $path in
      "$dir"/[0-9]*) rm -rf -- "$path" && log "pruned $path" ;;
    esac
  done
}

prune "$DEST" "$KEEP_DAILY"
prune "$DEST/weekly" "$KEEP_WEEKLY"

log "done: $(find "$DEST" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*-*' | wc -l) daily, $(find "$DEST/weekly" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*-*' 2>/dev/null | wc -l) weekly, $(du -sk "$DEST" | cut -f1) KiB total"
