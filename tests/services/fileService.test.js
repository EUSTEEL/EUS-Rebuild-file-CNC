import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import {
  BACKUP_SUBDIR_NAME,
  REBUILD_LOG_FILENAME,
  buildBatchZipBlob,
  buildBatchZipFilename,
  buildRebuiltFilename,
  computeCncContentSignature,
  loadSampleCncFile,
  openCncDirectory,
  overwriteCncDirectory,
  readRebuildLog,
  saveCncFilesToDirectory,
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

describe('fileService — Đọc & lưu trực tiếp thư mục Google Drive cục bộ', () => {
  it('Ca 1: Mở thư mục quét đủ tệp .CNC và tự bỏ qua _BanGoc_CAMduct, tệp ẩn và tệp không phải .CNC', async () => {
    const f1 = await loadSampleCncFile('197.CNC');
    const f2 = await loadSampleCncFile('16617.CNC');

    const rootDir = createMockDirectoryHandle('01_DonHang_A', {
      '197.CNC': f1.rawText,
      '16617.CNC': f2.rawText,
      '.hidden.CNC': f1.rawText,
      [REBUILD_LOG_FILENAME]: JSON.stringify({ version: 1, files: {} }),
      'ghi_chu.txt': 'Ghi chú xưởng',
    });
    const backupDir = createMockDirectoryHandle(BACKUP_SUBDIR_NAME, {
      '197.CNC': 'BAN_GOC_TRONG_BACKUP',
    });
    rootDir._addSubdir(backupDir);

    const opened = await openCncDirectory({ dirHandle: rootDir });
    expect(opened.directoryName).toBe('01_DonHang_A');
    expect(opened.files.map((f) => f.name)).toEqual(['197.CNC', '16617.CNC']);
    expect(opened.files.every((f) => f.alreadyOptimized === false)).toBe(true);
  });

  it('Ca 2: Chống tối ưu lặp — khớp mã trong .eus-rebuild-log.json gắn alreadyOptimized và mặc định giữ Tệp gốc', async () => {
    const f1 = await loadSampleCncFile('197.CNC');
    const f2 = await loadSampleCncFile('16617.CNC');
    const opt197 = `${f1.rawText.trim()}\r\n; OPTIMIZED_V1\r\n`;

    const rootDir = createMockDirectoryHandle('01_DonHang_B', {
      '197.CNC': f1.rawText,
      '16617.CNC': f2.rawText,
    });

    await overwriteCncDirectory(rootDir, [
      { filename: '197.CNC', content: opt197, rawText: f1.rawText },
    ]);

    const reopened = await openCncDirectory({ dirHandle: rootDir });
    const item197 = reopened.files.find((f) => f.name === '197.CNC');
    const item16617 = reopened.files.find((f) => f.name === '16617.CNC');

    expect(item197.alreadyOptimized).toBe(true);
    expect(item16617.alreadyOptimized).toBe(false);

    // Kiểm tra cấu hình khởi tạo mặc định cho tấm Đã tối ưu: giữ Tệp gốc + tắt tôn thừa + không chạy lặp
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

  it('Ca 3: Lưu đè lần 2 không ghi đè mất bản gốc trong _BanGoc_CAMduct, nhưng cập nhật bản gốc mới nếu KTH xuất lại CAMduct', async () => {
    const rawV1 = 'G00 X0.0 Y0.0\r\n; RAW_CAMDUCT_V1\r\nM03\r\n';
    const optV1 = 'G00 X0.0 Y0.0\r\n; OPT_V1\r\nM03\r\n';
    const optV2 = 'G00 X0.0 Y0.0\r\n; OPT_V2_CHINH_TAY\r\nM03\r\n';
    const rawV2 = 'G00 X0.0 Y0.0\r\n; RAW_CAMDUCT_V2_KTH_XUAT_LAI\r\nM03\r\n';
    const optV3 = 'G00 X0.0 Y0.0\r\n; OPT_V3\r\nM03\r\n';

    const rootDir = createMockDirectoryHandle('01_DonHang_C', {
      '197.CNC': rawV1,
    });

    // Lần 1: lưu đè từ bản gốc V1 -> sao lưu RAW_V1 vào _BanGoc_CAMduct
    const res1 = await overwriteCncDirectory(rootDir, [
      { filename: '197.CNC', content: optV1, rawText: rawV1 },
    ]);
    expect(res1.savedFiles).toEqual(['197.CNC']);
    expect(res1.backedUpFiles).toEqual(['197.CNC']);
    expect(rootDir._getText('197.CNC')).toBe(optV1);
    expect(rootDir._getSubdir(BACKUP_SUBDIR_NAME)._getText('197.CNC')).toBe(rawV1);

    // Lần 2: người dùng ép chạy lại tối ưu từ OPT_V1 ra OPT_V2 -> tuyệt đối KHÔNG ghi đè OPT_V1 lên bản gốc
    const res2 = await overwriteCncDirectory(rootDir, [
      { filename: '197.CNC', content: optV2, rawText: optV1 },
    ]);
    expect(res2.savedFiles).toEqual(['197.CNC']);
    expect(res2.backedUpFiles).toEqual([]);
    expect(res2.skippedBackupFiles).toEqual(['197.CNC']);
    expect(rootDir._getText('197.CNC')).toBe(optV2);
    expect(rootDir._getSubdir(BACKUP_SUBDIR_NAME)._getText('197.CNC')).toBe(rawV1);

    // Lần 3: KTH vừa xuất bản CAMduct mới (RAW_V2 khác mã xuất OPT_V2) -> cập nhật bản gốc mới RAW_V2
    rootDir._setText('197.CNC', rawV2);
    const res3 = await overwriteCncDirectory(rootDir, [
      { filename: '197.CNC', content: optV3, rawText: rawV2 },
    ]);
    expect(res3.savedFiles).toEqual(['197.CNC']);
    expect(res3.backedUpFiles).toEqual(['197.CNC']);
    expect(rootDir._getText('197.CNC')).toBe(optV3);
    expect(rootDir._getSubdir(BACKUP_SUBDIR_NAME)._getText('197.CNC')).toBe(rawV2);
  });

  it('Ca 4: Lưu sang thư mục khác (02_May_CNC_Cat) ghi thẳng thành phẩm + nhật ký, không tạo _BanGoc_CAMduct và báo lỗi riêng tệp bị khóa', async () => {
    const f1 = await loadSampleCncFile('197.CNC');
    const f2 = await loadSampleCncFile('16617.CNC');
    const opt197 = `${f1.rawText.trim()}\r\n; THANH_PHAM_197\r\n`;
    const opt16617 = `${f2.rawText.trim()}\r\n; THANH_PHAM_16617\r\n`;

    const targetDir = createMockDirectoryHandle(
      '02_May_CNC_Cat',
      {},
      { lockedFilenames: ['16617.CNC'] },
    );

    const saveRes = await saveCncFilesToDirectory(targetDir, [
      { filename: '197.CNC', content: opt197 },
      { filename: '16617.CNC', content: opt16617 },
    ]);

    expect(saveRes.directoryName).toBe('02_May_CNC_Cat');
    expect(saveRes.savedFiles).toEqual(['197.CNC']);
    expect(saveRes.failedFiles).toHaveLength(1);
    expect(saveRes.failedFiles[0].filename).toBe('16617.CNC');
    expect(targetDir._getText('197.CNC')).toBe(opt197);
    expect(targetDir._getSubdir(BACKUP_SUBDIR_NAME)).toBeNull();

    const log = await readRebuildLog(targetDir);
    expect(log.files['197.cnc']?.exportedSignature).toBe(computeCncContentSignature(opt197));
    expect(log.files['16617.cnc']).toBeUndefined();

    // Mở lại thư mục đích 02_May_CNC_Cat -> 197.CNC được nhận diện Đã tối ưu
    const reopenedTarget = await openCncDirectory({ dirHandle: targetDir });
    expect(reopenedTarget.files).toHaveLength(1);
    expect(reopenedTarget.files[0].name).toBe('197.CNC');
    expect(reopenedTarget.files[0].alreadyOptimized).toBe(true);
  });
});

