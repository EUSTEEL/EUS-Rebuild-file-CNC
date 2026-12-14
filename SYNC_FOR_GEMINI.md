# SYNC_FOR_GEMINI — EUS-Rebuild-file-CNC

## 1. Tổng quan & Kiến trúc 3 lớp
- **Mục đích:** WebApp xử lý hậu kỳ tệp `.CNC` (máy cắt SeYoung / Bodor — tối ưu 3 chế độ, giữ tôn thừa / băm xương, xuất hàng loạt `.ZIP`) và tách trang `.PDF` CAMduct theo loại tôn.
- **Công nghệ & Deploy:** Vite 6 + React 18 (JS) + Vitest 3 + JSZip (`base: './'`), tự động test/build/deploy lên GitHub Pages qua `.github/workflows/deploy.yml` khi push nhánh `main`.
- **Preview Online (GitHub Pages):** `https://eusteel.github.io/EUS-Rebuild-file-CNC/`
- **Kiến trúc 3 lớp:**
  - `src/core/`: Lõi xử lý thuần JS, không phụ thuộc DOM/React để chạy unit test độc lập.
  - `src/services/`: Dịch vụ đọc/xuất tệp `.CNC`, đóng gói `.ZIP` hàng loạt nhiều tấm (và tách `.PDF` ở đợt sau).
  - `src/components/` + `src/App.jsx`: Giao diện 3 cột nền tối **100% thuần Việt** (`Danh sách tấm | Bản vẽ 2D + Mô phỏng | Bảng thông số`).

## 2. Bản đồ file lõi
- `AGENTS.md` — Quy chuẩn chung EUS Web App và đặc thù dự án (rào chắn thuần Việt + `Gap giữ phôi`; hệ trục máy Bodor & bỏ `G00 X0.0 Y0.0 Z0.0`).
- `package.json`, `vite.config.js`, `.github/workflows/deploy.yml` — Cấu hình Vite (`base: './'`), Vitest, JSZip và CI/CD GitHub Pages.
- `src/core/cncConstants.js`, `src/core/index.js` — Hằng số rào chắn kỹ thuật (`CNC_GUARDRAILS`: `CUT_MODES`, `SAFE_CUT_DEFAULT = true`, `MICRO_JOINT_DEFAULTS`, `BRIDGE_CUT_DEFAULTS`, `DEFAULT_MAX_Y_MM = 1200`, `DEFAULT_MAX_X_MM = 6100`, `RIP_CUT_DEFAULTS`, `REMNANT_MODES`, `REMNANT_DEFAULTS`) và `formatSeYoungCoord`.
- `src/core/cncParser.js`, `src/core/cncGenerator.js` — Parser & Generator chuẩn SeYoung (`G00/G01/G02/G03 R`, `T01/T10`, `T20/T02`, lọc dòng chú thích lạ, đánh lại `N00..`, kết thúc trực tiếp bằng `M03` — bỏ hẳn lệnh về gốc `G00 X0.0 Y0.0 Z0.0`, `CRLF`).
- `src/core/sheetValidator.js` — Tính bounding box chính xác gồm cả cung `G02/G03`, cảnh báo vượt khổ Y (`1200 mm`, tùy chỉnh) & chốt phụ X (`<= 6100 mm`), nhận diện bao chứa (lỗ trong / biên ngoài), đường cắt đứt cuối tấm và `findPartAtPoint`.
- `src/core/ripCutAdjuster.js` — Kéo dài 2 đầu đường cắt đứt cuối tấm bù theo khổ tôn thực (`1203–1206 mm`, mặc định `1205 mm`), lùi mép căn tấm Y (`2 mm`), cắt lố (`1 mm`) và khóa `Y >= 0`.
- `src/core/pathOptimizer.js` — Bộ tối ưu 3 chế độ chuẩn hệ trục Bodor xuất phát `(0,0)` tiến `X: 0 -> X_max`, kết thúc tại đường cắt đứt cuối tấm; hỗ trợ **Cắt An Toàn** (mặc định Bật, `X_min` không giảm), mở cắt góc cung `G02/G03`, cổ trổ/lỗ gần nhất, **Gap giữ phôi**, ghim điểm bắt đầu tùy chỉnh, và ghép trực tiếp kết quả `remnantPlan` vào chương trình tối ưu & bảng so sánh (tính `remnantPlan` 1 lần dùng chung cho cả 3 chế độ).
- `src/core/remnantOptimizer.js` — Lõi **Tôn thừa & Băm xương 3 chế độ** chỉ quét trong `[0 .. X đường cắt đứt cuối tấm] × [0 .. khổ chuẩn Y]`, khóa khe an toàn tới mọi chi tiết `>= 4 mm` (tùy chỉnh `>= 4 mm`), không vượt khổ, khử đoạn cắt trùng đồng trục, tự cắt ngắn/bỏ đoạn đường cắt đứt cuối tấm khi trùng tôn thừa giữ lại (`trimRipCutByRemnantIntervals`), hỗ trợ kéo thả khóa cạnh (`clampRemnantRectEdge`) và kiểm định khoảng cách thực (`measureMinClearanceToParts`):
  - Chế độ 1 (`rectangle`): Khoanh chữ nhật trống lớn nhất, giới hạn kích thước tối thiểu & tự chia đoạn `<= 3000 mm`.
  - Chế độ 2 (`contour_follow`): Cắt bám biên gấp khúc cách chi tiết `>= 4 mm`, tùy chọn bo góc nhẹ (`G02/G03`) & tự chia đoạn `<= 3000 mm`.
  - Chế độ 3 (`skeleton_chop`): Băm dải xương phế liệu bước mặc định `500 mm` ra mép biên, tự kích hoạt khi vùng dư `< 100 mm` hoặc bật tay theo tấm.
- `src/services/fileService.js` — Đọc nhiều tệp `.CNC`, nạp nhanh tệp mẫu (`?raw`), xuất 1 tệp `.CNC` và đóng gói xuất hàng loạt nhiều tấm `.CNC` thành `.ZIP` (`buildBatchZipBlob`, `exportBatchCncZip` dùng `jszip`).
- `src/App.jsx`, `src/App.css`, `src/components/SheetListPanel.jsx`, `src/components/CadCanvasPanel.jsx`, `src/components/ParametersPanel.jsx` — Giao diện 3 cột thuần Việt: bảng so sánh 5 cột (`So Sánh` theo % Tổng quãng đường), bảng điều khiển 3 chế độ Tôn thừa & Băm xương, hiển thị đồng bộ trên Bản vẽ 2D & **`Tôn thừa sau lấy phôi`**, kéo thả chỉnh 4 cạnh khung chữ nhật khóa an toàn `>= 4 mm`, **Đúp chuột** mở hộp thoại chỉnh nhanh chi tiết (khung bao, Gap giữ phôi, điểm bắt đầu), **Chuột phải** mở menu nhanh, và nút **Tải hàng loạt (.ZIP)**.
- `tests/fixtures/cnc/197.CNC`, `tests/fixtures/cnc/16617.CNC` — Tệp mẫu xưởng cho Golden Test.
- `tests/core/*.test.js`, `tests/services/fileService.test.js` — Bộ 7 file Unit & Golden Test Vitest.

## 3. Rào chắn bất biến
- **Hệ trục thực tế máy Bodor:** Gốc đậu đầu cắt `(X=0, Y=0)` tiến `X: 0 -> X_max`, kết thúc trực tiếp bằng `M03` (**bỏ lệnh về gốc `G00 X0.0 Y0.0 Z0.0`**). Cấm nhảy từ `(0,0)` ra `X_max` cắt ngược.
- Chuẩn tọa độ máy **SeYoung** đúng **1 chữ số thập phân** (không `-0.0`), `CRLF`.
- **Cắt An Toàn (mặc định Bật):** Khóa `X_min` chi tiết luôn không giảm (`x2 >= x1`).
- **Gap giữ phôi (mặc định Tắt):** Tự lọc khung bao `X <= 50 mm` HOẶC cả `X` & `Y < 200 mm` (tùy chỉnh), bật/tắt nhanh từng chi tiết qua Đúp chuột hoặc Chuột phải.
- **Tôn thừa & Băm xương:** Chỉ quét trong `[0 .. X cắt đứt cuối tấm] × [0 .. Y chuẩn]`; khe an toàn tới mọi chi tiết bắt buộc **`>= 4 mm`**; bước băm xương mặc định **`500 mm`** (tự kích hoạt khi vùng dư `< 100 mm`); chia đoạn tối đa mặc định **`3000 mm`**; tự cắt ngắn/bỏ đoạn đường cắt đứt cuối tấm nếu trùng mảng tôn thừa giữ lại.
- Giới hạn khổ tôn mặc định: trục Y **`1200 mm`** (tùy chỉnh), chốt phụ trục X **`<= 6100 mm`**.
- **Chọn tường minh** chế độ cắt trước khi tải tệp đơn hoặc tải hàng loạt `.ZIP`.
- Tách trang **`.PDF` CAMduct theo loại tôn / độ dày**, không trộn vật liệu.
- **100% giao diện thuần Việt dễ hiểu** (cho phép giữ `Gap giữ phôi`, `.CNC`, `.ZIP`).
- Mọi thay đổi trong `src/core/` bắt buộc khóa sai số bằng Unit/Golden Test trước khi nối UI.

## 4. Trạng thái các Đợt
- **Đợt 0 (Hoàn thành — `4dd680e`, `384b8b7`):** Khởi tạo repo Vite + React JS + Vitest, khung 3 lớp, vỏ UI 3 cột.
- **Đợt 1 (Hoàn thành — `7b3b261`):** Parser/Generator chuẩn SeYoung, kiểm định khổ tôn & cung `G02/G03`, bù đường cắt đứt cuối tấm, CI/CD GitHub Pages.
- **Đợt 2 (Hoàn thành — `a11fbfc`, `bcdf64e`, `c68b4f7`, `731f433`, `66978fa`):** Tối ưu 3 chế độ chuẩn hệ trục Bodor, Cắt An Toàn, bỏ `G00 X0.0 Y0.0 Z0.0`, bảng so sánh 5 cột theo % Tổng quãng đường, mô phỏng 1x–50x, menu Chuột phải, xem `Tôn thừa sau lấy phôi`.
- **Đợt 3 (Hoàn thành — đang chốt commit trên `main`):**
  - Dựng `src/core/remnantOptimizer.js` 3 chế độ (Khoanh chữ nhật lớn nhất + chia đoạn `<= 3000 mm`, Cắt bám biên gấp khúc + tùy chọn bo góc nhẹ, Băm dải xương phế liệu `500 mm` tự bật khi vùng dư `< 100 mm`), khóa khe `>= 4 mm`, khóa biên không vượt khổ, tự cắt ngắn đường cắt đứt cuối tấm.
  - Nâng cấp `CadCanvasPanel.jsx`, `ParametersPanel.jsx`, `SheetListPanel.jsx`, `App.jsx`: đồng bộ 3 chế độ lên Bản vẽ 2D & `Tôn thừa sau lấy phôi`, kéo thả chỉnh 4 cạnh khung tôn thừa khóa an toàn `>= 4 mm`, hộp thoại chỉnh nhanh khi **Đúp chuột** vào chi tiết, và xuất hàng loạt nhiều tấm `.CNC` đóng gói `.ZIP` (`jszip`).
  - **Số liệu Golden Test mới nhất (Cắt An Toàn = Bật):**
    - `197.CNC` (Gốc: không tải `10.21 m`, tổng `44.16 m`, `15` điểm bắt đầu):
      - Tắt tôn thừa: CĐ1 `41.29 m` (`-6.5%`), CĐ2 `41.90 m` (`-5.1%`), CĐ3 `40.39 m` (`-8.5%`, không tải `6.44 m`).
      - CĐ1 Khoanh chữ nhật: giữ **2 mảng `1.68 m²`** (`2938×522 mm` & `379×378 mm`), khe thực `4.09 mm`, rút ngắn cắt đứt `1204.0 → 822.5 mm`; CĐ3 tổng `48.87 m` (`+10.7%`).
      - CĐ2 Bám biên gấp khúc: giữ **1 mảng `1.68 m²`**, khe thực `4.10 mm`, tự chia đoạn (`> 3000 mm`), rút ngắn cắt đứt `1204.0 → 813.6 mm`; CĐ3 tổng `49.05 m` (`+11.1%`).
      - CĐ3 Băm xương `500 mm`: **11 nhát**, khe thực `4.10 mm`; CĐ3 tổng `55.67 m` (`+26.1%`).
    - `16617.CNC` (Gốc: không tải `25.97 m`, tổng `100.26 m`, `50` điểm bắt đầu):
      - Tắt tôn thừa: CĐ1 `92.70 m` (`-7.5%`), CĐ2 `91.96 m` (`-8.3%`), CĐ3 `89.65 m` (`-10.6%`, không tải `15.35 m`).
      - CĐ3 Băm xương `500 mm`: **17 nhát**, khe thực `4.10 mm` (tự kích hoạt ở CĐ2 khi không có dải dư đủ giữ); CĐ3 tổng `102.97 m` (`+2.7%`).
  - **Kiểm chứng (`/eus-verify` + `/browser`):** `npm test` Pass **26/26** (7 file test), `npm run build` sạch lỗi (45 modules), kiểm thử trình duyệt `197.CNC` sạch 0 lỗi console/network, 0 từ cấm tiếng Anh, xác nhận chế độ `Tôn thừa sau lấy phôi` hiển thị 2 khung giữ tôn thừa màu xanh ngọc góc trên-phải + 4 tay nắm, hộp thoại Đúp chuột và nút tải hàng loạt `.ZIP`.
- **Tồn đọng:** Chưa triển khai tách trang `.PDF` CAMduct theo loại tôn / độ dày (chờ tệp mẫu `.PDF` thật đưa vào `tests/fixtures/pdf/`).

## 5. Mục tiêu Đợt tiếp theo
- Nhận tệp mẫu `.PDF` CAMduct thật đưa vào `tests/fixtures/pdf/` và triển khai lõi tách & gom trang `.PDF` theo loại tôn / độ dày (`src/core/` + `src/services/fileService.js`) kèm Golden Test.
- Bổ sung giao diện tab / khu vực tách trang `.PDF` CAMduct thuần Việt (chọn tường minh nhóm vật liệu/độ dày trước khi xuất `.PDF` / `.ZIP`).
