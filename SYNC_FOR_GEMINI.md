# SYNC_FOR_GEMINI — EUS-Rebuild-file-CNC

## 1. Tổng quan & Kiến trúc 3 lớp
- **Mục đích:** WebApp xử lý hậu kỳ file `.CNC` (máy cắt SeYoung / Bodor) và tách trang `.PDF` CAMduct theo loại tôn.
- **Công nghệ & Deploy:** Vite 6 + React 18 (JS) + Vitest 3 (`base: './'`), sẵn sàng deploy tĩnh lên GitHub Pages / Cloudflare Pages.
- **Kiến trúc 3 lớp:**
  - `src/core/`: Lõi xử lý thuần JS, không phụ thuộc DOM/React để chạy unit test độc lập.
  - `src/services/`: Dịch vụ đọc/xuất file `.CNC` và xử lý `.PDF`.
  - `src/components/` + `src/App.jsx`: Giao diện vỏ 3 cột tối giản tiếng Việt (`Danh sách tấm | Canvas CAD 2D + Mô phỏng | Bảng thông số`).

## 2. Bản đồ file lõi
- `AGENTS.md` — Quy chuẩn chung EUS Web App và đặc thù dự án.
- `package.json`, `vite.config.js` — Cấu hình Vite, Vitest và script kiểm chứng (`npm test`, `npm run build`).
- `src/core/cncConstants.js`, `src/core/index.js` — Hằng số rào chắn kỹ thuật (`CNC_GUARDRAILS`) và hàm `formatSeYoungCoord`.
- `src/services/fileService.js` — Khung stub đọc/xuất `.CNC` và tách `.PDF`.
- `src/App.jsx`, `src/App.css`, `src/components/SheetListPanel.jsx`, `src/components/CadCanvasPanel.jsx`, `src/components/ParametersPanel.jsx` — Vỏ UI 3 cột tiếng Việt.
- `tests/core/cncConstants.test.js`, `tests/fixtures/README.md` — Unit test mẫu và thư mục Golden Test cho file mẫu thật `.CNC`/`.PDF`.

## 3. Rào chắn bất biến
- Chuẩn tọa độ máy **SeYoung** bắt buộc đúng **1 chữ số thập phân** (không có `-0.0`).
- Khe hở an toàn với phần **tôn thừa `>= 4mm`**.
- Bước **băm xương `500mm`**.
- Hỗ trợ **đa chế độ cắt** kèm **so sánh quãng đường** (tổng / chạy không tải); mọi tham số sản xuất phải **chọn tường minh**, không tự điền giá trị mặc định.
- Tách trang **`.PDF` CAMduct theo loại tôn / độ dày**, không trộn vật liệu.
- Mọi thay đổi trong `src/core/` bắt buộc khóa sai số bằng unit test / Golden Test trong `tests/fixtures/` trước khi nối UI.

## 4. Trạng thái các Đợt
- **Đợt 0 (Hoàn thành — commit `4dd680e` trên `main`):** Khởi tạo repo Vite + React JS + Vitest, dựng khung 3 lớp, vỏ giao diện 3 cột tối giản tiếng Việt (chưa viết logic nghiệp vụ), thư mục `tests/fixtures/`, cập nhật `AGENTS.md` Phần B và khởi tạo `SYNC_FOR_GEMINI.md`.
- **Kiểm chứng:** `npm test` (Pass 3/3 test mẫu) và `npm run build` (sạch lỗi).
- **Tồn đọng:** Chưa nạp file mẫu thật `.CNC`/`.PDF` vào `tests/fixtures/` và chưa cài logic nghiệp vụ.

## 5. Mục tiêu Đợt tiếp theo
- Thu thập file mẫu thật `.CNC` (SeYoung/Bodor) và `.PDF` (CAMduct) đưa vào `tests/fixtures/` để chốt đặc tả Golden Test.
- Triển khai Đợt 1: Bộ parser + rebuilder `.CNC` trong `src/core/` (chuẩn SeYoung 1 thập phân, khe tôn thừa `>= 4mm`, băm xương `500mm`) kèm unit test chạy xanh.
- Nối `src/services/fileService.js` với giao diện 3 cột và dựng hiển thị Canvas CAD 2D cơ bản.
