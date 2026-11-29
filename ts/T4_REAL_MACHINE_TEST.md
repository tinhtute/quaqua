# Kiểm thử config và init trên máy thật (T4)

Chạy trong checkout của nhánh migrate, với Node.js 24, Git và Bash. Dùng một workspace Git thử nghiệm riêng, không dùng thư mục workspace thật: `init` có thể cài pre-commit hook và `config` ghi vào SQLite của workspace.

```sh
cd ts
npm ci
npm run typecheck
npm test -- tests/config.test.ts tests/init.test.ts tests/hook_routes.test.ts tests/skeleton.test.ts
npm run build
```

T4 chưa gắn module vào CLI chính. Sau khi T10 gắn CLI và các adapter authority/identity, chạy thêm:

1. Trong một repo thử nghiệm mới (`git init`), chạy `quaqua init <repo>`. Chạy lại và kiểm tra `workspace up to date`, `.quaqua/template.lock`, các file seed và quyền execute của `scripts/hooks/herdr-gate.sh`. Sửa `AGENTS.md`, chạy `quaqua init <repo> --update --dry-run` (exit 3, không ghi file), rồi bỏ `--dry-run` (exit 3, bản template nằm trong `.quaqua/pending/AGENTS.md`). Sau khi xử lý xung đột, chạy `quaqua init <repo> --update --accept AGENTS.md` và kiểm tra nội dung đã xử lý còn nguyên.
2. Dùng repo thử nghiệm thứ hai: `quaqua init --git-hooks <repo>` chỉ cài hook, không chép workspace. Kiểm tra `git -C <repo> config --get core.hooksPath`; một commit với đường dẫn tuyệt đối theo máy trong nội dung mới phải bị từ chối, còn nội dung tương đối phải qua. Thử tiếp với `core.hooksPath` do mình cài trước: init báo lỗi, không thay giá trị.
3. Khởi động daemon của workspace thử nghiệm. Ngoài Herdr, chạy `quaqua roster`, `quaqua config get roles.cos.model`, `quaqua config export`, `quaqua config diff` và thử `quaqua config set limits.depth 3`: lệnh đọc chạy được còn lệnh ghi báo `agent_only` (exit 77). Trong pane CoS của workspace, lệnh ghi phải thành công; trong pane Peer phải bị từ chối. `quaqua config validate` phải báo drift nếu `team.toml` giữ giá trị cũ; `quaqua config import team.toml` từ pane CoS phải từ chối ghi đè nếu thiếu `--yes`. Kiểm tra `quaqua roster` với `QUAQUA_PROFILE` trỏ tới một profile đã khai báo.
4. Khi chạy `quaqua init` từ đúng pane CoS trong Herdr, kiểm tra kết quả retag; không retag khi chạy từ pane worker, khi dry run hoặc khi update. Thử hook Claude bằng thao tác ghi file vô hại trong workspace thử nghiệm và xác nhận hook memory không bị thêm trùng khi update.

Bộ test T4 chạy với SQLite, repo Git tạm và binary giả cho hook Claude, không cần binary Quaqua/Herdr thật. Phần spawn/report/run và Claude driver hook phụ thuộc các module wave sau; mục (3)–(4) kiểm tra tích hợp thực sau khi ghép nhánh.
