# SYNC_FOR_GEMINI — EUS-Rebuild-file-CNC

## 1. Tổng quan & Kiến trúc 3 lớp
- **Mục đích:** WebApp xử lý hậu kỳ file `.CNC` (máy cắt SeYoung / Bodor) và tách trang `.PDF` CAMduct theo loại tôn.
- **Công nghệ & Deploy:** Vite 6 + React 18 (JS) + Vitest 3 (`base: './'`), tự động test/build/deploy lên GitHub Pages qua `.github/workflows/deploy.yml` khi push nhánh `main`.
- **Preview Online (GitHub Pages):** `https://eusteel.github.io/EUS-Rebuild-file-CNC/`
- **Kiến trúc 3 lớp:**
  - `src/core/`: Lõi xử lý thuần JS, không phụ thuộc DOM/React để chạy unit test độc lập.
  - `src/services/`: Dịch vụ đọc/xuất file `.CNC` (và tách `.PDF` ở đợt sau).
  - `src/components/` + `src/App.jsx`: Giao diện 3 cột nền tối tiếng Việt (`Danh sách tấm | Canvas CAD 2D | Bảng thông số`).

## 2. Bản đồ file lõi
- `AGENTS.md` — Quy chuẩn chung EUS Web App và đặc thù dự án.
- `package.json`, `vite.config.js`, `.github/workflows/deploy.yml` — Cấu hình Vite (`base: './'`), Vitest và CI/CD GitHub Pages.
- `src/core/cncConstants.js`, `src/core/index.js` — Hằng số rào chắn kỹ thuật (`CNC_GUARDRAILS`: `DEFAULT_MAX_Y_MM = 1200`, `DEFAULT_MAX_X_MM = 6100`, `RIP_CUT_DEFAULTS`) và `formatSeYoungCoord`.
- `src/core/cncParser.js`, `src/core/cncGenerator.js` — Parser & Generator chuẩn SeYoung (`G00/G01/G02/G03 R`, `T01/T10`, `T20/T02`, lọc dòng chú thích lạ, đánh lại `N00..`, kết thúc `G00 X0.0 Y0.0 Z0.0` + `M03`, `CRLF`).
- `src/core/sheetValidator.js` — Tính bounding box chính xác gồm cả cung `G02/G03`, cảnh báo vượt khổ Y (`1200 mm`, tùy chỉnh) & chốt phụ X (`<= 6100 mm`), nhận diện bao chứa (lỗ trong / biên ngoài) và đường `Rip Cut` cuối tấm.
- `src/core/ripCutAdjuster.js` — Kéo dài 2 đầu đường `Rip Cut` bù theo khổ tôn thực (`1203–1206 mm`, mặc định `1205 mm`), `Offset Edge Seek Y` (`2 mm`), cắt lố (`1 mm`) và công tắc khóa `Y >= 0`.
- `src/services/fileService.js` — Đọc nhiều file `.CNC`, nạp nhanh file mẫu (`?raw` từ `tests/fixtures/cnc/`), xuất file `.CNC` đã sửa.
- `src/App.jsx`, `src/App.css`, `src/components/SheetListPanel.jsx`, `src/components/CadCanvasPanel.jsx`, `src/components/ParametersPanel.jsx` — Giao diện 3 cột hoạt động thực tế (kéo thả nhiều file `.CNC`, Canvas CAD 2D zoom/pan/thước X-Y/tô đỏ vùng vượt khổ Y/Rip Cut trước-sau bù, bảng thông số & tải file `.CNC`).
- `tests/fixtures/cnc/197.CNC`, `tests/fixtures/cnc/16617.CNC` — File mẫu xưởng cho Golden Test.
- `tests/core/cncConstants.test.js`, `tests/core/cncParserGenerator.test.js`, `tests/core/sheetValidator.test.js`, `tests/core/ripCutAdjuster.test.js` — Bộ Unit & Golden Test Vitest.

## 3. Rào chắn bất biến
- Chuẩn tọa độ máy **SeYoung** bắt buộc đúng **1 chữ số thập phân** (không có `-0.0`), kết thúc `G00 X0.0 Y0.0 Z0.0` + `M03`, `CRLF`.
- Khe hở an toàn với phần **tôn thừa `>= 4mm`**.
- Bước **băm xương `500mm`**.
- Giới hạn kiểm định khổ tôn mặc định: trục Y **`1200 mm`** (tùy chỉnh), chốt phụ trục X **`<= 6100 mm`**.
- Bù `Rip Cut` theo Edge Seek Y: `Y_low = clampYToZero ? max(0, -offsetY - overcut) : (-offsetY - overcut)`, `Y_high = actualWidth - offsetY + overcut`.
- Hỗ trợ **đa chế độ cắt** kèm **so sánh quãng đường** (tổng / chạy không tải); mọi tham số sản xuất quan trọng phải **chọn tường minh**.
- Tách trang **`.PDF` CAMduct theo loại tôn / độ dày**, không trộn vật liệu.
- Mọi thay đổi trong `src/core/` bắt buộc khóa sai số bằng unit test / Golden Test trong `tests/fixtures/` trước khi nối UI.

## 4. Trạng thái các Đợt
- **Đợt 0 (Hoàn thành — `4dd680e`, `384b8b7`):** Khởi tạo repo Vite + React JS + Vitest, khung 3 lớp, vỏ UI 3 cột, `AGENTS.md` và `SYNC_FOR_GEMINI.md`.
- **Đợt 1 (Hoàn thành — Cắt lát dọc):**
  - Lõi `src/core/`: `cncParser.js`, `cncGenerator.js`, `sheetValidator.js`, `ripCutAdjuster.js`.
  - Golden/Unit Test khóa 2 file mẫu thật: `197.CNC` (12 chi tiết, 2 lỗ R6.5, Rip Cut `X6008.9`) và `16617.CNC` (49 chi tiết, 0 lỗ, Rip Cut `X5996.7`), round-trip bảo toàn hình học & bù Edge Seek cả khi khóa/mở `Y >= 0`.
  - Giao diện CAD 2D 3 cột hoạt động thực tế + CI/CD tự động deploy GitHub Pages (`.github/workflows/deploy.yml`).
  - **Kiểm chứng (`/eus-verify`):** `npm test` Pass **14/14** (4 file test), `npm run build` sạch lỗi (39 modules), kiểm tra trình duyệt thực tế với `197.CNC` sạch 0 lỗi console/network.
- **Tồn đọng:** Chưa triển khai tối ưu quãng đường chạy không tải, băm xương `500mm`, mô phỏng đường chạy dao và tách trang `.PDF` CAMduct.

## 5. Mục tiêu Đợt tiếp theo
- Triển khai **Đợt 2**: Thuật toán tối ưu thứ tự cắt (giảm chạy không tải, luôn cắt lỗ trong trước biên ngoài) kèm bảng so sánh quãng đường giữa các chế độ và thanh mô phỏng đường chạy dao trên Canvas CAD 2D.
- Bổ sung cắt băm xương `500mm` + kiểm tra khe tôn thừa `>= 4mm` kèm Golden Test.
- Triển khai tách trang `.PDF` CAMduct theo loại tôn / độ dày khi có file mẫu `.PDF` thật đưa vào `tests/fixtures/pdf/`.
