# SYNC_FOR_GEMINI — EUS-Rebuild-file-CNC

## 1. Tổng quan & Kiến trúc 3 lớp
- **Mục đích:** WebApp xử lý hậu kỳ tệp `.CNC` (máy cắt SeYoung / Bodor — soi 4 lỗi CAMduct, lập lịch đồng bộ cuốn chiếu 3 chế độ, tôn thừa & băm xương 2 tầng, xuất hàng loạt `.ZIP`, lưu `Cài đặt xưởng`) và tách trang `.PDF` CAMduct theo loại tôn.
- **Công nghệ & Deploy:** Vite 6 + React 18 (JS) + Vitest 3 + JSZip (`base: './'`), tự động test/build/deploy lên GitHub Pages qua `.github/workflows/deploy.yml` khi push nhánh `main`.
- **Preview Online (GitHub Pages):** `https://eusteel.github.io/EUS-Rebuild-file-CNC/`
- **Kiến trúc 3 lớp:**
  - `src/core/`: Lõi xử lý thuần JS, không phụ thuộc DOM/React để chạy unit test độc lập.
  - `src/services/`: Dịch vụ đọc/xuất `.CNC`, đóng gói `.ZIP` hàng loạt (`fileService.js`), lưu/đọc `Cài đặt xưởng` vào `localStorage` (`settingsService.js`), và tách `.PDF` ở đợt sau.
  - `src/components/` + `src/App.jsx`: Giao diện 3 cột nền tối **100% thuần Việt** (`Danh sách tấm | Bản vẽ 2D + Mô phỏng | Bảng thông số`) + hộp thoại `Cài đặt xưởng`.

## 2. Bản đồ file lõi
- `AGENTS.md` — Quy chuẩn chung EUS Web App và đặc thù dự án (đã cập nhật Phần B khóa đủ 9 rào chắn Đợt 3B).
- `package.json`, `vite.config.js`, `.github/workflows/deploy.yml` — Cấu hình Vite (`base: './'`), Vitest, JSZip và CI/CD GitHub Pages.
- `src/core/cncConstants.js`, `src/core/index.js` — Hằng số rào chắn kỹ thuật (`CNC_GUARDRAILS`: `CUT_MODES`, `SAFE_CUT_DEFAULT = true`, `MICRO_JOINT_DEFAULTS`, `BRIDGE_CUT_DEFAULTS` (Cắt nối cầu), `DEFAULT_MAX_Y_MM = 1200`, `DEFAULT_MAX_X_MM = 6100`, `RIP_CUT_DEFAULTS` (`ALWAYS_FULL_CUT = true`), `REMNANT_MODES`, `REMNANT_DEFAULTS`: `MIN_RECT_X_MM = 500`, `MIN_RECT_Y_MM = 100`, `CLEARANCE_MM = 4`, `CHOP_STEP_MM = 500`, `MAX_SEGMENT_LENGTH_MM = 3000`) và `formatSeYoungCoord`.
- `src/core/cncParser.js`, `src/core/cncGenerator.js` — Parser & Generator chuẩn SeYoung (`G00/G01/G02/G03 R`, `T01/T10`, `T20/T02`, đánh lại `N00..`, kết thúc trực tiếp bằng `M03` — bỏ hẳn `G00 X0.0 Y0.0 Z0.0`, `CRLF`).
- `src/core/sheetValidator.js` — Bounding box gồm cung `G02/G03`, cảnh báo khổ Y/X, phân loại chi tiết/lỗ/cắt đứt, `findPartAtPoint`, và **Bộ soi lỗi tệp CAMduct (`detectCamductErrors`, `CAMDUCT_ERROR_CODES`)** phát hiện đủ 4 lỗi: `OPEN_PART_CONTOUR`, `OVERLAPPING_PARTS`, `STRAY_CUT_INSIDE_PART`, `OPEN_HOLE_CONTOUR`.
- `src/core/ripCutAdjuster.js` — Bù đường cắt đứt cuối tấm theo khổ tôn thực (`1203–1206 mm`, mặc định `1205 mm`), lùi mép căn tấm Y (`2 mm`), cắt lố (`1 mm`), khóa `Y >= 0`; **khóa cứng `buildFullRipCutContour` luôn cắt trọn vẹn**, bỏ hoàn toàn cắt ngắn/xóa.
- `src/core/remnantOptimizer.js` — Lõi **Tôn thừa & Băm xương 2 tầng** (chỉ quét trong `0 .. X cắt đứt cuối tấm`):
  - **Tầng 1 (Khoanh tôn thừa):** giữ vùng trống đạt ngưỡng `X >= 500 mm` & `Y >= 100 mm`, khe an toàn `>= 4 mm`, chia đoạn `<= 3000 mm`; Chế độ 1 khoanh chữ nhật lớn nhất (hỗ trợ `clampRemnantRectEdge` kéo 4 cạnh); Chế độ 2 bám biên giãn thực hỗ trợ đầy đủ **đường thẳng, đường chéo và cung tròn (`G02/G03`)**.
  - **Tầng 2 (Băm xương thông minh):** tự động băm mọi dải/mảng dư không vuông hoặc nhỏ hơn ngưỡng giữ lại theo bước `500 mm`, **cắt đứt hẳn từ sát mép chi tiết ra đúng khung biên tôn thực tế (`Y0 → Y1204`)**, né 100% chi tiết khác (`checkContoursIntrudeParts === 0`) và né mảng tôn thừa Tầng 1.
- `src/core/pathOptimizer.js` — **Bộ lập lịch đồng bộ chu trình cắt cuốn chiếu (`scheduleSynchronizedCycle`)**: chèn băm xương & khoanh tôn thừa ngay sau chi tiết/khoang `X` liên quan (không cắt sạch hết rồi quay ngược đầu cắt), bảo toàn 100% **Cắt An Toàn** (`X_min` không giảm), hỗ trợ **Cắt nối cầu**, tách riêng **`remnantTravelMetrics` ("Hành trình cắt tôn thừa")** khỏi bảng `% So Sánh` chu trình cắt chi tiết (`baseMetrics`).
- `src/services/fileService.js`, `src/services/settingsService.js` — Đọc/xuất `.CNC`, xuất hàng loạt `.ZIP` (`jszip`), và lưu/đọc `Cài đặt xưởng` (`localStorage`).
- `src/App.jsx`, `src/App.css`, `src/components/{SheetListPanel,CadCanvasPanel,ParametersPanel,WorkshopSettingsModal}.jsx` — Giao diện 3 cột 100% thuần Việt + hộp thoại `Cài đặt xưởng`, tô đỏ nổi bật lỗi CAMduct trên 2D, đồng bộ 2 tầng lên Bản vẽ 2D & `Tôn thừa sau lấy phôi`, hộp thoại Đúp chuột và menu Chuột phải.
- `tests/fixtures/cnc/197.CNC`, `tests/fixtures/cnc/16617.CNC` — Tệp mẫu xưởng cho Golden Test.
- `tests/core/*.test.js`, `tests/services/*.test.js` — Bộ 8 file Unit & Golden Test Vitest.

## 3. Rào chắn bất biến
- **Hệ trục thực tế máy Bodor:** Gốc `(X=0, Y=0)` tiến `X: 0 -> X_max`, kết thúc trực tiếp bằng `M03` (**bỏ `G00 X0.0 Y0.0 Z0.0`**). Cấm nhảy từ `(0,0)` ra `X_max` cắt ngược.
- Chuẩn tọa độ **SeYoung** đúng **1 chữ số thập phân** (không `-0.0`), `CRLF`.
- **Đường cắt đứt cuối tấm luôn cắt trọn vẹn:** tuyệt đối KHÔNG cắt ngắn hay xóa khi trùng mảng tôn thừa.
- **Bộ soi lỗi tệp CAMduct (4 lỗi bắt buộc):** chi tiết không khép kín, chi tiết đè/giao cắt nhau, đường cắt lạ trong lòng chi tiết, cổ trổ / lỗ tyren hở biên.
- **Tôn thừa & Băm xương 2 tầng (trong `0 .. X cắt đứt`):** Tầng 1 ngưỡng `Y >= 100 mm`, `X >= 500 mm`, khe `>= 4 mm`, bám biên giãn thực hỗ trợ thẳng + chéo + cung tròn `G02/G03`, chia đoạn `<= 3000 mm`; Tầng 2 băm xương bước `500 mm` cắt đứt hẳn từ sát mép chi tiết ra khung biên tôn thực tế, 0% xâm nhập lòng chi tiết và né mảng tôn thừa Tầng 1.
- **Lập lịch đồng bộ cuốn chiếu & Tách riêng thống kê:** không quay ngược từ cuối tấm về đầu tấm băm xương; bảo toàn 100% **Cắt An Toàn** (`X_min` không giảm); KHÔNG cộng đường tôn thừa/băm xương vào cột `% So Sánh`; hiển thị riêng **`Hành trình cắt tôn thừa`**.
- **Chọn tường minh** chế độ cắt trước khi tải `.CNC` đơn hoặc `.ZIP` hàng loạt; toàn bộ thông số kích thước chuẩn xưởng gom vào **`Cài đặt xưởng`** (`localStorage`).
- **100% giao diện thuần Việt** (dùng **`Cắt nối cầu`**, giữ `Gap giữ phôi`, `.CNC`, `.ZIP`); tách trang **`.PDF` CAMduct theo loại tôn / độ dày** ở đợt sau.

## 4. Trạng thái các Đợt
- **Đợt 0–2 (Hoàn thành):** Khung 3 lớp, Parser/Generator SeYoung, bù cắt đứt, tối ưu 3 chế độ hệ trục Bodor, Cắt An Toàn, mô phỏng 1x–50x, menu Chuột phải, xem `Tôn thừa sau lấy phôi`.
- **Đợt 3A (Hoàn thành — `d78c3c7`):** Khung 3 chế độ tôn thừa, kéo thả 4 cạnh khung tôn thừa, hộp thoại Đúp chuột, xuất hàng loạt `.ZIP`.
- **Đợt 3B (Hoàn thành — đang chốt commit trên `main`):**
  - Khóa cứng đường cắt đứt cuối tấm luôn cắt trọn vẹn (`ripCutAdjuster.js`); bổ sung Bộ soi 4 lỗi CAMduct (`sheetValidator.js`, tô đỏ 2D + `Trạng thái Tấm`).
  - Đại tu `remnantOptimizer.js` 2 tầng (`X >= 500, Y >= 100`, bám biên giãn thực thẳng+chéo+cung `G02/G03` `>= 4 mm`; băm xương sát mép chi tiết ra khung biên tôn thực `Y0 → Y1204`, `0` xâm nhập).
  - Đại tu `pathOptimizer.js` lập lịch đồng bộ cuốn chiếu bảo toàn Cắt An Toàn, tách riêng **`Hành trình cắt tôn thừa`** khỏi cột `% So Sánh`, đổi nhãn **`Cắt nối cầu`**, thêm hộp thoại **`Cài đặt xưởng`** (`localStorage`), cập nhật Phần B `AGENTS.md`.
  - **Số liệu Golden Test mới nhất (Cắt An Toàn = Bật — cột `% So Sánh` bất biến khi bật/tắt tôn thừa):**
    - `197.CNC` (0 lỗi CAMduct, cắt đứt trọn vẹn `X6008.9 Y0→1204`):
      - Chu trình chi tiết: Gốc `44.16 m` (`10.21 m` không tải) → CĐ1 `41.29 m` (`-6.5%`), CĐ2 `41.90 m` (`-5.1%`), CĐ3 `40.39 m` (`-8.5%`, `6.44 m` không tải).
      - CĐ1 Khoanh chữ nhật + Băm: Tầng 1 `1 mảng 1.53 m²` (`2938×522 mm`, khe `4.09 mm`) + Tầng 2 `18 nhát` (`0` xâm nhập); Hành trình cắt tôn thừa `+23.72 m` (cắt `4.31 m`).
      - CĐ2 Bám biên giãn thực + Băm: Tầng 1 `1 mảng 1.72 m²` (thẳng + chéo + 11 cung `G02/G03`, khe `4.08 mm`) + Tầng 2 `19 nhát` (`0` xâm nhập); Hành trình cắt tôn thừa `+25.58 m` (cắt `4.98 m`).
      - CĐ3 Chỉ băm xương `500 mm`: `23 nhát` (`0` xâm nhập); Hành trình cắt tôn thừa `+23.36 m` (cắt `3.53 m`).
    - `16617.CNC` (0 lỗi CAMduct, cắt đứt trọn vẹn `X5996.7 Y0→1204`):
      - Chu trình chi tiết: Gốc `100.26 m` (`25.97 m` không tải) → CĐ1 `92.70 m` (`-7.5%`), CĐ2 `91.96 m` (`-8.3%`), CĐ3 `89.65 m` (`-10.6%`, `15.35 m` không tải).
      - Tự chuyển Tầng 2 băm xương toàn tấm (`0` mảng đạt `X≥500 & Y≥100`): `28 nhát` ra biên `Y0 → Y1204` (`0` xâm nhập, cuốn chiếu 26/28 trước chi tiết cuối); Hành trình cắt tôn thừa `+23.63 m` (cắt `1.30 m`).
  - **Kiểm chứng (`/eus-verify` + `/browser`):** `npm test` Pass **28/28** (8 file test), `npm run build` sạch lỗi (47 modules), trình duyệt kiểm tra sạch trên cả `197.CNC` & `16617.CNC` (0 lỗi console/network, 0 từ cấm tiếng Anh, xác nhận mô phỏng cuốn chiếu, Cài đặt xưởng, `% So Sánh` không đổi và `Tôn thừa sau lấy phôi`).
- **Tồn đọng:** Chưa triển khai tách trang `.PDF` CAMduct theo loại tôn / độ dày (chờ tệp mẫu `.PDF` thật trong `tests/fixtures/pdf/`).

## 5. Mục tiêu Đợt tiếp theo
- Nhận tệp mẫu `.PDF` CAMduct thật đưa vào `tests/fixtures/pdf/` và triển khai lõi đọc + tách/gom trang `.PDF` theo loại tôn / độ dày (không trộn vật liệu) kèm Golden Test.
- Bổ sung giao diện tách trang `.PDF` CAMduct thuần Việt (chọn tường minh nhóm vật liệu/độ dày trước khi xuất `.PDF` / `.ZIP`).
