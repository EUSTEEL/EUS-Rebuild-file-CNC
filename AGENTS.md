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
- Tối đa 2 vòng tự sửa nếu gặp lỗi build/test; nếu vẫn fail thì dừng lại báo nguyên nhân gốc, không tự đoán mò sửa tiếp.
- Khi cần xem trước giao diện trên Remote Workbench, khởi chạy dev/static server trực tiếp từ phiên chat để hiện thẻ Live Preview.
- Không tự ý chạy `git push --force` hoặc xóa lịch sử nhánh chính.

### 5. Quản trị ngữ cảnh & Đóng phiên
- Sau khi hoàn thành một đợt tính năng hoặc sửa lỗi lớn, nhắc người dùng chạy `/eus-sync` để cập nhật file đồng bộ.
- Chủ động cảnh báo người dùng mở phiên chat mới (và gợi ý chạy `/eus-handoff`) khi hội thoại kéo dài nhiều lượt hoặc khi chuyển sang module độc lập khác.

---

## Phần B — Đặc thù riêng của dự án này

- **Tên dự án & Nhóm:** `EUS-Rebuild-file-CNC` — thuộc họ *Kỹ thuật CAD/CNC* (xử lý hậu kỳ file `.CNC` SeYoung/Bodor và tách trang `.PDF` CAMduct; Vite + React JS + Vitest, deploy GitHub Pages / Cloudflare Pages).
- **File đồng bộ:** `SYNC_FOR_GEMINI.md`.
- **Bản đồ thư mục & file lõi:**
  - `src/core/cncConstants.js`, `src/core/cncParser.js`, `src/core/cncGenerator.js`, `src/core/sheetValidator.js`, `src/core/ripCutAdjuster.js`, `src/core/pathOptimizer.js`, `src/core/index.js` — Lõi thuần JS (hằng số rào chắn kỹ thuật, chuẩn hóa tọa độ, phân tích/xuất `.CNC`, kiểm định khổ tôn, bù đường cắt đứt cuối tấm, tối ưu đường cắt 3 chế độ & dữ liệu mô phỏng; không phụ thuộc DOM/React).
  - `src/services/fileService.js` — Lớp dịch vụ I/O đọc/xuất file `.CNC` và tách trang `.PDF`.
  - `src/App.jsx`, `src/components/SheetListPanel.jsx`, `src/components/CadCanvasPanel.jsx`, `src/components/ParametersPanel.jsx` — Lớp giao diện vỏ 3 cột thuần Việt (`Danh sách tấm | Bản vẽ 2D + Mô phỏng | Bảng thông số`).
  - `tests/core/`, `tests/fixtures/` — Bộ unit test Vitest và thư mục chứa file mẫu thật `.CNC`/`.PDF` cho Golden Test.
- **Rào chắn nghiệp vụ bất biến:**
  1. **Chuẩn tọa độ SeYoung:** Mọi tọa độ xuất cho SeYoung bắt buộc định dạng đúng **1 chữ số thập phân** (không phát sinh `-0.0`).
  2. **Khe tôn thừa:** Khoảng cách an toàn với phần tôn thừa bắt buộc **`>= 4mm`**.
  3. **Băm xương:** Bước băm xương tiêu chuẩn cố định **`500mm`**.
  4. **Đa chế độ cắt:** Hỗ trợ nhiều chế độ cắt và bắt buộc có **so sánh quãng đường** (tổng quãng đường / chạy không tải) giữa các chế độ; người dùng phải chọn tường minh.
  5. **Tách trang PDF CAMduct:** Tách và gom trang `.PDF` CAMduct theo **loại tôn / độ dày** chính xác, không trộn vật liệu.
  6. **100% giao diện thuần Việt dễ hiểu:** Toàn bộ chữ hiển thị trên giao diện phải dùng tiếng Việt tự nhiên để công nhân xưởng đọc là hiểu ngay (cho phép giữ thuật ngữ xưởng quen thuộc `Gap giữ phôi` theo yêu cầu vận hành); tuyệt đối không dùng thuật ngữ kỹ thuật tiếng Anh (`Rip Cut`, `Canvas`, `Offset Edge Seek`, `Bridge Cut`, `G00`, `SeYoung`, v.v.) trên màn hình người dùng.
  7. **Hệ trục tọa độ thực tế máy Bodor:** Gốc đậu đầu cắt (góc Dưới-Phải bàn máy) là `(X=0, Y=0)`; chiều Phải→Trái ngang khổ tôn là tăng `Y (0 → 1200)`; chiều Dưới→Trên dọc cuộn tôn là tăng `X (0 → X_max)`, cắt tiến dần từ `X=0` đến sát đường cắt đứt cuối tấm `X_max`, kết thúc trực tiếp bằng `M03` (bỏ lệnh về gốc `G00 X0.0 Y0.0 Z0.0`). Tuyệt đối cấm nhảy không tải từ `(0,0)` ra `X_max` để cắt ngược.
- **Lệnh kiểm chứng chuẩn:** `npm test` (Vitest) và `npm run build` (Vite).

