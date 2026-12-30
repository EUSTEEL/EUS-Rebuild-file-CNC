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

const ALL_25_FIXTURES = [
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
    'Kiểm toán tổng thể 25 tệp thật (Auto-Pilot + Tệp gốc + Tôn thừa smart): 0 lỗi cú pháp, 0 đục mồi ngoài khổ [0..1200]',
    () => {
      for (const filename of ALL_25_FIXTURES) {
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

describe('TDD Lỗi #1 & Lỗi #2 — Điểm hạ tia gần gốc (0,0) & Lập lịch hàng đợi bình đẳng trục X (3 tệp mới + kiểm toán 25 tệp)', () => {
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
    'Kiểm toán tự động toàn bộ 25 tệp mẫu khi bật Cắt An Toàn (cả bật/tắt Cắt nối cầu): 0 quay lùi băng ngang phôi đã cắt, 0 cướp điểm mồi đầu xa gốc, 0 đục mồi ngoài khổ, tôn thừa >= 1.0 mm, vách song song >= 20 mm, khóa hướng ra 4 biên',
    () => {
      const originMaxExtra =
        CNC_GUARDRAILS.FIRST_PIERCE_ORIGIN_GUARD?.MAX_EXTRA_DIST_FROM_ORIGIN_MM ?? 180;
      for (const filename of ALL_25_FIXTURES) {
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

    // 1. Tam giác góc trên-trái sát biên X=0 (kẹp giữa Phôi #1 và tôn thừa rect-2)
    const leftCut = reliefs.find((c) => c.reliefKind === 'heavy_pocket_left');
    expect(leftCut, 'Phải xẻ tam giác góc trên-trái sát biên X=0').toBeDefined();
    expect(leftCut.preserveDirection).toBe(true);
    expect(leftCut.startPoint.x).toBeGreaterThan(200);
    expect(leftCut.endPoint.x).toBeLessThanOrEqual(0.1);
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

    // 7. Thực tế trên 17561.CNC khi mở khóa clampXToZero=false (X cắt lố -3.0):
    //    nhát góc trên-trái vẫn đục mồi trong tấm (~333.6) và chẻ ra X=-3.0, không đục mồi ở X=-3.0!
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
    expect(leftUnlocked.endPoint.x).toBeCloseTo(-3.0, 1);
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
