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
    { id: 'standard', label: 'Tiêu chuẩn (giữ thứ tự gốc)' },
    { id: 'shortest_path', label: 'Tối ưu quãng đường chạy không tải' },
    { id: 'chop_skeleton', label: 'Cắt kèm băm xương 500mm' },
  ]),
  /** Khổ tôn chuẩn trục Y mặc định (mm). */
  DEFAULT_MAX_Y_MM: 1200,
  /** Giới hạn chốt phụ trục X mặc định (mm). */
  DEFAULT_MAX_X_MM: 6100,
  /** Thông số mặc định cho bù đường Rip Cut theo Edge Seek Y. */
  RIP_CUT_DEFAULTS: Object.freeze({
    ACTUAL_SHEET_WIDTH_MIN_MM: 1203,
    ACTUAL_SHEET_WIDTH_MAX_MM: 1206,
    ACTUAL_SHEET_WIDTH_DEFAULT_MM: 1205,
    EDGE_SEEK_OFFSET_Y_MM: 2,
    OVERCUT_MM: 1,
    CLAMP_Y_TO_ZERO: true,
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
