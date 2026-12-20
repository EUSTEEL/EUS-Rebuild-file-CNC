# SYNC_FOR_GEMINI — EUS-Rebuild-file-CNC

## 1. Tổng quan & Kiến trúc 3 lớp
- **Mục đích:** WebApp xử lý hậu kỳ tệp `.CNC` (máy cắt SeYoung / Bodor — lọc `G00` lặp, cây lồng phôi đa tầng, soi 4 lỗi CAMduct, tự động đánh giá 8 tổ hợp cắt sau khi ghép tôn thừa cuốn chiếu độc lập từng tệp, 1 chế độ `Tối Ưu` so sánh công bằng với `Tệp gốc`, Tôn thừa 4 chế độ gồm `Khoanh bám biên` sạch, `Cầu nối kiêm chẻ xương` & Bảo toàn Khung chữ L chống khe hẹp 3 lớp, xuất `.ZIP` hàng loạt, lưu `Cài đặt xưởng`) và tách trang `.PDF` CAMduct theo loại tôn.
- **Công nghệ & Deploy:** Vite 6 + React 18 (JS) + Vitest 3 + JSZip (`base: './'`), tự động test/build/deploy lên GitHub Pages qua `.github/workflows/deploy.yml` khi push nhánh `main`.
- **Preview Online (GitHub Pages):** `https://eusteel.github.io/EUS-Rebuild-file-CNC/`
- **Kiến trúc 3 lớp:**
  - `src/core/`: Lõi xử lý thuần JS, không phụ thuộc DOM/React để chạy unit test độc lập.
  - `src/services/`: Dịch vụ đọc/xuất `.CNC`, đóng gói `.ZIP` hàng loạt (`fileService.js`), lưu/đọc `Cài đặt xưởng` vào `localStorage` (`settingsService.js`), và tách `.PDF` ở đợt sau.
  - `src/components/` + `src/App.jsx`: Giao diện 3 cột nền tối **100% thuần Việt** (`Danh sách tấm` thu gọn + cảnh báo vàng cam `⚠ Không AT` + phím mũi tên `↑↓←→` | `Bản vẽ 2D + Mô phỏng` không popup, tô màu phẳng biên lỗ thực tế cho lỗ trống | `Bảng thông số` 2 dòng so sánh + 4 chế độ tôn thừa + 2 chế độ lỗ `Trước`/`Sau`) + hộp thoại `Cài đặt xưởng`.

## 2. Bản đồ file lõi
- `AGENTS.md` — Quy chuẩn chung EUS Web App và Phần B khóa đủ 9 rào chắn đến Lát 3C-4.
- `package.json`, `vite.config.js`, `.github/workflows/deploy.yml` — Cấu hình Vite (`base: './'`), Vitest, JSZip và CI/CD GitHub Pages.
- `src/core/cncConstants.js`, `src/core/index.js` — Hằng số rào chắn (`CNC_GUARDRAILS`: `CUT_MODES` 1 chế độ `optimal`, `HOLE_CUT_MODES` `before`/`after`, `AUTO_PILOT_DEFAULTS`: `UNSAFE_MIN_EXTRA_GAIN_PCT=3`, `PIERCE_WEIGHT_MM=120`, `TIE_BREAK_MM=10`, `TIE_BREAK_RATIO=0.0005`, `BRIDGE_CUT_DEFAULTS`: `MAX_DISTANCE_MM=25`, `REMNANT_CLEARANCE_MM=1.0`, `SKELETON_BRIDGE_MAX_DISTANCE_MM=300` `[25..600]`, `REMNANT_MODES` 4 chế độ `off`/`rect_only`/`contour_extend`/`smart`, `REMNANT_DEFAULTS`: `MIN_SHORT_EDGE_MM=100`, `MIN_LONG_EDGE_MM=500`, `HEAVY_POCKET_MIN_AREA_MM2=150000` `0.15 m²`, `MIN_RELIEF_CORRIDOR_WIDTH_MM=30`, `RELIEF_SIDE_WALL_MIN_CLEARANCE_MM=10`, `CONTOUR_EXTEND_MIN_CORNER_AREA_MM2=120000`, bỏ hẳn `TOP_FRAME_PITCH_*`) và export `computeTier1RemnantPlan`, `finalizeTier2RemnantPlan`.
- `src/core/cncParser.js`, `src/core/cncGenerator.js` — Parser lọc sạch `G00` trùng tọa độ lặp liền nhau + Generator chuẩn SeYoung (`1` thập phân, không `-0.0`, kết thúc `T02 -> M03`, `CRLF`).
- `src/core/sheetValidator.js` — Bounding box gồm cung `G02/G03`, cây lồng phôi chẵn-lẻ đa tầng (`Cấp 0 -> 1 -> 2 -> 3`), ngoại lệ đường chia dấu ngã (`internal_divider`) chạm biên 2 đầu `<= 1 mm` mọi hướng, `findPartAtPoint` bắt cả phôi Cấp 2, và Bộ soi 4 lỗi CAMduct.
- `src/core/ripCutAdjuster.js` — Bù đường cắt đứt cuối tấm trọn vẹn (`buildFullRipCutContour`) theo khổ thực `1205 mm`, lùi mép Y `2 mm`, cắt lố `1 mm`, khóa `Y >= 0`.
- `src/core/remnantOptimizer.js` — Tách 2 pha `computeTier1RemnantPlan` (Scanline rasterize siêu tốc + cache `_reliefByPocketId` theo `pocket.id`) → `finalizeTier2RemnantPlan`; `Khoanh bám biên` sạch gồm góc nhọn biên Dưới giữa tấm dừng ở `Y = 4.0 mm` giữ liền khung dưới (`280.CNC`) và góc dưới-trái `>= 0.12 m²` (`288.CNC`); `Tôn thừa trong lỗ` chỉ giữ lỗ trống hoàn toàn (`children.length === 0`) kèm biên `contour`/`points` thực tế; xóa hẳn `top_frame_split`; nâng ngưỡng mảng đặc nặng `>= 0.15 m²`; khóa chống khe hẹp 3 lớp (Lớp 1 post-keep Opening `R = 50 mm`, Lớp 2 cấm đục mồi `p1` trong khe `< 30 mm`, Lớp 3 quét toàn thân `>= 30 mm` + cấm bám tường `< 10 mm` khi đối diện `< 50 mm` tính cả phôi & tôn thừa).
- `src/core/pathOptimizer.js` — Khóa thứ tự: tính Tầng 1 TRƯỚC rồi nạp toàn bộ đa giác tôn thừa vào `buildBridgeSceneGeometry` & `isBridgeSegmentSafe` (cấm tuyệt đối cầu nối cắt đè hoặc chạm `< 1.0 mm` vào tôn thừa); bộ máy `planAndApplySkeletonBridges` (`Cầu nối kiêm chẻ xương <= 300 mm`, kiểm định BFS chẻ đôi mảng thật cân đối `<= 75%` & `< 0.15 m²`, sắp xếp MRV tránh tranh phôi đích, đồng nhất khóa Gap cho cả cầu thường lẫn cầu chẻ xương, kiểm tra an toàn điểm đục mồi trong khổ tôn + cách tôn thừa `>= 1.0 mm` + thoáng `>= 30 mm`, cache cặp hình học theo `pocket.id`); `autoPilotOptimizeSheet` chấm điểm 8 tổ hợp theo **tổng quãng đường thực tế SAU KHI ghép tôn thừa cuốn chiếu** + trọng số `120 mm`/mồi.
- `src/services/fileService.js`, `src/services/settingsService.js` — I/O `.CNC`/`.ZIP` và lưu/đọc `Cài đặt xưởng` (bỏ `topFramePitchMm`, thêm `skeletonBridgeMaxDistanceMm` mặc định `300 mm` clamp `[25, 600]`).
- `src/App.jsx`, `src/components/{SheetListPanel,CadCanvasPanel,ParametersPanel,WorkshopSettingsModal}.jsx` — Pipeline `tier1RemnantPlan` dùng chung tránh tính lặp; xóa ô `Nhịp chia khung trên`, thêm ô `Tầm với Cầu nối kiêm chẻ xương (mm)`; hiển thị số cầu chẻ xương bên cạnh nhát xẻ Khung chữ L; bỏ khung nét đứt `Tôn thừa trong lỗ`, tô màu phẳng chính xác theo biên lỗ thực tế; sửa màu mô phỏng `remnant_cut`/`remnant_split`/`frame_relief`.
- `tests/fixtures/cnc/` — 17 tệp mẫu thật (`273`, `276`, `277`, `279`, `280`, `288`, `289`, `641`, `252`, `290`, `292`, `304`, `572`, `391`, `392`, `197`, `16617`).
- `tests/core/*.test.js`, `tests/services/*.test.js` — Bộ 9 file Unit & Golden Test Vitest gồm `slice3c4Regression.test.js` (**49/49 pass**).

## 3. Rào chắn bất biến
- **Hệ trục thực tế máy Bodor & Khóa đục mồi trong khổ tôn:** Gốc `(X=0, Y=0)` tiến `X: 0 -> X_max`, kết thúc `M03`; mọi đường cắt (tôn thừa, bám biên, xẻ khung, cầu nối) tuyệt đối không đục mồi ngoài khổ tôn chuẩn (`X < 0`, `Y < 0`, `Y > maxY`) khi khóa `clampX/YToZero = true`.
- **Chuẩn SeYoung & Cắt đứt cuối tấm trọn vẹn:** Đúng `1` thập phân, không `-0.0`, `CRLF`, lọc `G00` lặp; đường cắt đứt cuối tấm luôn cắt trọn vẹn theo khổ tôn thực tế.
- **Khóa thứ tự Tầng 1 trước cầu nối & Đồng nhất quy tắc Gap:** Luôn tính Tôn thừa giữ lại Tầng 1 TRƯỚC rồi nạp vào `isBridgeSegmentSafe` cấm mọi cầu nối cắt đè hoặc chạm `< 1.0 mm` vào tôn thừa; phôi có `Gap giữ phôi` bị bỏ qua ở **CẢ** cầu nối thường lẫn `Cầu nối kiêm chẻ xương`, tuyệt đối không tái neo contour đã mở Gap.
- **Bỏ `top_frame_split`, Cầu nối kiêm chẻ xương & Khóa khe hẹp 3 lớp:** Ngưỡng mảng đặc nặng `>= 0.15 m²`; ưu tiên 1 đường `Cầu nối kiêm chẻ xương` (`<= 300 mm`, BFS chẻ đôi mảng thật cân đối `<= 75%` & `< 0.15 m²`, điểm mồi thoáng `>= 30 mm`); chỉ xẻ Khung chữ L độc lập (giữ liền `X=0` & `Y=0`) khi không nối cầu qua được, đạt đủ 3 lớp chống khe hẹp (`>= 30 mm` tại đầu mồi & dọc toàn thân nhát xẻ tính cả tôn thừa).
- **`Khoanh bám biên` sạch & `Tôn thừa trong lỗ`:** Mở rộng hình thang vuông sạch ở cả góc nhọn biên Dưới giữa tấm (dừng `Y = 4.0 mm` giữ liền khung dưới) và góc dưới-trái (`>= 0.12 m²`); `Tôn thừa trong lỗ` chỉ giữ lỗ trống hoàn toàn (bỏ mọi lỗ có phôi Cấp 2) và tô màu phẳng chính xác theo biên lỗ (bỏ khung nét đứt).
- **Auto-Pilot 8 tổ hợp sau ghép tôn thừa & 100% thuần Việt:** Chấm 8 tổ hợp trên tổng quãng đường thực tế SAU KHI ghép tôn thừa cuốn chiếu + trọng số `120 mm`/mồi; chỉ tự tắt `Cắt An Toàn` khi giảm thêm `>= 3%` (hiện thẻ vàng cam `⚠ Không AT`); 0 thuật ngữ tiếng Anh hay chuỗi `Nhịp chia khung trên` trên giao diện.

## 4. Trạng thái các Đợt
- **Đợt 0–3C-3 (Hoàn thành):** Khung 3 lớp, SeYoung parser/generator, cây lồng phôi đa tầng & đường chia dấu ngã, Auto-Pilot 8 tổ hợp, 4 chế độ tôn thừa thuần Việt, `Khoanh bám biên` sạch, khử trùng biên chung giữ đoạn nối, thẻ vàng cam `⚠ Không AT`, điều hướng phím `↑↓←→`.
- **Lát 3C-4 (Hoàn thành — đã TDD, verify & đẩy lên `main`):**
  - Khóa thứ tự Tầng 1 trước cầu nối + cấm đè/chạm `< 1.0 mm` vào tôn thừa; sửa Auto-Pilot chấm điểm 8 tổ hợp sau khi ghép tôn thừa cuốn chiếu + `120 mm`/mồi; tối ưu Scanline `buildOuterFreeMap` + cache `_reliefByPocketId` & cặp cầu chẻ xương theo `pocket.id`.
  - Xóa hẳn `top_frame_split` & ô `Nhịp chia khung trên`; nâng ngưỡng mảng đặc nặng lên `>= 0.15 m²`; triển khai `Cầu nối kiêm chẻ xương` (`<= 300 mm`, tùy chỉnh `[25..600]` trong `Cài đặt xưởng`) có kiểm định BFS chẻ đôi mảng thật, MRV tránh tranh phôi đích, đồng nhất khóa Gap và kiểm tra điểm đục mồi thoáng `>= 30 mm`.
  - Siết khóa chống khe hẹp 3 lớp (post-keep Opening `R = 50 mm`, cấm đục mồi khe `< 30 mm`, quét toàn thân nhát xẻ `>= 30 mm` tính cả đa giác tôn thừa).
  - Vá `Khoanh bám biên` (`280.CNC` dừng `Y = 4.0 mm`, `288.CNC` góc dưới-trái `>= 0.12 m²`) và `Tôn thừa trong lỗ` (chỉ lỗ trống hoàn toàn, tô màu phẳng chính xác biên lỗ, bỏ khung nét đứt).
  - **Số liệu Golden Test Lát 3C-4 (17 tệp mẫu thật, 0 va chạm phôi/tôn thừa, 0 đục mồi ngoài khổ):**
    - `273.CNC`: `AT Bật | Lỗ Trước | 6 cầu (0 chạm tôn thừa) | 2 tôn thừa (0.20 m²) | 1 xẻ khung | 59.92 → 56.39 m (-5.9%) | 20 → 14 điểm`.
    - `276.CNC`: `AT Bật | Lỗ Trước | 1 tôn thừa (0.22 m²) | 2 xẻ khung Trên thoáng (0 đục mồi khe 4 mm đáy) | 49.72 → 44.32 m (-10.9%)`.
    - `277.CNC`: `AT Bật | Lỗ Trước | 4 cầu | 4 tôn thừa (1.35 m²) | 0 xẻ khung (diệt sạch nhát 2.84 m chui khe 4 mm) | 57.59 → 53.81 m (-6.6%)`.
    - `279.CNC`: `AT Bật | Lỗ Trước | 3 cầu (1 cầu chẻ xương) | 1 tôn thừa (0.17 m²) | 1 xẻ khung Trên (0 xẻ đáy) | 26.37 → 22.23 m (-15.7%) | 10 → 7 điểm`.
    - `280.CNC`: `AT Bật | Lỗ Trước | 2 cầu | 3 tôn thừa (0.84 m², hình thang biên Dưới 0.34 m² dừng Y=4.0 mm) | 0 xẻ khung | 51.07 → 45.85 m (-10.2%)`.
    - `288.CNC`: `AT Bật | Lỗ Trước | 5 cầu (2 cầu chẻ xương) | 3 tôn thừa (0.98 m², góc dưới-trái 0.19 m²) | 0 xẻ khung | 52.38 → 50.31 m (-3.9%) | 16 → 11 điểm`.
    - `289.CNC` & `290.CNC`: `289` về `0` lỗ trống (bỏ 2 lỗ có phôi Cấp 2), `59.95 → 57.10 m (-4.8%)`; `290` giữ đúng `2` lỗ trái trống hoàn toàn (`2.43 m²`), `68.05 → 64.89 m (-4.7%)`.
    - 10 tệp cũ giữ ổn định: `641` (`-5.1%`, 3 cầu, 0 xẻ), `252` (`-9.3%`, đường chéo `0.72 m²`), `304` (`-2.4%`, 3 cầu, 6 xẻ chữ L), `292/572/391/392` tự tắt AT (`-16.7% / -22.3% / -17.0% / -19.4%`, `292` về 0 xẻ, `391` còn 1 xẻ), `197` (`-5.9%`), `16617` (`-10.9%`, 0 xẻ).
  - **Kiểm chứng (`/eus-verify`):** `npm test` Pass **49/49** (9 file test, `18.58s`; 17 tệp Auto-Pilot + So sánh chỉ `9.39s`), `npm run build` sạch lỗi (`47 modules`, `2.29s`), `rg` UI sạch 100% chuỗi thuần Việt & 0 vết tích `topFramePitch`.
- **Tồn đọng:** Chưa triển khai tách trang `.PDF` CAMduct (chờ tệp mẫu `.PDF`).

## 5. Mục tiêu Đợt tiếp theo
- Kiểm thử thực tế trên Preview Online (`https://eusteel.github.io/EUS-Rebuild-file-CNC/`) với 7 tệp mẫu mới (`273`, `276`, `277`, `279`, `280`, `288`, `289.CNC`) và các lô sản xuất 15–20 tấm tại xưởng.
- Triển khai lõi + giao diện tách trang `.PDF` CAMduct theo loại tôn / độ dày khi có tệp mẫu `.PDF` thật trong `tests/fixtures/pdf/`.
