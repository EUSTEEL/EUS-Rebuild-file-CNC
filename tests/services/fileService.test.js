import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import {
  BACKUP_INSIDE_SOURCE_ERROR_CODE,
  BACKUP_ROOT_DIR_NAME,
  buildBatchZipBlob,
  buildBatchZipFilename,
  buildRebuildOutputFilename,
  buildRebuiltFilename,
  isRebuiltCncFilename,
  loadSampleCncFile,
  openCncDirectory,
  overwriteCncDirectory,
} from '../../src/services/fileService.js';
import { createInitialSheetConfig } from '../../src/App.jsx';
import { CNC_GUARDRAILS, OPTIMIZE_MODES, REMNANT_MODES } from '../../src/core/index.js';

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

    const opened = await openCncDirectory({ dirHandle: cutDir });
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
});



