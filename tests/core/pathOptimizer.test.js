import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CNC_GUARDRAILS,
  HOLE_CUT_MODES,
  OPTIMIZE_MODES,
  adjustRipCut,
  autoPilotOptimizeSheet,
  buildSimulationTimeline,
  compareCuttingModes,
  computeArcGeometry,
  detectSmallPartIds,
  findNearestStartOnHole,
  findPartAtPoint,
  generateSeYoungCnc,
  isBridgeSegmentSafe,
  optimizeCuttingPath,
  parseSeYoungCnc,
  reanchorContourAtCleanG01,
  resolveActiveMicroJointIds,
  sampleTimelineAtDistance,
  splitArcSegment,
  validateSheet,
} from '../../src/core/index.js';

const FIXTURES_DIR = resolve(process.cwd(), 'tests/fixtures/cnc');

function loadFixture(filename) {
  return readFileSync(resolve(FIXTURES_DIR, filename), 'utf8');
}

function assertValidSeYoungFormatNoReturnHome(cncText) {
  expect(cncText.includes('\r\n')).toBe(true);
  expect(cncText.endsWith('\r\n')).toBe(true);
  expect(cncText.includes('-0.0')).toBe(false);
  expect(cncText.includes('G00 X0.0 Y0.0 Z0.0')).toBe(false);

  const lines = cncText.trimEnd().split('\r\n');
  expect(lines[0].startsWith('N00 ')).toBe(true);
  expect(lines[lines.length - 2]).toMatch(/^N\d+\s+T02$/);
  expect(lines[lines.length - 1]).toMatch(/^N\d+\s+M03$/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (i > 0) {
      expect(/\bG00\b/.test(lines[i - 1]) && /\bG00\b/.test(line)).toBe(false);
    }
    const coordTokens = line.match(/[XYZR][+-]?\d+(?:\.\d+)?/g) || [];
    for (const token of coordTokens) {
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

describe('pathOptimizer Lát 3C-3 (Chế độ Tối Ưu, 2 chế độ lỗ Trước/Sau, Auto-Pilot 8 tổ hợp & Golden Test 10 tệp mẫu)', () => {
  it('Golden Test 197.CNC & 16617.CNC: bảng so sánh 2 dòng (Tệp gốc vs Tối Ưu), khóa Cắt An Toàn và xuất chuẩn SeYoung', () => {
    for (const filename of ['197.CNC', '16617.CNC']) {
      const parsed = parseSeYoungCnc(loadFixture(filename));
      const { program } = adjustRipCut(parsed);

      for (const safeCutEnabled of [true, false]) {
        const cmp = compareCuttingModes(program, {
          holeCutMode: HOLE_CUT_MODES.BEFORE,
          safeCutEnabled,
          microJointEnabled: false,
          bridgeCutEnabled: false,
        });

        expect(cmp.comparisonRows).toHaveLength(2);
        expect(cmp.comparisonRows[0].id).toBe('original');
        expect(cmp.comparisonRows[1].id).toBe(OPTIMIZE_MODES.OPTIMAL);

        const res = cmp.optimized;
        expect(res.metrics.rapidDistance).toBeLessThan(cmp.original.metrics.rapidDistance);
        expect(res.metrics.totalDistance).toBeLessThan(cmp.original.metrics.totalDistance);
        expect(res.program.contours[0].startPoint.x).toBeLessThan(1500);
        expect(res.program.contours[res.program.contours.length - 1].role).toBe('rip_cut');

        if (safeCutEnabled) {
          assertNonDecreasingPartMinX(res.program.contours);
        }

        const output = generateSeYoungCnc(res.program);
        assertValidSeYoungFormatNoReturnHome(output);
        const reparsed = parseSeYoungCnc(output);
        expect(reparsed.ignoredLines).toHaveLength(0);
        expect(reparsed.contours).toHaveLength(res.program.contours.length);
      }
    }
  });

  it('Toán học chia cung tròn G02/G03 chuẩn R (< 180°, giữ đúng tâm & chiều cung) trên cung lớn 252.CNC (R2278.9) và 304.CNC (R707)', () => {
    const bigArcs = [
      {
        label: '252 R2278.9',
        seg: { type: 'G02', from: { x: 1875.5, y: 1176.5, z: 0 }, to: { x: 2175.7, y: 46.0, z: 0 }, radius: 2278.9 },
      },
      {
        label: '304 R707',
        seg: { type: 'G02', from: { x: 123.0, y: 829.0, z: 0 }, to: { x: 829.0, y: 122.0, z: 0 }, radius: 707.0 },
      },
    ];

    for (const { seg } of bigArcs) {
      const orig = computeArcGeometry(seg.from, seg.to, seg.radius, seg.type);
      expect(orig).not.toBeNull();

      for (const u of [0.25, 0.5, 0.75]) {
        const res = splitArcSegment(seg, u);
        expect(res).not.toBeNull();
        expect(res.firstSegments.length).toBeGreaterThanOrEqual(1);
        expect(res.secondSegments.length).toBeGreaterThanOrEqual(1);

        const allSubs = [...res.firstSegments, ...res.secondSegments];
        let sumSweep = 0;
        for (const sub of allSubs) {
          expect(sub.type).toBe(seg.type);
          expect(sub.radius).toBeGreaterThan(0);
          const g = computeArcGeometry(sub.from, sub.to, sub.radius, sub.type);
          expect(g).not.toBeNull();
          expect(g.isCCW).toBe(orig.isCCW);
          expect(Math.abs(g.sweep)).toBeLessThan(Math.PI);
          sumSweep += Math.abs(g.sweep);

          // Sai số biên dạng tại điểm giữa cung con so với đường tròn gốc phải <= 0.1 mm
          const midAng = g.startAngle + g.sweep * 0.5;
          const mx = g.cx + g.radius * Math.cos(midAng);
          const my = g.cy + g.radius * Math.sin(midAng);
          const radDev = Math.abs(Math.hypot(mx - orig.cx, my - orig.cy) - orig.radius);
          expect(radDev).toBeLessThanOrEqual(0.1);
        }
        expect(sumSweep).toBeCloseTo(Math.abs(orig.sweep), 2);
      }
    }
  });

  it('Golden Test 290.CNC: không bỏ sót 2 chi tiết Cấp 2 (#5, #8), luôn cắt #5 trước #6 và #8 trước #9 ở cả 2 chế độ lỗ Trước/Sau', () => {
    const parsed = parseSeYoungCnc(loadFixture('290.CNC'));
    const { program } = adjustRipCut(parsed);

    for (const holeCutMode of [HOLE_CUT_MODES.BEFORE, HOLE_CUT_MODES.AFTER]) {
      const opt = optimizeCuttingPath(program, {
        safeCutEnabled: true,
        holeCutMode,
        bridgeCutEnabled: false,
      });

      // Phải đủ 13/13 contours (không được rớt #5 và #8!)
      expect(opt.program.contours).toHaveLength(13);
      const idxOf = (id) => opt.program.contours.findIndex((c) => c.partId === id);
      expect(idxOf(5)).toBeGreaterThanOrEqual(0);
      expect(idxOf(8)).toBeGreaterThanOrEqual(0);
      expect(idxOf(6)).toBeGreaterThanOrEqual(0);
      expect(idxOf(9)).toBeGreaterThanOrEqual(0);

      // Bất biến vật lý: phôi Cấp 2 luôn cắt trước lỗ Cấp 1 bao quanh nó
      expect(idxOf(5)).toBeLessThan(idxOf(6));
      expect(idxOf(8)).toBeLessThan(idxOf(9));

      // Mô phỏng & xuất G-code đủ 13 contour
      const timeline = buildSimulationTimeline(opt.program);
      expect(timeline.totalLength).toBeCloseTo(opt.metrics.totalDistance, 0);
      const cnc = generateSeYoungCnc(opt.program);
      assertValidSeYoungFormatNoReturnHome(cnc);
      expect(parseSeYoungCnc(cnc).contours).toHaveLength(13);
    }
  });

  it('Golden Test 292.CNC & 572.CNC: ép cắt toàn bộ đường chia dấu ngã trước khung ngoài ở cả 2 chế độ lỗ và giảm mạnh không tải', () => {
    for (const [filename, expectedDividers] of [
      ['292.CNC', 18],
      ['572.CNC', 54],
    ]) {
      const parsed = parseSeYoungCnc(loadFixture(filename));
      const { program } = adjustRipCut(parsed);
      const val = validateSheet(program, { excludeRipCutFromYCheck: true });
      expect(val.camductErrors).toHaveLength(0);
      expect(val.dividers).toHaveLength(expectedDividers);

      for (const holeCutMode of [HOLE_CUT_MODES.BEFORE, HOLE_CUT_MODES.AFTER]) {
        const cmp = compareCuttingModes(program, {
          safeCutEnabled: true,
          holeCutMode,
          bridgeCutEnabled: false,
        });
        const contours = cmp.optimized.program.contours;

        // Mọi đường chia dấu ngã bắt buộc cắt trước khung ngoài cha của nó
        let checkedDividers = 0;
        for (let i = 0; i < contours.length; i += 1) {
          if (contours[i].role !== 'internal_divider') continue;
          checkedDividers += 1;
          const parentIdx = contours.findIndex(
            (c) => c.role === 'part' && c.partId === contours[i].parentId,
          );
          expect(parentIdx).toBeGreaterThan(i);
        }
        expect(checkedDividers).toBe(expectedDividers);
        expect(cmp.optimized.metrics.rapidDistance).toBeLessThan(cmp.original.metrics.rapidDistance * 0.65);
        assertValidSeYoungFormatNoReturnHome(generateSeYoungCnc(cmp.optimized.program));
      }
    }
  });

  it('Golden Test 252.CNC & 304.CNC: chia cung tròn lớn (R2278.9 / R707), 2 chế độ lỗ Trước/Sau và Cắt nối cầu sạch qua khe cung', () => {
    const p252 = adjustRipCut(parseSeYoungCnc(loadFixture('252.CNC'))).program;
    const v252 = validateSheet(p252, { excludeRipCutFromYCheck: true });
    const opt252Before = optimizeCuttingPath(p252, { safeCutEnabled: true, holeCutMode: HOLE_CUT_MODES.BEFORE });
    for (let i = 0; i < opt252Before.program.contours.length; i += 1) {
      const c = opt252Before.program.contours[i];
      if (c.role !== 'hole') continue;
      const pIdx = opt252Before.program.contours.findIndex((o) => o.role === 'part' && o.partId === c.parentId);
      expect(pIdx).toBeGreaterThan(i);
    }

    // 252.CNC: kiểm chứng khe ~6 mm giữa 2 lưng cung lớn R2278.9 (#3 <-> #6) an toàn tuyệt đối & tối ưu giảm mạnh không tải
    expect(
      isBridgeSegmentSafe(
        { x: 2107.2, y: 600.4 },
        { x: 2113.0, y: 602.0 },
        3,
        6,
        v252,
        25,
      ),
    ).toBe(true);
    const cmp252 = compareCuttingModes(p252, {
      safeCutEnabled: true,
      holeCutMode: HOLE_CUT_MODES.BEFORE,
      bridgeCutEnabled: true,
    });
    expect(cmp252.optimized.metrics.rapidDistance).toBeLessThan(
      cmp252.original.metrics.rapidDistance * 0.65,
    );
    assertValidSeYoungFormatNoReturnHome(generateSeYoungCnc(cmp252.optimized.program));

    // 304.CNC: nối cầu sạch trên lưng cung R707 (khe 4.1–6.1 mm) với 0 va chạm
    const p304 = adjustRipCut(parseSeYoungCnc(loadFixture('304.CNC'))).program;
    const v304 = validateSheet(p304, { excludeRipCutFromYCheck: true });
    const cmp304 = compareCuttingModes(p304, {
      safeCutEnabled: true,
      holeCutMode: HOLE_CUT_MODES.BEFORE,
      bridgeCutEnabled: true,
    });
    expect(cmp304.optimized.bridges.length).toBeGreaterThanOrEqual(2);
    expect(cmp304.optimized.metrics.rapidDistance).toBeLessThan(cmp304.original.metrics.rapidDistance * 0.7);
    for (const br of cmp304.optimized.bridges) {
      expect(isBridgeSegmentSafe(br.from, br.to, br.fromPartId, br.toPartId, v304, 25)).toBe(true);
    }
    assertValidSeYoungFormatNoReturnHome(generateSeYoungCnc(cmp304.optimized.program));
  });

  it('Golden Test chống va chạm tuyệt đối Cắt nối cầu (0 va chạm kể cả cung tròn) trên 8 tệp mẫu xưởng', () => {
    const eightFiles = [
      '641.CNC',
      '252.CNC',
      '290.CNC',
      '292.CNC',
      '304.CNC',
      '572.CNC',
      '391.CNC',
      '392.CNC',
    ];
    for (const filename of eightFiles) {
      const parsed = parseSeYoungCnc(loadFixture(filename));
      const { program } = adjustRipCut(parsed);
      const val = validateSheet(program, { excludeRipCutFromYCheck: true });

      for (const safeCutEnabled of [true, false]) {
        const opt = optimizeCuttingPath(program, {
          safeCutEnabled,
          holeCutMode: HOLE_CUT_MODES.BEFORE,
          bridgeCutEnabled: true,
        });
        for (const br of opt.bridges) {
          expect(
            isBridgeSegmentSafe(br.from, br.to, br.fromPartId, br.toPartId, val, 25),
          ).toBe(true);
        }
        assertValidSeYoungFormatNoReturnHome(generateSeYoungCnc(opt.program));
      }
    }
  }, 15000);

  it('Auto-Pilot Lát 3C-3: đánh giá đủ 8 tổ hợp, luật hòa ưu tiên ít đục mồi hơn, ngưỡng tắt An Toàn 3%, tự bật Gap và tốc độ xử lý 10 tệp', () => {
    const allTenFiles = [
      '641.CNC',
      '252.CNC',
      '290.CNC',
      '292.CNC',
      '304.CNC',
      '572.CNC',
      '391.CNC',
      '392.CNC',
      '197.CNC',
      '16617.CNC',
    ];

    const t0 = performance.now();
    const results = {};
    for (const filename of allTenFiles) {
      const { program } = adjustRipCut(parseSeYoungCnc(loadFixture(filename)));
      const res = autoPilotOptimizeSheet(program, { unsafeMinExtraGainPct: 3 });
      results[filename] = res;

      expect(res.summary.evaluatedCount).toBe(8);
      expect(res.summary.bestSafe).toBeDefined();
      expect(res.summary.bestUnsafe).toBeDefined();
      expect([HOLE_CUT_MODES.BEFORE, HOLE_CUT_MODES.AFTER]).toContain(res.config.holeCutMode);

      // Luật ngưỡng 3%: chỉ tự tắt Cắt An Toàn khi unsafeExtraGainPct >= 3%
      if (res.summary.unsafeExtraGainPct >= 3) {
        expect(res.config.safeCutEnabled).toBe(false);
      } else {
        expect(res.config.safeCutEnabled).toBe(true);
      }
    }
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(8000);

    // Tự động bật Gap chỉ trên tấm có phôi nhỏ (391, 392); 641 & 5 tấm lớn giữ Tắt
    expect(results['391.CNC'].config.microJointEnabled).toBe(true);
    expect(results['392.CNC'].config.microJointEnabled).toBe(true);
    for (const f of ['641.CNC', '252.CNC', '290.CNC', '292.CNC', '304.CNC', '572.CNC']) {
      expect(results[f].config.microJointEnabled).toBe(false);
    }

    // Kiểm chứng quyết định An Toàn thực tế với ngưỡng 3%
    expect(results['641.CNC'].config.safeCutEnabled).toBe(true);
    expect(results['252.CNC'].config.safeCutEnabled).toBe(true);
    expect(results['290.CNC'].config.safeCutEnabled).toBe(true);
    expect(results['304.CNC'].config.safeCutEnabled).toBe(true);
    expect(results['292.CNC'].config.safeCutEnabled).toBe(false);
    expect(results['572.CNC'].config.safeCutEnabled).toBe(false);
    expect(results['391.CNC'].config.safeCutEnabled).toBe(false);
    expect(results['392.CNC'].config.safeCutEnabled).toBe(false);

    // Kiểm chứng quy tắc ưu tiên điểm đục mồi: bật Cắt nối cầu trên 641, 197, 16617 (smart) và trên 304 & 290 (off);
    // riêng 304 & 290 (smart) sau khi khóa đường cắt đứt Bodor luôn đi 0 -> 1204 có phương án không nối cầu ngắn hơn thực tế
    expect(results['641.CNC'].config.bridgeCutEnabled).toBe(true);
    expect(results['197.CNC'].config.bridgeCutEnabled).toBe(true);
    expect(results['16617.CNC'].config.bridgeCutEnabled).toBe(true);
    for (const f of ['304.CNC', '290.CNC']) {
      const rOff = autoPilotOptimizeSheet(
        adjustRipCut(parseSeYoungCnc(loadFixture(f))).program,
        { remnantMode: 'off', unsafeMinExtraGainPct: 3 },
      );
      expect(rOff.config.bridgeCutEnabled, `${f} (off) phải ưu tiên bật Cắt nối cầu`).toBe(true);
    }

    // Kiểm chứng ngưỡng tùy chỉnh cao hơn (10%): 292 (~3.1%) & 572 (~5.7%) giữ An Toàn, còn 391 (~14%) & 392 (~21.6%) vẫn tắt An Toàn
    const r292Strict = autoPilotOptimizeSheet(
      adjustRipCut(parseSeYoungCnc(loadFixture('292.CNC'))).program,
      { unsafeMinExtraGainPct: 10 },
    );
    expect(r292Strict.config.safeCutEnabled).toBe(true);
    const r572Strict = autoPilotOptimizeSheet(
      adjustRipCut(parseSeYoungCnc(loadFixture('572.CNC'))).program,
      { unsafeMinExtraGainPct: 10 },
    );
    expect(r572Strict.config.safeCutEnabled).toBe(true);
    const r392Strict = autoPilotOptimizeSheet(
      adjustRipCut(parseSeYoungCnc(loadFixture('392.CNC'))).program,
      { unsafeMinExtraGainPct: 10 },
    );
    expect(r392Strict.config.safeCutEnabled).toBe(false);
  }, 15000);

  it('Gap giữ phôi: mặc định Tắt, ngưỡng X <= 50 hoặc 2 chiều <= 200 bắt đúng 38/38 trên 392.CNC, 84/191 trên 391.CNC và 0/6 tấm lớn (gồm 641.CNC)', () => {
    expect(CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.ENABLED).toBe(false);
    expect(CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.AUTO_MAX_X_MM).toBe(50);
    expect(CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.AUTO_BOTH_MAX_MM).toBe(200);

    const v392 = validateSheet(parseSeYoungCnc(loadFixture('392.CNC')));
    const gap392 = detectSmallPartIds(v392.classifiedContours);
    expect(gap392.size).toBe(38);
    expect(v392.parts).toHaveLength(38);

    const v391 = validateSheet(parseSeYoungCnc(loadFixture('391.CNC')));
    const gap391 = detectSmallPartIds(v391.classifiedContours);
    expect(gap391.size).toBe(84);
    expect(v391.parts).toHaveLength(191);

    for (const largeFile of ['641.CNC', '252.CNC', '290.CNC', '292.CNC', '304.CNC', '572.CNC']) {
      const vLarge = validateSheet(parseSeYoungCnc(loadFixture(largeFile)));
      expect(detectSmallPartIds(vLarge.classifiedContours).size).toBe(0);
    }

    // Kiểm tra công tắc riêng theo từng file: khi tắt công tắc file vẫn bật riêng được 1 phôi bằng override thủ công
    const manualOnly = resolveActiveMicroJointIds(v392, {
      microJointEnabled: false,
      microJointOverrides: { [v392.parts[0].id]: true },
    });
    expect(Array.from(manualOnly)).toEqual([v392.parts[0].id]);
  });

  it('Ngưỡng tiết kiệm xẻ nửa (splitHalfMinSavingPerPierceMm) hoạt động đúng và cho phép tùy chỉnh', () => {
    const p392 = adjustRipCut(parseSeYoungCnc(loadFixture('392.CNC'))).program;
    const highThreshold = optimizeCuttingPath(p392, {
      safeCutEnabled: true,
      splitHalfMinSavingPerPierceMm: 999,
    });
    const lowThreshold = optimizeCuttingPath(p392, {
      safeCutEnabled: true,
      splitHalfMinSavingPerPierceMm: 10,
    });
    expect(highThreshold.metrics.pierceCount).toBe(39);
    expect(lowThreshold.metrics.pierceCount).toBeGreaterThanOrEqual(highThreshold.metrics.pierceCount);
  });

  it('Mở cắt tại điểm góc cung tròn, lỗ gần đầu cắt nhất, đặt điểm bắt đầu thủ công và findPartAtPoint (kể cả phôi Cấp 2)', () => {
    const parsed197 = parseSeYoungCnc(loadFixture('197.CNC'));
    const roundHole = parsed197.contours[0];
    const nearest = findNearestStartOnHole(roundHole, { x: 500, y: 253 });
    expect(nearest).not.toBeNull();
    expect(nearest.point.x).toBeCloseTo(504.6, 1);

    const { program } = adjustRipCut(parsed197);
    const val197 = validateSheet(program, { excludeRipCutFromYCheck: true });
    const samplePart = val197.parts[2];
    const customTarget = { x: samplePart.bounds.maxX, y: samplePart.bounds.maxY };
    const opt = optimizeCuttingPath(program, {
      safeCutEnabled: true,
      customStartPoints: { [samplePart.id]: customTarget },
    });
    const pinned = opt.program.contours.find((c) => c.partId === samplePart.id);
    expect(pinned?.hasCustomStart).toBe(true);

    const timeline = buildSimulationTimeline(opt.program);
    const atEnd = sampleTimelineAtDistance(timeline, timeline.totalLength);
    expect(atEnd.currentKind).toBe('done');
    expect(atEnd.point.x).toBeCloseTo(6008.9, 1);

    // Kiểm tra findPartAtPoint bắt đúng phôi Cấp 2 (#5) trên 290.CNC khi bấm vào tâm phôi #5
    const v290 = validateSheet(parseSeYoungCnc(loadFixture('290.CNC')));
    const p5 = v290.parts.find((p) => p.id === 5);
    const hit5 = findPartAtPoint(
      v290,
      (p5.bounds.minX + p5.bounds.maxX) / 2,
      (p5.bounds.minY + p5.bounds.maxY) / 2,
    );
    expect(hit5?.id).toBe(5);

    // Reanchor giữ đúng điểm góc cung tròn
    const synthetic = parseSeYoungCnc([
      'N00 G00 X0.0 Y0.0 Z0.0', 'N01 T01', 'N02 T10',
      'N03 G01 X100.0 Y0.0 Z0.0', 'N04 G03 X100.0 Y40.0 R20.0',
      'N05 G01 X0.0 Y40.0 Z0.0', 'N06 G01 X0.0 Y0.0 Z0.0',
      'N07 T20', 'N08 T02', 'N09 M03',
    ].join('\r\n'));
    const anchored = reanchorContourAtCleanG01(synthetic.contours[0], { x: 102, y: 41 });
    expect(anchored.startPoint).toEqual({ x: 100, y: 40, z: 0 });
  });
});
