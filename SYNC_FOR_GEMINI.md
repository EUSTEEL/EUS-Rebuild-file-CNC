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
- `AGENTS.md` — Quy chuẩn chung EUS Web App và đặc thù dự án (rào chắn số 6 thuần Việt + `Gap giữ phôi`; rào chắn số 7 hệ trục máy Bodor & bỏ `G00 X0.0 Y0.0 Z0.0`).
- `package.json`, `vite.config.js`, `.github/workflows/deploy.yml` — Cấu hình Vite (`base: './'`), Vitest và CI/CD GitHub Pages.
- `src/core/cncConstants.js`, `src/core/index.js` — Hằng số rào chắn kỹ thuật (`CNC_GUARDRAILS`: `CUT_MODES`, `SAFE_CUT_DEFAULT = true`, `MICRO_JOINT_DEFAULTS`: mặc định Tắt, `AUTO_MAX_X_MM = 50`, `AUTO_BOTH_LT_MM = 200`, `BRIDGE_CUT_DEFAULTS`, `DEFAULT_MAX_Y_MM = 1200`, `DEFAULT_MAX_X_MM = 6100`, `RIP_CUT_DEFAULTS`) và `formatSeYoungCoord`.
- `src/core/cncParser.js`, `src/core/cncGenerator.js` — Parser & Generator chuẩn SeYoung (`G00/G01/G02/G03 R`, `T01/T10`, `T20/T02`, lọc dòng chú thích lạ, đánh lại `N00..`, kết thúc trực tiếp bằng `M03` — bỏ hẳn lệnh về gốc `G00 X0.0 Y0.0 Z0.0`, `CRLF`).
- `src/core/sheetValidator.js` — Tính bounding box chính xác gồm cả cung `G02/G03`, cảnh báo vượt khổ Y (`1200 mm`, tùy chỉnh) & chốt phụ X (`<= 6100 mm`), nhận diện bao chứa (lỗ trong / biên ngoài), đường cắt đứt cuối tấm và `findPartAtPoint`.
- `src/core/ripCutAdjuster.js` — Kéo dài 2 đầu đường cắt đứt cuối tấm bù theo khổ tôn thực (`1203–1206 mm`, mặc định `1205 mm`), lùi mép căn tấm Y (`2 mm`), cắt lố (`1 mm`) và khóa `Y >= 0`.
- `src/core/pathOptimizer.js` — Bộ tối ưu 3 chế độ chuẩn hệ trục Bodor xuất phát `(0,0)` tiến `X: 0 -> X_max`, kết thúc tại đường cắt đứt cuối tấm (không cộng đoạn về gốc vào `Tổng Không Tải`, bỏ hoạt ảnh về gốc); hỗ trợ **Cắt An Toàn** (mặc định Bật, khóa `X_min` chi tiết không giảm `x2 >= x1`); cho phép mở cắt tại điểm góc đầu/cuối cung `G02/G03`; cổ trổ & lỗ tyren ưu tiên điểm gần đầu cắt nhất; **Gap giữ phôi** lọc `X <= 50mm` HOẶC cả `X` & `Y < 200mm`; hỗ trợ ghim điểm bắt đầu tùy chỉnh (`findNearestStartPointOnPart`).
- `src/services/fileService.js` — Đọc nhiều tệp `.CNC`, nạp nhanh tệp mẫu (`?raw` từ `tests/fixtures/cnc/`), xuất tệp `.CNC` đã tối ưu.
- `src/App.jsx`, `src/App.css`, `src/components/SheetListPanel.jsx`, `src/components/CadCanvasPanel.jsx`, `src/components/ParametersPanel.jsx` — Giao diện 3 cột thuần Việt: chỉ giữ chế độ xem ngang, tốc độ `1x, 2x, 3x, 5x, 10x, 25x, 50x`, bảng thống kê 5 cột cân đều (`Chế độ | Tổng Không Tải | Tổng quãng đường | Số điểm bắt đầu | So Sánh`), `Trạng thái Tấm`, **Chuột phải** mở menu chỉnh nhanh (Bật/tắt Gap, Đặt điểm bắt đầu — Pan tách sang kéo chuột trái/giữa), **Đúp chuột** chọn nhanh, và công tắc xem **`Tôn thừa sau lấy phôi`**.
- `tests/fixtures/cnc/197.CNC`, `tests/fixtures/cnc/16617.CNC` — Tệp mẫu xưởng cho Golden Test.
- `tests/core/cncConstants.test.js`, `tests/core/cncParserGenerator.test.js`, `tests/core/sheetValidator.test.js`, `tests/core/ripCutAdjuster.test.js`, `tests/core/pathOptimizer.test.js` — Bộ Unit & Golden Test Vitest.

## 3. Rào chắn bất biến
- **Hệ trục thực tế máy Bodor:** Gốc đậu đầu cắt (góc Dưới-Phải bàn máy) là `(X=0, Y=0)`; chiều Phải→Trái ngang khổ tôn là tăng `Y (0 → 1200)`; chiều Dưới→Trên dọc cuộn tôn là tăng `X (0 → X_max)`, tiến dần đến sát đường cắt đứt cuối tấm `X_max`, kết thúc trực tiếp bằng `M03` (**bỏ lệnh về gốc `G00 X0.0 Y0.0 Z0.0`**). Cấm nhảy từ `(0,0)` ra `X_max` cắt ngược.
- Chuẩn tọa độ máy **SeYoung** bắt buộc đúng **1 chữ số thập phân** (không có `-0.0`), `CRLF`.
- **Cắt An Toàn (mặc định Bật):** Khi bật, khóa thứ tự cắt mọi chế độ sao cho `X_min` của các chi tiết luôn không giảm (`x2 >= x1`).
- **Gap giữ phôi (mặc định Tắt):** Tự lọc theo khung bao vuông chi tiết `X <= 50 mm` HOẶC cả `X` và `Y` cùng `< 200 mm` (tùy chỉnh), cho phép bật/tắt nhanh từng chi tiết bằng chuột phải.
- Khe hở an toàn với phần **tôn thừa `>= 4mm`**; bước **băm xương `500mm`**.
- Giới hạn kiểm định khổ tôn mặc định: trục Y **`1200 mm`** (tùy chỉnh), chốt phụ trục X **`<= 6100 mm`**.
- Hỗ trợ **đa chế độ cắt** kèm **so sánh quãng đường**; người dùng phải **chọn tường minh** trước khi tải tệp.
- Tách trang **`.PDF` CAMduct theo loại tôn / độ dày**, không trộn vật liệu.
- **100% giao diện thuần Việt dễ hiểu** (cho phép giữ thuật ngữ xưởng `Gap giữ phôi`).
- Mọi thay đổi trong `src/core/` bắt buộc khóa sai số bằng unit test / Golden Test trong `tests/fixtures/` trước khi nối UI.

## 4. Trạng thái các Đợt
- **Đợt 0 (Hoàn thành — `4dd680e`, `384b8b7`):** Khởi tạo repo Vite + React JS + Vitest, khung 3 lớp, vỏ UI 3 cột.
- **Đợt 1 (Hoàn thành — `7b3b261`):** Parser/Generator chuẩn SeYoung, kiểm định khổ tôn & cung `G02/G03`, bù đường cắt đứt cuối tấm, CI/CD GitHub Pages.
- **Đợt 2 — Hoàn thiện đầy đủ (`a11fbfc`, `bcdf64e` + bản tinh chỉnh cuối):**
  - Bỏ lệnh `G00 X0.0 Y0.0 Z0.0` cuối tệp & hoạt ảnh về gốc; không cộng đoạn về gốc vào `Tổng Không Tải`.
  - Thêm checkbox **Cắt An Toàn** (mặc định Bật, `X_min` không giảm), bỏ rào chắn tránh góc cung tròn `G02/G03`, lỗ/cổ trổ ưu tiên điểm gần đầu cắt nhất; đổi **Gap giữ phôi** mặc định Tắt với điều kiện khung bao mới (`X <= 50` hoặc `X & Y < 200`).
  - Dọn giao diện: chỉ giữ xem ngang, tốc độ `1x–50x` (thêm `2x, 3x`), đổi `Trạng thái Tấm`, bỏ khung quy chuẩn xuất tệp, bảng thống kê 5 cột cân đều; bổ sung **Chuột phải** (Bật/tắt Gap, Đặt điểm bắt đầu — Pan tách sang kéo chuột trái/giữa), **Đúp chuột**, và chế độ xem **`Tôn thừa sau lấy phôi`** hiển thị khung xương & mạch cắt nối tiếp chẻ xương.
  - **Số liệu Golden Test (Cắt An Toàn = Bật / Tắt):**
    - `197.CNC`: Gốc `10.21 m` → CĐ3 `6.44 m` (`-36.9%`, 0 vi phạm `X_min`) / Tắt An Toàn: `6.28 m` (`-38.5%`).
    - `16617.CNC`: Gốc `25.97 m` → CĐ3 `15.35 m` (`-40.9%`, 0 vi phạm `X_min`) / Tắt An Toàn: `9.13 m` (`-64.9%`).
  - **Kiểm chứng (`/eus-verify` + `/browser`):** `npm test` Pass **20/20** (5 file test), `npm run build` sạch lỗi (40 modules), kiểm thử trình duyệt `197.CNC` sạch 0 lỗi console/network, 0 từ cấm, 0 chồng lấn giao diện, xác nhận chế độ `Tôn thừa sau lấy phôi` & menu chuột phải.
- **Tồn đọng:** Chưa triển khai cắt băm xương `500mm` + kiểm tra khe tôn thừa `>= 4mm`, mở rộng chỉnh sửa nhanh khi đúp chuột và tách trang `.PDF` CAMduct.

## 5. Mục tiêu Đợt tiếp theo
- Triển khai **Đợt 3**: Cắt **băm xương `500mm`** và kiểm tra rào chắn **khe tôn thừa `>= 4mm`** (tích hợp trực tiếp với chế độ xem `Tôn thừa sau lấy phôi`) kèm Unit/Golden Test trên `197.CNC` & `16617.CNC`.
- Mở rộng hộp thoại chỉnh sửa nhanh khi **Đúp chuột** vào chi tiết trên Bản vẽ 2D và xuất hàng loạt nhiều tấm.
- Triển khai tách & gom trang **`.PDF` CAMduct theo loại tôn / độ dày** khi có tệp mẫu `.PDF` thật trong `tests/fixtures/pdf/`.
