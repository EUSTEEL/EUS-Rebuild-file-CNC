import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import {
  BACKUP_ROOT_DIR_NAME,
  REBUILD_LOG_FILENAME,
  buildBatchZipBlob,
  buildBatchZipFilename,
  buildRebuiltFilename,
  computeCncContentSignature,
  loadSampleCncFile,
  openCncDirectory,
  overwriteCncDirectory,
  readRebuildLog,
} from '../../src/services/fileService.js';
import { createInitialSheetConfig } from '../../src/App.jsx';
import { CNC_GUARDRAILS, OPTIMIZE_MODES, REMNANT_MODES } from '../../src/core/index.js';

/**
 * Tạo mock FileSystemDirectoryHandle lưu trữ trong bộ nhớ để test không phụ thuộc trình duyệt.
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
    // Tiện ích phục vụ kiểm chứng trong test
    _getText(filename) {
      return filesMap.get(filename.toLowerCase())?.content ?? null;
    },
    _setText(filename, content) {
      filesMap.set(filename.toLowerCase(), { name: filename, content: String(content) });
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

describe('fileService — Đọc & lưu đè trực tiếp thư mục .CNC (tách bản gốc ra BackupOriginal)', () => {
  it('Ca 1: Tạo đúng BackupOriginal/<TênThưMục>_Rebuild khi chọn thư mục cha và không lồng đôi khi chọn thẳng BackupOriginal', async () => {
    const raw197 = 'G00 X0.0 Y0.0\r\n; RAW_197\r\nM03\r\n';
    const opt197 = 'G00 X0.0 Y0.0\r\n; OPT_197\r\nM03\r\n';

    // Trường hợp A: chọn thư mục cha "GoogleDrive_EUS" (khác tên BackupOriginal) -> tự tạo con BackupOriginal/DonHang_A_Rebuild
    const sourceDirA = createMockDirectoryHandle('DonHang_A', { '197.CNC': raw197 });
    const parentDriveDir = createMockDirectoryHandle('GoogleDrive_EUS');

    const resA = await overwriteCncDirectory(sourceDirA, parentDriveDir, [
      { filename: '197.CNC', content: opt197, rawText: raw197 },
    ]);
    expect(resA.backupSubdirName).toBe('DonHang_A_Rebuild');

    const autoBackupRoot = parentDriveDir._getSubdir(BACKUP_ROOT_DIR_NAME);
    expect(autoBackupRoot).not.toBeNull();
    const subdirA = autoBackupRoot._getSubdir('DonHang_A_Rebuild');
    expect(subdirA).not.toBeNull();
    expect(subdirA._getText('197.CNC')).toBe(raw197);
    expect(subdirA._getText(REBUILD_LOG_FILENAME)).not.toBeNull();

    // Trường hợp B: chọn trực tiếp thư mục có tên "BackupOriginal" -> dùng trực tiếp, không tạo BackupOriginal/BackupOriginal
    const sourceDirB = createMockDirectoryHandle('DonHang_B', { '197.CNC': raw197 });
    const directBackupDir = createMockDirectoryHandle(BACKUP_ROOT_DIR_NAME);

    const resB = await overwriteCncDirectory(sourceDirB, directBackupDir, [
      { filename: '197.CNC', content: opt197, rawText: raw197 },
    ]);
    expect(resB.backupSubdirName).toBe('DonHang_B_Rebuild');
    expect(directBackupDir._getSubdir(BACKUP_ROOT_DIR_NAME)).toBeNull();
    const subdirB = directBackupDir._getSubdir('DonHang_B_Rebuild');
    expect(subdirB).not.toBeNull();
    expect(subdirB._getText('197.CNC')).toBe(raw197);
  });

  it('Ca 2: Giữ sạch 100% thư mục cắt CNC (0 thư mục con, 0 tệp nhật ký) và openCncDirectory chỉ đọc .CNC', async () => {
    const f1 = await loadSampleCncFile('197.CNC');
    const f2 = await loadSampleCncFile('16617.CNC');
    const opt197 = `${f1.rawText.trim()}\r\n; OPT_CLEAN_197\r\n`;

    const cutDir = createMockDirectoryHandle('02_DonHang_Sach', {
      '197.CNC': f1.rawText,
      '16617.CNC': f2.rawText,
      '.hidden.CNC': f1.rawText,
      'ghi_chu.txt': 'Ghi chú xưởng',
    });
    const backupRoot = createMockDirectoryHandle(BACKUP_ROOT_DIR_NAME);

    const opened = await openCncDirectory({ dirHandle: cutDir, backupRootHandle: backupRoot });
    expect(opened.files.map((f) => f.name)).toEqual(['197.CNC', '16617.CNC']);

    const saveRes = await overwriteCncDirectory(cutDir, backupRoot, [
      { filename: '197.CNC', content: opt197, rawText: f1.rawText },
    ]);
    expect(saveRes.savedFiles).toEqual(['197.CNC']);

    // Thư mục cắt CNC tuyệt đối sạch: 0 thư mục con, 0 tệp .eus-rebuild-log.json
    expect(cutDir._listSubdirNames()).toEqual([]);
    expect(cutDir._getText(REBUILD_LOG_FILENAME)).toBeNull();
    expect(cutDir._getText('197.CNC')).toBe(opt197);

    // Toàn bộ bản gốc & nhật ký nằm trong BackupOriginal/02_DonHang_Sach_Rebuild
    const backupSub = backupRoot._getSubdir('02_DonHang_Sach_Rebuild');
    expect(backupSub._getText('197.CNC')).toBe(f1.rawText);
    const log = await readRebuildLog(backupSub);
    expect(log.files['197.cnc']?.exportedSignature).toBe(computeCncContentSignature(opt197));
  });

  it('Ca 3: Chống tối ưu lặp — mở lại thư mục cắt đối chiếu nhật ký ngoài BackupOriginal gắn alreadyOptimized và giữ Tệp gốc', async () => {
    const f1 = await loadSampleCncFile('197.CNC');
    const f2 = await loadSampleCncFile('16617.CNC');
    const opt197 = `${f1.rawText.trim()}\r\n; OPTIMIZED_V1\r\n`;

    const cutDir = createMockDirectoryHandle('03_DonHang_ChongLap', {
      '197.CNC': f1.rawText,
      '16617.CNC': f2.rawText,
    });
    const backupParent = createMockDirectoryHandle('Drive_Goc');

    await overwriteCncDirectory(cutDir, backupParent, [
      { filename: '197.CNC', content: opt197, rawText: f1.rawText },
    ]);

    const reopened = await openCncDirectory({
      dirHandle: cutDir,
      backupRootHandle: backupParent,
    });
    const item197 = reopened.files.find((f) => f.name === '197.CNC');
    const item16617 = reopened.files.find((f) => f.name === '16617.CNC');

    expect(item197.alreadyOptimized).toBe(true);
    expect(item16617.alreadyOptimized).toBe(false);

    const cfgOptimized = createInitialSheetConfig(
      {
        smallPartMaxXMm: CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.SMALL_PART_MAX_X_MM,
        smallPartBothLtMm: CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.SMALL_PART_BOTH_LT_MM,
      },
      null,
      { alreadyOptimized: true },
    );
    expect(cfgOptimized.selectedMode).toBe(OPTIMIZE_MODES.ORIGINAL);
    expect(cfgOptimized.remnantMode).toBe(REMNANT_MODES.OFF);
    expect(cfgOptimized.autoPilotStatus).toBe('done');
  });

  it('Ca 4: Không ghi đè mất bản gốc khi lưu lần 2, chỉ cập nhật bản gốc khi KTH xuất CAMduct mới và báo lỗi riêng tệp bị khóa', async () => {
    const rawV1 = 'G00 X0.0 Y0.0\r\n; RAW_CAMDUCT_V1\r\nM03\r\n';
    const optV1 = 'G00 X0.0 Y0.0\r\n; OPT_V1\r\nM03\r\n';
    const optV2 = 'G00 X0.0 Y0.0\r\n; OPT_V2_CHINH_TAY\r\nM03\r\n';
    const rawV2 = 'G00 X0.0 Y0.0\r\n; RAW_CAMDUCT_V2_KTH_XUAT_LAI\r\nM03\r\n';
    const optV3 = 'G00 X0.0 Y0.0\r\n; OPT_V3\r\nM03\r\n';

    const cutDir = createMockDirectoryHandle(
      '04_DonHang_BaoVeGoc',
      {
        '197.CNC': rawV1,
        '16617.CNC': rawV1,
      },
      { lockedFilenames: ['16617.CNC'] },
    );
    const backupRoot = createMockDirectoryHandle(BACKUP_ROOT_DIR_NAME);

    // Lần 1: lưu đè từ bản gốc V1 (16617.CNC bị khóa đồng bộ vẫn lưu thành công 197.CNC)
    const res1 = await overwriteCncDirectory(cutDir, backupRoot, [
      { filename: '197.CNC', content: optV1, rawText: rawV1 },
      { filename: '16617.CNC', content: optV1, rawText: rawV1 },
    ]);
    expect(res1.savedFiles).toEqual(['197.CNC']);
    expect(res1.failedFiles).toHaveLength(1);
    expect(res1.failedFiles[0].filename).toBe('16617.CNC');
    expect(res1.backedUpFiles).toContain('197.CNC');
    expect(cutDir._getText('197.CNC')).toBe(optV1);

    const backupSub = backupRoot._getSubdir('04_DonHang_BaoVeGoc_Rebuild');
    expect(backupSub._getText('197.CNC')).toBe(rawV1);

    // Lần 2: người dùng ép chạy lại tối ưu từ OPT_V1 ra OPT_V2 -> tuyệt đối KHÔNG ghi đè OPT_V1 lên bản gốc
    const res2 = await overwriteCncDirectory(cutDir, backupRoot, [
      { filename: '197.CNC', content: optV2, rawText: optV1 },
    ]);
    expect(res2.savedFiles).toEqual(['197.CNC']);
    expect(res2.backedUpFiles).toEqual([]);
    expect(res2.skippedBackupFiles).toEqual(['197.CNC']);
    expect(cutDir._getText('197.CNC')).toBe(optV2);
    expect(backupSub._getText('197.CNC')).toBe(rawV1);

    // Lần 3: KTH vừa xuất bản CAMduct mới (RAW_V2 khác mã xuất OPT_V2) -> cập nhật bản gốc mới RAW_V2
    cutDir._setText('197.CNC', rawV2);
    const res3 = await overwriteCncDirectory(cutDir, backupRoot, [
      { filename: '197.CNC', content: optV3, rawText: rawV2 },
    ]);
    expect(res3.savedFiles).toEqual(['197.CNC']);
    expect(res3.backedUpFiles).toEqual(['197.CNC']);
    expect(cutDir._getText('197.CNC')).toBe(optV3);
    expect(backupSub._getText('197.CNC')).toBe(rawV2);
  });
});


