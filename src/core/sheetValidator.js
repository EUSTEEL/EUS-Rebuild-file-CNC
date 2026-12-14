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

export const CAMDUCT_ERROR_CODES = Object.freeze({
  OPEN_PART_CONTOUR: 'OPEN_PART_CONTOUR',
  OVERLAPPING_PARTS: 'OVERLAPPING_PARTS',
  STRAY_CUT_INSIDE_PART: 'STRAY_CUT_INSIDE_PART',
  OPEN_HOLE_CONTOUR: 'OPEN_HOLE_CONTOUR',
});

function dist2D(a, b) {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function pointToSegmentDistance(pt, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) return dist2D(pt, a);
  let t = ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return Math.hypot(pt.x - (a.x + t * dx), pt.y - (a.y + t * dy));
}

function distancePointToPolygonEdges(pt, polygon) {
  let minD = Number.POSITIVE_INFINITY;
  for (let i = 0; i < polygon.length; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    const d = pointToSegmentDistance(pt, a, b);
    if (d < minD) minD = d;
  }
  return minD;
}

/**
 * Kiểm tra 2 đoạn thẳng (a1-a2) và (b1-b2) có giao cắt nhau thực sự hay không.
 * Trả về điểm giao nếu cắt nhau thực sự, ngược lại trả về null.
 */
function findProperSegmentIntersection(a1, a2, b1, b2) {
  const rX = a2.x - a1.x;
  const rY = a2.y - a1.y;
  const sX = b2.x - b1.x;
  const sY = b2.y - b1.y;
  const denom = rX * sY - rY * sX;
  if (Math.abs(denom) <= 1e-8) return null;

  const qpx = b1.x - a1.x;
  const qpy = b1.y - a1.y;
  const t = (qpx * sY - qpy * sX) / denom;
  const u = (qpx * rY - qpy * rX) / denom;

  if (t > 0.005 && t < 0.995 && u > 0.005 && u < 0.995) {
    return {
      x: Number((a1.x + t * rX).toFixed(1)),
      y: Number((a1.y + t * rY).toFixed(1)),
    };
  }
  return null;
}

function computeContourPerimeter(contour) {
  let total = 0;
  for (const seg of contour?.segments || []) {
    if (seg.type === 'G02' || seg.type === 'G03') {
      const arc = computeArcGeometry(seg.from, seg.to, seg.radius, seg.type);
      total += arc ? Math.abs(arc.sweep) * arc.radius : dist2D(seg.from, seg.to);
    } else {
      total += dist2D(seg.from, seg.to);
    }
  }
  return total;
}

function isContourClosedStrict(contour, toleranceMm = 0.5) {
  if (!contour?.segments?.length) return true;
  const start = contour.startPoint ?? contour.segments[0].from;
  const end = contour.endPoint ?? contour.segments[contour.segments.length - 1].to;
  return dist2D(start, end) <= toleranceMm;
}

function isLikelyOpenHoleGeometry(item, gapMm) {
  const segs = item.contour?.segments || [];
  const hasArc = segs.some((s) => s.type === 'G02' || s.type === 'G03');
  if (hasArc) return true;
  const perimeter = computeContourPerimeter(item.contour);
  return (
    segs.length >= 3 &&
    item.area > 15 &&
    item.bounds.width >= 4 &&
    item.bounds.height >= 4 &&
    perimeter > gapMm * 2.2
  );
}

/**
 * Bộ soi lỗi tệp CAMduct bắt buộc:
 * 1. Chi tiết không khép kín (OPEN_PART_CONTOUR)
 * 2. Chi tiết đè / giao cắt nhau (OVERLAPPING_PARTS)
 * 3. Đường cắt lạ nằm trong lòng chi tiết (STRAY_CUT_INSIDE_PART)
 * 4. Cổ trổ / lỗ tyren bị hở biên (OPEN_HOLE_CONTOUR)
 */
export function detectCamductErrors(classifiedContours) {
  if (!Array.isArray(classifiedContours) || classifiedContours.length === 0) {
    return [];
  }

  const errors = [];
  const nonRip = classifiedContours
    .filter((c) => c.role !== 'rip_cut')
    .map((item) => {
      const polygon = sampleContourPoints(item.contour, 6);
      const start = item.contour.startPoint ?? item.contour.segments[0]?.from ?? { x: 0, y: 0 };
      const end =
        item.contour.endPoint ??
        item.contour.segments[item.contour.segments.length - 1]?.to ??
        start;
      const gapMm = dist2D(start, end);
      const isClosed = isContourClosedStrict(item.contour, 0.5);
      return {
        ...item,
        polygon,
        start,
        end,
        gapMm,
        isClosed,
      };
    });

  const closedParts = nonRip.filter((item) => item.role === 'part' && item.isClosed);
  const strayIds = new Set();

  // 1 & 2. Kiểm tra lỗ bị hở biên và đường cắt lạ nằm trong lòng chi tiết
  for (const item of nonRip) {
    if (item.isClosed) continue;

    if (item.role === 'hole') {
      if (isLikelyOpenHoleGeometry(item, item.gapMm)) {
        errors.push({
          code: CAMDUCT_ERROR_CODES.OPEN_HOLE_CONTOUR,
          severity: 'error',
          contourIds: [item.id],
          parentPartId: item.parentId,
          gapMm: Number(item.gapMm.toFixed(1)),
          points: [
            { x: Number(item.start.x.toFixed(1)), y: Number(item.start.y.toFixed(1)) },
            { x: Number(item.end.x.toFixed(1)), y: Number(item.end.y.toFixed(1)) },
          ],
          message: `Cổ trổ / lỗ tyren #${item.id} (trong chi tiết #${item.parentId}) bị hở biên ${item.gapMm.toFixed(1)} mm.`,
        });
      } else {
        strayIds.add(item.id);
        errors.push({
          code: CAMDUCT_ERROR_CODES.STRAY_CUT_INSIDE_PART,
          severity: 'error',
          contourIds: [item.id],
          parentPartId: item.parentId,
          points: [
            { x: Number(item.start.x.toFixed(1)), y: Number(item.start.y.toFixed(1)) },
            { x: Number(item.end.x.toFixed(1)), y: Number(item.end.y.toFixed(1)) },
          ],
          message: `Đường cắt lạ #${item.id} nằm trong lòng chi tiết #${item.parentId}.`,
        });
      }
      continue;
    }

    // Kiểm tra contour hở chưa được xếp thành hole nhưng có điểm/đoạn cắt vào lòng 1 chi tiết kín
    let intrudedPart = null;
    let intrusionPoint = null;
    for (const part of closedParts) {
      if (part.id === item.id) continue;
      if (
        item.bounds.maxX < part.bounds.minX - 0.1 ||
        item.bounds.minX > part.bounds.maxX + 0.1 ||
        item.bounds.maxY < part.bounds.minY - 0.1 ||
        item.bounds.minY > part.bounds.maxY + 0.1
      ) {
        continue;
      }

      // Lấy các điểm giữa từng đoạn của contour hở để kiểm tra nằm sâu trong lòng chi tiết
      for (const seg of item.contour.segments) {
        const mid = {
          x: (seg.from.x + seg.to.x) / 2,
          y: (seg.from.y + seg.to.y) / 2,
        };
        if (
          isPointInPolygon(mid, part.polygon) &&
          distancePointToPolygonEdges(mid, part.polygon) > 0.35
        ) {
          intrudedPart = part;
          intrusionPoint = {
            x: Number(mid.x.toFixed(1)),
            y: Number(mid.y.toFixed(1)),
          };
          break;
        }
      }
      if (intrudedPart) break;
    }

    if (intrudedPart && !isLikelyOpenHoleGeometry(item, item.gapMm)) {
      strayIds.add(item.id);
      errors.push({
        code: CAMDUCT_ERROR_CODES.STRAY_CUT_INSIDE_PART,
        severity: 'error',
        contourIds: [item.id],
        parentPartId: intrudedPart.id,
        points: intrusionPoint ? [intrusionPoint] : [{ x: item.start.x, y: item.start.y }],
        message: `Đường cắt lạ #${item.id} nằm trong lòng chi tiết #${intrudedPart.id}.`,
      });
    } else {
      // 3. Chi tiết không khép kín
      errors.push({
        code: CAMDUCT_ERROR_CODES.OPEN_PART_CONTOUR,
        severity: 'error',
        contourIds: [item.id],
        gapMm: Number(item.gapMm.toFixed(1)),
        points: [
          { x: Number(item.start.x.toFixed(1)), y: Number(item.start.y.toFixed(1)) },
          { x: Number(item.end.x.toFixed(1)), y: Number(item.end.y.toFixed(1)) },
        ],
        message: `Chi tiết #${item.id} không khép kín (hở ${item.gapMm.toFixed(1)} mm).`,
      });
    }
  }

  // 4. Kiểm tra chi tiết đè / giao cắt nhau
  const partCandidates = nonRip.filter(
    (item) => item.role === 'part' && !strayIds.has(item.id) && item.polygon.length >= 3,
  );

  for (let i = 0; i < partCandidates.length; i += 1) {
    const a = partCandidates[i];
    for (let j = i + 1; j < partCandidates.length; j += 1) {
      const b = partCandidates[j];
      if (
        a.bounds.maxX < b.bounds.minX - 0.1 ||
        a.bounds.minX > b.bounds.maxX + 0.1 ||
        a.bounds.maxY < b.bounds.minY - 0.1 ||
        a.bounds.minY > b.bounds.maxY + 0.1
      ) {
        continue;
      }

      let overlapPoint = null;

      // Kiểm tra giao cắt thực sự giữa các cạnh
      for (let ei = 0; ei < a.polygon.length - 1 && !overlapPoint; ei += 1) {
        const a1 = a.polygon[ei];
        const a2 = a.polygon[ei + 1];
        for (let ej = 0; ej < b.polygon.length - 1; ej += 1) {
          const b1 = b.polygon[ej];
          const b2 = b.polygon[ej + 1];
          const hit = findProperSegmentIntersection(a1, a2, b1, b2);
          if (hit) {
            overlapPoint = hit;
            break;
          }
        }
      }

      // Kiểm tra trường hợp 1 chi tiết chồng lấp sâu vào lòng chi tiết kia (trùng biên hoặc bao đè)
      if (!overlapPoint) {
        const checkDeepInside = (src, dst) => {
          for (let k = 0; k < src.polygon.length - 1; k += 1) {
            const p = src.polygon[k];
            if (isPointInPolygon(p, dst.polygon) && distancePointToPolygonEdges(p, dst.polygon) > 0.5) {
              return { x: Number(p.x.toFixed(1)), y: Number(p.y.toFixed(1)) };
            }
          }
          const center = {
            x: (src.bounds.minX + src.bounds.maxX) / 2,
            y: (src.bounds.minY + src.bounds.maxY) / 2,
          };
          if (
            isPointInPolygon(center, src.polygon) &&
            isPointInPolygon(center, dst.polygon) &&
            distancePointToPolygonEdges(center, dst.polygon) > 0.5
          ) {
            return { x: Number(center.x.toFixed(1)), y: Number(center.y.toFixed(1)) };
          }
          return null;
        };
        overlapPoint = checkDeepInside(a, b) || checkDeepInside(b, a);
      }

      if (overlapPoint) {
        errors.push({
          code: CAMDUCT_ERROR_CODES.OVERLAPPING_PARTS,
          severity: 'error',
          contourIds: [a.id, b.id],
          points: [overlapPoint],
          message: `Chi tiết #${a.id} và chi tiết #${b.id} bị đè hoặc giao cắt nhau tại X${overlapPoint.x} · Y${overlapPoint.y}.`,
        });
      }
    }
  }

  return errors;
}

/**
 * Kiểm định toàn bộ tấm CNC:
 * - Bounding box (cả cung G02/G03)
 * - Cảnh báo vượt khổ Y (mặc định 1200 mm) và chốt phụ X <= 6100 mm
 * - Phân loại chi tiết, lỗ trong và đường cắt đứt cuối tấm
 * - Bộ soi lỗi tệp CAMduct (4 loại lỗi hình học bắt buộc)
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

  const camductErrors = detectCamductErrors(classifiedContours);
  for (const err of camductErrors) {
    warnings.push(err);
  }
  const errorContourIds = Array.from(
    new Set(camductErrors.flatMap((e) => e.contourIds || [])),
  );

  return {
    bounds,
    partsBounds,
    limits: { maxX, maxY },
    classifiedContours,
    parts,
    holes,
    ripCut: ripCutEntry,
    warnings,
    camductErrors,
    errorContourIds,
    hasCamductErrors: camductErrors.length > 0,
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
