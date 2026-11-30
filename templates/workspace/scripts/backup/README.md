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

The service runs the script **from this workspace** (`ExecStart=%h/quaqua/…`), so a
workspace that lives somewhere else needs its own unit whose `ExecStart` points at its
`scripts/backup/backup.sh`; the timer installed here would otherwise snapshot
`~/quaqua` or nothing. `QUAQUA_HOME`, `QUAQUA_BACKUP_DIR`, `QUAQUA_KEEP_DAILY` and
`QUAQUA_KEEP_WEEKLY` can be set for the unit in
`~/.config/quaqua/backup.env` (`EnvironmentFile=`, optional).

Each snapshot is a write-once directory:

```
~/backups/quaqua/
  20261104-0330/  workspace.tar.zst  qq.db.zst  MANIFEST
  weekly/2026-W45/  …               copy of that week's first daily
  legacy/quaqua.db.zst              the stale pre-rename database, archived once
```

The database member is named after the file it holds, so `qq.db.zst` restores to
`runs/qq.db`. A snapshot taken from a workspace that still has only the pre-rename
file carries `quaqua.db.zst` instead (see below). A snapshot taken **before** the fix
that added the database member carries the raw `runs/qq.db` with its `-wal` inside
`workspace.tar.zst`: restoring it is a different procedure, in
[Restoring a snapshot from before the fix](#restoring-a-snapshot-from-before-the-fix).

Retention is 7 daily (`QUAQUA_KEEP_DAILY`) and 4 weekly (`QUAQUA_KEEP_WEEKLY`);
`QUAQUA_BACKUP_DIR` moves the destination, `QUAQUA_HOME` the source, and
`QUAQUA_BACKUP_STAMP` pins the snapshot directory name (`YYYYMMDD-HHMM`, validated).
`MANIFEST` records the engine version, the DB page/table counts, `db_integrity=ok`,
the database it took (`db_source=`), what it did with the legacy file (`db_old=`,
`db_legacy=`) and the sha256 sums — check a restore against it, not against the clock.
`legacy/` is outside retention: nothing prunes it, and it is written once.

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
| `stale-ignored` | a legacy file exists beside the live one: it is not the snapshot, is not in the tar, and is archived whole once as `legacy/quaqua.db.zst` |
| `used-as-fallback` | no `runs/qq.db` at all: the legacy file was snapshotted, and `db_source=runs/quaqua.db` |

A run with neither file exits non-zero and publishes nothing.

Why archive the stale legacy file instead of only documenting it: the engine still
imports from `runs/quaqua.db`, the tar never carries it, and retention eventually
deletes every snapshot that predates the rename — on a farm that file was 81 MB of
history. It is dead (nothing writes it), so one copy is enough: `legacy/` holds a
`VACUUM INTO` snapshot of it, taken on the first run that sees the file, never
rewritten or pruned. `db_legacy=` says what happened: `archived`, `already-held`,
`failed` (the log carries the reason and the run still publishes its snapshot) or
`absent`.

## Why the database is not in the tar

`runs/qq.db` runs in WAL mode, so the main file lags `-wal` by the frames not
yet checkpointed. `cp`, `tar` and `rsync` all capture the DB *behind* those
frames and the copy opens clean: no error, just missing rows. The script takes
the DB with `VACUUM INTO` (a read snapshot, safe while other processes write) and
excludes `runs/qq.db`, `-wal`, `-shm` and `-journal` from the archive — and the
same four names for `runs/quaqua.db`, so a stale file never rides along with an
unhandled WAL either. The one copy of the legacy file lives outside the archive, in
`legacy/`, taken with `VACUUM INTO` too.

## Restore

```bash
# 0. quiesce: nothing may write the database while you swap the tree under it
quaqua daemon status        # is the daemon up, and what is it running
quaqua daemon stop          # no daemon, no workflow writes; they resume on the next start
```

Panes live in herdr, not in the daemon: end the worker turns you care about in their
panes first. `quaqua call worker.cleanup '{"name":"<worker>"}'` also removes that
worker's worktree and branch, so it is cleanup, not a quiesce step.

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

### Restoring a snapshot from before the fix

Snapshots taken before the database member was added excluded only `runs/quaqua.db*`,
so they carry the raw live database **and its WAL** inside the archive: a snapshot such
as `20261130-0748` lists `./runs/qq.db`, `./runs/qq.db-wal` and `./runs/qq.db-shm`.
Its `quaqua.db.zst` member is the dead pre-rename file, *not* a copy of the live
database. The procedure above does not apply: step 3 has no `qq.db.zst` to extract and
its `rm -f runs/qq.db-wal` would delete every committed row that was still in the WAL.

```bash
stamp=20261130-0748

# 1. the tree — in these snapshots it is also the only copy of the live database
mv ~/quaqua ~/quaqua.BROKEN.$(date +%Y%m%d)
mkdir -p ~/quaqua
tar --zstd -xf ~/backups/quaqua/$stamp/workspace.tar.zst -C ~/quaqua
ls -l ~/quaqua/runs/qq.db*      # qq.db, qq.db-wal, qq.db-shm: keep the -wal

# 2. do not extract quaqua.db.zst: that member is the dead pre-rename database

# 3. open the restored database read-write once, so SQLite replays the WAL into the
#    main file and the pair becomes one file again
sqlite3 ~/quaqua/runs/qq.db "pragma wal_checkpoint(truncate); pragma integrity_check;"
#    expect a row reading: ok

# 4. prove it
sqlite3 -readonly ~/quaqua/runs/qq.db "select count(*) from events;"
cat ~/backups/quaqua/$stamp/MANIFEST
```

Read that MANIFEST carefully. It has no `db_source=` line, and its `db_pages=`,
`db_tables=` and `db_integrity=ok` were computed on the `quaqua.db.zst` member — the
pre-rename file these snapshots were taking — not on the `runs/qq.db` inside the
archive. That database was copied by `tar` and never checked by anything. The `ok`
says nothing about the copy you just restored.

**That pair may be torn.** `tar` read the main file and the WAL one after the other,
so they were copied at different instants. A torn pair shows up as `database disk
image is malformed` from `integrity_check`, as a checkpoint that fails, or as a
database that opens and is missing the newest rows. Do not run the workspace on that
copy, and do not "fix" it by deleting the WAL. The only other copy is the older
snapshot holding the same raw pair from a different instant — usually in `weekly/`,
which keeps 4 ISO weeks on top of the 7 daily ones. The next snapshot taken after this
fix is the first one whose `qq.db.zst` is a consistent read snapshot and whose archive
carries no database at all.

## Scope

Same filesystem as `~/quaqua` — this survives `rm -rf ~/quaqua`, a bad
`init --update`, or a corrupted database, not disk loss or theft. An off-box copy
(`rsync` to a remote) is a separate step, and belongs in its own unit so a network
failure cannot turn a good backup red.
