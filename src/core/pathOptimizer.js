import { CNC_GUARDRAILS } from './cncConstants.js';
import { REMNANT_MODES, computeRemnantPlan } from './remnantOptimizer.js';
import { buildFullRipCutContour } from './ripCutAdjuster.js';
import {
  computeArcGeometry,
  computeSheetBounds,
  isPointInPolygon,
  sampleContourPoints,
  validateSheet,
} from './sheetValidator.js';

/**
 * Bộ tối ưu đường cắt 3 chế độ theo hệ trục thực tế máy Bodor:
 * - Gốc đậu đầu cắt (góc Dưới-Phải bàn máy): (X = 0, Y = 0)
 * - Chiều Phải -> Trái ngang khổ tôn: tăng Y (0 -> 1200 mm)
 * - Chiều Dưới -> Trên dọc cuộn tôn: tăng X (0 -> X_max), kết thúc sát Đường cắt đứt cuối tấm X_max
 * - Không phát lệnh về gốc G00 X0.0 Y0.0 Z0.0 ở cuối tệp và không cộng đoạn về gốc vào Tổng Không Tải.
 * - Hỗ trợ "Cắt An Toàn" (mặc định Bật): khóa X_min chi tiết luôn không giảm (x2 >= x1).
 * - Cho phép mở cắt tại điểm góc đầu/cuối cung tròn G02/G03; cổ trổ & lỗ tyren ưu tiên điểm gần đầu cắt nhất.
 * - Gap giữ phôi (mặc định Tắt): tự lọc chi tiết có X <= 50mm HOẶC cả X và Y < 200mm (tùy chỉnh).
 *
 * Lớp lõi thuần JS — tuyệt đối không phụ thuộc DOM hay React.
 */

const EPS = 1e-6;
const MIN_CLEAN_G01 = CNC_GUARDRAILS.MIN_CLEAN_STRAIGHT_MM; // 15 mm
const MIN_SPLIT_FRAGMENT_MM = 2.5;
const CORNER_CLUSTER_RADIUS_MM = 65;
const SAFE_CUT_X_TIE_TOL_MM = 0.15;
const ORIGIN_POINT = Object.freeze({ x: 0, y: 0, z: 0 });

export const OPTIMIZE_MODES = Object.freeze({
  CLUSTER_ZIGZAG: 'cluster_zigzag',
  NEAREST_PART: 'nearest_part',
  SHORTEST_FREE: 'shortest_free',
});

function round1(value) {
  const r = Math.round(value * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

function clonePoint(pt) {
  return {
    x: round1(pt.x),
    y: round1(pt.y),
    z: round1(pt.z ?? 0),
  };
}

function dist2D(a, b) {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

export function computeSegmentLength(seg) {
  if (!seg) return 0;
  if (seg.type === 'G02' || seg.type === 'G03') {
    const arc = computeArcGeometry(seg.from, seg.to, seg.radius, seg.type);
    if (arc) {
      return Math.abs(arc.sweep) * arc.radius;
    }
  }
  return dist2D(seg.from, seg.to);
}

function isArcSegment(seg) {
  return Boolean(seg && (seg.type === 'G02' || seg.type === 'G03'));
}

function isCleanStraightSegment(seg, minLength = MIN_CLEAN_G01) {
  return Boolean(seg && seg.type === 'G01' && computeSegmentLength(seg) >= minLength - EPS);
}

function cloneSegment(seg) {
  const out = {
    type: seg.type,
    from: clonePoint(seg.from),
    to: clonePoint(seg.to),
  };
  if (isArcSegment(seg)) {
    out.radius = round1(seg.radius);
  }
  if (seg.isBridge) {
    out.isBridge = true;
  }
  return out;
}

function reverseSegment(seg) {
  let type = seg.type;
  if (type === 'G02') type = 'G03';
  else if (type === 'G03') type = 'G02';

  const out = {
    type,
    from: clonePoint(seg.to),
    to: clonePoint(seg.from),
  };
  if (type === 'G02' || type === 'G03') {
    out.radius = round1(seg.radius);
  }
  if (seg.isBridge) {
    out.isBridge = true;
  }
  return out;
}

function reverseSegments(segments) {
  const reversed = [];
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    reversed.push(reverseSegment(segments[i]));
  }
  return reversed;
}

function interpolateOnLine(from, to, distanceFromStart, segLen) {
  const t = Math.max(0, Math.min(1, distanceFromStart / segLen));
  return {
    x: round1(from.x + (to.x - from.x) * t),
    y: round1(from.y + (to.y - from.y) * t),
    z: round1(from.z ?? 0),
  };
}

/**
 * Xây lại danh sách đoạn cắt của contour khép kín bắt đầu tại điểm (segIndex, offsetOnSeg).
 * - Nếu offsetOnSeg === 0: xoay đúng tại đỉnh segs[segIndex].from (hỗ trợ cả đỉnh góc đầu/cuối cung G02/G03).
 * - Nếu offsetOnSeg > 0: tách đoạn thẳng G01 tại điểm trung gian.
 */
function buildRotatedClosedContour(contour, segIndex, offsetOnSeg, extraMeta = {}) {
  const segs = contour.segments;
  const targetSeg = segs[segIndex];
  const segLen = computeSegmentLength(targetSeg);

  if (offsetOnSeg <= EPS || isArcSegment(targetSeg)) {
    const rotated = [
      ...segs.slice(segIndex).map(cloneSegment),
      ...segs.slice(0, segIndex).map(cloneSegment),
    ];
    const startPoint = clonePoint(rotated[0].from);
    const endPoint = clonePoint(rotated[rotated.length - 1].to);
    return {
      ...contour,
      ...extraMeta,
      startPoint,
      endPoint,
      segments: rotated,
      isClosed: true,
    };
  }

  const splitPt = interpolateOnLine(targetSeg.from, targetSeg.to, offsetOnSeg, segLen);
  const firstHalf = {
    type: 'G01',
    from: clonePoint(splitPt),
    to: clonePoint(targetSeg.to),
  };
  const lastHalf = {
    type: 'G01',
    from: clonePoint(targetSeg.from),
    to: clonePoint(splitPt),
  };

  const rotated = [
    firstHalf,
    ...segs.slice(segIndex + 1).map(cloneSegment),
    ...segs.slice(0, segIndex).map(cloneSegment),
    lastHalf,
  ];

  return {
    ...contour,
    ...extraMeta,
    startPoint: clonePoint(splitPt),
    endPoint: clonePoint(splitPt),
    segments: rotated,
    isClosed: true,
  };
}

/**
 * Tìm điểm bắt đầu cắt hợp lệ gần targetPoint nhất cho biên ngoài chi tiết:
 * - Đoạn thẳng G01 sạch (>= 15mm), né rãnh khía mí nhỏ (< 15mm).
 * - Cho phép bắt đầu trực tiếp tại điểm góc đầu/cuối cung tròn G02/G03!
 */
export function findBestCleanStartOnContour(contour, targetPoint) {
  if (!contour || !Array.isArray(contour.segments) || contour.segments.length === 0) {
    return null;
  }

  const segs = contour.segments;
  const n = segs.length;
  let best = null;

  const consider = (segIndex, offset, point) => {
    const d = dist2D(targetPoint, point);
    if (!best || d < best.distance) {
      best = { segIndex, offset, point, distance: d };
    }
  };

  for (let i = 0; i < n; i += 1) {
    const seg = segs[i];

    // 1. Cho phép bắt đầu tại điểm góc đầu & điểm góc cuối của cung tròn G02/G03
    if (isArcSegment(seg)) {
      consider(i, 0, clonePoint(seg.from));
      const nextIdx = (i + 1) % n;
      consider(nextIdx, 0, clonePoint(segs[nextIdx].from));
      continue;
    }

    // 2. Đoạn thẳng G01 sạch (>= 15mm), né rãnh khía mí nhỏ (< 15mm)
    if (!isCleanStraightSegment(seg, MIN_CLEAN_G01)) continue;

    const segLen = computeSegmentLength(seg);
    const prevSeg = segs[(i - 1 + n) % n];
    const nextSeg = segs[(i + 1) % n];

    // Cho phép đỉnh đầu/cuối nếu đoạn liền kề là G01 sạch HOẶC là cung tròn G02/G03
    const prevAllowed = isCleanStraightSegment(prevSeg, MIN_CLEAN_G01) || isArcSegment(prevSeg);
    const nextAllowed = isCleanStraightSegment(nextSeg, MIN_CLEAN_G01) || isArcSegment(nextSeg);
    const safeInset = Math.min(5, Math.max(3, segLen * 0.2));

    const dx = seg.to.x - seg.from.x;
    const dy = seg.to.y - seg.from.y;
    let proj = ((targetPoint.x - seg.from.x) * dx + (targetPoint.y - seg.from.y) * dy) / segLen;

    const minOffset = prevAllowed ? 0 : safeInset;
    const maxOffset = nextAllowed ? segLen : segLen - safeInset;
    proj = Math.max(minOffset, Math.min(maxOffset, proj));

    let chosenOffset = proj;
    if (chosenOffset > 0 && chosenOffset < MIN_SPLIT_FRAGMENT_MM) {
      chosenOffset = prevAllowed ? 0 : Math.max(MIN_SPLIT_FRAGMENT_MM, safeInset);
    } else if (chosenOffset > segLen - MIN_SPLIT_FRAGMENT_MM && chosenOffset < segLen) {
      chosenOffset = nextAllowed ? segLen : segLen - Math.max(MIN_SPLIT_FRAGMENT_MM, safeInset);
    }

    let segIndex = i;
    if (chosenOffset >= segLen - EPS) {
      if (nextAllowed) {
        segIndex = (i + 1) % n;
        chosenOffset = 0;
      } else {
        chosenOffset = segLen - safeInset;
      }
    }

    let finalPt =
      chosenOffset <= EPS
        ? clonePoint(segs[segIndex].from)
        : interpolateOnLine(seg.from, seg.to, chosenOffset, segLen);

    if (chosenOffset > EPS && (dist2D(finalPt, seg.from) < 1.5 || dist2D(finalPt, seg.to) < 1.5)) {
      chosenOffset = segLen / 2;
      finalPt = interpolateOnLine(seg.from, seg.to, chosenOffset, segLen);
    }

    consider(segIndex, chosenOffset, finalPt);
  }

  return best;
}

/**
 * Tìm điểm bắt đầu gần đầu cắt nhất có thể cho cổ trổ & lỗ tyren (tròn G02/G03 hoặc vuông/chữ nhật G01).
 */
export function findNearestStartOnHole(contour, targetPoint) {
  if (!contour || !Array.isArray(contour.segments) || contour.segments.length === 0) {
    return null;
  }

  const segs = contour.segments;
  let best = null;

  const consider = (segIndex, offset, point) => {
    const d = dist2D(targetPoint, point);
    if (!best || d < best.distance) {
      best = { segIndex, offset, point, distance: d };
    }
  };

  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    // Mọi đỉnh góc (gồm cả đầu/cuối cung G02/G03 và góc lỗ vuông) đều hợp lệ
    consider(i, 0, clonePoint(seg.from));

    // Nếu là đoạn thẳng G01 đủ dài (>= 8mm) trên lỗ vuông/cổ trổ chữ nhật, xét thêm hình chiếu gần nhất
    if (seg.type === 'G01') {
      const len = computeSegmentLength(seg);
      if (len >= 8) {
        const dx = seg.to.x - seg.from.x;
        const dy = seg.to.y - seg.from.y;
        const proj = Math.max(
          2,
          Math.min(len - 2, ((targetPoint.x - seg.from.x) * dx + (targetPoint.y - seg.from.y) * dy) / len),
        );
        const pt = interpolateOnLine(seg.from, seg.to, proj, len);
        if (dist2D(pt, seg.from) >= 1.5 && dist2D(pt, seg.to) >= 1.5) {
          consider(i, proj, pt);
        }
      }
    }
  }

  return best;
}

/**
 * Đặt lại điểm bắt đầu cắt cho biên ngoài chi tiết (hoặc cổ trổ/lỗ tyren khi role === 'hole').
 */
export function reanchorContourAtCleanG01(contour, targetPoint, extraMeta = {}) {
  if (!contour || !contour.isClosed || !contour.segments?.length) {
    return {
      ...contour,
      ...extraMeta,
      startPoint: clonePoint(contour.startPoint),
      endPoint: clonePoint(contour.endPoint),
      segments: contour.segments.map(cloneSegment),
    };
  }

  if (extraMeta.role === 'hole') {
    const holeCand = findNearestStartOnHole(contour, targetPoint);
    if (holeCand) {
      return buildRotatedClosedContour(contour, holeCand.segIndex, holeCand.offset, extraMeta);
    }
  }

  const candidate = findBestCleanStartOnContour(contour, targetPoint);
  if (candidate) {
    return buildRotatedClosedContour(contour, candidate.segIndex, candidate.offset, extraMeta);
  }

  // Dự phòng cho contour khép kín rất nhỏ không có đoạn G01 >= 15mm và không có cung tròn
  const fallback = findNearestStartOnHole(contour, targetPoint);
  if (fallback) {
    return buildRotatedClosedContour(contour, fallback.segIndex, fallback.offset, extraMeta);
  }

  return {
    ...contour,
    ...extraMeta,
    startPoint: clonePoint(contour.startPoint),
    endPoint: clonePoint(contour.endPoint),
    segments: contour.segments.map(cloneSegment),
  };
}

/**
 * Hàm hỗ trợ giao diện (Chuột phải / Đúp chuột): tìm điểm bắt đầu hợp lệ gần tọa độ bấm nhất trên 1 chi tiết.
 */
export function findNearestStartPointOnPart(partItem, worldPoint) {
  if (!partItem?.contour) return null;
  const cand = findBestCleanStartOnContour(partItem.contour, worldPoint);
  if (cand) return cand.point;
  const fallback = findNearestStartOnHole(partItem.contour, worldPoint);
  return fallback ? fallback.point : clonePoint(partItem.contour.startPoint);
}

/**
 * Thu thập tập điểm mở cắt ứng viên đại diện trên 1 chi tiết (dùng cho Quy hoạch động CĐ 3).
 */
function collectDiscreteStartCandidates(contour) {
  const segs = contour.segments;
  const n = segs.length;
  const raw = [];

  for (let i = 0; i < n; i += 1) {
    const seg = segs[i];
    if (isArcSegment(seg)) {
      raw.push({ segIndex: i, offset: 0, point: clonePoint(seg.from) });
      const nextIdx = (i + 1) % n;
      raw.push({ segIndex: nextIdx, offset: 0, point: clonePoint(segs[nextIdx].from) });
      continue;
    }
    if (!isCleanStraightSegment(seg, MIN_CLEAN_G01)) continue;
    const len = computeSegmentLength(seg);
    const prevAllowed = isCleanStraightSegment(segs[(i - 1 + n) % n], MIN_CLEAN_G01) || isArcSegment(segs[(i - 1 + n) % n]);

    if (prevAllowed) {
      raw.push({ segIndex: i, offset: 0, point: clonePoint(seg.from) });
    }
    const midPt = interpolateOnLine(seg.from, seg.to, len / 2, len);
    if (dist2D(midPt, seg.from) >= 2 && dist2D(midPt, seg.to) >= 2) {
      raw.push({ segIndex: i, offset: len / 2, point: midPt });
    }
    if (len >= 40) {
      const inset = Math.min(8, len * 0.15);
      const p1 = interpolateOnLine(seg.from, seg.to, inset, len);
      const p2 = interpolateOnLine(seg.from, seg.to, len - inset, len);
      if (dist2D(p1, seg.from) >= 2 && dist2D(p1, seg.to) >= 2) {
        raw.push({ segIndex: i, offset: inset, point: p1 });
      }
      if (dist2D(p2, seg.from) >= 2 && dist2D(p2, seg.to) >= 2) {
        raw.push({ segIndex: i, offset: len - inset, point: p2 });
      }
    }
  }

  // Lọc bớt các điểm quá sát nhau (< 12mm) để DP chạy cực nhanh (< 1ms)
  const deduped = [];
  for (const c of raw) {
    if (!deduped.some((ex) => dist2D(ex.point, c.point) < 12)) {
      deduped.push(c);
    }
  }
  return deduped.length > 0 ? deduped : [{ segIndex: 0, offset: 0, point: clonePoint(segs[0].from) }];
}

/**
 * Thu thập danh sách điểm tách sạch trên 1 contour khép kín (cho phép tách trên G01 >= 15mm hoặc đỉnh góc cung tròn).
 */
function collectCleanSplitPoints(contour, { targetX = null, targetY = null } = {}) {
  const segs = contour.segments;
  const n = segs.length;
  const points = [];

  for (let i = 0; i < n; i += 1) {
    const seg = segs[i];
    if (isArcSegment(seg)) {
      points.push({ segIndex: i, offset: 0, point: clonePoint(seg.from) });
      const nextIdx = (i + 1) % n;
      points.push({ segIndex: nextIdx, offset: 0, point: clonePoint(segs[nextIdx].from) });
      continue;
    }
    if (!isCleanStraightSegment(seg, MIN_CLEAN_G01)) continue;
    const len = computeSegmentLength(seg);
    const prevAllowed = isCleanStraightSegment(segs[(i - 1 + n) % n], MIN_CLEAN_G01) || isArcSegment(segs[(i - 1 + n) % n]);

    if (prevAllowed) {
      points.push({ segIndex: i, offset: 0, point: clonePoint(seg.from) });
    }
    const midPt = interpolateOnLine(seg.from, seg.to, len / 2, len);
    if (dist2D(midPt, seg.from) >= 2 && dist2D(midPt, seg.to) >= 2) {
      points.push({ segIndex: i, offset: len / 2, point: midPt });
    }
    if (len >= 45) {
      const inset = Math.min(12, len * 0.2);
      const p1 = interpolateOnLine(seg.from, seg.to, inset, len);
      const p2 = interpolateOnLine(seg.from, seg.to, len - inset, len);
      if (dist2D(p1, seg.from) >= 2 && dist2D(p1, seg.to) >= 2) {
        points.push({ segIndex: i, offset: inset, point: p1 });
      }
      if (dist2D(p2, seg.from) >= 2 && dist2D(p2, seg.to) >= 2) {
        points.push({ segIndex: i, offset: len - inset, point: p2 });
      }
    }
    if (targetY !== null) {
      const dy = seg.to.y - seg.from.y;
      if (Math.abs(dy) >= 10) {
        const t = (targetY - seg.from.y) / dy;
        const off = t * len;
        if (off >= 4 && off <= len - 4) {
          const pt = interpolateOnLine(seg.from, seg.to, off, len);
          if (dist2D(pt, seg.from) >= 2.5 && dist2D(pt, seg.to) >= 2.5) {
            points.push({ segIndex: i, offset: off, point: pt });
          }
        }
      }
    }
    if (targetX !== null) {
      const dx = seg.to.x - seg.from.x;
      if (Math.abs(dx) >= 10) {
        const t = (targetX - seg.from.x) / dx;
        const off = t * len;
        if (off >= 4 && off <= len - 4) {
          const pt = interpolateOnLine(seg.from, seg.to, off, len);
          if (dist2D(pt, seg.from) >= 2.5 && dist2D(pt, seg.to) >= 2.5) {
            points.push({ segIndex: i, offset: off, point: pt });
          }
        }
      }
    }
  }

  return points;
}

/**
 * Tách 1 contour khép kín thành 2 nửa hở tại 2 điểm tách sạch (G01 >= 15mm hoặc đỉnh góc cung tròn).
 */
function splitContourIntoTwoCleanHalves(partItem, axis = 'y', alignCoord = null) {
  const contour = partItem.contour;
  if (!contour.isClosed || contour.segments.length < 4) return null;

  const desiredX =
    axis === 'y' ? alignCoord ?? (partItem.bounds.minX + partItem.bounds.maxX) / 2 : null;
  const desiredY =
    axis === 'x' ? alignCoord ?? (partItem.bounds.minY + partItem.bounds.maxY) / 2 : null;

  const candidates = collectCleanSplitPoints(contour, {
    targetX: desiredX,
    targetY: desiredY,
  });
  if (candidates.length < 2) return null;

  const span = axis === 'x' ? partItem.bounds.width : partItem.bounds.height;
  const minPrimarySpan = Math.max(80, span * 0.35);

  let bestPair = null;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (let a = 0; a < candidates.length; a += 1) {
    for (let b = a + 1; b < candidates.length; b += 1) {
      const ca = candidates[a];
      const cb = candidates[b];
      if (ca.segIndex === cb.segIndex) continue;

      const dx = Math.abs(ca.point.x - cb.point.x);
      const dy = Math.abs(ca.point.y - cb.point.y);
      const primary = axis === 'x' ? dx : dy;
      const secondary = axis === 'x' ? dy : dx;
      if (primary < minPrimarySpan) continue;

      const alignErr =
        axis === 'x'
          ? Math.abs((ca.point.y + cb.point.y) / 2 - desiredY)
          : Math.abs((ca.point.x + cb.point.x) / 2 - desiredX);

      const score = primary * 2.2 - secondary * 3.5 - alignErr * 1.1;
      if (score > bestScore) {
        bestScore = score;
        bestPair = [ca, cb];
      }
    }
  }

  if (!bestPair) return null;

  const [pA, pB] =
    bestPair[0].segIndex < bestPair[1].segIndex
      ? [bestPair[0], bestPair[1]]
      : [bestPair[1], bestPair[0]];

  const rotated = buildRotatedClosedContour(contour, pA.segIndex, pA.offset);
  const rSegs = rotated.segments;

  let splitIdx = -1;
  let splitOffset = 0;
  let bestErr = Number.POSITIVE_INFINITY;

  for (let i = 1; i < rSegs.length; i += 1) {
    const seg = rSegs[i];
    // Kiểm tra trùng đỉnh góc (hỗ trợ cả đỉnh góc cung tròn)
    const errVertex = dist2D(seg.from, pB.point);
    if (errVertex < 0.8 && errVertex < bestErr) {
      bestErr = errVertex;
      splitIdx = i;
      splitOffset = 0;
    }

    if (seg.type !== 'G01') continue;
    const len = computeSegmentLength(seg);
    if (len < MIN_CLEAN_G01 - EPS) continue;

    const dx = seg.to.x - seg.from.x;
    const dy = seg.to.y - seg.from.y;
    const proj = Math.max(
      0,
      Math.min(len, ((pB.point.x - seg.from.x) * dx + (pB.point.y - seg.from.y) * dy) / len),
    );
    const closest = interpolateOnLine(seg.from, seg.to, proj, len);
    const err = dist2D(closest, pB.point);

    if (err < 0.8 && err < bestErr) {
      bestErr = err;
      splitIdx = i;
      splitOffset = proj;
    }
  }

  if (splitIdx === -1) return null;

  const targetSeg = rSegs[splitIdx];
  const targetLen = computeSegmentLength(targetSeg);
  let chain1Segs;
  let chain2Segs;

  if (splitOffset <= MIN_SPLIT_FRAGMENT_MM || isArcSegment(targetSeg)) {
    chain1Segs = rSegs.slice(0, splitIdx).map(cloneSegment);
    chain2Segs = rSegs.slice(splitIdx).map(cloneSegment);
  } else if (splitOffset >= targetLen - MIN_SPLIT_FRAGMENT_MM) {
    chain1Segs = rSegs.slice(0, splitIdx + 1).map(cloneSegment);
    chain2Segs = rSegs.slice(splitIdx + 1).map(cloneSegment);
  } else {
    const pt = interpolateOnLine(targetSeg.from, targetSeg.to, splitOffset, targetLen);
    chain1Segs = [
      ...rSegs.slice(0, splitIdx).map(cloneSegment),
      { type: 'G01', from: clonePoint(targetSeg.from), to: pt },
    ];
    chain2Segs = [
      { type: 'G01', from: pt, to: clonePoint(targetSeg.to) },
      ...rSegs.slice(splitIdx + 1).map(cloneSegment),
    ];
  }

  if (chain1Segs.length === 0 || chain2Segs.length === 0) {
    return null;
  }

  return [
    {
      partId: partItem.id,
      partMinX: partItem.bounds.minX,
      role: 'part',
      startPoint: clonePoint(chain1Segs[0].from),
      endPoint: clonePoint(chain1Segs[chain1Segs.length - 1].to),
      segments: chain1Segs,
      isClosed: false,
      isSplitChain: true,
    },
    {
      partId: partItem.id,
      partMinX: partItem.bounds.minX,
      role: 'part',
      startPoint: clonePoint(chain2Segs[0].from),
      endPoint: clonePoint(chain2Segs[chain2Segs.length - 1].to),
      segments: chain2Segs,
      isClosed: false,
      isSplitChain: true,
    },
  ];
}

/**
 * Tự động lọc các chi tiết nhỏ cần Gap giữ phôi theo khung bao vuông chi tiết:
 * - Chiều dài trục X <= smallPartMaxXMm (mặc định 50 mm)
 * - HOẶC cả 2 chiều X và Y đều < smallPartBothLtMm (mặc định 200 mm).
 */
export function detectSmallPartIds(classifiedContours, optionsOrMaxX = {}) {
  const defaults = CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS;
  const maxXMm =
    typeof optionsOrMaxX === 'number'
      ? optionsOrMaxX
      : (optionsOrMaxX?.smallPartMaxXMm ?? defaults.AUTO_MAX_X_MM);
  const bothLtMm =
    typeof optionsOrMaxX === 'number'
      ? defaults.AUTO_BOTH_LT_MM
      : (optionsOrMaxX?.smallPartBothLtMm ?? defaults.AUTO_BOTH_LT_MM);

  const ids = new Set();
  if (!Array.isArray(classifiedContours)) return ids;

  for (const item of classifiedContours) {
    if (item.role !== 'part') continue;
    const widthX = item.bounds.width;
    const heightY = item.bounds.height;
    const matchXRule = widthX <= maxXMm + EPS;
    const matchBothRule = widthX < bothLtMm - EPS && heightY < bothLtMm - EPS;
    if (matchXRule || matchBothRule) {
      ids.add(item.id);
    }
  }

  return ids;
}

/**
 * Tổng hợp tập chi tiết đang bật "Gap giữ phôi" (tự lọc theo khung bao + ghi đè chuột phải).
 */
export function resolveActiveMicroJointIds(validation, options = {}) {
  const defaults = CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS;
  const enabled = options.microJointEnabled ?? defaults.ENABLED;
  if (!enabled || !validation) return new Set();

  const autoIds = detectSmallPartIds(validation.classifiedContours, {
    smallPartMaxXMm: options.smallPartMaxXMm ?? defaults.AUTO_MAX_X_MM,
    smallPartBothLtMm: options.smallPartBothLtMm ?? defaults.AUTO_BOTH_LT_MM,
  });
  const overrides = options.microJointOverrides || {};

  const active = new Set();
  for (const part of validation.parts) {
    if (Object.prototype.hasOwnProperty.call(overrides, part.id)) {
      if (overrides[part.id]) active.add(part.id);
    } else if (autoIds.has(part.id)) {
      active.add(part.id);
    }
  }

  return active;
}

/**
 * Tính các chỉ số quãng đường của 1 chương trình CNC:
 * - Không phát lệnh về gốc cuối tấm và KHÔNG cộng đoạn về gốc vào Tổng Không Tải.
 */
export function computeProgramMetrics(programOrContours) {
  const contours = Array.isArray(programOrContours)
    ? programOrContours
    : programOrContours?.contours ?? [];

  let pos = { x: 0, y: 0 };
  let rapidDistance = 0;
  let cutDistance = 0;
  let bridgeDistance = 0;
  let pierceCount = 0;

  for (const contour of contours) {
    if (!contour?.segments?.length) continue;
    const start = contour.startPoint ?? contour.segments[0].from;
    rapidDistance += dist2D(pos, start);
    pierceCount += 1;

    for (const seg of contour.segments) {
      const len = computeSegmentLength(seg);
      cutDistance += len;
      if (seg.isBridge) bridgeDistance += len;
    }

    const lastSeg = contour.segments[contour.segments.length - 1];
    pos = contour.endPoint ?? lastSeg.to;
  }

  const totalDistance = rapidDistance + cutDistance;

  return {
    rapidDistance: Number(rapidDistance.toFixed(1)),
    cutDistance: Number(cutDistance.toFixed(1)),
    bridgeDistance: Number(bridgeDistance.toFixed(1)),
    totalDistance: Number(totalDistance.toFixed(1)),
    pierceCount,
    contourCount: contours.length,
  };
}

/**
 * Đường cắt đứt cuối tấm đặt ở CUỐI chương trình (tại X_max),
 * chọn chiều cắt sao cho đầu vào gần vị trí kết thúc của chi tiết cuối cùng nhất.
 */
function prepareTrailingRipCut(ripCutItem, fromPos) {
  if (!ripCutItem) return null;
  const orig = ripCutItem.contour;
  const dFwd = dist2D(fromPos, orig.startPoint);
  const dRev = dist2D(fromPos, orig.endPoint);

  const segments =
    dRev < dFwd ? reverseSegments(orig.segments) : orig.segments.map(cloneSegment);
  const startPoint = clonePoint(segments[0].from);
  const endPoint = clonePoint(segments[segments.length - 1].to);

  return {
    id: orig.id,
    partId: orig.id,
    role: 'rip_cut',
    startPoint,
    endPoint,
    segments,
    isClosed: false,
  };
}

/**
 * Sắp xếp cắt các lỗ trong (cổ trổ & lỗ tyren tròn/vuông) của 1 chi tiết:
 * luôn ưu tiên bắt đầu từ điểm trên lỗ gần đầu cắt nhất có thể.
 */
function emitHolesForPart(holes, startPos) {
  const remaining = [...holes];
  const emitted = [];
  let pos = startPos;

  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestDist = Number.POSITIVE_INFINITY;
    let bestAnchored = null;

    for (let i = 0; i < remaining.length; i += 1) {
      const anchored = reanchorContourAtCleanG01(remaining[i].contour, pos, {
        partId: remaining[i].id,
        parentId: remaining[i].parentId,
        partMinX: remaining[i].bounds.minX,
        role: 'hole',
      });
      const d = dist2D(pos, anchored.startPoint);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
        bestAnchored = anchored;
      }
    }

    emitted.push(bestAnchored);
    pos = bestAnchored.endPoint;
    remaining.splice(bestIdx, 1);
  }

  return { emitted, endPos: pos };
}

/**
 * Tinh chỉnh điểm mở cắt cho chuỗi contour khép kín (bỏ qua chi tiết đã được người dùng ghim điểm bắt đầu).
 */
function refineClosedAnchors(orderedContours, initialStartPos, endTargetPos, customStartPoints = {}) {
  if (orderedContours.length === 0) return orderedContours;
  const result = orderedContours.map((c) => ({ ...c }));

  for (let pass = 0; pass < 3; pass += 1) {
    for (let i = 0; i < result.length; i += 1) {
      const c = result[i];
      if (c.role !== 'part' || !c.isClosed || c.hasCustomStart || customStartPoints[c.partId]) {
        continue;
      }

      const prevPt = i === 0 ? initialStartPos : result[i - 1].endPoint;
      const nextPt = i === result.length - 1 ? endTargetPos : result[i + 1].startPoint;

      const probes = [
        prevPt,
        nextPt,
        { x: (prevPt.x + nextPt.x) / 2, y: (prevPt.y + nextPt.y) / 2 },
        { x: prevPt.x * 0.75 + nextPt.x * 0.25, y: prevPt.y * 0.75 + nextPt.y * 0.25 },
        { x: prevPt.x * 0.25 + nextPt.x * 0.75, y: prevPt.y * 0.25 + nextPt.y * 0.75 },
      ];

      let bestContour = c;
      let bestCost = dist2D(prevPt, c.startPoint) + dist2D(c.endPoint, nextPt);

      for (const probe of probes) {
        const candidate = reanchorContourAtCleanG01(c, probe, {
          partId: c.partId,
          partMinX: c.partMinX,
          role: c.role,
          applyGapAtEnd: c.applyGapAtEnd,
        });
        const cost = dist2D(prevPt, candidate.startPoint) + dist2D(candidate.endPoint, nextPt);
        if (cost < bestCost - 0.1) {
          bestCost = cost;
          bestContour = candidate;
        }
      }

      result[i] = bestContour;
    }
  }

  return result;
}

/**
 * Chia danh sách chi tiết thành các nhóm có cùng X_min (sai số <= 0.15 mm) sắp tăng dần X_min.
 */
function groupItemsByExactMinX(items) {
  const sorted = [...items].sort((a, b) => {
    if (Math.abs(a.bounds.minX - b.bounds.minX) > SAFE_CUT_X_TIE_TOL_MM) {
      return a.bounds.minX - b.bounds.minX;
    }
    return a.bounds.minY - b.bounds.minY;
  });

  const groups = [];
  for (const item of sorted) {
    const last = groups[groups.length - 1];
    if (last && Math.abs(item.bounds.minX - last.minX) <= SAFE_CUT_X_TIE_TOL_MM) {
      last.items.push(item);
    } else {
      groups.push({ minX: item.bounds.minX, items: [item] });
    }
  }
  return groups;
}

/**
 * Chia danh sách chi tiết thành các dải theo trục X tăng dần (dùng khi tắt Cắt An Toàn).
 */
function groupItemsIntoXBands(items) {
  const sortedByCx = [...items].sort((a, b) => {
    const cxa = (a.bounds.minX + a.bounds.maxX) / 2;
    const cxb = (b.bounds.minX + b.bounds.maxX) / 2;
    if (Math.abs(cxa - cxb) > 10) return cxa - cxb;
    return a.bounds.minY - b.bounds.minY;
  });

  const avgWidth =
    items.reduce((sum, p) => sum + Math.max(60, p.bounds.width), 0) / Math.max(1, items.length);
  const bandTol = Math.max(80, avgWidth * 0.48);

  const bands = [];
  for (const item of sortedByCx) {
    const cx = (item.bounds.minX + item.bounds.maxX) / 2;
    const lastBand = bands[bands.length - 1];
    if (lastBand && Math.abs(cx - lastBand.meanCx) <= bandTol) {
      lastBand.items.push(item);
      lastBand.minX = Math.min(lastBand.minX, item.bounds.minX);
      lastBand.maxX = Math.max(lastBand.maxX, item.bounds.maxX);
      lastBand.meanCx =
        lastBand.items.reduce((s, it) => s + (it.bounds.minX + it.bounds.maxX) / 2, 0) /
        lastBand.items.length;
    } else {
      bands.push({
        items: [item],
        minX: item.bounds.minX,
        maxX: item.bounds.maxX,
        meanCx: cx,
      });
    }
  }

  return bands;
}

function buildHolesByParentMap(validation) {
  const map = new Map();
  for (const h of validation.holes) {
    const list = map.get(h.parentId) ?? [];
    list.push(h);
    map.set(h.parentId, list);
  }
  return map;
}

function anchorItemWithCustom(item, fallbackTarget, customStartPoints = {}) {
  const pinned = item.role === 'part' ? customStartPoints[item.id] : null;
  return reanchorContourAtCleanG01(item.contour, pinned ?? fallbackTarget, {
    partId: item.id,
    parentId: item.parentId,
    partMinX: item.bounds.minX,
    role: item.role,
    applyGapAtEnd: item.role === 'part',
    hasCustomStart: Boolean(pinned),
  });
}

function buildContoursFromItemOrder(
  orderedItems,
  holesByParent,
  startPos,
  endTarget,
  holesFirst,
  customStartPoints,
  runRefine = true,
) {
  const orderedContours = [];
  let pos = startPos;

  for (const item of orderedItems) {
    if (holesFirst && item.role === 'part') {
      const childHoles = holesByParent.get(item.id) ?? [];
      if (childHoles.length > 0) {
        const { emitted, endPos } = emitHolesForPart(childHoles, pos);
        orderedContours.push(...emitted);
        pos = endPos;
      }
    }

    const anchored = anchorItemWithCustom(item, pos, customStartPoints);
    orderedContours.push(anchored);
    pos = anchored.endPoint;
  }

  return runRefine
    ? refineClosedAnchors(orderedContours, startPos, endTarget, customStartPoints)
    : orderedContours;
}

/**
 * CHẾ ĐỘ 1: Cắt trọn 100% chi tiết theo cụm ngã tư, tiến dần X: 0 -> X_max, zíc-zắc Y: 0 -> 1200 -> 0.
 * Khi safeCutEnabled = true: khóa cứng thứ tự X_min luôn không giảm (x2 >= x1).
 */
function optimizeMode1ClusterZigZag(
  validation,
  startPos,
  endTarget,
  holesFirst,
  safeCutEnabled,
  customStartPoints,
) {
  const holesByParent = buildHolesByParentMap(validation);
  const items = holesFirst
    ? [...validation.parts]
    : [...validation.parts, ...validation.holes];

  if (items.length === 0) return [];

  if (safeCutEnabled) {
    // Khóa tuyệt đối X_min không giảm; các chi tiết cùng X_min chạy zíc-zắc Y: 0->1200 / 1200->0
    const groups = groupItemsByExactMinX(items);
    const orderedItems = [];
    groups.forEach((grp, gIdx) => {
      const ascY = gIdx % 2 === 0;
      grp.items.sort((a, b) =>
        ascY ? a.bounds.minY - b.bounds.minY : b.bounds.maxY - a.bounds.maxY,
      );
      orderedItems.push(...grp.items);
    });

    // Đặt điểm mở cắt hướng về góc giao gần chi tiết kế tiếp, sau đó tinh chỉnh 1 lượt nhẹ
    const orderedContours = [];
    let pos = startPos;
    for (let i = 0; i < orderedItems.length; i += 1) {
      const item = orderedItems[i];
      if (holesFirst && item.role === 'part') {
        const childHoles = holesByParent.get(item.id) ?? [];
        if (childHoles.length > 0) {
          const { emitted, endPos } = emitHolesForPart(childHoles, pos);
          orderedContours.push(...emitted);
          pos = endPos;
        }
      }
      const nextItem = orderedItems[i + 1];
      const hub = nextItem
        ? {
            x: (item.bounds.maxX + nextItem.bounds.minX) / 2,
            y:
              (Math.max(item.bounds.minY, nextItem.bounds.minY) +
                Math.min(item.bounds.maxY, nextItem.bounds.maxY)) /
              2,
          }
        : endTarget;
      const anchored = anchorItemWithCustom(item, hub, customStartPoints);
      orderedContours.push(anchored);
      pos = anchored.endPoint;
    }

    return orderedContours;
  }

  // Khi tắt Cắt An Toàn: tự do gom cụm ngã tư giữa 2 dải X liền kề
  const bands = groupItemsIntoXBands(items);
  const bandIndexById = new Map();
  const baseOrder = [];
  bands.forEach((band, bandIdx) => {
    const ascendingY = bandIdx % 2 === 0;
    band.items.sort((a, b) =>
      ascendingY ? a.bounds.minY - b.bounds.minY : b.bounds.maxY - a.bounds.maxY,
    );
    for (const it of band.items) {
      bandIndexById.set(it.id, bandIdx);
      baseOrder.push(it);
    }
  });

  const visited = new Set();
  const orderedContours = [];
  let pos = startPos;

  const getCorners = (b) => [
    { x: b.maxX, y: b.minY },
    { x: b.maxX, y: b.maxY },
    { x: b.minX, y: b.minY },
    { x: b.minX, y: b.maxY },
  ];

  const distToBox = (b, hub) => {
    const cx = Math.max(b.minX, Math.min(b.maxX, hub.x));
    const cy = Math.max(b.minY, Math.min(b.maxY, hub.y));
    return dist2D({ x: cx, y: cy }, hub);
  };

  for (const seed of baseOrder) {
    if (visited.has(seed.id)) continue;
    const seedBand = bandIndexById.get(seed.id) ?? 0;

    const corners = getCorners(seed.bounds);
    let bestHub = null;
    let bestCluster = [seed];
    let bestClusterScore = -1;

    for (const hub of corners) {
      const neighbors = baseOrder.filter((other) => {
        if (visited.has(other.id) || other.id === seed.id) return false;
        const otherBand = bandIndexById.get(other.id) ?? 0;
        if (otherBand < seedBand || otherBand > seedBand + 1) return false;
        return distToBox(other.bounds, hub) <= CORNER_CLUSTER_RADIUS_MM;
      });
      if (neighbors.length === 0) continue;

      const cluster = [seed, ...neighbors];
      const hubDist = dist2D(pos, hub);
      const score = cluster.length * 900 - hubDist * 0.4;
      if (score > bestClusterScore) {
        bestClusterScore = score;
        bestHub = hub;
        bestCluster = cluster;
      }
    }

    if (bestHub && bestCluster.length >= 2) {
      bestCluster.sort((a, b) => {
        const ba = bandIndexById.get(a.id) ?? 0;
        const bb = bandIndexById.get(b.id) ?? 0;
        if (ba !== bb) return ba - bb;
        return (
          dist2D(pos, { x: a.bounds.minX, y: a.bounds.minY }) -
          dist2D(pos, { x: b.bounds.minX, y: b.bounds.minY })
        );
      });

      for (const item of bestCluster) {
        if (visited.has(item.id)) continue;
        visited.add(item.id);
        if (holesFirst && item.role === 'part') {
          const childHoles = holesByParent.get(item.id) ?? [];
          if (childHoles.length > 0) {
            const { emitted, endPos } = emitHolesForPart(childHoles, pos);
            orderedContours.push(...emitted);
            pos = endPos;
          }
        }
        const anchored = anchorItemWithCustom(item, bestHub, customStartPoints);
        orderedContours.push(anchored);
        pos = anchored.endPoint;
      }
    } else {
      visited.add(seed.id);
      if (holesFirst && seed.role === 'part') {
        const childHoles = holesByParent.get(seed.id) ?? [];
        if (childHoles.length > 0) {
          const { emitted, endPos } = emitHolesForPart(childHoles, pos);
          orderedContours.push(...emitted);
          pos = endPos;
        }
      }
      const anchored = anchorItemWithCustom(seed, pos, customStartPoints);
      orderedContours.push(anchored);
      pos = anchored.endPoint;
    }
  }

  return refineClosedAnchors(orderedContours, startPos, endTarget, customStartPoints);
}

/**
 * CHẾ ĐỘ 2: Cắt trọn 100% chi tiết theo lân cận gần nhất bắt đầu từ gốc (0,0).
 * Khi safeCutEnabled = true: khóa cứng X_min không giảm (x2 >= x1), chọn điểm vào gần nhất tại từng chi tiết.
 */
function optimizeMode2NearestPart(
  validation,
  startPos,
  endTarget,
  holesFirst,
  safeCutEnabled,
  customStartPoints,
) {
  const holesByParent = buildHolesByParentMap(validation);
  const remaining = holesFirst
    ? [...validation.parts]
    : [...validation.parts, ...validation.holes];

  if (remaining.length === 0) return [];

  if (safeCutEnabled) {
    // Khóa cứng X_min không giảm; trong các chi tiết cùng X_min chọn chi tiết gần pos nhất
    const groups = groupItemsByExactMinX(remaining);
    const orderedItems = [];
    let pos = startPos;

    for (const grp of groups) {
      const pool = [...grp.items];
      while (pool.length > 0) {
        let bestIdx = 0;
        let bestDist = Number.POSITIVE_INFINITY;
        for (let i = 0; i < pool.length; i += 1) {
          const item = pool[i];
          const cand =
            item.role === 'hole'
              ? findNearestStartOnHole(item.contour, pos)
              : findBestCleanStartOnContour(item.contour, pos);
          const d = cand ? cand.distance : dist2D(pos, item.contour.startPoint);
          if (d < bestDist) {
            bestDist = d;
            bestIdx = i;
          }
        }
        const chosen = pool.splice(bestIdx, 1)[0];
        orderedItems.push(chosen);
        const cand =
          chosen.role === 'hole'
            ? findNearestStartOnHole(chosen.contour, pos)
            : findBestCleanStartOnContour(chosen.contour, pos);
        pos = cand ? cand.point : chosen.contour.startPoint;
      }
    }

    // Chế độ 2 vào trực tiếp điểm gần đầu cắt hiện tại nhất (tham lam thuần)
    return buildContoursFromItemOrder(
      orderedItems,
      holesByParent,
      startPos,
      endTarget,
      holesFirst,
      customStartPoints,
      false,
    );
  }

  // Khi tắt Cắt An Toàn: lân cận gần nhất tự do + tinh chỉnh 2-opt
  const orderedItems = [];
  let pos = startPos;

  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestDist = Number.POSITIVE_INFINITY;

    for (let i = 0; i < remaining.length; i += 1) {
      const item = remaining[i];
      let entryDist;

      if (holesFirst && item.role === 'part' && (holesByParent.get(item.id)?.length ?? 0) > 0) {
        const childHoles = holesByParent.get(item.id);
        entryDist = Math.min(
          ...childHoles.map((h) => {
            const c = findNearestStartOnHole(h.contour, pos);
            return c ? c.distance : dist2D(pos, h.contour.startPoint);
          }),
        );
      } else {
        const cand =
          item.role === 'hole'
            ? findNearestStartOnHole(item.contour, pos)
            : findBestCleanStartOnContour(item.contour, pos);
        entryDist = cand ? cand.distance : dist2D(pos, item.contour.startPoint);
      }

      if (entryDist < bestDist) {
        bestDist = entryDist;
        bestIdx = i;
      }
    }

    const chosen = remaining.splice(bestIdx, 1)[0];
    orderedItems.push(chosen);
    const cand =
      chosen.role === 'hole'
        ? findNearestStartOnHole(chosen.contour, pos)
        : findBestCleanStartOnContour(chosen.contour, pos);
    pos = cand ? cand.point : chosen.contour.startPoint;
  }

  const centerOf = (item) => ({
    x: (item.bounds.minX + item.bounds.maxX) / 2,
    y: (item.bounds.minY + item.bounds.maxY) / 2,
  });

  if (orderedItems.length >= 4) {
    const tourCost = (arr) => {
      let sum = dist2D(startPos, centerOf(arr[0]));
      for (let i = 0; i < arr.length - 1; i += 1) {
        sum += dist2D(centerOf(arr[i]), centerOf(arr[i + 1]));
      }
      sum += dist2D(centerOf(arr[arr.length - 1]), endTarget);
      return sum;
    };

    let improved = true;
    let iter = 0;
    while (improved && iter < 80) {
      improved = false;
      iter += 1;
      const baseCost = tourCost(orderedItems);
      for (let i = 1; i < orderedItems.length - 1; i += 1) {
        for (let k = i + 1; k < orderedItems.length; k += 1) {
          const candidate = [
            ...orderedItems.slice(0, i),
            ...orderedItems.slice(i, k + 1).reverse(),
            ...orderedItems.slice(k + 1),
          ];
          if (tourCost(candidate) < baseCost - 1.0) {
            orderedItems.splice(0, orderedItems.length, ...candidate);
            improved = true;
            break;
          }
        }
        if (improved) break;
      }
    }
  }

  return buildContoursFromItemOrder(
    orderedItems,
    holesByParent,
    startPos,
    endTarget,
    holesFirst,
    customStartPoints,
    true,
  );
}

/**
 * Tính nhanh Tổng Không Tải của ứng viên (kèm đường cắt đứt cuối tấm, KHÔNG tính đoạn về gốc).
 */
function measureCandidateRapid(bodyContours, ripCutItem) {
  let pos = ORIGIN_POINT;
  let rapid = 0;
  for (const c of bodyContours) {
    rapid += dist2D(pos, c.startPoint);
    pos = c.endPoint;
  }
  if (ripCutItem) {
    const rip = prepareTrailingRipCut(ripCutItem, pos);
    rapid += dist2D(pos, rip.startPoint);
  }
  return rapid;
}

/**
 * Chế độ 3 khi BẬT "Cắt An Toàn" (khóa cứng X_min không giảm x2 >= x1):
 * - Các nhóm chi tiết có cùng X_min (sai số <= 0.15mm): chia 2 nửa dọc theo Y (nửa tiến + quay đầu khép kín)
 *   để nhảy khe 4mm giữa các chi tiết cùng X_min.
 * - Trên toàn chuỗi nhóm X_min tăng dần, dùng Quy hoạch động (DP) toàn cục chọn tổ hợp điểm mở cắt tối ưu
 *   nhất (gồm cả đỉnh góc cung tròn G02/G03 và đoạn thẳng G01 sạch) nhằm đạt Tổng Không Tải nhỏ nhất tuyệt đối!
 */
function buildMode3SafeCutOptimal(validation, startPos, endTarget, holesFirst, customStartPoints) {
  const holesByParent = buildHolesByParentMap(validation);
  const items = holesFirst
    ? [...validation.parts]
    : [...validation.parts, ...validation.holes];

  if (items.length === 0) return [];

  const groups = groupItemsByExactMinX(items);

  // Xây các phương án cắt (options) cho từng nhóm X_min: mỗi phương án có entryPt, exitPt, internalRapid và contours
  const stageOptions = groups.map((grp) => {
    const grpParts = grp.items;
    const options = [];

    if (grpParts.length === 1) {
      const item = grpParts[0];
      const pinned = item.role === 'part' ? customStartPoints[item.id] : null;
      const cands = pinned
        ? [
            {
              segIndex: -1,
              offset: 0,
              point: findNearestStartPointOnPart(item, pinned) ?? pinned,
              isPinned: true,
            },
          ]
        : item.role === 'hole'
          ? item.contour.segments.map((s, idx) => ({ segIndex: idx, offset: 0, point: clonePoint(s.from) }))
          : collectDiscreteStartCandidates(item.contour);

      const childHoles = holesFirst && item.role === 'part' ? (holesByParent.get(item.id) ?? []) : [];

      for (const cand of cands) {
        const partContour = cand.isPinned
          ? anchorItemWithCustom(item, cand.point, customStartPoints)
          : buildRotatedClosedContour(item.contour, cand.segIndex, cand.offset, {
              partId: item.id,
              parentId: item.parentId,
              partMinX: item.bounds.minX,
              role: item.role,
              applyGapAtEnd: item.role === 'part',
            });

        if (childHoles.length > 0) {
          // Cắt các lỗ trước: ước lượng điểm vào lỗ đầu tiên từ phía trước (lỗ bắt đầu gần đầu cắt)
          // Chọn điểm vào đại diện là tâm lỗ gần startPoint nhất; khi dựng chuỗi thật sẽ re-anchor lỗ đúng theo prevExit
          const holeCenter = {
            x: childHoles[0].bounds.minX + childHoles[0].bounds.width / 2,
            y: childHoles[0].bounds.minY + childHoles[0].bounds.height / 2,
          };
          options.push({
            kind: 'single_with_holes',
            item,
            childHoles,
            partContour,
            entryPt: holeCenter,
            exitPt: partContour.endPoint,
            internalCost: dist2D(holeCenter, partContour.startPoint),
          });
        } else {
          options.push({
            kind: 'single',
            item,
            partContour,
            entryPt: partContour.startPoint,
            exitPt: partContour.endPoint,
            internalCost: 0,
          });
        }
      }
      return options;
    }

    // Nhóm có >= 2 chi tiết cùng X_min: tạo cả phương án chia 2 nửa dọc Y (Y tăng/giảm) VÀ phương án trọn vòng
    const sortedY = [...grpParts].sort((a, b) => a.bounds.minY - b.bounds.minY);
    const allParts = sortedY.every((it) => it.role === 'part');

    if (allParts) {
      const bandMaxX = Math.max(...sortedY.map((p) => p.bounds.maxX));
      const bandMinX = Math.min(...sortedY.map((p) => p.bounds.minX));
      for (const targetX of [bandMinX, bandMaxX]) {
        for (const goUpY of [true, false]) {
          const seq = goUpY ? sortedY : [...sortedY].reverse();
          const splitEntries = seq.map((part) => ({
            part,
            halves: customStartPoints[part.id]
              ? null
              : splitContourIntoTwoCleanHalves(part, 'y', targetX),
          }));

          const contours = [];
          const cutCount = new Map();
          const emittedHoles = new Set();
          let pos = null;

          for (const { part, halves } of splitEntries) {
            if (holesFirst && !emittedHoles.has(part.id)) {
              emittedHoles.add(part.id);
              const chHoles = holesByParent.get(part.id) ?? [];
              if (chHoles.length > 0) {
                const { emitted, endPos } = emitHolesForPart(chHoles, pos ?? ORIGIN_POINT);
                contours.push(...emitted);
                pos = endPos;
              }
            }
            if (halves) {
              const ch = halves[0];
              const fwdUp = ch.endPoint.y >= ch.startPoint.y;
              const segs = fwdUp !== goUpY ? reverseSegments(ch.segments) : ch.segments.map(cloneSegment);
              const out = {
                id: part.id,
                partId: part.id,
                partMinX: part.bounds.minX,
                role: 'part',
                startPoint: clonePoint(segs[0].from),
                endPoint: clonePoint(segs[segs.length - 1].to),
                segments: segs,
                isClosed: false,
                isSplitChain: true,
                applyGapAtEnd: false,
              };
              contours.push(out);
              pos = out.endPoint;
              cutCount.set(part.id, 1);
            } else {
              const anc = anchorItemWithCustom(part, pos ?? { x: targetX, y: part.bounds.minY }, customStartPoints);
              contours.push(anc);
              pos = anc.endPoint;
              cutCount.set(part.id, 2);
            }
          }

          for (let i = splitEntries.length - 1; i >= 0; i -= 1) {
            const { part, halves } = splitEntries[i];
            if (!halves || (cutCount.get(part.id) ?? 0) >= 2) continue;
            const ch = halves[1];
            const fwdUp = ch.endPoint.y >= ch.startPoint.y;
            const segs = fwdUp !== !goUpY ? reverseSegments(ch.segments) : ch.segments.map(cloneSegment);
            const out = {
              id: part.id,
              partId: part.id,
              partMinX: part.bounds.minX,
              role: 'part',
              startPoint: clonePoint(segs[0].from),
              endPoint: clonePoint(segs[segs.length - 1].to),
              segments: segs,
              isClosed: false,
              isSplitChain: true,
              applyGapAtEnd: true,
            };
            contours.push(out);
            pos = out.endPoint;
          }

          if (contours.length > 0) {
            let internalCost = 0;
            for (let k = 1; k < contours.length; k += 1) {
              internalCost += dist2D(contours[k - 1].endPoint, contours[k].startPoint);
            }
            options.push({
              kind: 'multi',
              contours,
              entryPt: contours[0].startPoint,
              exitPt: contours[contours.length - 1].endPoint,
              internalCost,
            });
          }
        }
      }
    }

    // Thêm cả 2 phương án cắt trọn vòng (Y tăng và Y giảm) cho nhóm cùng X_min
    for (const goUpY of [true, false]) {
      const seq = goUpY ? sortedY : [...sortedY].reverse();
      const probeStart = { x: grp.minX, y: goUpY ? 0 : 1200 };
      const contours = buildContoursFromItemOrder(
        seq,
        holesByParent,
        probeStart,
        endTarget,
        holesFirst,
        customStartPoints,
        true,
      );
      if (contours.length > 0) {
        let internalCost = 0;
        for (let k = 1; k < contours.length; k += 1) {
          internalCost += dist2D(contours[k - 1].endPoint, contours[k].startPoint);
        }
        options.push({
          kind: 'multi',
          contours,
          entryPt: contours[0].startPoint,
          exitPt: contours[contours.length - 1].endPoint,
          internalCost,
        });
      }
    }

    return options;
  });

  // Quy hoạch động tìm đường đi có Tổng Không Tải nhỏ nhất qua toàn bộ các nhóm X_min
  const S = stageOptions.length;
  const dp = stageOptions.map((opts) => new Array(opts.length).fill(Number.POSITIVE_INFINITY));
  const parent = stageOptions.map((opts) => new Array(opts.length).fill(-1));

  for (let j = 0; j < stageOptions[0].length; j += 1) {
    const opt = stageOptions[0][j];
    dp[0][j] = dist2D(startPos, opt.entryPt) + opt.internalCost;
  }

  for (let s = 1; s < S; s += 1) {
    const prevOpts = stageOptions[s - 1];
    const currOpts = stageOptions[s];
    for (let j = 0; j < currOpts.length; j += 1) {
      const cOpt = currOpts[j];
      let bestVal = Number.POSITIVE_INFINITY;
      let bestPrev = 0;
      for (let i = 0; i < prevOpts.length; i += 1) {
        const cost = dp[s - 1][i] + dist2D(prevOpts[i].exitPt, cOpt.entryPt) + cOpt.internalCost;
        if (cost < bestVal) {
          bestVal = cost;
          bestPrev = i;
        }
      }
      dp[s][j] = bestVal;
      parent[s][j] = bestPrev;
    }
  }

  // Cộng thêm bước nhảy cuối vào đầu đường cắt đứt cuối tấm (chọn gần Y_low hoặc Y_high của Rip Cut)
  const ripStartLow = validation.ripCut
    ? { x: validation.ripCut.contour.startPoint.x, y: Math.min(validation.ripCut.contour.startPoint.y, validation.ripCut.contour.endPoint.y) }
    : endTarget;
  const ripStartHigh = validation.ripCut
    ? { x: validation.ripCut.contour.startPoint.x, y: Math.max(validation.ripCut.contour.startPoint.y, validation.ripCut.contour.endPoint.y) }
    : endTarget;

  let bestLast = 0;
  let bestFinalCost = Number.POSITIVE_INFINITY;
  for (let j = 0; j < stageOptions[S - 1].length; j += 1) {
    const exitPt = stageOptions[S - 1][j].exitPt;
    const toRip = validation.ripCut
      ? Math.min(dist2D(exitPt, ripStartLow), dist2D(exitPt, ripStartHigh))
      : 0;
    const total = dp[S - 1][j] + toRip;
    if (total < bestFinalCost) {
      bestFinalCost = total;
      bestLast = j;
    }
  }

  // Truy ngược phương án tối ưu và lắp lại lỗ chính xác theo vị trí đầu cắt thực tế
  const chosenIdx = new Array(S);
  chosenIdx[S - 1] = bestLast;
  for (let s = S - 1; s > 0; s -= 1) {
    chosenIdx[s - 1] = parent[s][chosenIdx[s]];
  }

  const orderedContours = [];
  let pos = startPos;

  for (let s = 0; s < S; s += 1) {
    const opt = stageOptions[s][chosenIdx[s]];
    if (opt.kind === 'single') {
      orderedContours.push(opt.partContour);
      pos = opt.partContour.endPoint;
    } else if (opt.kind === 'single_with_holes') {
      const { emitted, endPos } = emitHolesForPart(opt.childHoles, pos);
      orderedContours.push(...emitted);
      orderedContours.push(opt.partContour);
      pos = opt.partContour.endPoint;
    } else {
      orderedContours.push(...opt.contours);
      pos = opt.contours[opt.contours.length - 1].endPoint;
    }
  }

  return refineClosedAnchors(orderedContours, startPos, endTarget, customStartPoints);
}

/**
 * Chế độ 3 khi TẮT "Cắt An Toàn": tự do chia 2 nửa theo dải ngang cột X hoặc dải dọc hàng Y.
 */
function buildMode3ColumnHalfStrips(
  validation,
  startPos,
  endTarget,
  holesFirst,
  invertParity,
  customStartPoints,
) {
  const holesByParent = buildHolesByParentMap(validation);
  const parts = [...validation.parts];
  if (parts.length === 0) {
    return validation.holes.length > 0 ? emitHolesForPart(validation.holes, startPos).emitted : [];
  }

  const bands = groupItemsIntoXBands(parts);
  const emittedHolesForPart = new Set();
  const orderedContours = [];
  let pos = startPos;

  const emitPartHolesIfNeeded = (partId) => {
    if (!holesFirst || emittedHolesForPart.has(partId)) return;
    emittedHolesForPart.add(partId);
    const childHoles = holesByParent.get(partId) ?? [];
    if (childHoles.length > 0) {
      const { emitted, endPos } = emitHolesForPart(childHoles, pos);
      orderedContours.push(...emitted);
      pos = endPos;
    }
  };

  bands.forEach((band, bandIdx) => {
    const bandParts = [...band.items].sort((a, b) => a.bounds.minY - b.bounds.minY);

    if (bandParts.length === 1) {
      const part = bandParts[0];
      emitPartHolesIfNeeded(part.id);
      const nextBand = bands[bandIdx + 1];
      const nextAnchor = nextBand ? { x: nextBand.minX, y: pos.y } : endTarget;
      const targetProbe = bandIdx % 2 === 0 ? nextAnchor : pos;
      const anchored = anchorItemWithCustom(part, targetProbe, customStartPoints);
      orderedContours.push(anchored);
      pos = anchored.endPoint;
      return;
    }

    const alignToMaxX = invertParity ? bandIdx % 2 === 1 : bandIdx % 2 === 0;
    const targetX = alignToMaxX ? band.maxX : band.minX;

    const firstPart = bandParts[0];
    const lastPart = bandParts[bandParts.length - 1];
    const dLow = dist2D(pos, { x: targetX, y: firstPart.bounds.minY });
    const dHigh = dist2D(pos, { x: targetX, y: lastPart.bounds.maxY });
    const goUpY = bandIdx === 0 ? true : dLow <= dHigh;
    const seq = goUpY ? bandParts : [...bandParts].reverse();

    const splitEntries = seq.map((part) => ({
      part,
      halves: customStartPoints[part.id]
        ? null
        : splitContourIntoTwoCleanHalves(part, 'y', targetX),
    }));

    const cutCount = new Map();
    for (const { part, halves } of splitEntries) {
      emitPartHolesIfNeeded(part.id);
      if (halves) {
        const ch = halves[0];
        const fwdGoesUp = ch.endPoint.y >= ch.startPoint.y;
        const useRev = fwdGoesUp !== goUpY;
        const segs = useRev ? reverseSegments(ch.segments) : ch.segments.map(cloneSegment);
        const contourOut = {
          id: part.id,
          partId: part.id,
          partMinX: part.bounds.minX,
          role: 'part',
          startPoint: clonePoint(segs[0].from),
          endPoint: clonePoint(segs[segs.length - 1].to),
          segments: segs,
          isClosed: false,
          isSplitChain: true,
          applyGapAtEnd: false,
        };
        orderedContours.push(contourOut);
        pos = contourOut.endPoint;
        cutCount.set(part.id, 1);
      } else {
        const anchored = anchorItemWithCustom(part, pos, customStartPoints);
        orderedContours.push(anchored);
        pos = anchored.endPoint;
        cutCount.set(part.id, 2);
      }
    }

    for (let i = splitEntries.length - 1; i >= 0; i -= 1) {
      const { part, halves } = splitEntries[i];
      if (!halves || (cutCount.get(part.id) ?? 0) >= 2) continue;

      const ch = halves[1];
      const fwdGoesReturn = ch.endPoint.y >= ch.startPoint.y;
      const useRev = fwdGoesReturn !== !goUpY;
      const segs = useRev ? reverseSegments(ch.segments) : ch.segments.map(cloneSegment);
      const contourOut = {
        id: part.id,
        partId: part.id,
        partMinX: part.bounds.minX,
        role: 'part',
        startPoint: clonePoint(segs[0].from),
        endPoint: clonePoint(segs[segs.length - 1].to),
        segments: segs,
        isClosed: false,
        isSplitChain: true,
        applyGapAtEnd: true,
      };
      orderedContours.push(contourOut);
      pos = contourOut.endPoint;
    }
  });

  if (!holesFirst && validation.holes.length > 0) {
    const { emitted } = emitHolesForPart(validation.holes, pos);
    orderedContours.push(...emitted);
  }

  return refineClosedAnchors(orderedContours, startPos, endTarget, customStartPoints);
}

function buildMode3RowBackboneWithHalfDetours(
  validation,
  startPos,
  endTarget,
  holesFirst,
  customStartPoints,
) {
  const holesByParent = buildHolesByParentMap(validation);
  const parts = [...validation.parts];
  if (parts.length === 0) {
    return validation.holes.length > 0 ? emitHolesForPart(validation.holes, startPos).emitted : [];
  }

  const sortedByY = [...parts].sort(
    (a, b) => (a.bounds.minY + a.bounds.maxY) / 2 - (b.bounds.minY + b.bounds.maxY) / 2,
  );
  const avgHeight =
    parts.reduce((s, p) => s + Math.max(60, p.bounds.height), 0) / parts.length;
  const rowTol = Math.max(80, avgHeight * 0.45);

  const rows = [];
  for (const part of sortedByY) {
    const cy = (part.bounds.minY + part.bounds.maxY) / 2;
    const lastRow = rows[rows.length - 1];
    if (lastRow && Math.abs(cy - lastRow.meanCy) <= rowTol) {
      lastRow.parts.push(part);
      lastRow.meanCy =
        lastRow.parts.reduce((s, p) => s + (p.bounds.minY + p.bounds.maxY) / 2, 0) /
        lastRow.parts.length;
    } else {
      rows.push({ parts: [part], meanCy: cy });
    }
  }

  if (rows.length < 2) {
    return buildMode3ColumnHalfStrips(
      validation,
      startPos,
      endTarget,
      holesFirst,
      false,
      customStartPoints,
    );
  }

  for (const r of rows) {
    r.parts.sort((a, b) => a.bounds.minX - b.bounds.minX);
    r.minX = r.parts[0].bounds.minX;
    r.maxX = r.parts[r.parts.length - 1].bounds.maxX;
  }

  let mainIdx = 0;
  for (let i = 1; i < rows.length; i += 1) {
    if (
      rows[i].maxX > rows[mainIdx].maxX + 50 ||
      (Math.abs(rows[i].maxX - rows[mainIdx].maxX) <= 50 && rows[i].meanCy < rows[mainIdx].meanCy)
    ) {
      mainIdx = i;
    }
  }

  const mainRow = rows[mainIdx];
  const auxRows = rows.filter((_, i) => i !== mainIdx);

  const emittedHolesForPart = new Set();
  const orderedContours = [];
  let pos = startPos;

  const emitPartHolesIfNeeded = (partId) => {
    if (!holesFirst || emittedHolesForPart.has(partId)) return;
    emittedHolesForPart.add(partId);
    const childHoles = holesByParent.get(partId) ?? [];
    if (childHoles.length > 0) {
      const { emitted, endPos } = emitHolesForPart(childHoles, pos);
      orderedContours.push(...emitted);
      pos = endPos;
    }
  };

  const cutAuxRowAsTwoHalves = (auxRow, enterFromRight) => {
    const seq = enterFromRight ? [...auxRow.parts].reverse() : [...auxRow.parts];
    const commonMinY = Math.max(...auxRow.parts.map((p) => p.bounds.minY));
    const commonMaxY = Math.min(...auxRow.parts.map((p) => p.bounds.maxY));
    const preferredY =
      auxRow.meanCy > mainRow.meanCy ? commonMinY + 30 : commonMaxY - 30;
    const facingY =
      commonMaxY > commonMinY + 40
        ? Math.max(commonMinY + 25, Math.min(commonMaxY - 25, preferredY))
        : auxRow.meanCy;

    const splitEntries = seq.map((part) => ({
      part,
      halves: customStartPoints[part.id]
        ? null
        : splitContourIntoTwoCleanHalves(part, 'x', facingY),
    }));

    const cutCount = new Map();
    const wantGoIncreasingX = !enterFromRight;

    for (const { part, halves } of splitEntries) {
      emitPartHolesIfNeeded(part.id);
      if (halves) {
        const ch = halves[0];
        const fwdIncX = ch.endPoint.x >= ch.startPoint.x;
        const useRev = fwdIncX !== wantGoIncreasingX;
        const segs = useRev ? reverseSegments(ch.segments) : ch.segments.map(cloneSegment);
        const contourOut = {
          id: part.id,
          partId: part.id,
          partMinX: part.bounds.minX,
          role: 'part',
          startPoint: clonePoint(segs[0].from),
          endPoint: clonePoint(segs[segs.length - 1].to),
          segments: segs,
          isClosed: false,
          isSplitChain: true,
          applyGapAtEnd: false,
        };
        orderedContours.push(contourOut);
        pos = contourOut.endPoint;
        cutCount.set(part.id, 1);
      } else {
        const anchored = anchorItemWithCustom(part, pos, customStartPoints);
        orderedContours.push(anchored);
        pos = anchored.endPoint;
        cutCount.set(part.id, 2);
      }
    }

    for (let i = splitEntries.length - 1; i >= 0; i -= 1) {
      const { part, halves } = splitEntries[i];
      if (!halves || (cutCount.get(part.id) ?? 0) >= 2) continue;

      const ch = halves[1];
      const fwdIncX = ch.endPoint.x >= ch.startPoint.x;
      const wantReturnIncX = enterFromRight;
      const useRev = fwdIncX !== wantReturnIncX;
      const segs = useRev ? reverseSegments(ch.segments) : ch.segments.map(cloneSegment);
      const contourOut = {
        id: part.id,
        partId: part.id,
        partMinX: part.bounds.minX,
        role: 'part',
        startPoint: clonePoint(segs[0].from),
        endPoint: clonePoint(segs[segs.length - 1].to),
        segments: segs,
        isClosed: false,
        isSplitChain: true,
        applyGapAtEnd: true,
      };
      orderedContours.push(contourOut);
      pos = contourOut.endPoint;
    }
  };

  const usedAux = new Set();

  for (let i = 0; i < mainRow.parts.length; i += 1) {
    const part = mainRow.parts[i];

    for (let a = 0; a < auxRows.length; a += 1) {
      if (usedAux.has(a)) continue;
      const aux = auxRows[a];
      const dLeft = Math.abs(pos.x - aux.minX);
      if (i > 0 && dLeft <= 120) {
        usedAux.add(a);
        cutAuxRowAsTwoHalves(aux, false);
      }
    }

    emitPartHolesIfNeeded(part.id);
    const anchored = anchorItemWithCustom(part, pos, customStartPoints);
    orderedContours.push(anchored);
    pos = anchored.endPoint;

    for (let a = 0; a < auxRows.length; a += 1) {
      if (usedAux.has(a)) continue;
      const aux = auxRows[a];
      if (Math.abs(part.bounds.maxX - aux.maxX) <= 180) {
        usedAux.add(a);
        cutAuxRowAsTwoHalves(aux, true);
      }
    }
  }

  for (let a = 0; a < auxRows.length; a += 1) {
    if (usedAux.has(a)) continue;
    const aux = auxRows[a];
    const enterFromRight = Math.abs(pos.x - aux.maxX) < Math.abs(pos.x - aux.minX);
    cutAuxRowAsTwoHalves(aux, enterFromRight);
  }

  if (!holesFirst && validation.holes.length > 0) {
    const { emitted } = emitHolesForPart(validation.holes, pos);
    orderedContours.push(...emitted);
  }

  return refineClosedAnchors(orderedContours, startPos, endTarget, customStartPoints);
}

/**
 * CHẾ ĐỘ 3: Đường ngắn nhất không ép cắt hết 1 chi tiết.
 */
function optimizeMode3ShortestFree(
  validation,
  startPos,
  endTarget,
  holesFirst,
  safeCutEnabled,
  customStartPoints,
) {
  if (safeCutEnabled) {
    return buildMode3SafeCutOptimal(validation, startPos, endTarget, holesFirst, customStartPoints);
  }

  const candidates = [
    buildMode3ColumnHalfStrips(validation, startPos, endTarget, holesFirst, false, customStartPoints),
    buildMode3ColumnHalfStrips(validation, startPos, endTarget, holesFirst, true, customStartPoints),
    buildMode3RowBackboneWithHalfDetours(validation, startPos, endTarget, holesFirst, customStartPoints),
  ];

  let bestContours = candidates[0];
  let bestRapid = measureCandidateRapid(bestContours, validation.ripCut);

  for (let i = 1; i < candidates.length; i += 1) {
    const r = measureCandidateRapid(candidates[i], validation.ripCut);
    if (r < bestRapid - 0.1) {
      bestRapid = r;
      bestContours = candidates[i];
    }
  }

  return bestContours;
}

/**
 * Áp dụng "Gap giữ phôi" (dừng sớm 0.5–1.0 mm trước khi khép vòng, hỗ trợ cả G01 và cung G02/G03).
 */
function applyMicroJoints(contours, activeGapPartIds, gapMm) {
  const microJoints = [];
  if (!activeGapPartIds || activeGapPartIds.size === 0 || gapMm <= 0) {
    return { contours, microJoints };
  }

  const clampedGap = Math.max(
    CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.MIN_MM,
    Math.min(CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.MAX_MM, gapMm),
  );

  const updated = contours.map((contour) => {
    if (
      contour.role !== 'part' ||
      !contour.applyGapAtEnd ||
      !activeGapPartIds.has(contour.partId)
    ) {
      return contour;
    }

    const segs = contour.segments;
    if (!segs.length) return contour;

    const lastIdx = segs.length - 1;
    const lastSeg = segs[lastIdx];
    const len = computeSegmentLength(lastSeg);
    if (len <= clampedGap + 0.5) return contour;

    let newTo = null;
    if (lastSeg.type === 'G01') {
      const ux = (lastSeg.to.x - lastSeg.from.x) / len;
      const uy = (lastSeg.to.y - lastSeg.from.y) / len;
      newTo = {
        x: round1(lastSeg.to.x - ux * clampedGap),
        y: round1(lastSeg.to.y - uy * clampedGap),
        z: round1(lastSeg.to.z ?? 0),
      };
    } else if (isArcSegment(lastSeg)) {
      const arc = computeArcGeometry(lastSeg.from, lastSeg.to, lastSeg.radius, lastSeg.type);
      if (arc && arc.radius > 0.5) {
        const deltaAngle = (arc.sweep >= 0 ? 1 : -1) * (clampedGap / arc.radius);
        const endAngle = arc.startAngle + arc.sweep - deltaAngle;
        newTo = {
          x: round1(arc.cx + arc.radius * Math.cos(endAngle)),
          y: round1(arc.cy + arc.radius * Math.sin(endAngle)),
          z: round1(lastSeg.to.z ?? 0),
        };
      }
    }

    if (!newTo || dist2D(newTo, lastSeg.from) < 0.4 || dist2D(newTo, lastSeg.to) < 0.3) {
      return contour;
    }

    const nextSegs = segs.map((s, idx) =>
      idx === lastIdx ? { ...cloneSegment(s), to: newTo } : cloneSegment(s),
    );

    microJoints.push({
      partId: contour.partId,
      x: round1((newTo.x + lastSeg.to.x) / 2),
      y: round1((newTo.y + lastSeg.to.y) / 2),
      from: newTo,
      to: clonePoint(lastSeg.to),
      gapMm: clampedGap,
    });

    return {
      ...contour,
      endPoint: newTo,
      segments: nextSegs,
      isClosed: false,
      hasMicroJoint: true,
    };
  });

  return { contours: updated, microJoints };
}

/**
 * Áp dụng "Cắt nối tiếp chi tiết" (mặc định Tắt, tự động bỏ qua chi tiết đang bật Gap giữ phôi).
 */
function applyBridgeCuts(contours, validation, activeGapPartIds, maxBridgeDistMm) {
  const bridges = [];
  if (contours.length < 2) return { contours, bridges };

  const partPolygons = validation.parts.map((p) => ({
    id: p.id,
    bounds: p.bounds,
    polygon: sampleContourPoints(p.contour, 10),
  }));

  const isMidpointInsideAnyPart = (a, b) => {
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    for (const pp of partPolygons) {
      if (
        mid.x < pp.bounds.minX ||
        mid.x > pp.bounds.maxX ||
        mid.y < pp.bounds.minY ||
        mid.y > pp.bounds.maxY
      ) {
        continue;
      }
      if (isPointInPolygon(mid, pp.polygon)) {
        return true;
      }
    }
    return false;
  };

  const merged = [];

  for (const curr of contours) {
    const prev = merged[merged.length - 1];

    const canBridge =
      prev &&
      prev.role === 'part' &&
      curr.role === 'part' &&
      !prev.hasMicroJoint &&
      !curr.hasMicroJoint &&
      !activeGapPartIds.has(prev.partId) &&
      !activeGapPartIds.has(curr.partId);

    if (canBridge) {
      const gapDist = dist2D(prev.endPoint, curr.startPoint);
      if (
        gapDist > 0.2 &&
        gapDist <= maxBridgeDistMm &&
        !isMidpointInsideAnyPart(prev.endPoint, curr.startPoint)
      ) {
        const bridgeSeg = {
          type: 'G01',
          from: clonePoint(prev.endPoint),
          to: clonePoint(curr.startPoint),
          isBridge: true,
        };
        prev.segments = [...prev.segments, bridgeSeg, ...curr.segments.map(cloneSegment)];
        prev.endPoint = clonePoint(curr.endPoint);
        prev.isClosed = false;
        prev.bridgedPartIds = [...(prev.bridgedPartIds ?? [prev.partId]), curr.partId];

        bridges.push({
          fromPartId: prev.partId,
          toPartId: curr.partId,
          from: clonePoint(bridgeSeg.from),
          to: clonePoint(bridgeSeg.to),
          length: Number(gapDist.toFixed(1)),
        });
        continue;
      }
    }

    merged.push({
      ...curr,
      segments: curr.segments.map(cloneSegment),
    });
  }

  return { contours: merged, bridges };
}

/**
 * Chạy tối ưu đường cắt cho 1 chế độ.
 */
export function optimizeCuttingPath(program, options = {}) {
  if (!program || !Array.isArray(program.contours)) {
    throw new TypeError('Chương trình CNC đầu vào không hợp lệ.');
  }

  const mode = options.mode ?? OPTIMIZE_MODES.CLUSTER_ZIGZAG;
  const holesFirst = options.holesFirst ?? true;
  const safeCutEnabled = options.safeCutEnabled ?? CNC_GUARDRAILS.SAFE_CUT_DEFAULT;
  const microJointEnabled =
    options.microJointEnabled ?? CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.ENABLED;
  const microJointMm = options.microJointMm ?? CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.DEFAULT_MM;
  const bridgeCutEnabled =
    options.bridgeCutEnabled ?? CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.ENABLED;
  const bridgeMaxDistanceMm =
    options.bridgeMaxDistanceMm ?? CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.MAX_DISTANCE_MM;
  const customStartPoints = options.customStartPoints || {};

  const validation = validateSheet(program, { excludeRipCutFromYCheck: true });
  const sheetBounds = computeSheetBounds(program.contours);
  const activeMicroJointPartIds = resolveActiveMicroJointIds(validation, {
    microJointEnabled,
    smallPartMaxXMm: options.smallPartMaxXMm,
    smallPartBothLtMm: options.smallPartBothLtMm,
    microJointOverrides: options.microJointOverrides,
  });

  const startPos = ORIGIN_POINT;
  const endTarget = validation.ripCut
    ? { x: validation.ripCut.contour.startPoint.x, y: 0 }
    : { x: round1(sheetBounds.maxX), y: 0 };

  let bodyContours;
  if (mode === OPTIMIZE_MODES.NEAREST_PART) {
    bodyContours = optimizeMode2NearestPart(
      validation,
      startPos,
      endTarget,
      holesFirst,
      safeCutEnabled,
      customStartPoints,
    );
  } else if (mode === OPTIMIZE_MODES.SHORTEST_FREE) {
    bodyContours = optimizeMode3ShortestFree(
      validation,
      startPos,
      endTarget,
      holesFirst,
      safeCutEnabled,
      customStartPoints,
    );
  } else {
    bodyContours = optimizeMode1ClusterZigZag(
      validation,
      startPos,
      endTarget,
      holesFirst,
      safeCutEnabled,
      customStartPoints,
    );
  }

  // Áp dụng Gap giữ phôi
  const { contours: afterGap, microJoints } = applyMicroJoints(
    bodyContours,
    activeMicroJointPartIds,
    microJointMm,
  );

  // Áp dụng Cắt nối cầu (mặc định Tắt, bỏ qua chi tiết đang bật Gap)
  const { contours: afterBridge, bridges } = bridgeCutEnabled
    ? applyBridgeCuts(afterGap, validation, activeMicroJointPartIds, bridgeMaxDistanceMm)
    : { contours: afterGap, bridges: [] };

  // Chu trình nền (chỉ phôi + lỗ + nối cầu + đường cắt đứt cuối tấm trọn vẹn) -> dùng cho bảng % So Sánh
  const baseLastEnd =
    afterBridge.length > 0 ? afterBridge[afterBridge.length - 1].endPoint : ORIGIN_POINT;
  const baseRipCut = buildFullRipCutContour(validation.ripCut, baseLastEnd);
  const baseContours = (baseRipCut ? [...afterBridge, baseRipCut] : afterBridge).map((c, idx) => ({
    ...c,
    id: idx + 1,
  }));
  const baseProgram = {
    ...program,
    contours: baseContours,
  };
  const baseMetrics = computeProgramMetrics(baseProgram);

  // Tính hoặc dùng lại phương án Tôn thừa & Băm xương 2 tầng (nếu người dùng bật)
  const remnantMode = options.remnantMode ?? REMNANT_MODES.OFF;
  let remnantPlan = options.remnantPlan ?? null;
  if (!remnantPlan && remnantMode && remnantMode !== REMNANT_MODES.OFF) {
    remnantPlan = computeRemnantPlan(validation, {
      remnantMode,
      maxY: options.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
      clearanceMm: options.remnantClearanceMm,
      minRectXMm: options.remnantMinXMm ?? options.remnantMinWidthMm,
      minRectYMm: options.remnantMinYMm ?? options.remnantMinHeightMm,
      maxSegmentLengthMm: options.remnantMaxSegmentLengthMm,
      chopStepMm: options.skeletonChopStepMm,
      roundCorners: options.remnantRoundCorners,
      roundRadiusMm: options.remnantRoundRadiusMm,
      customRects: options.customRemnantRects,
    });
  }

  let optimizedProgram = baseProgram;
  let fullMetrics = baseMetrics;
  let remnantTravelMetrics = null;

  if (
    remnantPlan &&
    remnantPlan.effectiveMode !== REMNANT_MODES.OFF &&
    remnantPlan.cutContours?.length > 0
  ) {
    const scheduled = scheduleSynchronizedCycle(
      afterBridge,
      validation.ripCut,
      remnantPlan,
    );
    const finalContours = scheduled.map((c, idx) => ({
      ...c,
      id: idx + 1,
    }));
    optimizedProgram = {
      ...program,
      contours: finalContours,
    };
    fullMetrics = computeProgramMetrics(optimizedProgram);

    const addedRapidDistance = Math.max(
      0,
      round1(fullMetrics.rapidDistance - baseMetrics.rapidDistance),
    );
    const cutDistance = round1(remnantPlan.totalExtraCutLengthMm || 0);
    const totalAddedDistance = Math.max(
      cutDistance,
      round1(fullMetrics.totalDistance - baseMetrics.totalDistance),
    );
    remnantTravelMetrics = {
      cutDistance,
      remnantCutDistance: round1(remnantPlan.remnantCutLengthMm || 0),
      chopCutDistance: round1(remnantPlan.chopCutLengthMm || 0),
      addedRapidDistance,
      totalAddedDistance,
      pierceCount: remnantPlan.cutContours.length,
      fullRapidDistance: fullMetrics.rapidDistance,
      fullTotalDistance: fullMetrics.totalDistance,
    };
  }

  return {
    mode,
    program: optimizedProgram,
    baseProgram,
    /** metrics giữ nguyên là chu trình cắt chi tiết để bảng % So Sánh không bị thay đổi khi bật/tắt tôn thừa. */
    metrics: baseMetrics,
    baseMetrics,
    fullMetrics,
    remnantTravelMetrics,
    microJoints,
    bridges,
    remnantPlan,
    activeMicroJointPartIds: Array.from(activeMicroJointPartIds),
  };
}

function cloneRemnantTask(contour) {
  return {
    ...contour,
    startPoint: clonePoint(contour.startPoint),
    endPoint: clonePoint(contour.endPoint),
    segments: contour.segments.map(cloneSegment),
  };
}

function reverseRemnantTask(contour) {
  const reversedSegs = reverseSegments(contour.segments);
  return {
    ...contour,
    startPoint: clonePoint(reversedSegs[0].from),
    endPoint: clonePoint(reversedSegs[reversedSegs.length - 1].to),
    segments: reversedSegs,
  };
}

/**
 * Sắp xếp nhóm đường băm xương / tôn thừa vừa sẵn sàng tại bước hiện tại,
 * chọn thứ tự & chiều đi tối ưu giữa vị trí đầu cắt hiện tại (cursor) và điểm mục tiêu kế tiếp (nextTarget).
 */
function orderReadyExtraTasks(tasks, cursor, nextTarget) {
  if (!tasks.length) return { ordered: [], endPos: cursor };
  if (tasks.length === 1) {
    const t = cloneRemnantTask(tasks[0]);
    const rev = reverseRemnantTask(tasks[0]);
    const costFwd =
      dist2D(cursor, t.startPoint) + (nextTarget ? dist2D(t.endPoint, nextTarget) : 0);
    const costRev =
      dist2D(cursor, rev.startPoint) + (nextTarget ? dist2D(rev.endPoint, nextTarget) : 0);
    const chosen = costRev < costFwd ? rev : t;
    return { ordered: [chosen], endPos: chosen.endPoint };
  }

  const remaining = tasks.map(cloneRemnantTask);
  const ordered = [];
  let pos = cursor;

  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestRev = false;
    let bestScore = Number.POSITIVE_INFINITY;
    const isLast = remaining.length === 1;

    for (let i = 0; i < remaining.length; i += 1) {
      const c = remaining[i];
      const lookaheadFwd = isLast && nextTarget ? dist2D(c.endPoint, nextTarget) : 0;
      const lookaheadRev = isLast && nextTarget ? dist2D(c.startPoint, nextTarget) : 0;

      const scoreFwd = dist2D(pos, c.startPoint) + lookaheadFwd;
      const scoreRev = dist2D(pos, c.endPoint) + lookaheadRev;
      if (scoreFwd < bestScore) {
        bestScore = scoreFwd;
        bestIdx = i;
        bestRev = false;
      }
      if (scoreRev < bestScore) {
        bestScore = scoreRev;
        bestIdx = i;
        bestRev = true;
      }
    }

    const picked = remaining.splice(bestIdx, 1)[0];
    const finalTask = bestRev ? reverseRemnantTask(picked) : picked;
    ordered.push(finalTask);
    pos = finalTask.endPoint;
  }

  return { ordered, endPos: pos };
}

/**
 * BỘ LẬP LỊCH ĐỒNG BỘ CHU TRÌNH CẮT (CUỐN CHIẾU THEO TIẾN ĐỘ TRỤC X):
 * - Tuyệt đối KHÔNG cắt sạch hết chi tiết rồi mới quay ngược đầu cắt về băm xương / khoanh tôn thừa.
 * - Chèn cắt đường băm xương & khoanh tôn thừa cuốn chiếu ngay sau khi cắt xong các chi tiết / khoang X liên quan.
 * - Bảo toàn 100% thứ tự tương đối của mọi chi tiết (khóa Cắt An Toàn X_min không giảm).
 * - Đường cắt đứt cuối tấm luôn cắt trọn vẹn ở sau cùng (không cắt ngắn hay xóa).
 */
export function scheduleSynchronizedCycle(bodyContours, ripCutEntry, remnantPlan) {
  const base = Array.isArray(bodyContours) ? bodyContours : [];
  const extras = remnantPlan?.cutContours || [];

  if (!extras.length) {
    const lastEnd = base.length > 0 ? base[base.length - 1].endPoint : ORIGIN_POINT;
    const fullRip = buildFullRipCutContour(ripCutEntry, lastEnd);
    return fullRip ? [...base, fullRip] : [...base];
  }

  // Ghi nhận chỉ số xuất hiện cuối cùng của từng partId trong bodyContours (gồm cả nối cầu & chia 2 nửa)
  const lastIndexByPartId = new Map();
  const contourMaxXByIdx = base.map((c) => {
    let maxX = c.partMinX ?? c.startPoint.x;
    for (const seg of c.segments || []) {
      if (seg.from.x > maxX) maxX = seg.from.x;
      if (seg.to.x > maxX) maxX = seg.to.x;
    }
    return maxX;
  });

  for (let i = 0; i < base.length; i += 1) {
    const c = base[i];
    if (c.partId !== undefined && c.partId !== null) {
      lastIndexByPartId.set(c.partId, i);
    }
    if (Array.isArray(c.bridgedPartIds)) {
      for (const pid of c.bridgedPartIds) {
        lastIndexByPartId.set(pid, i);
      }
    }
  }

  // Gán thời điểm giải phóng (releaseAfterIdx) cho từng đường băm xương / khoanh tôn thừa
  const buckets = new Map();
  const tailTasks = [];

  for (const task of extras) {
    const adjIds = Array.isArray(task.adjacentPartIds) ? task.adjacentPartIds : [];
    let releaseIdx = -1;

    for (const pid of adjIds) {
      const idx = lastIndexByPartId.get(pid);
      if (idx !== undefined && idx > releaseIdx) {
        releaseIdx = idx;
      }
    }

    if (releaseIdx === -1 && base.length > 0) {
      const targetX = task.triggerX ?? task.chopX ?? task.maxX ?? task.startPoint.x;
      // Tìm contour cuối cùng có vùng X nằm trước hoặc ngang targetX
      for (let i = 0; i < base.length; i += 1) {
        if ((base[i].partMinX ?? base[i].startPoint.x) <= targetX + 10) {
          releaseIdx = i;
        }
      }
      if (releaseIdx === -1) releaseIdx = 0;
    }

    // Bảo vệ bổ sung: nếu 1 nhát băm xương vẫn còn chi tiết phía sau có minX < chopX chưa cắt, lùi nhẹ tới bước đó
    if (task.role === 'skeleton_chop' && releaseIdx >= 0 && base.length > 0) {
      const cx = task.chopX ?? task.startPoint.x;
      for (let i = releaseIdx + 1; i < base.length; i += 1) {
        const cMinX = base[i].partMinX ?? base[i].startPoint.x;
        if (cMinX <= cx && contourMaxXByIdx[i] >= cx) {
          releaseIdx = i;
        }
      }
    }

    if (releaseIdx >= 0 && releaseIdx < base.length) {
      if (!buckets.has(releaseIdx)) buckets.set(releaseIdx, []);
      buckets.get(releaseIdx).push(task);
    } else {
      tailTasks.push(task);
    }
  }

  const MAX_ROLLING_LAG_X = 950;
  const MAX_OPPORTUNISTIC_DETOUR_MM = 450;

  const scheduled = [];
  const pendingReady = [];
  let cursor = ORIGIN_POINT;

  for (let i = 0; i < base.length; i += 1) {
    const contour = base[i];
    scheduled.push(contour);
    cursor = contour.endPoint;

    const newlyReady = buckets.get(i);
    if (newlyReady && newlyReady.length > 0) {
      pendingReady.push(...newlyReady);
    }

    if (pendingReady.length === 0) continue;

    const nextTarget =
      i + 1 < base.length
        ? base[i + 1].startPoint
        : ripCutEntry
          ? ripCutEntry.contour.startPoint
          : null;
    const nextX = nextTarget ? nextTarget.x : Number.POSITIVE_INFINITY;
    const isLastBody = i === base.length - 1;

    // Lặp chọn những nhát băm / tôn thừa nằm thuận chiều ngay vùng đầu cắt đang đi qua
    // HOẶC đã đến hạn cuốn chiếu (nextX - triggerX >= MAX_ROLLING_LAG_X)
    let pickedAny = true;
    while (pickedAny && pendingReady.length > 0) {
      pickedAny = false;
      let bestIdx = -1;
      let bestRev = false;
      let bestDetour = Number.POSITIVE_INFINITY;
      let bestForced = false;

      const directDist = nextTarget ? dist2D(cursor, nextTarget) : 0;

      for (let k = 0; k < pendingReady.length; k += 1) {
        const task = pendingReady[k];
        const taskX = task.chopX ?? task.triggerX ?? task.maxX ?? task.startPoint.x;
        const isForced = isLastBody || nextX - taskX >= MAX_ROLLING_LAG_X;

        const costFwd =
          dist2D(cursor, task.startPoint) +
          (nextTarget ? dist2D(task.endPoint, nextTarget) : 0) -
          directDist;
        const costRev =
          dist2D(cursor, task.endPoint) +
          (nextTarget ? dist2D(task.startPoint, nextTarget) : 0) -
          directDist;
        const minDetour = Math.min(costFwd, costRev);
        const rev = costRev < costFwd;

        if (!isForced && minDetour > MAX_OPPORTUNISTIC_DETOUR_MM) continue;

        // Ưu tiên chọn nhát có detour nhỏ nhất; nếu buộc phải xả theo lag X thì xả hết
        if (
          bestIdx === -1 ||
          (isForced && !bestForced && bestDetour > MAX_OPPORTUNISTIC_DETOUR_MM) ||
          minDetour < bestDetour
        ) {
          bestIdx = k;
          bestRev = rev;
          bestDetour = minDetour;
          bestForced = isForced;
        }
      }

      if (bestIdx !== -1) {
        const picked = pendingReady.splice(bestIdx, 1)[0];
        const finalTask = bestRev ? reverseRemnantTask(picked) : cloneRemnantTask(picked);
        scheduled.push(finalTask);
        cursor = finalTask.endPoint;
        pickedAny = true;
      }
    }
  }

  const remainingAll = [...pendingReady, ...tailTasks];
  if (remainingAll.length > 0) {
    const ripTarget = ripCutEntry ? ripCutEntry.contour.startPoint : null;
    const { ordered, endPos } = orderReadyExtraTasks(remainingAll, cursor, ripTarget);
    scheduled.push(...ordered);
    cursor = endPos;
  }

  // Đường cắt đứt cuối tấm BẮT BUỘC luôn cắt trọn vẹn ở sau cùng
  const fullRipCut = buildFullRipCutContour(ripCutEntry, cursor);
  if (fullRipCut) {
    scheduled.push(fullRipCut);
  }

  return scheduled;
}

/**
 * So sánh tệp gốc với cả 3 chế độ (Tổng Không Tải, Tổng quãng đường, Số điểm bắt đầu, % So Sánh).
 * Lưu ý Đợt 3B: Bảng % So Sánh CHỈ tính trên chu trình cắt chi tiết (baseMetrics),
 * KHÔNG cộng đường tôn thừa / băm xương vào cột So Sánh; hành trình tôn thừa tách riêng thành remnantTravelMetrics.
 */
export function compareCuttingModes(program, options = {}) {
  const originalMetrics = computeProgramMetrics(program);
  const remnantMode = options.remnantMode ?? REMNANT_MODES.OFF;
  let sharedRemnantPlan = options.remnantPlan ?? null;
  if (!sharedRemnantPlan && remnantMode && remnantMode !== REMNANT_MODES.OFF) {
    const validation = validateSheet(program, {
      maxY: options.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
      excludeRipCutFromYCheck: true,
    });
    sharedRemnantPlan = computeRemnantPlan(validation, {
      remnantMode,
      maxY: options.maxY ?? CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
      clearanceMm: options.remnantClearanceMm,
      minRectXMm: options.remnantMinXMm ?? options.remnantMinWidthMm,
      minRectYMm: options.remnantMinYMm ?? options.remnantMinHeightMm,
      maxSegmentLengthMm: options.remnantMaxSegmentLengthMm,
      chopStepMm: options.skeletonChopStepMm,
      roundCorners: options.remnantRoundCorners,
      roundRadiusMm: options.remnantRoundRadiusMm,
      customRects: options.customRemnantRects,
    });
  }

  const modes = {};
  const comparisonRows = [
    {
      id: 'original',
      shortLabel: 'Tệp gốc (chưa tối ưu)',
      label: 'Giữ nguyên thứ tự cắt gốc',
      metrics: originalMetrics,
      rapidReductionPercent: 0,
      totalReductionPercent: 0,
      totalDiffPercent: 0,
      microJointCount: 0,
      bridgeCount: 0,
    },
  ];

  for (const modeDef of CNC_GUARDRAILS.CUT_MODES) {
    const result = optimizeCuttingPath(program, {
      ...options,
      remnantPlan: sharedRemnantPlan,
      mode: modeDef.id,
    });
    modes[modeDef.id] = result;

    // Luôn so sánh trên chu trình cắt chi tiết (baseMetrics) để cột So Sánh không đổi khi bật/tắt tôn thừa
    const m = result.baseMetrics;
    const rapidReductionPercent =
      originalMetrics.rapidDistance > 0
        ? Number(
            (
              ((originalMetrics.rapidDistance - m.rapidDistance) /
                originalMetrics.rapidDistance) *
              100
            ).toFixed(1),
          )
        : 0;
    const totalReductionPercent =
      originalMetrics.totalDistance > 0
        ? Number(
            (
              ((originalMetrics.totalDistance - m.totalDistance) /
                originalMetrics.totalDistance) *
              100
            ).toFixed(1),
          )
        : 0;
    const rawTotalDiff =
      originalMetrics.totalDistance > 0
        ? Number(
            (
              ((m.totalDistance - originalMetrics.totalDistance) /
                originalMetrics.totalDistance) *
              100
            ).toFixed(1),
          )
        : 0;
    const totalDiffPercent = Object.is(rawTotalDiff, -0) ? 0 : rawTotalDiff;

    comparisonRows.push({
      id: modeDef.id,
      shortLabel: modeDef.shortLabel,
      label: modeDef.label,
      metrics: m,
      rapidReductionPercent,
      totalReductionPercent,
      totalDiffPercent,
      microJointCount: result.microJoints.length,
      bridgeCount: result.bridges.length,
    });
  }

  return {
    original: {
      program,
      baseProgram: program,
      metrics: originalMetrics,
      baseMetrics: originalMetrics,
      fullMetrics: originalMetrics,
      remnantTravelMetrics: null,
      microJoints: [],
      bridges: [],
      remnantPlan: sharedRemnantPlan,
      activeMicroJointPartIds: [],
    },
    modes,
    comparisonRows,
    remnantPlan: sharedRemnantPlan,
  };
}

/**
 * Xây chuỗi các bước mô phỏng 2D (chạy không tải, cắt, cắt nối tiếp).
 * Đã bỏ hẳn bước hoạt ảnh về gốc (0,0) ở cuối chương trình.
 */
export function buildSimulationTimeline(programOrContours) {
  const contours = Array.isArray(programOrContours)
    ? programOrContours
    : programOrContours?.contours ?? [];

  const steps = [];
  let cursor = { x: 0, y: 0, z: 0 };
  let accDist = 0;

  for (let cIdx = 0; cIdx < contours.length; cIdx += 1) {
    const contour = contours[cIdx];
    if (!contour?.segments?.length) continue;

    const start = contour.startPoint ?? contour.segments[0].from;
    const rapidLen = dist2D(cursor, start);
    if (rapidLen > EPS) {
      steps.push({
        kind: 'rapid',
        type: 'G00',
        from: { ...cursor },
        to: { ...start },
        length: rapidLen,
        startDist: accDist,
        endDist: accDist + rapidLen,
        contourId: contour.id ?? cIdx + 1,
        role: contour.role ?? 'part',
      });
      accDist += rapidLen;
    }

    for (const seg of contour.segments) {
      const len = computeSegmentLength(seg);
      if (len <= EPS) continue;
      steps.push({
        kind: seg.isBridge ? 'bridge' : 'cut',
        type: seg.type,
        from: { ...seg.from },
        to: { ...seg.to },
        radius: seg.radius,
        length: len,
        startDist: accDist,
        endDist: accDist + len,
        contourId: contour.id ?? cIdx + 1,
        role: contour.role ?? 'part',
      });
      accDist += len;
    }

    const lastSeg = contour.segments[contour.segments.length - 1];
    cursor = { ...(contour.endPoint ?? lastSeg.to) };
  }

  return {
    steps,
    totalLength: accDist,
  };
}

export function sampleStepPoint(step, localDist) {
  const t = step.length > EPS ? Math.max(0, Math.min(1, localDist / step.length)) : 1;

  if (step.type === 'G02' || step.type === 'G03') {
    const arc = computeArcGeometry(step.from, step.to, step.radius, step.type);
    if (arc) {
      const angle = arc.startAngle + arc.sweep * t;
      return {
        x: arc.cx + arc.radius * Math.cos(angle),
        y: arc.cy + arc.radius * Math.sin(angle),
      };
    }
  }

  return {
    x: step.from.x + (step.to.x - step.from.x) * t,
    y: step.from.y + (step.to.y - step.from.y) * t,
  };
}

export function sampleTimelineAtDistance(timeline, distance) {
  if (!timeline || !timeline.steps.length) {
    return {
      point: { x: 0, y: 0 },
      stepIndex: -1,
      currentKind: 'idle',
      progress: 0,
    };
  }

  const clamped = Math.max(0, Math.min(timeline.totalLength, distance));
  const progress = timeline.totalLength > 0 ? clamped / timeline.totalLength : 1;

  if (clamped >= timeline.totalLength - EPS) {
    const last = timeline.steps[timeline.steps.length - 1];
    return {
      point: { x: last.to.x, y: last.to.y },
      stepIndex: timeline.steps.length,
      currentKind: 'done',
      progress: 1,
    };
  }

  for (let i = 0; i < timeline.steps.length; i += 1) {
    const step = timeline.steps[i];
    if (clamped <= step.endDist + EPS) {
      const localDist = Math.max(0, clamped - step.startDist);
      return {
        point: sampleStepPoint(step, localDist),
        stepIndex: i,
        localDist,
        currentKind: step.kind,
        progress,
      };
    }
  }

  const last = timeline.steps[timeline.steps.length - 1];
  return {
    point: { x: last.to.x, y: last.to.y },
    stepIndex: timeline.steps.length,
    currentKind: 'done',
    progress: 1,
  };
}
