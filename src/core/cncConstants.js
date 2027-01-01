/**
 * Rào chắn kỹ thuật bất biến cho bộ xử lý hậu kỳ CNC (SeYoung / Bodor)
 * và tách trang PDF CAMduct.
 * Lớp lõi thuần JS — tuyệt đối không phụ thuộc DOM hay React.
 */
export const CNC_GUARDRAILS = Object.freeze({
  /** Chuẩn tọa độ máy SeYoung luôn định dạng đúng 1 chữ số thập phân. */
  SEYOUNG_DECIMALS: 1,
  /** Khe hở tối thiểu với vùng tôn thừa (mm). */
  MIN_REMNANT_GAP_MM: 4,
  /** Chế độ tối ưu đường cắt duy nhất (so sánh trực tiếp với Tệp gốc). */
  CUT_MODES: Object.freeze([
    {
      id: 'optimal',
      shortLabel: 'Tối Ưu',
      label:
        'Tối ưu đường cắt tổng hợp — Quy hoạch động toàn cục, mở khóa chia cung tròn, xẻ nửa theo cột Y khi tiết kiệm ≥ 150 mm/điểm bắt đầu',
    },
  ]),
  /** 2 chế độ cắt cổ trổ & lỗ tyren (đường chia dấu ngã vẫn luôn cắt trước khung ngoài; phôi Cấp 2 luôn trước lỗ Cấp 1). */
  HOLE_CUT_MODES: Object.freeze([
    {
      id: 'before',
      shortLabel: 'Trước',
      label: 'Luôn cắt toàn bộ cổ trổ & lỗ tyren trước biên ngoài chi tiết',
    },
    {
      id: 'after',
      shortLabel: 'Sau',
      label: 'Cắt biên ngoài chi tiết trước, cắt lỗ trổ sau (đường chia dấu ngã & phôi Cấp 2 vẫn luôn cắt trước)',
    },
  ]),
  /** Thông số mặc định cho chế độ cắt lỗ trổ. */
  HOLE_CUT_DEFAULTS: Object.freeze({
    MODE: 'before',
  }),
  /** Thông số mặc định cho Auto-Pilot tự động chọn 8 tổ hợp khi nạp tệp. */
  AUTO_PILOT_DEFAULTS: Object.freeze({
    /** CHỈ tự bỏ tích Cắt An Toàn nếu phương án tắt giúp giảm thêm >= 3% tổng quãng đường so với phương án bật. */
    UNSAFE_MIN_EXTRA_GAIN_PCT: 3,
    /** Trọng số quy đổi mỗi điểm bắt đầu (mm/mồi) khi chấm điểm 8 tổ hợp sau ghép tôn thừa cuốn chiếu. */
    PIERCE_WEIGHT_MM: 120,
    /** Khoảng hòa quãng đường (mm) để ưu tiên tổ hợp ít điểm đục mồi hơn. */
    TIE_BREAK_MM: 10,
    /** Tỷ lệ hòa quãng đường (0.05%) để ưu tiên tổ hợp ít điểm đục mồi hơn. */
    TIE_BREAK_RATIO: 0.0005,
  }),
  /** Độ dài tối thiểu của đoạn thẳng sạch để đặt điểm mở cắt (mm). */
  MIN_CLEAN_STRAIGHT_MM: 15,
  /** Ngưỡng tiết kiệm chạy không tải tối thiểu (mm) trên mỗi điểm bắt đầu tăng thêm khi xẻ nửa chi tiết theo cột Y. */
  SPLIT_HALF_MIN_SAVING_PER_PIERCE_MM: 150,
  /** Cắt An Toàn (khóa X_min chi tiết không giảm) mặc định Bật. */
  SAFE_CUT_DEFAULT: true,
  /** Thông số mặc định cho Gap giữ phôi (mm) — Auto-Pilot tự bật khi tấm có >= 1 phôi nhỏ. */
  MICRO_JOINT_DEFAULTS: Object.freeze({
    ENABLED: false,
    MIN_MM: 0.5,
    MAX_MM: 1.0,
    DEFAULT_MM: 0.8,
    /** Tự lọc theo khung bao vuông: X <= 50 mm HOẶC cả 2 chiều X và Y <= 200 mm. */
    AUTO_MAX_X_MM: 50,
    AUTO_BOTH_MAX_MM: 200,
    /** Alias tương thích ngược cho cài đặt đã lưu. */
    AUTO_BOTH_LT_MM: 200,
    /** Diện tích tối thiểu (mm²) và cạnh ngắn nhất tối thiểu (mm) để tránh nhận nhầm nét thẳng/dẹt làm phôi nhỏ cần Gap giữ phôi. */
    MIN_PART_AREA_MM2: 25,
    MIN_PART_SPAN_MM: 1.0,
  }),
  /** Thông số mặc định cho Cắt nối cầu (thường & Cầu nối kiêm chẻ xương). */
  BRIDGE_CUT_DEFAULTS: Object.freeze({
    ENABLED: false,
    MAX_DISTANCE_MM: 25,
    /** Khe an toàn tối thiểu cấm mọi cầu nối cắt đè hoặc chạm < 1.0 mm vào đa giác tôn thừa Tầng 1. */
    REMNANT_CLEARANCE_MM: 1.0,
    /** Tầm với tối đa cho Cầu nối kiêm chẻ xương (mm), tùy chỉnh trong Cài đặt xưởng. */
    SKELETON_BRIDGE_MAX_DISTANCE_MM: 300,
    SKELETON_BRIDGE_MIN_MM: 25,
    SKELETON_BRIDGE_MAX_LIMIT_MM: 600,
  }),
  /** Khổ tôn chuẩn trục Y mặc định (mm). */
  DEFAULT_MAX_Y_MM: 1200,
  /** Giới hạn chốt phụ trục X mặc định (mm). */
  DEFAULT_MAX_X_MM: 6100,
  /** Thông số mặc định cho bù đường cắt đứt cuối tấm & căn biên X/Y (luôn cắt trọn vẹn). */
  RIP_CUT_DEFAULTS: Object.freeze({
    ACTUAL_SHEET_WIDTH_MIN_MM: 1203,
    ACTUAL_SHEET_WIDTH_MAX_MM: 1206,
    ACTUAL_SHEET_WIDTH_DEFAULT_MM: 1205,
    EDGE_SEEK_OFFSET_Y_MM: 2,
    EDGE_SEEK_OFFSET_X_MM: 2,
    OVERCUT_MM: 1,
    CLAMP_Y_TO_ZERO: true,
    CLAMP_X_TO_ZERO: true,
    ALWAYS_FULL_CUT: true,
  }),
  /** 4 chế độ xử lý tôn thừa & bảo toàn khung chữ L (Lát 3C-5). */
  REMNANT_MODES: Object.freeze([
    {
      id: 'off',
      shortLabel: '1. Tắt',
      label: 'Chỉ cắt phôi, không khoanh tôn thừa hay xẻ khung',
    },
    {
      id: 'rect_only',
      shortLabel: '2. Chỉ khoanh chữ nhật',
      label:
        'Chỉ khoanh hình chữ nhật đạt ngưỡng cạnh ngắn × cạnh dài + tôn thừa trong lỗ trống (0 mm cắt), không khoanh bám biên hay xẻ khung',
    },
    {
      id: 'contour_extend',
      shortLabel: '3. Khoanh bám biên',
      label:
        'Mở rộng chữ nhật thành hình thang vát chéo hoặc đa giác bậc thang vuông góc sạch (cách phôi ≥ 4 mm, không răng cưa) + tôn thừa trong lỗ trống, không xẻ khung',
    },
    {
      id: 'smart',
      shortLabel: '4. Thông minh',
      label:
        'Tự phối hợp Khoanh chữ nhật, Khoanh bám biên (vát chéo & bậc thang sạch), Tôn thừa trong lỗ trống, ưu tiên Cầu nối kiêm chẻ xương, xẻ mảng nặng ≥ 0.15 m² & dải đặc dài biên Trên',
    },
  ]),
  /** Thông số mặc định cho xử lý Tôn thừa & Bảo toàn Khung chữ L (mặc định Thông minh khi nạp tệp). */
  REMNANT_DEFAULTS: Object.freeze({
    MODE: 'smart',
    CLEARANCE_MM: 4,
    MIN_SHORT_EDGE_MM: 100,
    MIN_LONG_EDGE_MM: 500,
    MAX_SEGMENT_LENGTH_MM: 3000,
    MIN_RELIEF_CUT_MM: 30,
    MIN_RELIEF_CORRIDOR_WIDTH_MM: 30,
    RELIEF_SIDE_WALL_MIN_CLEARANCE_MM: 10,
    RELIEF_PARALLEL_WALL_MIN_CLEARANCE_MM: 20,
    RELIEF_AREA_BALANCE_MIN_RATIO: 0.35,
    RELIEF_AREA_BALANCE_MAX_RATIO: 0.65,
    RELIEF_PART_STANDOFF_MM: 0.4,
    /** Khoảng lùi mặc định từ đường xẻ khung tới đa giác tôn thừa Tầng 1 (đảm bảo sau làm tròn SeYoung >= 1.0 mm). */
    RELIEF_REMNANT_STANDOFF_MM: 1.1,
    /** Cắt quá biên Trái (X = 0 -> X = -5.0 mm) cho đầu kết thúc thoát biên Trái của đường xẻ khung và đoạn cắt tôn thừa. */
    LEFT_EDGE_OVERCUT_MM: 5.0,
    HEAVY_POCKET_MIN_AREA_MM2: 150000,
    /** Ngưỡng diện tích cho mảng phế liệu bám biên (X=0 hoặc Y=0) bị kẹp giữa phôi và tôn thừa Tầng 1 (0.11 m²). */
    TRAPPED_EDGE_POCKET_MIN_AREA_MM2: 110000,
    /** Bán kính Opening phụ (mm) khi phục hồi góc nhọn tam giác/cạnh vát, vẫn chặn tuyệt đối khe < 30 mm. */
    POCKET_CORNER_RECOVERY_TIP_RADIUS_MM: 15,
    /** Tầm phục hồi góc nhọn tối đa từ mầm Opening R = 50 mm (mm). */
    POCKET_CORNER_RECOVERY_MAX_DIST_MM: 220,
    SMALL_GRID_PART_RATIO: 0.7,
    BEVEL_EXTEND_MIN_GAIN_MM2: 25000,
    CONTOUR_EXTEND_MIN_CORNER_AREA_MM2: 120000,
    STEPPED_EXTEND_CLEARANCE_MM: 4.1,
    STEPPED_EXTEND_FLATTEN_GAP_MM: 100,
    STEPPED_EXTEND_FLATTEN_NOTCH_MM: 25,
    STEPPED_EXTEND_MIN_LENGTH_MM: 400,
    STEPPED_EXTEND_MIN_DEPTH_MM: 35,
    STEPPED_EXTEND_MIN_GAIN_MM2: 40000,
    TOP_STRIP_OPEN_RADIUS_MM: 25,
    TOP_STRIP_MIN_WIDTH_MM: 50,
    TOP_STRIP_MIN_LENGTH_MM: 2000,
    TOP_STRIP_MIN_AREA_MM2: 150000,
    TOP_STRIP_MAX_CHUNK_MM: 1800,
    TOP_STRIP_GAP_AVOID_MM: 30,
    TOP_STRIP_MAJORITY_COL_RATIO: 0.7,
  }),
  /** Tự động kéo sửa lỗi Vượt khổ Y khi nạp tệp gốc (kéo -Y giữ mép dưới >= 2.0 mm, tối đa <= 1202.0 mm). */
  Y_OVERFLOW_AUTOFIX: Object.freeze({
    MIN_BOTTOM_MARGIN_MM: 2.0,
    MAX_ALLOWED_Y_MM: 1202.0,
    STANDARD_MAX_Y_MM: 1200.0,
  }),
  /** Thông số mặc định cho chế độ Chỉnh sửa 2D trực tiếp (mm). */
  EDIT_2D_DEFAULTS: Object.freeze({
    /** Khe hở tối thiểu giữa các phôi khi kéo/xoay/kiểm tra va chạm Chỉnh sửa 2D (tránh báo đỏ oan tấm CAMduct xếp khe 2–3 mm). */
    MIN_PART_GAP_MM: 2.0,
    /** Bước đẩy tinh chỉnh mặc định (mm) và phạm vi hợp lệ trong Cài đặt xưởng. */
    NUDGE_STEP_MM: 1,
    NUDGE_STEP_MIN_MM: 0.1,
    NUDGE_STEP_MAX_MM: 50,
  }),
  /** Khóa điểm hạ tia đầu tiên bám gần gốc máy (0,0), phá vỡ bất đẳng thức tam giác & cấm kéo sang cuối phôi dài để nối cầu. */
  FIRST_PIERCE_ORIGIN_GUARD: Object.freeze({
    MAX_EXTRA_DIST_FROM_ORIGIN_MM: 180,
    ORIGIN_PROXIMITY_WEIGHT: 0.35,
  }),
  /** Tham số lập lịch hàng đợi cắt bình đẳng theo trục X khi bật Cắt An Toàn. */
  SAFE_CYCLE_SCHEDULING: Object.freeze({
    MAX_EXTRA_BACKTRACK_X_MM: 80,
    MIN_SPLIT_LEFT_LEG_SPAN_MM: 350,
  }),
});

/**
 * Chuẩn hóa số tọa độ theo quy ước SeYoung (đúng 1 chữ số thập phân).
 * @param {number} value Giá trị tọa độ dạng số hữu hạn.
 * @returns {string} Chuỗi tọa độ chuẩn 1 chữ số thập phân (không có "-0.0").
 */
export function formatSeYoungCoord(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError('Tọa độ CNC phải là số hữu hạn.');
  }
  const rounded = Math.round(value * 10) / 10;
  const normalized = Object.is(rounded, -0) ? 0 : rounded;
  return normalized.toFixed(CNC_GUARDRAILS.SEYOUNG_DECIMALS);
}
