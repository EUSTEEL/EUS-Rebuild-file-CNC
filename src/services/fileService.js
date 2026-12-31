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
  const isRebuiltFile = isRebuiltCncFilename(file.name);
  return {
    name: file.name,
    rawText,
    isRebuiltFile,
    alreadyOptimized: isRebuiltFile,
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
 * Dùng nén nhanh `STORE` để đóng gói gần như tức thì với lô nhiều tấm .CNC.
 * @param {Array<{ filename: string, content: string }>} entries
 * @param {{ onProgress?: (info: { completed: number, total: number, filename: string }) => void }} [options]
 * @returns {Promise<Blob>}
 */
export async function buildBatchZipBlob(entries, options = {}) {
  const validEntries = Array.isArray(entries)
    ? entries.filter((item) => item && typeof item.content === 'string')
    : [];
  if (validEntries.length === 0) {
    throw new Error('Không có tấm nào để xuất hàng loạt.');
  }

  const onProgress = typeof options?.onProgress === 'function' ? options.onProgress : null;
  const zip = new JSZip();
  const usedNames = new Set();
  const total = validEntries.length;

  for (let i = 0; i < total; i += 1) {
    const item = validEntries[i];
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
    if (onProgress) {
      try {
        onProgress({ completed: i + 1, total, filename: name });
      } catch {
        // Bỏ qua lỗi phụ từ callback tiến độ giao diện
      }
    }
  }

  return zip.generateAsync({
    type: 'blob',
    compression: 'STORE',
  });
}

export async function exportBatchCncZip(entries, zipFilename, options = {}) {
  const blob = await buildBatchZipBlob(entries, options);
  triggerBlobDownload(blob, zipFilename || buildBatchZipFilename(entries.length));
}

export async function splitCamductPdf(_file) {
  throw new Error('Chưa triển khai tách trang PDF CAMduct (chờ tệp mẫu .PDF thật).');
}

export const BACKUP_ROOT_DIR_NAME = '_BackupOriginal';
export const LEGACY_BACKUP_ROOT_DIR_NAME = 'BackupOriginal';
export const BACKUP_SUBDIR_SUFFIX = '_Backup';
export const REBUILD_FILE_SUFFIX = '_Rebuild.CNC';
export const BACKUP_INSIDE_SOURCE_ERROR_CODE = 'BACKUP_INSIDE_SOURCE';

const HANDLE_DB_NAME = 'eus-rebuild-cnc-handles';
const HANDLE_STORE_NAME = 'directory-handles';
const BACKUP_ROOT_HANDLE_KEY = 'backupRootDir';
const CNC_ROOT_HANDLE_KEY = 'cncRootDir';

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
 * Kiểm tra tệp .CNC đã có đuôi `_Rebuild.CNC` (không phân biệt hoa/thường) hay chưa.
 */
export function isRebuiltCncFilename(filename) {
  return /_rebuild\.cnc$/i.test(String(filename || '').trim());
}

/**
 * Tạo tên tệp thành phẩm khi lưu trực tiếp trong thư mục cắt:
 * - Tệp gốc `273.CNC` -> `273_Rebuild.CNC`
 * - Tệp đã có đuôi `_Rebuild.CNC` -> giữ nguyên tên đó, tuyệt đối không sinh `_Rebuild_Rebuild.CNC`.
 */
export function buildRebuildOutputFilename(originalName) {
  const trimmed = String(originalName || '').trim() || 'output.CNC';
  if (isRebuiltCncFilename(trimmed)) {
    return trimmed;
  }
  const base = trimmed.replace(/\.cnc$/i, '');
  return `${base}${REBUILD_FILE_SUFFIX}`;
}

export function buildBackupSubdirName(sourceDirName) {
  const base = String(sourceDirName || '').trim() || 'ThuMuc';
  return `${base}${BACKUP_SUBDIR_SUFFIX}`;
}

/**
 * Nhận diện thư mục sao lưu gốc: hỗ trợ cả `_BackupOriginal` mới lẫn `BackupOriginal` cũ (không phân biệt hoa/thường).
 */
export function isBackupRootDirName(dirName) {
  const lower = String(dirName || '').trim().toLowerCase();
  return (
    lower === BACKUP_ROOT_DIR_NAME.toLowerCase() ||
    lower === LEGACY_BACKUP_ROOT_DIR_NAME.toLowerCase()
  );
}

function openHandleDatabase() {
  return new Promise((resolve, reject) => {
    if (typeof globalThis === 'undefined' || !globalThis.indexedDB) {
      resolve(null);
      return;
    }
    const req = globalThis.indexedDB.open(HANDLE_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(HANDLE_STORE_NAME)) {
        db.createObjectStore(HANDLE_STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Không thể mở kho lưu trữ trình duyệt.'));
  });
}

async function loadSavedDirectoryHandle(storageKey) {
  try {
    const db = await openHandleDatabase();
    if (!db) return null;
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(HANDLE_STORE_NAME, 'readonly');
      const store = tx.objectStore(HANDLE_STORE_NAME);
      const req = store.get(storageKey);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => db.close();
      tx.onerror = () => db.close();
    });
  } catch {
    return null;
  }
}

async function saveDirectoryHandle(storageKey, dirHandle) {
  try {
    const db = await openHandleDatabase();
    if (!db) return false;
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(HANDLE_STORE_NAME, 'readwrite');
      const store = tx.objectStore(HANDLE_STORE_NAME);
      const req = dirHandle
        ? store.put(dirHandle, storageKey)
        : store.delete(storageKey);
      req.onsuccess = () => resolve(true);
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => db.close();
      tx.onerror = () => db.close();
    });
  } catch {
    return false;
  }
}

export async function loadSavedBackupRootHandle() {
  return loadSavedDirectoryHandle(BACKUP_ROOT_HANDLE_KEY);
}

export async function saveBackupRootHandle(dirHandle) {
  return saveDirectoryHandle(BACKUP_ROOT_HANDLE_KEY, dirHandle);
}

export async function clearSavedBackupRootHandle() {
  return saveDirectoryHandle(BACKUP_ROOT_HANDLE_KEY, null);
}

export async function loadSavedCncRootHandle() {
  return loadSavedDirectoryHandle(CNC_ROOT_HANDLE_KEY);
}

export async function saveCncRootHandle(dirHandle) {
  return saveDirectoryHandle(CNC_ROOT_HANDLE_KEY, dirHandle);
}

export async function clearSavedCncRootHandle() {
  return saveDirectoryHandle(CNC_ROOT_HANDLE_KEY, null);
}

/**
 * Kiểm tra trạng thái quyền hiện tại của thư mục mà không bật hộp thoại trình duyệt.
 * Trả về `'granted' | 'prompt' | 'denied' | 'missing'`.
 */
export async function queryDirectoryPermission(dirHandle, mode = 'readwrite') {
  if (!dirHandle) return 'missing';
  if (typeof dirHandle.queryPermission !== 'function') {
    return 'granted';
  }
  try {
    const state = await dirHandle.queryPermission({ mode });
    return state || 'prompt';
  } catch {
    return 'prompt';
  }
}

async function ensureDirectoryPermission(dirHandle, mode = 'readwrite', allowPrompt = true) {
  if (!dirHandle) return false;
  if (typeof dirHandle.queryPermission !== 'function') {
    return true;
  }
  const current = await dirHandle.queryPermission({ mode });
  if (current === 'granted') return true;
  if (!allowPrompt) return false;
  if (typeof dirHandle.requestPermission === 'function') {
    const requested = await dirHandle.requestPermission({ mode });
    return requested === 'granted';
  }
  return false;
}

export async function requestDirectoryPermission(dirHandle, mode = 'readwrite') {
  return ensureDirectoryPermission(dirHandle, mode, true);
}

/**
 * Kích hoạt lại quyền đọc-ghi gọn trong 1 thao tác cho Thư mục gốc CNC và BackupOriginal.
 * Ưu tiên xin quyền Thư mục gốc CNC trước để nếu BackupOriginal nằm bên trong thì tự thừa hưởng quyền.
 */
export async function reconnectWorkshopDirectories(
  { cncRootHandle = null, backupRootHandle = null } = {},
  mode = 'readwrite',
) {
  let cncPermission = await queryDirectoryPermission(cncRootHandle, mode);
  if (cncRootHandle && cncPermission !== 'granted') {
    const granted = await ensureDirectoryPermission(cncRootHandle, mode, true);
    cncPermission = granted ? 'granted' : await queryDirectoryPermission(cncRootHandle, mode);
  }

  let backupPermission = await queryDirectoryPermission(backupRootHandle, mode);
  if (backupRootHandle && backupPermission !== 'granted') {
    const granted = await ensureDirectoryPermission(backupRootHandle, mode, true);
    backupPermission = granted ? 'granted' : await queryDirectoryPermission(backupRootHandle, mode);
  }

  return {
    cncPermission,
    backupPermission,
    allGranted:
      (!cncRootHandle || cncPermission === 'granted') &&
      (!backupRootHandle || backupPermission === 'granted'),
  };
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

/**
 * Kiểm tra `backupBaseDirHandle` có trùng hoặc nằm bên trong `sourceDirHandle` hay không
 * (dùng `isSameEntry` và `resolve` của File System Access).
 * - Ngoại lệ an toàn (`allowDirectBackupChild: true`): chỉ dùng khi lưu đè tệp lẻ trực tiếp
 *   trong `Thư mục gốc CNC` vào con trực tiếp `_BackupOriginal` (hoặc chọn chính `Thư mục gốc CNC`
 *   để `resolveBackupOriginalDir` tự trỏ vào con `_BackupOriginal` bên trong).
 * - Mọi thư mục con LSX hoặc thư mục sâu hơn vẫn bị chặn tuyệt đối.
 */
export async function isBackupLocationInsideSource(
  sourceDirHandle,
  backupBaseDirHandle,
  options = {},
) {
  if (!sourceDirHandle || !backupBaseDirHandle) return false;
  const allowDirectBackupChild = Boolean(options?.allowDirectBackupChild);
  const requireChildOnly = Boolean(options?.requireChildOnly);
  const sourceIsBackupDir = isBackupRootDirName(sourceDirHandle.name);

  let isSame = sourceDirHandle === backupBaseDirHandle;
  if (!isSame && typeof sourceDirHandle.isSameEntry === 'function') {
    try {
      isSame = Boolean(await sourceDirHandle.isSameEntry(backupBaseDirHandle));
    } catch {
      // Bỏ qua nếu khác gốc hệ thống tệp
    }
  }

  if (isSame) {
    if (allowDirectBackupChild && !requireChildOnly && !sourceIsBackupDir) {
      return false;
    }
    return true;
  }

  if (typeof sourceDirHandle.resolve === 'function') {
    try {
      const relativePath = await sourceDirHandle.resolve(backupBaseDirHandle);
      if (Array.isArray(relativePath)) {
        if (allowDirectBackupChild && !sourceIsBackupDir) {
          if (relativePath.length === 0 && !requireChildOnly) {
            return false;
          }
          if (relativePath.length === 1 && isBackupRootDirName(relativePath[0])) {
            return false;
          }
        }
        return true;
      }
    } catch {
      // Bỏ qua nếu khác gốc hệ thống tệp
    }
  }

  return false;
}

/**
 * Xác định thư mục gốc `_BackupOriginal`:
 * - Nếu người dùng chọn đúng thư mục tên `_BackupOriginal` (hoặc `BackupOriginal` cũ) -> dùng trực tiếp (không lồng đôi).
 * - Nếu tên khác -> lấy/tạo thư mục con `_BackupOriginal` bên trong.
 */
export async function resolveBackupOriginalDir(baseDirHandle, options = {}) {
  if (!baseDirHandle) return null;
  const create = Boolean(options.create);
  if (isBackupRootDirName(baseDirHandle.name)) {
    return baseDirHandle;
  }
  try {
    return await baseDirHandle.getDirectoryHandle(BACKUP_ROOT_DIR_NAME, { create });
  } catch {
    return null;
  }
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
 * Mở thư mục chứa tệp .CNC (chỉ quét tệp .CNC trực tiếp ở cấp thư mục đó, bỏ qua mọi thư mục con và tệp ẩn).
 * - Mặc định (`includeRebuilt: false`, `onlyRebuilt: false`, `fallbackToRebuilt: false`): BỎ QUA hoàn toàn mọi tệp
 *   đã có đuôi `_Rebuild.CNC`, chỉ nạp các tệp `.CNC` gốc chưa tối ưu và trả về `skippedRebuiltCount` + `totalCncCount`.
 * - Khi `fallbackToRebuilt: true` và thư mục chỉ còn tệp `*_Rebuild.CNC` (0 tệp gốc): tự động nạp ở chế độ chỉ xem
 *   (`isRebuiltReviewMode: true`, `isRebuiltFile: true`, `alreadyOptimized: true`).
 * - Khi người dùng chủ động muốn xem lại (`onlyRebuilt: true` hoặc `includeRebuilt: true`): nạp tệp `*_Rebuild.CNC`
 *   kèm cờ `isRebuiltFile: true`, `alreadyOptimized: true`.
 */
export async function openCncDirectory(options = {}) {
  let dirHandle = options?.dirHandle || null;
  const pickedFresh = !dirHandle;
  if (!dirHandle) {
    dirHandle = await pickTargetDirectory();
    if (!dirHandle) return null;
  }

  const includeRebuilt = Boolean(options?.includeRebuilt);
  const onlyRebuilt = Boolean(options?.onlyRebuilt);
  const fallbackToRebuilt = Boolean(options?.fallbackToRebuilt);

  if (!pickedFresh) {
    const requiredMode = onlyRebuilt ? 'read' : 'readwrite';
    const granted = await ensureDirectoryPermission(dirHandle, requiredMode, true);
    if (!granted) {
      throw new Error(
        onlyRebuilt
          ? 'Chưa được cấp quyền đọc thư mục để xem lại tệp đã tối ưu.'
          : 'Chưa được cấp quyền đọc ghi cho thư mục đã chọn.',
      );
    }
  }

  const directoryName = dirHandle.name || '';
  const backupSubdirName = buildBackupSubdirName(directoryName);
  const entries = await iterateDirectoryEntries(dirHandle);
  const allCncEntries = entries
    .filter((entry) => {
      if (!entry || typeof entry.name !== 'string') return false;
      const name = entry.name;
      if (name.startsWith('.')) return false;
      if (entry.kind !== 'file') return false;
      return /\.cnc$/i.test(name);
    })
    .sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
    );

  const originalEntries = [];
  const rebuiltEntries = [];
  for (const entry of allCncEntries) {
    if (isRebuiltCncFilename(entry.name)) {
      rebuiltEntries.push(entry);
    } else {
      originalEntries.push(entry);
    }
  }

  let selectedEntries;
  let skippedRebuiltCount = 0;
  let isRebuiltReviewMode = false;
  if (onlyRebuilt) {
    selectedEntries = rebuiltEntries;
    isRebuiltReviewMode = rebuiltEntries.length > 0;
  } else if (includeRebuilt) {
    selectedEntries = allCncEntries;
    isRebuiltReviewMode = originalEntries.length === 0 && rebuiltEntries.length > 0;
  } else if (fallbackToRebuilt && originalEntries.length === 0 && rebuiltEntries.length > 0) {
    selectedEntries = rebuiltEntries;
    skippedRebuiltCount = 0;
    isRebuiltReviewMode = true;
  } else {
    selectedEntries = originalEntries;
    skippedRebuiltCount = rebuiltEntries.length;
  }

  const files = [];
  for (const entry of selectedEntries) {
    const file = await entry.getFile();
    const rawText = await file.text();
    const isRebuiltFile = isRebuiltCncFilename(entry.name);
    files.push({
      name: entry.name,
      rawText,
      isRebuiltFile,
      alreadyOptimized: isRebuiltFile,
    });
  }

  return {
    dirHandle,
    directoryName,
    backupSubdirName,
    files,
    skippedRebuiltCount,
    rebuiltCount: rebuiltEntries.length,
    totalCncCount: allCncEntries.length,
    isRebuiltReviewMode,
    isRootLooseMode: Boolean(options?.isRootLooseMode),
  };
}

/**
 * Quét 1 lượt nội dung cấp 1 của Thư mục gốc CNC:
 * - `subdirs`: danh sách thư mục con LSX (bỏ qua `_BackupOriginal`, `BackupOriginal` cũ và thư mục ẩn `.`),
 *   sắp xếp **giảm dần theo giá trị số tự nhiên** (`13000 > 11000 > 9999 > 0001`).
 * - `looseOriginalCount` / `looseRebuiltCount` / `looseTotalCount`: thống kê tệp `.CNC` lẻ nằm trực tiếp tại gốc.
 */
export async function scanCncRootContents(cncRootHandle) {
  if (!cncRootHandle) {
    return {
      subdirs: [],
      looseOriginalCount: 0,
      looseRebuiltCount: 0,
      looseTotalCount: 0,
    };
  }
  const entries = await iterateDirectoryEntries(cncRootHandle);
  const subdirs = [];
  let looseOriginalCount = 0;
  let looseRebuiltCount = 0;

  for (const entry of entries) {
    if (!entry || typeof entry.name !== 'string') continue;
    const name = entry.name.trim();
    if (!name || name.startsWith('.')) continue;

    if (entry.kind === 'directory') {
      if (isBackupRootDirName(name)) continue;
      subdirs.push({ name: entry.name, dirHandle: entry });
    } else if (entry.kind === 'file' && /\.cnc$/i.test(name)) {
      if (isRebuiltCncFilename(name)) {
        looseRebuiltCount += 1;
      } else {
        looseOriginalCount += 1;
      }
    }
  }

  subdirs.sort((a, b) =>
    b.name.localeCompare(a.name, undefined, { numeric: true, sensitivity: 'base' }),
  );

  return {
    subdirs,
    looseOriginalCount,
    looseRebuiltCount,
    looseTotalCount: looseOriginalCount + looseRebuiltCount,
  };
}

/**
 * Quét danh sách thư mục con LSX trong Thư mục gốc CNC:
 * - Chỉ lấy thư mục con trực tiếp (`kind === 'directory'`).
 * - Tự động bỏ qua cả `_BackupOriginal` lẫn `BackupOriginal` cũ (không phân biệt hoa/thường) và thư mục ẩn (`.`).
 * - Sắp xếp giảm dần theo giá trị số tự nhiên (`13000 > 11000 > 9999 > 0001`).
 */
export async function listCncSubdirectories(cncRootHandle) {
  const { subdirs } = await scanCncRootContents(cncRootHandle);
  return subdirs;
}

/**
 * Mở các tệp `.CNC` lẻ nằm trực tiếp trong `Thư mục gốc CNC` (mặc định lọc bỏ `*_Rebuild.CNC`).
 */
export async function openCncRootLooseFiles(cncRootHandle, options = {}) {
  if (!cncRootHandle) {
    throw new Error('Chưa chọn Thư mục gốc CNC.');
  }
  if (isBackupRootDirName(cncRootHandle.name)) {
    throw new Error(`Không mở trực tiếp thư mục sao lưu ${BACKUP_ROOT_DIR_NAME} làm thư mục cắt.`);
  }
  const requiredMode = options?.onlyRebuilt ? 'read' : 'readwrite';
  const granted = await ensureDirectoryPermission(cncRootHandle, requiredMode, true);
  if (!granted) {
    throw new Error('Chưa được cấp quyền đọc ghi cho Thư mục gốc CNC.');
  }

  return openCncDirectory({
    dirHandle: cncRootHandle,
    includeRebuilt: Boolean(options?.includeRebuilt),
    onlyRebuilt: Boolean(options?.onlyRebuilt),
    fallbackToRebuilt: Boolean(options?.fallbackToRebuilt),
    isRootLooseMode: true,
  });
}

/**
 * Mở 1 chạm một thư mục con LSX thuộc Thư mục gốc CNC mà không hiện hộp thoại chọn thư mục Windows.
 * Giữ nguyên 100% quy tắc lọc tệp `*_Rebuild.CNC` (và tự động mở chế độ chỉ xem nếu bật `fallbackToRebuilt`).
 */
export async function openCncSubdirectory(cncRootHandle, subdirOrName, options = {}) {
  let targetDirHandle = null;
  if (subdirOrName && typeof subdirOrName === 'object' && subdirOrName.kind === 'directory') {
    targetDirHandle = subdirOrName;
  } else if (typeof subdirOrName === 'string' && cncRootHandle) {
    const trimmed = subdirOrName.trim();
    if (!trimmed) {
      throw new Error('Tên thư mục lệnh sản xuất không hợp lệ.');
    }
    if (isBackupRootDirName(trimmed)) {
      throw new Error(`Không mở trực tiếp thư mục sao lưu ${BACKUP_ROOT_DIR_NAME} làm thư mục cắt.`);
    }
    targetDirHandle = await cncRootHandle.getDirectoryHandle(trimmed);
  }

  if (!targetDirHandle) {
    throw new Error('Không tìm thấy thư mục lệnh sản xuất đã chọn.');
  }
  if (isBackupRootDirName(targetDirHandle.name)) {
    throw new Error(`Không mở trực tiếp thư mục sao lưu ${BACKUP_ROOT_DIR_NAME} làm thư mục cắt.`);
  }

  const requiredMode = options?.onlyRebuilt ? 'read' : 'readwrite';
  const granted = await ensureDirectoryPermission(targetDirHandle, requiredMode, true);
  if (!granted) {
    throw new Error('Chưa được cấp quyền đọc ghi cho thư mục lệnh sản xuất đã chọn.');
  }

  return openCncDirectory({
    dirHandle: targetDirHandle,
    includeRebuilt: Boolean(options?.includeRebuilt),
    onlyRebuilt: Boolean(options?.onlyRebuilt),
    fallbackToRebuilt: Boolean(options?.fallbackToRebuilt),
    isRootLooseMode: false,
  });
}

export const OVERWRITE_CONCURRENCY_LIMIT = 5;

/**
 * Lưu đè thư mục cắt đang mở theo quy ước di chuyển bản gốc & đổi tên `*_Rebuild.CNC`:
 * - Thư mục LSX bình thường (`isRootLooseFiles: false`):
 *   + Cấm tuyệt đối `backupBaseDirHandle` trùng hoặc nằm bên trong `sourceDirHandle`.
 *   + Sao lưu bản gốc nguyên tên vào `_BackupOriginal/<TênThưMụcĐangMở>_Backup/<TênGốc>.CNC`.
 * - Tệp lẻ nằm trực tiếp trong `Thư mục gốc CNC` (`isRootLooseFiles: true`):
 *   + Mở ngoại lệ an toàn cho phép lưu vào con `_BackupOriginal` ngay trong `Thư mục gốc CNC`.
 *   + Chuyển bản gốc nguyên tên thẳng vào `_BackupOriginal/<TênGốc>.CNC` (không tạo thư mục con, không thêm đuôi).
 * - Ghi song song theo hàng đợi giới hạn (`OVERWRITE_CONCURRENCY_LIMIT = 5`, cho phép `1..6` qua `options.concurrency`):
 *   + Mỗi tấm chạy `Promise.all` ghi đồng thời bản sao lưu vào `_BackupOriginal` và bản `*_Rebuild.CNC`.
 *   + CHỈ xóa tệp gốc khỏi thư mục cắt sau khi cả 2 nhánh ghi thành công 100%.
 *   + Gọi `options.onProgress({ completed, total, filename, ok })` sau mỗi tấm hoàn tất.
 * - Với tệp đã có đuôi `_Rebuild.CNC`: ghi đè đúng tên đó (không sinh `_Rebuild_Rebuild.CNC`),
 *   không ghi đè mất bản gốc đã sao lưu.
 */
export async function overwriteCncDirectory(
  sourceDirHandle,
  backupBaseDirHandle,
  items,
  options = {},
) {
  if (!sourceDirHandle) {
    throw new Error('Chưa có thư mục đang mở để lưu đè.');
  }
  if (!backupBaseDirHandle) {
    throw new Error(`Chưa chọn vị trí lưu bản gốc ngoài (${BACKUP_ROOT_DIR_NAME}).`);
  }

  const isRootLooseFiles = Boolean(options?.isRootLooseFiles);
  const isInside = await isBackupLocationInsideSource(sourceDirHandle, backupBaseDirHandle, {
    allowDirectBackupChild: isRootLooseFiles,
  });
  if (isInside) {
    const err = new Error(
      `Vị trí lưu bản gốc (${BACKUP_ROOT_DIR_NAME}) không được trùng hoặc nằm bên trong thư mục cắt đang mở. Vui lòng chọn một thư mục khác ở bên ngoài.`,
    );
    err.code = BACKUP_INSIDE_SOURCE_ERROR_CODE;
    throw err;
  }

  const sourceGranted = await ensureDirectoryPermission(sourceDirHandle, 'readwrite', true);
  if (!sourceGranted) {
    throw new Error('Chưa được cấp quyền ghi vào thư mục cắt .CNC.');
  }

  const backupGranted = await ensureDirectoryPermission(backupBaseDirHandle, 'readwrite', true);
  if (!backupGranted) {
    throw new Error('Chưa được cấp quyền ghi vào thư mục lưu bản gốc ngoài.');
  }

  const directoryName = sourceDirHandle.name || '';
  const backupSubdirName = isRootLooseFiles ? '' : buildBackupSubdirName(directoryName);
  const onProgress = typeof options?.onProgress === 'function' ? options.onProgress : null;
  const validItems = (items || []).filter(
    (item) => item && item.filename && typeof item.content === 'string',
  );

  let backupRootDir = null;
  let backupSubdir = null;
  let backupTargetDir = null;

  const needsBackupDir = validItems.some((item) => !isRebuiltCncFilename(item.filename));
  if (needsBackupDir) {
    backupRootDir = await resolveBackupOriginalDir(backupBaseDirHandle, { create: true });
    if (!backupRootDir) {
      throw new Error(`Không thể khởi tạo thư mục lưu bản gốc ${BACKUP_ROOT_DIR_NAME}.`);
    }
    const rootInside = await isBackupLocationInsideSource(sourceDirHandle, backupRootDir, {
      allowDirectBackupChild: isRootLooseFiles,
      requireChildOnly: true,
    });
    if (rootInside) {
      const err = new Error(
        `Vị trí lưu bản gốc (${BACKUP_ROOT_DIR_NAME}) không được trùng hoặc nằm bên trong thư mục cắt đang mở.`,
      );
      err.code = BACKUP_INSIDE_SOURCE_ERROR_CODE;
      throw err;
    }
    if (isRootLooseFiles) {
      backupSubdir = null;
      backupTargetDir = backupRootDir;
    } else {
      backupSubdir = await backupRootDir.getDirectoryHandle(backupSubdirName, {
        create: true,
      });
      backupTargetDir = backupSubdir;
    }
  }

  const processSingleItem = async (item) => {
    const originalName = item.filename;
    const isAlreadyRebuilt = isRebuiltCncFilename(originalName);
    const outputName = buildRebuildOutputFilename(originalName);

    try {
      if (!isAlreadyRebuilt) {
        // 1. Đọc nội dung bản gốc thực tế trên đĩa
        const diskText = await readTextIfFileExists(sourceDirHandle, originalName);
        const originalContent =
          diskText !== null ? diskText : typeof item.rawText === 'string' ? item.rawText : '';

        // 2. Chạy song song ghi bản sao lưu vào _BackupOriginal và bản *_Rebuild.CNC
        const [backupOutcome, rebuildOutcome] = await Promise.all([
          (async () => {
            const backupFileHandle = await backupTargetDir.getFileHandle(originalName, {
              create: true,
            });
            await writeTextToFileHandle(backupFileHandle, originalContent);
          })().then(
            () => ({ ok: true }),
            (error) => ({ ok: false, error }),
          ),
          (async () => {
            const targetFileHandle = await sourceDirHandle.getFileHandle(outputName, {
              create: true,
            });
            await writeTextToFileHandle(targetFileHandle, item.content);
          })().then(
            () => ({ ok: true }),
            (error) => ({ ok: false, error }),
          ),
        ]);

        // 3. Nếu 1 trong 2 nhánh ghi thất bại -> KHÔNG xóa bản gốc
        if (!backupOutcome.ok || !rebuildOutcome.ok) {
          throw !backupOutcome.ok ? backupOutcome.error : rebuildOutcome.error;
        }

        // 4. CHỈ xóa tệp gốc khỏi thư mục cắt sau khi cả 2 nhánh ghi thành công 100%
        let removedOriginal = false;
        if (
          outputName.toLowerCase() !== originalName.toLowerCase() &&
          typeof sourceDirHandle.removeEntry === 'function'
        ) {
          await sourceDirHandle.removeEntry(originalName);
          removedOriginal = true;
        }

        return {
          ok: true,
          saved: {
            originalName,
            outputName,
            movedOriginal: true,
          },
          backedUpName: originalName,
          removedOriginalName: removedOriginal ? originalName : null,
          skippedBackupName: null,
          failed: null,
        };
      }

      // Tệp đã là *_Rebuild.CNC: ghi đè đúng tên đó, không ghi đè mất bản gốc đã sao lưu
      const targetFileHandle = await sourceDirHandle.getFileHandle(outputName, { create: true });
      await writeTextToFileHandle(targetFileHandle, item.content);

      return {
        ok: true,
        saved: {
          originalName,
          outputName,
          movedOriginal: false,
        },
        backedUpName: null,
        removedOriginalName: null,
        skippedBackupName: originalName,
        failed: null,
      };
    } catch (err) {
      if (err?.code === BACKUP_INSIDE_SOURCE_ERROR_CODE) {
        throw err;
      }
      return {
        ok: false,
        saved: null,
        backedUpName: null,
        removedOriginalName: null,
        skippedBackupName: null,
        failed: {
          filename: originalName,
          message: err?.message || 'Không thể ghi tệp (có thể đang bị khóa đồng bộ).',
        },
      };
    }
  };

  const total = validItems.length;
  const requestedConcurrency = Number(options?.concurrency);
  const maxWorkers =
    Number.isFinite(requestedConcurrency) && requestedConcurrency >= 1
      ? Math.min(6, Math.floor(requestedConcurrency))
      : OVERWRITE_CONCURRENCY_LIMIT;
  const workerCount = Math.min(maxWorkers, total);
  const slotResults = new Array(total);
  let nextIndex = 0;
  let completedCount = 0;

  if (workerCount > 0) {
    const runWorker = async () => {
      while (true) {
        const idx = nextIndex;
        if (idx >= total) break;
        nextIndex += 1;
        const item = validItems[idx];
        const outcome = await processSingleItem(item);
        slotResults[idx] = outcome;
        completedCount += 1;
        if (onProgress) {
          try {
            onProgress({
              completed: completedCount,
              total,
              filename: item.filename,
              ok: outcome.ok,
            });
          } catch {
            // Không để lỗi callback giao diện làm gián đoạn lưu tệp
          }
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  }

  const savedFiles = [];
  const failedFiles = [];
  const backedUpFiles = [];
  const removedOriginals = [];
  const skippedBackupFiles = [];

  for (let i = 0; i < total; i += 1) {
    const outcome = slotResults[i];
    if (!outcome) continue;
    if (outcome.saved) savedFiles.push(outcome.saved);
    if (outcome.backedUpName) backedUpFiles.push(outcome.backedUpName);
    if (outcome.removedOriginalName) removedOriginals.push(outcome.removedOriginalName);
    if (outcome.skippedBackupName) skippedBackupFiles.push(outcome.skippedBackupName);
    if (outcome.failed) failedFiles.push(outcome.failed);
  }

  return {
    dirHandle: sourceDirHandle,
    directoryName,
    isRootLooseFiles,
    backupRootDir,
    backupSubdir,
    backupSubdirName,
    savedFiles,
    failedFiles,
    backedUpFiles,
    removedOriginals,
    skippedBackupFiles,
  };
}

