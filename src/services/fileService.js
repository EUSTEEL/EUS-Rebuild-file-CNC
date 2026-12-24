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

export const BACKUP_SUBDIR_NAME = '_BanGoc_CAMduct';
export const REBUILD_LOG_FILENAME = '.eus-rebuild-log.json';

/**
 * Kiểm tra trình duyệt có hỗ trợ chọn/ghi thư mục cục bộ trực tiếp hay không (Chrome/Edge).
 */
export function isDirectoryAccessSupported() {
  return (
    typeof globalThis !== 'undefined' &&
    typeof globalThis.showDirectoryPicker === 'function'
  );
}

/**
 * Tạo mã nhận diện nội dung tệp .CNC xác định (chuẩn hóa xuống dòng, không phụ thuộc Web Crypto).
 */
export function computeCncContentSignature(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
    h2 = (h2 << 13) | (h2 >>> 19);
  }
  const hex1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const hex2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `v1-${normalized.length}-${hex1}${hex2}`;
}

function normalizeLogKey(filename) {
  return String(filename || '').trim().toLowerCase();
}

function createEmptyRebuildLog() {
  return {
    version: 1,
    updatedAt: null,
    files: {},
  };
}

async function ensureDirectoryPermission(dirHandle, mode = 'readwrite') {
  if (!dirHandle) return false;
  if (typeof dirHandle.queryPermission !== 'function') {
    return true;
  }
  const current = await dirHandle.queryPermission({ mode });
  if (current === 'granted') return true;
  if (typeof dirHandle.requestPermission === 'function') {
    const requested = await dirHandle.requestPermission({ mode });
    return requested === 'granted';
  }
  return false;
}

async function writeTextToFileHandle(fileHandle, content) {
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(content);
    await writable.close();
  } catch (err) {
    if (typeof writable.abort === 'function') {
      try {
        await writable.abort();
      } catch {
        // Bỏ qua lỗi phụ khi hủy luồng ghi
      }
    }
    throw err;
  }
}

async function readTextIfFileExists(dirHandle, filename) {
  try {
    const handle = await dirHandle.getFileHandle(filename);
    const file = await handle.getFile();
    return await file.text();
  } catch {
    return null;
  }
}

async function iterateDirectoryEntries(dirHandle) {
  const entries = [];
  if (typeof dirHandle.values === 'function') {
    for await (const entry of dirHandle.values()) {
      entries.push(entry);
    }
  } else if (typeof dirHandle.entries === 'function') {
    for await (const [, entry] of dirHandle.entries()) {
      entries.push(entry);
    }
  }
  return entries;
}

export async function readRebuildLog(dirHandle) {
  if (!dirHandle) return createEmptyRebuildLog();
  try {
    const raw = await readTextIfFileExists(dirHandle, REBUILD_LOG_FILENAME);
    if (!raw) return createEmptyRebuildLog();
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.files !== 'object') {
      return createEmptyRebuildLog();
    }
    const normalizedFiles = {};
    for (const [k, v] of Object.entries(parsed.files)) {
      if (!v || typeof v !== 'object') continue;
      normalizedFiles[normalizeLogKey(k)] = {
        filename: v.filename || k,
        exportedSignature: typeof v.exportedSignature === 'string' ? v.exportedSignature : null,
        originalSignature: typeof v.originalSignature === 'string' ? v.originalSignature : null,
        updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : null,
      };
    }
    return {
      version: Number(parsed.version) || 1,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
      files: normalizedFiles,
    };
  } catch {
    return createEmptyRebuildLog();
  }
}

export async function writeRebuildLog(dirHandle, logData) {
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    files: logData?.files || {},
  };
  const fileHandle = await dirHandle.getFileHandle(REBUILD_LOG_FILENAME, { create: true });
  await writeTextToFileHandle(fileHandle, `${JSON.stringify(payload, null, 2)}\n`);
  return payload;
}

export async function pickTargetDirectory() {
  if (!isDirectoryAccessSupported()) {
    throw new Error('Trình duyệt hiện tại không hỗ trợ chọn thư mục trực tiếp. Vui lòng dùng Chrome hoặc Edge.');
  }
  try {
    return await globalThis.showDirectoryPicker({ mode: 'readwrite' });
  } catch (err) {
    if (err?.name === 'AbortError') {
      return null;
    }
    throw err;
  }
}

/**
 * Mở thư mục cục bộ (Google Drive / máy tính) và quét toàn bộ tệp .CNC ở cấp thư mục đó.
 * Tự bỏ qua thư mục con `_BanGoc_CAMduct` và mọi tệp ẩn (bắt đầu bằng dấu chấm).
 * Tự đối chiếu `.eus-rebuild-log.json` để đánh dấu tệp đã tối ưu, tránh chạy lặp.
 */
export async function openCncDirectory(options = {}) {
  let dirHandle = options?.dirHandle || null;
  if (!dirHandle) {
    dirHandle = await pickTargetDirectory();
    if (!dirHandle) return null;
  }

  const log = await readRebuildLog(dirHandle);
  const entries = await iterateDirectoryEntries(dirHandle);
  const cncEntries = entries
    .filter((entry) => {
      if (!entry || typeof entry.name !== 'string') return false;
      const name = entry.name;
      if (name.startsWith('.')) return false;
      if (name.toLowerCase() === BACKUP_SUBDIR_NAME.toLowerCase()) return false;
      if (entry.kind !== 'file') return false;
      return /\.cnc$/i.test(name);
    })
    .sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
    );

  const files = [];
  for (const entry of cncEntries) {
    const file = await entry.getFile();
    const rawText = await file.text();
    const contentSignature = computeCncContentSignature(rawText);
    const logEntry = log.files[normalizeLogKey(entry.name)] || null;
    const alreadyOptimized = Boolean(
      logEntry?.exportedSignature && logEntry.exportedSignature === contentSignature,
    );
    files.push({
      name: entry.name,
      rawText,
      contentSignature,
      alreadyOptimized,
      logEntry,
    });
  }

  return {
    dirHandle,
    directoryName: dirHandle.name || '',
    files,
    log,
  };
}

/**
 * Lưu đè các tệp .CNC có thay đổi vào chính thư mục đang mở:
 * - Tự tạo `_BanGoc_CAMduct/` sao lưu bản gốc trước khi ghi đè.
 * - Tuyệt đối không lấy bản đã tối ưu ghi đè lên bản gốc đã sao lưu.
 * - Nếu KTH vừa xuất bản CAMduct mới (khác mã đã xuất cũ) thì cập nhật bản gốc mới vào `_BanGoc_CAMduct/`.
 * - Ghi lỗi riêng từng tệp nếu bị khóa đồng bộ và cập nhật `.eus-rebuild-log.json`.
 */
export async function overwriteCncDirectory(dirHandle, items) {
  if (!dirHandle) {
    throw new Error('Chưa có thư mục đang mở để lưu đè.');
  }
  const granted = await ensureDirectoryPermission(dirHandle, 'readwrite');
  if (!granted) {
    throw new Error('Chưa được cấp quyền ghi vào thư mục đã chọn.');
  }

  const log = await readRebuildLog(dirHandle);
  const savedFiles = [];
  const failedFiles = [];
  const backedUpFiles = [];
  const skippedBackupFiles = [];
  let backupDirHandle = null;

  for (const item of items || []) {
    if (!item || !item.filename || typeof item.content !== 'string') continue;
    const filename = item.filename;
    const key = normalizeLogKey(filename);
    try {
      const diskText = await readTextIfFileExists(dirHandle, filename);
      const sourceTextBeforeWrite =
        diskText !== null ? diskText : typeof item.rawText === 'string' ? item.rawText : '';
      const existingSig = computeCncContentSignature(sourceTextBeforeWrite);
      const prevLog = log.files[key] || null;
      const isDiskAlreadyOurExport = Boolean(
        prevLog?.exportedSignature && prevLog.exportedSignature === existingSig,
      );

      let nextOriginalSignature = prevLog?.originalSignature || null;

      if (!isDiskAlreadyOurExport) {
        if (!backupDirHandle) {
          backupDirHandle = await dirHandle.getDirectoryHandle(BACKUP_SUBDIR_NAME, {
            create: true,
          });
        }
        const backupFileHandle = await backupDirHandle.getFileHandle(filename, {
          create: true,
        });
        await writeTextToFileHandle(backupFileHandle, sourceTextBeforeWrite);
        backedUpFiles.push(filename);
        nextOriginalSignature = existingSig;
      } else {
        skippedBackupFiles.push(filename);
      }

      const targetFileHandle = await dirHandle.getFileHandle(filename, { create: true });
      await writeTextToFileHandle(targetFileHandle, item.content);

      const exportedSignature = computeCncContentSignature(item.content);
      log.files[key] = {
        filename,
        exportedSignature,
        originalSignature: nextOriginalSignature,
        updatedAt: new Date().toISOString(),
      };
      savedFiles.push(filename);
    } catch (err) {
      failedFiles.push({
        filename,
        message: err?.message || 'Không thể ghi tệp (có thể đang bị khóa đồng bộ).',
      });
    }
  }

  let logError = null;
  let updatedLog = log;
  if (savedFiles.length > 0) {
    try {
      updatedLog = await writeRebuildLog(dirHandle, log);
    } catch (err) {
      logError = err?.message || 'Không thể cập nhật tệp nhật ký lưu.';
    }
  }

  return {
    dirHandle,
    directoryName: dirHandle.name || '',
    savedFiles,
    failedFiles,
    backedUpFiles,
    skippedBackupFiles,
    log: updatedLog,
    logError,
  };
}

/**
 * Lưu thẳng các tệp .CNC thành phẩm sang một thư mục đích (ví dụ thư mục máy cắt `02_May_CNC_Cat`)
 * và cập nhật `.eus-rebuild-log.json` trong thư mục đích.
 */
export async function saveCncFilesToDirectory(targetDirHandle, items) {
  let dirHandle = targetDirHandle || null;
  if (!dirHandle) {
    dirHandle = await pickTargetDirectory();
    if (!dirHandle) return null;
  }

  const granted = await ensureDirectoryPermission(dirHandle, 'readwrite');
  if (!granted) {
    throw new Error('Chưa được cấp quyền ghi vào thư mục đích.');
  }

  const log = await readRebuildLog(dirHandle);
  const savedFiles = [];
  const failedFiles = [];

  for (const item of items || []) {
    if (!item || !item.filename || typeof item.content !== 'string') continue;
    const filename = item.filename;
    const key = normalizeLogKey(filename);
    try {
      const targetFileHandle = await dirHandle.getFileHandle(filename, { create: true });
      await writeTextToFileHandle(targetFileHandle, item.content);

      const exportedSignature = computeCncContentSignature(item.content);
      const prevLog = log.files[key] || null;
      log.files[key] = {
        filename,
        exportedSignature,
        originalSignature: prevLog?.originalSignature || null,
        updatedAt: new Date().toISOString(),
      };
      savedFiles.push(filename);
    } catch (err) {
      failedFiles.push({
        filename,
        message: err?.message || 'Không thể ghi tệp (có thể đang bị khóa đồng bộ).',
      });
    }
  }

  let logError = null;
  let updatedLog = log;
  if (savedFiles.length > 0) {
    try {
      updatedLog = await writeRebuildLog(dirHandle, log);
    } catch (err) {
      logError = err?.message || 'Không thể cập nhật tệp nhật ký lưu.';
    }
  }

  return {
    dirHandle,
    directoryName: dirHandle.name || '',
    savedFiles,
    failedFiles,
    log: updatedLog,
    logError,
  };
}

