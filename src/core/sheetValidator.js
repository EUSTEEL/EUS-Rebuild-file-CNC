import { CNC_GUARDRAILS } from './cncConstants.js';

/**
 * Bộ kiểm định hình học và khổ tôn cho chương trình CNC SeYoung.
 * - Tính bounding box chính xác gồm cả cung tròn G02/G03.
 * - Cảnh báo vượt khổ trục Y (mặc định 1200 mm, tùy chỉnh) và chốt phụ trục X <= 6100 mm.
 * - Nhận diện quan hệ bao chứa (lỗ trong / biên ngoài) và đường Rip Cut cuối tấm.
 */

const TWO_PI = Math.PI * 2;
const EPS = 1e-6;

function normalizeAngle(angle) {
  let a = angle % TWO_PI;
  if (a < 0) a += TWO_PI;
  return a;
}

/**
 * Giải hình học cung tròn G02 (CW) / G03 (CCW) từ điểm đầu, điểm cuối và bán kính R.
 * @param {{ x: number, y: number }} from
 * @param {{ x: number, y: number }} to
 * @param {number} radius Bán kính R (>0: cung nhỏ <= 180°, <0: cung lớn > 180°).
 * @param {'G02'|'G03'} type
 */
export function computeArcGeometry(from, to, radius, type) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const chord = Math.hypot(dx, dy);
  const r = Math.abs(radius);

  if (chord < EPS || r < EPS) {
    return null;
  }

  const halfChord = chord / 2;
  const hSq = Math.max(0, r * r - halfChord * halfChord);
  const h = Math.sqrt(hSq);

  const mx = (from.x + to.x) / 2;
  const my = (from.y + to.y) / 2;

  // Vector pháp tuyến đơn vị quay +90° (bên trái vector from -> to)
  const nx = -dy / chord;
  const ny = dx / chord;

  const isCCW = type === 'G03';
  const sign = (isCCW ? 1 : -1) * (radius >= 0 ? 1 : -1);

  const cx = mx + sign * h * nx;
  const cy = my + sign * h * ny;

  const startAngle = Math.atan2(from.y - cy, from.x - cx);
  const endAngle = Math.atan2(to.y - cy, to.x - cx);

  let sweep;
  if (isCCW) {
    let delta = normalizeAngle(endAngle - startAngle);
    if (delta < EPS) delta = TWO_PI;
    sweep = delta;
  } else {
    let delta = normalizeAngle(startAngle - endAngle);
    if (delta < EPS) delta = TWO_PI;
    sweep = -delta;
  }

  return {
    cx,
    cy,
    radius: r,
    startAngle,
    endAngle,
    sweep,
    isCCW,
  };
}

function isAngleOnArc(angle, startAngle, sweep) {
  const normStart = normalizeAngle(startAngle);
  const normAngle = normalizeAngle(angle);

  if (sweep > 0) {
    const diff = normalizeAngle(normAngle - normStart);
    return diff <= sweep + EPS;
  }
  const diff = normalizeAngle(normStart - normAngle);
  return diff <= Math.abs(sweep) + EPS;
}

/**
 * Tính bounding box chính xác cho 1 cung tròn G02/G03 (bao gồm các cực trị 0°, 90°, 180°, 270°).
 */
export function computeArcBounds(from, to, radius, type) {
  let minX = Math.min(from.x, to.x);
  let maxX = Math.max(from.x, to.x);
  let minY = Math.min(from.y, to.y);
  let maxY = Math.max(from.y, to.y);

  const arc = computeArcGeometry(from, to, radius, type);
  if (!arc) {
    return { minX, maxX, minY, maxY };
  }

  const cardinalAngles = [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2];
  for (const angle of cardinalAngles) {
    if (isAngleOnArc(angle, arc.startAngle, arc.sweep)) {
      const px = arc.cx + arc.radius * Math.cos(angle);
      const py = arc.cy + arc.radius * Math.sin(angle);
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
  }

  return { minX, maxX, minY, maxY };
}

function createEmptyBounds() {
  return {
    minX: Number.POSITIVE_INFINITY,
    maxX: Number.NEGATIVE_INFINITY,
    minY: Number.POSITIVE_INFINITY,
    maxY: Number.NEGATIVE_INFINITY,
  };
}

function expandBounds(target, other) {
  if (other.minX < target.minX) target.minX = other.minX;
  if (other.maxX > target.maxX) target.maxX = other.maxX;
  if (other.minY < target.minY) target.minY = other.minY;
  if (other.maxY > target.maxY) target.maxY = other.maxY;
}

function finalizeBounds(b) {
  if (!Number.isFinite(b.minX)) {
    return { minX: 0, maxX: 0, minY: 0, maxY: 0, width: 0, height: 0 };
  }
  return {
    minX: b.minX,
    maxX: b.maxX,
    minY: b.minY,
    maxY: b.maxY,
    width: b.maxX - b.minX,
    height: b.maxY - b.minY,
  };
}

/**
 * Tính bounding box chính xác của 1 contour (gồm cả cung G02/G03).
 */
export function computeContourBounds(contour) {
  const b = createEmptyBounds();
  if (!contour || !Array.isArray(contour.segments) || contour.segments.length === 0) {
    return finalizeBounds(b);
  }

  for (const seg of contour.segments) {
    if (seg.type === 'G02' || seg.type === 'G03') {
      expandBounds(b, computeArcBounds(seg.from, seg.to, seg.radius, seg.type));
    } else {
      expandBounds(b, {
        minX: Math.min(seg.from.x, seg.to.x),
        maxX: Math.max(seg.from.x, seg.to.x),
        minY: Math.min(seg.from.y, seg.to.y),
        maxY: Math.max(seg.from.y, seg.to.y),
      });
    }
  }

  return finalizeBounds(b);
}

/**
 * Tính bounding box tổng cho mảng contours.
 */
export function computeSheetBounds(contours) {
  const b = createEmptyBounds();
  if (!Array.isArray(contours)) return finalizeBounds(b);

  for (const contour of contours) {
    if (!contour?.segments?.length) continue;
    expandBounds(b, computeContourBounds(contour));
  }

  return finalizeBounds(b);
}

/**
 * Rời rạc hóa toàn bộ đoạn thẳng & cung tròn của 1 contour thành danh sách điểm đa giác.
 */
export function sampleContourPoints(contour, maxStepMm = 5) {
  const points = [];
  if (!contour || !Array.isArray(contour.segments) || contour.segments.length === 0) {
    return points;
  }

  const first = contour.segments[0].from;
  points.push({ x: first.x, y: first.y });

  for (const seg of contour.segments) {
    if (seg.type === 'G02' || seg.type === 'G03') {
      const arc = computeArcGeometry(seg.from, seg.to, seg.radius, seg.type);
      if (!arc) {
        points.push({ x: seg.to.x, y: seg.to.y });
        continue;
      }
      const arcLength = Math.abs(arc.sweep) * arc.radius;
      const steps = Math.max(8, Math.ceil(arcLength / maxStepMm));
      for (let s = 1; s <= steps; s += 1) {
        const t = s / steps;
        const angle = arc.startAngle + arc.sweep * t;
        points.push({
          x: arc.cx + arc.radius * Math.cos(angle),
          y: arc.cy + arc.radius * Math.sin(angle),
        });
      }
    } else {
      points.push({ x: seg.to.x, y: seg.to.y });
    }
  }

  return points;
}

function computePolygonAreaAbs(points) {
  if (points.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < points.length; i += 1) {
    const p1 = points[i];
    const p2 = points[(i + 1) % points.length];
    sum += p1.x * p2.y - p2.x * p1.y;
  }
  return Math.abs(sum) / 2;
}

export function isPointInPolygon(point, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const xi = polygon[i].x;
    const yi = polygon[i].y;
    const xj = polygon[j].x;
    const yj = polygon[j].y;

    const intersects =
      yi > point.y !== yj > point.y &&
      point.x < ((xj - xi) * (point.y - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function boundsContains(outer, inner, tolerance = 0.2) {
  return (
    inner.minX >= outer.minX - tolerance &&
    inner.maxX <= outer.maxX + tolerance &&
    inner.minY >= outer.minY - tolerance &&
    inner.maxY <= outer.maxY + tolerance
  );
}

/**
 * Nhận diện đường Rip Cut cuối tấm:
 * - Đường cắt hở (!isClosed)
 * - Gần thẳng đứng theo trục Y (width <= 1.0 mm)
 * - Chiều dài theo Y lớn (>= 200 mm hoặc >= 50% chiều cao tấm)
 * - Nằm tại biên X lớn nhất cuối tấm
 */
export function identifyRipCut(contours, precomputedSheetBounds = null) {
  if (!Array.isArray(contours) || contours.length === 0) return null;

  const sheetBounds = precomputedSheetBounds ?? computeSheetBounds(contours);
  const minHeight = Math.max(200, sheetBounds.height * 0.5);

  const candidates = [];
  for (let i = 0; i < contours.length; i += 1) {
    const contour = contours[i];
    if (!contour || contour.isClosed) continue;
    const bounds = computeContourBounds(contour);
    if (bounds.width <= 1.0 && bounds.height >= minHeight) {
      candidates.push({ contour, bounds, index: i });
    }
  }

  if (candidates.length === 0) return null;

  // Chọn ứng viên nằm gần mép X lớn nhất (cuối tấm), ưu tiên thứ tự cuối cùng
  candidates.sort((a, b) => {
    if (Math.abs(b.bounds.maxX - a.bounds.maxX) > 1.0) {
      return b.bounds.maxX - a.bounds.maxX;
    }
    return b.index - a.index;
  });

  const best = candidates[0];
  // Đường Rip Cut phải nằm ở vùng cuối tấm (gần sheetBounds.maxX)
  if (sheetBounds.maxX - best.bounds.maxX > 50) {
    return null;
  }

  return best.contour;
}

/**
 * Phân loại toàn bộ contours thành: 'part' (biên ngoài), 'hole' (lỗ trong), 'rip_cut'.
 */
export function classifyContours(contours) {
  if (!Array.isArray(contours) || contours.length === 0) {
    return [];
  }

  const sheetBounds = computeSheetBounds(contours);
  const ripCut = identifyRipCut(contours, sheetBounds);
  const ripCutId = ripCut ? ripCut.id : null;

  const items = contours.map((contour) => {
    const bounds = computeContourBounds(contour);
    const polygon = sampleContourPoints(contour);
    const area = computePolygonAreaAbs(polygon);
    const isRipCut = contour.id === ripCutId;
    return {
      contour,
      id: contour.id,
      bounds,
      polygon,
      area,
      role: isRipCut ? 'rip_cut' : 'part',
      parentId: null,
      childIds: [],
    };
  });

  // Kiểm tra quan hệ bao chứa cho các contour không phải Rip Cut
  const nonRipItems = items.filter((item) => item.role !== 'rip_cut');
  for (const candidate of nonRipItems) {
    const probePoint = {
      x: (candidate.bounds.minX + candidate.bounds.maxX) / 2,
      y: (candidate.bounds.minY + candidate.bounds.maxY) / 2,
    };

    let smallestParent = null;
    for (const potentialParent of nonRipItems) {
      if (potentialParent.id === candidate.id) continue;
      if (potentialParent.area <= candidate.area + EPS) continue;
      if (!boundsContains(potentialParent.bounds, candidate.bounds)) continue;

      if (isPointInPolygon(probePoint, potentialParent.polygon)) {
        if (!smallestParent || potentialParent.area < smallestParent.area) {
          smallestParent = potentialParent;
        }
      }
    }

    if (smallestParent) {
      candidate.role = 'hole';
      candidate.parentId = smallestParent.id;
      smallestParent.childIds.push(candidate.id);
    }
  }

  return items.map(({ contour, id, bounds, area, role, parentId, childIds }) => ({
    id,
    contour,
    bounds,
    area,
    role,
    parentId,
    childIds,
  }));
}

/**
 * Kiểm định toàn bộ tấm CNC:
 * - Bounding box (cả cung G02/G03)
 * - Cảnh báo vượt khổ Y (mặc định 1200 mm) và chốt phụ X <= 6100 mm
 * - Phân loại chi tiết, lỗ trong và Rip Cut
 */
export function validateSheet(programOrContours, options = {}) {
  const contours = Array.isArray(programOrContours)
    ? programOrContours
    : programOrContours?.contours ?? [];

  const maxY = options.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM;
  const maxX = options.maxX ?? CNC_GUARDRAILS.DEFAULT_MAX_X_MM;
  const excludeRipCutFromYCheck = Boolean(options.excludeRipCutFromYCheck);

  const bounds = computeSheetBounds(contours);
  const classifiedContours = classifyContours(contours);

  const parts = classifiedContours.filter((c) => c.role === 'part');
  const holes = classifiedContours.filter((c) => c.role === 'hole');
  const ripCutEntry = classifiedContours.find((c) => c.role === 'rip_cut') ?? null;

  const nonRipContours = classifiedContours
    .filter((c) => c.role !== 'rip_cut')
    .map((c) => c.contour);
  const partsBounds = computeSheetBounds(nonRipContours);

  const yCheckBounds = excludeRipCutFromYCheck ? partsBounds : bounds;
  const warnings = [];

  if (yCheckBounds.maxY > maxY + 1e-4) {
    warnings.push({
      code: 'EXCEEDS_MAX_Y',
      severity: 'error',
      limit: maxY,
      actual: Number(yCheckBounds.maxY.toFixed(1)),
      message: `Vượt khổ tôn trục Y: ${yCheckBounds.maxY.toFixed(1)} mm > ${maxY} mm.`,
    });
  }

  if (bounds.maxX > maxX + 1e-4) {
    warnings.push({
      code: 'EXCEEDS_MAX_X',
      severity: 'warning',
      limit: maxX,
      actual: Number(bounds.maxX.toFixed(1)),
      message: `Vượt chốt phụ trục X: ${bounds.maxX.toFixed(1)} mm > ${maxX} mm.`,
    });
  }

  return {
    bounds,
    partsBounds,
    limits: { maxX, maxY },
    classifiedContours,
    parts,
    holes,
    ripCut: ripCutEntry,
    warnings,
    exceedsMaxY: warnings.some((w) => w.code === 'EXCEEDS_MAX_Y'),
    exceedsMaxX: warnings.some((w) => w.code === 'EXCEEDS_MAX_X'),
    isValid: warnings.length === 0,
  };
}

/**
 * Tìm chi tiết (biên ngoài) chứa tọa độ (x, y) trên bản vẽ 2D.
 * Ưu tiên chi tiết có diện tích nhỏ nhất nếu trùng bao.
 */
export function findPartAtPoint(validation, x, y) {
  if (!validation || !Array.isArray(validation.parts)) return null;
  const pt = { x, y };
  let best = null;

  for (const part of validation.parts) {
    const b = part.bounds;
    if (x < b.minX || x > b.maxX || y < b.minY || y > b.maxY) continue;
    const polygon = sampleContourPoints(part.contour, 10);
    if (isPointInPolygon(pt, polygon)) {
      if (!best || part.area < best.area) {
        best = part;
      }
    }
  }

  return best;
}
