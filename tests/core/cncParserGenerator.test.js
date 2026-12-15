import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateSeYoungCnc, parseSeYoungCnc } from '../../src/core/index.js';

const FIXTURES_DIR = resolve(process.cwd(), 'tests/fixtures/cnc');

function loadFixture(filename) {
  return readFileSync(resolve(FIXTURES_DIR, filename), 'utf8');
}

describe('cncParser & cncGenerator (Chuẩn SeYoung)', () => {
  it('lọc dòng chú thích lạ, đánh lại N00.., định dạng 1 thập phân không -0.0, kết thúc G00/M03 và CRLF', () => {
    const noisyInput = [
      '%',
      '(Header CAMduct SeYoung)',
      '; chú thích nội bộ',
      '// comment lạ',
      'N50 G00 X-0.04 Y10.26 Z0.0',
      'N51 T01',
      'N52 T10',
      'N53 G01 X100 Y10.24 Z0 (cạnh đáy)',
      'N54 G03 X100.0 Y30.2 R10.0',
      'DONG_RAC_KHONG_HOP_LE',
      'N55 T20',
      'N56 T02',
      'N99 M03',
    ].join('\n');

    const parsed = parseSeYoungCnc(noisyInput);
    expect(parsed.contours).toHaveLength(1);
    expect(parsed.hasEndMarker).toBe(true);
    expect(parsed.ignoredLines.length).toBe(5);
    expect(parsed.contours[0].segments).toHaveLength(2);
    expect(parsed.contours[0].segments[1]).toMatchObject({
      type: 'G03',
      to: { x: 100, y: 30.2 },
      radius: 10,
    });

    const output = generateSeYoungCnc(parsed);
    expect(output.includes('\r\n')).toBe(true);
    expect(output.endsWith('\r\n')).toBe(true);
    expect(output.includes('-0.0')).toBe(false);

    const lines = output.trimEnd().split('\r\n');
    expect(lines[0]).toBe('N00 G00 X0.0 Y10.3 Z0.0');
    expect(lines[1]).toBe('N01 T01');
    expect(lines[2]).toBe('N02 T10');
    expect(lines[3]).toBe('N03 G01 X100.0 Y10.2 Z0.0');
    expect(lines[4]).toBe('N04 G03 X100.0 Y30.2 R10.0');
    expect(lines[5]).toBe('N05 T20');
    expect(lines[6]).toBe('N06 T02');
    expect(lines[7]).toBe('N07 M03');
    expect(output.includes('G00 X0.0 Y0.0 Z0.0')).toBe(false);
  });

  it('Golden round-trip (parse -> generate -> parse) bảo toàn hình học 197.CNC', () => {
    const raw = loadFixture('197.CNC');
    const first = parseSeYoungCnc(raw);
    expect(first.ignoredLines).toHaveLength(0);
    expect(first.contours).toHaveLength(15);
    expect(first.stats.arcCount).toBe(8);

    const regenerated = generateSeYoungCnc(first);
    expect(regenerated.includes('\r\n')).toBe(true);
    expect(regenerated.includes('-0.0')).toBe(false);
    expect(regenerated.includes('G00 X0.0 Y0.0 Z0.0')).toBe(false);

    const regLines = regenerated.trimEnd().split('\r\n');
    expect(regLines[0].startsWith('N00 ')).toBe(true);
    expect(regLines[regLines.length - 2]).toMatch(/^N\d+\s+T02$/);
    expect(regLines[regLines.length - 1]).toMatch(/^N\d+\s+M03$/);

    const second = parseSeYoungCnc(regenerated);
    expect(second.contours).toHaveLength(first.contours.length);
    for (let i = 0; i < first.contours.length; i += 1) {
      expect(second.contours[i].startPoint).toEqual(first.contours[i].startPoint);
      expect(second.contours[i].endPoint).toEqual(first.contours[i].endPoint);
      expect(second.contours[i].isClosed).toBe(first.contours[i].isClosed);
      expect(second.contours[i].segments).toEqual(first.contours[i].segments);
    }
  });

  it('Golden round-trip (parse -> generate -> parse) bảo toàn hình học 16617.CNC', () => {
    const raw = loadFixture('16617.CNC');
    const first = parseSeYoungCnc(raw);
    expect(first.ignoredLines).toHaveLength(0);
    expect(first.contours).toHaveLength(50);
    expect(first.stats.arcCount).toBe(10);

    const regenerated = generateSeYoungCnc(first);
    const second = parseSeYoungCnc(regenerated);
    expect(second.contours).toHaveLength(first.contours.length);
    for (let i = 0; i < first.contours.length; i += 1) {
      expect(second.contours[i].segments).toEqual(first.contours[i].segments);
    }
  });

  it('Lọc dòng G00 trùng tọa độ lặp liền nhau trước đường cắt đứt cuối tấm trên cả 7 tệp mẫu thật', () => {
    const sevenFiles = [
      '252.CNC',
      '290.CNC',
      '292.CNC',
      '304.CNC',
      '572.CNC',
      '391.CNC',
      '392.CNC',
    ];
    for (const filename of sevenFiles) {
      const parsed = parseSeYoungCnc(loadFixture(filename));
      expect(parsed.ignoredLines).toHaveLength(0);
      expect(parsed.stats.duplicateG00RemovedCount).toBe(1);
      expect(parsed.duplicateG00Lines).toHaveLength(1);

      // Xuất lại không bao giờ chứa 2 dòng G00 liền nhau
      const out = generateSeYoungCnc(parsed);
      const lines = out.trimEnd().split('\r\n');
      for (let i = 1; i < lines.length; i += 1) {
        const bothG00 = /\bG00\b/.test(lines[i - 1]) && /\bG00\b/.test(lines[i]);
        expect(bothG00).toBe(false);
      }
    }
  });
});
