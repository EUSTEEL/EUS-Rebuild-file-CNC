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
- `AGENTS.md` — Quy chuẩn chung EUS Web App và đặc thù dự án (gồm rào chắn số 6 thuần Việt 100% và rào chắn số 7 hệ trục thực tế máy Bodor).
- `package.json`, `vite.config.js`, `.github/workflows/deploy.yml` — Cấu hình Vite (`base: './'`), Vitest và CI/CD GitHub Pages.
- `src/core/cncConstants.js`, `src/core/index.js` — Hằng số rào chắn kỹ thuật (`CNC_GUARDRAILS`: `CUT_MODES`, `MIN_CLEAN_STRAIGHT_MM = 15`, `MICRO_JOINT_DEFAULTS`, `BRIDGE_CUT_DEFAULTS`, `DEFAULT_MAX_Y_MM = 1200`, `DEFAULT_MAX_X_MM = 6100`, `RIP_CUT_DEFAULTS`) và `formatSeYoungCoord`.
- `src/core/cncParser.js`, `src/core/cncGenerator.js` — Parser & Generator chuẩn SeYoung (`G00/G01/G02/G03 R`, `T01/T10`, `T20/T02`, lọc dòng chú thích lạ, đánh lại `N00..`, kết thúc `G00 X0.0 Y0.0 Z0.0` + `M03`, `CRLF`).
- `src/core/sheetValidator.js` — Tính bounding box chính xác gồm cả cung `G02/G03`, cảnh báo vượt khổ Y (`1200 mm`, tùy chỉnh) & chốt phụ X (`<= 6100 mm`), nhận diện bao chứa (lỗ trong / biên ngoài), đường cắt đứt cuối tấm và `findPartAtPoint`.
- `src/core/ripCutAdjuster.js` — Kéo dài 2 đầu đường cắt đứt cuối tấm bù theo khổ tôn thực (`1203–1206 mm`, mặc định `1205 mm`), lùi mép căn tấm Y (`2 mm`), cắt lố (`1 mm`) và khóa `Y >= 0`.
- `src/core/pathOptimizer.js` — Bộ tối ưu 3 chế độ chuẩn hệ trục máy Bodor xuất phát từ gốc `(0,0)` tiến dần `X: 0 -> X_max`, quét zíc-zắc `Y: 0 -> 1200` rồi `1200 -> 0`, kết thúc sát đường cắt đứt cuối tấm `X_max` rồi mới về gốc `(0,0)`; tách rõ `interPartRapidDistance` (không tải giữa chi tiết) và `rapidDistance` (tổng không tải); CĐ 3 chia 2 nửa theo dải sạch (ngắn hơn cả CĐ 1 & CĐ 2); cắt cổ trổ/lỗ tyren trước biên ngoài (tùy chọn), `G01 >= 15mm` an toàn cung `G02/G03`, Chừa cầu giữ phôi (`0.5–1.0mm`) và Cắt nối tiếp chi tiết (mặc định Tắt).
- `src/services/fileService.js` — Đọc nhiều tệp `.CNC`, nạp nhanh tệp mẫu (`?raw` từ `tests/fixtures/cnc/`), xuất tệp `.CNC` đã tối ưu.
- `src/App.jsx`, `src/App.css`, `src/components/SheetListPanel.jsx`, `src/components/CadCanvasPanel.jsx`, `src/components/ParametersPanel.jsx` — Giao diện 3 cột thuần Việt 100%, chống nhân bản trùng tệp mẫu, 2 hướng nhìn **Dọc chuẩn bàn máy Bodor** / **Ngang vừa màn hình**, đánh dấu rõ `Gốc máy (0,0)`, trình mô phỏng `1x–50x` hết mũi tên bay 6m và bảng so sánh tách cột `Giữa CT` / `Tổng KT`.
- `tests/fixtures/cnc/197.CNC`, `tests/fixtures/cnc/16617.CNC` — Tệp mẫu xưởng cho Golden Test.
- `tests/core/cncConstants.test.js`, `tests/core/cncParserGenerator.test.js`, `tests/core/sheetValidator.test.js`, `tests/core/ripCutAdjuster.test.js`, `tests/core/pathOptimizer.test.js` — Bộ Unit & Golden Test Vitest.

## 3. Rào chắn bất biến
- **Hệ trục thực tế máy Bodor:** Gốc đậu đầu cắt (góc Dưới-Phải bàn máy) là `(X=0, Y=0)`; chiều Phải→Trái ngang khổ tôn là tăng `Y (0 → 1200)`; chiều Dưới→Trên dọc cuộn tôn là tăng `X (0 → X_max)`, tiến dần đến sát đường cắt đứt cuối tấm `X_max` rồi mới về gốc `(0,0)`. **Cấm tuyệt đối nhảy từ `(0,0)` ra `X_max` để cắt ngược.**
- Chuẩn tọa độ máy **SeYoung** bắt buộc đúng **1 chữ số thập phân** (không có `-0.0`), kết thúc `G00 X0.0 Y0.0 Z0.0` + `M03`, `CRLF`.
- Khe hở an toàn với phần **tôn thừa `>= 4mm`**.
- Bước **băm xương `500mm`**.
- Giới hạn kiểm định khổ tôn mặc định: trục Y **`1200 mm`** (tùy chỉnh), chốt phụ trục X **`<= 6100 mm`**.
- Bù đường cắt đứt cuối tấm theo lùi mép căn tấm Y: `Y_low = clampYToZero ? max(0, -offsetY - overcut) : (-offsetY - overcut)`, `Y_high = actualWidth - offsetY + overcut`.
- Điểm bắt đầu cắt chỉ đặt trên đoạn thẳng `G01` sạch (`>= 15mm`), né rãnh khía mí nhỏ và **tuyệt đối không mở/kết thúc trên cung tròn `G02/G03`**.
- Hỗ trợ **đa chế độ cắt** kèm **so sánh quãng đường** (tách rõ Không tải giữa chi tiết và Tổng không tải / số lần đục mồi / % giảm); người dùng phải **chọn tường minh** trước khi tải tệp.
- Tách trang **`.PDF` CAMduct theo loại tôn / độ dày**, không trộn vật liệu.
- **100% giao diện thuần Việt dễ hiểu:** Không hiển thị thuật ngữ kỹ thuật tiếng Anh (`Rip Cut`, `Canvas`, `Offset Edge Seek`, `Gap`, `Bridge Cut`, `G00`, `SeYoung`, v.v.) trên màn hình người dùng.
- Mọi thay đổi trong `src/core/` bắt buộc khóa sai số bằng unit test / Golden Test trong `tests/fixtures/` trước khi nối UI.

## 4. Trạng thái các Đợt
- **Đợt 0 (Hoàn thành — `4dd680e`, `384b8b7`):** Khởi tạo repo Vite + React JS + Vitest, khung 3 lớp, vỏ UI 3 cột, `AGENTS.md` và `SYNC_FOR_GEMINI.md`.
- **Đợt 1 (Hoàn thành — `7b3b261`):** Parser/Generator chuẩn SeYoung, kiểm định khổ tôn & cung `G02/G03`, bù đường cắt đứt cuối tấm, giao diện 2D 3 cột + CI/CD GitHub Pages.
- **Đợt 2 + Khóa hệ trục Bodor & Tối ưu CĐ 3 (Hoàn thành):**
  - Đã khóa cứng hệ trục thực tế máy Bodor trong `AGENTS.md` và `src/core/pathOptimizer.js`: cả 3 chế độ xuất phát từ gốc `(0,0)` tiến `X: 0 -> X_max`, đường cắt đứt cuối tấm ở cuối chương trình, hết hoàn toàn lỗi nhảy 6m ra cuối tấm.
  - Sửa thuật toán CĐ 3 chia 2 nửa theo dải (dải ngang cột X / dải dọc hàng Y, nhảy khe ngắn rồi quay đầu khép kín) — đảm bảo `CĐ 3 < CĐ 1` và `CĐ 3 < CĐ 2` trên cả hai mẫu thật:
    - `197.CNC` (Không tải giữa chi tiết): Gốc `10.21 m` → CĐ1 `6.54 m` (`-35.9%`), CĐ2 `6.76 m` (`-33.9%`), **CĐ3 `6.29 m` (`-38.5%`)**.
    - `16617.CNC` (Không tải giữa chi tiết): Gốc `25.97 m` → CĐ1 `13.66 m` (`-47.4%`), CĐ2 `14.30 m` (`-44.9%`), **CĐ3 `9.25 m` (`-64.4%`)**.
  - Nâng cấp `CadCanvasPanel.jsx` (2 hướng nhìn **Dọc chuẩn bàn máy Bodor** & **Ngang vừa màn hình**, nhãn `Gốc máy (0,0)`), `ParametersPanel.jsx` (tách cột `Giữa CT` và `Tổng KT`), và `App.jsx` (chống nhân bản trùng khi bấm nạp lại tệp mẫu).
  - **Kiểm chứng (`/eus-verify` + `/browser`):** `npm test` Pass **20/20** (5 file test, khóa `firstX < 1500mm`, `CĐ 3 < CĐ 1 & CĐ 2`, 0 vi phạm `G02/G03`), `npm run build` sạch lỗi (40 modules), kiểm thử trình duyệt `197.CNC` sạch 0 lỗi console/network, 0 từ cấm, hết mũi tên bay 6m.
- **Tồn đọng:** Chưa triển khai cắt băm xương `500mm` + kiểm tra khe tôn thừa `>= 4mm` và tách trang `.PDF` CAMduct.

## 5. Mục tiêu Đợt tiếp theo
- Triển khai **Đợt 3**: Bổ sung cắt **băm xương `500mm`** và kiểm tra rào chắn **khe tôn thừa `>= 4mm`** kèm Unit/Golden Test trên `197.CNC` & `16617.CNC`.
- Triển khai tách & gom trang **`.PDF` CAMduct theo loại tôn / độ dày** khi có tệp mẫu `.PDF` thật trong `tests/fixtures/pdf/`.
- Xuất hàng loạt nhiều tấm sau khi người dùng chọn tường minh chế độ cắt.
