import { CNC_GUARDRAILS } from './cncConstants.js';
import { computeRipCutYRange } from './ripCutAdjuster.js';
import {
  computeArcGeometry,
  isPointInPolygon,
  sampleContourPoints,
  validateSheet,
} from './sheetValidator.js';

/**
 * Bộ tối ưu Tôn thừa & Băm xương 2 tầng (Lớp lõi thuần JS — không phụ thuộc DOM/React).
 * - Chỉ quét trong phạm vi [0 .. X đường cắt đứt cuối tấm].
 * - KHÔNG BAO GIỜ cắt ngắn hay xóa đường cắt đứt cuối tấm (đường cắt đứt luôn cắt trọn vẹn).
 * - Tầng 1 (Khoanh tôn thừa):
 *   + Chỉ giữ vùng trống đạt ngưỡng tối thiểu trục X >= 500 mm và trục Y >= 100 mm (tùy chỉnh).
 *   + Giữ khe an toàn tới mọi chi tiết >= 4 mm (tùy chỉnh >= 4 mm), khóa biên trong khổ chuẩn Y.
 *   + Chế độ 1 (rectangle): Khoanh chữ nhật lớn nhất + chia đoạn <= 3000 mm + kéo thả 4 cạnh.
 *   + Chế độ 2 (contour_follow): Bám biên giãn thực cách chi tiết >= 4 mm, hỗ trợ đầy đủ
 *     đường thẳng, đường chéo và cung tròn (G02/G03) + chia đoạn <= 3000 mm.
 * - Tầng 2 (Băm xương thông minh):
 *   + Tự động kết hợp cho mọi dải/mảng dư không vuông hoặc nhỏ hơn ngưỡng giữ lại (và toàn bộ tấm ở Chế độ 3).
 *   + Cắt đứt hẳn từ sát mép chi tiết (không dừng cách 4 mm) ra đúng khung biên tôn thực tế
 *     (khớp tọa độ đường cắt đứt cuối tấm [actualYMin .. actualYMax]), tự động né 100% chi tiết khác
 *     và né toàn bộ mảng tôn thừa giữ lại ở Tầng 1.
 */

export const REMNANT_MODES = Object.freeze({
  OFF: 'off',
  RECTANGLE: 'rectangle',
  CONTOUR_FOLLOW: 'contour_follow',
  SKELETON_CHOP: 'skeleton_chop',
});

const EPS = 1e-6;
const GRID_CELL_MM = 5;
const SAFETY_ROUND_BUFFER_MM = 0.08;
/** Khe vi sai bảo vệ mép phôi khi cắt băm xương sát mép chi tiết (0.15 mm: cắt đứt hẳn nhưng 0% phạm lòng phôi). */
const CHOP_EDGE_TOUCH_TOL_MM = 0.15;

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

function buildPartGeometries(parts) {
  return (parts || []).map((part) => {
    const rawPoly = sampleContourPoints(part.contour, 4);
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
      edges.push({ a, b });
    }

    return {
      id: part.id,
      bounds: part.bounds,
      polygon,
      edges,
    };
  });
}

function distancePointToPart(pt, partGeo) {
  if (partGeo.polygon.length >= 3 && isPointInPolygon(pt, partGeo.polygon)) {
    return 0;
  }
  let minSq = Number.POSITIVE_INFINITY;
  for (const edge of partGeo.edges) {
    const dSq = pointToSegmentDistSq(pt.x, pt.y, edge.a.x, edge.a.y, edge.b.x, edge.b.y);
    if (dSq < minSq) minSq = dSq;
  }
  return Math.sqrt(minSq);
}

function distancePointToPartBoundary(pt, partGeo) {
  let minSq = Number.POSITIVE_INFINITY;
  for (const edge of partGeo.edges) {
    const dSq = pointToSegmentDistSq(pt.x, pt.y, edge.a.x, edge.a.y, edge.b.x, edge.b.y);
    if (dSq < minSq) minSq = dSq;
  }
  return Math.sqrt(minSq);
}

function distanceSegmentToPart(p1, p2, partGeo) {
  const segMinX = Math.min(p1.x, p2.x);
  const segMaxX = Math.max(p1.x, p2.x);
  const segMinY = Math.min(p1.y, p2.y);
  const segMaxY = Math.max(p1.y, p2.y);

  const dxBox = Math.max(0, partGeo.bounds.minX - segMaxX, segMinX - partGeo.bounds.maxX);
  const dyBox = Math.max(0, partGeo.bounds.minY - segMaxY, segMinY - partGeo.bounds.maxY);
  const lowerBound = Math.hypot(dxBox, dyBox);

  if (lowerBound <= EPS) {
    if (
      partGeo.polygon.length >= 3 &&
      (isPointInPolygon(p1, partGeo.polygon) ||
        isPointInPolygon(p2, partGeo.polygon) ||
        isPointInPolygon({ x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 }, partGeo.polygon))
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
  const boxLowerBound = Math.hypot(dxBox, dyBox);

  if (boxLowerBound <= EPS) {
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
 * Đo khoảng cách thực tế nhỏ nhất từ danh sách đường cắt (ví dụ đường khoanh tôn thừa Tầng 1)
 * tới mọi chi tiết. Khóa rào chắn >= 4 mm.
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

/**
 * Kiểm tra một đoạn thẳng có xâm nhập vào bên trong lòng bất kỳ chi tiết nào hay không.
 * Cho phép chạm sát biên ngoài chi tiết (phục vụ Tầng 2 băm xương đứt hẳn từ mép chi tiết)
 * nhưng tuyệt đối cấm cắt phạm vào lòng chi tiết.
 */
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
  const samples = Math.max(4, Math.ceil(len / 3));
  for (let i = 1; i < samples; i += 1) {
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
 * Trả về mảng vi phạm (rỗng = 100% sạch an toàn).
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
 * Xác định khung quét [0 .. ripCutX] x [0 .. maxY] và khung biên tôn thực tế [actualYMin .. actualYMax]
 * khớp hoàn toàn với tọa độ cài đặt đường cắt đứt cuối tấm.
 */
export function resolveScanBounds(validation, options = {}) {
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

  return {
    minX: 0,
    maxX: round1(Math.max(0, ripCutX)),
    minY: 0,
    maxY: round1(maxY),
    actualYMin,
    actualYMax,
    hasRipCut: Boolean(validation?.ripCut),
  };
}

/**
 * Dựng lưới ô trống (cell = 5 mm) trong phạm vi [0..scanMaxX] x [0..maxY] cho Tầng 1.
 */
function buildFreeGrid(scanBounds, partGeos, clearanceMm, cellMm = GRID_CELL_MM) {
  const width = Math.max(0, scanBounds.maxX - scanBounds.minX);
  const height = Math.max(0, scanBounds.maxY - scanBounds.minY);
  const cols = Math.max(1, Math.floor(width / cellMm));
  const rows = Math.max(1, Math.floor(height / cellMm));
  const occupied = new Uint8Array(cols * rows);

  const blockDist = clearanceMm + cellMm * 0.72;

  for (const partGeo of partGeos) {
    const b = partGeo.bounds;
    const cStart = Math.max(0, Math.floor((b.minX - scanBounds.minX - blockDist) / cellMm));
    const cEnd = Math.min(cols - 1, Math.ceil((b.maxX - scanBounds.minX + blockDist) / cellMm));
    const rStart = Math.max(0, Math.floor((b.minY - scanBounds.minY - blockDist) / cellMm));
    const rEnd = Math.min(rows - 1, Math.ceil((b.maxY - scanBounds.minY + blockDist) / cellMm));

    for (let r = rStart; r <= rEnd; r += 1) {
      const cy = scanBounds.minY + (r + 0.5) * cellMm;
      const rowOffset = r * cols;
      for (let c = cStart; c <= cEnd; c += 1) {
        if (occupied[rowOffset + c]) continue;
        const cx = scanBounds.minX + (c + 0.5) * cellMm;
        const d = distancePointToPart({ x: cx, y: cy }, partGeo);
        if (d < blockDist) {
          occupied[rowOffset + c] = 1;
        }
      }
    }
  }

  return { cols, rows, cellMm, occupied, scanBounds };
}

function findLargestEmptyRectInGrid(grid, usedMask, minWidthMm, minHeightMm) {
  const { cols, rows, cellMm, occupied, scanBounds } = grid;
  const minWCells = Math.max(1, Math.floor((minWidthMm - cellMm * 2) / cellMm));
  const minHCells = Math.max(1, Math.floor((minHeightMm - cellMm * 2) / cellMm));

  const heights = new Int32Array(cols);
  const stack = new Int32Array(cols + 1);
  let best = null;

  for (let r = 0; r < rows; r += 1) {
    const rowOffset = r * cols;
    for (let c = 0; c < cols; c += 1) {
      const idx = rowOffset + c;
      heights[c] = occupied[idx] || usedMask[idx] ? 0 : heights[c] + 1;
    }

    let top = -1;
    for (let c = 0; c <= cols; c += 1) {
      const h = c === cols ? 0 : heights[c];
      while (top >= 0 && heights[stack[top]] > h) {
        const heightCells = heights[stack[top]];
        top -= 1;
        const leftCol = top < 0 ? 0 : stack[top] + 1;
        const widthCells = c - leftCol;

        if (widthCells >= minWCells && heightCells >= minHCells) {
          const areaCells = widthCells * heightCells;
          if (!best || areaCells > best.areaCells) {
            best = {
              c1: leftCol,
              c2: c,
              r1: r - heightCells + 1,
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
    x1: scanBounds.minX + best.c1 * cellMm,
    x2: Math.min(scanBounds.maxX, scanBounds.minX + best.c2 * cellMm),
    y1: scanBounds.minY + best.r1 * cellMm,
    y2: Math.min(scanBounds.maxY, scanBounds.minY + best.r2 * cellMm),
  };
}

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
 * Khóa chỉnh sửa 1 cạnh ('x1' | 'x2' | 'y1' | 'y2') của khung chữ nhật tôn thừa từ thao tác kéo thả 2D:
 * - Không vượt khổ tôn chuẩn [0..scanMaxX] x [0..maxY].
 * - Không chạm phôi, luôn giữ khe an toàn >= clearanceMm (>= 4 mm).
 * - Không chồng lấn sang các khung chữ nhật giữ lại khác.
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

function mergeIntervals(intervals, touchTol = 0.5) {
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

  const xSpan = computeContourXSpan({ segments });
  return {
    role,
    startPoint: { ...clean[0] },
    endPoint: { ...clean[clean.length - 1] },
    segments,
    isClosed: false,
    minX: xSpan.minX,
    maxX: xSpan.maxX,
    ...meta,
  };
}

/**
 * Hợp nhất các đoạn cắt đồng trục (đứng/ngang) và nối chuỗi polyline giảm số điểm bắt đầu.
 */
function mergeAndDeduplicateLineSegments(rawSegments, role) {
  const verticals = new Map();
  const horizontals = new Map();
  const others = [];

  for (const seg of rawSegments) {
    const a = { x: round1(seg.from.x), y: round1(seg.from.y), z: 0 };
    const b = { x: round1(seg.to.x), y: round1(seg.to.y), z: 0 };
    if (dist2D(a, b) < 1.0) continue;

    if (Math.abs(a.x - b.x) <= 0.15) {
      const xKey = round1((a.x + b.x) / 2);
      const bucketKey = Math.round(xKey * 10);
      if (!verticals.has(bucketKey)) verticals.set(bucketKey, { x: xKey, intervals: [] });
      verticals.get(bucketKey).intervals.push([Math.min(a.y, b.y), Math.max(a.y, b.y)]);
    } else if (Math.abs(a.y - b.y) <= 0.15) {
      const yKey = round1((a.y + b.y) / 2);
      const bucketKey = Math.round(yKey * 10);
      if (!horizontals.has(bucketKey)) horizontals.set(bucketKey, { y: yKey, intervals: [] });
      horizontals.get(bucketKey).intervals.push([Math.min(a.x, b.x), Math.max(a.x, b.x)]);
    } else {
      others.push({ from: a, to: b });
    }
  }

  const unique = [];
  for (const { x, intervals } of verticals.values()) {
    for (const [y1, y2] of mergeIntervals(intervals, 0.3)) {
      if (y2 - y1 >= 1.0) {
        unique.push({
          from: { x, y: round1(y1), z: 0 },
          to: { x, y: round1(y2), z: 0 },
        });
      }
    }
  }
  for (const { y, intervals } of horizontals.values()) {
    for (const [x1, x2] of mergeIntervals(intervals, 0.3)) {
      if (x2 - x1 >= 1.0) {
        unique.push({
          from: { x: round1(x1), y, z: 0 },
          to: { x: round1(x2), y, z: 0 },
        });
      }
    }
  }

  const isSameSegment = (s1, s2) =>
    (dist2D(s1.from, s2.from) < 0.4 && dist2D(s1.to, s2.to) < 0.4) ||
    (dist2D(s1.from, s2.to) < 0.4 && dist2D(s1.to, s2.from) < 0.4);
  for (const item of others) {
    if (!unique.some((u) => isSameSegment(u, item))) {
      unique.push(item);
    }
  }

  const used = new Array(unique.length).fill(false);
  const contours = [];

  for (let i = 0; i < unique.length; i += 1) {
    if (used[i]) continue;
    used[i] = true;
    const chain = [unique[i].from, unique[i].to];

    let extended = true;
    while (extended) {
      extended = false;
      const tail = chain[chain.length - 1];
      const head = chain[0];

      for (let j = 0; j < unique.length; j += 1) {
        if (used[j]) continue;
        const seg = unique[j];
        if (dist2D(tail, seg.from) < 0.4) {
          chain.push(seg.to);
          used[j] = true;
          extended = true;
          break;
        }
        if (dist2D(tail, seg.to) < 0.4) {
          chain.push(seg.from);
          used[j] = true;
          extended = true;
          break;
        }
        if (dist2D(head, seg.to) < 0.4) {
          chain.unshift(seg.from);
          used[j] = true;
          extended = true;
          break;
        }
        if (dist2D(head, seg.from) < 0.4) {
          chain.unshift(seg.to);
          used[j] = true;
          extended = true;
          break;
        }
      }
    }

    const contour = makeContourFromPoints(chain, role);
    if (contour) contours.push(contour);
  }

  return contours;
}

/**
 * TẦNG 1 — CHẾ ĐỘ 1: Khoanh chữ nhật trống lớn nhất đạt ngưỡng (X >= minRectXMm, Y >= minRectYMm)
 * và tự chia đoạn <= maxSegmentLengthMm (3000 mm).
 * Không cắt ngắn đường cắt đứt cuối tấm (cạnh trùng ripCutX vẫn để đường cắt đứt cuối tấm cắt trọn).
 */
function buildTier1RectanglePlan(grid, scanBounds, partGeos, options) {
  const {
    clearanceMm,
    minRectXMm,
    minRectYMm,
    maxSegmentLengthMm,
    customRects,
  } = options;

  let rects = [];

  if (Array.isArray(customRects) && customRects.length > 0) {
    const validatedCustom = [];
    for (let i = 0; i < customRects.length; i += 1) {
      const cr = customRects[i];
      const clamped = {
        x1: round1(Math.max(scanBounds.minX, Math.min(scanBounds.maxX, cr.x1))),
        x2: round1(Math.max(scanBounds.minX, Math.min(scanBounds.maxX, cr.x2))),
        y1: round1(Math.max(scanBounds.minY, Math.min(scanBounds.maxY, cr.y1))),
        y2: round1(Math.max(scanBounds.minY, Math.min(scanBounds.maxY, cr.y2))),
      };
      if (
        clamped.x2 - clamped.x1 >= 20 &&
        clamped.y2 - clamped.y1 >= 20 &&
        isRectValidAgainstAll(clamped, partGeos, clearanceMm, scanBounds, validatedCustom)
      ) {
        validatedCustom.push(
          enrichRectMetadata(clamped, cr.id || `rect-${i + 1}`, scanBounds, partGeos),
        );
      }
    }
    rects = validatedCustom;
  } else {
    const usedMask = new Uint8Array(grid.cols * grid.rows);
    const maxRects = 6;

    for (let k = 0; k < maxRects; k += 1) {
      const raw = findLargestEmptyRectInGrid(grid, usedMask, minRectXMm, minRectYMm);
      if (!raw) break;

      const refined = refineRectEdges(raw, partGeos, clearanceMm, scanBounds, rects);
      if (!refined) break;

      const width = refined.x2 - refined.x1;
      const height = refined.y2 - refined.y1;
      if (width < minRectXMm - 0.2 || height < minRectYMm - 0.2) {
        const c1 = Math.max(0, Math.floor((raw.x1 - scanBounds.minX) / grid.cellMm));
        const c2 = Math.min(grid.cols, Math.ceil((raw.x2 - scanBounds.minX) / grid.cellMm));
        const r1 = Math.max(0, Math.floor((raw.y1 - scanBounds.minY) / grid.cellMm));
        const r2 = Math.min(grid.rows, Math.ceil((raw.y2 - scanBounds.minY) / grid.cellMm));
        for (let r = r1; r < r2; r += 1) {
          for (let c = c1; c < c2; c += 1) usedMask[r * grid.cols + c] = 1;
        }
        continue;
      }

      rects.push(enrichRectMetadata(refined, `rect-${rects.length + 1}`, scanBounds, partGeos));

      const c1 = Math.max(0, Math.floor((refined.x1 - scanBounds.minX) / grid.cellMm));
      const c2 = Math.min(grid.cols, Math.ceil((refined.x2 - scanBounds.minX) / grid.cellMm));
      const r1 = Math.max(0, Math.floor((refined.y1 - scanBounds.minY) / grid.cellMm));
      const r2 = Math.min(grid.rows, Math.ceil((refined.y2 - scanBounds.minY) / grid.cellMm));
      for (let r = r1; r < r2; r += 1) {
        for (let c = c1; c < c2; c += 1) {
          usedMask[r * grid.cols + c] = 1;
        }
      }
    }
  }

  rects.sort((a, b) => a.x1 - b.x1 || a.y1 - b.y1);

  const rawCutSegments = [];
  const splitLines = [];
  const segmentedRects = [];

  for (const rect of rects) {
    const pieceCount =
      maxSegmentLengthMm > 100 && rect.width > maxSegmentLengthMm + 1
        ? Math.ceil(rect.width / maxSegmentLengthMm)
        : 1;
    const stepX = rect.width / pieceCount;

    const subXs = [rect.x1];
    for (let s = 1; s < pieceCount; s += 1) {
      const sx = round1(rect.x1 + stepX * s);
      subXs.push(sx);
      const splitSeg = {
        from: { x: sx, y: rect.y1, z: 0 },
        to: { x: sx, y: rect.y2, z: 0 },
      };
      splitLines.push(splitSeg);
      rawCutSegments.push(splitSeg);
    }
    subXs.push(rect.x2);

    for (let s = 0; s < pieceCount; s += 1) {
      segmentedRects.push({
        parentId: rect.id,
        x1: subXs[s],
        x2: subXs[s + 1],
        y1: rect.y1,
        y2: rect.y2,
        width: round1(subXs[s + 1] - subXs[s]),
        height: rect.height,
      });
    }

    // Chỉ cắt các cạnh nội bộ không nằm trên mép ngoài tấm và không đè đường cắt đứt cuối tấm
    if (!rect.touchesLeft) {
      rawCutSegments.push({
        from: { x: rect.x1, y: rect.y1, z: 0 },
        to: { x: rect.x1, y: rect.y2, z: 0 },
      });
    }
    if (!rect.touchesBottom) {
      rawCutSegments.push({
        from: { x: rect.x1, y: rect.y1, z: 0 },
        to: { x: rect.x2, y: rect.y1, z: 0 },
      });
    }
    if (!rect.touchesTop) {
      rawCutSegments.push({
        from: { x: rect.x1, y: rect.y2, z: 0 },
        to: { x: rect.x2, y: rect.y2, z: 0 },
      });
    }
    if (!rect.touchesRight) {
      rawCutSegments.push({
        from: { x: rect.x2, y: rect.y1, z: 0 },
        to: { x: rect.x2, y: rect.y2, z: 0 },
      });
    }
  }

  const remnantContours = mergeAndDeduplicateLineSegments(rawCutSegments, 'remnant');
  const polygons = rects.map((r) => ({
    id: r.id,
    points: [
      { x: r.x1, y: r.y1 },
      { x: r.x2, y: r.y1 },
      { x: r.x2, y: r.y2 },
      { x: r.x1, y: r.y2 },
    ],
    bounds: { x1: r.x1, x2: r.x2, y1: r.y1, y2: r.y2 },
    areaMm2: r.areaMm2,
    areaM2: r.areaM2,
  }));

  return {
    rects,
    segmentedRects,
    splitLines,
    polygons,
    remnantContours,
  };
}

/**
 * Tìm tọa độ Y an toàn thấp nhất trên đường đứng X = x đi lên tới scanMaxY
 * sao cho mọi điểm trên đoạn [ySafe, scanMaxY] cách mọi chi tiết >= targetClearance.
 */
function findLowestSafeYFromTop(x, scanBounds, partGeos, targetClearance) {
  if (minDistancePointToParts({ x, y: scanBounds.maxY }, partGeos) < targetClearance) {
    return scanBounds.maxY;
  }

  let blockingMaxY = scanBounds.minY;
  for (const partGeo of partGeos) {
    if (
      partGeo.bounds.maxX < x - targetClearance - 0.5 ||
      partGeo.bounds.minX > x + targetClearance + 0.5
    ) {
      continue;
    }
    const candidateY = Math.min(scanBounds.maxY, partGeo.bounds.maxY + targetClearance + 1.5);
    if (candidateY > blockingMaxY) blockingMaxY = candidateY;
  }

  if (
    minDistanceSegmentToParts({ x, y: scanBounds.minY }, { x, y: scanBounds.maxY }, partGeos) >=
    targetClearance
  ) {
    return scanBounds.minY;
  }

  let lo = scanBounds.minY;
  let hi = Math.min(scanBounds.maxY, blockingMaxY);
  for (let iter = 0; iter < 15; iter += 1) {
    const mid = (lo + hi) / 2;
    const d = minDistanceSegmentToParts({ x, y: mid }, { x, y: scanBounds.maxY }, partGeos);
    if (d >= targetClearance) hi = mid;
    else lo = mid;
  }

  return round1(Math.min(scanBounds.maxY, Math.ceil(hi * 10) / 10));
}

/**
 * Ramer-Douglas-Peucker an toàn một phía:
 * Gộp các điểm mẫu thành đường thẳng (ngang/đứng) HOẶC ĐƯỜNG CHÉO bám sát cạnh vát thực của chi tiết,
 * chỉ chấp nhận dây cung nếu sai số <= toleranceMm VÀ khoảng cách thực tế tới mọi chi tiết >= safeClearance.
 */
function simplifyPolylineSafe(points, toleranceMm, partGeos, safeClearance) {
  if (points.length <= 2) return points;

  const first = points[0];
  const last = points[points.length - 1];

  let maxDist = -1;
  let splitIdx = -1;
  for (let i = 1; i < points.length - 1; i += 1) {
    const d = Math.sqrt(
      pointToSegmentDistSq(points[i].x, points[i].y, first.x, first.y, last.x, last.y),
    );
    if (d > maxDist) {
      maxDist = d;
      splitIdx = i;
    }
  }

  const directClearance = minDistanceSegmentToParts(first, last, partGeos);
  if (maxDist <= toleranceMm && directClearance >= safeClearance) {
    return [first, last];
  }

  if (splitIdx <= 0 || splitIdx >= points.length - 1) {
    splitIdx = Math.floor(points.length / 2);
  }

  const left = simplifyPolylineSafe(
    points.slice(0, splitIdx + 1),
    toleranceMm,
    partGeos,
    safeClearance,
  );
  const right = simplifyPolylineSafe(
    points.slice(splitIdx),
    toleranceMm,
    partGeos,
    safeClearance,
  );

  return [...left.slice(0, -1), ...right];
}

/**
 * Dựng chuỗi đoạn cắt biên giãn thực hỗ trợ ĐƯỜNG THẲNG, ĐƯỜNG CHÉO và CUNG TRÒN (G02/G03)
 * tại mọi góc chuyển hướng (>= 12°), luôn kiểm định khoảng cách thực tế >= clearanceMm.
 */
function buildTrueOffsetSegments(
  points,
  roundCorners,
  roundRadiusMm,
  partGeos,
  clearanceMm,
) {
  const clean = [];
  for (const pt of points) {
    const rPt = { x: round1(pt.x), y: round1(pt.y), z: 0 };
    const prev = clean[clean.length - 1];
    if (!prev || dist2D(prev, rPt) > 0.3) clean.push(rPt);
  }
  if (clean.length < 2) return null;

  if (!roundCorners || clean.length < 3 || roundRadiusMm < 2) {
    return makeContourFromPoints(clean, 'remnant');
  }

  const segments = [];
  let current = { ...clean[0] };

  for (let i = 1; i < clean.length - 1; i += 1) {
    const pPrev = clean[i - 1];
    const pCorner = clean[i];
    const pNext = clean[i + 1];

    const v1x = pCorner.x - pPrev.x;
    const v1y = pCorner.y - pPrev.y;
    const v2x = pNext.x - pCorner.x;
    const v2y = pNext.y - pCorner.y;
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);

    if (len1 > 4 && len2 > 4) {
      const u1x = v1x / len1;
      const u1y = v1y / len1;
      const u2x = v2x / len2;
      const u2y = v2y / len2;
      const dot = Math.max(-1, Math.min(1, u1x * u2x + u1y * u2y));
      const turnAngle = Math.acos(dot); // 0 = thẳng, pi/2 = góc vuông

      if (turnAngle >= (12 * Math.PI) / 180 && turnAngle <= (165 * Math.PI) / 180) {
        const halfInterior = (Math.PI - turnAngle) / 2;
        const tanHalf = Math.tan(halfInterior);
        const maxTrim = Math.min(len1 * 0.35, len2 * 0.35);
        const targetRadius = Math.max(clearanceMm, roundRadiusMm);
        const radius = round1(Math.min(targetRadius, maxTrim * tanHalf));

        if (radius >= 3 && tanHalf > 0.05) {
          const trimLen = radius / tanHalf;
          const arcStart = {
            x: round1(pCorner.x - u1x * trimLen),
            y: round1(pCorner.y - u1y * trimLen),
            z: 0,
          };
          const arcEnd = {
            x: round1(pCorner.x + u2x * trimLen),
            y: round1(pCorner.y + u2y * trimLen),
            z: 0,
          };

          const turnCross = cross2D(u1x, u1y, u2x, u2y);
          const arcType = turnCross > 0 ? 'G03' : 'G02';

          // Kiểm định toàn bộ cung tròn G02/G03 cách mọi chi tiết >= clearanceMm
          const arcClearance = minDistanceArcToParts(
            arcStart,
            arcEnd,
            radius,
            arcType,
            partGeos,
          );
          const chord = dist2D(arcStart, arcEnd);

          if (
            arcClearance >= clearanceMm + 0.05 &&
            chord > 1.0 &&
            chord <= radius * 2 - 0.1 &&
            dist2D(current, arcStart) > 0.2
          ) {
            segments.push({ type: 'G01', from: { ...current }, to: { ...arcStart } });
            segments.push({
              type: arcType,
              from: { ...arcStart },
              to: { ...arcEnd },
              radius,
            });
            current = { ...arcEnd };
            continue;
          }
        }
      }
    }

    if (dist2D(current, pCorner) > 0.2) {
      segments.push({ type: 'G01', from: { ...current }, to: { ...pCorner } });
      current = { ...pCorner };
    }
  }

  const lastPt = clean[clean.length - 1];
  if (dist2D(current, lastPt) > 0.2) {
    segments.push({ type: 'G01', from: { ...current }, to: { ...lastPt } });
  }

  if (segments.length === 0) return null;
  const xSpan = computeContourXSpan({ segments });
  return {
    role: 'remnant',
    startPoint: { ...segments[0].from },
    endPoint: { ...segments[segments.length - 1].to },
    segments,
    isClosed: false,
    minX: xSpan.minX,
    maxX: xSpan.maxX,
  };
}

/**
 * Tính diện tích đa giác (Shoelace) để báo cáo chính xác m² tôn thừa thu hồi ở Chế độ 2.
 */
function computePolygonArea(points) {
  if (!points || points.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) / 2;
}

/**
 * Bắc cầu qua các khe hẹp theo X (bề rộng < minPocketWidthMm, mặc định 80 mm) trên đường bao biên
 * để đường cắt bám biên tôn thừa không bao giờ chui xuống khe hẹp vô dụng giữa 2 chi tiết.
 */
function bridgeNarrowPockets(points, minPocketWidthMm = 80) {
  if (points.length <= 2) return points;
  const result = points.map((p) => ({ ...p }));

  for (let pass = 0; pass < 4; pass += 1) {
    let changed = false;
    for (let i = 1; i < result.length - 1; i += 1) {
      // Tìm bờ trái cao hơn trong phạm vi minPocketWidthMm
      let leftIdx = -1;
      for (let l = i - 1; l >= 0; l -= 1) {
        if (result[i].x - result[l].x > minPocketWidthMm) break;
        if (result[l].y > result[i].y + 1.0) {
          leftIdx = l;
          break;
        }
      }
      if (leftIdx === -1) continue;

      // Tìm bờ phải cao hơn sao cho tổng bề rộng khe < minPocketWidthMm
      let rightIdx = -1;
      for (let r = i + 1; r < result.length; r += 1) {
        if (result[r].x - result[leftIdx].x > minPocketWidthMm) break;
        if (result[r].y > result[i].y + 1.0) {
          rightIdx = r;
          break;
        }
      }
      if (rightIdx === -1) continue;

      const pL = result[leftIdx];
      const pR = result[rightIdx];
      const span = pR.x - pL.x;
      if (span <= EPS) continue;

      for (let k = leftIdx + 1; k < rightIdx; k += 1) {
        const t = (result[k].x - pL.x) / span;
        const bridgeY = round1(pL.y + (pR.y - pL.y) * t);
        if (bridgeY > result[k].y + 0.1) {
          result[k].y = bridgeY;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  return result;
}

/**
 * TẦNG 1 — CHẾ ĐỘ 2: Bám biên giãn thực cách chi tiết >= clearanceMm (>= 4 mm).
 * Hỗ trợ đầy đủ ĐƯỜNG THẲNG, ĐƯỜNG CHÉO (bám cạnh vát thực của phôi) và CUNG TRÒN (G02/G03),
 * chỉ giữ vùng trống đạt ngưỡng X >= minRectXMm (500 mm) & Y >= minRectYMm (100 mm).
 */
function buildTier1ContourFollowPlan(grid, scanBounds, partGeos, options) {
  const {
    clearanceMm,
    minRectXMm,
    minRectYMm,
    maxSegmentLengthMm,
    roundCorners,
    roundRadiusMm,
  } = options;

  const safeTarget = clearanceMm + SAFETY_ROUND_BUFFER_MM;
  const colCount = grid.cols;
  const colStep = grid.cellMm;
  const colSafeY = new Float64Array(colCount);
  const coarseBandThreshold = Math.max(40, minRectYMm - colStep * 3);

  for (let c = 0; c < colCount; c += 1) {
    let blockedRow = -1;
    for (let r = grid.rows - 1; r >= 0; r -= 1) {
      if (grid.occupied[r * colCount + c]) {
        blockedRow = r;
        break;
      }
    }
    colSafeY[c] =
      blockedRow < 0
        ? scanBounds.minY
        : Math.min(scanBounds.maxY, scanBounds.minY + (blockedRow + 1) * colStep);
  }

  const coarseRuns = [];
  let runStart = -1;
  for (let c = 0; c <= colCount; c += 1) {
    const isUsable = c < colCount && scanBounds.maxY - colSafeY[c] >= coarseBandThreshold;
    if (isUsable && runStart === -1) {
      runStart = c;
    } else if (!isUsable && runStart !== -1) {
      const spanMm = (c - runStart) * colStep;
      if (spanMm >= minRectXMm - colStep * 4) {
        coarseRuns.push({ cStart: runStart, cEnd: c });
      }
      runStart = -1;
    }
  }

  const remnantContours = [];
  const polygons = [];
  const splitLines = [];

  for (let rIdx = 0; rIdx < coarseRuns.length; rIdx += 1) {
    const cr = coarseRuns[rIdx];
    const coarseX1 = scanBounds.minX + cr.cStart * colStep;
    const coarseX2 =
      cr.cEnd >= colCount
        ? scanBounds.maxX
        : Math.min(scanBounds.maxX, scanBounds.minX + cr.cEnd * colStep);

    // Lấy mẫu mịn kết hợp mọi đỉnh vát thực của các chi tiết quanh vùng này
    const xSet = new Set([round1(coarseX1), round1(coarseX2)]);
    for (let x = coarseX1; x <= coarseX2; x += 15) {
      xSet.add(round1(x));
    }
    for (const partGeo of partGeos) {
      if (partGeo.bounds.maxX < coarseX1 - 30 || partGeo.bounds.minX > coarseX2 + 30) continue;
      for (const v of partGeo.polygon) {
        for (const delta of [-safeTarget, 0, safeTarget]) {
          const vx = round1(v.x + delta);
          if (vx >= coarseX1 && vx <= coarseX2) {
            xSet.add(vx);
          }
        }
      }
    }

    const sortedXs = Array.from(xSet).sort((a, b) => a - b);
    const sampledEnvelope = [];
    for (const x of sortedXs) {
      const y = findLowestSafeYFromTop(x, scanBounds, partGeos, safeTarget);
      if (scanBounds.maxY - y >= minRectYMm - 0.5) {
        sampledEnvelope.push({ x, y });
      }
    }

    if (sampledEnvelope.length < 2) continue;

    // Tách thành các đoạn liên tục theo X nếu bị đứt quãng giữa chừng
    const subRuns = [];
    let curSub = [sampledEnvelope[0]];
    for (let i = 1; i < sampledEnvelope.length; i += 1) {
      if (sampledEnvelope[i].x - sampledEnvelope[i - 1].x > 40) {
        subRuns.push(curSub);
        curSub = [sampledEnvelope[i]];
      } else {
        curSub.push(sampledEnvelope[i]);
      }
    }
    subRuns.push(curSub);

    for (const rawPts of subRuns) {
      if (rawPts.length < 2) continue;
      const spanX = rawPts[rawPts.length - 1].x - rawPts[0].x;
      if (spanX < minRectXMm - 0.2) continue;

      // Bắc cầu qua các khe hẹp (< 80 mm) giữa 2 chi tiết để biên tôn thừa không chui xuống rãnh hẹp
      const bridgedPts = bridgeNarrowPockets(rawPts, 80);

      // Nở chính xác biên trái xStart về phía trái thêm 0.1 mm nếu an toàn
      let firstPt = { ...bridgedPts[0] };
      if (firstPt.x > scanBounds.minX + 0.5) {
        let lo = Math.max(scanBounds.minX, firstPt.x - colStep * 2);
        let hi = firstPt.x;
        for (let it = 0; it < 12; it += 1) {
          const mid = (lo + hi) / 2;
          const d = minDistanceSegmentToParts(
            { x: mid, y: firstPt.y },
            { x: mid, y: scanBounds.maxY },
            partGeos,
          );
          if (d >= safeTarget) hi = mid;
          else lo = mid;
        }
        firstPt = { x: round1(Math.ceil(hi * 10) / 10), y: firstPt.y };
        bridgedPts[0] = firstPt;
      }

      // Đơn giản hóa an toàn một phía -> sinh ra đường thẳng ngang/đứng VÀ đường chéo bám cạnh vát chi tiết
      const simplified = simplifyPolylineSafe(bridgedPts, 3.0, partGeos, safeTarget);

      // Bảo vệ tuyệt đối: mọi đoạn nối giữa 2 đỉnh liên tiếp phải cách mọi chi tiết >= safeTarget
      for (let pass = 0; pass < 2; pass += 1) {
        for (let i = 0; i < simplified.length - 1; i += 1) {
          let guard = 0;
          while (
            guard < 80 &&
            minDistanceSegmentToParts(simplified[i], simplified[i + 1], partGeos) < safeTarget
          ) {
            simplified[i].y = round1(Math.min(scanBounds.maxY, simplified[i].y + 0.5));
            simplified[i + 1].y = round1(Math.min(scanBounds.maxY, simplified[i + 1].y + 0.5));
            guard += 1;
          }
        }
      }

      const startPt = simplified[0];
      const endPt = simplified[simplified.length - 1];
      const touchesLeft = startPt.x <= scanBounds.minX + 0.5;
      const touchesRight = endPt.x >= scanBounds.maxX - 0.5;

      // Bảo đảm cạnh đứng đầu/cuối (nếu không chạm biên tấm) cũng cách mọi chi tiết >= safeTarget
      if (!touchesLeft) {
        let guard = 0;
        while (
          guard < 40 &&
          minDistanceSegmentToParts(
            { x: startPt.x, y: scanBounds.maxY },
            startPt,
            partGeos,
          ) < safeTarget
        ) {
          startPt.x = round1(Math.min(endPt.x - 10, startPt.x + 0.5));
          guard += 1;
        }
      }
      if (!touchesRight) {
        let guard = 0;
        while (
          guard < 40 &&
          minDistanceSegmentToParts(
            endPt,
            { x: endPt.x, y: scanBounds.maxY },
            partGeos,
          ) < safeTarget
        ) {
          endPt.x = round1(Math.max(startPt.x + 10, endPt.x - 0.5));
          guard += 1;
        }
      }

      const pathPoints = [];
      if (!touchesLeft) {
        pathPoints.push({ x: startPt.x, y: scanBounds.maxY });
      }
      for (const pt of simplified) {
        pathPoints.push({ x: pt.x, y: pt.y });
      }
      if (!touchesRight) {
        pathPoints.push({ x: endPt.x, y: scanBounds.maxY });
      }

      const contour = buildTrueOffsetSegments(
        pathPoints,
        roundCorners,
        roundRadiusMm,
        partGeos,
        clearanceMm,
      );
      if (contour) {
        remnantContours.push(contour);
      }

      // Tự chia đoạn theo chiều dài tối đa (mặc định 3000 mm)
      const totalRunWidth = endPt.x - startPt.x;
      if (maxSegmentLengthMm > 100 && totalRunWidth > maxSegmentLengthMm + 1) {
        const pieceCount = Math.ceil(totalRunWidth / maxSegmentLengthMm);
        const stepX = totalRunWidth / pieceCount;
        for (let p = 1; p < pieceCount; p += 1) {
          const splitX = round1(startPt.x + stepX * p);
          let yBottom = startPt.y;
          for (let i = 0; i < simplified.length - 1; i += 1) {
            const a = simplified[i];
            const b = simplified[i + 1];
            if (splitX >= a.x - 0.1 && splitX <= b.x + 0.1) {
              const t = Math.abs(b.x - a.x) > EPS ? (splitX - a.x) / (b.x - a.x) : 0;
              yBottom = round1(a.y + (b.y - a.y) * Math.max(0, Math.min(1, t)));
              break;
            }
          }
          const seg = {
            from: { x: splitX, y: yBottom, z: 0 },
            to: { x: splitX, y: scanBounds.maxY, z: 0 },
          };
          if (minDistanceSegmentToParts(seg.from, seg.to, partGeos) >= clearanceMm) {
            splitLines.push(seg);
            const splitContour = makeContourFromPoints([seg.from, seg.to], 'remnant');
            if (splitContour) remnantContours.push(splitContour);
          }
        }
      }

      // Dựng đa giác kín vùng tôn thừa bám biên để tô hiển thị & tính diện tích + né khi băm xương Tầng 2
      const polyPts = [
        { x: startPt.x, y: scanBounds.maxY },
        ...simplified.map((pt) => ({ x: pt.x, y: pt.y })),
        { x: endPt.x, y: scanBounds.maxY },
      ];
      const areaMm2 = round1(computePolygonArea(polyPts));
      polygons.push({
        id: `contour-follow-${polygons.length + 1}`,
        points: polyPts,
        areaMm2,
        areaM2: Number((areaMm2 / 1e6).toFixed(3)),
        bounds: {
          x1: startPt.x,
          x2: endPt.x,
          y1: Math.min(...simplified.map((p) => p.y)),
          y2: scanBounds.maxY,
        },
      });
    }
  }

  return {
    rects: [],
    segmentedRects: [],
    splitLines,
    polygons,
    remnantContours,
  };
}

/**
 * Tìm tất cả các khoảng bị chiếm theo trục Y của 1 đa giác dọc theo đường thẳng đứng X = x.
 * Dùng cho Tầng 2 (Băm xương thông minh) để cắt đứt hẳn từ sát mép chi tiết ra khung biên tôn thực tế,
 * đồng thời né tuyệt đối mọi chi tiết và mọi mảng tôn thừa giữ lại ở Tầng 1.
 */
function verticalLinePolygonYIntervals(x, polygon, bounds) {
  if (!polygon || polygon.length < 3) return [];
  if (bounds && (x < bounds.minX - 0.1 || x > bounds.maxX + 0.1)) return [];

  const ys = [];
  const n = polygon.length;

  for (let i = 0; i < n; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % n];

    // Bỏ qua cạnh trùng thẳng đứng nhưng nếu x nằm trong khoảng cạnh nghiêng/ngang thì tính giao điểm
    const minEx = Math.min(a.x, b.x);
    const maxEx = Math.max(a.x, b.x);
    if (x < minEx - 1e-6 || x > maxEx + 1e-6) continue;
    if (Math.abs(a.x - b.x) < 1e-6) continue;

    // Quy ước nửa mở [minEx, maxEx) để không tính đúp tại đỉnh góc chung của 2 cạnh
    if ((a.x <= x && b.x > x) || (b.x <= x && a.x > x)) {
      const t = (x - a.x) / (b.x - a.x);
      ys.push(a.y + t * (b.y - a.y));
    }
  }

  if (ys.length < 2) return [];
  ys.sort((u, v) => u - v);

  const intervals = [];
  for (let i = 0; i + 1 < ys.length; i += 2) {
    if (ys[i + 1] - ys[i] > 0.05) {
      intervals.push([ys[i], ys[i + 1]]);
    }
  }
  return intervals;
}

/**
 * Kiểm tra tại x, đường đứng có nằm trùng lên cạnh dọc của chi tiết nào không (tránh cắt lẹm dọc cạnh phôi).
 */
function hasCollinearVerticalPartEdgeAtX(x, partGeos, tol = 0.35) {
  for (const partGeo of partGeos) {
    if (x < partGeo.bounds.minX - tol || x > partGeo.bounds.maxX + tol) continue;
    for (const edge of partGeo.edges) {
      if (
        Math.abs(edge.a.x - edge.b.x) < 0.25 &&
        Math.abs(edge.a.x - x) <= tol &&
        Math.abs(edge.a.y - edge.b.y) >= 2.0
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * TẦNG 2 — BĂM XƯƠNG THÔNG MINH:
 * - Áp dụng cho mọi dải/mảng dư nằm ngoài các mảng tôn thừa giữ lại ở Tầng 1.
 * - Đường băm xương cắt đứt hẳn từ sát mép chi tiết (không dừng cách 4 mm) ra đúng khung biên tôn thực tế
 *   [actualYMin .. actualYMax] (khớp tọa độ cài đặt đường cắt đứt cuối tấm).
 * - Tự động né 100% chi tiết khác và né toàn bộ mảng tôn thừa giữ lại ở Tầng 1.
 * - Gắn danh sách adjacentPartIds cho từng nhát băm để Bộ lập lịch đồng bộ cuốn chiếu cắt ngay sau chi tiết liên quan.
 */
function buildTier2SkeletonChopContours(scanBounds, partGeos, keepPolygons, options) {
  const stepMm = Math.max(100, Number(options.chopStepMm) || CNC_GUARDRAILS.SKELETON_CHOP_MM);
  const yLow = scanBounds.actualYMin;
  const yHigh = scanBounds.actualYMax;

  const chopPositionsX = [];
  for (let rawX = stepMm; rawX < scanBounds.maxX - 30; rawX += stepMm) {
    let x = round1(rawX);
    // Nếu đúng bội số 500 mm trùng khít lên 1 cạnh dọc của chi tiết -> dịch nhẹ 1 mm sang chỗ sạch để không lẹm cạnh phôi
    if (hasCollinearVerticalPartEdgeAtX(x, partGeos, 0.35)) {
      const candidates = [round1(rawX + 1.5), round1(rawX - 1.5), round1(rawX + 3.0), round1(rawX - 3.0)];
      const safeX = candidates.find(
        (cx) => cx > 10 && cx < scanBounds.maxX - 20 && !hasCollinearVerticalPartEdgeAtX(cx, partGeos, 0.35),
      );
      if (safeX !== undefined) x = safeX;
    }
    chopPositionsX.push(x);
  }

  // Chuẩn bị đa giác mảng tôn thừa Tầng 1 để né hoàn toàn
  const keepEntries = (keepPolygons || []).map((poly) => ({
    points: poly.points || [],
    bounds: poly.bounds || {
      minX: Math.min(...(poly.points || []).map((p) => p.x)),
      maxX: Math.max(...(poly.points || []).map((p) => p.x)),
      minY: Math.min(...(poly.points || []).map((p) => p.y)),
      maxY: Math.max(...(poly.points || []).map((p) => p.y)),
    },
  }));

  const chopContours = [];
  let preferTopToBottom = false;

  for (const x of chopPositionsX) {
    const blocked = [];

    // 1. Vùng bị chiếm bởi mọi chi tiết dọc theo đường X = x (nở vi sai 0.15 mm để chạm sát mép nhưng 0% phạm lòng)
    const partIntervalsAtX = [];
    for (const partGeo of partGeos) {
      if (x < partGeo.bounds.minX - 0.2 || x > partGeo.bounds.maxX + 0.2) continue;
      // Kiểm tra 3 tia song song (x - 0.15, x, x + 0.15) để đảm bảo không bao giờ cắt sượt vào góc nghiêng
      const rawIvs = [
        ...verticalLinePolygonYIntervals(x, partGeo.polygon, partGeo.bounds),
        ...verticalLinePolygonYIntervals(x - CHOP_EDGE_TOUCH_TOL_MM, partGeo.polygon, partGeo.bounds),
        ...verticalLinePolygonYIntervals(x + CHOP_EDGE_TOUCH_TOL_MM, partGeo.polygon, partGeo.bounds),
      ];
      const mergedPartIvs = mergeIntervals(rawIvs, 0.2);
      for (const [a, b] of mergedPartIvs) {
        const padded = [Math.max(yLow, a - CHOP_EDGE_TOUCH_TOL_MM), Math.min(yHigh, b + CHOP_EDGE_TOUCH_TOL_MM)];
        blocked.push(padded);
        partIntervalsAtX.push({ partId: partGeo.id, y1: padded[0], y2: padded[1] });
      }
    }

    // 2. Vùng bị chiếm bởi mảng tôn thừa giữ lại ở Tầng 1 (nếu chạm mép trên/dưới khổ chuẩn thì khóa trùm tới biên tôn thực)
    for (const keep of keepEntries) {
      const bMinX = keep.bounds.minX ?? keep.bounds.x1;
      const bMaxX = keep.bounds.maxX ?? keep.bounds.x2;
      if (x < bMinX - 0.2 || x > bMaxX + 0.2) continue;
      const keepIvs = verticalLinePolygonYIntervals(x, keep.points, {
        minX: bMinX,
        maxX: bMaxX,
        minY: keep.bounds.minY ?? keep.bounds.y1,
        maxY: keep.bounds.maxY ?? keep.bounds.y2,
      });
      for (const [a, b] of keepIvs) {
        const lo = a <= scanBounds.minY + 1.0 ? yLow : a - 0.2;
        const hi = b >= scanBounds.maxY - 1.0 ? yHigh : b + 0.2;
        blocked.push([Math.max(yLow, lo), Math.min(yHigh, hi)]);
      }
    }

    const mergedBlocked = mergeIntervals(blocked, 0.2);

    // Lấy phần bù của khung biên tôn thực tế [yLow, yHigh] trừ vùng bị chiếm
    const freeIntervals = [];
    let curY = yLow;
    for (const [bA, bB] of mergedBlocked) {
      if (bA > curY + 0.5) {
        freeIntervals.push([round1(curY), round1(bA)]);
      }
      curY = Math.max(curY, bB);
    }
    if (yHigh > curY + 0.5) {
      freeIntervals.push([round1(curY), round1(yHigh)]);
    }

    // Lọc các đoạn băm có ý nghĩa và kiểm định 0% xâm nhập lòng chi tiết
    const validIntervals = [];
    for (const [a, b] of freeIntervals) {
      const touchesActualEdge = a <= yLow + 0.5 || b >= yHigh - 0.5;
      const len = b - a;
      if (touchesActualEdge ? len < 3.0 : len < 12.0) continue;

      const p1 = { x, y: a, z: 0 };
      const p2 = { x, y: b, z: 0 };
      let intrudes = false;
      for (const partGeo of partGeos) {
        if (doesSegmentIntrudePart(p1, p2, partGeo, 0.2)) {
          intrudes = true;
          break;
        }
      }
      if (intrudes) continue;

      // Xác định các chi tiết chạm sát 2 đầu đoạn băm này (để lập lịch cắt ngay sau chi tiết liên quan)
      const adjacentPartIds = [];
      for (const pi of partIntervalsAtX) {
        if (Math.abs(pi.y2 - a) <= 2.0 || Math.abs(pi.y1 - b) <= 2.0) {
          if (!adjacentPartIds.includes(pi.partId)) adjacentPartIds.push(pi.partId);
        }
      }

      validIntervals.push({ a, b, touchesActualEdge, adjacentPartIds });
    }

    if (validIntervals.length === 0) continue;

    const ordered = preferTopToBottom ? [...validIntervals].reverse() : validIntervals;
    for (const item of ordered) {
      const pStart = preferTopToBottom ? { x, y: item.b } : { x, y: item.a };
      const pEnd = preferTopToBottom ? { x, y: item.a } : { x, y: item.b };
      const contour = makeContourFromPoints([pStart, pEnd], 'skeleton_chop', {
        chopX: x,
        triggerX: x,
        touchesSheetEdge: item.touchesActualEdge,
        adjacentPartIds: item.adjacentPartIds,
      });
      if (contour) chopContours.push(contour);
    }

    preferTopToBottom = !preferTopToBottom;
  }

  return chopContours;
}

/**
 * Tính chiều dài thực tế của 1 contour (gồm G01 và G02/G03).
 */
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

/**
 * Hàm chính tính phương án Tôn thừa & Băm xương 2 tầng cho 1 tấm CNC.
 */
export function computeRemnantPlan(programOrValidation, options = {}) {
  const defaults = CNC_GUARDRAILS.REMNANT_DEFAULTS;
  const validation =
    programOrValidation?.parts && programOrValidation?.bounds
      ? programOrValidation
      : validateSheet(programOrValidation, {
          maxY: options.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
          excludeRipCutFromYCheck: true,
        });

  const requestedMode = options.remnantMode ?? options.mode ?? REMNANT_MODES.OFF;
  const clearanceMm = Math.max(
    CNC_GUARDRAILS.MIN_REMNANT_GAP_MM,
    Number(options.clearanceMm) || defaults.CLEARANCE_MM,
  );
  const minRectXMm = Math.max(
    40,
    Number(options.minRectXMm ?? options.minRectWidthMm) || defaults.MIN_RECT_X_MM,
  );
  const minRectYMm = Math.max(
    40,
    Number(options.minRectYMm ?? options.minRectHeightMm) || defaults.MIN_RECT_Y_MM,
  );
  const maxSegmentLengthMm = Math.max(
    200,
    Number(options.maxSegmentLengthMm) || defaults.MAX_SEGMENT_LENGTH_MM,
  );
  const chopStepMm = Math.max(
    100,
    Number(options.chopStepMm) || defaults.CHOP_STEP_MM,
  );
  const roundCorners = Boolean(options.roundCorners ?? defaults.ROUND_CORNERS);
  const roundRadiusMm = Math.max(
    4,
    Number(options.roundRadiusMm) || defaults.ROUND_RADIUS_MM,
  );

  const scanBounds = resolveScanBounds(validation, options);
  const partGeos = buildPartGeometries(validation.parts);

  if (requestedMode === REMNANT_MODES.OFF || scanBounds.maxX <= 10) {
    return {
      requestedMode,
      effectiveMode: REMNANT_MODES.OFF,
      clearanceMm,
      minRectXMm,
      minRectYMm,
      chopStepMm,
      maxSegmentLengthMm,
      scanBounds,
      rects: [],
      segmentedRects: [],
      splitLines: [],
      polygons: [],
      remnantContours: [],
      chopContours: [],
      cutContours: [],
      minRemnantClearanceMm: Number.POSITIVE_INFINITY,
      minActualClearanceMm: Number.POSITIVE_INFINITY,
      chopIntrusionCount: 0,
      totalRemnantAreaM2: 0,
      chopCount: 0,
      remnantCutLengthMm: 0,
      chopCutLengthMm: 0,
      totalExtraCutLengthMm: 0,
    };
  }

  let tier1 = {
    rects: [],
    segmentedRects: [],
    splitLines: [],
    polygons: [],
    remnantContours: [],
  };

  if (requestedMode === REMNANT_MODES.RECTANGLE) {
    const grid = buildFreeGrid(scanBounds, partGeos, clearanceMm, GRID_CELL_MM);
    tier1 = buildTier1RectanglePlan(grid, scanBounds, partGeos, {
      clearanceMm,
      minRectXMm,
      minRectYMm,
      maxSegmentLengthMm,
      customRects: options.customRects,
    });
  } else if (requestedMode === REMNANT_MODES.CONTOUR_FOLLOW) {
    const grid = buildFreeGrid(scanBounds, partGeos, clearanceMm, GRID_CELL_MM);
    tier1 = buildTier1ContourFollowPlan(grid, scanBounds, partGeos, {
      clearanceMm,
      minRectXMm,
      minRectYMm,
      maxSegmentLengthMm,
      roundCorners,
      roundRadiusMm,
    });
  }

  // Gắn metadata lập lịch cuốn chiếu cho đường khoanh tôn thừa Tầng 1
  const remnantContours = tier1.remnantContours.map((c) => {
    const xSpan = computeContourXSpan(c);
    // Tìm các chi tiết nằm kề gần nét tôn thừa để ưu tiên cắt xong các chi tiết đó trước
    const adjacentPartIds = [];
    for (const partGeo of partGeos) {
      if (
        partGeo.bounds.maxX >= xSpan.minX - 20 &&
        partGeo.bounds.minX <= xSpan.maxX + 20
      ) {
        adjacentPartIds.push(partGeo.id);
      }
    }
    return {
      ...c,
      triggerX: xSpan.maxX,
      adjacentPartIds,
    };
  });

  // TẦNG 2: Băm xương thông minh cho mọi dải/mảng dư nằm ngoài các mảng tôn thừa giữ lại ở Tầng 1
  const chopContours = buildTier2SkeletonChopContours(
    scanBounds,
    partGeos,
    tier1.polygons,
    { chopStepMm },
  );

  const cutContours = [...remnantContours, ...chopContours];

  // Kiểm định khe an toàn cho Tầng 1 (>= 4 mm) và kiểm định 0% xâm nhập lòng chi tiết cho Tầng 2
  const minRemnantClearanceMm = measureMinClearanceToParts(remnantContours, validation.parts);
  const chopViolations = checkContoursIntrudeParts(chopContours, validation.parts);

  const totalAreaMm2 = tier1.polygons.reduce((sum, p) => sum + (p.areaMm2 || 0), 0);
  const remnantCutLengthMm = round1(
    remnantContours.reduce((s, c) => s + computeContourCutLength(c), 0),
  );
  const chopCutLengthMm = round1(
    chopContours.reduce((s, c) => s + computeContourCutLength(c), 0),
  );

  // Nếu người dùng chọn Chế độ 1/2 nhưng tấm không còn vùng trống đạt ngưỡng X>=500 & Y>=100 -> hiệu lực thực tế chỉ còn Tầng 2 băm xương
  const effectiveMode =
    requestedMode !== REMNANT_MODES.SKELETON_CHOP && tier1.polygons.length === 0
      ? REMNANT_MODES.SKELETON_CHOP
      : requestedMode;

  return {
    requestedMode,
    effectiveMode,
    autoFallbackToChopOnly:
      requestedMode !== REMNANT_MODES.SKELETON_CHOP && tier1.polygons.length === 0,
    clearanceMm,
    minRectXMm,
    minRectYMm,
    chopStepMm,
    maxSegmentLengthMm,
    scanBounds,
    rects: tier1.rects,
    segmentedRects: tier1.segmentedRects,
    splitLines: tier1.splitLines,
    polygons: tier1.polygons,
    remnantContours,
    chopContours,
    cutContours,
    minRemnantClearanceMm,
    minActualClearanceMm: minRemnantClearanceMm,
    chopIntrusionCount: chopViolations.length,
    totalRemnantAreaM2: Number((totalAreaMm2 / 1e6).toFixed(3)),
    chopCount: chopContours.length,
    remnantCutLengthMm,
    chopCutLengthMm,
    totalExtraCutLengthMm: round1(remnantCutLengthMm + chopCutLengthMm),
  };
}
