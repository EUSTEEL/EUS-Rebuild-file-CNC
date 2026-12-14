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
  /** Bước băm xương tiêu chuẩn (mm). */
  SKELETON_CHOP_MM: 500,
  /** Chế độ cắt hỗ trợ so sánh quãng đường (người dùng phải chọn tường minh). */
  CUT_MODES: Object.freeze([
    {
      id: 'cluster_zigzag',
      shortLabel: 'Chế độ 1: Gom cụm',
      label: 'Cắt trọn 100% chi tiết — Gom cụm ngã tư, zíc-zắc Phải→Trái, tiến dần từ gốc (0,0) lên cuối tấm',
    },
    {
      id: 'nearest_part',
      shortLabel: 'Chế độ 2: Gần nhất',
      label: 'Cắt trọn 100% chi tiết — Chuyển sang chi tiết gần nhất xuất phát từ gốc máy (0,0)',
    },
    {
      id: 'shortest_free',
      shortLabel: 'Chế độ 3: Ngắn nhất',
      label: 'Cắt đường ngắn nhất không ép hết chi tiết — Chia 2 nửa theo dải, nhảy khe ngắn rồi quay đầu khép kín',
    },
  ]),
  /** Độ dài tối thiểu của đoạn thẳng sạch để đặt điểm mở cắt (mm). */
  MIN_CLEAN_STRAIGHT_MM: 15,
  /** Cắt An Toàn (khóa X_min chi tiết không giảm) mặc định Bật. */
  SAFE_CUT_DEFAULT: true,
  /** Thông số mặc định cho Gap giữ phôi (mm). */
  MICRO_JOINT_DEFAULTS: Object.freeze({
    ENABLED: false,
    MIN_MM: 0.5,
    MAX_MM: 1.0,
    DEFAULT_MM: 0.8,
    /** Tự lọc theo khung bao vuông: X <= 50mm HOẶC cả X và Y < 200mm. */
    AUTO_MAX_X_MM: 50,
    AUTO_BOTH_LT_MM: 200,
  }),
  /** Thông số mặc định cho Cắt nối cầu. */
  BRIDGE_CUT_DEFAULTS: Object.freeze({
    ENABLED: false,
    MAX_DISTANCE_MM: 25,
  }),
  /** Khổ tôn chuẩn trục Y mặc định (mm). */
  DEFAULT_MAX_Y_MM: 1200,
  /** Giới hạn chốt phụ trục X mặc định (mm). */
  DEFAULT_MAX_X_MM: 6100,
  /** Thông số mặc định cho bù đường cắt đứt cuối tấm theo lùi mép căn tấm (luôn cắt trọn vẹn). */
  RIP_CUT_DEFAULTS: Object.freeze({
    ACTUAL_SHEET_WIDTH_MIN_MM: 1203,
    ACTUAL_SHEET_WIDTH_MAX_MM: 1206,
    ACTUAL_SHEET_WIDTH_DEFAULT_MM: 1205,
    EDGE_SEEK_OFFSET_Y_MM: 2,
    OVERCUT_MM: 1,
    CLAMP_Y_TO_ZERO: true,
    ALWAYS_FULL_CUT: true,
  }),
  /** Các chế độ xử lý tôn thừa & băm xương phế liệu 2 tầng. */
  REMNANT_MODES: Object.freeze([
    {
      id: 'off',
      shortLabel: 'Tắt',
      label: 'Chỉ cắt phôi, không khoanh tôn thừa hay băm xương',
    },
    {
      id: 'rectangle',
      shortLabel: 'Chế độ 1: Khoanh chữ nhật + Băm xương',
      label: 'Tầng 1 khoanh chữ nhật lớn nhất (X ≥ 500, Y ≥ 100 mm, chia đoạn ≤ 3000 mm); Tầng 2 tự băm xương dải rác 500 mm',
    },
    {
      id: 'contour_follow',
      shortLabel: 'Chế độ 2: Bám biên giãn thực + Băm xương',
      label: 'Tầng 1 cắt bám biên giãn thực cách chi tiết ≥ 4 mm (đường thẳng, chéo, cung tròn); Tầng 2 tự băm xương dải rác 500 mm',
    },
    {
      id: 'skeleton_chop',
      shortLabel: 'Chế độ 3: Chỉ băm xương 500mm',
      label: 'Băm nhỏ toàn bộ dải xương phế liệu theo bước 500 mm từ sát mép chi tiết ra khung biên tôn thực tế',
    },
  ]),
  /** Thông số mặc định cho xử lý Tôn thừa & Băm xương 2 tầng. */
  REMNANT_DEFAULTS: Object.freeze({
    MODE: 'rectangle',
    CLEARANCE_MM: 4,
    MIN_RECT_X_MM: 500,
    MIN_RECT_Y_MM: 100,
    MIN_RECT_WIDTH_MM: 500,
    MIN_RECT_HEIGHT_MM: 100,
    MAX_SEGMENT_LENGTH_MM: 3000,
    CHOP_STEP_MM: 500,
    ROUND_CORNERS: true,
    ROUND_RADIUS_MM: 12,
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
