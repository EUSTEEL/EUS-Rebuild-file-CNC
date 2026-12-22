import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  OPTIMIZE_MODES,
  REMNANT_MODES,
  adjustRipCut,
  autoPilotOptimizeSheet,
  buildFullRipCutContour,
  compareCuttingModes,
  computeTier1RemnantPlan,
  distancePointToContourExact,
  generateSeYoungCnc,
  optimizeCuttingPath,
  parseSeYoungCnc,
  validateSheet,
} from '../../src/core/index.js';
import { DEFAULT_WORKSHOP_SETTINGS } from '../../src/services/settingsService.js';
import { computeCanDownloadBatch, resolveSheetExportState } from '../../src/App.jsx';

const FIXTURES_DIR = resolve(process.cwd(), 'tests/fixtures/cnc');

const ALL_21_FIXTURES = [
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
  });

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
    'Kiểm toán tổng thể 21 tệp thật (Auto-Pilot + Tệp gốc + Tôn thừa smart): 0 lỗi cú pháp, 0 đục mồi ngoài khổ [0..1200]',
    () => {
      for (const filename of ALL_21_FIXTURES) {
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
    30000,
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
