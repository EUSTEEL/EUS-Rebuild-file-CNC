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
      alwaysFullCut: true,
      ...yRange,
    },
  };
}

/**
 * Khóa cứng đường cắt đứt cuối tấm luôn cắt trọn vẹn 100% chiều dài (từ yLow đến yHigh):
 * - Nếu đầu Trên cắt lố ngoài khổ (yHigh > maxY) mà đầu Dưới nằm trong tôn (yLow >= 0):
 *   bắt buộc khóa hướng đi từ yLow -> yHigh (preserveDirection = true) để tránh đục mồi ngoài mép tôn máy Bodor.
 * - Đối xứng khi mở khóa Y >= 0 (yLow < 0) mà yHigh <= maxY:
 *   bắt buộc đi từ yHigh -> yLow (preserveDirection = true) để tránh đục mồi ở Y < 0.
 * - Khi cả 2 đầu đều nằm trong khổ an toàn [0, maxY]: chọn đầu gần đầu cắt hiện tại nhất.
 * Tuyệt đối KHÔNG cắt ngắn hay xóa đoạn khi trùng mảng tôn thừa.
 */
export function buildFullRipCutContour(
  ripCutEntry,
  cursorPoint = null,
  maxY = CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
) {
  if (!ripCutEntry?.contour?.segments?.length) return null;
  const orig = ripCutEntry.contour;
  const x = round1(orig.startPoint.x);
  const yLow = round1(Math.min(orig.startPoint.y, orig.endPoint.y));
  const yHigh = round1(Math.max(orig.startPoint.y, orig.endPoint.y));
  const safeMaxY = Number.isFinite(maxY) ? maxY : CNC_GUARDRAILS.DEFAULT_MAX_Y_MM;

  const pLow = { x, y: yLow, z: 0 };
  const pHigh = { x, y: yHigh, z: 0 };

  const lowInSheet = yLow >= -1e-6;
  const highInSheet = yHigh <= safeMaxY + 0.05;

  let start = pLow;
  let end = pHigh;
  let preserveDirection = false;

  if (lowInSheet && !highInSheet) {
    start = pLow;
    end = pHigh;
    preserveDirection = true;
  } else if (!lowInSheet && highInSheet) {
    start = pHigh;
    end = pLow;
    preserveDirection = true;
  } else if (cursorPoint && Number.isFinite(cursorPoint.x) && Number.isFinite(cursorPoint.y)) {
    const dLow = Math.hypot(cursorPoint.x - pLow.x, cursorPoint.y - pLow.y);
    const dHigh = Math.hypot(cursorPoint.x - pHigh.x, cursorPoint.y - pHigh.y);
    if (dHigh < dLow) {
      start = pHigh;
      end = pLow;
    }
  }

  return {
    ...orig,
    role: 'rip_cut',
    alwaysFullCut: true,
    preserveDirection,
    startPoint: { ...start },
    endPoint: { ...end },
    segments: [{ type: 'G01', from: { ...start }, to: { ...end } }],
    isClosed: false,
  };
}
