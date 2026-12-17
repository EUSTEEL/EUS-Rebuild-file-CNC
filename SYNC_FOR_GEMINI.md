# SYNC_FOR_GEMINI — EUS-Rebuild-file-CNC

## 1. Tổng quan & Kiến trúc 3 lớp
- **Mục đích:** WebApp xử lý hậu kỳ tệp `.CNC` (máy cắt SeYoung / Bodor — lọc `G00` lặp, cây lồng phôi đa tầng, soi 4 lỗi CAMduct, 1 chế độ `Tối Ưu` duy nhất so sánh công bằng với `Tệp gốc`, Tôn thừa 3 dạng & Bảo toàn Khung chữ L, xuất hàng loạt `.ZIP`, lưu `Cài đặt xưởng`) và tách trang `.PDF` CAMduct theo loại tôn.
- **Công nghệ & Deploy:** Vite 6 + React 18 (JS) + Vitest 3 + JSZip (`base: './'`), tự động test/build/deploy lên GitHub Pages qua `.github/workflows/deploy.yml` khi push nhánh `main`.
- **Preview Online (GitHub Pages):** `https://eusteel.github.io/EUS-Rebuild-file-CNC/`
- **Kiến trúc 3 lớp:**
  - `src/core/`: Lõi xử lý thuần JS, không phụ thuộc DOM/React để chạy unit test độc lập.
  - `src/services/`: Dịch vụ đọc/xuất `.CNC`, đóng gói `.ZIP` hàng loạt (`fileService.js`), lưu/đọc `Cài đặt xưởng` vào `localStorage` (`settingsService.js`), và tách `.PDF` ở đợt sau.
  - `src/components/` + `src/App.jsx`: Giao diện 3 cột nền tối **100% thuần Việt** (`Danh sách tấm` thu gọn + phím mũi tên `↑↓←→` | `Bản vẽ 2D + Mô phỏng` không popup | `Bảng thông số` 2 dòng so sánh + 3 chế độ tôn thừa) + hộp thoại `Cài đặt xưởng`.

## 2. Bản đồ file lõi
- `AGENTS.md` — Quy chuẩn chung EUS Web App và Phần B khóa đủ 9 rào chắn đến Lát 3C-2.
- `package.json`, `vite.config.js`, `.github/workflows/deploy.yml` — Cấu hình Vite (`base: './'`), Vitest, JSZip và CI/CD GitHub Pages.
- `src/core/cncConstants.js`, `src/core/index.js` — Hằng số rào chắn (`CNC_GUARDRAILS`: `CUT_MODES` 1 chế độ `optimal`, `HOLE_CUT_MODES`, `REMNANT_MODES` 3 chế độ `off`/`smart`/`remnant_only`, `REMNANT_DEFAULTS`: `MIN_SHORT_EDGE_MM=100`, `MIN_LONG_EDGE_MM=500`, `TOP_FRAME_PITCH_DEFAULT_MM=1500`, `RELIEF_PART_STANDOFF_MM=0.4`, `MIN_RELIEF_CUT_MM=30`, `SMALL_GRID_PART_RATIO=0.7`, `RIP_CUT_DEFAULTS`: `EDGE_SEEK_OFFSET_X_MM=2`, `CLAMP_X_TO_ZERO=true`) và `formatSeYoungCoord`.
- `src/core/cncParser.js`, `src/core/cncGenerator.js` — Parser lọc sạch dòng `G00` trùng tọa độ lặp liền nhau (`duplicateG00RemovedCount`) + Generator chuẩn SeYoung (`1` thập phân, không `-0.0`, kết thúc `T02 -> M03`, `CRLF`).
- `src/core/sheetValidator.js` — Bounding box gồm cung `G02/G03`, cảnh báo khổ Y/X, cây lồng phôi chẵn-lẻ đa tầng (`Cấp 0 -> 1 -> 2 -> 3`, `nestedParts`), ngoại lệ đường chia dấu ngã (`internal_divider`) chạm biên 2 đầu `<= 1 mm` mọi hướng, `findPartAtPoint` bắt cả phôi Cấp 2, và Bộ soi 4 lỗi CAMduct.
- `src/core/ripCutAdjuster.js` — Bù đường cắt đứt cuối tấm theo khổ tôn thực (`1205 mm`), lùi mép Y (`2 mm`), cắt lố (`1 mm`), khóa `Y >= 0`, luôn cắt trọn vẹn (`buildFullRipCutContour`).
- `src/core/remnantOptimizer.js` — Lõi đại tu Lát 3C-2: bản đồ trống chẵn-lẻ + Morphological Opening đĩa Euclidean O(W×H) triệt gai nhọn, ngưỡng cạnh ngắn/dài (`100×500 mm`), 3 dạng tôn thừa (`Khoanh chữ nhật`, `1 đường chéo sạch`, `Tôn thừa trong lỗ 0 mm`), bảo toàn Khung chữ L (`heavy_pocket_relief`, `top_frame_split`, lùi mép `0.4 mm`, bảo vệ lưới phôi nhỏ `>= 70%`), khóa `preserveDirection: true` + tách chuỗi chữ U chống đục mồi ngoài khổ tôn.
- `src/core/pathOptimizer.js` — Bộ tối ưu tổng hợp 1 chế độ `Tối Ưu` duy nhất, chia cung `G02/G03` chuẩn `R < 180°`, chống va chạm tuyệt đối `Cắt nối cầu`, 3 chế độ cắt lỗ trổ, so sánh công bằng 2 dòng, lập lịch cuốn chiếu `scheduleSynchronizedCycle` khóa `preserveDirection` & hỗ trợ `frame_relief`.
- `src/services/fileService.js`, `src/services/settingsService.js` — I/O `.CNC`/`.ZIP` và lưu/đọc `Cài đặt xưởng` (`remnantMinShortMm`, `remnantMinLongMm`, `topFramePitchMm`, `edgeSeekOffsetX`, `clampXToZero`, tương thích ngược key cũ).
- `src/App.jsx`, `src/App.css`, `src/components/{SheetListPanel,CadCanvasPanel,ParametersPanel,WorkshopSettingsModal}.jsx` — Giao diện thuần Việt 100% (0 chuỗi `"500 mm"` / `"băm xương"`), điều hướng phím mũi tên `↑↓←→` tự cuộn cho `Danh sách tấm`, đục phôi đa tầng chẵn-lẻ trong `Tôn thừa sau lấy phôi`, kéo thả 4 cạnh khung chữ nhật trên cả 2 chế độ `smart`/`remnant_only`.
- `tests/fixtures/cnc/` — 9 tệp mẫu thật (`197`, `16617`, `252`, `290`, `292`, `304`, `572`, `391`, `392`).
- `tests/core/*.test.js`, `tests/services/*.test.js` — Bộ 8 file Unit & Golden Test Vitest (**39/39 pass**).

## 3. Rào chắn bất biến
- **Hệ trục thực tế máy Bodor:** Gốc `(X=0, Y=0)` tiến `X: 0 -> X_max`, kết thúc trực tiếp bằng `M03`, cấm cắt ngược; **cấm đục mồi ngoài khổ tôn (`Y > maxY`)** bằng khóa `preserveDirection: true` hướng từ trong tấm ra biên ngoài.
- **Chuẩn tọa độ SeYoung & lọc `G00` lặp:** Đúng **1 chữ số thập phân** (không `-0.0`), `CRLF`, lọc sạch `G00` trùng tọa độ lặp liền nhau.
- **Đường cắt đứt cuối tấm luôn trọn vẹn:** Tuyệt đối không cắt ngắn hay xóa khi trùng mảng tôn thừa.
- **Cây lồng phôi đa tầng & Đường chia dấu ngã:** Cắt phôi Cấp 2 trước lỗ Cấp 1; đường chia chạm biên 2 đầu `<= 1 mm` mọi hướng không báo lỗi và luôn cắt trước khung ngoài; soi đủ 4 lỗi CAMduct.
- **Tôn thừa 3 dạng & Bảo toàn Khung chữ L:** Chỉ quét `0..ripCutX`, cấm cắt đè 4 biên; ngưỡng cạnh ngắn `>= 100` & cạnh dài `>= 500 mm` (không cố định X/Y), khe `>= 4 mm`; chống chui góc lõm mí (Phương án A trên `304.CNC`); giữ liền 100% thanh viền Trái (`X=0`) & Dưới (`Y=0`); nhát xẻ lùi mép phôi `0.4 mm`, dài `>= 30 mm`, bảo vệ tấm lưới `>= 70%` phôi nhỏ.
- **1 chế độ `Tối Ưu` & So sánh công bằng:** 2 dòng `Tệp gốc` vs `Tối Ưu`; cộng hành trình tôn thừa/xẻ khung cuốn chiếu vào cả 2 dòng (`Tôn thừa trong lỗ` cộng `0 mm` hành trình nhưng cộng diện tích tái sử dụng); giữ riêng dòng `Hành trình cắt tôn thừa`.
- **An toàn thao tác & 100% thuần Việt:** `Gap giữ phôi` riêng từng file; nút Tải chỉ sáng khi có thay đổi (kể cả chỉnh cài đặt `X/Y/khung trên`); điều hướng phím mũi tên `Danh sách tấm`; 0 thuật ngữ tiếng Anh / 0 chuỗi `"500 mm"` / `"băm xương"` trên UI.

## 4. Trạng thái các Đợt
- **Đợt 0–3C-1 (Hoàn thành):** Khung 3 lớp, Parser/Generator SeYoung + lọc `G00` lặp, cây lồng phôi đa tầng & đường chia dấu ngã, 1 chế độ `Tối Ưu` duy nhất (chia cung `R < 180°`, nối cầu 0 va chạm, 3 chế độ lỗ), `Gap giữ phôi` riêng từng file.
- **Lát 3C-2 (Hoàn thành — chuẩn bị push lên `main`):**
  - Thêm điều hướng phím mũi tên `↑↓←→` cho `Danh sách tấm` (`App.jsx`, `SheetListPanel.jsx` tự cuộn vào tầm nhìn, tự bỏ qua khi đang nhập liệu hoặc mở `Cài đặt xưởng`).
  - Đại tu hoàn toàn `remnantOptimizer.js`: bản đồ trống chẵn-lẻ + Morphological Opening đĩa Euclidean O(W×H), 3 dạng tôn thừa (`Khoanh chữ nhật`, `1 đường chéo sạch`, `Tôn thừa trong lỗ 0 mm`), bảo toàn Khung chữ L + đủ 4 khóa kỹ thuật (chống đục mồi ngoài khổ tôn + tách chuỗi chữ U, bảo vệ tấm lưới `>= 70%` phôi nhỏ, lùi mép phôi `0.4 mm`, đồng bộ so sánh công bằng & `hasChanges`).
  - Dọn UI & `Cài đặt xưởng` sang 3 chế độ (`Tắt` / `Tự động thông minh` / `Chỉ khoanh tôn thừa`), thêm `Khóa X >= 0`, `Lùi mép X`, `Nhịp chia khung trên (1200–1500 mm)`, đục phôi đa tầng chẵn-lẻ ở chế độ `Tôn thừa sau lấy phôi`; rà soát `rg` xác nhận **0 chuỗi `"500 mm"` / `"băm xương"`** trên UI.
  - **Số liệu Golden Test Lát 3C-2 (9 tệp mẫu thật, `0` va chạm, `0` đục mồi ngoài khổ):**
    - `252.CNC`: 1 đường chéo sạch `0.719 m²` (`(0.0,196.5)→(1438.9,1204.0)`, `clr=4.07 mm`; mở khóa `X≥0` → `X=-3.0`), 2 nhát mở khung trên.
    - `290.CNC`: 3 chữ nhật ngoài (`4842×154` chia 2 đoạn, `201×528`, `199×530`) + 4 `Tôn thừa trong lỗ` (`2× 1055×700` + `2× 285×700`, `0 mm` cắt thêm), tổng **`2.833 m²`**.
    - `304.CNC` (Phương án A): 1 chữ nhật trên-phải `1889×180` (`0.34 m²`) + 6 nhát xẻ 6 mảng tam giác cong (3 Trên ra `1204.0`, 3 Dưới dừng đúng `Y=4.0` giữ liền Khung chữ L).
    - `572.CNC`: 2 chữ nhật ngang+đứng (`580×235` + `200×621`, `0.261 m²`), chuỗi chữ U tách đôi không đục mồi tại `Y=1204`.
    - `292.CNC` & `391.CNC`: 4 nhát mở khung trên gọn sạch (thay vì 30 / 55 nhát băm cũ), `0` cắt đứt `X=0`/`Y=0`.
    - `392.CNC`: lưới phôi nhỏ → `0` tôn thừa, `0` nhát xẻ, giữ nguyên 100% khung ngoài.
    - `197.CNC` & `16617.CNC`: giữ tương thích hoàn toàn, so sánh công bằng 2 dòng & kéo thả 4 cạnh đạt chuẩn.
  - **Kiểm chứng (`/eus-verify`):** `npm test` Pass **39/39** (8 file test, `13.74s`), `npm run build` sạch lỗi (`47 modules`, `2.00s`).
- **Tồn đọng:** Chưa triển khai tách trang `.PDF` CAMduct (chờ tệp mẫu `.PDF`).

## 5. Mục tiêu Đợt tiếp theo
- Kiểm thử thực tế trên Preview Online (`https://eusteel.github.io/EUS-Rebuild-file-CNC/`) với các tệp `.CNC` sản xuất mới tại xưởng.
- Triển khai lõi + giao diện tách trang `.PDF` CAMduct theo loại tôn / độ dày khi có tệp mẫu `.PDF` thật trong `tests/fixtures/pdf/`.
