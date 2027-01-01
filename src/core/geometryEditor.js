import { CNC_GUARDRAILS } from './cncConstants.js';
import {
  CAMDUCT_ERROR_CODES,
  computeContourBounds,
  computeSheetBounds,
  distancePointToContourExact,
  identifyRipCut,
  isPointInPolygon,
  resolveMaxAllowedPartY,
  sampleContourPoints,
  validateSheet,
} from './sheetValidator.js';

/**
 * Lõi chỉnh sửa hình học 2D trực tiếp cho chương trình CNC SeYoung / Bodor.
 * Lớp lõi thuần JS — tuyệt đối không phụ thuộc DOM hay React.
 *
 * Khả năng chính:
 * - Gom trọn cây con lồng phôi (Cấp 1/2/3 & đường chia nội bộ dấu ngã) khi biến đổi/xóa.
 * - Tịnh tiến & xoay cứng 3 chế độ (90°, 180°, góc tự do) với tâm xoay làm tròn 0.1 mm
 *   giúp sai số làm tròn 0.000 mm cho 90°/180°, bảo toàn tuyệt đối bán kính R & chiều cung G02/G03.
 * - Xóa trực tiếp nét cắt lạ CAMduct hoặc chi tiết đang chọn (giữ ổn định contour.id còn lại).
 * - Kiểm tra va chạm giữa các phôi & vượt khổ (X < 0, Y < 0, Y > maxY, X > maxX, chạm đường cắt đứt)
 *   theo thời gian thực 60 FPS.
 * - Quản lý lịch sử Hoàn tác / Làm lại & Khôi phục bố trí gốc độc lập từng tấm.
 */

const EPS = 1e-6;
const BOUND_TOL_MM = 0.05;
const GAP_TOL_MM = 0.05;
const RIP_TOUCH_TOL_MM = 0.1;
const DEFAULT_RIP_GAP_MM = 4.0;
const DEFAULT_MAX_HISTORY_STEPS = 50;

export const DEFAULT_MIN_PART_GAP_MM = CNC_GUARDRAILS.EDIT_2D_DEFAULTS.MIN_PART_GAP_MM;

export const EDIT_COLLISION_CODES = Object.freeze({
  PART_COLLISION: 'PART_COLLISION',
  EXCEEDS_MIN_X: 'EXCEEDS_MIN_X',
  EXCEEDS_MIN_Y: 'EXCEEDS_MIN_Y',
  EXCEEDS_MAX_Y: 'EXCEEDS_MAX_Y',
  EXCEEDS_MAX_X: 'EXCEEDS_MAX_X',
  TOUCHES_RIP_CUT: 'TOUCHES_RIP_CUT',
});

export function round1(value) {
  const r = Math.round(value * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

function clonePoint(pt) {
  return {
    x: pt.x,
    y: pt.y,
    z: pt.z ?? 0,
  };
}

function cloneSegment(seg) {
  const copy = {
    type: seg.type,
    from: clonePoint(seg.from),
    to: clonePoint(seg.to),
  };
  if (seg.radius !== undefined) copy.radius = seg.radius;
  if (seg.isBridge) copy.isBridge = true;
  if (seg.bridgeKind) copy.bridgeKind = seg.bridgeKind;
  return copy;
}

export function cloneContour(contour) {
  return {
    ...contour,
    startPoint: clonePoint(contour.startPoint ?? contour.segments?.[0]?.from ?? { x: 0, y: 0, z: 0 }),
    endPoint: clonePoint(
      contour.endPoint ??
        contour.segments?.[contour.segments.length - 1]?.to ??
        contour.startPoint ?? { x: 0, y: 0, z: 0 },
    ),
    segments: (contour.segments || []).map(cloneSegment),
  };
}

export function cloneProgram(program) {
  if (!program || !Array.isArray(program.contours)) return program;
  return {
    ...program,
    contours: program.contours.map(cloneContour),
  };
}

function resolveRotationTrig(angleDeg) {
  const norm = ((angleDeg % 360) + 360) % 360;
  if (Math.abs(norm) < 1e-9 || Math.abs(norm - 360) < 1e-9) {
    return { cos: 1, sin: 0, isRightAngle: true };
  }
  if (Math.abs(norm - 90) < 1e-9) {
    return { cos: 0, sin: 1, isRightAngle: true };
  }
  if (Math.abs(norm - 180) < 1e-9) {
    return { cos: -1, sin: 0, isRightAngle: true };
  }
  if (Math.abs(norm - 270) < 1e-9) {
    return { cos: 0, sin: -1, isRightAngle: true };
  }
  const rad = (angleDeg * Math.PI) / 180;
  return { cos: Math.cos(rad), sin: Math.sin(rad), isRightAngle: false };
}

function transformPointRaw(pt, dx, dy, cos, sin, pivot, roundCoords) {
  const rx = pivot ? pivot.x + (pt.x - pivot.x) * cos - (pt.y - pivot.y) * sin : pt.x;
  const ry = pivot ? pivot.y + (pt.x - pivot.x) * sin + (pt.y - pivot.y) * cos : pt.y;
  const nx = rx + dx;
  const ny = ry + dy;
  return {
    x: roundCoords ? round1(nx) : nx,
    y: roundCoords ? round1(ny) : ny,
    z: roundCoords ? round1(pt.z ?? 0) : (pt.z ?? 0),
  };
}

/**
 * Đảm bảo bán kính R của cung tròn G02/G03 luôn hợp lệ (2*|R| >= chord) sau làm tròn SeYoung 0.1 mm.
 * Với tịnh tiến và xoay 90°/180°, chord không đổi nên giữ nguyên 100.000% bán kính R gốc.
 */
function ensureValidArcRadiusAfterRounding(from, to, radius, isRightAngleOrTranslate) {
  if (isRightAngleOrTranslate || !Number.isFinite(radius)) {
    return radius;
  }
  const absR = Math.abs(radius);
  const chord = Math.hypot(to.x - from.x, to.y - from.y);
  if (chord <= 2 * absR + 1e-7) {
    return radius;
  }
  const minSafeAbsR = Math.ceil((chord / 2) * 10) / 10;
  return radius < 0 ? -minSafeAbsR : minSafeAbsR;
}

/**
 * Gom toàn bộ ID contour thuộc cây con của các phôi được chọn (lỗ Cấp 1, phôi Cấp 2,
 * lỗ Cấp 3 và đường chia nội bộ dấu ngã). Tuyệt đối loại trừ đường cắt đứt cuối tấm (rip_cut).
 */
export function collectSubtreeContourIds(validation, selectedIds) {
  const result = new Set();
  const idList = Array.isArray(selectedIds)
    ? selectedIds
    : selectedIds instanceof Set
      ? Array.from(selectedIds)
      : [];

  if (idList.length === 0) return result;

  if (!validation?.classifiedContours?.length) {
    for (const id of idList) {
      if (Number.isFinite(id)) result.add(id);
    }
    return result;
  }

  const byId = new Map(validation.classifiedContours.map((item) => [item.id, item]));
  const queue = [];

  for (const id of idList) {
    const item = byId.get(id);
    if (!item || item.role === 'rip_cut') continue;
    if (!result.has(id)) {
      result.add(id);
      queue.push(item);
    }
  }

  while (queue.length > 0) {
    const curr = queue.shift();
    for (const childId of curr.childIds || []) {
      if (result.has(childId)) continue;
      const child = byId.get(childId);
      if (!child || child.role === 'rip_cut') continue;
      result.add(childId);
      queue.push(child);
    }
  }

  return result;
}

/**
 * Tính tâm xoay chuẩn hóa (làm tròn 0.1 mm bằng round1) cho cụm contour được chọn.
 * Làm tròn pivot trước khi xoay giúp phép xoay 90°/180° đạt sai số 0.000 mm trên mọi đỉnh,
 * cung tròn và đường chia dấu ngã.
 */
export function computeSelectionPivot(program, contourIdSet) {
  const contours = Array.isArray(program) ? program : program?.contours ?? [];
  const idSet = contourIdSet instanceof Set ? contourIdSet : new Set(contourIdSet || []);
  const selected = contours.filter((c) => idSet.has(c.id));
  if (selected.length === 0) return { x: 0, y: 0 };

  const bounds = computeSheetBounds(selected);
  return {
    x: round1((bounds.minX + bounds.maxX) / 2),
    y: round1((bounds.minY + bounds.maxY) / 2),
  };
}

/**
 * Biến đổi cứng (tịnh tiến & xoay thuần túy, det = +1) một contour duy nhất:
 * - Bảo toàn tuyệt đối kiểu cung G02/G03 và bán kính R.
 * - Duy trì tính liên tục đầu-cuối giữa các đoạn và tính khép kín cho contour kín.
 */
export function transformContourRigid(contour, options = {}) {
  if (!contour || !Array.isArray(contour.segments) || contour.segments.length === 0) {
    return cloneContour(contour);
  }

  const dx = Number.isFinite(options.dx) ? options.dx : 0;
  const dy = Number.isFinite(options.dy) ? options.dy : 0;
  const angleDeg = Number.isFinite(options.angleDeg) ? options.angleDeg : 0;
  const roundCoords = options.roundCoords ?? true;
  const { cos, sin, isRightAngle } = resolveRotationTrig(angleDeg);
  const pivot = angleDeg !== 0 ? options.pivot ?? { x: 0, y: 0 } : null;
  const roundedPivot = pivot && roundCoords ? { x: round1(pivot.x), y: round1(pivot.y) } : pivot;
  const effDx = roundCoords ? round1(dx) : dx;
  const effDy = roundCoords ? round1(dy) : dy;

  const origStart = contour.startPoint ?? contour.segments[0].from;
  const firstPt = transformPointRaw(origStart, effDx, effDy, cos, sin, roundedPivot, roundCoords);

  const newSegments = [];
  let prevPt = firstPt;
  const segCount = contour.segments.length;

  for (let i = 0; i < segCount; i += 1) {
    const seg = contour.segments[i];
    const isLast = i === segCount - 1;
    const rawTo =
      isLast && contour.isClosed
        ? clonePoint(firstPt)
        : transformPointRaw(seg.to, effDx, effDy, cos, sin, roundedPivot, roundCoords);

    const nextSeg = {
      type: seg.type,
      from: clonePoint(prevPt),
      to: clonePoint(rawTo),
    };

    if (seg.type === 'G02' || seg.type === 'G03') {
      nextSeg.radius = ensureValidArcRadiusAfterRounding(
        nextSeg.from,
        nextSeg.to,
        seg.radius,
        isRightAngle,
      );
    } else if (seg.radius !== undefined) {
      nextSeg.radius = seg.radius;
    }

    if (seg.isBridge) nextSeg.isBridge = true;
    if (seg.bridgeKind) nextSeg.bridgeKind = seg.bridgeKind;

    newSegments.push(nextSeg);
    prevPt = nextSeg.to;
  }

  return {
    ...contour,
    startPoint: clonePoint(firstPt),
    endPoint: clonePoint(prevPt),
    segments: newSegments,
  };
}

/**
 * Tịnh tiến một phôi hoặc cụm nhiều phôi (tự kéo theo cây con lồng phôi & đường chia dấu ngã).
 */
export function translateProgramContours(program, validation, selectedIds, dx, dy, options = {}) {
  if (!program || !Array.isArray(program.contours)) {
    throw new TypeError('Chương trình CNC đầu vào không hợp lệ.');
  }
  const roundCoords = options.roundCoords ?? true;
  const effDx = roundCoords ? round1(dx) : dx;
  const effDy = roundCoords ? round1(dy) : dy;

  const targetSet =
    options.includeDescendants === false
      ? new Set(selectedIds || [])
      : collectSubtreeContourIds(validation, selectedIds);

  if (targetSet.size === 0 || (Math.abs(effDx) < EPS && Math.abs(effDy) < EPS)) {
    return {
      program,
      movedContourIds: [],
      delta: { dx: effDx, dy: effDy },
    };
  }

  const nextContours = program.contours.map((contour) =>
    targetSet.has(contour.id)
      ? transformContourRigid(contour, { dx: effDx, dy: effDy, angleDeg: 0, roundCoords })
      : cloneContour(contour),
  );

  return {
    program: {
      ...program,
      contours: nextContours,
    },
    movedContourIds: Array.from(targetSet),
    delta: { dx: effDx, dy: effDy },
  };
}

/**
 * Xoay cứng 3 chế độ (90°, 180°, hoặc góc tự do) cho một phôi hoặc cụm nhiều phôi.
 * Tâm xoay mặc định làm tròn 0.1 mm bằng computeSelectionPivot để xoay 90°/180° đạt sai số 0.000 mm.
 */
export function rotateProgramContours(program, validation, selectedIds, angleDeg, options = {}) {
  if (!program || !Array.isArray(program.contours)) {
    throw new TypeError('Chương trình CNC đầu vào không hợp lệ.');
  }
  if (typeof angleDeg !== 'number' || !Number.isFinite(angleDeg)) {
    throw new TypeError('Góc xoay phải là số hữu hạn.');
  }

  const roundCoords = options.roundCoords ?? true;
  const targetSet =
    options.includeDescendants === false
      ? new Set(selectedIds || [])
      : collectSubtreeContourIds(validation, selectedIds);

  if (targetSet.size === 0 || Math.abs(angleDeg % 360) < 1e-9) {
    return {
      program,
      rotatedContourIds: [],
      pivot: { x: 0, y: 0 },
      angleDeg,
    };
  }

  const rawPivot = options.pivot ?? computeSelectionPivot(program, targetSet);
  const pivot = roundCoords ? { x: round1(rawPivot.x), y: round1(rawPivot.y) } : rawPivot;

  const nextContours = program.contours.map((contour) =>
    targetSet.has(contour.id)
      ? transformContourRigid(contour, { dx: 0, dy: 0, angleDeg, pivot, roundCoords })
      : cloneContour(contour),
  );

  return {
    program: {
      ...program,
      contours: nextContours,
    },
    rotatedContourIds: Array.from(targetSet),
    pivot,
    angleDeg,
  };
}

/**
 * Lấy danh sách ID các nét cắt lạ CAMduct (STRAY_CUT_INSIDE_PART) có thể xóa nhanh 1 chạm.
 */
export function getDeletableCamductStrayIds(validation) {
  if (!validation?.camductErrors?.length) return [];
  const ids = new Set();
  for (const err of validation.camductErrors) {
    if (err.code === CAMDUCT_ERROR_CODES.STRAY_CUT_INSIDE_PART) {
      for (const id of err.contourIds || []) {
        ids.add(id);
      }
    }
  }
  return Array.from(ids);
}

/**
 * Tìm nét lỗi CAMduct (đường cắt lạ, lỗ hở, chi tiết hở) nằm gần tọa độ chuột (x, y) nhất.
 */
export function findStrayOrErrorContourAtPoint(validation, x, y, toleranceMm = 8) {
  if (!validation?.camductErrors?.length || !validation?.classifiedContours?.length) return null;

  const errorIdSet = new Set();
  for (const err of validation.camductErrors) {
    if (
      err.code === CAMDUCT_ERROR_CODES.STRAY_CUT_INSIDE_PART ||
      err.code === CAMDUCT_ERROR_CODES.OPEN_HOLE_CONTOUR ||
      err.code === CAMDUCT_ERROR_CODES.OPEN_PART_CONTOUR
    ) {
      for (const id of err.contourIds || []) {
        errorIdSet.add(id);
      }
    }
  }

  if (errorIdSet.size === 0) return null;

  const pt = { x, y };
  let best = null;
  let bestDist = toleranceMm;

  for (const item of validation.classifiedContours) {
    if (!errorIdSet.has(item.id) || item.role === 'rip_cut') continue;
    const b = item.bounds;
    if (
      x < b.minX - toleranceMm ||
      x > b.maxX + toleranceMm ||
      y < b.minY - toleranceMm ||
      y > b.maxY + toleranceMm
    ) {
      continue;
    }
    const d = distancePointToContourExact(pt, item.contour);
    if (d <= bestDist) {
      bestDist = d;
      best = item;
    }
  }

  return best;
}

/**
 * Tìm toàn bộ chi tiết (role === 'part') nằm trong hoặc chạm khung quét chọn hình chữ nhật.
 */
export function findPartsInSelectionBox(validation, box) {
  if (!validation?.parts?.length || !box) return [];
  const minX = Math.min(box.x1, box.x2);
  const maxX = Math.max(box.x1, box.x2);
  const minY = Math.min(box.y1, box.y2);
  const maxY = Math.max(box.y1, box.y2);

  const matched = [];
  for (const part of validation.parts) {
    const b = part.bounds;
    const overlaps = b.maxX >= minX && b.minX <= maxX && b.maxY >= minY && b.minY <= maxY;
    if (!overlaps) continue;

    // Ưu tiên khớp chính xác: có ít nhất 1 đỉnh nằm trong hộp hoặc khung bao nằm trọn trong hộp
    const contained = b.minX >= minX && b.maxX <= maxX && b.minY >= minY && b.maxY <= maxY;
    if (contained) {
      matched.push(part.id);
      continue;
    }
    const poly = sampleContourPoints(part.contour, 15);
    const hasPointInside = poly.some(
      (p) => p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY,
    );
    if (hasPointInside || isPointInPolygon({ x: (minX + maxX) / 2, y: (minY + maxY) / 2 }, poly)) {
      matched.push(part.id);
    }
  }

  return matched;
}

/**
 * Xóa trực tiếp nét cắt lạ CAMduct hoặc các chi tiết đang chọn khỏi chương trình CNC.
 * - Tuyệt đối không xóa đường cắt đứt cuối tấm (rip_cut).
 * - Giữ nguyên contour.id của các contour còn lại để không làm lệch map override (Gap / Nối cầu / Điểm đầu).
 */
export function deleteProgramContours(program, validation, targetIds, options = {}) {
  if (!program || !Array.isArray(program.contours)) {
    throw new TypeError('Chương trình CNC đầu vào không hợp lệ.');
  }

  const includeDescendants = options.includeDescendants ?? true;
  const rawIds = Array.isArray(targetIds)
    ? targetIds
    : targetIds instanceof Set
      ? Array.from(targetIds)
      : [];

  if (rawIds.length === 0) {
    return { program, deletedContourIds: [] };
  }

  const ripCutId = validation?.ripCut?.id ?? identifyRipCut(program.contours)?.id ?? null;
  const byId = new Map((validation?.classifiedContours || []).map((c) => [c.id, c]));

  const singleErrorIds = new Set();
  for (const err of validation?.camductErrors || []) {
    if (
      err.code === CAMDUCT_ERROR_CODES.STRAY_CUT_INSIDE_PART ||
      err.code === CAMDUCT_ERROR_CODES.OPEN_HOLE_CONTOUR
    ) {
      for (const id of err.contourIds || []) singleErrorIds.add(id);
    }
  }

  const toDelete = new Set();
  for (const id of rawIds) {
    if (id === ripCutId) continue;
    if (!includeDescendants || singleErrorIds.has(id)) {
      toDelete.add(id);
      continue;
    }
    const item = byId.get(id);
    if (!item) {
      toDelete.add(id);
      continue;
    }
    const sub = collectSubtreeContourIds(validation, [id]);
    for (const sid of sub) {
      if (sid !== ripCutId) toDelete.add(sid);
    }
  }

  if (toDelete.size === 0) {
    return { program, deletedContourIds: [] };
  }

  const nextContours = program.contours
    .filter((c) => !toDelete.has(c.id))
    .map(cloneContour);

  return {
    program: {
      ...program,
      contours: nextContours,
    },
    deletedContourIds: Array.from(toDelete),
  };
}

/**
 * Tính tọa độ X đề xuất cho đường cắt đứt cuối tấm (mặc định cách biên phôi phải nhất 4.0 mm).
 */
export function computeRecommendedRipCutX(validation, gapMm = DEFAULT_RIP_GAP_MM) {
  if (!validation?.partsBounds || !validation.parts?.length) return null;
  return round1(Math.max(gapMm, validation.partsBounds.maxX + gapMm));
}

/**
 * Cập nhật tọa độ X của đường cắt đứt cuối tấm (giữ nguyên đoạn Y để adjustRipCut xử lý tiếp).
 */
export function updateRipCutX(program, newX, options = {}) {
  if (!program || !Array.isArray(program.contours)) {
    throw new TypeError('Chương trình CNC đầu vào không hợp lệ.');
  }
  if (typeof newX !== 'number' || !Number.isFinite(newX)) {
    throw new TypeError('Tọa độ X đường cắt đứt phải là số hữu hạn.');
  }

  const targetX = round1(Math.max(DEFAULT_RIP_GAP_MM, newX));
  const ripId = options.ripCutId ?? identifyRipCut(program.contours)?.id ?? null;
  if (ripId === null) {
    return { program, updated: false, ripCutId: null, x: null };
  }

  let updated = false;
  const nextContours = program.contours.map((contour) => {
    if (contour.id !== ripId) return cloneContour(contour);
    updated = true;
    return {
      ...contour,
      startPoint: { ...clonePoint(contour.startPoint), x: targetX },
      endPoint: { ...clonePoint(contour.endPoint), x: targetX },
      segments: contour.segments.map((seg) => ({
        ...cloneSegment(seg),
        from: { ...clonePoint(seg.from), x: targetX },
        to: { ...clonePoint(seg.to), x: targetX },
      })),
    };
  });

  return {
    program: updated ? { ...program, contours: nextContours } : program,
    updated,
    ripCutId: ripId,
    x: targetX,
  };
}

/**
 * Tự động đẩy đường cắt đứt cuối tấm sang phải nếu sau khi dời/xoay có phôi chạm/vượt ripCutX - gapMm.
 * Lưu ý: Nếu đẩy vượt maxX (6100 mm), validateSheet vẫn phát hiện và cảnh báo EXCEEDS_MAX_X bình thường.
 */
export function applyAutoShiftRipCutIfNeeded(program, knownRipCutId, options = {}) {
  const gapMm = options.gapMm ?? DEFAULT_RIP_GAP_MM;
  const ripContour =
    knownRipCutId != null
      ? program.contours.find((c) => c.id === knownRipCutId)
      : identifyRipCut(program.contours);
  if (!ripContour) {
    return { program, shifted: false, ripCutX: null };
  }

  const nonRip = program.contours.filter((c) => c.id !== ripContour.id);
  if (nonRip.length === 0) {
    return { program, shifted: false, ripCutX: ripContour.startPoint.x };
  }

  const partsBounds = computeSheetBounds(nonRip);
  const currentRipX = ripContour.startPoint.x;
  const requiredRipX = round1(partsBounds.maxX + gapMm);

  if (requiredRipX > currentRipX + 0.05) {
    const res = updateRipCutX(program, requiredRipX, { ripCutId: ripContour.id });
    return { program: res.program, shifted: res.updated, ripCutX: res.x };
  }

  return { program, shifted: false, ripCutX: currentRipX };
}

// ============================================================================
// BỘ KIỂM TRA VA CHẠM & VƯỢT KHỔ THEO THỜI GIAN THỰC (60 FPS)
// ============================================================================

function segmentsIntersectInclusiveXY(a1x, a1y, a2x, a2y, b1x, b1y, b2x, b2y) {
  const o1 = (a2x - a1x) * (b1y - a1y) - (a2y - a1y) * (b1x - a1x);
  const o2 = (a2x - a1x) * (b2y - a1y) - (a2y - a1y) * (b2x - a1x);
  const o3 = (b2x - b1x) * (a1y - b1y) - (b2y - b1y) * (a1x - b1x);
  const o4 = (b2x - b1x) * (a2y - b1y) - (b2y - b1y) * (a2x - b1x);

  if (
    ((o1 > EPS && o2 < -EPS) || (o1 < -EPS && o2 > EPS)) &&
    ((o3 > EPS && o4 < -EPS) || (o3 < -EPS && o4 > EPS))
  ) {
    return true;
  }
  if (
    Math.abs(o1) <= EPS &&
    b1x >= (a1x < a2x ? a1x : a2x) - EPS &&
    b1x <= (a1x > a2x ? a1x : a2x) + EPS &&
    b1y >= (a1y < a2y ? a1y : a2y) - EPS &&
    b1y <= (a1y > a2y ? a1y : a2y) + EPS
  ) {
    return true;
  }
  if (
    Math.abs(o2) <= EPS &&
    b2x >= (a1x < a2x ? a1x : a2x) - EPS &&
    b2x <= (a1x > a2x ? a1x : a2x) + EPS &&
    b2y >= (a1y < a2y ? a1y : a2y) - EPS &&
    b2y <= (a1y > a2y ? a1y : a2y) + EPS
  ) {
    return true;
  }
  if (
    Math.abs(o3) <= EPS &&
    a1x >= (b1x < b2x ? b1x : b2x) - EPS &&
    a1x <= (b1x > b2x ? b1x : b2x) + EPS &&
    a1y >= (b1y < b2y ? b1y : b2y) - EPS &&
    a1y <= (b1y > b2y ? b1y : b2y) + EPS
  ) {
    return true;
  }
  if (
    Math.abs(o4) <= EPS &&
    a2x >= (b1x < b2x ? b1x : b2x) - EPS &&
    a2x <= (b1x > b2x ? b1x : b2x) + EPS &&
    a2y >= (b1y < b2y ? b1y : b2y) - EPS &&
    a2y <= (b1y > b2y ? b1y : b2y) + EPS
  ) {
    return true;
  }
  return false;
}

function aabbOverlap(a, b, pad = 0) {
  return !(
    a.maxX < b.minX - pad ||
    a.minX > b.maxX + pad ||
    a.maxY < b.minY - pad ||
    a.minY > b.maxY + pad
  );
}

function polygonsEdgeIntersectOffset(polyA, dxA, dyA, boundsA, polyB, boundsB) {
  const lenA = polyA.length - 1;
  const lenB = polyB.length - 1;
  if (lenA <= 0 || lenB <= 0) return false;

  const bMinXAll = boundsB.minX - EPS;
  const bMaxXAll = boundsB.maxX + EPS;
  const bMinYAll = boundsB.minY - EPS;
  const bMaxYAll = boundsB.maxY + EPS;

  const aMinXAll = boundsA.minX - EPS;
  const aMaxXAll = boundsA.maxX + EPS;
  const aMinYAll = boundsA.minY - EPS;
  const aMaxYAll = boundsA.maxY + EPS;

  // Tiền lọc các cạnh của polyB có hộp bao chạm boundsA (giảm mạnh O(N*M) trên cung tròn lớn như 304.CNC)
  const activeB = [];
  for (let j = 0; j < lenB; j += 1) {
    const b1 = polyB[j];
    const b2 = polyB[j + 1];
    const bxMin = b1.x < b2.x ? b1.x : b2.x;
    const bxMax = b1.x > b2.x ? b1.x : b2.x;
    const byMin = b1.y < b2.y ? b1.y : b2.y;
    const byMax = b1.y > b2.y ? b1.y : b2.y;
    if (bxMax < aMinXAll || bxMin > aMaxXAll || byMax < aMinYAll || byMin > aMaxYAll) {
      continue;
    }
    activeB.push(j);
  }
  const activeBLen = activeB.length;
  if (activeBLen === 0) return false;

  for (let i = 0; i < lenA; i += 1) {
    const p1 = polyA[i];
    const p2 = polyA[i + 1];
    const a1x = p1.x + dxA;
    const a1y = p1.y + dyA;
    const a2x = p2.x + dxA;
    const a2y = p2.y + dyA;
    const aMinX = a1x < a2x ? a1x : a2x;
    const aMaxX = a1x > a2x ? a1x : a2x;
    const aMinY = a1y < a2y ? a1y : a2y;
    const aMaxY = a1y > a2y ? a1y : a2y;
    if (aMaxX < bMinXAll || aMinX > bMaxXAll || aMaxY < bMinYAll || aMinY > bMaxYAll) {
      continue;
    }
    for (let k = 0; k < activeBLen; k += 1) {
      const j = activeB[k];
      const b1 = polyB[j];
      const b2 = polyB[j + 1];
      const bxMin = b1.x < b2.x ? b1.x : b2.x;
      const bxMax = b1.x > b2.x ? b1.x : b2.x;
      const byMin = b1.y < b2.y ? b1.y : b2.y;
      const byMax = b1.y > b2.y ? b1.y : b2.y;
      if (
        aMaxX < bxMin - EPS ||
        aMinX > bxMax + EPS ||
        aMaxY < byMin - EPS ||
        aMinY > byMax + EPS
      ) {
        continue;
      }
      if (segmentsIntersectInclusiveXY(a1x, a1y, a2x, a2y, b1.x, b1.y, b2.x, b2.y)) {
        return true;
      }
    }
  }
  return false;
}

function pointToSegmentDistSqXY(px, py, s1x, s1y, s2x, s2y) {
  const dx = s2x - s1x;
  const dy = s2y - s1y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) {
    const rx = px - s1x;
    const ry = py - s1y;
    return rx * rx + ry * ry;
  }
  let t = ((px - s1x) * dx + (py - s1y) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const cx = s1x + t * dx - px;
  const cy = s1y + t * dy - py;
  return cx * cx + cy * cy;
}

function segmentToSegmentDistSqXY(a1x, a1y, a2x, a2y, b1x, b1y, b2x, b2y) {
  const d1 = pointToSegmentDistSqXY(a1x, a1y, b1x, b1y, b2x, b2y);
  const d2 = pointToSegmentDistSqXY(a2x, a2y, b1x, b1y, b2x, b2y);
  const d3 = pointToSegmentDistSqXY(b1x, b1y, a1x, a1y, a2x, a2y);
  const d4 = pointToSegmentDistSqXY(b2x, b2y, a1x, a1y, a2x, a2y);
  let minD = d1 < d2 ? d1 : d2;
  if (d3 < minD) minD = d3;
  if (d4 < minD) minD = d4;
  return minD;
}

/**
 * Kiểm tra nhanh 2 đa giác (có hỗ trợ độ dời trực tiếp cho polyA) xem có cặp cạnh nào gần hơn threshold (mm).
 * Tiền lọc AABB 2 chiều theo boundsA/boundsB + thoát sớm ngay khi phát hiện vi phạm đầu tiên để giữ 60 FPS.
 */
function polygonsWithinDistanceOffset(polyA, dxA, dyA, boundsA, polyB, boundsB, threshold) {
  if (threshold <= EPS) return false;
  const lenA = polyA.length - 1;
  const lenB = polyB.length - 1;
  if (lenA <= 0 || lenB <= 0) return false;

  const thresholdSq = threshold * threshold;
  const bMinXAll = boundsB.minX - threshold;
  const bMaxXAll = boundsB.maxX + threshold;
  const bMinYAll = boundsB.minY - threshold;
  const bMaxYAll = boundsB.maxY + threshold;

  const aMinXAll = boundsA.minX - threshold;
  const aMaxXAll = boundsA.maxX + threshold;
  const aMinYAll = boundsA.minY - threshold;
  const aMaxYAll = boundsA.maxY + threshold;

  const activeB = [];
  for (let j = 0; j < lenB; j += 1) {
    const b1 = polyB[j];
    const b2 = polyB[j + 1];
    const bxMin = b1.x < b2.x ? b1.x : b2.x;
    const bxMax = b1.x > b2.x ? b1.x : b2.x;
    const byMin = b1.y < b2.y ? b1.y : b2.y;
    const byMax = b1.y > b2.y ? b1.y : b2.y;
    if (bxMax < aMinXAll || bxMin > aMaxXAll || byMax < aMinYAll || byMin > aMaxYAll) {
      continue;
    }
    activeB.push(j);
  }
  const activeBLen = activeB.length;
  if (activeBLen === 0) return false;

  for (let i = 0; i < lenA; i += 1) {
    const p1 = polyA[i];
    const p2 = polyA[i + 1];
    const a1x = p1.x + dxA;
    const a1y = p1.y + dyA;
    const a2x = p2.x + dxA;
    const a2y = p2.y + dyA;
    const aMinX = (a1x < a2x ? a1x : a2x) - threshold;
    const aMaxX = (a1x > a2x ? a1x : a2x) + threshold;
    const aMinY = (a1y < a2y ? a1y : a2y) - threshold;
    const aMaxY = (a1y > a2y ? a1y : a2y) + threshold;
    if (aMaxX < boundsB.minX || aMinX > boundsB.maxX || aMaxY < boundsB.minY || aMinY > boundsB.maxY) {
      continue;
    }
    for (let k = 0; k < activeBLen; k += 1) {
      const j = activeB[k];
      const b1 = polyB[j];
      const b2 = polyB[j + 1];
      const bxMin = b1.x < b2.x ? b1.x : b2.x;
      const bxMax = b1.x > b2.x ? b1.x : b2.x;
      const byMin = b1.y < b2.y ? b1.y : b2.y;
      const byMax = b1.y > b2.y ? b1.y : b2.y;
      if (aMaxX < bxMin || aMinX > bxMax || aMaxY < byMin || aMinY > byMax) {
        continue;
      }
      if (segmentToSegmentDistSqXY(a1x, a1y, a2x, a2y, b1.x, b1.y, b2.x, b2.y) < thresholdSq) {
        return true;
      }
    }
  }
  return false;
}

function isPolygonStrictlyInsideHoleOffset(
  innerPoly,
  innerDx,
  innerDy,
  innerBounds,
  holeEntry,
  holeDx,
  holeDy,
  minGapMm = 0,
) {
  const effGap = Math.max(0, minGapMm - GAP_TOL_MM);
  const hBounds =
    holeDx === 0 && holeDy === 0
      ? holeEntry.bounds
      : {
          minX: holeEntry.bounds.minX + holeDx,
          maxX: holeEntry.bounds.maxX + holeDx,
          minY: holeEntry.bounds.minY + holeDy,
          maxY: holeEntry.bounds.maxY + holeDy,
        };
  if (
    innerBounds.minX < hBounds.minX + effGap - 0.05 ||
    innerBounds.maxX > hBounds.maxX - effGap + 0.05 ||
    innerBounds.minY < hBounds.minY + effGap - 0.05 ||
    innerBounds.maxY > hBounds.maxY - effGap + 0.05
  ) {
    return false;
  }
  // Đưa về hệ tọa độ tương đối với holeEntry (bớt 1 cặp cộng)
  const relDx = innerDx - holeDx;
  const relDy = innerDy - holeDy;
  const relInnerBounds =
    holeDx === 0 && holeDy === 0
      ? innerBounds
      : {
          minX: innerBounds.minX - holeDx,
          maxX: innerBounds.maxX - holeDx,
          minY: innerBounds.minY - holeDy,
          maxY: innerBounds.maxY - holeDy,
        };
  if (
    polygonsEdgeIntersectOffset(
      innerPoly,
      relDx,
      relDy,
      relInnerBounds,
      holeEntry.polygon,
      holeEntry.bounds,
    )
  ) {
    return false;
  }
  const probe = innerPoly[0];
  if (
    !probe ||
    !isPointInPolygon({ x: probe.x + relDx, y: probe.y + relDy }, holeEntry.polygon)
  ) {
    return false;
  }
  if (
    effGap > EPS &&
    polygonsWithinDistanceOffset(
      innerPoly,
      relDx,
      relDy,
      relInnerBounds,
      holeEntry.polygon,
      holeEntry.bounds,
      effGap,
    )
  ) {
    return false;
  }
  return true;
}

/**
 * Kiểm tra va chạm cứng hoặc vi phạm khe hở tối thiểu (minGapMm, mặc định 2.0 mm) giữa 2 phôi,
 * hỗ trợ độ dời trực tiếp (dxA, dyA) cho partA để không cấp phát mảng đa giác mới trong vòng lặp 60 FPS.
 * Trả về: null (an toàn) | 'overlap' (cắt/đè trực tiếp) | 'gap' (vi phạm khe hở tối thiểu).
 */
function checkPartPairCollisionTranslated(
  partA,
  dxA,
  dyA,
  boundsA,
  partB,
  minGapMm = DEFAULT_MIN_PART_GAP_MM,
) {
  const effGap = Math.max(0, minGapMm - GAP_TOL_MM);
  if (!aabbOverlap(boundsA, partB.bounds, Math.max(0.05, effGap))) return null;

  // 1. Cắt biên ngoài giữa 2 phôi -> chắc chắn va chạm
  if (
    polygonsEdgeIntersectOffset(partA.polygon, dxA, dyA, boundsA, partB.polygon, partB.bounds)
  ) {
    return 'overlap';
  }

  // 2. Kiểm tra partA nằm trong partB (chỉ hợp lệ nếu lọt hoàn toàn trong 1 lỗ con của partB cách biên lỗ >= minGapMm)
  const sampleA = partA.polygon[0];
  const centerALocal = {
    x: (partA.bounds.minX + partA.bounds.maxX) / 2,
    y: (partA.bounds.minY + partA.bounds.maxY) / 2,
  };
  const centerAWorld = { x: centerALocal.x + dxA, y: centerALocal.y + dyA };
  const centerAInOwnHole = (partA.childHoles || []).some((h) =>
    isPointInPolygon(centerALocal, h.polygon),
  );
  const aInB =
    (sampleA &&
      isPointInPolygon({ x: sampleA.x + dxA, y: sampleA.y + dyA }, partB.polygon)) ||
    (!centerAInOwnHole &&
      isPointInPolygon(centerALocal, partA.polygon) &&
      isPointInPolygon(centerAWorld, partB.polygon));

  if (aInB) {
    const fitsInHoleB = (partB.childHoles || []).some((h) =>
      isPolygonStrictlyInsideHoleOffset(partA.polygon, dxA, dyA, boundsA, h, 0, 0, minGapMm),
    );
    if (fitsInHoleB) return null;
    const fitsZeroGap =
      minGapMm > 0 &&
      (partB.childHoles || []).some((h) =>
        isPolygonStrictlyInsideHoleOffset(partA.polygon, dxA, dyA, boundsA, h, 0, 0, 0),
      );
    return fitsZeroGap ? 'gap' : 'overlap';
  }

  // 3. Kiểm tra partB nằm trong partA (chỉ hợp lệ nếu lọt hoàn toàn trong 1 lỗ con của partA cách biên lỗ >= minGapMm)
  const sampleB = partB.polygon[0];
  const centerB = {
    x: (partB.bounds.minX + partB.bounds.maxX) / 2,
    y: (partB.bounds.minY + partB.bounds.maxY) / 2,
  };
  const centerBInOwnHole = (partB.childHoles || []).some((h) =>
    isPointInPolygon(centerB, h.polygon),
  );
  const bInA =
    (sampleB &&
      isPointInPolygon({ x: sampleB.x - dxA, y: sampleB.y - dyA }, partA.polygon)) ||
    (!centerBInOwnHole &&
      isPointInPolygon(centerB, partB.polygon) &&
      isPointInPolygon({ x: centerB.x - dxA, y: centerB.y - dyA }, partA.polygon));

  if (bInA) {
    const fitsInHoleA = (partA.childHoles || []).some((h) =>
      isPolygonStrictlyInsideHoleOffset(partB.polygon, 0, 0, partB.bounds, h, dxA, dyA, minGapMm),
    );
    if (fitsInHoleA) return null;
    const fitsZeroGap =
      minGapMm > 0 &&
      (partA.childHoles || []).some((h) =>
        isPolygonStrictlyInsideHoleOffset(partB.polygon, 0, 0, partB.bounds, h, dxA, dyA, 0),
      );
    return fitsZeroGap ? 'gap' : 'overlap';
  }

  // 4. Hai phôi tách rời -> kiểm tra khe hở tối thiểu (minGapMm = 2.0 mm)
  if (
    effGap > EPS &&
    polygonsWithinDistanceOffset(
      partA.polygon,
      dxA,
      dyA,
      boundsA,
      partB.polygon,
      partB.bounds,
      effGap,
    )
  ) {
    return 'gap';
  }

  return null;
}

function checkPartPairCollision(partA, partB, minGapMm = DEFAULT_MIN_PART_GAP_MM) {
  return checkPartPairCollisionTranslated(partA, 0, 0, partA.bounds, partB, minGapMm);
}

function buildPartCollisionRecord(partItem, holesByParent) {
  const childHoles = (holesByParent.get(partItem.id) || []).map((h) => ({
    id: h.id,
    bounds: h.bounds,
    polygon: sampleContourPoints(h.contour, 6),
  }));
  return {
    id: partItem.id,
    bounds: partItem.bounds,
    polygon: sampleContourPoints(partItem.contour, 6),
    childHoles,
  };
}

function computePolygonBoundsFast(points) {
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  if (!Number.isFinite(minX)) {
    return { minX: 0, maxX: 0, minY: 0, maxY: 0, width: 0, height: 0 };
  }
  return { minX, maxX, minY, maxY, width: maxX - minX, height: maxY - minY };
}

function translateCollisionRecord(rec, dx, dy) {
  return {
    id: rec.id,
    bounds: {
      minX: rec.bounds.minX + dx,
      maxX: rec.bounds.maxX + dx,
      minY: rec.bounds.minY + dy,
      maxY: rec.bounds.maxY + dy,
      width: rec.bounds.width,
      height: rec.bounds.height,
    },
    polygon: rec.polygon.map((p) => ({ x: p.x + dx, y: p.y + dy })),
    childHoles: rec.childHoles.map((h) => ({
      id: h.id,
      bounds: {
        minX: h.bounds.minX + dx,
        maxX: h.bounds.maxX + dx,
        minY: h.bounds.minY + dy,
        maxY: h.bounds.maxY + dy,
        width: h.bounds.width,
        height: h.bounds.height,
      },
      polygon: h.polygon.map((p) => ({ x: p.x + dx, y: p.y + dy })),
    })),
  };
}

function rotateCollisionRecord(rec, angleDeg, pivot) {
  const { cos, sin } = resolveRotationTrig(angleDeg);
  const px = pivot.x;
  const py = pivot.y;
  const rotPt = (p) => {
    const rx = p.x - px;
    const ry = p.y - py;
    return {
      x: px + rx * cos - ry * sin,
      y: py + rx * sin + ry * cos,
    };
  };
  const rotatedPoly = rec.polygon.map(rotPt);
  return {
    id: rec.id,
    bounds: computePolygonBoundsFast(rotatedPoly),
    polygon: rotatedPoly,
    childHoles: rec.childHoles.map((h) => {
      const hPoly = h.polygon.map(rotPt);
      return {
        id: h.id,
        bounds: computePolygonBoundsFast(hPoly),
        polygon: hPoly,
      };
    }),
  };
}

const validationPartRecordsCache = new WeakMap();

function getCachedPartCollisionRecords(validation) {
  if (!validation || typeof validation !== 'object') return new Map();
  const cached = validationPartRecordsCache.get(validation);
  if (cached) return cached;

  const holesByParent = new Map();
  for (const h of validation.holes || []) {
    const list = holesByParent.get(h.parentId) ?? [];
    list.push(h);
    holesByParent.set(h.parentId, list);
  }

  const recordMap = new Map();
  for (const part of validation.parts || []) {
    recordMap.set(part.id, buildPartCollisionRecord(part, holesByParent));
  }
  validationPartRecordsCache.set(validation, recordMap);
  return recordMap;
}

/**
 * Xây dựng cache hình học 1 lần trước khi kéo/xoay chuột để kiểm tra va chạm cứng đạt 60 FPS.
 * Hỗ trợ khe hở tối thiểu minGapMm (mặc định 2.0 mm), autoShiftRipCut và tâm xoay pivot làm tròn 0.1 mm.
 */
export function buildCollisionContext(validation, movingContourIdSet, options = {}) {
  const movingSet =
    movingContourIdSet instanceof Set ? movingContourIdSet : new Set(movingContourIdSet || []);
  const maxY = options.maxY ?? validation?.limits?.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM;
  const maxX = options.maxX ?? validation?.limits?.maxX ?? CNC_GUARDRAILS.DEFAULT_MAX_X_MM;
  const minGapMm =
    options.minGapMm !== undefined ? Math.max(0, Number(options.minGapMm) || 0) : DEFAULT_MIN_PART_GAP_MM;
  const autoShiftRipCut = Boolean(options.autoShiftRipCut);
  const ripCutX =
    options.ripCutX !== undefined
      ? options.ripCutX
      : validation?.ripCut
        ? validation.ripCut.contour.startPoint.x
        : null;

  const recordMap = getCachedPartCollisionRecords(validation);

  const movingParts = [];
  const staticParts = [];
  let staticMaxX = 0;

  let mMinX = Number.POSITIVE_INFINITY;
  let mMaxX = Number.NEGATIVE_INFINITY;
  let mMinY = Number.POSITIVE_INFINITY;
  let mMaxY = Number.NEGATIVE_INFINITY;

  for (const part of validation?.parts || []) {
    const rec = recordMap.get(part.id);
    if (!rec) continue;
    if (movingSet.has(part.id)) {
      movingParts.push(rec);
      if (part.bounds.minX < mMinX) mMinX = part.bounds.minX;
      if (part.bounds.maxX > mMaxX) mMaxX = part.bounds.maxX;
      if (part.bounds.minY < mMinY) mMinY = part.bounds.minY;
      if (part.bounds.maxY > mMaxY) mMaxY = part.bounds.maxY;
    } else {
      staticParts.push(rec);
      if (part.bounds.maxX > staticMaxX) staticMaxX = part.bounds.maxX;
    }
  }

  const pivot = options.pivot
    ? { x: round1(options.pivot.x), y: round1(options.pivot.y) }
    : Number.isFinite(mMinX)
      ? { x: round1((mMinX + mMaxX) / 2), y: round1((mMinY + mMaxY) / 2) }
      : { x: 0, y: 0 };

  return {
    movingParts,
    staticParts,
    staticMaxX,
    maxY,
    maxX,
    minGapMm,
    autoShiftRipCut,
    ripCutX,
    pivot,
  };
}

function evaluateBoundsForRecord(rec, limits, issues, outOfBoundsSet, ripConflictSet) {
  const b = rec.bounds;
  if (b.minX < -BOUND_TOL_MM) {
    outOfBoundsSet.add(rec.id);
    issues.push({
      code: EDIT_COLLISION_CODES.EXCEEDS_MIN_X,
      partIds: [rec.id],
      message: `Chi tiết #${rec.id} vượt mép gốc X < 0 (${b.minX.toFixed(1)} mm).`,
    });
  }
  if (b.minY < -BOUND_TOL_MM) {
    outOfBoundsSet.add(rec.id);
    issues.push({
      code: EDIT_COLLISION_CODES.EXCEEDS_MIN_Y,
      partIds: [rec.id],
      message: `Chi tiết #${rec.id} vượt mép dưới Y < 0 (${b.minY.toFixed(1)} mm).`,
    });
  }
  if (b.maxY > limits.maxY + BOUND_TOL_MM) {
    outOfBoundsSet.add(rec.id);
    issues.push({
      code: EDIT_COLLISION_CODES.EXCEEDS_MAX_Y,
      partIds: [rec.id],
      message: `Chi tiết #${rec.id} vượt khổ tôn Y > ${limits.maxY} mm (${b.maxY.toFixed(1)} mm).`,
    });
  }
  if (b.maxX > limits.maxX + BOUND_TOL_MM) {
    outOfBoundsSet.add(rec.id);
    issues.push({
      code: EDIT_COLLISION_CODES.EXCEEDS_MAX_X,
      partIds: [rec.id],
      message: `Chi tiết #${rec.id} vượt chốt phụ trục X > ${limits.maxX} mm (${b.maxX.toFixed(1)} mm).`,
    });
  }
  if (!limits.autoShiftRipCut && limits.ripCutX !== null) {
    const minGap = limits.minGapMm ?? 0;
    const ripClearance = minGap > 0 ? Math.max(RIP_TOUCH_TOL_MM, minGap - GAP_TOL_MM) : RIP_TOUCH_TOL_MM;
    if (b.maxX > limits.ripCutX - ripClearance + EPS) {
      ripConflictSet.add(rec.id);
      issues.push({
        code: EDIT_COLLISION_CODES.TOUCHES_RIP_CUT,
        partIds: [rec.id],
        message: `Chi tiết #${rec.id} chạm/vượt đường cắt đứt cuối tấm X${limits.ripCutX.toFixed(1)}.`,
      });
    }
  }
}

function evaluateMovedRecordsAgainstContext(movedRecs, context) {
  const collidingSet = new Set();
  const outOfBoundsSet = new Set();
  const ripConflictSet = new Set();
  const issues = [];
  const minGapMm = context.minGapMm ?? DEFAULT_MIN_PART_GAP_MM;
  let overallMaxX = context.staticMaxX;

  for (const mRec of movedRecs) {
    if (mRec.bounds.maxX > overallMaxX) overallMaxX = mRec.bounds.maxX;
    evaluateBoundsForRecord(mRec, context, issues, outOfBoundsSet, ripConflictSet);

    for (const sRec of context.staticParts) {
      const hitKind = checkPartPairCollision(mRec, sRec, minGapMm);
      if (hitKind) {
        collidingSet.add(mRec.id);
        collidingSet.add(sRec.id);
        issues.push({
          code: EDIT_COLLISION_CODES.PART_COLLISION,
          partIds: [mRec.id, sRec.id],
          message:
            hitKind === 'gap'
              ? `Chi tiết #${mRec.id} vi phạm khe hở tối thiểu ${minGapMm.toFixed(1)} mm với chi tiết #${sRec.id}.`
              : `Chi tiết #${mRec.id} đang chạm/đè chi tiết #${sRec.id}.`,
        });
      }
    }
  }

  const suggestedRipCutX =
    context.ripCutX !== null && overallMaxX > 0 ? round1(overallMaxX + DEFAULT_RIP_GAP_MM) : null;

  return {
    hasViolation: issues.length > 0,
    collidingPartIds: Array.from(collidingSet),
    outOfBoundsPartIds: Array.from(outOfBoundsSet),
    ripCutConflictPartIds: Array.from(ripConflictSet),
    issues,
    suggestedRipCutX,
  };
}

/**
 * Kiểm tra va chạm nhanh theo thời gian thực khi đang kéo chuột bằng context đã cache.
 */
export function checkDragCollisions(context, dx, dy) {
  if (!context) {
    return {
      hasViolation: false,
      collidingPartIds: [],
      outOfBoundsPartIds: [],
      ripCutConflictPartIds: [],
      issues: [],
      suggestedRipCutX: null,
    };
  }
  const movedRecs = context.movingParts.map((rec) => translateCollisionRecord(rec, dx, dy));
  return evaluateMovedRecordsAgainstContext(movedRecs, context);
}

/**
 * Kiểm tra va chạm nhanh theo thời gian thực khi đang xoay cụm phôi quanh pivot bằng context đã cache.
 */
export function checkRotateCollisions(context, angleDeg, pivotOverride = null) {
  if (!context) {
    return {
      hasViolation: false,
      collidingPartIds: [],
      outOfBoundsPartIds: [],
      ripCutConflictPartIds: [],
      issues: [],
      suggestedRipCutX: null,
    };
  }
  const pivot = pivotOverride
    ? { x: round1(pivotOverride.x), y: round1(pivotOverride.y) }
    : context.pivot ?? { x: 0, y: 0 };
  const rotatedRecs = context.movingParts.map((rec) => rotateCollisionRecord(rec, angleDeg, pivot));
  return evaluateMovedRecordsAgainstContext(rotatedRecs, context);
}

function checkBoundsViolationFast(b, limits) {
  if (b.minX < -BOUND_TOL_MM) return true;
  if (b.minY < -BOUND_TOL_MM) return true;
  if (b.maxY > limits.maxY + BOUND_TOL_MM) return true;
  if (b.maxX > limits.maxX + BOUND_TOL_MM) return true;
  if (!limits.autoShiftRipCut && limits.ripCutX !== null) {
    const minGap = limits.minGapMm ?? 0;
    const ripClearance = minGap > 0 ? Math.max(RIP_TOUCH_TOL_MM, minGap - GAP_TOL_MM) : RIP_TOUCH_TOL_MM;
    if (b.maxX > limits.ripCutX - ripClearance + EPS) return true;
  }
  return false;
}

function hasDragCollisionFast(context, dx, dy) {
  if (!context) return false;
  const minGapMm = context.minGapMm ?? DEFAULT_MIN_PART_GAP_MM;
  const effGap = Math.max(0, minGapMm - GAP_TOL_MM);
  const pad = Math.max(0.05, effGap);
  const staticParts = context.staticParts;
  const staticLen = staticParts.length;

  for (let i = 0; i < context.movingParts.length; i += 1) {
    const rec = context.movingParts[i];
    const mb = {
      minX: rec.bounds.minX + dx,
      maxX: rec.bounds.maxX + dx,
      minY: rec.bounds.minY + dy,
      maxY: rec.bounds.maxY + dy,
    };
    if (checkBoundsViolationFast(mb, context)) return true;

    for (let j = 0; j < staticLen; j += 1) {
      const sRec = staticParts[j];
      if (!aabbOverlap(mb, sRec.bounds, pad)) continue;
      if (checkPartPairCollisionTranslated(rec, dx, dy, mb, sRec, minGapMm)) return true;
    }
  }
  return false;
}

function hasRotateCollisionFast(context, angleDeg, pivotOverride = null) {
  if (!context) return false;
  const minGapMm = context.minGapMm ?? DEFAULT_MIN_PART_GAP_MM;
  const effGap = Math.max(0, minGapMm - GAP_TOL_MM);
  const pad = Math.max(0.05, effGap);
  const pivot = pivotOverride
    ? { x: round1(pivotOverride.x), y: round1(pivotOverride.y) }
    : context.pivot ?? { x: 0, y: 0 };
  const staticParts = context.staticParts;
  const staticLen = staticParts.length;

  for (let i = 0; i < context.movingParts.length; i += 1) {
    const mRec = rotateCollisionRecord(context.movingParts[i], angleDeg, pivot);
    if (checkBoundsViolationFast(mRec.bounds, context)) return true;
    for (let j = 0; j < staticLen; j += 1) {
      const sRec = staticParts[j];
      if (!aabbOverlap(mRec.bounds, sRec.bounds, pad)) continue;
      if (checkPartPairCollision(mRec, sRec, minGapMm)) return true;
    }
  }
  return false;
}

function binarySearchValidTranslation(context, fromPt, toPt) {
  const vx = toPt.x - fromPt.x;
  const vy = toPt.y - fromPt.y;
  const totalDist = Math.hypot(vx, vy);
  if (totalDist < 0.05) return { x: round1(fromPt.x), y: round1(fromPt.y) };

  if (!hasDragCollisionFast(context, round1(toPt.x), round1(toPt.y))) {
    return { x: round1(toPt.x), y: round1(toPt.y) };
  }

  let lo = 0;
  let hi = 1;
  const steps = Math.min(18, Math.max(8, Math.ceil(Math.log2(totalDist / 0.04)) + 1));
  for (let i = 0; i < steps; i += 1) {
    const mid = (lo + hi) * 0.5;
    const mx = fromPt.x + vx * mid;
    const my = fromPt.y + vy * mid;
    if (!hasDragCollisionFast(context, mx, my)) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  // Làm tròn về 0.1 mm và xác minh sạch 100% (lùi từng bước 0.1 mm nếu làm tròn làm lấn nhẹ)
  const rawX = fromPt.x + vx * lo;
  const rawY = fromPt.y + vy * lo;
  const cand = { x: round1(rawX), y: round1(rawY) };
  if (!hasDragCollisionFast(context, cand.x, cand.y)) {
    return cand;
  }

  const ux = vx / totalDist;
  const uy = vy / totalDist;
  for (let back = 1; back <= 4; back += 1) {
    const bx = round1(rawX - ux * back * 0.1);
    const by = round1(rawY - uy * back * 0.1);
    if (!hasDragCollisionFast(context, bx, by)) {
      return { x: bx, y: by };
    }
  }

  return { x: round1(fromPt.x), y: round1(fromPt.y) };
}

function samePoint2D(a, b) {
  return Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.y - b.y) < 1e-6;
}

/**
 * Giải vị trí tịnh tiến có va chạm cứng kiểu xếp tay CAMduct (60 FPS):
 * - Nếu targetDelta hợp lệ -> cho đi thẳng (hỗ trợ nhảy cóc qua phôi giữa sang bãi trống bên kia).
 * - Nếu bị chặn -> tìm nhị phân điểm khựng sát giới hạn (0.1 mm) kết hợp trượt dọc từng trục X/Y
 *   theo cạnh phôi hoặc mép tôn, chọn điểm hợp lệ gần con trỏ chuột nhất.
 */
export function resolveConstrainedTranslation(context, lastValidDelta, targetDelta) {
  const lastValid = {
    x: round1(lastValidDelta?.x ?? 0),
    y: round1(lastValidDelta?.y ?? 0),
  };
  const target = {
    x: round1(targetDelta?.x ?? 0),
    y: round1(targetDelta?.y ?? 0),
  };

  if (!context) {
    return {
      appliedDelta: target,
      isBlocked: false,
      ghostDelta: null,
      violation: null,
    };
  }

  // 1. Ưu tiên kiểm tra điểm đích trực tiếp -> cho phép nhảy cóc qua phôi sang bãi trống hợp lệ
  if (!hasDragCollisionFast(context, target.x, target.y)) {
    return {
      appliedDelta: target,
      isBlocked: false,
      ghostDelta: null,
      violation: null,
    };
  }
  const targetViolation = checkDragCollisions(context, target.x, target.y);

  // 2. Nếu ngay cả vị trí xuất phát vốn đã vi phạm (vd tệp gốc CAMduct sát < 2 mm), giữ nguyên cho tới khi kéo ra chỗ sạch
  if (hasDragCollisionFast(context, lastValid.x, lastValid.y)) {
    return {
      appliedDelta: lastValid,
      isBlocked: true,
      ghostDelta: target,
      violation: targetViolation,
    };
  }

  // 3. Tìm nhị phân điểm khựng sát giới hạn kết hợp trượt dọc từng trục X/Y theo cạnh phôi & mép tôn
  //    (khử trùng các nhánh có cặp điểm đầu-cuối giống hệt nhau để giảm 50-65% số phép tìm nhị phân)
  const straight = binarySearchValidTranslation(context, lastValid, target);
  const slideXDirect = binarySearchValidTranslation(context, lastValid, {
    x: target.x,
    y: lastValid.y,
  });
  const slideYDirect = binarySearchValidTranslation(context, lastValid, {
    x: lastValid.x,
    y: target.y,
  });

  const straightSameAsLast = samePoint2D(straight, lastValid);
  const slideXFromStraight = straightSameAsLast
    ? slideXDirect
    : binarySearchValidTranslation(context, straight, {
        x: target.x,
        y: straight.y,
      });
  const slideYFromStraight = straightSameAsLast
    ? slideYDirect
    : binarySearchValidTranslation(context, straight, {
        x: straight.x,
        y: target.y,
      });

  const slideXThenY = samePoint2D(slideXDirect, lastValid)
    ? slideYDirect
    : samePoint2D(slideXDirect, straight)
      ? slideYFromStraight
      : binarySearchValidTranslation(context, slideXDirect, {
          x: slideXDirect.x,
          y: target.y,
        });

  const slideYThenX = samePoint2D(slideYDirect, lastValid)
    ? slideXDirect
    : samePoint2D(slideYDirect, straight)
      ? slideXFromStraight
      : binarySearchValidTranslation(context, slideYDirect, {
          x: target.x,
          y: slideYDirect.y,
        });

  const candidates = [
    straight,
    slideXFromStraight,
    slideYFromStraight,
    slideXDirect,
    slideXThenY,
    slideYDirect,
    slideYThenX,
  ];

  let best = straight;
  let bestDistSq =
    (best.x - target.x) * (best.x - target.x) + (best.y - target.y) * (best.y - target.y);

  for (let i = 1; i < candidates.length; i += 1) {
    const c = candidates[i];
    const dSq = (c.x - target.x) * (c.x - target.x) + (c.y - target.y) * (c.y - target.y);
    if (dSq < bestDistSq - 1e-6) {
      bestDistSq = dSq;
      best = c;
    }
  }

  return {
    appliedDelta: best,
    isBlocked: true,
    ghostDelta: target,
    violation: targetViolation,
  };
}

/**
 * Giải góc xoay cứng kiểu xếp tay CAMduct (60 FPS):
 * - Nếu targetAngleDeg hợp lệ -> cho xoay thẳng.
 * - Nếu bị chặn -> tìm nhị phân góc xoay hợp lệ tối đa (độ chính xác 0.1°) trước khi chạm phôi khác/mép tôn.
 */
export function resolveConstrainedRotation(context, lastValidAngleDeg, targetAngleDeg) {
  const lastValid = round1(lastValidAngleDeg ?? 0);
  const target = round1(targetAngleDeg ?? 0);

  if (!context) {
    return {
      appliedAngleDeg: target,
      isBlocked: false,
      ghostAngleDeg: null,
      violation: null,
    };
  }

  if (!hasRotateCollisionFast(context, target)) {
    return {
      appliedAngleDeg: target,
      isBlocked: false,
      ghostAngleDeg: null,
      violation: null,
    };
  }
  const targetViolation = checkRotateCollisions(context, target);

  if (hasRotateCollisionFast(context, lastValid)) {
    return {
      appliedAngleDeg: lastValid,
      isBlocked: true,
      ghostAngleDeg: target,
      violation: targetViolation,
    };
  }

  const span = target - lastValid;
  if (Math.abs(span) < 0.05) {
    return {
      appliedAngleDeg: lastValid,
      isBlocked: true,
      ghostAngleDeg: target,
      violation: targetViolation,
    };
  }

  let lo = 0;
  let hi = 1;
  const steps = Math.min(18, Math.max(10, Math.ceil(Math.log2(Math.abs(span) / 0.04)) + 1));
  for (let i = 0; i < steps; i += 1) {
    const mid = (lo + hi) * 0.5;
    const ang = lastValid + span * mid;
    if (!hasRotateCollisionFast(context, ang)) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const rawBest = lastValid + span * lo;
  // Làm tròn 0.1° theo hướng rút về lastValid để không bao giờ lấn qua ranh giới khe an toàn
  const dir = span >= 0 ? 1 : -1;
  let safeAngle = dir > 0 ? Math.floor(rawBest * 10 + 1e-7) / 10 : Math.ceil(rawBest * 10 - 1e-7) / 10;
  safeAngle = Object.is(safeAngle, -0) ? 0 : round1(safeAngle);

  for (let back = 0; back <= 3; back += 1) {
    const tryAng = round1(safeAngle - dir * back * 0.1);
    if ((dir > 0 && tryAng < lastValid - 1e-6) || (dir < 0 && tryAng > lastValid + 1e-6)) {
      break;
    }
    if (!hasRotateCollisionFast(context, tryAng)) {
      return {
        appliedAngleDeg: tryAng,
        isBlocked: true,
        ghostAngleDeg: target,
        violation: targetViolation,
      };
    }
  }

  return {
    appliedAngleDeg: lastValid,
    isBlocked: true,
    ghostAngleDeg: target,
    violation: targetViolation,
  };
}

/**
 * Kiểm tra va chạm cứng (kèm khe hở tối thiểu minGapMm = 2.0 mm) & vượt khổ tôn trên toàn tấm.
 */
export function checkEditCollisions(program, options = {}) {
  if (!program || !Array.isArray(program.contours)) {
    return {
      hasViolation: false,
      collidingPartIds: [],
      outOfBoundsPartIds: [],
      ripCutConflictPartIds: [],
      issues: [],
      suggestedRipCutX: null,
    };
  }

  const maxY = options.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM;
  const maxX = options.maxX ?? CNC_GUARDRAILS.DEFAULT_MAX_X_MM;
  const minGapMm =
    options.minGapMm !== undefined ? Math.max(0, Number(options.minGapMm) || 0) : DEFAULT_MIN_PART_GAP_MM;
  const autoShiftRipCut = Boolean(options.autoShiftRipCut);
  const validation =
    options.validation ??
    validateSheet(program, {
      maxY,
      maxX,
      excludeRipCutFromYCheck: true,
    });

  const knownRipContour =
    options.ripCutId != null
      ? program.contours.find((c) => c.id === options.ripCutId)
      : validation.ripCut?.contour ?? null;
  const ripCutX =
    options.ripCutX !== undefined
      ? options.ripCutX
      : knownRipContour
        ? knownRipContour.startPoint.x
        : null;

  const recordMap = getCachedPartCollisionRecords(validation);

  const ripId = knownRipContour?.id ?? null;
  const partRecords = [];
  for (const p of validation.parts || []) {
    if (p.id === ripId) continue;
    const rec = recordMap.get(p.id);
    if (rec) partRecords.push(rec);
  }

  const collidingSet = new Set();
  const outOfBoundsSet = new Set();
  const ripConflictSet = new Set();
  const issues = [];
  const limits = { maxX, maxY, ripCutX, minGapMm, autoShiftRipCut };
  let overallMaxX = 0;

  for (let i = 0; i < partRecords.length; i += 1) {
    const a = partRecords[i];
    if (a.bounds.maxX > overallMaxX) overallMaxX = a.bounds.maxX;
    evaluateBoundsForRecord(a, limits, issues, outOfBoundsSet, ripConflictSet);

    for (let j = i + 1; j < partRecords.length; j += 1) {
      const b = partRecords[j];
      const hitKind = checkPartPairCollision(a, b, minGapMm);
      if (hitKind) {
        collidingSet.add(a.id);
        collidingSet.add(b.id);
        issues.push({
          code: EDIT_COLLISION_CODES.PART_COLLISION,
          partIds: [a.id, b.id],
          message:
            hitKind === 'gap'
              ? `Chi tiết #${a.id} vi phạm khe hở tối thiểu ${minGapMm.toFixed(1)} mm với chi tiết #${b.id}.`
              : `Chi tiết #${a.id} đang chạm/đè chi tiết #${b.id}.`,
        });
      }
    }
  }

  const suggestedRipCutX =
    ripCutX !== null && overallMaxX > 0 ? round1(overallMaxX + DEFAULT_RIP_GAP_MM) : null;

  return {
    hasViolation: issues.length > 0,
    collidingPartIds: Array.from(collidingSet),
    outOfBoundsPartIds: Array.from(outOfBoundsSet),
    ripCutConflictPartIds: Array.from(ripConflictSet),
    issues,
    suggestedRipCutX,
  };
}

// ============================================================================
// LỊCH SỬ HOÀN TÁC / LÀM LẠI & KHÔI PHỤC BỐ TRÍ GỐC ĐỘC LẬP TỪNG TẤM
// ============================================================================

export function createEditHistory(originalProgram) {
  return {
    past: [],
    present: cloneProgram(originalProgram),
    future: [],
  };
}

export function pushEditSnapshot(
  history,
  nextProgram,
  label = 'Chỉnh sửa 2D',
  maxSteps = DEFAULT_MAX_HISTORY_STEPS,
) {
  const past = [...(history?.past || []), { program: cloneProgram(history.present), label }];
  const trimmedPast = past.length > maxSteps ? past.slice(past.length - maxSteps) : past;
  return {
    past: trimmedPast,
    present: cloneProgram(nextProgram),
    future: [],
  };
}

export function undoEditHistory(history) {
  if (!history?.past?.length) return history;
  const previous = history.past[history.past.length - 1];
  const nextPast = history.past.slice(0, -1);
  return {
    past: nextPast,
    present: cloneProgram(previous.program),
    future: [{ program: cloneProgram(history.present), label: previous.label }, ...(history.future || [])],
  };
}

export function redoEditHistory(history) {
  if (!history?.future?.length) return history;
  const nextEntry = history.future[0];
  const nextFuture = history.future.slice(1);
  return {
    past: [...(history.past || []), { program: cloneProgram(history.present), label: nextEntry.label }],
    present: cloneProgram(nextEntry.program),
    future: nextFuture,
  };
}

export function resetEditHistory(history, originalProgram, maxSteps = DEFAULT_MAX_HISTORY_STEPS) {
  if (!hasProgramGeometryChanged(originalProgram, history?.present)) {
    return history;
  }
  return pushEditSnapshot(history, originalProgram, 'Khôi phục bố trí gốc', maxSteps);
}

/**
 * Kiểm tra nhanh xem bố trí hình học hiện tại có khác bản parse gốc hay không (độ chính xác 0.1 mm).
 */
export function hasProgramGeometryChanged(originalProgram, currentProgram) {
  if (!originalProgram || !currentProgram) return false;
  if (originalProgram === currentProgram) return false;
  const a = originalProgram.contours || [];
  const b = currentProgram.contours || [];
  if (a.length !== b.length) return true;

  for (let i = 0; i < a.length; i += 1) {
    const ca = a[i];
    const cb = b[i];
    if (ca.id !== cb.id || ca.segments.length !== cb.segments.length) return true;
    if (
      Math.abs(round1(ca.startPoint.x) - round1(cb.startPoint.x)) > 1e-6 ||
      Math.abs(round1(ca.startPoint.y) - round1(cb.startPoint.y)) > 1e-6
    ) {
      return true;
    }
    for (let j = 0; j < ca.segments.length; j += 1) {
      const sa = ca.segments[j];
      const sb = cb.segments[j];
      if (sa.type !== sb.type) return true;
      if (
        Math.abs(round1(sa.to.x) - round1(sb.to.x)) > 1e-6 ||
        Math.abs(round1(sa.to.y) - round1(sb.to.y)) > 1e-6
      ) {
        return true;
      }
      if ((sa.radius ?? null) !== (sb.radius ?? null)) {
        if (
          sa.radius == null ||
          sb.radius == null ||
          Math.abs(round1(sa.radius) - round1(sb.radius)) > 1e-6
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

// ============================================================================
// TỰ ĐỘNG KÉO SỬA LỖI VƯỢT KHỔ Y KHI NẠP TỆP GỐC & ĐẨY TINH THEO BƯỚC 2D
// ============================================================================

/**
 * Xác định biên trên trục Y hợp lệ cho chế độ Chỉnh sửa 2D:
 * - Tấm gốc có vượt khổ Y đã tự fix (hoặc cần chỉnh lọt khổ): cho phép tới 1202.0 mm (maxY + 2.0 mm).
 * - Tấm thường: giữ nguyên khổ chuẩn maxY (1200.0 mm).
 */
export function resolveEdit2DMaxY(standardMaxY = CNC_GUARDRAILS.DEFAULT_MAX_Y_MM, yAutoFix = null) {
  if (yAutoFix?.originalOverflow) {
    return resolveMaxAllowedPartY(standardMaxY);
  }
  return standardMaxY;
}

/**
 * Tự động kéo sửa lỗi Vượt khổ Y khi nạp tệp gốc (KHÔNG chạy trên *_Rebuild.CNC):
 * - Chỉ kích hoạt khi phôi gốc (trừ đường cắt đứt cuối tấm) có maxY > 1200.0 mm.
 * - Nếu tổng bề rộng phôi (maxY - minY) <= 1200.0 mm:
 *   dịch toàn bộ chi tiết, lỗ, nét chia theo -Y một lượng
 *   shiftY = -round1(Math.min(maxY - 1200.0, Math.max(0, minY - 2.0)))
 *   sao cho sau kéo minY >= 2.0 mm và maxY <= 1202.0 mm, giữ metadata yAutoFix.
 * - Ngược lại đánh dấu cannotAutoFix = true và giữ nguyên chương trình gốc.
 */
export function autoFixYOverflowOnProgram(program, options = {}) {
  if (options.isRebuiltFile || !program || !Array.isArray(program.contours) || program.contours.length === 0) {
    return {
      program,
      applied: false,
      fixed: false,
      cannotAutoFix: false,
      yAutoFix: null,
    };
  }

  const cfg = CNC_GUARDRAILS.Y_OVERFLOW_AUTOFIX;
  const standardMaxY = Number.isFinite(options.maxY) ? round1(options.maxY) : cfg.STANDARD_MAX_Y_MM;
  const minBottomMargin = Number.isFinite(options.minBottomMarginMm)
    ? round1(options.minBottomMarginMm)
    : cfg.MIN_BOTTOM_MARGIN_MM;
  const maxAllowedY = resolveMaxAllowedPartY(standardMaxY, options);

  const validation =
    options.validation ??
    validateSheet(program, {
      maxY: standardMaxY,
      maxX: CNC_GUARDRAILS.DEFAULT_MAX_X_MM,
      excludeRipCutFromYCheck: true,
    });
  const ripCutId = validation.ripCut?.id ?? identifyRipCut(program.contours)?.id ?? null;
  const nonRipContours = program.contours.filter((c) => c.id !== ripCutId);

  if (nonRipContours.length === 0) {
    return {
      program,
      applied: false,
      fixed: false,
      cannotAutoFix: false,
      yAutoFix: null,
    };
  }

  const beforeBounds = computeSheetBounds(nonRipContours);
  if (beforeBounds.maxY <= standardMaxY + 1e-4) {
    return {
      program,
      applied: false,
      fixed: false,
      cannotAutoFix: false,
      yAutoFix: null,
    };
  }

  const beforeMinY = round1(beforeBounds.minY);
  const beforeMaxY = round1(beforeBounds.maxY);
  const spanY = round1(beforeBounds.maxY - beforeBounds.minY);

  if (beforeBounds.maxY - beforeBounds.minY > standardMaxY + 1e-4) {
    const yAutoFix = {
      originalOverflow: true,
      fixed: false,
      cannotAutoFix: true,
      shiftY: 0,
      beforeMinY,
      beforeMaxY,
      afterMinY: beforeMinY,
      afterMaxY: beforeMaxY,
      spanY,
      standardMaxY,
      minBottomMargin,
      maxAllowedY,
    };
    return {
      program,
      applied: false,
      fixed: false,
      cannotAutoFix: true,
      yAutoFix,
    };
  }

  const rawShiftMag = Math.min(
    beforeBounds.maxY - standardMaxY,
    Math.max(0, beforeBounds.minY - minBottomMargin),
  );
  const shiftMag = round1(rawShiftMag);
  const shiftY = shiftMag > 0 ? -shiftMag : 0;

  const nextContours =
    shiftY !== 0
      ? program.contours.map((contour) =>
          contour.id === ripCutId
            ? cloneContour(contour)
            : transformContourRigid(contour, { dx: 0, dy: shiftY, angleDeg: 0, roundCoords: true }),
        )
      : program.contours.map(cloneContour);

  const afterNonRip = nextContours.filter((c) => c.id !== ripCutId);
  const afterBounds = computeSheetBounds(afterNonRip);
  const afterMinY = round1(afterBounds.minY);
  const afterMaxY = round1(afterBounds.maxY);
  const fitsAfter = afterMinY >= minBottomMargin - 0.05 && afterMaxY <= maxAllowedY + 0.05;

  if (!fitsAfter) {
    const yAutoFix = {
      originalOverflow: true,
      fixed: false,
      cannotAutoFix: true,
      shiftY: 0,
      beforeMinY,
      beforeMaxY,
      afterMinY: beforeMinY,
      afterMaxY: beforeMaxY,
      spanY,
      standardMaxY,
      minBottomMargin,
      maxAllowedY,
    };
    return {
      program,
      applied: false,
      fixed: false,
      cannotAutoFix: true,
      yAutoFix,
    };
  }

  const nextProgram =
    shiftY !== 0
      ? {
          ...program,
          contours: nextContours,
        }
      : program;

  const yAutoFix = {
    originalOverflow: true,
    fixed: true,
    cannotAutoFix: false,
    shiftY,
    beforeMinY,
    beforeMaxY,
    afterMinY,
    afterMaxY,
    spanY,
    standardMaxY,
    minBottomMargin,
    maxAllowedY,
  };

  return {
    program: nextProgram,
    applied: shiftY !== 0,
    fixed: true,
    cannotAutoFix: false,
    yAutoFix,
  };
}

/**
 * Đánh giá trạng thái vượt khổ Y hiện tại của 1 tấm (kết hợp metadata tự fix & kết quả chỉnh sửa 2D mới nhất):
 * - Tấm đã tự fix và vẫn nằm trong [2.0 .. 1202.0]: hiện nhãn "Vượt khổ Y" + "Đã Fix", nằm trong chip Cảnh báo, CHO PHÉP lưu đè.
 * - Tấm không thể tự fix hoặc sau chỉnh sửa 2D vượt > 1202.0 / < 2.0: giữ nhãn đỏ "Vượt khổ Y" (không có "Đã Fix"), CHẶN CỨNG lưu đè.
 */
export function evaluateSheetYOverflowStatus(sheetLike, options = {}) {
  const cfg = CNC_GUARDRAILS.Y_OVERFLOW_AUTOFIX;
  const standardMaxY = Number.isFinite(options.maxY)
    ? round1(options.maxY)
    : sheetLike?.validation?.limits?.maxY ?? cfg.STANDARD_MAX_Y_MM;
  const minBottomMargin = cfg.MIN_BOTTOM_MARGIN_MM;
  const maxAllowedY = resolveMaxAllowedPartY(standardMaxY, options);

  if (!sheetLike || sheetLike.isRebuiltFile || !sheetLike.validation) {
    return {
      originallyOverY: false,
      isFixed: false,
      isBlocking: false,
      showOverYBadge: false,
      showFixedBadge: false,
      inWarnFilter: false,
      currentMinY: 0,
      currentMaxY: 0,
      minBottomMargin,
      standardMaxY,
      maxAllowedY,
    };
  }

  const pb = sheetLike.validation.partsBounds ?? { minY: 0, maxY: 0 };
  const currentMinY = round1(pb.minY);
  const currentMaxY = round1(pb.maxY);
  const hasOriginalOverflow = Boolean(sheetLike.yAutoFix?.originalOverflow);

  if (hasOriginalOverflow) {
    const fitsNow = currentMinY >= minBottomMargin - 0.05 && currentMaxY <= maxAllowedY + 0.05;
    return {
      originallyOverY: true,
      isFixed: fitsNow,
      isBlocking: !fitsNow,
      showOverYBadge: true,
      showFixedBadge: fitsNow,
      inWarnFilter: true,
      currentMinY,
      currentMaxY,
      minBottomMargin,
      standardMaxY,
      maxAllowedY,
    };
  }

  const currentOverY =
    Boolean(sheetLike.validation.exceedsMaxY) ||
    currentMaxY > maxAllowedY + 0.05 ||
    currentMinY < -0.5;

  return {
    originallyOverY: false,
    isFixed: false,
    isBlocking: currentOverY,
    showOverYBadge: currentOverY,
    showFixedBadge: false,
    inWarnFilter: currentOverY,
    currentMinY,
    currentMaxY,
    minBottomMargin,
    standardMaxY,
    maxAllowedY,
  };
}

/**
 * Lọc danh sách các tấm đang bị vượt khổ Y chưa xử lý được và phải chặn thao tác Lưu đè thư mục.
 */
export function findBlockingYOverflowSheets(sheets, options = {}) {
  if (!Array.isArray(sheets) || sheets.length === 0) return [];
  const blocked = [];
  for (const s of sheets) {
    if (!s || s.isRebuiltFile) continue;
    const status = s.yOverflowStatus ?? evaluateSheetYOverflowStatus(s, options);
    if (status.isBlocking) {
      blocked.push(s);
    }
  }
  return blocked;
}

/**
 * Tạo câu thông báo tiếng Việt xưởng (không ký tự "/" "_") khi chặn Lưu đè thư mục do tấm vượt khổ Y.
 */
export function buildOverwriteBlockedYMessage(blockingSheets, options = {}) {
  const cfg = CNC_GUARDRAILS.Y_OVERFLOW_AUTOFIX;
  const standardMaxY = Number.isFinite(options.maxY) ? round1(options.maxY) : cfg.STANDARD_MAX_Y_MM;
  const maxAllowedY = resolveMaxAllowedPartY(standardMaxY, options);
  const names = (blockingSheets || []).map((s) => s?.name || 'Không tên').join(', ');
  return `Không thể lưu đè thư mục: còn ${blockingSheets.length} tấm vượt khổ Y chưa xử lý được (${names}). Vui lòng vào Chỉnh sửa 2D kéo cho lọt khổ (Y từ ${cfg.MIN_BOTTOM_MARGIN_MM.toFixed(1)} đến ${maxAllowedY.toFixed(1)} mm) hoặc bỏ tấm đó trước khi lưu đè.`;
}

/**
 * Đẩy tinh chỉnh cụm chi tiết đang chọn đúng 1 bước theo hệ trục máy Bodor:
 * up = +Y, down = -Y, right = +X, left = -X; luôn tuân thủ khóa va chạm cứng 2.0 mm.
 */
export function nudgeProgramSelectionByStep(
  program,
  validation,
  selectedIds,
  direction,
  stepMm = CNC_GUARDRAILS.EDIT_2D_DEFAULTS.NUDGE_STEP_MM,
  options = {},
) {
  const rawStep = Number(stepMm);
  const step = Number.isFinite(rawStep) && rawStep > 0
    ? round1(
        Math.max(
          CNC_GUARDRAILS.EDIT_2D_DEFAULTS.NUDGE_STEP_MIN_MM,
          Math.min(CNC_GUARDRAILS.EDIT_2D_DEFAULTS.NUDGE_STEP_MAX_MM, rawStep),
        ),
      )
    : CNC_GUARDRAILS.EDIT_2D_DEFAULTS.NUDGE_STEP_MM;

  let dx = 0;
  let dy = 0;
  if (direction === 'up') dy = step;
  else if (direction === 'down') dy = -step;
  else if (direction === 'right') dx = step;
  else if (direction === 'left') dx = -step;
  else {
    return {
      program,
      moved: false,
      appliedDelta: { x: 0, y: 0 },
      isBlocked: false,
      violation: null,
      movedContourIds: [],
    };
  }

  const subtreeIds = collectSubtreeContourIds(validation, selectedIds);
  if (subtreeIds.size === 0) {
    return {
      program,
      moved: false,
      appliedDelta: { x: 0, y: 0 },
      isBlocked: false,
      violation: null,
      movedContourIds: [],
    };
  }

  const collisionCtx =
    options.collisionContext ??
    buildCollisionContext(validation, subtreeIds, {
      maxY: options.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
      maxX: options.maxX ?? CNC_GUARDRAILS.DEFAULT_MAX_X_MM,
      minGapMm: options.minGapMm ?? DEFAULT_MIN_PART_GAP_MM,
      autoShiftRipCut: Boolean(options.autoShiftRipCut),
    });

  const constrained = resolveConstrainedTranslation(
    collisionCtx,
    { x: 0, y: 0 },
    { x: dx, y: dy },
  );

  const effDx = constrained.appliedDelta.x;
  const effDy = constrained.appliedDelta.y;
  if (Math.abs(effDx) < 0.05 && Math.abs(effDy) < 0.05) {
    return {
      program,
      moved: false,
      appliedDelta: { x: 0, y: 0 },
      isBlocked: true,
      violation: constrained.violation,
      movedContourIds: [],
    };
  }

  const res = translateProgramContours(program, validation, selectedIds, effDx, effDy);
  let finalProgram = res.program;
  if (options.autoShiftRipCut) {
    const ripShift = applyAutoShiftRipCutIfNeeded(finalProgram, validation?.ripCut?.id ?? null);
    finalProgram = ripShift.program;
  }

  return {
    program: finalProgram,
    moved: res.movedContourIds.length > 0,
    appliedDelta: { x: effDx, y: effDy },
    isBlocked: constrained.isBlocked,
    violation: constrained.violation,
    movedContourIds: res.movedContourIds,
  };
}

