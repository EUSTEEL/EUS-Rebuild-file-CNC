import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  OPTIMIZE_MODES,
  adjustRipCut,
  buildSimulationTimeline,
  compareCuttingModes,
  computeSegmentLength,
  detectSmallPartIds,
  findPartAtPoint,
  generateSeYoungCnc,
  optimizeCuttingPath,
  parseSeYoungCnc,
  reanchorContourAtCleanG01,
  sampleTimelineAtDistance,
  validateSheet,
} from '../../src/core/index.js';

const FIXTURES_DIR = resolve(process.cwd(), 'tests/fixtures/cnc');

function loadFixture(filename) {
  return readFileSync(resolve(FIXTURES_DIR, filename), 'utf8');
}

function assertValidSeYoungFormat(cncText) {
  expect(cncText.includes('\r\n')).toBe(true);
  expect(cncText.endsWith('\r\n')).toBe(true);
  expect(cncText.includes('-0.0')).toBe(false);

  const lines = cncText.trimEnd().split('\r\n');
  expect(lines[0].startsWith('N00 ')).toBe(true);
  expect(lines[lines.length - 2]).toMatch(/^N\d+\s+G00 X0\.0 Y0\.0 Z0\.0$/);
  expect(lines[lines.length - 1]).toMatch(/^N\d+\s+M03$/);

  for (const line of lines) {
    const coordTokens = line.match(/[XYZR][+-]?\d+(?:\.\d+)?/g) || [];
    for (const token of coordTokens) {
      expect(token).toMatch(/^[XYZR]-?\d+\.\d$/);
    }
  }
}

function assertNoArcStartOrEnd(contours) {
  for (const c of contours) {
    expect(c.segments.length).toBeGreaterThan(0);
    expect(c.segments[0].type).toBe('G01');
    expect(c.segments[c.segments.length - 1].type).toBe('G01');
  }
}

describe('pathOptimizer (Hệ trục chuẩn máy Bodor — 3 chế độ, G01 sạch, cầu giữ phôi, cắt nối tiếp & mô phỏng)', () => {
  it('Golden Test 197.CNC: cả 3 chế độ xuất phát đầu tấm (X < 1500mm), không nhảy 6m, CĐ 3 < CĐ 1 & CĐ 2, lỗ trước & an toàn G02/G03', () => {
    const parsed = parseSeYoungCnc(loadFixture('197.CNC'));
    const { program } = adjustRipCut(parsed);
    const cmp = compareCuttingModes(program, {
      holesFirst: true,
      microJointEnabled: true,
      microJointMm: 0.8,
      bridgeCutEnabled: false,
    });

    expect(cmp.comparisonRows).toHaveLength(4);
    const origInter = cmp.original.metrics.interPartRapidDistance;
    const origRapid = cmp.original.metrics.rapidDistance;

    for (const modeId of Object.values(OPTIMIZE_MODES)) {
      const res = cmp.modes[modeId];
      expect(res.metrics.interPartRapidDistance).toBeLessThan(origInter);
      expect(res.metrics.rapidDistance).toBeLessThan(origRapid);
      expect(res.metrics.totalDistance).toBeLessThan(cmp.original.metrics.totalDistance);

      // Điểm cắt đầu tiên bắt buộc ở đầu tấm gần gốc (0,0): X < 1500mm (cấm nhảy 6m ra cuối tấm)
      expect(res.program.contours[0].startPoint.x).toBeLessThan(1500);
      // Đường cắt đứt cuối tấm (rip_cut) luôn đặt cuối cùng sát X_max
      const lastContour = res.program.contours[res.program.contours.length - 1];
      expect(lastContour.role).toBe('rip_cut');
      expect(lastContour.startPoint.x).toBeCloseTo(6008.9, 1);

      // Cấm bước nhảy không tải giữa các chi tiết vượt quá 2500mm (hết mũi tên bay 6m)
      let pos = { x: 0, y: 0 };
      for (const c of res.program.contours) {
        const jump = Math.hypot(c.startPoint.x - pos.x, c.startPoint.y - pos.y);
        expect(jump).toBeLessThan(2500);
        pos = c.endPoint;
      }

      // Không mở/kết thúc trên cung G02/G03
      assertNoArcStartOrEnd(res.program.contours);

      // Bảo toàn đúng 8 cung tròn G03 của 2 lỗ R6.5
      const arcCount = res.program.contours.reduce(
        (sum, c) => sum + c.segments.filter((s) => s.type === 'G02' || s.type === 'G03').length,
        0,
      );
      expect(arcCount).toBe(8);

      // Xuất .CNC đạt chuẩn 1 chữ số thập phân & parse lại sạch
      const output = generateSeYoungCnc(res.program);
      assertValidSeYoungFormat(output);
      const reparsed = parseSeYoungCnc(output);
      expect(reparsed.ignoredLines).toHaveLength(0);
      expect(reparsed.contours).toHaveLength(res.program.contours.length);

      // Mọi lỗ (role === 'hole') phải đứng trước chi tiết mẹ (partId === hole.parentId)
      for (let i = 0; i < res.program.contours.length; i += 1) {
        const c = res.program.contours[i];
        if (c.role !== 'hole') continue;
        const firstParentIdx = res.program.contours.findIndex(
          (other) => other.role === 'part' && other.partId === c.parentId,
        );
        expect(firstParentIdx).toBeGreaterThan(i);
      }
    }

    // Khóa bất đẳng thức: quãng không tải CĐ 3 thực sự ngắn hơn CĐ 1 và CĐ 2
    const m1 = cmp.modes[OPTIMIZE_MODES.CLUSTER_ZIGZAG].metrics;
    const m2 = cmp.modes[OPTIMIZE_MODES.NEAREST_PART].metrics;
    const m3 = cmp.modes[OPTIMIZE_MODES.SHORTEST_FREE].metrics;
    expect(m3.interPartRapidDistance).toBeLessThan(m1.interPartRapidDistance);
    expect(m3.interPartRapidDistance).toBeLessThan(m2.interPartRapidDistance);
    expect(m3.rapidDistance).toBeLessThan(m1.rapidDistance);
    expect(m3.rapidDistance).toBeLessThan(m2.rapidDistance);
  });

  it('Golden Test 16617.CNC: xuất phát đầu tấm (X < 1500mm), CĐ 3 < CĐ 1 & CĐ 2, bảo toàn 10 cung G02/G03 và tự lọc chi tiết nhỏ chừa cầu', () => {
    const parsed = parseSeYoungCnc(loadFixture('16617.CNC'));
    const { program } = adjustRipCut(parsed);
    const validation = validateSheet(program, { excludeRipCutFromYCheck: true });

    const autoSmall = detectSmallPartIds(validation.classifiedContours, 250);
    expect(autoSmall.size).toBeGreaterThan(0);

    const cmp = compareCuttingModes(program, {
      holesFirst: true,
      microJointEnabled: true,
      microJointMm: 0.8,
      smallPartMaxSideMm: 250,
      bridgeCutEnabled: false,
    });

    const origInter = cmp.original.metrics.interPartRapidDistance;
    const m1 = cmp.modes[OPTIMIZE_MODES.CLUSTER_ZIGZAG].metrics;
    const m2 = cmp.modes[OPTIMIZE_MODES.NEAREST_PART].metrics;
    const m3 = cmp.modes[OPTIMIZE_MODES.SHORTEST_FREE].metrics;

    expect(m1.interPartRapidDistance).toBeLessThan(origInter * 0.6);
    expect(m2.interPartRapidDistance).toBeLessThan(origInter * 0.65);
    expect(m3.interPartRapidDistance).toBeLessThan(origInter * 0.45);
    expect(m3.interPartRapidDistance).toBeLessThan(m1.interPartRapidDistance);
    expect(m3.interPartRapidDistance).toBeLessThan(m2.interPartRapidDistance);
    expect(m3.rapidDistance).toBeLessThan(m1.rapidDistance);
    expect(m3.rapidDistance).toBeLessThan(m2.rapidDistance);

    for (const modeId of Object.values(OPTIMIZE_MODES)) {
      const res = cmp.modes[modeId];
      // Điểm cắt đầu tiên bắt buộc ở đầu tấm X < 1500mm, cắt đứt cuối tấm ở cuối
      expect(res.program.contours[0].startPoint.x).toBeLessThan(1500);
      expect(res.program.contours[res.program.contours.length - 1].role).toBe('rip_cut');

      assertNoArcStartOrEnd(res.program.contours);

      // Bảo toàn toàn bộ 10 cung G02/G03 trên 5 chi tiết có cung tròn
      const arcCount = res.program.contours.reduce(
        (sum, c) => sum + c.segments.filter((s) => s.type === 'G02' || s.type === 'G03').length,
        0,
      );
      expect(arcCount).toBe(10);

      // Tạo đủ cầu giữ phôi cho nhóm chi tiết nhỏ
      expect(res.microJoints.length).toBe(autoSmall.size);
      for (const mj of res.microJoints) {
        expect(mj.gapMm).toBe(0.8);
      }

      const output = generateSeYoungCnc(res.program);
      assertValidSeYoungFormat(output);
    }
  });

  it('Cắt nối tiếp chi tiết mặc định tắt; khi bật sẽ giảm đục mồi và tự bỏ qua chi tiết đang chừa cầu giữ phôi', () => {
    const parsed = parseSeYoungCnc(loadFixture('197.CNC'));
    const { program } = adjustRipCut(parsed);

    const offRes = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.CLUSTER_ZIGZAG,
      microJointEnabled: false,
      bridgeCutEnabled: false,
    });
    expect(offRes.bridges).toHaveLength(0);

    const onRes = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.CLUSTER_ZIGZAG,
      microJointEnabled: false,
      bridgeCutEnabled: true,
    });
    expect(onRes.bridges.length).toBeGreaterThan(0);
    expect(onRes.metrics.pierceCount).toBeLessThan(offRes.metrics.pierceCount);

    // Bật chừa cầu giữ phôi lên một chi tiết vừa được nối cầu -> phải tự bỏ qua chi tiết đó
    const bridgedPartId = onRes.bridges[0].fromPartId;
    const withGapRes = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.CLUSTER_ZIGZAG,
      microJointEnabled: true,
      microJointMm: 0.7,
      microJointOverrides: { [bridgedPartId]: true },
      bridgeCutEnabled: true,
    });

    expect(withGapRes.microJoints.some((m) => m.partId === bridgedPartId)).toBe(true);
    for (const br of withGapRes.bridges) {
      expect(br.fromPartId).not.toBe(bridgedPartId);
      expect(br.toPartId).not.toBe(bridgedPartId);
    }

    // Xác minh dừng sớm trước khi khép vòng đúng ~0.7 mm
    const gappedContour = withGapRes.program.contours.find((c) => c.partId === bridgedPartId);
    expect(gappedContour).toBeDefined();
    const gapDist = Math.hypot(
      gappedContour.endPoint.x - gappedContour.startPoint.x,
      gappedContour.endPoint.y - gappedContour.startPoint.y,
    );
    expect(gapDist).toBeGreaterThanOrEqual(0.5);
    expect(gapDist).toBeLessThanOrEqual(1.0);
  });

  it('Điểm bắt đầu cắt luôn đặt trên đoạn thẳng G01 sạch (>= 15mm), né rãnh khía nhỏ và không mở/kết thúc trên G02/G03', () => {
    // Hình chữ nhật có rãnh khía nhỏ 3mm ở góc dưới-phải và 1 cung tròn G03 ở cạnh trên
    const synthetic = parseSeYoungCnc([
      'N00 G00 X100.0 Y0.0 Z0.0',
      'N01 T01',
      'N02 T10',
      'N03 G03 X100.0 Y40.0 R20.0',
      'N04 G01 X0.0 Y40.0 Z0.0',
      'N05 G01 X0.0 Y0.0 Z0.0',
      'N06 G01 X94.0 Y0.0 Z0.0',
      'N07 G01 X97.0 Y3.0 Z0.0',
      'N08 G01 X100.0 Y0.0 Z0.0',
      'N09 T20',
      'N10 T02',
      'N11 M03',
    ].join('\r\n'));

    const contour = synthetic.contours[0];
    // Cố tình đặt targetPoint ngay tại rãnh khía nhỏ & đầu cung tròn (100, 0)
    const anchored = reanchorContourAtCleanG01(contour, { x: 100, y: 0 });

    expect(anchored.segments[0].type).toBe('G01');
    expect(anchored.segments[anchored.segments.length - 1].type).toBe('G01');
    // Phải lùi vào trong đoạn G01 sạch (cách xa rãnh khía nhỏ tại X=94..100)
    expect(anchored.startPoint.x).toBeLessThanOrEqual(91.5);
    expect(computeSegmentLength(anchored.segments[0])).toBeGreaterThanOrEqual(2);
    expect(computeSegmentLength(anchored.segments[anchored.segments.length - 1])).toBeGreaterThanOrEqual(2);
  });

  it('cho phép bỏ chọn cắt lỗ trước biên ngoài (holesFirst: false) và giữ toàn vẹn hình học', () => {
    const parsed = parseSeYoungCnc(loadFixture('197.CNC'));
    const { program } = adjustRipCut(parsed);

    const resFalse = optimizeCuttingPath(program, {
      mode: OPTIMIZE_MODES.SHORTEST_FREE,
      holesFirst: false,
      microJointEnabled: false,
    });
    const holeIndices = resFalse.program.contours
      .map((c, idx) => (c.role === 'hole' ? idx : -1))
      .filter((idx) => idx >= 0);

    expect(holeIndices).toHaveLength(2);
    // Khi bỏ chọn holesFirst ở chế độ 3, các lỗ được dời xuống sau các chuỗi biên ngoài của chi tiết mẹ
    for (const hIdx of holeIndices) {
      const hole = resFalse.program.contours[hIdx];
      const lastParentIdx = resFalse.program.contours.reduce(
        (maxIdx, c, idx) => (c.role === 'part' && c.partId === hole.parentId ? idx : maxIdx),
        -1,
      );
      expect(hIdx).toBeGreaterThan(lastParentIdx);
    }
  });

  it('xây dựng timeline mô phỏng 2D chính xác và findPartAtPoint nhận diện đúng chi tiết khi bấm', () => {
    const parsed = parseSeYoungCnc(loadFixture('197.CNC'));
    const { program } = adjustRipCut(parsed);
    const validation = validateSheet(program, { excludeRipCutFromYCheck: true });

    const opt = optimizeCuttingPath(program, { mode: OPTIMIZE_MODES.CLUSTER_ZIGZAG });
    const timeline = buildSimulationTimeline(opt.program);

    expect(timeline.steps.length).toBeGreaterThan(20);
    expect(timeline.totalLength).toBeCloseTo(opt.metrics.totalDistance, 0);

    const atStart = sampleTimelineAtDistance(timeline, 0);
    expect(atStart.point.x).toBeCloseTo(0, 1);
    expect(atStart.point.y).toBeCloseTo(0, 1);

    const atMid = sampleTimelineAtDistance(timeline, timeline.totalLength / 2);
    expect(atMid.progress).toBeCloseTo(0.5, 2);

    const atEnd = sampleTimelineAtDistance(timeline, timeline.totalLength);
    expect(atEnd.currentKind).toBe('done');
    expect(atEnd.point.x).toBeCloseTo(0, 1);
    expect(atEnd.point.y).toBeCloseTo(0, 1);

    // Kiểm tra bấm vào tâm một chi tiết trên 197.CNC
    const samplePart = validation.parts[2];
    const cx = (samplePart.bounds.minX + samplePart.bounds.maxX) / 2;
    const cy = (samplePart.bounds.minY + samplePart.bounds.maxY) / 2;
    const hit = findPartAtPoint(validation, cx, cy);
    expect(hit).not.toBeNull();
    expect(hit.id).toBe(samplePart.id);
  });
});
