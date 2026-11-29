# Kế hoạch Migrate `tinhtute/quaqua` từ Rust sang TypeScript

## 1. Đánh giá tổng quan repo

| Hạng mục | Thực tế hiện tại |
|---|---|
| Source code (`crates/qq-core/src`) | **120 files, 46,065 LOC** (Rust + 11 SQL migrations), chia thành **29 modules** |
| Integration tests (`crates/qq-core/tests`) | **49 files, 26,343 LOC** |
| JS/TS có sẵn (`mods/cos-memory`) | **Đã là Node.js 24 ESM** (`node:test`, 0 dependencies) — giữ nguyên |
| Assets/Templates | `templates/workspace/`, `plugins/herdr-quaqua/`, `tests/fixtures/` — giữ nguyên |
| Dependencies Rust | Rất gọn, chỉ **6 crates**: `rusqlite`, `serde`, `serde_json`, `toml`, `regex`, `unicode-normalization`. **Không dùng `tokio`** (chạy đồng bộ + `std::thread`). |
| Kiến trúc module | Đã thiết kế dạng plugin qua seam `Install` trong `crates/qq-core/src/cli/mod.rs` (`MODULES`: 22 modules tự đăng ký CLI command + daemon verb + workflow kind). Rất thuận lợi để chia song song. |

## 2. Rủi ro & Điểm kỹ thuật đặc thù (OS-level)

1. **`SO_PEERCRED` (Linux) / `LOCAL_PEERPID` + `getpeereid` (macOS)** (`identity/peer.rs`):
   - Cơ chế xác thực caller qua Unix socket fd. Node.js không có built-in API cho `getsockopt(SO_PEERCRED)`.
   - **Giải pháp**: Đóng gói sau interface `PeerCredProvider` — production dùng tiny native/FFI helper (gọi `getsockopt`/`getpeereid` qua socket fd), test dùng mock provider. Verify thật ở máy thật (Linux/macOS) trong file hướng dẫn test.
2. **Exclusive file lock (`flock`)** (`daemon/mod.rs`, `grid/lock.rs`):
   - Dùng `File::try_lock_exclusive()` chống chạy trùng daemon/grid.
   - **Giải pháp**: Interface `FileLock` dùng `flock` qua native/FFI helper hoặc atomic lockfile (`O_CREAT | O_EXCL` + PID check), có mục test concurrency trên máy thật.
3. **Embedded assets (`include_str!`)** (8 files: 11 file `.sql`, `templates/workspace/*`, seeds, protocol/caps):
   - **Giải pháp**: Đọc theo đường dẫn tương đối qua `import.meta.url` (có asset helper thống nhất).
4. **Threads (`std::thread`, 21 files) → Event loop (`async/await`)**:
   - Unix socket server (`net.createServer`), watchers/scheduler (`setInterval` + `AbortController`), `proc.outputWithin` (`child_process.spawn` + timeout/kill).
   - `getuid`/`geteuid`/`getpwuid` (`db/path.rs`, `identity/peer.rs`, `daemon/service.rs`) → dùng trực tiếp `process.getuid()`, `process.geteuid()`, `os.userInfo().homedir` (bỏ toàn bộ `unsafe`).

## 3. Target Stack đề xuất

- **Nhánh migration**: `migrate/typescript` (tách từ `main`, giữ nguyên `crates/qq-core/` trong quá trình migrate để đối chiếu 1:1; chỉ cắt bỏ hoặc chuyển CI ở bước cuối).
- **Runtime**: **Node.js 24 LTS + TypeScript (ESM, `strict: true`)** — khớp với CI hiện có (`.github/workflows/test.yml` đã chạy Node 24).
- **SQLite**: `node:sqlite` (`DatabaseSync` built-in của Node 24 — API đồng bộ 1:1 với `rusqlite`, 0 native build).
- **Dependencies tối giản**: `smol-toml`, `typescript`, `tsx`, `tsup` (build CLI entry `dist/main.js`), `vitest` (hoặc `node:test`).
- **Thư mục code TS**: `ts/` (gồm `ts/src/<module>/`, `ts/tests/`, `ts/package.json`, `ts/tsconfig.json`) để không xung đột với `crates/` trong giai đoạn song song.

## 4. Phân chia Task chạy song song (4 Waves — 10 gói)

```
Wave 0 (Foundation & Contracts trên nhánh migrate/typescript)
  └── T0: Scaffold TS + proc, rpc, db, herdr, testkit, cli seam, shared types
        │
        ├──► Wave 1 (5 sessions chạy SONG SONG)
        │      ├── T1: engine/ (6,270L — 0 dep tới module khác)
        │      ├── T2: daemon/ core + identity/ (5,818L)
        │      ├── T3: authority/ (4,533L)
        │      ├── T4: config/ + init/ (4,032L)
        │      └── T5: memory/ (2,947L)
        │
        ├──► Wave 2 (4–5 sessions chạy SONG SONG sau Wave 1)
        │      ├── T6a: task/ spawn, create, prompt, cleanup, graph, report_contract (~3.9kL)
        │      ├── T6b: task/ pipeline, pipeline_io, worker_flow, review_pair, watchdog (~3.5kL)
        │      ├── T7: driver/ + run/ + transcripts/ + up/ (3,853L)
        │      ├── T8: bus/ + grid/ + merge/ + status/ (2,551L)
        │      └── T9: auditor/ + supervisor/ + backlog/ + source/ + playbook/ + skills/ + kb/ (4,948L)
        │
        └──► Wave 3 (1 session tổng hợp)
               └── T10: Wire toàn bộ 22 MODULES vào cli, chạy suite test, viết docs/REAL_MACHINE_TEST_GUIDE.md, cập nhật CI & mở PR
```

### Chi tiết từng gói cho các session song song

| Task | Wave | Phạm vi module Rust nguồn | Thư mục đích (`ts/src/`) | LOC Rust | Ghi chú độc lập & test |
|---|---|---|---|---:|---|
| **T0** | 0 | `proc`, `rpc`, `db` (+11 SQL), `herdr`, `testkit`, `cli` seam + shared interfaces | `proc/`, `rpc/`, `db/`, `herdr/`, `testkit/`, `cli/`, `contracts/` | ~3,800 | Chạy trước để khóa types & push nhánh `migrate/typescript` |
| **T1** | 1 | `engine/*` (10 files) | `engine/` | 6,270 | Độc lập hoàn toàn (0 import từ module khác); port `tests/engine.rs` |
| **T2** | 1 | `daemon/*` (11 files) + `identity/*` (2 files) | `daemon/`, `identity/` | 5,818 | Đóng gói `PeerCredProvider` & `FileLock`; port `daemon*.rs`, `peercred.rs`, `grant.rs` |
| **T3** | 1 | `authority/*` (6 files) | `authority/` | 4,533 | Gate, bash tokenizer, allowlist `gh pr merge`; port `authority.rs`, `gate_fix.rs`, `protocol*.rs`, `tier_wiring.rs` |
| **T4** | 1 | `config/*` (3 files) + `init/*` (5 files) | `config/`, `init/` | 4,032 | TOML config + workspace bootstrap + hooks; port `config.rs`, `skeleton.rs`, `hook_routes.rs` |
| **T5** | 1 | `memory/*` (9 files) | `memory/` | 2,947 | Caps, secret/threat scanner (NFKC), fence, journal; port `memory_*.rs`, `cos_fence.rs` |
| **T6a** | 2 | `task/{mod,create,spawn,spawn_cmd,prompt,cleanup,graph,report_contract}` | `task/` (part A) | ~3,900 | Port `spawn.rs`, `cleanup_journal.rs`, `report_contract.rs` |
| **T6b** | 2 | `task/{pipeline,pipeline_io,worker_flow,review_pair,watchdog}` | `task/` (part B) | ~3,500 | Port `task.rs`, `pipeline_flags.rs`, `review_pair.rs`, `watchdog.rs` |
| **T7** | 2 | `driver/*`, `run/*`, `transcripts/*`, `up/*` | `driver/`, `run/`, `transcripts/`, `up/` | 3,853 | Port `driver.rs`, `run.rs`, `up.rs` |
| **T8** | 2 | `bus/*`, `grid/*`, `merge/*`, `status/*` | `bus/`, `grid/`, `merge/`, `status/` | 2,551 | Port `bus.rs`, `mail_cli.rs`, `state_mail.rs`, `grid_*.rs` |
| **T9** | 2 | `auditor/*`, `supervisor/*`, `backlog/*`, `source/*`, `playbook/*`, `skills/*`, `kb/*` | `auditor/`, `supervisor/`, `backlog/`, `source/`, `playbook/`, `skills/`, `kb/` | 4,948 | Port `auditor.rs`, `supervisor.rs`, `backlog.rs`, `source.rs`, `skills.rs`, `kb.rs` |
| **T10** | 3 | Wiring `cli/mod.ts` (`MODULES`), full test pass, `docs/REAL_MACHINE_TEST_GUIDE.md`, CI | `cli/`, `docs/`, `.github/` | — | Ghép toàn bộ, pass qua test cần binary/herdr thật, ghi hướng dẫn test máy thật |

## 5. Hướng dẫn test trên máy thật (sẽ xuất ở Wave 3)

File `docs/REAL_MACHINE_TEST_GUIDE.md` (trên nhánh `migrate/typescript`) sẽ bao gồm checklist chạy thực tế trên máy thật:
1. Build & link CLI (`quaqua --version`).
2. `quaqua init` & `quaqua init --git-hooks` trên workspace mới (kiểm tra idempotency + merge `.claude/settings.json`).
3. `quaqua daemon` + xác thực `SO_PEERCRED` / `LOCAL_PEERPID` (từ terminal ngoài Herdr vs trong pane CoS vs trong pane Worker).
4. `quaqua up` kết nối Herdr thật (tạo/resume CoS pane, kiểm tra exit codes `0` / `69` / `77`).
5. `flock` lock concurrency (thử khởi động 2 daemon song song).
6. `quaqua memory check` + PreToolUse/PostToolBatch hooks.
7. `quaqua daemon install` (systemd trên Linux / launchd trên macOS).
8. Smoke test `quaqua task` / `quaqua pipeline` + `tests/hermetic.sh` (đảm bảo test không đụng `runs/qq.db` thật).
