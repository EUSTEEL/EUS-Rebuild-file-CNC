import { CNC_GUARDRAILS } from '../core/index.js';

/**
 * Lớp dịch vụ lưu/đọc "Cài đặt xưởng" vào localStorage.
 * Tập trung toàn bộ thông số kích thước chuẩn xưởng tại 1 nơi duy nhất.
 */

export const WORKSHOP_SETTINGS_STORAGE_KEY = 'eus_rebuild_cnc_workshop_settings_v1';

export const DEFAULT_WORKSHOP_SETTINGS = Object.freeze({
  maxY: CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
  actualSheetWidthMm: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.ACTUAL_SHEET_WIDTH_DEFAULT_MM,
  edgeSeekOffsetY: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.EDGE_SEEK_OFFSET_Y_MM,
  edgeSeekOffsetX: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.EDGE_SEEK_OFFSET_X_MM,
  overcutMm: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.OVERCUT_MM,
  clampYToZero: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.CLAMP_Y_TO_ZERO,
  clampXToZero: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.CLAMP_X_TO_ZERO,
  remnantMinShortMm: CNC_GUARDRAILS.REMNANT_DEFAULTS.MIN_SHORT_EDGE_MM,
  remnantMinLongMm: CNC_GUARDRAILS.REMNANT_DEFAULTS.MIN_LONG_EDGE_MM,
  remnantClearanceMm: CNC_GUARDRAILS.REMNANT_DEFAULTS.CLEARANCE_MM,
  remnantMaxSegmentLengthMm: CNC_GUARDRAILS.REMNANT_DEFAULTS.MAX_SEGMENT_LENGTH_MM,
  microJointMm: CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.DEFAULT_MM,
  smallPartMaxXMm: CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.AUTO_MAX_X_MM,
  smallPartBothLtMm: CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.AUTO_BOTH_MAX_MM,
  bridgeMaxDistanceMm: CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.MAX_DISTANCE_MM,
  skeletonBridgeMaxDistanceMm:
    CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.SKELETON_BRIDGE_MAX_DISTANCE_MM,
  splitHalfMinSavingPerPierceMm: CNC_GUARDRAILS.SPLIT_HALF_MIN_SAVING_PER_PIERCE_MM,
  autoPilotUnsafeMinGainPct: CNC_GUARDRAILS.AUTO_PILOT_DEFAULTS.UNSAFE_MIN_EXTRA_GAIN_PCT,
  edit2DNudgeStepMm: CNC_GUARDRAILS.EDIT_2D_DEFAULTS.NUDGE_STEP_MM,
});

function toSafeNumber(value, fallback, minVal, maxVal) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(minVal, Math.min(maxVal, n));
}

function roundStep1(value) {
  const r = Math.round(value * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

export function sanitizeWorkshopSettings(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const minShort = toSafeNumber(
    src.remnantMinShortMm ?? src.remnantMinYMm,
    DEFAULT_WORKSHOP_SETTINGS.remnantMinShortMm,
    40,
    1200,
  );
  const minLong = Math.max(
    minShort,
    toSafeNumber(
      src.remnantMinLongMm ?? src.remnantMinXMm,
      DEFAULT_WORKSHOP_SETTINGS.remnantMinLongMm,
      100,
      3000,
    ),
  );
  return {
    maxY: toSafeNumber(src.maxY, DEFAULT_WORKSHOP_SETTINGS.maxY, 100, 3000),
    actualSheetWidthMm: toSafeNumber(
      src.actualSheetWidthMm,
      DEFAULT_WORKSHOP_SETTINGS.actualSheetWidthMm,
      100,
      3050,
    ),
    edgeSeekOffsetY: toSafeNumber(
      src.edgeSeekOffsetY,
      DEFAULT_WORKSHOP_SETTINGS.edgeSeekOffsetY,
      0,
      30,
    ),
    edgeSeekOffsetX: toSafeNumber(
      src.edgeSeekOffsetX,
      DEFAULT_WORKSHOP_SETTINGS.edgeSeekOffsetX,
      0,
      30,
    ),
    overcutMm: toSafeNumber(src.overcutMm, DEFAULT_WORKSHOP_SETTINGS.overcutMm, 0, 20),
    clampYToZero:
      typeof src.clampYToZero === 'boolean'
        ? src.clampYToZero
        : DEFAULT_WORKSHOP_SETTINGS.clampYToZero,
    clampXToZero:
      typeof src.clampXToZero === 'boolean'
        ? src.clampXToZero
        : DEFAULT_WORKSHOP_SETTINGS.clampXToZero,
    remnantMinShortMm: minShort,
    remnantMinLongMm: minLong,
    remnantClearanceMm: toSafeNumber(
      src.remnantClearanceMm,
      DEFAULT_WORKSHOP_SETTINGS.remnantClearanceMm,
      CNC_GUARDRAILS.MIN_REMNANT_GAP_MM,
      50,
    ),
    remnantMaxSegmentLengthMm: toSafeNumber(
      src.remnantMaxSegmentLengthMm,
      DEFAULT_WORKSHOP_SETTINGS.remnantMaxSegmentLengthMm,
      300,
      6000,
    ),
    microJointMm: toSafeNumber(
      src.microJointMm,
      DEFAULT_WORKSHOP_SETTINGS.microJointMm,
      CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.MIN_MM,
      CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.MAX_MM,
    ),
    smallPartMaxXMm: toSafeNumber(
      src.smallPartMaxXMm,
      DEFAULT_WORKSHOP_SETTINGS.smallPartMaxXMm,
      0,
      600,
    ),
    smallPartBothLtMm: toSafeNumber(
      src.smallPartBothLtMm,
      DEFAULT_WORKSHOP_SETTINGS.smallPartBothLtMm,
      0,
      600,
    ),
    bridgeMaxDistanceMm: toSafeNumber(
      src.bridgeMaxDistanceMm,
      DEFAULT_WORKSHOP_SETTINGS.bridgeMaxDistanceMm,
      2,
      100,
    ),
    skeletonBridgeMaxDistanceMm: toSafeNumber(
      src.skeletonBridgeMaxDistanceMm,
      DEFAULT_WORKSHOP_SETTINGS.skeletonBridgeMaxDistanceMm,
      CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.SKELETON_BRIDGE_MIN_MM,
      CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.SKELETON_BRIDGE_MAX_LIMIT_MM,
    ),
    splitHalfMinSavingPerPierceMm: toSafeNumber(
      src.splitHalfMinSavingPerPierceMm,
      DEFAULT_WORKSHOP_SETTINGS.splitHalfMinSavingPerPierceMm,
      0,
      1000,
    ),
    autoPilotUnsafeMinGainPct: toSafeNumber(
      src.autoPilotUnsafeMinGainPct,
      DEFAULT_WORKSHOP_SETTINGS.autoPilotUnsafeMinGainPct,
      0,
      30,
    ),
    edit2DNudgeStepMm: roundStep1(
      toSafeNumber(
        src.edit2DNudgeStepMm,
        DEFAULT_WORKSHOP_SETTINGS.edit2DNudgeStepMm,
        CNC_GUARDRAILS.EDIT_2D_DEFAULTS.NUDGE_STEP_MIN_MM,
        CNC_GUARDRAILS.EDIT_2D_DEFAULTS.NUDGE_STEP_MAX_MM,
      ),
    ),
  };
}

export function loadWorkshopSettings() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return { ...DEFAULT_WORKSHOP_SETTINGS };
    }
    const raw = window.localStorage.getItem(WORKSHOP_SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_WORKSHOP_SETTINGS };
    return sanitizeWorkshopSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_WORKSHOP_SETTINGS };
  }
}

export function saveWorkshopSettings(settings) {
  const sanitized = sanitizeWorkshopSettings(settings);
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(WORKSHOP_SETTINGS_STORAGE_KEY, JSON.stringify(sanitized));
    }
  } catch {
    // Bỏ qua nếu trình duyệt chặn localStorage
  }
  return sanitized;
}

export function resetWorkshopSettings() {
  return saveWorkshopSettings(DEFAULT_WORKSHOP_SETTINGS);
}
