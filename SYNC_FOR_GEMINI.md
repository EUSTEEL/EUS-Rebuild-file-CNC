# SYNC_FOR_GEMINI — EUS-Rebuild-file-CNC

## 1. Tổng quan & Kiến trúc 3 lớp
- **Mục đích:** WebApp xử lý hậu kỳ tệp `.CNC` (máy cắt SeYoung / Bodor) và tách trang `.PDF` CAMduct theo loại tôn.
- **Công nghệ & Deploy:** Vite 6 + React 18 (JS) + Vitest 3 (`base: './'`), tự động test/build/deploy lên GitHub Pages qua `.github/workflows/deploy.yml` khi push nhánh `main`.
- **Preview Online (GitHub Pages):** `https://eusteel.github.io/EUS-Rebuild-file-CNC/`
- **Kiến trúc 3 lớp:**
  - `src/core/`: Lõi xử lý thuần JS, không phụ thuộc DOM/React để chạy unit test độc lập.
  - `src/services/`: Dịch vụ đọc/xuất tệp `.CNC` (và tách `.PDF` ở đợt sau).
  - `src/components/` + `src/App.jsx`: Giao diện 3 cột nền tối **100% thuần Việt** (`Danh sách tấm | Bản vẽ 2D + Mô phỏng | Bảng thông số`).

## 2. Bản đồ file lõi
- `AGENTS.md` — Quy chuẩn chung EUS Web App và đặc thù dự án (đã bổ sung rào chắn số 6: 100% giao diện thuần Việt dễ hiểu).
- `package.json`, `vite.config.js`, `.github/workflows/deploy.yml` — Cấu hình Vite (`base: './'`), Vitest và CI/CD GitHub Pages.
- `src/core/cncConstants.js`, `src/core/index.js` — Hằng số rào chắn kỹ thuật (`CNC_GUARDRAILS`: `CUT_MODES`, `MIN_CLEAN_STRAIGHT_MM = 15`, `MICRO_JOINT_DEFAULTS`, `BRIDGE_CUT_DEFAULTS`, `DEFAULT_MAX_Y_MM = 1200`, `DEFAULT_MAX_X_MM = 6100`, `RIP_CUT_DEFAULTS`) và `formatSeYoungCoord`.
- `src/core/cncParser.js`, `src/core/cncGenerator.js` — Parser & Generator chuẩn SeYoung (`G00/G01/G02/G03 R`, `T01/T10`, `T20/T02`, lọc dòng chú thích lạ, đánh lại `N00..`, kết thúc `G00 X0.0 Y0.0 Z0.0` + `M03`, `CRLF`).
- `src/core/sheetValidator.js` — Tính bounding box chính xác gồm cả cung `G02/G03`, cảnh báo vượt khổ Y (`1200 mm`, tùy chỉnh) & chốt phụ X (`<= 6100 mm`), nhận diện bao chứa (lỗ trong / biên ngoài), đường cắt đứt cuối tấm và `findPartAtPoint`.
- `src/core/ripCutAdjuster.js` — Kéo dài 2 đầu đường cắt đứt cuối tấm bù theo khổ tôn thực (`1203–1206 mm`, mặc định `1205 mm`), lùi mép căn tấm Y (`2 mm`), cắt lố (`1 mm`) và khóa `Y >= 0`.
- `src/core/pathOptimizer.js` — Bộ tối ưu 3 chế độ từ góc Dưới-Phải (`cluster_zigzag`, `nearest_part`, `shortest_free`), cắt cổ trổ/lỗ tyren trước biên ngoài (tùy chọn), đặt điểm mở cắt trên đoạn `G01` sạch (`>= 15mm`, né rãnh khía nhỏ, cấm mở/kết thúc trên `G02/G03`), Chừa cầu giữ phôi (`0.5–1.0mm`, tự lọc chi tiết nhỏ + ghi đè theo chi tiết), Cắt nối tiếp chi tiết (mặc định Tắt, bỏ qua chi tiết chừa cầu), bảng so sánh & dữ liệu mô phỏng 2D.
- `src/services/fileService.js` — Đọc nhiều tệp `.CNC`, nạp nhanh tệp mẫu (`?raw` từ `tests/fixtures/cnc/`), xuất tệp `.CNC` đã tối ưu.
- `src/App.jsx`, `src/App.css`, `src/components/SheetListPanel.jsx`, `src/components/CadCanvasPanel.jsx`, `src/components/ParametersPanel.jsx` — Giao diện 3 cột thuần Việt 100% (bản vẽ 2D + mô phỏng `1x–50x` có mũi tên vàng chạy không tải, chấm đỏ cầu giữ phôi, bấm trực tiếp chi tiết bật/tắt cầu giữ phôi, bảng so sánh 3 chế độ chọn tường minh).
- `tests/fixtures/cnc/197.CNC`, `tests/fixtures/cnc/16617.CNC` — Tệp mẫu xưởng cho Golden Test.
- `tests/core/cncConstants.test.js`, `tests/core/cncParserGenerator.test.js`, `tests/core/sheetValidator.test.js`, `tests/core/ripCutAdjuster.test.js`, `tests/core/pathOptimizer.test.js` — Bộ Unit & Golden Test Vitest.

## 3. Rào chắn bất biến
- Chuẩn tọa độ máy **SeYoung** bắt buộc đúng **1 chữ số thập phân** (không có `-0.0`), kết thúc `G00 X0.0 Y0.0 Z0.0` + `M03`, `CRLF`.
- Khe hở an toàn với phần **tôn thừa `>= 4mm`**.
- Bước **băm xương `500mm`**.
- Giới hạn kiểm định khổ tôn mặc định: trục Y **`1200 mm`** (tùy chỉnh), chốt phụ trục X **`<= 6100 mm`**.
- Bù đường cắt đứt cuối tấm theo lùi mép căn tấm Y: `Y_low = clampYToZero ? max(0, -offsetY - overcut) : (-offsetY - overcut)`, `Y_high = actualWidth - offsetY + overcut`.
- Điểm bắt đầu cắt chỉ đặt trên đoạn thẳng `G01` sạch (`>= 15mm`), né rãnh khía mí nhỏ và **tuyệt đối không mở/kết thúc trên cung tròn `G02/G03`**.
- Hỗ trợ **đa chế độ cắt** kèm **so sánh quãng đường** (tổng / chạy không tải / số lần đục mồi / % giảm); người dùng phải **chọn tường minh** trước khi tải tệp.
- Tách trang **`.PDF` CAMduct theo loại tôn / độ dày**, không trộn vật liệu.
- **100% giao diện thuần Việt dễ hiểu:** Không hiển thị thuật ngữ kỹ thuật tiếng Anh (`Rip Cut`, `Canvas`, `Offset Edge Seek`, `Gap`, `Bridge Cut`, `G00`, `SeYoung`, v.v.) trên màn hình người dùng.
- Mọi thay đổi trong `src/core/` bắt buộc khóa sai số bằng unit test / Golden Test trong `tests/fixtures/` trước khi nối UI.

## 4. Trạng thái các Đợt
- **Đợt 0 (Hoàn thành — `4dd680e`, `384b8b7`):** Khởi tạo repo Vite + React JS + Vitest, khung 3 lớp, vỏ UI 3 cột, `AGENTS.md` và `SYNC_FOR_GEMINI.md`.
- **Đợt 1 (Hoàn thành — `7b3b261`):** Parser/Generator chuẩn SeYoung, kiểm định khổ tôn & cung `G02/G03`, bù đường cắt đứt cuối tấm, giao diện 2D 3 cột + CI/CD GitHub Pages.
- **Đợt 2 (Hoàn thành — Tối ưu đường cắt + Mô phỏng 2D + Thuần Việt 100%):**
  - Dựng `src/core/pathOptimizer.js` với 3 chế độ cắt từ góc Dưới-Phải: (1) Gom cụm góc giao & zíc-zắc Phải→Trái, Dưới→Trên; (2) Chuyển chi tiết gần nhất; (3) Đường ngắn nhất Phải→Trái, Dưới→Trên (tách chuỗi sạch).
  - Cắt cổ trổ & lỗ tyren trước biên ngoài (mặc định Bật, có ô bỏ chọn), điểm mở cắt trên `G01 >= 15mm` an toàn cung `G02/G03`, Chừa cầu giữ phôi (`0.5–1.0mm`, tự lọc chi tiết nhỏ + bấm trực tiếp trên bản vẽ 2D), Cắt nối tiếp chi tiết (mặc định Tắt, bỏ qua chi tiết đang chừa cầu).
  - Thuần Việt hóa 100% toàn bộ giao diện (kể cả phần Đợt 1), thêm trình Mô phỏng đường cắt (`Phát / Tạm dừng / Chạy lại / Thanh tua`, tốc độ `1x–50x`, mũi tên vàng đường chạy không tải, chấm đỏ cầu giữ phôi) và bảng so sánh tệp gốc với cả 3 chế độ.
  - **Kết quả Golden Test trên mẫu thật:** `197.CNC` giảm chạy không tải tới **-23.0%** (CĐ1: `12.58m` vs gốc `16.34m`), `16617.CNC` giảm tới **-49.9%** (CĐ3: `16.06m` vs gốc `32.08m`; CĐ1: `-37.8%`; CĐ2: `-31.9%`), 0 vi phạm cung `G02/G03`, chuẩn 1 chữ số thập phân.
  - **Kiểm chứng (`/eus-verify` + `/browser`):** `npm test` Pass **20/20** (5 file test), `npm run build` sạch lỗi (40 modules), kiểm thử trình duyệt `197.CNC` sạch 0 lỗi console/network, 0 từ tiếng Anh cấm, 0 tràn ngang.
- **Tồn đọng:** Chưa triển khai cắt băm xương `500mm` + kiểm tra khe tôn thừa `>= 4mm` và tách trang `.PDF` CAMduct.

## 5. Mục tiêu Đợt tiếp theo
- Triển khai **Đợt 3**: Bổ sung cắt **băm xương `500mm`** và kiểm tra rào chắn **khe tôn thừa `>= 4mm`** kèm Unit/Golden Test trên `197.CNC` & `16617.CNC`.
- Triển khai tách & gom trang **`.PDF` CAMduct theo loại tôn / độ dày** khi có tệp mẫu `.PDF` thật trong `tests/fixtures/pdf/`.
- Xuất hàng loạt (tải tất cả tấm trong danh sách thành tệp nén hoặc từng tệp) sau khi người dùng đã chọn chế độ cắt.
