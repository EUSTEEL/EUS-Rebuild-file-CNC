import { CNC_GUARDRAILS } from './cncConstants.js';
import {
  CAMDUCT_ERROR_CODES,
  computeContourBounds,
  computeSheetBounds,
  distancePointToContourExact,
  identifyRipCut,
  isPointInPolygon,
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
const RIP_TOUCH_TOL_MM = 0.1;
const DEFAULT_RIP_GAP_MM = 4.0;
const DEFAULT_MAX_HISTORY_STEPS = 50;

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

function orientation(a, b, c) {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function onSegment(a, b, p) {
  return (
    p.x >= Math.min(a.x, b.x) - EPS &&
    p.x <= Math.max(a.x, b.x) + EPS &&
    p.y >= Math.min(a.y, b.y) - EPS &&
    p.y <= Math.max(a.y, b.y) + EPS
  );
}

function segmentsIntersectInclusive(a1, a2, b1, b2) {
  const o1 = orientation(a1, a2, b1);
  const o2 = orientation(a1, a2, b2);
  const o3 = orientation(b1, b2, a1);
  const o4 = orientation(b1, b2, a2);

  if (((o1 > EPS && o2 < -EPS) || (o1 < -EPS && o2 > EPS)) && ((o3 > EPS && o4 < -EPS) || (o3 < -EPS && o4 > EPS))) {
    return true;
  }
  if (Math.abs(o1) <= EPS && onSegment(a1, a2, b1)) return true;
  if (Math.abs(o2) <= EPS && onSegment(a1, a2, b2)) return true;
  if (Math.abs(o3) <= EPS && onSegment(b1, b2, a1)) return true;
  if (Math.abs(o4) <= EPS && onSegment(b1, b2, a2)) return true;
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

function polygonsEdgeIntersect(polyA, polyB) {
  for (let i = 0; i < polyA.length - 1; i += 1) {
    const a1 = polyA[i];
    const a2 = polyA[i + 1];
    const aMinX = Math.min(a1.x, a2.x);
    const aMaxX = Math.max(a1.x, a2.x);
    const aMinY = Math.min(a1.y, a2.y);
    const aMaxY = Math.max(a1.y, a2.y);
    for (let j = 0; j < polyB.length - 1; j += 1) {
      const b1 = polyB[j];
      const b2 = polyB[j + 1];
      if (
        aMaxX < Math.min(b1.x, b2.x) - EPS ||
        aMinX > Math.max(b1.x, b2.x) + EPS ||
        aMaxY < Math.min(b1.y, b2.y) - EPS ||
        aMinY > Math.max(b1.y, b2.y) + EPS
      ) {
        continue;
      }
      if (segmentsIntersectInclusive(a1, a2, b1, b2)) {
        return true;
      }
    }
  }
  return false;
}

function isPolygonStrictlyInsideHole(innerPoly, innerBounds, holeEntry) {
  if (
    innerBounds.minX < holeEntry.bounds.minX - 0.05 ||
    innerBounds.maxX > holeEntry.bounds.maxX + 0.05 ||
    innerBounds.minY < holeEntry.bounds.minY - 0.05 ||
    innerBounds.maxY > holeEntry.bounds.maxY + 0.05
  ) {
    return false;
  }
  if (polygonsEdgeIntersect(innerPoly, holeEntry.polygon)) {
    return false;
  }
  const probe = innerPoly[0];
  return Boolean(probe && isPointInPolygon(probe, holeEntry.polygon));
}

function doPartsCollide(partA, partB) {
  if (!aabbOverlap(partA.bounds, partB.bounds, 0.05)) return false;

  // 1. Cắt biên ngoài giữa 2 phôi -> chắc chắn va chạm
  if (polygonsEdgeIntersect(partA.polygon, partB.polygon)) {
    return true;
  }

  // 2. Kiểm tra partA nằm trong partB (chỉ hợp lệ nếu lọt hoàn toàn trong 1 lỗ con của partB)
  const sampleA = partA.polygon[0];
  const centerA = {
    x: (partA.bounds.minX + partA.bounds.maxX) / 2,
    y: (partA.bounds.minY + partA.bounds.maxY) / 2,
  };
  const centerAInOwnHole = (partA.childHoles || []).some((h) =>
    isPointInPolygon(centerA, h.polygon),
  );
  const aInB =
    (sampleA && isPointInPolygon(sampleA, partB.polygon)) ||
    (!centerAInOwnHole &&
      isPointInPolygon(centerA, partA.polygon) &&
      isPointInPolygon(centerA, partB.polygon));

  if (aInB) {
    const fitsInHoleB = (partB.childHoles || []).some((h) =>
      isPolygonStrictlyInsideHole(partA.polygon, partA.bounds, h),
    );
    return !fitsInHoleB;
  }

  // 3. Kiểm tra partB nằm trong partA (chỉ hợp lệ nếu lọt hoàn toàn trong 1 lỗ con của partA)
  const sampleB = partB.polygon[0];
  const centerB = {
    x: (partB.bounds.minX + partB.bounds.maxX) / 2,
    y: (partB.bounds.minY + partB.bounds.maxY) / 2,
  };
  const centerBInOwnHole = (partB.childHoles || []).some((h) =>
    isPointInPolygon(centerB, h.polygon),
  );
  const bInA =
    (sampleB && isPointInPolygon(sampleB, partA.polygon)) ||
    (!centerBInOwnHole &&
      isPointInPolygon(centerB, partB.polygon) &&
      isPointInPolygon(centerB, partA.polygon));

  if (bInA) {
    const fitsInHoleA = (partA.childHoles || []).some((h) =>
      isPolygonStrictlyInsideHole(partB.polygon, partB.bounds, h),
    );
    return !fitsInHoleA;
  }

  return false;
}

function buildPartCollisionRecord(partItem, holesByParent) {
  const childHoles = (holesByParent.get(partItem.id) || []).map((h) => ({
    id: h.id,
    bounds: h.bounds,
    polygon: sampleContourPoints(h.contour, 8),
  }));
  return {
    id: partItem.id,
    bounds: partItem.bounds,
    polygon: sampleContourPoints(partItem.contour, 8),
    childHoles,
  };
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

/**
 * Xây dựng cache hình học 1 lần trước khi kéo chuột để kiểm tra va chạm đạt 60 FPS.
 */
export function buildCollisionContext(validation, movingContourIdSet, options = {}) {
  const movingSet =
    movingContourIdSet instanceof Set ? movingContourIdSet : new Set(movingContourIdSet || []);
  const maxY = options.maxY ?? validation?.limits?.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM;
  const maxX = options.maxX ?? validation?.limits?.maxX ?? CNC_GUARDRAILS.DEFAULT_MAX_X_MM;
  const ripCutX =
    options.ripCutX !== undefined
      ? options.ripCutX
      : validation?.ripCut
        ? validation.ripCut.contour.startPoint.x
        : null;

  const holesByParent = new Map();
  for (const h of validation?.holes || []) {
    const list = holesByParent.get(h.parentId) ?? [];
    list.push(h);
    holesByParent.set(h.parentId, list);
  }

  const movingParts = [];
  const staticParts = [];
  let staticMaxX = 0;

  for (const part of validation?.parts || []) {
    const rec = buildPartCollisionRecord(part, holesByParent);
    if (movingSet.has(part.id)) {
      movingParts.push(rec);
    } else {
      staticParts.push(rec);
      if (part.bounds.maxX > staticMaxX) staticMaxX = part.bounds.maxX;
    }
  }

  return {
    movingParts,
    staticParts,
    staticMaxX,
    maxY,
    maxX,
    ripCutX,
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
  if (limits.ripCutX !== null && b.maxX >= limits.ripCutX - RIP_TOUCH_TOL_MM) {
    ripConflictSet.add(rec.id);
    issues.push({
      code: EDIT_COLLISION_CODES.TOUCHES_RIP_CUT,
      partIds: [rec.id],
      message: `Chi tiết #${rec.id} chạm/vượt đường cắt đứt cuối tấm X${limits.ripCutX.toFixed(1)}.`,
    });
  }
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

  const collidingSet = new Set();
  const outOfBoundsSet = new Set();
  const ripConflictSet = new Set();
  const issues = [];

  const movedRecs = context.movingParts.map((rec) => translateCollisionRecord(rec, dx, dy));
  let overallMaxX = context.staticMaxX;

  for (const mRec of movedRecs) {
    if (mRec.bounds.maxX > overallMaxX) overallMaxX = mRec.bounds.maxX;
    evaluateBoundsForRecord(mRec, context, issues, outOfBoundsSet, ripConflictSet);

    for (const sRec of context.staticParts) {
      if (doPartsCollide(mRec, sRec)) {
        collidingSet.add(mRec.id);
        collidingSet.add(sRec.id);
        issues.push({
          code: EDIT_COLLISION_CODES.PART_COLLISION,
          partIds: [mRec.id, sRec.id],
          message: `Chi tiết #${mRec.id} đang chạm/đè chi tiết #${sRec.id}.`,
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
 * Kiểm tra va chạm giữa các phôi & vượt khổ tôn trên toàn tấm (hoặc tập phôi chỉ định) sau khi xoay/dời.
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

  const holesByParent = new Map();
  for (const h of validation.holes || []) {
    const list = holesByParent.get(h.parentId) ?? [];
    list.push(h);
    holesByParent.set(h.parentId, list);
  }

  const ripId = knownRipContour?.id ?? null;
  const partRecords = (validation.parts || [])
    .filter((p) => p.id !== ripId)
    .map((p) => buildPartCollisionRecord(p, holesByParent));

  const collidingSet = new Set();
  const outOfBoundsSet = new Set();
  const ripConflictSet = new Set();
  const issues = [];
  const limits = { maxX, maxY, ripCutX };
  let overallMaxX = 0;

  for (let i = 0; i < partRecords.length; i += 1) {
    const a = partRecords[i];
    if (a.bounds.maxX > overallMaxX) overallMaxX = a.bounds.maxX;
    evaluateBoundsForRecord(a, limits, issues, outOfBoundsSet, ripConflictSet);

    for (let j = i + 1; j < partRecords.length; j += 1) {
      const b = partRecords[j];
      if (doPartsCollide(a, b)) {
        collidingSet.add(a.id);
        collidingSet.add(b.id);
        issues.push({
          code: EDIT_COLLISION_CODES.PART_COLLISION,
          partIds: [a.id, b.id],
          message: `Chi tiết #${a.id} đang chạm/đè chi tiết #${b.id}.`,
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
