import { CNC_GUARDRAILS } from './cncConstants.js';
import {
  computeArcGeometry,
  isPointInPolygon,
  sampleContourPoints,
  validateSheet,
} from './sheetValidator.js';

/**
 * Bộ tối ưu Tôn thừa & Băm xương phế liệu (Lớp lõi thuần JS — không phụ thuộc DOM/React).
 * - Chỉ quét vùng trống trong phạm vi [0 .. X đường cắt đứt cuối tấm] x [0 .. Khổ tôn chuẩn Y].
 * - Giữ khe an toàn tới mọi chi tiết tối thiểu 4 mm (tùy chỉnh >= 4 mm), khóa biên không vượt khổ.
 * - Hỗ trợ 3 chế độ:
 *   + Chế độ 1 (rectangle): Khoanh chữ nhật lớn nhất, có giới hạn kích thước tối thiểu & chia đoạn <= 3000 mm.
 *   + Chế độ 2 (contour_follow): Cắt bám biên gấp khúc cách chi tiết >= 4 mm, tùy chọn bo góc nhẹ & chia đoạn.
 *   + Chế độ 3 (skeleton_chop): Băm dải xương phế liệu theo bước 500 mm ra mép biên, tự kích hoạt khi vùng dư < 100 mm.
 * - Tự cắt ngắn hoặc bỏ đoạn đường cắt đứt cuối tấm nếu trùng mảng tôn thừa giữ lại.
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

function round1(value) {
  const r = Math.round(value * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

function dist2D(a, b) {
  return Math.hypot(b.x - a.x, b.y - a.y);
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

function cross2D(ax, ay, bx, by) {
  return ax * by - ay * bx;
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

  if (((d1 > EPS && d2 < -EPS) || (d1 < -EPS && d2 > EPS)) &&
      ((d3 > EPS && d4 < -EPS) || (d3 < -EPS && d4 > EPS))) {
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

function distanceSegmentToPart(p1, p2, partGeo) {
  const segMinX = Math.min(p1.x, p2.x);
  const segMaxX = Math.max(p1.x, p2.x);
  const segMinY = Math.min(p1.y, p2.y);
  const segMaxY = Math.max(p1.y, p2.y);

  // Loại nhanh theo bounding box nếu cách quá xa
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

  // Kiểm tra nhanh nếu bounding box không giao
  const dxBox = Math.max(0, b.minX - x2, x1 - b.maxX);
  const dyBox = Math.max(0, b.minY - y2, y1 - b.maxY);
  const boxLowerBound = Math.hypot(dxBox, dyBox);

  if (boxLowerBound <= EPS) {
    // Kiểm tra có đỉnh nào của chi tiết nằm trong hình chữ nhật không
    for (const v of partGeo.polygon) {
      if (v.x >= x1 - EPS && v.x <= x2 + EPS && v.y >= y1 - EPS && v.y <= y2 + EPS) {
        return 0;
      }
    }
    // Kiểm tra tâm và 4 góc hình chữ nhật có nằm trong chi tiết không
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

/**
 * Đo khoảng cách thực tế nhỏ nhất từ danh sách đường cắt (tôn thừa / băm xương) tới mọi chi tiết.
 * Dùng để kiểm định rào chắn khe an toàn >= 4 mm trong cả runtime và unit test.
 */
export function measureMinClearanceToParts(contours, parts) {
  const partGeos = buildPartGeometries(parts);
  if (!contours?.length || partGeos.length === 0) {
    return Number.POSITIVE_INFINITY;
  }

  let minD = Number.POSITIVE_INFINITY;
  for (const contour of contours) {
    for (const seg of contour.segments || []) {
      if (seg.type === 'G02' || seg.type === 'G03') {
        const arc = computeArcGeometry(seg.from, seg.to, seg.radius, seg.type);
        if (arc) {
          const arcLen = Math.abs(arc.sweep) * arc.radius;
          const steps = Math.max(6, Math.ceil(arcLen / 4));
          let prev = seg.from;
          for (let i = 1; i <= steps; i += 1) {
            const ang = arc.startAngle + (arc.sweep * i) / steps;
            const cur = {
              x: arc.cx + arc.radius * Math.cos(ang),
              y: arc.cy + arc.radius * Math.sin(ang),
            };
            const d = minDistanceSegmentToParts(prev, cur, partGeos);
            if (d < minD) minD = d;
            prev = cur;
          }
          continue;
        }
      }
      const d = minDistanceSegmentToParts(seg.from, seg.to, partGeos);
      if (d < minD) minD = d;
    }
  }

  return Number.isFinite(minD) ? Number(minD.toFixed(2)) : Number.POSITIVE_INFINITY;
}

/**
 * Dựng lưới ô trống (cell = 5 mm) trong phạm vi [0..scanMaxX] x [0..scanMaxY].
 */
function buildFreeGrid(scanBounds, partGeos, clearanceMm, cellMm = GRID_CELL_MM) {
  const width = Math.max(0, scanBounds.maxX - scanBounds.minX);
  const height = Math.max(0, scanBounds.maxY - scanBounds.minY);
  const cols = Math.max(1, Math.floor(width / cellMm));
  const rows = Math.max(1, Math.floor(height / cellMm));
  const occupied = new Uint8Array(cols * rows);

  // Bán kính an toàn tính tới góc ô (nửa đường chéo ô = cellMm * sqrt(2)/2 ≈ 0.707)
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

/**
 * Tính cạnh hình vuông trống lớn nhất trên toàn tấm (mm) để quyết định tự kích hoạt Chế độ 3 (< 100 mm).
 */
function computeLargestEmptySquareMm(grid) {
  const { cols, rows, cellMm, occupied } = grid;
  let prev = new Uint16Array(cols);
  let curr = new Uint16Array(cols);
  let maxSideCells = 0;

  for (let r = 0; r < rows; r += 1) {
    const rowOffset = r * cols;
    for (let c = 0; c < cols; c += 1) {
      if (occupied[rowOffset + c]) {
        curr[c] = 0;
      } else if (r === 0 || c === 0) {
        curr[c] = 1;
      } else {
        const a = prev[c];
        const b = curr[c - 1];
        const d = prev[c - 1];
        curr[c] = (a < b ? (a < d ? a : d) : b < d ? b : d) + 1;
      }
      if (curr[c] > maxSideCells) maxSideCells = curr[c];
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return maxSideCells * cellMm;
}

/**
 * Tìm hình chữ nhật trống lớn nhất trong lưới bằng thuật toán Histogram O(cols * rows).
 */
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

/**
 * Nở tinh 4 cạnh của hình chữ nhật đến độ chính xác 0.1 mm bằng tìm kiếm nhị phân
 * sao cho tuyệt đối không vượt khổ tôn chuẩn và giữ khoảng cách >= clearanceMm tới mọi chi tiết.
 */
function refineRectEdges(rawRect, partGeos, clearanceMm, scanBounds, otherRects = []) {
  const safeTarget = clearanceMm + SAFETY_ROUND_BUFFER_MM;
  const rect = {
    x1: Math.max(scanBounds.minX, rawRect.x1),
    x2: Math.min(scanBounds.maxX, rawRect.x2),
    y1: Math.max(scanBounds.minY, rawRect.y1),
    y2: Math.min(scanBounds.maxY, rawRect.y2),
  };

  // Nếu hình ban đầu từ lưới chưa đạt safeTarget, co nhẹ từng bước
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

    // Thử trực tiếp sát biên trước (rất hay trúng ngay mép tấm tôn Y=maxY hoặc X=ripCutX)
    const atLimit = { ...rect, [edgeKey]: limitVal };
    if (isRectValidAgainstAll(atLimit, partGeos, safeTarget, scanBounds, otherRects)) {
      rect[edgeKey] = limitVal;
      return;
    }

    // Tìm kiếm nhị phân từ startVal tới limitVal (chính xác < 0.05 mm)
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

  // Nở tối đa ra mép biên trước, sau đó nở các cạnh nội bộ
  const maxExpandDist = 60;
  expandEdge('y2', Math.min(scanBounds.maxY, rect.y2 + maxExpandDist));
  expandEdge('y1', Math.max(scanBounds.minY, rect.y1 - maxExpandDist));
  expandEdge('x2', Math.min(scanBounds.maxX, rect.x2 + maxExpandDist));
  expandEdge('x1', Math.max(scanBounds.minX, rect.x1 - maxExpandDist));

  // Làm tròn 1 chữ số thập phân hướng an toàn (vào trong đối với cạnh nội bộ)
  const rounded = {
    x1: Math.abs(rect.x1 - scanBounds.minX) <= 0.3 ? round1(scanBounds.minX) : round1(Math.ceil(rect.x1 * 10) / 10),
    x2: Math.abs(rect.x2 - scanBounds.maxX) <= 0.3 ? round1(scanBounds.maxX) : round1(Math.floor(rect.x2 * 10) / 10),
    y1: Math.abs(rect.y1 - scanBounds.minY) <= 0.3 ? round1(scanBounds.minY) : round1(Math.ceil(rect.y1 * 10) / 10),
    y2: Math.abs(rect.y2 - scanBounds.maxY) <= 0.3 ? round1(scanBounds.maxY) : round1(Math.floor(rect.y2 * 10) / 10),
  };

  // Đảm bảo sau khi làm tròn 1 chữ số thập phân vẫn tuyệt đối >= clearanceMm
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
 * - Không vượt khổ tôn chuẩn [0..scanMaxX] x [0..scanMaxY].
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

  // Nếu kéo bị chạm phôi hoặc khung khác -> tìm kiếm nhị phân dừng cứng tại ngưỡng an toàn >= clearanceMm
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

/**
 * Xác định khung quét chuẩn [0 .. ripCutX] x [0 .. maxY].
 */
export function resolveScanBounds(validation, options = {}) {
  const maxY = Math.max(
    100,
    Number(options.maxY) || validation?.limits?.maxY || CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
  );
  const ripCutX = validation?.ripCut
    ? validation.ripCut.contour.startPoint.x
    : validation?.partsBounds?.maxX ?? validation?.bounds?.maxX ?? 0;

  return {
    minX: 0,
    maxX: round1(Math.max(0, ripCutX)),
    minY: 0,
    maxY: round1(maxY),
    hasRipCut: Boolean(validation?.ripCut),
  };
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
    role,
    startPoint: { ...clean[0] },
    endPoint: { ...clean[clean.length - 1] },
    segments,
    isClosed: false,
    ...meta,
  };
}

/**
 * Gộp chuỗi các đoạn cắt liên tiếp thành polyline giảm số điểm bắt đầu và khử các đoạn chồng lấn đồng trục.
 */
function mergeAndDeduplicateLineSegments(rawSegments, role) {
  // 1. Hợp nhất các đoạn đứng (cùng X) và ngang (cùng Y) bị chồng lấn một phần để không bao giờ cắt đè 2 lần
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
    for (const [y1, y2] of mergeIntervals(intervals)) {
      if (y2 - y1 >= 1.0) {
        unique.push({
          from: { x, y: round1(y1), z: 0 },
          to: { x, y: round1(y2), z: 0 },
        });
      }
    }
  }
  for (const { y, intervals } of horizontals.values()) {
    for (const [x1, x2] of mergeIntervals(intervals)) {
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

  // 2. Nối chuỗi các đoạn chung đầu mút để giảm số lần chọc mỏ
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
 * CHẾ ĐỘ 1: Khoanh chữ nhật trống lớn nhất + tự chia đoạn <= maxSegmentLengthMm (3000 mm).
 */
function buildRectangleModePlan(grid, scanBounds, partGeos, options) {
  const {
    clearanceMm,
    minRectWidthMm,
    minRectHeightMm,
    maxSegmentLengthMm,
    customRects,
  } = options;

  let rects = [];

  if (Array.isArray(customRects) && customRects.length > 0) {
    // Kiểm định lại các khung do người dùng kéo thả chỉnh tay để luôn khóa an toàn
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
      const raw = findLargestEmptyRectInGrid(grid, usedMask, minRectWidthMm, minRectHeightMm);
      if (!raw) break;

      const refined = refineRectEdges(raw, partGeos, clearanceMm, scanBounds, rects);
      if (!refined) break;

      const width = refined.x2 - refined.x1;
      const height = refined.y2 - refined.y1;
      if (width < minRectWidthMm - 0.2 || height < minRectHeightMm - 0.2) {
        // Đánh dấu vùng lưới này để không bị kẹt lặp vô hạn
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

      // Đánh dấu vùng đã chiếm trên lưới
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

  // Sắp xếp khung theo trục X tăng dần (từ gốc đến cuối tấm)
  rects.sort((a, b) => a.x1 - b.x1 || a.y1 - b.y1);

  // Tạo các đoạn cắt tách khung chữ nhật & chia đoạn nếu dài hơn maxSegmentLengthMm (3000 mm)
  const rawCutSegments = [];
  const splitLines = [];
  const ripCutCoveredIntervals = [];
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

    // Các cạnh nội bộ cần cắt để tách mảng tôn thừa khỏi vùng phôi/xương rác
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
    } else {
      // Mảng tôn thừa chạm đường cắt đứt cuối tấm -> ghi nhận khoảng Y để cắt ngắn/bỏ đoạn Rip Cut trùng
      ripCutCoveredIntervals.push([rect.y1, rect.y2]);
    }
  }

  const cutContours = mergeAndDeduplicateLineSegments(rawCutSegments, 'remnant');
  const polygons = rects.map((r) => ({
    id: r.id,
    points: [
      { x: r.x1, y: r.y1 },
      { x: r.x2, y: r.y1 },
      { x: r.x2, y: r.y2 },
      { x: r.x1, y: r.y2 },
    ],
    areaMm2: r.areaMm2,
  }));

  return {
    rects,
    segmentedRects,
    splitLines,
    polygons,
    cutContours,
    ripCutCoveredIntervals,
  };
}

/**
 * Tìm tọa độ Y an toàn thấp nhất trên đường đứng X = x đi lên tới scanMaxY
 * sao cho mọi điểm trên đoạn [ySafe, scanMaxY] đều cách chi tiết >= targetClearance.
 */
function findLowestSafeYFromTop(x, scanBounds, partGeos, targetClearance) {
  // Kiểm tra điểm trên cùng trước
  if (minDistancePointToParts({ x, y: scanBounds.maxY }, partGeos) < targetClearance) {
    return scanBounds.maxY;
  }

  // Tìm khoảng chặn theo Y từ các chi tiết có X nằm trong [x - targetClearance, x + targetClearance]
  let blockingMaxY = scanBounds.minY;
  for (const partGeo of partGeos) {
    if (
      partGeo.bounds.maxX < x - targetClearance - 0.5 ||
      partGeo.bounds.minX > x + targetClearance + 0.5
    ) {
      continue;
    }
    const candidateY = Math.min(scanBounds.maxY, partGeo.bounds.maxY + targetClearance + 1);
    if (candidateY > blockingMaxY) {
      blockingMaxY = candidateY;
    }
  }

  // Tìm kiếm nhị phân chính xác giữa [scanBounds.minY, blockingMaxY]
  let lo = scanBounds.minY;
  let hi = Math.min(scanBounds.maxY, blockingMaxY);

  // Kiểm tra nhanh nếu toàn đoạn từ đáy lên đỉnh đều an toàn
  if (
    minDistanceSegmentToParts(
      { x, y: scanBounds.minY },
      { x, y: scanBounds.maxY },
      partGeos,
    ) >= targetClearance
  ) {
    return scanBounds.minY;
  }

  for (let iter = 0; iter < 15; iter += 1) {
    const mid = (lo + hi) / 2;
    const d = minDistanceSegmentToParts(
      { x, y: mid },
      { x, y: scanBounds.maxY },
      partGeos,
    );
    if (d >= targetClearance) {
      hi = mid;
    } else {
      lo = mid;
    }
  }

  return round1(Math.min(scanBounds.maxY, Math.ceil(hi * 10) / 10));
}

/**
 * Áp dụng bo góc nhẹ (G02/G03) tại các góc gấp khúc vuông trên đường bám biên,
 * chỉ bo nếu đoạn cung sau bo vẫn đảm bảo khoảng cách >= clearanceMm tới mọi chi tiết.
 */
function buildContourFollowSegmentsWithOptionalRounding(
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
    if (!prev || dist2D(prev, rPt) > 0.2) clean.push(rPt);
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

    const dot = len1 > EPS && len2 > EPS ? (v1x * v2x + v1y * v2y) / (len1 * len2) : 1;
    const isNearRightAngle = Math.abs(dot) < 0.2;
    const r = round1(Math.min(roundRadiusMm, len1 * 0.35, len2 * 0.35));

    if (isNearRightAngle && r >= 3) {
      const u1x = v1x / len1;
      const u1y = v1y / len1;
      const u2x = v2x / len2;
      const u2y = v2y / len2;

      const arcStart = {
        x: round1(pCorner.x - u1x * r),
        y: round1(pCorner.y - u1y * r),
        z: 0,
      };
      const arcEnd = {
        x: round1(pCorner.x + u2x * r),
        y: round1(pCorner.y + u2y * r),
        z: 0,
      };

      const turnCross = cross2D(u1x, u1y, u2x, u2y);
      const arcType = turnCross > 0 ? 'G03' : 'G02';

      // Kiểm định khoảng cách dây cung bo tới chi tiết trước khi chấp nhận
      const arcMidClearance = minDistanceSegmentToParts(arcStart, arcEnd, partGeos);
      if (arcMidClearance >= clearanceMm + 0.1 && dist2D(current, arcStart) > 0.2) {
        segments.push({ type: 'G01', from: { ...current }, to: { ...arcStart } });
        segments.push({
          type: arcType,
          from: { ...arcStart },
          to: { ...arcEnd },
          radius: r,
        });
        current = { ...arcEnd };
        continue;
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
  return {
    role: 'remnant',
    startPoint: { ...segments[0].from },
    endPoint: { ...segments[segments.length - 1].to },
    segments,
    isClosed: false,
  };
}

/**
 * CHẾ ĐỘ 2: Cắt bám biên gấp khúc (skyline/staircase bám sát chi tiết cách >= clearanceMm).
 * Thu hồi phần mảng tôn thừa tối đa sát mép trên (hoặc mép dưới), tùy chọn bo góc nhẹ & chia đoạn <= maxSegmentLengthMm.
 */
function buildContourFollowModePlan(grid, scanBounds, partGeos, options) {
  const {
    clearanceMm,
    minRectWidthMm,
    minRectHeightMm,
    maxSegmentLengthMm,
    roundCorners,
    roundRadiusMm,
  } = options;

  const safeTarget = clearanceMm + SAFETY_ROUND_BUFFER_MM;
  const minBandHeight = Math.max(80, Math.min(minRectHeightMm, 120));
  const minSpanX = Math.max(100, minRectWidthMm);

  // Lọc nhanh từ lưới grid.occupied (O(cols * rows) < 1 ms) để xác định các đoạn X tiềm năng sát mép trên
  const colCount = grid.cols;
  const colStep = grid.cellMm;
  const colSafeY = new Float64Array(colCount);
  const coarseBandThreshold = Math.max(40, minBandHeight - colStep * 3);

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

  // Tìm các đoạn X liên tục có khoảng trống sát mép trên >= coarseBandThreshold
  const coarseRuns = [];
  let runStart = -1;
  for (let c = 0; c <= colCount; c += 1) {
    const isUsable = c < colCount && scanBounds.maxY - colSafeY[c] >= coarseBandThreshold;
    if (isUsable && runStart === -1) {
      runStart = c;
    } else if (!isUsable && runStart !== -1) {
      const spanMm = (c - runStart) * colStep;
      if (spanMm >= minSpanX - colStep * 2) {
        coarseRuns.push({ cStart: runStart, cEnd: c });
      }
      runStart = -1;
    }
  }

  // Chỉ tinh chỉnh hình học chính xác trên các đoạn runs tìm được (giảm 95% số lần gọi binary search)
  const runs = [];
  for (const cr of coarseRuns) {
    // Lấy mẫu tinh tại các bước 4 ô (20 mm) hoặc cột có thay đổi bậc, giữ ngưỡng an toàn tối đa
    for (let c = cr.cStart; c < cr.cEnd; c += 1) {
      const isEdge = c === cr.cStart || c === cr.cEnd - 1;
      const changed = c > cr.cStart && Math.abs(colSafeY[c] - colSafeY[c - 1]) > 0.1;
      if (isEdge || changed || (c - cr.cStart) % 4 === 0) {
        const xA = scanBounds.minX + c * colStep;
        const xB = Math.min(scanBounds.maxX, xA + colStep);
        const yA = findLowestSafeYFromTop(xA, scanBounds, partGeos, safeTarget);
        const yB = findLowestSafeYFromTop(xB, scanBounds, partGeos, safeTarget);
        colSafeY[c] = Math.max(yA, yB);
      } else {
        colSafeY[c] = colSafeY[c - 1];
      }
    }

    let subStart = -1;
    for (let c = cr.cStart; c <= cr.cEnd; c += 1) {
      const isUsable = c < cr.cEnd && scanBounds.maxY - colSafeY[c] >= minBandHeight;
      if (isUsable && subStart === -1) {
        subStart = c;
      } else if (!isUsable && subStart !== -1) {
        if ((c - subStart) * colStep >= minSpanX) {
          runs.push({ cStart: subStart, cEnd: c });
        }
        subStart = -1;
      }
    }
  }

  const cutContours = [];
  const polygons = [];
  const splitLines = [];
  const ripCutCoveredIntervals = [];

  for (let rIdx = 0; rIdx < runs.length; rIdx += 1) {
    const run = runs[rIdx];
    // Tinh chỉnh biên trái X1 và biên phải X2 của vùng bám biên
    let startX = round1(scanBounds.minX + run.cStart * colStep);
    let endX =
      run.cEnd >= colCount
        ? round1(scanBounds.maxX)
        : round1(Math.min(scanBounds.maxX, scanBounds.minX + run.cEnd * colStep));

    // Nở nhẹ biên trái về phía X nhỏ hơn 0.1 mm nếu an toàn
    const firstBandY = colSafeY[run.cStart];
    if (startX > scanBounds.minX + 0.5) {
      let lo = Math.max(scanBounds.minX, startX - colStep * 2);
      let hi = startX;
      for (let it = 0; it < 12; it += 1) {
        const mid = (lo + hi) / 2;
        const d = minDistanceSegmentToParts(
          { x: mid, y: firstBandY },
          { x: mid, y: scanBounds.maxY },
          partGeos,
        );
        if (d >= safeTarget) hi = mid;
        else lo = mid;
      }
      startX = round1(Math.ceil(hi * 10) / 10);
    }

    // Gom thành các bậc thang phẳng (khử răng cưa < 10 mm bằng cách lấy mức Y an toàn hơn)
    const rawSteps = [];
    for (let c = run.cStart; c < run.cEnd; c += 1) {
      const x1 = c === run.cStart ? startX : round1(scanBounds.minX + c * colStep);
      const x2 =
        c === run.cEnd - 1
          ? endX
          : round1(Math.min(scanBounds.maxX, scanBounds.minX + (c + 1) * colStep));
      const y = round1(colSafeY[c]);
      const last = rawSteps[rawSteps.length - 1];
      if (last && Math.abs(last.y - y) <= 8) {
        last.x2 = x2;
        last.y = Math.max(last.y, y);
      } else {
        rawSteps.push({ x1, x2, y });
      }
    }

    // Đảm bảo từng bậc ngang & đoạn đứng chuyển bậc đều cách mọi chi tiết >= clearanceMm
    for (let s = 0; s < rawSteps.length; s += 1) {
      const step = rawSteps[s];
      let guard = 0;
      while (
        guard < 60 &&
        minDistanceSegmentToParts(
          { x: step.x1, y: step.y },
          { x: step.x2, y: step.y },
          partGeos,
        ) < safeTarget
      ) {
        step.y = round1(Math.min(scanBounds.maxY, step.y + 0.5));
        guard += 1;
      }
    }

    // Bảo đảm đoạn chuyển bậc đứng tại x = step.x1 an toàn
    for (let s = 1; s < rawSteps.length; s += 1) {
      const prev = rawSteps[s - 1];
      const curr = rawSteps[s];
      const yLow = Math.min(prev.y, curr.y);
      const yHigh = Math.max(prev.y, curr.y);
      let guard = 0;
      while (
        guard < 40 &&
        minDistanceSegmentToParts(
          { x: curr.x1, y: yLow },
          { x: curr.x1, y: yHigh },
          partGeos,
        ) < safeTarget
      ) {
        if (prev.y < curr.y) {
          // Chuyển lên trên -> lùi ranh giới sang trái (xa chi tiết bên phải)
          curr.x1 = round1(curr.x1 - 0.5);
          prev.x2 = curr.x1;
        } else {
          // Chuyển xuống dưới -> tiến ranh giới sang phải (xa chi tiết bên trái)
          curr.x1 = round1(curr.x1 + 0.5);
          prev.x2 = curr.x1;
        }
        guard += 1;
      }
    }

    const validSteps = rawSteps.filter((s) => s.x2 - s.x1 > 1.0 && scanBounds.maxY - s.y >= 40);
    if (validSteps.length === 0) continue;

    // Dựng đường cắt gấp khúc bám biên
    const pathPoints = [];
    const firstStep = validSteps[0];
    const lastStep = validSteps[validSteps.length - 1];
    const touchesLeft = firstStep.x1 <= scanBounds.minX + 0.5;
    const touchesRight = lastStep.x2 >= scanBounds.maxX - 0.5;

    if (!touchesLeft) {
      pathPoints.push({ x: firstStep.x1, y: scanBounds.maxY });
    }
    for (let s = 0; s < validSteps.length; s += 1) {
      const st = validSteps[s];
      pathPoints.push({ x: st.x1, y: st.y });
      pathPoints.push({ x: st.x2, y: st.y });
    }
    if (!touchesRight) {
      pathPoints.push({ x: lastStep.x2, y: scanBounds.maxY });
    } else {
      ripCutCoveredIntervals.push([lastStep.y, scanBounds.maxY]);
    }

    const contour = buildContourFollowSegmentsWithOptionalRounding(
      pathPoints,
      roundCorners,
      roundRadiusMm,
      partGeos,
      clearanceMm,
    );
    if (contour) cutContours.push(contour);

    // Tự chia đoạn theo chiều dài tối đa (mặc định 3000 mm) cho dễ bê vác
    const totalRunWidth = lastStep.x2 - firstStep.x1;
    if (maxSegmentLengthMm > 100 && totalRunWidth > maxSegmentLengthMm + 1) {
      const pieceCount = Math.ceil(totalRunWidth / maxSegmentLengthMm);
      const stepX = totalRunWidth / pieceCount;
      for (let p = 1; p < pieceCount; p += 1) {
        const splitX = round1(firstStep.x1 + stepX * p);
        const ownerStep =
          validSteps.find((st) => splitX >= st.x1 - 0.5 && splitX <= st.x2 + 0.5) || validSteps[0];
        const yBottom = ownerStep.y;
        const seg = {
          from: { x: splitX, y: yBottom, z: 0 },
          to: { x: splitX, y: scanBounds.maxY, z: 0 },
        };
        if (minDistanceSegmentToParts(seg.from, seg.to, partGeos) >= clearanceMm) {
          splitLines.push(seg);
          const splitContour = makeContourFromPoints([seg.from, seg.to], 'remnant');
          if (splitContour) cutContours.push(splitContour);
        }
      }
    }

    // Dựng đa giác vùng tôn thừa bám biên để tô hiển thị & tính diện tích
    const polyPts = [
      { x: firstStep.x1, y: scanBounds.maxY },
      ...validSteps.flatMap((st) => [
        { x: st.x1, y: st.y },
        { x: st.x2, y: st.y },
      ]),
      { x: lastStep.x2, y: scanBounds.maxY },
    ];
    let areaMm2 = 0;
    for (const st of validSteps) {
      areaMm2 += (st.x2 - st.x1) * (scanBounds.maxY - st.y);
    }
    polygons.push({
      id: `contour-follow-${rIdx + 1}`,
      points: polyPts,
      areaMm2: round1(areaMm2),
      areaM2: Number((areaMm2 / 1e6).toFixed(3)),
      bounds: {
        x1: firstStep.x1,
        x2: lastStep.x2,
        y1: Math.min(...validSteps.map((s) => s.y)),
        y2: scanBounds.maxY,
      },
    });
  }

  return {
    rects: [],
    segmentedRects: [],
    splitLines,
    polygons,
    cutContours,
    ripCutCoveredIntervals,
  };
}

/**
 * Tìm tất cả các khoảng trống an toàn theo trục Y tại tọa độ X cố định
 * sao cho mọi điểm trong khoảng đều cách mọi chi tiết >= targetClearance.
 */
function findSafeYIntervalsAtX(x, scanBounds, partGeos, targetClearance) {
  const stepMm = 2;
  const totalSteps = Math.max(1, Math.ceil((scanBounds.maxY - scanBounds.minY) / stepMm));
  const rawIntervals = [];
  let inFree = false;
  let startY = scanBounds.minY;

  for (let i = 0; i <= totalSteps; i += 1) {
    const y = Math.min(scanBounds.maxY, scanBounds.minY + i * stepMm);
    const isFree =
      i < totalSteps + 1 && minDistancePointToParts({ x, y }, partGeos) >= targetClearance;

    if (isFree && !inFree) {
      inFree = true;
      startY = y;
    } else if (!isFree && inFree) {
      const endY = Math.max(startY, scanBounds.minY + (i - 1) * stepMm);
      rawIntervals.push([startY, endY]);
      inFree = false;
    }
  }
  if (inFree) {
    rawIntervals.push([startY, scanBounds.maxY]);
  }

  // Tinh chỉnh chính xác 2 đầu khoảng Y bằng binary search 0.1 mm
  const refined = [];
  for (const [rawA, rawB] of rawIntervals) {
    let a = rawA;
    let b = rawB;

    if (a <= scanBounds.minY + stepMm + 0.1) {
      if (minDistancePointToParts({ x, y: scanBounds.minY }, partGeos) >= targetClearance) {
        a = scanBounds.minY;
      }
    } else {
      let lo = Math.max(scanBounds.minY, a - stepMm);
      let hi = a;
      for (let it = 0; it < 8; it += 1) {
        const mid = (lo + hi) / 2;
        if (minDistancePointToParts({ x, y: mid }, partGeos) >= targetClearance) hi = mid;
        else lo = mid;
      }
      a = Math.ceil(hi * 10) / 10;
    }

    if (b >= scanBounds.maxY - stepMm - 0.1) {
      if (minDistancePointToParts({ x, y: scanBounds.maxY }, partGeos) >= targetClearance) {
        b = scanBounds.maxY;
      }
    } else {
      let lo = b;
      let hi = Math.min(scanBounds.maxY, b + stepMm);
      for (let it = 0; it < 8; it += 1) {
        const mid = (lo + hi) / 2;
        if (minDistancePointToParts({ x, y: mid }, partGeos) >= targetClearance) lo = mid;
        else hi = mid;
      }
      b = Math.floor(lo * 10) / 10;
    }

    a = round1(Math.max(scanBounds.minY, a));
    b = round1(Math.min(scanBounds.maxY, b));

    // Kiểm định toàn đoạn bằng distanceSegmentToParts để đảm bảo 100% an toàn
    if (
      b - a >= 5 &&
      minDistanceSegmentToParts({ x, y: a }, { x, y: b }, partGeos) >= targetClearance - 0.05
    ) {
      refined.push([a, b]);
    }
  }

  return refined;
}

/**
 * CHẾ ĐỘ 3: Băm dải xương phế liệu theo bước mặc định 500 mm ra mép biên.
 * Ưu tiên các nhát cắt nối liền từ sát chi tiết (giữ khe >= clearanceMm) thẳng ra mép biên tấm tôn
 * để giảm tối đa số điểm bắt đầu và tách rời hoàn toàn khung xương rác thành khúc <= 500 mm.
 */
function buildSkeletonChopModePlan(scanBounds, partGeos, options) {
  const { clearanceMm, chopStepMm } = options;
  const stepMm = Math.max(100, Number(chopStepMm) || CNC_GUARDRAILS.SKELETON_CHOP_MM);
  const safeTarget = clearanceMm + SAFETY_ROUND_BUFFER_MM;

  const chopContours = [];
  const chopPositionsX = [];
  for (let x = stepMm; x < scanBounds.maxX - 40; x += stepMm) {
    chopPositionsX.push(round1(x));
  }

  // Duyệt theo chiều tiến dần X (0 -> X_max), zíc-zắc Y để tối ưu không tải
  let preferTopToBottom = false;
  for (const x of chopPositionsX) {
    const intervals = findSafeYIntervalsAtX(x, scanBounds, partGeos, safeTarget);

    // Ưu tiên đoạn chạm mép biên trên/dưới (>= 6 mm) và cầu xương nội bộ đủ dài (>= 18 mm)
    const selected = intervals.filter(([yA, yB]) => {
      const touchesEdge = yA <= scanBounds.minY + 0.5 || yB >= scanBounds.maxY - 0.5;
      return touchesEdge ? yB - yA >= 6 : yB - yA >= 18;
    });

    if (selected.length === 0) continue;

    const ordered = preferTopToBottom ? [...selected].reverse() : selected;
    for (const [yA, yB] of ordered) {
      // Nếu chạm biên trên/dưới, đi thẳng từ đầu sát chi tiết ra biên (hoặc từ biên vào) — đúng 1 nét duy nhất
      const pStart = preferTopToBottom ? { x, y: yB } : { x, y: yA };
      const pEnd = preferTopToBottom ? { x, y: yA } : { x, y: yB };
      const contour = makeContourFromPoints([pStart, pEnd], 'skeleton_chop', {
        chopX: x,
        touchesSheetEdge: yA <= scanBounds.minY + 0.5 || yB >= scanBounds.maxY - 0.5,
      });
      if (contour) chopContours.push(contour);
    }

    preferTopToBottom = !preferTopToBottom;
  }

  return {
    rects: [],
    segmentedRects: [],
    splitLines: [],
    polygons: [],
    cutContours: chopContours,
    ripCutCoveredIntervals: [],
  };
}

/**
 * Hợp nhất các khoảng [a, b] chồng lấn hoặc kề nhau.
 */
function mergeIntervals(intervals) {
  if (!intervals.length) return [];
  const sorted = intervals
    .map(([a, b]) => (a <= b ? [a, b] : [b, a]))
    .sort((u, v) => u[0] - v[0]);

  const merged = [sorted[0]];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = merged[merged.length - 1];
    const cur = sorted[i];
    if (cur[0] <= prev[1] + 0.5) {
      prev[1] = Math.max(prev[1], cur[1]);
    } else {
      merged.push([cur[0], cur[1]]);
    }
  }
  return merged;
}

/**
 * Tự động cắt ngắn hoặc bỏ đoạn đường cắt đứt cuối tấm nếu trùng mảng tôn thừa giữ lại.
 */
export function trimRipCutByRemnantIntervals(ripCutContour, coveredIntervals, scanBounds) {
  if (!ripCutContour || !Array.isArray(coveredIntervals) || coveredIntervals.length === 0) {
    return {
      remainingContours: ripCutContour ? [ripCutContour] : [],
      removedIntervals: [],
      wasTrimmed: false,
      removedCompletely: false,
      originalSpan: ripCutContour
        ? round1(Math.abs(ripCutContour.endPoint.y - ripCutContour.startPoint.y))
        : 0,
      remainingSpan: ripCutContour
        ? round1(Math.abs(ripCutContour.endPoint.y - ripCutContour.startPoint.y))
        : 0,
    };
  }

  const ripX = round1(ripCutContour.startPoint.x);
  const yStartOrig = ripCutContour.startPoint.y;
  const yEndOrig = ripCutContour.endPoint.y;
  const yLow = Math.min(yStartOrig, yEndOrig);
  const yHigh = Math.max(yStartOrig, yEndOrig);
  const originalSpan = round1(yHigh - yLow);

  // Nếu mảng tôn thừa chạm mép trên (maxY) hoặc mép dưới (0), mở rộng khoảng trừ trùm qua phần cắt lố
  const expanded = coveredIntervals.map(([a, b]) => {
    const lo = a <= scanBounds.minY + 1.0 ? Math.min(a, yLow) : a;
    const hi = b >= scanBounds.maxY - 1.0 ? Math.max(b, yHigh) : b;
    return [Math.max(yLow, lo), Math.min(yHigh, hi)];
  });

  const mergedCovered = mergeIntervals(expanded).filter(([a, b]) => b - a > 0.5);
  if (mergedCovered.length === 0) {
    return {
      remainingContours: [ripCutContour],
      removedIntervals: [],
      wasTrimmed: false,
      removedCompletely: false,
      originalSpan,
      remainingSpan: originalSpan,
    };
  }

  const remainingIntervals = [];
  let cursorY = yLow;
  for (const [cA, cB] of mergedCovered) {
    if (cA > cursorY + 2.0) {
      remainingIntervals.push([round1(cursorY), round1(cA)]);
    }
    cursorY = Math.max(cursorY, cB);
  }
  if (yHigh > cursorY + 2.0) {
    remainingIntervals.push([round1(cursorY), round1(yHigh)]);
  }

  const isBottomToTop = yStartOrig <= yEndOrig;
  const orderedRemaining = isBottomToTop ? remainingIntervals : [...remainingIntervals].reverse();

  const remainingContours = orderedRemaining.map(([a, b], idx) => {
    const p1 = { x: ripX, y: isBottomToTop ? a : b, z: 0 };
    const p2 = { x: ripX, y: isBottomToTop ? b : a, z: 0 };
    return {
      ...ripCutContour,
      id: ripCutContour.id,
      role: 'rip_cut',
      ripCutPartIndex: idx,
      startPoint: p1,
      endPoint: p2,
      segments: [{ type: 'G01', from: { ...p1 }, to: { ...p2 } }],
      isClosed: false,
    };
  });

  const remainingSpan = round1(
    remainingIntervals.reduce((acc, [a, b]) => acc + (b - a), 0),
  );

  return {
    remainingContours,
    removedIntervals: mergedCovered.map(([a, b]) => ({
      x: ripX,
      y1: round1(a),
      y2: round1(b),
    })),
    wasTrimmed: true,
    removedCompletely: remainingContours.length === 0,
    originalSpan,
    remainingSpan,
  };
}

/**
 * Hàm chính tính phương án Tôn thừa & Băm xương cho 1 tấm CNC.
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
  const minRectWidthMm = Math.max(
    40,
    Number(options.minRectWidthMm) || defaults.MIN_RECT_WIDTH_MM,
  );
  const minRectHeightMm = Math.max(
    40,
    Number(options.minRectHeightMm) || defaults.MIN_RECT_HEIGHT_MM,
  );
  const maxSegmentLengthMm = Math.max(
    200,
    Number(options.maxSegmentLengthMm) || defaults.MAX_SEGMENT_LENGTH_MM,
  );
  const chopStepMm = Math.max(
    100,
    Number(options.chopStepMm) || defaults.CHOP_STEP_MM,
  );
  const autoChopThresholdMm = Math.max(
    20,
    Number(options.autoChopThresholdMm) || defaults.AUTO_CHOP_THRESHOLD_MM,
  );
  const autoChopWhenSmall = options.autoChopWhenSmall ?? defaults.AUTO_CHOP_WHEN_SMALL;
  const roundCorners = Boolean(options.roundCorners ?? defaults.ROUND_CORNERS);
  const roundRadiusMm = Math.max(
    4,
    Number(options.roundRadiusMm) || defaults.ROUND_RADIUS_MM,
  );
  const trimRipCut = options.trimRipCut ?? defaults.TRIM_RIP_CUT;

  const scanBounds = resolveScanBounds(validation, options);
  const partGeos = buildPartGeometries(validation.parts);

  if (requestedMode === REMNANT_MODES.OFF || scanBounds.maxX <= 10) {
    return {
      requestedMode,
      effectiveMode: REMNANT_MODES.OFF,
      autoActivatedChop: false,
      largestEmptySquareMm: 0,
      clearanceMm,
      scanBounds,
      rects: [],
      segmentedRects: [],
      splitLines: [],
      polygons: [],
      cutContours: [],
      ripCutCoveredIntervals: [],
      ripCutTrim: null,
      minActualClearanceMm: Number.POSITIVE_INFINITY,
      totalRemnantAreaM2: 0,
      chopCount: 0,
    };
  }

  const grid = buildFreeGrid(scanBounds, partGeos, clearanceMm, GRID_CELL_MM);
  const largestEmptySquareMm = computeLargestEmptySquareMm(grid);

  let effectiveMode = requestedMode;
  let autoActivatedChop = false;
  let planData;

  if (requestedMode === REMNANT_MODES.SKELETON_CHOP) {
    planData = buildSkeletonChopModePlan(scanBounds, partGeos, {
      clearanceMm,
      chopStepMm,
    });
  } else if (
    autoChopWhenSmall &&
    largestEmptySquareMm < autoChopThresholdMm &&
    !(Array.isArray(options.customRects) && options.customRects.length > 0)
  ) {
    // Vùng trống lớn nhất nhỏ hơn 100 mm -> tự kích hoạt Chế độ 3 (Băm dải xương phế liệu)
    effectiveMode = REMNANT_MODES.SKELETON_CHOP;
    autoActivatedChop = true;
    planData = buildSkeletonChopModePlan(scanBounds, partGeos, {
      clearanceMm,
      chopStepMm,
    });
  } else if (requestedMode === REMNANT_MODES.CONTOUR_FOLLOW) {
    planData = buildContourFollowModePlan(grid, scanBounds, partGeos, {
      clearanceMm,
      minRectWidthMm,
      minRectHeightMm,
      maxSegmentLengthMm,
      roundCorners,
      roundRadiusMm,
    });
    if (planData.polygons.length === 0 && autoChopWhenSmall) {
      effectiveMode = REMNANT_MODES.SKELETON_CHOP;
      autoActivatedChop = true;
      planData = buildSkeletonChopModePlan(scanBounds, partGeos, {
        clearanceMm,
        chopStepMm,
      });
    }
  } else {
    planData = buildRectangleModePlan(grid, scanBounds, partGeos, {
      clearanceMm,
      minRectWidthMm,
      minRectHeightMm,
      maxSegmentLengthMm,
      customRects: options.customRects,
    });
    if (planData.rects.length === 0 && autoChopWhenSmall) {
      effectiveMode = REMNANT_MODES.SKELETON_CHOP;
      autoActivatedChop = true;
      planData = buildSkeletonChopModePlan(scanBounds, partGeos, {
        clearanceMm,
        chopStepMm,
      });
    }
  }

  const ripCutTrim =
    trimRipCut && validation.ripCut
      ? trimRipCutByRemnantIntervals(
          validation.ripCut.contour,
          planData.ripCutCoveredIntervals,
          scanBounds,
        )
      : null;

  const minActualClearanceMm = measureMinClearanceToParts(
    planData.cutContours,
    validation.parts,
  );

  const totalAreaMm2 = planData.polygons.reduce((sum, p) => sum + (p.areaMm2 || 0), 0);

  return {
    requestedMode,
    effectiveMode,
    autoActivatedChop,
    largestEmptySquareMm,
    clearanceMm,
    chopStepMm,
    maxSegmentLengthMm,
    scanBounds,
    rects: planData.rects,
    segmentedRects: planData.segmentedRects,
    splitLines: planData.splitLines,
    polygons: planData.polygons,
    cutContours: planData.cutContours,
    ripCutCoveredIntervals: planData.ripCutCoveredIntervals,
    ripCutTrim,
    minActualClearanceMm,
    totalRemnantAreaM2: Number((totalAreaMm2 / 1e6).toFixed(3)),
    chopCount:
      effectiveMode === REMNANT_MODES.SKELETON_CHOP ? planData.cutContours.length : 0,
  };
}

function reverseOpenContour(contour) {
  const reversedSegs = [];
  for (let i = contour.segments.length - 1; i >= 0; i -= 1) {
    const seg = contour.segments[i];
    const nextType = seg.type === 'G02' ? 'G03' : seg.type === 'G03' ? 'G02' : seg.type;
    reversedSegs.push({
      ...seg,
      type: nextType,
      from: { ...seg.to },
      to: { ...seg.from },
    });
  }
  return {
    ...contour,
    startPoint: { ...reversedSegs[0].from },
    endPoint: { ...reversedSegs[reversedSegs.length - 1].to },
    segments: reversedSegs,
  };
}

function cloneOpenContour(contour) {
  return {
    ...contour,
    startPoint: { ...contour.startPoint },
    endPoint: { ...contour.endPoint },
    segments: contour.segments.map((s) => ({
      ...s,
      from: { ...s.from },
      to: { ...s.to },
    })),
  };
}

/**
 * Sắp xếp & định hướng các nét cắt tôn thừa / băm xương theo điểm gần đầu cắt nhất
 * để giảm quãng chạy không tải trước khi đi tới đường cắt đứt cuối tấm.
 */
function orderContoursFromCursor(contours, startCursor) {
  if (!contours || contours.length === 0) {
    return { ordered: [], endPos: startCursor };
  }
  const remaining = contours.map(cloneOpenContour);
  const ordered = [];
  let cursor = startCursor || { x: 0, y: 0, z: 0 };

  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestReverse = false;
    let bestDist = Number.POSITIVE_INFINITY;

    for (let i = 0; i < remaining.length; i += 1) {
      const c = remaining[i];
      const dStart = dist2D(cursor, c.startPoint);
      const dEnd = dist2D(cursor, c.endPoint);
      if (dStart < bestDist) {
        bestDist = dStart;
        bestIdx = i;
        bestReverse = false;
      }
      if (dEnd < bestDist) {
        bestDist = dEnd;
        bestIdx = i;
        bestReverse = true;
      }
    }

    const picked = remaining.splice(bestIdx, 1)[0];
    const finalContour = bestReverse ? reverseOpenContour(picked) : picked;
    ordered.push(finalContour);
    cursor = finalContour.endPoint;
  }

  return { ordered, endPos: cursor };
}

/**
 * Ghép các đường cắt tôn thừa / băm xương vào sau danh sách contour phôi và tự động cắt ngắn / bỏ đoạn
 * đường cắt đứt cuối tấm nếu trùng mảng tôn thừa giữ lại.
 */
export function attachRemnantPlanToContours(bodyContours, ripCutEntry, remnantPlan) {
  const baseContours = Array.isArray(bodyContours) ? bodyContours : [];
  const lastBodyPos =
    baseContours.length > 0
      ? baseContours[baseContours.length - 1].endPoint
      : { x: 0, y: 0, z: 0 };

  if (!remnantPlan || remnantPlan.effectiveMode === REMNANT_MODES.OFF) {
    const ripList = ripCutEntry ? [cloneOpenContour({ ...ripCutEntry.contour, role: 'rip_cut' })] : [];
    const { ordered: orderedRip } = orderContoursFromCursor(ripList, lastBodyPos);
    return [...baseContours, ...orderedRip];
  }

  const { ordered: orderedRemnants, endPos } = orderContoursFromCursor(
    remnantPlan.cutContours || [],
    lastBodyPos,
  );

  let ripContours = [];
  if (remnantPlan.ripCutTrim) {
    ripContours = remnantPlan.ripCutTrim.remainingContours.map((c) =>
      cloneOpenContour({ ...c, role: 'rip_cut' }),
    );
  } else if (ripCutEntry) {
    ripContours = [cloneOpenContour({ ...ripCutEntry.contour, role: 'rip_cut' })];
  }

  const { ordered: orderedRip } = orderContoursFromCursor(ripContours, endPos);

  return [...baseContours, ...orderedRemnants, ...orderedRip];
}

