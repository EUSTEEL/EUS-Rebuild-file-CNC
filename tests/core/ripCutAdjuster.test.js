import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  adjustRipCut,
  computeRipCutYRange,
  generateSeYoungCnc,
  parseSeYoungCnc,
} from '../../src/core/index.js';

const FIXTURES_DIR = resolve(process.cwd(), 'tests/fixtures/cnc');

function loadFixture(filename) {
  return readFileSync(resolve(FIXTURES_DIR, filename), 'utf8');
}

describe('ripCutAdjuster (Bù khổ tôn thực, Edge Seek Y & cắt lố)', () => {
  it('tính đúng khoảng Y khi khóa Y >= 0 và khi mở khóa cho phép Y âm', () => {
    const locked = computeRipCutYRange({
      actualSheetWidthMm: 1205,
      edgeSeekOffsetY: 2,
      overcutMm: 1,
      clampYToZero: true,
    });
    expect(locked.yLow).toBe(0);
    expect(locked.yHigh).toBe(1204);

    const unlocked = computeRipCutYRange({
      actualSheetWidthMm: 1205,
      edgeSeekOffsetY: 2,
      overcutMm: 1,
      clampYToZero: false,
    });
    expect(unlocked.yLow).toBe(-3);
    expect(unlocked.yHigh).toBe(1204);
  });

  it('bù Rip Cut trên 197.CNC (X6008.9) cả khi khóa và mở khóa Y >= 0', () => {
    const parsed = parseSeYoungCnc(loadFixture('197.CNC'));

    // Khóa Y >= 0 (mặc định: khổ thực 1205, Edge Seek 2, cắt lố 1) -> Y0.0 .. Y1204.0
    const resLocked = adjustRipCut(parsed, { clampYToZero: true });
    expect(resLocked.adjusted).toBe(true);
    expect(resLocked.ripCutInfo.x).toBe(6008.9);
    expect(resLocked.ripCutInfo.adjustedStartY).toBe(0);
    expect(resLocked.ripCutInfo.adjustedEndY).toBe(1204);

    const cncLocked = generateSeYoungCnc(resLocked.program);
    expect(cncLocked).toContain('G00 X6008.9 Y0.0 Z0.0');
    expect(cncLocked).toContain('G01 X6008.9 Y1204.0 Z0.0');

    // Mở khóa Y >= 0 -> Y-3.0 .. Y1204.0
    const resUnlocked = adjustRipCut(parsed, { clampYToZero: false });
    expect(resUnlocked.adjusted).toBe(true);
    expect(resUnlocked.ripCutInfo.adjustedStartY).toBe(-3);
    expect(resUnlocked.ripCutInfo.adjustedEndY).toBe(1204);

    const cncUnlocked = generateSeYoungCnc(resUnlocked.program);
    expect(cncUnlocked).toContain('G00 X6008.9 Y-3.0 Z0.0');
    expect(cncUnlocked).toContain('G01 X6008.9 Y1204.0 Z0.0');

    // Không làm thay đổi chương trình gốc (bất biến)
    const originalRip = parsed.contours[parsed.contours.length - 1];
    expect(originalRip.startPoint.y).toBe(0);
    expect(originalRip.endPoint.y).toBe(1200);
  });

  it('bù Rip Cut trên 16617.CNC (X5996.7) với khổ thực 1203mm và 1206mm', () => {
    const parsed = parseSeYoungCnc(loadFixture('16617.CNC'));

    const res1203 = adjustRipCut(parsed, {
      actualSheetWidthMm: 1203,
      edgeSeekOffsetY: 2,
      overcutMm: 1,
      clampYToZero: true,
    });
    expect(res1203.ripCutInfo.x).toBe(5996.7);
    expect(res1203.ripCutInfo.adjustedStartY).toBe(0);
    expect(res1203.ripCutInfo.adjustedEndY).toBe(1202);

    const res1206 = adjustRipCut(parsed, {
      actualSheetWidthMm: 1206,
      edgeSeekOffsetY: 2,
      overcutMm: 1,
      clampYToZero: false,
    });
    expect(res1206.ripCutInfo.adjustedStartY).toBe(-3);
    expect(res1206.ripCutInfo.adjustedEndY).toBe(1205);
  });

  it('giữ đúng chiều cắt khi Rip Cut chạy từ trên xuống dưới (Y1200 -> Y0)', () => {
    const topDown = parseSeYoungCnc([
      'N00 G00 X10.0 Y10.0 Z0.0',
      'N01 T01',
      'N02 T10',
      'N03 G01 X200.0 Y10.0 Z0.0',
      'N04 G01 X200.0 Y200.0 Z0.0',
      'N05 G01 X10.0 Y200.0 Z0.0',
      'N06 G01 X10.0 Y10.0 Z0.0',
      'N07 T20',
      'N08 T02',
      'N09 G00 X300.0 Y1200.0 Z0.0',
      'N10 T01',
      'N11 T10',
      'N12 G01 X300.0 Y0.0 Z0.0',
      'N13 T20',
      'N14 T02',
      'N15 M03',
    ].join('\r\n'));

    const res = adjustRipCut(topDown, { clampYToZero: false });
    expect(res.adjusted).toBe(true);
    expect(res.ripCutInfo.alwaysFullCut).toBe(true);
    expect(res.ripCutInfo.adjustedStartY).toBe(1204);
    expect(res.ripCutInfo.adjustedEndY).toBe(-3);
  });
});
