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
 * Tính khoảng cách chính xác từ 1 điểm tới 1 đoạn thẳng G01 hoặc cung tròn G02/G03.
 */
function distancePointToSegmentOrArc(pt, seg) {
  if (seg.type === 'G02' || seg.type === 'G03') {
    const arc = computeArcGeometry(seg.from, seg.to, seg.radius, seg.type);
    if (arc) {
      const ang = Math.atan2(pt.y - arc.cy, pt.x - arc.cx);
      if (isAngleOnArc(ang, arc.startAngle, arc.sweep)) {
        return Math.abs(Math.hypot(pt.x - arc.cx, pt.y - arc.cy) - arc.radius);
      }
      return Math.min(dist2D(pt, seg.from), dist2D(pt, seg.to));
    }
  }
  return pointToSegmentDistance(pt, seg.from, seg.to);
}

/**
 * Khoảng cách chính xác từ 1 điểm tới toàn bộ biên contour (hỗ trợ G01 & G02/G03).
 */
export function distancePointToContourExact(pt, contour) {
  if (!contour?.segments?.length) return Number.POSITIVE_INFINITY;
  let minD = Number.POSITIVE_INFINITY;
  for (const seg of contour.segments) {
    const d = distancePointToSegmentOrArc(pt, seg);
    if (d < minD) minD = d;
  }
  return minD;
}

const DIVIDER_ENDPOINT_TOL_MM = 1.0;
const DIVIDER_MIN_SPAN_MM = 5.0;

/**
 * Lấy tối đa 5 điểm mẫu dọc thân contour (ưu tiên các điểm giữa đoạn) để kiểm tra bao chứa.
 */
function sampleInteriorProbePoints(contour) {
  const segs = contour?.segments || [];
  if (segs.length === 0) return [];
  const indices = new Set([
    0,
    Math.floor(segs.length * 0.25),
    Math.floor(segs.length * 0.5),
    Math.floor(segs.length * 0.75),
    segs.length - 1,
  ]);
  const pts = [];
  for (const idx of indices) {
    const s = segs[idx];
    if (!s) continue;
    if (s.type === 'G02' || s.type === 'G03') {
      const arc = computeArcGeometry(s.from, s.to, s.radius, s.type);
      if (arc) {
        const midAng = arc.startAngle + arc.sweep * 0.5;
        pts.push({
          x: arc.cx + arc.radius * Math.cos(midAng),
          y: arc.cy + arc.radius * Math.sin(midAng),
        });
        continue;
      }
    }
    pts.push({
      x: (s.from.x + s.to.x) / 2,
      y: (s.from.y + s.to.y) / 2,
    });
  }
  return pts;
}

/**
 * Kiểm tra contour candidate có nằm gọn bên trong 1 contour kín potentialParent hay không.
 */
function isContourContainedInClosedParent(candidate, potentialParent) {
  if (!potentialParent.isClosedStrict) return false;
  if (potentialParent.id === candidate.id) return false;
  if (potentialParent.area <= candidate.area + EPS) return false;
  if (!boundsContains(potentialParent.bounds, candidate.bounds, DIVIDER_ENDPOINT_TOL_MM)) {
    return false;
  }

  const probes = sampleInteriorProbePoints(candidate.contour);
  if (probes.length === 0) return false;

  let strictlyInsideCount = 0;
  for (const pt of probes) {
    const inside = isPointInPolygon(pt, potentialParent.polygon);
    const edgeDist = distancePointToContourExact(pt, potentialParent.contour);
    if (!inside && edgeDist > DIVIDER_ENDPOINT_TOL_MM + 0.05) {
      return false;
    }
    if (inside && edgeDist > 0.15) {
      strictlyInsideCount += 1;
    }
  }

  if (strictlyInsideCount > 0) return true;

  // Dự phòng tâm bbox cho contour rất hẹp
  const center = {
    x: (candidate.bounds.minX + candidate.bounds.maxX) / 2,
    y: (candidate.bounds.minY + candidate.bounds.maxY) / 2,
  };
  return isPointInPolygon(center, potentialParent.polygon);
}

/**
 * Kiểm tra đường hở có phải "đường chia nội bộ" hợp lệ (dấu ngã có khía tâm) theo MỌI hướng:
 * - Không khép kín (!isClosedStrict), không phải đường cắt đứt cuối tấm
 * - Cha bao chứa trực tiếp là chi tiết kín (role === 'part')
 * - Cả 2 đầu mút chạm sát biên khung cha (<= 1.0 mm)
 * - Khoảng cách 2 đầu mút >= 5.0 mm (loại lỗ hở nhỏ)
 * - Có điểm nội bộ nằm thực sự trong lòng khung cha và không vượt ra ngoài biên quá 1.0 mm
 */
function isValidInternalDivider(item, parentItem) {
  if (!item || !parentItem) return false;
  if (item.isClosedStrict || item.role === 'rip_cut') return false;
  if (!parentItem.isClosedStrict || parentItem.role !== 'part') return false;

  const start = item.contour.startPoint ?? item.contour.segments[0]?.from;
  const end =
    item.contour.endPoint ?? item.contour.segments[item.contour.segments.length - 1]?.to;
  if (!start || !end) return false;

  if (dist2D(start, end) < DIVIDER_MIN_SPAN_MM) return false;

  const dStart = distancePointToContourExact(start, parentItem.contour);
  const dEnd = distancePointToContourExact(end, parentItem.contour);
  if (dStart > DIVIDER_ENDPOINT_TOL_MM + EPS || dEnd > DIVIDER_ENDPOINT_TOL_MM + EPS) {
    return false;
  }

  const probes = sampleInteriorProbePoints(item.contour);
  let hasDeepInterior = false;
  for (const pt of probes) {
    const inside = isPointInPolygon(pt, parentItem.polygon);
    const dEdge = distancePointToContourExact(pt, parentItem.contour);
    if (!inside && dEdge > DIVIDER_ENDPOINT_TOL_MM + 0.05) {
      return false;
    }
    if (inside && dEdge > 0.3) {
      hasDeepInterior = true;
    }
  }

  return hasDeepInterior;
}

const FLAT_CONTOUR_MAX_AREA_MM2 = 2.0;
const FLAT_CONTOUR_MAX_DEVIATION_MM = 0.6;
const SMALL_HOLE_MAX_DIM_MM = 60;

function isSmallHoleItem(item) {
  if (!item?.bounds) return false;
  return Math.max(item.bounds.width, item.bounds.height) <= SMALL_HOLE_MAX_DIM_MM + EPS;
}

/**
 * Kiểm tra contour có phải nét thẳng / đường dẹt diện tích xấp xỉ 0 (không phải phôi kín lấy tôn).
 */
function isLinearOrFlatContour(item) {
  if (!item?.contour?.segments?.length) return false;
  if (item.area > FLAT_CONTOUR_MAX_AREA_MM2) return false;

  const segs = item.contour.segments;
  if (segs.length === 1 && segs[0].type === 'G01') return true;
  if (Math.min(item.bounds.width, item.bounds.height) <= FLAT_CONTOUR_MAX_DEVIATION_MM) {
    return true;
  }

  const pts = item.polygon || [];
  if (pts.length < 2) return true;
  const p0 = pts[0];
  let farPt = pts[pts.length - 1];
  let maxD = dist2D(p0, farPt);
  for (let i = 1; i < pts.length; i += 1) {
    const d = dist2D(p0, pts[i]);
    if (d > maxD) {
      maxD = d;
      farPt = pts[i];
    }
  }
  if (maxD <= 0.5) return true;
  for (let i = 0; i < pts.length; i += 1) {
    if (pointToSegmentDistance(pts[i], p0, farPt) > FLAT_CONTOUR_MAX_DEVIATION_MM) {
      return false;
    }
  }
  return true;
}

/**
 * Kiểm tra biên cha kín có dạng hình tròn (dùng cung G02/G03 hoặc đa giác xấp xỉ tròn).
 * Trả về { cx, cy, radius } nếu là hình tròn, ngược lại trả về null.
 */
function getCircularContourInfo(parentItem) {
  if (!parentItem || !parentItem.isClosedStrict || parentItem.area <= 10) return null;
  const { minX, maxX, minY, maxY, width, height } = parentItem.bounds;
  if (width < 2 || height < 2) return null;
  const aspect = Math.min(width, height) / Math.max(width, height);
  if (aspect < 0.94) return null;

  const radius = (width + height) / 4;
  const expectedArea = Math.PI * radius * radius;
  if (expectedArea <= EPS || Math.abs(parentItem.area - expectedArea) / expectedArea > 0.08) {
    return null;
  }

  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const radialTol = Math.max(1.5, radius * 0.04);
  const poly = parentItem.polygon || [];
  if (poly.length < 8) return null;
  for (let i = 0; i < poly.length; i += 1) {
    const rDist = Math.hypot(poly[i].x - cx, poly[i].y - cy);
    if (Math.abs(rDist - radius) > radialTol) {
      return null;
    }
  }
  return { cx, cy, radius };
}

/**
 * Nhận diện nét thẳng bán kính đi từ biên hình tròn vào tâm:
 * - Áp dụng cho cả phôi tròn xẻ dọc bán kính vào tâm (gò nón chụp)
 *   lẫn nét thẳng bán kính nằm lọt bên trong lỗ tròn nhỏ (như lỗ tyren trên 1343.CNC).
 * - Không bao giờ khớp với hình chữ nhật / hình vuông (để giữ nguyên phát hiện đường cắt lạ CAMduct).
 */
function isRadialSlitInCircularParent(item, parentItem) {
  if (!item || !parentItem || item.role === 'rip_cut') return false;
  if (!isLinearOrFlatContour(item)) return false;

  const circle = getCircularContourInfo(parentItem);
  if (!circle) return false;

  const segs = item.contour.segments || [];
  if (segs.length === 0) return false;
  const pStart = item.contour.startPoint ?? segs[0].from;
  let pEnd = item.contour.endPoint ?? segs[segs.length - 1].to;

  // Nếu là nét dẹt đi-về khép kín (A -> B -> A), lấy đỉnh xa pStart nhất làm đầu mút thứ 2
  if (item.isClosedStrict && dist2D(pStart, pEnd) <= 0.5) {
    let bestD = 0;
    for (const pt of item.polygon || []) {
      const d = dist2D(pStart, pt);
      if (d > bestD) {
        bestD = d;
        pEnd = pt;
      }
    }
  }

  const span = dist2D(pStart, pEnd);
  if (span < Math.max(2.0, circle.radius * 0.65) || span > circle.radius * 1.15 + 1.5) {
    return false;
  }

  const edgeTol = Math.max(1.5, circle.radius * 0.12);
  const centerTol = Math.max(2.0, circle.radius * 0.18);
  const center = { x: circle.cx, y: circle.cy };

  const dEdgeStart = distancePointToContourExact(pStart, parentItem.contour);
  const dEdgeEnd = distancePointToContourExact(pEnd, parentItem.contour);
  const dCenterStart = dist2D(pStart, center);
  const dCenterEnd = dist2D(pEnd, center);

  const startAtEdgeEndAtCenter = dEdgeStart <= edgeTol && dCenterEnd <= centerTol;
  const endAtEdgeStartAtCenter = dEdgeEnd <= edgeTol && dCenterStart <= centerTol;
  if (!startAtEdgeEndAtCenter && !endAtEdgeStartAtCenter) {
    return false;
  }

  const probes = sampleInteriorProbePoints(item.contour);
  for (const pt of probes) {
    const inside = isPointInPolygon(pt, parentItem.polygon);
    const dEdge = distancePointToContourExact(pt, parentItem.contour);
    if (!inside && dEdge > DIVIDER_ENDPOINT_TOL_MM + 0.05) {
      return false;
    }
  }

  return true;
}

/**
 * Phân loại toàn bộ contours theo cây phân cấp lồng phôi chẵn-lẻ đa tầng (Cấp 0 -> 1 -> 2 -> 3):
 * - Cấp chẵn (0, 2, 4...): 'part' (chi tiết lấy phôi; Cấp >= 2 đặt isNestedPart = true)
 * - Cấp lẻ (1, 3, 5...): 'hole' (cổ trổ / lỗ khoét)
 * - Đường chia hở chạm sát biên khung cha <= 1 mm cả 2 đầu theo mọi hướng, nét thẳng/dẹt diện tích ≈ 0 nằm trong lỗ,
 *   và nét xẻ bán kính vào tâm trong phôi tròn (nón chụp): 'internal_divider'
 * - Đường cắt đứt cuối tấm: 'rip_cut'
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
    const polygon = sampleContourPoints(contour, 5);
    const area = computePolygonAreaAbs(polygon);
    const isRipCut = contour.id === ripCutId;
    const isClosedStrict = isContourClosedStrict(contour, 0.5);
    return {
      contour,
      id: contour.id,
      bounds,
      polygon,
      area,
      isClosedStrict,
      role: isRipCut ? 'rip_cut' : 'part',
      nestingLevel: 0,
      isNestedPart: false,
      rootPartId: contour.id,
      parentId: null,
      childIds: [],
    };
  });

  const itemById = new Map(items.map((it) => [it.id, it]));
  const nonRipItems = items.filter((item) => item.role !== 'rip_cut');
  const closedParents = nonRipItems.filter((item) => item.isClosedStrict && item.area > EPS);

  // 1. Xây cây bao chứa trực tiếp (cha có diện tích nhỏ nhất bao chứa candidate)
  for (const candidate of nonRipItems) {
    let smallestParent = null;
    for (const potentialParent of closedParents) {
      if (!isContourContainedInClosedParent(candidate, potentialParent)) continue;
      if (!smallestParent || potentialParent.area < smallestParent.area) {
        smallestParent = potentialParent;
      }
    }

    if (smallestParent) {
      candidate.parentId = smallestParent.id;
      smallestParent.childIds.push(candidate.id);
    }
  }

  // 2. Tính độ sâu cây nestingLevel và tổ tiên gốc rootPartId cho mọi nút
  for (const item of nonRipItems) {
    let depth = 0;
    let curr = item;
    const visited = new Set([item.id]);
    while (curr.parentId !== null) {
      const parent = itemById.get(curr.parentId);
      if (!parent || visited.has(parent.id)) break;
      visited.add(parent.id);
      depth += 1;
      curr = parent;
    }
    item.nestingLevel = depth;
    item.rootPartId = curr.id;
  }

  // 3. Gán vai trò chẵn-lẻ cho contour kín trước (Cấp 0, 2, 4... = part; Cấp 1, 3... = hole)
  //    Ngoại lệ: nét thẳng/dẹt diện tích ≈ 0 đi-về nằm trong lỗ nhỏ hoặc xẻ bán kính trong phôi tròn không đếm thành part
  for (const item of nonRipItems) {
    if (!item.isClosedStrict) continue;
    const parent = item.parentId !== null ? itemById.get(item.parentId) : null;
    if (
      parent &&
      isLinearOrFlatContour(item) &&
      ((parent.nestingLevel % 2 === 1 && isSmallHoleItem(parent)) ||
        isRadialSlitInCircularParent(item, parent))
    ) {
      item.role = 'internal_divider';
      item.isNestedPart = false;
      continue;
    }
    if (item.nestingLevel % 2 === 0) {
      item.role = 'part';
      item.isNestedPart = item.nestingLevel >= 2;
    } else {
      item.role = 'hole';
      item.isNestedPart = false;
    }
  }

  // 4. Phân loại contour hở: đường chia dấu ngã, nét xẻ bán kính trong phôi tròn/lỗ tròn,
  //    nét thẳng/dẹt diện tích ≈ 0 nằm lọt trong lỗ nhỏ, vs lỗ hở / đường lạ / chi tiết hở
  for (const item of nonRipItems) {
    if (item.isClosedStrict) continue;
    const parent = item.parentId !== null ? itemById.get(item.parentId) : null;
    if (parent && isValidInternalDivider(item, parent)) {
      item.role = 'internal_divider';
      item.isNestedPart = false;
    } else if (parent && isRadialSlitInCircularParent(item, parent)) {
      item.role = 'internal_divider';
      item.isNestedPart = false;
    } else if (parent && parent.role === 'hole' && isSmallHoleItem(parent) && isLinearOrFlatContour(item)) {
      item.role = 'internal_divider';
      item.isNestedPart = false;
    } else if (parent && parent.role === 'part') {
      item.role = 'hole';
      item.isNestedPart = false;
    } else {
      item.role = 'part';
      item.isNestedPart = false;
    }
  }

  return items.map(
    ({
      contour,
      id,
      bounds,
      area,
      isClosedStrict,
      role,
      nestingLevel,
      isNestedPart,
      rootPartId,
      parentId,
      childIds,
    }) => ({
      id,
      contour,
      bounds,
      area,
      isClosedStrict,
      role,
      nestingLevel,
      isNestedPart,
      rootPartId,
      parentId,
      childIds,
    }),
  );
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

function isAncestorInTree(ancestorId, descendantItem, byId) {
  let curr = descendantItem;
  const visited = new Set();
  while (curr && curr.parentId !== null) {
    if (curr.parentId === ancestorId) return true;
    if (visited.has(curr.parentId)) return false;
    visited.add(curr.parentId);
    curr = byId.get(curr.parentId);
  }
  return false;
}

/**
 * Bộ soi lỗi tệp CAMduct bắt buộc:
 * 1. Chi tiết không khép kín (OPEN_PART_CONTOUR)
 * 2. Chi tiết đè / giao cắt nhau (OVERLAPPING_PARTS)
 * 3. Đường cắt lạ nằm trong lòng chi tiết (STRAY_CUT_INSIDE_PART)
 * 4. Cổ trổ / lỗ tyren bị hở biên (OPEN_HOLE_CONTOUR)
 * Ngoại lệ: đường chia nội bộ (role === 'internal_divider') và chi tiết Cấp 2 lồng hợp lệ trong lỗ Cấp 1 không bị báo lỗi.
 */
export function detectCamductErrors(classifiedContours) {
  if (!Array.isArray(classifiedContours) || classifiedContours.length === 0) {
    return [];
  }

  const errors = [];
  const byId = new Map(classifiedContours.map((c) => [c.id, c]));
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
    if (item.isClosed || item.role === 'internal_divider') continue;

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

  // 4. Kiểm tra chi tiết đè / giao cắt nhau (không báo nhầm phôi Cấp 2 lồng hợp lệ trong lỗ của phôi Cấp 0)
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

      const validNestedRelation =
        isAncestorInTree(a.id, b, byId) || isAncestorInTree(b.id, a, byId);

      let overlapPoint = null;

      // Luôn kiểm tra giao cắt thực sự giữa các cạnh (kể cả cặp có quan hệ lồng phôi)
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

      // Kiểm tra chồng lấp sâu vào lòng chi tiết kia (bỏ qua nếu là lồng phôi hợp lệ qua lỗ Cấp lẻ)
      if (!overlapPoint && !validNestedRelation) {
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

function round1(value) {
  const r = Math.round(value * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

/**
 * Tính biên cắt thực trục Y (`actualYMax = actualSheetWidthMm - edgeSeekOffsetY + overcutMm`,
 * mặc định 1205 - 2 + 1 = 1204.0 mm, tối đa `actualSheetWidthMm` khi tính từ cài đặt xưởng).
 */
export function resolveActualYMaxLimit(options = {}, maxY = CNC_GUARDRAILS.DEFAULT_MAX_Y_MM) {
  const ws = options?.workshopSettings ?? options ?? {};
  const defaults = CNC_GUARDRAILS.RIP_CUT_DEFAULTS;
  const hasExplicitSheetWidth = Number.isFinite(ws.actualSheetWidthMm);
  const actualSheetWidthMm = hasExplicitSheetWidth
    ? ws.actualSheetWidthMm
    : defaults.ACTUAL_SHEET_WIDTH_DEFAULT_MM;
  const edgeSeekOffsetY = Number.isFinite(ws.edgeSeekOffsetY)
    ? ws.edgeSeekOffsetY
    : defaults.EDGE_SEEK_OFFSET_Y_MM;
  const overcutMm = Number.isFinite(ws.overcutMm) ? ws.overcutMm : defaults.OVERCUT_MM;

  const computedFromSettings = round1(actualSheetWidthMm - edgeSeekOffsetY + overcutMm);
  const hasExplicitActualYMax = Number.isFinite(options?.actualYMax);
  const rawActualYMax = hasExplicitActualYMax
    ? round1(options.actualYMax)
    : computedFromSettings;
  const cap =
    hasExplicitSheetWidth || !hasExplicitActualYMax
      ? Math.max(actualSheetWidthMm, maxY)
      : Math.max(rawActualYMax, maxY);

  return Math.max(maxY, Math.min(rawActualYMax, cap));
}

/**
 * Tính biên cắt thực trục X phía Trái cho đầu kết thúc đường hở thoát biên Trái
 * (mặc định -LEFT_EDGE_OVERCUT_MM = -5.0 mm, đồng bộ với biên Trên actualYMax = 1204.0 mm).
 */
export function resolveActualXMinLimit(options = {}) {
  const ws = options?.workshopSettings ?? options ?? {};
  const leftOvercutMm = Number.isFinite(Number(options?.leftEdgeOvercutMm))
    ? Math.max(0, Number(options.leftEdgeOvercutMm))
    : CNC_GUARDRAILS.REMNANT_DEFAULTS.LEFT_EDGE_OVERCUT_MM ?? 5.0;
  const defaultLeftLimit = round1(-leftOvercutMm);

  const ripDefaults = CNC_GUARDRAILS.RIP_CUT_DEFAULTS;
  const clampXToZero =
    typeof ws.clampXToZero === 'boolean' ? ws.clampXToZero : ripDefaults.CLAMP_X_TO_ZERO;
  const edgeSeekOffsetX = Number.isFinite(Number(ws.edgeSeekOffsetX))
    ? Number(ws.edgeSeekOffsetX)
    : ripDefaults.EDGE_SEEK_OFFSET_X_MM;
  const overcutMm = Number.isFinite(Number(ws.overcutMm))
    ? Number(ws.overcutMm)
    : ripDefaults.OVERCUT_MM;
  const rawXLow = clampXToZero ? 0 : round1(-edgeSeekOffsetX - overcutMm);

  if (Number.isFinite(options?.actualXMin)) {
    return round1(Math.min(options.actualXMin, defaultLeftLimit));
  }
  return round1(Math.min(rawXLow, defaultLeftLimit));
}

/**
 * Tính biên trên trục Y tối đa được phép cho phôi sau khi tự kéo sửa lỗi Vượt khổ Y
 * (mặc định 1202.0 mm khi khổ chuẩn Y = 1200.0 mm).
 */
export function resolveMaxAllowedPartY(maxY = CNC_GUARDRAILS.DEFAULT_MAX_Y_MM, options = {}) {
  const cfg = CNC_GUARDRAILS.Y_OVERFLOW_AUTOFIX;
  const allowance = Math.max(0, cfg.MAX_ALLOWED_Y_MM - cfg.STANDARD_MAX_Y_MM);
  if (Number.isFinite(options?.maxAllowedY)) {
    return Math.max(maxY, round1(options.maxAllowedY));
  }
  return round1(maxY + allowance);
}

/**
 * Kiểm định toàn bộ tấm CNC:
 * - Bounding box (cả cung G02/G03)
 * - Phân biệt giới hạn trục Y:
 *   + Tệp gốc CAMduct (`isRebuiltFile: false`): phôi/lỗ trong `[0 .. maxY]` (1200 mm), riêng `rip_cut` hợp lệ tới `actualYMax` (1204.0 mm);
 *     nếu bật `allowFixedYOverflow: true` (sau tự kéo sửa lỗi vượt khổ Y), chấp nhận phôi trong `[minBottomMargin .. maxAllowedPartY]` (`<= 1202.0 mm`).
 *   + Tệp đã tối ưu (`isRebuiltFile: true`): mọi đường cắt hở (cắt đứt cuối tấm, nét xẻ khung chữ L biên Trên, chia đoạn tôn thừa)
 *     hợp lệ trong `[-0.5 .. actualYMax + 0.5]`, phôi kín độc lập hợp lệ tới `maxAllowedPartY` (`<= 1202.0 mm`).
 * - Giới hạn trục X: chốt phụ `X <= 6100 mm`; khi xem lại tệp đã tối ưu (`isRebuiltFile: true`),
 *   chấp nhận đầu kết thúc đường hở thoát biên Trái tới `actualXMin` (`-5.0 mm ± 0.5 mm`), phôi kín trong `[-0.5 .. maxX]`.
 * - Cây phân cấp lồng phôi đa tầng (part, hole, nestedParts, internal_divider, rip_cut)
 * - Bộ soi lỗi tệp CAMduct (4 loại lỗi hình học bắt buộc)
 */
export function validateSheet(programOrContours, options = {}) {
  const contours = Array.isArray(programOrContours)
    ? programOrContours
    : programOrContours?.contours ?? [];

  const ws = options?.workshopSettings ?? options ?? {};
  const maxY = options.maxY ?? ws.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM;
  const maxX = options.maxX ?? CNC_GUARDRAILS.DEFAULT_MAX_X_MM;
  const actualYMax = resolveActualYMaxLimit(options, maxY);
  const actualXMin = resolveActualXMinLimit(options);
  const maxAllowedPartY = resolveMaxAllowedPartY(maxY, options);
  const excludeRipCutFromYCheck = Boolean(options.excludeRipCutFromYCheck);
  const isRebuiltFile = Boolean(options.isRebuiltFile);
  const allowFixedYOverflow = Boolean(options.allowFixedYOverflow);

  const bounds = computeSheetBounds(contours);
  const classifiedContours = classifyContours(contours);

  const parts = classifiedContours.filter((c) => c.role === 'part');
  const nestedParts = parts.filter((c) => c.nestingLevel >= 2);
  const holes = classifiedContours.filter((c) => c.role === 'hole');
  const dividers = classifiedContours.filter((c) => c.role === 'internal_divider');
  const ripCutEntry = classifiedContours.find((c) => c.role === 'rip_cut') ?? null;

  const nonRipContours = classifiedContours
    .filter((c) => c.role !== 'rip_cut')
    .map((c) => c.contour);
  const partsBounds = computeSheetBounds(nonRipContours);

  const Y_NEG_TOL_MM = 0.5;
  const REBUILT_Y_TOL_MM = 0.5;
  const FIXED_PART_Y_TOL_MM = 0.05;
  const RAW_Y_TOL_MM = 1e-4;
  const X_NEG_TOL_MM = 0.5;
  const minBottomMargin = CNC_GUARDRAILS.Y_OVERFLOW_AUTOFIX.MIN_BOTTOM_MARGIN_MM;
  // Tệp *_Rebuild.CNC sau tự kéo Vượt khổ Y có biên phôi sát mép dưới <= 2.0 mm (nếu còn khoảng trống dưới > 2.25 mm thì phôi vượt 1200.5 mm vẫn là lỗi chưa fix)
  const rebuiltAllowsFixedY =
    allowFixedYOverflow ||
    (nonRipContours.length > 0 &&
      partsBounds.minY >= -Y_NEG_TOL_MM &&
      partsBounds.minY <= minBottomMargin + 0.25);

  const overYContourIds = [];
  let maxViolatingY = null;
  let maxViolatingLimit = maxY;
  let minViolatingY = null;

  const underXContourIds = [];
  let minViolatingX = null;
  let minViolatingXLimit = 0;

  for (const item of classifiedContours) {
    const isRipCut = item.role === 'rip_cut';
    const isClosed = Boolean(item.isClosedStrict);

    let upperLimit;
    let upperTol;
    if (isRebuiltFile) {
      if (isRipCut || !isClosed) {
        upperLimit = actualYMax;
        upperTol = REBUILT_Y_TOL_MM;
      } else if (rebuiltAllowsFixedY) {
        upperLimit = maxAllowedPartY;
        upperTol = FIXED_PART_Y_TOL_MM;
      } else {
        upperLimit = maxY;
        upperTol = REBUILT_Y_TOL_MM;
      }
    } else if (isRipCut) {
      if (excludeRipCutFromYCheck) continue;
      upperLimit = actualYMax;
      upperTol = REBUILT_Y_TOL_MM;
    } else if (allowFixedYOverflow) {
      upperLimit = maxAllowedPartY;
      upperTol = FIXED_PART_Y_TOL_MM;
    } else {
      upperLimit = maxY;
      upperTol = RAW_Y_TOL_MM;
    }

    const violatesUpper = item.bounds.maxY > upperLimit + upperTol;
    const violatesLower = item.bounds.minY < -Y_NEG_TOL_MM;

    if (violatesUpper || violatesLower) {
      overYContourIds.push(item.id);
      if (violatesUpper && (maxViolatingY === null || item.bounds.maxY > maxViolatingY)) {
        maxViolatingY = item.bounds.maxY;
        maxViolatingLimit = upperLimit;
      }
      if (violatesLower && (minViolatingY === null || item.bounds.minY < minViolatingY)) {
        minViolatingY = item.bounds.minY;
      }
    }

    const lowerXLimit = isRebuiltFile && !isClosed ? actualXMin : 0;
    if (item.bounds.minX < lowerXLimit - X_NEG_TOL_MM) {
      underXContourIds.push(item.id);
      if (minViolatingX === null || item.bounds.minX < minViolatingX) {
        minViolatingX = item.bounds.minX;
        minViolatingXLimit = lowerXLimit;
      }
    }
  }

  const warnings = [];

  if (overYContourIds.length > 0) {
    const isUpperViolation = maxViolatingY !== null;
    const actualVal = isUpperViolation ? maxViolatingY : minViolatingY;
    const limitVal = isUpperViolation ? maxViolatingLimit : 0;
    warnings.push({
      code: 'EXCEEDS_MAX_Y',
      severity: 'error',
      limit: limitVal,
      actual: Number(actualVal.toFixed(1)),
      contourIds: overYContourIds,
      message: isUpperViolation
        ? `Vượt khổ tôn trục Y: ${maxViolatingY.toFixed(1)} mm > ${maxViolatingLimit} mm.`
        : `Vượt biên âm trục Y: ${minViolatingY.toFixed(1)} mm < 0 mm.`,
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
  } else if (underXContourIds.length > 0) {
    warnings.push({
      code: 'EXCEEDS_MAX_X',
      severity: 'warning',
      limit: minViolatingXLimit,
      actual: Number(minViolatingX.toFixed(1)),
      contourIds: underXContourIds,
      message: `Vượt biên âm trục X: ${minViolatingX.toFixed(1)} mm < ${minViolatingXLimit} mm.`,
    });
  }

  // Tệp đã hậu kỳ (*_Rebuild.CNC) có đường nối cầu / xẻ nửa / Gap giữ phôi / tôn thừa / xẻ khung:
  // bỏ qua bộ soi lỗi CAMduct để tránh báo lỗi giả, chỉ giữ kiểm tra giới hạn khổ tôn Y, X.
  const camductErrors = isRebuiltFile ? [] : detectCamductErrors(classifiedContours);
  for (const err of camductErrors) {
    warnings.push(err);
  }
  const errorContourIds = Array.from(
    new Set(camductErrors.flatMap((e) => e.contourIds || [])),
  );

  return {
    bounds,
    partsBounds,
    limits: { maxX, maxY, actualYMax, actualXMin, maxAllowedPartY },
    classifiedContours,
    parts,
    nestedParts,
    holes,
    dividers,
    ripCut: ripCutEntry,
    warnings,
    camductErrors,
    errorContourIds,
    overYContourIds,
    maxViolatingY: maxViolatingY !== null ? Number(maxViolatingY.toFixed(1)) : null,
    isRebuiltFile,
    hasCamductErrors: camductErrors.length > 0,
    exceedsMaxY: warnings.some((w) => w.code === 'EXCEEDS_MAX_Y'),
    exceedsMaxX: warnings.some((w) => w.code === 'EXCEEDS_MAX_X'),
    isValid: warnings.length === 0,
  };
}

/**
 * Tìm chi tiết (biên ngoài ở bất kỳ cấp chẵn nào) chứa tọa độ (x, y) trên bản vẽ 2D.
 * Ưu tiên chi tiết có độ sâu lồng cao nhất / diện tích nhỏ nhất (bắt đúng cả phôi Cấp 2 lồng trong lỗ).
 */
export function findPartAtPoint(validation, x, y) {
  if (!validation || !Array.isArray(validation.parts)) return null;
  const pt = { x, y };
  const holesByParent = new Map();
  for (const h of validation.holes || []) {
    const list = holesByParent.get(h.parentId) ?? [];
    list.push(h);
    holesByParent.set(h.parentId, list);
  }

  let best = null;
  for (const part of validation.parts) {
    const b = part.bounds;
    if (x < b.minX || x > b.maxX || y < b.minY || y > b.maxY) continue;
    const polygon = sampleContourPoints(part.contour, 10);
    if (!isPointInPolygon(pt, polygon)) continue;

    // Nếu điểm nằm lọt vào lỗ con trực tiếp của part này thì không chọn part này (sẽ chọn phôi Cấp 2 nếu có)
    const childHoles = holesByParent.get(part.id) ?? [];
    const inChildHole = childHoles.some((h) => {
      if (x < h.bounds.minX || x > h.bounds.maxX || y < h.bounds.minY || y > h.bounds.maxY) {
        return false;
      }
      return isPointInPolygon(pt, sampleContourPoints(h.contour, 10));
    });
    if (inChildHole) continue;

    if (
      !best ||
      (part.nestingLevel ?? 0) > (best.nestingLevel ?? 0) ||
      ((part.nestingLevel ?? 0) === (best.nestingLevel ?? 0) && part.area < best.area)
    ) {
      best = part;
    }
  }

  return best;
}
