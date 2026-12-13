import { CNC_GUARDRAILS } from './cncConstants.js';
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
 * - Tuyệt đối cấm nhảy từ (0,0) ra X_max rồi cắt ngược.
 *
 * Lớp lõi thuần JS — tuyệt đối không phụ thuộc DOM hay React.
 */

const EPS = 1e-6;
const MIN_CLEAN_G01 = CNC_GUARDRAILS.MIN_CLEAN_STRAIGHT_MM; // 15 mm
const MIN_SPLIT_FRAGMENT_MM = 2.5;
const CORNER_CLUSTER_RADIUS_MM = 65;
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

function isCleanStraightSegment(seg, minLength = MIN_CLEAN_G01) {
  return Boolean(seg && seg.type === 'G01' && computeSegmentLength(seg) >= minLength - EPS);
}

function cloneSegment(seg) {
  const out = {
    type: seg.type,
    from: clonePoint(seg.from),
    to: clonePoint(seg.to),
  };
  if (seg.type === 'G02' || seg.type === 'G03') {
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
 * Đảm bảo đoạn đầu & đoạn cuối luôn là G01, tuyệt đối không mở/kết thúc trên cung G02/G03.
 */
function buildRotatedClosedContour(contour, segIndex, offsetOnSeg, extraMeta = {}) {
  const segs = contour.segments;
  const targetSeg = segs[segIndex];
  const segLen = computeSegmentLength(targetSeg);

  if (offsetOnSeg <= EPS) {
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
 * Tìm điểm bắt đầu cắt sạch (trên đoạn thẳng G01 >= 15mm, né rãnh khía mí nhỏ,
 * tuyệt đối không mở/kết thúc trên cung tròn G02/G03) gần targetPoint nhất.
 */
export function findBestCleanStartOnContour(contour, targetPoint) {
  if (!contour || !Array.isArray(contour.segments) || contour.segments.length === 0) {
    return null;
  }

  const segs = contour.segments;
  const n = segs.length;
  let best = null;

  for (let i = 0; i < n; i += 1) {
    const seg = segs[i];
    if (!isCleanStraightSegment(seg, MIN_CLEAN_G01)) continue;

    const segLen = computeSegmentLength(seg);
    const prevSeg = segs[(i - 1 + n) % n];
    const nextSeg = segs[(i + 1) % n];

    const prevIsClean = isCleanStraightSegment(prevSeg, MIN_CLEAN_G01);
    const nextIsClean = isCleanStraightSegment(nextSeg, MIN_CLEAN_G01);
    const safeInset = Math.min(5, Math.max(3, segLen * 0.2));

    const dx = seg.to.x - seg.from.x;
    const dy = seg.to.y - seg.from.y;
    let proj = ((targetPoint.x - seg.from.x) * dx + (targetPoint.y - seg.from.y) * dy) / segLen;

    const minOffset = prevIsClean ? 0 : safeInset;
    const maxOffset = nextIsClean ? segLen : segLen - safeInset;
    proj = Math.max(minOffset, Math.min(maxOffset, proj));

    let chosenOffset = proj;
    if (chosenOffset > 0 && chosenOffset < MIN_SPLIT_FRAGMENT_MM) {
      chosenOffset = prevIsClean ? 0 : Math.max(MIN_SPLIT_FRAGMENT_MM, safeInset);
    } else if (chosenOffset > segLen - MIN_SPLIT_FRAGMENT_MM && chosenOffset < segLen) {
      chosenOffset = segLen - Math.max(MIN_SPLIT_FRAGMENT_MM, safeInset);
    }

    let segIndex = i;
    if (chosenOffset >= segLen - EPS) {
      if (nextIsClean) {
        segIndex = (i + 1) % n;
        chosenOffset = 0;
      } else {
        chosenOffset = segLen - safeInset;
      }
    }

    const pt =
      chosenOffset <= EPS
        ? clonePoint(segs[segIndex].from)
        : interpolateOnLine(seg.from, seg.to, chosenOffset, segLen);

    if (chosenOffset > EPS) {
      if (dist2D(pt, seg.from) < 1.5 || dist2D(pt, seg.to) < 1.5) {
        chosenOffset = segLen / 2;
      }
    }

    const finalPt =
      chosenOffset <= EPS
        ? clonePoint(segs[segIndex].from)
        : interpolateOnLine(
            segs[segIndex].from,
            segs[segIndex].to,
            chosenOffset,
            computeSegmentLength(segs[segIndex]),
          );

    const d = dist2D(targetPoint, finalPt);
    if (!best || d < best.distance) {
      best = {
        segIndex,
        offset: chosenOffset,
        point: finalPt,
        distance: d,
      };
    }
  }

  return best;
}

/**
 * Đặt lại điểm bắt đầu cắt cho contour khép kín tại vị trí G01 sạch gần targetPoint nhất.
 * Nếu contour nhỏ không có đoạn G01 >= 15mm (ví dụ lỗ tyren R6.5), giữ nguyên miễn không mở/kết thúc trên cung G02/G03.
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

  const candidate = findBestCleanStartOnContour(contour, targetPoint);
  if (candidate) {
    return buildRotatedClosedContour(contour, candidate.segIndex, candidate.offset, extraMeta);
  }

  const segs = contour.segments;
  const firstIsArc = segs[0].type === 'G02' || segs[0].type === 'G03';
  const lastIsArc = segs[segs.length - 1].type === 'G02' || segs[segs.length - 1].type === 'G03';

  if (!firstIsArc && !lastIsArc) {
    return {
      ...contour,
      ...extraMeta,
      startPoint: clonePoint(contour.startPoint),
      endPoint: clonePoint(contour.endPoint),
      segments: segs.map(cloneSegment),
    };
  }

  let longestG01Idx = -1;
  let longestG01Len = 0;
  for (let i = 0; i < segs.length; i += 1) {
    if (segs[i].type === 'G01') {
      const len = computeSegmentLength(segs[i]);
      if (len > longestG01Len) {
        longestG01Len = len;
        longestG01Idx = i;
      }
    }
  }

  if (longestG01Idx !== -1 && longestG01Len >= 0.4) {
    return buildRotatedClosedContour(contour, longestG01Idx, longestG01Len / 2, extraMeta);
  }

  return {
    ...contour,
    ...extraMeta,
    startPoint: clonePoint(contour.startPoint),
    endPoint: clonePoint(contour.endPoint),
    segments: segs.map(cloneSegment),
  };
}

/**
 * Thu thập danh sách các điểm tách G01 sạch trên 1 contour khép kín (hỗ trợ căn theo targetX hoặc targetY).
 */
function collectCleanSplitPoints(contour, { targetX = null, targetY = null } = {}) {
  const segs = contour.segments;
  const n = segs.length;
  const points = [];

  for (let i = 0; i < n; i += 1) {
    const seg = segs[i];
    if (!isCleanStraightSegment(seg, MIN_CLEAN_G01)) continue;
    const len = computeSegmentLength(seg);
    const prevClean = isCleanStraightSegment(segs[(i - 1 + n) % n], MIN_CLEAN_G01);

    if (prevClean) {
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
 * Tách 1 contour khép kín thành 2 chuỗi hở sạch (đầu & cuối luôn là G01, tuyệt đối không mở/đóng trên G02/G03).
 * @param {'x'|'y'} axis 'x': tách 2 đầu theo trục X (cùng cao độ targetY); 'y': tách 2 đầu theo trục Y (cùng hoành độ targetX).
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

      // Ưu tiên tách xa nhau trên trục chính, thẳng hàng trên trục phụ và sát đường căn alignCoord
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

  for (let i = 1; i < rSegs.length - 1; i += 1) {
    const seg = rSegs[i];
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

  if (splitOffset <= MIN_SPLIT_FRAGMENT_MM) {
    const prevSeg = rSegs[splitIdx - 1];
    if (!isCleanStraightSegment(prevSeg, MIN_CLEAN_G01)) {
      const safeOff = Math.min(targetLen / 2, Math.max(MIN_SPLIT_FRAGMENT_MM, 4));
      const pt = interpolateOnLine(targetSeg.from, targetSeg.to, safeOff, targetLen);
      chain1Segs = [
        ...rSegs.slice(0, splitIdx).map(cloneSegment),
        { type: 'G01', from: clonePoint(targetSeg.from), to: pt },
      ];
      chain2Segs = [
        { type: 'G01', from: pt, to: clonePoint(targetSeg.to) },
        ...rSegs.slice(splitIdx + 1).map(cloneSegment),
      ];
    } else {
      chain1Segs = rSegs.slice(0, splitIdx).map(cloneSegment);
      chain2Segs = rSegs.slice(splitIdx).map(cloneSegment);
    }
  } else if (splitOffset >= targetLen - MIN_SPLIT_FRAGMENT_MM) {
    const nextSeg = rSegs[splitIdx + 1];
    if (!isCleanStraightSegment(nextSeg, MIN_CLEAN_G01)) {
      const safeOff = Math.max(targetLen / 2, targetLen - Math.max(MIN_SPLIT_FRAGMENT_MM, 4));
      const pt = interpolateOnLine(targetSeg.from, targetSeg.to, safeOff, targetLen);
      chain1Segs = [
        ...rSegs.slice(0, splitIdx).map(cloneSegment),
        { type: 'G01', from: clonePoint(targetSeg.from), to: pt },
      ];
      chain2Segs = [
        { type: 'G01', from: pt, to: clonePoint(targetSeg.to) },
        ...rSegs.slice(splitIdx + 1).map(cloneSegment),
      ];
    } else {
      chain1Segs = rSegs.slice(0, splitIdx + 1).map(cloneSegment);
      chain2Segs = rSegs.slice(splitIdx + 1).map(cloneSegment);
    }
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

  const isSafeChain = (segs) =>
    segs.length > 0 &&
    segs[0].type === 'G01' &&
    segs[segs.length - 1].type === 'G01' &&
    computeSegmentLength(segs[0]) >= 1.5 &&
    computeSegmentLength(segs[segs.length - 1]) >= 1.5;

  if (!isSafeChain(chain1Segs) || !isSafeChain(chain2Segs)) {
    return null;
  }

  return [
    {
      partId: partItem.id,
      role: 'part',
      startPoint: clonePoint(chain1Segs[0].from),
      endPoint: clonePoint(chain1Segs[chain1Segs.length - 1].to),
      segments: chain1Segs,
      isClosed: false,
      isSplitChain: true,
    },
    {
      partId: partItem.id,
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
 * Tự động lọc các chi tiết nhỏ cần chừa cầu giữ phôi (cạnh ngắn nhất <= maxSideMm).
 */
export function detectSmallPartIds(
  classifiedContours,
  maxSideMm = CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.AUTO_SMALL_PART_MAX_SIDE_MM,
) {
  const ids = new Set();
  if (!Array.isArray(classifiedContours)) return ids;

  for (const item of classifiedContours) {
    if (item.role !== 'part') continue;
    const minSide = Math.min(item.bounds.width, item.bounds.height);
    if (minSide <= maxSideMm + EPS) {
      ids.add(item.id);
    }
  }

  return ids;
}

/**
 * Tổng hợp tập chi tiết đang bật "Chừa cầu giữ phôi" (tự lọc chi tiết nhỏ + ghi đè bấm trực tiếp).
 */
export function resolveActiveMicroJointIds(validation, options = {}) {
  const defaults = CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS;
  const enabled = options.microJointEnabled ?? defaults.ENABLED;
  if (!enabled || !validation) return new Set();

  const autoMaxSide = options.smallPartMaxSideMm ?? defaults.AUTO_SMALL_PART_MAX_SIDE_MM;
  const autoIds = detectSmallPartIds(validation.classifiedContours, autoMaxSide);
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
 * Tính đầy đủ chỉ số quãng đường của 1 chương trình CNC:
 * - interPartRapidDistance: Không tải giữa các chi tiết (từ gốc (0,0) qua mọi chi tiết & cắt đứt cuối tấm, KHÔNG tính đoạn cố định về gốc cuối tấm)
 * - returnHomeDistance: Đoạn cố định cuối chương trình quay về gốc máy (0,0)
 * - rapidDistance: Tổng không tải (interPartRapidDistance + returnHomeDistance)
 * - cutDistance, totalDistance, pierceCount
 */
export function computeProgramMetrics(programOrContours) {
  const contours = Array.isArray(programOrContours)
    ? programOrContours
    : programOrContours?.contours ?? [];

  let pos = { x: 0, y: 0 };
  let interPartRapidDistance = 0;
  let cutDistance = 0;
  let bridgeDistance = 0;
  let pierceCount = 0;

  for (const contour of contours) {
    if (!contour?.segments?.length) continue;
    const start = contour.startPoint ?? contour.segments[0].from;
    interPartRapidDistance += dist2D(pos, start);
    pierceCount += 1;

    for (const seg of contour.segments) {
      const len = computeSegmentLength(seg);
      cutDistance += len;
      if (seg.isBridge) bridgeDistance += len;
    }

    const lastSeg = contour.segments[contour.segments.length - 1];
    pos = contour.endPoint ?? lastSeg.to;
  }

  const returnHomeDistance = contours.length > 0 ? dist2D(pos, { x: 0, y: 0 }) : 0;
  const rapidDistance = interPartRapidDistance + returnHomeDistance;
  const totalDistance = rapidDistance + cutDistance;

  return {
    interPartRapidDistance: Number(interPartRapidDistance.toFixed(1)),
    returnHomeDistance: Number(returnHomeDistance.toFixed(1)),
    rapidDistance: Number(rapidDistance.toFixed(1)),
    cutDistance: Number(cutDistance.toFixed(1)),
    bridgeDistance: Number(bridgeDistance.toFixed(1)),
    totalDistance: Number(totalDistance.toFixed(1)),
    pierceCount,
    contourCount: contours.length,
  };
}

/**
 * Chuẩn bị Đường cắt đứt cuối tấm đặt ở CUỐI chương trình (tại X_max),
 * chọn chiều cắt (Y_low -> Y_high hay Y_high -> Y_low) sao cho đầu vào gần vị trí kết thúc của chi tiết cuối cùng nhất.
 */
function prepareTrailingRipCut(ripCutItem, fromPos) {
  if (!ripCutItem) return null;
  const orig = ripCutItem.contour;
  const fwdStart = orig.startPoint;
  const fwdEnd = orig.endPoint;

  const costFwd = dist2D(fromPos, fwdStart) + 0.1 * dist2D(fwdEnd, ORIGIN_POINT);
  const costRev = dist2D(fromPos, fwdEnd) + 0.1 * dist2D(fwdStart, ORIGIN_POINT);

  const segments =
    costRev < costFwd ? reverseSegments(orig.segments) : orig.segments.map(cloneSegment);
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
 * Sắp xếp cắt các lỗ trong (cổ trổ & lỗ tyren) của 1 chi tiết theo khoảng cách gần nhất từ startPos.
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
 * Tinh chỉnh điểm mở cắt G01 sạch cho chuỗi contour khép kín (3 lượt tối ưu cục bộ)
 * tiến dần từ initialStartPos -> endTargetPos (đầu đường cắt đứt cuối tấm X_max).
 */
function refineClosedAnchors(orderedContours, initialStartPos, endTargetPos) {
  if (orderedContours.length === 0) return orderedContours;
  const result = orderedContours.map((c) => ({ ...c }));

  for (let pass = 0; pass < 3; pass += 1) {
    for (let i = 0; i < result.length; i += 1) {
      const c = result[i];
      if (c.role !== 'part' || !c.isClosed) continue;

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

function buildContoursFromItemOrder(orderedItems, holesByParent, startPos, endTarget, holesFirst) {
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

    const anchored = reanchorContourAtCleanG01(item.contour, pos, {
      partId: item.id,
      parentId: item.parentId,
      role: item.role,
      applyGapAtEnd: item.role === 'part',
    });
    orderedContours.push(anchored);
    pos = anchored.endPoint;
  }

  return refineClosedAnchors(orderedContours, startPos, endTarget);
}

/**
 * Chia danh sách chi tiết thành các dải theo trục X tăng dần (0 -> X_max).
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

/**
 * CHẾ ĐỘ 1: Cắt trọn 100% chi tiết theo cụm ngã tư, xuất phát từ gốc (0,0),
 * tiến dần dọc cuộn tôn X: 0 -> X_max và quét zíc-zắc ngang khổ tôn Y: 0 -> 1200 rồi 1200 -> 0.
 */
function optimizeMode1ClusterZigZag(validation, startPos, endTarget, holesFirst) {
  const holesByParent = new Map();
  for (const h of validation.holes) {
    const list = holesByParent.get(h.parentId) ?? [];
    list.push(h);
    holesByParent.set(h.parentId, list);
  }

  const items = holesFirst
    ? [...validation.parts]
    : [...validation.parts, ...validation.holes];

  if (items.length === 0) return [];

  const bands = groupItemsIntoXBands(items);

  // Gán chỉ số dải X (0 -> X_max) và sắp zíc-zắc Y: 0 -> 1200 ở dải chẵn, 1200 -> 0 ở dải lẻ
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

  // Gom cụm ngã tư trong cùng dải X hiện tại và tối đa dải kế tiếp (bandIdx + 1) để luôn tiến theo X tăng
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
        return dist2D(pos, { x: a.bounds.minX, y: a.bounds.minY }) -
          dist2D(pos, { x: b.bounds.minX, y: b.bounds.minY });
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

        const anchored = reanchorContourAtCleanG01(item.contour, bestHub, {
          partId: item.id,
          parentId: item.parentId,
          role: item.role,
          applyGapAtEnd: item.role === 'part',
        });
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

      const anchored = reanchorContourAtCleanG01(seed.contour, pos, {
        partId: seed.id,
        parentId: seed.parentId,
        role: seed.role,
        applyGapAtEnd: seed.role === 'part',
      });
      orderedContours.push(anchored);
      pos = anchored.endPoint;
    }
  }

  return refineClosedAnchors(orderedContours, startPos, endTarget);
}

/**
 * CHẾ ĐỘ 2: Cắt trọn 100% chi tiết theo lân cận gần nhất, xuất phát từ chi tiết gần gốc (0,0) nhất
 * và tiến dần tới đầu đường cắt đứt cuối tấm X_max.
 */
function optimizeMode2NearestPart(validation, startPos, endTarget, holesFirst) {
  const holesByParent = new Map();
  for (const h of validation.holes) {
    const list = holesByParent.get(h.parentId) ?? [];
    list.push(h);
    holesByParent.set(h.parentId, list);
  }

  const remaining = holesFirst
    ? [...validation.parts]
    : [...validation.parts, ...validation.holes];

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
        entryDist = Math.min(...childHoles.map((h) => dist2D(pos, h.contour.startPoint)));
      } else {
        const cleanCand = findBestCleanStartOnContour(item.contour, pos);
        entryDist = cleanCand ? cleanCand.distance : dist2D(pos, item.contour.startPoint);
      }

      if (entryDist < bestDist) {
        bestDist = entryDist;
        bestIdx = i;
      }
    }

    const chosen = remaining.splice(bestIdx, 1)[0];
    orderedItems.push(chosen);
    const cleanCand = findBestCleanStartOnContour(chosen.contour, pos);
    pos = cleanCand ? cleanCand.point : chosen.contour.startPoint;
  }

  // Tinh chỉnh 2-opt nhẹ giữ chi tiết đầu sát (0,0) và kết thúc sát endTarget (X_max)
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

  return buildContoursFromItemOrder(orderedItems, holesByParent, startPos, endTarget, holesFirst);
}

/**
 * Tính nhanh quãng không tải giữa chi tiết của 1 dãy contour ứng viên (kèm đường cắt đứt cuối tấm).
 */
function measureCandidateInterPartRapid(bodyContours, ripCutItem) {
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
 * Chế độ 3 — Chiến lược A: Dải ngang theo cột X (tiến X: 0 -> X_max).
 * Trên mỗi cột có >= 2 chi tiết xếp theo Y, chia mỗi chi tiết thành 2 nửa dọc theo cùng 1 đường thẳng đứng targetX:
 * - Nửa tiến: đi từ đầu dải sang cuối dải (Y: 0 -> 1200 hoặc 1200 -> 0), nhảy khe 4mm giữa các chi tiết.
 * - Cuối dải quay đầu cắt nửa còn lại để khép kín.
 * Xen kẽ targetX ở biên trên (maxX) cột chẵn và biên dưới (minX) cột lẻ để nhảy giữa 2 cột liền kề chỉ ~4mm!
 */
function buildMode3ColumnHalfStrips(validation, startPos, endTarget, holesFirst, invertParity = false) {
  const holesByParent = new Map();
  for (const h of validation.holes) {
    const list = holesByParent.get(h.parentId) ?? [];
    list.push(h);
    holesByParent.set(h.parentId, list);
  }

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
    // Sắp chi tiết trong dải theo Y tăng dần (0 -> 1200)
    const bandParts = [...band.items].sort((a, b) => a.bounds.minY - b.bounds.minY);

    if (bandParts.length === 1) {
      // Dải chỉ có 1 chi tiết: giữ trọn 1 vòng khép kín, chọn điểm mở sạch gần pos (hoặc gần dải sau)
      const part = bandParts[0];
      emitPartHolesIfNeeded(part.id);
      const nextBand = bands[bandIdx + 1];
      const nextAnchor = nextBand ? { x: nextBand.minX, y: pos.y } : endTarget;
      const targetProbe = bandIdx % 2 === 0 ? nextAnchor : pos;
      const anchored = reanchorContourAtCleanG01(part.contour, targetProbe, {
        partId: part.id,
        role: 'part',
        applyGapAtEnd: true,
      });
      orderedContours.push(anchored);
      pos = anchored.endPoint;
      return;
    }

    // Xen kẽ đường chia giữa biên maxX (cột chẵn) và minX (cột lẻ) để khe nhảy sang cột kế chỉ ~4mm
    const alignToMaxX = invertParity ? bandIdx % 2 === 1 : bandIdx % 2 === 0;
    const targetX = alignToMaxX ? band.maxX : band.minX;

    // Xác định hướng tiến dọc trục Y gần pos nhất (Y: 0 -> 1200 hay 1200 -> 0)
    const firstPart = bandParts[0];
    const lastPart = bandParts[bandParts.length - 1];
    const dLow = dist2D(pos, { x: targetX, y: firstPart.bounds.minY });
    const dHigh = dist2D(pos, { x: targetX, y: lastPart.bounds.maxY });
    const goUpY = bandIdx === 0 ? true : dLow <= dHigh;
    const seq = goUpY ? bandParts : [...bandParts].reverse();

    const splitEntries = seq.map((part) => ({
      part,
      halves: splitContourIntoTwoCleanHalves(part, 'y', targetX),
    }));

    // 1. NỬA TIẾN dọc theo dải Y (nhảy khe ngắn giữa các chi tiết liền kề)
    const cutCount = new Map();
    for (const entry of splitEntries) {
      const { part, halves } = entry;
      emitPartHolesIfNeeded(part.id);

      if (halves) {
        const ch = halves[0];
        const fwdGoesUp = ch.endPoint.y >= ch.startPoint.y;
        const useRev = fwdGoesUp !== goUpY;
        const segs = useRev ? reverseSegments(ch.segments) : ch.segments.map(cloneSegment);
        const contourOut = {
          id: part.id,
          partId: part.id,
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
        const anchored = reanchorContourAtCleanG01(part.contour, pos, {
          partId: part.id,
          role: 'part',
          applyGapAtEnd: true,
        });
        orderedContours.push(anchored);
        pos = anchored.endPoint;
        cutCount.set(part.id, 2);
      }
    }

    // 2. CUỐI DẢI QUAY ĐẦU cắt nửa còn lại để khép kín toàn bộ chi tiết trong dải
    for (let i = splitEntries.length - 1; i >= 0; i -= 1) {
      const { part, halves } = splitEntries[i];
      if (!halves || (cutCount.get(part.id) ?? 0) >= 2) continue;

      const ch = halves[1];
      const fwdGoesReturn = ch.endPoint.y >= ch.startPoint.y;
      const wantGoUp = !goUpY;
      const useRev = fwdGoesReturn !== wantGoUp;
      const segs = useRev ? reverseSegments(ch.segments) : ch.segments.map(cloneSegment);
      const contourOut = {
        id: part.id,
        partId: part.id,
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

  return refineClosedAnchors(orderedContours, startPos, endTarget);
}

/**
 * Chế độ 3 — Chiến lược B: Dải dọc theo X (dải chính tiến thẳng X: 0 -> X_max về đường cắt đứt cuối tấm,
 * các dải phụ chia 2 nửa tiến/về để nhảy khe 4mm dọc dải và quay về đúng điểm rẽ mà không vòng ngược).
 */
function buildMode3RowBackboneWithHalfDetours(validation, startPos, endTarget, holesFirst) {
  const holesByParent = new Map();
  for (const h of validation.holes) {
    const list = holesByParent.get(h.parentId) ?? [];
    list.push(h);
    holesByParent.set(h.parentId, list);
  }

  const parts = [...validation.parts];
  if (parts.length === 0) {
    return validation.holes.length > 0 ? emitHolesForPart(validation.holes, startPos).emitted : [];
  }

  // Chia các chi tiết thành các hàng dọc theo cuộn tôn (cùng dải Y)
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
    return buildMode3ColumnHalfStrips(validation, startPos, endTarget, holesFirst, false);
  }

  // Sắp mỗi hàng theo X tăng dần (0 -> X_max)
  for (const r of rows) {
    r.parts.sort((a, b) => a.bounds.minX - b.bounds.minX);
    r.minX = r.parts[0].bounds.minX;
    r.maxX = r.parts[r.parts.length - 1].bounds.maxX;
  }

  // Chọn hàng dài nhất vươn tới X_max (và gần Y=0 nhất) làm trục chính tiến X: 0 -> X_max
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

  // Hàm cắt trọn 1 dải phụ bằng 2 nửa (tiến dọc dải + cuối dải quay đầu khép kín), xuất phát & kết thúc tại cùng 1 đầu
  const cutAuxRowAsTwoHalves = (auxRow, enterFromRight) => {
    const seq = enterFromRight ? [...auxRow.parts].reverse() : [...auxRow.parts];
    // Căn đường chia trong vùng giao Y chung của mọi chi tiết trong dải, gần phía dải chính nhất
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
      halves: splitContourIntoTwoCleanHalves(part, 'x', facingY),
    }));

    const cutCount = new Map();
    const wantGoIncreasingX = !enterFromRight;

    // Nửa tiến dọc dải phụ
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
        const anchored = reanchorContourAtCleanG01(part.contour, pos, {
          partId: part.id,
          role: 'part',
          applyGapAtEnd: true,
        });
        orderedContours.push(anchored);
        pos = anchored.endPoint;
        cutCount.set(part.id, 2);
      }
    }

    // Cuối dải phụ quay đầu cắt nửa còn lại để khép kín, quay về đúng điểm rẽ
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

  // Gắn mỗi dải phụ vào điểm rẽ thuận tiện nhất dọc trục chính (đầu trái X_min hoặc đầu phải X_max của dải phụ)
  const usedAux = new Set();

  for (let i = 0; i < mainRow.parts.length; i += 1) {
    const part = mainRow.parts[i];

    // Kiểm tra xem có dải phụ nào có đầu trái nằm ngay sát vị trí hiện tại (trước khi tiến qua part)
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
    const anchored = reanchorContourAtCleanG01(part.contour, pos, {
      partId: part.id,
      role: 'part',
      applyGapAtEnd: true,
    });
    orderedContours.push(anchored);
    pos = anchored.endPoint;

    // Kiểm tra xem có dải phụ nào có đầu phải nằm ngay sát sau part này không
    for (let a = 0; a < auxRows.length; a += 1) {
      if (usedAux.has(a)) continue;
      const aux = auxRows[a];
      if (Math.abs(part.bounds.maxX - aux.maxX) <= 180) {
        usedAux.add(a);
        cutAuxRowAsTwoHalves(aux, true);
      }
    }
  }

  // Cắt nốt dải phụ chưa gắn (nếu có) theo đầu gần pos nhất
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

  return refineClosedAnchors(orderedContours, startPos, endTarget);
}

/**
 * CHẾ ĐỘ 3: Cắt đường ngắn nhất không ép cắt hết 1 chi tiết, xuất phát từ gốc (0,0) tiến dần X: 0 -> X_max.
 * Đánh giá các phương án chia 2 nửa theo dải (dải ngang cột X và dải dọc hàng Y) và chọn phương án
 * có quãng không tải giữa chi tiết ngắn nhất thực tế.
 */
function optimizeMode3ShortestFree(validation, startPos, endTarget, holesFirst) {
  const candidates = [
    buildMode3ColumnHalfStrips(validation, startPos, endTarget, holesFirst, false),
    buildMode3ColumnHalfStrips(validation, startPos, endTarget, holesFirst, true),
    buildMode3RowBackboneWithHalfDetours(validation, startPos, endTarget, holesFirst),
  ];

  let bestContours = candidates[0];
  let bestRapid = measureCandidateInterPartRapid(bestContours, validation.ripCut);

  for (let i = 1; i < candidates.length; i += 1) {
    const r = measureCandidateInterPartRapid(candidates[i], validation.ripCut);
    if (r < bestRapid - 0.1) {
      bestRapid = r;
      bestContours = candidates[i];
    }
  }

  return bestContours;
}

/**
 * Áp dụng "Chừa cầu giữ phôi" (dừng sớm 0.5–1.0 mm trước khi khép vòng trên đoạn G01 cuối).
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
    if (lastSeg.type !== 'G01') return contour;

    const len = computeSegmentLength(lastSeg);
    if (len <= clampedGap + 0.5) return contour;

    const ux = (lastSeg.to.x - lastSeg.from.x) / len;
    const uy = (lastSeg.to.y - lastSeg.from.y) / len;
    const newTo = {
      x: round1(lastSeg.to.x - ux * clampedGap),
      y: round1(lastSeg.to.y - uy * clampedGap),
      z: round1(lastSeg.to.z ?? 0),
    };

    if (dist2D(newTo, lastSeg.from) < 0.4 || dist2D(newTo, lastSeg.to) < 0.3) {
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
 * Áp dụng "Cắt nối tiếp chi tiết" (mặc định Tắt, tự động bỏ qua chi tiết đang chừa cầu giữ phôi).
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
 * Chạy tối ưu đường cắt cho 1 chế độ theo đúng hệ trục thực tế máy Bodor:
 * Xuất phát từ gốc (0,0) -> cắt tiến dần X: 0 -> X_max -> cắt đứt cuối tấm tại X_max -> về gốc (0,0).
 */
export function optimizeCuttingPath(program, options = {}) {
  if (!program || !Array.isArray(program.contours)) {
    throw new TypeError('Chương trình CNC đầu vào không hợp lệ.');
  }

  const mode = options.mode ?? OPTIMIZE_MODES.CLUSTER_ZIGZAG;
  const holesFirst = options.holesFirst ?? true;
  const microJointEnabled =
    options.microJointEnabled ?? CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.ENABLED;
  const microJointMm = options.microJointMm ?? CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.DEFAULT_MM;
  const bridgeCutEnabled =
    options.bridgeCutEnabled ?? CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.ENABLED;
  const bridgeMaxDistanceMm =
    options.bridgeMaxDistanceMm ?? CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.MAX_DISTANCE_MM;

  const validation = validateSheet(program, { excludeRipCutFromYCheck: true });
  const sheetBounds = computeSheetBounds(program.contours);
  const activeMicroJointPartIds = resolveActiveMicroJointIds(validation, {
    microJointEnabled,
    smallPartMaxSideMm: options.smallPartMaxSideMm,
    microJointOverrides: options.microJointOverrides,
  });

  // Điểm xuất phát luôn là gốc máy Bodor (X=0, Y=0); điểm hướng tới cuối tấm là đường cắt đứt X_max
  const startPos = ORIGIN_POINT;
  const endTarget = validation.ripCut
    ? { x: validation.ripCut.contour.startPoint.x, y: 0 }
    : { x: round1(sheetBounds.maxX), y: 0 };

  let bodyContours;
  if (mode === OPTIMIZE_MODES.NEAREST_PART) {
    bodyContours = optimizeMode2NearestPart(validation, startPos, endTarget, holesFirst);
  } else if (mode === OPTIMIZE_MODES.SHORTEST_FREE) {
    bodyContours = optimizeMode3ShortestFree(validation, startPos, endTarget, holesFirst);
  } else {
    bodyContours = optimizeMode1ClusterZigZag(validation, startPos, endTarget, holesFirst);
  }

  // Áp dụng Chừa cầu giữ phôi (dừng sớm 0.5–1.0 mm trước khép vòng)
  const { contours: afterGap, microJoints } = applyMicroJoints(
    bodyContours,
    activeMicroJointPartIds,
    microJointMm,
  );

  // Áp dụng Cắt nối tiếp chi tiết (mặc định Tắt, bỏ qua chi tiết đang chừa cầu)
  const { contours: afterBridge, bridges } = bridgeCutEnabled
    ? applyBridgeCuts(afterGap, validation, activeMicroJointPartIds, bridgeMaxDistanceMm)
    : { contours: afterGap, bridges: [] };

  // Đường cắt đứt cuối tấm (X_max) luôn đặt SAU CÙNG khi mỏ cắt đã tiến sát X_max
  const lastEnd =
    afterBridge.length > 0 ? afterBridge[afterBridge.length - 1].endPoint : ORIGIN_POINT;
  const trailingRipCut = prepareTrailingRipCut(validation.ripCut, lastEnd);

  const finalContours = (trailingRipCut ? [...afterBridge, trailingRipCut] : afterBridge).map(
    (c, idx) => ({
      ...c,
      id: idx + 1,
    }),
  );

  const optimizedProgram = {
    ...program,
    contours: finalContours,
  };

  return {
    mode,
    program: optimizedProgram,
    metrics: computeProgramMetrics(optimizedProgram),
    microJoints,
    bridges,
    activeMicroJointPartIds: Array.from(activeMicroJointPartIds),
  };
}

/**
 * So sánh tệp gốc với cả 3 chế độ (tách rõ Không tải giữa chi tiết và Tổng không tải).
 */
export function compareCuttingModes(program, options = {}) {
  const originalMetrics = computeProgramMetrics(program);
  const modes = {};
  const comparisonRows = [
    {
      id: 'original',
      shortLabel: 'Tệp gốc (chưa tối ưu)',
      label: 'Giữ nguyên thứ tự cắt gốc',
      metrics: originalMetrics,
      interPartRapidReductionPercent: 0,
      rapidReductionPercent: 0,
      totalReductionPercent: 0,
      microJointCount: 0,
      bridgeCount: 0,
    },
  ];

  for (const modeDef of CNC_GUARDRAILS.CUT_MODES) {
    const result = optimizeCuttingPath(program, {
      ...options,
      mode: modeDef.id,
    });
    modes[modeDef.id] = result;

    const interPartRapidReductionPercent =
      originalMetrics.interPartRapidDistance > 0
        ? Number(
            (
              ((originalMetrics.interPartRapidDistance - result.metrics.interPartRapidDistance) /
                originalMetrics.interPartRapidDistance) *
              100
            ).toFixed(1),
          )
        : 0;
    const rapidReductionPercent =
      originalMetrics.rapidDistance > 0
        ? Number(
            (
              ((originalMetrics.rapidDistance - result.metrics.rapidDistance) /
                originalMetrics.rapidDistance) *
              100
            ).toFixed(1),
          )
        : 0;
    const totalReductionPercent =
      originalMetrics.totalDistance > 0
        ? Number(
            (
              ((originalMetrics.totalDistance - result.metrics.totalDistance) /
                originalMetrics.totalDistance) *
              100
            ).toFixed(1),
          )
        : 0;

    comparisonRows.push({
      id: modeDef.id,
      shortLabel: modeDef.shortLabel,
      label: modeDef.label,
      metrics: result.metrics,
      interPartRapidReductionPercent,
      rapidReductionPercent,
      totalReductionPercent,
      microJointCount: result.microJoints.length,
      bridgeCount: result.bridges.length,
    });
  }

  return {
    original: {
      program,
      metrics: originalMetrics,
      microJoints: [],
      bridges: [],
      activeMicroJointPartIds: [],
    },
    modes,
    comparisonRows,
  };
}

/**
 * Xây chuỗi các bước mô phỏng 2D (chạy không tải, cắt, cắt nối tiếp, quay về gốc cuối tấm).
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

  // Bước cố định cuối cùng đưa mỏ về gốc máy (0,0) sau khi đã cắt đứt cuối tấm
  if (contours.length > 0) {
    const home = { x: 0, y: 0, z: 0 };
    const homeLen = dist2D(cursor, home);
    if (homeLen > EPS) {
      steps.push({
        kind: 'rapid',
        type: 'G00',
        from: { ...cursor },
        to: home,
        length: homeLen,
        startDist: accDist,
        endDist: accDist + homeLen,
        contourId: 0,
        role: 'return_home',
        isReturnHome: true,
      });
      accDist += homeLen;
    }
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
