import sample197Raw from '../../tests/fixtures/cnc/197.CNC?raw';
import sample16617Raw from '../../tests/fixtures/cnc/16617.CNC?raw';

/**
 * Lớp dịch vụ I/O cho file .CNC (SeYoung/Bodor) và .PDF (CAMduct).
 */

const BUNDLED_SAMPLES = Object.freeze({
  '197.CNC': sample197Raw,
  '16617.CNC': sample16617Raw,
});

export async function readCncFile(file) {
  if (!file) {
    throw new Error('Không có file đầu vào.');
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
  throw new Error(`Không tìm thấy file mẫu ${filename}.`);
}

export function buildRebuiltFilename(originalName) {
  const base = (originalName || 'output.CNC').replace(/\.cnc$/i, '');
  return `${base}_rebuild.CNC`;
}

export function exportCncFile(content, filename) {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || 'output_rebuild.CNC';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function splitCamductPdf(_file) {
  throw new Error('Chưa triển khai splitCamductPdf (dự kiến Đợt sau).');
}
