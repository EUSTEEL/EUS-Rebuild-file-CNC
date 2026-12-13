# AGENTS.md — Quy chuẩn Dự án Web App EUSTEEL

## Phần A — Quy tắc chung EUS Web App (Bắt buộc mọi dự án)

### 1. Giao tiếp & Phạm vi sửa code
- Luôn trao đổi, lập kế hoạch và báo cáo ngắn gọn bằng tiếng Việt.
- Chỉ sửa đúng các file và phạm vi đã chốt trong kế hoạch; không tự ý refactor, đổi tên file hay đổi giao diện ngoài phạm vi yêu cầu.
- Trước khi thay đổi logic lõi hoặc đụng từ 3 file trở lên, phải chốt phương án ngắn gọn trước khi sửa.

### 2. Kiến trúc 3 lớp bắt buộc
- Tách sạch 3 lớp: **Lõi tính toán/xử lý thuần** (`core/` — không phụ thuộc DOM/React để chạy unit test độc lập), **Lớp dịch vụ/đồng bộ** (`services/` — Google Sheets, Drive, Zalo, import/export file), và **Lớp giao diện** (`components/` hoặc `ui/`).
- Không trộn công thức kỹ thuật, quy tắc tính sản lượng hoặc bộ phân tích file (.CNC, DXF, Excel, PDF) vào trong component giao diện.

### 3. An toàn nghiệp vụ xưởng & dữ liệu
- **Chọn tường minh:** Không tự ý điền giá trị mặc định cho các tham số sản xuất quan trọng (loại bích, chiều quay, vật liệu, nhà máy, phân quyền) nếu người dùng chưa chọn, tránh bấm nhầm gây sai phôi hoặc sai số liệu.
- **Khóa sai số bằng test:** Mọi thay đổi ở lớp lõi bắt buộc có unit test hoặc đối chiếu file mẫu thật trước khi chỉnh giao diện.
- **Bảo mật:** Tuyệt đối không ghi cứng mật khẩu, API key, URL webhook nhạy cảm hoặc commit file `.env` lên GitHub.

### 4. Kỷ luật Remote Workbench & Kiểm chứng
- Trước khi báo hoàn thành bất kỳ đợt nào, bắt buộc chạy test tự động và `npm run build` sạch lỗi (ưu tiên chạy `/eus-verify`).
- Khi cần xem trước giao diện trên Remote Workbench, khởi chạy dev/static server trực tiếp từ phiên chat để hiện thẻ Live Preview.
- Không tự ý chạy `git push --force` hoặc xóa lịch sử nhánh chính.

### 5. Quản trị ngữ cảnh & Đóng phiên
- Sau khi hoàn thành một đợt tính năng hoặc sửa lỗi lớn, nhắc người dùng chạy `/eus-sync` để cập nhật file đồng bộ.
- Chủ động cảnh báo người dùng mở phiên chat mới (và gợi ý chạy `/eus-handoff`) khi hội thoại kéo dài nhiều lượt hoặc khi chuyển sang module độc lập khác.

---

## Phần B — Đặc thù riêng của dự án này

- **Tên dự án & Nhóm:** `EUS-Rebuild-file-CNC` — thuộc họ *Kỹ thuật CAD/CNC*.
- **File đồng bộ:** `SYNC_FOR_GEMINI.md` *(chưa khởi tạo — repo mới)*.
- **Bản đồ file lõi:** *(Chưa có mã nguồn — sẽ cập nhật 3–6 file lõi sau khi khởi tạo cấu trúc `core/`, `services/`, `components/`).*
- **Rào chắn nghiệp vụ bất biến:** *(Chưa có — sẽ bổ sung các quy tắc bất biến cho parser/rebuilder file `.CNC` khi chốt đặc tả kỹ thuật).*
- **Lệnh kiểm chứng chuẩn:** `npm test` và `npm run build` *(sẽ xác nhận lại sau khi khởi tạo `package.json`)*.
