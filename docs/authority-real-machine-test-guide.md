# Kiểm thử authority (T3) trên máy thật

T3 chuyển module authority; CLI chỉ chạy các lệnh này sau khi Wave 3 đưa
`authority/INSTALL` vào `cli/MODULES`. Kiểm thử mô-đun độc lập trên Node.js 24
và Git (không cần Herdr):

```sh
cd ts
npm ci
npm run typecheck
npm test -- tests/authority.test.ts tests/authority-gate.test.ts
```

Sau khi CLI và daemon đã được nối, dùng một workspace thử riêng và một Git
remote cục bộ dùng một lần; không dùng `runs/qq.db` hoặc remote production.

1. Chạy hook PreToolUse thật từ pane CoS, pane worker và terminal không được
   daemon nhận diện. Với payload Bash, `git status` cho qua, `git push` bị
   chặn (exit 2), và `gh pr merge 12` chỉ trả JSON `permissionDecision: ask`
   với CoS; dạng có `--auto` bị chặn. Chỉ gửi payload cho gate, không chạy
   lệnh merge thật. Dừng daemon và lặp lại một thao tác cần phê duyệt: gate
   phải từ chối nếu không xác thực được người gọi.
2. Thử Write/Edit và Bash trên `USER.md`, `memory/rules.md` và `AGENTS.md`
   trong workspace thử. Hai file memory từ chối ghi trực tiếp cho cả CoS lẫn
   worker; file chỉ dẫn cần phê duyệt cho CoS. File cùng tên ở repo bên cạnh
   không phải file chỉ dẫn của workspace. Thử alias/symlink, đường dẫn tương
   đối và kiểm tra cảnh báo drift khi CoS gọi `quaqua worker` sau khi chỉnh
   file quy tắc.
3. Dùng `grant.*` qua daemon để đặt tier repo và lane ở low. Tag cho qua với
   CoS khi cả hai đều low; grant đúng repo không bỏ qua yêu cầu xác nhận
   merge, MCP tool gửi/chi tiền hay chặn push vào main. Kiểm tra thêm
   `git -C` và cả nhánh đã/chưa merge.
4. Dùng `quaqua push` từ Lead đã ghim harness native để đẩy nhánh thử sang
   remote cục bộ đã có HEAD. Kiểm tra cùng yêu cầu từ Peer hoặc harness
   generic bị từ chối, nhánh mặc định bị từ chối và remote chưa có HEAD
   cũng bị từ chối. Đối chiếu nhật ký `authority:refusals`.
5. Commit `WORKSPACE_PROTOCOL.md` lên nhánh mặc định của repo thử. Đặt
   `worker_cap = 2` trong khối TOML và thử spawn Peer thứ ba, kể cả qua CoS
   hoặc spawner khác. Kiểm tra cấu hình có giới hạn thấp hơn vẫn thắng,
   reopen không tính là spawn mới và protocol lỗi ngăn spawn. Notes chỉ
   xuất hiện trong prompt Lead.

Các bước hook fallback/legacy binary, peer credentials thật, spawn RPC,
`pr.merge` và tích hợp drift cần các wave tương ứng trước khi chạy trọn luồng.
