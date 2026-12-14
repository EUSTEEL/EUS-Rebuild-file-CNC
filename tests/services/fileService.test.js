import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import {
  buildBatchZipBlob,
  buildBatchZipFilename,
  buildRebuiltFilename,
  loadSampleCncFile,
} from '../../src/services/fileService.js';

describe('fileService — Xuất hàng loạt nhiều tấm .CNC đóng gói .ZIP', () => {
  it('Đóng gói 2 tấm mẫu 197.CNC & 16617.CNC vào .ZIP chuẩn và giải nén lại khớp 100%', async () => {
    const f1 = await loadSampleCncFile('197.CNC');
    const f2 = await loadSampleCncFile('16617.CNC');

    const entries = [
      { filename: buildRebuiltFilename(f1.name), content: f1.rawText },
      { filename: buildRebuiltFilename(f2.name), content: f2.rawText },
    ];

    expect(buildBatchZipFilename(entries.length)).toBe('EUS_CNC_rebuild_2_tam.zip');

    const blob = await buildBatchZipBlob(entries);
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.size).toBeGreaterThan(200);

    const arrayBuffer = await blob.arrayBuffer();
    const unpacked = await JSZip.loadAsync(arrayBuffer);
    const names = Object.keys(unpacked.files).sort();
    expect(names).toEqual(['16617_rebuild.CNC', '197_rebuild.CNC']);

    const text197 = await unpacked.file('197_rebuild.CNC').async('string');
    const text16617 = await unpacked.file('16617_rebuild.CNC').async('string');
    expect(text197).toBe(f1.rawText);
    expect(text16617).toBe(f2.rawText);
  });
});
