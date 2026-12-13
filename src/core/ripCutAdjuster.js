import { CNC_GUARDRAILS } from './cncConstants.js';
import { identifyRipCut } from './sheetValidator.js';

/**
 * Bộ điều chỉnh đường Rip Cut cuối tấm bù theo:
 * - Khổ tôn thực (1203–1206 mm, mặc định 1205 mm)
 * - Offset Edge Seek trục Y (mặc định 2 mm)
 * - Cắt lố mỗi đầu (mặc định 1 mm)
 * - Công tắc khóa tọa độ Y >= 0 (tránh soft-limit âm trục Y khi máy khóa)
 */

function round1(value) {
  const r = Math.round(value * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

/**
 * Tính khoảng tọa độ Y mới [yLow, yHigh] cho đường Rip Cut.
 */
export function computeRipCutYRange(options = {}) {
  const defaults = CNC_GUARDRAILS.RIP_CUT_DEFAULTS;
  const actualSheetWidthMm = options.actualSheetWidthMm ?? defaults.ACTUAL_SHEET_WIDTH_DEFAULT_MM;
  const edgeSeekOffsetY = options.edgeSeekOffsetY ?? defaults.EDGE_SEEK_OFFSET_Y_MM;
  const overcutMm = options.overcutMm ?? defaults.OVERCUT_MM;
  const clampYToZero = options.clampYToZero ?? defaults.CLAMP_Y_TO_ZERO;

  if (
    !Number.isFinite(actualSheetWidthMm) ||
    !Number.isFinite(edgeSeekOffsetY) ||
    !Number.isFinite(overcutMm)
  ) {
    throw new TypeError('Thông số bù Rip Cut phải là số hữu hạn.');
  }

  const rawYLow = round1(-edgeSeekOffsetY - overcutMm);
  const yLow = clampYToZero ? Math.max(0, rawYLow) : rawYLow;
  const yHigh = round1(actualSheetWidthMm - edgeSeekOffsetY + overcutMm);

  return {
    rawYLow,
    yLow,
    yHigh,
    actualSheetWidthMm,
    edgeSeekOffsetY,
    overcutMm,
    clampYToZero: Boolean(clampYToZero),
  };
}

/**
 * Kéo dài 2 đầu đường Rip Cut trong chương trình CNC (bất biến, không sửa đối tượng gốc).
 * @param {{ contours: Array }} program Chương trình đã parse từ parseSeYoungCnc.
 * @param {{
 *   actualSheetWidthMm?: number,
 *   edgeSeekOffsetY?: number,
 *   overcutMm?: number,
 *   clampYToZero?: boolean
 * }} [options]
 */
export function adjustRipCut(program, options = {}) {
  if (!program || !Array.isArray(program.contours)) {
    throw new TypeError('Chương trình CNC đầu vào không hợp lệ.');
  }

  const ripCut = identifyRipCut(program.contours);
  if (!ripCut) {
    return {
      program,
      adjusted: false,
      ripCutInfo: null,
    };
  }

  const yRange = computeRipCutYRange(options);
  const originalStartY = ripCut.startPoint.y;
  const originalEndY = ripCut.endPoint.y;
  const isBottomToTop = originalStartY <= originalEndY;

  const adjustedStartY = isBottomToTop ? yRange.yLow : yRange.yHigh;
  const adjustedEndY = isBottomToTop ? yRange.yHigh : yRange.yLow;

  const updatedContours = program.contours.map((contour) => {
    if (contour.id !== ripCut.id) return contour;

    const updatedSegments = contour.segments.map((seg, idx) => {
      const isFirst = idx === 0;
      const isLast = idx === contour.segments.length - 1;
      return {
        ...seg,
        from: isFirst ? { ...seg.from, y: adjustedStartY } : { ...seg.from },
        to: isLast ? { ...seg.to, y: adjustedEndY } : { ...seg.to },
      };
    });

    return {
      ...contour,
      startPoint: { ...contour.startPoint, y: adjustedStartY },
      endPoint: { ...contour.endPoint, y: adjustedEndY },
      segments: updatedSegments,
    };
  });

  return {
    program: {
      ...program,
      contours: updatedContours,
    },
    adjusted: true,
    ripCutInfo: {
      contourId: ripCut.id,
      x: ripCut.startPoint.x,
      originalStartY,
      originalEndY,
      adjustedStartY,
      adjustedEndY,
      ...yRange,
    },
  };
}
