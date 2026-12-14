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

- **Tên dự án & Nhóm:** `EUS-Rebuild-file-CNC` — thuộc họ *Kỹ thuật CAD/CNC* (xử lý hậu kỳ file `.CNC` SeYoung/Bodor và tách trang `.PDF` CAMduct; Vite + React JS + Vitest + JSZip, deploy GitHub Pages / Cloudflare Pages).
- **File đồng bộ:** `SYNC_FOR_GEMINI.md`.
- **Bản đồ thư mục & file lõi:**
  - `src/core/cncConstants.js`, `src/core/cncParser.js`, `src/core/cncGenerator.js`, `src/core/sheetValidator.js`, `src/core/ripCutAdjuster.js`, `src/core/remnantOptimizer.js`, `src/core/pathOptimizer.js`, `src/core/index.js` — Lõi thuần JS (hằng số rào chắn, chuẩn hóa tọa độ, phân tích/xuất `.CNC`, kiểm định khổ tôn & bộ soi 4 lỗi CAMduct, bù đường cắt đứt cuối tấm trọn vẹn, tối ưu tôn thừa & băm xương 2 tầng, bộ lập lịch đồng bộ cuốn chiếu 3 chế độ & dữ liệu mô phỏng; không phụ thuộc DOM/React).
  - `src/services/fileService.js`, `src/services/settingsService.js` — Lớp dịch vụ I/O đọc/xuất file `.CNC`, đóng gói `.ZIP` hàng loạt, lưu/đọc `Cài đặt xưởng` (`localStorage`) và tách trang `.PDF`.
  - `src/App.jsx`, `src/components/SheetListPanel.jsx`, `src/components/CadCanvasPanel.jsx`, `src/components/ParametersPanel.jsx`, `src/components/WorkshopSettingsModal.jsx` — Lớp giao diện vỏ 3 cột thuần Việt (`Danh sách tấm | Bản vẽ 2D + Mô phỏng | Bảng thông số`) và hộp thoại `Cài đặt xưởng`.
  - `tests/core/`, `tests/services/`, `tests/fixtures/` — Bộ unit test Vitest và thư mục chứa file mẫu thật `.CNC`/`.PDF` cho Golden Test.
- **Rào chắn nghiệp vụ bất biến:**
  1. **Chuẩn tọa độ SeYoung:** Mọi tọa độ xuất cho SeYoung bắt buộc định dạng đúng **1 chữ số thập phân** (không phát sinh `-0.0`).
  2. **Đường cắt đứt cuối tấm luôn trọn vẹn:** Tuyệt đối **KHÔNG cắt ngắn hay xóa** đường cắt đứt cuối tấm khi trùng mảng tôn thừa; đường cắt đứt cuối tấm luôn cắt trọn vẹn theo khung biên tôn thực tế (`khổ tôn thực`, `lùi mép căn tấm Y`, `cắt lố`, `khóa Y >= 0`).
  3. **Bộ soi lỗi tệp CAMduct (4 lỗi bắt buộc):** Kiểm tra tự động và tô đỏ nổi bật trên `Bản vẽ 2D` + `Trạng thái Tấm`: (1) chi tiết không khép kín, (2) chi tiết đè/giao cắt nhau, (3) đường cắt lạ nằm trong lòng chi tiết, (4) cổ trổ / lỗ tyren bị hở biên (bắt buộc luôn khép kín).
  4. **Tôn thừa & Băm xương 2 tầng (chỉ quét trong `0 → X cắt đứt cuối tấm`):**
     - **Tầng 1 (Khoanh tôn thừa):** chỉ giữ vùng trống đạt ngưỡng tối thiểu trục **`Y >= 100 mm`** và trục **`X >= 500 mm`** (tùy chỉnh trong `Cài đặt xưởng`), giữ khe an toàn tới mọi chi tiết **`>= 4 mm`**; chế độ bám biên giãn thực hỗ trợ đầy đủ **đường thẳng, đường chéo và cung tròn (`G02/G03`)**; tự chia đoạn tối đa `3000 mm`.
     - **Tầng 2 (Băm xương thông minh):** áp dụng cho mọi dải/mảng dư không vuông hoặc nhỏ hơn ngưỡng giữ lại theo bước tiêu chuẩn **`500 mm`**; đường băm xương **cắt đứt hẳn từ sát mép chi tiết (không dừng cách 4 mm)** ra đúng **khung biên tôn thực tế**, tự động né 100% chi tiết khác và né toàn bộ mảng tôn thừa Tầng 1.
  5. **Lập lịch đồng bộ cuốn chiếu & Tách riêng thống kê:** Tuyệt đối KHÔNG cắt sạch hết chi tiết rồi mới quay ngược đầu cắt về băm xương/khoanh tôn thừa; phải chèn cuốn chiếu ngay sau chi tiết/khoang `X` liên quan để bảo toàn 100% **Cắt An Toàn** (`X_min` không giảm). **KHÔNG cộng** chiều dài đường tôn thừa/băm xương vào bảng `% So Sánh` chu trình cắt chi tiết; hiển thị tách riêng chỉ số **`Hành trình cắt tôn thừa`** ngay trong khung chọn chế độ tôn thừa.
  6. **Đa chế độ cắt & Cài đặt xưởng tập trung:** Hỗ trợ 3 chế độ cắt kèm so sánh quãng đường, người dùng phải **chọn tường minh** trước khi tải `.CNC` đơn hoặc `.ZIP` hàng loạt; toàn bộ thông số kích thước chuẩn xưởng gom tập trung trong hộp thoại **`Cài đặt xưởng`** (lưu `localStorage`).
  7. **Tách trang PDF CAMduct:** Tách và gom trang `.PDF` CAMduct theo **loại tôn / độ dày** chính xác, không trộn vật liệu.
  8. **100% giao diện thuần Việt dễ hiểu:** Toàn bộ chữ hiển thị trên giao diện phải dùng tiếng Việt tự nhiên để công nhân xưởng đọc là hiểu ngay (dùng nhãn **`Cắt nối cầu`**, cho phép giữ thuật ngữ xưởng quen thuộc **`Gap giữ phôi`**, `.CNC`, `.ZIP`); tuyệt đối không dùng thuật ngữ kỹ thuật tiếng Anh (`Rip Cut`, `Canvas`, `Offset Edge Seek`, `Bridge Cut`, `G00`, `SeYoung`, v.v.) trên màn hình người dùng.
  9. **Hệ trục tọa độ thực tế máy Bodor:** Gốc đậu đầu cắt (góc Dưới-Phải bàn máy) là `(X=0, Y=0)`; chiều Phải→Trái ngang khổ tôn là tăng `Y (0 → 1200)`; chiều Dưới→Trên dọc cuộn tôn là tăng `X (0 → X_max)`, cắt tiến dần từ `X=0` đến sát đường cắt đứt cuối tấm `X_max`, kết thúc trực tiếp bằng `M03` (bỏ lệnh về gốc `G00 X0.0 Y0.0 Z0.0`). Tuyệt đối cấm nhảy không tải từ `(0,0)` ra `X_max` để cắt ngược.
- **Lệnh kiểm chứng chuẩn:** `npm test` (Vitest) và `npm run build` (Vite).

