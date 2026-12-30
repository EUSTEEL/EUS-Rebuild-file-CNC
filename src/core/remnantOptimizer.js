import { CNC_GUARDRAILS } from './cncConstants.js';
import { computeRipCutYRange } from './ripCutAdjuster.js';
import {
  computeArcGeometry,
  isPointInPolygon,
  sampleContourPoints,
  validateSheet,
} from './sheetValidator.js';

/**
 * Bộ tối ưu Tôn thừa & Bảo toàn Khung chữ L — Lát 3C-2 (Lớp lõi thuần JS).
 * - Chỉ quét trong phạm vi [0 .. X cắt đứt cuối tấm], cấm cắt đè 4 biên ngoài.
 * - Bản đồ vùng trống chẵn-lẻ (Lớp ngoài + Lớp trong lỗ) kết hợp Làm sạch hình học
 *   (Morphological Opening đĩa Euclidean O(W*H)) triệt tiêu 100% gai nhọn & lỗi chui khe.
 * - Ngưỡng giữ tôn thừa xét theo cạnh ngắn >= 100 mm và cạnh dài >= 500 mm (không cố định trục X/Y).
 * - Tự động nhận diện 3 dạng tôn thừa:
 *   (1) Khoanh chữ nhật (chỉ cắt đường ngăn trong >= 4 mm, chia đoạn <= 3000 mm, hỗ trợ kéo thả 4 cạnh).
 *   (2) Cắt 1 đường chéo sạch cách phôi >= 4 mm cho mảng tam giác/vát lớn giáp biên.
 *   (3) Tôn thừa trong lỗ (0 mm cắt thêm — tô xanh + nhãn Dài × Rộng + cộng diện tích tái sử dụng).
 * - Bảo toàn Khung chữ L (chế độ 'smart'): giữ liền 100% thanh viền Trái (X=0) & Dưới (Y=0),
 *   mở bung biên Trên theo nhịp 1200–1500 mm, xẻ đôi mảng đặc nặng >= 0.08 m² từ trong ra ngoài
 *   (lùi mép phôi 0.4 mm, bỏ nhát < 30 mm, bảo vệ tấm lưới phôi nhỏ >= 70%).
 * - Khóa chiều cắt (preserveDirection: true) từ trong tấm ra biên ngoài để không bao giờ đục mồi ngoài khổ tôn.
 */

export const REMNANT_MODES = Object.freeze({
  OFF: 'off',
  RECT_ONLY: 'rect_only',
  CONTOUR_EXTEND: 'contour_extend',
  SMART: 'smart',
});

export function normalizeRemnantMode(mode) {
  if (mode === REMNANT_MODES.OFF || !mode) return REMNANT_MODES.OFF;
  if (mode === REMNANT_MODES.RECT_ONLY || mode === 'remnant_only' || mode === 'rectangle') {
    return REMNANT_MODES.RECT_ONLY;
  }
  if (mode === REMNANT_MODES.CONTOUR_EXTEND || mode === 'contour_follow') {
    return REMNANT_MODES.CONTOUR_EXTEND;
  }
  if (mode === REMNANT_MODES.SMART || mode === 'skeleton_chop') {
    return REMNANT_MODES.SMART;
  }
  return REMNANT_MODES.OFF;
}

const EPS = 1e-6;
const GRID_CELL_MM = 5;
const SAFETY_ROUND_BUFFER_MM = 0.08;
const RELIEF_STANDOFF_MM = CNC_GUARDRAILS.REMNANT_DEFAULTS.RELIEF_PART_STANDOFF_MM;
const MIN_RELIEF_CUT_MM = CNC_GUARDRAILS.REMNANT_DEFAULTS.MIN_RELIEF_CUT_MM;
const MIN_RELIEF_CORRIDOR_WIDTH_MM = CNC_GUARDRAILS.REMNANT_DEFAULTS.MIN_RELIEF_CORRIDOR_WIDTH_MM;
const RELIEF_SIDE_WALL_MIN_CLEARANCE_MM =
  CNC_GUARDRAILS.REMNANT_DEFAULTS.RELIEF_SIDE_WALL_MIN_CLEARANCE_MM;
const RELIEF_PARALLEL_WALL_MIN_CLEARANCE_MM =
  CNC_GUARDRAILS.REMNANT_DEFAULTS.RELIEF_PARALLEL_WALL_MIN_CLEARANCE_MM;
const RELIEF_AREA_BALANCE_MIN_RATIO =
  CNC_GUARDRAILS.REMNANT_DEFAULTS.RELIEF_AREA_BALANCE_MIN_RATIO;
const RELIEF_AREA_BALANCE_MAX_RATIO =
  CNC_GUARDRAILS.REMNANT_DEFAULTS.RELIEF_AREA_BALANCE_MAX_RATIO;
const LEFT_EDGE_OVERCUT_MM =
  CNC_GUARDRAILS.REMNANT_DEFAULTS.LEFT_EDGE_OVERCUT_MM ?? 5.0;
const HEAVY_POCKET_MIN_AREA_MM2 = CNC_GUARDRAILS.REMNANT_DEFAULTS.HEAVY_POCKET_MIN_AREA_MM2;
const RELIEF_REMNANT_STANDOFF_MM =
  CNC_GUARDRAILS.REMNANT_DEFAULTS.RELIEF_REMNANT_STANDOFF_MM ?? 1.1;
const TRAPPED_EDGE_POCKET_MIN_AREA_MM2 =
  CNC_GUARDRAILS.REMNANT_DEFAULTS.TRAPPED_EDGE_POCKET_MIN_AREA_MM2 ?? 110000;
const POCKET_CORNER_RECOVERY_TIP_RADIUS_MM =
  CNC_GUARDRAILS.REMNANT_DEFAULTS.POCKET_CORNER_RECOVERY_TIP_RADIUS_MM ?? 15;
const POCKET_CORNER_RECOVERY_MAX_DIST_MM =
  CNC_GUARDRAILS.REMNANT_DEFAULTS.POCKET_CORNER_RECOVERY_MAX_DIST_MM ?? 220;
const RELIEF_MIN_REMNANT_CLEARANCE_MM =
  CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.REMNANT_CLEARANCE_MM ?? 1.0;
const SMALL_GRID_PART_RATIO = CNC_GUARDRAILS.REMNANT_DEFAULTS.SMALL_GRID_PART_RATIO;
const BEVEL_EXTEND_MIN_GAIN_MM2 = CNC_GUARDRAILS.REMNANT_DEFAULTS.BEVEL_EXTEND_MIN_GAIN_MM2;
const CONTOUR_EXTEND_MIN_CORNER_AREA_MM2 =
  CNC_GUARDRAILS.REMNANT_DEFAULTS.CONTOUR_EXTEND_MIN_CORNER_AREA_MM2;
const STEPPED_EXTEND_CLEARANCE_MM =
  CNC_GUARDRAILS.REMNANT_DEFAULTS.STEPPED_EXTEND_CLEARANCE_MM;
const STEPPED_EXTEND_FLATTEN_GAP_MM =
  CNC_GUARDRAILS.REMNANT_DEFAULTS.STEPPED_EXTEND_FLATTEN_GAP_MM;
const STEPPED_EXTEND_FLATTEN_NOTCH_MM =
  CNC_GUARDRAILS.REMNANT_DEFAULTS.STEPPED_EXTEND_FLATTEN_NOTCH_MM;
const STEPPED_EXTEND_MIN_LENGTH_MM =
  CNC_GUARDRAILS.REMNANT_DEFAULTS.STEPPED_EXTEND_MIN_LENGTH_MM;
const STEPPED_EXTEND_MIN_DEPTH_MM =
  CNC_GUARDRAILS.REMNANT_DEFAULTS.STEPPED_EXTEND_MIN_DEPTH_MM;
const STEPPED_EXTEND_MIN_GAIN_MM2 =
  CNC_GUARDRAILS.REMNANT_DEFAULTS.STEPPED_EXTEND_MIN_GAIN_MM2;
const TOP_STRIP_OPEN_RADIUS_MM = CNC_GUARDRAILS.REMNANT_DEFAULTS.TOP_STRIP_OPEN_RADIUS_MM;
const TOP_STRIP_MIN_WIDTH_MM = CNC_GUARDRAILS.REMNANT_DEFAULTS.TOP_STRIP_MIN_WIDTH_MM;
const TOP_STRIP_MIN_LENGTH_MM = CNC_GUARDRAILS.REMNANT_DEFAULTS.TOP_STRIP_MIN_LENGTH_MM;
const MIN_SPLIT_LEFT_LEG_SPAN_MM = CNC_GUARDRAILS.SAFE_CYCLE_SCHEDULING.MIN_SPLIT_LEFT_LEG_SPAN_MM;
const TOP_STRIP_MIN_AREA_MM2 = CNC_GUARDRAILS.REMNANT_DEFAULTS.TOP_STRIP_MIN_AREA_MM2;
const TOP_STRIP_MAX_CHUNK_MM = CNC_GUARDRAILS.REMNANT_DEFAULTS.TOP_STRIP_MAX_CHUNK_MM;
const TOP_STRIP_GAP_AVOID_MM = CNC_GUARDRAILS.REMNANT_DEFAULTS.TOP_STRIP_GAP_AVOID_MM;
const TOP_STRIP_MAJORITY_COL_RATIO =
  CNC_GUARDRAILS.REMNANT_DEFAULTS.TOP_STRIP_MAJORITY_COL_RATIO;

function round1(value) {
  const r = Math.round(value * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

function dist2D(a, b) {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function cross2D(ax, ay, bx, by) {
  return ax * by - ay * bx;
}

function pointToSegmentDistSq(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const projX = ax + t * dx;
  const projY = ay + t * dy;
  const ex = px - projX;
  const ey = py - projY;
  return ex * ex + ey * ey;
}

function onSegment1D(px, py, ax, ay, bx, by) {
  return (
    px >= Math.min(ax, bx) - EPS &&
    px <= Math.max(ax, bx) + EPS &&
    py >= Math.min(ay, by) - EPS &&
    py <= Math.max(ay, by) + EPS
  );
}

function segmentsIntersect(a1, a2, b1, b2) {
  const d1 = cross2D(b2.x - b1.x, b2.y - b1.y, a1.x - b1.x, a1.y - b1.y);
  const d2 = cross2D(b2.x - b1.x, b2.y - b1.y, a2.x - b1.x, a2.y - b1.y);
  const d3 = cross2D(a2.x - a1.x, a2.y - a1.y, b1.x - a1.x, b1.y - a1.y);
  const d4 = cross2D(a2.x - a1.x, a2.y - a1.y, b2.x - a1.x, b2.y - a1.y);

  if (
    ((d1 > EPS && d2 < -EPS) || (d1 < -EPS && d2 > EPS)) &&
    ((d3 > EPS && d4 < -EPS) || (d3 < -EPS && d4 > EPS))
  ) {
    return true;
  }
  if (Math.abs(d1) <= EPS && onSegment1D(a1.x, a1.y, b1.x, b1.y, b2.x, b2.y)) return true;
  if (Math.abs(d2) <= EPS && onSegment1D(a2.x, a2.y, b1.x, b1.y, b2.x, b2.y)) return true;
  if (Math.abs(d3) <= EPS && onSegment1D(b1.x, b1.y, a1.x, a1.y, a2.x, a2.y)) return true;
  if (Math.abs(d4) <= EPS && onSegment1D(b2.x, b2.y, a1.x, a1.y, a2.x, a2.y)) return true;
  return false;
}

function segmentToSegmentDist(a1, a2, b1, b2) {
  if (segmentsIntersect(a1, a2, b1, b2)) return 0;
  const d1 = pointToSegmentDistSq(a1.x, a1.y, b1.x, b1.y, b2.x, b2.y);
  const d2 = pointToSegmentDistSq(a2.x, a2.y, b1.x, b1.y, b2.x, b2.y);
  const d3 = pointToSegmentDistSq(b1.x, b1.y, a1.x, a1.y, a2.x, a2.y);
  const d4 = pointToSegmentDistSq(b2.x, b2.y, a1.x, a1.y, a2.x, a2.y);
  return Math.sqrt(Math.min(d1, d2, d3, d4));
}

function polygonAreaAbs(points) {
  if (!points || points.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) / 2;
}

function buildItemGeometry(item, sampleStepMm = 3) {
  const rawPoly = sampleContourPoints(item.contour, sampleStepMm);
  const polygon = [];
  for (const pt of rawPoly) {
    const prev = polygon[polygon.length - 1];
    if (!prev || Math.hypot(pt.x - prev.x, pt.y - prev.y) > 1e-4) {
      polygon.push(pt);
    }
  }
  if (
    polygon.length > 2 &&
    Math.hypot(
      polygon[0].x - polygon[polygon.length - 1].x,
      polygon[0].y - polygon[polygon.length - 1].y,
    ) <= 1e-4
  ) {
    polygon.pop();
  }

  const edges = [];
  for (let i = 0; i < polygon.length; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const elen = Math.hypot(ex, ey);
    edges.push({
      a,
      b,
      isVertWall: elen > 0.5 && Math.abs(ex) < 0.45 * elen,
      isHorizWall: elen > 0.5 && Math.abs(ey) < 0.45 * elen,
    });
  }

  return {
    id: item.id,
    role: item.role,
    nestingLevel: item.nestingLevel ?? 0,
    parentId: item.parentId ?? null,
    bounds: item.bounds,
    contour: item.contour,
    polygon,
    edges,
  };
}

function buildPartGeometries(parts) {
  return (parts || []).map((part) => buildItemGeometry(part, 3));
}

function distancePointToPartBoundary(pt, partGeo) {
  let minSq = Number.POSITIVE_INFINITY;
  for (const edge of partGeo.edges) {
    const dSq = pointToSegmentDistSq(pt.x, pt.y, edge.a.x, edge.a.y, edge.b.x, edge.b.y);
    if (dSq < minSq) minSq = dSq;
  }
  return Math.sqrt(minSq);
}

function distancePointToPart(pt, partGeo) {
  if (partGeo.polygon.length >= 3 && isPointInPolygon(pt, partGeo.polygon)) {
    return 0;
  }
  return distancePointToPartBoundary(pt, partGeo);
}

function distanceSegmentToPart(p1, p2, partGeo, maxCheckDist = Number.POSITIVE_INFINITY) {
  const segMinX = Math.min(p1.x, p2.x);
  const segMaxX = Math.max(p1.x, p2.x);
  const segMinY = Math.min(p1.y, p2.y);
  const segMaxY = Math.max(p1.y, p2.y);

  const dxBox = Math.max(0, partGeo.bounds.minX - segMaxX, segMinX - partGeo.bounds.maxX);
  const dyBox = Math.max(0, partGeo.bounds.minY - segMaxY, segMinY - partGeo.bounds.maxY);
  const lowerBound = Math.hypot(dxBox, dyBox);
  if (lowerBound >= maxCheckDist) return maxCheckDist;

  if (lowerBound <= EPS && partGeo.polygon.length >= 3) {
    if (
      isPointInPolygon(p1, partGeo.polygon) ||
      isPointInPolygon(p2, partGeo.polygon) ||
      isPointInPolygon({ x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 }, partGeo.polygon)
    ) {
      return 0;
    }
  }

  let minD = maxCheckDist;
  for (const edge of partGeo.edges) {
    if (Number.isFinite(minD)) {
      const eMinX = edge.a.x < edge.b.x ? edge.a.x : edge.b.x;
      const eMaxX = edge.a.x > edge.b.x ? edge.a.x : edge.b.x;
      if (eMaxX < segMinX - minD || eMinX > segMaxX + minD) continue;
      const eMinY = edge.a.y < edge.b.y ? edge.a.y : edge.b.y;
      const eMaxY = edge.a.y > edge.b.y ? edge.a.y : edge.b.y;
      if (eMaxY < segMinY - minD || eMinY > segMaxY + minD) continue;
    }
    const d = segmentToSegmentDist(p1, p2, edge.a, edge.b);
    if (d === 0) return 0;
    if (d < minD) minD = d;
  }
  return minD;
}

function distanceRectToPart(rect, partGeo, maxCheckDist = Number.POSITIVE_INFINITY) {
  const { x1, y1, x2, y2 } = rect;
  const b = partGeo.bounds;

  const dxBox = Math.max(0, b.minX - x2, x1 - b.maxX);
  const dyBox = Math.max(0, b.minY - y2, y1 - b.maxY);
  const lowerBound = Math.hypot(dxBox, dyBox);
  if (lowerBound >= maxCheckDist) return maxCheckDist;

  if (lowerBound <= EPS) {
    for (const v of partGeo.polygon) {
      if (v.x >= x1 - EPS && v.x <= x2 + EPS && v.y >= y1 - EPS && v.y <= y2 + EPS) {
        return 0;
      }
    }
    const probes = [
      { x: (x1 + x2) / 2, y: (y1 + y2) / 2 },
      { x: x1, y: y1 },
      { x: x2, y: y1 },
      { x: x2, y: y2 },
      { x: x1, y: y2 },
    ];
    for (const pr of probes) {
      if (partGeo.polygon.length >= 3 && isPointInPolygon(pr, partGeo.polygon)) {
        return 0;
      }
    }
  }

  const c1 = { x: x1, y: y1 };
  const c2 = { x: x2, y: y1 };
  const c3 = { x: x2, y: y2 };
  const c4 = { x: x1, y: y2 };
  const rectEdges = [
    [c1, c2],
    [c2, c3],
    [c3, c4],
    [c4, c1],
  ];

  let minD = maxCheckDist;
  for (const [ra, rb] of rectEdges) {
    const d = distanceSegmentToPart(ra, rb, partGeo, minD);
    if (d === 0) return 0;
    if (d < minD) minD = d;
  }
  return minD;
}

function minDistanceRectToParts(rect, partGeos) {
  let minD = Number.POSITIVE_INFINITY;
  for (const partGeo of partGeos) {
    const b = partGeo.bounds;
    const dxBox = Math.max(0, b.minX - rect.x2, rect.x1 - b.maxX);
    const dyBox = Math.max(0, b.minY - rect.y2, rect.y1 - b.maxY);
    if (Math.hypot(dxBox, dyBox) >= minD) continue;
    const d = distanceRectToPart(rect, partGeo, minD);
    if (d < minD) minD = d;
    if (minD === 0) return 0;
  }
  return minD;
}

function isRectClearOfParts(rect, partGeos, clearanceMm) {
  const clearSq = clearanceMm * clearanceMm;
  for (let i = 0; i < partGeos.length; i += 1) {
    const partGeo = partGeos[i];
    const b = partGeo.bounds;
    const dxBox = Math.max(0, b.minX - rect.x2, rect.x1 - b.maxX);
    if (dxBox >= clearanceMm) continue;
    const dyBox = Math.max(0, b.minY - rect.y2, rect.y1 - b.maxY);
    if (dyBox >= clearanceMm) continue;
    if (dxBox * dxBox + dyBox * dyBox >= clearSq) continue;
    if (distanceRectToPart(rect, partGeo, clearanceMm) < clearanceMm) {
      return false;
    }
  }
  return true;
}

function minDistancePointToParts(pt, partGeos) {
  let minD = Number.POSITIVE_INFINITY;
  for (const partGeo of partGeos) {
    const b = partGeo.bounds;
    const dxBox = Math.max(0, b.minX - pt.x, pt.x - b.maxX);
    const dyBox = Math.max(0, b.minY - pt.y, pt.y - b.maxY);
    if (Math.hypot(dxBox, dyBox) >= minD) continue;
    const d = distancePointToPart(pt, partGeo);
    if (d < minD) minD = d;
    if (minD === 0) return 0;
  }
  return minD;
}

function minDistanceSegmentToParts(p1, p2, partGeos, maxCheckDist = Number.POSITIVE_INFINITY) {
  const segMinX = Math.min(p1.x, p2.x);
  const segMaxX = Math.max(p1.x, p2.x);
  const segMinY = Math.min(p1.y, p2.y);
  const segMaxY = Math.max(p1.y, p2.y);

  let minD = maxCheckDist;
  for (const partGeo of partGeos) {
    const b = partGeo.bounds;
    const dxBox = Math.max(0, b.minX - segMaxX, segMinX - b.maxX);
    const dyBox = Math.max(0, b.minY - segMaxY, segMinY - b.maxY);
    if (Math.hypot(dxBox, dyBox) >= minD) continue;
    const d = distanceSegmentToPart(p1, p2, partGeo, minD);
    if (d < minD) minD = d;
    if (minD === 0) return 0;
  }
  return minD;
}

function minDistanceArcToParts(from, to, radius, type, partGeos) {
  const arc = computeArcGeometry(from, to, radius, type);
  if (!arc) return minDistanceSegmentToParts(from, to, partGeos);
  const arcLen = Math.abs(arc.sweep) * arc.radius;
  const steps = Math.max(8, Math.ceil(arcLen / 3));
  let minD = Number.POSITIVE_INFINITY;
  let prev = from;
  for (let i = 1; i <= steps; i += 1) {
    const ang = arc.startAngle + (arc.sweep * i) / steps;
    const cur = {
      x: arc.cx + arc.radius * Math.cos(ang),
      y: arc.cy + arc.radius * Math.sin(ang),
    };
    const d = minDistanceSegmentToParts(prev, cur, partGeos);
    if (d < minD) minD = d;
    if (minD === 0) return 0;
    prev = cur;
  }
  return minD;
}

/**
 * Đo khoảng cách thực tế nhỏ nhất từ danh sách đường cắt Tầng 1 tới mọi chi tiết.
 */
export function measureMinClearanceToParts(contours, parts) {
  const partGeos = buildPartGeometries(parts);
  if (!contours?.length || partGeos.length === 0) {
    return Number.POSITIVE_INFINITY;
  }

  let minD = Number.POSITIVE_INFINITY;
  for (const contour of contours) {
    for (const seg of contour.segments || []) {
      const d =
        seg.type === 'G02' || seg.type === 'G03'
          ? minDistanceArcToParts(seg.from, seg.to, seg.radius, seg.type, partGeos)
          : minDistanceSegmentToParts(seg.from, seg.to, partGeos);
      if (d < minD) minD = d;
    }
  }

  return Number.isFinite(minD) ? Number(minD.toFixed(2)) : Number.POSITIVE_INFINITY;
}

function doesSegmentIntrudePart(p1, p2, partGeo, interiorMarginMm = 0.2) {
  const segMinX = Math.min(p1.x, p2.x);
  const segMaxX = Math.max(p1.x, p2.x);
  const segMinY = Math.min(p1.y, p2.y);
  const segMaxY = Math.max(p1.y, p2.y);

  if (
    segMaxX < partGeo.bounds.minX - 0.1 ||
    segMinX > partGeo.bounds.maxX + 0.1 ||
    segMaxY < partGeo.bounds.minY - 0.1 ||
    segMinY > partGeo.bounds.maxY + 0.1
  ) {
    return false;
  }

  const len = dist2D(p1, p2);
  const samples = Math.max(6, Math.ceil(len / 2.5));
  for (let i = 0; i <= samples; i += 1) {
    const t = i / samples;
    const pt = {
      x: p1.x + (p2.x - p1.x) * t,
      y: p1.y + (p2.y - p1.y) * t,
    };
    if (
      partGeo.polygon.length >= 3 &&
      isPointInPolygon(pt, partGeo.polygon) &&
      distancePointToPartBoundary(pt, partGeo) > interiorMarginMm
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Kiểm định độc lập danh sách đường cắt (Tầng 1 + Tầng 2) có đường nào cắt phạm vào lòng chi tiết không.
 */
export function checkContoursIntrudeParts(contours, parts) {
  const partGeos = buildPartGeometries(parts);
  const violations = [];
  if (!contours?.length || !partGeos.length) return violations;

  for (let cIdx = 0; cIdx < contours.length; cIdx += 1) {
    const contour = contours[cIdx];
    for (const seg of contour.segments || []) {
      for (const partGeo of partGeos) {
        if (doesSegmentIntrudePart(seg.from, seg.to, partGeo, 0.25)) {
          violations.push({
            contourIndex: cIdx,
            role: contour.role,
            partId: partGeo.id,
            from: seg.from,
            to: seg.to,
          });
        }
      }
    }
  }

  return violations;
}

/**
 * Xác định khung quét [0 .. ripCutX] x [0 .. maxY] và khung biên tôn thực tế
 * [actualXMin .. ripCutX] x [actualYMin .. actualYMax] khớp cài đặt xưởng.
 */
export function resolveScanBounds(validation, options = {}) {
  const defaults = CNC_GUARDRAILS.RIP_CUT_DEFAULTS;
  const maxY = Math.max(
    100,
    Number(options.maxY) || validation?.limits?.maxY || CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
  );
  const ripCutX = validation?.ripCut
    ? validation.ripCut.contour.startPoint.x
    : validation?.partsBounds?.maxX ?? validation?.bounds?.maxX ?? 0;

  let actualYMin = 0;
  let actualYMax = maxY;
  if (
    Number.isFinite(options.actualYMin) &&
    Number.isFinite(options.actualYMax) &&
    options.actualYMax > options.actualYMin
  ) {
    actualYMin = round1(options.actualYMin);
    actualYMax = round1(options.actualYMax);
  } else if (validation?.ripCut?.contour) {
    const rc = validation.ripCut.contour;
    const rcMin = round1(Math.min(rc.startPoint.y, rc.endPoint.y));
    const rcMax = round1(Math.max(rc.startPoint.y, rc.endPoint.y));
    if (rcMax - rcMin >= 100) {
      actualYMin = rcMin;
      actualYMax = rcMax;
    }
  } else {
    const yRange = computeRipCutYRange({
      actualSheetWidthMm: options.actualSheetWidthMm,
      edgeSeekOffsetY: options.edgeSeekOffsetY,
      overcutMm: options.overcutMm,
      clampYToZero: options.clampYToZero,
    });
    actualYMin = yRange.yLow;
    actualYMax = yRange.yHigh;
  }

  const edgeSeekOffsetX = Number.isFinite(Number(options.edgeSeekOffsetX))
    ? Number(options.edgeSeekOffsetX)
    : defaults.EDGE_SEEK_OFFSET_X_MM;
  const overcutMm = Number.isFinite(Number(options.overcutMm))
    ? Number(options.overcutMm)
    : defaults.OVERCUT_MM;
  const clampXToZero =
    typeof options.clampXToZero === 'boolean' ? options.clampXToZero : defaults.CLAMP_X_TO_ZERO;
  const rawXLow = round1(-edgeSeekOffsetX - overcutMm);
  const actualXMin = clampXToZero ? Math.max(0, rawXLow) : rawXLow;

  const partsMinX = round1(Math.max(0, validation?.partsBounds?.minX ?? 4));
  const partsMinY = round1(Math.max(0, validation?.partsBounds?.minY ?? 4));

  return {
    minX: 0,
    maxX: round1(Math.max(0, ripCutX)),
    minY: 0,
    maxY: round1(maxY),
    actualXMin,
    actualYMin,
    actualYMax,
    partsMinX,
    partsMinY,
    hasRipCut: Boolean(validation?.ripCut),
  };
}

// ============================================================================
// EUCLIDEAN DISTANCE TRANSFORM 2D O(W * H) & MORPHOLOGICAL OPENING
// ============================================================================

const INF_DIST = 1e12;

function edt1D(f, n, d, v, z) {
  let k = 0;
  v[0] = 0;
  z[0] = -INF_DIST;
  z[1] = INF_DIST;

  for (let q = 1; q < n; q += 1) {
    let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k -= 1;
      s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k += 1;
    v[k] = q;
    z[k] = s;
    z[k + 1] = INF_DIST;
  }

  k = 0;
  for (let q = 0; q < n; q += 1) {
    while (z[k + 1] < q) k += 1;
    const diff = q - v[k];
    d[q] = diff * diff + f[v[k]];
  }
}

/**
 * Tính bình phương khoảng cách Euclidean từ mỗi ô tới ô có mask[idx] === targetValue gần nhất.
 * Độ phức tạp O(cols * rows) — cực nhanh và chính xác 100% theo đĩa tròn.
 */
function computeSquaredEDT(mask, cols, rows, targetValue) {
  const n = cols * rows;
  const tmp = new Float64Array(n);
  const out = new Float64Array(n);
  const maxDim = Math.max(cols, rows);
  const f = new Float64Array(maxDim);
  const d = new Float64Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float64Array(maxDim + 1);

  // Pass 1: theo từng cột (trục Y)
  for (let c = 0; c < cols; c += 1) {
    let hasSeed = false;
    for (let r = 0; r < rows; r += 1) {
      if (mask[r * cols + c] === targetValue) {
        f[r] = 0;
        hasSeed = true;
      } else {
        f[r] = INF_DIST;
      }
    }
    if (!hasSeed) {
      for (let r = 0; r < rows; r += 1) tmp[r * cols + c] = INF_DIST;
    } else {
      edt1D(f, rows, d, v, z);
      for (let r = 0; r < rows; r += 1) tmp[r * cols + c] = d[r];
    }
  }

  // Pass 2: theo từng hàng (trục X)
  for (let r = 0; r < rows; r += 1) {
    const off = r * cols;
    let hasSeed = false;
    for (let c = 0; c < cols; c += 1) {
      f[c] = tmp[off + c];
      if (f[c] < INF_DIST * 0.5) hasSeed = true;
    }
    if (!hasSeed) {
      for (let c = 0; c < cols; c += 1) out[off + c] = INF_DIST;
    } else {
      edt1D(f, cols, d, v, z);
      for (let c = 0; c < cols; c += 1) out[off + c] = d[c];
    }
  }

  return out;
}

/**
 * Dựng bản đồ vùng trống Lớp Ngoài (Tấm - Phôi Cấp 0) và làm sạch hình học
 * bằng Morphological Opening bán kính R = minShortMm / 2 (không ăn mòn từ 4 biên tấm).
 */
function buildOuterFreeMap(scanBounds, level0PartGeos, clearanceMm, minShortMm, cellMm = GRID_CELL_MM) {
  const width = Math.max(0, scanBounds.maxX - scanBounds.minX);
  const height = Math.max(0, scanBounds.maxY - scanBounds.minY);
  const cols = Math.max(1, Math.floor(width / cellMm));
  const rows = Math.max(1, Math.floor(height / cellMm));
  const total = cols * rows;

  const freeRaw = new Uint8Array(total);
  freeRaw.fill(1);

  for (const partGeo of level0PartGeos) {
    if (partGeo.polygon.length < 3) continue;
    const b = partGeo.bounds;
    const cStart = Math.max(0, Math.floor((b.minX - scanBounds.minX - cellMm) / cellMm));
    const cEnd = Math.min(cols - 1, Math.ceil((b.maxX - scanBounds.minX + cellMm) / cellMm));
    const rStart = Math.max(0, Math.floor((b.minY - scanBounds.minY - cellMm) / cellMm));
    const rEnd = Math.min(rows - 1, Math.ceil((b.maxY - scanBounds.minY + cellMm) / cellMm));

    for (let r = rStart; r <= rEnd; r += 1) {
      const cy = scanBounds.minY + (r + 0.5) * cellMm;
      const ivs = horizontalLinePolygonXIntervals(cy, partGeo.polygon, b);
      if (ivs.length === 0) continue;
      const off = r * cols;
      for (const [xa, xb] of ivs) {
        const c1 = Math.max(cStart, Math.ceil((xa - scanBounds.minX) / cellMm - 0.5));
        const c2 = Math.min(cEnd, Math.floor((xb - scanBounds.minX) / cellMm - 0.5));
        for (let c = c1; c <= c2; c += 1) {
          freeRaw[off + c] = 0;
        }
      }
    }
  }

  // Khoảng cách bình phương từ mỗi ô tới ô phôi gần nhất (đơn vị: ô^2)
  const distSqToPart = computeSquaredEDT(freeRaw, cols, rows, 0);

  // Co (Erosion) bán kính R = minShortMm / 2 để triệt tiêu mọi khe hẹp / rãnh mí / mũi nhọn < minShortMm
  const openRadiusCells = Math.max(1, (minShortMm * 0.5) / cellMm);
  const openRadiusSq = openRadiusCells * openRadiusCells;
  const eroded = new Uint8Array(total);
  let hasEroded = false;
  for (let i = 0; i < total; i += 1) {
    if (freeRaw[i] && distSqToPart[i] >= openRadiusSq) {
      eroded[i] = 1;
      hasEroded = true;
    }
  }

  // Giãn (Dilation) lại bán kính R trong giới hạn freeRaw
  const opened = new Uint8Array(total);
  if (hasEroded) {
    const distSqToEroded = computeSquaredEDT(eroded, cols, rows, 1);
    for (let i = 0; i < total; i += 1) {
      if (freeRaw[i] && distSqToEroded[i] <= openRadiusSq + 1e-6) {
        opened[i] = 1;
      }
    }
  }

  // Mặt nạ trống có giữ khe an toàn >= clearanceMm dùng cho tìm chữ nhật Tầng 1
  const clearCells = (clearanceMm + cellMm * 0.35) / cellMm;
  const clearSq = clearCells * clearCells;
  const openedSafe = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) {
    if (opened[i] && distSqToPart[i] >= clearSq) {
      openedSafe[i] = 1;
    }
  }

  return {
    cols,
    rows,
    cellMm,
    scanBounds,
    freeRaw,
    opened,
    openedSafe,
    distSqToPart,
  };
}

/**
 * Tách các túi trống liên thông (VoidPocket) trên 1 mặt nạ lưới.
 */
function extractConnectedPockets(mask, cols, rows, cellMm, scanBounds, minAreaMm2 = 1000) {
  const total = cols * rows;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  const pockets = [];

  for (let i = 0; i < total; i += 1) {
    if (!mask[i] || visited[i]) continue;
    let head = 0;
    let tail = 0;
    queue[tail] = i;
    tail += 1;
    visited[i] = 1;

    let minC = cols;
    let maxC = -1;
    let minR = rows;
    let maxR = -1;
    let sumX = 0;
    let sumY = 0;
    let count = 0;

    while (head < tail) {
      const cur = queue[head];
      head += 1;
      count += 1;
      const r = (cur / cols) | 0;
      const c = cur - r * cols;
      if (c < minC) minC = c;
      if (c > maxC) maxC = c;
      if (r < minR) minR = r;
      if (r > maxR) maxR = r;
      sumX += scanBounds.minX + (c + 0.5) * cellMm;
      sumY += scanBounds.minY + (r + 0.5) * cellMm;

      if (c > 0 && mask[cur - 1] && !visited[cur - 1]) {
        visited[cur - 1] = 1;
        queue[tail] = cur - 1;
        tail += 1;
      }
      if (c + 1 < cols && mask[cur + 1] && !visited[cur + 1]) {
        visited[cur + 1] = 1;
        queue[tail] = cur + 1;
        tail += 1;
      }
      if (r > 0 && mask[cur - cols] && !visited[cur - cols]) {
        visited[cur - cols] = 1;
        queue[tail] = cur - cols;
        tail += 1;
      }
      if (r + 1 < rows && mask[cur + cols] && !visited[cur + cols]) {
        visited[cur + cols] = 1;
        queue[tail] = cur + cols;
        tail += 1;
      }
    }

    const areaMm2 = count * cellMm * cellMm;
    if (areaMm2 < minAreaMm2) continue;

    const x1 = scanBounds.minX + minC * cellMm;
    const x2 = Math.min(scanBounds.maxX, scanBounds.minX + (maxC + 1) * cellMm);
    const y1 = scanBounds.minY + minR * cellMm;
    const y2 = Math.min(scanBounds.maxY, scanBounds.minY + (maxR + 1) * cellMm);

    pockets.push({
      id: pockets.length + 1,
      cellCount: count,
      areaMm2,
      areaM2: Number((areaMm2 / 1e6).toFixed(3)),
      bounds: {
        x1: round1(x1),
        x2: round1(x2),
        y1: round1(y1),
        y2: round1(y2),
        width: round1(x2 - x1),
        height: round1(y2 - y1),
      },
      centroid: {
        x: round1(sumX / count),
        y: round1(sumY / count),
      },
      touchesLeft: minC <= 1,
      touchesRight: maxC >= cols - 2,
      touchesBottom: minR <= 1,
      touchesTop: maxR >= rows - 2,
      cells: queue.slice(0, tail),
    });
  }

  pockets.sort((a, b) => b.areaMm2 - a.areaMm2);
  return pockets;
}

// ============================================================================
// DẠNG (3): TÔN THỪA TRONG LỖ (0 mm CẮT THÊM)
// ============================================================================

function findLargestRectOnBinaryGrid(mask, usedMask, cols, rows, cellMm, originX, originY, maxX, maxY, minShortMm, minLongMm) {
  const minShortCells = Math.max(1, Math.floor((minShortMm - cellMm) / cellMm));
  const minLongCells = Math.max(1, Math.floor((minLongMm - cellMm) / cellMm));

  const heights = new Int32Array(cols);
  const stack = new Int32Array(cols + 1);
  let best = null;

  for (let r = 0; r < rows; r += 1) {
    const off = r * cols;
    for (let c = 0; c < cols; c += 1) {
      const idx = off + c;
      heights[c] = mask[idx] && (!usedMask || !usedMask[idx]) ? heights[c] + 1 : 0;
    }

    let top = -1;
    for (let c = 0; c <= cols; c += 1) {
      const h = c === cols ? 0 : heights[c];
      while (top >= 0 && heights[stack[top]] > h) {
        const hc = heights[stack[top]];
        top -= 1;
        const leftCol = top < 0 ? 0 : stack[top] + 1;
        const wc = c - leftCol;
        const shortC = Math.min(wc, hc);
        const longC = Math.max(wc, hc);
        if (shortC >= minShortCells && longC >= minLongCells) {
          const areaCells = wc * hc;
          if (!best || areaCells > best.areaCells) {
            best = {
              c1: leftCol,
              c2: c,
              r1: r - hc + 1,
              r2: r + 1,
              areaCells,
            };
          }
        }
      }
      top += 1;
      stack[top] = c;
    }
  }

  if (!best) return null;

  return {
    c1: best.c1,
    c2: best.c2,
    r1: best.r1,
    r2: best.r2,
    x1: round1(originX + best.c1 * cellMm),
    x2: round1(Math.min(maxX, originX + best.c2 * cellMm)),
    y1: round1(originY + best.r1 * cellMm),
    y2: round1(Math.min(maxY, originY + best.r2 * cellMm)),
  };
}

function detectInHoleRemnants(validation, minShortMm, minLongMm) {
  const holes = (validation?.holes || []).filter((h) => (h.nestingLevel ?? 1) % 2 === 1);
  if (!holes.length) return [];

  const allParts = validation?.parts || [];
  const results = [];
  let seq = 1;

  for (const hole of holes) {
    // Bỏ hẳn mọi lỗ đã có phôi Cấp 2 lồng bên trong (289.CNC, 2 lỗ phải 290.CNC) và không cắt tách riêng
    const children = allParts.filter((p) => p.parentId === hole.id);
    if (children.length > 0) continue;

    const hb = hole.bounds;
    const hw = round1(hb.maxX - hb.minX);
    const hh = round1(hb.maxY - hb.minY);
    if (Math.min(hw, hh) < minShortMm - 0.5 || Math.max(hw, hh) < minLongMm - 0.5) continue;

    const holeGeo = buildItemGeometry(hole, 3);
    const holePolyArea = polygonAreaAbs(holeGeo.polygon);
    const minAreaMm2 = minShortMm * minLongMm * 0.9;
    if (holePolyArea < minAreaMm2) continue;

    results.push({
      id: `hole-rem-${seq++}`,
      kind: 'in_hole',
      holeId: hole.id,
      isFullHole: true,
      x1: round1(hb.minX),
      y1: round1(hb.minY),
      x2: round1(hb.maxX),
      y2: round1(hb.maxY),
      width: hw,
      height: hh,
      areaMm2: holePolyArea,
      areaM2: Number((holePolyArea / 1e6).toFixed(3)),
      contour: hole.contour,
      points:
        holeGeo.polygon.length >= 3
          ? holeGeo.polygon.map((p) => ({ x: round1(p.x), y: round1(p.y) }))
          : [
              { x: round1(hb.minX), y: round1(hb.minY) },
              { x: round1(hb.maxX), y: round1(hb.minY) },
              { x: round1(hb.maxX), y: round1(hb.maxY) },
              { x: round1(hb.minX), y: round1(hb.maxY) },
            ],
      bounds: {
        x1: round1(hb.minX),
        y1: round1(hb.minY),
        x2: round1(hb.maxX),
        y2: round1(hb.maxY),
      },
      cutLengthMm: 0,
    });
  }

  return results;
}

// ============================================================================
// DẠNG (2): CẮT 1 ĐƯỜNG CHÉO SẠCH CHO MẢNG TAM GIÁC/VÁT LỚN GIÁP BIÊN
// ============================================================================

function clipInfiniteLineToBox(origin, dir, box) {
  const { minX, maxX, minY, maxY } = box;
  const hits = [];

  const tryPush = (t, x, y, edge) => {
    if (
      x >= minX - 1e-4 &&
      x <= maxX + 1e-4 &&
      y >= minY - 1e-4 &&
      y <= maxY + 1e-4
    ) {
      const dup = hits.some((h) => Math.hypot(h.x - x, h.y - y) < 0.2);
      if (!dup) hits.push({ t, x, y, edge });
    }
  };

  if (Math.abs(dir.x) > 1e-8) {
    const tL = (minX - origin.x) / dir.x;
    tryPush(tL, minX, origin.y + tL * dir.y, 'left');
    const tR = (maxX - origin.x) / dir.x;
    tryPush(tR, maxX, origin.y + tR * dir.y, 'right');
  }
  if (Math.abs(dir.y) > 1e-8) {
    const tB = (minY - origin.y) / dir.y;
    tryPush(tB, origin.x + tB * dir.x, minY, 'bottom');
    const tT = (maxY - origin.y) / dir.y;
    tryPush(tT, origin.x + tT * dir.x, maxY, 'top');
  }

  if (hits.length < 2) return null;
  hits.sort((a, b) => a.t - b.t);
  return [hits[0], hits[hits.length - 1]];
}

function buildHalfPlaneClippedBox(box, linePt, normal) {
  const corners = [
    { x: box.minX, y: box.minY },
    { x: box.maxX, y: box.minY },
    { x: box.maxX, y: box.maxY },
    { x: box.minX, y: box.maxY },
  ];

  const evalSide = (p) => (p.x - linePt.x) * normal.x + (p.y - linePt.y) * normal.y;
  const out = [];
  for (let i = 0; i < corners.length; i += 1) {
    const a = corners[i];
    const b = corners[(i + 1) % corners.length];
    const da = evalSide(a);
    const db = evalSide(b);
    if (da >= -1e-6) out.push(a);
    if ((da > 1e-6 && db < -1e-6) || (da < -1e-6 && db > 1e-6)) {
      const t = da / (da - db);
      out.push({
        x: a.x + (b.x - a.x) * t,
        y: a.y + (b.y - a.y) * t,
      });
    }
  }
  return out;
}

function makeContourFromPoints(points, role, meta = {}) {
  const clean = [];
  for (const pt of points) {
    const rPt = { x: round1(pt.x), y: round1(pt.y), z: 0 };
    const prev = clean[clean.length - 1];
    if (!prev || dist2D(prev, rPt) > 0.15) {
      clean.push(rPt);
    }
  }
  if (clean.length < 2) return null;

  const segments = [];
  for (let i = 0; i < clean.length - 1; i += 1) {
    segments.push({
      type: 'G01',
      from: { ...clean[i] },
      to: { ...clean[i + 1] },
    });
  }

  return {
    id: 0,
    role,
    startPoint: { ...clean[0] },
    endPoint: { ...clean[clean.length - 1] },
    segments,
    isClosed: false,
    ...meta,
  };
}

function detectDiagonalRemnants(pockets, outerMap, level0PartGeos, allPartGeos, scanBounds, options) {
  const { clearanceMm, minShortMm, minLongMm } = options;
  const nominalBox = {
    minX: scanBounds.minX,
    maxX: scanBounds.maxX,
    minY: scanBounds.minY,
    maxY: scanBounds.maxY,
  };
  const actualBox = {
    minX: scanBounds.actualXMin,
    maxX: scanBounds.maxX,
    minY: scanBounds.actualYMin,
    maxY: scanBounds.actualYMax,
  };

  const diagonalRemnants = [];
  const diagonalContours = [];
  const usedPocketIds = new Set();

  for (const pocket of pockets) {
    if (pocket.areaMm2 < 200_000) continue;
    const touchedCount =
      (pocket.touchesLeft ? 1 : 0) +
      (pocket.touchesRight ? 1 : 0) +
      (pocket.touchesBottom ? 1 : 0) +
      (pocket.touchesTop ? 1 : 0);
    if (touchedCount < 2) continue;

    // Ước lượng diện tích chữ nhật đơn lớn nhất bên trong túi này để kiểm tra tỷ lệ ưu thế >= 1.25x
    const pocketMask = new Uint8Array(outerMap.cols * outerMap.rows);
    for (let i = 0; i < pocket.cells.length; i += 1) {
      const idx = pocket.cells[i];
      if (outerMap.openedSafe[idx]) pocketMask[idx] = 1;
    }
    const bestRectInPocket = findLargestRectOnBinaryGrid(
      pocketMask,
      null,
      outerMap.cols,
      outerMap.rows,
      outerMap.cellMm,
      scanBounds.minX,
      scanBounds.minY,
      scanBounds.maxX,
      scanBounds.maxY,
      minShortMm,
      minLongMm,
    );
    const bestRectAreaMm2 = bestRectInPocket
      ? (bestRectInPocket.x2 - bestRectInPocket.x1) * (bestRectInPocket.y2 - bestRectInPocket.y1)
      : 0;

    let bestCand = null;
    const pb = pocket.bounds;

    for (const partGeo of level0PartGeos) {
      if (
        partGeo.bounds.maxX < pb.x1 - 30 ||
        partGeo.bounds.minX > pb.x2 + 30 ||
        partGeo.bounds.maxY < pb.y1 - 30 ||
        partGeo.bounds.minY > pb.y2 + 30
      ) {
        continue;
      }

      for (const seg of partGeo.contour?.segments || []) {
        if (seg.type !== 'G01') continue;
        const dx = seg.to.x - seg.from.x;
        const dy = seg.to.y - seg.from.y;
        const len = Math.hypot(dx, dy);
        if (len < minLongMm) continue;

        const angleDeg = (Math.atan2(Math.abs(dy), Math.abs(dx)) * 180) / Math.PI;
        if (angleDeg < 12 || angleDeg > 78) continue;

        const ux = dx / len;
        const uy = dy / len;
        const mid = { x: (seg.from.x + seg.to.x) / 2, y: (seg.from.y + seg.to.y) / 2 };

        for (const sign of [1, -1]) {
          const nx = -uy * sign;
          const ny = ux * sign;

          // Pháp tuyến phải hướng về phía trọng tâm túi trống
          const toCentroid =
            (pocket.centroid.x - mid.x) * nx + (pocket.centroid.y - mid.y) * ny;
          if (toCentroid <= 20) continue;

          const offset = clearanceMm + SAFETY_ROUND_BUFFER_MM;
          const linePt = { x: mid.x + nx * offset, y: mid.y + ny * offset };

          const clippedNominal = buildHalfPlaneClippedBox(nominalBox, linePt, { x: nx, y: ny });
          if (clippedNominal.length < 3) continue;

          const nomArea = polygonAreaAbs(clippedNominal);
          if (nomArea < Math.max(200_000, bestRectAreaMm2 * 1.25)) continue;

          // Kiểm tra không có bất kỳ chi tiết nào lọt vào bên trong đa giác góc tôn thừa
          let partInside = false;
          for (const pGeo of level0PartGeos) {
            const pc = {
              x: (pGeo.bounds.minX + pGeo.bounds.maxX) / 2,
              y: (pGeo.bounds.minY + pGeo.bounds.maxY) / 2,
            };
            if (isPointInPolygon(pc, clippedNominal)) {
              partInside = true;
              break;
            }
            for (const v of pGeo.polygon) {
              if (
                (v.x - linePt.x) * nx + (v.y - linePt.y) * ny > 0.5 &&
                isPointInPolygon(v, clippedNominal)
              ) {
                partInside = true;
                break;
              }
            }
            if (partInside) break;
          }
          if (partInside) continue;

          // Cắt đường chéo với khung biên tôn thực tế để tách đứt hoàn toàn 2 đầu
          const endpoints = clipInfiniteLineToBox(linePt, { x: ux, y: uy }, actualBox);
          if (!endpoints) continue;

          let pA = { x: round1(endpoints[0].x), y: round1(endpoints[0].y), edge: endpoints[0].edge };
          let pB = { x: round1(endpoints[1].x), y: round1(endpoints[1].y), edge: endpoints[1].edge };

          // Kiểm tra khe an toàn >= clearanceMm tới TẤT CẢ chi tiết (kể cả sau làm tròn 1 thập phân)
          let minD = minDistanceSegmentToParts(pA, pB, allPartGeos);
          if (minD < clearanceMm) {
            // Dịch nhẹ thêm 0.2 mm vào vùng trống nếu bị ảnh hưởng bởi làm tròn 1 thập phân
            const nudgedPt = { x: linePt.x + nx * 0.25, y: linePt.y + ny * 0.25 };
            const nudgedEnds = clipInfiniteLineToBox(nudgedPt, { x: ux, y: uy }, actualBox);
            if (!nudgedEnds) continue;
            pA = { x: round1(nudgedEnds[0].x), y: round1(nudgedEnds[0].y), edge: nudgedEnds[0].edge };
            pB = { x: round1(nudgedEnds[1].x), y: round1(nudgedEnds[1].y), edge: nudgedEnds[1].edge };
            minD = minDistanceSegmentToParts(pA, pB, allPartGeos);
            if (minD < clearanceMm) continue;
          }

          // Khóa kỹ thuật #1: Chiều cắt đi từ đầu X (trong/trái) lên đầu Y = actualYMax
          // tuyệt đối không bắt đầu tại Y > maxY (ngoài khổ tôn trên máy Bodor)
          let startPt = pA;
          let endPt = pB;
          if (pA.y > scanBounds.maxY + 0.05 && pB.y <= scanBounds.maxY + 0.05) {
            startPt = pB;
            endPt = pA;
          } else if (pB.y > scanBounds.maxY + 0.05 && pA.y <= scanBounds.maxY + 0.05) {
            startPt = pA;
            endPt = pB;
          } else if (pA.x > pB.x) {
            startPt = pB;
            endPt = pA;
          }

          if (!bestCand || nomArea > bestCand.areaMm2) {
            const xs = clippedNominal.map((p) => p.x);
            const ys = clippedNominal.map((p) => p.y);
            const bx1 = round1(Math.min(...xs));
            const bx2 = round1(Math.max(...xs));
            const by1 = round1(Math.min(...ys));
            const by2 = round1(Math.max(...ys));
            bestCand = {
              pocketId: pocket.id,
              startPt: { x: startPt.x, y: startPt.y, z: 0 },
              endPt: { x: endPt.x, y: endPt.y, z: 0 },
              points: clippedNominal.map((p) => ({ x: round1(p.x), y: round1(p.y) })),
              areaMm2: nomArea,
              areaM2: Number((nomArea / 1e6).toFixed(3)),
              minClearanceMm: Number(minD.toFixed(2)),
              width: round1(bx2 - bx1),
              height: round1(by2 - by1),
              bounds: { x1: bx1, y1: by1, x2: bx2, y2: by2 },
            };
          }
        }
      }
    }

    if (bestCand) {
      const id = `diag-${diagonalRemnants.length + 1}`;
      diagonalRemnants.push({
        id,
        kind: 'diagonal',
        ...bestCand,
        cutSegment: { from: bestCand.startPt, to: bestCand.endPt },
      });
      usedPocketIds.add(pocket.id);

      const contour = makeContourFromPoints([bestCand.startPt, bestCand.endPt], 'remnant_cut', {
        remnantId: id,
        remnantKind: 'diagonal',
        preserveDirection: true,
        touchesActualTop: bestCand.endPt.y > scanBounds.maxY + 0.05,
      });
      if (contour) diagonalContours.push(contour);
    }
  }

  return { diagonalRemnants, diagonalContours, usedPocketIds };
}

// ============================================================================
// DẠNG (1): KHOANH CHỮ NHẬT (KHÔNG PHÂN BIỆT TRỤC X/Y, CHỐNG CHUI GÓC LÕM MÍ)
// ============================================================================

function rectsOverlapArea(a, b) {
  const ox = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
  const oy = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
  if (ox <= 0.01 || oy <= 0.01) return 0;
  return ox * oy;
}

function isRectValidAgainstAll(rect, partGeos, clearanceMm, scanBounds, otherRects = []) {
  if (
    rect.x1 < scanBounds.minX - EPS ||
    rect.x2 > scanBounds.maxX + EPS ||
    rect.y1 < scanBounds.minY - EPS ||
    rect.y2 > scanBounds.maxY + EPS
  ) {
    return false;
  }
  if (rect.x2 - rect.x1 < 10 || rect.y2 - rect.y1 < 10) return false;
  for (const other of otherRects) {
    if (rectsOverlapArea(rect, other) > 0) return false;
  }
  return isRectClearOfParts(rect, partGeos, clearanceMm);
}

function refineRectEdges(rawRect, partGeos, clearanceMm, scanBounds, otherRects = []) {
  const safeTarget = clearanceMm + SAFETY_ROUND_BUFFER_MM;
  const rect = {
    x1: Math.max(scanBounds.minX, rawRect.x1),
    x2: Math.min(scanBounds.maxX, rawRect.x2),
    y1: Math.max(scanBounds.minY, rawRect.y1),
    y2: Math.min(scanBounds.maxY, rawRect.y2),
  };

  if (!isRectValidAgainstAll(rect, partGeos, safeTarget, scanBounds, otherRects)) {
    const cx = (rect.x1 + rect.x2) / 2;
    const cy = (rect.y1 + rect.y2) / 2;
    if (minDistancePointToParts({ x: cx, y: cy }, partGeos) < safeTarget) {
      return null;
    }
    let shrink = 1;
    while (shrink <= 20) {
      const test = {
        x1: rect.x1 + shrink,
        x2: rect.x2 - shrink,
        y1: rect.y1 + shrink,
        y2: rect.y2 - shrink,
      };
      if (isRectValidAgainstAll(test, partGeos, safeTarget, scanBounds, otherRects)) {
        rect.x1 = test.x1;
        rect.x2 = test.x2;
        rect.y1 = test.y1;
        rect.y2 = test.y2;
        break;
      }
      shrink += 1;
    }
    if (!isRectValidAgainstAll(rect, partGeos, safeTarget, scanBounds, otherRects)) {
      return null;
    }
  }

  const expandEdge = (edgeKey, limitVal) => {
    const startVal = rect[edgeKey];
    if (Math.abs(limitVal - startVal) < 0.05) return;

    const atLimit = { ...rect, [edgeKey]: limitVal };
    if (isRectValidAgainstAll(atLimit, partGeos, safeTarget, scanBounds, otherRects)) {
      rect[edgeKey] = limitVal;
      return;
    }

    let lo = 0;
    let hi = 1;
    for (let iter = 0; iter < 16; iter += 1) {
      const mid = (lo + hi) / 2;
      const val = startVal + (limitVal - startVal) * mid;
      const test = { ...rect, [edgeKey]: val };
      if (isRectValidAgainstAll(test, partGeos, safeTarget, scanBounds, otherRects)) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    rect[edgeKey] = startVal + (limitVal - startVal) * lo;
  };

  const maxExpandDist = 60;
  expandEdge('y2', Math.min(scanBounds.maxY, rect.y2 + maxExpandDist));
  expandEdge('y1', Math.max(scanBounds.minY, rect.y1 - maxExpandDist));
  expandEdge('x2', Math.min(scanBounds.maxX, rect.x2 + maxExpandDist));
  expandEdge('x1', Math.max(scanBounds.minX, rect.x1 - maxExpandDist));

  const rounded = {
    x1: Math.abs(rect.x1 - scanBounds.minX) <= 0.3 ? round1(scanBounds.minX) : round1(Math.ceil(rect.x1 * 10) / 10),
    x2: Math.abs(rect.x2 - scanBounds.maxX) <= 0.3 ? round1(scanBounds.maxX) : round1(Math.floor(rect.x2 * 10) / 10),
    y1: Math.abs(rect.y1 - scanBounds.minY) <= 0.3 ? round1(scanBounds.minY) : round1(Math.ceil(rect.y1 * 10) / 10),
    y2: Math.abs(rect.y2 - scanBounds.maxY) <= 0.3 ? round1(scanBounds.maxY) : round1(Math.floor(rect.y2 * 10) / 10),
  };

  let safetyGuard = 0;
  while (
    safetyGuard < 20 &&
    !isRectValidAgainstAll(rounded, partGeos, clearanceMm, scanBounds, otherRects)
  ) {
    if (rounded.x1 > scanBounds.minX + 0.2) rounded.x1 = round1(rounded.x1 + 0.1);
    if (rounded.x2 < scanBounds.maxX - 0.2) rounded.x2 = round1(rounded.x2 - 0.1);
    if (rounded.y1 > scanBounds.minY + 0.2) rounded.y1 = round1(rounded.y1 + 0.1);
    if (rounded.y2 < scanBounds.maxY - 0.2) rounded.y2 = round1(rounded.y2 - 0.1);
    safetyGuard += 1;
  }

  if (!isRectValidAgainstAll(rounded, partGeos, clearanceMm, scanBounds, otherRects)) {
    return null;
  }

  return rounded;
}

function enrichRectMetadata(rect, id, scanBounds, partGeos) {
  const width = round1(rect.x2 - rect.x1);
  const height = round1(rect.y2 - rect.y1);
  const areaMm2 = width * height;
  const minClearanceMm = Number(minDistanceRectToParts(rect, partGeos).toFixed(2));
  return {
    id,
    kind: 'rectangle',
    x1: round1(rect.x1),
    y1: round1(rect.y1),
    x2: round1(rect.x2),
    y2: round1(rect.y2),
    width,
    height,
    areaMm2,
    areaM2: Number((areaMm2 / 1e6).toFixed(3)),
    minClearanceMm,
    touchesLeft: rect.x1 <= scanBounds.minX + 0.5,
    touchesRight: rect.x2 >= scanBounds.maxX - 0.5,
    touchesBottom: rect.y1 <= scanBounds.minY + 0.5,
    touchesTop: rect.y2 >= scanBounds.maxY - 0.5,
  };
}

/**
 * Khóa chỉnh sửa 1 cạnh ('x1' | 'x2' | 'y1' | 'y2') của khung chữ nhật tôn thừa từ thao tác kéo thả 2D.
 */
export function clampRemnantRectEdge(
  currentRect,
  edgeKey,
  targetValue,
  validation,
  options = {},
) {
  if (!currentRect || !validation) return currentRect;
  const clearanceMm = Math.max(
    CNC_GUARDRAILS.MIN_REMNANT_GAP_MM,
    Number(options.clearanceMm) || CNC_GUARDRAILS.REMNANT_DEFAULTS.CLEARANCE_MM,
  );
  const scanBounds = options.scanBounds ?? resolveScanBounds(validation, options);
  const partGeos =
    Array.isArray(options.partGeos) && options.partGeos.length === (validation.parts?.length ?? 0)
      ? options.partGeos
      : buildPartGeometries(validation.parts);
  const otherRects = (options.otherRects || []).filter((r) => r.id !== currentRect.id);
  const minSpan = Math.max(20, Number(options.minSpanMm) || 40);

  let clampedTarget = targetValue;
  if (edgeKey === 'x1') {
    clampedTarget = Math.max(scanBounds.minX, Math.min(currentRect.x2 - minSpan, targetValue));
  } else if (edgeKey === 'x2') {
    clampedTarget = Math.min(scanBounds.maxX, Math.max(currentRect.x1 + minSpan, targetValue));
  } else if (edgeKey === 'y1') {
    clampedTarget = Math.max(scanBounds.minY, Math.min(currentRect.y2 - minSpan, targetValue));
  } else if (edgeKey === 'y2') {
    clampedTarget = Math.min(scanBounds.maxY, Math.max(currentRect.y1 + minSpan, targetValue));
  } else {
    return currentRect;
  }

  clampedTarget = round1(clampedTarget);

  const directCandidate = { ...currentRect, [edgeKey]: clampedTarget };
  if (isRectValidAgainstAll(directCandidate, partGeos, clearanceMm, scanBounds, otherRects)) {
    return enrichRectMetadata(directCandidate, currentRect.id, scanBounds, partGeos);
  }

  const startVal = currentRect[edgeKey];
  let lo = 0;
  let hi = 1;
  for (let iter = 0; iter < 18; iter += 1) {
    const mid = (lo + hi) / 2;
    const val = round1(startVal + (clampedTarget - startVal) * mid);
    const test = { ...currentRect, [edgeKey]: val };
    if (isRectValidAgainstAll(test, partGeos, clearanceMm, scanBounds, otherRects)) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const bestVal = round1(startVal + (clampedTarget - startVal) * lo);
  const finalCandidate = { ...currentRect, [edgeKey]: bestVal };
  if (!isRectValidAgainstAll(finalCandidate, partGeos, clearanceMm, scanBounds, otherRects)) {
    return currentRect;
  }

  return enrichRectMetadata(finalCandidate, currentRect.id, scanBounds, partGeos);
}

function isPointOutsideNominalBounds(pt, scanBounds) {
  return (
    pt.y > scanBounds.maxY + 0.05 ||
    pt.y < scanBounds.minY - 0.05 ||
    pt.x < scanBounds.minX - 0.05
  );
}

/**
 * Sinh đường cắt ngăn bên trong (cấm cắt đè 4 biên ngoài) và đường chia đoạn <= maxSegmentLengthMm
 * cho 1 khung chữ nhật tôn thừa. Áp dụng Khóa kỹ thuật #1: luôn cắt từ trong ra biên ngoài
 * (preserveDirection: true khi có đầu chạm biên thực lố khổ chuẩn).
 */
function buildRectCutContours(rect, scanBounds, maxSegmentLengthMm) {
  const contours = [];
  const splitLines = [];

  const yTopExt = rect.touchesTop ? scanBounds.actualYMax : rect.y2;
  const yBotExt = rect.touchesBottom ? scanBounds.actualYMin : rect.y1;
  const xLeftExt = rect.touchesLeft ? scanBounds.actualXMin : rect.x1;
  const xRightExt = rect.x2;

  const edges = [];
  if (!rect.touchesLeft) {
    edges.push({
      key: 'left',
      a: { x: rect.x1, y: yBotExt },
      b: { x: rect.x1, y: yTopExt },
    });
  }
  if (!rect.touchesBottom) {
    edges.push({
      key: 'bottom',
      a: { x: xLeftExt, y: rect.y1 },
      b: { x: xRightExt, y: rect.y1 },
    });
  }
  if (!rect.touchesRight) {
    edges.push({
      key: 'right',
      a: { x: rect.x2, y: yBotExt },
      b: { x: rect.x2, y: yTopExt },
    });
  }
  if (!rect.touchesTop) {
    edges.push({
      key: 'top',
      a: { x: xLeftExt, y: rect.y2 },
      b: { x: xRightExt, y: rect.y2 },
    });
  }

  // Ghép các cạnh ngăn chạm góc nhau thành chuỗi polyline liên tục
  const remaining = edges.map((e) => ({ ...e }));
  const chains = [];
  while (remaining.length > 0) {
    const first = remaining.shift();
    const pts = [first.a, first.b];
    let extended = true;
    while (extended) {
      extended = false;
      for (let i = 0; i < remaining.length; i += 1) {
        const e = remaining[i];
        const head = pts[0];
        const tail = pts[pts.length - 1];
        if (dist2D(tail, e.a) < 0.5) {
          pts.push(e.b);
          remaining.splice(i, 1);
          extended = true;
          break;
        }
        if (dist2D(tail, e.b) < 0.5) {
          pts.push(e.a);
          remaining.splice(i, 1);
          extended = true;
          break;
        }
        if (dist2D(head, e.b) < 0.5) {
          pts.unshift(e.a);
          remaining.splice(i, 1);
          extended = true;
          break;
        }
        if (dist2D(head, e.a) < 0.5) {
          pts.unshift(e.b);
          remaining.splice(i, 1);
          extended = true;
          break;
        }
      }
    }
    chains.push(pts);
  }

  for (const rawPts of chains) {
    const firstOut = isPointOutsideNominalBounds(rawPts[0], scanBounds);
    const lastOut = isPointOutsideNominalBounds(rawPts[rawPts.length - 1], scanBounds);

    // Khóa kỹ thuật #1: nếu chuỗi chữ U chạm biên ngoài (Y > maxY) ở CẢ 2 đầu -> tách đôi tại 1 góc trong tấm
    // để cả 2 nét đều đục mồi bên trong tấm và cắt hướng ra biên ngoài!
    if (firstOut && lastOut && rawPts.length >= 3) {
      const splitIdx = 1; // Góc nội bộ đầu tiên nằm trong khổ tôn
      const leg1 = [...rawPts.slice(0, splitIdx + 1)].reverse(); // từ góc trong -> đầu 0 (ra ngoài)
      const leg2 = rawPts.slice(splitIdx); // từ góc trong -> đầu cuối (ra ngoài)
      for (const leg of [leg1, leg2]) {
        const c = makeContourFromPoints(leg, 'remnant_cut', {
          remnantId: rect.id,
          remnantKind: 'rectangle',
          preserveDirection: true,
        });
        if (c) contours.push(c);
      }
      continue;
    }

    let pts = rawPts;
    let preserveDirection = false;

    if (firstOut && !lastOut) {
      pts = [...pts].reverse();
      preserveDirection = true;
    } else if (!firstOut && lastOut) {
      preserveDirection = true;
    } else if (firstOut && lastOut) {
      if (pts[0].y > pts[pts.length - 1].y) {
        pts = [...pts].reverse();
      }
      preserveDirection = true;
    }

    const c = makeContourFromPoints(pts, 'remnant_cut', {
      remnantId: rect.id,
      remnantKind: 'rectangle',
      preserveDirection,
    });
    if (c) contours.push(c);
  }

  // Chia đoạn nếu cạnh dài > maxSegmentLengthMm (mặc định 3000 mm)
  const segmentedRects = [];
  const xPieces = rect.width > maxSegmentLengthMm ? Math.ceil(rect.width / maxSegmentLengthMm) : 1;
  const yPieces = rect.height > maxSegmentLengthMm ? Math.ceil(rect.height / maxSegmentLengthMm) : 1;

  const xStops = [];
  for (let i = 0; i <= xPieces; i += 1) {
    xStops.push(round1(rect.x1 + (rect.width * i) / xPieces));
  }
  const yStops = [];
  for (let j = 0; j <= yPieces; j += 1) {
    yStops.push(round1(rect.y1 + (rect.height * j) / yPieces));
  }

  for (let i = 1; i < xPieces; i += 1) {
    const sx = xStops[i];
    const from = { x: sx, y: yBotExt, z: 0 };
    const to = { x: sx, y: yTopExt, z: 0 };
    splitLines.push({ from, to });
    const sc = makeContourFromPoints([from, to], 'remnant_split', {
      remnantId: rect.id,
      preserveDirection: rect.touchesTop || rect.touchesBottom,
    });
    if (sc) contours.push(sc);
  }

  for (let j = 1; j < yPieces; j += 1) {
    const sy = yStops[j];
    const from = { x: xLeftExt, y: sy, z: 0 };
    const to = { x: xRightExt, y: sy, z: 0 };
    splitLines.push({ from, to });
    const sc = makeContourFromPoints([from, to], 'remnant_split', {
      remnantId: rect.id,
      preserveDirection: rect.touchesLeft,
    });
    if (sc) contours.push(sc);
  }

  for (let i = 0; i < xPieces; i += 1) {
    for (let j = 0; j < yPieces; j += 1) {
      segmentedRects.push({
        x1: xStops[i],
        x2: xStops[i + 1],
        y1: yStops[j],
        y2: yStops[j + 1],
      });
    }
  }

  return { contours, splitLines, segmentedRects };
}

function detectRectangleRemnants(
  outerMap,
  pockets,
  usedMask,
  allPartGeos,
  scanBounds,
  options,
) {
  const { clearanceMm, minShortMm, minLongMm, maxSegmentLengthMm, customRects } = options;
  const rects = [];
  const segmentedRects = [];
  const splitLines = [];
  const rectContours = [];

  if (Array.isArray(customRects) && customRects.length > 0) {
    for (let i = 0; i < customRects.length; i += 1) {
      const cr = customRects[i];
      const box = {
        x1: Math.max(scanBounds.minX, Math.min(scanBounds.maxX, Number(cr.x1) || 0)),
        x2: Math.max(scanBounds.minX, Math.min(scanBounds.maxX, Number(cr.x2) || 0)),
        y1: Math.max(scanBounds.minY, Math.min(scanBounds.maxY, Number(cr.y1) || 0)),
        y2: Math.max(scanBounds.minY, Math.min(scanBounds.maxY, Number(cr.y2) || 0)),
      };
      if (box.x2 - box.x1 < 20 || box.y2 - box.y1 < 20) continue;
      if (!isRectValidAgainstAll(box, allPartGeos, clearanceMm, scanBounds, rects)) continue;
      const enriched = enrichRectMetadata(box, cr.id || `rect-${i + 1}`, scanBounds, allPartGeos);
      rects.push(enriched);
    }
  } else {
    const localUsed = new Uint8Array(usedMask);
    const { cols, rows, cellMm, openedSafe } = outerMap;

    // Tạo bảng tra túi chứa từng ô để chặn chui góc lõm mí (Phương án A trên 304.CNC)
    const cellPocketArea = new Float64Array(cols * rows);
    for (const p of pockets) {
      for (let i = 0; i < p.cells.length; i += 1) {
        cellPocketArea[p.cells[i]] = p.areaMm2;
      }
    }

    const minShortStrictCells = Math.ceil(minShortMm / cellMm);

    const markCandidateBox = (box) => {
      for (let r = box.r1; r < box.r2; r += 1) {
        for (let c = box.c1; c < box.c2; c += 1) {
          localUsed[r * cols + c] = 1;
        }
      }
    };

    for (let iter = 0; iter < 12; iter += 1) {
      const cand = findLargestRectOnBinaryGrid(
        openedSafe,
        localUsed,
        cols,
        rows,
        cellMm,
        scanBounds.minX,
        scanBounds.minY,
        scanBounds.maxX,
        scanBounds.maxY,
        minShortMm,
        minLongMm,
      );
      if (!cand) break;

      const refined = refineRectEdges(cand, allPartGeos, clearanceMm, scanBounds, rects);
      if (!refined) {
        markCandidateBox(cand);
        continue;
      }

      const w = round1(refined.x2 - refined.x1);
      const h = round1(refined.y2 - refined.y1);
      const shortEdge = Math.min(w, h);
      const longEdge = Math.max(w, h);
      if (shortEdge < minShortMm - 0.5 || longEdge < minLongMm - 0.5) {
        // Nếu bị loại do 1 phần cột/hàng quá nông (như phần trên Phôi #1 của 541.CNC cao 95.9 mm < 100 mm
        // nằm kề phần trên Phôi #2..#5 cao 115.9 mm >= 100 mm), CHỈ đánh dấu các cột/hàng thực sự nông
        // để lượt sau vẫn thu hồi được mảng sâu hơn đạt chuẩn!
        let markedAny = false;
        if (shortEdge < minShortMm - 0.5 && h <= w) {
          for (let c = cand.c1; c < cand.c2; c += 1) {
            let rLo = cand.r1;
            while (rLo > 0 && openedSafe[(rLo - 1) * cols + c] && !localUsed[(rLo - 1) * cols + c]) {
              rLo -= 1;
            }
            let rHi = cand.r2;
            while (rHi < rows && openedSafe[rHi * cols + c] && !localUsed[rHi * cols + c]) {
              rHi += 1;
            }
            if (rHi - rLo < minShortStrictCells) {
              for (let r = cand.r1; r < cand.r2; r += 1) {
                localUsed[r * cols + c] = 1;
              }
              markedAny = true;
            }
          }
        } else if (shortEdge < minShortMm - 0.5 && w < h) {
          for (let r = cand.r1; r < cand.r2; r += 1) {
            let cLo = cand.c1;
            while (cLo > 0 && openedSafe[r * cols + (cLo - 1)] && !localUsed[r * cols + (cLo - 1)]) {
              cLo -= 1;
            }
            let cHi = cand.c2;
            while (cHi < cols && openedSafe[r * cols + cHi] && !localUsed[r * cols + cHi]) {
              cHi += 1;
            }
            if (cHi - cLo < minShortStrictCells) {
              for (let c = cand.c1; c < cand.c2; c += 1) {
                localUsed[r * cols + c] = 1;
              }
              markedAny = true;
            }
          }
        }
        if (!markedAny) {
          markCandidateBox(cand);
        }
        continue;
      }

      // Phương án A — Chống chui góc lõm mí trên túi cong/vát lớn (ví dụ 304.CNC):
      // Nếu hình chữ nhật quá mảnh (< 130 mm) nằm trong 1 túi lớn (>= 0.15 m²) nhưng chỉ thu hồi < 40% túi
      // thì bỏ qua để cả túi cong được xẻ đôi bảo toàn Khung chữ L gọn sạch.
      const centerCol = Math.min(cols - 1, Math.max(0, Math.floor(((refined.x1 + refined.x2) / 2 - scanBounds.minX) / cellMm)));
      const centerRow = Math.min(rows - 1, Math.max(0, Math.floor(((refined.y1 + refined.y2) / 2 - scanBounds.minY) / cellMm)));
      const hostPocketArea = cellPocketArea[centerRow * cols + centerCol] || 0;
      const rectArea = w * h;
      if (shortEdge < 130 && hostPocketArea >= 150_000 && rectArea / hostPocketArea < 0.4) {
        markCandidateBox(cand);
        continue;
      }

      markCandidateBox(cand);

      const enriched = enrichRectMetadata(
        refined,
        `rect-${rects.length + 1}`,
        scanBounds,
        allPartGeos,
      );
      rects.push(enriched);

      // Đánh dấu vùng chữ nhật đã chọn lên cả localUsed lẫn usedMask chung (thêm lề 1 ô)
      const c1 = Math.max(0, Math.floor((enriched.x1 - scanBounds.minX) / cellMm) - 1);
      const c2 = Math.min(cols - 1, Math.ceil((enriched.x2 - scanBounds.minX) / cellMm) + 1);
      const r1 = Math.max(0, Math.floor((enriched.y1 - scanBounds.minY) / cellMm) - 1);
      const r2 = Math.min(rows - 1, Math.ceil((enriched.y2 - scanBounds.minY) / cellMm) + 1);
      for (let r = r1; r <= r2; r += 1) {
        for (let c = c1; c <= c2; c += 1) {
          localUsed[r * cols + c] = 1;
          usedMask[r * cols + c] = 1;
        }
      }
    }
  }

  // Nếu là customRects, đánh dấu lên usedMask chung
  if (Array.isArray(customRects) && customRects.length > 0) {
    const { cols, rows, cellMm } = outerMap;
    for (const rct of rects) {
      const c1 = Math.max(0, Math.floor((rct.x1 - scanBounds.minX) / cellMm) - 1);
      const c2 = Math.min(cols - 1, Math.ceil((rct.x2 - scanBounds.minX) / cellMm) + 1);
      const r1 = Math.max(0, Math.floor((rct.y1 - scanBounds.minY) / cellMm) - 1);
      const r2 = Math.min(rows - 1, Math.ceil((rct.y2 - scanBounds.minY) / cellMm) + 1);
      for (let r = r1; r <= r2; r += 1) {
        for (let c = c1; c <= c2; c += 1) {
          usedMask[r * cols + c] = 1;
        }
      }
    }
  }

  for (const rct of rects) {
    const built = buildRectCutContours(rct, scanBounds, maxSegmentLengthMm);
    rectContours.push(...built.contours);
    splitLines.push(...built.splitLines);
    segmentedRects.push(...built.segmentedRects);
  }

  return { rects, segmentedRects, splitLines, rectContours };
}

// ============================================================================
// KHOANH BÁM BIÊN SẠCH (HÌNH THANG VUÔNG / ĐA GIÁC LỒI 1-2 ĐOẠN, KHÔNG RĂNG CƯA)
// VÀ KHỬ TRÙNG BIÊN CHUNG GIỮ NGUYÊN ĐOẠN NỐI THỪA
// ============================================================================

function computePointsBounds(points) {
  let x1 = Number.POSITIVE_INFINITY;
  let x2 = Number.NEGATIVE_INFINITY;
  let y1 = Number.POSITIVE_INFINITY;
  let y2 = Number.NEGATIVE_INFINITY;
  for (const p of points) {
    if (p.x < x1) x1 = p.x;
    if (p.x > x2) x2 = p.x;
    if (p.y < y1) y1 = p.y;
    if (p.y > y2) y2 = p.y;
  }
  return { x1: round1(x1), x2: round1(x2), y1: round1(y1), y2: round1(y2) };
}

function polygonsRoughOverlap(ptsA, boundsA, ptsB, boundsB) {
  if (
    boundsA.x2 <= boundsB.x1 + 0.5 ||
    boundsB.x2 <= boundsA.x1 + 0.5 ||
    boundsA.y2 <= boundsB.y1 + 0.5 ||
    boundsB.y2 <= boundsA.y1 + 0.5
  ) {
    return false;
  }

  // Kiểm tra 2 cạnh thực sự cắt xuyên nhau (không chỉ chạm chung biên) — xử lý chuẩn đa giác không lồi
  const strictlyCross = (a1, a2, b1, b2) => {
    const d1 = cross2D(b2.x - b1.x, b2.y - b1.y, a1.x - b1.x, a1.y - b1.y);
    const d2 = cross2D(b2.x - b1.x, b2.y - b1.y, a2.x - b1.x, a2.y - b1.y);
    const d3 = cross2D(a2.x - a1.x, a2.y - a1.y, b1.x - a1.x, b1.y - a1.y);
    const d4 = cross2D(a2.x - a1.x, a2.y - a1.y, b2.x - a1.x, b2.y - a1.y);
    return (
      ((d1 > 0.5 && d2 < -0.5) || (d1 < -0.5 && d2 > 0.5)) &&
      ((d3 > 0.5 && d4 < -0.5) || (d3 < -0.5 && d4 > 0.5))
    );
  };
  for (let i = 0; i < ptsA.length; i += 1) {
    const a1 = ptsA[i];
    const a2 = ptsA[(i + 1) % ptsA.length];
    for (let j = 0; j < ptsB.length; j += 1) {
      const b1 = ptsB[j];
      const b2 = ptsB[(j + 1) % ptsB.length];
      if (strictlyCross(a1, a2, b1, b2)) return true;
    }
  }

  // Lấy mẫu các đỉnh & điểm giữa cạnh của A trong B và ngược lại (thu nhẹ vào lòng đa giác tránh chạm biên hợp lệ)
  const checkInside = (poly1, poly2) => {
    const cx = poly1.reduce((s, p) => s + p.x, 0) / poly1.length;
    const cy = poly1.reduce((s, p) => s + p.y, 0) / poly1.length;
    if (isPointInPolygon({ x: cx, y: cy }, poly1) && isPointInPolygon({ x: cx, y: cy }, poly2)) {
      return true;
    }
    for (let i = 0; i < poly1.length; i += 1) {
      const p = poly1[i];
      const q = poly1[(i + 1) % poly1.length];
      const mid = { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
      const ex = q.x - p.x;
      const ey = q.y - p.y;
      const eLen = Math.hypot(ex, ey);
      if (eLen >= 2) {
        const nx = -ey / eLen;
        const ny = ex / eLen;
        for (const sign of [1, -1]) {
          const probe = { x: mid.x + nx * sign * 2, y: mid.y + ny * sign * 2 };
          if (isPointInPolygon(probe, poly1) && isPointInPolygon(probe, poly2)) {
            return true;
          }
        }
      }
      for (const probe of [p, mid]) {
        const dx = cx - probe.x;
        const dy = cy - probe.y;
        const l = Math.hypot(dx, dy);
        if (l < 1) continue;
        const shrunk = { x: probe.x + (dx / l) * 2, y: probe.y + (dy / l) * 2 };
        if (isPointInPolygon(shrunk, poly1) && isPointInPolygon(shrunk, poly2)) return true;
      }
    }
    return false;
  };
  return checkInside(ptsA, ptsB) || checkInside(ptsB, ptsA);
}

function isExtendedPolygonClean(polyPoints, polyBounds, allPartGeos, otherPolygons, clearanceMm) {
  // 1. Mọi đoạn biên của đa giác phải cách mọi chi tiết >= clearanceMm
  let minD = Number.POSITIVE_INFINITY;
  for (let i = 0; i < polyPoints.length; i += 1) {
    const a = polyPoints[i];
    const b = polyPoints[(i + 1) % polyPoints.length];
    const d = minDistanceSegmentToParts(a, b, allPartGeos);
    if (d < clearanceMm - 1e-4) return { ok: false, minClearanceMm: d };
    if (d < minD) minD = d;
  }

  // 2. Không bao chứa bất kỳ chi tiết nào bên trong
  for (const pg of allPartGeos) {
    if (
      pg.bounds.maxX < polyBounds.x1 ||
      pg.bounds.minX > polyBounds.x2 ||
      pg.bounds.maxY < polyBounds.y1 ||
      pg.bounds.minY > polyBounds.y2
    ) {
      continue;
    }
    const center = {
      x: (pg.bounds.minX + pg.bounds.maxX) / 2,
      y: (pg.bounds.minY + pg.bounds.maxY) / 2,
    };
    if (isPointInPolygon(center, polyPoints)) return { ok: false, minClearanceMm: 0 };
    for (const v of pg.polygon) {
      if (isPointInPolygon(v, polyPoints)) return { ok: false, minClearanceMm: 0 };
    }
  }

  // 3. Không chồng lấn mảng tôn thừa khác
  for (const other of otherPolygons) {
    if (polygonsRoughOverlap(polyPoints, polyBounds, other.points, other.bounds)) {
      return { ok: false, minClearanceMm: 0 };
    }
  }

  return { ok: true, minClearanceMm: Number(minD.toFixed(2)) };
}

/**
 * Tính tọa độ X đại diện của phần đoạn vát nằm trong dải [y1, y2] để không bỏ sót
 * các cạnh vát dài kéo vượt quá y2 (như cạnh vát #8 trên 280.CNC).
 */
function getSegmentBandXStats(seg, y1, y2) {
  const dy = seg.to.y - seg.from.y;
  if (Math.abs(dy) < 1e-6) {
    return {
      minX: Math.min(seg.from.x, seg.to.x),
      maxX: Math.max(seg.from.x, seg.to.x),
      midX: (seg.from.x + seg.to.x) / 2,
    };
  }
  const sMinY = Math.min(seg.from.y, seg.to.y);
  const sMaxY = Math.max(seg.from.y, seg.to.y);
  const loY = Math.max(y1, sMinY);
  const hiY = Math.min(y2, sMaxY);
  if (hiY < loY - 1e-3) {
    return {
      minX: Math.min(seg.from.x, seg.to.x),
      maxX: Math.max(seg.from.x, seg.to.x),
      midX: (seg.from.x + seg.to.x) / 2,
    };
  }
  const xLo = seg.from.x + ((loY - seg.from.y) / dy) * (seg.to.x - seg.from.x);
  const xHi = seg.from.x + ((hiY - seg.from.y) / dy) * (seg.to.x - seg.from.x);
  return {
    minX: Math.min(xLo, xHi),
    maxX: Math.max(xLo, xHi),
    midX: (xLo + xHi) / 2,
  };
}

/**
 * Thử mở rộng 1 cạnh ('left' | 'right') của hình chữ nhật thành hình thang vuông sạch
 * khi tiếp giáp cạnh vát/nghiêng của phôi:
 * - Hỗ trợ khép dải mỏng <= 12 mm tới mảng tôn thừa kề (641.CNC).
 * - Hỗ trợ mở rộng góc nhọn biên Dưới giữa tấm, tự nâng đáy lên Y = partsMinY (4.0 mm)
 *   để giữ liền thanh viền Dưới Khung chữ L và đẩy trần lên tối đa theo cạnh đứng đối diện (280.CNC).
 * - Hỗ trợ chế độ isCornerSeed cho mảng góc bám cạnh vát >= 0.12 m² (góc dưới-trái 288.CNC).
 */
function tryExtendRectHorizontally(
  rect,
  side,
  level0PartGeos,
  allPartGeos,
  otherPolygons,
  scanBounds,
  clearanceMm,
  extOptions = {},
) {
  const isLeft = side === 'left';
  if (isLeft && rect.touchesLeft) return null;
  if (!isLeft && rect.touchesRight) return null;

  const isCornerSeed = Boolean(extOptions.isCornerSeed);
  const minShortMm = extOptions.minShortMm ?? CNC_GUARDRAILS.REMNANT_DEFAULTS.MIN_SHORT_EDGE_MM;
  const minLongMm = extOptions.minLongMm ?? CNC_GUARDRAILS.REMNANT_DEFAULTS.MIN_LONG_EDGE_MM;

  const y1 = rect.y1;
  const y2 = rect.y2;
  const height = y2 - y1;
  if (height < Math.max(100, minShortMm)) return null;

  const edgeX = isLeft ? rect.x1 : rect.x2;
  const searchMinX = isLeft ? Math.max(scanBounds.minX, edgeX - 850) : edgeX - 25;
  const searchMaxX = isLeft ? edgeX + 25 : Math.min(scanBounds.maxX, edgeX + 850);

  // Tìm các đoạn G01 vát nghiêng (>= 180 mm, góc 12°-78°) của phôi Cấp 0 nằm kề cạnh mở
  const bevelSegs = [];
  for (const pg of level0PartGeos) {
    if (
      pg.bounds.maxX < searchMinX - 20 ||
      pg.bounds.minX > searchMaxX + 20 ||
      pg.bounds.maxY < y1 - 40 ||
      pg.bounds.minY > y2 + 260
    ) {
      continue;
    }
    for (const seg of pg.contour?.segments || []) {
      if (seg.type !== 'G01') continue;
      const dx = seg.to.x - seg.from.x;
      const dy = seg.to.y - seg.from.y;
      const len = Math.hypot(dx, dy);
      if (len < 180) continue;
      const angleDeg = (Math.atan2(Math.abs(dy), Math.abs(dx)) * 180) / Math.PI;
      if (angleDeg < 12 || angleDeg > 78) continue;

      const sMinY = Math.min(seg.from.y, seg.to.y);
      const sMaxY = Math.max(seg.from.y, seg.to.y);
      const overlapY = Math.min(y2, sMaxY) - Math.max(y1, sMinY);
      if (overlapY < Math.min(140, height * 0.45)) continue;

      const bandX = getSegmentBandXStats(seg, y1, y2);
      if (isLeft && bandX.midX > edgeX + 18) continue;
      if (!isLeft && bandX.midX < edgeX - 18) continue;
      bevelSegs.push({ seg, partGeo: pg, dx, dy, len });
    }
  }

  if (bevelSegs.length === 0) return null;

  // Xây danh sách các dải Y ứng viên:
  // 1) Giữ nguyên [y1, y2]
  // 2) Khép khe dải mỏng <= 12 mm tới mảng tôn thừa kề (641.CNC)
  // 3) Nếu chạm biên Dưới nhưng nằm giữa tấm (!touchesLeft && !touchesRight, như 280.CNC):
  //    dừng đáy ở Y = partsMinY (4.0 mm) giữ liền thanh viền Dưới + thử đẩy trần yTop lên tối đa
  const isMiddleBottom = rect.touchesBottom && !rect.touchesLeft && !rect.touchesRight;
  const yBandCandidates = [];
  if (!isMiddleBottom) {
    yBandCandidates.push({ yBot: y1, yTop: y2, preserveBottomFrame: false, verticalGrow: false });
  } else {
    const safeBotY = round1(Math.max(4.0, scanBounds.partsMinY));
    yBandCandidates.push({ yBot: safeBotY, yTop: y2, preserveBottomFrame: true, verticalGrow: false });

    // Thử đẩy trần yTop lên cao hơn y2 dọc theo cạnh đứng đối diện (như Y=396 trên 280.CNC)
    const oppX = isLeft ? rect.x2 : rect.x1;
    let maxValidYTop = y2;
    const maxProbeY = Math.min(scanBounds.maxY - clearanceMm, y2 + 260);
    for (let yp = round1(y2 + 10); yp <= maxProbeY; yp = round1(yp + 10)) {
      const oppClear = minDistanceSegmentToParts(
        { x: oppX, y: safeBotY },
        { x: oppX, y: yp },
        allPartGeos,
      );
      if (oppClear < clearanceMm) break;
      maxValidYTop = yp;
    }
    if (maxValidYTop > y2) {
      // Tinh chỉnh thêm từng 2 mm để sát đỉnh cạnh đứng nhất nhưng vẫn >= clearanceMm
      for (let yp = round1(maxValidYTop + 2); yp <= maxProbeY; yp = round1(yp + 2)) {
        const oppClear = minDistanceSegmentToParts(
          { x: oppX, y: safeBotY },
          { x: oppX, y: yp },
          allPartGeos,
        );
        if (oppClear < clearanceMm) break;
        maxValidYTop = yp;
      }
      // Lấy 4 mốc ứng viên dọc từ y2 lên maxValidYTop (ưu tiên trần cao nhất hợp lệ)
      const stepCount = 4;
      for (let k = 1; k <= stepCount; k += 1) {
        const yt = round1(y2 + ((maxValidYTop - y2) * k) / stepCount);
        if (yt > y2 + 8) {
          yBandCandidates.push({
            yBot: safeBotY,
            yTop: yt,
            preserveBottomFrame: true,
            verticalGrow: true,
          });
        }
      }
    }
    // Giữ thêm ứng viên y1 gốc chỉ làm dự phòng nếu preserveBottomFrame không khả thi
    yBandCandidates.push({ yBot: y1, yTop: y2, preserveBottomFrame: false, verticalGrow: false });
  }

  if (!rect.touchesTop) {
    for (const op of otherPolygons) {
      const ob = op.bounds;
      if (!ob) continue;
      const gap = ob.y1 - y2;
      if (gap > 0.05 && gap <= 12) {
        const xOv = Math.min(rect.x2, ob.x2) - Math.max(rect.x1, ob.x1);
        if (xOv >= 100) {
          yBandCandidates.push({
            yBot: y1,
            yTop: round1(ob.y1),
            preserveBottomFrame: false,
            verticalGrow: false,
          });
          break;
        }
      }
    }
  }
  if (!rect.touchesBottom) {
    for (const op of otherPolygons) {
      const ob = op.bounds;
      if (!ob) continue;
      const gap = y1 - ob.y2;
      if (gap > 0.05 && gap <= 12) {
        const xOv = Math.min(rect.x2, ob.x2) - Math.max(rect.x1, ob.x1);
        if (xOv >= 100) {
          yBandCandidates.push({
            yBot: round1(ob.y2),
            yTop: y2,
            preserveBottomFrame: false,
            verticalGrow: false,
          });
          break;
        }
      }
    }
  }

  let best = null;

  for (const band of yBandCandidates) {
    const { yBot, yTop, preserveBottomFrame, verticalGrow } = band;
    const yTopExt = rect.touchesTop ? scanBounds.actualYMax : yTop;
    const yBotExt = rect.touchesBottom && !preserveBottomFrame ? scanBounds.actualYMin : yBot;
    const isVertSnapped = !preserveBottomFrame && (yBot !== y1 || yTop !== y2);
    const candidates = [];

    for (const { seg, partGeo, dx, dy, len } of bevelSegs) {
      // 1. Ứng viên A: Đường thẳng song song đoạn vát dịch ra ngoài clearance + 0.12 mm
      const ux = dx / len;
      const uy = dy / len;
      let nx = -uy;
      let ny = ux;
      if ((isLeft && nx < 0) || (!isLeft && nx > 0)) {
        nx = -nx;
        ny = -ny;
      }

      const offset = clearanceMm + 0.12;
      const q = { x: seg.from.x + nx * offset, y: seg.from.y + ny * offset };
      if (Math.abs(dy) > 1e-6) {
        const xBot = round1(q.x + ((yBot - q.y) / dy) * dx);
        const xTop = round1(q.x + ((yTop - q.y) / dy) * dx);
        candidates.push({ xBot, xTop, partGeo });
      }

      // 2. Ứng viên B: Tiếp tuyến bao lồi ngoài 1 đoạn (tránh chạm góc bẻ đứng ở đầu phôi như Part #7 trên 641.CNC)
      const calcExtremeXInBand = (bandY1, bandY2) => {
        let ext = isLeft ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
        for (const v of partGeo.polygon) {
          if (v.y >= bandY1 && v.y <= bandY2) {
            if (isLeft ? v.x > ext : v.x < ext) ext = v.x;
          }
        }
        for (const yProbe of [bandY1, bandY2]) {
          const ivs = horizontalLinePolygonXIntervals(yProbe, partGeo.polygon, partGeo.bounds);
          for (const [a, b] of ivs) {
            if (isLeft) ext = Math.max(ext, b);
            else ext = Math.min(ext, a);
          }
        }
        return Number.isFinite(ext) ? ext : null;
      };

      const extBot = calcExtremeXInBand(yBot - 8, yBot + 40);
      const extTop = calcExtremeXInBand(yTop - 70, yTop + 12);
      if (extBot !== null && extTop !== null) {
        const pad = clearanceMm + 0.3;
        const xBot = round1(isLeft ? extBot + pad : extBot - pad);
        const xTop = round1(isLeft ? extTop + pad : extTop - pad);
        candidates.push({ xBot, xTop, partGeo });
      }
    }

    // Cho phép đỉnh chạm mép đã khép dải mỏng, góc seed hoặc khi nâng trần lùi vào trong
    // miễn vẫn giữ chiều rộng >= minShortMm (100 mm)
    const backAllowance = verticalGrow
      ? Math.max(25, rect.width - minShortMm)
      : isCornerSeed
        ? 45
        : isVertSnapped
          ? 25
          : 0;

    for (const cand of candidates) {
      const xBot = isLeft
        ? Math.max(scanBounds.minX, Math.min(edgeX + backAllowance, cand.xBot))
        : Math.min(scanBounds.maxX, Math.max(edgeX - backAllowance, cand.xBot));
      const xTop = isLeft
        ? Math.max(scanBounds.minX, Math.min(edgeX + backAllowance, cand.xTop))
        : Math.min(scanBounds.maxX, Math.max(edgeX - backAllowance, cand.xTop));

      // Phải thực sự mở rộng dạng vát (1 đầu lệch >= 40 mm so với edgeX)
      const maxShift = isLeft
        ? Math.max(edgeX - xBot, edgeX - xTop)
        : Math.max(xBot - edgeX, xTop - edgeX);
      if (maxShift < 40) continue;

      const testAndAdjust = (xb, xt) => {
        for (let shift = 0; shift <= 25; shift += 1) {
          const s = isLeft ? shift : -shift;
          const tBot = round1(
            isLeft
              ? Math.min(edgeX + backAllowance, xb + s)
              : Math.max(edgeX - backAllowance, xb + s),
          );
          const tTop = round1(
            isLeft
              ? Math.min(edgeX + backAllowance, xt + s)
              : Math.max(edgeX - backAllowance, xt + s),
          );

          const minW = isLeft
            ? Math.min(rect.x2 - tBot, rect.x2 - tTop)
            : Math.min(tBot - rect.x1, tTop - rect.x1);
          if (minW < minShortMm - 0.5) continue;

          // Kéo đầu đoạn chéo tới yBotExt / yTopExt theo đúng phương chéo để kiểm tra khi cắt lố biên thực
          const slopeX = (tTop - tBot) / Math.max(1, yTop - yBot);
          const xBotExt = round1(tBot + slopeX * (yBotExt - yBot));
          const xTopExt = round1(tTop + slopeX * (yTopExt - yTop));

          if (xBotExt < scanBounds.actualXMin - 0.1 || xTopExt < scanBounds.actualXMin - 0.1) continue;
          if (xBotExt > scanBounds.maxX + 0.1 || xTopExt > scanBounds.maxX + 0.1) continue;

          const cutClear = minDistanceSegmentToParts(
            { x: xBotExt, y: yBotExt },
            { x: xTopExt, y: yTopExt },
            allPartGeos,
          );
          if (cutClear < clearanceMm) continue;

          // Kiểm tra cạnh ngang trên/dưới mới (khi mở rộng dọc hoặc giữ khung dưới Y=4.0)
          if (yTop !== y2) {
            const topEdgeClear = minDistanceSegmentToParts(
              { x: isLeft ? tTop : rect.x1, y: yTop },
              { x: isLeft ? rect.x2 : tTop, y: yTop },
              allPartGeos,
            );
            if (topEdgeClear < clearanceMm) continue;
          }
          if (yBot !== y1 || preserveBottomFrame) {
            const botEdgeClear = minDistanceSegmentToParts(
              { x: isLeft ? tBot : rect.x1, y: yBot },
              { x: isLeft ? rect.x2 : tBot, y: yBot },
              allPartGeos,
            );
            if (botEdgeClear < clearanceMm) continue;
          }
          if (verticalGrow) {
            const oppX = isLeft ? rect.x2 : rect.x1;
            const oppClear = minDistanceSegmentToParts(
              { x: oppX, y: yBotExt },
              { x: oppX, y: yTopExt },
              allPartGeos,
            );
            if (oppClear < clearanceMm) continue;
          }

          const polyPoints = isLeft
            ? [
                { x: tBot, y: yBot },
                { x: rect.x2, y: yBot },
                { x: rect.x2, y: yTop },
                { x: tTop, y: yTop },
              ]
            : [
                { x: rect.x1, y: yBot },
                { x: tBot, y: yBot },
                { x: tTop, y: yTop },
                { x: rect.x1, y: yTop },
              ];
          const polyBounds = computePointsBounds(polyPoints);
          const areaMm2 = polygonAreaAbs(polyPoints);
          const gainMm2 = areaMm2 - rect.areaMm2;

          if (isCornerSeed) {
            const bw = polyBounds.x2 - polyBounds.x1;
            const bh = polyBounds.y2 - polyBounds.y1;
            if (areaMm2 < CONTOUR_EXTEND_MIN_CORNER_AREA_MM2) return null;
            if (Math.min(bw, bh) < minShortMm - 0.5 || Math.max(bw, bh) < minLongMm - 0.5) {
              return null;
            }
          } else if (gainMm2 < BEVEL_EXTEND_MIN_GAIN_MM2) {
            return null;
          }

          const cleanCheck = isExtendedPolygonClean(
            polyPoints,
            polyBounds,
            allPartGeos,
            otherPolygons,
            clearanceMm,
          );
          if (cleanCheck.ok) {
            return {
              side,
              points: polyPoints,
              bounds: polyBounds,
              areaMm2,
              areaM2: Number((areaMm2 / 1e6).toFixed(3)),
              gainMm2,
              snappedSharedEdge: isVertSnapped,
              preserveBottomFrame,
              minClearanceMm: Math.min(cleanCheck.minClearanceMm, Number(cutClear.toFixed(2))),
              bevelEdge: {
                from: { x: xBotExt, y: yBotExt },
                to: { x: xTopExt, y: yTopExt },
              },
              xBot: tBot,
              xTop: tTop,
            };
          }
        }
        return null;
      };

      const ok = testAndAdjust(xBot, xTop);
      if (!ok) continue;

      const isBetter =
        !best ||
        (ok.preserveBottomFrame && !best.preserveBottomFrame) ||
        (ok.preserveBottomFrame === best.preserveBottomFrame &&
          ((ok.snappedSharedEdge && !best.snappedSharedEdge) ||
            (ok.snappedSharedEdge === best.snappedSharedEdge && ok.areaMm2 > best.areaMm2)));
      if (isBetter) {
        best = ok;
      }
    }
  }

  return best;
}

/**
 * Thu thập tập đoạn thẳng ngăn bên trong cho 1 mảng tôn thừa (chữ nhật hoặc hình thang mở rộng),
 * tuyệt đối cấm cắt đè 4 biên ngoài. Khi preserveBottomFrame = true (như góc nhọn biên Dưới 280.CNC),
 * cắt cạnh đáy tại Y = 4.0 mm để tách rời mảng tôn thừa mà vẫn giữ liền 100% thanh viền Dưới Y = 0..4 mm.
 */
/**
 * Tách các đoạn biên ngang dài của mảng tôn thừa tại từng nét chia dọc (remnant_split)
 * và gắn nhãn cột colGroup để mỗi cột cắt độc lập tiến một chiều dọc +X, không gom lại thành polyline 4–6 m.
 */
function splitRawSegmentsByColumnSplits(rawSegs, splitLines) {
  const splitXs = [];
  for (const sl of splitLines || []) {
    if (Math.abs(sl.from.x - sl.to.x) <= 0.5) {
      const sx = round1((sl.from.x + sl.to.x) / 2);
      if (!splitXs.some((ex) => Math.abs(ex - sx) <= 0.5)) {
        splitXs.push(sx);
      }
    }
  }
  if (!splitXs.length) {
    return rawSegs.map((s) => ({ ...s, colGroup: s.colGroup ?? s.ownerId }));
  }
  splitXs.sort((a, b) => a - b);

  const colIndexOfX = (x) => {
    let idx = 0;
    for (let i = 0; i < splitXs.length; i += 1) {
      if (x >= splitXs[i]) idx += 1;
    }
    return idx;
  };

  const out = [];
  for (const seg of rawSegs) {
    const isHoriz = Math.abs(seg.from.y - seg.to.y) <= 0.3;
    if (isHoriz) {
      const lo = Math.min(seg.from.x, seg.to.x);
      const hi = Math.max(seg.from.x, seg.to.x);
      const cuts = splitXs.filter((sx) => sx > lo + 0.5 && sx < hi - 0.5);
      if (cuts.length > 0) {
        const y = round1((seg.from.y + seg.to.y) / 2);
        const stops = [round1(lo), ...cuts, round1(hi)];
        for (let k = 0; k + 1 < stops.length; k += 1) {
          const a = stops[k];
          const b = stops[k + 1];
          if (b - a <= 0.4) continue;
          const cIdx = colIndexOfX((a + b) / 2);
          out.push({
            ...seg,
            colGroup: `${seg.ownerId}#c${cIdx}`,
            from: { x: a, y },
            to: { x: b, y },
          });
        }
        continue;
      }
    }
    const midX = (seg.from.x + seg.to.x) / 2;
    const cIdx = colIndexOfX(midX);
    out.push({
      ...seg,
      colGroup: `${seg.ownerId}#c${cIdx}`,
    });
  }
  return out;
}

function buildRawBoundarySegmentsForKeepItem(item, scanBounds, maxSegmentLengthMm) {
  const rawSegs = [];
  const splitLines = [];
  const segmentedRects = [];

  if (item.kind === 'extended' && item.extendedKind === 'stepped') {
    const r = item.baseRect;
    const steps = item.steps || [];
    const dir = item.stepDirection;
    const yTopExt = r.touchesTop ? scanBounds.actualYMax : r.y2;
    const yBotExt = r.touchesBottom ? scanBounds.actualYMin : r.y1;
    const xLeftExt = r.touchesLeft ? scanBounds.actualXMin : r.x1;

    if (dir === 'down' && steps.length >= 2) {
      if (!r.touchesLeft) {
        rawSegs.push({
          ownerId: item.id,
          from: { x: r.x1, y: steps[0].y },
          to: { x: r.x1, y: yTopExt },
        });
      }
      for (let i = 0; i < steps.length; i += 1) {
        const s = steps[i];
        const sx1 = i === 0 && r.touchesLeft ? xLeftExt : s.x1;
        rawSegs.push({
          ownerId: item.id,
          from: { x: sx1, y: s.y },
          to: { x: s.x2, y: s.y },
        });
        if (i + 1 < steps.length && Math.abs(steps[i + 1].y - s.y) > 0.2) {
          rawSegs.push({
            ownerId: item.id,
            from: { x: s.x2, y: s.y },
            to: { x: s.x2, y: steps[i + 1].y },
          });
        }
      }
      if (!r.touchesRight) {
        rawSegs.push({
          ownerId: item.id,
          from: { x: r.x2, y: steps[steps.length - 1].y },
          to: { x: r.x2, y: yTopExt },
        });
      }

      if (item.width > maxSegmentLengthMm) {
        const xPieces = Math.ceil(item.width / maxSegmentLengthMm);
        const stepTransitions = steps.slice(0, -1).map((s) => s.x2);
        const lookupStepY = (qx) => {
          for (const s of steps) {
            if (qx >= s.x1 - 0.2 && qx <= s.x2 + 0.2) return s.y;
          }
          return r.y1;
        };
        for (let i = 1; i < xPieces; i += 1) {
          let sx = round1(r.x1 + (item.width * i) / xPieces);
          const nearT = stepTransitions.find((tx) => Math.abs(tx - sx) < 15);
          if (nearT !== undefined) {
            const leftCand = round1(Math.max(r.x1 + 50, nearT - 20));
            const rightCand = round1(Math.min(r.x2 - 50, nearT + 20));
            sx = Math.abs(leftCand - sx) <= Math.abs(rightCand - sx) ? leftCand : rightCand;
          }
          const sy = lookupStepY(sx);
          splitLines.push({
            from: { x: sx, y: sy, z: 0 },
            to: { x: sx, y: yTopExt, z: 0 },
            preserveDirection: true,
          });
        }
      }
    } else if (dir === 'up' && steps.length >= 2) {
      if (!r.touchesLeft) {
        rawSegs.push({
          ownerId: item.id,
          from: { x: r.x1, y: yBotExt },
          to: { x: r.x1, y: steps[0].y },
        });
      }
      for (let i = 0; i < steps.length; i += 1) {
        const s = steps[i];
        const sx1 = i === 0 && r.touchesLeft ? xLeftExt : s.x1;
        rawSegs.push({
          ownerId: item.id,
          from: { x: sx1, y: s.y },
          to: { x: s.x2, y: s.y },
        });
        if (i + 1 < steps.length && Math.abs(steps[i + 1].y - s.y) > 0.2) {
          rawSegs.push({
            ownerId: item.id,
            from: { x: s.x2, y: s.y },
            to: { x: s.x2, y: steps[i + 1].y },
          });
        }
      }
      if (!r.touchesRight) {
        rawSegs.push({
          ownerId: item.id,
          from: { x: r.x2, y: yBotExt },
          to: { x: r.x2, y: steps[steps.length - 1].y },
        });
      }

      if (item.width > maxSegmentLengthMm) {
        const xPieces = Math.ceil(item.width / maxSegmentLengthMm);
        const lookupStepY = (qx) => {
          for (const s of steps) {
            if (qx >= s.x1 - 0.2 && qx <= s.x2 + 0.2) return s.y;
          }
          return r.y2;
        };
        for (let i = 1; i < xPieces; i += 1) {
          const sx = round1(r.x1 + (item.width * i) / xPieces);
          const sy = lookupStepY(sx);
          splitLines.push({
            from: { x: sx, y: sy, z: 0 },
            to: { x: sx, y: yBotExt, z: 0 },
            preserveDirection: true,
          });
        }
      }
    }

    segmentedRects.push({ ...item.bounds });
    return {
      rawSegs: splitRawSegmentsByColumnSplits(rawSegs, splitLines),
      splitLines,
      segmentedRects,
    };
  }

  if (item.kind === 'extended') {
    const r = item.baseRect;
    const keepBottomFrame = Boolean(item.preserveBottomFrame);
    const touchesBottomEdge = r.touchesBottom && !keepBottomFrame;
    const yTopExt = r.touchesTop ? scanBounds.actualYMax : item.y2;
    const yBotExt = touchesBottomEdge ? scanBounds.actualYMin : item.y1;
    const xLeftExt = r.touchesLeft ? scanBounds.actualXMin : item.x1;

    const pBL = item.points[0];
    const pBR = item.points[1];
    const pTR = item.points[2];
    const pTL = item.points[3];

    // Cạnh dưới (nếu không chạm biên tôn Dưới hoặc đang bảo toàn khung dưới Y=4.0)
    if (!touchesBottomEdge) {
      rawSegs.push({
        ownerId: item.id,
        from: { x: r.touchesLeft ? xLeftExt : pBL.x, y: item.y1 },
        to: { x: pBR.x, y: item.y1 },
      });
    }
    // Cạnh trên
    if (!r.touchesTop) {
      rawSegs.push({
        ownerId: item.id,
        from: { x: r.touchesLeft ? xLeftExt : pTL.x, y: item.y2 },
        to: { x: pTR.x, y: item.y2 },
      });
    }
    // Cạnh trái (vát hoặc đứng)
    if (!r.touchesLeft) {
      if (item.extendedSide === 'left') {
        rawSegs.push({
          ownerId: item.id,
          from: { ...item.bevelEdge.from },
          to: { ...item.bevelEdge.to },
        });
      } else {
        rawSegs.push({
          ownerId: item.id,
          from: { x: r.x1, y: yBotExt },
          to: { x: r.x1, y: yTopExt },
        });
      }
    }
    // Cạnh phải (vát hoặc đứng)
    if (!r.touchesRight) {
      if (item.extendedSide === 'right') {
        rawSegs.push({
          ownerId: item.id,
          from: { ...item.bevelEdge.from },
          to: { ...item.bevelEdge.to },
        });
      } else {
        rawSegs.push({
          ownerId: item.id,
          from: { x: r.x2, y: yBotExt },
          to: { x: r.x2, y: yTopExt },
        });
      }
    }

    segmentedRects.push({ ...item.bounds });
    return { rawSegs, splitLines, segmentedRects };
  }

  // Hình chữ nhật tiêu chuẩn
  const rect = item;
  const yTopExt = rect.touchesTop ? scanBounds.actualYMax : rect.y2;
  const yBotExt = rect.touchesBottom ? scanBounds.actualYMin : rect.y1;
  const xLeftExt = rect.touchesLeft ? scanBounds.actualXMin : rect.x1;

  if (!rect.touchesLeft) {
    rawSegs.push({
      ownerId: rect.id,
      from: { x: rect.x1, y: yBotExt },
      to: { x: rect.x1, y: yTopExt },
    });
  }
  if (!rect.touchesBottom) {
    rawSegs.push({
      ownerId: rect.id,
      from: { x: xLeftExt, y: rect.y1 },
      to: { x: rect.x2, y: rect.y1 },
    });
  }
  if (!rect.touchesRight) {
    rawSegs.push({
      ownerId: rect.id,
      from: { x: rect.x2, y: yBotExt },
      to: { x: rect.x2, y: yTopExt },
    });
  }
  if (!rect.touchesTop) {
    rawSegs.push({
      ownerId: rect.id,
      from: { x: xLeftExt, y: rect.y2 },
      to: { x: rect.x2, y: rect.y2 },
    });
  }

  const xPieces = rect.width > maxSegmentLengthMm ? Math.ceil(rect.width / maxSegmentLengthMm) : 1;
  const yPieces = rect.height > maxSegmentLengthMm ? Math.ceil(rect.height / maxSegmentLengthMm) : 1;
  const xStops = [];
  for (let i = 0; i <= xPieces; i += 1) xStops.push(round1(rect.x1 + (rect.width * i) / xPieces));
  const yStops = [];
  for (let j = 0; j <= yPieces; j += 1) yStops.push(round1(rect.y1 + (rect.height * j) / yPieces));

  for (let i = 1; i < xPieces; i += 1) {
    const sx = xStops[i];
    splitLines.push({ from: { x: sx, y: yBotExt, z: 0 }, to: { x: sx, y: yTopExt, z: 0 } });
  }
  for (let j = 1; j < yPieces; j += 1) {
    const sy = yStops[j];
    splitLines.push({ from: { x: xLeftExt, y: sy, z: 0 }, to: { x: rect.x2, y: sy, z: 0 } });
  }
  for (let i = 0; i < xPieces; i += 1) {
    for (let j = 0; j < yPieces; j += 1) {
      segmentedRects.push({ x1: xStops[i], x2: xStops[i + 1], y1: yStops[j], y2: yStops[j + 1] });
    }
  }

  return {
    rawSegs: splitRawSegmentsByColumnSplits(rawSegs, splitLines),
    splitLines,
    segmentedRects,
  };
}

/**
 * Khử trùng chính xác phần giao nhau của các đoạn cắt ngăn cùng phương (ngang hoặc đứng)
 * trên biên chung giữa 2 mảng tôn thừa kề nhau:
 * - Giữ đúng 1 đường cắt duy nhất cho phần giao nhau (ví dụ [1622.1 .. 2430.6] tại Y=1065.7 trên 641.CNC).
 * - TUYỆT ĐỐI giữ nguyên 100% các phần thừa nằm ngoài khoảng giao (ví dụ đoạn nối [2430.6 .. 2497.2])
 *   để mọi mảng tôn thừa đều đứt rời hoàn toàn!
 */
function deduplicateSharedBoundarySegments(rawSegments) {
  const accepted = [];

  const subtractInterval = (a, b, cutA, cutB) => {
    const lo = Math.max(a, cutA);
    const hi = Math.min(b, cutB);
    if (hi - lo <= 0.25) return [[a, b]];
    const parts = [];
    if (lo - a > 0.35) parts.push([a, lo]);
    if (b - hi > 0.35) parts.push([hi, b]);
    return parts;
  };

  for (const seg of rawSegments) {
    const isHoriz = Math.abs(seg.from.y - seg.to.y) <= 0.25;
    const isVert = Math.abs(seg.from.x - seg.to.x) <= 0.25;
    const colGroup = seg.colGroup ?? seg.ownerId;

    if (!isHoriz && !isVert) {
      accepted.push({ ...seg, colGroup });
      continue;
    }

    if (isHoriz) {
      const y = round1((seg.from.y + seg.to.y) / 2);
      let intervals = [[Math.min(seg.from.x, seg.to.x), Math.max(seg.from.x, seg.to.x)]];
      for (const prev of accepted) {
        if (Math.abs(prev.from.y - prev.to.y) > 0.25) continue;
        const prevY = (prev.from.y + prev.to.y) / 2;
        if (Math.abs(prevY - y) > 0.4) continue;
        const pMin = Math.min(prev.from.x, prev.to.x);
        const pMax = Math.max(prev.from.x, prev.to.x);
        const nextIntervals = [];
        for (const [a, b] of intervals) {
          nextIntervals.push(...subtractInterval(a, b, pMin, pMax));
        }
        intervals = nextIntervals;
        if (!intervals.length) break;
      }
      for (const [a, b] of intervals) {
        if (b - a > 0.4) {
          accepted.push({
            ownerId: seg.ownerId,
            colGroup,
            from: { x: round1(a), y },
            to: { x: round1(b), y },
          });
        }
      }
    } else {
      const x = round1((seg.from.x + seg.to.x) / 2);
      let intervals = [[Math.min(seg.from.y, seg.to.y), Math.max(seg.from.y, seg.to.y)]];
      for (const prev of accepted) {
        if (Math.abs(prev.from.x - prev.to.x) > 0.25) continue;
        const prevX = (prev.from.x + prev.to.x) / 2;
        if (Math.abs(prevX - x) > 0.4) continue;
        const pMin = Math.min(prev.from.y, prev.to.y);
        const pMax = Math.max(prev.from.y, prev.to.y);
        const nextIntervals = [];
        for (const [a, b] of intervals) {
          nextIntervals.push(...subtractInterval(a, b, pMin, pMax));
        }
        intervals = nextIntervals;
        if (!intervals.length) break;
      }
      for (const [a, b] of intervals) {
        if (b - a > 0.4) {
          accepted.push({
            ownerId: seg.ownerId,
            colGroup,
            from: { x, y: round1(a) },
            to: { x, y: round1(b) },
          });
        }
      }
    }
  }

  return accepted;
}

/**
 * Ghép các đoạn ngăn đã khử trùng thành chuỗi polyline liền mạch theo từng cột colGroup,
 * khóa preserveDirection từ trong tấm ra biên ngoài, đồng thời định hướng Trái -> Phải (+X):
 * - Chữ U chạm 2 đầu biên ngoài: xoay Trái -> Phải trước khi tách để nhánh ngang luôn cắt tiến +X.
 * - Chữ L dài (>= 350 mm) có đầu ngoài khổ ở biên Trái: tách chân đứng/vát đầu Trái ra biên ngoài
 *   và chỉ gán preserveDirection=false cho nhánh ngang khi cả đỉnh góc lẫn đỉnh cuối đều nằm trong khổ [0..maxY].
 * - Chuỗi kín trong tấm: xoay điểm mở cắt về đỉnh trái nhất; chuỗi hở trong tấm: định hướng Trái -> Phải.
 */
function chainSegmentsIntoSafeContours(segments, scanBounds, remnantKind = 'rectangle') {
  const remaining = segments.map((s) => ({
    ownerId: s.ownerId,
    colGroup: s.colGroup ?? s.ownerId,
    a: { x: round1(s.from.x), y: round1(s.from.y) },
    b: { x: round1(s.to.x), y: round1(s.to.y) },
  }));

  const chains = [];
  while (remaining.length > 0) {
    const first = remaining.shift();
    const pts = [first.a, first.b];
    const ownerId = first.ownerId;
    const colGroup = first.colGroup;
    let extended = true;
    while (extended) {
      extended = false;
      for (let i = 0; i < remaining.length; i += 1) {
        const e = remaining[i];
        if (e.colGroup !== colGroup) continue;
        const head = pts[0];
        const tail = pts[pts.length - 1];
        if (dist2D(tail, e.a) < 0.6) {
          pts.push(e.b);
          remaining.splice(i, 1);
          extended = true;
          break;
        }
        if (dist2D(tail, e.b) < 0.6) {
          pts.push(e.a);
          remaining.splice(i, 1);
          extended = true;
          break;
        }
        if (dist2D(head, e.b) < 0.6) {
          pts.unshift(e.a);
          remaining.splice(i, 1);
          extended = true;
          break;
        }
        if (dist2D(head, e.a) < 0.6) {
          pts.unshift(e.b);
          remaining.splice(i, 1);
          extended = true;
          break;
        }
      }
    }
    chains.push({ ownerId, pts });
  }

  const contours = [];
  for (const { ownerId, pts: rawPts } of chains) {
    const firstOut = isPointOutsideNominalBounds(rawPts[0], scanBounds);
    const lastOut = isPointOutsideNominalBounds(rawPts[rawPts.length - 1], scanBounds);

    if (firstOut && lastOut && rawPts.length >= 3) {
      // Xoay chuỗi chữ U theo chiều Trái -> Phải trước khi tách để nhánh ngang luôn cắt tiến +X
      const orderedPts =
        rawPts[0].x > rawPts[rawPts.length - 1].x ? [...rawPts].reverse() : rawPts;
      let splitIdx = 1;
      for (let idx = 1; idx < orderedPts.length - 1; idx += 1) {
        if (!isPointOutsideNominalBounds(orderedPts[idx], scanBounds)) {
          splitIdx = idx;
          break;
        }
      }
      const leg1 = [...orderedPts.slice(0, splitIdx + 1)].reverse();
      const leg2 = orderedPts.slice(splitIdx);
      for (const leg of [leg1, leg2]) {
        const c = makeContourFromPoints(leg, 'remnant_cut', {
          remnantId: ownerId,
          remnantKind,
          preserveDirection: true,
        });
        if (c) contours.push(c);
      }
      continue;
    }

    if (((firstOut && !lastOut) || (!firstOut && lastOut)) && rawPts.length >= 3) {
      // Chữ L có đúng 1 đầu chạm biên ngoài: nếu đầu ngoài khổ nằm bên Trái và nhánh kéo về Phải >= 350 mm
      // thì tách chân đứng/vát bên Trái để nhánh ngang cắt tiến +X (chỉ mở preserveDirection=false khi cả 2 đầu leg2 trong khổ)
      const outFirstPts = firstOut ? rawPts : [...rawPts].reverse();
      const cornerPt = outFirstPts[1];
      const endPt = outFirstPts[outFirstPts.length - 1];
      const spanToRight = endPt.x - outFirstPts[0].x;
      if (
        spanToRight >= MIN_SPLIT_LEFT_LEG_SPAN_MM &&
        !isPointOutsideNominalBounds(cornerPt, scanBounds) &&
        !isPointOutsideNominalBounds(endPt, scanBounds)
      ) {
        const leg1 = [cornerPt, outFirstPts[0]];
        const leg2 = outFirstPts.slice(1);
        const c1 = makeContourFromPoints(leg1, 'remnant_cut', {
          remnantId: ownerId,
          remnantKind,
          preserveDirection: true,
        });
        const c2 = makeContourFromPoints(leg2, 'remnant_cut', {
          remnantId: ownerId,
          remnantKind,
          preserveDirection: false,
        });
        if (c1) contours.push(c1);
        if (c2) contours.push(c2);
        continue;
      }
    }

    let pts = rawPts;
    let preserveDirection = false;
    if (firstOut && !lastOut) {
      pts = [...pts].reverse();
      preserveDirection = true;
    } else if (!firstOut && lastOut) {
      preserveDirection = true;
    } else if (firstOut && lastOut) {
      if (pts[0].y > pts[pts.length - 1].y) pts = [...pts].reverse();
      preserveDirection = true;
    } else {
      const isClosedRing = pts.length >= 4 && dist2D(pts[0], pts[pts.length - 1]) < 0.2;
      if (isClosedRing) {
        const ring = pts.slice(0, -1);
        let bestIdx = 0;
        for (let i = 1; i < ring.length; i += 1) {
          if (
            ring[i].x < ring[bestIdx].x - 0.1 ||
            (Math.abs(ring[i].x - ring[bestIdx].x) <= 0.1 && ring[i].y < ring[bestIdx].y)
          ) {
            bestIdx = i;
          }
        }
        pts = [...ring.slice(bestIdx), ...ring.slice(0, bestIdx), ring[bestIdx]];
      } else if (pts[0].x > pts[pts.length - 1].x) {
        pts = [...pts].reverse();
      }
    }

    const c = makeContourFromPoints(pts, 'remnant_cut', {
      remnantId: ownerId,
      remnantKind,
      preserveDirection,
    });
    if (c) contours.push(c);
  }

  return contours;
}

function markPolygonOnMask(points, bounds, outerMap, scanBounds, targetMask) {
  const { cols, rows, cellMm } = outerMap;
  for (let r = 0; r < rows; r += 1) {
    const cy = scanBounds.minY + (r + 0.5) * cellMm;
    if (cy < bounds.y1 - 5 || cy > bounds.y2 + 5) continue;
    for (let c = 0; c < cols; c += 1) {
      const cx = scanBounds.minX + (c + 0.5) * cellMm;
      if (cx < bounds.x1 - 5 || cx > bounds.x2 + 5) continue;
      if (isPointInPolygon({ x: cx, y: cy }, points)) {
        targetMask[r * cols + c] = 1;
      }
    }
  }
}

/**
 * Quét thêm các túi góc trống chạm >= 2 biên tấm (như góc dưới-trái 288.CNC) có hình chữ nhật
 * nội tiếp hơi nhỏ hơn minLongMm nhưng khi mở rộng bám cạnh vát tạo thành hình thang vuông sạch >= 0.12 m².
 */
function detectCornerBevelTrapezoids(
  outerMap,
  usedMask,
  workingItems,
  diagonalPolygons,
  level0PartGeos,
  allPartGeos,
  scanBounds,
  options,
) {
  const { clearanceMm, minShortMm, minLongMm } = options;
  const { cols, rows, cellMm, openedSafe } = outerMap;
  const localUsed = new Uint8Array(usedMask);
  const softLongMm = Math.max(minShortMm, Math.round(minLongMm * 0.5));
  const added = [];

  for (let iter = 0; iter < 4; iter += 1) {
    const cand = findLargestRectOnBinaryGrid(
      openedSafe,
      localUsed,
      cols,
      rows,
      cellMm,
      scanBounds.minX,
      scanBounds.minY,
      scanBounds.maxX,
      scanBounds.maxY,
      minShortMm,
      softLongMm,
    );
    if (!cand) break;

    for (let r = cand.r1; r < cand.r2; r += 1) {
      for (let c = cand.c1; c < cand.c2; c += 1) {
        localUsed[r * cols + c] = 1;
      }
    }

    const existingBoxes = [...workingItems, ...added].map((it) => it.bounds);
    const refined = refineRectEdges(cand, allPartGeos, clearanceMm, scanBounds, existingBoxes);
    if (!refined) continue;

    const enriched = enrichRectMetadata(
      refined,
      `corner-ext-${workingItems.length + added.length + 1}`,
      scanBounds,
      allPartGeos,
    );
    const touchedCount =
      (enriched.touchesLeft ? 1 : 0) +
      (enriched.touchesRight ? 1 : 0) +
      (enriched.touchesBottom ? 1 : 0) +
      (enriched.touchesTop ? 1 : 0);
    if (touchedCount < 2) continue;

    const otherPolys = [...diagonalPolygons, ...workingItems, ...added];
    let bestExt = null;
    for (const side of ['left', 'right']) {
      const ext = tryExtendRectHorizontally(
        enriched,
        side,
        level0PartGeos,
        allPartGeos,
        otherPolys,
        scanBounds,
        clearanceMm,
        { isCornerSeed: true, minShortMm, minLongMm },
      );
      if (ext && (!bestExt || ext.areaMm2 > bestExt.areaMm2)) {
        bestExt = ext;
      }
    }

    if (!bestExt) continue;

    const item = {
      id: enriched.id,
      kind: 'extended',
      baseRect: enriched,
      extendedSide: bestExt.side,
      preserveBottomFrame: Boolean(bestExt.preserveBottomFrame),
      bevelEdge: bestExt.bevelEdge,
      points: bestExt.points,
      bounds: bestExt.bounds,
      x1: bestExt.bounds.x1,
      y1: bestExt.bounds.y1,
      x2: bestExt.bounds.x2,
      y2: bestExt.bounds.y2,
      width: round1(bestExt.bounds.x2 - bestExt.bounds.x1),
      height: round1(bestExt.bounds.y2 - bestExt.bounds.y1),
      areaMm2: bestExt.areaMm2,
      areaM2: bestExt.areaM2,
      minClearanceMm: bestExt.minClearanceMm,
      touchesLeft: enriched.touchesLeft,
      touchesRight: enriched.touchesRight,
      touchesBottom: enriched.touchesBottom && !bestExt.preserveBottomFrame,
      touchesTop: enriched.touchesTop,
    };

    added.push(item);
    markPolygonOnMask(item.points, item.bounds, outerMap, scanBounds, usedMask);
    markPolygonOnMask(item.points, item.bounds, outerMap, scanBounds, localUsed);
  }

  return added;
}

/**
 * Loại đỉnh trùng lặp hoặc thẳng hàng liên tiếp để đa giác bậc thang luôn gọn sạch tối thiểu đỉnh.
 */
function simplifyOrthogonalPolygon(rawPoints) {
  const dedup = [];
  for (const pt of rawPoints) {
    const rpt = { x: round1(pt.x), y: round1(pt.y) };
    const prev = dedup[dedup.length - 1];
    if (!prev || dist2D(prev, rpt) > 0.15) {
      dedup.push(rpt);
    }
  }
  while (dedup.length > 2 && dist2D(dedup[0], dedup[dedup.length - 1]) <= 0.15) {
    dedup.pop();
  }
  if (dedup.length < 3) return dedup;

  const clean = [];
  const n = dedup.length;
  for (let i = 0; i < n; i += 1) {
    const prev = dedup[(i - 1 + n) % n];
    const curr = dedup[i];
    const next = dedup[(i + 1) % n];
    const colX = Math.abs(prev.x - curr.x) <= 0.15 && Math.abs(curr.x - next.x) <= 0.15;
    const colY = Math.abs(prev.y - curr.y) <= 0.15 && Math.abs(curr.y - next.y) <= 0.15;
    if (!colX && !colY) {
      clean.push(curr);
    }
  }
  return clean;
}

/**
 * Thử mở rộng 1 hình chữ nhật giáp biên Trên (touchesTop && !touchesBottom) hoặc biên Dưới
 * thành đa giác bậc thang vuông góc sạch (551.CNC, 281.CNC, 277.CNC):
 * - Khe an toàn >= 4.1 mm (hoặc clearanceMm nếu lớn hơn) tới mọi phôi.
 * - Tự làm phẳng khe hở/rãnh lõm < 100 mm (Morphological Opening 1D) & vết khía < 25 mm.
 * - Chỉ ăn bậc khi đoạn dài >= 400 mm, ăn sâu thêm >= 35 mm, diện tích tăng ròng >= 0.04 m²
 *   và không làm tăng số điểm bắt đầu.
 * - Tự hấp thụ các mảng chữ nhật con kề sát mặt bậc (như rect-4 dưới rect-1 trên 551.CNC).
 */
function tryExtendRectStepped(
  rect,
  workingItems,
  diagonalPolygons,
  allPartGeos,
  scanBounds,
  clearanceMm,
  maxSegmentLengthMm,
) {
  const isTopDir = rect.touchesTop && !rect.touchesBottom;
  const isBotDir = rect.touchesBottom && !rect.touchesTop && (rect.touchesLeft || rect.touchesRight);
  if (!isTopDir && !isBotDir) return null;

  const clearTarget = Math.max(clearanceMm, STEPPED_EXTEND_CLEARANCE_MM);
  const stepMm = GRID_CELL_MM;
  const x0 = rect.x1;
  const xEnd = rect.x2;
  const spanW = xEnd - x0;
  if (spanW < STEPPED_EXTEND_MIN_LENGTH_MM + 40) return null;

  // Tìm các mảng chữ nhật con kề sát mặt mở rộng có thể hấp thụ gọn vào đa giác bậc thang
  const absorbable = workingItems.filter(
    (o) =>
      o.id !== rect.id &&
      o.kind === 'rectangle' &&
      o.x1 >= rect.x1 - 1.0 &&
      o.x2 <= rect.x2 + 1.0 &&
      (isTopDir ? Math.abs(o.y2 - rect.y1) <= 1.0 : Math.abs(o.y1 - rect.y2) <= 1.0),
  );
  const absorbableIds = new Set(absorbable.map((a) => a.id));
  const blockingOthers = [
    ...diagonalPolygons,
    ...workingItems.filter((o) => o.id !== rect.id && !absorbableIds.has(o.id)),
  ];

  const n = Math.max(1, Math.floor(spanW / stepMm));
  const baseEdgeY = isTopDir ? rect.y1 : rect.y2;
  const outerEdgeY = isTopDir ? rect.y2 : rect.y1;
  const hardLimitY = isTopDir
    ? round1(Math.max(clearTarget, scanBounds.partsMinY))
    : round1(scanBounds.maxY - clearTarget);
  const rawSafeY = new Float64Array(n);

  for (let i = 0; i < n; i += 1) {
    const xa = x0 + i * stepMm;
    const xb = i === n - 1 ? xEnd : xa + stepMm;
    let limitY = hardLimitY;

    for (const pg of allPartGeos) {
      if (pg.bounds.maxX < xa - clearTarget || pg.bounds.minX > xb + clearTarget) continue;
      if (isTopDir) {
        if (pg.bounds.minY >= outerEdgeY) continue;
        let localMaxY = -1;
        for (const v of pg.polygon) {
          if (v.x >= xa - clearTarget && v.x <= xb + clearTarget && v.y < outerEdgeY) {
            if (v.y > localMaxY) localMaxY = v.y;
          }
        }
        for (const edge of pg.edges) {
          const eMinX = Math.min(edge.a.x, edge.b.x);
          const eMaxX = Math.max(edge.a.x, edge.b.x);
          if (eMaxX < xa - clearTarget || eMinX > xb + clearTarget) continue;
          if (Math.max(edge.a.y, edge.b.y) <= localMaxY) continue;
          const dx = edge.b.x - edge.a.x;
          if (Math.abs(dx) > 1e-6) {
            for (const tx of [xa - clearTarget, (xa + xb) / 2, xb + clearTarget]) {
              if ((edge.a.x <= tx && edge.b.x >= tx) || (edge.b.x <= tx && edge.a.x >= tx)) {
                const ty = edge.a.y + ((tx - edge.a.x) / dx) * (edge.b.y - edge.a.y);
                if (ty < outerEdgeY && ty > localMaxY) localMaxY = ty;
              }
            }
          }
        }
        if (localMaxY >= 0 && localMaxY + clearTarget > limitY) {
          limitY = localMaxY + clearTarget;
        }
      } else {
        if (pg.bounds.maxY <= outerEdgeY) continue;
        let localMinY = Number.POSITIVE_INFINITY;
        for (const v of pg.polygon) {
          if (v.x >= xa - clearTarget && v.x <= xb + clearTarget && v.y > outerEdgeY) {
            if (v.y < localMinY) localMinY = v.y;
          }
        }
        for (const edge of pg.edges) {
          const eMinX = Math.min(edge.a.x, edge.b.x);
          const eMaxX = Math.max(edge.a.x, edge.b.x);
          if (eMaxX < xa - clearTarget || eMinX > xb + clearTarget) continue;
          if (Math.min(edge.a.y, edge.b.y) >= localMinY) continue;
          const dx = edge.b.x - edge.a.x;
          if (Math.abs(dx) > 1e-6) {
            for (const tx of [xa - clearTarget, (xa + xb) / 2, xb + clearTarget]) {
              if ((edge.a.x <= tx && edge.b.x >= tx) || (edge.b.x <= tx && edge.a.x >= tx)) {
                const ty = edge.a.y + ((tx - edge.a.x) / dx) * (edge.b.y - edge.a.y);
                if (ty > outerEdgeY && ty < localMinY) localMinY = ty;
              }
            }
          }
        }
        if (Number.isFinite(localMinY) && localMinY - clearTarget < limitY) {
          limitY = localMinY - clearTarget;
        }
      }
    }

    for (const o of blockingOthers) {
      const ob = o.bounds;
      if (!ob || ob.x2 <= xa + 0.1 || ob.x1 >= xb - 0.1) continue;
      if (isTopDir) {
        if (ob.y2 > limitY && ob.y2 <= baseEdgeY + 1.0) limitY = ob.y2;
      } else if (ob.y1 < limitY && ob.y1 >= baseEdgeY - 1.0) {
        limitY = ob.y1;
      }
    }

    rawSafeY[i] = isTopDir ? Math.min(baseEdgeY, limitY) : Math.max(baseEdgeY, limitY);
  }

  // Độ sâu ăn thêm (dương theo hướng mở rộng) + Morphological Opening 1D cửa sổ 100 mm làm phẳng khe hở/rãnh lõm
  const depth = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    depth[i] = Math.max(0, isTopDir ? baseEdgeY - rawSafeY[i] : rawSafeY[i] - baseEdgeY);
  }
  const halfWin = Math.max(1, Math.floor(Math.ceil(STEPPED_EXTEND_FLATTEN_GAP_MM / stepMm) / 2));
  const eroded = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    let mn = Number.POSITIVE_INFINITY;
    for (let j = Math.max(0, i - halfWin); j <= Math.min(n - 1, i + halfWin); j += 1) {
      if (depth[j] < mn) mn = depth[j];
    }
    eroded[i] = mn;
  }
  const opened = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    let mx = 0;
    for (let j = Math.max(0, i - halfWin); j <= Math.min(n - 1, i + halfWin); j += 1) {
      if (eroded[j] > mx) mx = eroded[j];
    }
    opened[i] = Math.min(depth[i], mx);
  }

  // Gom các lát liên tiếp thành bậc phẳng (làm phẳng vết khía < 25 mm về mức an toàn hơn)
  const saferY = (a, b) => (isTopDir ? Math.max(a, b) : Math.min(a, b));
  const depthOfY = (y) => (isTopDir ? baseEdgeY - y : y - baseEdgeY);

  const runs = [];
  for (let i = 0; i < n; i += 1) {
    const yVal = round1(isTopDir ? baseEdgeY - opened[i] : baseEdgeY + opened[i]);
    const xa = round1(x0 + i * stepMm);
    const xb = i === n - 1 ? xEnd : round1(xa + stepMm);
    const last = runs[runs.length - 1];
    if (last && Math.abs(yVal - last.y) < STEPPED_EXTEND_FLATTEN_NOTCH_MM) {
      last.x2 = xb;
      last.y = saferY(last.y, yVal);
    } else {
      runs.push({ x1: xa, x2: xb, y: yVal });
    }
  }

  const filterAndMergeRuns = (list) => {
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i + 1 < list.length; i += 1) {
        if (Math.abs(list[i].y - list[i + 1].y) < STEPPED_EXTEND_FLATTEN_NOTCH_MM) {
          list[i].x2 = list[i + 1].x2;
          list[i].y = saferY(list[i].y, list[i + 1].y);
          list.splice(i + 1, 1);
          changed = true;
          break;
        }
      }
      if (changed) continue;

      // Phẳng hóa mọi bậc ăn sâu quá hẹp (< 400 mm) về mức gần nhất an toàn hơn của lân cận
      for (let i = 0; i < list.length; i += 1) {
        const w = list[i].x2 - list[i].x1;
        const d = depthOfY(list[i].y);
        if (d > 0.5 && w < STEPPED_EXTEND_MIN_LENGTH_MM) {
          const leftY = i > 0 ? list[i - 1].y : baseEdgeY;
          const rightY = i + 1 < list.length ? list[i + 1].y : baseEdgeY;
          const saferNeighbors = [leftY, rightY].filter((ny) => depthOfY(ny) < d - 0.5);
          if (saferNeighbors.length > 0) {
            list[i].y = isTopDir ? Math.min(...saferNeighbors) : Math.max(...saferNeighbors);
            changed = true;
            break;
          }
        }
      }
      if (changed) continue;

      // Bất kỳ bậc ăn sâu nào không đủ dài >= 400, sâu >= 35, hoặc diện tích bậc >= 0.04 m² -> đưa về baseEdgeY
      for (let i = 0; i < list.length; i += 1) {
        const w = list[i].x2 - list[i].x1;
        const d = depthOfY(list[i].y);
        if (
          d > 0.5 &&
          (d < STEPPED_EXTEND_MIN_DEPTH_MM ||
            w < STEPPED_EXTEND_MIN_LENGTH_MM ||
            w * d < STEPPED_EXTEND_MIN_GAIN_MM2)
        ) {
          list[i].y = baseEdgeY;
          changed = true;
          break;
        }
      }
    }
  };

  filterAndMergeRuns(runs);
  if (runs.length < 2 || !runs.some((r) => depthOfY(r.y) >= STEPPED_EXTEND_MIN_DEPTH_MM)) {
    return null;
  }

  // Tinh chỉnh tọa độ 0.1 mm cho biên đứng chuyển bậc & đáy bậc ăn sâu để luôn cách mọi phôi >= clearTarget (4.1 mm)
  const isStepBoxSafe = (bx1, bx2, by1, by2) => {
    const box = {
      x1: Math.min(bx1, bx2),
      x2: Math.max(bx1, bx2),
      y1: Math.min(by1, by2),
      y2: Math.max(by1, by2),
    };
    if (box.x2 - box.x1 < 5 || box.y2 - box.y1 < 5) return false;
    for (const o of blockingOthers) {
      if (rectsOverlapArea(box, o.bounds) > 0.5) return false;
    }
    return minDistanceRectToParts(box, allPartGeos) >= clearTarget;
  };

  for (let i = 0; i + 1 < runs.length; i += 1) {
    const left = runs[i];
    const right = runs[i + 1];
    const leftDeeper = depthOfY(left.y) > depthOfY(right.y);
    const deeper = leftDeeper ? left : right;
    const origX = left.x2;
    const maxPush = 20;
    const targetX = leftDeeper
      ? Math.min(right.x2 - 40, origX + maxPush)
      : Math.max(left.x1 + 40, origX - maxPush);
    if (Math.abs(targetX - origX) >= 0.2) {
      let lo = 0;
      let hi = 1;
      for (let it = 0; it < 12; it += 1) {
        const mid = (lo + hi) / 2;
        const tx = round1(origX + (targetX - origX) * mid);
        const testX1 = leftDeeper ? deeper.x1 : tx;
        const testX2 = leftDeeper ? tx : deeper.x2;
        const testY1 = isTopDir ? deeper.y : baseEdgeY;
        const testY2 = isTopDir ? baseEdgeY : deeper.y;
        if (isStepBoxSafe(testX1, testX2, testY1, testY2)) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      const bestX = round1(origX + (targetX - origX) * lo);
      left.x2 = bestX;
      right.x1 = bestX;
    }
  }

  // Đẩy sâu thêm nhẹ tối đa 6 mm (hoặc lùi lại nếu làm tròn gây < clearTarget) cho từng bậc ăn sâu
  for (let i = 0; i < runs.length; i += 1) {
    const s = runs[i];
    if (depthOfY(s.y) < 0.5) continue;
    const probeDeepY = isTopDir
      ? Math.max(hardLimitY, s.y - 6)
      : Math.min(hardLimitY, s.y + 6);
    let lo = 0;
    let hi = 1;
    for (let it = 0; it < 14; it += 1) {
      const mid = (lo + hi) / 2;
      const ty = round1(baseEdgeY + (probeDeepY - baseEdgeY) * mid);
      const testY1 = isTopDir ? ty : baseEdgeY;
      const testY2 = isTopDir ? baseEdgeY : ty;
      if (isStepBoxSafe(s.x1, s.x2, testY1, testY2)) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    const refinedY = round1(baseEdgeY + (probeDeepY - baseEdgeY) * lo);
    s.y = refinedY;
  }

  filterAndMergeRuns(runs);
  if (runs.length < 2 || !runs.some((r) => depthOfY(r.y) >= STEPPED_EXTEND_MIN_DEPTH_MM)) {
    return null;
  }

  // Dựng danh sách đỉnh đa giác bậc thang sạch (không đỉnh thẳng hàng thừa)
  const rawPts = [];
  if (isTopDir) {
    rawPts.push({ x: rect.x1, y: rect.y2 }, { x: rect.x2, y: rect.y2 });
    for (let i = runs.length - 1; i >= 0; i -= 1) {
      rawPts.push({ x: runs[i].x2, y: runs[i].y }, { x: runs[i].x1, y: runs[i].y });
    }
  } else {
    rawPts.push({ x: rect.x1, y: rect.y1 });
    for (let i = 0; i < runs.length; i += 1) {
      rawPts.push({ x: runs[i].x1, y: runs[i].y }, { x: runs[i].x2, y: runs[i].y });
    }
    rawPts.push({ x: rect.x2, y: rect.y1 });
  }

  const points = simplifyOrthogonalPolygon(rawPts);
  if (points.length < 6) return null;

  const bounds = computePointsBounds(points);
  const areaMm2 = polygonAreaAbs(points);
  const absorbedAreaMm2 = absorbable.reduce((s, a) => s + (a.areaMm2 || 0), 0);
  const netGainMm2 = areaMm2 - (rect.areaMm2 + absorbedAreaMm2);
  if (netGainMm2 < STEPPED_EXTEND_MIN_GAIN_MM2) return null;

  const cleanCheck = isExtendedPolygonClean(points, bounds, allPartGeos, blockingOthers, clearTarget);
  if (!cleanCheck.ok) return null;

  // Xây item ứng viên để kiểm định toàn bộ đoạn cắt (gồm cả đường chia đoạn) và khóa không tăng điểm bắt đầu
  let bestStepForLabel = runs[0];
  let bestStepArea = -1;
  for (const s of runs) {
    const sa = (s.x2 - s.x1) * Math.abs(outerEdgeY - s.y);
    if (sa > bestStepArea) {
      bestStepArea = sa;
      bestStepForLabel = s;
    }
  }
  const labelAnchor = {
    x: round1((bestStepForLabel.x1 + bestStepForLabel.x2) / 2),
    y: round1((bestStepForLabel.y + outerEdgeY) / 2),
  };

  const steppedItem = {
    id: rect.id,
    kind: 'extended',
    extendedKind: 'stepped',
    stepDirection: isTopDir ? 'down' : 'up',
    steps: runs.map((s) => ({ x1: round1(s.x1), x2: round1(s.x2), y: round1(s.y) })),
    baseRect: rect,
    points,
    bounds,
    labelAnchor,
    x1: bounds.x1,
    y1: bounds.y1,
    x2: bounds.x2,
    y2: bounds.y2,
    width: round1(bounds.x2 - bounds.x1),
    height: round1(bounds.y2 - bounds.y1),
    areaMm2,
    areaM2: Number((areaMm2 / 1e6).toFixed(3)),
    minClearanceMm: cleanCheck.minClearanceMm,
    touchesLeft: rect.touchesLeft,
    touchesRight: rect.touchesRight,
    touchesBottom: rect.touchesBottom,
    touchesTop: rect.touchesTop,
  };

  const builtAfter = buildRawBoundarySegmentsForKeepItem(steppedItem, scanBounds, maxSegmentLengthMm);
  for (const seg of builtAfter.rawSegs) {
    const d = minDistanceSegmentToParts(seg.from, seg.to, allPartGeos);
    if (d < clearTarget - 1e-4) return null;
  }
  for (const sl of builtAfter.splitLines) {
    const d = minDistanceSegmentToParts(sl.from, sl.to, allPartGeos);
    if (d < clearTarget - 1e-4) return null;
  }

  // Khóa không tăng điểm bắt đầu (so sánh tổng chuỗi biên + chia đoạn trước và sau mở rộng)
  const beforeRawSegs = [];
  let beforeSplitCount = 0;
  for (const it of [rect, ...absorbable]) {
    const b = buildRawBoundarySegmentsForKeepItem(it, scanBounds, maxSegmentLengthMm);
    beforeRawSegs.push(...b.rawSegs);
    beforeSplitCount += b.splitLines.length;
  }
  const beforeContours = chainSegmentsIntoSafeContours(
    deduplicateSharedBoundarySegments(beforeRawSegs),
    scanBounds,
    'rectangle',
  );
  const afterContours = chainSegmentsIntoSafeContours(
    deduplicateSharedBoundarySegments(builtAfter.rawSegs),
    scanBounds,
    'rectangle',
  );
  if (afterContours.length + builtAfter.splitLines.length > beforeContours.length + beforeSplitCount) {
    return null;
  }

  return {
    item: steppedItem,
    absorbedIds: absorbableIds,
    netGainMm2,
  };
}

/**
 * Nâng cấp tập hình chữ nhật cơ sở sang Khoanh bám biên (hình thang vuông vát chéo & bậc thang vuông góc sạch)
 * cho chế độ CONTOUR_EXTEND và SMART, kèm mở rộng góc nhọn biên Dưới (280.CNC), góc dưới-trái (288.CNC)
 * và khử trùng cạnh dùng chung.
 */
function extendRectanglesAlongBevels(
  baseRects,
  outerMap,
  usedMask,
  level0PartGeos,
  allPartGeos,
  diagonalPolygons,
  scanBounds,
  options,
) {
  const { clearanceMm, minShortMm, minLongMm, maxSegmentLengthMm, allowBevelExtension } = options;

  let workingItems = baseRects.map((r) => ({
    ...r,
    kind: 'rectangle',
    bounds: { x1: r.x1, y1: r.y1, x2: r.x2, y2: r.y2 },
    points: [
      { x: r.x1, y: r.y1 },
      { x: r.x2, y: r.y1 },
      { x: r.x2, y: r.y2 },
      { x: r.x1, y: r.y2 },
    ],
  }));

  if (allowBevelExtension) {
    // 1. Ưu tiên mở rộng hình thang vát chéo TRƯỚC (bảo toàn 100% 641, 252, 280, 288.CNC)
    for (let i = 0; i < workingItems.length; i += 1) {
      const rect = workingItems[i];
      const otherPolys = [
        ...diagonalPolygons,
        ...workingItems.filter((_, idx) => idx !== i),
      ];

      let bestExt = null;
      for (const side of ['left', 'right']) {
        const ext = tryExtendRectHorizontally(
          rect,
          side,
          level0PartGeos,
          allPartGeos,
          otherPolys,
          scanBounds,
          clearanceMm,
          { minShortMm, minLongMm },
        );
        if (ext && (!bestExt || ext.areaMm2 > bestExt.areaMm2)) {
          bestExt = ext;
        }
      }

      if (bestExt) {
        workingItems[i] = {
          id: rect.id,
          kind: 'extended',
          extendedKind: 'bevel',
          baseRect: rect,
          extendedSide: bestExt.side,
          preserveBottomFrame: Boolean(bestExt.preserveBottomFrame),
          bevelEdge: bestExt.bevelEdge,
          points: bestExt.points,
          bounds: bestExt.bounds,
          x1: bestExt.bounds.x1,
          y1: bestExt.bounds.y1,
          x2: bestExt.bounds.x2,
          y2: bestExt.bounds.y2,
          width: round1(bestExt.bounds.x2 - bestExt.bounds.x1),
          height: round1(bestExt.bounds.y2 - bestExt.bounds.y1),
          areaMm2: bestExt.areaMm2,
          areaM2: bestExt.areaM2,
          minClearanceMm: bestExt.minClearanceMm,
          touchesLeft: rect.touchesLeft,
          touchesRight: rect.touchesRight,
          touchesBottom: rect.touchesBottom && !bestExt.preserveBottomFrame,
          touchesTop: rect.touchesTop,
        };

        markPolygonOnMask(bestExt.points, bestExt.bounds, outerMap, scanBounds, usedMask);
      }
    }

    // 2. Quét bổ sung hình thang vuông góc sạch >= 0.12 m² (góc dưới-trái 288.CNC)
    const cornerTrapezoids = detectCornerBevelTrapezoids(
      outerMap,
      usedMask,
      workingItems,
      diagonalPolygons,
      level0PartGeos,
      allPartGeos,
      scanBounds,
      { clearanceMm, minShortMm, minLongMm },
    );
    if (cornerTrapezoids.length > 0) {
      for (const ct of cornerTrapezoids) {
        ct.extendedKind = 'bevel';
      }
      workingItems.push(...cornerTrapezoids);
    }

    // 3. Mở rộng bám biên bậc thang vuông góc sạch cho các hình chữ nhật giáp biên còn lại (551, 281, 277.CNC)
    const removedIds = new Set();
    for (let i = 0; i < workingItems.length; i += 1) {
      const rect = workingItems[i];
      if (!rect || rect.kind !== 'rectangle' || removedIds.has(rect.id)) continue;
      const activeItems = workingItems.filter((it) => !removedIds.has(it.id));
      const steppedRes = tryExtendRectStepped(
        rect,
        activeItems,
        diagonalPolygons,
        allPartGeos,
        scanBounds,
        clearanceMm,
        maxSegmentLengthMm,
      );
      if (steppedRes) {
        workingItems[i] = steppedRes.item;
        for (const aid of steppedRes.absorbedIds) {
          removedIds.add(aid);
        }
        markPolygonOnMask(steppedRes.item.points, steppedRes.item.bounds, outerMap, scanBounds, usedMask);
      }
    }
    if (removedIds.size > 0) {
      workingItems = workingItems.filter((it) => !removedIds.has(it.id));
    }
  }

  // Tập hợp đoạn cắt từ tất cả mảng (hình chữ nhật + hình thang/bậc thang bám biên), khử trùng biên chung
  const allRawSegs = [];
  const allSplitLines = [];
  const allSegmentedRects = [];

  for (const item of workingItems) {
    const built = buildRawBoundarySegmentsForKeepItem(item, scanBounds, maxSegmentLengthMm);
    allRawSegs.push(...built.rawSegs);
    allSplitLines.push(...built.splitLines);
    allSegmentedRects.push(...built.segmentedRects);
  }

  const dedupedSegs = deduplicateSharedBoundarySegments(allRawSegs);
  const boundaryContours = chainSegmentsIntoSafeContours(dedupedSegs, scanBounds, 'rectangle');

  const splitContours = [];
  for (const sl of allSplitLines) {
    const firstOut = isPointOutsideNominalBounds(sl.from, scanBounds);
    const lastOut = isPointOutsideNominalBounds(sl.to, scanBounds);
    const pts = firstOut && !lastOut ? [sl.to, sl.from] : [sl.from, sl.to];
    const sc = makeContourFromPoints(pts, 'remnant_split', {
      preserveDirection: Boolean(sl.preserveDirection || firstOut || lastOut),
    });
    if (sc) splitContours.push(sc);
  }

  const rects = workingItems.filter((it) => it.kind === 'rectangle');
  const extendedPolygons = workingItems.filter((it) => it.kind === 'extended');

  return {
    rects,
    extendedPolygons,
    workingItems,
    splitLines: allSplitLines,
    segmentedRects: allSegmentedRects,
    contours: [...boundaryContours, ...splitContours],
  };
}

// ============================================================================
// TẦNG 2: BẢO TOÀN KHUNG CHỮ L (MẢNG ĐẶC NẶNG + MỞ KHUNG TRÊN CHỐNG KHE HẸP)
// ============================================================================

function mergeIntervals(intervals, touchTol = 0.2) {
  if (!intervals.length) return [];
  const sorted = intervals
    .map(([a, b]) => (a <= b ? [a, b] : [b, a]))
    .sort((u, v) => u[0] - v[0]);
  const merged = [sorted[0]];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = merged[merged.length - 1];
    const cur = sorted[i];
    if (cur[0] <= prev[1] + touchTol) {
      prev[1] = Math.max(prev[1], cur[1]);
    } else {
      merged.push([cur[0], cur[1]]);
    }
  }
  return merged;
}

/**
 * Tính các khoảng Y mà đường thẳng đứng X = x cắt qua bên trong đa giác.
 */
function verticalLinePolygonYIntervals(x, polygon, bounds) {
  const minX = bounds.minX ?? bounds.x1;
  const maxX = bounds.maxX ?? bounds.x2;
  if (x < minX - 0.05 || x > maxX + 0.05 || !polygon || polygon.length < 3) return [];

  const ys = [];
  for (let i = 0; i < polygon.length; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    if ((a.x <= x && b.x > x) || (b.x <= x && a.x > x)) {
      const t = (x - a.x) / (b.x - a.x);
      ys.push(a.y + t * (b.y - a.y));
    }
  }
  if (ys.length < 2) return [];
  ys.sort((u, v) => u - v);
  const intervals = [];
  for (let i = 0; i + 1 < ys.length; i += 2) {
    if (ys[i + 1] - ys[i] > 0.05) intervals.push([ys[i], ys[i + 1]]);
  }
  return intervals;
}

/**
 * Tính các khoảng X mà đường thẳng ngang Y = y cắt qua bên trong đa giác.
 */
function horizontalLinePolygonXIntervals(y, polygon, bounds) {
  const minY = bounds.minY ?? bounds.y1;
  const maxY = bounds.maxY ?? bounds.y2;
  if (y < minY - 0.05 || y > maxY + 0.05 || !polygon || polygon.length < 3) return [];

  const xs = [];
  for (let i = 0; i < polygon.length; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    if ((a.y <= y && b.y > y) || (b.y <= y && a.y > y)) {
      const t = (y - a.y) / (b.y - a.y);
      xs.push(a.x + t * (b.x - a.x));
    }
  }
  if (xs.length < 2) return [];
  xs.sort((u, v) => u - v);
  const intervals = [];
  for (let i = 0; i + 1 < xs.length; i += 2) {
    if (xs[i + 1] - xs[i] > 0.05) intervals.push([xs[i], xs[i + 1]]);
  }
  return intervals;
}

function ensureEuclideanPartStandoff(
  pt,
  ux,
  uy,
  allPartGeos,
  minStandoff = RELIEF_STANDOFF_MM,
  maxPush = 2.0,
) {
  const base = { x: round1(pt.x), y: round1(pt.y), z: 0 };
  if (minDistancePointToParts(base, allPartGeos) >= minStandoff - 1e-4) {
    return base;
  }
  for (let step = 0.1; step <= maxPush + 1e-6; step += 0.1) {
    const cand = { x: round1(pt.x + ux * step), y: round1(pt.y + uy * step), z: 0 };
    if (minDistancePointToParts(cand, allPartGeos) >= minStandoff - 1e-4) {
      return cand;
    }
  }
  return base;
}

function getBlockedYIntervalsAtX(
  x,
  allPartGeos,
  keepPolygons,
  scanBounds,
  standoffMm,
  remnantStandoffMm = RELIEF_REMNANT_STANDOFF_MM,
) {
  const blocked = [];
  const yLow = scanBounds.actualYMin;
  const yHigh = scanBounds.actualYMax;

  for (const pg of allPartGeos) {
    if (x < pg.bounds.minX - standoffMm || x > pg.bounds.maxX + standoffMm) continue;
    const ivs = verticalLinePolygonYIntervals(x, pg.polygon, pg.bounds);
    for (const [a, b] of ivs) {
      blocked.push([Math.max(yLow, a - standoffMm), Math.min(yHigh, b + standoffMm)]);
    }
  }

  for (const kp of keepPolygons) {
    const bMinX = kp.bounds.x1 ?? kp.bounds.minX;
    const bMaxX = kp.bounds.x2 ?? kp.bounds.maxX;
    if (x < bMinX - remnantStandoffMm || x > bMaxX + remnantStandoffMm) continue;
    const ivs = verticalLinePolygonYIntervals(x, kp.points, kp.bounds);
    for (const [a, b] of ivs) {
      const lo = a <= scanBounds.minY + 1 ? yLow : a - remnantStandoffMm;
      const hi = b >= scanBounds.maxY - 1 ? yHigh : b + remnantStandoffMm;
      blocked.push([Math.max(yLow, lo), Math.min(yHigh, hi)]);
    }
  }

  return mergeIntervals(blocked, 0.2);
}

function getBlockedXIntervalsAtY(
  y,
  allPartGeos,
  keepPolygons,
  scanBounds,
  standoffMm,
  remnantStandoffMm = RELIEF_REMNANT_STANDOFF_MM,
) {
  const blocked = [];
  const xLow = scanBounds.actualXMin;
  const xHigh = scanBounds.maxX;

  for (const pg of allPartGeos) {
    if (y < pg.bounds.minY - standoffMm || y > pg.bounds.maxY + standoffMm) continue;
    const ivs = horizontalLinePolygonXIntervals(y, pg.polygon, pg.bounds);
    for (const [a, b] of ivs) {
      blocked.push([Math.max(xLow, a - standoffMm), Math.min(xHigh, b + standoffMm)]);
    }
  }

  for (const kp of keepPolygons) {
    const bMinY = kp.bounds.y1 ?? kp.bounds.minY;
    const bMaxY = kp.bounds.y2 ?? kp.bounds.maxY;
    if (y < bMinY - remnantStandoffMm || y > bMaxY + remnantStandoffMm) continue;
    const ivs = horizontalLinePolygonXIntervals(y, kp.points, kp.bounds);
    for (const [a, b] of ivs) {
      const lo = a <= scanBounds.minX + 1 ? xLow : a - remnantStandoffMm;
      const hi = b >= scanBounds.maxX - 1 ? xHigh : b + remnantStandoffMm;
      blocked.push([Math.max(xLow, lo), Math.min(xHigh, hi)]);
    }
  }

  return mergeIntervals(blocked, 0.2);
}

/**
 * Đo bề rộng hành lang thoáng vuông góc tại điểm (rx, ry) tính tới TẤT CẢ vật cản
 * (gồm toàn bộ phôi allPartGeos VÀ toàn bộ đa giác tôn thừa giữ lại keepPolygons),
 * tách riêng parDA/parDB (vách phôi song song thật lệch < 27°) khỏi partDA/partDB (mọi cạnh gồm vát xiên).
 */
function measureCorridorAtSample(rx, ry, isVertical, allPartGeos, keepPolygons, scanBounds) {
  let partDA = Number.POSITIVE_INFINITY;
  let partDB = Number.POSITIVE_INFINITY;
  let parDA = Number.POSITIVE_INFINITY;
  let parDB = Number.POSITIVE_INFINITY;
  let dA = Number.POSITIVE_INFINITY;
  let dB = Number.POSITIVE_INFINITY;

  if (isVertical) {
    for (const pg of allPartGeos) {
      if (
        ry < pg.bounds.minY - 0.5 ||
        ry > pg.bounds.maxY + 0.5 ||
        pg.bounds.maxX < rx - 600 ||
        pg.bounds.minX > rx + 600
      ) {
        continue;
      }
      const ivs = horizontalLinePolygonXIntervals(ry, pg.polygon, pg.bounds);
      for (const [a, b] of ivs) {
        if (b <= rx + 0.25) {
          const d = Math.max(0, rx - b);
          if (d < partDA) partDA = d;
          if (d < dA) dA = d;
        } else if (a >= rx - 0.25) {
          const d = Math.max(0, a - rx);
          if (d < partDB) partDB = d;
          if (d < dB) dB = d;
        } else {
          return {
            inside: true,
            partDA: 0,
            partDB: 0,
            parDA: 0,
            parDB: 0,
            dA: 0,
            dB: 0,
            width: 0,
          };
        }
      }
      for (const edge of pg.edges || []) {
        if (!edge.isVertWall) continue;
        const a = edge.a;
        const b = edge.b;
        if ((a.y <= ry && b.y > ry) || (b.y <= ry && a.y > ry)) {
          const ix = a.x + ((ry - a.y) / (b.y - a.y)) * (b.x - a.x);
          if (ix <= rx + 0.25) {
            const d = Math.max(0, rx - ix);
            if (d < parDA) parDA = d;
          } else {
            const d = Math.max(0, ix - rx);
            if (d < parDB) parDB = d;
          }
        }
      }
    }
    for (const kp of keepPolygons || []) {
      const b = kp.bounds;
      if (!b || !kp.points?.length) continue;
      const bMinY = b.y1 ?? b.minY;
      const bMaxY = b.y2 ?? b.maxY;
      const bMinX = b.x1 ?? b.minX;
      const bMaxX = b.x2 ?? b.maxX;
      if (ry < bMinY - 0.5 || ry > bMaxY + 0.5 || bMaxX < rx - 600 || bMinX > rx + 600) continue;
      const ivs = horizontalLinePolygonXIntervals(ry, kp.points, b);
      for (const [a, bEnd] of ivs) {
        if (bEnd <= rx + 0.25) {
          const d = Math.max(0, rx - bEnd);
          if (d < dA) dA = d;
        } else if (a >= rx - 0.25) {
          const d = Math.max(0, a - rx);
          if (d < dB) dB = d;
        } else {
          return {
            inside: true,
            partDA: 0,
            partDB: 0,
            parDA: 0,
            parDB: 0,
            dA: 0,
            dB: 0,
            width: 0,
          };
        }
      }
    }
  } else {
    for (const pg of allPartGeos) {
      if (
        rx < pg.bounds.minX - 0.5 ||
        rx > pg.bounds.maxX + 0.5 ||
        pg.bounds.maxY < ry - 600 ||
        pg.bounds.minY > ry + 600
      ) {
        continue;
      }
      const ivs = verticalLinePolygonYIntervals(rx, pg.polygon, pg.bounds);
      for (const [a, b] of ivs) {
        if (b <= ry + 0.25) {
          const d = Math.max(0, ry - b);
          if (d < partDA) partDA = d;
          if (d < dA) dA = d;
        } else if (a >= ry - 0.25) {
          const d = Math.max(0, a - ry);
          if (d < partDB) partDB = d;
          if (d < dB) dB = d;
        } else {
          return {
            inside: true,
            partDA: 0,
            partDB: 0,
            parDA: 0,
            parDB: 0,
            dA: 0,
            dB: 0,
            width: 0,
          };
        }
      }
      for (const edge of pg.edges || []) {
        if (!edge.isHorizWall) continue;
        const a = edge.a;
        const b = edge.b;
        if ((a.x <= rx && b.x > rx) || (b.x <= rx && a.x > rx)) {
          const iy = a.y + ((rx - a.x) / (b.x - a.x)) * (b.y - a.y);
          if (iy <= ry + 0.25) {
            const d = Math.max(0, ry - iy);
            if (d < parDA) parDA = d;
          } else {
            const d = Math.max(0, iy - ry);
            if (d < parDB) parDB = d;
          }
        }
      }
    }
    for (const kp of keepPolygons || []) {
      const b = kp.bounds;
      if (!b || !kp.points?.length) continue;
      const bMinX = b.x1 ?? b.minX;
      const bMaxX = b.x2 ?? b.maxX;
      const bMinY = b.y1 ?? b.minY;
      const bMaxY = b.y2 ?? b.maxY;
      if (rx < bMinX - 0.5 || rx > bMaxX + 0.5 || bMaxY < ry - 600 || bMinY > ry + 600) continue;
      const ivs = verticalLinePolygonYIntervals(rx, kp.points, b);
      for (const [a, bEnd] of ivs) {
        if (bEnd <= ry + 0.25) {
          const d = Math.max(0, ry - bEnd);
          if (d < dA) dA = d;
        } else if (a >= ry - 0.25) {
          const d = Math.max(0, a - ry);
          if (d < dB) dB = d;
        } else {
          return {
            inside: true,
            partDA: 0,
            partDB: 0,
            parDA: 0,
            parDB: 0,
            dA: 0,
            dB: 0,
            width: 0,
          };
        }
      }
    }
    // Với nhát ngang, biên trên/dưới tấm cũng là bờ giới hạn hành lang
    if (scanBounds) {
      const toBot = Math.max(0, ry - scanBounds.minY);
      const toTop = Math.max(0, scanBounds.maxY - ry);
      if (toBot < dA) dA = toBot;
      if (toTop < dB) dB = toTop;
    }
  }

  const width = dA < 600 && dB < 600 ? dA + dB : Number.POSITIVE_INFINITY;
  return { inside: false, partDA, partDB, parDA, parDB, dA, dB, width };
}

/**
 * Khóa chống xẻ chui khe hẹp Lớp 2 & Lớp 3:
 * - Lớp 2 (điểm bắt đầu p1, và cả p2 với nhát nội bộ): cấm đục mồi trong khe < 30 mm (276.CNC).
 * - Lớp 3 (toàn thân nhát xẻ từ đầu đến cuối, tính cả allPartGeos + keepPolygons):
 *   + Cấm mọi mặt cắt kẹp 2 bên có bề rộng thoáng < 30 mm.
 *   + KHÓA CỨNG: toàn thân nhát xẻ (từ 8 mm sau chân mồi) phải cách mọi vách phôi song song >= 20 mm (544.CNC),
 *     và ngoài chân dốc 35 mm cách mọi cạnh phôi kể cả cạnh vát xiên >= 20 mm.
 *   + Cấm chạy bám sát < 10 mm dọc đa giác tôn thừa khi phía đối diện bị kẹp < 50 mm (277.CNC).
 */
function inspectCorridorForRelief(
  p1,
  p2,
  allPartGeos,
  keepPolygons,
  scanBounds,
  checkEndCorridor = false,
) {
  const isVertical = Math.abs(p1.x - p2.x) <= 0.25;
  const isHorizontal = Math.abs(p1.y - p2.y) <= 0.25;
  if (!isVertical && !isHorizontal) {
    return { ok: true, startClearWidth: 120, minBodySideClear: 120 };
  }

  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const totalLen = Math.hypot(dx, dy);
  if (totalLen < EPS) return { ok: false, startClearWidth: 0, minBodySideClear: 0 };
  const ux = dx / totalLen;
  const uy = dy / totalLen;

  // Giới hạn phần kiểm tra trong phạm vi khổ chuẩn [minX..maxX] x [minY..maxY]
  const clampedEnd = {
    x: Math.max(scanBounds.minX, Math.min(scanBounds.maxX, p2.x)),
    y: Math.max(scanBounds.minY, Math.min(scanBounds.maxY, p2.y)),
  };
  const bodyLen = Math.hypot(clampedEnd.x - p1.x, clampedEnd.y - p1.y);
  const steps = Math.max(4, Math.ceil(bodyLen / 10));

  // Lớp 2: Kiểm tra chặt vùng điểm bắt đầu p1 (tại 0 mm, 2 mm, 6 mm hướng vào thân nhát cắt)
  let startClearWidth = Number.POSITIVE_INFINITY;
  for (const off of [0, 2, 6]) {
    if (off > bodyLen) continue;
    const sx = p1.x + ux * off;
    const sy = p1.y + uy * off;
    const m = measureCorridorAtSample(sx, sy, isVertical, allPartGeos, keepPolygons, scanBounds);
    if (m.inside) return { ok: false, startClearWidth: 0, minBodySideClear: 0 };
    if (m.width < MIN_RELIEF_CORRIDOR_WIDTH_MM) {
      return { ok: false, startClearWidth: 0, minBodySideClear: 0 };
    }
    if (m.width < startClearWidth) startClearWidth = m.width;
  }

  if (checkEndCorridor) {
    for (const off of [0, 2, 6]) {
      if (off > bodyLen) continue;
      const sx = clampedEnd.x - ux * off;
      const sy = clampedEnd.y - uy * off;
      const m = measureCorridorAtSample(sx, sy, isVertical, allPartGeos, keepPolygons, scanBounds);
      if (m.inside) return { ok: false, startClearWidth: 0, minBodySideClear: 0 };
      if (m.width < MIN_RELIEF_CORRIDOR_WIDTH_MM) {
        return { ok: false, startClearWidth: 0, minBodySideClear: 0 };
      }
      if (m.width < startClearWidth) startClearWidth = m.width;
    }
  }

  // Lớp 3: Kiểm tra bề rộng thoáng >= 30 mm & KHÓA CỨNG vách phôi song song >= 20 mm dọc TOÀN THÂN nhát xẻ
  let minBodySideClear = Number.POSITIVE_INFINITY;
  const sideScoreMargin = bodyLen >= 60 ? 25 : 8;
  for (let i = 0; i <= steps; i += 1) {
    const frac = i / steps;
    const distFromStart = bodyLen * frac;
    const distFromEnd = bodyLen - distFromStart;
    const sx = p1.x + (clampedEnd.x - p1.x) * frac;
    const sy = p1.y + (clampedEnd.y - p1.y) * frac;
    const m = measureCorridorAtSample(sx, sy, isVertical, allPartGeos, keepPolygons, scanBounds);
    if (m.inside) return { ok: false, startClearWidth: 0, minBodySideClear: 0 };
    if (m.width < MIN_RELIEF_CORRIDOR_WIDTH_MM) {
      return { ok: false, startClearWidth: 0, minBodySideClear: 0 };
    }
    if (distFromStart >= 8 && (!checkEndCorridor || distFromEnd >= 8)) {
      const minParallelSide = Math.min(m.parDA, m.parDB);
      if (minParallelSide < RELIEF_PARALLEL_WALL_MIN_CLEARANCE_MM - 0.05) {
        return { ok: false, startClearWidth: 0, minBodySideClear: 0 };
      }
      if (distFromStart >= 35 && (!checkEndCorridor || distFromEnd >= 35)) {
        const minPartSide = Math.min(m.partDA, m.partDB);
        if (minPartSide < RELIEF_PARALLEL_WALL_MIN_CLEARANCE_MM - 0.05) {
          return { ok: false, startClearWidth: 0, minBodySideClear: 0 };
        }
      }
      const minAnySide = Math.min(m.dA, m.dB);
      if (minAnySide < RELIEF_SIDE_WALL_MIN_CLEARANCE_MM && Math.max(m.dA, m.dB) < 50) {
        return { ok: false, startClearWidth: 0, minBodySideClear: 0 };
      }
      if (
        distFromStart >= sideScoreMargin &&
        (!checkEndCorridor || distFromEnd >= sideScoreMargin) &&
        minAnySide < minBodySideClear
      ) {
        minBodySideClear = minAnySide;
      }
    }
  }

  return {
    ok: true,
    startClearWidth: Number.isFinite(startClearWidth) ? startClearWidth : 120,
    minBodySideClear: Number.isFinite(minBodySideClear) ? minBodySideClear : 150,
  };
}

function evaluateReliefSegmentSafety(
  p1,
  p2,
  allPartGeos,
  keepPolygons,
  scanBounds,
  checkEndCorridor = false,
) {
  if (dist2D(p1, p2) < MIN_RELIEF_CUT_MM) {
    return { ok: false, startClearWidth: 0, minBodySideClear: 0 };
  }
  // Khóa điểm đục mồi p1 luôn nằm trong khổ tôn chuẩn [0..maxX] x [0..maxY]
  if (
    p1.x < scanBounds.minX - 0.05 ||
    p1.x > scanBounds.maxX + 0.05 ||
    p1.y < scanBounds.minY - 0.05 ||
    p1.y > scanBounds.maxY + 0.05
  ) {
    return { ok: false, startClearWidth: 0, minBodySideClear: 0 };
  }

  for (const pg of allPartGeos) {
    if (doesSegmentIntrudePart(p1, p2, pg, 0.2)) {
      return { ok: false, startClearWidth: 0, minBodySideClear: 0 };
    }
  }
  const minD = minDistanceSegmentToParts(p1, p2, allPartGeos, 0.35);
  if (minD < 0.3) return { ok: false, startClearWidth: 0, minBodySideClear: 0 };

  const segMinX = Math.min(p1.x, p2.x);
  const segMaxX = Math.max(p1.x, p2.x);
  const segMinY = Math.min(p1.y, p2.y);
  const segMaxY = Math.max(p1.y, p2.y);
  const remClear = RELIEF_MIN_REMNANT_CLEARANCE_MM;
  const midPt = { x: (p1.x + p2.x) * 0.5, y: (p1.y + p2.y) * 0.5 };

  for (const kp of keepPolygons || []) {
    if (!kp.points || kp.points.length < 3 || !kp.bounds) continue;
    const bMinX = kp.bounds.x1 ?? kp.bounds.minX;
    const bMaxX = kp.bounds.x2 ?? kp.bounds.maxX;
    const bMinY = kp.bounds.y1 ?? kp.bounds.minY;
    const bMaxY = kp.bounds.y2 ?? kp.bounds.maxY;
    if (
      segMaxX < bMinX - remClear - 0.2 ||
      segMinX > bMaxX + remClear + 0.2 ||
      segMaxY < bMinY - remClear - 0.2 ||
      segMinY > bMaxY + remClear + 0.2
    ) {
      continue;
    }
    if (
      isPointInPolygon(p1, kp.points) ||
      isPointInPolygon(p2, kp.points) ||
      isPointInPolygon(midPt, kp.points)
    ) {
      return { ok: false, startClearWidth: 0, minBodySideClear: 0 };
    }
    for (let i = 0; i < kp.points.length; i += 1) {
      const dRem = segmentToSegmentDist(
        p1,
        p2,
        kp.points[i],
        kp.points[(i + 1) % kp.points.length],
      );
      if (dRem < remClear - 1e-4) {
        return { ok: false, startClearWidth: 0, minBodySideClear: 0 };
      }
    }
  }

  return inspectCorridorForRelief(
    p1,
    p2,
    allPartGeos,
    keepPolygons,
    scanBounds,
    checkEndCorridor,
  );
}

/**
 * Lớp 1 khóa chống khe hẹp: sau khi trừ toàn bộ đa giác tôn thừa Tầng 1 (keepOuterPolygons),
 * gieo mầm bằng Opening R = minShortMm / 2 (50 mm) để diệt gốc hành lang mỏng (< 100 mm),
 * rồi phục hồi góc nhọn tam giác/cạnh vát đơn điệu trong Opening R = 15 mm (tối đa 220 mm).
 */
function buildPostKeepResidualMask(outerMap, keepOuterPolygons, scanBounds) {
  const { cols, rows, cellMm, freeRaw } = outerMap;
  const residualRaw = new Uint8Array(freeRaw);

  for (const kp of keepOuterPolygons) {
    if (!kp.points?.length || !kp.bounds) continue;
    const b = kp.bounds;
    const c1 = Math.max(0, Math.floor((b.x1 - scanBounds.minX) / cellMm));
    const c2 = Math.min(cols - 1, Math.ceil((b.x2 - scanBounds.minX) / cellMm));
    const r1 = Math.max(0, Math.floor((b.y1 - scanBounds.minY) / cellMm));
    const r2 = Math.min(rows - 1, Math.ceil((b.y2 - scanBounds.minY) / cellMm));
    for (let r = r1; r <= r2; r += 1) {
      const cy = scanBounds.minY + (r + 0.5) * cellMm;
      const off = r * cols;
      for (let c = c1; c <= c2; c += 1) {
        if (!residualRaw[off + c]) continue;
        const cx = scanBounds.minX + (c + 0.5) * cellMm;
        if (isPointInPolygon({ x: cx, y: cy }, kp.points)) {
          residualRaw[off + c] = 0;
        }
      }
    }
  }

  return residualRaw;
}

function openMaskWithRadius(mask, distSq, cols, rows, cellMm, radiusMm) {
  const total = cols * rows;
  const rCells = Math.max(1, radiusMm / cellMm);
  const rSq = rCells * rCells;
  const eroded = new Uint8Array(total);
  let hasEroded = false;
  for (let i = 0; i < total; i += 1) {
    if (mask[i] && distSq[i] >= rSq) {
      eroded[i] = 1;
      hasEroded = true;
    }
  }
  if (!hasEroded) return null;
  const opened = new Uint8Array(total);
  const distSqToEroded = computeSquaredEDT(eroded, cols, rows, 1);
  for (let i = 0; i < total; i += 1) {
    if (mask[i] && distSqToEroded[i] <= rSq + 1e-6) {
      opened[i] = 1;
    }
  }
  return opened;
}

function buildDiskOffsets(rCells) {
  const rInt = Math.floor(rCells);
  const rSq = rCells * rCells + 1e-6;
  const dcs = [];
  const drs = [];
  for (let dr = -rInt; dr <= rInt; dr += 1) {
    for (let dc = -rInt; dc <= rInt; dc += 1) {
      if (dc === 0 && dr === 0) continue;
      if (dc * dc + dr * dr <= rSq) {
        dcs.push(dc);
        drs.push(dr);
      }
    }
  }
  return { dcs: Int8Array.from(dcs), drs: Int8Array.from(drs), count: dcs.length };
}

function isPocketSandwichedByRemnant(pocket, side, keepOuterPolygons, scanBounds) {
  const pb = pocket.bounds;
  if (!keepOuterPolygons?.length || !pb) return false;
  const adjTol = 25;
  if (side === 'left') {
    return keepOuterPolygons.some((kp) => {
      const b = kp.bounds;
      if (!b) return false;
      const bMinX = b.x1 ?? b.minX;
      const bMinY = b.y1 ?? b.minY;
      const bMaxY = b.y2 ?? b.maxY;
      if (bMinX > scanBounds.minX + 1.0) return false;
      const adjacentAbove = bMinY >= pb.y2 - 20 && bMinY <= pb.y2 + adjTol;
      const adjacentBelow = bMaxY <= pb.y1 + 20 && bMaxY >= pb.y1 - adjTol;
      return adjacentAbove || adjacentBelow;
    });
  }
  if (side === 'bottom') {
    return keepOuterPolygons.some((kp) => {
      const b = kp.bounds;
      if (!b) return false;
      const bMinY = b.y1 ?? b.minY;
      const bMinX = b.x1 ?? b.minX;
      const bMaxX = b.x2 ?? b.maxX;
      if (bMinY > scanBounds.minY + 1.0) return false;
      const adjacentRight = bMinX >= pb.x2 - 20 && bMinX <= pb.x2 + adjTol;
      const adjacentLeft = bMaxX <= pb.x1 + 20 && bMaxX >= pb.x1 - adjTol;
      return adjacentRight || adjacentLeft;
    });
  }
  return false;
}

function extractPostKeepHeavyPockets(
  outerMap,
  residualRaw,
  scanBounds,
  minShortMm,
  keepOuterPolygons = [],
) {
  const { cols, rows, cellMm } = outerMap;
  const total = cols * rows;

  const distSq = computeSquaredEDT(residualRaw, cols, rows, 0);
  const seedMask = openMaskWithRadius(residualRaw, distSq, cols, rows, cellMm, minShortMm * 0.5);
  if (!seedMask) return [];

  // 1. Gieo mầm từ Opening R = minShort/2 (50 mm) để chống dính khe hẹp
  const labels = new Int32Array(total);
  const bfsQ = new Int32Array(total);
  const seedMeta = [null];
  let numSeeds = 0;
  let allCount = 0;

  for (let i = 0; i < total; i += 1) {
    if (!seedMask[i] || labels[i]) continue;
    numSeeds += 1;
    let head = allCount;
    let sMinC = cols;
    let sMaxC = -1;
    let sMinR = rows;
    let sMaxR = -1;
    const startCount = allCount;
    bfsQ[allCount++] = i;
    labels[i] = numSeeds;

    while (head < allCount) {
      const cur = bfsQ[head++];
      const r = (cur / cols) | 0;
      const c = cur - r * cols;
      if (c < sMinC) sMinC = c;
      if (c > sMaxC) sMaxC = c;
      if (r < sMinR) sMinR = r;
      if (r > sMaxR) sMaxR = r;

      if (c > 0 && seedMask[cur - 1] && !labels[cur - 1]) {
        labels[cur - 1] = numSeeds;
        bfsQ[allCount++] = cur - 1;
      }
      if (c + 1 < cols && seedMask[cur + 1] && !labels[cur + 1]) {
        labels[cur + 1] = numSeeds;
        bfsQ[allCount++] = cur + 1;
      }
      if (r > 0 && seedMask[cur - cols] && !labels[cur - cols]) {
        labels[cur - cols] = numSeeds;
        bfsQ[allCount++] = cur - cols;
      }
      if (r + 1 < rows && seedMask[cur + cols] && !labels[cur + cols]) {
        labels[cur + cols] = numSeeds;
        bfsQ[allCount++] = cur + cols;
      }
    }

    seedMeta.push({
      seedAreaMm2: (allCount - startCount) * cellMm * cellMm,
      seedW: (sMaxC - sMinC + 1) * cellMm,
      seedH: (sMaxR - sMinR + 1) * cellMm,
    });
  }

  if (numSeeds === 0) return [];

  // 2. Phục hồi góc nhọn đơn điệu trong Opening R = 15 mm bằng tra cứu đĩa tròn trực tiếp (0 EDT phụ)
  const tipRCells = Math.max(1, POCKET_CORNER_RECOVERY_TIP_RADIUS_MM / cellMm);
  const tipRSq = tipRCells * tipRCells;
  const tipDisk = buildDiskOffsets(tipRCells);
  const isInTipMask = (idx, r, c) => {
    if (!residualRaw[idx]) return false;
    if (distSq[idx] >= tipRSq) return true;
    const { dcs, drs, count } = tipDisk;
    for (let k = 0; k < count; k += 1) {
      const nc = c + dcs[k];
      const nr = r + drs[k];
      if (nc >= 0 && nc < cols && nr >= 0 && nr < rows) {
        const j = nr * cols + nc;
        if (residualRaw[j] && distSq[j] >= tipRSq) return true;
      }
    }
    return false;
  };

  const steps = new Int16Array(total);
  const maxCornerSteps = Math.ceil(POCKET_CORNER_RECOVERY_MAX_DIST_MM / cellMm);
  let bh = 0;
  let bt = allCount;

  const tryExpandCorner = (nb, nr, nc, lbl, curD, nextStep) => {
    if (labels[nb] !== 0 || distSq[nb] > curD + 1.5 || !isInTipMask(nb, nr, nc)) return;
    labels[nb] = lbl;
    steps[nb] = nextStep;
    bfsQ[bt++] = nb;
  };

  while (bh < bt) {
    const cur = bfsQ[bh++];
    const nextStep = steps[cur] + 1;
    if (nextStep > maxCornerSteps) continue;
    const lbl = labels[cur];
    const curD = distSq[cur];
    const r = (cur / cols) | 0;
    const c = cur - r * cols;
    if (c > 0) tryExpandCorner(cur - 1, r, c - 1, lbl, curD, nextStep);
    if (c + 1 < cols) tryExpandCorner(cur + 1, r, c + 1, lbl, curD, nextStep);
    if (r > 0) tryExpandCorner(cur - cols, r - 1, c, lbl, curD, nextStep);
    if (r + 1 < rows) tryExpandCorner(cur + cols, r + 1, c, lbl, curD, nextStep);
  }

  // 3. Phục hồi thêm tối đa 5 ô (25 mm) chóp nhọn đơn điệu giảm distSq trong residualRaw
  const tipSteps = new Int8Array(total);
  let th = 0;
  let tt = bt;

  const tryExpandTip = (nb, lbl, curD, nextStep) => {
    if (labels[nb] !== 0 || !residualRaw[nb] || distSq[nb] >= curD) return;
    labels[nb] = lbl;
    tipSteps[nb] = nextStep;
    bfsQ[tt++] = nb;
  };

  while (th < tt) {
    const cur = bfsQ[th++];
    const nextStep = tipSteps[cur] + 1;
    if (nextStep > 5) continue;
    const lbl = labels[cur];
    const curD = distSq[cur];
    const r = (cur / cols) | 0;
    const c = cur - r * cols;
    if (c > 0) tryExpandTip(cur - 1, lbl, curD, nextStep);
    if (c + 1 < cols) tryExpandTip(cur + 1, lbl, curD, nextStep);
    if (r > 0) tryExpandTip(cur - cols, lbl, curD, nextStep);
    if (r + 1 < rows) tryExpandTip(cur + cols, lbl, curD, nextStep);
  }

  // 4. Gom thống kê trực tiếp trên bfsQ[0..tt-1] (0 quét toàn lưới) và áp ngưỡng diện tích chuẩn
  const stats = Array.from({ length: numSeeds + 1 }, () => ({
    cells: [],
    minC: cols,
    maxC: -1,
    minR: rows,
    maxR: -1,
    sx: 0,
    sy: 0,
  }));
  for (let k = 0; k < tt; k += 1) {
    const i = bfsQ[k];
    const lbl = labels[i];
    const st = stats[lbl];
    st.cells.push(i);
    const r = (i / cols) | 0;
    const c = i - r * cols;
    if (c < st.minC) st.minC = c;
    if (c > st.maxC) st.maxC = c;
    if (r < st.minR) st.minR = r;
    if (r > st.maxR) st.maxR = r;
    st.sx += scanBounds.minX + (c + 0.5) * cellMm;
    st.sy += scanBounds.minY + (r + 0.5) * cellMm;
  }

  const heavyPockets = [];
  for (let lbl = 1; lbl <= numSeeds; lbl += 1) {
    const st = stats[lbl];
    const sm = seedMeta[lbl];
    if (!st.cells.length) continue;
    const areaMm2 = st.cells.length * cellMm * cellMm;
    if (areaMm2 < TRAPPED_EDGE_POCKET_MIN_AREA_MM2) continue;

    const x1 = scanBounds.minX + st.minC * cellMm;
    const x2 = Math.min(scanBounds.maxX, scanBounds.minX + (st.maxC + 1) * cellMm);
    const y1 = scanBounds.minY + st.minR * cellMm;
    const y2 = Math.min(scanBounds.maxY, scanBounds.minY + (st.maxR + 1) * cellMm);
    const w = x2 - x1;
    const h = y2 - y1;
    // Giữ điều kiện chiều ngắn trên mầm R=50 (>= 140 mm) để không hút nhầm dải hẹp biên Trên (13946.CNC)
    if (Math.min(sm.seedW, sm.seedH) < 140 || Math.max(w, h) < 250) continue;

    const candidate = {
      cellCount: st.cells.length,
      areaMm2,
      seedAreaMm2: sm.seedAreaMm2,
      areaM2: Number((areaMm2 / 1e6).toFixed(4)),
      bounds: {
        x1: round1(x1),
        x2: round1(x2),
        y1: round1(y1),
        y2: round1(y2),
        width: round1(w),
        height: round1(h),
      },
      centroid: {
        x: round1(st.sx / st.cells.length),
        y: round1(st.sy / st.cells.length),
      },
      touchesLeft: st.minC <= 1,
      touchesRight: st.maxC >= cols - 2,
      touchesBottom: st.minR <= 1,
      touchesTop: st.maxR >= rows - 2,
      cells: Int32Array.from(st.cells),
      gridCols: cols,
      gridRows: rows,
      cellMm,
    };

    const trappedLeft =
      candidate.touchesLeft &&
      isPocketSandwichedByRemnant(candidate, 'left', keepOuterPolygons, scanBounds);
    const trappedBottom =
      candidate.touchesBottom &&
      isPocketSandwichedByRemnant(candidate, 'bottom', keepOuterPolygons, scanBounds);
    const minAreaThresholdMm2 =
      trappedLeft || trappedBottom ? TRAPPED_EDGE_POCKET_MIN_AREA_MM2 : HEAVY_POCKET_MIN_AREA_MM2;
    if (areaMm2 < minAreaThresholdMm2) continue;

    heavyPockets.push({
      ...candidate,
      trappedLeft,
      trappedBottom,
      minAreaThresholdMm2,
    });
  }

  heavyPockets.sort((a, b) => b.areaMm2 - a.areaMm2);
  return heavyPockets.map((p, idx) => ({
    ...p,
    id: `heavy-${idx + 1}`,
  }));
}

/**
 * Khóa cứng hướng cắt mọi đường chẻ ra 4 biên tấm (X=0, Y=0, Y=maxY/actualYMax, X=ripCut):
 * - Nếu 1 đầu nằm trong tấm và 1 đầu chạm/vượt biên -> bắt buộc chẻ từ TRONG ra NGOÀI BIÊN, preserveDirection = true.
 * - Nếu cả 2 đầu đều sát/vượt biên -> ưu tiên đảo hoặc lùi điểm đục mồi vào an toàn trong [0..maxX] x [0..maxY], preserveDirection = true.
 */
function isPointOutsideNominalSheet(pt, scanBounds) {
  const minX = scanBounds.minX ?? 0;
  const maxX = scanBounds.maxX ?? Number.POSITIVE_INFINITY;
  const minY = scanBounds.minY ?? 0;
  const maxY = scanBounds.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM;
  return (
    pt.x < minX - 0.05 ||
    pt.x > maxX + 0.05 ||
    pt.y < minY - 0.05 ||
    pt.y > maxY + 0.05
  );
}

function isPointAtOrOutsideSheetBoundary(pt, scanBounds) {
  const minX = scanBounds.minX ?? 0;
  const maxX = scanBounds.maxX ?? Number.POSITIVE_INFINITY;
  const minY = scanBounds.minY ?? 0;
  const maxY = scanBounds.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM;
  return (
    pt.x <= minX + 0.1 ||
    pt.x >= maxX - 0.1 ||
    pt.y <= minY + 0.1 ||
    pt.y >= maxY - 0.1
  );
}

function reverseSimpleOpenContour(contour) {
  const segs = (contour.segments || [])
    .slice()
    .reverse()
    .map((s) => ({
      ...s,
      from: { ...s.to },
      to: { ...s.from },
    }));
  return {
    ...contour,
    startPoint: { ...contour.endPoint },
    endPoint: { ...contour.startPoint },
    segments: segs,
  };
}

export function enforceOutwardBoundaryDirection(contour, scanBounds) {
  if (!contour || !contour.startPoint || !contour.endPoint || !scanBounds) {
    return contour;
  }

  const startAtBoundary = isPointAtOrOutsideSheetBoundary(contour.startPoint, scanBounds);
  const endAtBoundary = isPointAtOrOutsideSheetBoundary(contour.endPoint, scanBounds);
  if (!startAtBoundary && !endAtBoundary) {
    return contour;
  }

  let out = contour;
  if (startAtBoundary && !endAtBoundary) {
    out = reverseSimpleOpenContour(out);
  } else if (startAtBoundary && endAtBoundary) {
    const startOutside = isPointOutsideNominalSheet(out.startPoint, scanBounds);
    const endOutside = isPointOutsideNominalSheet(out.endPoint, scanBounds);
    if (startOutside && !endOutside) {
      out = reverseSimpleOpenContour(out);
    } else if (startOutside && endOutside) {
      const minX = scanBounds.minX ?? 0;
      const maxX = scanBounds.maxX ?? Number.POSITIVE_INFINITY;
      const minY = scanBounds.minY ?? 0;
      const maxY = scanBounds.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM;
      const safeStart = {
        x: round1(Math.max(minX, Math.min(maxX, out.startPoint.x))),
        y: round1(Math.max(minY, Math.min(maxY, out.startPoint.y))),
        z: out.startPoint.z ?? 0,
      };
      const updatedSegs = (out.segments || []).map((s, idx) =>
        idx === 0 ? { ...s, from: { ...safeStart } } : { ...s },
      );
      out = {
        ...out,
        startPoint: safeStart,
        segments: updatedSegs,
      };
    }
  }

  return {
    ...out,
    preserveDirection: true,
  };
}

/**
 * Tọa độ thoát biên Trái cứng (mặc định -5.0 mm), bỏ qua giới hạn chặn 0.0 của clampXToZero
 * để đầu kết thúc đường xẻ ra biên X = 0 luôn cắt đứt hoàn toàn mép tôn.
 */
function resolveLeftEdgeExitX(scanBounds, overcutMm = LEFT_EDGE_OVERCUT_MM) {
  const minX = scanBounds?.minX ?? 0;
  const effOvercut = Number.isFinite(Number(overcutMm))
    ? Math.max(0, Number(overcutMm))
    : LEFT_EDGE_OVERCUT_MM;
  const actualXMin = Number.isFinite(Number(scanBounds?.actualXMin))
    ? Number(scanBounds.actualXMin)
    : minX;
  return round1(Math.min(actualXMin, minX - effOvercut));
}

/**
 * Kéo dài đầu kết thúc thoát biên Trái (X = 0 -> X = -5.0 mm) cho đường xẻ khung (`frame_relief`)
 * và đoạn cắt tôn thừa (`remnant_cut`) đi từ trong tấm ra chạm biên Trái:
 * - Chỉ áp dụng khi contour hở có `startPoint.x > minX + 0.1` và `endPoint.x <= minX + 0.1`
 *   với đoạn cuối G01 thực sự tiến về `-X` (`to.x < from.x`).
 * - Giữ nguyên phương đoạn cắt và giữ `Y` nằm gọn trong `[minY .. maxY]` (nếu đoạn xiên sát góc
 *   kéo thẳng vượt `[minY .. maxY]`, giữ nguyên thân đoạn đến biên X=0 rồi nối thêm đoạn ngang ngắn thoát ra X=-5.0).
 * - Khóa cứng `preserveDirection: true` (`startPoint.x > 0`, `endPoint.x = -5.0`, tuyệt đối 0 đục mồi tại X < 0).
 * - Tuyệt đối KHÔNG đảo chiều hay đụng tới mảng tôn thừa bắt đầu tại `X = 0` tiến `+X`.
 */
export function extendLeftBoundaryExit(contour, scanBounds, overcutMm = LEFT_EDGE_OVERCUT_MM) {
  if (!contour || !contour.startPoint || !contour.endPoint || !Array.isArray(contour.segments) || contour.segments.length === 0) {
    return contour;
  }
  const minX = scanBounds?.minX ?? 0;
  const minY = scanBounds?.minY ?? 0;
  const maxY = scanBounds?.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM;

  // Bỏ qua contour khép kín hoặc contour bắt đầu ở biên Trái tiến +X
  if (dist2D(contour.startPoint, contour.endPoint) < 0.2) {
    return contour;
  }
  if (contour.startPoint.x <= minX + 0.1 || contour.endPoint.x > minX + 0.1) {
    return contour;
  }

  const lastSeg = contour.segments[contour.segments.length - 1];
  if (!lastSeg || lastSeg.type !== 'G01') {
    return contour;
  }
  const dx = lastSeg.to.x - lastSeg.from.x;
  const dy = lastSeg.to.y - lastSeg.from.y;
  if (dx >= -1e-6) {
    return contour;
  }

  const targetX = resolveLeftEdgeExitX(scanBounds, overcutMm);
  if (contour.endPoint.x <= targetX + 1e-4) {
    return {
      ...contour,
      preserveDirection: true,
    };
  }

  const z = lastSeg.to.z ?? contour.endPoint.z ?? 0;
  const t = (targetX - lastSeg.from.x) / dx;
  const rawY = Math.abs(dy) <= 1e-6 ? lastSeg.to.y : lastSeg.from.y + dy * t;
  const segs = contour.segments.map((s) => ({
    ...s,
    from: { ...s.from },
    to: { ...s.to },
  }));

  let newEnd;
  if (rawY >= minY - 1e-4 && rawY <= maxY + 1e-4) {
    newEnd = {
      x: targetX,
      y: round1(Math.max(minY, Math.min(maxY, rawY))),
      z,
    };
    segs[segs.length - 1].to = { ...newEnd };
  } else {
    const clampedY = round1(Math.max(minY, Math.min(maxY, lastSeg.to.y)));
    newEnd = { x: targetX, y: clampedY, z };
    segs.push({
      type: 'G01',
      from: { ...lastSeg.to },
      to: { ...newEnd },
    });
  }

  return {
    ...contour,
    endPoint: newEnd,
    segments: segs,
    preserveDirection: true,
  };
}

/**
 * Dựng prefix-sum 1D theo cột (axis = 'x') hoặc hàng (axis = 'y') cho pocket.cells
 * để đo chính xác tỷ lệ chia diện tích 2 nửa tại bất kỳ tọa độ cắt nào trong O(1).
 */
function buildPocketAxisPrefixSum(pocket, axis) {
  const cols = pocket.gridCols;
  const rows = pocket.gridRows;
  const size = axis === 'x' ? cols : rows;
  const counts = new Int32Array(size + 1);
  for (let i = 0; i < pocket.cells.length; i += 1) {
    const idx = pocket.cells[i];
    const r = (idx / cols) | 0;
    const c = idx - r * cols;
    const bin = axis === 'x' ? c : r;
    if (bin >= 0 && bin < size) {
      counts[bin + 1] += 1;
    }
  }
  for (let k = 1; k <= size; k += 1) {
    counts[k] += counts[k - 1];
  }
  return counts;
}

/**
 * Tính 1 nhát xẻ độc lập theo diện tích cho 1 túi phế liệu lớn chưa có cầu nối chẻ xương:
 * - Hỗ trợ đủ 5 dạng khoang: Trên, Dưới, Trái (cắt ra X=0 khi bị kẹp giữa phôi và tôn thừa),
 *   Phải (ra đường cắt đứt) và Nội bộ (quét cả phương Đứng & Ngang).
 * - Chia cân bằng diện tích 2 nửa (35%–65%), khóa cứng vách phôi song song >= 20 mm,
 *   cách đa giác tôn thừa >= 1.0 mm, bù standoff cạnh vát >= 0.4 mm,
 *   và khóa cứng hướng cắt ra biên (trong -> ngoài biên, preserveDirection: true).
 */
function computeReliefContourForPocket(pocket, rawPartGeos, keepOuterPolygons, scanBounds) {
  const pb = pocket.bounds;
  const cellMm = pocket.cellMm || GRID_CELL_MM;
  const totalCells = Math.max(1, pocket.cellCount || pocket.cells?.length || 1);
  const allPartGeos = (rawPartGeos || []).filter(
    (pg) =>
      pg.bounds.maxX >= pb.x1 - 610 &&
      pg.bounds.minX <= pb.x2 + 610 &&
      pg.bounds.maxY >= pb.y1 - 610 &&
      pg.bounds.minY <= pb.y2 + 610,
  );

  const isBetterCandidate = (cand, best) => {
    if (!best) return true;
    if (cand.tier !== best.tier) return cand.tier < best.tier;
    return cand.score > best.score;
  };

  if (pocket.touchesTop) {
    const prefixX = buildPocketAxisPrefixSum(pocket, 'x');
    const minDeepBodyLen = Math.max(MIN_RELIEF_CUT_MM, Math.min(100, pb.height * 0.45));
    let best = null;
    const xStart = Math.max(scanBounds.minX + 10, pb.x1 + 20);
    const xEnd = Math.min(scanBounds.maxX - 10, pb.x2 - 20);

    for (let x = xStart; x <= xEnd; x += 5) {
      const rx = round1(x);
      const colIdx = Math.max(
        0,
        Math.min(pocket.gridCols, Math.round((rx - scanBounds.minX) / cellMm)),
      );
      const splitRatio = prefixX[colIdx] / totalCells;
      if (splitRatio < 0.2 || splitRatio > 0.8) continue;

      const blocked = getBlockedYIntervalsAtX(
        rx,
        allPartGeos,
        keepOuterPolygons,
        scanBounds,
        RELIEF_STANDOFF_MM,
      );
      const topBlocked = blocked.some(
        ([a, b]) => scanBounds.actualYMax >= a && scanBounds.actualYMax <= b,
      );
      if (topBlocked) continue;

      let yStart = scanBounds.actualYMin;
      for (const [, b] of blocked) {
        if (b < scanBounds.actualYMax - 1 && b > yStart) yStart = b;
      }

      yStart = round1(Math.max(pb.y1, yStart));
      if (yStart > scanBounds.maxY - 0.1) continue;
      const p1 = ensureEuclideanPartStandoff({ x: rx, y: yStart, z: 0 }, 0, 1, allPartGeos);
      const p2 = { x: rx, y: scanBounds.actualYMax, z: 0 };
      const len = p2.y - p1.y;
      if (len < MIN_RELIEF_CUT_MM) continue;
      const bodyLen = Math.max(0, scanBounds.maxY - p1.y);

      const check = evaluateReliefSegmentSafety(p1, p2, allPartGeos, keepOuterPolygons, scanBounds);
      if (!check.ok) continue;

      const inBalance =
        splitRatio >= RELIEF_AREA_BALANCE_MIN_RATIO &&
        splitRatio <= RELIEF_AREA_BALANCE_MAX_RATIO;
      const tier = inBalance ? (bodyLen >= minDeepBodyLen ? 0 : 1) : 2;
      const cappedSideClear = Math.min(check.minBodySideClear, 150);
      const balancePenalty = Math.abs(splitRatio - 0.5) * 350;
      const score =
        cappedSideClear * 2.5 - balancePenalty - Math.abs(rx - pocket.centroid.x) * 0.02;

      const cand = { p1, p2, rx, tier, score };
      if (isBetterCandidate(cand, best)) {
        best = cand;
      }
    }
    if (best) {
      return enforceOutwardBoundaryDirection(
        makeContourFromPoints([best.p1, best.p2], 'frame_relief', {
          reliefKind: 'heavy_pocket_top',
          pocketId: pocket.id,
          chopX: best.rx,
          triggerX: best.rx,
          preserveDirection: true,
        }),
        scanBounds,
      );
    }
  }

  if (pocket.touchesBottom) {
    const prefixX = buildPocketAxisPrefixSum(pocket, 'x');
    const minDeepBodyLen = Math.max(MIN_RELIEF_CUT_MM, Math.min(100, pb.height * 0.45));
    let best = null;
    const xStart = Math.max(scanBounds.minX + 10, pb.x1 + 20);
    const xEnd = Math.min(scanBounds.maxX - 10, pb.x2 - 20);
    const stopY = pocket.trappedBottom
      ? scanBounds.actualYMin
      : round1(Math.max(1.0, scanBounds.partsMinY));

    for (let x = xStart; x <= xEnd; x += 5) {
      const rx = round1(x);
      const colIdx = Math.max(
        0,
        Math.min(pocket.gridCols, Math.round((rx - scanBounds.minX) / cellMm)),
      );
      const splitRatio = prefixX[colIdx] / totalCells;
      if (splitRatio < 0.2 || splitRatio > 0.8) continue;

      const blocked = getBlockedYIntervalsAtX(
        rx,
        allPartGeos,
        keepOuterPolygons,
        scanBounds,
        RELIEF_STANDOFF_MM,
      );
      const botBlocked = blocked.some(([a, b]) => stopY >= a && stopY <= b);
      if (botBlocked) continue;

      let yStart = pb.y2;
      for (const [a] of blocked) {
        if (a > stopY + 1 && a < yStart) yStart = a;
      }
      yStart = round1(Math.min(pb.y2, yStart));
      const p1 = ensureEuclideanPartStandoff({ x: rx, y: yStart, z: 0 }, 0, -1, allPartGeos);
      const p2 = { x: rx, y: stopY, z: 0 };
      const len = p1.y - p2.y;
      if (len < MIN_RELIEF_CUT_MM) continue;

      const check = evaluateReliefSegmentSafety(p1, p2, allPartGeos, keepOuterPolygons, scanBounds);
      if (!check.ok) continue;

      const inBalance =
        splitRatio >= RELIEF_AREA_BALANCE_MIN_RATIO &&
        splitRatio <= RELIEF_AREA_BALANCE_MAX_RATIO;
      const tier = inBalance ? (len >= minDeepBodyLen ? 0 : 1) : 2;
      const cappedSideClear = Math.min(check.minBodySideClear, 150);
      const balancePenalty = Math.abs(splitRatio - 0.5) * 350;
      const score =
        cappedSideClear * 2.5 - balancePenalty - Math.abs(rx - pocket.centroid.x) * 0.02;

      const cand = { p1, p2, rx, tier, score };
      if (isBetterCandidate(cand, best)) {
        best = cand;
      }
    }
    if (best) {
      return enforceOutwardBoundaryDirection(
        makeContourFromPoints([best.p1, best.p2], 'frame_relief', {
          reliefKind: 'heavy_pocket_bottom',
          pocketId: pocket.id,
          chopX: best.rx,
          triggerX: best.rx,
          preserveDirection: true,
        }),
        scanBounds,
      );
    }
  }

  if (pocket.touchesLeft) {
    const prefixY = buildPocketAxisPrefixSum(pocket, 'y');
    const minDeepBodyLen = Math.max(MIN_RELIEF_CUT_MM, Math.min(100, pb.width * 0.45));
    let best = null;
    const yStartLim = Math.max(scanBounds.minY + 10, pb.y1 + 20);
    const yEndLim = Math.min(scanBounds.maxY - 10, pb.y2 - 20);
    const stopX = pocket.trappedLeft
      ? resolveLeftEdgeExitX(scanBounds)
      : round1(Math.max(1.0, scanBounds.partsMinX));

    for (let y = yStartLim; y <= yEndLim; y += 5) {
      const ry = round1(y);
      const rowIdx = Math.max(
        0,
        Math.min(pocket.gridRows, Math.round((ry - scanBounds.minY) / cellMm)),
      );
      const splitRatio = prefixY[rowIdx] / totalCells;
      if (splitRatio < 0.2 || splitRatio > 0.8) continue;

      const blocked = getBlockedXIntervalsAtY(
        ry,
        allPartGeos,
        keepOuterPolygons,
        scanBounds,
        RELIEF_STANDOFF_MM,
      );
      const leftBlocked = blocked.some(([a, b]) => stopX >= a && stopX <= b);
      if (leftBlocked) continue;

      let xStart = pb.x2;
      for (const [a] of blocked) {
        if (a > stopX + 1 && a < xStart) xStart = a;
      }
      xStart = round1(Math.min(pb.x2, xStart));
      const p1 = ensureEuclideanPartStandoff({ x: xStart, y: ry, z: 0 }, -1, 0, allPartGeos);
      const p2 = { x: stopX, y: ry, z: 0 };
      const len = p1.x - p2.x;
      if (len < MIN_RELIEF_CUT_MM) continue;

      const check = evaluateReliefSegmentSafety(p1, p2, allPartGeos, keepOuterPolygons, scanBounds);
      if (!check.ok) continue;

      const inBalance =
        splitRatio >= RELIEF_AREA_BALANCE_MIN_RATIO &&
        splitRatio <= RELIEF_AREA_BALANCE_MAX_RATIO;
      const tier = inBalance ? (len >= minDeepBodyLen ? 0 : 1) : 2;
      const cappedSideClear = Math.min(check.minBodySideClear, 150);
      const balancePenalty = Math.abs(splitRatio - 0.5) * 350;
      const score =
        cappedSideClear * 2.5 - balancePenalty - Math.abs(ry - pocket.centroid.y) * 0.02;

      const cand = { p1, p2, ry, tier, score };
      if (isBetterCandidate(cand, best)) {
        best = cand;
      }
    }
    if (best) {
      return extendLeftBoundaryExit(
        enforceOutwardBoundaryDirection(
          makeContourFromPoints([best.p1, best.p2], 'frame_relief', {
            reliefKind: 'heavy_pocket_left',
            pocketId: pocket.id,
            chopX: round1(best.p1.x),
            triggerX: round1(best.p1.x),
            preserveDirection: true,
          }),
          scanBounds,
        ),
        scanBounds,
      );
    }
  }

  if (pocket.touchesRight) {
    const prefixY = buildPocketAxisPrefixSum(pocket, 'y');
    const minDeepBodyLen = Math.max(MIN_RELIEF_CUT_MM, Math.min(100, pb.width * 0.45));
    let best = null;
    const yStartLim = Math.max(scanBounds.minY + 10, pb.y1 + 20);
    const yEndLim = Math.min(scanBounds.maxY - 10, pb.y2 - 20);
    const stopX = scanBounds.maxX;

    for (let y = yStartLim; y <= yEndLim; y += 5) {
      const ry = round1(y);
      const rowIdx = Math.max(
        0,
        Math.min(pocket.gridRows, Math.round((ry - scanBounds.minY) / cellMm)),
      );
      const splitRatio = prefixY[rowIdx] / totalCells;
      if (splitRatio < 0.2 || splitRatio > 0.8) continue;

      const blocked = getBlockedXIntervalsAtY(
        ry,
        allPartGeos,
        keepOuterPolygons,
        scanBounds,
        RELIEF_STANDOFF_MM,
      );
      const rightBlocked = blocked.some(([a, b]) => stopX >= a && stopX <= b);
      if (rightBlocked) continue;

      let xStart = pb.x1;
      for (const [, b] of blocked) {
        if (b < stopX - 1 && b > xStart) xStart = b;
      }
      xStart = round1(Math.max(pb.x1, xStart));
      const p1 = ensureEuclideanPartStandoff({ x: xStart, y: ry, z: 0 }, 1, 0, allPartGeos);
      const p2 = { x: stopX, y: ry, z: 0 };
      const len = p2.x - p1.x;
      if (len < MIN_RELIEF_CUT_MM) continue;

      const check = evaluateReliefSegmentSafety(p1, p2, allPartGeos, keepOuterPolygons, scanBounds);
      if (!check.ok) continue;

      const inBalance =
        splitRatio >= RELIEF_AREA_BALANCE_MIN_RATIO &&
        splitRatio <= RELIEF_AREA_BALANCE_MAX_RATIO;
      const tier = inBalance ? (len >= minDeepBodyLen ? 0 : 1) : 2;
      const cappedSideClear = Math.min(check.minBodySideClear, 150);
      const balancePenalty = Math.abs(splitRatio - 0.5) * 350;
      const score =
        cappedSideClear * 2.5 - balancePenalty - Math.abs(ry - pocket.centroid.y) * 0.02;

      const cand = { p1, p2, ry, tier, score };
      if (isBetterCandidate(cand, best)) {
        best = cand;
      }
    }
    if (best) {
      return enforceOutwardBoundaryDirection(
        makeContourFromPoints([best.p1, best.p2], 'frame_relief', {
          reliefKind: 'heavy_pocket_right',
          pocketId: pocket.id,
          chopX: round1(best.p1.x),
          triggerX: round1(best.p1.x),
          preserveDirection: true,
        }),
        scanBounds,
      );
    }
  }

  // Khoang nội bộ (kẹp kín giữa các phôi và/hoặc tôn thừa Tầng 1): quét cả phương Đứng & Ngang
  const prefixX = buildPocketAxisPrefixSum(pocket, 'x');
  const prefixY = buildPocketAxisPrefixSum(pocket, 'y');
  let bestInternal = null;

  const xStart = Math.max(scanBounds.minX + 10, pb.x1 + 20);
  const xEnd = Math.min(scanBounds.maxX - 10, pb.x2 - 20);
  for (let x = xStart; x <= xEnd; x += 5) {
    const rx = round1(x);
    const colIdx = Math.max(
      0,
      Math.min(pocket.gridCols, Math.round((rx - scanBounds.minX) / cellMm)),
    );
    const splitRatio = prefixX[colIdx] / totalCells;
    if (splitRatio < 0.25 || splitRatio > 0.75) continue;

    const blocked = getBlockedYIntervalsAtX(
      rx,
      allPartGeos,
      keepOuterPolygons,
      scanBounds,
      RELIEF_STANDOFF_MM,
    );
    const opens = [];
    let curY = scanBounds.minY;
    for (const [a, b] of blocked) {
      if (a > curY + 1) opens.push([curY, a]);
      curY = Math.max(curY, b);
    }
    if (curY < scanBounds.maxY - 1) opens.push([curY, scanBounds.maxY]);

    let targetIv = null;
    for (const [a, b] of opens) {
      const ov = Math.min(b, pb.y2) - Math.max(a, pb.y1);
      if (ov >= MIN_RELIEF_CUT_MM && (!targetIv || ov > targetIv.ov)) {
        targetIv = { a: round1(a), b: round1(b), ov };
      }
    }
    if (!targetIv) continue;

    const p1 = ensureEuclideanPartStandoff({ x: rx, y: targetIv.a, z: 0 }, 0, 1, allPartGeos);
    const p2 = ensureEuclideanPartStandoff({ x: rx, y: targetIv.b, z: 0 }, 0, -1, allPartGeos);
    const len = p2.y - p1.y;
    if (len < MIN_RELIEF_CUT_MM) continue;

    const check = evaluateReliefSegmentSafety(
      p1,
      p2,
      allPartGeos,
      keepOuterPolygons,
      scanBounds,
      true,
    );
    if (!check.ok) continue;

    const inBalance =
      splitRatio >= RELIEF_AREA_BALANCE_MIN_RATIO &&
      splitRatio <= RELIEF_AREA_BALANCE_MAX_RATIO;
    const tier = inBalance ? 0 : 1;
    const score =
      Math.min(check.minBodySideClear, 120) * 2.0 - Math.abs(splitRatio - 0.5) * 400 - len * 0.5;
    const cand = { p1, p2, tier, score };
    if (isBetterCandidate(cand, bestInternal)) {
      bestInternal = cand;
    }
  }

  const yStartLim = Math.max(scanBounds.minY + 10, pb.y1 + 20);
  const yEndLim = Math.min(scanBounds.maxY - 10, pb.y2 - 20);
  for (let y = yStartLim; y <= yEndLim; y += 5) {
    const ry = round1(y);
    const rowIdx = Math.max(
      0,
      Math.min(pocket.gridRows, Math.round((ry - scanBounds.minY) / cellMm)),
    );
    const splitRatio = prefixY[rowIdx] / totalCells;
    if (splitRatio < 0.25 || splitRatio > 0.75) continue;

    const blocked = getBlockedXIntervalsAtY(
      ry,
      allPartGeos,
      keepOuterPolygons,
      scanBounds,
      RELIEF_STANDOFF_MM,
    );
    const opens = [];
    let curX = scanBounds.minX;
    for (const [a, b] of blocked) {
      if (a > curX + 1) opens.push([curX, a]);
      curX = Math.max(curX, b);
    }
    if (curX < scanBounds.maxX - 1) opens.push([curX, scanBounds.maxX]);

    let targetIv = null;
    for (const [a, b] of opens) {
      const ov = Math.min(b, pb.x2) - Math.max(a, pb.x1);
      if (ov >= MIN_RELIEF_CUT_MM && (!targetIv || ov > targetIv.ov)) {
        targetIv = { a: round1(a), b: round1(b), ov };
      }
    }
    if (!targetIv) continue;

    const p1 = ensureEuclideanPartStandoff({ x: targetIv.a, y: ry, z: 0 }, 1, 0, allPartGeos);
    const p2 = ensureEuclideanPartStandoff({ x: targetIv.b, y: ry, z: 0 }, -1, 0, allPartGeos);
    const len = p2.x - p1.x;
    if (len < MIN_RELIEF_CUT_MM) continue;

    const check = evaluateReliefSegmentSafety(
      p1,
      p2,
      allPartGeos,
      keepOuterPolygons,
      scanBounds,
      true,
    );
    if (!check.ok) continue;

    const inBalance =
      splitRatio >= RELIEF_AREA_BALANCE_MIN_RATIO &&
      splitRatio <= RELIEF_AREA_BALANCE_MAX_RATIO;
    const tier = inBalance ? 0 : 1;
    const score =
      Math.min(check.minBodySideClear, 120) * 2.0 - Math.abs(splitRatio - 0.5) * 400 - len * 0.5;
    const cand = { p1, p2, tier, score };
    if (isBetterCandidate(cand, bestInternal)) {
      bestInternal = cand;
    }
  }

  if (!bestInternal) return null;
  const midX = round1((bestInternal.p1.x + bestInternal.p2.x) * 0.5);
  return enforceOutwardBoundaryDirection(
    makeContourFromPoints([bestInternal.p1, bestInternal.p2], 'frame_relief', {
      reliefKind: 'heavy_pocket_internal',
      pocketId: pocket.id,
      chopX: midX,
      triggerX: midX,
      preserveDirection: false,
    }),
    scanBounds,
  );
}

/**
 * Bộ quét tách riêng cho dải phế liệu đặc dài dọc biên Trên Tầng 2 (Lát 3C-5 — 541.CNC & dải 50–99 mm):
 * - Dùng Opening đĩa tròn Euclidean R = 25 mm trên phần dư sau khi trừ phôi, tôn thừa Tầng 1 và heavyPockets.
 * - Gộp cầu nối qua đoạn hụt cục bộ ngắn (< 500 mm) khi biên Trên không bị tôn thừa chặn;
 *   kiểm tra điều kiện bề rộng [50 .. minShortMm + clearanceMm] theo đa số cột (>= 70%),
 *   chiều dài liên tục > 2000 mm và diện tích >= 0.15 m².
 * - Chia đều thành các khúc <= 1800 mm bằng nhát đứng đặt trên LƯNG PHẲNG của phôi Cấp 0,
 *   né xa mọi khe dọc & khía mí >= 30 mm (cấm chui khe 4 mm), đi từ mép trên phôi + 0.4 mm lên actualYMax,
 *   preserveDirection = true, không đè tôn thừa và giữ liền 100% Khung chữ L (X=0, Y=0).
 */
function detectTopNarrowStripReliefCuts(
  outerMap,
  residualRaw,
  heavyPockets,
  level0PartGeos,
  allPartGeos,
  keepOuterPolygons,
  scanBounds,
  minShortMm,
  clearanceMm,
) {
  const { cols, rows, cellMm } = outerMap;
  const total = cols * rows;
  if (cols < 10 || rows < 10) return [];

  // Trừ thêm toàn bộ các ô thuộc heavyPockets để không xẻ trùng lên mảng đặc nặng đã có xử lý riêng
  const stripRaw = new Uint8Array(residualRaw);
  for (const hp of heavyPockets || []) {
    for (let i = 0; i < hp.cells.length; i += 1) {
      stripRaw[hp.cells[i]] = 0;
    }
  }

  // Opening đĩa tròn R = 25 mm (đường kính 2R = 50 mm): tâm đĩa phải cách cả phôi lẫn biên Trên >= R
  // để bóc sạch mọi dải mỏng < 50 mm (như 31 mm trên Phôi #6 của 541.CNC hoặc u lồi 40 mm)
  const distSq = computeSquaredEDT(stripRaw, cols, rows, 0);
  const openRCells = Math.max(1, TOP_STRIP_OPEN_RADIUS_MM / cellMm);
  const openRSq = openRCells * openRCells;
  const maxErodeRow = rows - openRCells;
  const eroded = new Uint8Array(total);
  let hasEroded = false;
  for (let r = 0; r < rows; r += 1) {
    if (r + 0.5 > maxErodeRow) continue;
    const off = r * cols;
    for (let c = 0; c < cols; c += 1) {
      const i = off + c;
      if (stripRaw[i] && distSq[i] >= openRSq) {
        eroded[i] = 1;
        hasEroded = true;
      }
    }
  }
  if (!hasEroded) return [];

  const opened25 = new Uint8Array(total);
  const distSqToEroded = computeSquaredEDT(eroded, cols, rows, 1);
  for (let i = 0; i < total; i += 1) {
    if (stripRaw[i] && distSqToEroded[i] <= openRSq + 1e-6) {
      opened25[i] = 1;
    }
  }

  // Đo hồ sơ dải dọc biên Trên theo từng cột c = 0..cols-1
  const topRowIdx = rows - 1;
  const colOpenAtTop = new Uint8Array(cols);
  const colFreeAtTop = new Uint8Array(cols);
  const colRawDepth = new Float64Array(cols);

  for (let c = 0; c < cols; c += 1) {
    const topCell = topRowIdx * cols + c;
    const nearTopCell = Math.max(0, topRowIdx - 1) * cols + c;
    if (stripRaw[topCell] || stripRaw[nearTopCell]) {
      colFreeAtTop[c] = 1;
    }
    if (opened25[topCell] || opened25[nearTopCell]) {
      colOpenAtTop[c] = 1;
    }

    // Đếm bề rộng liên tục từ biên Trên xuống vật cản đầu tiên trong stripRaw
    let runRows = 0;
    for (let r = topRowIdx; r >= 0; r -= 1) {
      if (stripRaw[r * cols + c]) {
        runRows += 1;
      } else {
        break;
      }
    }
    colRawDepth[c] = runRows * cellMm;
  }

  // Làm mượt khe 4 mm giữa các phôi bằng Opening 1D cửa sổ 50 mm trên colRawDepth
  const halfSmooth = Math.max(1, Math.floor(TOP_STRIP_MIN_WIDTH_MM / cellMm / 2));
  const er1D = new Float64Array(cols);
  for (let c = 0; c < cols; c += 1) {
    let mn = Number.POSITIVE_INFINITY;
    for (let j = Math.max(0, c - halfSmooth); j <= Math.min(cols - 1, c + halfSmooth); j += 1) {
      if (colRawDepth[j] < mn) mn = colRawDepth[j];
    }
    er1D[c] = mn;
  }
  const smoothDepth = new Float64Array(cols);
  for (let c = 0; c < cols; c += 1) {
    let mx = 0;
    for (let j = Math.max(0, c - halfSmooth); j <= Math.min(cols - 1, c + halfSmooth); j += 1) {
      if (er1D[j] > mx) mx = er1D[j];
    }
    smoothDepth[c] = Math.min(colRawDepth[c], mx);
  }

  // Tách các đoạn cột mở biên Trên (colOpenAtTop === 1), sau đó gộp qua đoạn hụt cục bộ ngắn (< 500 mm)
  // nếu toàn bộ đoạn hụt đó vẫn trống ở biên Trên (colFreeAtTop === 1, không bị tôn thừa hay heavyPocket chặn)
  const rawSpans = [];
  let sStart = -1;
  for (let c = 0; c <= cols; c += 1) {
    if (c < cols && colOpenAtTop[c]) {
      if (sStart < 0) sStart = c;
    } else if (sStart >= 0) {
      rawSpans.push({ c1: sStart, c2: c });
      sStart = -1;
    }
  }
  if (!rawSpans.length) return [];

  const maxBridgeGapCols = Math.floor(500 / cellMm);
  const mergedSpans = [rawSpans[0]];
  for (let i = 1; i < rawSpans.length; i += 1) {
    const prev = mergedSpans[mergedSpans.length - 1];
    const cur = rawSpans[i];
    const gapCols = cur.c1 - prev.c2;
    let bridgeable = gapCols > 0 && gapCols < maxBridgeGapCols;
    if (bridgeable) {
      for (let c = prev.c2; c < cur.c1; c += 1) {
        if (!colFreeAtTop[c]) {
          bridgeable = false;
          break;
        }
      }
    }
    if (bridgeable) {
      prev.c2 = cur.c2;
    } else {
      mergedSpans.push({ ...cur });
    }
  }

  // Thu thập toàn bộ các đoạn G01 ngang trên lưng phẳng phôi Cấp 0 (dài >= 2 * TOP_STRIP_GAP_AVOID_MM = 60 mm)
  const flatTopSegs = [];
  for (const pg of level0PartGeos) {
    const maxY = pg.bounds.maxY;
    for (const seg of pg.contour?.segments || []) {
      if (seg.type !== 'G01') continue;
      if (Math.abs(seg.from.y - seg.to.y) > 0.5) continue;
      const segY = (seg.from.y + seg.to.y) / 2;
      if (segY < maxY - 2.0) continue;
      const sx1 = Math.min(seg.from.x, seg.to.x);
      const sx2 = Math.max(seg.from.x, seg.to.x);
      if (sx2 - sx1 < TOP_STRIP_GAP_AVOID_MM * 2) continue;
      flatTopSegs.push({
        partId: pg.id,
        x1: sx1,
        x2: sx2,
        y: round1(segY),
      });
    }
  }

  const maxStripWidthMm = minShortMm + clearanceMm;
  const minClearKeepMm = 1.0;
  const cuts = [];

  const isKeepClearOfSegment = (p1, p2) => {
    for (const kp of keepOuterPolygons || []) {
      if (!kp.points?.length || !kp.bounds) continue;
      if (
        kp.bounds.x2 < Math.min(p1.x, p2.x) - minClearKeepMm - 1 ||
        kp.bounds.x1 > Math.max(p1.x, p2.x) + minClearKeepMm + 1
      ) {
        continue;
      }
      for (let i = 0; i < kp.points.length; i += 1) {
        const a = kp.points[i];
        const b = kp.points[(i + 1) % kp.points.length];
        if (segmentToSegmentDist(p1, p2, a, b) < minClearKeepMm - 1e-4) {
          return false;
        }
      }
    }
    return true;
  };

  for (const span of mergedSpans) {
    const x1 = round1(scanBounds.minX + span.c1 * cellMm);
    const x2 = round1(Math.min(scanBounds.maxX, scanBounds.minX + span.c2 * cellMm));
    const spanLen = x2 - x1;
    if (spanLen <= TOP_STRIP_MIN_LENGTH_MM) continue;

    let areaMm2 = 0;
    let validCols = 0;
    const totalSpanCols = Math.max(1, span.c2 - span.c1);
    for (let c = span.c1; c < span.c2; c += 1) {
      const d = smoothDepth[c];
      areaMm2 += d * cellMm;
      if (d >= TOP_STRIP_MIN_WIDTH_MM - 0.5 && d <= maxStripWidthMm + 0.5) {
        validCols += 1;
      }
    }

    if (areaMm2 < TOP_STRIP_MIN_AREA_MM2) continue;
    // Khóa đa số cột >= 70% đạt bề rộng đặc [50 .. minShortMm + clearanceMm]
    if (validCols / totalSpanCols < TOP_STRIP_MAJORITY_COL_RATIO) continue;

    const pieces = Math.max(2, Math.ceil(spanLen / TOP_STRIP_MAX_CHUNK_MM));
    for (let k = 1; k < pieces; k += 1) {
      const targetX = round1(x1 + (spanLen * k) / pieces);
      const minXLim = Math.max(scanBounds.minX + TOP_STRIP_GAP_AVOID_MM, x1 + 100);
      const maxXLim = Math.min(scanBounds.maxX - TOP_STRIP_GAP_AVOID_MM, x2 - 100);

      let chosen = null;
      for (let off = 0; off <= 300; off += 5) {
        const probes = off === 0 ? [targetX] : [round1(targetX - off), round1(targetX + off)];
        for (const rx of probes) {
          if (rx < minXLim || rx > maxXLim) continue;
          if (cuts.some((ex) => Math.abs(ex.chopX - rx) < 200)) continue;

          // Tìm đoạn lưng phẳng phôi Cấp 0 chứa trọn băng [rx - 30, rx + 30] (né xa mọi khe 4 mm & khía mí >= 30 mm)
          let hostSeg = null;
          for (const fs of flatTopSegs) {
            if (fs.x1 <= rx - TOP_STRIP_GAP_AVOID_MM && fs.x2 >= rx + TOP_STRIP_GAP_AVOID_MM) {
              if (!hostSeg || fs.y > hostSeg.y) {
                hostSeg = fs;
              }
            }
          }
          if (!hostSeg) continue;

          // Kiểm tra không có phôi hoặc tôn thừa nào khác nhô cao hơn hostSeg.y trong băng [rx - 30, rx + 30]
          let obstructedAbove = false;
          for (const pg of allPartGeos) {
            if (pg.id === hostSeg.partId) continue;
            if (
              pg.bounds.maxX >= rx - TOP_STRIP_GAP_AVOID_MM &&
              pg.bounds.minX <= rx + TOP_STRIP_GAP_AVOID_MM &&
              pg.bounds.maxY > hostSeg.y - 0.5
            ) {
              obstructedAbove = true;
              break;
            }
          }
          if (obstructedAbove) continue;

          const yStart = round1(hostSeg.y + RELIEF_STANDOFF_MM);
          if (yStart > scanBounds.maxY - 0.1) continue;
          const p1 = { x: rx, y: yStart, z: 0 };
          const p2 = { x: rx, y: scanBounds.actualYMax, z: 0 };
          if (p2.y - p1.y < MIN_RELIEF_CUT_MM) continue;

          if (!isKeepClearOfSegment(p1, p2)) continue;
          const check = evaluateReliefSegmentSafety(
            p1,
            p2,
            allPartGeos,
            keepOuterPolygons,
            scanBounds,
          );
          if (!check.ok) continue;

          chosen = { p1, p2, rx };
          break;
        }
        if (chosen) break;
      }

      if (chosen) {
        const c = makeContourFromPoints([chosen.p1, chosen.p2], 'frame_relief', {
          reliefKind: 'top_narrow_strip',
          chopX: chosen.rx,
          triggerX: chosen.rx,
          preserveDirection: true,
        });
        if (c) cuts.push(enforceOutwardBoundaryDirection(c, scanBounds));
      }
    }
  }

  return attachSchedulingMetadata(cuts, allPartGeos);
}

// ============================================================================
// HÀM CHÍNH 2 PHA: computeTier1RemnantPlan -> finalizeTier2RemnantPlan / computeRemnantPlan
// ============================================================================

function computeContourXSpan(contour) {
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  for (const seg of contour?.segments || []) {
    if (seg.from.x < minX) minX = seg.from.x;
    if (seg.from.x > maxX) maxX = seg.from.x;
    if (seg.to.x < minX) minX = seg.to.x;
    if (seg.to.x > maxX) maxX = seg.to.x;
  }
  if (!Number.isFinite(minX)) return { minX: 0, maxX: 0 };
  return { minX: round1(minX), maxX: round1(maxX) };
}

function computeContourCutLength(contour) {
  let len = 0;
  for (const seg of contour?.segments || []) {
    if (seg.type === 'G02' || seg.type === 'G03') {
      const arc = computeArcGeometry(seg.from, seg.to, seg.radius, seg.type);
      len += arc ? Math.abs(arc.sweep) * arc.radius : dist2D(seg.from, seg.to);
    } else {
      len += dist2D(seg.from, seg.to);
    }
  }
  return len;
}

function attachSchedulingMetadata(contours, allPartGeos) {
  return contours.map((c) => {
    const xSpan = computeContourXSpan(c);
    const adjacentPartIds = [];
    for (const pg of allPartGeos) {
      if (pg.bounds.maxX >= xSpan.minX - 20 && pg.bounds.minX <= xSpan.maxX + 20) {
        adjacentPartIds.push(pg.id);
      }
    }
    return {
      ...c,
      minX: xSpan.minX,
      maxX: xSpan.maxX,
      entryX: round1(c.startPoint.x),
      exitX: round1(c.endPoint.x),
      triggerX: c.triggerX ?? xSpan.maxX,
      adjacentPartIds,
    };
  });
}

function createEmptyRemnantPlan(requestedMode, params, scanBounds) {
  return {
    requestedMode,
    effectiveMode: REMNANT_MODES.OFF,
    clearanceMm: params.clearanceMm,
    minShortMm: params.minShortMm,
    minLongMm: params.minLongMm,
    maxSegmentLengthMm: params.maxSegmentLengthMm,
    scanBounds,
    partGeos: [],
    rects: [],
    extendedPolygons: [],
    diagonalRemnants: [],
    inHoleRemnants: [],
    segmentedRects: [],
    splitLines: [],
    keepOuterPolygons: [],
    heavyPockets: [],
    polygons: [],
    remnantContours: [],
    reliefContours: [],
    cutContours: [],
    minRemnantClearanceMm: Number.POSITIVE_INFINITY,
    reliefIntrusionCount: 0,
    totalRemnantAreaM2: 0,
    inHoleAreaM2: 0,
    remnantCount: 0,
    reliefCount: 0,
    handledPocketCount: 0,
    isDenseSmallPartGrid: false,
    remnantCutLengthMm: 0,
    reliefCutLengthMm: 0,
    totalExtraCutLengthMm: 0,
  };
}

/**
 * PHA 1: Tính toàn bộ Tôn thừa giữ lại (Lỗ trống hoàn toàn, Đường chéo sạch, Chữ nhật, Khoanh bám biên)
 * VÀ tách sẵn danh sách túi đặc nặng >= 0.15 m² (sau post-keep Opening R=50 mm) + nhát xẻ dải đặc biên Trên
 * (Opening R=25 mm) kèm bộ nhớ đệm theo pocket.id.
 * Phải chạy TRƯỚC khi dựng bridgeScene / chạy Cắt nối cầu & Cầu nối kiêm chẻ xương.
 */
export function computeTier1RemnantPlan(programOrValidation, options = {}) {
  const defaults = CNC_GUARDRAILS.REMNANT_DEFAULTS;
  const validation =
    programOrValidation?.parts && programOrValidation?.bounds
      ? programOrValidation
      : validateSheet(programOrValidation, {
          maxY: options.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
          excludeRipCutFromYCheck: true,
        });

  const requestedMode = normalizeRemnantMode(options.remnantMode ?? options.mode);
  const clearanceMm = Math.max(
    CNC_GUARDRAILS.MIN_REMNANT_GAP_MM,
    Number(options.clearanceMm) || defaults.CLEARANCE_MM,
  );
  const minShortMm = Math.max(
    40,
    Number(options.minShortMm ?? options.remnantMinShortMm ?? options.minRectYMm) ||
      defaults.MIN_SHORT_EDGE_MM,
  );
  const minLongMm = Math.max(
    minShortMm,
    Number(options.minLongMm ?? options.remnantMinLongMm ?? options.minRectXMm) ||
      defaults.MIN_LONG_EDGE_MM,
  );
  const maxSegmentLengthMm = Math.max(
    200,
    Number(options.maxSegmentLengthMm) || defaults.MAX_SEGMENT_LENGTH_MM,
  );
  const smallPartMaxXMm =
    Number(options.smallPartMaxXMm) || CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.AUTO_MAX_X_MM;
  const smallPartBothMaxMm =
    Number(options.smallPartBothMaxMm ?? options.smallPartBothLtMm) ||
    CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.AUTO_BOTH_MAX_MM;

  const scanBounds = resolveScanBounds(validation, options);

  if (requestedMode === REMNANT_MODES.OFF || scanBounds.maxX <= 10) {
    return {
      isEmpty: true,
      requestedMode,
      effectiveMode: REMNANT_MODES.OFF,
      clearanceMm,
      minShortMm,
      minLongMm,
      maxSegmentLengthMm,
      scanBounds,
      validation,
      allPartGeos: [],
      keepOuterPolygons: [],
      heavyPockets: [],
      rects: [],
      extendedPolygons: [],
      diagonalRemnants: [],
      inHoleRemnants: [],
      segmentedRects: [],
      splitLines: [],
      remnantContours: [],
      isDenseSmallPartGrid: false,
      _reliefByPocketId: new Map(),
      _topStripReliefContours: [],
    };
  }

  const allPartGeos = buildPartGeometries(validation.parts);
  const level0PartGeos = allPartGeos.filter((p) => p.nestingLevel === 0);

  // 1. Dạng (3): Tôn thừa trong lỗ trống hoàn toàn (0 mm cắt thêm, bỏ mọi lỗ có phôi Cấp 2)
  const inHoleRemnants = detectInHoleRemnants(validation, minShortMm, minLongMm);

  // 2. Bản đồ vùng trống Lớp Ngoài + Làm sạch hình học (Opening R = minShortMm / 2)
  const outerMap = buildOuterFreeMap(
    scanBounds,
    level0PartGeos,
    clearanceMm,
    minShortMm,
    GRID_CELL_MM,
  );
  const outerPockets = extractConnectedPockets(
    outerMap.opened,
    outerMap.cols,
    outerMap.rows,
    outerMap.cellMm,
    scanBounds,
    10_000,
  );

  const usedMask = new Uint8Array(outerMap.cols * outerMap.rows);
  const hasCustomRects = Array.isArray(options.customRects) && options.customRects.length > 0;
  const allowBevelAndDiag =
    !hasCustomRects &&
    (requestedMode === REMNANT_MODES.CONTOUR_EXTEND || requestedMode === REMNANT_MODES.SMART);

  // 3. Dạng (2): Cắt 1 đường chéo sạch (chỉ chạy ở Khoanh bám biên & Thông minh)
  const diagRes = allowBevelAndDiag
    ? detectDiagonalRemnants(outerPockets, outerMap, level0PartGeos, allPartGeos, scanBounds, {
        clearanceMm,
        minShortMm,
        minLongMm,
      })
    : { diagonalRemnants: [], diagonalContours: [], usedPocketIds: new Set() };

  for (const diag of diagRes.diagonalRemnants) {
    markPolygonOnMask(diag.points, diag.bounds, outerMap, scanBounds, usedMask);
  }

  // 4. Dạng (1): Khoanh chữ nhật cơ sở (không phân biệt trục X/Y, chống chui góc lõm mí)
  const rectRes = detectRectangleRemnants(
    outerMap,
    outerPockets,
    usedMask,
    allPartGeos,
    scanBounds,
    {
      clearanceMm,
      minShortMm,
      minLongMm,
      maxSegmentLengthMm,
      customRects: options.customRects,
    },
  );

  // 4b. Mở rộng bám biên sạch (hình thang vát chéo + bậc thang vuông góc sạch, giữ 100% customRects)
  const diagPolys = diagRes.diagonalRemnants.map((d) => ({
    id: d.id,
    kind: 'diagonal',
    areaMm2: d.areaMm2,
    areaM2: d.areaM2,
    width: d.width,
    height: d.height,
    bounds: d.bounds,
    points: d.points,
  }));

  const extRes = extendRectanglesAlongBevels(
    rectRes.rects,
    outerMap,
    usedMask,
    level0PartGeos,
    allPartGeos,
    diagPolys,
    scanBounds,
    {
      clearanceMm,
      minShortMm,
      minLongMm,
      maxSegmentLengthMm,
      allowBevelExtension: allowBevelAndDiag,
    },
  );

  const keepOuterPolygons = [...extRes.workingItems, ...diagPolys];
  const rawRemnantContours = [...diagRes.diagonalContours, ...extRes.contours].map((c) =>
    c?.role === 'remnant_cut' ? extendLeftBoundaryExit(c, scanBounds) : c,
  );
  const remnantContours = attachSchedulingMetadata(rawRemnantContours, allPartGeos);

  // 5. Chuẩn bị danh sách túi đặc nặng >= 0.15 m² (Opening R = minShort/2) & dải đặc biên Trên (R = 25 mm) khi SMART
  const residualRaw =
    requestedMode === REMNANT_MODES.SMART
      ? buildPostKeepResidualMask(outerMap, keepOuterPolygons, scanBounds)
      : null;

  const heavyPockets =
    requestedMode === REMNANT_MODES.SMART && residualRaw
      ? extractPostKeepHeavyPockets(
          outerMap,
          residualRaw,
          scanBounds,
          minShortMm,
          keepOuterPolygons,
        )
      : [];

  const totalParts = validation?.parts?.length || 0;
  let smallPartCount = 0;
  for (const p of validation?.parts || []) {
    const w = p.bounds.width;
    const h = p.bounds.height;
    if (w <= smallPartMaxXMm || (w <= smallPartBothMaxMm && h <= smallPartBothMaxMm)) {
      smallPartCount += 1;
    }
  }
  const smallPartRatio = totalParts > 0 ? smallPartCount / totalParts : 0;
  const isDenseSmallPartGrid =
    totalParts >= 10 && smallPartRatio >= SMALL_GRID_PART_RATIO && heavyPockets.length === 0;

  const topStripReliefContours =
    requestedMode === REMNANT_MODES.SMART && residualRaw && !isDenseSmallPartGrid
      ? detectTopNarrowStripReliefCuts(
          outerMap,
          residualRaw,
          heavyPockets,
          level0PartGeos,
          allPartGeos,
          keepOuterPolygons,
          scanBounds,
          minShortMm,
          clearanceMm,
        )
      : [];

  const minRemnantClearanceMm = measureMinClearanceToParts(remnantContours, validation.parts);
  const remnantCutLengthMm = round1(
    remnantContours.reduce((sum, c) => sum + computeContourCutLength(c), 0),
  );

  return {
    isEmpty: false,
    requestedMode,
    effectiveMode: requestedMode,
    clearanceMm,
    minShortMm,
    minLongMm,
    maxSegmentLengthMm,
    scanBounds,
    validation,
    allPartGeos,
    rects: extRes.rects,
    extendedPolygons: extRes.extendedPolygons,
    diagonalRemnants: diagRes.diagonalRemnants,
    inHoleRemnants,
    segmentedRects: extRes.segmentedRects,
    splitLines: extRes.splitLines,
    keepOuterPolygons,
    heavyPockets,
    remnantContours,
    minRemnantClearanceMm,
    remnantCutLengthMm,
    isDenseSmallPartGrid,
    _reliefByPocketId: new Map(),
    _topStripReliefContours: topStripReliefContours,
  };
}

/**
 * PHA 2: Hoàn tất Bảo toàn Khung chữ L (không còn top_frame_split), bỏ qua mọi túi đặc nặng
 * đã được Cầu nối kiêm chẻ xương xử lý (handledPocketIds), gộp thêm nhát xẻ dải đặc dài biên Trên
 * (top_narrow_strip), và cache kết quả theo pocket.id để Auto-Pilot chấm đủ 8 tổ hợp cực nhanh.
 */
export function finalizeTier2RemnantPlan(tier1Plan, validationOverride = null, options = {}) {
  if (!tier1Plan || tier1Plan.isEmpty || tier1Plan.effectiveMode === REMNANT_MODES.OFF) {
    return createEmptyRemnantPlan(
      tier1Plan?.requestedMode ?? REMNANT_MODES.OFF,
      {
        clearanceMm: tier1Plan?.clearanceMm ?? CNC_GUARDRAILS.REMNANT_DEFAULTS.CLEARANCE_MM,
        minShortMm: tier1Plan?.minShortMm ?? CNC_GUARDRAILS.REMNANT_DEFAULTS.MIN_SHORT_EDGE_MM,
        minLongMm: tier1Plan?.minLongMm ?? CNC_GUARDRAILS.REMNANT_DEFAULTS.MIN_LONG_EDGE_MM,
        maxSegmentLengthMm:
          tier1Plan?.maxSegmentLengthMm ?? CNC_GUARDRAILS.REMNANT_DEFAULTS.MAX_SEGMENT_LENGTH_MM,
      },
      tier1Plan?.scanBounds ?? {
        minX: 0,
        maxX: 0,
        minY: 0,
        maxY: CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
        actualXMin: 0,
        actualYMin: 0,
        actualYMax: CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
        partsMinX: 4,
        partsMinY: 4,
        hasRipCut: false,
      },
    );
  }

  const validation = validationOverride ?? tier1Plan.validation;
  const handledSet =
    options.handledPocketIds instanceof Set
      ? options.handledPocketIds
      : new Set(Array.isArray(options.handledPocketIds) ? options.handledPocketIds : []);

  const rawReliefContours = [];
  if (tier1Plan.effectiveMode === REMNANT_MODES.SMART) {
    const cache = tier1Plan._reliefByPocketId ?? new Map();
    for (const pocket of tier1Plan.heavyPockets || []) {
      if (handledSet.has(pocket.id)) continue;
      let cached = cache.get(pocket.id);
      if (cached === undefined) {
        const computedRaw = computeReliefContourForPocket(
          pocket,
          tier1Plan.allPartGeos,
          tier1Plan.keepOuterPolygons,
          tier1Plan.scanBounds,
        );
        const computed = computedRaw
          ? extendLeftBoundaryExit(computedRaw, tier1Plan.scanBounds)
          : null;
        cached = computed ? attachSchedulingMetadata([computed], tier1Plan.allPartGeos)[0] : null;
        cache.set(pocket.id, cached);
      }
      if (cached) {
        rawReliefContours.push(cached);
      }
    }
    if (Array.isArray(tier1Plan._topStripReliefContours) && tier1Plan._topStripReliefContours.length > 0) {
      rawReliefContours.push(...tier1Plan._topStripReliefContours);
    }
  }

  const reliefContours = rawReliefContours;
  const cutContours = [...tier1Plan.remnantContours, ...reliefContours];
  const reliefViolations =
    reliefContours.length > 0 ? checkContoursIntrudeParts(reliefContours, validation.parts) : [];

  const polygons = [...tier1Plan.keepOuterPolygons, ...tier1Plan.inHoleRemnants];
  const totalAreaMm2 = polygons.reduce((sum, p) => sum + (p.areaMm2 || 0), 0);
  const inHoleAreaMm2 = tier1Plan.inHoleRemnants.reduce((sum, p) => sum + (p.areaMm2 || 0), 0);
  const reliefCutLengthMm = round1(
    reliefContours.reduce((sum, c) => sum + computeContourCutLength(c), 0),
  );

  return {
    requestedMode: tier1Plan.requestedMode,
    effectiveMode: tier1Plan.effectiveMode,
    clearanceMm: tier1Plan.clearanceMm,
    minShortMm: tier1Plan.minShortMm,
    minLongMm: tier1Plan.minLongMm,
    maxSegmentLengthMm: tier1Plan.maxSegmentLengthMm,
    scanBounds: tier1Plan.scanBounds,
    partGeos: tier1Plan.allPartGeos ?? [],
    rects: tier1Plan.rects,
    extendedPolygons: tier1Plan.extendedPolygons,
    diagonalRemnants: tier1Plan.diagonalRemnants,
    inHoleRemnants: tier1Plan.inHoleRemnants,
    segmentedRects: tier1Plan.segmentedRects,
    splitLines: tier1Plan.splitLines,
    keepOuterPolygons: tier1Plan.keepOuterPolygons,
    heavyPockets: tier1Plan.heavyPockets,
    polygons,
    remnantContours: tier1Plan.remnantContours,
    reliefContours,
    cutContours,
    minRemnantClearanceMm: tier1Plan.minRemnantClearanceMm,
    reliefIntrusionCount: reliefViolations.length,
    totalRemnantAreaM2: Number((totalAreaMm2 / 1e6).toFixed(3)),
    inHoleAreaM2: Number((inHoleAreaMm2 / 1e6).toFixed(3)),
    remnantCount: polygons.length,
    reliefCount: reliefContours.length,
    handledPocketCount: handledSet.size,
    isDenseSmallPartGrid: tier1Plan.isDenseSmallPartGrid,
    remnantCutLengthMm: tier1Plan.remnantCutLengthMm,
    reliefCutLengthMm,
    totalExtraCutLengthMm: round1(tier1Plan.remnantCutLengthMm + reliefCutLengthMm),
  };
}

export function computeRemnantPlan(programOrValidation, options = {}) {
  const tier1 = options.tier1Plan ?? computeTier1RemnantPlan(programOrValidation, options);
  return finalizeTier2RemnantPlan(tier1, tier1.validation, {
    handledPocketIds: options.handledPocketIds,
  });
}
