# AGENTS.md — Quy chuẩn Dự án Web App EUSTEEL

## Phần A — Quy tắc chung EUS Web App (Bắt buộc mọi dự án)

### 1. Giao tiếp & Phạm vi sửa code
- Luôn trao đổi, lập kế hoạch và báo cáo ngắn gọn bằng tiếng Việt.
- Chỉ sửa đúng các file và phạm vi đã chốt trong kế hoạch; không tự ý refactor, đổi tên file hay đổi giao diện ngoài phạm vi yêu cầu.
- Trước khi thay đổi logic lõi hoặc đụng từ 3 file trở lên, phải chốt phương án ngắn gọn trước khi sửa.

### 2. Kiến trúc 3 lớp bắt buộc
- Tách sạch 3 lớp: **Lõi tính toán/xử lý thuần** (`core/` — không phụ thuộc DOM/React để chạy unit test độc lập), **Lớp dịch vụ/đồng bộ** (`services/` — Google Sheets, Drive, Zalo, import/export file), và **Lớp giao diện** (`components/` hoặc `ui/`).
- Không trộn công thức kỹ thuật, quy tắc tính sản lượng hoặc bộ phân tích file (.CNC, DXF, Excel, PDF) vào trong component giao diện.

### 3. An toàn nghiệp vụ xưởng & dữ liệu
- **Chọn tường minh:** Không tự ý điền giá trị mặc định cho các tham số sản xuất quan trọng (loại bích, chiều quay, vật liệu, nhà máy, phân quyền) nếu người dùng chưa chọn, tránh bấm nhầm gây sai phôi hoặc sai số liệu.
- **Khóa sai số bằng test:** Mọi thay đổi ở lớp lõi bắt buộc có unit test hoặc đối chiếu file mẫu thật trước khi chỉnh giao diện.
- **Bảo mật:** Tuyệt đối không ghi cứng mật khẩu, API key, URL webhook nhạy cảm hoặc commit file `.env` lên GitHub.

### 4. Kỷ luật Remote Workbench & Kiểm chứng
- Trước khi báo hoàn thành bất kỳ đợt nào, bắt buộc chạy test tự động và `npm run build` sạch lỗi (ưu tiên chạy `/eus-verify`).
- Tối đa 2 vòng tự sửa nếu gặp lỗi build/test; nếu vẫn fail thì dừng lại báo nguyên nhân gốc, không tự đoán mò sửa tiếp.
- Khi cần xem trước giao diện trên Remote Workbench, khởi chạy dev/static server trực tiếp từ phiên chat để hiện thẻ Live Preview.
- Không tự ý chạy `git push --force` hoặc xóa lịch sử nhánh chính.

### 5. Quản trị ngữ cảnh & Đóng phiên
- Sau khi hoàn thành một đợt tính năng hoặc sửa lỗi lớn, nhắc người dùng chạy `/eus-sync` để cập nhật file đồng bộ.
- Chủ động cảnh báo người dùng mở phiên chat mới (và gợi ý chạy `/eus-handoff`) khi hội thoại kéo dài nhiều lượt hoặc khi chuyển sang module độc lập khác.

---

## Phần B — Đặc thù riêng của dự án này

- **Tên dự án & Nhóm:** `EUS-Rebuild-file-CNC` — thuộc họ *Kỹ thuật CAD/CNC* (xử lý hậu kỳ file `.CNC` SeYoung/Bodor và tách trang `.PDF` CAMduct; Vite + React JS + Vitest + JSZip, deploy GitHub Pages / Cloudflare Pages).
- **File đồng bộ:** `SYNC_FOR_GEMINI.md`.
- **Bản đồ thư mục & file lõi:**
  - `src/core/cncConstants.js`, `src/core/cncParser.js`, `src/core/cncGenerator.js`, `src/core/sheetValidator.js`, `src/core/ripCutAdjuster.js`, `src/core/remnantOptimizer.js`, `src/core/pathOptimizer.js`, `src/core/index.js` — Lõi thuần JS (hằng số rào chắn, chuẩn hóa tọa độ, lọc `G00` trùng liền nhau, phân tích/xuất `.CNC`, cây lồng phôi chẵn-lẻ đa tầng + ngoại lệ đường chia dấu ngã + bộ soi 4 lỗi CAMduct, bù đường cắt đứt cuối tấm trọn vẹn, tối ưu Tôn thừa 2 pha `computeTier1RemnantPlan` → `finalizeTier2RemnantPlan` với 4 chế độ gồm `Khoanh bám biên` sạch & Bảo toàn Khung chữ L chống khe hẹp 3 lớp, bộ tối ưu `Tối Ưu` kèm `Cầu nối kiêm chẻ xương <= 300 mm` & `autoPilotOptimizeSheet` 8 tổ hợp chấm sau ghép tôn thừa cuốn chiếu, chia cung tròn `G02/G03` chuẩn `R < 180°`, chống va chạm tuyệt đối `Cắt nối cầu` kể cả tôn thừa Tầng 1, 2 chế độ cắt lỗ trổ `Trước`/`Sau` và dữ liệu mô phỏng; không phụ thuộc DOM/React).
  - `src/services/fileService.js`, `src/services/settingsService.js` — Lớp dịch vụ I/O đọc/xuất file `.CNC`, đóng gói `.ZIP` hàng loạt, lưu/đọc `Cài đặt xưởng` (`localStorage`, gồm ngưỡng cạnh ngắn/dài `100×500 mm`, tầm với `Cầu nối kiêm chẻ xương` `300 mm` `[25..600]`, `Khóa X >= 0` & `Lùi mép X`, ngưỡng tiết kiệm xẻ nửa `150 mm`/điểm, ngưỡng giảm thêm để tự tắt Cắt An Toàn `3%`) và tách trang `.PDF`.
  - `src/App.jsx`, `src/components/SheetListPanel.jsx`, `src/components/CadCanvasPanel.jsx`, `src/components/ParametersPanel.jsx`, `src/components/WorkshopSettingsModal.jsx` — Lớp giao diện vỏ 3 cột thuần Việt (`Danh sách tấm` thu gọn + thẻ vàng cam cảnh báo `⚠ Không AT` + phím mũi tên `↑↓←→` tự cuộn | `Bản vẽ 2D + Mô phỏng` không popup khi nạp tệp, tô màu phẳng biên lỗ thực tế cho lỗ trống | `Bảng thông số` 2 dòng so sánh `Tệp gốc` vs `Tối Ưu` + 4 chế độ tôn thừa + tùy chọn độc lập từng tệp) và hộp thoại `Cài đặt xưởng`.
  - `tests/core/`, `tests/services/`, `tests/fixtures/` — Bộ unit test & Golden Test Vitest trên 17 tệp mẫu thật (`273`, `276`, `277`, `279`, `280`, `288`, `289`, `641`, `252`, `290`, `292`, `304`, `572`, `391`, `392`, `197`, `16617`).
- **Rào chắn nghiệp vụ bất biến:**
  1. **Chuẩn tọa độ SeYoung & lọc `G00` lặp:** Mọi tọa độ xuất cho SeYoung bắt buộc định dạng đúng **1 chữ số thập phân** (không phát sinh `-0.0`); `cncParser.js` lọc sạch dòng `G00` trùng tọa độ lặp liền nhau trước đường cắt đứt cuối tấm.
  2. **Đường cắt đứt cuối tấm luôn trọn vẹn:** Tuyệt đối **KHÔNG cắt ngắn hay xóa** đường cắt đứt cuối tấm khi trùng mảng tôn thừa; đường cắt đứt cuối tấm luôn cắt trọn vẹn theo khung biên tôn thực tế (`khổ tôn thực`, `lùi mép căn tấm Y`, `cắt lố`, `khóa Y >= 0`).
  3. **Cây lồng phôi đa tầng & Bộ soi 4 lỗi CAMduct:** Phân cấp chẵn-lẻ đa tầng (`Cấp 0 -> 1 -> 2 -> 3`, không bỏ sót phôi Cấp 2 lồng trong lỗ và luôn cắt phôi Cấp 2 trước lỗ Cấp 1); ngoại lệ không báo lỗi đường chia hở (dấu ngã có khía tâm) nằm trong khung kín chạm sát biên cả 2 đầu (`<= 1 mm`) theo mọi hướng và **luôn ép cắt đường chia trước khung ngoài**; tô đỏ nổi bật 4 lỗi bắt buộc: (1) chi tiết không khép kín, (2) chi tiết đè/giao cắt nhau, (3) đường cắt lạ nằm trong lòng chi tiết, (4) cổ trổ / lỗ tyren bị hở biên.
  4. **Tôn thừa 4 chế độ, `Khoanh bám biên` sạch, `Tôn thừa trong lỗ` & Bảo toàn Khung chữ L chống khe hẹp 3 lớp (chỉ quét `0 → X cắt đứt cuối tấm`, cấm cắt đè 4 biên ngoài):**
     - **4 chế độ thuần Việt gọn sạch:** `1. Tắt` (`off`) | `2. Chỉ khoanh chữ nhật` (`rect_only`) | `3. Khoanh bám biên` (`contour_extend`) | `4. Thông minh` (`smart`, mặc định khi nạp tệp); bỏ hẳn băm xương `500 mm`, bám biên răng cưa và cơ chế chia đều biên Trên `top_frame_split`.
     - **Bản đồ trống chẵn-lẻ & Làm sạch hình học:** Scanline rasterize + Opening đĩa tròn Euclidean (`R = minShort/2`) triệt tiêu 100% gai nhọn & lỗi chui khe; ngưỡng giữ tôn thừa xét theo **cạnh ngắn >= 100 mm và cạnh dài >= 500 mm** (không cố định trục `X/Y`), giữ khe an toàn tới mọi chi tiết **`>= 4 mm`**, chống chui góc lõm mí (Phương án A trên `304.CNC`).
     - **`Khoanh bám biên` sạch & `Tôn thừa trong lỗ`:** Mở rộng hình thang vuông/đa giác lồi sạch cách phôi `>= 4 mm` (tự khép dải mỏng `<= 12 mm` tới mảng kề; hỗ trợ góc nhọn biên Dưới giữa tấm dừng ở `Y = 4.0 mm` giữ liền khung dưới trên `280.CNC` và góc dưới-trái `>= 0.12 m²` trên `288.CNC`); `deduplicateSharedBoundarySegments` chỉ khử trùng phần giao nhau giữa 2 mảng kề và giữ nguyên phần nối thừa (`[2430.6..2497.2]` tại `Y=1065.7` trên `641.CNC`); kèm **1 đường chéo sạch** (`252.CNC`, hỗ trợ `Khóa X >= 0` / cắt lố `X < 0`); **`Tôn thừa trong lỗ`** chỉ giữ lỗ trống hoàn toàn (`children.length === 0`, đạt `>= 100×500 mm`, bỏ mọi lỗ đã có phôi Cấp 2 như `289.CNC` và 2 lỗ phải `290.CNC`) với `0 mm` cắt thêm và tô màu phẳng chính xác theo biên lỗ thực tế (bỏ khung nét đứt).
     - **Bảo toàn Khung chữ L (`smart`) & Khóa chống khe hẹp 3 lớp:** Nâng ngưỡng mảng đặc nặng cần xử lý lên **`>= 0.15 m²`**; ưu tiên tạo 1 đường **`Cầu nối kiêm chẻ xương`** (`<= 300 mm`, tùy chỉnh `[25..600]` trong `Cài đặt xưởng`) đi xuyên cổ mảng (BFS chẻ đôi mảng thật cân đối `<= 75%` và mảnh lớn nhất `< 0.15 m²`); chỉ xẻ độc lập Khung chữ L (giữ liền Trái `X=0` & Dưới `Y=0`, lùi mép `0.4 mm`, bỏ nhát `< 30 mm`) cho mảng nặng `>= 0.15 m²` chưa nối cầu qua được; **khóa chống khe hẹp 3 lớp**: (1) post-keep Opening `R = 50 mm` bóc đuôi hành lang mỏng (`277.CNC`), (2) cấm đục mồi `p1` trong khe `< 30 mm` (`276.CNC`), (3) kiểm tra bề rộng thoáng `>= 30 mm` & chống bám sát `< 10 mm` dọc toàn thân nhát xẻ tính cả phôi & tôn thừa; **chống đục mồi ngoài khổ tôn trên máy Bodor** (`X < 0`, `Y < 0`, `Y > maxY`) bằng `preserveDirection: true`.
  5. **Khóa thứ tự Tầng 1 trước cầu nối, Đồng nhất Gap, Auto-Pilot 8 tổ hợp sau ghép tôn thừa & 1 chế độ `Tối Ưu`:**
     - **Khóa thứ tự & Cấm đè tôn thừa:** Luôn tính Tôn thừa giữ lại (Tầng 1) TRƯỚC rồi nạp toàn bộ đa giác tôn thừa vào `isBridgeSegmentSafe` để cấm tuyệt đối mọi cầu nối cắt đè hoặc chạm **`< 1.0 mm`** vào tôn thừa (`273.CNC`).
     - **Đồng nhất quy tắc Gap & An toàn điểm mồi:** Bỏ qua tuyệt đối mọi phôi có `Gap giữ phôi` cho **CẢ** cầu nối thường lẫn `Cầu nối kiêm chẻ xương` (cả liền kề lẫn cầu dẫn vào), không tái neo contour đã mở Gap; điểm mở đầu `ptA_start` của cầu dẫn vào phải nằm trong khổ tôn, cách tôn thừa Tầng 1 `>= 1.0 mm`, độ thoáng `>= 30 mm` và không phá vỡ `Cắt An Toàn`.
     - **Auto-Pilot 8 tổ hợp & So sánh công bằng:** Khi nạp tệp (kể cả hàng loạt 10–20 tấm), tự áp dụng ngay `Tối Ưu` + Tôn thừa `4. Thông minh`, tự bật `Gap giữ phôi` khi có `>= 1` phôi nhỏ (`X <= 50` hoặc 2 chiều `<= 200`), và chạy hàng đợi cuốn chiếu đánh giá đủ 8 tổ hợp `Cắt An Toàn × Lỗ (Trước/Sau) × Cắt nối cầu` chấm theo **tổng quãng đường thực tế SAU KHI ghép tôn thừa cuốn chiếu** kèm trọng số **`120 mm`/mồi** (cache nhát xẻ Tầng 2 & cặp cầu chẻ xương theo `pocket.id`); **CHỈ tự động bỏ tích `Cắt An Toàn` khi giảm thêm `>= ngưỡng Cài đặt xưởng` (mặc định `3%`)**. Giữ đúng 2 chế độ lỗ (`Trước` | `Sau`), tách riêng dòng **`Hành trình cắt tôn thừa`**, mở khóa chia cung tròn `G02/G03` chuẩn `R < 180°`, xẻ nửa theo ngưỡng `150 mm`/điểm.
  6. **An toàn thao tác, cảnh báo vàng cam `⚠ Không AT` & điều hướng phím:** Mọi tùy chọn (`Cắt An Toàn`, `Lỗ Trước/Sau`, `Cắt nối cầu`, `Gap giữ phôi`, `Tôn thừa`, `Tệp gốc`/`Tối Ưu`) lưu độc lập theo từng tệp để chỉnh tay được; bất kỳ tệp nào đang bỏ tích `Cắt An Toàn` (tự động hoặc chỉnh tay) phải đổi màu nền/viền thẻ trên `Danh sách tấm` sang tông vàng cam nổi bật kèm huy hiệu **`⚠ Không AT`** ngay cạnh nhãn `Đạt`; nút **Tải** chỉ sáng khi đầu ra thực sự có thay đổi so với `Tệp gốc` (`hasChanges`); bỏ popup khi nạp tệp; `Danh sách tấm` thu gọn chỉ xổ chi tiết ở tấm đang chọn và hỗ trợ phím mũi tên `↑↓←→` (tự bỏ qua khi gõ ô nhập liệu hoặc mở `Cài đặt xưởng`, tự cuộn vào tầm nhìn).
  7. **Tách trang PDF CAMduct:** Tách và gom trang `.PDF` CAMduct theo **loại tôn / độ dày** chính xác, không trộn vật liệu.
  8. **100% giao diện thuần Việt dễ hiểu:** Toàn bộ chữ hiển thị trên giao diện phải dùng tiếng Việt tự nhiên để công nhân xưởng đọc là hiểu ngay (dùng nhãn **`Cắt nối cầu`**, **`Cầu nối kiêm chẻ xương`**, **`Xẻ khung chữ L`**, cho phép giữ thuật ngữ xưởng quen thuộc **`Gap giữ phôi`**, `.CNC`, `.ZIP`); tuyệt đối không dùng thuật ngữ kỹ thuật tiếng Anh (`Rip Cut`, `Canvas`, `Offset Edge Seek`, `Bridge Cut`, `Auto-Pilot`, `G00`, `SeYoung`, v.v.) hay chuỗi cũ (`Nhịp chia khung trên`, `500 mm`, `băm xương`) trên màn hình người dùng.
  9. **Hệ trục tọa độ thực tế máy Bodor:** Gốc đậu đầu cắt (góc Dưới-Phải bàn máy) là `(X=0, Y=0)`; chiều Phải→Trái ngang khổ tôn là tăng `Y (0 → 1200)`; chiều Dưới→Trên dọc cuộn tôn là tăng `X (0 → X_max)`, cắt tiến dần từ `X=0` đến sát đường cắt đứt cuối tấm `X_max`, kết thúc trực tiếp bằng `M03` (bỏ lệnh về gốc `G00 X0.0 Y0.0 Z0.0`). Tuyệt đối cấm nhảy không tải từ `(0,0)` ra `X_max` để cắt ngược.
- **Lệnh kiểm chứng chuẩn:** `npm test` (Vitest) và `npm run build` (Vite).


