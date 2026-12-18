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
const MIN_TOP_MEAT_MM = CNC_GUARDRAILS.REMNANT_DEFAULTS.MIN_TOP_MEAT_MM;
const HEAVY_POCKET_MIN_AREA_MM2 = CNC_GUARDRAILS.REMNANT_DEFAULTS.HEAVY_POCKET_MIN_AREA_MM2;
const SMALL_GRID_PART_RATIO = CNC_GUARDRAILS.REMNANT_DEFAULTS.SMALL_GRID_PART_RATIO;
const BEVEL_EXTEND_MIN_GAIN_MM2 = CNC_GUARDRAILS.REMNANT_DEFAULTS.BEVEL_EXTEND_MIN_GAIN_MM2;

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
    edges.push({ a: polygon[i], b: polygon[(i + 1) % polygon.length] });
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

function distanceSegmentToPart(p1, p2, partGeo) {
  const segMinX = Math.min(p1.x, p2.x);
  const segMaxX = Math.max(p1.x, p2.x);
  const segMinY = Math.min(p1.y, p2.y);
  const segMaxY = Math.max(p1.y, p2.y);

  const dxBox = Math.max(0, partGeo.bounds.minX - segMaxX, segMinX - partGeo.bounds.maxX);
  const dyBox = Math.max(0, partGeo.bounds.minY - segMaxY, segMinY - partGeo.bounds.maxY);
  const lowerBound = Math.hypot(dxBox, dyBox);

  if (lowerBound <= EPS && partGeo.polygon.length >= 3) {
    if (
      isPointInPolygon(p1, partGeo.polygon) ||
      isPointInPolygon(p2, partGeo.polygon) ||
      isPointInPolygon({ x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 }, partGeo.polygon)
    ) {
      return 0;
    }
  }

  let minD = Number.POSITIVE_INFINITY;
  for (const edge of partGeo.edges) {
    const d = segmentToSegmentDist(p1, p2, edge.a, edge.b);
    if (d === 0) return 0;
    if (d < minD) minD = d;
  }
  return minD;
}

function distanceRectToPart(rect, partGeo) {
  const { x1, y1, x2, y2 } = rect;
  const b = partGeo.bounds;

  const dxBox = Math.max(0, b.minX - x2, x1 - b.maxX);
  const dyBox = Math.max(0, b.minY - y2, y1 - b.maxY);
  if (Math.hypot(dxBox, dyBox) <= EPS) {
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

  let minD = Number.POSITIVE_INFINITY;
  for (const [ra, rb] of rectEdges) {
    const d = distanceSegmentToPart(ra, rb, partGeo);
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
    const d = distanceRectToPart(rect, partGeo);
    if (d < minD) minD = d;
    if (minD === 0) return 0;
  }
  return minD;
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

function minDistanceSegmentToParts(p1, p2, partGeos) {
  const segMinX = Math.min(p1.x, p2.x);
  const segMaxX = Math.max(p1.x, p2.x);
  const segMinY = Math.min(p1.y, p2.y);
  const segMaxY = Math.max(p1.y, p2.y);

  let minD = Number.POSITIVE_INFINITY;
  for (const partGeo of partGeos) {
    const b = partGeo.bounds;
    const dxBox = Math.max(0, b.minX - segMaxX, segMinX - b.maxX);
    const dyBox = Math.max(0, b.minY - segMaxY, segMinY - b.maxY);
    if (Math.hypot(dxBox, dyBox) >= minD) continue;
    const d = distanceSegmentToPart(p1, p2, partGeo);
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
    const b = partGeo.bounds;
    const cStart = Math.max(0, Math.floor((b.minX - scanBounds.minX - cellMm) / cellMm));
    const cEnd = Math.min(cols - 1, Math.ceil((b.maxX - scanBounds.minX + cellMm) / cellMm));
    const rStart = Math.max(0, Math.floor((b.minY - scanBounds.minY - cellMm) / cellMm));
    const rEnd = Math.min(rows - 1, Math.ceil((b.maxY - scanBounds.minY + cellMm) / cellMm));

    for (let r = rStart; r <= rEnd; r += 1) {
      const cy = scanBounds.minY + (r + 0.5) * cellMm;
      const off = r * cols;
      for (let c = cStart; c <= cEnd; c += 1) {
        if (!freeRaw[off + c]) continue;
        const cx = scanBounds.minX + (c + 0.5) * cellMm;
        if (partGeo.polygon.length >= 3 && isPointInPolygon({ x: cx, y: cy }, partGeo.polygon)) {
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
    const hb = hole.bounds;
    const hw = round1(hb.maxX - hb.minX);
    const hh = round1(hb.maxY - hb.minY);
    if (Math.min(hw, hh) < minShortMm - 0.5 || Math.max(hw, hh) < minLongMm - 0.5) continue;

    const holeGeo = buildItemGeometry(hole, 3);
    const holePolyArea = polygonAreaAbs(holeGeo.polygon);
    const children = allParts.filter((p) => p.parentId === hole.id);

    // Trường hợp 1: Lỗ trống hoàn toàn (không có phôi Cấp 2 lồng bên trong)
    if (children.length === 0) {
      const boxArea = hw * hh;
      if (boxArea > EPS && holePolyArea / boxArea >= 0.94) {
        const width = hw;
        const height = hh;
        const areaMm2 = width * height;
        results.push({
          id: `hole-rem-${seq++}`,
          kind: 'in_hole',
          holeId: hole.id,
          isFullHole: true,
          x1: round1(hb.minX),
          y1: round1(hb.minY),
          x2: round1(hb.maxX),
          y2: round1(hb.maxY),
          width,
          height,
          areaMm2,
          areaM2: Number((areaMm2 / 1e6).toFixed(3)),
          points: [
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
        continue;
      }
    }

    // Trường hợp 2: Lỗ có chứa phôi Cấp 2 con (hoặc lỗ không phải hình chữ nhật)
    const cellMm = GRID_CELL_MM;
    const cols = Math.max(1, Math.floor(hw / cellMm));
    const rows = Math.max(1, Math.floor(hh / cellMm));
    const mask = new Uint8Array(cols * rows);
    const childGeos = buildPartGeometries(children);

    for (let r = 0; r < rows; r += 1) {
      const cy = hb.minY + (r + 0.5) * cellMm;
      const off = r * cols;
      for (let c = 0; c < cols; c += 1) {
        const cx = hb.minX + (c + 0.5) * cellMm;
        const pt = { x: cx, y: cy };
        if (!isPointInPolygon(pt, holeGeo.polygon)) continue;
        let insideChild = false;
        for (const cg of childGeos) {
          if (
            cx >= cg.bounds.minX &&
            cx <= cg.bounds.maxX &&
            cy >= cg.bounds.minY &&
            cy <= cg.bounds.maxY &&
            isPointInPolygon(pt, cg.polygon)
          ) {
            insideChild = true;
            break;
          }
        }
        if (!insideChild) mask[off + c] = 1;
      }
    }

    const used = new Uint8Array(cols * rows);
    for (let iter = 0; iter < 2; iter += 1) {
      const cand = findLargestRectOnBinaryGrid(
        mask,
        used,
        cols,
        rows,
        cellMm,
        hb.minX,
        hb.minY,
        hb.maxX,
        hb.maxY,
        minShortMm,
        minLongMm,
      );
      if (!cand) break;

      for (let r = cand.r1; r < cand.r2; r += 1) {
        for (let c = cand.c1; c < cand.c2; c += 1) {
          used[r * cols + c] = 1;
        }
      }

      // Tinh chỉnh sát biên lỗ và sát biên phôi Cấp 2 (lề 0.1 mm vì không cắt thêm đường nào)
      let x1 = cand.x1;
      let x2 = cand.x2;
      let y1 = cand.y1;
      let y2 = cand.y2;

      const isSubRectClean = (rx1, rx2, ry1, ry2) => {
        if (rx1 < hb.minX - 0.1 || rx2 > hb.maxX + 0.1 || ry1 < hb.minY - 0.1 || ry2 > hb.maxY + 0.1) {
          return false;
        }
        const rect = { x1: rx1, x2: rx2, y1: ry1, y2: ry2 };
        if (childGeos.length > 0 && minDistanceRectToParts(rect, childGeos) < 0.1) return false;
        const corners = [
          { x: rx1 + 0.5, y: ry1 + 0.5 },
          { x: rx2 - 0.5, y: ry1 + 0.5 },
          { x: rx2 - 0.5, y: ry2 - 0.5 },
          { x: rx1 + 0.5, y: ry2 - 0.5 },
        ];
        return corners.every((pt) => isPointInPolygon(pt, holeGeo.polygon));
      };

      const expand = (getter, setter, limit) => {
        const start = getter();
        if (Math.abs(limit - start) < 0.2) return;
        let lo = 0;
        let hi = 1;
        for (let k = 0; k < 14; k += 1) {
          const mid = (lo + hi) / 2;
          const val = start + (limit - start) * mid;
          const next = { x1, x2, y1, y2 };
          setter(next, val);
          if (isSubRectClean(next.x1, next.x2, next.y1, next.y2)) lo = mid;
          else hi = mid;
        }
        const bestVal = round1(start + (limit - start) * lo);
        const finalBox = { x1, x2, y1, y2 };
        setter(finalBox, bestVal);
        if (isSubRectClean(finalBox.x1, finalBox.x2, finalBox.y1, finalBox.y2)) {
          x1 = finalBox.x1;
          x2 = finalBox.x2;
          y1 = finalBox.y1;
          y2 = finalBox.y2;
        }
      };

      expand(() => x1, (o, v) => { o.x1 = v; }, hb.minX);
      expand(() => x2, (o, v) => { o.x2 = v; }, hb.maxX);
      expand(() => y1, (o, v) => { o.y1 = v; }, hb.minY);
      expand(() => y2, (o, v) => { o.y2 = v; }, hb.maxY);

      const width = round1(x2 - x1);
      const height = round1(y2 - y1);
      if (Math.min(width, height) < minShortMm - 0.5 || Math.max(width, height) < minLongMm - 0.5) {
        continue;
      }

      const areaMm2 = width * height;
      results.push({
        id: `hole-rem-${seq++}`,
        kind: 'in_hole',
        holeId: hole.id,
        isFullHole: false,
        x1,
        y1,
        x2,
        y2,
        width,
        height,
        areaMm2,
        areaM2: Number((areaMm2 / 1e6).toFixed(3)),
        points: [
          { x: x1, y: y1 },
          { x: x2, y: y1 },
          { x: x2, y: y2 },
          { x: x1, y: y2 },
        ],
        bounds: { x1, y1, x2, y2 },
        cutLengthMm: 0,
      });
    }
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
  return minDistanceRectToParts(rect, partGeos) >= clearanceMm;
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
  const scanBounds = resolveScanBounds(validation, options);
  const partGeos = buildPartGeometries(validation.parts);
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

    for (let iter = 0; iter < 8; iter += 1) {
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

      // Đánh dấu tạm các ô ứng viên để không lặp vô hạn nếu ứng viên bị loại
      for (let r = cand.r1; r < cand.r2; r += 1) {
        for (let c = cand.c1; c < cand.c2; c += 1) {
          localUsed[r * cols + c] = 1;
        }
      }

      const refined = refineRectEdges(cand, allPartGeos, clearanceMm, scanBounds, rects);
      if (!refined) continue;

      const w = round1(refined.x2 - refined.x1);
      const h = round1(refined.y2 - refined.y1);
      const shortEdge = Math.min(w, h);
      const longEdge = Math.max(w, h);
      if (shortEdge < minShortMm - 0.5 || longEdge < minLongMm - 0.5) continue;

      // Phương án A — Chống chui góc lõm mí trên túi cong/vát lớn (ví dụ 304.CNC):
      // Nếu hình chữ nhật quá mảnh (< 130 mm) nằm trong 1 túi lớn (>= 0.15 m²) nhưng chỉ thu hồi < 40% túi
      // thì bỏ qua để cả túi cong được xẻ đôi bảo toàn Khung chữ L gọn sạch.
      const centerCol = Math.min(cols - 1, Math.max(0, Math.floor(((refined.x1 + refined.x2) / 2 - scanBounds.minX) / cellMm)));
      const centerRow = Math.min(rows - 1, Math.max(0, Math.floor(((refined.y1 + refined.y2) / 2 - scanBounds.minY) / cellMm)));
      const hostPocketArea = cellPocketArea[centerRow * cols + centerCol] || 0;
      const rectArea = w * h;
      if (shortEdge < 130 && hostPocketArea >= 150_000 && rectArea / hostPocketArea < 0.4) {
        continue;
      }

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
  // Lấy mẫu các đỉnh & điểm giữa cạnh của A trong B và ngược lại (thu vào 1.5 mm tránh chạm biên hợp lệ)
  const checkInside = (poly1, poly2) => {
    const cx = poly1.reduce((s, p) => s + p.x, 0) / poly1.length;
    const cy = poly1.reduce((s, p) => s + p.y, 0) / poly1.length;
    if (isPointInPolygon({ x: cx, y: cy }, poly2)) return true;
    for (let i = 0; i < poly1.length; i += 1) {
      const p = poly1[i];
      const q = poly1[(i + 1) % poly1.length];
      const mid = { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
      for (const probe of [p, mid]) {
        const dx = cx - probe.x;
        const dy = cy - probe.y;
        const l = Math.hypot(dx, dy);
        if (l < 1) continue;
        const shrunk = { x: probe.x + (dx / l) * 2, y: probe.y + (dy / l) * 2 };
        if (isPointInPolygon(shrunk, poly2)) return true;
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
 * Thử mở rộng 1 cạnh ('left' | 'right') của hình chữ nhật thành hình thang vuông sạch
 * khi tiếp giáp cạnh vát/nghiêng của phôi (ví dụ #1 áp Part #7 và #3 áp Part #5 trên 641.CNC).
 */
function tryExtendRectHorizontally(
  rect,
  side,
  level0PartGeos,
  allPartGeos,
  otherPolygons,
  scanBounds,
  clearanceMm,
) {
  const isLeft = side === 'left';
  if (isLeft && rect.touchesLeft) return null;
  if (!isLeft && rect.touchesRight) return null;

  const y1 = rect.y1;
  const y2 = rect.y2;
  const height = y2 - y1;
  if (height < 120) return null;

  const edgeX = isLeft ? rect.x1 : rect.x2;
  const searchMinX = isLeft ? Math.max(scanBounds.minX, edgeX - 700) : edgeX - 15;
  const searchMaxX = isLeft ? edgeX + 15 : Math.min(scanBounds.maxX, edgeX + 700);

  // Tìm các đoạn G01 vát nghiêng (>= 180 mm, góc 12°-78°) của phôi Cấp 0 nằm kề cạnh mở
  const bevelSegs = [];
  for (const pg of level0PartGeos) {
    if (
      pg.bounds.maxX < searchMinX - 20 ||
      pg.bounds.minX > searchMaxX + 20 ||
      pg.bounds.maxY < y1 - 40 ||
      pg.bounds.minY > y2 + 40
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

      const midX = (seg.from.x + seg.to.x) / 2;
      if (isLeft && midX > edgeX + 12) continue;
      if (!isLeft && midX < edgeX - 12) continue;
      bevelSegs.push({ seg, partGeo: pg, dx, dy, len });
    }
  }

  if (bevelSegs.length === 0) return null;

  // Nếu ngay phía trên/dưới hình chữ nhật có 1 mảng tôn thừa kề sát (khe hở dải mỏng <= 12 mm),
  // thử mở rộng luôn cạnh trên/dưới chạm đúng biên mảng kề đó để triệt tiêu dải rác mỏng & khử trùng biên chung
  const yBandCandidates = [{ yBot: y1, yTop: y2 }];
  if (!rect.touchesTop) {
    for (const op of otherPolygons) {
      const ob = op.bounds;
      if (!ob) continue;
      const gap = ob.y1 - y2;
      if (gap > 0.05 && gap <= 12) {
        const xOv = Math.min(rect.x2, ob.x2) - Math.max(rect.x1, ob.x1);
        if (xOv >= 100) {
          yBandCandidates.push({ yBot: y1, yTop: round1(ob.y1) });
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
          yBandCandidates.push({ yBot: round1(ob.y2), yTop: y2 });
          break;
        }
      }
    }
  }

  let best = null;

  for (const { yBot, yTop } of yBandCandidates) {
    const yTopExt = rect.touchesTop ? scanBounds.actualYMax : yTop;
    const yBotExt = rect.touchesBottom ? scanBounds.actualYMin : yBot;
    const isVertSnapped = yBot !== y1 || yTop !== y2;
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

    // Cho phép đỉnh chạm mép đã khép dải mỏng lùi nhẹ vào trong tối đa 25 mm theo đúng đường vát
    const backAllowance = isVertSnapped ? 25 : 0;
    for (const cand of candidates) {
      let xBot = isLeft
        ? Math.max(scanBounds.minX, Math.min(edgeX + backAllowance, cand.xBot))
        : Math.min(scanBounds.maxX, Math.max(edgeX - backAllowance, cand.xBot));
      let xTop = isLeft
        ? Math.max(scanBounds.minX, Math.min(edgeX + backAllowance, cand.xTop))
        : Math.min(scanBounds.maxX, Math.max(edgeX - backAllowance, cand.xTop));

      // Phải thực sự mở rộng dạng vát (1 đầu lệch >= 40 mm so với edgeX)
      const maxShift = isLeft ? Math.max(edgeX - xBot, edgeX - xTop) : Math.max(xBot - edgeX, xTop - edgeX);
      if (maxShift < 40) continue;

      const testAndAdjust = (xb, xt) => {
        for (let shift = 0; shift <= 25; shift += 1) {
          const s = isLeft ? shift : -shift;
          const tBot = round1(isLeft ? Math.min(edgeX + backAllowance, xb + s) : Math.max(edgeX - backAllowance, xb + s));
          const tTop = round1(isLeft ? Math.min(edgeX + backAllowance, xt + s) : Math.max(edgeX - backAllowance, xt + s));

          const minW = isLeft
            ? Math.min(rect.x2 - tBot, rect.x2 - tTop)
            : Math.min(tBot - rect.x1, tTop - rect.x1);
          if (minW < 100) continue;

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

          // Nếu có mở rộng dọc (snap biên chung), kiểm tra luôn cạnh ngang mới cách phôi >= clearanceMm
          if (yTop !== y2) {
            const topEdgeClear = minDistanceSegmentToParts(
              { x: isLeft ? tTop : rect.x1, y: yTop },
              { x: isLeft ? rect.x2 : tTop, y: yTop },
              allPartGeos,
            );
            if (topEdgeClear < clearanceMm) continue;
          }
          if (yBot !== y1) {
            const botEdgeClear = minDistanceSegmentToParts(
              { x: isLeft ? tBot : rect.x1, y: yBot },
              { x: isLeft ? rect.x2 : tBot, y: yBot },
              allPartGeos,
            );
            if (botEdgeClear < clearanceMm) continue;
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
          if (gainMm2 < BEVEL_EXTEND_MIN_GAIN_MM2) return null;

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
      if (
        ok &&
        (!best ||
          (ok.snappedSharedEdge && !best.snappedSharedEdge) ||
          (ok.snappedSharedEdge === best.snappedSharedEdge && ok.gainMm2 > best.gainMm2))
      ) {
        best = ok;
      }
    }
  }

  return best;
}

/**
 * Thu thập tập đoạn thẳng ngăn bên trong cho 1 mảng tôn thừa (chữ nhật hoặc hình thang mở rộng),
 * tuyệt đối cấm cắt đè 4 biên ngoài.
 */
function buildRawBoundarySegmentsForKeepItem(item, scanBounds, maxSegmentLengthMm) {
  const rawSegs = [];
  const splitLines = [];
  const segmentedRects = [];

  if (item.kind === 'extended') {
    const r = item.baseRect;
    const yTopExt = r.touchesTop ? scanBounds.actualYMax : item.y2;
    const yBotExt = r.touchesBottom ? scanBounds.actualYMin : item.y1;
    const xLeftExt = r.touchesLeft ? scanBounds.actualXMin : item.x1;

    const pBL = item.points[0];
    const pBR = item.points[1];
    const pTR = item.points[2];
    const pTL = item.points[3];

    // Cạnh dưới
    if (!r.touchesBottom) {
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

  return { rawSegs, splitLines, segmentedRects };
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

    if (!isHoriz && !isVert) {
      accepted.push(seg);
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
 * Ghép các đoạn ngăn đã khử trùng thành chuỗi polyline liền mạch, khóa preserveDirection
 * từ trong tấm ra biên ngoài (tách đôi chuỗi chữ U nếu cả 2 đầu chạm biên ngoài Y > maxY).
 */
function chainSegmentsIntoSafeContours(segments, scanBounds, remnantKind = 'rectangle') {
  const remaining = segments.map((s) => ({
    ownerId: s.ownerId,
    a: { x: round1(s.from.x), y: round1(s.from.y) },
    b: { x: round1(s.to.x), y: round1(s.to.y) },
  }));

  const chains = [];
  while (remaining.length > 0) {
    const first = remaining.shift();
    const pts = [first.a, first.b];
    const ownerId = first.ownerId;
    let extended = true;
    while (extended) {
      extended = false;
      for (let i = 0; i < remaining.length; i += 1) {
        const e = remaining[i];
        if (e.ownerId !== ownerId) continue;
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
      const splitIdx = 1;
      const leg1 = [...rawPts.slice(0, splitIdx + 1)].reverse();
      const leg2 = rawPts.slice(splitIdx);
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

/**
 * Nâng cấp tập hình chữ nhật cơ sở sang Khoanh bám biên (hình thang vuông / đa giác lồi sạch)
 * cho chế độ CONTOUR_EXTEND và SMART, kèm khử trùng cạnh dùng chung.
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
  const { clearanceMm, maxSegmentLengthMm, allowBevelExtension } = options;

  const workingItems = baseRects.map((r) => ({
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
        );
        if (ext && (!bestExt || ext.gainMm2 > bestExt.gainMm2)) {
          bestExt = ext;
        }
      }

      if (bestExt) {
        workingItems[i] = {
          id: rect.id,
          kind: 'extended',
          baseRect: rect,
          extendedSide: bestExt.side,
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
          touchesBottom: rect.touchesBottom,
          touchesTop: rect.touchesTop,
        };

        // Đánh dấu phần tam giác mở rộng thêm lên usedMask để Tầng 2 né 100%
        const { cols, rows, cellMm } = outerMap;
        const b = bestExt.bounds;
        for (let r = 0; r < rows; r += 1) {
          const cy = scanBounds.minY + (r + 0.5) * cellMm;
          if (cy < b.y1 - 5 || cy > b.y2 + 5) continue;
          for (let c = 0; c < cols; c += 1) {
            const cx = scanBounds.minX + (c + 0.5) * cellMm;
            if (cx < b.x1 - 5 || cx > b.x2 + 5) continue;
            if (isPointInPolygon({ x: cx, y: cy }, bestExt.points)) {
              usedMask[r * cols + c] = 1;
            }
          }
        }
      }
    }
  }

  // Tập hợp đoạn cắt từ tất cả mảng (hình chữ nhật + hình thang bám biên), khử trùng biên chung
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
      preserveDirection: firstOut || lastOut,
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

function getBlockedYIntervalsAtX(x, allPartGeos, keepPolygons, scanBounds, standoffMm) {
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
    if (x < bMinX - 0.5 || x > bMaxX + 0.5) continue;
    const ivs = verticalLinePolygonYIntervals(x, kp.points, kp.bounds);
    for (const [a, b] of ivs) {
      const lo = a <= scanBounds.minY + 1 ? yLow : a - 0.5;
      const hi = b >= scanBounds.maxY - 1 ? yHigh : b + 0.5;
      blocked.push([Math.max(yLow, lo), Math.min(yHigh, hi)]);
    }
  }

  return mergeIntervals(blocked, 0.2);
}

function getBlockedXIntervalsAtY(y, allPartGeos, keepPolygons, scanBounds, standoffMm) {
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
    if (y < bMinY - 0.5 || y > bMaxY + 0.5) continue;
    const ivs = horizontalLinePolygonXIntervals(y, kp.points, kp.bounds);
    for (const [a, b] of ivs) {
      const lo = a <= scanBounds.minX + 1 ? xLow : a - 0.5;
      const hi = b >= scanBounds.maxX - 1 ? xHigh : b + 0.5;
      blocked.push([Math.max(xLow, lo), Math.min(xHigh, hi)]);
    }
  }

  return mergeIntervals(blocked, 0.2);
}

/**
 * Chống xẻ chui khe hẹp (< 30 mm giữa 2 phôi) và chống cắt khi thịt tôn nối mép trên mỏng (< 30 mm).
 * Triệt tiêu triệt để lỗi xẻ khe hẹp 6.2 mm tại X ≈ 3648.4 trên 641.CNC và khe 4 mm trên 16617.CNC / 292.CNC.
 */
function isCorridorClearForRelief(p1, p2, allPartGeos, scanBounds, isTopFrameSplit = false) {
  const isVertical = Math.abs(p1.x - p2.x) <= 0.25;
  const isHorizontal = Math.abs(p1.y - p2.y) <= 0.25;

  if (isVertical) {
    const rx = (p1.x + p2.x) / 2;
    const yLo = Math.min(p1.y, p2.y);
    const yHi = Math.min(scanBounds.maxY, Math.max(p1.y, p2.y));

    // Khóa 2 (chỉ cho top_frame_split): phần thịt tôn nối mép trên tại vùng rx ± 15 mm phải >= 30 mm
    if (isTopFrameSplit) {
      const halfWin = MIN_TOP_MEAT_MM * 0.5;
      let localMaxPartY = 0;
      for (const pg of allPartGeos) {
        if (pg.bounds.maxX < rx - halfWin || pg.bounds.minX > rx + halfWin) continue;
        // Kiểm tra giao thực tế của các cạnh phôi với dải [rx - halfWin, rx + halfWin]
        for (const edge of pg.edges) {
          const eMinX = Math.min(edge.a.x, edge.b.x);
          const eMaxX = Math.max(edge.a.x, edge.b.x);
          if (eMaxX < rx - halfWin || eMinX > rx + halfWin) continue;
          const eMaxY = Math.max(edge.a.y, edge.b.y);
          if (eMaxY > localMaxPartY) localMaxPartY = eMaxY;
        }
      }
      if (scanBounds.maxY - localMaxPartY < MIN_TOP_MEAT_MM - 0.1) {
        return false;
      }
    }

    // Khóa 1: Cấm đi dọc trong khe hẹp < 30 mm giữa 2 phôi (kiểm tra dọc thân đoạn)
    const span = yHi - yLo;
    const steps = Math.max(3, Math.ceil(span / 10));
    for (let i = 1; i < steps; i += 1) {
      const y = yLo + (span * i) / steps;
      let dLeft = Number.POSITIVE_INFINITY;
      let dRight = Number.POSITIVE_INFINITY;
      for (const pg of allPartGeos) {
        if (y < pg.bounds.minY - 0.5 || y > pg.bounds.maxY + 0.5) continue;
        const ivs = horizontalLinePolygonXIntervals(y, pg.polygon, pg.bounds);
        for (const [a, b] of ivs) {
          if (b <= rx + 0.2) {
            const d = rx - b;
            if (d < dLeft) dLeft = d;
          } else if (a >= rx - 0.2) {
            const d = a - rx;
            if (d < dRight) dRight = d;
          } else {
            return false;
          }
        }
      }
      if (dLeft < 500 && dRight < 500 && dLeft + dRight < MIN_RELIEF_CORRIDOR_WIDTH_MM) {
        return false;
      }
    }
    return true;
  }

  if (isHorizontal) {
    const ry = (p1.y + p2.y) / 2;
    const xLo = Math.max(scanBounds.minX, Math.min(p1.x, p2.x));
    const xHi = Math.max(p1.x, p2.x);
    const span = xHi - xLo;
    const steps = Math.max(3, Math.ceil(span / 10));
    for (let i = 1; i < steps; i += 1) {
      const x = xLo + (span * i) / steps;
      let dBot = Number.POSITIVE_INFINITY;
      let dTop = Number.POSITIVE_INFINITY;
      for (const pg of allPartGeos) {
        if (x < pg.bounds.minX - 0.5 || x > pg.bounds.maxX + 0.5) continue;
        const ivs = verticalLinePolygonYIntervals(x, pg.polygon, pg.bounds);
        for (const [a, b] of ivs) {
          if (b <= ry + 0.2) {
            const d = ry - b;
            if (d < dBot) dBot = d;
          } else if (a >= ry - 0.2) {
            const d = a - ry;
            if (d < dTop) dTop = d;
          } else {
            return false;
          }
        }
      }
      if (dBot < 500 && dTop < 500 && dBot + dTop < MIN_RELIEF_CORRIDOR_WIDTH_MM) {
        return false;
      }
    }
    return true;
  }

  return true;
}

function isReliefSegmentSafe(p1, p2, allPartGeos, keepPolygons, scanBounds, isTopFrameSplit = false) {
  if (dist2D(p1, p2) < MIN_RELIEF_CUT_MM) return false;
  for (const pg of allPartGeos) {
    if (doesSegmentIntrudePart(p1, p2, pg, 0.2)) return false;
  }
  const minD = minDistanceSegmentToParts(p1, p2, allPartGeos);
  if (minD < 0.3) return false;

  const samples = Math.max(5, Math.ceil(dist2D(p1, p2) / 10));
  for (let i = 1; i < samples; i += 1) {
    const t = i / samples;
    const pt = { x: p1.x + (p2.x - p1.x) * t, y: p1.y + (p2.y - p1.y) * t };
    for (const kp of keepPolygons) {
      if (kp.points?.length >= 3 && isPointInPolygon(pt, kp.points)) return false;
    }
  }

  return isCorridorClearForRelief(p1, p2, allPartGeos, scanBounds, isTopFrameSplit);
}

function buildLFrameReliefContours(
  outerMap,
  usedMask,
  allPartGeos,
  keepOuterPolygons,
  remnantContours,
  scanBounds,
  validation,
  options,
) {
  const { topFramePitchMm, smallPartMaxXMm, smallPartBothMaxMm } = options;
  const { cols, rows, cellMm, opened } = outerMap;

  const remMask = new Uint8Array(cols * rows);
  for (let i = 0; i < remMask.length; i += 1) {
    if (opened[i] && !usedMask[i]) remMask[i] = 1;
  }
  const residualPockets = extractConnectedPockets(
    remMask,
    cols,
    rows,
    cellMm,
    scanBounds,
    HEAVY_POCKET_MIN_AREA_MM2,
  );

  const reliefContours = [];
  let heavyPocketCount = 0;

  for (const pocket of residualPockets) {
    const pb = pocket.bounds;
    const shortDim = Math.min(pb.width, pb.height);
    const longDim = Math.max(pb.width, pb.height);
    if (shortDim < 140 || longDim < 250) continue;
    if (!pocket.touchesTop && !pocket.touchesBottom && !pocket.touchesLeft) continue;

    heavyPocketCount += 1;

    if (pocket.touchesTop) {
      let best = null;
      const xStart = Math.max(scanBounds.minX + 10, pb.x1 + 20);
      const xEnd = Math.min(scanBounds.maxX - 10, pb.x2 - 20);
      for (let x = xStart; x <= xEnd; x += 5) {
        const rx = round1(x);
        const blocked = getBlockedYIntervalsAtX(rx, allPartGeos, keepOuterPolygons, scanBounds, RELIEF_STANDOFF_MM);
        let yStart = scanBounds.actualYMin;
        for (const [, b] of blocked) {
          if (b < scanBounds.actualYMax - 1 && b > yStart) yStart = b;
        }
        const topBlocked = blocked.some(([a, b]) => scanBounds.actualYMax >= a && scanBounds.actualYMax <= b);
        if (topBlocked) continue;

        yStart = round1(Math.max(pb.y1, yStart));
        const p1 = { x: rx, y: yStart, z: 0 };
        const p2 = { x: rx, y: scanBounds.actualYMax, z: 0 };
        const len = p2.y - p1.y;
        if (len < MIN_RELIEF_CUT_MM) continue;
        if (!isReliefSegmentSafe(p1, p2, allPartGeos, keepOuterPolygons, scanBounds, false)) continue;

        const score = len - Math.abs(rx - pocket.centroid.x) * 1.1;
        if (!best || score > best.score) {
          best = { p1, p2, rx, score };
        }
      }
      if (best) {
        const c = makeContourFromPoints([best.p1, best.p2], 'frame_relief', {
          reliefKind: 'heavy_pocket_top',
          chopX: best.rx,
          triggerX: best.rx,
          preserveDirection: true,
        });
        if (c) reliefContours.push(c);
      }
    } else if (pocket.touchesBottom) {
      let best = null;
      const xStart = Math.max(scanBounds.minX + 10, pb.x1 + 20);
      const xEnd = Math.min(scanBounds.maxX - 10, pb.x2 - 20);
      const stopY = round1(Math.max(1.0, scanBounds.partsMinY));

      for (let x = xStart; x <= xEnd; x += 5) {
        const rx = round1(x);
        const blocked = getBlockedYIntervalsAtX(rx, allPartGeos, keepOuterPolygons, scanBounds, RELIEF_STANDOFF_MM);
        const botBlocked = blocked.some(([a, b]) => stopY >= a && stopY <= b);
        if (botBlocked) continue;

        let yStart = pb.y2;
        for (const [a] of blocked) {
          if (a > stopY + 1 && a < yStart) yStart = a;
        }
        yStart = round1(Math.min(pb.y2, yStart));
        const p1 = { x: rx, y: yStart, z: 0 };
        const p2 = { x: rx, y: stopY, z: 0 };
        const len = p1.y - p2.y;
        if (len < MIN_RELIEF_CUT_MM) continue;
        if (!isReliefSegmentSafe(p1, p2, allPartGeos, keepOuterPolygons, scanBounds, false)) continue;

        const score = len - Math.abs(rx - pocket.centroid.x) * 1.1;
        if (!best || score > best.score) {
          best = { p1, p2, rx, score };
        }
      }
      if (best) {
        const c = makeContourFromPoints([best.p1, best.p2], 'frame_relief', {
          reliefKind: 'heavy_pocket_bottom',
          chopX: best.rx,
          triggerX: best.rx,
          preserveDirection: true,
        });
        if (c) reliefContours.push(c);
      }
    } else if (pocket.touchesLeft) {
      let best = null;
      const yStartLim = Math.max(scanBounds.minY + 10, pb.y1 + 20);
      const yEndLim = Math.min(scanBounds.maxY - 10, pb.y2 - 20);
      const stopX = round1(Math.max(1.0, scanBounds.partsMinX));

      for (let y = yStartLim; y <= yEndLim; y += 5) {
        const ry = round1(y);
        const blocked = getBlockedXIntervalsAtY(ry, allPartGeos, keepOuterPolygons, scanBounds, RELIEF_STANDOFF_MM);
        const leftBlocked = blocked.some(([a, b]) => stopX >= a && stopX <= b);
        if (leftBlocked) continue;

        let xStart = pb.x2;
        for (const [a] of blocked) {
          if (a > stopX + 1 && a < xStart) xStart = a;
        }
        xStart = round1(Math.min(pb.x2, xStart));
        const p1 = { x: xStart, y: ry, z: 0 };
        const p2 = { x: stopX, y: ry, z: 0 };
        const len = p1.x - p2.x;
        if (len < MIN_RELIEF_CUT_MM) continue;
        if (!isReliefSegmentSafe(p1, p2, allPartGeos, keepOuterPolygons, scanBounds, false)) continue;

        const score = len - Math.abs(ry - pocket.centroid.y) * 1.1;
        if (!best || score > best.score) {
          best = { p1, p2, ry, score };
        }
      }
      if (best) {
        const c = makeContourFromPoints([best.p1, best.p2], 'frame_relief', {
          reliefKind: 'heavy_pocket_left',
          chopX: round1(best.p1.x),
          triggerX: round1(best.p1.x),
          preserveDirection: true,
        });
        if (c) reliefContours.push(c);
      }
    }
  }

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
  const isDenseSmallPartGrid = totalParts >= 10 && smallPartRatio >= SMALL_GRID_PART_RATIO && heavyPocketCount === 0;

  if (!isDenseSmallPartGrid && scanBounds.maxX > topFramePitchMm + 50) {
    const rawBreaks = [0, scanBounds.maxX];
    for (const c of [...remnantContours, ...reliefContours]) {
      for (const seg of c.segments || []) {
        if (seg.from.y >= scanBounds.maxY - 2) rawBreaks.push(seg.from.x);
        if (seg.to.y >= scanBounds.maxY - 2) rawBreaks.push(seg.to.x);
      }
    }
    rawBreaks.sort((a, b) => a - b);
    const xBreaks = [];
    for (const xb of rawBreaks) {
      if (!xBreaks.length || xb - xBreaks[xBreaks.length - 1] > 80) {
        xBreaks.push(xb);
      }
    }

    for (let i = 0; i < xBreaks.length - 1; i += 1) {
      const spanA = xBreaks[i];
      const spanB = xBreaks[i + 1];
      const spanLen = spanB - spanA;
      if (spanLen <= topFramePitchMm) continue;

      const pieces = Math.ceil(spanLen / topFramePitchMm);
      for (let k = 1; k < pieces; k += 1) {
        const xTarget = spanA + (spanLen * k) / pieces;
        const winMin = Math.max(spanA + 120, xTarget - 450);
        const winMax = Math.min(spanB - 120, xTarget + 450);

        let best = null;
        for (let x = winMin; x <= winMax; x += 5) {
          const rx = round1(x);
          const blocked = getBlockedYIntervalsAtX(rx, allPartGeos, keepOuterPolygons, scanBounds, RELIEF_STANDOFF_MM);
          const topBlocked = blocked.some(([a, b]) => scanBounds.actualYMax >= a && scanBounds.actualYMax <= b);
          if (topBlocked) continue;

          let yObstacle = scanBounds.minY;
          for (const [, b] of blocked) {
            if (b < scanBounds.actualYMax - 1 && b > yObstacle) yObstacle = b;
          }

          const yStart = round1(Math.max(yObstacle, scanBounds.maxY - 220));
          const len = scanBounds.actualYMax - yStart;
          if (len < MIN_RELIEF_CUT_MM) continue;

          const p1 = { x: rx, y: yStart, z: 0 };
          const p2 = { x: rx, y: scanBounds.actualYMax, z: 0 };
          if (!isReliefSegmentSafe(p1, p2, allPartGeos, keepOuterPolygons, scanBounds, true)) continue;

          const sideClearance = minDistanceSegmentToParts(p1, p2, allPartGeos);
          const score = Math.min(sideClearance, 40) * 6 - Math.abs(rx - xTarget) * 0.45;
          if (!best || score > best.score) {
            best = { p1, p2, rx, score };
          }
        }

        if (best) {
          const c = makeContourFromPoints([best.p1, best.p2], 'frame_relief', {
            reliefKind: 'top_frame_split',
            chopX: best.rx,
            triggerX: best.rx,
            preserveDirection: true,
          });
          if (c) reliefContours.push(c);
        }
      }
    }
  }

  return { reliefContours, heavyPocketCount, isDenseSmallPartGrid };
}

// ============================================================================
// HÀM CHÍNH: computeRemnantPlan (4 CHẾ ĐỘ: OFF / RECT_ONLY / CONTOUR_EXTEND / SMART)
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
      triggerX: c.triggerX ?? xSpan.maxX,
      adjacentPartIds,
    };
  });
}

export function computeRemnantPlan(programOrValidation, options = {}) {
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
  const topFramePitchMm = Math.max(
    defaults.TOP_FRAME_PITCH_MIN_MM,
    Math.min(
      defaults.TOP_FRAME_PITCH_MAX_MM,
      Number(options.topFramePitchMm) || defaults.TOP_FRAME_PITCH_DEFAULT_MM,
    ),
  );
  const smallPartMaxXMm =
    Number(options.smallPartMaxXMm) || CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.AUTO_MAX_X_MM;
  const smallPartBothMaxMm =
    Number(options.smallPartBothMaxMm ?? options.smallPartBothLtMm) ||
    CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.AUTO_BOTH_MAX_MM;

  const scanBounds = resolveScanBounds(validation, options);

  if (requestedMode === REMNANT_MODES.OFF || scanBounds.maxX <= 10) {
    return {
      requestedMode,
      effectiveMode: REMNANT_MODES.OFF,
      clearanceMm,
      minShortMm,
      minLongMm,
      topFramePitchMm,
      maxSegmentLengthMm,
      scanBounds,
      rects: [],
      extendedPolygons: [],
      diagonalRemnants: [],
      inHoleRemnants: [],
      segmentedRects: [],
      splitLines: [],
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
      isDenseSmallPartGrid: false,
      remnantCutLengthMm: 0,
      reliefCutLengthMm: 0,
      totalExtraCutLengthMm: 0,
    };
  }

  const allPartGeos = buildPartGeometries(validation.parts);
  const level0PartGeos = allPartGeos.filter((p) => p.nestingLevel === 0);

  // 1. Dạng (3): Tôn thừa trong lỗ (0 mm cắt thêm — luôn bật ở cả 3 chế độ khoanh)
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
    const { cols, rows, cellMm } = outerMap;
    for (let r = 0; r < rows; r += 1) {
      const cy = scanBounds.minY + (r + 0.5) * cellMm;
      if (cy < diag.bounds.y1 - 5 || cy > diag.bounds.y2 + 5) continue;
      for (let c = 0; c < cols; c += 1) {
        const cx = scanBounds.minX + (c + 0.5) * cellMm;
        if (cx < diag.bounds.x1 - 5 || cx > diag.bounds.x2 + 5) continue;
        if (isPointInPolygon({ x: cx, y: cy }, diag.points)) {
          usedMask[r * cols + c] = 1;
        }
      }
    }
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

  // 4b. Mở rộng bám biên sạch (hình thang vuông / đa giác lồi) + Khử trùng biên chung giữ nguyên đoạn nối thừa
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
      maxSegmentLengthMm,
      allowBevelExtension: allowBevelAndDiag,
    },
  );

  const keepOuterPolygons = [...extRes.workingItems, ...diagPolys];

  const remnantContours = attachSchedulingMetadata(
    [...diagRes.diagonalContours, ...extRes.contours],
    allPartGeos,
  );

  // 5. Tầng 2: Bảo toàn Khung chữ L (chỉ khi chế độ SMART)
  let reliefContours = [];
  let isDenseSmallPartGrid = false;
  if (requestedMode === REMNANT_MODES.SMART) {
    const lFrameRes = buildLFrameReliefContours(
      outerMap,
      usedMask,
      allPartGeos,
      keepOuterPolygons,
      remnantContours,
      scanBounds,
      validation,
      {
        topFramePitchMm,
        smallPartMaxXMm,
        smallPartBothMaxMm,
      },
    );
    reliefContours = attachSchedulingMetadata(lFrameRes.reliefContours, allPartGeos);
    isDenseSmallPartGrid = lFrameRes.isDenseSmallPartGrid;
  }

  const cutContours = [...remnantContours, ...reliefContours];

  // 6. Kiểm định an toàn tuyệt đối
  const minRemnantClearanceMm = measureMinClearanceToParts(remnantContours, validation.parts);
  const reliefViolations = checkContoursIntrudeParts(reliefContours, validation.parts);

  const polygons = [...keepOuterPolygons, ...inHoleRemnants];
  const totalAreaMm2 = polygons.reduce((sum, p) => sum + (p.areaMm2 || 0), 0);
  const inHoleAreaMm2 = inHoleRemnants.reduce((sum, p) => sum + (p.areaMm2 || 0), 0);
  const remnantCutLengthMm = round1(
    remnantContours.reduce((sum, c) => sum + computeContourCutLength(c), 0),
  );
  const reliefCutLengthMm = round1(
    reliefContours.reduce((sum, c) => sum + computeContourCutLength(c), 0),
  );

  return {
    requestedMode,
    effectiveMode: requestedMode,
    clearanceMm,
    minShortMm,
    minLongMm,
    topFramePitchMm,
    maxSegmentLengthMm,
    scanBounds,
    rects: extRes.rects,
    extendedPolygons: extRes.extendedPolygons,
    diagonalRemnants: diagRes.diagonalRemnants,
    inHoleRemnants,
    segmentedRects: extRes.segmentedRects,
    splitLines: extRes.splitLines,
    polygons,
    remnantContours,
    reliefContours,
    cutContours,
    minRemnantClearanceMm,
    reliefIntrusionCount: reliefViolations.length,
    totalRemnantAreaM2: Number((totalAreaMm2 / 1e6).toFixed(3)),
    inHoleAreaM2: Number((inHoleAreaMm2 / 1e6).toFixed(3)),
    remnantCount: polygons.length,
    reliefCount: reliefContours.length,
    isDenseSmallPartGrid,
    remnantCutLengthMm,
    reliefCutLengthMm,
    totalExtraCutLengthMm: round1(remnantCutLengthMm + reliefCutLengthMm),
  };
}
