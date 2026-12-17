# SYNC_FOR_GEMINI — EUS-Rebuild-file-CNC

## 1. Tổng quan & Kiến trúc 3 lớp
- **Mục đích:** WebApp xử lý hậu kỳ tệp `.CNC` (máy cắt SeYoung / Bodor — lọc `G00` lặp, cây lồng phôi đa tầng, soi 4 lỗi CAMduct, 1 chế độ `Tối Ưu` duy nhất so sánh công bằng với `Tệp gốc`, tôn thừa & băm xương 2 tầng, xuất hàng loạt `.ZIP`, lưu `Cài đặt xưởng`) và tách trang `.PDF` CAMduct theo loại tôn.
- **Công nghệ & Deploy:** Vite 6 + React 18 (JS) + Vitest 3 + JSZip (`base: './'`), tự động test/build/deploy lên GitHub Pages qua `.github/workflows/deploy.yml` khi push nhánh `main`.
- **Preview Online (GitHub Pages):** `https://eusteel.github.io/EUS-Rebuild-file-CNC/`
- **Kiến trúc 3 lớp:**
  - `src/core/`: Lõi xử lý thuần JS, không phụ thuộc DOM/React để chạy unit test độc lập.
  - `src/services/`: Dịch vụ đọc/xuất `.CNC`, đóng gói `.ZIP` hàng loạt (`fileService.js`), lưu/đọc `Cài đặt xưởng` vào `localStorage` (`settingsService.js`), và tách `.PDF` ở đợt sau.
  - `src/components/` + `src/App.jsx`: Giao diện 3 cột nền tối **100% thuần Việt** (`Danh sách tấm` thu gọn | `Bản vẽ 2D + Mô phỏng` không popup | `Bảng thông số` 2 dòng so sánh) + hộp thoại `Cài đặt xưởng`.

## 2. Bản đồ file lõi
- `AGENTS.md` — Quy chuẩn chung EUS Web App và Phần B khóa đủ 9 rào chắn đến Lát 3C-1.
- `package.json`, `vite.config.js`, `.github/workflows/deploy.yml` — Cấu hình Vite (`base: './'`), Vitest, JSZip và CI/CD GitHub Pages.
- `src/core/cncConstants.js`, `src/core/index.js` — Hằng số rào chắn (`CNC_GUARDRAILS`: `CUT_MODES` chỉ còn 1 chế độ `optimal` (`Tối Ưu`), `HOLE_CUT_MODES` (`before` / `after` / `smart`, mặc định `smart` ép trước khi `X <= 50 mm`), `SPLIT_HALF_MIN_SAVING_PER_PIERCE_MM = 150`, `MICRO_JOINT_DEFAULTS` (`X <= 50` hoặc cả 2 chiều `<= 200`), `REMNANT_DEFAULTS.MODE = 'off'`, `RIP_CUT_DEFAULTS.ALWAYS_FULL_CUT = true`) và `formatSeYoungCoord`.
- `src/core/cncParser.js`, `src/core/cncGenerator.js` — Parser lọc sạch dòng `G00` trùng tọa độ lặp liền nhau (`duplicateG00RemovedCount`) + Generator chuẩn SeYoung (`1` thập phân, không `-0.0`, kết thúc `T02 -> M03`, `CRLF`).
- `src/core/sheetValidator.js` — Bounding box gồm cung `G02/G03`, cảnh báo khổ Y/X, **cây lồng phôi chẵn-lẻ đa tầng (`Cấp 0 -> 1 -> 2 -> 3`, `nestedParts`)**, ngoại lệ **đường chia dấu ngã (`internal_divider`)** chạm biên khung cha `<= 1 mm` cả 2 đầu theo mọi hướng, `findPartAtPoint` bắt đúng cả phôi Cấp 2, và Bộ soi 4 lỗi CAMduct (`detectCamductErrors`).
- `src/core/ripCutAdjuster.js` — Bù đường cắt đứt cuối tấm theo khổ tôn thực (`1205 mm`), lùi mép Y (`2 mm`), cắt lố (`1 mm`), khóa `Y >= 0`, luôn cắt trọn vẹn (`buildFullRipCutContour`).
- `src/core/remnantOptimizer.js` — Lõi Tôn thừa & Băm xương 2 tầng (giữ nguyên ở Lát 3C-1, chờ đại tu ở **Lát 3C-2**).
- `src/core/pathOptimizer.js` — Bộ tối ưu tổng hợp 1 chế độ `Tối Ưu` duy nhất (`OPTIMIZE_MODES.OPTIMAL`), chia cung tròn `G02/G03` chuẩn `R < 180°` (`splitArcSegment`, `projectPointOntoArc`), kiểm tra va chạm hình học tuyệt đối `Cắt nối cầu` kể cả cung tròn (`isBridgeSegmentSafe`) + tái neo khe `4 mm` đánh giá delta đầu vào/ra, 3 chế độ cắt lỗ trổ (`HOLE_CUT_MODES`), xẻ nửa cột `Y` theo ngưỡng `splitHalfMinSavingPerPierceMm`, so sánh 2 dòng công bằng khi bật tôn thừa (`compareCuttingModes`), lập lịch cuốn chiếu (`scheduleSynchronizedCycle`).
- `src/services/fileService.js`, `src/services/settingsService.js` — I/O `.CNC`/`.ZIP` và lưu/đọc `Cài đặt xưởng` (`localStorage`, đã thêm `splitHalfMinSavingPerPierceMm`).
- `src/App.jsx`, `src/App.css`, `src/components/{SheetListPanel,CadCanvasPanel,ParametersPanel,WorkshopSettingsModal}.jsx` — Giao diện thuần Việt 100%, `Gap giữ phôi` riêng theo từng file, nút Tải chỉ sáng khi có thay đổi so với `Tệp gốc`, bỏ popup khi nạp tệp, bỏ checkbox "Bo cung tròn góc mượt", thu gọn `Danh sách tấm`.
- `tests/fixtures/cnc/` — 9 tệp mẫu thật (`197`, `16617`, `252`, `290`, `292`, `304`, `572`, `391`, `392`).
- `tests/core/*.test.js`, `tests/services/*.test.js` — Bộ 8 file Unit & Golden Test Vitest (**36/36 pass**).

## 3. Rào chắn bất biến
- **Hệ trục thực tế máy Bodor:** Gốc `(X=0, Y=0)` tiến `X: 0 -> X_max`, kết thúc trực tiếp bằng `M03` (bỏ `G00 X0.0 Y0.0 Z0.0`), cấm cắt ngược.
- **Chuẩn tọa độ SeYoung & lọc `G00` lặp:** Đúng **1 chữ số thập phân** (không `-0.0`), `CRLF`, lọc sạch `G00` trùng tọa độ lặp liền nhau.
- **Đường cắt đứt cuối tấm luôn trọn vẹn:** Tuyệt đối không cắt ngắn hay xóa khi trùng mảng tôn thừa.
- **Cây lồng phôi đa tầng & Đường chia dấu ngã:** Không bỏ sót phôi Cấp 2 lồng trong lỗ (`290.CNC`: `#5`, `#8`), luôn cắt phôi Cấp 2 trước lỗ Cấp 1; đường chia chạm biên 2 đầu `<= 1 mm` theo mọi hướng (`292.CNC`, `572.CNC`) không báo lỗi và luôn cắt trước khung ngoài; vẫn soi đủ 4 lỗi CAMduct.
- **1 chế độ `Tối Ưu` & So sánh công bằng:** 2 dòng `Tệp gốc` vs `Tối Ưu`; khi bật Tôn thừa/Băm xương thì cộng hành trình tôn thừa cuốn chiếu vào cả 2 dòng để tính `% So Sánh` công bằng, đồng thời giữ riêng dòng `Hành trình cắt tôn thừa`.
- **Chia cung chuẩn `R < 180°` & Chống va chạm tuyệt đối `Cắt nối cầu`:** 0% cầu cắt xuyên chi tiết/cung tròn; tái neo khe `4 mm` phải đánh giá delta không tải cả đầu vào lẫn đầu ra.
- **`Gap giữ phôi` riêng từng file & Nút Tải thông minh:** Mặc định Tắt, ngưỡng tự lọc `X <= 50 mm` hoặc 2 chiều `<= 200 mm` (tùy chỉnh trong `Cài đặt xưởng` + thủ công từng phôi); nút Tải chỉ sáng khi đầu ra khác `Tệp gốc` (kể cả khi chỉnh tay cắt đứt ở `Tệp gốc`).
- **100% giao diện thuần Việt** (dùng `Cắt nối cầu`, giữ `Gap giữ phôi`, `.CNC`, `.ZIP`); tách `.PDF` CAMduct theo loại tôn/độ dày ở đợt sau.

## 4. Trạng thái các Đợt
- **Đợt 0–3B (Hoàn thành):** Khung 3 lớp, Parser/Generator SeYoung, bù cắt đứt trọn vẹn, Bộ soi 4 lỗi CAMduct, Tôn thừa & Băm xương 2 tầng, lập lịch cuốn chiếu, `Cài đặt xưởng`, xuất `.ZIP` hàng loạt.
- **Lát 3C-1 (Hoàn thành — `96d500f` trên `main`):**
  - Lọc `G00` trùng tọa độ liền nhau trong `cncParser.js` (xác nhận trên 7/7 tệp mẫu mới).
  - Thiết kế lại `sheetValidator.js` theo TDD (Red→Green): cây lồng phôi chẵn-lẻ đa tầng (`290.CNC` đủ `8` parts gồm `#5`, `#8` Cấp 2, `13/13` contours không rớt), ngoại lệ đường chia dấu ngã chạm 2 đầu `<= 1 mm` mọi hướng (`292.CNC`: 18 đường chia → 0 lỗi; `572.CNC`: 54 đường chia ngang+dọc → 0 lỗi) và ép cắt trước khung ngoài.
  - Đại tu `pathOptimizer.js`: gộp về 1 chế độ `Tối Ưu` duy nhất, chia cung `G02/G03` chuẩn `R < 180°` (sai số biên dạng `<= 0.03 mm` trên `R2278.9` và `R707`), chống va chạm tuyệt đối `Cắt nối cầu` (**0 va chạm** trên cả 7 tệp × 2 chế độ), 2-opt O(1) delta, xẻ nửa cột `Y` theo ngưỡng `Cài đặt xưởng` (`150 mm`/điểm), 3 chế độ cắt lỗ trổ (`Trước`/`Sau`/`Thông minh`), so sánh công bằng 2 dòng khi bật tôn thừa.
  - Cập nhật `Gap giữ phôi` riêng từng file (`392.CNC`: `38/38`, `391.CNC`: `84/191`, 5 tấm lớn: `0` bắt nhầm), dọn UI 100% thuần Việt (bỏ popup khi nạp tệp, bỏ checkbox "Bo cung tròn góc mượt", thu gọn `Danh sách tấm`, nút Tải chỉ sáng khi có thay đổi kể cả chỉnh tay cắt đứt).
  - **Số liệu Golden Test Lát 3C-1 (`Cắt An Toàn = Bật`, lỗ `Thông minh`):**
    - `252.CNC`: không tải `10.19 m → 5.91 m` (`-14.8%` tổng), `0` lỗi; `290.CNC`: đủ `13/13` contours (`-4.3%`), `0` lỗi; `292.CNC`: `34.90 m → 15.62 m` (`-14.4%`), `18/18` đường chia trước khung, `0` lỗi; `304.CNC`: `10.88 m → 6.60 m` (`-10.3%`, `3` cầu sạch trên cung `R707`); `572.CNC`: `33.78 m → 16.14 m` (`-19.9%`), `54/54` đường chia trước khung, `0` lỗi; `391.CNC`: `64.38 m → 55.79 m` (`-4.3%`, `44` cầu sạch `0` va chạm, Gap `84/191`); `392.CNC`: Gap `38/38`, `11` cầu sạch `0` va chạm.
  - **Kiểm chứng (`/eus-verify`):** `npm test` Pass **36/36** (8 file test, `8.45s`), `npm run build` sạch lỗi (47 modules).
- **Tồn đọng:** Thuật toán `remnantOptimizer.js` chưa sửa (dành cho **Lát 3C-2**); chưa triển khai tách trang `.PDF` CAMduct (chờ tệp mẫu `.PDF`).

## 5. Mục tiêu Đợt tiếp theo
- **Lát 3C-2:** Kiểm định và nâng cấp thuật toán `remnantOptimizer.js` (Tôn thừa & Băm xương 2 tầng) trên cả 7 tệp mẫu thật mới (`252`, `290`, `292`, `304`, `572`, `391`, `392`).
- Triển khai lõi + giao diện tách trang `.PDF` CAMduct theo loại tôn / độ dày khi có tệp mẫu `.PDF` thật trong `tests/fixtures/pdf/`.
