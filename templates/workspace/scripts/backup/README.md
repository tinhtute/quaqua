# Workspace backup

Daily snapshot of this workspace into `~/backups/quaqua/`, taken by
`quaqua-backup.timer` (systemd --user, 03:30, `Persistent=true`).

These files are part of the engine's workspace template: `quaqua init --update`
rewrites them, so a fix belongs in the engine, not in this copy.

```bash
scripts/backup/install.sh            # install units + enable the timer
scripts/backup/install.sh --check    # installed copies match these ones, timer enabled
scripts/backup/backup.sh             # take a snapshot now
systemctl --user start quaqua-backup.service
journalctl --user -u quaqua-backup.service -n 20
```

Each snapshot is a write-once directory:

```
~/backups/quaqua/
  20261104-0330/  workspace.tar.zst  qq.db.zst  MANIFEST
  weekly/2026-W45/  …               copy of that week's first daily
```

The database member is named after the file it holds, so `qq.db.zst` restores to
`runs/qq.db`. A snapshot taken from a workspace that still has only the pre-rename
file carries `quaqua.db.zst` instead (see below). Snapshots from before this fix
carry `quaqua.db.zst` too, but hold the dead `runs/quaqua.db`: restore their tree,
not their database.

Retention is 7 daily (`QUAQUA_KEEP_DAILY`) and 4 weekly (`QUAQUA_KEEP_WEEKLY`);
`QUAQUA_BACKUP_DIR` moves the destination, `QUAQUA_HOME` the source.
`MANIFEST` records the engine version, the DB page/table counts, `db_integrity=ok`,
the database it took (`db_source=`), what it did with the legacy file (`db_old=`)
and the two sha256 sums — check a restore against it, not against the clock.

## Which database file

The engine opens `runs/qq.db` (`src/db/path.ts` `DB_FILE`). `runs/quaqua.db` is the
pre-rename name, which the engine only reads when importing an old farm. A
`runs/quaqua.db` left next to a live `runs/qq.db` is a dead file: it stops being
written the day the engine moved to `qq.db`, and copying it produces a snapshot
that opens clean with months of rows missing.

`backup.sh` therefore takes `runs/qq.db`, and `MANIFEST` says which file it used:

| `db_old=` | meaning |
|-----------|---------|
| `absent` | no legacy file; snapshot is `runs/qq.db` |
| `stale-ignored` | a legacy file exists beside the live one and was ignored, not archived |
| `used-as-fallback` | no `runs/qq.db` at all: the legacy file was snapshotted, and `db_source=runs/quaqua.db` |

A run with neither file exits non-zero and publishes nothing.

## Why the database is not in the tar

`runs/qq.db` runs in WAL mode, so the main file lags `-wal` by the frames not
yet checkpointed. `cp`, `tar` and `rsync` all capture the DB *behind* those
frames and the copy opens clean: no error, just missing rows. The script takes
the DB with `VACUUM INTO` (a read snapshot, safe while other processes write) and
excludes `runs/qq.db`, `-wal`, `-shm` and `-journal` from the archive — and the
same four names for `runs/quaqua.db`, so a stale file never rides along with an
unhandled WAL either.

## Restore

```bash
# 0. quiesce: no worker turns, no CoS command mid-flight
quaqua worker cleanup --all 2>/dev/null || true

# 1. never restore over the live tree
mv ~/quaqua ~/quaqua.BROKEN.$(date +%Y%m%d)

# 2. tree
mkdir -p ~/quaqua
tar --zstd -xf ~/backups/quaqua/<stamp>/workspace.tar.zst -C ~/quaqua

# 3. database, then delete any WAL/SHM the restore was not carrying
zstd -d -q ~/backups/quaqua/<stamp>/qq.db.zst -o ~/quaqua/runs/qq.db
rm -f ~/quaqua/runs/qq.db-wal ~/quaqua/runs/qq.db-shm

# 4. prove it
sqlite3 -readonly ~/quaqua/runs/qq.db "pragma integrity_check; select count(*) from events;"
grep -E 'db_source|db_integrity|db_tables' ~/backups/quaqua/<stamp>/MANIFEST

# 5. re-align managed files with the installed engine
cd ~/quaqua && quaqua config validate && quaqua init --update --dry-run
```

A restored DB must never sit next to a WAL from another database: SQLite would see
a WAL whose salts do not belong to that file. Step 3 removes it; the archive never
contains one.

Restoring the workspace does **not** restore the fleet: `~/.config/herdr` holds the
pane layout and tokens. `quaqua grid reconcile` rebuilds the layout, `quaqua
identity heal` restores tokens after a herdr restart.

## Scope

Same filesystem as `~/quaqua` — this survives `rm -rf ~/quaqua`, a bad
`init --update`, or a corrupted database, not disk loss or theft. An off-box copy
(`rsync` to a remote) is a separate step, and belongs in its own unit so a network
failure cannot turn a good backup red.
