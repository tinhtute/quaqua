# Hướng dẫn kiểm thử Quaqua TypeScript trên máy thật

Tài liệu này gom toàn bộ các bước kiểm thử thủ công trên máy thật (Linux hoặc macOS) sau khi migrate toàn bộ 22 module sang TypeScript/Bun (ở root repo) trên nhánh `migrate/typescript`.

## Yêu cầu môi trường

- **Bun >= 1.2** (khuyến nghị `1.3.4`), **Git**, **Bash**.
- **Herdr** và các harness muốn test (**Claude Code**, **Pi**) cho các mục cần pane/agent thật.
- **systemd** user session (Linux) hoặc **launchd** user session (macOS) cho mục dịch vụ daemon.
- **Luôn dùng một workspace thử nghiệm dùng một lần và một Git remote cục bộ dùng một lần.** Tuyệt đối không trỏ vào farm thật, `runs/qq.db` đang chạy, hoặc remote production.

## 0. Build và chạy bộ test tự động (không cần Herdr)

```sh
bun install --frozen-lockfile
bun run typecheck
bun run build
bun test
bun dist/main.js --version
```

Đặt alias tạm cho CLI TypeScript vừa build (dùng xuyên suốt các bước bên dưới):

```sh
QUAQUA="bun /absolute/path/to/quaqua/dist/main.js"
```

> **Lưu ý về `merge.check`:** `quaqua merge` tạo một git worktree mới (không có `node_modules/`). Với repo Bun/TypeScript, cấu hình `merge.check` phải cài dependency trước khi test — mặc định dùng `bun install --frozen-lockfile && bun run test` (hoặc `cd ts && bun install --frozen-lockfile && bun run test` khi package nằm dưới `ts/`).

---

## 1. Kiểm thử `init` và `config` (T4)

Chạy bằng workspace Git thử nghiệm riêng (`git init`):

1. **Khởi tạo & cập nhật template**
   - Chạy `$QUAQUA init <repo>`, chạy lại lần nữa để xác nhận `workspace up to date`, kiểm tra `.quaqua/template.lock`, các file seed, và quyền thực thi của `scripts/hooks/herdr-gate.sh`.
   - Sửa `AGENTS.md`, chạy `$QUAQUA init <repo> --update --dry-run` (exit 3, không ghi file), rồi bỏ `--dry-run` (exit 3, bản template mới nằm trong `.quaqua/pending/AGENTS.md`).
   - Sau khi xử lý xung đột, chạy `$QUAQUA init <repo> --update --accept AGENTS.md` và xác nhận nội dung đã xử lý được giữ nguyên.

2. **Git hooks**
   - Trong repo thử nghiệm thứ hai, chạy `$QUAQUA init --git-hooks <repo>` và kiểm tra chỉ cài hook, không chép workspace.
   - Kiểm tra `git -C <repo> config --get core.hooksPath`: commit chứa đường dẫn tuyệt đối theo máy trong nội dung mới phải bị từ chối; đường dẫn tương đối đi qua.
   - Đặt sẵn `core.hooksPath` thủ công rồi chạy lại `--git-hooks`: `init` báo lỗi và không ghi đè.

3. **`config` và `roster` qua daemon**
   - Khởi động daemon của workspace thử nghiệm (`$QUAQUA daemon`).
   - Ngoài Herdr: chạy `$QUAQUA roster`, `$QUAQUA config get roles.cos.model`, `$QUAQUA config export`, `$QUAQUA config diff` (thành công), và thử `$QUAQUA config set limits.depth 3` (báo `agent_only`, exit 77).
   - Trong pane CoS: lệnh ghi thành công; trong pane Peer: bị từ chối.
   - `$QUAQUA config validate` báo drift nếu `team.toml` giữ giá trị cũ; `$QUAQUA config import team.toml` từ pane CoS từ chối ghi đè khi thiếu `--yes`.
   - Kiểm tra `$QUAQUA roster` với `QUAQUA_PROFILE` trỏ tới một profile đã khai báo.

4. **Retag và hook Claude khi `init`**
   - Chạy `$QUAQUA init` từ đúng pane CoS trong Herdr và kiểm tra kết quả retag; không retag khi chạy từ pane worker, khi `--dry-run`, hoặc khi `--update`.
   - Thử hook Claude bằng thao tác ghi file vô hại trong workspace thử nghiệm và xác nhận hook memory không bị thêm trùng sau `--update`.

---

## 2. Kiểm thử `authority`, PreToolUse gate, `grant.*`, `push`, và giới hạn worker theo config (T3)

Chạy trong workspace thử nghiệm đã có daemon và một Git remote cục bộ dùng một lần:

1. **Hook PreToolUse (`$QUAQUA gate`)**
   - Chạy hook thật từ pane CoS, pane worker, và terminal không được daemon nhận diện.
   - Payload Bash: `git status` cho qua, `git push` bị chặn (exit 2), `gh pr merge 12` chỉ trả JSON `permissionDecision: ask` cho CoS; dạng có `--auto` bị chặn. (Chỉ gửi payload cho gate, không chạy merge thật.)
   - Dừng daemon và lặp lại một thao tác cần phê duyệt: gate phải từ chối khi không xác thực được người gọi.

2. **Bảo vệ file memory & chỉ dẫn**
   - Thử Write/Edit và Bash trên `USER.md`, `memory/rules.md`, và `AGENTS.md` trong workspace thử nghiệm.
   - Hai file memory từ chối ghi trực tiếp cho cả CoS lẫn worker; file chỉ dẫn yêu cầu phê duyệt cho CoS.
   - File cùng tên ở repo bên cạnh không phải file chỉ dẫn của workspace.
   - Thử alias/symlink, đường dẫn tương đối, và kiểm tra cảnh báo drift khi CoS gọi `$QUAQUA worker` sau khi sửa file quy tắc.

3. **Grants (`grant.*`)**
   - Dùng `grant.*` qua daemon để đặt tier repo và lane ở `low`.
   - Tag cho qua với CoS khi cả hai đều `low`; grant đúng repo không bỏ qua yêu cầu xác nhận merge, MCP tool gửi/chi tiền, hay chặn push vào `main`.
   - Kiểm tra thêm `git -C` và cả nhánh đã/chưa merge.

4. **Cửa đẩy nhánh (`$QUAQUA push`)**
   - Từ Lead đã ghim harness native, đẩy nhánh thử sang remote cục bộ đã có HEAD.
   - Xác nhận cùng yêu cầu từ Peer hoặc harness generic bị từ chối, nhánh mặc định bị từ chối, và remote chưa có HEAD bị từ chối.
   - Đối chiếu nhật ký `authority:refusals`.

5. **Giới hạn worker (config database)**
   - `quaqua config set projects.<slug>.max_workers 2` (thay `<slug>` bằng dự án thử); thử spawn Peer thứ ba (kể cả qua CoS hoặc spawner khác).
   - Xác nhận giới hạn lấy từ config thấp hơn thắng, reopen không tính là spawn mới, giá trị không hợp lệ (`0`, chữ) cho cap dự án ngăn spawn với thông báo nêu tên key; `limits.max_workers_per_orchestrator 0` và `roles.lead.max_peers 0` vẫn hợp lệ (đóng băng spawn).
   - Commit một `WORKSPACE_PROTOCOL.md` với `worker_cap = 1` lên nhánh mặc định của repo thử khi dự án **chưa** có row: spawn bị từ chối và thông báo nêu đúng dòng `quaqua config set projects.<slug>.max_workers <n>`; sau khi đặt row, file chỉ còn một cảnh báo và không hạ cap.
   - Row cũ (`projects.<slug>.max_workers_per_orchestrator`, hoặc `[projects.<slug>]` dạng table) vẫn được đọc, kèm cảnh báo nêu key mới.
   - `quaqua config diff` liệt kê `limits.max_workers_per_project` và `limits.max_workers_ceiling` khi DB chưa có row (chúng nằm trong `templates/workspace/team.toml`).

---

## 3. Kiểm thử Daemon, Peer Credentials thật, Service & Identity (T2 + T5)

1. **Socket & khóa tiến trình (`flock`)**
   - Chạy `$QUAQUA daemon` trên workspace thử nghiệm; thử mở instance thứ hai trên cùng `runs/` và xác nhận bị từ chối do lock.
   - Chạy `$QUAQUA ping` từ pane CoS (thành công), từ terminal ngoài Herdr (Principal chỉ đọc được các verb đọc, verb ghi trả exit 77).
   - Trên Linux/macOS thật, xác nhận `SO_PEERCRED` / `LOCAL_PEERPID` nhận diện đúng PID/UID tiến trình gọi.

2. **Cài dịch vụ nền**
   - Chạy `$QUAQUA daemon install --dry-run` để kiểm tra unit systemd (Linux) hoặc plist launchd (macOS), sau đó cài thật trên workspace thử nghiệm và kiểm tra `$QUAQUA daemon status` / `start` / `stop`.

3. **Identity heal & Memory SessionStart retag**
   - Sau khi restart Herdr, chạy `$QUAQUA identity heal` và kiểm tra pane CoS được khôi phục token.
   - Trigger `memory hook session-start` từ pane CoS và xác nhận callback re-tag của T2 ghi `runs/cos.identity.json` và gắn lại tag pane.

---

## 4. Kiểm thử `up`, Herdr, Harness Drivers, `run`, và `transcripts` (T7)

1. Khởi tạo workspace thử nghiệm và cấu hình `roles.cos.harness`, `roles.cos.model`, `roles.cos.effort`, và `notify.daemon_start_sec` ngắn.
2. **Khởi động `up`**
   - Chạy `$QUAQUA up` ngoài Herdr: xác nhận tạo/tìm đúng farm session, dùng pane không phải worker, focus đúng pane, và chỉ attach khi chạy ngoài Herdr.
   - Lặp lại bên trong Herdr: chỉ focus, không attach và không khởi chạy CoS thứ hai.
   - Kiểm tra `runs/herdr-server.log` trên session mới.
   - Khi daemon đang dừng: từ chối cài đặt thoát mã 69; đồng ý cài/chạy thì hội tụ. Khi ping bị từ chối (77) không được khởi chạy daemon thứ hai (`up` cảnh báo rồi tiếp tục).
3. **Resume session CoS**
   - Với session Claude hoặc Pi CoS đã ghi nhận, thoát agent đó rồi chạy lại `$QUAQUA up`: xác nhận resume đúng session; nếu session không còn tồn tại, cảnh báo và mở một session mới.
   - Trên thư mục Claude mới tinh, kiểm tra hộp thoại trust được xử lý trước khi tái sử dụng pane.
4. **Worker Claude & Pi + `run`**
   - Chạy xong một worker Claude và một worker Pi.
   - Kiểm tra `$QUAQUA run list --project <slug>` và `$QUAQUA run show <workflow|id>`: đầy đủ transcript, tool result ghép cặp, artifacts, và tokens. Chi phí Pi phản ánh usage báo về; chi phí Claude hiển thị `unknown`.
   - Lặp lại capture để xác nhận không tạo bản ghi trùng. Xác nhận native hooks bị Git ignore và fail-closed khi gate từ chối.
5. **Transcripts**
   - Trong session Claude thử nghiệm có JSONL thật, chạy `$QUAQUA transcripts tail --session <id-or-jsonl-path> --last 2`.
   - Xác nhận chỉ hiện 2 prompt người dùng cuối của luồng chính (không gồm tool result, subagent, hay thông báo harness). Không upload transcript riêng tư làm bằng chứng.

---

## 5. Kiểm thử `worker`, `lead`, `pipeline`, và `merge` trên Herdr thật (T6a + T6b + T8)

1. **Spawn & Cleanup**
   - Từ pane CoS, chạy `$QUAQUA lead spawn <slug>` và từ pane Lead chạy `$QUAQUA worker spawn <name> <kind> <repo>`.
   - Kiểm tra `$QUAQUA status`, `$QUAQUA grid reconcile`, `$QUAQUA worker stop`, `$QUAQUA worker cleanup`, và `$QUAQUA lead cleanup`.
2. **Phân quyền `pipeline --cancel` và `signal`**
   - Khởi chạy một pipeline từ Lead dự án A.
   - Thử gọi `$QUAQUA pipeline --cancel <task>` và `$QUAQUA signal pipeline:<task> cancel` từ pane Peer hoặc Lead dự án khác: cả hai phải bị từ chối (`refused`).
   - Gọi lại từ CoS hoặc đúng Lead dự án A: hủy thành công.
3. **Merge queue với `merge.check`**
   - Đặt `merge.check` thành `npm ci && npm test` (hoặc `cd ts && npm ci && npm test` cho repo này) và chạy một lượt `pipeline` / `merge` vào nhánh `*-integ`: xác nhận worktree mới chạy sạch `npm ci && npm test` trước khi cập nhật nhánh tích hợp.
