import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as coreApi from '../../src/core/index.js';
import {
  CNC_GUARDRAILS,
  OPTIMIZE_MODES,
  REMNANT_MODES,
  adjustRipCut,
  autoPilotOptimizeSheet,
  buildFullRipCutContour,
  checkContoursIntrudeParts,
  compareCuttingModes,
  computeRemnantPlan,
  computeTier1RemnantPlan,
  detectSmallPartIds,
  distancePointToContourExact,
  findBestCleanStartOnContour,
  generateSeYoungCnc,
  isPointInPolygon,
  optimizeCuttingPath,
  parseSeYoungCnc,
  sampleContourPoints,
  validateSheet,
} from '../../src/core/index.js';
import { DEFAULT_WORKSHOP_SETTINGS } from '../../src/services/settingsService.js';
import { computeCanDownloadBatch, resolveSheetExportState } from '../../src/App.jsx';
import * as ParametersPanelMod from '../../src/components/ParametersPanel.jsx';

const FIXTURES_DIR = resolve(process.cwd(), 'tests/fixtures/cnc');

const ALL_26_FIXTURES = [
  '1343.CNC',
  '13944.CNC',
  '13946.CNC',
  '17518.CNC',
  '17561.CNC',
  '197.CNC',
  '252.CNC',
  '273.CNC',
  '276.CNC',
  '277.CNC',
  '279.CNC',
  '280.CNC',
  '281.CNC',
  '288.CNC',
  '289.CNC',
  '290.CNC',
  '292.CNC',
  '304.CNC',
  '391.CNC',
  '392.CNC',
  '541.CNC',
  '544.CNC',
  '551.CNC',
  '572.CNC',
  '641.CNC',
  '16617.CNC',
];

const DEFAULT_WORKSHOP_OPTS = {
  maxY: 1200,
  actualSheetWidthMm: 1205,
  edgeSeekOffsetY: 2,
  edgeSeekOffsetX: 2,
  overcutMm: 1,
  clampYToZero: true,
  clampXToZero: true,
  remnantClearanceMm: 4,
  remnantMinShortMm: 100,
  remnantMinLongMm: 500,
  remnantMaxSegmentLengthMm: 3000,
};

function loadAdjustedFixture(filename) {
  const raw = readFileSync(resolve(FIXTURES_DIR, filename), 'utf8');
  const parsed = parseSeYoungCnc(raw);
  const adj = adjustRipCut(parsed, {
    actualSheetWidthMm: 1205,
    edgeSeekOffsetY: 2,
    overcutMm: 1,
    clampYToZero: true,
  });
  const validation = validateSheet(adj.program, {
    maxY: 1200,
    excludeRipCutFromYCheck: true,
  });
  return { raw, parsed, program: adj.program, validation };
}

/**
 * Bộ đọc ngược độc lập chuỗi .CNC xuất từ generateSeYoungCnc để kiểm toán hình học & cú pháp.
 */
function independentReadEmittedCnc(text) {
  const errors = [];
  if (!text.endsWith('\r\n') || text.replace(/\r\n/g, '').includes('\n')) {
    errors.push('NON_CRLF');
  }
  if (/-0\.0\b/.test(text)) {
    errors.push('NEG_ZERO');
  }
  if (/\b(?:NaN|Infinity|undefined)\b/i.test(text)) {
    errors.push('INVALID_NUM');
  }

  const lines = text.split('\r\n').filter(Boolean);
  const contours = [];
  let pos = { x: 0, y: 0, z: 0 };
  let cur = null;
  let lastCmd = null;

  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^N\d+\s+(.+)$/);
    if (!m) {
      errors.push(`BAD_LINE_${i + 1}`);
      continue;
    }
    const parts = m[1].trim().split(/\s+/);
    const cmd = parts[0];
    const params = {};
    for (let k = 1; k < parts.length; k += 1) {
      const pm = parts[k].match(/^([XYZR])([+-]?\d+(?:\.\d+)?)$/);
      if (!pm || !/^-?\d+\.\d$/.test(pm[2])) {
        errors.push(`BAD_PARAM_${i + 1}_${parts[k]}`);
      } else {
        params[pm[1]] = Number.parseFloat(pm[2]);
      }
    }

    if (cmd === 'G00') {
      if (lastCmd === 'G00') errors.push(`DUP_G00_${i + 1}`);
      pos = { x: params.X ?? pos.x, y: params.Y ?? pos.y, z: params.Z ?? pos.z };
      if (pos.x === 0 && pos.y === 0 && pos.z === 0 && i === lines.length - 2) {
        errors.push('TRAILING_ORIGIN_G00');
      }
    } else if (cmd === 'T10') {
      cur = { start: { ...pos }, end: { ...pos }, segments: [] };
    } else if (cmd === 'T20') {
      if (cur) {
        cur.end = { ...pos };
        contours.push(cur);
        cur = null;
      }
    } else if (cmd === 'G01' || cmd === 'G02' || cmd === 'G03') {
      const next = { x: params.X ?? pos.x, y: params.Y ?? pos.y, z: params.Z ?? pos.z };
      if (cur) {
        cur.segments.push({
          type: cmd,
          from: { ...pos },
          to: { ...next },
          radius: params.R,
        });
      }
      pos = next;
    }
    lastCmd = cmd;
  }

  return { contours, errors };
}

function pointToSegDist2D(pt, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  if (l2 <= 1e-12) return Math.hypot(pt.x - a.x, pt.y - a.y);
  const t = Math.max(0, Math.min(1, ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / l2));
  return Math.hypot(pt.x - (a.x + t * dx), pt.y - (a.y + t * dy));
}

function segmentsCrossOrOverlap(a1, a2, b1, b2) {
  const rX = a2.x - a1.x;
  const rY = a2.y - a1.y;
  const sX = b2.x - b1.x;
  const sY = b2.y - b1.y;
  const lenA = Math.hypot(rX, rY);
  const lenB = Math.hypot(sX, sY);
  if (lenA <= 1e-6 || lenB <= 1e-6) return false;

  const denom = rX * sY - rY * sX;
  const sinAng = Math.abs(denom) / (lenA * lenB);

  if (sinAng < 1e-2) {
    const ux = rX / lenA;
    const uy = rY / lenA;
    const perp1 = Math.abs((b1.x - a1.x) * -uy + (b1.y - a1.y) * ux);
    const perp2 = Math.abs((b2.x - a1.x) * -uy + (b2.y - a1.y) * ux);
    const t1 = (b1.x - a1.x) * ux + (b1.y - a1.y) * uy;
    const t2 = (b2.x - a1.x) * ux + (b2.y - a1.y) * uy;
    const overlap = Math.min(lenA, Math.max(t1, t2)) - Math.max(0, Math.min(t1, t2));
    return Math.min(perp1, perp2) <= 0.35 && overlap > 0.3;
  }

  const qpx = b1.x - a1.x;
  const qpy = b1.y - a1.y;
  const t = (qpx * sY - qpy * sX) / denom;
  const u = (qpx * rY - qpy * rX) / denom;
  if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
    const dEndA = Math.min(t, 1 - t) * lenA;
    const dEndB = Math.min(u, 1 - u) * lenB;
    return dEndA > 0.25 && dEndB > 0.25;
  }

  const minDist = Math.min(
    pointToSegDist2D(a1, b1, b2),
    pointToSegDist2D(a2, b1, b2),
    pointToSegDist2D(b1, a1, a2),
    pointToSegDist2D(b2, a1, a2),
  );
  return minDist < 0.01 && Math.abs(lenA - lenB) < 0.2;
}

describe('Kiểm toán an toàn độc lập — Khóa hồi quy 6 lỗi (TDD)', () => {
  it('Lỗi #1 (391.CNC & 16617.CNC): 0 cắt đúp / giao cắt giữa các đoạn cầu nối trên cả 4 chế độ tôn thừa', () => {
    for (const filename of ['391.CNC', '16617.CNC']) {
      const { program, validation } = loadAdjustedFixture(filename);
      for (const remnantMode of [
        REMNANT_MODES.OFF,
        REMNANT_MODES.RECT_ONLY,
        REMNANT_MODES.CONTOUR_EXTEND,
        REMNANT_MODES.SMART,
      ]) {
        const opt = optimizeCuttingPath(program, {
          mode: OPTIMIZE_MODES.OPTIMAL,
          safeCutEnabled: true,
          holeCutMode: 'before',
          bridgeCutEnabled: true,
          microJointEnabled: false,
          remnantMode,
          precomputedValidation: validation,
          ...DEFAULT_WORKSHOP_OPTS,
        });

        expect(opt.bridges.length, `${filename} (${remnantMode}) vẫn phải nối được cầu hợp lệ`).toBeGreaterThan(0);

        const cncText = generateSeYoungCnc(opt.program);
        const reparsed = independentReadEmittedCnc(cncText);
        expect(reparsed.errors).toEqual([]);

        const bridgeSegs = [];
        opt.program.contours.forEach((mc, ci) => {
          const pc = reparsed.contours[ci];
          mc.segments.forEach((ms, si) => {
            if (ms.isBridge) {
              bridgeSegs.push({ ci, si, from: pc.segments[si].from, to: pc.segments[si].to });
            }
          });
        });

        let collisions = 0;
        for (let i = 0; i < bridgeSegs.length; i += 1) {
          for (let j = i + 1; j < bridgeSegs.length; j += 1) {
            if (
              segmentsCrossOrOverlap(
                bridgeSegs[i].from,
                bridgeSegs[i].to,
                bridgeSegs[j].from,
                bridgeSegs[j].to,
              )
            ) {
              collisions += 1;
            }
          }
        }
        expect(collisions, `${filename} (${remnantMode}) không được có cầu nối cắt đúp/giao nhau`).toBe(0);
      }
    }
  }, 20000);

  it('Lỗi #2 (An toàn đục mồi đường cắt đứt cuối tấm Bodor): khóa 0 -> 1204 khi yHigh > maxY, đối xứng yHigh -> yLow khi yLow < 0 && yHigh <= maxY', () => {
    const makeRip = (y1, y2) => ({
      id: 99,
      role: 'rip_cut',
      contour: {
        id: 99,
        startPoint: { x: 5000, y: y1, z: 0 },
        endPoint: { x: 5000, y: y2, z: 0 },
        segments: [{ type: 'G01', from: { x: 5000, y: y1, z: 0 }, to: { x: 5000, y: y2, z: 0 } }],
        isClosed: false,
      },
    });

    // 1. Trường hợp chuẩn xưởng: yLow=0, yHigh=1204 (> maxY=1200) -> dù đầu cắt ở Y=1195 vẫn BẮT BUỘC đục mồi ở Y=0 -> cắt lên Y=1204
    const ripOverTop = buildFullRipCutContour(makeRip(0, 1204), { x: 4990, y: 1195 }, 1200);
    expect(ripOverTop.startPoint.y).toBe(0);
    expect(ripOverTop.endPoint.y).toBe(1204);
    expect(ripOverTop.preserveDirection).toBe(true);

    // 2. Trường hợp đối xứng mở khóa clampYToZero: yLow=-3 (<0), yHigh=1199 (<= maxY=1200) -> dù đầu cắt ở Y=10 vẫn BẮT BUỘC đi từ Y=1199 -> Y=-3
    const ripUnderBottom = buildFullRipCutContour(makeRip(-3, 1199), { x: 4990, y: 10 }, 1200);
    expect(ripUnderBottom.startPoint.y).toBe(1199);
    expect(ripUnderBottom.endPoint.y).toBe(-3);
    expect(ripUnderBottom.preserveDirection).toBe(true);

    // 3. Trường hợp cả 2 đầu đều trong khổ [0, 1200]: tự do chọn đầu gần con trỏ nhất
    const ripInsideNearTop = buildFullRipCutContour(makeRip(0, 1200), { x: 4990, y: 1150 }, 1200);
    expect(ripInsideNearTop.startPoint.y).toBe(1200);
    expect(ripInsideNearTop.endPoint.y).toBe(0);

    const ripInsideNearBot = buildFullRipCutContour(makeRip(0, 1200), { x: 4990, y: 50 }, 1200);
    expect(ripInsideNearBot.startPoint.y).toBe(0);
    expect(ripInsideNearBot.endPoint.y).toBe(1200);
  });

  it('Lỗi #3 (279.CNC & 288.CNC): điểm đục mồi cầu dẫn vào chẻ xương (lead_in) sau làm tròn SeYoung cách phôi nguồn >= 0.5 mm', () => {
    for (const filename of ['279.CNC', '288.CNC']) {
      const { program, validation } = loadAdjustedFixture(filename);
      const opt = optimizeCuttingPath(program, {
        mode: OPTIMIZE_MODES.OPTIMAL,
        safeCutEnabled: true,
        holeCutMode: 'before',
        bridgeCutEnabled: true,
        microJointEnabled: false,
        remnantMode: REMNANT_MODES.SMART,
        precomputedValidation: validation,
        ...DEFAULT_WORKSHOP_OPTS,
      });

      const skelBridges = opt.bridges.filter((b) => b.bridgeKind === 'skeleton_split');
      expect(skelBridges.length, `${filename} vẫn phải giữ Cầu nối kiêm chẻ xương`).toBeGreaterThan(0);

      const cncText = generateSeYoungCnc(opt.program);
      const reparsed = independentReadEmittedCnc(cncText);
      expect(reparsed.errors).toEqual([]);

      const partById = new Map(validation.parts.map((p) => [p.id, p]));
      opt.program.contours.forEach((mc, ci) => {
        if (!mc.hasLeadInBridge) return;
        const pc = reparsed.contours[ci];
        const piercePt = pc.start;
        const matchedBridge = skelBridges.find(
          (b) => Math.hypot(b.from.x - piercePt.x, b.from.y - piercePt.y) < 0.2,
        );
        expect(matchedBridge).toBeDefined();
        const fromPart = partById.get(matchedBridge.fromPartId);
        expect(fromPart).toBeDefined();
        const exactDist = distancePointToContourExact(piercePt, fromPart.contour);
        expect(
          exactDist,
          `${filename} lead_in mồi (${piercePt.x}, ${piercePt.y}) cách phôi #${fromPart.id} phải >= 0.5 mm (thực tế ${exactDist.toFixed(3)} mm)`,
        ).toBeGreaterThanOrEqual(0.5 - 1e-6);
      });
    }
  });

  it(
    'Kiểm toán tổng thể 26 tệp thật (Auto-Pilot + Tệp gốc + Tôn thừa smart): 0 lỗi cú pháp, 0 đục mồi ngoài khổ [0..1200]',
    () => {
      for (const filename of ALL_26_FIXTURES) {
        const { program, validation } = loadAdjustedFixture(filename);
        const tier1Plan = computeTier1RemnantPlan(validation, {
          remnantMode: REMNANT_MODES.SMART,
          maxY: 1200,
          actualSheetWidthMm: 1205,
          edgeSeekOffsetY: 2,
          edgeSeekOffsetX: 2,
          overcutMm: 1,
          clampYToZero: true,
          clampXToZero: true,
          clearanceMm: 4,
          minShortMm: 100,
          minLongMm: 500,
          maxSegmentLengthMm: 3000,
        });
        const ap = autoPilotOptimizeSheet(program, {
          remnantMode: REMNANT_MODES.SMART,
          precomputedValidation: validation,
          ...DEFAULT_WORKSHOP_OPTS,
        });
        const cfg = ap.chosenConfig;
        const cmp = compareCuttingModes(program, {
          safeCutEnabled: cfg.safeCutEnabled,
          holeCutMode: cfg.holeCutMode,
          bridgeCutEnabled: cfg.bridgeCutEnabled,
          microJointEnabled: cfg.microJointEnabled,
          remnantMode: REMNANT_MODES.SMART,
          tier1Plan,
          ...DEFAULT_WORKSHOP_OPTS,
        });

        for (const [label, prog] of [
          ['optimized', cmp.optimized.program],
          ['original', cmp.original.program],
        ]) {
          const cncText = generateSeYoungCnc(prog);
          const reparsed = independentReadEmittedCnc(cncText);
          expect(reparsed.errors, `${filename} (${label}) lỗi cú pháp`).toEqual([]);
          expect(reparsed.contours.length).toBeGreaterThan(0);

          for (let ci = 0; ci < reparsed.contours.length; ci += 1) {
            const sp = reparsed.contours[ci].start;
            expect(sp.x, `${filename} (${label}) contour#${ci} X < 0`).toBeGreaterThanOrEqual(0);
            expect(sp.y, `${filename} (${label}) contour#${ci} Y < 0`).toBeGreaterThanOrEqual(0);
            expect(sp.y, `${filename} (${label}) contour#${ci} Y > 1200`).toBeLessThanOrEqual(
              1200 + 1e-6,
            );
          }
        }
        expect(validation.parts.length).toBeGreaterThan(0);
      }
    },
    45000,
  );

  it('Lỗi #4 & #6 (App.jsx): chọn Tệp gốc + tắt tôn thừa giữ nguyên Tệp gốc và làm mờ nút Tải đơn/.ZIP dù cờ Gap/Nối cầu cũ còn true', () => {
    const { parsed, validation } = loadAdjustedFixture('197.CNC');
    const sheetItem = {
      id: 'sheet-1',
      name: '197.CNC',
      parsed,
      validation,
    };
    const originalCnc = generateSeYoungCnc(parsed);
    const params = {
      ...DEFAULT_WORKSHOP_SETTINGS,
      safeCutEnabled: true,
      holeCutMode: 'before',
      bridgeCutEnabled: false,
      remnantMode: REMNANT_MODES.SMART,
    };

    // Trường hợp A: Tệp gốc + Tắt tôn thừa + còn lưu cờ Gap/Cắt nối cầu/overrides từ Auto-Pilot trước đó
    const ctxOriginalOff = {
      params,
      hasManualRipCutEdit: false,
      sheetConfigsById: {
        'sheet-1': {
          selectedMode: 'original',
          remnantMode: REMNANT_MODES.OFF,
          safeCutEnabled: true,
          holeCutMode: 'before',
          bridgeCutEnabled: true,
          microJointEnabled: true,
          autoPilotStatus: 'manual',
        },
      },
      microJointOverridesBySheet: { 'sheet-1': { 1: true } },
      customStartPointsBySheet: { 'sheet-1': { 1: { x: 10, y: 10 } } },
      customRemnantRectsBySheet: {},
    };

    const resOff = resolveSheetExportState(sheetItem, ctxOriginalOff);
    expect(resOff.outputCnc).toBe(originalCnc);
    expect(resOff.hasChanges).toBe(false);
    expect(computeCanDownloadBatch([sheetItem], sheetItem, resOff, ctxOriginalOff)).toBe(false);
    // Kể cả khi tấm không phải selectedSheet, nút Tải .ZIP vẫn phải mờ
    expect(computeCanDownloadBatch([sheetItem], null, null, ctxOriginalOff)).toBe(false);

    // Trường hợp B: Tệp gốc + Tôn thừa Thông minh -> xuất đúng Tệp gốc + tôn thừa (không tự biến thành Tối Ưu/nối cầu)
    const ctxOriginalSmart = {
      ...ctxOriginalOff,
      sheetConfigsById: {
        'sheet-1': {
          ...ctxOriginalOff.sheetConfigsById['sheet-1'],
          remnantMode: REMNANT_MODES.SMART,
        },
      },
    };
    const resSmart = resolveSheetExportState(sheetItem, ctxOriginalSmart);
    expect(resSmart.hasChanges).toBe(true);
    const hasBridgeInOriginalExport = resSmart.finalProgram.contours.some((c) =>
      c.segments.some((s) => s.isBridge),
    );
    expect(hasBridgeInOriginalExport).toBe(false);
    expect(computeCanDownloadBatch([sheetItem], sheetItem, resSmart, ctxOriginalSmart)).toBe(true);
  });
});

function pointToPolyEdgeDist2D(pt, poly) {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < poly.length; i += 1) {
    const d = pointToSegDist2D(pt, poly[i], poly[(i + 1) % poly.length]);
    if (d < best) best = d;
  }
  return best;
}

function segmentEntersPolygonInterior2D(a, b, poly, bounds, marginMm = 2.5) {
  const minX = Math.min(a.x, b.x);
  const maxX = Math.max(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxY = Math.max(a.y, b.y);
  if (maxX < bounds.minX || minX > bounds.maxX || maxY < bounds.minY || minY > bounds.maxY) {
    return false;
  }
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  if (len <= marginMm * 2) return false;
  const steps = Math.max(6, Math.ceil(len / 8));
  for (let k = 1; k < steps; k += 1) {
    const t = k / steps;
    if (Math.min(t, 1 - t) * len < marginMm) continue;
    const pt = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    if (pt.x < bounds.minX || pt.x > bounds.maxX || pt.y < bounds.minY || pt.y > bounds.maxY) {
      continue;
    }
    if (isPointInPolygon(pt, poly) && pointToPolyEdgeDist2D(pt, poly) > marginMm) {
      return true;
    }
  }
  return false;
}

function isExtraRole(role) {
  return role === 'remnant_cut' || role === 'remnant_split' || role === 'frame_relief';
}

function auditBackwardRapidCrossings(contours, validation) {
  const partGeos = new Map();
  for (const p of validation.parts || []) {
    if ((p.nestingLevel ?? 0) !== 0) continue;
    partGeos.set(p.id, {
      id: p.id,
      minX: p.bounds.minX,
      maxX: p.bounds.maxX,
      bounds: p.bounds,
      poly: sampleContourPoints(p.contour, 6),
    });
  }

  const cutIds = new Set();
  const splitSeen = new Map();
  const extraViolations = [];
  const crossColumnViolations = [];
  let cur = { x: 0, y: 0 };

  for (let i = 0; i < contours.length; i += 1) {
    const c = contours[i];
    const sp = c.startPoint;
    const dx = sp.x - cur.x;
    const prevWasExtra = i > 0 && isExtraRole(contours[i - 1].role);
    const currIsExtra = isExtraRole(c.role);

    if (i > 0 && dx < -10) {
      const hitCutParts = [];
      for (const pid of cutIds) {
        const pg = partGeos.get(pid);
        if (pg && segmentEntersPolygonInterior2D(cur, sp, pg.poly, pg.bounds, 2.5)) {
          hitCutParts.push(pid);
        }
      }

      if (currIsExtra && (hitCutParts.length > 0 || dx < -100)) {
        extraViolations.push({
          idx: i,
          role: c.role,
          from: { ...cur },
          to: { ...sp },
          dx,
          hitCutParts,
        });
      } else if (prevWasExtra && hitCutParts.length > 0) {
        extraViolations.push({
          idx: i,
          role: `after_${contours[i - 1].role}->${c.role}`,
          from: { ...cur },
          to: { ...sp },
          dx,
          hitCutParts,
        });
      }

      if (!currIsExtra && dx < -100 && hitCutParts.length > 0) {
        const currMinX = c.partMinX ?? sp.x;
        const earlierHits = hitCutParts.filter((pid) => {
          const pg = partGeos.get(pid);
          return pg && pg.minX < currMinX - 1 && pg.maxX < cur.x - 10;
        });
        if (earlierHits.length > 0) {
          crossColumnViolations.push({
            idx: i,
            role: c.role,
            from: { ...cur },
            to: { ...sp },
            dx,
            earlierHits,
          });
        }
      }
    }

    if (c.role === 'part') {
      if (c.isSplitChain) {
        const cnt = (splitSeen.get(c.partId) || 0) + 1;
        splitSeen.set(c.partId, cnt);
        if (cnt >= 2) cutIds.add(c.partId);
      } else if (Array.isArray(c.bridgedPartIds) && c.bridgedPartIds.length > 0) {
        for (const pid of c.bridgedPartIds) cutIds.add(pid);
      } else if (c.partId !== undefined) {
        cutIds.add(c.partId);
      }
    }
    cur = c.endPoint;
  }

  return { extraViolations, crossColumnViolations };
}

function segToSegDist2D(a1, a2, b1, b2) {
  const cross = (ax, ay, bx, by) => ax * by - ay * bx;
  const d1 = cross(b2.x - b1.x, b2.y - b1.y, a1.x - b1.x, a1.y - b1.y);
  const d2 = cross(b2.x - b1.x, b2.y - b1.y, a2.x - b1.x, a2.y - b1.y);
  const d3 = cross(a2.x - a1.x, a2.y - a1.y, b1.x - a1.x, b1.y - a1.y);
  const d4 = cross(a2.x - a1.x, a2.y - a1.y, b2.x - a1.x, b2.y - a1.y);
  if (
    ((d1 > 1e-6 && d2 < -1e-6) || (d1 < -1e-6 && d2 > 1e-6)) &&
    ((d3 > 1e-6 && d4 < -1e-6) || (d3 < -1e-6 && d4 > 1e-6))
  ) {
    return 0;
  }
  return Math.min(
    pointToSegDist2D(a1, b1, b2),
    pointToSegDist2D(a2, b1, b2),
    pointToSegDist2D(b1, a1, a2),
    pointToSegDist2D(b2, a1, a2),
  );
}

function minDistSegmentToPolygon2D(a, b, poly) {
  if (!poly || poly.length < 3) return Number.POSITIVE_INFINITY;
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  if (isPointInPolygon(a, poly) || isPointInPolygon(b, poly) || isPointInPolygon(mid, poly)) {
    return 0;
  }
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < poly.length; i += 1) {
    const d = segToSegDist2D(a, b, poly[i], poly[(i + 1) % poly.length]);
    if (d < best) best = d;
  }
  return best;
}

function measureMinParallelWallDist2D(contour, parts, scanBounds) {
  const p1 = contour.startPoint;
  const p2 = contour.endPoint;
  const isVert = Math.abs(p1.x - p2.x) <= 0.25;
  const isHoriz = Math.abs(p1.y - p2.y) <= 0.25;
  if (!isVert && !isHoriz) return Number.POSITIVE_INFINITY;

  const clampedEnd = {
    x: Math.max(scanBounds.minX, Math.min(scanBounds.maxX, p2.x)),
    y: Math.max(scanBounds.minY, Math.min(scanBounds.maxY, p2.y)),
  };
  const bodyLen = Math.hypot(clampedEnd.x - p1.x, clampedEnd.y - p1.y);
  if (bodyLen <= 16) return Number.POSITIVE_INFINITY;

  const polys = (parts || []).map((p) => sampleContourPoints(p.contour, 3));
  const isInternal = contour.reliefKind === 'heavy_pocket_internal';
  const steps = Math.max(6, Math.ceil(bodyLen / 5));
  let minDist = Number.POSITIVE_INFINITY;

  for (let k = 0; k <= steps; k += 1) {
    const f = k / steps;
    const dStart = bodyLen * f;
    const dEnd = bodyLen - dStart;
    if (dStart < 8 || (isInternal && dEnd < 8)) continue;
    const sx = p1.x + (clampedEnd.x - p1.x) * f;
    const sy = p1.y + (clampedEnd.y - p1.y) * f;

    for (const poly of polys) {
      for (let i = 0; i < poly.length; i += 1) {
        const a = poly[i];
        const b = poly[(i + 1) % poly.length];
        const ex = b.x - a.x;
        const ey = b.y - a.y;
        const elen = Math.hypot(ex, ey);
        if (elen <= 0.5) continue;
        if (isVert) {
          if (Math.abs(ex) / elen >= 0.45) continue;
          if ((a.y <= sy && b.y > sy) || (b.y <= sy && a.y > sy)) {
            const ix = a.x + ((sy - a.y) / ey) * ex;
            const d = Math.abs(ix - sx);
            if (d < minDist) minDist = d;
          }
        } else {
          if (Math.abs(ey) / elen >= 0.45) continue;
          if ((a.x <= sx && b.x > sx) || (b.x <= sx && a.x > sx)) {
            const iy = a.y + ((sx - a.x) / ex) * ey;
            const d = Math.abs(iy - sy);
            if (d < minDist) minDist = d;
          }
        }
      }
    }
  }

  return minDist;
}

function isAtOrOutsideSheetBoundary(pt, sb) {
  return (
    pt.x <= sb.minX + 0.1 ||
    pt.x >= sb.maxX - 0.1 ||
    pt.y <= sb.minY + 0.1 ||
    pt.y >= sb.maxY - 0.1
  );
}

function assertOutwardBoundaryLock(contour, sb, label) {
  const sp = contour.startPoint;
  const ep = contour.endPoint;
  const startAtBoundary = isAtOrOutsideSheetBoundary(sp, sb);
  const endAtBoundary = isAtOrOutsideSheetBoundary(ep, sb);

  // Mọi điểm đục mồi phải luôn nằm an toàn trong [minX..maxX] x [minY..maxY]
  expect(sp.x, `${label} startPoint.x ngoài khổ`).toBeGreaterThanOrEqual(sb.minX - 0.05);
  expect(sp.x, `${label} startPoint.x vượt ripCut`).toBeLessThanOrEqual(sb.maxX + 0.05);
  expect(sp.y, `${label} startPoint.y < 0`).toBeGreaterThanOrEqual(sb.minY - 0.05);
  expect(sp.y, `${label} startPoint.y > maxY`).toBeLessThanOrEqual(sb.maxY + 0.05);

  if (startAtBoundary || endAtBoundary) {
    expect(contour.preserveDirection, `${label} chạm biên phải khóa preserveDirection = true`).toBe(
      true,
    );
    if (startAtBoundary !== endAtBoundary) {
      expect(startAtBoundary, `${label} phải chẻ từ trong tấm ra biên (không bắt đầu ở biên)`).toBe(
        false,
      );
      expect(endAtBoundary, `${label} phải kết thúc ở phía biên`).toBe(true);
    }
  }
}

describe('TDD Lỗi #1 & Lỗi #2 — Điểm hạ tia gần gốc (0,0) & Lập lịch hàng đợi bình đẳng trục X (3 tệp mới + kiểm toán 26 tệp)', () => {
  it('Lỗi #1 (13944.CNC, 13946.CNC, 17518.CNC): điểm hạ tia đầu tiên phải bám gần gốc (0,0), không đánh đổi kéo sang mép phải phôi dài để nối cầu', () => {
    // 13944.CNC & 13946.CNC: trước sửa bay 1,139 mm và 1,935 mm -> sau sửa bắt buộc <= 180 mm
    for (const filename of ['13944.CNC', '13946.CNC']) {
      const { program, validation } = loadAdjustedFixture(filename);
      for (const bridgeCutEnabled of [false, true]) {
        const opt = optimizeCuttingPath(program, {
          mode: OPTIMIZE_MODES.OPTIMAL,
          safeCutEnabled: true,
          holeCutMode: 'before',
          bridgeCutEnabled,
          microJointEnabled: false,
          remnantMode: REMNANT_MODES.SMART,
          precomputedValidation: validation,
          ...DEFAULT_WORKSHOP_OPTS,
        });
        const first = opt.program.contours[0];
        const firstDist = Math.hypot(first.startPoint.x, first.startPoint.y);
        expect(first.role, `${filename} (bridge=${bridgeCutEnabled}) nét đầu phải là phôi`).toBe('part');
        expect(
          firstDist,
          `${filename} (bridge=${bridgeCutEnabled}) điểm mồi đầu (${first.startPoint.x}, ${first.startPoint.y}) cách (0,0) = ${firstDist.toFixed(1)} mm phải <= 180 mm`,
        ).toBeLessThanOrEqual(180);
      }
    }

    // 17518.CNC: hole='before' mở lỗ #1 gần gốc (<= 460 mm); hole='after' mở biên ngoài phôi đầu <= 120 mm kể cả khi bật cầu nối
    const f17518 = loadAdjustedFixture('17518.CNC');
    for (const bridgeCutEnabled of [false, true]) {
      const optBefore = optimizeCuttingPath(f17518.program, {
        mode: OPTIMIZE_MODES.OPTIMAL,
        safeCutEnabled: true,
        holeCutMode: 'before',
        bridgeCutEnabled,
        microJointEnabled: false,
        remnantMode: REMNANT_MODES.SMART,
        precomputedValidation: f17518.validation,
        ...DEFAULT_WORKSHOP_OPTS,
      });
      const firstBefore = optBefore.program.contours[0];
      expect(Math.hypot(firstBefore.startPoint.x, firstBefore.startPoint.y)).toBeLessThanOrEqual(460);

      const optAfter = optimizeCuttingPath(f17518.program, {
        mode: OPTIMIZE_MODES.OPTIMAL,
        safeCutEnabled: true,
        holeCutMode: 'after',
        bridgeCutEnabled,
        microJointEnabled: false,
        remnantMode: REMNANT_MODES.SMART,
        precomputedValidation: f17518.validation,
        ...DEFAULT_WORKSHOP_OPTS,
      });
      const firstAfter = optAfter.program.contours[0];
      expect(firstAfter.role).toBe('part');
      expect(Math.hypot(firstAfter.startPoint.x, firstAfter.startPoint.y)).toBeLessThanOrEqual(120);
    }
  });

  it('Lỗi #2 Ca 1 (17518.CNC): xẻ khung X=1190 cắt cuốn chiếu không lùi -880 mm; mảng tôn thừa rect-1 cắt ngay sau Phôi giữa #15 trước cụm phôi cuối', () => {
    const { program, validation } = loadAdjustedFixture('17518.CNC');
    for (const bridgeCutEnabled of [false, true]) {
      const opt = optimizeCuttingPath(program, {
        mode: OPTIMIZE_MODES.OPTIMAL,
        safeCutEnabled: true,
        holeCutMode: 'before',
        bridgeCutEnabled,
        microJointEnabled: false,
        remnantMode: REMNANT_MODES.SMART,
        precomputedValidation: validation,
        ...DEFAULT_WORKSHOP_OPTS,
      });
      const cs = opt.program.contours;
      const reliefIdx = cs.findIndex((c) => c.role === 'frame_relief');
      const part7Idx = cs.findIndex(
        (c) => c.role === 'part' && (c.partId === 7 || c.bridgedPartIds?.includes(7)),
      );
      const part15Idx = cs.findIndex(
        (c) => c.role === 'part' && (c.partId === 15 || c.bridgedPartIds?.includes(15)),
      );
      const part19Idx = cs.findIndex(
        (c) => c.role === 'part' && (c.partId === 19 || c.bridgedPartIds?.includes(19)),
      );
      const part16Idx = cs.findIndex(
        (c) => c.role === 'part' && (c.partId === 16 || c.bridgedPartIds?.includes(16)),
      );
      const rect1Idxs = cs
        .map((c, idx) => ({ c, idx }))
        .filter(
          ({ c }) =>
            c.role === 'remnant_cut' &&
            c.segments.some((s) => Math.min(s.from.x, s.to.x) >= 4100 && Math.max(s.from.x, s.to.x) <= 5570),
        )
        .map(({ idx }) => idx);

      expect(reliefIdx).toBeGreaterThanOrEqual(0);
      expect(reliefIdx, `17518 (br=${bridgeCutEnabled}) nhát xẻ X=1190 phải cắt trước khi đóng Phôi #7`).toBeLessThan(part7Idx);
      expect(rect1Idxs.length).toBeGreaterThanOrEqual(2);
      for (const rIdx of rect1Idxs) {
        expect(rIdx, `17518 (br=${bridgeCutEnabled}) rect-1 phải cắt sau Phôi giữa #15`).toBeGreaterThan(part15Idx);
        expect(rIdx, `17518 (br=${bridgeCutEnabled}) rect-1 phải cắt trước Phôi cuối #16`).toBeLessThan(part16Idx);
        expect(rIdx, `17518 (br=${bridgeCutEnabled}) rect-1 phải cắt trước cụm cuối #19`).toBeLessThan(part19Idx);
      }

      const audit = auditBackwardRapidCrossings(cs, validation);
      expect(audit.extraViolations).toEqual([]);
      expect(audit.crossColumnViolations).toEqual([]);
    }
  });

  it('Lỗi #2 Ca 2 (13946.CNC): cắt cuốn chiếu 3 nhát xẻ biên Trên (1450 -> 2900 -> 4350) tiến một chiều theo từng phôi, 0 quay lùi', () => {
    const { program, validation } = loadAdjustedFixture('13946.CNC');
    for (const bridgeCutEnabled of [false, true]) {
      const opt = optimizeCuttingPath(program, {
        mode: OPTIMIZE_MODES.OPTIMAL,
        safeCutEnabled: true,
        holeCutMode: 'before',
        bridgeCutEnabled,
        microJointEnabled: false,
        remnantMode: REMNANT_MODES.SMART,
        precomputedValidation: validation,
        ...DEFAULT_WORKSHOP_OPTS,
      });
      const cs = opt.program.contours;
      const reliefs = cs
        .map((c, idx) => ({ c, idx }))
        .filter(({ c }) => c.role === 'frame_relief');
      expect(reliefs).toHaveLength(3);
      // Thứ tự cắt của 3 nhát xẻ bắt buộc tăng dần theo X: 1450 < 2900 < 4350
      expect(reliefs[0].c.startPoint.x).toBeLessThan(reliefs[1].c.startPoint.x);
      expect(reliefs[1].c.startPoint.x).toBeLessThan(reliefs[2].c.startPoint.x);

      // Khi tắt nối cầu: cắt xen kẽ từng phôi Part1 -> 1450 -> Part2 -> 2900 -> Part3 -> 4350
      if (!bridgeCutEnabled) {
        const partIdxs = cs
          .map((c, idx) => ({ c, idx }))
          .filter(({ c }) => c.role === 'part')
          .map(({ idx }) => idx);
        expect(partIdxs).toHaveLength(3);
        expect(partIdxs[0]).toBeLessThan(reliefs[0].idx);
        expect(reliefs[0].idx).toBeLessThan(partIdxs[1]);
        expect(partIdxs[1]).toBeLessThan(reliefs[1].idx);
        expect(reliefs[1].idx).toBeLessThan(partIdxs[2]);
        expect(partIdxs[2]).toBeLessThan(reliefs[2].idx);
      }

      // 0 bước quay lùi dX < -50 mm trên toàn bộ 13946.CNC và không tải giảm mạnh (< 7500 mm)
      let cur = { x: 0, y: 0 };
      for (const c of cs) {
        expect(c.startPoint.x - cur.x).toBeGreaterThanOrEqual(-50);
        cur = c.endPoint;
      }
      expect(opt.fullMetrics.rapidDistance).toBeLessThan(7500);
    }
  });

  it('Lỗi #2 Ca 3 (13944.CNC): tách đường cắt tôn thừa dài theo cột tại nét chia dọc X=3256.2, tiến một chiều dọc X và không quay ngược', () => {
    const { program, validation } = loadAdjustedFixture('13944.CNC');
    for (const bridgeCutEnabled of [false, true]) {
      const opt = optimizeCuttingPath(program, {
        mode: OPTIMIZE_MODES.OPTIMAL,
        safeCutEnabled: true,
        holeCutMode: 'before',
        bridgeCutEnabled,
        microJointEnabled: false,
        remnantMode: REMNANT_MODES.SMART,
        precomputedValidation: validation,
        ...DEFAULT_WORKSHOP_OPTS,
      });
      const cs = opt.program.contours;
      const splitIdx = cs.findIndex((c) => c.role === 'remnant_split');
      expect(splitIdx).toBeGreaterThanOrEqual(0);

      // Mọi đoạn cắt tôn thừa ngang đều đã tách theo cột tại 3256.2 và cắt tiến +X (start.x <= end.x)
      const remCuts = cs.filter((c) => c.role === 'remnant_cut');
      expect(remCuts.length).toBeGreaterThanOrEqual(3);
      for (const rc of remCuts) {
        const spanX = Math.abs(rc.endPoint.x - rc.startPoint.x);
        if (spanX > 50) {
          expect(rc.endPoint.x, 'Đoạn tôn thừa ngang phải cắt tiến Trái -> Phải').toBeGreaterThan(
            rc.startPoint.x,
          );
          expect(spanX, 'Không còn polyline tôn thừa nguyên khối > 3000 mm chưa tách').toBeLessThanOrEqual(
            2100,
          );
        }
      }

      // Nét chia dọc X=3256.2 phải cắt trước phôi cuối cùng cột 3 (Part #6)
      const part6Idx = cs.findIndex(
        (c) => c.role === 'part' && (c.partId === 6 || c.bridgedPartIds?.includes(6)),
      );
      expect(splitIdx).toBeLessThan(part6Idx);

      // Không còn bay ngược về 1318 rồi bay +3846 mm về đường cắt đứt
      const rip = cs[cs.length - 1];
      const beforeRip = cs[cs.length - 2];
      expect(rip.role).toBe('rip_cut');
      expect(Math.abs(rip.startPoint.x - beforeRip.endPoint.x)).toBeLessThan(1500);

      const audit = auditBackwardRapidCrossings(cs, validation);
      expect(audit.extraViolations).toEqual([]);
      expect(audit.crossColumnViolations).toEqual([]);
    }
  });

  it('Khóa bảo toàn customStartPoints & Gap giữ phôi trong scheduleSynchronizedCycle / hậu tinh chỉnh', () => {
    const { program, validation } = loadAdjustedFixture('13946.CNC');
    const customPt = { x: 1850, y: 1139.4 };
    const optCustom = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.OPTIMAL,
      safeCutEnabled: true,
      holeCutMode: 'before',
      bridgeCutEnabled: true,
      microJointEnabled: false,
      customStartPoints: { 1: customPt },
      remnantMode: REMNANT_MODES.SMART,
      precomputedValidation: validation,
      ...DEFAULT_WORKSHOP_OPTS,
    });
    const part1 = optCustom.program.contours.find((c) => c.role === 'part' && c.partId === 1);
    expect(part1?.hasCustomStart).toBe(true);
    expect(part1.startPoint.x).toBeGreaterThan(1500);

    // Phôi bật Gap giữ phôi (microJointOverrides) không bị hậu tinh chỉnh làm mất Gap
    const optGap = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.OPTIMAL,
      safeCutEnabled: true,
      holeCutMode: 'before',
      bridgeCutEnabled: true,
      microJointEnabled: false,
      microJointOverrides: { 2: true },
      remnantMode: REMNANT_MODES.SMART,
      precomputedValidation: validation,
      ...DEFAULT_WORKSHOP_OPTS,
    });
    const part2 = optGap.program.contours.find((c) => c.role === 'part' && c.partId === 2);
    expect(part2?.hasMicroJoint).toBe(true);
    expect(optGap.bridges.some((b) => b.fromPartId === 2 || b.toPartId === 2)).toBe(false);
  });

  it(
    'Kiểm toán tự động toàn bộ 26 tệp mẫu khi bật Cắt An Toàn (cả bật/tắt Cắt nối cầu): 0 quay lùi băng ngang phôi đã cắt, 0 cướp điểm mồi đầu xa gốc, 0 đục mồi ngoài khổ, tôn thừa >= 1.0 mm, vách song song >= 20 mm, khóa hướng ra 4 biên',
    () => {
      const originMaxExtra =
        CNC_GUARDRAILS.FIRST_PIERCE_ORIGIN_GUARD?.MAX_EXTRA_DIST_FROM_ORIGIN_MM ?? 180;
      for (const filename of ALL_26_FIXTURES) {
        const { program, validation } = loadAdjustedFixture(filename);
        const level0Parts = validation.parts.filter((p) => (p.nestingLevel ?? 0) === 0);
        const minPartX = Math.min(...level0Parts.map((p) => p.bounds.minX));
        let minFirstStageOriginDist = Number.POSITIVE_INFINITY;
        for (const p of level0Parts) {
          if (p.bounds.minX <= minPartX + 0.2) {
            const c0 = findBestCleanStartOnContour(p.contour, { x: 0, y: 0 });
            if (c0 && c0.distance < minFirstStageOriginDist) {
              minFirstStageOriginDist = c0.distance;
            }
          }
        }

        for (const bridgeCutEnabled of [false, true]) {
          const opt = optimizeCuttingPath(program, {
            mode: OPTIMIZE_MODES.OPTIMAL,
            safeCutEnabled: true,
            holeCutMode: 'before',
            bridgeCutEnabled,
            microJointEnabled: false,
            remnantMode: REMNANT_MODES.SMART,
            precomputedValidation: validation,
            ...DEFAULT_WORKSHOP_OPTS,
          });
          const cs = opt.program.contours;
          const scanBounds = opt.remnantPlan?.scanBounds ?? {
            minX: 0,
            maxX: validation.ripCut?.contour.startPoint.x ?? 6100,
            minY: 0,
            maxY: 1200,
          };

          // 1. Khóa Lỗi #1: bảo vệ điểm hạ tia đầu tiên gần gốc (0,0) (kể cả nhánh reverseRemnantTask)
          const first = cs[0];
          const firstDist = Math.hypot(first.startPoint.x, first.startPoint.y);
          if (first.role === 'part') {
            let refMinOriginDist = minFirstStageOriginDist;
            if ((first.nestingLevel ?? 0) > 0) {
              const origFirst = validation.parts.find((p) => p.id === first.partId);
              const cSelf = origFirst
                ? findBestCleanStartOnContour(origFirst.contour, { x: 0, y: 0 })
                : null;
              if (cSelf) refMinOriginDist = cSelf.distance;
            }
            expect(
              firstDist,
              `${filename} (br=${bridgeCutEnabled}) phôi đầu cách gốc ${firstDist.toFixed(1)} mm > ${(refMinOriginDist + originMaxExtra + 5).toFixed(1)} mm`,
            ).toBeLessThanOrEqual(refMinOriginDist + originMaxExtra + 5);
          } else if (isExtraRole(first.role)) {
            expect(
              firstDist,
              `${filename} (br=${bridgeCutEnabled}) ${first.role} cướp điểm mồi đầu xa gốc (${firstDist.toFixed(1)} mm)`,
            ).toBeLessThanOrEqual(minFirstStageOriginDist + originMaxExtra + 5);
          }

          // 2. Khóa Lỗi #2: 0 quay lùi không tải băng ngang phôi đã cắt xong
          const audit = auditBackwardRapidCrossings(cs, validation);
          expect(
            audit.extraViolations,
            `${filename} (br=${bridgeCutEnabled}) vi phạm quay lùi tôn thừa/xẻ khung`,
          ).toEqual([]);
          expect(
            audit.crossColumnViolations,
            `${filename} (br=${bridgeCutEnabled}) vi phạm quay lùi băng ngang cột phôi đã cắt`,
          ).toEqual([]);

          // 3. Khóa rào chắn bất biến: 0 đục mồi ngoài [0..maxX] x [0..1200], X_min phôi không giảm, RipCut 0 -> 1204
          for (const c of cs) {
            expect(c.startPoint.x, `${filename} X < 0`).toBeGreaterThanOrEqual(-0.05);
            expect(c.startPoint.x, `${filename} X > ripCut`).toBeLessThanOrEqual(
              scanBounds.maxX + 0.05,
            );
            expect(c.startPoint.y, `${filename} Y < 0`).toBeGreaterThanOrEqual(-0.05);
            expect(c.startPoint.y, `${filename} Y > 1200`).toBeLessThanOrEqual(1200.05);
          }

          // 4. Kiểm định mọi đường xẻ khung: hướng cắt từ trong ra biên, tôn thừa >= 1.0 mm, vách song song >= 20 mm
          const keepPolys = opt.remnantPlan?.keepOuterPolygons || [];
          for (const rc of opt.remnantPlan?.reliefContours || []) {
            assertOutwardBoundaryLock(
              rc,
              scanBounds,
              `${filename} (br=${bridgeCutEnabled}) relief ${rc.reliefKind}`,
            );
            for (const kp of keepPolys) {
              const dRem = minDistSegmentToPolygon2D(rc.startPoint, rc.endPoint, kp.points);
              expect(
                dRem,
                `${filename} (br=${bridgeCutEnabled}) relief cách tôn thừa ${kp.id} = ${dRem.toFixed(2)} mm < 1.0 mm`,
              ).toBeGreaterThanOrEqual(1.0 - 0.05);
            }
            if (rc.reliefKind !== 'top_narrow_strip') {
              const minPar = measureMinParallelWallDist2D(rc, validation.parts, scanBounds);
              expect(
                minPar,
                `${filename} (br=${bridgeCutEnabled}) relief ${rc.reliefKind} cách vách song song ${minPar.toFixed(1)} mm < 20 mm`,
              ).toBeGreaterThanOrEqual(19.9);
            }
          }

          const partsOnly = cs.filter((c) => c.role === 'part');
          for (let k = 1; k < partsOnly.length; k += 1) {
            expect(partsOnly[k].partMinX).toBeGreaterThanOrEqual(partsOnly[k - 1].partMinX - 0.15);
          }
          const rip = cs[cs.length - 1];
          expect(rip.role).toBe('rip_cut');
          expect(rip.startPoint.y).toBeCloseTo(0, 1);
          expect(rip.endPoint.y).toBeCloseTo(1204, 1);
        }
      }
    },
    65000,
  );
});

describe('TDD Nâng cấp xẻ khung theo diện tích (17561.CNC), khóa hướng ra 4 biên & rút gọn giao diện 2 nút', () => {
  it('TDD-1 (17561.CNC — tắt Cắt nối cầu): phát hiện và xẻ đủ cả 3 mảng phế liệu lớn, không phạm phôi/tôn thừa, 0 quay lùi', () => {
    const { program, validation } = loadAdjustedFixture('17561.CNC');
    const opt = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.OPTIMAL,
      safeCutEnabled: true,
      holeCutMode: 'before',
      bridgeCutEnabled: false,
      microJointEnabled: false,
      remnantMode: REMNANT_MODES.SMART,
      precomputedValidation: validation,
      ...DEFAULT_WORKSHOP_OPTS,
    });

    const reliefs = opt.remnantPlan?.reliefContours || [];
    const scanBounds = opt.remnantPlan.scanBounds;
    expect(reliefs, '17561.CNC (tắt nối cầu) phải có đúng 3 nhát xẻ khung').toHaveLength(3);

    // 1. Tam giác góc trên-trái sát biên X=0 (kẹp giữa Phôi #1 và tôn thừa rect-2) — cắt quá biên Trái tới X=-5.0
    const leftCut = reliefs.find((c) => c.reliefKind === 'heavy_pocket_left');
    expect(leftCut, 'Phải xẻ tam giác góc trên-trái sát biên X=0').toBeDefined();
    expect(leftCut.preserveDirection).toBe(true);
    expect(leftCut.startPoint.x).toBeGreaterThan(200);
    expect(leftCut.endPoint.x).toBe(-5.0);
    expect(leftCut.startPoint.y).toBeGreaterThanOrEqual(600);
    expect(leftCut.startPoint.y).toBeLessThanOrEqual(1045);

    // 2. Tam giác ngược giữa Phôi 1-2 phía trên tôn thừa rect-1
    const midCut = reliefs.find(
      (c) =>
        c.reliefKind === 'heavy_pocket_internal' &&
        c.startPoint.x >= 1400 &&
        c.startPoint.x <= 2150,
    );
    expect(midCut, 'Phải xẻ tam giác ngược giữa Phôi 1-2 phía trên rect-1').toBeDefined();

    // 3. Khoang trống phải giữa Phôi 3 - phôi thang (#5) - phôi chữ nhật (#4)
    const rightCut = reliefs.find(
      (c) =>
        c.reliefKind === 'heavy_pocket_internal' &&
        c.startPoint.x >= 4350 &&
        c.startPoint.x <= 5600,
    );
    expect(rightCut, 'Phải xẻ khoang trống phải khi tắt Cắt nối cầu').toBeDefined();

    // Kiểm định an toàn hình học & lịch cắt
    expect(checkContoursIntrudeParts(reliefs, validation.parts)).toEqual([]);
    const keepPolys = opt.remnantPlan.keepOuterPolygons || [];
    for (const rc of reliefs) {
      assertOutwardBoundaryLock(rc, scanBounds, `17561 tắt nối cầu ${rc.reliefKind}`);
      for (const kp of keepPolys) {
        expect(minDistSegmentToPolygon2D(rc.startPoint, rc.endPoint, kp.points)).toBeGreaterThanOrEqual(
          1.0 - 0.05,
        );
      }
      expect(measureMinParallelWallDist2D(rc, validation.parts, scanBounds)).toBeGreaterThanOrEqual(
        19.9,
      );
    }

    const cncText = generateSeYoungCnc(opt.program);
    const reparsed = independentReadEmittedCnc(cncText);
    expect(reparsed.errors).toEqual([]);

    const audit = auditBackwardRapidCrossings(opt.program.contours, validation);
    expect(audit.extraViolations).toEqual([]);
    expect(audit.crossColumnViolations).toEqual([]);
  });

  it('TDD-2 (17561.CNC — bật Cắt nối cầu): khoang phải dùng 1 Cầu nối kiêm chẻ xương (<= 300 mm), 2 mảng còn lại vẫn xẻ độc lập nhất quán', () => {
    const { program, validation } = loadAdjustedFixture('17561.CNC');
    const opt = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.OPTIMAL,
      safeCutEnabled: true,
      holeCutMode: 'before',
      bridgeCutEnabled: true,
      microJointEnabled: false,
      remnantMode: REMNANT_MODES.SMART,
      precomputedValidation: validation,
      ...DEFAULT_WORKSHOP_OPTS,
    });

    const skelBridges = opt.bridges.filter((b) => b.bridgeKind === 'skeleton_split');
    expect(skelBridges.length, 'Khoang phải phải được xử lý bằng Cầu nối kiêm chẻ xương').toBe(1);
    expect(skelBridges[0].length).toBeGreaterThan(0);
    expect(skelBridges[0].length).toBeLessThanOrEqual(300);

    const reliefs = opt.remnantPlan?.reliefContours || [];
    expect(
      reliefs,
      'Khi khoang phải đã nối cầu chẻ xương, 2 mảng còn lại vẫn phải có đúng 2 nhát xẻ',
    ).toHaveLength(2);
    expect(reliefs.some((c) => c.reliefKind === 'heavy_pocket_left')).toBe(true);
    expect(
      reliefs.some(
        (c) =>
          c.reliefKind === 'heavy_pocket_internal' &&
          c.startPoint.x >= 1400 &&
          c.startPoint.x <= 2150,
      ),
    ).toBe(true);
    // Không xẻ trùng lại khoang phải đã có cầu nối chẻ xương
    expect(
      reliefs.some(
        (c) =>
          c.reliefKind === 'heavy_pocket_internal' &&
          c.startPoint.x >= 4350 &&
          c.startPoint.x <= 5600,
      ),
    ).toBe(false);

    const scanBounds = opt.remnantPlan.scanBounds;
    for (const rc of reliefs) {
      assertOutwardBoundaryLock(rc, scanBounds, `17561 bật nối cầu ${rc.reliefKind}`);
    }

    const audit = auditBackwardRapidCrossings(opt.program.contours, validation);
    expect(audit.extraViolations).toEqual([]);
    expect(audit.crossColumnViolations).toEqual([]);
  });

  it('TDD-3 (Khóa cứng hướng cắt mọi đường chẻ ra 4 biên X=0, Y=0, Y=maxY, X=ripCut + ca 2 đầu sát biên & mở khóa X/Y < 0)', () => {
    expect(typeof coreApi.enforceOutwardBoundaryDirection).toBe('function');
    const sb = {
      minX: 0,
      maxX: 5000,
      minY: 0,
      maxY: 1200,
      actualXMin: -3,
      actualYMin: -3,
      actualYMax: 1204,
    };
    const makeLine = (p1, p2, preserveDirection = false) => ({
      role: 'frame_relief',
      startPoint: { x: p1.x, y: p1.y, z: 0 },
      endPoint: { x: p2.x, y: p2.y, z: 0 },
      segments: [{ type: 'G01', from: { x: p1.x, y: p1.y, z: 0 }, to: { x: p2.x, y: p2.y, z: 0 } }],
      preserveDirection,
    });

    // 1. Biên Trái (X=0 hoặc X=-3): đảo nếu đi từ ngoài vào trong
    const leftRev = coreApi.enforceOutwardBoundaryDirection(
      makeLine({ x: -3, y: 900 }, { x: 330, y: 900 }),
      sb,
    );
    expect(leftRev.preserveDirection).toBe(true);
    expect(leftRev.startPoint.x).toBe(330);
    expect(leftRev.endPoint.x).toBe(-3);

    // 2. Biên Dưới (Y=0 hoặc Y=-3): đảo nếu đi từ ngoài vào trong
    const botRev = coreApi.enforceOutwardBoundaryDirection(
      makeLine({ x: 800, y: -3 }, { x: 800, y: 350 }),
      sb,
    );
    expect(botRev.preserveDirection).toBe(true);
    expect(botRev.startPoint.y).toBe(350);
    expect(botRev.endPoint.y).toBe(-3);

    // 3. Biên Trên (Y=maxY hoặc actualYMax=1204): đảo nếu đi từ trên xuống trong
    const topRev = coreApi.enforceOutwardBoundaryDirection(
      makeLine({ x: 1200, y: 1204 }, { x: 1200, y: 800 }),
      sb,
    );
    expect(topRev.preserveDirection).toBe(true);
    expect(topRev.startPoint.y).toBe(800);
    expect(topRev.endPoint.y).toBe(1204);

    // 4. Biên Phải (X=ripCut): đảo nếu đi từ đường cắt đứt vào trong
    const rightRev = coreApi.enforceOutwardBoundaryDirection(
      makeLine({ x: 5000, y: 600 }, { x: 4600, y: 600 }),
      sb,
    );
    expect(rightRev.preserveDirection).toBe(true);
    expect(rightRev.startPoint.x).toBe(4600);
    expect(rightRev.endPoint.x).toBe(5000);

    // 5. Ca 2 đầu đều sát biên (một đầu ở 0, một đầu vượt biên 1204): điểm mồi bắt buộc nằm an toàn trong [0..1200]
    const bothOneOver = coreApi.enforceOutwardBoundaryDirection(
      makeLine({ x: 2000, y: 1204 }, { x: 2000, y: 0 }),
      sb,
    );
    expect(bothOneOver.preserveDirection).toBe(true);
    expect(bothOneOver.startPoint.y).toBe(0);
    expect(bothOneOver.endPoint.y).toBe(1204);

    // 6. Ca 2 đầu đều vượt ngoài khổ (-3 và 1204): điểm mồi bắt buộc lùi vào trong [0..1200]
    const bothOver = coreApi.enforceOutwardBoundaryDirection(
      makeLine({ x: 2000, y: -3 }, { x: 2000, y: 1204 }),
      sb,
    );
    expect(bothOver.preserveDirection).toBe(true);
    expect(bothOver.startPoint.y).toBeGreaterThanOrEqual(0);
    expect(bothOver.startPoint.y).toBeLessThanOrEqual(1200);

    // 7. Thực tế trên 17561.CNC khi mở khóa clampXToZero=false:
    //    nhát góc trên-trái vẫn đục mồi trong tấm (~333.6) và chẻ ra X=-5.0, không đục mồi ở X < 0!
    const f17561 = loadAdjustedFixture('17561.CNC');
    const remUnlockedX = computeRemnantPlan(f17561.validation, {
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
      actualSheetWidthMm: 1205,
      edgeSeekOffsetY: 2,
      edgeSeekOffsetX: 2,
      overcutMm: 1,
      clampYToZero: false,
      clampXToZero: false,
    });
    const leftUnlocked = remUnlockedX.reliefContours.find((c) => c.reliefKind === 'heavy_pocket_left');
    expect(leftUnlocked).toBeDefined();
    expect(leftUnlocked.preserveDirection).toBe(true);
    expect(leftUnlocked.startPoint.x).toBeGreaterThan(200);
    expect(leftUnlocked.endPoint.x).toBeCloseTo(-5.0, 1);
    assertOutwardBoundaryLock(leftUnlocked, remUnlockedX.scanBounds, '17561 clampX=false');
  });

  it('TDD-4 (Rút gọn giao diện tôn thừa 2 nút Thông minh | Tắt, thuần Việt không "/" "_" và không dùng "băm xương", giữ đủ 4 chế độ lõi)', () => {
    const opts = ParametersPanelMod.REMNANT_MODE_OPTIONS;
    expect(Array.isArray(opts), 'ParametersPanel.jsx phải export REMNANT_MODE_OPTIONS').toBe(true);
    expect(opts.map((o) => o.id)).toEqual([REMNANT_MODES.SMART, REMNANT_MODES.OFF]);
    expect(opts.map((o) => o.shortLabel)).toEqual(['Thông minh', 'Tắt']);

    for (const o of opts) {
      expect(o.shortLabel).not.toMatch(/[/_]/);
      expect(o.hint).not.toMatch(/[/_]/);
      expect(o.shortLabel.toLowerCase()).not.toContain('băm xương');
      expect(o.hint.toLowerCase()).not.toContain('băm xương');
    }

    const paramsSrc = readFileSync(
      resolve(process.cwd(), 'src/components/ParametersPanel.jsx'),
      'utf8',
    );
    const canvasSrc = readFileSync(
      resolve(process.cwd(), 'src/components/CadCanvasPanel.jsx'),
      'utf8',
    );
    expect(paramsSrc.toLowerCase()).not.toContain('băm xương');
    expect(canvasSrc.toLowerCase()).not.toContain('băm xương');
    expect(canvasSrc).not.toContain('Trái/Dưới');
    expect(paramsSrc).not.toContain('Khoanh chữ nhật');
    expect(paramsSrc).not.toContain('Khoanh bám biên');

    // Mã lõi vẫn tương thích 100% cả 4 chế độ cũ
    const { validation } = loadAdjustedFixture('17561.CNC');
    for (const mode of [
      REMNANT_MODES.OFF,
      REMNANT_MODES.RECT_ONLY,
      REMNANT_MODES.CONTOUR_EXTEND,
      REMNANT_MODES.SMART,
    ]) {
      const plan = computeRemnantPlan(validation, { remnantMode: mode, maxY: 1200 });
      expect(plan.effectiveMode).toBe(mode);
    }
  });
});

describe('TDD 1343.CNC (nét bán kính trong lỗ tyren), nón chụp xẻ bán kính, hồi quy 290/392 & UI đầu trang', () => {
  it('1343.CNC: đếm đúng 4 chi tiết, 0 phôi Cấp 2, không tự bật Gap giữ phôi, giữ nguyên 100% 2 nét bán kính 6.5 mm và cắt trước lỗ bao', () => {
    const { program, validation } = loadAdjustedFixture('1343.CNC');

    expect(validation.parts, '1343.CNC phải đếm đúng 4 chi tiết thật').toHaveLength(4);
    expect(validation.nestedParts, 'Nét bán kính trong lỗ tyren không được đếm thành phôi Cấp 2').toHaveLength(0);
    expect(validation.holes, '1343.CNC phải giữ nguyên 13 lỗ tyren').toHaveLength(13);
    expect(validation.dividers, '2 nét bán kính (#4, #6) phải được phân loại nội bộ an toàn').toHaveLength(2);
    expect(validation.camductErrors, '1343.CNC không bị báo lỗi đỏ giả').toHaveLength(0);

    // Không tự động bật Gap giữ phôi
    expect(detectSmallPartIds(validation.parts).size).toBe(0);
    expect(detectSmallPartIds(validation.classifiedContours).size).toBe(0);

    const ap = autoPilotOptimizeSheet(program, {
      remnantMode: REMNANT_MODES.SMART,
      precomputedValidation: validation,
      ...DEFAULT_WORKSHOP_OPTS,
    });
    expect(ap.chosenConfig.microJointEnabled, 'Auto-Pilot không được tự bật Gap giữ phôi trên 1343.CNC').toBe(
      false,
    );

    // Bảo toàn 100% cả 2 nét thẳng bán kính dài 6.5 mm trong file .CNC xuất ra ở cả 2 chế độ cắt lỗ
    for (const holeCutMode of ['before', 'after']) {
      const opt = optimizeCuttingPath(program, {
        mode: OPTIMIZE_MODES.OPTIMAL,
        safeCutEnabled: true,
        holeCutMode,
        bridgeCutEnabled: true,
        microJointEnabled: false,
        remnantMode: REMNANT_MODES.SMART,
        precomputedValidation: validation,
        ...DEFAULT_WORKSHOP_OPTS,
      });

      expect(opt.microJoints).toHaveLength(0);

      const cs = opt.program.contours;
      // Nét #4 phải cắt trước lỗ #5; nét #6 phải cắt trước lỗ #7
      const idx4 = cs.findIndex((c) => c.partId === 4);
      const idx5 = cs.findIndex((c) => c.partId === 5);
      const idx6 = cs.findIndex((c) => c.partId === 6);
      const idx7 = cs.findIndex((c) => c.partId === 7);
      expect(idx4).toBeGreaterThanOrEqual(0);
      expect(idx5).toBeGreaterThanOrEqual(0);
      expect(idx6).toBeGreaterThanOrEqual(0);
      expect(idx7).toBeGreaterThanOrEqual(0);
      expect(idx4, `holeCutMode=${holeCutMode}: nét bán kính #4 phải cắt trước lỗ tyren #5`).toBeLessThan(
        idx5,
      );
      expect(idx6, `holeCutMode=${holeCutMode}: nét bán kính #6 phải cắt trước lỗ tyren #7`).toBeLessThan(
        idx7,
      );

      // Kiểm tra trực tiếp trong G-code xuất ra: giữ nguyên đủ 2 đoạn thẳng G01 dài đúng 6.5 mm (không bị chèn khe 0.8 mm)
      const cncText = generateSeYoungCnc(opt.program);
      const reparsed = independentReadEmittedCnc(cncText);
      expect(reparsed.errors).toEqual([]);

      const hasRadiusCutAt = (xTarget) =>
        reparsed.contours.some((c) => {
          if (c.segments.length !== 1 || c.segments[0].type !== 'G01') return false;
          const s = c.segments[0];
          const sameX = Math.abs(s.from.x - xTarget) < 0.15 && Math.abs(s.to.x - xTarget) < 0.15;
          const minY = Math.min(s.from.y, s.to.y);
          const maxY = Math.max(s.from.y, s.to.y);
          return sameX && Math.abs(minY - 949.5) < 0.15 && Math.abs(maxY - 956.0) < 0.15;
        });

      expect(hasRadiusCutAt(1361.0), `Thiếu hoặc sai chiều dài nét bán kính X=1361.0 (${holeCutMode})`).toBe(
        true,
      );
      expect(hasRadiusCutAt(461.0), `Thiếu hoặc sai chiều dài nét bán kính X=461.0 (${holeCutMode})`).toBe(
        true,
      );
    }
  });

  it('Bảo toàn chi tiết tròn xẻ dọc bán kính vào tâm (gò nón chụp): đếm đúng 1 chi tiết, không bật Gap giữ phôi, cắt nét bán kính trước biên tròn', () => {
    // 2 phôi tròn gò nón chụp:
    // - Phôi 1: tâm (250, 250), R = 150 mm, xẻ bán kính thẳng đứng từ (250, 100) vào tâm (250, 250)
    // - Phôi 2: tâm (700, 250), R = 150 mm, xẻ bán kính chéo 45° từ biên (806.1, 356.1) vào tâm (700, 250)
    const coneCapCnc = [
      // Nét xẻ bán kính đứng trong phôi tròn #1
      'N00 G00 X250.0 Y100.0 Z0.0',
      'N01 T01',
      'N02 T10',
      'N03 G01 X250.0 Y250.0 Z0.0',
      'N04 T20',
      'N05 T02',
      // Biên tròn phôi #1 (tâm 250, 250; R = 150)
      'N06 G00 X250.0 Y100.0 Z0.0',
      'N07 T01',
      'N08 T10',
      'N09 G03 X400.0 Y250.0 R150.0',
      'N10 G03 X250.0 Y400.0 R150.0',
      'N11 G03 X100.0 Y250.0 R150.0',
      'N12 G03 X250.0 Y100.0 R150.0',
      'N13 T20',
      'N14 T02',
      // Nét xẻ bán kính chéo 45° trong phôi tròn #2
      'N15 G00 X806.1 Y356.1 Z0.0',
      'N16 T01',
      'N17 T10',
      'N18 G01 X700.0 Y250.0 Z0.0',
      'N19 T20',
      'N20 T02',
      // Biên tròn phôi #2 (tâm 700, 250; R = 150)
      'N21 G00 X700.0 Y100.0 Z0.0',
      'N22 T01',
      'N23 T10',
      'N24 G03 X850.0 Y250.0 R150.0',
      'N25 G03 X700.0 Y400.0 R150.0',
      'N26 G03 X550.0 Y250.0 R150.0',
      'N27 G03 X700.0 Y100.0 R150.0',
      'N28 T20',
      'N29 T02',
      // Đường cắt đứt cuối tấm
      'N30 G00 X900.0 Y0.0 Z0.0',
      'N31 T01',
      'N32 T10',
      'N33 G01 X900.0 Y1200.0 Z0.0',
      'N34 T20',
      'N35 T02',
      'N36 M03',
    ].join('\r\n');

    const parsed = parseSeYoungCnc(coneCapCnc);
    const val = validateSheet(parsed, { maxY: 1200, excludeRipCutFromYCheck: true });

    expect(val.parts, '2 phôi tròn nón chụp phải đếm đúng 2 chi tiết').toHaveLength(2);
    expect(val.nestedParts).toHaveLength(0);
    expect(val.dividers, 'Cả 2 nét xẻ bán kính vào tâm phải là đường xẻ nội bộ').toHaveLength(2);
    expect(val.camductErrors, 'Phôi tròn xẻ bán kính vào tâm không bị báo lỗi CAMduct').toHaveLength(0);
    expect(detectSmallPartIds(val.parts).size).toBe(0);

    for (const holeCutMode of ['before', 'after']) {
      const opt = optimizeCuttingPath(parsed, {
        mode: OPTIMIZE_MODES.OPTIMAL,
        safeCutEnabled: true,
        holeCutMode,
        bridgeCutEnabled: false,
        microJointEnabled: false,
        remnantMode: REMNANT_MODES.OFF,
        precomputedValidation: val,
      });

      const cs = opt.program.contours;
      // Nét xẻ bán kính #1 phải cắt trước phôi tròn #2; nét xẻ #3 phải cắt trước phôi tròn #4
      const slit1Idx = cs.findIndex((c) => c.partId === 1);
      const circle1Idx = cs.findIndex((c) => c.partId === 2);
      const slit2Idx = cs.findIndex((c) => c.partId === 3);
      const circle2Idx = cs.findIndex((c) => c.partId === 4);
      expect(slit1Idx).toBeGreaterThanOrEqual(0);
      expect(slit1Idx).toBeLessThan(circle1Idx);
      expect(slit2Idx).toBeGreaterThanOrEqual(0);
      expect(slit2Idx).toBeLessThan(circle2Idx);

      // Bảo toàn 100% nét xẻ bán kính 150 mm trong G-code xuất ra (không xóa, không chèn Gap 0.8 mm)
      const reparsed = independentReadEmittedCnc(generateSeYoungCnc(opt.program));
      expect(reparsed.errors).toEqual([]);
      const slit1Segs = reparsed.contours.filter(
        (c) =>
          c.segments.length === 1 &&
          c.segments[0].type === 'G01' &&
          Math.abs(Math.hypot(c.end.x - c.start.x, c.end.y - c.start.y) - 150.0) < 0.2,
      );
      expect(slit1Segs).toHaveLength(2);
    }
  });

  it('Hồi quy: giữ nguyên phôi Cấp 2 thật (290.CNC) & phôi nhỏ thật cần Gap giữ phôi (392.CNC)', () => {
    const f290 = loadAdjustedFixture('290.CNC');
    expect(f290.validation.parts).toHaveLength(8);
    expect(f290.validation.nestedParts).toHaveLength(2);
    expect(f290.validation.holes).toHaveLength(4);
    expect(f290.validation.camductErrors).toHaveLength(0);

    const f392 = loadAdjustedFixture('392.CNC');
    const small392 = detectSmallPartIds(f392.validation.parts);
    expect(small392.size).toBeGreaterThan(0);
    const ap392 = autoPilotOptimizeSheet(f392.program, {
      remnantMode: REMNANT_MODES.SMART,
      precomputedValidation: f392.validation,
      ...DEFAULT_WORKSHOP_OPTS,
    });
    expect(ap392.chosenConfig.microJointEnabled).toBe(true);
    const opt392 = optimizeCuttingPath(f392.program, {
      mode: OPTIMIZE_MODES.OPTIMAL,
      safeCutEnabled: ap392.chosenConfig.safeCutEnabled,
      holeCutMode: ap392.chosenConfig.holeCutMode,
      bridgeCutEnabled: ap392.chosenConfig.bridgeCutEnabled,
      microJointEnabled: true,
      remnantMode: REMNANT_MODES.SMART,
      precomputedValidation: f392.validation,
      ...DEFAULT_WORKSHOP_OPTS,
    });
    expect(opt392.microJoints.length).toBeGreaterThan(0);
  });

  it('UI đầu trang & Danh sách tấm: chuyển Lưu đè thư mục cạnh Mở thư mục, đổi Tải cả thư mục, thêm Xóa danh sách, giữ 100% tiếng Việt xưởng không "/" "_" và giữ thuật ngữ Gap giữ phôi', () => {
    const appSrc = readFileSync(resolve(process.cwd(), 'src/App.jsx'), 'utf8');
    const listSrc = readFileSync(resolve(process.cwd(), 'src/components/SheetListPanel.jsx'), 'utf8');
    const paramsSrc = readFileSync(resolve(process.cwd(), 'src/components/ParametersPanel.jsx'), 'utf8');

    // 1. Nút Lưu đè thư mục nằm trong .header-center ngay sau Mở thư mục, không còn ở .header-right
    const centerStart = appSrc.indexOf('<div className="header-center">');
    const rightStart = appSrc.indexOf('<div className="header-right">');
    const headerEnd = appSrc.indexOf('</header>');
    expect(centerStart).toBeGreaterThan(0);
    expect(rightStart).toBeGreaterThan(centerStart);
    expect(headerEnd).toBeGreaterThan(rightStart);

    const headerCenterBlock = appSrc.slice(centerStart, rightStart);
    const headerRightBlock = appSrc.slice(rightStart, headerEnd);
    expect(headerCenterBlock).toContain('Mở thư mục');
    expect(headerCenterBlock).toContain('Lưu đè thư mục');
    expect(headerCenterBlock.indexOf('Lưu đè thư mục')).toBeGreaterThan(
      headerCenterBlock.indexOf('Mở thư mục'),
    );
    expect(headerRightBlock).not.toContain('Lưu đè thư mục');

    // 2. Đổi nhãn Tải cả lô -> Tải cả thư mục (kèm số lượng tấm)
    expect(headerRightBlock).toContain('Tải cả thư mục');
    expect(appSrc).not.toContain('Tải cả lô');

    // 3. Nút Xóa danh sách trong SheetListPanel.jsx
    expect(listSrc).toContain('Xóa danh sách');

    // 4. Giữ thuật ngữ Gap giữ phôi chuẩn xưởng & không lộ ký tự "/" "_" ở các nhãn mới
    expect(paramsSrc).toContain('Gap giữ phôi');
    expect(appSrc).toContain('Gap giữ phôi');
  });
});

describe('TDD Khóa cứng cắt quá biên Trái 5.0 mm (X = -5.0) & validateSheet(isRebuiltFile: true)', () => {
  it('Hằng số LEFT_EDGE_OVERCUT_MM = 5.0 và 17561.CNC xẻ góc trên-trái từ trong tấm ra đúng X = -5.0 (cả khi clampXToZero = true)', () => {
    expect(CNC_GUARDRAILS.REMNANT_DEFAULTS.LEFT_EDGE_OVERCUT_MM).toBe(5.0);

    const { program, validation } = loadAdjustedFixture('17561.CNC');
    for (const bridgeCutEnabled of [false, true]) {
      const opt = optimizeCuttingPath(program, {
        mode: OPTIMIZE_MODES.OPTIMAL,
        safeCutEnabled: true,
        holeCutMode: 'before',
        bridgeCutEnabled,
        microJointEnabled: false,
        remnantMode: REMNANT_MODES.SMART,
        precomputedValidation: validation,
        ...DEFAULT_WORKSHOP_OPTS,
      });

      const leftRelief = opt.remnantPlan.reliefContours.find(
        (c) => c.reliefKind === 'heavy_pocket_left',
      );
      expect(leftRelief).toBeDefined();
      expect(leftRelief.startPoint.x).toBeGreaterThan(0);
      expect(leftRelief.endPoint.x).toBe(-5.0);
      expect(leftRelief.preserveDirection).toBe(true);

      // Trong G-code xuất ra: đục mồi trong tấm (X > 0) và kết thúc đúng tại X = -5.0, không báo lỗi khi nạp lại isRebuiltFile: true
      const cncText = generateSeYoungCnc(opt.program);
      const reparsed = independentReadEmittedCnc(cncText);
      expect(reparsed.errors).toEqual([]);
      const emittedLeftExit = reparsed.contours.find(
        (c) => c.start.x > 0 && Math.abs(c.end.x - -5.0) < 0.05,
      );
      expect(emittedLeftExit, 'G-code xuất ra phải có đường xẻ thoát biên Trái tới X=-5.0').toBeDefined();
      expect(emittedLeftExit.start.y).toBeGreaterThanOrEqual(0);
      expect(emittedLeftExit.start.y).toBeLessThanOrEqual(1200);
      expect(emittedLeftExit.end.y).toBeGreaterThanOrEqual(0);
      expect(emittedLeftExit.end.y).toBeLessThanOrEqual(1200);

      // Mở xem lại tệp *_Rebuild.CNC (isRebuiltFile: true) không được báo lỗi giả vượt khổ X hay Y
      const parsedRebuilt = parseSeYoungCnc(cncText);
      const valRebuilt = validateSheet(parsedRebuilt, {
        maxY: 1200,
        maxX: 6100,
        actualSheetWidthMm: 1205,
        edgeSeekOffsetY: 2,
        overcutMm: 1,
        isRebuiltFile: true,
      });
      expect(valRebuilt.exceedsMaxX, 'isRebuiltFile=true không được báo giả vượt khổ X cho đầu thoát X=-5.0').toBe(false);
      expect(valRebuilt.exceedsMaxY, 'isRebuiltFile=true không được báo giả vượt khổ Y').toBe(false);
      expect(valRebuilt.warnings).toEqual([]);
      expect(valRebuilt.isValid).toBe(true);
    }
  });

  it('extendLeftBoundaryExit: kéo dài remnant_cut đi từ trong tấm ra X=0 tới đúng X=-5.0 (giữ phương & Y trong [0..maxY]), KHÔNG đảo mảng bắt đầu tại X=0 tiến +X', () => {
    expect(typeof coreApi.extendLeftBoundaryExit).toBe('function');
    const sb = {
      minX: 0,
      maxX: 5000,
      minY: 0,
      maxY: 1200,
      actualXMin: 0,
      actualYMin: 0,
      actualYMax: 1204,
    };

    // 1. Đoạn remnant_cut ngang đi từ trong tấm ra chạm X=0 -> kéo dài tới X=-5.0, giữ Y, khóa preserveDirection=true
    const horizExit = coreApi.extendLeftBoundaryExit(
      {
        role: 'remnant_cut',
        startPoint: { x: 600, y: 400, z: 0 },
        endPoint: { x: 0, y: 400, z: 0 },
        segments: [{ type: 'G01', from: { x: 600, y: 400, z: 0 }, to: { x: 0, y: 400, z: 0 } }],
        preserveDirection: false,
      },
      sb,
    );
    expect(horizExit.startPoint.x).toBe(600);
    expect(horizExit.endPoint.x).toBe(-5.0);
    expect(horizExit.endPoint.y).toBe(400);
    expect(horizExit.preserveDirection).toBe(true);

    // 2. Đoạn remnant_cut vát chéo đi từ (500, 700) ra (0, 200) (độ dốc dy/dx = 1) -> kéo tới (-5.0, 195.0)
    const diagExit = coreApi.extendLeftBoundaryExit(
      {
        role: 'remnant_cut',
        startPoint: { x: 500, y: 700, z: 0 },
        endPoint: { x: 0, y: 200, z: 0 },
        segments: [{ type: 'G01', from: { x: 500, y: 700, z: 0 }, to: { x: 0, y: 200, z: 0 } }],
        preserveDirection: false,
      },
      sb,
    );
    expect(diagExit.startPoint.x).toBe(500);
    expect(diagExit.endPoint.x).toBe(-5.0);
    expect(diagExit.endPoint.y).toBe(195.0);
    expect(diagExit.preserveDirection).toBe(true);

    // 3. Đoạn xiên chạm sát góc (0, 1.0) mà kéo thẳng sẽ làm Y < 0 -> vẫn đạt X=-5.0 và giữ Y trong [0..1200]
    const cornerExit = coreApi.extendLeftBoundaryExit(
      {
        role: 'remnant_cut',
        startPoint: { x: 100, y: 101, z: 0 },
        endPoint: { x: 0, y: 1, z: 0 },
        segments: [{ type: 'G01', from: { x: 100, y: 101, z: 0 }, to: { x: 0, y: 1, z: 0 } }],
        preserveDirection: false,
      },
      sb,
    );
    expect(cornerExit.endPoint.x).toBe(-5.0);
    expect(cornerExit.endPoint.y).toBeGreaterThanOrEqual(0);
    expect(cornerExit.endPoint.y).toBeLessThanOrEqual(1200);
    expect(cornerExit.preserveDirection).toBe(true);

    // 4. Mảng tôn thừa bắt đầu tại X=0 tiến +X (như 281.CNC, 551.CNC): tuyệt đối KHÔNG đảo chiều, KHÔNG đổi tọa độ
    const forwardRemnant = {
      role: 'remnant_cut',
      startPoint: { x: 0, y: 999.5, z: 0 },
      endPoint: { x: 2963, y: 999.5, z: 0 },
      segments: [{ type: 'G01', from: { x: 0, y: 999.5, z: 0 }, to: { x: 2963, y: 999.5, z: 0 } }],
      preserveDirection: false,
    };
    const untouched = coreApi.extendLeftBoundaryExit(forwardRemnant, sb);
    expect(untouched.startPoint.x).toBe(0);
    expect(untouched.endPoint.x).toBe(2963);
    expect(untouched.preserveDirection).toBe(false);
  });

  it('validateSheet({ isRebuiltFile: true }): chấp nhận đường hở thoát biên Trái tới X=-5.0, vẫn cảnh báo khi vượt sâu quá ngưỡng hoặc phôi kín âm X', () => {
    const makeRebuiltCnc = (openEndX, partMinX = 20.0) =>
      [
        `N00 G00 X${partMinX.toFixed(1)} Y20.0 Z0.0`,
        'N01 T01',
        'N02 T10',
        `N03 G01 X${(partMinX + 400).toFixed(1)} Y20.0 Z0.0`,
        `N04 G01 X${(partMinX + 400).toFixed(1)} Y420.0 Z0.0`,
        `N05 G01 X${partMinX.toFixed(1)} Y420.0 Z0.0`,
        `N06 G01 X${partMinX.toFixed(1)} Y20.0 Z0.0`,
        'N07 T20',
        'N08 T02',
        // Đường hở xẻ thoát biên Trái
        'N09 G00 X250.0 Y800.0 Z0.0',
        'N10 T01',
        'N11 T10',
        `N12 G01 X${openEndX.toFixed(1)} Y800.0 Z0.0`,
        'N13 T20',
        'N14 T02',
        // Đường cắt đứt cuối tấm
        'N15 G00 X500.0 Y0.0 Z0.0',
        'N16 T01',
        'N17 T10',
        'N18 G01 X500.0 Y1204.0 Z0.0',
        'N19 T20',
        'N20 T02',
        'N21 M03',
      ].join('\r\n');

    // Hợp lệ: đường hở thoát biên Trái đúng X = -5.0
    const valOk = validateSheet(parseSeYoungCnc(makeRebuiltCnc(-5.0)), {
      maxY: 1200,
      maxX: 6100,
      isRebuiltFile: true,
    });
    expect(valOk.exceedsMaxX).toBe(false);
    expect(valOk.warnings).toEqual([]);
    expect(valOk.isValid).toBe(true);
    expect(valOk.limits.actualXMin).toBe(-5.0);

    // Không hợp lệ: đường hở vượt sâu quá -5.0 (ví dụ -15.0)
    const valTooNeg = validateSheet(parseSeYoungCnc(makeRebuiltCnc(-15.0)), {
      maxY: 1200,
      maxX: 6100,
      isRebuiltFile: true,
    });
    expect(valTooNeg.exceedsMaxX).toBe(true);

    // Không hợp lệ: phôi kín bị lệch sang X = -5.0
    const valClosedNeg = validateSheet(parseSeYoungCnc(makeRebuiltCnc(-5.0, -5.0)), {
      maxY: 1200,
      maxX: 6100,
      isRebuiltFile: true,
    });
    expect(valClosedNeg.exceedsMaxX).toBe(true);
  });
});

describe('TDD Tự kéo sửa lỗi Vượt khổ Y, nhãn Đã Fix, chặn Lưu đè thư mục & Bước đẩy tinh chỉnh 2D (4 ca)', () => {
  function makeRectCncWithRip(minY, maxY, options = {}) {
    const x1 = options.x1 ?? 20.0;
    const x2 = options.x2 ?? 520.0;
    const ripX = options.ripX ?? 600.0;
    const includeHole = Boolean(options.includeHole);
    const lines = [
      `N00 G00 X${x1.toFixed(1)} Y${minY.toFixed(1)} Z0.0`,
      'N01 T01',
      'N02 T10',
      `N03 G01 X${x2.toFixed(1)} Y${minY.toFixed(1)} Z0.0`,
      `N04 G01 X${x2.toFixed(1)} Y${maxY.toFixed(1)} Z0.0`,
      `N05 G01 X${x1.toFixed(1)} Y${maxY.toFixed(1)} Z0.0`,
      `N06 G01 X${x1.toFixed(1)} Y${minY.toFixed(1)} Z0.0`,
      'N07 T20',
      'N08 T02',
    ];
    let n = 9;
    if (includeHole) {
      const hy1 = minY + 80;
      const hy2 = minY + 180;
      lines.push(
        `N${n++} G00 X${(x1 + 80).toFixed(1)} Y${hy1.toFixed(1)} Z0.0`,
        `N${n++} T01`,
        `N${n++} T10`,
        `N${n++} G01 X${(x1 + 180).toFixed(1)} Y${hy1.toFixed(1)} Z0.0`,
        `N${n++} G01 X${(x1 + 180).toFixed(1)} Y${hy2.toFixed(1)} Z0.0`,
        `N${n++} G01 X${(x1 + 80).toFixed(1)} Y${hy2.toFixed(1)} Z0.0`,
        `N${n++} G01 X${(x1 + 80).toFixed(1)} Y${hy1.toFixed(1)} Z0.0`,
        `N${n++} T20`,
        `N${n++} T02`,
      );
    }
    // Đường cắt đứt cuối tấm (không được bị dịch khi tự kéo Y)
    lines.push(
      `N${n++} G00 X${ripX.toFixed(1)} Y0.0 Z0.0`,
      `N${n++} T01`,
      `N${n++} T10`,
      `N${n++} G01 X${ripX.toFixed(1)} Y1200.0 Z0.0`,
      `N${n++} T20`,
      `N${n++} T02`,
      `N${n++} M03`,
    );
    return parseSeYoungCnc(lines.join('\r\n'));
  }

  it('Ca (1): Mẫu Y = 4.0..1202.8 và 4.0..1202.6 tự kéo -2.0 mm về 2.0..1200.8 / 2.0..1200.6, gắn Đã Fix, giữ nguyên cắt đứt, không tự kéo *_Rebuild.CNC', () => {
    expect(CNC_GUARDRAILS.Y_OVERFLOW_AUTOFIX).toEqual({
      MIN_BOTTOM_MARGIN_MM: 2.0,
      MAX_ALLOWED_Y_MM: 1202.0,
      STANDARD_MAX_Y_MM: 1200.0,
    });

    for (const [origMaxY, expectedAfterMaxY] of [
      [1202.8, 1200.8],
      [1202.6, 1200.6],
    ]) {
      const rawProg = makeRectCncWithRip(4.0, origMaxY, { includeHole: true });
      const res = coreApi.autoFixYOverflowOnProgram(rawProg, { maxY: 1200.0, isRebuiltFile: false });

      expect(res.applied).toBe(true);
      expect(res.fixed).toBe(true);
      expect(res.cannotAutoFix).toBe(false);
      expect(res.yAutoFix).toMatchObject({
        originalOverflow: true,
        fixed: true,
        cannotAutoFix: false,
        shiftY: -2.0,
        beforeMinY: 4.0,
        beforeMaxY: origMaxY,
        afterMinY: 2.0,
        afterMaxY: expectedAfterMaxY,
      });

      // Đường cắt đứt cuối tấm tuyệt đối không bị dịch xuống -2.0
      const ripAfter = coreApi.identifyRipCut(res.program.contours);
      expect(ripAfter).not.toBeNull();
      expect(ripAfter.startPoint.y).toBe(0);
      expect(ripAfter.endPoint.y).toBe(1200);

      // Lỗ bên trong cũng được kéo đồng bộ -2.0 mm
      const valFixed = validateSheet(res.program, {
        maxY: 1200,
        excludeRipCutFromYCheck: true,
        allowFixedYOverflow: true,
      });
      expect(valFixed.exceedsMaxY).toBe(false);
      expect(valFixed.partsBounds.minY).toBeCloseTo(2.0, 1);
      expect(valFixed.partsBounds.maxY).toBeCloseTo(expectedAfterMaxY, 1);
      expect(valFixed.holes).toHaveLength(1);
      expect(valFixed.holes[0].bounds.minY).toBeCloseTo(82.0, 1);

      // Trạng thái hiển thị: giữ nhãn Vượt khổ Y + thêm nhãn Đã Fix + trong chip Cảnh báo + KHÔNG chặn Lưu đè thư mục
      const sheetObj = {
        id: `fixed-${origMaxY}`,
        name: `Test_${origMaxY}.CNC`,
        isRebuiltFile: false,
        validation: valFixed,
        yAutoFix: res.yAutoFix,
      };
      const status = coreApi.evaluateSheetYOverflowStatus(sheetObj, { maxY: 1200 });
      expect(status.showOverYBadge).toBe(true);
      expect(status.showFixedBadge).toBe(true);
      expect(status.inWarnFilter).toBe(true);
      expect(status.isBlocking).toBe(false);
      expect(coreApi.findBlockingYOverflowSheets([sheetObj], { maxY: 1200 })).toHaveLength(0);

      // Biên trên Chỉnh sửa 2D chấp nhận phôi <= 1202.0 mm sau khi đã fix (không báo đỏ)
      const edit2DMaxY = coreApi.resolveEdit2DMaxY(1200, res.yAutoFix);
      expect(edit2DMaxY).toBe(1202.0);
      const editCheck = coreApi.checkEditCollisions(res.program, {
        validation: valFixed,
        maxY: edit2DMaxY,
        maxX: 6100,
      });
      expect(editCheck.hasViolation).toBe(false);

      // Xuất G-code sau tối ưu & kiểm định lại với isRebuiltFile: true chấp nhận <= 1202.0 mm
      const adj = adjustRipCut(res.program);
      const opt = optimizeCuttingPath(adj.program, {
        mode: OPTIMIZE_MODES.OPTIMAL,
        safeCutEnabled: true,
        remnantMode: REMNANT_MODES.SMART,
        ...DEFAULT_WORKSHOP_OPTS,
      });
      const outCnc = generateSeYoungCnc(opt.program);
      const reparsed = parseSeYoungCnc(outCnc);
      const valRebuilt = validateSheet(reparsed, {
        maxY: 1200,
        maxX: 6100,
        isRebuiltFile: true,
      });
      expect(valRebuilt.exceedsMaxY).toBe(false);
      expect(valRebuilt.isValid).toBe(true);

      // Tuyệt đối KHÔNG tự kéo lại trên *_Rebuild.CNC
      const rebuiltAutoFix = coreApi.autoFixYOverflowOnProgram(reparsed, {
        maxY: 1200,
        isRebuiltFile: true,
      });
      expect(rebuiltAutoFix.applied).toBe(false);
      expect(rebuiltAutoFix.yAutoFix).toBeNull();
    }
  });

  it('Ca (2): Mẫu Y = 20.0..1210.0 tự kéo -10.0 mm về đúng 10.0..1200.0 và gắn Đã Fix', () => {
    const rawProg = makeRectCncWithRip(20.0, 1210.0);
    const res = coreApi.autoFixYOverflowOnProgram(rawProg, { maxY: 1200.0, isRebuiltFile: false });

    expect(res.applied).toBe(true);
    expect(res.fixed).toBe(true);
    expect(res.cannotAutoFix).toBe(false);
    expect(res.yAutoFix).toMatchObject({
      originalOverflow: true,
      fixed: true,
      cannotAutoFix: false,
      shiftY: -10.0,
      beforeMinY: 20.0,
      beforeMaxY: 1210.0,
      afterMinY: 10.0,
      afterMaxY: 1200.0,
    });

    const valAfter = validateSheet(res.program, {
      maxY: 1200,
      excludeRipCutFromYCheck: true,
      allowFixedYOverflow: true,
    });
    expect(valAfter.partsBounds.minY).toBeCloseTo(10.0, 1);
    expect(valAfter.partsBounds.maxY).toBeCloseTo(1200.0, 1);
    expect(valAfter.exceedsMaxY).toBe(false);

    const status = coreApi.evaluateSheetYOverflowStatus(
      { isRebuiltFile: false, validation: valAfter, yAutoFix: res.yAutoFix },
      { maxY: 1200 },
    );
    expect(status.showOverYBadge).toBe(true);
    expect(status.showFixedBadge).toBe(true);
    expect(status.isBlocking).toBe(false);
  });

  it('Ca (3): Mẫu Y = 4.0..1206.0 (span = 1202 > 1200) đánh dấu cannotAutoFix & chặn cứng Lưu đè thư mục; sau chỉnh 2D vượt < 2.0 / > 1202.0 cũng chặn', () => {
    const rawOverProg = makeRectCncWithRip(4.0, 1206.0);
    const res = coreApi.autoFixYOverflowOnProgram(rawOverProg, {
      maxY: 1200.0,
      isRebuiltFile: false,
    });

    expect(res.applied).toBe(false);
    expect(res.fixed).toBe(false);
    expect(res.cannotAutoFix).toBe(true);
    expect(res.yAutoFix).toMatchObject({
      originalOverflow: true,
      fixed: false,
      cannotAutoFix: true,
      shiftY: 0,
      beforeMinY: 4.0,
      beforeMaxY: 1206.0,
      spanY: 1202.0,
    });

    const valOver = validateSheet(res.program, {
      maxY: 1200,
      excludeRipCutFromYCheck: true,
      allowFixedYOverflow: true,
    });
    expect(valOver.exceedsMaxY).toBe(true);

    const blockedSheet = {
      id: 'sheet-over-1',
      name: 'TamVuotKho.CNC',
      isRebuiltFile: false,
      validation: valOver,
      yAutoFix: res.yAutoFix,
    };
    const status = coreApi.evaluateSheetYOverflowStatus(blockedSheet, { maxY: 1200 });
    expect(status.showOverYBadge).toBe(true);
    expect(status.showFixedBadge).toBe(false);
    expect(status.isBlocking).toBe(true);

    const blockedList = coreApi.findBlockingYOverflowSheets([blockedSheet], { maxY: 1200 });
    expect(blockedList.map((s) => s.name)).toEqual(['TamVuotKho.CNC']);
    const blockMsg = coreApi.buildOverwriteBlockedYMessage(blockedList, { maxY: 1200 });
    expect(blockMsg).toContain('TamVuotKho.CNC');
    expect(blockMsg).not.toContain('/');
    expect(blockMsg).not.toContain('_');

    // Tấm vốn đã fix (Y = 2.0..1200.8) nhưng sau chỉnh sửa 2D bị kéo xuống minY = 1.0 (< 2.0) -> phải mất Đã Fix và bị chặn Lưu đè
    const fixedOrig = coreApi.autoFixYOverflowOnProgram(makeRectCncWithRip(4.0, 1202.8), {
      maxY: 1200,
    });
    const valFixedBase = validateSheet(fixedOrig.program, {
      maxY: 1200,
      excludeRipCutFromYCheck: true,
      allowFixedYOverflow: true,
    });
    const shiftedBelow2 = coreApi.translateProgramContours(
      fixedOrig.program,
      valFixedBase,
      [valFixedBase.parts[0].id],
      0,
      -1.0,
    ).program;
    const valBelow2 = validateSheet(shiftedBelow2, {
      maxY: 1200,
      excludeRipCutFromYCheck: true,
      allowFixedYOverflow: true,
    });
    const statusBelow2 = coreApi.evaluateSheetYOverflowStatus(
      {
        id: 'sheet-below-2',
        name: 'SauSua2D.CNC',
        isRebuiltFile: false,
        validation: valBelow2,
        yAutoFix: fixedOrig.yAutoFix,
      },
      { maxY: 1200 },
    );
    expect(statusBelow2.showOverYBadge).toBe(true);
    expect(statusBelow2.showFixedBadge).toBe(false);
    expect(statusBelow2.isBlocking).toBe(true);
  });

  it('Ca (4): Đẩy tinh chỉnh 2D theo bước 1 mm mặc định và bước tùy chỉnh từ Cài đặt xưởng giữ đúng va chạm 2.0 mm & UI thuần Việt không "/" "_"', () => {
    // 2 phôi cách nhau đúng 5.0 mm theo trục X (#1: X 50..150 Y 100..300; #2: X 155..255 Y 100..300)
    const twoPartsCnc = [
      'N00 G00 X50.0 Y100.0 Z0.0', 'N01 T01', 'N02 T10',
      'N03 G01 X150.0 Y100.0 Z0.0', 'N04 G01 X150.0 Y300.0 Z0.0',
      'N05 G01 X50.0 Y300.0 Z0.0', 'N06 G01 X50.0 Y100.0 Z0.0', 'N07 T20', 'N08 T02',
      'N09 G00 X155.0 Y100.0 Z0.0', 'N10 T01', 'N11 T10',
      'N12 G01 X255.0 Y100.0 Z0.0', 'N13 G01 X255.0 Y300.0 Z0.0',
      'N14 G01 X155.0 Y300.0 Z0.0', 'N15 G01 X155.0 Y100.0 Z0.0', 'N16 T20', 'N17 T02',
      'N18 G00 X500.0 Y0.0 Z0.0', 'N19 T01', 'N20 T10',
      'N21 G01 X500.0 Y1200.0 Z0.0', 'N22 T20', 'N23 T02', 'N24 M03',
    ].join('\r\n');
    const prog = parseSeYoungCnc(twoPartsCnc);
    const val = validateSheet(prog, { maxY: 1200, maxX: 6100, excludeRipCutFromYCheck: true });

    // 4a. Bước mặc định từ Cài đặt xưởng = 1 mm -> đẩy 4 hướng theo hệ trục Bodor (+Y, -Y, +X, -X)
    expect(DEFAULT_WORKSHOP_SETTINGS.edit2DNudgeStepMm).toBe(1);
    const up1 = coreApi.nudgeProgramSelectionByStep(
      prog,
      val,
      [1],
      'up',
      DEFAULT_WORKSHOP_SETTINGS.edit2DNudgeStepMm,
    );
    expect(up1.moved).toBe(true);
    expect(up1.appliedDelta).toEqual({ x: 0, y: 1 });

    const down1 = coreApi.nudgeProgramSelectionByStep(
      prog,
      val,
      [1],
      'down',
      DEFAULT_WORKSHOP_SETTINGS.edit2DNudgeStepMm,
    );
    expect(down1.moved).toBe(true);
    expect(down1.appliedDelta).toEqual({ x: 0, y: -1 });

    const left1 = coreApi.nudgeProgramSelectionByStep(
      prog,
      val,
      [1],
      'left',
      DEFAULT_WORKSHOP_SETTINGS.edit2DNudgeStepMm,
    );
    expect(left1.moved).toBe(true);
    expect(left1.appliedDelta).toEqual({ x: -1, y: 0 });

    const right1 = coreApi.nudgeProgramSelectionByStep(
      prog,
      val,
      [1],
      'right',
      DEFAULT_WORKSHOP_SETTINGS.edit2DNudgeStepMm,
    );
    expect(right1.moved).toBe(true);
    expect(right1.appliedDelta).toEqual({ x: 1, y: 0 });

    // 4b. Bước tùy chỉnh 5.0 mm hướng về phôi #2 (khe hiện tại 5.0 mm) -> phải khựng cứng ở dx = 3.0 mm để giữ đúng khe 2.0 mm!
    const customStep = 5.0;
    const rightBlocked = coreApi.nudgeProgramSelectionByStep(prog, val, [1], 'right', customStep);
    expect(rightBlocked.moved).toBe(true);
    expect(rightBlocked.isBlocked).toBe(true);
    expect(rightBlocked.appliedDelta.x).toBeGreaterThanOrEqual(2.9);
    expect(rightBlocked.appliedDelta.x).toBeLessThanOrEqual(3.1);
    const valAfterBlock = validateSheet(rightBlocked.program, {
      maxY: 1200,
      maxX: 6100,
      excludeRipCutFromYCheck: true,
    });
    const p1After = valAfterBlock.parts.find((p) => p.id === 1);
    const p2After = valAfterBlock.parts.find((p) => p.id === 2);
    expect(p2After.bounds.minX - p1After.bounds.maxX).toBeGreaterThanOrEqual(1.95);

    // Đẩy tiếp sang phải 1 lần nữa khi đã sát 2.0 mm -> chặn hoàn toàn (moved = false)
    const rightAgain = coreApi.nudgeProgramSelectionByStep(
      rightBlocked.program,
      valAfterBlock,
      [1],
      'right',
      customStep,
    );
    expect(rightAgain.moved).toBe(false);
    expect(rightAgain.isBlocked).toBe(true);

    // 4c. Bước tùy chỉnh 2.5 mm ở hướng trống (+Y) -> dịch chính xác +2.5 mm
    const upCustom = coreApi.nudgeProgramSelectionByStep(prog, val, [1], 'up', 2.5);
    expect(upCustom.moved).toBe(true);
    expect(upCustom.isBlocked).toBe(false);
    expect(upCustom.appliedDelta).toEqual({ x: 0, y: 2.5 });

    // 4d. Kiểm tra giao diện có đủ nhãn chuẩn tiếng Việt xưởng (không "/" "_")
    const listSrc = readFileSync(resolve(process.cwd(), 'src/components/SheetListPanel.jsx'), 'utf8');
    const paramsSrc = readFileSync(resolve(process.cwd(), 'src/components/ParametersPanel.jsx'), 'utf8');
    const modalSrc = readFileSync(resolve(process.cwd(), 'src/components/WorkshopSettingsModal.jsx'), 'utf8');
    const canvasSrc = readFileSync(resolve(process.cwd(), 'src/components/CadCanvasPanel.jsx'), 'utf8');
    expect(listSrc).toContain('Vượt khổ Y');
    expect(listSrc).toContain('Đã Fix');
    expect(paramsSrc).toContain('Đã Fix');
    expect(modalSrc).toContain('Bước đẩy tinh chỉnh 2D');
    expect(canvasSrc).toContain('edit2d-nudge-group');
    expect(canvasSrc).toContain('edit2DNudgeStepLabel');
  });
});



