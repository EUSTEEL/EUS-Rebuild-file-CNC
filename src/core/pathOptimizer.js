import { CNC_GUARDRAILS } from './cncConstants.js';
import {
  classifyContours,
  computeArcGeometry,
  computeSheetBounds,
  isPointInPolygon,
  sampleContourPoints,
  validateSheet,
} from './sheetValidator.js';

/**
 * Bộ tối ưu đường cắt 3 chế độ từ góc Dưới-Phải + Chừa cầu giữ phôi + Cắt nối tiếp + Dữ liệu mô phỏng 2D.
 * Lớp lõi thuần JS — tuyệt đối không phụ thuộc DOM hay React.
 */

const EPS = 1e-6;
const MIN_CLEAN_G01 = CNC_GUARDRAILS.MIN_CLEAN_STRAIGHT_MM; // 15 mm
const MIN_SPLIT_FRAGMENT_MM = 2.5;
const CORNER_CLUSTER_RADIUS_MM = 65;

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
 * Đảm bảo đoạn đầu & đoạn cuối luôn là G01, tuyệt đối không cắt/mở trên cung G02/G03.
 */
function buildRotatedClosedContour(contour, segIndex, offsetOnSeg, extraMeta = {}) {
  const segs = contour.segments;
  const n = segs.length;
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

    // Chiếu targetPoint lên đoạn thẳng seg.from -> seg.to
    const dx = seg.to.x - seg.from.x;
    const dy = seg.to.y - seg.from.y;
    let proj = ((targetPoint.x - seg.from.x) * dx + (targetPoint.y - seg.from.y) * dy) / segLen;

    const minOffset = prevIsClean ? 0 : safeInset;
    const maxOffset = nextIsClean ? segLen : segLen - safeInset;
    proj = Math.max(minOffset, Math.min(maxOffset, proj));

    // Tránh tạo mảnh G01 siêu nhỏ (< 2.5mm) gần 2 đầu mút
    let chosenOffset = proj;
    if (chosenOffset > 0 && chosenOffset < MIN_SPLIT_FRAGMENT_MM) {
      chosenOffset = prevIsClean ? 0 : Math.max(MIN_SPLIT_FRAGMENT_MM, safeInset);
    } else if (chosenOffset > segLen - MIN_SPLIT_FRAGMENT_MM && chosenOffset < segLen) {
      chosenOffset = segLen - Math.max(MIN_SPLIT_FRAGMENT_MM, safeInset);
    }

    // Nếu rơi đúng đầu cuối (segLen) và nextSeg cũng sạch -> tương đương offset 0 của nextSeg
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

    // Đảm bảo sau khi làm tròn 1 chữ số thập phân, 2 mảnh tách không bị trùng đầu mút
    if (chosenOffset > EPS) {
      if (dist2D(pt, seg.from) < 1.5 || dist2D(pt, seg.to) < 1.5) {
        chosenOffset = segLen / 2;
      }
    }

    const finalPt =
      chosenOffset <= EPS
        ? clonePoint(segs[segIndex].from)
        : interpolateOnLine(segs[segIndex].from, segs[segIndex].to, chosenOffset, computeSegmentLength(segs[segIndex]));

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

  // Trường hợp contour nhỏ không có đoạn G01 >= 15mm (như lỗ tyren tròn có lead-in/out 1mm)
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

  // Nếu bị mở/kết thúc trên cung tròn nhưng vẫn có đoạn G01 bất kỳ -> tách tại giữa đoạn G01 dài nhất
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
 * Thu thập danh sách các điểm tách G01 sạch tiềm năng trên 1 contour khép kín (dùng cho Chế độ 3).
 */
function collectCleanSplitPoints(contour, targetY = null) {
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
    // Nếu đoạn thẳng cắt qua cao độ targetY, thêm chính điểm giao đó (cách 2 đầu ít nhất 4mm)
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
  }

  return points;
}

/**
 * Tách 1 contour khép kín tại 2 điểm G01 sạch (một phía Phải, một phía Trái) thành 2 chuỗi hở (dùng cho Chế độ 3).
 * Cả 2 chuỗi đều đảm bảo đoạn đầu và đoạn cuối là G01 sạch, tuyệt đối không mở/kết thúc trên cung G02/G03.
 */
function splitClosedContourIntoTwoCleanChains(partItem, targetY = null) {
  const contour = partItem.contour;
  if (!contour.isClosed || contour.segments.length < 4) return null;

  const desiredY =
    targetY ?? (partItem.bounds.minY + partItem.bounds.maxY) / 2;
  const candidates = collectCleanSplitPoints(contour, desiredY);
  if (candidates.length < 2) return null;

  const minSeparation = Math.max(100, partItem.bounds.width * 0.35);

  // Chọn 1 điểm sạch gần biên Phải nhất và 1 điểm sạch gần biên Trái nhất (khác đoạn), cùng cao độ Y gần desiredY
  let bestPair = null;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (let a = 0; a < candidates.length; a += 1) {
    for (let b = a + 1; b < candidates.length; b += 1) {
      const ca = candidates[a];
      const cb = candidates[b];
      if (ca.segIndex === cb.segIndex) continue;

      const dx = Math.abs(ca.point.x - cb.point.x);
      const dy = Math.abs(ca.point.y - cb.point.y);
      const d = Math.hypot(dx, dy);
      if (d < minSeparation || dx < minSeparation * 0.75) continue;

      const midY = (ca.point.y + cb.point.y) / 2;
      const distToRowY = Math.abs(midY - desiredY);

      // Ưu tiên 2 điểm tách nằm ngang nhau (dy nhỏ), sát hai biên Trái-Phải (dx lớn), gần đường giữa hàng
      const score = dx * 2.2 - dy * 3.5 - distToRowY * 0.6;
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
  let bestDist = Number.POSITIVE_INFINITY;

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

    if (err < 0.8 && err < bestDist) {
      bestDist = err;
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

  const avgY = (segs) => {
    let sum = 0;
    for (const s of segs) sum += (s.from.y + s.to.y) / 2;
    return sum / segs.length;
  };

  const c1 = {
    partId: partItem.id,
    role: 'part',
    startPoint: clonePoint(chain1Segs[0].from),
    endPoint: clonePoint(chain1Segs[chain1Segs.length - 1].to),
    segments: chain1Segs,
    isClosed: false,
    isSplitChain: true,
    meanY: avgY(chain1Segs),
  };
  const c2 = {
    partId: partItem.id,
    role: 'part',
    startPoint: clonePoint(chain2Segs[0].from),
    endPoint: clonePoint(chain2Segs[chain2Segs.length - 1].to),
    segments: chain2Segs,
    isClosed: false,
    isSplitChain: true,
    meanY: avgY(chain2Segs),
  };

  // Trả về [chuỗi thấp hơn (dưới), chuỗi cao hơn (trên)]
  return c1.meanY <= c2.meanY ? [c1, c2] : [c2, c1];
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
 * Tính các chỉ số quãng đường của 1 chương trình CNC (khởi hành từ gốc (0,0) và kết thúc về gốc (0,0)).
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

  if (contours.length > 0) {
    rapidDistance += dist2D(pos, { x: 0, y: 0 });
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
 * Chuẩn bị đường cắt đứt cuối tấm ở đầu chương trình:
 * chạy từ trên xuống dưới (Y cao -> Y thấp) để mỏ cắt hạ đúng góc Dưới-Phải trước khi quét Phải -> Trái.
 */
function prepareLeadingRipCut(ripCutItem) {
  if (!ripCutItem) return null;
  const orig = ripCutItem.contour;
  const startY = orig.startPoint.y;
  const endY = orig.endPoint.y;

  const segments =
    startY < endY ? reverseSegments(orig.segments) : orig.segments.map(cloneSegment);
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
 * Sắp xếp cắt các lỗ trong của 1 chi tiết theo khoảng cách gần nhất từ currentPos.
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
 * sao cho tổng quãng chạy không tải từ điểm trước -> điểm mở cắt -> điểm sau đạt nhỏ nhất.
 */
function refineClosedAnchors(orderedContours, initialStartPos) {
  if (orderedContours.length === 0) return orderedContours;
  const result = orderedContours.map((c) => ({ ...c }));

  for (let pass = 0; pass < 3; pass += 1) {
    for (let i = 0; i < result.length; i += 1) {
      const c = result[i];
      if (c.role !== 'part' || !c.isClosed) continue;

      const prevPt = i === 0 ? initialStartPos : result[i - 1].endPoint;
      const nextPt = i === result.length - 1 ? { x: 0, y: 0 } : result[i + 1].startPoint;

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

/**
 * Tạo chuỗi contour từ danh sách thứ tự chi tiết đã chốt (tự động chèn lỗ trước nếu holesFirst = true).
 */
function buildContoursFromItemOrder(orderedItems, holesByParent, startPos, holesFirst) {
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

  return refineClosedAnchors(orderedContours, startPos);
}

/**
 * CHẾ ĐỘ 1: Cắt trọn chi tiết — Gom cụm góc giao & chạy zíc-zắc Phải→Trái, Dưới→Trên.
 */
function optimizeMode1ClusterZigZag(validation, startPos, holesFirst) {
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

  // Chia cột dọc từ Phải -> Trái dựa theo tâm X để không bỏ sót chi tiết cùng cột
  const sortedByCx = [...items].sort((a, b) => {
    const cxa = (a.bounds.minX + a.bounds.maxX) / 2;
    const cxb = (b.bounds.minX + b.bounds.maxX) / 2;
    if (Math.abs(cxb - cxa) > 10) return cxb - cxa;
    return a.bounds.minY - b.bounds.minY;
  });

  const avgWidth =
    items.reduce((sum, p) => sum + Math.max(60, p.bounds.width), 0) / items.length;
  const colTolerance = Math.max(80, avgWidth * 0.48);

  const columns = [];
  for (const item of sortedByCx) {
    const cx = (item.bounds.minX + item.bounds.maxX) / 2;
    const lastCol = columns[columns.length - 1];
    if (lastCol && Math.abs(cx - lastCol.meanCx) <= colTolerance) {
      lastCol.items.push(item);
      lastCol.meanCx =
        lastCol.items.reduce((s, it) => s + (it.bounds.minX + it.bounds.maxX) / 2, 0) /
        lastCol.items.length;
    } else {
      columns.push({ items: [item], meanCx: cx });
    }
  }

  // Gán chỉ số cột cho từng chi tiết và sắp zíc-zắc Phải -> Trái, bắt đầu Dưới -> Trên ở cột 0
  const colIndexById = new Map();
  const baseOrder = [];
  columns.forEach((col, colIdx) => {
    const ascendingY = colIdx % 2 === 0;
    col.items.sort((a, b) =>
      ascendingY ? a.bounds.minY - b.bounds.minY : b.bounds.maxY - a.bounds.maxY,
    );
    for (const it of col.items) {
      colIndexById.set(it.id, colIdx);
      baseOrder.push(it);
    }
  });

  // Gom cụm góc giao giữa cột hiện tại và tối đa cột liền kề bên trái (colIdx + 1) để tránh nhảy ngược về phải
  const visited = new Set();
  const orderedContours = [];
  let pos = startPos;

  const getCorners = (b) => [
    { x: b.minX, y: b.minY },
    { x: b.minX, y: b.maxY },
    { x: b.maxX, y: b.minY },
    { x: b.maxX, y: b.maxY },
  ];

  const distToBox = (b, hub) => {
    const cx = Math.max(b.minX, Math.min(b.maxX, hub.x));
    const cy = Math.max(b.minY, Math.min(b.maxY, hub.y));
    return dist2D({ x: cx, y: cy }, hub);
  };

  for (const seed of baseOrder) {
    if (visited.has(seed.id)) continue;
    const seedCol = colIndexById.get(seed.id) ?? 0;

    // Ưu tiên góc giao bên Trái của seed để gom cùng cột hoặc cột kế tiếp bên Trái
    const corners = getCorners(seed.bounds);
    let bestHub = null;
    let bestCluster = [seed];
    let bestClusterScore = -1;

    for (const hub of corners) {
      const neighbors = baseOrder.filter((other) => {
        if (visited.has(other.id) || other.id === seed.id) return false;
        const otherCol = colIndexById.get(other.id) ?? 0;
        if (otherCol < seedCol || otherCol > seedCol + 1) return false;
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
      // Sắp các chi tiết trong cụm theo cột Phải -> Trái, sau đó gần vị trí hiện tại
      bestCluster.sort((a, b) => {
        const ca = colIndexById.get(a.id) ?? 0;
        const cb = colIndexById.get(b.id) ?? 0;
        if (ca !== cb) return ca - cb;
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

  return refineClosedAnchors(orderedContours, startPos);
}

/**
 * CHẾ ĐỘ 2: Cắt trọn chi tiết — Chuyển sang chi tiết gần nhất (xuất phát từ góc Dưới-Phải + tinh chỉnh 2-opt).
 */
function optimizeMode2NearestPart(validation, startPos, holesFirst) {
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

  // Tinh chỉnh 2-opt nhẹ theo tâm chi tiết (giữ nguyên chi tiết đầu tại góc Dưới-Phải) để gỡ nút chéo
  const centerOf = (item) => ({
    x: (item.bounds.minX + item.bounds.maxX) / 2,
    y: (item.bounds.minY + item.bounds.maxY) / 2,
  });

  if (orderedItems.length >= 4) {
    const home = { x: 0, y: 0 };
    const tourCost = (arr) => {
      let sum = dist2D(startPos, centerOf(arr[0]));
      for (let i = 0; i < arr.length - 1; i += 1) {
        sum += dist2D(centerOf(arr[i]), centerOf(arr[i + 1]));
      }
      sum += dist2D(centerOf(arr[arr.length - 1]), home);
      return sum;
    };

    let improved = true;
    let iter = 0;
    while (improved && iter < 12) {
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

  return buildContoursFromItemOrder(orderedItems, holesByParent, startPos, holesFirst);
}

/**
 * CHẾ ĐỘ 3: Cắt đường ngắn nhất Phải→Trái, Dưới→Trên (không ép cắt hết 1 chi tiết).
 * Tách mỗi chi tiết thành 2 chuỗi sạch (nửa dưới & nửa trên nối biên Phải <-> biên Trái),
 * gom thành các dải ngang Dưới→Trên để mỏ cắt chạy luồn liên tục Phải→Trái / Trái→Phải
 * qua các chi tiết liền kề với bước nhảy chỉ vài milimet, không phải vòng lại đóng từng chi tiết.
 */
function optimizeMode3ShortestFree(validation, startPos, holesFirst) {
  const holesByParent = new Map();
  for (const h of validation.holes) {
    const list = holesByParent.get(h.parentId) ?? [];
    list.push(h);
    holesByParent.set(h.parentId, list);
  }

  const parts = [...validation.parts];
  if (parts.length === 0 && validation.holes.length === 0) return [];

  // Chia các chi tiết thành các hàng ngang từ Dưới -> Trên theo tọa độ Y
  const sortedByY = [...parts].sort((a, b) => {
    const cya = (a.bounds.minY + a.bounds.maxY) / 2;
    const cyb = (b.bounds.minY + b.bounds.maxY) / 2;
    return cya - cyb;
  });

  const avgHeight =
    parts.length > 0
      ? parts.reduce((s, p) => s + Math.max(60, p.bounds.height), 0) / parts.length
      : 300;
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

  // Tạo các lượt quét (sweeps): mỗi hàng tách thành lượt quét chuỗi dưới & lượt quét chuỗi trên
  const sweeps = [];
  const totalChainsPerPart = new Map();
  const cutChainsPerPart = new Map();
  const emittedHolesForPart = new Set();

  rows.forEach((row, rowIdx) => {
    // Sắp chi tiết trong hàng theo trục X giảm dần (Phải -> Trái)
    row.parts.sort((a, b) => b.bounds.maxX - a.bounds.maxX);

    const lowerItems = [];
    const upperItems = [];

    for (const part of row.parts) {
      const splitChains = splitClosedContourIntoTwoCleanChains(part, row.meanCy);
      if (splitChains) {
        totalChainsPerPart.set(part.id, 2);
        cutChainsPerPart.set(part.id, 0);
        lowerItems.push({ kind: 'chain', part, chain: splitChains[0] });
        upperItems.push({ kind: 'chain', part, chain: splitChains[1] });
      } else {
        totalChainsPerPart.set(part.id, 1);
        cutChainsPerPart.set(part.id, 0);
        lowerItems.push({ kind: 'whole', part });
      }
    }

    const sweepEndpoints = (items) => {
      const first = items[0];
      const last = items[items.length - 1];
      const rightPt =
        first.kind === 'chain'
          ? first.chain.startPoint.x >= first.chain.endPoint.x
            ? first.chain.startPoint
            : first.chain.endPoint
          : { x: first.part.bounds.maxX, y: (first.part.bounds.minY + first.part.bounds.maxY) / 2 };
      const leftPt =
        last.kind === 'chain'
          ? last.chain.startPoint.x <= last.chain.endPoint.x
            ? last.chain.startPoint
            : last.chain.endPoint
          : { x: last.part.bounds.minX, y: (last.part.bounds.minY + last.part.bounds.maxY) / 2 };
      return { rightPt, leftPt };
    };

    if (lowerItems.length > 0) {
      const ep = sweepEndpoints(lowerItems);
      sweeps.push({
        rowIdx,
        subIdx: 0,
        items: lowerItems,
        rightPt: ep.rightPt,
        leftPt: ep.leftPt,
      });
    }
    if (upperItems.length > 0) {
      const ep = sweepEndpoints(upperItems);
      sweeps.push({
        rowIdx,
        subIdx: 1,
        items: upperItems,
        rightPt: ep.rightPt,
        leftPt: ep.leftPt,
      });
    }
  });

  // Chọn thứ tự thực thi các lượt quét: lượt đầu tiên xuất phát tại góc Dưới-Phải (Row 0, Phải -> Trái),
  // các lượt còn lại tối ưu tổng quãng nhảy kể cả bước cuối quay về gốc (0,0)
  const orderedSweeps = [];
  if (sweeps.length > 0) {
    const firstSweep = sweeps[0];
    const rest = sweeps.slice(1);
    const home = { x: 0, y: 0 };

    if (rest.length <= 7) {
      // Tìm chính xác thứ tự & chiều quét tốt nhất cho tối đa 7 lượt còn lại (tối đa 5040 tổ hợp, chạy < 2ms)
      let bestCost = Number.POSITIVE_INFINITY;
      let bestPlan = null;

      const dfs = (curPos, usedMask, accCost, plan) => {
        if (accCost >= bestCost) return;
        if (plan.length === rest.length) {
          const total = accCost + dist2D(curPos, home);
          if (total < bestCost) {
            bestCost = total;
            bestPlan = [...plan];
          }
          return;
        }
        for (let i = 0; i < rest.length; i += 1) {
          if (usedMask & (1 << i)) continue;
          const sw = rest[i];
          const nextMask = usedMask | (1 << i);
          // Thử hướng Phải -> Trái
          const dR = dist2D(curPos, sw.rightPt);
          plan.push({ sweep: sw, goLeftToRight: false });
          dfs(sw.leftPt, nextMask, accCost + dR, plan);
          plan.pop();
          // Thử hướng Trái -> Phải
          const dL = dist2D(curPos, sw.leftPt);
          plan.push({ sweep: sw, goLeftToRight: true });
          dfs(sw.rightPt, nextMask, accCost + dL, plan);
          plan.pop();
        }
      };

      dfs(firstSweep.leftPt, 0, dist2D(startPos, firstSweep.rightPt), []);
      orderedSweeps.push({ sweep: firstSweep, goLeftToRight: false }, ...(bestPlan ?? []));
    } else {
      orderedSweeps.push({ sweep: firstSweep, goLeftToRight: false });
      let curPos = firstSweep.leftPt;
      const pool = [...rest];
      while (pool.length > 0) {
        let bestIdx = 0;
        let goL2R = false;
        let bestD = Number.POSITIVE_INFINITY;
        for (let i = 0; i < pool.length; i += 1) {
          const sw = pool[i];
          const dR = dist2D(curPos, sw.rightPt);
          const dL = dist2D(curPos, sw.leftPt);
          if (dR < bestD) {
            bestD = dR;
            bestIdx = i;
            goL2R = false;
          }
          if (dL < bestD) {
            bestD = dL;
            bestIdx = i;
            goL2R = true;
          }
        }
        const chosen = pool.splice(bestIdx, 1)[0];
        orderedSweeps.push({ sweep: chosen, goLeftToRight: goL2R });
        curPos = goL2R ? chosen.rightPt : chosen.leftPt;
      }
    }
  }

  const orderedContours = [];
  let pos = startPos;

  for (const { sweep: chosenSweep, goLeftToRight } of orderedSweeps) {
    const seq = goLeftToRight ? [...chosenSweep.items].reverse() : chosenSweep.items;

    for (const entry of seq) {
      const part = entry.part;

      if (holesFirst && !emittedHolesForPart.has(part.id)) {
        emittedHolesForPart.add(part.id);
        const childHoles = holesByParent.get(part.id) ?? [];
        if (childHoles.length > 0) {
          const { emitted, endPos } = emitHolesForPart(childHoles, pos);
          orderedContours.push(...emitted);
          pos = endPos;
        }
      }

      if (entry.kind === 'chain') {
        const ch = entry.chain;
        // Giữ hướng chuỗi đồng bộ với hướng lượt quét (Phải->Trái hay Trái->Phải)
        const forwardGoesLeft = ch.endPoint.x <= ch.startPoint.x;
        const wantGoLeft = !goLeftToRight;
        const useReverse = forwardGoesLeft !== wantGoLeft;
        const segs = useReverse ? reverseSegments(ch.segments) : ch.segments.map(cloneSegment);

        const nextCount = (cutChainsPerPart.get(part.id) ?? 0) + 1;
        cutChainsPerPart.set(part.id, nextCount);
        const isFinalClosingChain = nextCount >= (totalChainsPerPart.get(part.id) ?? 1);

        const contourOut = {
          id: part.id,
          partId: part.id,
          role: 'part',
          startPoint: clonePoint(segs[0].from),
          endPoint: clonePoint(segs[segs.length - 1].to),
          segments: segs,
          isClosed: false,
          isSplitChain: true,
          applyGapAtEnd: isFinalClosingChain,
        };
        orderedContours.push(contourOut);
        pos = contourOut.endPoint;
      } else {
        const anchored = reanchorContourAtCleanG01(part.contour, pos, {
          partId: part.id,
          role: 'part',
          applyGapAtEnd: true,
        });
        orderedContours.push(anchored);
        pos = anchored.endPoint;
      }
    }
  }

  // Nếu người dùng bỏ chọn "Cắt lỗ trước biên ngoài", cắt các lỗ sau cùng theo thứ tự gần nhất
  if (!holesFirst && validation.holes.length > 0) {
    const { emitted } = emitHolesForPart(validation.holes, pos);
    orderedContours.push(...emitted);
  }

  return orderedContours;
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
    // Tuyệt đối không cắt/rút ngắn trên cung tròn G02/G03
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
 * Áp dụng "Cắt nối tiếp chi tiết" (giữ mỏ cắt cháy qua đoạn nối ngắn giữa 2 chi tiết liền kề).
 * Tự động bỏ qua bất kỳ chi tiết nào đang bật "Chừa cầu giữ phôi".
 */
function applyBridgeCuts(contours, validation, activeGapPartIds, maxBridgeDistMm) {
  const bridges = [];
  if (contours.length < 2) return { contours, bridges };

  // Tạo đa giác kiểm tra an toàn để đường cầu nối không cắt xuyên vào lòng chi tiết nào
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
      if (gapDist > 0.2 && gapDist <= maxBridgeDistMm && !isMidpointInsideAnyPart(prev.endPoint, curr.startPoint)) {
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
 * Chạy tối ưu đường cắt cho 1 chế độ cụ thể.
 * @param {{ contours: Array }} program Chương trình CNC (thường đã qua adjustRipCut).
 * @param {{
 *   mode: 'cluster_zigzag' | 'nearest_part' | 'shortest_free',
 *   holesFirst?: boolean,
 *   microJointEnabled?: boolean,
 *   microJointMm?: number,
 *   smallPartMaxSideMm?: number,
 *   microJointOverrides?: Record<number, boolean>,
 *   bridgeCutEnabled?: boolean,
 *   bridgeMaxDistanceMm?: number,
 * }} options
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

  // 1. Đường cắt đứt cuối tấm (nếu có) chạy từ trên xuống dưới để đưa mỏ về đúng góc Dưới-Phải
  const leadingRipCut = prepareLeadingRipCut(validation.ripCut);
  const startPos = leadingRipCut
    ? leadingRipCut.endPoint
    : { x: round1(sheetBounds.maxX), y: round1(sheetBounds.minY) };

  // 2. Tối ưu thứ tự & điểm bắt đầu cắt sạch theo từng chế độ
  let bodyContours;
  if (mode === OPTIMIZE_MODES.NEAREST_PART) {
    bodyContours = optimizeMode2NearestPart(validation, startPos, holesFirst);
  } else if (mode === OPTIMIZE_MODES.SHORTEST_FREE) {
    bodyContours = optimizeMode3ShortestFree(validation, startPos, holesFirst);
  } else {
    bodyContours = optimizeMode1ClusterZigZag(validation, startPos, holesFirst);
  }

  // 3. Áp dụng Chừa cầu giữ phôi (dừng sớm trước khép vòng)
  const { contours: afterGap, microJoints } = applyMicroJoints(
    bodyContours,
    activeMicroJointPartIds,
    microJointMm,
  );

  // 4. Áp dụng Cắt nối tiếp chi tiết (mặc định Tắt, tự bỏ qua chi tiết đang chừa cầu)
  const { contours: afterBridge, bridges } = bridgeCutEnabled
    ? applyBridgeCuts(afterGap, validation, activeMicroJointPartIds, bridgeMaxDistanceMm)
    : { contours: afterGap, bridges: [] };

  const finalContours = (leadingRipCut ? [leadingRipCut, ...afterBridge] : afterBridge).map(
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
 * So sánh tệp gốc với đầy đủ cả 3 chế độ tối ưu (quãng chạy không tải, tổng quãng đường, số lần đục mồi, % giảm).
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
 * Xây chuỗi các bước mô phỏng 2D (chạy không tải, cắt, cắt nối tiếp, quay về gốc)
 * kèm mốc quãng đường tích lũy để tua thanh trượt mượt mà ở mọi tốc độ 1x–50x.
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

  // Bước chạy không tải cuối cùng đưa mỏ về gốc (0, 0)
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

/**
 * Nội suy vị trí mỏ cắt tại mốc quãng đường `distance` trên timeline mô phỏng.
 */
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
