import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import {
  BACKUP_INSIDE_SOURCE_ERROR_CODE,
  BACKUP_ROOT_DIR_NAME,
  LEGACY_BACKUP_ROOT_DIR_NAME,
  OVERWRITE_CONCURRENCY_LIMIT,
  buildBatchZipBlob,
  buildBatchZipFilename,
  buildRebuildOutputFilename,
  buildRebuiltFilename,
  clearSavedBackupRootHandle,
  clearSavedCncRootHandle,
  isBackupLocationInsideSource,
  isBackupRootDirName,
  isRebuiltCncFilename,
  listCncSubdirectories,
  loadSampleCncFile,
  loadSavedBackupRootHandle,
  loadSavedCncRootHandle,
  openCncDirectory,
  openCncRootLooseFiles,
  openCncSubdirectory,
  overwriteCncDirectory,
  queryDirectoryPermission,
  reconnectWorkshopDirectories,
  saveBackupRootHandle,
  saveCncRootHandle,
  scanCncRootContents,
} from '../../src/services/fileService.js';
import { createInitialSheetConfig, resolveSheetExportState } from '../../src/App.jsx';
import {
  CNC_GUARDRAILS,
  OPTIMIZE_MODES,
  REMNANT_MODES,
  adjustRipCut,
  compareCuttingModes,
  computeTier1RemnantPlan,
  generateSeYoungCnc,
  optimizeCuttingPath,
  parseSeYoungCnc,
  validateSheet,
} from '../../src/core/index.js';

/**
 * Tạo mock FileSystemDirectoryHandle lưu trữ trong bộ nhớ (hỗ trợ removeEntry, isSameEntry, resolve).
 */
function createMockDirectoryHandle(name, initialFiles = {}, options = {}) {
  const lockedNames = new Set((options.lockedFilenames || []).map((n) => n.toLowerCase()));
  const filesMap = new Map();
  const subdirsMap = new Map();

  function makeFileHandle(filename) {
    return {
      kind: 'file',
      name: filename,
      async getFile() {
        const entry = filesMap.get(filename.toLowerCase());
        if (!entry) {
          const err = new Error(`Không tìm thấy tệp ${filename}`);
          err.name = 'NotFoundError';
          throw err;
        }
        const content = entry.content;
        return {
          name: entry.name,
          async text() {
            return content;
          },
        };
      },
      async createWritable() {
        if (lockedNames.has(filename.toLowerCase())) {
          const err = new Error('Tệp đang bị khóa đồng bộ');
          err.name = 'NoModificationAllowedError';
          throw err;
        }
        let buffer = '';
        return {
          async write(chunk) {
            buffer += String(chunk ?? '');
          },
          async close() {
            filesMap.set(filename.toLowerCase(), { name: filename, content: buffer });
          },
          async abort() {},
        };
      },
    };
  }

  for (const [fname, content] of Object.entries(initialFiles)) {
    filesMap.set(fname.toLowerCase(), { name: fname, content: String(content) });
  }

  const dirHandle = {
    kind: 'directory',
    name,
    async queryPermission() {
      return 'granted';
    },
    async requestPermission() {
      return 'granted';
    },
    async isSameEntry(other) {
      return other === dirHandle;
    },
    async resolve(possibleDescendant) {
      if (!possibleDescendant) return null;
      if (possibleDescendant === dirHandle) return [];
      for (const sub of subdirsMap.values()) {
        if (sub === possibleDescendant) return [sub.name];
        const nested = await sub.resolve(possibleDescendant);
        if (Array.isArray(nested)) {
          return [sub.name, ...nested];
        }
      }
      return null;
    },
    async *values() {
      for (const sub of subdirsMap.values()) {
        yield sub;
      }
      for (const entry of filesMap.values()) {
        yield makeFileHandle(entry.name);
      }
    },
    async getFileHandle(filename, opts = {}) {
      const key = filename.toLowerCase();
      if (!filesMap.has(key)) {
        if (!opts.create) {
          const err = new Error(`Không tìm thấy tệp ${filename}`);
          err.name = 'NotFoundError';
          throw err;
        }
        return makeFileHandle(filename);
      }
      return makeFileHandle(filesMap.get(key).name);
    },
    async getDirectoryHandle(dirname, opts = {}) {
      const key = dirname.toLowerCase();
      if (!subdirsMap.has(key)) {
        if (!opts.create) {
          const err = new Error(`Không tìm thấy thư mục ${dirname}`);
          err.name = 'NotFoundError';
          throw err;
        }
        subdirsMap.set(key, createMockDirectoryHandle(dirname));
      }
      return subdirsMap.get(key);
    },
    async removeEntry(entryName) {
      const key = entryName.toLowerCase();
      if (filesMap.has(key)) {
        filesMap.delete(key);
        return;
      }
      if (subdirsMap.has(key)) {
        subdirsMap.delete(key);
        return;
      }
      const err = new Error(`Không tìm thấy mục ${entryName}`);
      err.name = 'NotFoundError';
      throw err;
    },
    // Tiện ích phục vụ kiểm chứng trong test
    _getText(filename) {
      return filesMap.get(filename.toLowerCase())?.content ?? null;
    },
    _listFileNames() {
      return Array.from(filesMap.values()).map((e) => e.name).sort();
    },
    _listSubdirNames() {
      return Array.from(subdirsMap.values()).map((d) => d.name).sort();
    },
    _getSubdir(dirname) {
      return subdirsMap.get(dirname.toLowerCase()) ?? null;
    },
    _addSubdir(subdirHandle) {
      subdirsMap.set(subdirHandle.name.toLowerCase(), subdirHandle);
    },
  };

  return dirHandle;
}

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

describe('fileService — Đọc & lưu đè thư mục .CNC (di chuyển bản gốc sang BackupOriginal/<Tên>_Backup & đổi tên *_Rebuild.CNC)', () => {
  it('Ca 1: Đổi tên thành phẩm sang *_Rebuild.CNC và nhận diện Đã tối ưu theo đuôi _Rebuild.CNC (không phân biệt hoa/thường)', async () => {
    expect(isRebuiltCncFilename('273.CNC')).toBe(false);
    expect(isRebuiltCncFilename('273_Rebuild.CNC')).toBe(true);
    expect(isRebuiltCncFilename('273_rebuild.cnc')).toBe(true);
    expect(buildRebuildOutputFilename('273.CNC')).toBe('273_Rebuild.CNC');
    expect(buildRebuildOutputFilename('273_Rebuild.CNC')).toBe('273_Rebuild.CNC');

    const f1 = await loadSampleCncFile('197.CNC');
    const f2 = await loadSampleCncFile('16617.CNC');
    const cutDir = createMockDirectoryHandle('LSX_01', {
      '197.CNC': f1.rawText,
      '16617_Rebuild.CNC': f2.rawText,
    });
    const backupRoot = createMockDirectoryHandle(BACKUP_ROOT_DIR_NAME);

    const opened = await openCncDirectory({ dirHandle: cutDir, includeRebuilt: true });
    const item197 = opened.files.find((f) => f.name === '197.CNC');
    const item16617 = opened.files.find((f) => f.name === '16617_Rebuild.CNC');
    expect(item197.alreadyOptimized).toBe(false);
    expect(item16617.alreadyOptimized).toBe(true);

    const cfgAlready = createInitialSheetConfig(
      {
        smallPartMaxXMm: CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.SMALL_PART_MAX_X_MM,
        smallPartBothLtMm: CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.SMALL_PART_BOTH_LT_MM,
      },
      null,
      { alreadyOptimized: true },
    );
    expect(cfgAlready.selectedMode).toBe(OPTIMIZE_MODES.ORIGINAL);
    expect(cfgAlready.remnantMode).toBe(REMNANT_MODES.OFF);
    expect(cfgAlready.autoPilotStatus).toBe('done');

    const opt197 = `${f1.rawText.trim()}\r\n; OPT_197\r\n`;
    const res = await overwriteCncDirectory(cutDir, backupRoot, [
      { filename: '197.CNC', content: opt197, rawText: f1.rawText },
    ]);
    expect(res.savedFiles).toEqual([
      { originalName: '197.CNC', outputName: '197_Rebuild.CNC', movedOriginal: true },
    ]);
    expect(cutDir._getText('197_Rebuild.CNC')).toBe(opt197);
  });

  it('Ca 2: Tạo đúng BackupOriginal/<Tên>_Backup/<TênGốc>.CNC (không lồng đôi), xóa tệp gốc sau khi ghi xong cả 2 nơi & giữ nguyên .PDF', async () => {
    const raw273 = 'G00 X0.0 Y0.0\r\n; RAW_273\r\nM03\r\n';
    const opt273 = 'G00 X0.0 Y0.0\r\n; OPT_273\r\nM03\r\n';
    const rawLocked = 'G00 X0.0 Y0.0\r\n; RAW_LOCKED\r\nM03\r\n';

    // Chọn thư mục cha khác tên BackupOriginal -> tự tạo con BackupOriginal/LSX_01_Backup/273.CNC
    const cutDir = createMockDirectoryHandle(
      'LSX_01',
      {
        '273.CNC': raw273,
        '274.CNC': rawLocked,
        'BanVe_LSX_01.PDF': '%PDF-1.4',
      },
      { lockedFilenames: ['274_Rebuild.CNC'] },
    );
    const parentDriveDir = createMockDirectoryHandle('GoogleDrive_EUS');

    const res = await overwriteCncDirectory(cutDir, parentDriveDir, [
      { filename: '273.CNC', content: opt273, rawText: raw273 },
      { filename: '274.CNC', content: opt273, rawText: rawLocked },
    ]);

    expect(res.backupSubdirName).toBe('LSX_01_Backup');
    expect(res.removedOriginals).toEqual(['273.CNC']);
    expect(res.failedFiles).toHaveLength(1);
    expect(res.failedFiles[0].filename).toBe('274.CNC');

    // Bản gốc 273.CNC đã nằm nguyên tên trong BackupOriginal/LSX_01_Backup/
    const autoBackupRoot = parentDriveDir._getSubdir(BACKUP_ROOT_DIR_NAME);
    expect(autoBackupRoot).not.toBeNull();
    const backupSub = autoBackupRoot._getSubdir('LSX_01_Backup');
    expect(backupSub).not.toBeNull();
    expect(backupSub._getText('273.CNC')).toBe(raw273);

    // Trong LSX_01: 273.CNC đã xóa, thay bằng 273_Rebuild.CNC; 274.CNC ghi lỗi nên vẫn giữ nguyên bản gốc; .PDF không bị đụng tới
    expect(cutDir._getText('273.CNC')).toBeNull();
    expect(cutDir._getText('273_Rebuild.CNC')).toBe(opt273);
    expect(cutDir._getText('274.CNC')).toBe(rawLocked);
    expect(cutDir._getText('BanVe_LSX_01.PDF')).toBe('%PDF-1.4');

    // Chọn trực tiếp thư mục tên BackupOriginal -> dùng trực tiếp, không lồng đôi BackupOriginal/BackupOriginal
    const cutDir2 = createMockDirectoryHandle('LSX_02', { '273.CNC': raw273 });
    const directBackupDir = createMockDirectoryHandle(BACKUP_ROOT_DIR_NAME);
    await overwriteCncDirectory(cutDir2, directBackupDir, [
      { filename: '273.CNC', content: opt273, rawText: raw273 },
    ]);
    expect(directBackupDir._getSubdir(BACKUP_ROOT_DIR_NAME)).toBeNull();
    expect(directBackupDir._getSubdir('LSX_02_Backup')._getText('273.CNC')).toBe(raw273);
  });

  it('Ca 3: Giữ sạch 100% thư mục cắt (0 thư mục con, 0 file .json) và openCncDirectory chỉ đọc .CNC trực tiếp bỏ qua thư mục con', async () => {
    const raw197 = 'G00 X0.0 Y0.0\r\n; RAW_197\r\nM03\r\n';
    const opt197 = 'G00 X0.0 Y0.0\r\n; OPT_197\r\nM03\r\n';

    const cutDir = createMockDirectoryHandle('LSX_03', {
      '197.CNC': raw197,
      '.hidden.CNC': raw197,
      'TaiLieu.PDF': '%PDF',
    });
    const ignoredSubdir = createMockDirectoryHandle('ThuMucCon_Khac', {
      '999.CNC': raw197,
    });
    cutDir._addSubdir(ignoredSubdir);

    const opened = await openCncDirectory({ dirHandle: cutDir });
    expect(opened.files.map((f) => f.name)).toEqual(['197.CNC']);

    // Xóa thư mục con giả lập để kiểm tra sau overwriteCncDirectory không phát sinh bất kỳ thư mục con hay file .json nào
    const cleanCutDir = createMockDirectoryHandle('LSX_03_Clean', {
      '197.CNC': raw197,
      'TaiLieu.PDF': '%PDF',
    });
    const backupRoot = createMockDirectoryHandle(BACKUP_ROOT_DIR_NAME);

    await overwriteCncDirectory(cleanCutDir, backupRoot, [
      { filename: '197.CNC', content: opt197, rawText: raw197 },
    ]);

    expect(cleanCutDir._listSubdirNames()).toEqual([]);
    expect(cleanCutDir._listFileNames()).toEqual(['197_Rebuild.CNC', 'TaiLieu.PDF']);
    expect(cleanCutDir._listFileNames().some((n) => n.toLowerCase().endsWith('.json'))).toBe(false);

    const backupSub = backupRoot._getSubdir('LSX_03_Clean_Backup');
    expect(backupSub._listFileNames()).toEqual(['197.CNC']);
    expect(backupSub._listFileNames().some((n) => n.toLowerCase().endsWith('.json'))).toBe(false);
  });

  it('Ca 4: Chặn tuyệt đối chọn BackupOriginal trùng hoặc nằm bên trong thư mục cắt đang mở', async () => {
    const raw273 = 'G00 X0.0 Y0.0\r\n; RAW_273\r\nM03\r\n';
    const opt273 = 'G00 X0.0 Y0.0\r\n; OPT_273\r\nM03\r\n';

    const cutDir = createMockDirectoryHandle('LSX_04', { '273.CNC': raw273 });
    const nestedDir = createMockDirectoryHandle('BackupOriginal');
    cutDir._addSubdir(nestedDir);

    // Trường hợp A: chọn trùng chính thư mục cắt LSX_04
    await expect(
      overwriteCncDirectory(cutDir, cutDir, [
        { filename: '273.CNC', content: opt273, rawText: raw273 },
      ]),
    ).rejects.toMatchObject({ code: BACKUP_INSIDE_SOURCE_ERROR_CODE });

    // Trường hợp B: chọn thư mục con nằm bên trong LSX_04
    await expect(
      overwriteCncDirectory(cutDir, nestedDir, [
        { filename: '273.CNC', content: opt273, rawText: raw273 },
      ]),
    ).rejects.toMatchObject({ code: BACKUP_INSIDE_SOURCE_ERROR_CODE });

    // Thư mục cắt không bị thay đổi gì
    expect(cutDir._getText('273.CNC')).toBe(raw273);
    expect(cutDir._getText('273_Rebuild.CNC')).toBeNull();
  });

  it('Ca 5: Lưu lần 2 trên tệp *_Rebuild.CNC ghi đè đúng tên đó, tuyệt đối không sinh _Rebuild_Rebuild.CNC và không ghi đè mất bản gốc', async () => {
    const raw273 = 'G00 X0.0 Y0.0\r\n; RAW_273_GOC\r\nM03\r\n';
    const optV1 = 'G00 X0.0 Y0.0\r\n; OPT_273_V1\r\nM03\r\n';
    const optV2 = 'G00 X0.0 Y0.0\r\n; OPT_273_V2_CHINH_TAY\r\nM03\r\n';

    const cutDir = createMockDirectoryHandle('LSX_05', { '273.CNC': raw273 });
    const backupRoot = createMockDirectoryHandle(BACKUP_ROOT_DIR_NAME);

    // Lần 1: 273.CNC -> sao lưu sang BackupOriginal/LSX_05_Backup/273.CNC, tạo 273_Rebuild.CNC và xóa 273.CNC
    await overwriteCncDirectory(cutDir, backupRoot, [
      { filename: '273.CNC', content: optV1, rawText: raw273 },
    ]);
    expect(cutDir._listFileNames()).toEqual(['273_Rebuild.CNC']);
    expect(backupRoot._getSubdir('LSX_05_Backup')._getText('273.CNC')).toBe(raw273);

    // Lần 2: người dùng mở lại hoặc chỉnh tay rồi lưu lại tệp 273_Rebuild.CNC
    const res2 = await overwriteCncDirectory(cutDir, backupRoot, [
      { filename: '273_Rebuild.CNC', content: optV2, rawText: optV1 },
    ]);
    expect(res2.savedFiles).toEqual([
      { originalName: '273_Rebuild.CNC', outputName: '273_Rebuild.CNC', movedOriginal: false },
    ]);
    expect(res2.backedUpFiles).toEqual([]);
    expect(res2.skippedBackupFiles).toEqual(['273_Rebuild.CNC']);

    // Tuyệt đối không sinh 273_Rebuild_Rebuild.CNC và bản gốc trong BackupOriginal/LSX_05_Backup/273.CNC vẫn nguyên vẹn RAW_273_GOC
    expect(cutDir._listFileNames()).toEqual(['273_Rebuild.CNC']);
    expect(cutDir._getText('273_Rebuild.CNC')).toBe(optV2);
    expect(cutDir._getText('273_Rebuild_Rebuild.CNC')).toBeNull();
    expect(backupRoot._getSubdir('LSX_05_Backup')._getText('273.CNC')).toBe(raw273);
  });

  it('Ca 6 (TDD): openCncDirectory mặc định lọc bỏ hoàn toàn tệp *_Rebuild.CNC và trả về đúng số lượng bỏ qua; includeRebuilt=true cho phép xem lại', async () => {
    const f1 = await loadSampleCncFile('197.CNC');
    const f2 = await loadSampleCncFile('16617.CNC');

    const cutDir = createMockDirectoryHandle('9925', {
      '197.CNC': f1.rawText,
      '16617_Rebuild.CNC': f2.rawText,
      '273_rebuild.cnc': f1.rawText,
    });

    // Mặc định chỉ nạp tệp gốc chưa tối ưu, bỏ qua toàn bộ *_Rebuild.CNC
    const openedDefault = await openCncDirectory({ dirHandle: cutDir });
    expect(openedDefault.files.map((f) => f.name)).toEqual(['197.CNC']);
    expect(openedDefault.skippedRebuiltCount).toBe(2);
    expect(openedDefault.totalCncCount).toBe(3);

    // Khi 100% tệp trong thư mục đã là *_Rebuild.CNC
    const allRebuiltDir = createMockDirectoryHandle('9925_Done', {
      '197_Rebuild.CNC': f1.rawText,
      '16617_Rebuild.CNC': f2.rawText,
    });
    const openedAllDone = await openCncDirectory({ dirHandle: allRebuiltDir });
    expect(openedAllDone.files).toEqual([]);
    expect(openedAllDone.skippedRebuiltCount).toBe(2);
    expect(openedAllDone.totalCncCount).toBe(2);

    // Khi người dùng chủ động bấm Xem lại tệp đã tối ưu (onlyRebuilt: true)
    const reopenedView = await openCncDirectory({ dirHandle: allRebuiltDir, onlyRebuilt: true });
    expect(reopenedView.files.map((f) => f.name)).toEqual(['197_Rebuild.CNC', '16617_Rebuild.CNC']);
    expect(reopenedView.files.every((f) => f.isRebuiltFile === true && f.alreadyOptimized === true)).toBe(true);
  });

  it('Ca 7 (TDD): Nạp ngược tệp *_Rebuild.CNC xuất từ generateSeYoungCnc (có nối cầu, xẻ nửa, Gap, tôn thừa) đạt 0 lỗi CAMduct giả', async () => {
    const sample = await loadSampleCncFile('16617.CNC');
    const parsed = parseSeYoungCnc(sample.rawText);
    const adjusted = adjustRipCut(parsed, {
      actualSheetWidthMm: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.ACTUAL_SHEET_WIDTH_MM,
      edgeSeekOffsetY: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.EDGE_SEEK_OFFSET_Y_MM,
      overcutMm: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.OVERCUT_MM,
      clampYToZero: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.CLAMP_Y_TO_ZERO,
    });

    const opt = optimizeCuttingPath(adjusted.program, {
      mode: OPTIMIZE_MODES.OPTIMAL,
      safeCutEnabled: true,
      holeCutMode: 'before',
      microJointEnabled: true,
      microJointMm: CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.WIDTH_MM,
      bridgeCutEnabled: true,
      bridgeMaxDistanceMm: CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.MAX_DISTANCE_MM,
      skeletonBridgeMaxDistanceMm: CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.SKELETON_BRIDGE_MAX_DISTANCE_MM,
      remnantMode: REMNANT_MODES.SMART,
      maxY: CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
    });

    const rebuiltCncText = generateSeYoungCnc(opt.program);
    const reparsed = parseSeYoungCnc(rebuiltCncText);

    // Xác nhận nếu kiểm tra như tệp CAMduct gốc thì sẽ phát sinh lỗi giả (do nối cầu/Gap/tôn thừa)
    const valAsRaw = validateSheet(reparsed, {
      maxY: CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
      excludeRipCutFromYCheck: true,
    });
    expect(valAsRaw.camductErrors.length).toBeGreaterThan(0);

    // Khi nhận diện là tệp đã hậu kỳ (isRebuiltFile: true): đạt 0 lỗi CAMduct giả, không tô đỏ phôi
    const valAsRebuilt = validateSheet(reparsed, {
      maxY: CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
      excludeRipCutFromYCheck: true,
      isRebuiltFile: true,
    });
    expect(valAsRebuilt.isRebuiltFile).toBe(true);
    expect(valAsRebuilt.hasCamductErrors).toBe(false);
    expect(valAsRebuilt.camductErrors).toEqual([]);
    expect(valAsRebuilt.errorContourIds).toEqual([]);
  });
});

function createMockIndexedDb() {
  const stores = new Map();
  return {
    open(_name, _version) {
      const req = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };
      const db = {
        objectStoreNames: {
          contains(storeName) {
            return stores.has(storeName);
          },
        },
        createObjectStore(storeName) {
          if (!stores.has(storeName)) stores.set(storeName, new Map());
        },
        transaction(storeName) {
          if (!stores.has(storeName)) stores.set(storeName, new Map());
          const map = stores.get(storeName);
          const tx = {
            oncomplete: null,
            onerror: null,
            objectStore() {
              return {
                get(key) {
                  const r = { result: map.get(key), error: null, onsuccess: null, onerror: null };
                  queueMicrotask(() => {
                    r.onsuccess?.();
                    tx.oncomplete?.();
                  });
                  return r;
                },
                put(value, key) {
                  map.set(key, value);
                  const r = { result: key, error: null, onsuccess: null, onerror: null };
                  queueMicrotask(() => {
                    r.onsuccess?.();
                    tx.oncomplete?.();
                  });
                  return r;
                },
                delete(key) {
                  map.delete(key);
                  const r = { result: undefined, error: null, onsuccess: null, onerror: null };
                  queueMicrotask(() => {
                    r.onsuccess?.();
                    tx.oncomplete?.();
                  });
                  return r;
                },
              };
            },
          };
          return tx;
        },
        close() {},
      };
      req.result = db;
      queueMicrotask(() => {
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

describe('fileService — Thư mục gốc CNC mở 1 chạm & kích hoạt lại quyền phiên mới', () => {
  it('Ca 8: Quét danh sách thư mục con LSX tự động bỏ qua BackupOriginal (hoa/thường), thư mục ẩn và tệp lẻ', async () => {
    const cncRoot = createMockDirectoryHandle('GoogleDrive_CNC', {
      'loose.CNC': 'G00 X0.0 Y0.0\r\nM03\r\n',
      'Readme.txt': 'note',
    });
    cncRoot._addSubdir(createMockDirectoryHandle('LSX_10'));
    cncRoot._addSubdir(createMockDirectoryHandle('LSX_2'));
    cncRoot._addSubdir(createMockDirectoryHandle('9925'));
    cncRoot._addSubdir(createMockDirectoryHandle(BACKUP_ROOT_DIR_NAME));
    cncRoot._addSubdir(createMockDirectoryHandle('.hidden_sync'));

    const subdirs = await listCncSubdirectories(cncRoot);
    expect(subdirs.map((d) => d.name)).toEqual(['LSX_10', 'LSX_2', '9925']);
    expect(subdirs.some((d) => d.name.toLowerCase() === BACKUP_ROOT_DIR_NAME.toLowerCase())).toBe(
      false,
    );

    // Kiểm tra thêm biến thể chữ thường `backuporiginal`
    const cncRootLower = createMockDirectoryHandle('Drive_CNC_2');
    cncRootLower._addSubdir(createMockDirectoryHandle('backuporiginal'));
    cncRootLower._addSubdir(createMockDirectoryHandle('LSX_01'));
    const subdirsLower = await listCncSubdirectories(cncRootLower);
    expect(subdirsLower.map((d) => d.name)).toEqual(['LSX_01']);
  });

  it('Ca 9: Mở 1 chạm thư mục con LSX không hiện hộp thoại, mặc định lọc bỏ *_Rebuild.CNC và chặn mở BackupOriginal', async () => {
    const f1 = await loadSampleCncFile('197.CNC');
    const f2 = await loadSampleCncFile('16617.CNC');

    const cncRoot = createMockDirectoryHandle('Drive_CNC');
    const lsxDir = createMockDirectoryHandle('LSX_9925', {
      '197.CNC': f1.rawText,
      '16617_Rebuild.CNC': f2.rawText,
      '273_rebuild.cnc': f1.rawText,
      'BanVe.PDF': '%PDF-1.4',
    });
    const backupDir = createMockDirectoryHandle(BACKUP_ROOT_DIR_NAME, {
      '999.CNC': f1.rawText,
    });
    cncRoot._addSubdir(lsxDir);
    cncRoot._addSubdir(backupDir);

    // Mở 1 chạm bằng handle thư mục con -> lọc bỏ toàn bộ *_Rebuild.CNC
    const opened = await openCncSubdirectory(cncRoot, lsxDir);
    expect(opened.directoryName).toBe('LSX_9925');
    expect(opened.files.map((f) => f.name)).toEqual(['197.CNC']);
    expect(opened.skippedRebuiltCount).toBe(2);
    expect(opened.totalCncCount).toBe(3);

    // Mở 1 chạm bằng tên thư mục con với onlyRebuilt: true -> xem lại các tệp đã tối ưu
    const reopened = await openCncSubdirectory(cncRoot, 'LSX_9925', { onlyRebuilt: true });
    expect(reopened.files.map((f) => f.name)).toEqual(['273_rebuild.cnc', '16617_Rebuild.CNC']);
    expect(reopened.files.every((f) => f.isRebuiltFile && f.alreadyOptimized)).toBe(true);

    // Cấm mở trực tiếp BackupOriginal làm thư mục cắt
    await expect(openCncSubdirectory(cncRoot, backupDir)).rejects.toThrow(/BackupOriginal/i);
    await expect(openCncSubdirectory(cncRoot, BACKUP_ROOT_DIR_NAME)).rejects.toThrow(
      /BackupOriginal/i,
    );
  });

  it('Ca 10: Lưu đè đúng thư mục con đang mở 1 chạm (ghi *_Rebuild.CNC vào đúng thư mục con, di chuyển gốc sang BackupOriginal/<TênCon>_Backup, 0 file phụ)', async () => {
    const raw197 = 'G00 X0.0 Y0.0\r\n; RAW_197\r\nM03\r\n';
    const opt197 = 'G00 X0.0 Y0.0\r\n; OPT_197\r\nM03\r\n';
    const rawOther = 'G00 X0.0 Y0.0\r\n; RAW_LSX_02\r\nM03\r\n';

    const cncRoot = createMockDirectoryHandle('GoogleDrive_CNC');
    const lsx10 = createMockDirectoryHandle('LSX_10', {
      '197.CNC': raw197,
      'BanVe_LSX_10.PDF': '%PDF-1.4',
    });
    const lsx02 = createMockDirectoryHandle('LSX_02', {
      '273.CNC': rawOther,
    });
    const backupRoot = createMockDirectoryHandle(BACKUP_ROOT_DIR_NAME);
    cncRoot._addSubdir(lsx10);
    cncRoot._addSubdir(lsx02);
    cncRoot._addSubdir(backupRoot);

    const subdirs = await listCncSubdirectories(cncRoot);
    const targetSub = subdirs.find((d) => d.name === 'LSX_10');
    expect(targetSub).toBeTruthy();

    const opened = await openCncSubdirectory(cncRoot, targetSub.dirHandle);
    const saveRes = await overwriteCncDirectory(opened.dirHandle, backupRoot, [
      { filename: '197.CNC', content: opt197, rawText: raw197 },
    ]);

    expect(saveRes.savedFiles).toEqual([
      { originalName: '197.CNC', outputName: '197_Rebuild.CNC', movedOriginal: true },
    ]);
    expect(saveRes.backupSubdirName).toBe('LSX_10_Backup');

    // Đúng thư mục con LSX_10 được lưu đè sạch sẽ (0 thư mục con, 0 file phụ .json, giữ nguyên .PDF)
    expect(lsx10._listSubdirNames()).toEqual([]);
    expect(lsx10._listFileNames()).toEqual(['197_Rebuild.CNC', 'BanVe_LSX_10.PDF']);
    expect(lsx10._getText('197_Rebuild.CNC')).toBe(opt197);
    expect(lsx10._getText('197.CNC')).toBeNull();

    // Bản gốc được di chuyển đúng sang BackupOriginal/LSX_10_Backup/197.CNC (không lồng đôi)
    expect(backupRoot._getSubdir(BACKUP_ROOT_DIR_NAME)).toBeNull();
    const backupSub = backupRoot._getSubdir('LSX_10_Backup');
    expect(backupSub).not.toBeNull();
    expect(backupSub._getText('197.CNC')).toBe(raw197);

    // Thư mục con anh em LSX_02 hoàn toàn không bị đụng tới
    expect(lsx02._listFileNames()).toEqual(['273.CNC']);
    expect(lsx02._getText('273.CNC')).toBe(rawOther);
  });

  it('Ca 11: Kích hoạt lại quyền đọc-ghi gọn 1 chạm (thừa hưởng quyền thư mục con, không hỏi thừa) và lưu độc lập 2 khóa trong IndexedDB', async () => {
    let rootPerm = 'prompt';
    let rootRequestCount = 0;
    let backupRequestCount = 0;

    const mockRoot = {
      kind: 'directory',
      name: 'GoogleDrive_CNC',
      async queryPermission() {
        return rootPerm;
      },
      async requestPermission() {
        rootRequestCount += 1;
        rootPerm = 'granted';
        return 'granted';
      },
    };
    // BackupOriginal nằm bên trong GoogleDrive_CNC -> tự thừa hưởng quyền khi cha được cấp quyền
    const nestedBackup = {
      kind: 'directory',
      name: BACKUP_ROOT_DIR_NAME,
      async queryPermission() {
        return rootPerm;
      },
      async requestPermission() {
        backupRequestCount += 1;
        return 'granted';
      },
    };

    expect(await queryDirectoryPermission(mockRoot)).toBe('prompt');
    expect(await queryDirectoryPermission(null)).toBe('missing');

    const reconnectRes = await reconnectWorkshopDirectories({
      cncRootHandle: mockRoot,
      backupRootHandle: nestedBackup,
    });
    expect(reconnectRes).toEqual({
      cncPermission: 'granted',
      backupPermission: 'granted',
      allGranted: true,
    });
    expect(rootRequestCount).toBe(1);
    expect(backupRequestCount).toBe(0);

    // Kiểm tra lưu độc lập 2 khóa (Thư mục gốc CNC cạnh BackupOriginal) trong IndexedDB
    const prevIndexedDb = globalThis.indexedDB;
    globalThis.indexedDB = createMockIndexedDb();
    try {
      await saveCncRootHandle(mockRoot);
      await saveBackupRootHandle(nestedBackup);

      expect(await loadSavedCncRootHandle()).toBe(mockRoot);
      expect(await loadSavedBackupRootHandle()).toBe(nestedBackup);

      await clearSavedCncRootHandle();
      expect(await loadSavedCncRootHandle()).toBeNull();
      expect(await loadSavedBackupRootHandle()).toBe(nestedBackup);

      await clearSavedBackupRootHandle();
      expect(await loadSavedBackupRootHandle()).toBeNull();
    } finally {
      globalThis.indexedDB = prevIndexedDb;
    }
  });
});

describe('fileService + sheetValidator (TDD) — Phân biệt giới hạn Y cho tệp *_Rebuild.CNC (0 báo giả Vượt khổ Y)', () => {
  const FIXTURES_DIR = resolve(process.cwd(), 'tests/fixtures/cnc');

  it('Ca 12 (TDD): 541, 544, 551.CNC qua optimizeCuttingPath (smart) -> generateSeYoungCnc -> parseSeYoungCnc -> validateSheet(isRebuiltFile: true) đạt 0 lỗi Vượt khổ Y và isValid === true', () => {
    const workshopParams = {
      maxY: CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
      actualSheetWidthMm: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.ACTUAL_SHEET_WIDTH_DEFAULT_MM,
      edgeSeekOffsetY: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.EDGE_SEEK_OFFSET_Y_MM,
      overcutMm: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.OVERCUT_MM,
      clampYToZero: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.CLAMP_Y_TO_ZERO,
    };

    for (const filename of ['541.CNC', '544.CNC', '551.CNC']) {
      const rawText = readFileSync(resolve(FIXTURES_DIR, filename), 'utf8');
      const parsed = parseSeYoungCnc(rawText);
      const adjusted = adjustRipCut(parsed, workshopParams);
      const opt = optimizeCuttingPath(adjusted.program, {
        mode: OPTIMIZE_MODES.OPTIMAL,
        safeCutEnabled: true,
        holeCutMode: 'before',
        microJointEnabled: true,
        microJointMm: CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.WIDTH_MM,
        bridgeCutEnabled: true,
        bridgeMaxDistanceMm: CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.MAX_DISTANCE_MM,
        skeletonBridgeMaxDistanceMm:
          CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.SKELETON_BRIDGE_MAX_DISTANCE_MM,
        remnantMode: REMNANT_MODES.SMART,
        ...workshopParams,
      });

      const rebuiltCnc = generateSeYoungCnc(opt.program);
      const reparsed = parseSeYoungCnc(rebuiltCnc);
      const val = validateSheet(reparsed, {
        ...workshopParams,
        excludeRipCutFromYCheck: true,
        isRebuiltFile: true,
      });

      // Xác nhận chương trình đã tối ưu thật sự có đường cắt biên Trên đạt 1204.0 mm
      expect(val.bounds.maxY).toBeCloseTo(1204.0, 1);
      // Nhưng tuyệt đối KHÔNG báo giả Vượt khổ Y và KHÔNG gắn đỏ đường nào
      expect(val.exceedsMaxY, `${filename} không được báo giả Vượt khổ Y`).toBe(false);
      expect(val.warnings.filter((w) => w.code === 'EXCEEDS_MAX_Y')).toEqual([]);
      expect(val.overYContourIds).toEqual([]);
      expect(val.isValid, `${filename} sau lưu *_Rebuild.CNC phải hợp lệ hoàn toàn`).toBe(true);
    }
  });

  it('Ca 13 (TDD): Phân biệt chặt giới hạn Y — tệp gốc giữ 1200 mm (riêng rip_cut tới actualYMax), tệp *_Rebuild.CNC chỉ báo khi Y < -0.5, đường hở > actualYMax + 0.5 hoặc phôi kín > 1200.5', () => {
    const workshopParams = {
      maxY: 1200,
      actualSheetWidthMm: 1205,
      edgeSeekOffsetY: 2,
      overcutMm: 1,
      clampYToZero: true,
    };

    // 1. Tệp gốc CAMduct có phôi kín <= 1200 và rip_cut đã kéo lố 1204.0 -> hợp lệ
    const rawWithAdjustedRip = parseSeYoungCnc([
      'N00 G00 X10.0 Y10.0 Z0.0', 'N01 T01', 'N02 T10',
      'N03 G01 X300.0 Y10.0 Z0.0', 'N04 G01 X300.0 Y1198.0 Z0.0',
      'N05 G01 X10.0 Y1198.0 Z0.0', 'N06 G01 X10.0 Y10.0 Z0.0', 'N07 T20', 'N08 T02',
      'N09 G00 X350.0 Y0.0 Z0.0', 'N10 T01', 'N11 T10',
      'N12 G01 X350.0 Y1204.0 Z0.0', 'N13 T20', 'N14 T02', 'N15 M03',
    ].join('\r\n'));
    const valRawRip = validateSheet(rawWithAdjustedRip, { ...workshopParams, isRebuiltFile: false });
    expect(valRawRip.exceedsMaxY).toBe(false);
    expect(valRawRip.isValid).toBe(true);

    // 2. Tệp gốc CAMduct có phôi kín vượt 1200 (1202.0 mm) -> PHẢI báo Vượt khổ Y
    const rawOverPart = parseSeYoungCnc([
      'N00 G00 X10.0 Y10.0 Z0.0', 'N01 T01', 'N02 T10',
      'N03 G01 X300.0 Y10.0 Z0.0', 'N04 G01 X300.0 Y1202.0 Z0.0',
      'N05 G01 X10.0 Y1202.0 Z0.0', 'N06 G01 X10.0 Y10.0 Z0.0', 'N07 T20', 'N08 T02',
      'N09 M03',
    ].join('\r\n'));
    const valRawOver = validateSheet(rawOverPart, { ...workshopParams, isRebuiltFile: false });
    expect(valRawOver.exceedsMaxY).toBe(true);
    expect(valRawOver.overYContourIds).toEqual([1]);

    // 3. Tệp *_Rebuild.CNC có đường cắt hở vượt actualYMax + 0.5 (1206.0 > 1204.5) -> PHẢI báo Vượt khổ Y
    const rebuiltOpenTooHigh = parseSeYoungCnc([
      'N00 G00 X10.0 Y10.0 Z0.0', 'N01 T01', 'N02 T10',
      'N03 G01 X300.0 Y10.0 Z0.0', 'N04 G01 X300.0 Y1100.0 Z0.0',
      'N05 G01 X10.0 Y1100.0 Z0.0', 'N06 G01 X10.0 Y10.0 Z0.0', 'N07 T20', 'N08 T02',
      'N09 G00 X150.0 Y1105.0 Z0.0', 'N10 T01', 'N11 T10',
      'N12 G01 X150.0 Y1206.0 Z0.0', 'N13 T20', 'N14 T02', 'N15 M03',
    ].join('\r\n'));
    const valOpenHigh = validateSheet(rebuiltOpenTooHigh, { ...workshopParams, isRebuiltFile: true });
    expect(valOpenHigh.exceedsMaxY).toBe(true);
    expect(valOpenHigh.overYContourIds).toEqual([2]);

    // 4. Tệp *_Rebuild.CNC có tọa độ âm Y < -0.5 (-1.2 mm) -> PHẢI báo Vượt khổ Y
    const rebuiltNegY = parseSeYoungCnc([
      'N00 G00 X150.0 Y-1.2 Z0.0', 'N01 T01', 'N02 T10',
      'N03 G01 X150.0 Y1204.0 Z0.0', 'N04 T20', 'N05 T02', 'N06 M03',
    ].join('\r\n'));
    const valNegY = validateSheet(rebuiltNegY, { ...workshopParams, isRebuiltFile: true });
    expect(valNegY.exceedsMaxY).toBe(true);
    expect(valNegY.overYContourIds).toEqual([1]);

    // 5. Tệp *_Rebuild.CNC có phôi kín độc lập vượt sheetWidthY + 0.5 (1202.0 > 1200.5) -> PHẢI báo Vượt khổ Y
    const valClosedOverRebuilt = validateSheet(rawOverPart, { ...workshopParams, isRebuiltFile: true });
    expect(valClosedOverRebuilt.exceedsMaxY).toBe(true);
    expect(valClosedOverRebuilt.overYContourIds).toEqual([1]);
  });
});

describe('fileService (TDD) — 4 nâng cấp: _BackupOriginal, sắp xếp LSX giảm dần, tệp lẻ gốc & xem lại thư mục đã tối ưu', () => {
  const FIXTURES_DIR = resolve(process.cwd(), 'tests/fixtures/cnc');

  it('Ca 14 (TDD): Đổi tên mặc định sang _BackupOriginal, bỏ qua cả _BackupOriginal lẫn BackupOriginal cũ (hoa/thường) và sắp xếp LSX giảm dần tự nhiên 13000 > 11000 > 9999 > 0001', async () => {
    expect(BACKUP_ROOT_DIR_NAME).toBe('_BackupOriginal');
    expect(LEGACY_BACKUP_ROOT_DIR_NAME).toBe('BackupOriginal');
    expect(isBackupRootDirName('_BackupOriginal')).toBe(true);
    expect(isBackupRootDirName('_backuporiginal')).toBe(true);
    expect(isBackupRootDirName('BackupOriginal')).toBe(true);
    expect(isBackupRootDirName('backuporiginal')).toBe(true);
    expect(isBackupRootDirName('13000')).toBe(false);

    const cncRoot = createMockDirectoryHandle('GoogleDrive_CNC', {
      'le_01.CNC': 'G00 X0.0 Y0.0\r\nM03\r\n',
      'le_02_Rebuild.CNC': 'G00 X0.0 Y0.0\r\nM03\r\n',
    });
    cncRoot._addSubdir(createMockDirectoryHandle('0001'));
    cncRoot._addSubdir(createMockDirectoryHandle('9999'));
    cncRoot._addSubdir(createMockDirectoryHandle('11000'));
    cncRoot._addSubdir(createMockDirectoryHandle('13000'));
    cncRoot._addSubdir(createMockDirectoryHandle('_BackupOriginal'));
    cncRoot._addSubdir(createMockDirectoryHandle('BackupOriginal'));
    cncRoot._addSubdir(createMockDirectoryHandle('.sync_tmp'));

    const subdirs = await listCncSubdirectories(cncRoot);
    expect(subdirs.map((d) => d.name)).toEqual(['13000', '11000', '9999', '0001']);

    const scanned = await scanCncRootContents(cncRoot);
    expect(scanned.subdirs.map((d) => d.name)).toEqual(['13000', '11000', '9999', '0001']);
    expect(scanned.looseOriginalCount).toBe(1);
    expect(scanned.looseRebuiltCount).toBe(1);
    expect(scanned.looseTotalCount).toBe(2);

    // Vẫn cấm mở trực tiếp cả _BackupOriginal lẫn BackupOriginal cũ
    await expect(openCncSubdirectory(cncRoot, '_BackupOriginal')).rejects.toThrow(/_BackupOriginal|BackupOriginal/i);
    await expect(openCncSubdirectory(cncRoot, 'BackupOriginal')).rejects.toThrow(/_BackupOriginal|BackupOriginal/i);
  });

  it('Ca 15 (TDD): Nạp & lưu đè tệp lẻ trực tiếp trong Thư mục gốc CNC -> ghi *_Rebuild.CNC tại gốc, chuyển bản gốc nguyên tên thẳng vào _BackupOriginal/<TênTệp>.CNC (không thư mục con) & ngoại lệ an toàn isBackupLocationInsideSource', async () => {
    const raw197 = 'G00 X0.0 Y0.0\r\n; RAW_ROOT_197\r\nM03\r\n';
    const opt197 = 'G00 X0.0 Y0.0\r\n; OPT_ROOT_197\r\nM03\r\n';
    const rawLocked = 'G00 X0.0 Y0.0\r\n; RAW_ROOT_LOCKED\r\nM03\r\n';

    const cncRoot = createMockDirectoryHandle(
      'GoogleDrive_CNC',
      {
        '197.CNC': raw197,
        '198.CNC': rawLocked,
        '500_Rebuild.CNC': 'G00 X0.0 Y0.0\r\n; DONE\r\nM03\r\n',
        'BanVe.PDF': '%PDF-1.4',
      },
      { lockedFilenames: ['198_Rebuild.CNC'] },
    );
    const backupInRoot = createMockDirectoryHandle('_BackupOriginal');
    const lsxDir = createMockDirectoryHandle('LSX_13000', { '273.CNC': raw197 });
    const badBackupInLsx = createMockDirectoryHandle('_BackupOriginal');
    lsxDir._addSubdir(badBackupInLsx);
    cncRoot._addSubdir(backupInRoot);
    cncRoot._addSubdir(lsxDir);

    // 1. Nạp tệp lẻ ở Thư mục gốc CNC mặc định lọc bỏ *_Rebuild.CNC
    const openedLoose = await openCncRootLooseFiles(cncRoot);
    expect(openedLoose.isRootLooseMode).toBe(true);
    expect(openedLoose.files.map((f) => f.name)).toEqual(['197.CNC', '198.CNC']);
    expect(openedLoose.skippedRebuiltCount).toBe(1);

    // 2. Ngoại lệ an toàn cho isBackupLocationInsideSource:
    // - Cho phép khi lưu tệp lẻ từ Thư mục gốc CNC vào chính Thư mục gốc (tự trỏ _BackupOriginal) hoặc con _BackupOriginal
    expect(
      await isBackupLocationInsideSource(cncRoot, backupInRoot, { allowDirectBackupChild: true }),
    ).toBe(false);
    expect(
      await isBackupLocationInsideSource(cncRoot, cncRoot, { allowDirectBackupChild: true }),
    ).toBe(false);
    // - Vẫn CẤM nếu backup là thư mục con LSX hoặc _BackupOriginal nằm bên trong thư mục con LSX
    expect(
      await isBackupLocationInsideSource(cncRoot, lsxDir, { allowDirectBackupChild: true }),
    ).toBe(true);
    expect(
      await isBackupLocationInsideSource(lsxDir, badBackupInLsx, { allowDirectBackupChild: false }),
    ).toBe(true);
    expect(
      await isBackupLocationInsideSource(lsxDir, badBackupInLsx),
    ).toBe(true);

    // 3. Lưu đè tệp lẻ gốc vào _BackupOriginal nằm ngay trong Thư mục gốc CNC
    const saveRes = await overwriteCncDirectory(
      cncRoot,
      backupInRoot,
      [
        { filename: '197.CNC', content: opt197, rawText: raw197 },
        { filename: '198.CNC', content: opt197, rawText: rawLocked },
      ],
      { isRootLooseFiles: true },
    );

    expect(saveRes.isRootLooseFiles).toBe(true);
    expect(saveRes.backupSubdir).toBeNull();
    expect(saveRes.backupSubdirName).toBe('');
    expect(saveRes.savedFiles).toEqual([
      { originalName: '197.CNC', outputName: '197_Rebuild.CNC', movedOriginal: true },
    ]);
    expect(saveRes.removedOriginals).toEqual(['197.CNC']);
    expect(saveRes.failedFiles).toHaveLength(1);
    expect(saveRes.failedFiles[0].filename).toBe('198.CNC');

    // Trong Thư mục gốc CNC: 197.CNC đã xóa, thay bằng 197_Rebuild.CNC; 198.CNC lỗi nên giữ nguyên gốc; .PDF không đụng tới
    expect(cncRoot._getText('197.CNC')).toBeNull();
    expect(cncRoot._getText('197_Rebuild.CNC')).toBe(opt197);
    expect(cncRoot._getText('198.CNC')).toBe(rawLocked);
    expect(cncRoot._getText('BanVe.PDF')).toBe('%PDF-1.4');

    // Trong _BackupOriginal: 197.CNC nằm thẳng ở _BackupOriginal/197.CNC, KHÔNG tạo thư mục con *_Backup
    expect(backupInRoot._listSubdirNames()).toEqual([]);
    expect(backupInRoot._getText('197.CNC')).toBe(raw197);

    // Lưu đè thư mục con LSX có _BackupOriginal nằm bên trong LSX VẪN BỊ CHẶN TUYỆT ĐỐI
    await expect(
      overwriteCncDirectory(lsxDir, badBackupInLsx, [
        { filename: '273.CNC', content: opt197, rawText: raw197 },
      ]),
    ).rejects.toMatchObject({ code: BACKUP_INSIDE_SOURCE_ERROR_CODE });
  });

  it('Ca 16 (TDD): Mở trực tiếp thư mục LSX chỉ còn tệp *_Rebuild.CNC (kể cả viết thường _rebuild.cnc) với fallbackToRebuilt=true nạp thành công chế độ chỉ xem (0 lỗi giả Y 1204 / X -5.0, khóa lưu đè)', async () => {
    const workshopParams = {
      maxY: CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
      actualSheetWidthMm: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.ACTUAL_SHEET_WIDTH_DEFAULT_MM,
      edgeSeekOffsetY: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.EDGE_SEEK_OFFSET_Y_MM,
      overcutMm: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.OVERCUT_MM,
      clampYToZero: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.CLAMP_Y_TO_ZERO,
    };

    // Tạo 1 file đã hậu kỳ thật (có cả biên Trên 1204.0 và đầu thoát biên Trái X = -5.0)
    const rawText = readFileSync(resolve(FIXTURES_DIR, '17561.CNC'), 'utf8');
    const parsed = parseSeYoungCnc(rawText);
    const adjusted = adjustRipCut(parsed, workshopParams);
    const opt = optimizeCuttingPath(adjusted.program, {
      mode: OPTIMIZE_MODES.OPTIMAL,
      safeCutEnabled: true,
      holeCutMode: 'before',
      microJointEnabled: true,
      microJointMm: CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.WIDTH_MM,
      bridgeCutEnabled: true,
      bridgeMaxDistanceMm: CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.MAX_DISTANCE_MM,
      skeletonBridgeMaxDistanceMm:
        CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.SKELETON_BRIDGE_MAX_DISTANCE_MM,
      remnantMode: REMNANT_MODES.SMART,
      ...workshopParams,
    });
    const rebuiltText = generateSeYoungCnc(opt.program);

    const cncRoot = createMockDirectoryHandle('GoogleDrive_CNC');
    const doneLsx = createMockDirectoryHandle('13000', {
      '17561_Rebuild.CNC': rebuiltText,
      '17561_lower_rebuild.cnc': rebuiltText,
    });
    cncRoot._addSubdir(doneLsx);

    // 1. Mở trực tiếp thư mục LSX đã tối ưu hoàn toàn với fallbackToRebuilt: true
    const opened = await openCncSubdirectory(cncRoot, doneLsx, { fallbackToRebuilt: true });
    expect(opened.isRebuiltReviewMode).toBe(true);
    expect(opened.skippedRebuiltCount).toBe(0);
    expect(opened.rebuiltCount).toBe(2);
    expect(opened.files.map((f) => f.name)).toEqual(['17561_lower_rebuild.cnc', '17561_Rebuild.CNC']);
    expect(opened.files.every((f) => f.isRebuiltFile === true && f.alreadyOptimized === true)).toBe(
      true,
    );

    // 2. Xác nhận 0 lỗi giả CAMduct / Vượt khổ Y 1204 / Vượt biên âm X -5.0 và khóa Lưu đè (hasChanges === false)
    for (const file of opened.files) {
      const reparsed = parseSeYoungCnc(file.rawText);
      const val = validateSheet(reparsed, {
        ...workshopParams,
        excludeRipCutFromYCheck: true,
        isRebuiltFile: true,
      });
      expect(val.isRebuiltFile).toBe(true);
      expect(val.hasCamductErrors).toBe(false);
      expect(val.exceedsMaxY).toBe(false);
      expect(val.warnings).toEqual([]);
      expect(val.isValid).toBe(true);

      const exportState = resolveSheetExportState(
        {
          id: 'sheet-rebuilt-1',
          name: file.name,
          rawText: file.rawText,
          parsed: reparsed,
          originalParsed: reparsed,
          validation: val,
          isRebuiltFile: true,
          alreadyOptimized: true,
        },
        { params: workshopParams },
      );
      expect(exportState.hasChanges).toBe(false);
    }

    // 3. Mở nút Xem lại tệp đã tối ưu (onlyRebuilt: true) trực tiếp trên thư mục đó cũng thành công 100%
    const viewOnly = await openCncDirectory({ dirHandle: doneLsx, onlyRebuilt: true });
    expect(viewOnly.isRebuiltReviewMode).toBe(true);
    expect(viewOnly.files).toHaveLength(2);
    expect(viewOnly.files.every((f) => f.isRebuiltFile === true)).toBe(true);
  });
});

function createInstrumentedDirectoryHandle(name, initialFiles = {}, hooks = {}) {
  const base = createMockDirectoryHandle(name, initialFiles, {
    lockedFilenames: hooks.lockedFilenames || [],
  });
  const lockedSubdirFiles = new Set(
    (hooks.lockedSubdirFilenames || []).map((n) => n.toLowerCase()),
  );

  function wrapFileHandle(fh, dirLabel) {
    return {
      ...fh,
      async createWritable() {
        const writable = await fh.createWritable();
        return {
          async write(chunk) {
            hooks.onWriteStart?.(dirLabel, fh.name);
            try {
              const delayMs =
                typeof hooks.getWriteDelayMs === 'function'
                  ? hooks.getWriteDelayMs(dirLabel, fh.name)
                  : Number(hooks.writeDelayMs) || 0;
              if (delayMs > 0) {
                await new Promise((r) => setTimeout(r, delayMs));
              }
              await writable.write(chunk);
            } finally {
              hooks.onWriteEnd?.(dirLabel, fh.name);
            }
          },
          async close() {
            await writable.close();
          },
          async abort() {
            await writable.abort();
          },
        };
      },
    };
  }

  function wrapDir(dir, label) {
    return {
      ...dir,
      async getFileHandle(filename, opts = {}) {
        const fh = await dir.getFileHandle(filename, opts);
        return wrapFileHandle(fh, label);
      },
      async getDirectoryHandle(dirname, opts = {}) {
        const sub = await dir.getDirectoryHandle(dirname, opts);
        if (lockedSubdirFiles.size > 0 && !sub.__lockedInjected) {
          const origGetFile = sub.getFileHandle.bind(sub);
          sub.getFileHandle = async (filename, fOpts = {}) => {
            const fh = await origGetFile(filename, fOpts);
            if (lockedSubdirFiles.has(filename.toLowerCase())) {
              return {
                ...fh,
                async createWritable() {
                  const err = new Error('Thư mục sao lưu đang khóa tệp');
                  err.name = 'NoModificationAllowedError';
                  throw err;
                },
              };
            }
            return fh;
          };
          sub.__lockedInjected = true;
        }
        return wrapDir(sub, `${label}/${dirname}`);
      },
    };
  }

  return wrapDir(base, name);
}

describe('fileService — Ghi song song giới hạn hàng đợi, onProgress, khóa xóa bản gốc khi lỗi & tái sử dụng cache', () => {
  const FIXTURES_DIR = resolve(process.cwd(), 'tests/fixtures/cnc');

  it('Ca 17: overwriteCncDirectory chạy song song có giới hạn (4–6 tấm), mỗi tấm ghi song song 2 nhánh backup/rebuild, gọi onProgress đủ số tệp và ZIP nén nhanh gọi đủ onProgress', async () => {
    expect(OVERWRITE_CONCURRENCY_LIMIT).toBeGreaterThanOrEqual(4);
    expect(OVERWRITE_CONCURRENCY_LIMIT).toBeLessThanOrEqual(6);

    const totalSheets = 12;
    const initialFiles = {};
    const items = [];
    for (let i = 1; i <= totalSheets; i += 1) {
      const name = `sheet_${String(i).padStart(2, '0')}.CNC`;
      const rawText = `G00 X0.0 Y0.0\r\n; RAW_${i}\r\nM03\r\n`;
      const content = `G00 X0.0 Y0.0\r\n; OPT_${i}\r\nM03\r\n`;
      initialFiles[name] = rawText;
      items.push({ filename: name, content, rawText });
    }

    const activeSheets = new Set();
    let maxConcurrentSheets = 0;
    const activeBranchesBySheet = new Map();
    let maxBranchesPerSheet = 0;

    const getSheetKey = (filename) =>
      filename.replace(/_rebuild\.cnc$/i, '.CNC').toLowerCase();

    const hooks = {
      getWriteDelayMs: (_dir, filename) => {
        // Tạo độ trễ lệch nhau để kiểm tra tính ổn định thứ tự đầu ra
        const m = filename.match(/(\d+)/);
        const idx = m ? Number(m[1]) : 1;
        return 12 + ((totalSheets - idx) % 4) * 5;
      },
      onWriteStart: (_dir, filename) => {
        const key = getSheetKey(filename);
        activeSheets.add(key);
        if (activeSheets.size > maxConcurrentSheets) {
          maxConcurrentSheets = activeSheets.size;
        }
        const curBranches = (activeBranchesBySheet.get(key) || 0) + 1;
        activeBranchesBySheet.set(key, curBranches);
        if (curBranches > maxBranchesPerSheet) {
          maxBranchesPerSheet = curBranches;
        }
      },
      onWriteEnd: (_dir, filename) => {
        const key = getSheetKey(filename);
        const nextBranches = Math.max(0, (activeBranchesBySheet.get(key) || 1) - 1);
        if (nextBranches === 0) {
          activeBranchesBySheet.delete(key);
          activeSheets.delete(key);
        } else {
          activeBranchesBySheet.set(key, nextBranches);
        }
      },
    };

    const cutDir = createInstrumentedDirectoryHandle('LSX_13001', initialFiles, hooks);
    const backupRoot = createInstrumentedDirectoryHandle(BACKUP_ROOT_DIR_NAME, {}, hooks);

    const progressEvents = [];
    const res = await overwriteCncDirectory(cutDir, backupRoot, items, {
      concurrency: 4,
      onProgress: (info) => progressEvents.push({ ...info }),
    });

    // 1. Xác minh chạy song song thật và tuân thủ chặt giới hạn concurrency = 4
    expect(maxConcurrentSheets).toBeGreaterThan(1);
    expect(maxConcurrentSheets).toBeLessThanOrEqual(4);
    // Mỗi tấm chạy Promise.all ghi đồng thời cả 2 nhánh backup và *_Rebuild.CNC
    expect(maxBranchesPerSheet).toBe(2);

    // 2. Xác minh callback onProgress gọi đủ 12 lần với completed 1..12
    expect(progressEvents).toHaveLength(totalSheets);
    expect(progressEvents.map((e) => e.completed)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    expect(progressEvents.every((e) => e.total === totalSheets && e.ok === true)).toBe(true);
    expect(new Set(progressEvents.map((e) => e.filename)).size).toBe(totalSheets);

    // 3. Xác minh kết quả bảo toàn đúng thứ tự đầu vào và lưu sạch cả 2 thư mục
    expect(res.failedFiles).toEqual([]);
    expect(res.savedFiles).toHaveLength(totalSheets);
    expect(res.savedFiles.map((s) => s.originalName)).toEqual(items.map((i) => i.filename));
    expect(res.removedOriginals).toEqual(items.map((i) => i.filename));
    expect(res.backedUpFiles).toEqual(items.map((i) => i.filename));

    const backupSub = backupRoot._getSubdir('LSX_13001_Backup');
    expect(backupSub).not.toBeNull();
    for (const item of items) {
      expect(cutDir._getText(item.filename)).toBeNull();
      expect(cutDir._getText(buildRebuildOutputFilename(item.filename))).toBe(item.content);
      expect(backupSub._getText(item.filename)).toBe(item.rawText);
    }

    // 4. Xác minh buildBatchZipBlob nén nhanh gọi đủ onProgress và giải nén khớp 100%
    const zipProgress = [];
    const zipBlob = await buildBatchZipBlob(
      items.map((i) => ({ filename: buildRebuiltFilename(i.filename), content: i.content })),
      { onProgress: (info) => zipProgress.push({ ...info }) },
    );
    expect(zipProgress).toHaveLength(totalSheets);
    expect(zipProgress.map((e) => e.completed)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    const unpacked = await JSZip.loadAsync(await zipBlob.arrayBuffer());
    expect(Object.keys(unpacked.files)).toHaveLength(totalSheets);
    expect(await unpacked.file('sheet_01_rebuild.CNC').async('string')).toBe(items[0].content);
  });

  it('Ca 18: Tuyệt đối KHÔNG xóa bản gốc nếu 1 trong 2 nhánh ghi (backup hoặc *_Rebuild.CNC) thất bại, vẫn báo đủ onProgress', async () => {
    const raw201 = 'G00 X0.0 Y0.0\r\n; RAW_201_REBUILD_FAIL\r\nM03\r\n';
    const raw202 = 'G00 X0.0 Y0.0\r\n; RAW_202_BACKUP_FAIL\r\nM03\r\n';
    const raw203 = 'G00 X0.0 Y0.0\r\n; RAW_203_OK\r\nM03\r\n';
    const optText = 'G00 X0.0 Y0.0\r\n; OPT_NEW\r\nM03\r\n';

    // 201_Rebuild.CNC bị khóa khi ghi bản thành phẩm; 202.CNC bị khóa khi ghi vào thư mục sao lưu
    const cutDir = createInstrumentedDirectoryHandle(
      'LSX_13002',
      {
        '201.CNC': raw201,
        '202.CNC': raw202,
        '203.CNC': raw203,
      },
      { lockedFilenames: ['201_Rebuild.CNC'], writeDelayMs: 8 },
    );
    const backupRoot = createInstrumentedDirectoryHandle(
      BACKUP_ROOT_DIR_NAME,
      {},
      { lockedSubdirFilenames: ['202.CNC'], writeDelayMs: 8 },
    );

    const progress = [];
    const res = await overwriteCncDirectory(
      cutDir,
      backupRoot,
      [
        { filename: '201.CNC', content: optText, rawText: raw201 },
        { filename: '202.CNC', content: optText, rawText: raw202 },
        { filename: '203.CNC', content: optText, rawText: raw203 },
      ],
      {
        concurrency: 5,
        onProgress: (info) => progress.push({ ...info }),
      },
    );

    // Đủ 3 sự kiện tiến độ (không kẹt khi có tệp lỗi)
    expect(progress).toHaveLength(3);
    expect(progress.map((p) => p.completed)).toEqual([1, 2, 3]);

    // Chỉ 203.CNC thành công và bị xóa bản gốc
    expect(res.savedFiles).toEqual([
      { originalName: '203.CNC', outputName: '203_Rebuild.CNC', movedOriginal: true },
    ]);
    expect(res.removedOriginals).toEqual(['203.CNC']);
    expect(res.failedFiles.map((f) => f.filename)).toEqual(['201.CNC', '202.CNC']);

    // Cả 201.CNC (lỗi nhánh rebuild) và 202.CNC (lỗi nhánh backup) đều PHẢI còn nguyên bản gốc trong thư mục cắt
    expect(cutDir._getText('201.CNC')).toBe(raw201);
    expect(cutDir._getText('202.CNC')).toBe(raw202);
    expect(cutDir._getText('203.CNC')).toBeNull();
    expect(cutDir._getText('203_Rebuild.CNC')).toBe(optText);

    // Kiểm tra tương tự với chế độ tệp lẻ ở Thư mục gốc CNC (isRootLooseFiles: true)
    const rootLooseDir = createInstrumentedDirectoryHandle(
      'GoogleDrive_CNC',
      { '301.CNC': raw201, '302.CNC': raw203 },
      { writeDelayMs: 5 },
    );
    const backupInRoot = createInstrumentedDirectoryHandle(
      BACKUP_ROOT_DIR_NAME,
      {},
      { lockedFilenames: ['301.CNC'], writeDelayMs: 5 },
    );
    rootLooseDir._addSubdir(backupInRoot);

    const looseRes = await overwriteCncDirectory(
      rootLooseDir,
      backupInRoot,
      [
        { filename: '301.CNC', content: optText, rawText: raw201 },
        { filename: '302.CNC', content: optText, rawText: raw203 },
      ],
      { isRootLooseFiles: true },
    );

    expect(looseRes.removedOriginals).toEqual(['302.CNC']);
    expect(looseRes.failedFiles.map((f) => f.filename)).toEqual(['301.CNC']);
    expect(rootLooseDir._getText('301.CNC')).toBe(raw201);
    expect(rootLooseDir._getText('302.CNC')).toBeNull();
    expect(rootLooseDir._getText('302_Rebuild.CNC')).toBe(optText);
    expect(backupInRoot._getText('302.CNC')).toBe(raw203);
    expect(backupInRoot._listSubdirNames()).toEqual([]);
  });

  it('Ca 19: resolveSheetExportState tái sử dụng triệt để sheetCache (0 tính lại tấm đã tối ưu) và trả về đúng gapCount/bridgeCount', () => {
    const rawText = readFileSync(resolve(FIXTURES_DIR, '16617.CNC'), 'utf8');
    const parsed = parseSeYoungCnc(rawText);
    const params = {
      maxY: CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
      actualSheetWidthMm: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.ACTUAL_SHEET_WIDTH_DEFAULT_MM,
      edgeSeekOffsetY: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.EDGE_SEEK_OFFSET_Y_MM,
      edgeSeekOffsetX: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.EDGE_SEEK_OFFSET_X_MM,
      overcutMm: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.OVERCUT_MM,
      clampYToZero: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.CLAMP_Y_TO_ZERO,
      clampXToZero: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.CLAMP_X_TO_ZERO,
      safeCutEnabled: true,
      holeCutMode: 'before',
      splitHalfMinSavingPerPierceMm: CNC_GUARDRAILS.SPLIT_HALF_MIN_SAVING_PER_PIERCE_MM,
      microJointMm: CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.WIDTH_MM,
      smallPartMaxXMm: CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.AUTO_MAX_X_MM,
      smallPartBothLtMm: CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.AUTO_BOTH_MAX_MM,
      bridgeMaxDistanceMm: CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.MAX_DISTANCE_MM,
      skeletonBridgeMaxDistanceMm:
        CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.SKELETON_BRIDGE_MAX_DISTANCE_MM,
      remnantMode: REMNANT_MODES.SMART,
      remnantClearanceMm: CNC_GUARDRAILS.REMNANT_DEFAULTS.CLEARANCE_MM,
      remnantMinShortMm: CNC_GUARDRAILS.REMNANT_DEFAULTS.MIN_SHORT_MM,
      remnantMinLongMm: CNC_GUARDRAILS.REMNANT_DEFAULTS.MIN_LONG_MM,
      remnantMaxSegmentLengthMm: CNC_GUARDRAILS.REMNANT_DEFAULTS.MAX_SEGMENT_LENGTH_MM,
    };

    const validation = validateSheet(parsed, {
      maxY: params.maxY,
      actualSheetWidthMm: params.actualSheetWidthMm,
      edgeSeekOffsetY: params.edgeSeekOffsetY,
      overcutMm: params.overcutMm,
      clampYToZero: params.clampYToZero,
      excludeRipCutFromYCheck: true,
    });
    const sheetItem = {
      id: 'sheet-cache-1',
      name: '16617.CNC',
      rawText,
      parsed,
      originalParsed: parsed,
      validation,
      isRebuiltFile: false,
      alreadyOptimized: false,
    };

    const cfg = {
      selectedMode: OPTIMIZE_MODES.OPTIMAL,
      safeCutEnabled: true,
      holeCutMode: 'before',
      microJointEnabled: true,
      bridgeCutEnabled: true,
      remnantMode: REMNANT_MODES.SMART,
      autoPilotStatus: 'done',
      autoPilotSummary: null,
    };

    const adj = adjustRipCut(parsed, {
      actualSheetWidthMm: params.actualSheetWidthMm,
      edgeSeekOffsetY: params.edgeSeekOffsetY,
      overcutMm: params.overcutMm,
      clampYToZero: params.clampYToZero,
    });
    const tier1 = computeTier1RemnantPlan(adj.program, {
      remnantMode: REMNANT_MODES.SMART,
      maxY: params.maxY,
      actualSheetWidthMm: params.actualSheetWidthMm,
      edgeSeekOffsetY: params.edgeSeekOffsetY,
      edgeSeekOffsetX: params.edgeSeekOffsetX,
      overcutMm: params.overcutMm,
      clampYToZero: params.clampYToZero,
      clampXToZero: params.clampXToZero,
      clearanceMm: params.remnantClearanceMm,
      minShortMm: params.remnantMinShortMm,
      minLongMm: params.remnantMinLongMm,
      maxSegmentLengthMm: params.remnantMaxSegmentLengthMm,
      smallPartMaxXMm: params.smallPartMaxXMm,
      smallPartBothMaxMm: params.smallPartBothLtMm,
      customRects: null,
    });
    const cmp = compareCuttingModes(adj.program, {
      safeCutEnabled: true,
      holeCutMode: 'before',
      splitHalfMinSavingPerPierceMm: params.splitHalfMinSavingPerPierceMm,
      microJointEnabled: true,
      microJointMm: params.microJointMm,
      smallPartMaxXMm: params.smallPartMaxXMm,
      smallPartBothMaxMm: params.smallPartBothLtMm,
      bridgeCutEnabled: true,
      bridgeMaxDistanceMm: params.bridgeMaxDistanceMm,
      skeletonBridgeMaxDistanceMm: params.skeletonBridgeMaxDistanceMm,
      remnantMode: REMNANT_MODES.SMART,
      maxY: params.maxY,
      actualSheetWidthMm: params.actualSheetWidthMm,
      edgeSeekOffsetY: params.edgeSeekOffsetY,
      edgeSeekOffsetX: params.edgeSeekOffsetX,
      overcutMm: params.overcutMm,
      clampYToZero: params.clampYToZero,
      clampXToZero: params.clampXToZero,
      remnantClearanceMm: params.remnantClearanceMm,
      remnantMinShortMm: params.remnantMinShortMm,
      remnantMinLongMm: params.remnantMinLongMm,
      remnantMaxSegmentLengthMm: params.remnantMaxSegmentLengthMm,
      tier1Plan: tier1,
    });

    const sheetCache = new Map();
    const ctx = {
      params,
      hasManualRipCutEdit: false,
      sheetConfigsById: { [sheetItem.id]: cfg },
      sheetCache,
    };

    // Lần 1: ghi vào exportOpt cache; lần 2: tái sử dụng lại đúng cùng tham chiếu finalProgram & outputCnc
    const res1 = resolveSheetExportState(sheetItem, ctx);
    const res2 = resolveSheetExportState(sheetItem, ctx);
    expect(res2.finalProgram).toBe(res1.finalProgram);
    expect(res2.outputCnc).toBe(res1.outputCnc);
    expect(res1.hasChanges).toBe(true);
    expect(res1.resolvedConfig.gapCount).toBe(cmp.optimized.microJoints.length);
    expect(res1.resolvedConfig.bridgeCount).toBe(cmp.optimized.bridges.length);

    // Xác minh nhánh tái sử dụng trực tiếp bucket.comparison đã làm ấm bởi Auto-Pilot
    const warmedCache = new Map();
    warmedCache.set(sheetItem.id, {
      adjParsed: parsed,
      adjKey: `${params.actualSheetWidthMm}|${params.edgeSeekOffsetY}|${params.overcutMm}|${params.clampYToZero ? 1 : 0}`,
      adjusted: adj,
      tier1Program: adj.program,
      tier1CustomRects: null,
      tier1Key: `${REMNANT_MODES.SMART}|0|${params.maxY}|${params.actualSheetWidthMm}|${params.edgeSeekOffsetY}|${params.edgeSeekOffsetX}|${params.overcutMm}|${params.clampYToZero ? 1 : 0}|${params.clampXToZero ? 1 : 0}|${params.remnantClearanceMm}|${params.remnantMinShortMm}|${params.remnantMinLongMm}|${params.remnantMaxSegmentLengthMm}|${params.smallPartMaxXMm}|${params.smallPartBothLtMm}`,
      tier1,
      cmpProgram: adj.program,
      cmpTier1: tier1,
      cmpKey: `1|before|1|1|${REMNANT_MODES.SMART}|${params.splitHalfMinSavingPerPierceMm}|${params.microJointMm}|${params.smallPartMaxXMm}|${params.smallPartBothLtMm}|${params.bridgeMaxDistanceMm}|${params.skeletonBridgeMaxDistanceMm}`,
      cmpMj: ctx.microJointOverridesBySheet?.[sheetItem.id] ?? undefined,
      cmpBr: ctx.bridgeCutOverridesBySheet?.[sheetItem.id] ?? undefined,
      cmpStarts: ctx.customStartPointsBySheet?.[sheetItem.id] ?? undefined,
      cmpCustomRects: null,
      comparison: cmp,
    });
    // Dùng cùng object rỗng cho override như App.jsx (EMPTY_OBJ)
    const emptyOverrides = {};
    const bucket = warmedCache.get(sheetItem.id);
    bucket.cmpMj = emptyOverrides;
    bucket.cmpBr = emptyOverrides;
    bucket.cmpStarts = emptyOverrides;
    const resWarmed = resolveSheetExportState(sheetItem, {
      ...ctx,
      sheetCache: warmedCache,
      microJointOverridesBySheet: { [sheetItem.id]: emptyOverrides },
      bridgeCutOverridesBySheet: { [sheetItem.id]: emptyOverrides },
      customStartPointsBySheet: { [sheetItem.id]: emptyOverrides },
    });
    expect(resWarmed.finalProgram).toBe(cmp.optimized.program);
    expect(resWarmed.resolvedConfig.gapCount).toBe(cmp.optimized.microJoints.length);
    expect(resWarmed.resolvedConfig.bridgeCount).toBe(cmp.optimized.bridges.length);
  });
});







