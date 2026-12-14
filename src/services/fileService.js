import JSZip from 'jszip';
import sample197Raw from '../../tests/fixtures/cnc/197.CNC?raw';
import sample16617Raw from '../../tests/fixtures/cnc/16617.CNC?raw';

/**
 * Lớp dịch vụ I/O cho tệp .CNC (SeYoung/Bodor), đóng gói .ZIP hàng loạt và tách .PDF (CAMduct).
 */

const BUNDLED_SAMPLES = Object.freeze({
  '197.CNC': sample197Raw,
  '16617.CNC': sample16617Raw,
});

export async function readCncFile(file) {
  if (!file) {
    throw new Error('Không có tệp đầu vào.');
  }
  const rawText = await file.text();
  return {
    name: file.name,
    rawText,
  };
}

export async function readCncFiles(fileList) {
  const files = Array.from(fileList || []).filter((f) =>
    /\.cnc$/i.test(f.name),
  );
  return Promise.all(files.map((file) => readCncFile(file)));
}

export async function loadSampleCncFile(filename) {
  const bundled = BUNDLED_SAMPLES[filename];
  if (typeof bundled === 'string') {
    return {
      name: filename,
      rawText: bundled,
    };
  }
  throw new Error(`Không tìm thấy tệp mẫu ${filename}.`);
}

export function buildRebuiltFilename(originalName) {
  const base = (originalName || 'output.CNC').replace(/\.cnc$/i, '');
  return `${base}_rebuild.CNC`;
}

export function buildBatchZipFilename(count) {
  const safeCount = Math.max(1, Number(count) || 1);
  return `EUS_CNC_rebuild_${safeCount}_tam.zip`;
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function exportCncFile(content, filename) {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  triggerBlobDownload(blob, filename || 'output_rebuild.CNC');
}

/**
 * Đóng gói nhiều tệp .CNC đã tối ưu vào 1 gói nén .ZIP (tránh trùng tên tệp).
 * @param {Array<{ filename: string, content: string }>} entries
 * @returns {Promise<Blob>}
 */
export async function buildBatchZipBlob(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('Không có tấm nào để xuất hàng loạt.');
  }

  const zip = new JSZip();
  const usedNames = new Set();

  for (const item of entries) {
    if (!item || typeof item.content !== 'string') continue;
    let name = item.filename || 'output_rebuild.CNC';
    if (usedNames.has(name.toLowerCase())) {
      const base = name.replace(/\.cnc$/i, '');
      let suffix = 2;
      while (usedNames.has(`${base}_${suffix}.CNC`.toLowerCase())) {
        suffix += 1;
      }
      name = `${base}_${suffix}.CNC`;
    }
    usedNames.add(name.toLowerCase());
    zip.file(name, item.content);
  }

  return zip.generateAsync({
    type: 'blob',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
}

export async function exportBatchCncZip(entries, zipFilename) {
  const blob = await buildBatchZipBlob(entries);
  triggerBlobDownload(blob, zipFilename || buildBatchZipFilename(entries.length));
}

export async function splitCamductPdf(_file) {
  throw new Error('Chưa triển khai tách trang PDF CAMduct (chờ tệp mẫu .PDF thật).');
}
