# SYNC_FOR_GEMINI — EUS-Rebuild-file-CNC

## 1. Tổng quan & Kiến trúc 3 lớp
- **Mục đích:** WebApp xử lý hậu kỳ tệp `.CNC` (máy cắt SeYoung / Bodor — lọc `G00` lặp, cây lồng phôi đa tầng, soi 4 lỗi CAMduct, Auto-Pilot tự đánh giá 8 tổ hợp cắt độc lập từng tệp khi nạp hàng loạt, 1 chế độ `Tối Ưu` so sánh công bằng với `Tệp gốc`, Tôn thừa 4 chế độ gồm `Khoanh bám biên` hình thang sạch & Bảo toàn Khung chữ L chống xẻ khe hẹp, xuất hàng loạt `.ZIP`, lưu `Cài đặt xưởng`) và tách trang `.PDF` CAMduct theo loại tôn.
- **Công nghệ & Deploy:** Vite 6 + React 18 (JS) + Vitest 3 + JSZip (`base: './'`), tự động test/build/deploy lên GitHub Pages qua `.github/workflows/deploy.yml` khi push nhánh `main`.
- **Preview Online (GitHub Pages):** `https://eusteel.github.io/EUS-Rebuild-file-CNC/`
- **Kiến trúc 3 lớp:**
  - `src/core/`: Lõi xử lý thuần JS, không phụ thuộc DOM/React để chạy unit test độc lập.
  - `src/services/`: Dịch vụ đọc/xuất `.CNC`, đóng gói `.ZIP` hàng loạt (`fileService.js`), lưu/đọc `Cài đặt xưởng` vào `localStorage` (`settingsService.js`), và tách `.PDF` ở đợt sau.
  - `src/components/` + `src/App.jsx`: Giao diện 3 cột nền tối **100% thuần Việt** (`Danh sách tấm` thu gọn + cảnh báo vàng cam `⚠ Không AT` + phím mũi tên `↑↓←→` | `Bản vẽ 2D + Mô phỏng` không popup | `Bảng thông số` 2 dòng so sánh + 4 chế độ tôn thừa + 2 chế độ lỗ `Trước`/`Sau`) + hộp thoại `Cài đặt xưởng`.

## 2. Bản đồ file lõi
- `AGENTS.md` — Quy chuẩn chung EUS Web App và Phần B khóa đủ 9 rào chắn đến Lát 3C-3.
- `package.json`, `vite.config.js`, `.github/workflows/deploy.yml` — Cấu hình Vite (`base: './'`), Vitest, JSZip và CI/CD GitHub Pages.
- `src/core/cncConstants.js`, `src/core/index.js` — Hằng số rào chắn (`CNC_GUARDRAILS`: `CUT_MODES` 1 chế độ `optimal`, `HOLE_CUT_MODES` 2 chế độ `before`/`after`, `AUTO_PILOT_DEFAULTS`: `UNSAFE_MIN_EXTRA_GAIN_PCT=3`, `TIE_BREAK_MM=10`, `TIE_BREAK_RATIO=0.0005`, `REMNANT_MODES` 4 chế độ `off`/`rect_only`/`contour_extend`/`smart`, `REMNANT_DEFAULTS`: `MODE='smart'`, `MIN_SHORT_EDGE_MM=100`, `MIN_LONG_EDGE_MM=500`, `MIN_RELIEF_CORRIDOR_WIDTH_MM=30`, `MIN_TOP_MEAT_MM=30`, `BEVEL_EXTEND_MIN_GAIN_MM2=25000`, `TOP_FRAME_PITCH_DEFAULT_MM=1500`, `RELIEF_PART_STANDOFF_MM=0.4`) và `formatSeYoungCoord`.
- `src/core/cncParser.js`, `src/core/cncGenerator.js` — Parser lọc sạch dòng `G00` trùng tọa độ lặp liền nhau + Generator chuẩn SeYoung (`1` thập phân, không `-0.0`, kết thúc `T02 -> M03`, `CRLF`).
- `src/core/sheetValidator.js` — Bounding box gồm cung `G02/G03`, cây lồng phôi chẵn-lẻ đa tầng (`Cấp 0 -> 1 -> 2 -> 3`, `nestedParts`), ngoại lệ đường chia dấu ngã (`internal_divider`) chạm biên 2 đầu `<= 1 mm` mọi hướng, `findPartAtPoint` bắt cả phôi Cấp 2, và Bộ soi 4 lỗi CAMduct.
- `src/core/ripCutAdjuster.js` — Bù đường cắt đứt cuối tấm trọn vẹn (`buildFullRipCutContour`) theo khổ thực `1205 mm`, lùi mép Y `2 mm`, cắt lố `1 mm`, khóa `Y >= 0`.
- `src/core/remnantOptimizer.js` — 4 chế độ (`off` / `rect_only` / `contour_extend` / `smart`): bản đồ trống chẵn-lẻ + Opening đĩa Euclidean, mở rộng hình chữ nhật tiếp giáp cạnh vát thành hình thang vuông/đa giác lồi sạch (`extendRectanglesAlongBevels`, tự khép khe dải mỏng `<= 12 mm` tới mảng kề), khử trùng chính xác biên chung (`deduplicateSharedBoundarySegments` giữ nguyên 100% đoạn nối thừa), đường chéo sạch, `Tôn thừa trong lỗ` (`0 mm` cắt), Bảo toàn Khung chữ L kèm chặn tuyệt đối xẻ chui khe hẹp `< 30 mm` & thịt tôn mép trên `< 30 mm` (`isCorridorClearForRelief`), khóa `preserveDirection: true` + tách chuỗi chữ U chống đục mồi ngoài khổ tôn.
- `src/core/pathOptimizer.js` — Bộ tối ưu 1 chế độ `Tối Ưu` + `autoPilotOptimizeSheet` đánh giá nhanh đủ 8 tổ hợp `An Toàn × Lỗ (Trước/Sau) × Cắt nối cầu` (tối ưu tốc độ 5–6×, `~1.7s` cho 10 tệp), quy tắc hòa `<= max(10 mm, 0.05%)` ưu tiên ít `pierceCount` hơn, chỉ tự tắt `Cắt An Toàn` khi giảm thêm `>= 3%`, tự bật `Gap giữ phôi` khi tấm có `>= 1` phôi nhỏ.
- `src/services/fileService.js`, `src/services/settingsService.js` — I/O `.CNC`/`.ZIP` và lưu/đọc `Cài đặt xưởng` (gồm `autoPilotUnsafeMinGainPct` mặc định `3%`, khóa `[0, 30]`).
- `src/App.jsx`, `src/App.css`, `src/components/{SheetListPanel,CadCanvasPanel,ParametersPanel,WorkshopSettingsModal}.jsx` — Cấu hình độc lập theo từng tệp (`sheetConfigsById`), hàng đợi Auto-Pilot cuốn chiếu không chặn giao diện (tự chạy nốt khi xuất `.ZIP`), cảnh báo vàng cam `⚠ Không AT` trên `Danh sách tấm`, 4 nút tôn thừa thuần Việt, hiển thị mảng `Bám biên #k` trên 2D & `Tôn thừa sau lấy phôi`.
- `tests/fixtures/cnc/` — 10 tệp mẫu thật (`641`, `252`, `290`, `292`, `304`, `572`, `391`, `392`, `197`, `16617`).
- `tests/core/*.test.js`, `tests/services/*.test.js` — Bộ 8 file Unit & Golden Test Vitest (**41/41 pass**).

## 3. Rào chắn bất biến
- **Hệ trục thực tế máy Bodor:** Gốc `(X=0, Y=0)` tiến `X: 0 -> X_max`, kết thúc trực tiếp `M03`, cấm cắt ngược; **cấm đục mồi ngoài khổ tôn (`Y > maxY`)** bằng `preserveDirection: true` hướng từ trong tấm ra biên ngoài.
- **Chuẩn tọa độ SeYoung & lọc `G00` lặp:** Đúng **1 chữ số thập phân** (không `-0.0`), `CRLF`, lọc sạch `G00` lặp liền nhau.
- **Đường cắt đứt cuối tấm luôn trọn vẹn:** Tuyệt đối không cắt ngắn hay xóa khi trùng mảng tôn thừa.
- **Cây lồng phôi đa tầng & Đường chia dấu ngã:** Cắt phôi Cấp 2 trước lỗ Cấp 1; đường chia chạm biên 2 đầu `<= 1 mm` mọi hướng không báo lỗi và luôn cắt trước khung ngoài; soi đủ 4 lỗi CAMduct.
- **Auto-Pilot 8 tổ hợp & 2 chế độ lỗ (`Trước` | `Sau`):** Nạp tệp mặc định chạy `Tối Ưu` + Tôn thừa `4. Thông minh`, tự bật `Gap` khi có `>= 1` phôi nhỏ (`X <= 50` hoặc 2 chiều `<= 200`); hòa `<= max(10 mm, 0.05%)` ưu tiên ít điểm bắt đầu hơn (tận dụng `Cắt nối cầu`); chỉ tự tắt `Cắt An Toàn` khi giảm thêm `>= ngưỡng Cài đặt xưởng` (`3%`); tệp tắt `Cắt An Toàn` (tự động hoặc thủ công) luôn đổi thẻ vàng cam + huy hiệu `⚠ Không AT`.
- **Tôn thừa 4 chế độ & Chống xẻ khe hẹp:** `1. Tắt` | `2. Chỉ khoanh chữ nhật` | `3. Khoanh bám biên` | `4. Thông minh`; chỉ quét `0..ripCutX`, khe phôi `>= 4 mm`, ngưỡng `100×500 mm`; `Khoanh bám biên` mở rộng hình thang vuông/chéo sạch (0 răng cưa), khử trùng chính xác biên chung nhưng giữ nguyên đoạn nối thừa; Khung chữ L giữ liền `X=0`/`Y=0`, lùi mép `0.4 mm`, cấm xẻ khe `< 30 mm` hoặc thịt tôn mép trên `< 30 mm`, bảo vệ tấm lưới `>= 70%` phôi nhỏ.
- **So sánh công bằng & `hasChanges` + 100% thuần Việt:** Cộng cùng `remnantPlan` vào cả 2 dòng `Tệp gốc` & `Tối Ưu`; chỉnh tay 1 tấm về lại `Tệp gốc` + tắt tôn thừa/Gap/nối cầu thì `hasChanges = false` (nút Tải tự mờ); 0 thuật ngữ tiếng Anh / 0 chuỗi `"500 mm"` / `"băm xương"` trên UI.

## 4. Trạng thái các Đợt
- **Đợt 0–3C-2 (Hoàn thành):** Khung 3 lớp, Parser/Generator SeYoung + lọc `G00` lặp, cây lồng phôi đa tầng & đường chia dấu ngã, 1 chế độ `Tối Ưu`, đại tu `remnantOptimizer.js` & Bảo toàn Khung chữ L, điều hướng phím `↑↓←→`.
- **Lát 3C-3 (Hoàn thành — vừa verify & đẩy lên `main`):**
  - Thêm `autoPilotOptimizeSheet` (`pathOptimizer.js`) đánh giá nhanh 8 tổ hợp (`~1.7s`/10 tệp), luật hòa `<= max(10 mm, 0.05%)` ưu tiên ít đục mồi, ngưỡng tắt `Cắt An Toàn` `3%` cấu hình được trong `Cài đặt xưởng`, bỏ chế độ lỗ `Thông minh` (còn `Trước` | `Sau`), lưu cấu hình độc lập theo từng tệp (`sheetConfigsById`), hàng đợi Auto-Pilot cuốn chiếu không chặn UI, thẻ vàng cam + huy hiệu `⚠ Không AT` trên `SheetListPanel.jsx`.
  - Nâng cấp `remnantOptimizer.js` & UI lên 4 chế độ thuần Việt (`1. Tắt` | `2. Chỉ khoanh chữ nhật` | `3. Khoanh bám biên` | `4. Thông minh` mặc định), thêm mở rộng bám biên sạch hình thang vuông (`extendRectanglesAlongBevels`), khử trùng biên chung giữ nguyên đoạn nối (`deduplicateSharedBoundarySegments`), và chặn xẻ khe hẹp `< 30 mm` / thịt tôn mép trên `< 30 mm` (`isCorridorClearForRelief`).
  - **Số liệu Golden Test Lát 3C-3 (10 tệp mẫu thật, `0` va chạm, `0` đục mồi ngoài khổ):**
    - `641.CNC`: Auto-Pilot chọn `AT Bật / Lỗ Trước / Nối cầu Tắt / Gap Tắt`; tôn thừa `Bám biên` & `Thông minh` mở rộng `#1` (`0.773 m²`) và `#3` (`0.245 m²`) thành hình thang vuông sạch (`clr=4.1 mm`), tổng diện tích tăng **`1.255 → 1.344 m²`** đồng thời khử trùng `[1622.1..2430.6]` tại `Y=1065.7` (giữ nguyên đoạn nối `[2430.6..2497.2]`) giúp tổng cắt giảm **`6693.6 → 6291.9 mm` (`-401.7 mm`)**, **`0` nhát xẻ khe hẹp** tại `X ≈ 3645`.
    - `304.CNC` & `290.CNC`: Auto-Pilot giữ `Cắt An Toàn` và tận dụng luật hòa bật `Cắt nối cầu` giảm đục mồi; `290.CNC` giữ `2.833 m²` (4 `Tôn thừa trong lỗ` `0 mm` cắt); `304.CNC` giữ Phương án A + 6 nhát xẻ Khung chữ L.
    - `252.CNC`: `Chỉ khoanh chữ nhật` giữ 2 chữ nhật (`0.432 m²`); `Khoanh bám biên` & `Thông minh` cắt 1 đường chéo sạch (`0.719 m²`, `clr=4.06 mm`), giữ `Cắt An Toàn`.
    - `292.CNC`, `572.CNC`, `391.CNC`, `392.CNC`: Auto-Pilot tự tắt `Cắt An Toàn` vì giảm thêm `>= 3%` (`3.11%`, `5.67%`, `14.02%`, `21.57%`) và hiện thẻ vàng cam `⚠ Không AT`; tự bật `Gap` trên `391` (`84` phôi) & `392` (`38` phôi).
    - `16617.CNC`: chặn sạch 3 nhát xẻ chui khe `4 mm`, còn 2 nhát xẻ mảng đặc rộng thật sự (`0` xâm nhập).
  - **Kiểm chứng (`/eus-verify`):** `npm test` Pass **41/41** (8 file test, `15.53s`), `npm run build` sạch lỗi (`47 modules`, `2.13s`), `rg` UI sạch 100% chuỗi thuần Việt.
- **Tồn đọng:** Chưa triển khai tách trang `.PDF` CAMduct (chờ tệp mẫu `.PDF`).

## 5. Mục tiêu Đợt tiếp theo
- Kiểm thử thực tế trên Preview Online (`https://eusteel.github.io/EUS-Rebuild-file-CNC/`) với các lô 10–20 tệp `.CNC` sản xuất mới tại xưởng (đặc biệt `641.CNC`).
- Triển khai lõi + giao diện tách trang `.PDF` CAMduct theo loại tôn / độ dày khi có tệp mẫu `.PDF` thật trong `tests/fixtures/pdf/`.
