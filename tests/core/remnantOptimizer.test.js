import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CNC_GUARDRAILS,
  OPTIMIZE_MODES,
  REMNANT_MODES,
  adjustRipCut,
  checkContoursIntrudeParts,
  clampRemnantRectEdge,
  compareCuttingModes,
  computeRemnantPlan,
  generateSeYoungCnc,
  measureMinClearanceToParts,
  optimizeCuttingPath,
  parseSeYoungCnc,
  validateSheet,
} from '../../src/core/index.js';

const FIXTURES_DIR = resolve(process.cwd(), 'tests/fixtures/cnc');

function loadFixture(filename) {
  return readFileSync(resolve(FIXTURES_DIR, filename), 'utf8');
}

function loadAdjusted(filename) {
  const parsed = parseSeYoungCnc(loadFixture(filename));
  const { program, ripCutInfo } = adjustRipCut(parsed);
  const validation = validateSheet(program, { maxY: 1200, excludeRipCutFromYCheck: true });
  return { parsed, program, ripCutInfo, validation };
}

function assertValidSeYoungOutput(cncText) {
  expect(cncText.includes('\r\n')).toBe(true);
  expect(cncText.endsWith('\r\n')).toBe(true);
  expect(cncText.includes('-0.0')).toBe(false);
  expect(cncText.includes('G00 X0.0 Y0.0 Z0.0')).toBe(false);

  const lines = cncText.trimEnd().split('\r\n');
  expect(lines[0].startsWith('N00 ')).toBe(true);
  expect(lines[lines.length - 2]).toMatch(/^N\d+\s+T02$/);
  expect(lines[lines.length - 1]).toMatch(/^N\d+\s+M03$/);

  for (const line of lines) {
    const tokens = line.match(/[XYZR][+-]?\d+(?:\.\d+)?/g) || [];
    for (const token of tokens) {
      expect(token).toMatch(/^[XYZR]-?\d+\.\d$/);
    }
  }
}

function assertNonDecreasingPartMinX(contours) {
  const parts = contours.filter((c) => c.role === 'part');
  for (let i = 1; i < parts.length; i += 1) {
    expect(parts[i].partMinX).toBeGreaterThanOrEqual(parts[i - 1].partMinX - 0.15);
  }
}

function assertFullRipCutAtEnd(contours, expectedX, expectedYLow, expectedYHigh) {
  const last = contours[contours.length - 1];
  expect(last.role).toBe('rip_cut');
  expect(last.startPoint.x).toBeCloseTo(expectedX, 1);
  expect(last.endPoint.x).toBeCloseTo(expectedX, 1);
  const yMin = Math.min(last.startPoint.y, last.endPoint.y);
  const yMax = Math.max(last.startPoint.y, last.endPoint.y);
  expect(yMin).toBeCloseTo(expectedYLow, 1);
  expect(yMax).toBeCloseTo(expectedYHigh, 1);
}

/**
 * Khóa kỹ thuật #1: Tuyệt đối không cho đường cắt Tầng 1 hay Tầng 2 bắt đầu đục mồi tại Y > maxY (ngoài khổ tôn).
 */
function assertNoOutOfSheetPierceAtTop(contours, maxY = 1200) {
  for (const c of contours) {
    if (c.role === 'remnant_cut' || c.role === 'remnant_split' || c.role === 'frame_relief') {
      expect(c.startPoint.y).toBeLessThanOrEqual(maxY + 0.05);
    }
  }
}

/**
 * Khóa bảo toàn Khung chữ L: không có nhát xẻ frame_relief nào cắt đứt thanh viền Dưới (Y=0) hoặc Trái (X=0),
 * và mọi nhát xẻ đều dài >= 30 mm.
 */
function assertLFramePreserved(reliefContours, partsMinX = 4, partsMinY = 4) {
  for (const c of reliefContours) {
    const len = Math.hypot(c.endPoint.x - c.startPoint.x, c.endPoint.y - c.startPoint.y);
    expect(len).toBeGreaterThanOrEqual(CNC_GUARDRAILS.REMNANT_DEFAULTS.MIN_RELIEF_CUT_MM - 0.1);
    expect(c.preserveDirection).toBe(true);
    if (c.reliefKind === 'heavy_pocket_bottom') {
      expect(c.endPoint.y).toBeGreaterThanOrEqual(partsMinY - 0.1);
      expect(c.startPoint.y).toBeGreaterThan(c.endPoint.y);
    } else if (c.reliefKind === 'heavy_pocket_left') {
      expect(c.endPoint.x).toBeGreaterThanOrEqual(partsMinX - 0.1);
      expect(c.startPoint.x).toBeGreaterThan(c.endPoint.x);
    } else {
      // Phía Trên: cắt từ trong lên biên ngoài actualYMax
      expect(c.endPoint.y).toBeGreaterThan(c.startPoint.y);
    }
  }
}

describe('remnantOptimizer + Bảo toàn Khung chữ L — Golden Test Lát 3C-3 (10 tệp mẫu thật)', () => {
  it('Golden Test 641.CNC — 4 chế độ tôn thừa, mở rộng bám biên #1/#3 thành hình thang vuông sạch, khử trùng biên chung Y=1065.7 giữ nguyên đoạn nối [2430.6..2497.2], chặn tuyệt đối xẻ khe hẹp X≈3645', () => {
    const { program, validation } = loadAdjusted('641.CNC');

    const off = computeRemnantPlan(validation, { remnantMode: REMNANT_MODES.OFF, maxY: 1200 });
    expect(off.cutContours).toHaveLength(0);

    const rectOnly = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.RECT_ONLY,
      maxY: 1200,
    });
    expect(rectOnly.rects).toHaveLength(3);
    expect(rectOnly.extendedPolygons).toHaveLength(0);
    expect(rectOnly.reliefContours).toHaveLength(0);
    expect(rectOnly.minRemnantClearanceMm).toBeGreaterThanOrEqual(4);

    const contourExt = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.CONTOUR_EXTEND,
      maxY: 1200,
    });
    expect(contourExt.rects).toHaveLength(1);
    expect(contourExt.extendedPolygons).toHaveLength(2);
    expect(contourExt.reliefContours).toHaveLength(0);
    expect(contourExt.totalRemnantAreaM2).toBeGreaterThan(rectOnly.totalRemnantAreaM2 + 0.05);
    expect(contourExt.minRemnantClearanceMm).toBeGreaterThanOrEqual(4);
    expect(contourExt.reliefIntrusionCount).toBe(0);

    // Khử trùng biên chung Y=1065.7 giúp tổng đường cắt Bám biên NGẮN HƠN hẳn Chỉ khoanh chữ nhật,
    // đồng thời vẫn giữ nguyên đoạn nối [2430.6..2497.2] để mảng #3 đứt rời hoàn toàn
    expect(contourExt.remnantCutLengthMm).toBeLessThan(rectOnly.remnantCutLengthMm - 300);
    const segsAtY1065 = [];
    for (const c of contourExt.remnantContours) {
      for (const s of c.segments) {
        if (Math.abs(s.from.y - 1065.7) <= 0.3 && Math.abs(s.to.y - 1065.7) <= 0.3) {
          segsAtY1065.push([Math.min(s.from.x, s.to.x), Math.max(s.from.x, s.to.x)]);
        }
      }
    }
    // Phải có đúng 2 đoạn không chồng lấn nhau tại Y=1065.7: [0..2430.6] và đoạn nối [2430.6..2497.2]
    expect(segsAtY1065).toHaveLength(2);
    segsAtY1065.sort((a, b) => a[0] - b[0]);
    expect(segsAtY1065[0][0]).toBeCloseTo(0, 1);
    expect(segsAtY1065[0][1]).toBeCloseTo(2430.6, 1);
    expect(segsAtY1065[1][0]).toBeCloseTo(2430.6, 1);
    expect(segsAtY1065[1][1]).toBeGreaterThan(2490);

    // Chế độ Thông minh: CHẶN TUYỆT ĐỐI nhát xẻ chui khe hẹp 6.2 mm / thịt tôn 4 mm tại X ≈ 3645
    const smart = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    expect(smart.extendedPolygons).toHaveLength(2);
    expect(smart.reliefContours).toHaveLength(0);
    expect(smart.reliefIntrusionCount).toBe(0);
    expect(checkContoursIntrudeParts(smart.cutContours, validation.parts)).toHaveLength(0);

    // Đục mồi an toàn Bodor (không đục mồi tại Y=1204), cắt đứt cuối tấm trọn vẹn X=5818.1, so sánh công bằng 2 dòng
    const opt = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.OPTIMAL,
      safeCutEnabled: true,
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    assertNonDecreasingPartMinX(opt.program.contours);
    assertFullRipCutAtEnd(opt.program.contours, 5818.1, 0, 1204);
    assertNoOutOfSheetPierceAtTop(opt.program.contours, 1200);
    assertValidSeYoungOutput(generateSeYoungCnc(opt.program));

    const cmp = compareCuttingModes(program, {
      safeCutEnabled: true,
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    expect(cmp.comparisonRows).toHaveLength(2);
    expect(cmp.comparisonRows[1].metrics.totalDistance).toBeLessThan(
      cmp.comparisonRows[0].metrics.totalDistance,
    );
  });

  it('Golden Test 252.CNC — Chế độ Chỉ khoanh chữ nhật giữ chữ nhật; Khoanh bám biên & Thông minh cắt 1 đường chéo sạch (~0.71 m², khe >= 4 mm) + mở khóa X >= 0 cắt lố X=-3.0', () => {
    const { program, validation } = loadAdjusted('252.CNC');

    const rectOnly = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.RECT_ONLY,
      maxY: 1200,
    });
    expect(rectOnly.diagonalRemnants).toHaveLength(0);
    expect(rectOnly.rects.length).toBeGreaterThanOrEqual(1);
    expect(rectOnly.reliefContours).toHaveLength(0);

    const smart = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
      clampXToZero: true,
    });

    expect(smart.diagonalRemnants).toHaveLength(1);
    expect(smart.diagonalRemnants[0].areaM2).toBeGreaterThan(0.65);
    expect(smart.minRemnantClearanceMm).toBeGreaterThanOrEqual(4);
    expect(smart.reliefIntrusionCount).toBe(0);

    const diagContour = smart.remnantContours.find((c) => c.remnantKind === 'diagonal');
    expect(diagContour).toBeDefined();
    expect(diagContour.preserveDirection).toBe(true);
    expect(diagContour.startPoint.x).toBeCloseTo(0, 1);
    expect(diagContour.endPoint.y).toBeCloseTo(1204, 1);
    assertLFramePreserved(smart.reliefContours, smart.scanBounds.partsMinX, smart.scanBounds.partsMinY);

    // Mở khóa X >= 0 ở chế độ Khoanh bám biên -> đầu trái kéo lố ra X = -3.0 (edgeSeekOffsetX=2, overcut=1)
    const unlockedX = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.CONTOUR_EXTEND,
      maxY: 1200,
      edgeSeekOffsetX: 2,
      overcutMm: 1,
      clampXToZero: false,
    });
    expect(unlockedX.reliefContours).toHaveLength(0);
    expect(unlockedX.diagonalRemnants).toHaveLength(1);
    expect(unlockedX.remnantContours[0].startPoint.x).toBeCloseTo(-3.0, 1);
    expect(unlockedX.remnantContours[0].endPoint.y).toBeCloseTo(1204, 1);

    // Cuốn chiếu trong optimizeCuttingPath: không đảo chiều đường chéo để đục mồi tại Y=1204
    const opt = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.OPTIMAL,
      safeCutEnabled: true,
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    assertNonDecreasingPartMinX(opt.program.contours);
    assertFullRipCutAtEnd(opt.program.contours, 5240.8, 0, 1204);
    assertNoOutOfSheetPierceAtTop(opt.program.contours, 1200);
    assertValidSeYoungOutput(generateSeYoungCnc(opt.program));
  });

  it('Golden Test 290.CNC — Đủ Dạng (1) chữ nhật ngoài (ngang + đứng, chia đoạn <= 3000 mm) & Dạng (3) Tôn thừa trong lỗ (chỉ giữ đúng 2 lỗ trống hoàn toàn 1055x700, bỏ 2 lỗ có phôi Cấp 2)', () => {
    const { program, validation } = loadAdjusted('290.CNC');

    const plan = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });

    // Dạng (1): chữ nhật ngoài (dải trên ~4842x154 chia đoạn + 2 mảng đứng ~200x530)
    expect(plan.rects.length).toBeGreaterThanOrEqual(3);
    expect(plan.splitLines.length).toBeGreaterThanOrEqual(1);
    expect(plan.minRemnantClearanceMm).toBeGreaterThanOrEqual(4);

    // Dạng (3): Tôn thừa trong lỗ (0 mm cắt thêm): chỉ giữ 2 lỗ trái trống hoàn toàn 1055x700 (bỏ 2 lỗ phải đã có phôi Cấp 2 #5, #8)
    expect(plan.inHoleRemnants).toHaveLength(2);
    for (const fh of plan.inHoleRemnants) {
      expect(fh.isFullHole).toBe(true);
      expect(fh.width).toBeCloseTo(1055, 0);
      expect(fh.height).toBeCloseTo(700, 0);
      expect(fh.cutLengthMm).toBe(0);
      expect(fh.contour?.segments?.length).toBeGreaterThanOrEqual(4);
    }

    // Diện tích trong lỗ được cộng vào tổng diện tích tái sử dụng
    expect(plan.inHoleAreaM2).toBeGreaterThan(1.4);
    expect(plan.totalRemnantAreaM2).toBeGreaterThan(2.2);
    expect(plan.reliefIntrusionCount).toBe(0);

    const opt = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.OPTIMAL,
      safeCutEnabled: true,
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    assertNonDecreasingPartMinX(opt.program.contours);
    assertFullRipCutAtEnd(opt.program.contours, 5670.7, 0, 1204);
    assertNoOutOfSheetPierceAtTop(opt.program.contours, 1200);
    assertValidSeYoungOutput(generateSeYoungCnc(opt.program));
  });

  it('Golden Test 304.CNC (Phương án A) — Giữ mảng chữ nhật trên-phải (~1889x180), 6 mảng tam giác cong đặc nặng xẻ bảo toàn Khung chữ L (3 Trên ra 1204, 3 Dưới dừng đúng Y=4.0), 0 va chạm 6 cung R707', () => {
    const { program, validation } = loadAdjusted('304.CNC');

    const smart = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });

    // Phương án A: không chui góc lõm mí cắt đứt thanh viền Dưới; chỉ giữ mảng lớn góc trên-phải
    expect(smart.rects).toHaveLength(1);
    expect(smart.rects[0].width).toBeGreaterThan(1800);
    expect(smart.rects[0].height).toBeGreaterThan(160);
    expect(smart.minRemnantClearanceMm).toBeGreaterThanOrEqual(4);

    // 6 mảng tam giác cong: 3 Trên ra 1204, 3 Dưới dừng ở partsMinY (~4.0)
    const topReliefs = smart.reliefContours.filter((c) => c.reliefKind === 'heavy_pocket_top');
    const botReliefs = smart.reliefContours.filter((c) => c.reliefKind === 'heavy_pocket_bottom');
    expect(topReliefs).toHaveLength(3);
    expect(botReliefs).toHaveLength(3);
    for (const c of topReliefs) {
      expect(c.endPoint.y).toBeCloseTo(1204, 1);
    }
    for (const c of botReliefs) {
      expect(c.endPoint.y).toBeCloseTo(smart.scanBounds.partsMinY, 1);
      expect(c.endPoint.y).toBeGreaterThan(0);
    }
    assertLFramePreserved(smart.reliefContours, smart.scanBounds.partsMinX, smart.scanBounds.partsMinY);
    expect(smart.reliefIntrusionCount).toBe(0);
    expect(checkContoursIntrudeParts(smart.cutContours, validation.parts)).toHaveLength(0);

    // Chế độ Chỉ khoanh chữ nhật -> 0 nhát xẻ khung
    const remOnly = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.RECT_ONLY,
      maxY: 1200,
    });
    expect(remOnly.rects).toHaveLength(1);
    expect(remOnly.reliefContours).toHaveLength(0);

    const opt = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.OPTIMAL,
      safeCutEnabled: true,
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    assertNonDecreasingPartMinX(opt.program.contours);
    assertFullRipCutAtEnd(opt.program.contours, 5765.2, 0, 1204);
    assertNoOutOfSheetPierceAtTop(opt.program.contours, 1200);
    assertValidSeYoungOutput(generateSeYoungCnc(opt.program));
  });

  it('Golden Test 572.CNC — Ngưỡng không phân biệt trục X/Y: giữ đủ cả mảng ngang (~580x235) lẫn mảng đứng (~200x621), khe >= 4 mm, 0 va chạm', () => {
    const { program, validation } = loadAdjusted('572.CNC');

    const plan = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });

    expect(plan.rects).toHaveLength(2);
    const hasHorizontal = plan.rects.some((r) => r.width >= 500 && r.height >= 100);
    const hasVertical = plan.rects.some((r) => r.height >= 500 && r.width >= 100);
    expect(hasHorizontal).toBe(true);
    expect(hasVertical).toBe(true);
    expect(plan.minRemnantClearanceMm).toBeGreaterThanOrEqual(4);
    expect(plan.reliefIntrusionCount).toBe(0);

    const opt = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.OPTIMAL,
      safeCutEnabled: true,
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    assertNonDecreasingPartMinX(opt.program.contours);
    assertFullRipCutAtEnd(opt.program.contours, 2816.2, 0, 1204);
    assertNoOutOfSheetPierceAtTop(opt.program.contours, 1200);
    assertValidSeYoungOutput(generateSeYoungCnc(opt.program));
  });

  it('Golden Test 292.CNC & 391.CNC — Bỏ chia nhịp máy móc top_frame_split; 292 về 0 nhát xẻ và 391 chỉ giữ 1 nhát xẻ mảng đặc nặng >= 0.15 m², 0 xâm nhập phôi', () => {
    for (const [filename, ripX, expectedReliefCount] of [
      ['292.CNC', 5967.2, 0],
      ['391.CNC', 5999.5, 1],
    ]) {
      const { program, validation } = loadAdjusted(filename);
      const smart = computeRemnantPlan(validation, {
        remnantMode: REMNANT_MODES.SMART,
        maxY: 1200,
      });

      expect(smart.rects).toHaveLength(0);
      expect(smart.reliefContours.filter((c) => c.reliefKind === 'top_frame_split')).toHaveLength(0);
      expect(smart.reliefContours).toHaveLength(expectedReliefCount);
      expect(smart.reliefIntrusionCount).toBe(0);
      expect(checkContoursIntrudeParts(smart.cutContours, validation.parts)).toHaveLength(0);
      assertLFramePreserved(smart.reliefContours, smart.scanBounds.partsMinX, smart.scanBounds.partsMinY);

      const remOnly = computeRemnantPlan(validation, {
        remnantMode: REMNANT_MODES.RECT_ONLY,
        maxY: 1200,
      });
      expect(remOnly.cutContours).toHaveLength(0);

      const opt = optimizeCuttingPath(program, {
        mode: OPTIMIZE_MODES.OPTIMAL,
        safeCutEnabled: true,
        remnantMode: REMNANT_MODES.SMART,
        maxY: 1200,
      });
      assertNonDecreasingPartMinX(opt.program.contours);
      assertFullRipCutAtEnd(opt.program.contours, ripX, 0, 1204);
      assertNoOutOfSheetPierceAtTop(opt.program.contours, 1200);
      assertValidSeYoungOutput(generateSeYoungCnc(opt.program));
    }
  });

  it('Golden Test 392.CNC — Tấm lưới dày đặc phôi nhỏ: 0 tôn thừa, 0 nhát xẻ khung, giữ nguyên 100% khung ngoài', () => {
    const { validation } = loadAdjusted('392.CNC');
    const smart = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });

    expect(smart.isDenseSmallPartGrid).toBe(true);
    expect(smart.polygons).toHaveLength(0);
    expect(smart.reliefContours).toHaveLength(0);
    expect(smart.cutContours).toHaveLength(0);
  });

  it('Khóa kỹ thuật #2 — Bảo vệ tấm lưới phôi nhỏ dài 5–6 m (>= 70% phôi nhỏ, 0 mảng đặc nặng >= 0.15 m²) không xẻ khung trên', () => {
    // Tạo chương trình giả lập dài 5600 mm gồm lưới dày đặc 150 phôi nhỏ 180x180 mm phủ đều cả tấm
    const lines = ['N00 G90', 'N01 G00 X0.0 Y0.0'];
    let n = 2;
    for (let col = 0; col < 25; col += 1) {
      const x1 = 4 + col * 220;
      const x2 = x1 + 180;
      for (let row = 0; row < 6; row += 1) {
        const y1 = 4 + row * 198;
        const y2 = y1 + 180;
        lines.push(`N${n++} G00 X${x1.toFixed(1)} Y${y1.toFixed(1)}`);
        lines.push(`N${n++} T01`);
        lines.push(`N${n++} G01 X${x2.toFixed(1)} Y${y1.toFixed(1)}`);
        lines.push(`N${n++} G01 X${x2.toFixed(1)} Y${y2.toFixed(1)}`);
        lines.push(`N${n++} G01 X${x1.toFixed(1)} Y${y2.toFixed(1)}`);
        lines.push(`N${n++} G01 X${x1.toFixed(1)} Y${y1.toFixed(1)}`);
        lines.push(`N${n++} T02`);
      }
    }
    lines.push(`N${n++} G00 X5600.0 Y0.0`);
    lines.push(`N${n++} T01`);
    lines.push(`N${n++} G01 X5600.0 Y1204.0`);
    lines.push(`N${n++} T02`);
    lines.push(`N${n++} M03`);

    const parsed = parseSeYoungCnc(lines.join('\r\n') + '\r\n');
    const validation = validateSheet(parsed, { maxY: 1200, excludeRipCutFromYCheck: true });
    const plan = computeRemnantPlan(validation, {
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    expect(plan.isDenseSmallPartGrid).toBe(true);
    expect(plan.reliefContours).toHaveLength(0);
  });

  it('Golden Test 197.CNC & 16617.CNC — Giữ tương thích 2 tệp gốc, nâng ngưỡng 0.15 m² trên 16617.CNC (0 nhát xẻ), so sánh công bằng 2 dòng và kéo thả 4 cạnh khung chữ nhật', () => {
    // 197.CNC
    const f197 = loadAdjusted('197.CNC');
    const plan197 = computeRemnantPlan(f197.validation, {
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    expect(plan197.rects.length).toBeGreaterThanOrEqual(1);
    expect(plan197.totalRemnantAreaM2).toBeGreaterThan(1.4);
    expect(plan197.minRemnantClearanceMm).toBeGreaterThanOrEqual(4);
    expect(measureMinClearanceToParts(plan197.remnantContours, f197.validation.parts)).toBeGreaterThanOrEqual(4);
    expect(plan197.reliefIntrusionCount).toBe(0);

    // Kéo thả 4 cạnh khung chữ nhật (clampRemnantRectEdge)
    const rect1 = plan197.rects[0];
    const draggedBottom = clampRemnantRectEdge(rect1, 'y1', 200, f197.validation, {
      maxY: 1200,
      clearanceMm: 4,
      otherRects: plan197.rects,
    });
    expect(draggedBottom.minClearanceMm).toBeGreaterThanOrEqual(4);
    expect(draggedBottom.y1).toBeGreaterThanOrEqual(676);

    const draggedTop = clampRemnantRectEdge(rect1, 'y2', 1400, f197.validation, {
      maxY: 1200,
      clearanceMm: 4,
      otherRects: plan197.rects,
    });
    expect(draggedTop.y2).toBeLessThanOrEqual(1200);

    // So sánh công bằng 2 dòng (Tệp gốc vs Tối Ưu) cho cả 3 chế độ bật (RECT_ONLY / CONTOUR_EXTEND / SMART)
    const cmpOff = compareCuttingModes(f197.program, {
      safeCutEnabled: true,
      remnantMode: REMNANT_MODES.OFF,
    });
    for (const mode of [REMNANT_MODES.RECT_ONLY, REMNANT_MODES.CONTOUR_EXTEND, REMNANT_MODES.SMART]) {
      const cmpOn = compareCuttingModes(f197.program, {
        safeCutEnabled: true,
        remnantMode: mode,
        maxY: 1200,
      });
      expect(cmpOn.comparisonRows).toHaveLength(2);
      const origRow = cmpOn.comparisonRows[0];
      const optRow = cmpOn.comparisonRows[1];
      expect(origRow.metrics.totalDistance).toBeGreaterThan(cmpOff.comparisonRows[0].metrics.totalDistance);
      expect(optRow.metrics.totalDistance).toBeGreaterThan(cmpOff.comparisonRows[1].metrics.totalDistance);
      expect(optRow.metrics.totalDistance).toBeLessThan(origRow.metrics.totalDistance);
      expect(optRow.totalDiffPercent).toBeLessThan(0);
      expect(cmpOn.optimized.remnantTravelMetrics.cutDistance).toBeGreaterThan(0);
      expect(cmpOn.optimized.remnantTravelMetrics.pierceCount).toBeGreaterThan(0);
    }

    // 16617.CNC — bỏ top_frame_split và nâng ngưỡng mảng đặc nặng lên 0.15 m² -> 0 nhát xẻ thừa
    const f16617 = loadAdjusted('16617.CNC');
    const plan16617 = computeRemnantPlan(f16617.validation, {
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    expect(plan16617.reliefContours).toHaveLength(0);
    expect(plan16617.reliefIntrusionCount).toBe(0);
    assertLFramePreserved(
      plan16617.reliefContours,
      plan16617.scanBounds.partsMinX,
      plan16617.scanBounds.partsMinY,
    );

    const opt16617 = optimizeCuttingPath(f16617.program, {
      mode: OPTIMIZE_MODES.OPTIMAL,
      safeCutEnabled: true,
      remnantMode: REMNANT_MODES.SMART,
      maxY: 1200,
    });
    assertNonDecreasingPartMinX(opt16617.program.contours);
    assertFullRipCutAtEnd(opt16617.program.contours, 5996.7, 0, 1204);
    assertNoOutOfSheetPierceAtTop(opt16617.program.contours, 1200);
    assertValidSeYoungOutput(generateSeYoungCnc(opt16617.program));
  });

  it('Kéo 4 cạnh khung tôn thừa tái sử dụng cache scanBounds/partGeos cho kết quả khớp tuyệt đối bản tính lại', () => {
    for (const fixtureName of ['304.CNC', '197.CNC']) {
      const f = loadAdjusted(fixtureName);
      const plan = computeRemnantPlan(f.validation, {
        remnantMode: REMNANT_MODES.SMART,
        maxY: 1200,
      });
      expect(plan.rects.length).toBeGreaterThanOrEqual(1);
      expect(Array.isArray(plan.partGeos)).toBe(true);
      const rect0 = plan.rects[0];
      const testCases = [
        ['y1', rect0.y1 - 300],
        ['y1', rect0.y1 + 60],
        ['y2', rect0.y2 - 80],
        ['y2', 1400],
        ['x1', rect0.x1 - 250],
        ['x2', rect0.x2 + 250],
      ];
      for (const [edgeKey, targetCoord] of testCases) {
        const uncached = clampRemnantRectEdge(rect0, edgeKey, targetCoord, f.validation, {
          maxY: 1200,
          clearanceMm: 4,
          otherRects: plan.rects,
        });
        const cached = clampRemnantRectEdge(rect0, edgeKey, targetCoord, f.validation, {
          maxY: 1200,
          clearanceMm: 4,
          otherRects: plan.rects,
          scanBounds: plan.scanBounds,
          partGeos: plan.partGeos,
        });
        expect(cached).toEqual(uncached);
      }
    }
  });
});
