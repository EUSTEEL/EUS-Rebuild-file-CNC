import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  CNC_GUARDRAILS,
  DEFAULT_MIN_PART_GAP_MM,
  OPTIMIZE_MODES,
  REMNANT_MODES,
  adjustRipCut,
  applyAutoShiftRipCutIfNeeded,
  autoFixYOverflowOnProgram,
  autoPilotOptimizeSheet,
  buildCollisionContext,
  buildOverwriteBlockedYMessage,
  checkDragCollisions,
  checkRotateCollisions,
  cloneProgram,
  collectSubtreeContourIds,
  compareCuttingModes,
  computeProgramMetrics,
  computeRemnantPlan,
  computeSelectionPivot,
  computeTier1RemnantPlan,
  deleteProgramContours,
  detectSmallPartIds,
  evaluateSheetYOverflowStatus,
  findBlockingYOverflowSheets,
  generateSeYoungCnc,
  getDeletableCamductStrayIds,
  hasProgramGeometryChanged,
  optimizeCuttingPath,
  parseSeYoungCnc,
  resolveActiveBridgePartIds,
  resolveActiveMicroJointIds,
  resolveConstrainedTranslation,
  resolveEdit2DMaxY,
  rotateProgramContours,
  scheduleSynchronizedCycle,
  translateProgramContours,
  updateRipCutX,
  validateSheet,
} from './core/index.js';
import {
  BACKUP_INSIDE_SOURCE_ERROR_CODE,
  BACKUP_ROOT_DIR_NAME,
  buildBackupSubdirName,
  buildBatchZipFilename,
  buildRebuiltFilename,
  clearSavedBackupRootHandle,
  clearSavedCncRootHandle,
  exportBatchCncZip,
  exportCncFile,
  isBackupLocationInsideSource,
  isBackupRootDirName,
  isDirectoryAccessSupported,
  isRebuiltCncFilename,
  loadSampleCncFile,
  loadSavedBackupRootHandle,
  loadSavedCncRootHandle,
  openCncDirectory,
  openCncRootLooseFiles,
  openCncSubdirectory,
  overwriteCncDirectory,
  pickTargetDirectory,
  queryDirectoryPermission,
  readCncFiles,
  reconnectWorkshopDirectories,
  saveBackupRootHandle,
  saveCncRootHandle,
  scanCncRootContents,
} from './services/fileService.js';
import {
  loadWorkshopSettings,
  saveWorkshopSettings,
} from './services/settingsService.js';
import { SheetListPanel } from './components/SheetListPanel.jsx';
import { CadCanvasPanel } from './components/CadCanvasPanel.jsx';
import { ParametersPanel } from './components/ParametersPanel.jsx';
import { WorkshopSettingsModal } from './components/WorkshopSettingsModal.jsx';
import {
  IconBrand,
  IconClose,
  IconDownload,
  IconEye,
  IconFolder,
  IconRefresh,
  IconSave,
  IconSearch,
  IconSettings,
  IconUpload,
  IconWarning,
} from './components/UiIcons.jsx';
import './App.css';

const EMPTY_ARRAY = [];
const EMPTY_OBJ = {};
const EMPTY_EDIT_HISTORY = { past: EMPTY_ARRAY, future: EMPTY_ARRAY };

const SAVE_SPINNER_SVG = (
  <svg
    className="save-progress-spinner-svg"
    viewBox="0 0 40 40"
    fill="none"
    aria-hidden="true"
  >
    <circle
      cx="20"
      cy="20"
      r="16"
      stroke="rgba(148, 163, 184, 0.24)"
      strokeWidth="3.5"
    />
    <path
      d="M20 4a16 16 0 0 1 16 16"
      stroke="#38bdf8"
      strokeWidth="3.5"
      strokeLinecap="round"
    />
  </svg>
);

function yieldForUiPaint() {
  if (typeof window === 'undefined') return Promise.resolve();
  return new Promise((resolve) => {
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => window.setTimeout(resolve, 0));
    } else {
      window.setTimeout(resolve, 0);
    }
  });
}

const cncOutputTextCache = new WeakMap();

function getCachedSeYoungCnc(program) {
  if (!program || typeof program !== 'object') {
    return generateSeYoungCnc(program);
  }
  const cached = cncOutputTextCache.get(program);
  if (cached !== undefined) return cached;
  const text = generateSeYoungCnc(program);
  cncOutputTextCache.set(program, text);
  return text;
}

function buildValidationCacheKey(params, isRebuiltFile, allowFixedYOverflow = false) {
  return `${params.maxY}|${params.actualSheetWidthMm}|${params.edgeSeekOffsetY}|${params.overcutMm}|${params.clampYToZero ? 1 : 0}|${isRebuiltFile ? 1 : 0}|${allowFixedYOverflow ? 1 : 0}`;
}

function buildAdjustedCacheKey(params) {
  return `${params.actualSheetWidthMm}|${params.edgeSeekOffsetY}|${params.overcutMm}|${params.clampYToZero ? 1 : 0}`;
}

function buildTier1CacheKey(params, remnantMode, isRebuiltFile) {
  return `${remnantMode}|${isRebuiltFile ? 1 : 0}|${params.maxY}|${params.actualSheetWidthMm}|${params.edgeSeekOffsetY}|${params.edgeSeekOffsetX}|${params.overcutMm}|${params.clampYToZero ? 1 : 0}|${params.clampXToZero ? 1 : 0}|${params.remnantClearanceMm}|${params.remnantMinShortMm}|${params.remnantMinLongMm}|${params.remnantMaxSegmentLengthMm}|${params.smallPartMaxXMm}|${params.smallPartBothLtMm}`;
}

function buildComparisonCacheKey(params, cfg) {
  return `${cfg.safeCutEnabled ? 1 : 0}|${cfg.holeCutMode}|${cfg.microJointEnabled ? 1 : 0}|${cfg.bridgeCutEnabled ? 1 : 0}|${cfg.remnantMode}|${params.splitHalfMinSavingPerPierceMm}|${params.microJointMm}|${params.smallPartMaxXMm}|${params.smallPartBothLtMm}|${params.bridgeMaxDistanceMm}|${params.skeletonBridgeMaxDistanceMm}`;
}

const FIXTURE_CNC_GLOB = import.meta.glob('../tests/fixtures/cnc/*.{cnc,CNC}', {
  query: '?raw',
  import: 'default',
});

const FIXTURE_SAMPLE_MAP = new Map();
for (const [fullPath, loader] of Object.entries(FIXTURE_CNC_GLOB)) {
  const filename = fullPath.split('/').pop();
  if (filename) {
    FIXTURE_SAMPLE_MAP.set(filename, loader);
  }
}

const FIXTURE_SAMPLE_NAMES = Array.from(FIXTURE_SAMPLE_MAP.keys()).sort((a, b) =>
  a.localeCompare(b, 'vi', { numeric: true, sensitivity: 'base' }),
);

function createInitialParams() {
  const workshop = loadWorkshopSettings();
  return {
    ...workshop,
    safeCutEnabled: CNC_GUARDRAILS.SAFE_CUT_DEFAULT,
    holeCutMode: CNC_GUARDRAILS.HOLE_CUT_DEFAULTS.MODE,
    bridgeCutEnabled: CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.ENABLED,
    remnantMode: CNC_GUARDRAILS.REMNANT_DEFAULTS.MODE,
  };
}

export function createInitialSheetConfig(params, validation, options = {}) {
  if (options?.alreadyOptimized) {
    return {
      selectedMode: OPTIMIZE_MODES.ORIGINAL,
      safeCutEnabled: CNC_GUARDRAILS.SAFE_CUT_DEFAULT,
      holeCutMode: CNC_GUARDRAILS.HOLE_CUT_DEFAULTS.MODE,
      bridgeCutEnabled: CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.ENABLED,
      microJointEnabled: false,
      remnantMode: REMNANT_MODES.OFF,
      autoPilotStatus: 'done',
      autoPilotSummary: null,
      gapCount: 0,
      bridgeCount: 0,
    };
  }

  const smallIds = validation
    ? detectSmallPartIds(validation.parts, {
        smallPartMaxXMm: params.smallPartMaxXMm,
        smallPartBothMaxMm: params.smallPartBothLtMm,
      })
    : new Set();

  return {
    selectedMode: OPTIMIZE_MODES.OPTIMAL,
    safeCutEnabled: CNC_GUARDRAILS.SAFE_CUT_DEFAULT,
    holeCutMode: CNC_GUARDRAILS.HOLE_CUT_DEFAULTS.MODE,
    bridgeCutEnabled: CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.ENABLED,
    microJointEnabled: smallIds.size > 0,
    remnantMode: REMNANT_MODES.SMART,
    autoPilotStatus: 'pending',
    autoPilotSummary: null,
    gapCount: smallIds.size,
    bridgeCount: 0,
  };
}

let sheetSeq = 1;

function buildRemnantOptions(params, sheetRemnantMode, sheetCustomRects) {
  return {
    remnantMode: sheetRemnantMode,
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
    customRects: sheetCustomRects,
  };
}

function buildPathRemnantParams(params, sheetRemnantMode, sheetCustomRects = null) {
  return {
    remnantMode: sheetRemnantMode,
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
    customRemnantRects: sheetCustomRects,
  };
}

function buildSheetValidationOptions(params, extra = {}) {
  return {
    maxY: params.maxY,
    maxX: CNC_GUARDRAILS.DEFAULT_MAX_X_MM,
    actualSheetWidthMm: params.actualSheetWidthMm,
    edgeSeekOffsetY: params.edgeSeekOffsetY,
    overcutMm: params.overcutMm,
    clampYToZero: params.clampYToZero,
    excludeRipCutFromYCheck: true,
    ...extra,
  };
}

function runAutoPilotForSheet(
  sheetItem,
  params,
  sheetMicroJointOverrides,
  sheetCustomStarts,
  sheetRemnantMode = REMNANT_MODES.SMART,
  sheetCustomRects = null,
  precomputedAdj = null,
) {
  const adj =
    precomputedAdj ??
    adjustRipCut(sheetItem.parsed, {
      actualSheetWidthMm: params.actualSheetWidthMm,
      edgeSeekOffsetY: params.edgeSeekOffsetY,
      overcutMm: params.overcutMm,
      clampYToZero: params.clampYToZero,
    });

  const res = autoPilotOptimizeSheet(adj.program, {
    unsafeMinExtraGainPct: params.autoPilotUnsafeMinGainPct,
    splitHalfMinSavingPerPierceMm: params.splitHalfMinSavingPerPierceMm,
    microJointMm: params.microJointMm,
    smallPartMaxXMm: params.smallPartMaxXMm,
    smallPartBothMaxMm: params.smallPartBothLtMm,
    bridgeMaxDistanceMm: params.bridgeMaxDistanceMm,
    skeletonBridgeMaxDistanceMm: params.skeletonBridgeMaxDistanceMm,
    microJointOverrides: sheetMicroJointOverrides,
    customStartPoints: sheetCustomStarts,
    ...buildPathRemnantParams(params, sheetRemnantMode, sheetCustomRects),
  });

  return {
    safeCutEnabled: res.config.safeCutEnabled,
    holeCutMode: res.config.holeCutMode,
    bridgeCutEnabled: res.config.bridgeCutEnabled,
    microJointEnabled: res.config.microJointEnabled,
    autoPilotStatus: 'done',
    autoPilotSummary: res.summary,
  };
}

/**
 * Tính chương trình xuất thực tế cho 1 tấm theo cấu hình riêng của tấm đó
 * và xác định có thay đổi so với Tệp gốc hay không.
 * - Khi selectedMode !== 'optimal' (đang chọn Tệp gốc): luôn xuất đúng Tệp gốc (+ tôn thừa nếu bật),
 *   khớp 100% bản xem trước và không ép chạy lại Tối Ưu dù cờ Gap / Cắt nối cầu cũ còn true.
 * - Khi chọn Tệp gốc + tắt tôn thừa (và không chỉnh tay cắt đứt cuối tấm) thì hasChanges trả về false (nút Tải tự mờ).
 */
export function resolveSheetExportState(sheetItem, ctx, options = {}) {
  const {
    params,
    hasManualRipCutEdit,
    sheetConfigsById,
    microJointOverridesBySheet,
    bridgeCutOverridesBySheet,
    customStartPointsBySheet,
    customRemnantRectsBySheet,
  } = ctx;

  const cache = options.sheetCache ?? ctx.sheetCache ?? null;
  let bucket = cache ? cache.get(sheetItem.id) : null;

  const originalCnc = getCachedSeYoungCnc(sheetItem.originalParsed ?? sheetItem.parsed);
  const sheetMicroJointOverrides = microJointOverridesBySheet?.[sheetItem.id] ?? EMPTY_OBJ;
  const sheetBridgeCutOverrides = bridgeCutOverridesBySheet?.[sheetItem.id] ?? EMPTY_OBJ;
  const sheetCustomStarts = customStartPointsBySheet?.[sheetItem.id] ?? EMPTY_OBJ;
  const sheetCustomRects = customRemnantRectsBySheet?.[sheetItem.id] ?? null;

  let sheetCfg =
    sheetConfigsById?.[sheetItem.id] ??
    createInitialSheetConfig(params, sheetItem.validation, {
      alreadyOptimized: Boolean(sheetItem.isRebuiltFile || sheetItem.alreadyOptimized),
    });

  if (sheetItem.isRebuiltFile) {
    return {
      finalProgram: sheetItem.parsed,
      outputCnc: originalCnc,
      hasChanges: false,
      resolvedConfig: sheetCfg,
    };
  }

  const adjKey = buildAdjustedCacheKey(params);
  let adj;
  if (bucket && bucket.adjParsed === sheetItem.parsed && bucket.adjKey === adjKey && bucket.adjusted) {
    adj = bucket.adjusted;
  } else {
    adj = adjustRipCut(sheetItem.parsed, {
      actualSheetWidthMm: params.actualSheetWidthMm,
      edgeSeekOffsetY: params.edgeSeekOffsetY,
      overcutMm: params.overcutMm,
      clampYToZero: params.clampYToZero,
    });
    if (cache) {
      if (!bucket) {
        bucket = {};
        cache.set(sheetItem.id, bucket);
      }
      bucket.adjParsed = sheetItem.parsed;
      bucket.adjKey = adjKey;
      bucket.adjusted = adj;
    }
  }

  if (options.finishPendingAutoPilot && sheetCfg.autoPilotStatus === 'pending') {
    const resolvedAuto = runAutoPilotForSheet(
      sheetItem,
      params,
      sheetMicroJointOverrides,
      sheetCustomStarts,
      sheetCfg.remnantMode ?? params.remnantMode,
      sheetCustomRects,
      adj,
    );
    sheetCfg = { ...sheetCfg, ...resolvedAuto };
  }

  const sheetMode = sheetCfg.selectedMode ?? OPTIMIZE_MODES.OPTIMAL;
  const sheetRemnantMode = sheetCfg.remnantMode ?? params.remnantMode;
  const sheetMicroJointEnabled = Boolean(sheetCfg.microJointEnabled);
  const sheetBridgeCutEnabled = Boolean(sheetCfg.bridgeCutEnabled);
  const sheetSafeCutEnabled = sheetCfg.safeCutEnabled ?? params.safeCutEnabled;
  const sheetHoleCutMode = sheetCfg.holeCutMode ?? params.holeCutMode;

  const ripDiffersFromOriginal = Boolean(
    adj.ripCutInfo &&
      (Math.abs(adj.ripCutInfo.adjustedStartY - adj.ripCutInfo.originalStartY) > 0.05 ||
        Math.abs(adj.ripCutInfo.adjustedEndY - adj.ripCutInfo.originalEndY) > 0.05),
  );

  let finalProgram;
  let resolvedGapCount = sheetCfg.gapCount ?? 0;
  let resolvedBridgeCount = sheetCfg.bridgeCount ?? 0;

  if (sheetMode === OPTIMIZE_MODES.OPTIMAL) {
    const tier1Key = buildTier1CacheKey(params, sheetRemnantMode, false);
    const hasCachedTier1 = Boolean(
      bucket &&
        bucket.tier1Program === adj.program &&
        bucket.tier1CustomRects === sheetCustomRects &&
        bucket.tier1Key === tier1Key &&
        bucket.tier1 !== undefined,
    );
    const cmpKey = buildComparisonCacheKey(params, {
      safeCutEnabled: sheetSafeCutEnabled,
      holeCutMode: sheetHoleCutMode,
      microJointEnabled: sheetMicroJointEnabled,
      bridgeCutEnabled: sheetBridgeCutEnabled,
      remnantMode: sheetRemnantMode,
    });

    if (
      hasCachedTier1 &&
      bucket.cmpProgram === adj.program &&
      bucket.cmpTier1 === bucket.tier1 &&
      bucket.cmpKey === cmpKey &&
      bucket.cmpMj === sheetMicroJointOverrides &&
      bucket.cmpBr === sheetBridgeCutOverrides &&
      bucket.cmpStarts === sheetCustomStarts &&
      bucket.cmpCustomRects === sheetCustomRects &&
      bucket.comparison?.optimized?.program
    ) {
      finalProgram = bucket.comparison.optimized.program;
      resolvedGapCount = bucket.comparison.optimized.microJoints?.length ?? 0;
      resolvedBridgeCount = bucket.comparison.optimized.bridges?.length ?? 0;
    } else if (
      bucket &&
      bucket.exportOptProgram === adj.program &&
      bucket.exportOptTier1Key === tier1Key &&
      bucket.exportOptKey === cmpKey &&
      bucket.exportOptMj === sheetMicroJointOverrides &&
      bucket.exportOptBr === sheetBridgeCutOverrides &&
      bucket.exportOptStarts === sheetCustomStarts &&
      bucket.exportOptCustomRects === sheetCustomRects &&
      bucket.exportOptResult?.program
    ) {
      finalProgram = bucket.exportOptResult.program;
      resolvedGapCount = bucket.exportOptResult.microJoints?.length ?? 0;
      resolvedBridgeCount = bucket.exportOptResult.bridges?.length ?? 0;
    } else {
      const opt = optimizeCuttingPath(adj.program, {
        mode: OPTIMIZE_MODES.OPTIMAL,
        safeCutEnabled: sheetSafeCutEnabled,
        holeCutMode: sheetHoleCutMode,
        splitHalfMinSavingPerPierceMm: params.splitHalfMinSavingPerPierceMm,
        microJointEnabled: sheetMicroJointEnabled,
        microJointMm: params.microJointMm,
        smallPartMaxXMm: params.smallPartMaxXMm,
        smallPartBothMaxMm: params.smallPartBothLtMm,
        microJointOverrides: sheetMicroJointOverrides,
        bridgeCutEnabled: sheetBridgeCutEnabled,
        bridgeCutOverrides: sheetBridgeCutOverrides,
        bridgeMaxDistanceMm: params.bridgeMaxDistanceMm,
        skeletonBridgeMaxDistanceMm: params.skeletonBridgeMaxDistanceMm,
        customStartPoints: sheetCustomStarts,
        ...(hasCachedTier1 ? { tier1Plan: bucket.tier1 } : {}),
        ...buildPathRemnantParams(params, sheetRemnantMode, sheetCustomRects),
      });
      finalProgram = opt.program;
      resolvedGapCount = opt.microJoints?.length ?? 0;
      resolvedBridgeCount = opt.bridges?.length ?? 0;
      if (cache) {
        if (!bucket) {
          bucket = {};
          cache.set(sheetItem.id, bucket);
        }
        bucket.exportOptProgram = adj.program;
        bucket.exportOptTier1Key = tier1Key;
        bucket.exportOptKey = cmpKey;
        bucket.exportOptMj = sheetMicroJointOverrides;
        bucket.exportOptBr = sheetBridgeCutOverrides;
        bucket.exportOptStarts = sheetCustomStarts;
        bucket.exportOptCustomRects = sheetCustomRects;
        bucket.exportOptResult = opt;
      }
    }
  } else {
    resolvedGapCount = 0;
    resolvedBridgeCount = 0;
    const baseProgram =
      (hasManualRipCutEdit && ripDiffersFromOriginal) || sheetRemnantMode !== REMNANT_MODES.OFF
        ? adj.program
        : sheetItem.parsed;

    if (sheetRemnantMode !== REMNANT_MODES.OFF) {
      const origRemKey = `${sheetRemnantMode}|${hasManualRipCutEdit ? 1 : 0}|${params.maxY}`;
      if (
        bucket &&
        bucket.origExpProgram === baseProgram &&
        bucket.origExpCustomRects === sheetCustomRects &&
        bucket.origExpKey === origRemKey &&
        bucket.origExpState?.finalProgram
      ) {
        const cachedState = bucket.origExpState;
        return {
          ...cachedState,
          resolvedConfig: { ...sheetCfg, gapCount: 0, bridgeCount: 0 },
        };
      }

      const sheetRemnantPlan = computeRemnantPlan(
        baseProgram,
        buildRemnantOptions(params, sheetRemnantMode, sheetCustomRects),
      );
      if (sheetRemnantPlan?.cutContours?.length > 0) {
        const val = validateSheet(baseProgram, buildSheetValidationOptions(params));
        const body = val.classifiedContours
          .filter((c) => c.role !== 'rip_cut')
          .map((c) => ({
            ...c.contour,
            partId: c.id,
            partMinX: c.bounds.minX,
            role: c.role,
          }));
        const scheduled = scheduleSynchronizedCycle(
          body,
          val.ripCut,
          sheetRemnantPlan,
          params.maxY,
        ).map((c, idx) => ({ ...c, id: idx + 1 }));
        finalProgram = { ...baseProgram, contours: scheduled };
      } else {
        finalProgram = baseProgram;
      }
    } else {
      finalProgram = baseProgram;
    }
  }

  const outputCnc = getCachedSeYoungCnc(finalProgram);
  const resolvedConfig =
    sheetCfg.gapCount === resolvedGapCount && sheetCfg.bridgeCount === resolvedBridgeCount
      ? sheetCfg
      : { ...sheetCfg, gapCount: resolvedGapCount, bridgeCount: resolvedBridgeCount };

  return {
    finalProgram,
    outputCnc,
    hasChanges: outputCnc !== originalCnc,
    resolvedConfig,
  };
}

/**
 * Xác định nút Tải hàng loạt (.ZIP) có sáng hay không, đồng bộ hoàn toàn với resolveSheetExportState.
 */
export function computeCanDownloadBatch(sheetsWithValidation, selectedSheet, selectedExportState, ctx) {
  if (!sheetsWithValidation?.length) return false;
  if (selectedExportState?.hasChanges) return true;
  const { sheetConfigsById } = ctx;
  for (const s of sheetsWithValidation) {
    if (s.id === selectedSheet?.id) continue;
    if (s.isRebuiltFile) continue;
    const cfg = sheetConfigsById?.[s.id];
    const mode = cfg?.selectedMode ?? OPTIMIZE_MODES.OPTIMAL;
    if (mode === OPTIMIZE_MODES.OPTIMAL) {
      return true;
    }
    if (resolveSheetExportState(s, ctx).hasChanges) {
      return true;
    }
  }
  return false;
}

export function App() {
  const [rawSheets, setRawSheets] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [params, setParams] = useState(() => createInitialParams());
  const [hasManualRipCutEdit, setHasManualRipCutEdit] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  // Cấu hình độc lập theo từng tệp (Auto-Pilot khi nạp + cho phép chỉnh tay từng tệp)
  const [sheetConfigsById, setSheetConfigsById] = useState({});
  const [microJointOverridesBySheet, setMicroJointOverridesBySheet] = useState({});
  const [bridgeCutOverridesBySheet, setBridgeCutOverridesBySheet] = useState({});
  const [customStartPointsBySheet, setCustomStartPointsBySheet] = useState({});
  const [customRemnantRectsBySheet, setCustomRemnantRectsBySheet] = useState({});
  const [editHistoryBySheet, setEditHistoryBySheet] = useState({});
  const [isEdit2DMode, setIsEdit2DMode] = useState(false);
  const [edit2DDraft, setEdit2DDraft] = useState(null);
  const [showDraftRemnantRef, setShowDraftRemnantRef] = useState(true);
  const [asyncDraftRemnant, setAsyncDraftRemnant] = useState({ program: null, plan: null });
  const [pendingEditExitAction, setPendingEditExitAction] = useState(null);
  const [autoShiftRipCut, setAutoShiftRipCut] = useState(true);
  const [selectedEditCount, setSelectedEditCount] = useState(0);
  const [editBlockedNotice, setEditBlockedNotice] = useState(null);
  const [loadingSample, setLoadingSample] = useState(null);
  const [isExportingBatch, setIsExportingBatch] = useState(false);
  const [isOpeningDir, setIsOpeningDir] = useState(false);
  const [isSavingDir, setIsSavingDir] = useState(false);
  const [saveProgressModal, setSaveProgressModal] = useState(null);
  const [activeDirHandle, setActiveDirHandle] = useState(null);
  const [activeDirectoryName, setActiveDirectoryName] = useState('');
  const [activeDirIsRootLoose, setActiveDirIsRootLoose] = useState(false);
  const [skippedRebuiltCount, setSkippedRebuiltCount] = useState(0);
  const [cncRootHandle, setCncRootHandle] = useState(null);
  const [cncRootName, setCncRootName] = useState('');
  const [cncRootPermission, setCncRootPermission] = useState('missing');
  const [cncSubdirs, setCncSubdirs] = useState([]);
  const [cncRootLooseCounts, setCncRootLooseCounts] = useState({
    original: 0,
    rebuilt: 0,
    total: 0,
  });
  const [isLoadingSubdirs, setIsLoadingSubdirs] = useState(false);
  const [isReconnectingDirs, setIsReconnectingDirs] = useState(false);
  const [backupRootHandle, setBackupRootHandle] = useState(null);
  const [backupRootName, setBackupRootName] = useState('');
  const [backupRootPermission, setBackupRootPermission] = useState('missing');
  const [confirmOverwriteOpen, setConfirmOverwriteOpen] = useState(false);
  const [noticeMsg, setNoticeMsg] = useState(null);
  const [errorMsg, setErrorMsg] = useState(null);
  const [isLeftCollapsed, setIsLeftCollapsed] = useState(false);
  const [listResetNonce, setListResetNonce] = useState(0);
  const [isDirMenuOpen, setIsDirMenuOpen] = useState(false);
  const [dirSubdirQuery, setDirSubdirQuery] = useState('');
  const deferredDirSubdirQuery = useDeferredValue(dirSubdirQuery);
  const headerInputRef = useRef(null);
  const dirMenuRef = useRef(null);
  // Bộ đệm kết quả đã tính theo từng tấm (validation, adjusted, tier1, comparison, originalExport)
  const sheetCacheRef = useRef(new Map());
  const latestHandlersRef = useRef(null);
  const supportsDirectoryAccess = isDirectoryAccessSupported();
  const isSaveBlocking = saveProgressModal !== null;

  const needsDirectoryReconnect =
    (Boolean(cncRootHandle) && cncRootPermission !== 'granted') ||
    (Boolean(backupRootHandle) && backupRootPermission !== 'granted');

  // Khóa chặt mọi phím tắt (↑↓←→, Ctrl+S/Z/Y, Esc...) và gắn tạm cảnh báo beforeunload khi đang lưu/đóng gói
  useEffect(() => {
    if (!isSaveBlocking) return undefined;
    if (typeof document !== 'undefined' && typeof document.activeElement?.blur === 'function') {
      document.activeElement.blur();
    }
    const blockAllKeys = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (typeof e.stopImmediatePropagation === 'function') {
        e.stopImmediatePropagation();
      }
    };
    const handleBeforeUnload = (e) => {
      e.preventDefault();
      e.returnValue = '';
      return '';
    };
    window.addEventListener('keydown', blockAllKeys, true);
    window.addEventListener('keyup', blockAllKeys, true);
    window.addEventListener('keypress', blockAllKeys, true);
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('keydown', blockAllKeys, true);
      window.removeEventListener('keyup', blockAllKeys, true);
      window.removeEventListener('keypress', blockAllKeys, true);
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [isSaveBlocking]);

  const filteredCncSubdirs = useMemo(() => {
    const q = deferredDirSubdirQuery.trim().toLowerCase();
    if (!q) return cncSubdirs;
    return cncSubdirs.filter((dir) => dir.name.toLowerCase().includes(q));
  }, [cncSubdirs, deferredDirSubdirQuery]);

  useEffect(() => {
    if (!isDirMenuOpen || isSaveBlocking) return undefined;
    const onPointerDown = (e) => {
      if (dirMenuRef.current && !dirMenuRef.current.contains(e.target)) {
        setIsDirMenuOpen(false);
      }
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        setIsDirMenuOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isDirMenuOpen, isSaveBlocking]);

  useEffect(() => {
    if (!noticeMsg || skippedRebuiltCount > 0) return undefined;
    const timer = window.setTimeout(() => setNoticeMsg(null), 6000);
    return () => window.clearTimeout(timer);
  }, [noticeMsg, skippedRebuiltCount]);

  useEffect(() => {
    if (!supportsDirectoryAccess) return undefined;
    let active = true;
    (async () => {
      const [savedCnc, savedBackup] = await Promise.all([
        loadSavedCncRootHandle(),
        loadSavedBackupRootHandle(),
      ]);
      if (!active) return;

      const [cncPerm, backupPerm] = await Promise.all([
        queryDirectoryPermission(savedCnc, 'readwrite'),
        queryDirectoryPermission(savedBackup, 'readwrite'),
      ]);
      if (!active) return;

      if (savedCnc) {
        setCncRootHandle(savedCnc);
        setCncRootName(savedCnc.name || 'Thư mục gốc CNC');
        setCncRootPermission(cncPerm);
      }
      if (savedBackup) {
        setBackupRootHandle(savedBackup);
        setBackupRootName(savedBackup.name || BACKUP_ROOT_DIR_NAME);
        setBackupRootPermission(backupPerm);
      }

      if (savedCnc && cncPerm === 'granted') {
        setIsLoadingSubdirs(true);
        try {
          const scanned = await scanCncRootContents(savedCnc);
          if (active) {
            setCncSubdirs(scanned.subdirs);
            setCncRootLooseCounts({
              original: scanned.looseOriginalCount,
              rebuilt: scanned.looseRebuiltCount,
              total: scanned.looseTotalCount,
            });
          }
        } catch {
          if (active) {
            setCncRootPermission('prompt');
            setCncSubdirs([]);
            setCncRootLooseCounts({ original: 0, rebuilt: 0, total: 0 });
          }
        } finally {
          if (active) {
            setIsLoadingSubdirs(false);
          }
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [supportsDirectoryAccess]);

  const addParsedSheets = (filesData, options = {}) => {
    if (!filesData.length) return;
    const replaceAll = Boolean(options.replaceAll);

    const existingMap = replaceAll
      ? new Map()
      : new Map(rawSheets.map((s) => [(s.name || '').trim().toLowerCase(), s]));

    const prepared = filesData.map((file) => {
      const key = (file.name || '').trim().toLowerCase();
      const existing = existingMap.get(key);
      const isRebuiltFile = Boolean(file.isRebuiltFile || isRebuiltCncFilename(file.name));
      const originalParsed = parseSeYoungCnc(file.rawText);
      const autoFixRes = isRebuiltFile
        ? { program: originalParsed, applied: false, fixed: false, cannotAutoFix: false, yAutoFix: null }
        : autoFixYOverflowOnProgram(originalParsed, {
            maxY: params.maxY,
            isRebuiltFile,
          });
      const effectiveParsed = autoFixRes.program;
      const yAutoFix = autoFixRes.yAutoFix;
      const allowFixedYOverflow = Boolean(!isRebuiltFile && yAutoFix?.originalOverflow);
      const val = validateSheet(
        effectiveParsed,
        buildSheetValidationOptions(params, { isRebuiltFile, allowFixedYOverflow }),
      );
      const yOverflowStatus = evaluateSheetYOverflowStatus(
        { isRebuiltFile, validation: val, yAutoFix },
        { maxY: params.maxY },
      );
      const alreadyOptimized = Boolean(file.alreadyOptimized || isRebuiltFile);
      return {
        id: existing ? existing.id : `sheet-${sheetSeq++}`,
        name: file.name,
        rawText: file.rawText,
        originalParsed,
        baseParsed: effectiveParsed,
        parsed: effectiveParsed,
        yAutoFix,
        yOverflowStatus,
        isRebuiltFile,
        alreadyOptimized,
        validation: val,
        initialConfig: createInitialSheetConfig(params, val, { alreadyOptimized }),
      };
    });

    if (replaceAll) {
      sheetCacheRef.current.clear();
      const nextRaw = [];
      const nextConfigs = {};
      for (const item of prepared) {
        const entry = {
          id: item.id,
          name: item.name,
          rawText: item.rawText,
          originalParsed: item.originalParsed,
          baseParsed: item.baseParsed,
          parsed: item.parsed,
          yAutoFix: item.yAutoFix,
          isRebuiltFile: item.isRebuiltFile,
          alreadyOptimized: item.alreadyOptimized,
        };
        nextRaw.push(entry);
        nextConfigs[item.id] = item.initialConfig;
        const allowFixedYOverflow = Boolean(!item.isRebuiltFile && item.yAutoFix?.originalOverflow);
        sheetCacheRef.current.set(item.id, {
          valParsed: item.parsed,
          valOrigParsed: item.originalParsed,
          valBaseParsed: item.baseParsed,
          valYAutoFix: item.yAutoFix,
          valKey: buildValidationCacheKey(params, Boolean(item.isRebuiltFile), allowFixedYOverflow),
          sheetWithValidation: {
            ...entry,
            hasGeometryEdits: false,
            validation: item.validation,
            yOverflowStatus: item.yOverflowStatus,
          },
        });
      }
      setRawSheets(nextRaw);
      setSheetConfigsById(nextConfigs);
      setMicroJointOverridesBySheet({});
      setBridgeCutOverridesBySheet({});
      setCustomStartPointsBySheet({});
      setCustomRemnantRectsBySheet({});
      setEditHistoryBySheet({});
      setIsEdit2DMode(false);
      setEdit2DDraft(null);
      setPendingEditExitAction(null);
      setSelectedId(prepared[0].id);
      setErrorMsg(null);
      return;
    }

    const overwrittenIds = prepared
      .filter((item) => existingMap.has((item.name || '').trim().toLowerCase()))
      .map((item) => item.id);

    for (const item of prepared) {
      const entry = {
        id: item.id,
        name: item.name,
        rawText: item.rawText,
        originalParsed: item.originalParsed,
        baseParsed: item.baseParsed,
        parsed: item.parsed,
        yAutoFix: item.yAutoFix,
        isRebuiltFile: item.isRebuiltFile,
        alreadyOptimized: item.alreadyOptimized,
      };
      const allowFixedYOverflow = Boolean(!item.isRebuiltFile && item.yAutoFix?.originalOverflow);
      sheetCacheRef.current.set(item.id, {
        valParsed: item.parsed,
        valOrigParsed: item.originalParsed,
        valBaseParsed: item.baseParsed,
        valYAutoFix: item.yAutoFix,
        valKey: buildValidationCacheKey(params, Boolean(item.isRebuiltFile), allowFixedYOverflow),
        sheetWithValidation: {
          ...entry,
          hasGeometryEdits: false,
          validation: item.validation,
          yOverflowStatus: item.yOverflowStatus,
        },
      });
    }

    setRawSheets((prev) => {
      const next = [...prev];
      for (const item of prepared) {
        const key = (item.name || '').trim().toLowerCase();
        const idx = next.findIndex((s) => (s.name || '').trim().toLowerCase() === key);
        const entry = {
          id: item.id,
          name: item.name,
          rawText: item.rawText,
          originalParsed: item.originalParsed,
          baseParsed: item.baseParsed,
          parsed: item.parsed,
          yAutoFix: item.yAutoFix,
          isRebuiltFile: item.isRebuiltFile,
          alreadyOptimized: item.alreadyOptimized,
        };
        if (idx !== -1) {
          next[idx] = { ...entry, id: next[idx].id };
        } else {
          next.push(entry);
        }
      }
      return next;
    });

    setSheetConfigsById((prev) => {
      const next = { ...prev };
      for (const item of prepared) {
        next[item.id] = item.initialConfig;
      }
      return next;
    });

    // Dọn sạch state chỉnh tay & lịch sử 2D cũ của các tệp bị nạp đè trùng tên
    if (overwrittenIds.length > 0) {
      const clearOverwritten = (setter) => {
        setter((prev) => {
          let changed = false;
          const copy = { ...prev };
          for (const oid of overwrittenIds) {
            if (Object.prototype.hasOwnProperty.call(copy, oid)) {
              delete copy[oid];
              changed = true;
            }
          }
          return changed ? copy : prev;
        });
      };
      clearOverwritten(setMicroJointOverridesBySheet);
      clearOverwritten(setBridgeCutOverridesBySheet);
      clearOverwritten(setCustomStartPointsBySheet);
      clearOverwritten(setCustomRemnantRectsBySheet);
      clearOverwritten(setEditHistoryBySheet);
    }

    setIsEdit2DMode(false);
    setEdit2DDraft(null);
    setPendingEditExitAction(null);
    setSelectedId(prepared[0].id);
    setErrorMsg(null);
  };

  const handleUploadFiles = async (fileList) => {
    try {
      const loaded = await readCncFiles(fileList);
      if (loaded.length === 0) {
        setErrorMsg('Vui lòng chọn tệp có đuôi .CNC.');
        return;
      }
      setNoticeMsg(null);
      addParsedSheets(loaded);
    } catch (err) {
      setErrorMsg(err?.message || 'Lỗi đọc tệp .CNC.');
    }
  };

  const refreshCncSubdirectories = async (rootHandleOverride = null) => {
    const targetRoot = rootHandleOverride ?? cncRootHandle;
    if (!targetRoot) {
      setCncSubdirs([]);
      setCncRootLooseCounts({ original: 0, rebuilt: 0, total: 0 });
      return [];
    }
    setIsLoadingSubdirs(true);
    try {
      const scanned = await scanCncRootContents(targetRoot);
      setCncSubdirs(scanned.subdirs);
      setCncRootLooseCounts({
        original: scanned.looseOriginalCount,
        rebuilt: scanned.looseRebuiltCount,
        total: scanned.looseTotalCount,
      });
      setCncRootPermission('granted');
      return scanned.subdirs;
    } catch (err) {
      if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') {
        setCncRootPermission('prompt');
      }
      setCncSubdirs([]);
      setCncRootLooseCounts({ original: 0, rebuilt: 0, total: 0 });
      throw err;
    } finally {
      setIsLoadingSubdirs(false);
    }
  };

  const handlePickCncRootDirectory = async () => {
    if (!supportsDirectoryAccess) return null;
    try {
      const picked = await pickTargetDirectory();
      if (!picked) return null;
      if (isBackupRootDirName(picked.name)) {
        setErrorMsg(
          `Vui lòng chọn thư mục cha chứa các thư mục lệnh sản xuất, không chọn thư mục sao lưu ${BACKUP_ROOT_DIR_NAME}.`,
        );
        return null;
      }
      await saveCncRootHandle(picked);
      setCncRootHandle(picked);
      setCncRootName(picked.name || 'Thư mục gốc CNC');
      setCncRootPermission('granted');
      const subdirs = await refreshCncSubdirectories(picked);
      if (backupRootHandle) {
        const nextBackupPerm = await queryDirectoryPermission(backupRootHandle, 'readwrite');
        setBackupRootPermission(nextBackupPerm);
      }
      setNoticeMsg(
        `Đã liên kết Thư mục gốc CNC "${picked.name}" (${subdirs.length} thư mục lệnh sản xuất).`,
      );
      setErrorMsg(null);
      return picked;
    } catch (err) {
      setErrorMsg(err?.message || 'Không thể chọn Thư mục gốc CNC.');
      return null;
    }
  };

  const handleClearCncRootDirectory = async () => {
    await clearSavedCncRootHandle();
    setCncRootHandle(null);
    setCncRootName('');
    setCncRootPermission('missing');
    setCncSubdirs([]);
    setCncRootLooseCounts({ original: 0, rebuilt: 0, total: 0 });
    setActiveDirIsRootLoose(false);
    setNoticeMsg('Đã xóa liên kết Thư mục gốc CNC.');
  };

  const handleRefreshCncSubdirectories = async () => {
    if (!cncRootHandle || isLoadingSubdirs) return;
    setErrorMsg(null);
    try {
      const list = await refreshCncSubdirectories(cncRootHandle);
      setNoticeMsg(`Đã cập nhật danh sách (${list.length} thư mục lệnh sản xuất).`);
    } catch {
      setErrorMsg('Cần bấm Kết nối lại thư mục CNC để xác nhận quyền truy cập cho phiên mới.');
    }
  };

  const handleReconnectWorkshopDirectories = async () => {
    if (!supportsDirectoryAccess || isReconnectingDirs) return;
    if (!cncRootHandle && !backupRootHandle) return;
    setIsReconnectingDirs(true);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const res = await reconnectWorkshopDirectories(
        { cncRootHandle, backupRootHandle },
        'readwrite',
      );
      setCncRootPermission(res.cncPermission);
      setBackupRootPermission(res.backupPermission);

      let subdirCount = 0;
      if (cncRootHandle && res.cncPermission === 'granted') {
        const list = await refreshCncSubdirectories(cncRootHandle);
        subdirCount = list.length;
      }

      if (res.allGranted) {
        setNoticeMsg(
          cncRootHandle
            ? `Đã kết nối lại thư mục CNC cho phiên làm việc (${subdirCount} thư mục lệnh sản xuất).`
            : 'Đã kết nối lại quyền ghi cho thư mục lưu bản gốc ngoài.',
        );
      } else {
        setErrorMsg(
          'Trình duyệt chưa được cấp đủ quyền đọc ghi cho thư mục đã lưu. Vui lòng bấm lại và chọn Cho phép.',
        );
      }
    } catch (err) {
      setErrorMsg(err?.message || 'Không thể kết nối lại quyền thư mục CNC.');
    } finally {
      setIsReconnectingDirs(false);
    }
  };

  const handlePickBackupRootDirectory = async (sourceHandleOverride = null, options = {}) => {
    if (!supportsDirectoryAccess) return null;
    try {
      const picked = await pickTargetDirectory();
      if (!picked) return null;
      const sourceToCheck = sourceHandleOverride ?? activeDirHandle;
      const allowDirectBackupChild = Boolean(options?.allowDirectBackupChild);
      if (
        sourceToCheck &&
        (await isBackupLocationInsideSource(sourceToCheck, picked, { allowDirectBackupChild }))
      ) {
        setErrorMsg(
          `Vị trí lưu bản gốc (${BACKUP_ROOT_DIR_NAME}) không được trùng hoặc nằm bên trong thư mục cắt đang mở. Vui lòng chọn một thư mục khác ở bên ngoài.`,
        );
        return null;
      }
      await saveBackupRootHandle(picked);
      setBackupRootHandle(picked);
      setBackupRootName(picked.name || BACKUP_ROOT_DIR_NAME);
      setBackupRootPermission('granted');
      const targetDesc = isBackupRootDirName(picked.name)
        ? `thư mục ${picked.name}`
        : `${picked.name}/${BACKUP_ROOT_DIR_NAME}`;
      setNoticeMsg(`Đã lưu vị trí bản gốc ngoài tại "${targetDesc}".`);
      setErrorMsg(null);
      return picked;
    } catch (err) {
      setErrorMsg(err?.message || 'Không thể chọn thư mục lưu bản gốc ngoài.');
      return null;
    }
  };

  const handleClearBackupRootDirectory = async () => {
    await clearSavedBackupRootHandle();
    setBackupRootHandle(null);
    setBackupRootName('');
    setBackupRootPermission('missing');
    setNoticeMsg('Đã xóa vị trí lưu bản gốc ngoài. Phần mềm sẽ hỏi lại ở lần lưu đè tới.');
  };

  const applyOpenedDirectoryResult = (result) => {
    setActiveDirHandle(result.dirHandle);
    setActiveDirectoryName(result.directoryName || 'Thư mục đã chọn');
    setActiveDirIsRootLoose(Boolean(result.isRootLooseMode));
    setSkippedRebuiltCount(result.skippedRebuiltCount || 0);

    if (result.files.length === 0) {
      sheetCacheRef.current.clear();
      setRawSheets([]);
      setSelectedId(null);
      setSheetConfigsById({});
      setMicroJointOverridesBySheet({});
      setBridgeCutOverridesBySheet({});
      setCustomStartPointsBySheet({});
      setCustomRemnantRectsBySheet({});
      setEditHistoryBySheet({});
      setIsEdit2DMode(false);
      setEdit2DDraft(null);
      setPendingEditExitAction(null);
      if (result.skippedRebuiltCount > 0) {
        setNoticeMsg(
          `Thư mục ${result.directoryName} đã tối ưu đủ ${result.skippedRebuiltCount}/${result.totalCncCount} tấm (không có tệp gốc mới).`,
        );
      } else {
        setErrorMsg(
          result.isRootLooseMode
            ? `Không tìm thấy tệp .CNC lẻ nào trực tiếp trong thư mục gốc "${result.directoryName}".`
            : `Không tìm thấy tệp .CNC nào trong thư mục "${result.directoryName}".`,
        );
      }
      return;
    }

    addParsedSheets(result.files, { replaceAll: true });
    if (result.isRebuiltReviewMode) {
      setNoticeMsg(
        result.isRootLooseMode
          ? `Các tệp lẻ ở thư mục gốc "${result.directoryName}" đã tối ưu đủ ${result.files.length}/${result.totalCncCount} tấm — đang mở chế độ chỉ xem lại tệp đã tối ưu.`
          : `Thư mục "${result.directoryName}" đã tối ưu đủ ${result.files.length}/${result.totalCncCount} tấm — đang mở chế độ chỉ xem lại tệp đã tối ưu.`,
      );
    } else if (result.skippedRebuiltCount > 0) {
      setNoticeMsg(
        result.isRootLooseMode
          ? `Đã mở tệp lẻ ở thư mục gốc "${result.directoryName}": nạp ${result.files.length} tấm mới, bỏ qua ${result.skippedRebuiltCount} tấm đã tối ưu.`
          : `Đã mở thư mục ${result.directoryName}: nạp ${result.files.length} tấm mới, bỏ qua ${result.skippedRebuiltCount} tấm đã tối ưu.`,
      );
    } else {
      setNoticeMsg(
        result.isRootLooseMode
          ? `Đã mở ${result.files.length} tệp lẻ ở thư mục gốc "${result.directoryName}".`
          : `Đã mở thư mục "${result.directoryName}" (${result.files.length} tấm).`,
      );
    }
  };

  const handleOpenDirectory = async () => {
    if (!supportsDirectoryAccess || isOpeningDir) return;
    setIsOpeningDir(true);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const result = await openCncDirectory({ fallbackToRebuilt: true });
      if (!result) return;
      applyOpenedDirectoryResult(result);
    } catch (err) {
      setErrorMsg(err?.message || 'Không thể mở thư mục .CNC.');
    } finally {
      setIsOpeningDir(false);
    }
  };

  const handleOpenRootLooseFiles = async () => {
    if (!supportsDirectoryAccess || !cncRootHandle || isOpeningDir || isSavingDir) return;
    setIsOpeningDir(true);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const result = await openCncRootLooseFiles(cncRootHandle, { fallbackToRebuilt: true });
      if (!result) return;
      applyOpenedDirectoryResult(result);
    } catch (err) {
      if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') {
        setCncRootPermission('prompt');
        setErrorMsg('Phiên trình duyệt cần xác nhận lại quyền. Vui lòng bấm Kết nối lại thư mục CNC.');
      } else {
        setErrorMsg(err?.message || 'Không thể mở các tệp .CNC lẻ trong Thư mục gốc CNC.');
      }
    } finally {
      setIsOpeningDir(false);
    }
  };

  const handleOpenSubdirectory = async (subdirEntry) => {
    if (!supportsDirectoryAccess || !cncRootHandle || isOpeningDir || isSavingDir) return;
    setIsOpeningDir(true);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const result = await openCncSubdirectory(
        cncRootHandle,
        subdirEntry?.dirHandle ?? subdirEntry?.name ?? subdirEntry,
        { fallbackToRebuilt: true },
      );
      if (!result) return;
      applyOpenedDirectoryResult(result);
    } catch (err) {
      if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') {
        setCncRootPermission('prompt');
        setErrorMsg('Phiên trình duyệt cần xác nhận lại quyền. Vui lòng bấm Kết nối lại thư mục CNC.');
      } else {
        setErrorMsg(err?.message || 'Không thể mở thư mục lệnh sản xuất đã chọn.');
      }
    } finally {
      setIsOpeningDir(false);
    }
  };

  const handleViewRebuiltFiles = async () => {
    if (!activeDirHandle || isOpeningDir || isSavingDir) return;
    setIsOpeningDir(true);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const result = await openCncDirectory({
        dirHandle: activeDirHandle,
        onlyRebuilt: true,
        isRootLooseMode: activeDirIsRootLoose,
      });
      if (!result || result.files.length === 0) {
        setNoticeMsg(`Không có tệp đã tối ưu (_Rebuild.CNC) nào trong thư mục "${activeDirectoryName}".`);
        setSkippedRebuiltCount(0);
        return;
      }
      addParsedSheets(result.files, { replaceAll: true });
      setSkippedRebuiltCount(0);
      setNoticeMsg(
        activeDirIsRootLoose
          ? `Đang xem lại ${result.files.length} tệp lẻ đã tối ưu ở thư mục gốc "${result.directoryName}" (chế độ chỉ xem mô phỏng).`
          : `Đang xem lại ${result.files.length} tệp đã tối ưu trong thư mục "${result.directoryName}" (chế độ chỉ xem mô phỏng).`,
      );
    } catch (err) {
      if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') {
        setCncRootPermission('prompt');
        setErrorMsg('Phiên trình duyệt cần xác nhận lại quyền. Vui lòng bấm Kết nối lại thư mục CNC.');
      } else {
        setErrorMsg(err?.message || 'Không thể mở lại tệp đã tối ưu.');
      }
    } finally {
      setIsOpeningDir(false);
    }
  };

  const handleLoadSample = async (filename) => {
    setLoadingSample(filename);
    setErrorMsg(null);
    try {
      const fixtureLoader = FIXTURE_SAMPLE_MAP.get(filename);
      if (fixtureLoader) {
        const rawText = await fixtureLoader();
        addParsedSheets([{ name: filename, rawText }]);
      } else {
        const loaded = await loadSampleCncFile(filename);
        addParsedSheets([loaded]);
      }
    } catch (err) {
      setErrorMsg(err?.message || `Không nạp được tệp mẫu ${filename}.`);
    } finally {
      setLoadingSample(null);
    }
  };

  const handleRemoveSheet = (id) => {
    sheetCacheRef.current.delete(id);
    const remaining = rawSheets.filter((s) => s.id !== id);
    setRawSheets(remaining);
    if (selectedId === id) {
      setIsEdit2DMode(false);
      setEdit2DDraft(null);
      setPendingEditExitAction(null);
      setSelectedId(remaining[0]?.id ?? null);
    }
    const cleanupSheetMap = (setter) => {
      setter((prev) => {
        if (!prev[id]) return prev;
        const copy = { ...prev };
        delete copy[id];
        return copy;
      });
    };
    cleanupSheetMap(setSheetConfigsById);
    cleanupSheetMap(setMicroJointOverridesBySheet);
    cleanupSheetMap(setBridgeCutOverridesBySheet);
    cleanupSheetMap(setCustomStartPointsBySheet);
    cleanupSheetMap(setCustomRemnantRectsBySheet);
    cleanupSheetMap(setEditHistoryBySheet);
  };

  const handleSaveWorkshopSettings = (nextWorkshop) => {
    const saved = saveWorkshopSettings(nextWorkshop);
    const ripChanged =
      saved.actualSheetWidthMm !== params.actualSheetWidthMm ||
      saved.edgeSeekOffsetY !== params.edgeSeekOffsetY ||
      saved.edgeSeekOffsetX !== params.edgeSeekOffsetX ||
      saved.overcutMm !== params.overcutMm ||
      saved.clampYToZero !== params.clampYToZero ||
      saved.clampXToZero !== params.clampXToZero;
    if (ripChanged) {
      setHasManualRipCutEdit(true);
    }

    const autoPilotParamsChanged =
      saved.autoPilotUnsafeMinGainPct !== params.autoPilotUnsafeMinGainPct ||
      saved.smallPartMaxXMm !== params.smallPartMaxXMm ||
      saved.smallPartBothLtMm !== params.smallPartBothLtMm ||
      saved.bridgeMaxDistanceMm !== params.bridgeMaxDistanceMm ||
      saved.skeletonBridgeMaxDistanceMm !== params.skeletonBridgeMaxDistanceMm ||
      saved.remnantMinShortMm !== params.remnantMinShortMm ||
      saved.remnantMinLongMm !== params.remnantMinLongMm ||
      saved.remnantClearanceMm !== params.remnantClearanceMm ||
      saved.splitHalfMinSavingPerPierceMm !== params.splitHalfMinSavingPerPierceMm;

    setParams((prev) => ({
      ...prev,
      ...saved,
    }));

    // Nếu thay đổi ngưỡng tự động tối ưu trong Cài đặt xưởng, chạy lại Auto-Pilot cho các tấm gốc chưa chỉnh tay
    if (autoPilotParamsChanged) {
      const rebuiltIds = new Set(rawSheets.filter((s) => s.isRebuiltFile).map((s) => s.id));
      setSheetConfigsById((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const [id, cfg] of Object.entries(next)) {
          if (rebuiltIds.has(id)) continue;
          if (cfg && cfg.autoPilotStatus === 'done') {
            next[id] = { ...cfg, autoPilotStatus: 'pending' };
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
  };

  const sheetsWithValidation = useMemo(() => {
    const cache = sheetCacheRef.current;
    return rawSheets.map((s) => {
      const isRebuiltFile = Boolean(s.isRebuiltFile);
      const allowFixedYOverflow = Boolean(!isRebuiltFile && s.yAutoFix?.originalOverflow);
      const valKey = buildValidationCacheKey(params, isRebuiltFile, allowFixedYOverflow);
      const baseRef = s.baseParsed ?? s.originalParsed;
      let bucket = cache.get(s.id);
      if (
        bucket &&
        bucket.valParsed === s.parsed &&
        bucket.valOrigParsed === s.originalParsed &&
        bucket.valBaseParsed === baseRef &&
        bucket.valYAutoFix === s.yAutoFix &&
        bucket.valKey === valKey &&
        bucket.sheetWithValidation &&
        bucket.sheetWithValidation.name === s.name &&
        bucket.sheetWithValidation.isRebuiltFile === s.isRebuiltFile &&
        bucket.sheetWithValidation.alreadyOptimized === s.alreadyOptimized
      ) {
        return bucket.sheetWithValidation;
      }
      const nextVal = validateSheet(
        s.parsed,
        buildSheetValidationOptions(params, { isRebuiltFile, allowFixedYOverflow }),
      );
      const nextSheet = {
        ...s,
        hasGeometryEdits: hasProgramGeometryChanged(baseRef, s.parsed),
        validation: nextVal,
        yOverflowStatus: evaluateSheetYOverflowStatus(
          { isRebuiltFile, validation: nextVal, yAutoFix: s.yAutoFix },
          { maxY: params.maxY },
        ),
      };
      if (!bucket) {
        bucket = {};
        cache.set(s.id, bucket);
      }
      bucket.valParsed = s.parsed;
      bucket.valOrigParsed = s.originalParsed;
      bucket.valBaseParsed = baseRef;
      bucket.valYAutoFix = s.yAutoFix;
      bucket.valKey = valKey;
      bucket.sheetWithValidation = nextSheet;
      return nextSheet;
    });
  }, [
    rawSheets,
    params.maxY,
    params.actualSheetWidthMm,
    params.edgeSeekOffsetY,
    params.overcutMm,
    params.clampYToZero,
  ]);

  // Hàng đợi Auto-Pilot cuốn chiếu không chặn giao diện (ưu tiên tấm đang chọn trước)
  // Đồng thời làm ấm sẵn bộ đệm adjusted/tier1/comparison theo từng tấm để chuyển tấm tức thì (< 30 ms)
  useEffect(() => {
    if (!sheetsWithValidation.length) return undefined;

    const selectedPending = sheetsWithValidation.find(
      (s) => s.id === selectedId && sheetConfigsById[s.id]?.autoPilotStatus === 'pending',
    );
    const nextPending =
      selectedPending ??
      sheetsWithValidation.find(
        (s) => sheetConfigsById[s.id]?.autoPilotStatus === 'pending',
      );
    if (!nextPending) return undefined;

    const delayMs = selectedPending ? 0 : 16;
    const timer = window.setTimeout(() => {
      const pendingCfg = sheetConfigsById[nextPending.id];
      const sheetMjOverrides = microJointOverridesBySheet[nextPending.id] ?? EMPTY_OBJ;
      const sheetBrOverrides = bridgeCutOverridesBySheet[nextPending.id] ?? EMPTY_OBJ;
      const sheetCustomStarts = customStartPointsBySheet[nextPending.id] ?? EMPTY_OBJ;
      const sheetRemnantMode = pendingCfg?.remnantMode ?? params.remnantMode;
      const sheetCustomRects = customRemnantRectsBySheet[nextPending.id] ?? null;

      const cache = sheetCacheRef.current;
      let bucket = cache.get(nextPending.id);
      if (!bucket) {
        bucket = {};
        cache.set(nextPending.id, bucket);
      }

      const adjKey = buildAdjustedCacheKey(params);
      let adj;
      if (bucket.adjParsed === nextPending.parsed && bucket.adjKey === adjKey && bucket.adjusted) {
        adj = bucket.adjusted;
      } else {
        adj = adjustRipCut(nextPending.parsed, {
          actualSheetWidthMm: params.actualSheetWidthMm,
          edgeSeekOffsetY: params.edgeSeekOffsetY,
          overcutMm: params.overcutMm,
          clampYToZero: params.clampYToZero,
        });
        bucket.adjParsed = nextPending.parsed;
        bucket.adjKey = adjKey;
        bucket.adjusted = adj;
      }

      const resolved = runAutoPilotForSheet(
        nextPending,
        params,
        sheetMjOverrides,
        sheetCustomStarts,
        sheetRemnantMode,
        sheetCustomRects,
        adj,
      );

      // Lưu sẵn Tầng 1 + kết quả compareCuttingModes cho cấu hình vừa chốt để khi chuyển sang tấm này đạt < 30 ms
      let warmedComparison = null;
      if (!nextPending.isRebuiltFile) {
        const tier1Key = buildTier1CacheKey(params, sheetRemnantMode, false);
        let tier1;
        if (
          bucket.tier1Program === adj.program &&
          bucket.tier1CustomRects === sheetCustomRects &&
          bucket.tier1Key === tier1Key &&
          bucket.tier1 !== undefined
        ) {
          tier1 = bucket.tier1;
        } else {
          tier1 = computeTier1RemnantPlan(
            adj.program,
            buildRemnantOptions(params, sheetRemnantMode, sheetCustomRects),
          );
          bucket.tier1Program = adj.program;
          bucket.tier1CustomRects = sheetCustomRects;
          bucket.tier1Key = tier1Key;
          bucket.tier1 = tier1;
        }

        const finalCfgForCmp = {
          safeCutEnabled: resolved.safeCutEnabled,
          holeCutMode: resolved.holeCutMode,
          microJointEnabled: resolved.microJointEnabled,
          bridgeCutEnabled: resolved.bridgeCutEnabled,
          remnantMode: sheetRemnantMode,
        };
        const cmpKey = buildComparisonCacheKey(params, finalCfgForCmp);
        if (
          bucket.cmpProgram === adj.program &&
          bucket.cmpTier1 === tier1 &&
          bucket.cmpKey === cmpKey &&
          bucket.cmpMj === sheetMjOverrides &&
          bucket.cmpBr === sheetBrOverrides &&
          bucket.cmpStarts === sheetCustomStarts &&
          bucket.cmpCustomRects === sheetCustomRects &&
          bucket.comparison
        ) {
          warmedComparison = bucket.comparison;
        } else {
          const cmp = compareCuttingModes(adj.program, {
            safeCutEnabled: finalCfgForCmp.safeCutEnabled,
            holeCutMode: finalCfgForCmp.holeCutMode,
            splitHalfMinSavingPerPierceMm: params.splitHalfMinSavingPerPierceMm,
            microJointEnabled: finalCfgForCmp.microJointEnabled,
            microJointMm: params.microJointMm,
            smallPartMaxXMm: params.smallPartMaxXMm,
            smallPartBothMaxMm: params.smallPartBothLtMm,
            microJointOverrides: sheetMjOverrides,
            bridgeCutEnabled: finalCfgForCmp.bridgeCutEnabled,
            bridgeCutOverrides: sheetBrOverrides,
            bridgeMaxDistanceMm: params.bridgeMaxDistanceMm,
            skeletonBridgeMaxDistanceMm: params.skeletonBridgeMaxDistanceMm,
            customStartPoints: sheetCustomStarts,
            tier1Plan: tier1,
            ...buildPathRemnantParams(params, sheetRemnantMode, sheetCustomRects),
          });
          bucket.cmpProgram = adj.program;
          bucket.cmpTier1 = tier1;
          bucket.cmpKey = cmpKey;
          bucket.cmpMj = sheetMjOverrides;
          bucket.cmpBr = sheetBrOverrides;
          bucket.cmpStarts = sheetCustomStarts;
          bucket.cmpCustomRects = sheetCustomRects;
          bucket.comparison = cmp;
          warmedComparison = cmp;
          getCachedSeYoungCnc(nextPending.originalParsed ?? nextPending.parsed);
          if (cmp?.optimized?.program) {
            getCachedSeYoungCnc(cmp.optimized.program);
          }
        }
      }

      const resolvedGapCount =
        warmedComparison?.optimized?.microJoints?.length ??
        (resolved.microJointEnabled ? resolved.autoPilotSummary?.smallPartCount ?? 0 : 0);
      const resolvedBridgeCount = warmedComparison?.optimized?.bridges?.length ?? 0;

      setSheetConfigsById((prev) => {
        const cur = prev[nextPending.id];
        if (!cur || cur.autoPilotStatus !== 'pending') return prev;
        return {
          ...prev,
          [nextPending.id]: {
            ...cur,
            ...resolved,
            gapCount: resolvedGapCount,
            bridgeCount: resolvedBridgeCount,
          },
        };
      });
    }, delayMs);

    return () => window.clearTimeout(timer);
  }, [
    sheetsWithValidation,
    selectedId,
    sheetConfigsById,
    params,
    microJointOverridesBySheet,
    bridgeCutOverridesBySheet,
    customStartPointsBySheet,
    customRemnantRectsBySheet,
  ]);

  const selectedSheet = useMemo(
    () => sheetsWithValidation.find((s) => s.id === selectedId) ?? null,
    [sheetsWithValidation, selectedId],
  );

  const isDraftActive = Boolean(
    isEdit2DMode &&
      selectedSheet &&
      !selectedSheet.isRebuiltFile &&
      edit2DDraft &&
      edit2DDraft.sheetId === selectedSheet.id,
  );

  const hasUnsavedEdit2DChanges = useMemo(
    () => (isDraftActive ? hasProgramGeometryChanged(selectedSheet.parsed, edit2DDraft.parsed) : false),
    [isDraftActive, selectedSheet, edit2DDraft],
  );

  // Tự động tắt Chỉnh sửa 2D nếu chuyển sang tệp chỉ xem (*_Rebuild.CNC) hoặc không có tấm chọn
  useEffect(() => {
    if (!selectedSheet || selectedSheet.isRebuiltFile) {
      setIsEdit2DMode(false);
      setEdit2DDraft(null);
      setPendingEditExitAction(null);
    }
  }, [selectedSheet]);

  // Điều hướng phím mũi tên Danh sách tấm (↓/→ tấm kế, ↑/← tấm trước)
  // Khi đang bật Chỉnh sửa 2D và có phôi đang chọn, nhường phím mũi tên cho đẩy tinh phôi
  useEffect(() => {
    if (
      isSettingsOpen ||
      confirmOverwriteOpen ||
      pendingEditExitAction ||
      isSaveBlocking ||
      sheetsWithValidation.length <= 1 ||
      (isEdit2DMode && selectedEditCount > 0)
    ) {
      return undefined;
    }
    const onKeyDown = (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const target = e.target;
      const tag = target?.tagName;
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        target?.isContentEditable
      ) {
        return;
      }

      const isNext = e.key === 'ArrowDown' || e.key === 'ArrowRight';
      const isPrev = e.key === 'ArrowUp' || e.key === 'ArrowLeft';
      if (!isNext && !isPrev) return;

      const curIdx = sheetsWithValidation.findIndex((s) => s.id === selectedId);
      if (curIdx === -1) return;

      const nextIdx = isNext
        ? Math.min(sheetsWithValidation.length - 1, curIdx + 1)
        : Math.max(0, curIdx - 1);
      if (nextIdx !== curIdx) {
        e.preventDefault();
        const nextSheetId = sheetsWithValidation[nextIdx].id;
        if (isDraftActive && hasUnsavedEdit2DChanges) {
          setPendingEditExitAction({ type: 'selectSheet', nextSheetId });
        } else {
          setIsEdit2DMode(false);
          setEdit2DDraft(null);
          setSelectedId(nextSheetId);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    isSettingsOpen,
    confirmOverwriteOpen,
    pendingEditExitAction,
    isSaveBlocking,
    sheetsWithValidation,
    selectedId,
    isEdit2DMode,
    selectedEditCount,
    isDraftActive,
    hasUnsavedEdit2DChanges,
  ]);

  const activeConfig = useMemo(() => {
    if (!selectedSheet) {
      return {
        selectedMode: OPTIMIZE_MODES.OPTIMAL,
        safeCutEnabled: params.safeCutEnabled,
        holeCutMode: params.holeCutMode,
        bridgeCutEnabled: params.bridgeCutEnabled,
        microJointEnabled: false,
        remnantMode: params.remnantMode,
        autoPilotStatus: null,
        autoPilotSummary: null,
      };
    }
    return (
      sheetConfigsById[selectedSheet.id] ??
      createInitialSheetConfig(params, selectedSheet.validation, {
        alreadyOptimized: Boolean(selectedSheet.isRebuiltFile || selectedSheet.alreadyOptimized),
      })
    );
  }, [selectedSheet, sheetConfigsById, params]);

  const currentSheetOverrides = useMemo(
    () => (selectedSheet ? microJointOverridesBySheet[selectedSheet.id] ?? EMPTY_OBJ : EMPTY_OBJ),
    [selectedSheet, microJointOverridesBySheet],
  );

  const currentBridgeOverrides = useMemo(
    () => (selectedSheet ? bridgeCutOverridesBySheet[selectedSheet.id] ?? EMPTY_OBJ : EMPTY_OBJ),
    [selectedSheet, bridgeCutOverridesBySheet],
  );

  const currentCustomStarts = useMemo(
    () => (selectedSheet ? customStartPointsBySheet[selectedSheet.id] ?? EMPTY_OBJ : EMPTY_OBJ),
    [selectedSheet, customStartPointsBySheet],
  );

  const currentCustomRemnantRects = useMemo(
    () => (selectedSheet ? customRemnantRectsBySheet[selectedSheet.id] ?? null : null),
    [selectedSheet, customRemnantRectsBySheet],
  );

  const currentEditHistory = useMemo(
    () => (selectedSheet ? editHistoryBySheet[selectedSheet.id] ?? EMPTY_EDIT_HISTORY : EMPTY_EDIT_HISTORY),
    [selectedSheet, editHistoryBySheet],
  );

  const adjustedResult = useMemo(() => {
    if (!selectedSheet) return null;
    const cache = sheetCacheRef.current;
    let bucket = cache.get(selectedSheet.id);
    const adjKey = buildAdjustedCacheKey(params);
    if (bucket && bucket.adjParsed === selectedSheet.parsed && bucket.adjKey === adjKey && bucket.adjusted) {
      return bucket.adjusted;
    }
    const res = adjustRipCut(selectedSheet.parsed, {
      actualSheetWidthMm: params.actualSheetWidthMm,
      edgeSeekOffsetY: params.edgeSeekOffsetY,
      overcutMm: params.overcutMm,
      clampYToZero: params.clampYToZero,
    });
    if (!bucket) {
      bucket = {};
      cache.set(selectedSheet.id, bucket);
    }
    bucket.adjParsed = selectedSheet.parsed;
    bucket.adjKey = adjKey;
    bucket.adjusted = res;
    return res;
  }, [
    selectedSheet,
    params.actualSheetWidthMm,
    params.edgeSeekOffsetY,
    params.overcutMm,
    params.clampYToZero,
  ]);

  const activeMicroJointIds = useMemo(() => {
    if (!selectedSheet) return new Set();
    return resolveActiveMicroJointIds(selectedSheet.validation, {
      microJointEnabled: activeConfig.microJointEnabled,
      smallPartMaxXMm: params.smallPartMaxXMm,
      smallPartBothMaxMm: params.smallPartBothLtMm,
      microJointOverrides: currentSheetOverrides,
    });
  }, [
    selectedSheet,
    activeConfig.microJointEnabled,
    params.smallPartMaxXMm,
    params.smallPartBothLtMm,
    currentSheetOverrides,
  ]);

  const activeBridgePartIds = useMemo(() => {
    if (!selectedSheet) return new Set();
    return resolveActiveBridgePartIds(selectedSheet.validation, {
      bridgeCutEnabled: activeConfig.bridgeCutEnabled,
      bridgeCutOverrides: currentBridgeOverrides,
    });
  }, [selectedSheet, activeConfig.bridgeCutEnabled, currentBridgeOverrides]);

  // Tính Tầng 1 Tôn thừa duy nhất 1 lần theo từng tấm & lưu đệm trong sheetCacheRef để chuyển tấm tức thì
  const tier1RemnantPlan = useMemo(() => {
    if (!adjustedResult || !selectedSheet || selectedSheet.isRebuiltFile) return null;
    const cache = sheetCacheRef.current;
    let bucket = cache.get(selectedSheet.id);
    const tier1Key = buildTier1CacheKey(params, activeConfig.remnantMode, false);
    if (
      bucket &&
      bucket.tier1Program === adjustedResult.program &&
      bucket.tier1CustomRects === currentCustomRemnantRects &&
      bucket.tier1Key === tier1Key &&
      bucket.tier1 !== undefined
    ) {
      return bucket.tier1;
    }
    const plan = computeTier1RemnantPlan(
      adjustedResult.program,
      buildRemnantOptions(params, activeConfig.remnantMode, currentCustomRemnantRects),
    );
    if (!bucket) {
      bucket = {};
      cache.set(selectedSheet.id, bucket);
    }
    bucket.tier1Program = adjustedResult.program;
    bucket.tier1CustomRects = currentCustomRemnantRects;
    bucket.tier1Key = tier1Key;
    bucket.tier1 = plan;
    return plan;
  }, [
    adjustedResult,
    selectedSheet,
    activeConfig.remnantMode,
    params,
    currentCustomRemnantRects,
  ]);

  const comparison = useMemo(() => {
    if (!adjustedResult || !selectedSheet) return null;
    const cache = sheetCacheRef.current;
    let bucket = cache.get(selectedSheet.id);
    if (!bucket) {
      bucket = {};
      cache.set(selectedSheet.id, bucket);
    }

    if (selectedSheet.isRebuiltFile) {
      if (bucket.rebuiltCmpParsed === selectedSheet.parsed && bucket.rebuiltComparison) {
        return bucket.rebuiltComparison;
      }
      const rebuiltMetrics = computeProgramMetrics(selectedSheet.parsed);
      const originalPlan = {
        program: selectedSheet.parsed,
        baseProgram: selectedSheet.parsed,
        metrics: rebuiltMetrics,
        baseMetrics: rebuiltMetrics,
        fullMetrics: rebuiltMetrics,
        remnantTravelMetrics: null,
        microJoints: EMPTY_ARRAY,
        bridges: EMPTY_ARRAY,
        remnantPlan: null,
        activeMicroJointPartIds: EMPTY_ARRAY,
      };
      const res = {
        original: originalPlan,
        optimized: originalPlan,
        modes: { [OPTIMIZE_MODES.OPTIMAL]: originalPlan },
        comparisonRows: [
          {
            id: 'original',
            shortLabel: 'Đã tối ưu',
            label: 'Tệp đã tối ưu (chế độ chỉ xem mô phỏng)',
            metrics: rebuiltMetrics,
            baseMetrics: rebuiltMetrics,
            rapidReductionPercent: 0,
            totalReductionPercent: 0,
            totalDiffPercent: 0,
            microJointCount: 0,
            bridgeCount: 0,
          },
        ],
        remnantPlan: null,
      };
      bucket.rebuiltCmpParsed = selectedSheet.parsed;
      bucket.rebuiltComparison = res;
      return res;
    }

    const cmpKey = buildComparisonCacheKey(params, activeConfig);
    if (
      bucket.cmpProgram === adjustedResult.program &&
      bucket.cmpTier1 === tier1RemnantPlan &&
      bucket.cmpKey === cmpKey &&
      bucket.cmpMj === currentSheetOverrides &&
      bucket.cmpBr === currentBridgeOverrides &&
      bucket.cmpStarts === currentCustomStarts &&
      bucket.cmpCustomRects === currentCustomRemnantRects &&
      bucket.comparison
    ) {
      return bucket.comparison;
    }

    const res = compareCuttingModes(adjustedResult.program, {
      safeCutEnabled: activeConfig.safeCutEnabled,
      holeCutMode: activeConfig.holeCutMode,
      splitHalfMinSavingPerPierceMm: params.splitHalfMinSavingPerPierceMm,
      microJointEnabled: activeConfig.microJointEnabled,
      microJointMm: params.microJointMm,
      smallPartMaxXMm: params.smallPartMaxXMm,
      smallPartBothMaxMm: params.smallPartBothLtMm,
      microJointOverrides: currentSheetOverrides,
      bridgeCutEnabled: activeConfig.bridgeCutEnabled,
      bridgeCutOverrides: currentBridgeOverrides,
      bridgeMaxDistanceMm: params.bridgeMaxDistanceMm,
      skeletonBridgeMaxDistanceMm: params.skeletonBridgeMaxDistanceMm,
      customStartPoints: currentCustomStarts,
      tier1Plan: tier1RemnantPlan,
      ...buildPathRemnantParams(params, activeConfig.remnantMode, currentCustomRemnantRects),
    });
    bucket.cmpProgram = adjustedResult.program;
    bucket.cmpTier1 = tier1RemnantPlan;
    bucket.cmpKey = cmpKey;
    bucket.cmpMj = currentSheetOverrides;
    bucket.cmpBr = currentBridgeOverrides;
    bucket.cmpStarts = currentCustomStarts;
    bucket.cmpCustomRects = currentCustomRemnantRects;
    bucket.comparison = res;
    return res;
  }, [
    adjustedResult,
    selectedSheet,
    activeConfig.safeCutEnabled,
    activeConfig.holeCutMode,
    activeConfig.microJointEnabled,
    activeConfig.bridgeCutEnabled,
    activeConfig.remnantMode,
    params,
    currentSheetOverrides,
    currentBridgeOverrides,
    currentCustomStarts,
    currentCustomRemnantRects,
    tier1RemnantPlan,
  ]);

  const selectedLiveGapCount =
    selectedSheet && !selectedSheet.isRebuiltFile
      ? comparison?.optimized?.microJoints?.length ?? null
      : null;
  const selectedLiveBridgeCount =
    selectedSheet && !selectedSheet.isRebuiltFile
      ? comparison?.optimized?.bridges?.length ?? null
      : null;

  // Đồng bộ số phôi bật Gap & số mạch Bridge thực tế của tấm đang xem vào sheetConfigsById
  // Chỉ cập nhật khi giá trị số thực sự đổi (chuyển tấm từ cache trả về prev -> 0 re-render thừa)
  useEffect(() => {
    const sheetId = selectedSheet?.id;
    if (!sheetId || selectedSheet?.isRebuiltFile) return;
    if (selectedLiveGapCount === null || selectedLiveBridgeCount === null) return;
    setSheetConfigsById((prev) => {
      const cur = prev[sheetId];
      if (!cur) return prev;
      if (cur.gapCount === selectedLiveGapCount && cur.bridgeCount === selectedLiveBridgeCount) {
        return prev;
      }
      return {
        ...prev,
        [sheetId]: {
          ...cur,
          gapCount: selectedLiveGapCount,
          bridgeCount: selectedLiveBridgeCount,
        },
      };
    });
  }, [selectedSheet?.id, selectedSheet?.isRebuiltFile, selectedLiveGapCount, selectedLiveBridgeCount]);

  const activePlan = useMemo(() => {
    if (!comparison) return null;
    if (selectedSheet?.isRebuiltFile) {
      return comparison.original;
    }
    if (activeConfig.selectedMode === OPTIMIZE_MODES.OPTIMAL) {
      return comparison.optimized;
    }
    return comparison.original;
  }, [comparison, selectedSheet?.isRebuiltFile, activeConfig.selectedMode]);

  const effectiveRemnantPlan = useMemo(
    () =>
      selectedSheet?.isRebuiltFile
        ? null
        : activePlan?.remnantPlan ?? comparison?.remnantPlan ?? null,
    [selectedSheet?.isRebuiltFile, activePlan, comparison],
  );

  // Dữ liệu bản nháp 60 FPS cho chế độ Chỉnh sửa 2D
  const draftValidation = useMemo(() => {
    if (!isDraftActive || !edit2DDraft?.parsed) return null;
    const allowFixedYOverflow = Boolean(
      !selectedSheet?.isRebuiltFile && selectedSheet?.yAutoFix?.originalOverflow,
    );
    return validateSheet(
      edit2DDraft.parsed,
      buildSheetValidationOptions(params, { allowFixedYOverflow }),
    );
  }, [
    isDraftActive,
    edit2DDraft?.parsed,
    selectedSheet?.isRebuiltFile,
    selectedSheet?.yAutoFix,
    params.maxY,
    params.actualSheetWidthMm,
    params.edgeSeekOffsetY,
    params.overcutMm,
    params.clampYToZero,
  ]);

  const draftAdjustedResult = useMemo(() => {
    if (!isDraftActive || !edit2DDraft?.parsed) return null;
    return adjustRipCut(edit2DDraft.parsed, {
      actualSheetWidthMm: params.actualSheetWidthMm,
      edgeSeekOffsetY: params.edgeSeekOffsetY,
      overcutMm: params.overcutMm,
      clampYToZero: params.clampYToZero,
    });
  }, [
    isDraftActive,
    edit2DDraft?.parsed,
    params.actualSheetWidthMm,
    params.edgeSeekOffsetY,
    params.overcutMm,
    params.clampYToZero,
  ]);

  // Tính bất đồng bộ (rAF + debounce 120 ms) lớp tham chiếu Tôn thừa & Xẻ khung sau khi thả chuột
  // để không đóng băng luồng chính lúc đang chỉnh sửa 2D liên tục
  useEffect(() => {
    if (
      !isDraftActive ||
      !showDraftRemnantRef ||
      !draftAdjustedResult ||
      activeConfig.remnantMode === REMNANT_MODES.OFF
    ) {
      setAsyncDraftRemnant((prev) => (prev.plan === null && prev.program === null ? prev : { program: null, plan: null }));
      return undefined;
    }

    if (!hasUnsavedEdit2DChanges && effectiveRemnantPlan) {
      setAsyncDraftRemnant((prev) =>
        prev.program === draftAdjustedResult.program && prev.plan === effectiveRemnantPlan
          ? prev
          : { program: draftAdjustedResult.program, plan: effectiveRemnantPlan },
      );
      return undefined;
    }

    let cancelled = false;
    let rafId = 0;
    let timerId = 0;
    let idleId = 0;
    const targetProgram = draftAdjustedResult.program;
    const targetRemnantMode = activeConfig.remnantMode;

    const runCompute = () => {
      if (cancelled) return;
      const computed = computeRemnantPlan(
        targetProgram,
        buildRemnantOptions(params, targetRemnantMode, null),
      );
      if (!cancelled) {
        setAsyncDraftRemnant({ program: targetProgram, plan: computed });
      }
    };

    rafId = window.requestAnimationFrame(() => {
      if (cancelled) return;
      timerId = window.setTimeout(() => {
        if (cancelled) return;
        if (typeof window.requestIdleCallback === 'function') {
          idleId = window.requestIdleCallback(runCompute, { timeout: 180 });
        } else {
          runCompute();
        }
      }, 120);
    });

    return () => {
      cancelled = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      if (timerId) window.clearTimeout(timerId);
      if (idleId && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId);
      }
    };
  }, [
    isDraftActive,
    showDraftRemnantRef,
    draftAdjustedResult,
    activeConfig.remnantMode,
    hasUnsavedEdit2DChanges,
    effectiveRemnantPlan,
    params,
  ]);

  const draftRemnantPlan = useMemo(() => {
    if (!isDraftActive || !showDraftRemnantRef || !draftAdjustedResult) return null;
    if (activeConfig.remnantMode === REMNANT_MODES.OFF) return null;
    if (!hasUnsavedEdit2DChanges && effectiveRemnantPlan) {
      return effectiveRemnantPlan;
    }
    return asyncDraftRemnant.plan;
  }, [
    isDraftActive,
    showDraftRemnantRef,
    draftAdjustedResult,
    activeConfig.remnantMode,
    hasUnsavedEdit2DChanges,
    effectiveRemnantPlan,
    asyncDraftRemnant.plan,
  ]);

  const canvasSheet = useMemo(() => {
    if (!isDraftActive || !selectedSheet || !draftValidation) return selectedSheet;
    const baseRef = selectedSheet.baseParsed ?? selectedSheet.originalParsed;
    return {
      ...selectedSheet,
      parsed: edit2DDraft.parsed,
      validation: draftValidation,
      yOverflowStatus: evaluateSheetYOverflowStatus(
        {
          isRebuiltFile: selectedSheet.isRebuiltFile,
          validation: draftValidation,
          yAutoFix: selectedSheet.yAutoFix,
        },
        { maxY: params.maxY },
      ),
      hasGeometryEdits: hasProgramGeometryChanged(baseRef, edit2DDraft.parsed),
    };
  }, [isDraftActive, selectedSheet, edit2DDraft, draftValidation, params.maxY]);

  const canvasValidation = isDraftActive ? draftValidation : selectedSheet?.validation ?? null;
  const canvasRipCutInfo = isDraftActive
    ? draftAdjustedResult?.ripCutInfo ?? null
    : adjustedResult?.ripCutInfo ?? null;
  const canvasRemnantPlan = isDraftActive
    ? showDraftRemnantRef
      ? draftRemnantPlan
      : null
    : effectiveRemnantPlan;

  const canvasActiveMicroJointIds = useMemo(() => {
    if (!isDraftActive || !draftValidation) return activeMicroJointIds;
    return resolveActiveMicroJointIds(draftValidation, {
      microJointEnabled: activeConfig.microJointEnabled,
      smallPartMaxXMm: params.smallPartMaxXMm,
      smallPartBothMaxMm: params.smallPartBothLtMm,
      microJointOverrides: currentSheetOverrides,
    });
  }, [
    isDraftActive,
    draftValidation,
    activeMicroJointIds,
    activeConfig.microJointEnabled,
    params.smallPartMaxXMm,
    params.smallPartBothLtMm,
    currentSheetOverrides,
  ]);

  const canvasActiveBridgePartIds = useMemo(() => {
    if (!isDraftActive || !draftValidation) return activeBridgePartIds;
    return resolveActiveBridgePartIds(draftValidation, {
      bridgeCutEnabled: activeConfig.bridgeCutEnabled,
      bridgeCutOverrides: currentBridgeOverrides,
    });
  }, [
    isDraftActive,
    draftValidation,
    activeBridgePartIds,
    activeConfig.bridgeCutEnabled,
    currentBridgeOverrides,
  ]);

  const activeEditHistory = isDraftActive ? edit2DDraft.history : currentEditHistory;

  const activeModeLabel = useMemo(() => {
    if (!comparison) return null;
    if (selectedSheet?.isRebuiltFile) return 'Đã tối ưu (chỉ xem)';
    return activeConfig.selectedMode === OPTIMIZE_MODES.OPTIMAL ? 'Tối Ưu' : 'Tệp gốc';
  }, [comparison, selectedSheet?.isRebuiltFile, activeConfig.selectedMode]);

  const exportCtx = useMemo(
    () => ({
      params,
      hasManualRipCutEdit,
      sheetConfigsById,
      microJointOverridesBySheet,
      bridgeCutOverridesBySheet,
      customStartPointsBySheet,
      customRemnantRectsBySheet,
      sheetCache: sheetCacheRef.current,
    }),
    [
      params,
      hasManualRipCutEdit,
      sheetConfigsById,
      microJointOverridesBySheet,
      bridgeCutOverridesBySheet,
      customStartPointsBySheet,
      customRemnantRectsBySheet,
    ],
  );

  // Tái sử dụng kết quả đã tính trong comparison & adjustedResult (tuyệt đối không chạy trùng optimizeCuttingPath khi đổi tấm)
  const selectedExportState = useMemo(() => {
    if (!selectedSheet || !adjustedResult || !comparison) return null;
    const originalCnc = getCachedSeYoungCnc(selectedSheet.originalParsed ?? selectedSheet.parsed);
    if (selectedSheet.isRebuiltFile) {
      return {
        finalProgram: selectedSheet.parsed,
        outputCnc: originalCnc,
        hasChanges: false,
        resolvedConfig: activeConfig,
      };
    }

    const sheetMode = activeConfig.selectedMode ?? OPTIMIZE_MODES.OPTIMAL;
    const sheetRemnantMode = activeConfig.remnantMode ?? params.remnantMode;

    if (sheetMode === OPTIMIZE_MODES.OPTIMAL) {
      const finalProgram = comparison.optimized.program;
      const outputCnc = getCachedSeYoungCnc(finalProgram);
      return {
        finalProgram,
        outputCnc,
        hasChanges: outputCnc !== originalCnc,
        resolvedConfig: activeConfig,
      };
    }

    const ripDiffersFromOriginal = Boolean(
      adjustedResult.ripCutInfo &&
        (Math.abs(adjustedResult.ripCutInfo.adjustedStartY - adjustedResult.ripCutInfo.originalStartY) > 0.05 ||
          Math.abs(adjustedResult.ripCutInfo.adjustedEndY - adjustedResult.ripCutInfo.originalEndY) > 0.05),
    );

    if (sheetRemnantMode === REMNANT_MODES.OFF) {
      const finalProgram =
        hasManualRipCutEdit && ripDiffersFromOriginal
          ? adjustedResult.program
          : selectedSheet.parsed;
      const outputCnc = getCachedSeYoungCnc(finalProgram);
      return {
        finalProgram,
        outputCnc,
        hasChanges: outputCnc !== originalCnc,
        resolvedConfig: activeConfig,
      };
    }

    // Nhánh Tệp gốc + có Tôn thừa: lưu đệm riêng theo sheet để chuyển tấm không tính lại
    const cache = sheetCacheRef.current;
    let bucket = cache.get(selectedSheet.id);
    if (!bucket) {
      bucket = {};
      cache.set(selectedSheet.id, bucket);
    }
    const origRemKey = `${sheetRemnantMode}|${hasManualRipCutEdit ? 1 : 0}|${params.maxY}`;
    if (
      bucket.origExpProgram === adjustedResult.program &&
      bucket.origExpRemnant === comparison.original?.remnantPlan &&
      bucket.origExpCustomRects === currentCustomRemnantRects &&
      bucket.origExpKey === origRemKey &&
      bucket.origExpState
    ) {
      return bucket.origExpState;
    }

    const sheetRemnantPlan =
      comparison.original?.remnantPlan ??
      computeRemnantPlan(
        adjustedResult.program,
        buildRemnantOptions(params, sheetRemnantMode, currentCustomRemnantRects),
      );
    let finalProgram = adjustedResult.program;
    if (sheetRemnantPlan?.cutContours?.length > 0) {
      const val = validateSheet(adjustedResult.program, buildSheetValidationOptions(params));
      const body = val.classifiedContours
        .filter((c) => c.role !== 'rip_cut')
        .map((c) => ({
          ...c.contour,
          partId: c.id,
          partMinX: c.bounds.minX,
          role: c.role,
        }));
      const scheduled = scheduleSynchronizedCycle(
        body,
        val.ripCut,
        sheetRemnantPlan,
        params.maxY,
      ).map((c, idx) => ({ ...c, id: idx + 1 }));
      finalProgram = { ...adjustedResult.program, contours: scheduled };
    }
    const outputCnc = getCachedSeYoungCnc(finalProgram);
    const state = {
      finalProgram,
      outputCnc,
      hasChanges: outputCnc !== originalCnc,
      resolvedConfig: activeConfig,
    };
    bucket.origExpProgram = adjustedResult.program;
    bucket.origExpRemnant = comparison.original?.remnantPlan;
    bucket.origExpCustomRects = currentCustomRemnantRects;
    bucket.origExpKey = origRemKey;
    bucket.origExpState = state;
    return state;
  }, [
    selectedSheet,
    adjustedResult,
    comparison,
    activeConfig,
    hasManualRipCutEdit,
    params,
    currentCustomRemnantRects,
  ]);

  const canDownloadSingle = Boolean(selectedExportState?.hasChanges);

  const canDownloadBatch = useMemo(() => {
    if (!sheetsWithValidation?.length) return false;
    if (selectedExportState?.hasChanges) return true;
    for (const s of sheetsWithValidation) {
      if (s.id === selectedSheet?.id) continue;
      if (s.isRebuiltFile) continue;
      const cfg = sheetConfigsById?.[s.id];
      const mode = cfg?.selectedMode ?? OPTIMIZE_MODES.OPTIMAL;
      if (mode === OPTIMIZE_MODES.OPTIMAL) return true;
    }
    return computeCanDownloadBatch(
      sheetsWithValidation,
      selectedSheet,
      selectedExportState,
      exportCtx,
    );
  }, [sheetsWithValidation, selectedSheet, selectedExportState, sheetConfigsById, exportCtx]);

  const handleUpdateActiveSheetConfig = (patch) => {
    if (!selectedSheet || selectedSheet.isRebuiltFile) return;
    setSheetConfigsById((prev) => {
      const cur =
        prev[selectedSheet.id] ??
        createInitialSheetConfig(params, selectedSheet.validation);
      return {
        ...prev,
        [selectedSheet.id]: {
          ...cur,
          ...patch,
          autoPilotStatus: 'manual',
        },
      };
    });
  };

  const commitGeometryChange = (
    nextProgram,
    label,
    { affectedPartIds = [], deletedContourIds = [] } = {},
  ) => {
    if (!selectedSheet || selectedSheet.isRebuiltFile || !nextProgram) return;
    const sheetId = selectedSheet.id;
    const prevProgramSnapshot = cloneProgram(selectedSheet.parsed);

    setEditHistoryBySheet((prev) => {
      const cur = prev[sheetId] ?? { past: [], future: [] };
      const nextPast = [...cur.past, { program: prevProgramSnapshot, label }];
      return {
        ...prev,
        [sheetId]: {
          past: nextPast.length > 50 ? nextPast.slice(nextPast.length - 50) : nextPast,
          future: [],
        },
      };
    });

    setRawSheets((prev) =>
      prev.map((s) => (s.id === sheetId ? { ...s, parsed: nextProgram } : s)),
    );

    // Dọn customStartPoints của các phôi bị dời/xoay/xóa để bộ tối ưu chọn lại điểm mở tối ưu theo vị trí mới
    const idsToClearStarts = new Set([...affectedPartIds, ...deletedContourIds]);
    if (idsToClearStarts.size > 0) {
      setCustomStartPointsBySheet((prev) => {
        const sheetStarts = prev[sheetId];
        if (!sheetStarts) return prev;
        let changed = false;
        const nextStarts = { ...sheetStarts };
        for (const id of idsToClearStarts) {
          if (Object.prototype.hasOwnProperty.call(nextStarts, id)) {
            delete nextStarts[id];
            changed = true;
          }
        }
        return changed ? { ...prev, [sheetId]: nextStarts } : prev;
      });
    }

    // Dọn customRemnantRects kéo tay để tôn thừa tự tính sạch theo bố trí phôi mới
    setCustomRemnantRectsBySheet((prev) => {
      if (!prev[sheetId]) return prev;
      const copy = { ...prev };
      delete copy[sheetId];
      return copy;
    });

    // Dọn override Gap / Nối cầu cho các contour đã bị xóa
    if (deletedContourIds.length > 0) {
      const removeDeletedKeys = (setter) => {
        setter((prev) => {
          const map = prev[sheetId];
          if (!map) return prev;
          let changed = false;
          const copy = { ...map };
          for (const id of deletedContourIds) {
            if (Object.prototype.hasOwnProperty.call(copy, id)) {
              delete copy[id];
              changed = true;
            }
          }
          return changed ? { ...prev, [sheetId]: copy } : prev;
        });
      };
      removeDeletedKeys(setMicroJointOverridesBySheet);
      removeDeletedKeys(setBridgeCutOverridesBySheet);
    }

    handleUpdateActiveSheetConfig({});
  };

  const applyDraftGeometryChange = (
    nextProgram,
    label,
    { affectedPartIds = [], deletedContourIds = [] } = {},
  ) => {
    if (!nextProgram) return;
    setEdit2DDraft((prev) => {
      if (!prev) return prev;
      const prevSnapshot = cloneProgram(prev.parsed);
      const nextPast = [...prev.history.past, { program: prevSnapshot, label }];
      const mergedAffected = Array.from(
        new Set([...(prev.affectedPartIds || []), ...affectedPartIds]),
      );
      const mergedDeleted = Array.from(
        new Set([...(prev.deletedContourIds || []), ...deletedContourIds]),
      );
      return {
        ...prev,
        parsed: nextProgram,
        history: {
          past: nextPast.length > 50 ? nextPast.slice(nextPast.length - 50) : nextPast,
          future: [],
        },
        affectedPartIds: mergedAffected,
        deletedContourIds: mergedDeleted,
      };
    });
  };

  const handleToggleEdit2DMode = (nextActive) => {
    if (!selectedSheet || selectedSheet.isRebuiltFile) return;
    if (nextActive) {
      setEdit2DDraft({
        sheetId: selectedSheet.id,
        parsed: cloneProgram(selectedSheet.parsed),
        history: { past: [], future: [] },
        affectedPartIds: [],
        deletedContourIds: [],
      });
      setPendingEditExitAction(null);
      setIsEdit2DMode(true);
      return;
    }
    if (isDraftActive && hasUnsavedEdit2DChanges) {
      setPendingEditExitAction({ type: 'exit' });
      return;
    }
    setIsEdit2DMode(false);
    setEdit2DDraft(null);
    setPendingEditExitAction(null);
  };

  const handleSelectSheetSafe = (nextSheetId) => {
    if (nextSheetId === selectedId) return;
    if (isDraftActive && hasUnsavedEdit2DChanges) {
      setPendingEditExitAction({ type: 'selectSheet', nextSheetId });
      return;
    }
    setIsEdit2DMode(false);
    setEdit2DDraft(null);
    setPendingEditExitAction(null);
    setSelectedId(nextSheetId);
  };

  const handleSaveEdit2DDraft = ({ nextSheetId = null } = {}) => {
    if (isDraftActive && selectedSheet && hasUnsavedEdit2DChanges) {
      commitGeometryChange(cloneProgram(edit2DDraft.parsed), 'Lưu chỉnh sửa 2D', {
        affectedPartIds: edit2DDraft.affectedPartIds || [],
        deletedContourIds: edit2DDraft.deletedContourIds || [],
      });
      setNoticeMsg(`Đã lưu chỉnh sửa 2D cho "${selectedSheet.name}" và tính lại đường cắt.`);
    }
    setEdit2DDraft(null);
    setPendingEditExitAction(null);
    setIsEdit2DMode(false);
    if (nextSheetId) {
      setSelectedId(nextSheetId);
    }
  };

  const handleDiscardEdit2DDraft = ({ nextSheetId = null } = {}) => {
    setEdit2DDraft(null);
    setPendingEditExitAction(null);
    setIsEdit2DMode(false);
    if (nextSheetId) {
      setSelectedId(nextSheetId);
    }
  };

  const executeClearAllSheets = () => {
    sheetCacheRef.current.clear();
    setRawSheets([]);
    setSelectedId(null);
    setSheetConfigsById({});
    setMicroJointOverridesBySheet({});
    setBridgeCutOverridesBySheet({});
    setCustomStartPointsBySheet({});
    setCustomRemnantRectsBySheet({});
    setEditHistoryBySheet({});
    setIsEdit2DMode(false);
    setEdit2DDraft(null);
    setPendingEditExitAction(null);
    setSelectedEditCount(0);
    setEditBlockedNotice(null);
    setActiveDirHandle(null);
    setActiveDirectoryName('');
    setActiveDirIsRootLoose(false);
    setSkippedRebuiltCount(0);
    setConfirmOverwriteOpen(false);
    setIsDirMenuOpen(false);
    setErrorMsg(null);
    setListResetNonce((n) => n + 1);
    setNoticeMsg('Đã xóa danh sách tấm. Sẵn sàng nạp lô mới.');
  };

  const handleRequestClearAllSheets = () => {
    if (rawSheets.length === 0) return;
    if (isDraftActive && hasUnsavedEdit2DChanges) {
      setPendingEditExitAction({ type: 'clearAll' });
      return;
    }
    executeClearAllSheets();
  };

  useEffect(() => {
    setEditBlockedNotice(null);
  }, [selectedId, isEdit2DMode]);

  useEffect(() => {
    if (!editBlockedNotice) return undefined;
    const t = window.setTimeout(() => setEditBlockedNotice(null), 4200);
    return () => window.clearTimeout(t);
  }, [editBlockedNotice]);

  const handleTranslateSelection = (selectedIds, dx, dy, options = {}) => {
    if (!selectedSheet || selectedSheet.isRebuiltFile) return;
    const workingParsed = isDraftActive ? edit2DDraft.parsed : selectedSheet.parsed;
    const workingValidation = isDraftActive ? draftValidation : selectedSheet.validation;
    if (!workingParsed || !workingValidation) return;

    const subtreeIds = collectSubtreeContourIds(workingValidation, selectedIds);
    if (subtreeIds.size === 0) return;

    const edit2DMaxY = resolveEdit2DMaxY(params.maxY, selectedSheet?.yAutoFix);
    const collisionCtx =
      options.collisionContext ??
      buildCollisionContext(workingValidation, subtreeIds, {
        maxY: edit2DMaxY,
        maxX: CNC_GUARDRAILS.DEFAULT_MAX_X_MM,
        minGapMm: DEFAULT_MIN_PART_GAP_MM,
        autoShiftRipCut,
      });

    let effDx = dx;
    let effDy = dy;

    if (options.fromKeyboard) {
      const constrained = resolveConstrainedTranslation(
        collisionCtx,
        { x: 0, y: 0 },
        { x: dx, y: dy },
      );
      effDx = constrained.appliedDelta.x;
      effDy = constrained.appliedDelta.y;
      if (Math.abs(effDx) < 0.05 && Math.abs(effDy) < 0.05) {
        const reason =
          constrained.violation?.issues?.[0]?.message ||
          `Vi phạm khe hở ${DEFAULT_MIN_PART_GAP_MM.toFixed(1)} mm hoặc vượt khổ tôn.`;
        setEditBlockedNotice(`Không thể dịch chuyển: ${reason}`);
        return;
      }
      if (constrained.isBlocked) {
        const reason =
          constrained.violation?.issues?.[0]?.message ||
          `Đã giữ khe tối thiểu ${DEFAULT_MIN_PART_GAP_MM.toFixed(1)} mm.`;
        setEditBlockedNotice(`Đã khựng sát giới hạn: ${reason}`);
      } else {
        setEditBlockedNotice(null);
      }
    } else {
      const check = checkDragCollisions(collisionCtx, effDx, effDy);
      if (check.hasViolation) {
        const reason =
          check.issues?.[0]?.message ||
          `Vi phạm khe hở ${DEFAULT_MIN_PART_GAP_MM.toFixed(1)} mm hoặc vượt khổ tôn.`;
        setEditBlockedNotice(`Không thể đặt phôi tại vị trí này: ${reason}`);
        return;
      }
      setEditBlockedNotice(null);
    }

    const res = translateProgramContours(
      workingParsed,
      workingValidation,
      selectedIds,
      effDx,
      effDy,
    );
    if (!res.movedContourIds.length) return;

    let finalProgram = res.program;
    if (autoShiftRipCut) {
      const ripShift = applyAutoShiftRipCutIfNeeded(
        finalProgram,
        workingValidation?.ripCut?.id ?? null,
      );
      finalProgram = ripShift.program;
    }

    if (isDraftActive) {
      applyDraftGeometryChange(finalProgram, 'Di chuyển chi tiết', {
        affectedPartIds: res.movedContourIds,
      });
    } else {
      commitGeometryChange(finalProgram, 'Di chuyển chi tiết', {
        affectedPartIds: res.movedContourIds,
      });
    }
  };

  const handleRotateSelection = (selectedIds, angleDeg, options = {}) => {
    if (!selectedSheet || selectedSheet.isRebuiltFile) return;
    const workingParsed = isDraftActive ? edit2DDraft.parsed : selectedSheet.parsed;
    const workingValidation = isDraftActive ? draftValidation : selectedSheet.validation;
    if (!workingParsed || !workingValidation) return;

    const subtreeIds = collectSubtreeContourIds(workingValidation, selectedIds);
    if (subtreeIds.size === 0) return;

    const pivot = options.pivot ?? computeSelectionPivot(workingParsed, subtreeIds);
    const edit2DMaxY = resolveEdit2DMaxY(params.maxY, selectedSheet?.yAutoFix);
    const collisionCtx =
      options.collisionContext ??
      buildCollisionContext(workingValidation, subtreeIds, {
        maxY: edit2DMaxY,
        maxX: CNC_GUARDRAILS.DEFAULT_MAX_X_MM,
        minGapMm: DEFAULT_MIN_PART_GAP_MM,
        autoShiftRipCut,
        pivot,
      });

    const rotCheck = checkRotateCollisions(collisionCtx, angleDeg, pivot);
    if (rotCheck.hasViolation) {
      const reason =
        rotCheck.issues?.[0]?.message ||
        `Vi phạm khe hở ${DEFAULT_MIN_PART_GAP_MM.toFixed(1)} mm hoặc vượt khổ tôn.`;
      setEditBlockedNotice(`Không thể xoay ${angleDeg}°: ${reason}`);
      return;
    }

    setEditBlockedNotice(null);
    const res = rotateProgramContours(
      workingParsed,
      workingValidation,
      selectedIds,
      angleDeg,
      { pivot },
    );
    if (!res.rotatedContourIds.length) return;

    let finalProgram = res.program;
    if (autoShiftRipCut) {
      const ripShift = applyAutoShiftRipCutIfNeeded(
        finalProgram,
        workingValidation?.ripCut?.id ?? null,
      );
      finalProgram = ripShift.program;
    }

    if (isDraftActive) {
      applyDraftGeometryChange(finalProgram, `Xoay ${angleDeg}°`, {
        affectedPartIds: res.rotatedContourIds,
      });
    } else {
      commitGeometryChange(finalProgram, `Xoay ${angleDeg}°`, {
        affectedPartIds: res.rotatedContourIds,
      });
    }
  };

  const handleDeleteSelection = (targetIds) => {
    if (!selectedSheet || selectedSheet.isRebuiltFile) return;
    const workingParsed = isDraftActive ? edit2DDraft.parsed : selectedSheet.parsed;
    const workingValidation = isDraftActive ? draftValidation : selectedSheet.validation;
    if (!workingParsed || !workingValidation) return;

    const res = deleteProgramContours(workingParsed, workingValidation, targetIds);
    if (!res.deletedContourIds.length) return;
    if (isDraftActive) {
      applyDraftGeometryChange(res.program, 'Xóa đối tượng', {
        deletedContourIds: res.deletedContourIds,
      });
    } else {
      commitGeometryChange(res.program, 'Xóa đối tượng', {
        deletedContourIds: res.deletedContourIds,
      });
    }
  };

  const handleDeleteAllStrayCuts = () => {
    if (!selectedSheet || selectedSheet.isRebuiltFile) return;
    const workingParsed = isDraftActive ? edit2DDraft.parsed : selectedSheet.parsed;
    const workingValidation = isDraftActive ? draftValidation : selectedSheet.validation;
    if (!workingParsed || !workingValidation) return;

    const strayIds = getDeletableCamductStrayIds(workingValidation);
    if (!strayIds.length) return;
    const res = deleteProgramContours(workingParsed, workingValidation, strayIds, {
      includeDescendants: false,
    });
    if (!res.deletedContourIds.length) return;
    if (isDraftActive) {
      applyDraftGeometryChange(res.program, 'Xóa nét cắt lạ CAMduct', {
        deletedContourIds: res.deletedContourIds,
      });
    } else {
      commitGeometryChange(res.program, 'Xóa nét cắt lạ CAMduct', {
        deletedContourIds: res.deletedContourIds,
      });
    }
  };

  const handleUpdateRipCutX = (newX) => {
    if (!selectedSheet || selectedSheet.isRebuiltFile) return;
    const workingParsed = isDraftActive ? edit2DDraft.parsed : selectedSheet.parsed;
    const workingValidation = isDraftActive ? draftValidation : selectedSheet.validation;
    if (!workingParsed || !workingValidation) return;

    const res = updateRipCutX(workingParsed, newX, {
      ripCutId: workingValidation?.ripCut?.id ?? null,
    });
    if (!res.updated) return;
    if (isDraftActive) {
      applyDraftGeometryChange(res.program, `Cập nhật cắt đứt X${res.x.toFixed(1)}`);
    } else {
      commitGeometryChange(res.program, `Cập nhật cắt đứt X${res.x.toFixed(1)}`);
    }
  };

  const handleUndoGeometry = () => {
    if (!selectedSheet || selectedSheet.isRebuiltFile) return;
    if (isDraftActive) {
      setEdit2DDraft((prev) => {
        if (!prev?.history?.past?.length) return prev;
        const prevEntry = prev.history.past[prev.history.past.length - 1];
        const currentSnapshot = cloneProgram(prev.parsed);
        return {
          ...prev,
          parsed: cloneProgram(prevEntry.program),
          history: {
            past: prev.history.past.slice(0, -1),
            future: [{ program: currentSnapshot, label: prevEntry.label }, ...prev.history.future],
          },
        };
      });
      return;
    }

    const sheetId = selectedSheet.id;
    const hist = editHistoryBySheet[sheetId];
    if (!hist?.past?.length) return;

    const prevEntry = hist.past[hist.past.length - 1];
    const currentSnapshot = cloneProgram(selectedSheet.parsed);

    setEditHistoryBySheet((prev) => {
      const cur = prev[sheetId];
      if (!cur?.past?.length) return prev;
      return {
        ...prev,
        [sheetId]: {
          past: cur.past.slice(0, -1),
          future: [{ program: currentSnapshot, label: prevEntry.label }, ...cur.future],
        },
      };
    });

    setRawSheets((prev) =>
      prev.map((s) => (s.id === sheetId ? { ...s, parsed: cloneProgram(prevEntry.program) } : s)),
    );
    setCustomRemnantRectsBySheet((prev) => {
      if (!prev[sheetId]) return prev;
      const copy = { ...prev };
      delete copy[sheetId];
      return copy;
    });
  };

  const handleRedoGeometry = () => {
    if (!selectedSheet || selectedSheet.isRebuiltFile) return;
    if (isDraftActive) {
      setEdit2DDraft((prev) => {
        if (!prev?.history?.future?.length) return prev;
        const nextEntry = prev.history.future[0];
        const currentSnapshot = cloneProgram(prev.parsed);
        return {
          ...prev,
          parsed: cloneProgram(nextEntry.program),
          history: {
            past: [...prev.history.past, { program: currentSnapshot, label: nextEntry.label }],
            future: prev.history.future.slice(1),
          },
        };
      });
      return;
    }

    const sheetId = selectedSheet.id;
    const hist = editHistoryBySheet[sheetId];
    if (!hist?.future?.length) return;

    const nextEntry = hist.future[0];
    const currentSnapshot = cloneProgram(selectedSheet.parsed);

    setEditHistoryBySheet((prev) => {
      const cur = prev[sheetId];
      if (!cur?.future?.length) return prev;
      return {
        ...prev,
        [sheetId]: {
          past: [...cur.past, { program: currentSnapshot, label: nextEntry.label }],
          future: cur.future.slice(1),
        },
      };
    });

    setRawSheets((prev) =>
      prev.map((s) => (s.id === sheetId ? { ...s, parsed: cloneProgram(nextEntry.program) } : s)),
    );
    setCustomRemnantRectsBySheet((prev) => {
      if (!prev[sheetId]) return prev;
      const copy = { ...prev };
      delete copy[sheetId];
      return copy;
    });
  };

  const handleResetGeometryToOriginal = () => {
    if (!selectedSheet || selectedSheet.isRebuiltFile) return;
    const resetTarget = selectedSheet.baseParsed ?? selectedSheet.originalParsed;
    if (!resetTarget) return;
    const workingParsed = isDraftActive ? edit2DDraft.parsed : selectedSheet.parsed;
    const workingValidation = isDraftActive ? draftValidation : selectedSheet.validation;
    if (!hasProgramGeometryChanged(resetTarget, workingParsed)) return;
    const allPartIds = (workingValidation?.parts || []).map((p) => p.id);
    if (isDraftActive) {
      applyDraftGeometryChange(cloneProgram(resetTarget), 'Khôi phục bố trí gốc', {
        affectedPartIds: allPartIds,
      });
    } else {
      commitGeometryChange(cloneProgram(resetTarget), 'Khôi phục bố trí gốc', {
        affectedPartIds: allPartIds,
      });
    }
  };

  // Phím tắt Hoàn tác (Ctrl+Z), Làm lại (Ctrl+Y / Ctrl+Shift+Z) & Lưu chỉnh sửa (Ctrl+S) trong chế độ Chỉnh sửa 2D
  useEffect(() => {
    if (
      !isEdit2DMode ||
      !selectedSheet ||
      selectedSheet.isRebuiltFile ||
      isSettingsOpen ||
      confirmOverwriteOpen ||
      pendingEditExitAction ||
      isSaveBlocking
    ) {
      return undefined;
    }
    const onUndoRedoKey = (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const target = e.target;
      const tag = target?.tagName;
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        target?.isContentEditable
      ) {
        return;
      }
      const key = e.key.toLowerCase();
      if (key === 'z' && !e.shiftKey) {
        e.preventDefault();
        latestHandlersRef.current?.handleUndoGeometry();
      } else if (key === 'y' || (key === 'z' && e.shiftKey)) {
        e.preventDefault();
        latestHandlersRef.current?.handleRedoGeometry();
      } else if (key === 's') {
        e.preventDefault();
        latestHandlersRef.current?.handleSaveEdit2DDraft();
      }
    };
    window.addEventListener('keydown', onUndoRedoKey);
    return () => window.removeEventListener('keydown', onUndoRedoKey);
  }, [
    isEdit2DMode,
    selectedSheet,
    isSettingsOpen,
    confirmOverwriteOpen,
    pendingEditExitAction,
    isSaveBlocking,
  ]);

  const handleTogglePartMicroJoint = (partId) => {
    if (!selectedSheet || selectedSheet.isRebuiltFile) return;
    const currentlyActive = activeMicroJointIds.has(partId);
    setMicroJointOverridesBySheet((prev) => ({
      ...prev,
      [selectedSheet.id]: {
        ...(prev[selectedSheet.id] ?? {}),
        [partId]: !currentlyActive,
      },
    }));
    handleUpdateActiveSheetConfig({});
  };

  const handleBatchSetMicroJoint = (partIds, enabled) => {
    if (!selectedSheet || selectedSheet.isRebuiltFile || !partIds?.length) return;
    setMicroJointOverridesBySheet((prev) => {
      const nextMap = { ...(prev[selectedSheet.id] ?? {}) };
      for (const id of partIds) {
        nextMap[id] = Boolean(enabled);
      }
      return {
        ...prev,
        [selectedSheet.id]: nextMap,
      };
    });
    handleUpdateActiveSheetConfig({});
  };

  const handleResetMicroJointOverrides = () => {
    if (!selectedSheet || selectedSheet.isRebuiltFile) return;
    setMicroJointOverridesBySheet((prev) => {
      const copy = { ...prev };
      delete copy[selectedSheet.id];
      return copy;
    });
  };

  const handleTogglePartBridgeCut = (partId) => {
    if (!selectedSheet || selectedSheet.isRebuiltFile) return;
    const currentlyActive = activeBridgePartIds.has(partId);
    setBridgeCutOverridesBySheet((prev) => ({
      ...prev,
      [selectedSheet.id]: {
        ...(prev[selectedSheet.id] ?? {}),
        [partId]: !currentlyActive,
      },
    }));
    handleUpdateActiveSheetConfig({});
  };

  const handleBatchSetBridgeCut = (partIds, enabled) => {
    if (!selectedSheet || selectedSheet.isRebuiltFile || !partIds?.length) return;
    setBridgeCutOverridesBySheet((prev) => {
      const nextMap = { ...(prev[selectedSheet.id] ?? {}) };
      for (const id of partIds) {
        nextMap[id] = Boolean(enabled);
      }
      return {
        ...prev,
        [selectedSheet.id]: nextMap,
      };
    });
    handleUpdateActiveSheetConfig({});
  };

  const handleResetBridgeCutOverrides = () => {
    if (!selectedSheet || selectedSheet.isRebuiltFile) return;
    setBridgeCutOverridesBySheet((prev) => {
      const copy = { ...prev };
      delete copy[selectedSheet.id];
      return copy;
    });
  };

  const handleSetPartStartPoint = (partId, point) => {
    if (!selectedSheet || selectedSheet.isRebuiltFile || !point) return;
    setCustomStartPointsBySheet((prev) => ({
      ...prev,
      [selectedSheet.id]: {
        ...(prev[selectedSheet.id] ?? {}),
        [partId]: { x: point.x, y: point.y },
      },
    }));
    handleUpdateActiveSheetConfig({});
  };

  const handleClearPartStartPoint = (partId) => {
    if (!selectedSheet || selectedSheet.isRebuiltFile) return;
    setCustomStartPointsBySheet((prev) => {
      const sheetStarts = prev[selectedSheet.id];
      if (!sheetStarts || !sheetStarts[partId]) return prev;
      const nextSheetStarts = { ...sheetStarts };
      delete nextSheetStarts[partId];
      return {
        ...prev,
        [selectedSheet.id]: nextSheetStarts,
      };
    });
  };

  const handleSelectRemnantMode = (modeId) => {
    if (selectedSheet) {
      if (selectedSheet.isRebuiltFile) return;
      handleUpdateActiveSheetConfig({ remnantMode: modeId });
      setCustomRemnantRectsBySheet((prev) => {
        if (!prev[selectedSheet.id]) return prev;
        const copy = { ...prev };
        delete copy[selectedSheet.id];
        return copy;
      });
    } else {
      setParams((prev) => ({ ...prev, remnantMode: modeId }));
    }
  };

  const handleUpdateCustomRemnantRects = (nextRects) => {
    if (!selectedSheet || selectedSheet.isRebuiltFile) return;
    setCustomRemnantRectsBySheet((prev) => ({
      ...prev,
      [selectedSheet.id]: nextRects,
    }));
    handleUpdateActiveSheetConfig({});
  };

  const handleResetCustomRemnantRects = () => {
    if (!selectedSheet || selectedSheet.isRebuiltFile) return;
    setCustomRemnantRectsBySheet((prev) => {
      if (!prev[selectedSheet.id]) return prev;
      const copy = { ...prev };
      delete copy[selectedSheet.id];
      return copy;
    });
  };

  const handleDownloadCnc = () => {
    if (!selectedSheet || isSaveBlocking) return;
    const isPending = sheetConfigsById[selectedSheet.id]?.autoPilotStatus === 'pending';
    const exportRes = isPending
      ? resolveSheetExportState(selectedSheet, exportCtx, {
          finishPendingAutoPilot: true,
          sheetCache: sheetCacheRef.current,
        })
      : selectedExportState;
    if (isPending && exportRes?.resolvedConfig) {
      setSheetConfigsById((prev) => ({
        ...prev,
        [selectedSheet.id]: exportRes.resolvedConfig,
      }));
    }
    if (!exportRes || !exportRes.hasChanges) return;
    exportCncFile(exportRes.outputCnc, buildRebuiltFilename(selectedSheet.name));
  };

  const handleDownloadBatchZip = async () => {
    if (!sheetsWithValidation.length || !canDownloadBatch || isExportingBatch || isSaveBlocking) {
      return;
    }
    const totalSheets = sheetsWithValidation.length;
    setIsExportingBatch(true);
    setErrorMsg(null);
    setSaveProgressModal({
      kind: 'zip',
      title: 'Đang đóng gói thư mục...',
      completed: 0,
      total: totalSheets,
      currentName: '',
    });
    try {
      await yieldForUiPaint();
      const resolvedUpdates = {};
      const entries = [];
      let lastYieldTime = performance.now();

      for (let i = 0; i < totalSheets; i += 1) {
        const sheetItem = sheetsWithValidation[i];
        const wasPending = sheetConfigsById[sheetItem.id]?.autoPilotStatus === 'pending';
        const res = resolveSheetExportState(sheetItem, exportCtx, {
          finishPendingAutoPilot: true,
          sheetCache: sheetCacheRef.current,
        });
        if (wasPending) {
          resolvedUpdates[sheetItem.id] = res.resolvedConfig;
        }
        entries.push({
          filename: buildRebuiltFilename(sheetItem.name),
          content: res.outputCnc,
        });
        if (wasPending && performance.now() - lastYieldTime > 40) {
          setSaveProgressModal((prev) =>
            prev ? { ...prev, currentName: sheetItem.name } : prev,
          );
          await yieldForUiPaint();
          lastYieldTime = performance.now();
        }
      }

      if (Object.keys(resolvedUpdates).length > 0) {
        setSheetConfigsById((prev) => ({ ...prev, ...resolvedUpdates }));
      }

      await exportBatchCncZip(entries, buildBatchZipFilename(entries.length), {
        onProgress: (info) => {
          setSaveProgressModal((prev) =>
            prev
              ? {
                  ...prev,
                  completed: info.completed,
                  total: info.total,
                  currentName: info.filename || prev.currentName,
                }
              : prev,
          );
        },
      });
    } catch (err) {
      setErrorMsg(err?.message || 'Lỗi khi đóng gói tệp .ZIP hàng loạt.');
    } finally {
      setSaveProgressModal(null);
      setIsExportingBatch(false);
    }
  };

  const blockingYOverflowSheets = useMemo(
    () => findBlockingYOverflowSheets(sheetsWithValidation, { maxY: params.maxY }),
    [sheetsWithValidation, params.maxY],
  );

  const handleRequestOverwriteDirectory = async () => {
    if (
      !activeDirHandle ||
      !sheetsWithValidation.length ||
      !canDownloadBatch ||
      isSavingDir ||
      isSaveBlocking
    ) {
      return;
    }
    const blockedYSheets = findBlockingYOverflowSheets(sheetsWithValidation, {
      maxY: params.maxY,
    });
    if (blockedYSheets.length > 0) {
      setConfirmOverwriteOpen(false);
      setErrorMsg(buildOverwriteBlockedYMessage(blockedYSheets, { maxY: params.maxY }));
      return;
    }
    const allowDirectBackupChild = activeDirIsRootLoose;
    let effectiveBackup = backupRootHandle;
    if (!effectiveBackup) {
      effectiveBackup = await handlePickBackupRootDirectory(activeDirHandle, {
        allowDirectBackupChild,
      });
      if (!effectiveBackup) return;
    }
    if (
      await isBackupLocationInsideSource(activeDirHandle, effectiveBackup, {
        allowDirectBackupChild,
      })
    ) {
      setErrorMsg(
        `Vị trí lưu bản gốc (${BACKUP_ROOT_DIR_NAME}) không được trùng hoặc nằm bên trong thư mục cắt đang mở. Vui lòng chọn một thư mục khác ở bên ngoài.`,
      );
      const repicked = await handlePickBackupRootDirectory(activeDirHandle, {
        allowDirectBackupChild,
      });
      if (!repicked) return;
    }
    setConfirmOverwriteOpen(true);
  };

  const handleConfirmOverwriteDirectory = async () => {
    if (!activeDirHandle || !sheetsWithValidation.length || isSavingDir || isSaveBlocking) return;
    const blockedYSheets = findBlockingYOverflowSheets(sheetsWithValidation, {
      maxY: params.maxY,
    });
    if (blockedYSheets.length > 0) {
      setConfirmOverwriteOpen(false);
      setErrorMsg(buildOverwriteBlockedYMessage(blockedYSheets, { maxY: params.maxY }));
      return;
    }
    const allowDirectBackupChild = activeDirIsRootLoose;
    let effectiveBackupHandle = backupRootHandle;
    if (!effectiveBackupHandle) {
      effectiveBackupHandle = await handlePickBackupRootDirectory(activeDirHandle, {
        allowDirectBackupChild,
      });
      if (!effectiveBackupHandle) return;
    }

    if (
      await isBackupLocationInsideSource(activeDirHandle, effectiveBackupHandle, {
        allowDirectBackupChild,
      })
    ) {
      setConfirmOverwriteOpen(false);
      setErrorMsg(
        `Vị trí lưu bản gốc (${BACKUP_ROOT_DIR_NAME}) không được trùng hoặc nằm bên trong thư mục cắt đang mở. Vui lòng chọn một thư mục khác ở bên ngoài.`,
      );
      await handlePickBackupRootDirectory(activeDirHandle, { allowDirectBackupChild });
      return;
    }

    setConfirmOverwriteOpen(false);
    setIsSavingDir(true);
    setErrorMsg(null);
    setNoticeMsg(null);
    setSaveProgressModal({
      kind: 'overwrite',
      title: 'Đang lưu đè thư mục...',
      completed: 0,
      total: sheetsWithValidation.length,
      currentName: '',
    });
    try {
      await yieldForUiPaint();
      const resolvedUpdates = {};
      const changedEntries = [];
      let lastYieldTime = performance.now();

      for (let i = 0; i < sheetsWithValidation.length; i += 1) {
        const sheetItem = sheetsWithValidation[i];
        const wasPending = sheetConfigsById[sheetItem.id]?.autoPilotStatus === 'pending';
        const res = resolveSheetExportState(sheetItem, exportCtx, {
          finishPendingAutoPilot: true,
          sheetCache: sheetCacheRef.current,
        });
        if (wasPending) {
          resolvedUpdates[sheetItem.id] = res.resolvedConfig;
        }
        if (res.hasChanges) {
          changedEntries.push({
            id: sheetItem.id,
            filename: sheetItem.name,
            content: res.outputCnc,
            rawText: sheetItem.rawText,
          });
        }
        if (wasPending && performance.now() - lastYieldTime > 40) {
          setSaveProgressModal((prev) =>
            prev ? { ...prev, currentName: sheetItem.name } : prev,
          );
          await yieldForUiPaint();
          lastYieldTime = performance.now();
        }
      }

      if (Object.keys(resolvedUpdates).length > 0) {
        setSheetConfigsById((prev) => ({ ...prev, ...resolvedUpdates }));
      }

      if (changedEntries.length === 0) {
        setNoticeMsg('Không có tấm nào thay đổi để lưu đè.');
        return;
      }

      setSaveProgressModal((prev) =>
        prev
          ? {
              ...prev,
              completed: 0,
              total: changedEntries.length,
              currentName: changedEntries[0]?.filename || '',
            }
          : prev,
      );

      const result = await overwriteCncDirectory(
        activeDirHandle,
        effectiveBackupHandle,
        changedEntries,
        {
          isRootLooseFiles: activeDirIsRootLoose,
          onProgress: (info) => {
            setSaveProgressModal((prev) =>
              prev
                ? {
                    ...prev,
                    completed: info.completed,
                    total: info.total,
                    currentName: info.filename || prev.currentName,
                  }
                : prev,
            );
          },
        },
      );
      setBackupRootPermission('granted');
      const savedEntryMap = new Map(
        changedEntries.map((item) => [item.filename.toLowerCase(), item.content]),
      );
      const renamedMap = new Map(
        result.savedFiles.map((entry) => [
          entry.originalName.toLowerCase(),
          {
            outputName: entry.outputName,
            content: savedEntryMap.get(entry.originalName.toLowerCase()) ?? null,
          },
        ]),
      );
      if (renamedMap.size > 0) {
        const savedSheetIds = new Set();
        setRawSheets((prev) =>
          prev.map((s) => {
            const savedInfo = renamedMap.get((s.name || '').toLowerCase());
            if (!savedInfo) return s;
            savedSheetIds.add(s.id);
            const nextRawText = savedInfo.content ?? s.rawText;
            const nextParsed = savedInfo.content ? parseSeYoungCnc(savedInfo.content) : s.parsed;
            return {
              ...s,
              name: savedInfo.outputName,
              rawText: nextRawText,
              originalParsed: nextParsed,
              baseParsed: nextParsed,
              parsed: nextParsed,
              yAutoFix: null,
              isRebuiltFile: true,
              alreadyOptimized: true,
            };
          }),
        );
        setEditHistoryBySheet((prev) => {
          const copy = { ...prev };
          for (const sid of savedSheetIds) delete copy[sid];
          return copy;
        });
      }

      if (activeDirIsRootLoose && cncRootHandle) {
        refreshCncSubdirectories(cncRootHandle).catch(() => {});
      }

      const dirLabel = result.directoryName || activeDirectoryName || 'thư mục hiện tại';
      const backupRootLabel = result.backupRootDir?.name || BACKUP_ROOT_DIR_NAME;
      const backupPathLabel = result.backupSubdirName
        ? `${backupRootLabel}/${result.backupSubdirName}`
        : backupRootLabel;
      const backupNote =
        result.backedUpFiles.length > 0
          ? ` · di chuyển ${result.backedUpFiles.length} bản gốc sang ${backupPathLabel}`
          : '';
      if (result.savedFiles.length > 0) {
        setNoticeMsg(
          `Đã lưu ${result.savedFiles.length}/${changedEntries.length} tấm (*_Rebuild.CNC) vào "${dirLabel}"${backupNote}.`,
        );
      }

      if (result.failedFiles.length > 0) {
        const failDetail = result.failedFiles
          .map((f) => `${f.filename} (${f.message})`)
          .join('; ');
        setErrorMsg(`Lỗi khi lưu ${result.failedFiles.length} tệp: ${failDetail}`);
      }
    } catch (err) {
      setErrorMsg(err?.message || 'Lỗi khi lưu đè vào thư mục.');
      if (err?.code === BACKUP_INSIDE_SOURCE_ERROR_CODE) {
        await handlePickBackupRootDirectory(activeDirHandle, {
          allowDirectBackupChild: activeDirIsRootLoose,
        });
      }
    } finally {
      setSaveProgressModal(null);
      setIsSavingDir(false);
    }
  };

  const backupSubdirPreview = activeDirIsRootLoose ? '' : buildBackupSubdirName(activeDirectoryName);
  const backupRootDisplayPreview = backupRootName
    ? isBackupRootDirName(backupRootName)
      ? backupRootName
      : `${backupRootName}/${BACKUP_ROOT_DIR_NAME}`
    : BACKUP_ROOT_DIR_NAME;
  const backupTargetPathPreview = backupSubdirPreview
    ? `${backupRootDisplayPreview}/${backupSubdirPreview}`
    : backupRootDisplayPreview;

  const selectedSheetIndex = useMemo(
    () => sheetsWithValidation.findIndex((s) => s.id === selectedId),
    [sheetsWithValidation, selectedId],
  );

  const handleSelectPrevSheet = () => {
    if (selectedSheetIndex <= 0) return;
    handleSelectSheetSafe(sheetsWithValidation[selectedSheetIndex - 1].id);
  };

  const handleSelectNextSheet = () => {
    if (selectedSheetIndex === -1 || selectedSheetIndex >= sheetsWithValidation.length - 1) return;
    handleSelectSheetSafe(sheetsWithValidation[selectedSheetIndex + 1].id);
  };

  // Đồng bộ bảng handler mới nhất vào ref để giữ tham chiếu callback ổn định 100% cho các panel đã React.memo
  latestHandlersRef.current = {
    handleSelectSheetSafe,
    handleRemoveSheet,
    handleRequestClearAllSheets,
    handleUploadFiles,
    handleLoadSample,
    handleSelectPrevSheet,
    handleSelectNextSheet,
    handleToggleEdit2DMode,
    handleSaveEdit2DDraft,
    handleTranslateSelection,
    handleRotateSelection,
    handleDeleteSelection,
    handleDeleteAllStrayCuts,
    handleUpdateRipCutX,
    handleUndoGeometry,
    handleRedoGeometry,
    handleResetGeometryToOriginal,
    handleTogglePartMicroJoint,
    handleBatchSetMicroJoint,
    handleTogglePartBridgeCut,
    handleBatchSetBridgeCut,
    handleSetPartStartPoint,
    handleClearPartStartPoint,
    handleUpdateCustomRemnantRects,
    handleUpdateActiveSheetConfig,
    handleSelectRemnantMode,
    handleResetCustomRemnantRects,
    handleResetMicroJointOverrides,
    handleResetBridgeCutOverrides,
  };

  const onSelectSheetStable = useCallback((id) => latestHandlersRef.current.handleSelectSheetSafe(id), []);
  const onRemoveSheetStable = useCallback((id) => latestHandlersRef.current.handleRemoveSheet(id), []);
  const onClearAllSheetsStable = useCallback(() => latestHandlersRef.current.handleRequestClearAllSheets(), []);
  const onUploadFilesStable = useCallback((files) => latestHandlersRef.current.handleUploadFiles(files), []);
  const onLoadSampleStable = useCallback((name) => latestHandlersRef.current.handleLoadSample(name), []);
  const onCollapseLeftStable = useCallback(() => setIsLeftCollapsed(true), []);
  const onExpandLeftStable = useCallback(() => setIsLeftCollapsed(false), []);
  const onSelectPrevSheetStable = useCallback(() => latestHandlersRef.current.handleSelectPrevSheet(), []);
  const onSelectNextSheetStable = useCallback(() => latestHandlersRef.current.handleSelectNextSheet(), []);
  const onToggleEdit2DModeStable = useCallback((v) => latestHandlersRef.current.handleToggleEdit2DMode(v), []);
  const onSaveEdit2DDraftStable = useCallback(() => latestHandlersRef.current.handleSaveEdit2DDraft(), []);
  const onDismissEditBlockedStable = useCallback(() => setEditBlockedNotice(null), []);
  const onTranslateSelectionStable = useCallback((ids, dx, dy, opts) => latestHandlersRef.current.handleTranslateSelection(ids, dx, dy, opts), []);
  const onRotateSelectionStable = useCallback((ids, deg, opts) => latestHandlersRef.current.handleRotateSelection(ids, deg, opts), []);
  const onDeleteSelectionStable = useCallback((ids) => latestHandlersRef.current.handleDeleteSelection(ids), []);
  const onDeleteAllStrayCutsStable = useCallback(() => latestHandlersRef.current.handleDeleteAllStrayCuts(), []);
  const onUpdateRipCutXStable = useCallback((x) => latestHandlersRef.current.handleUpdateRipCutX(x), []);
  const onUndoGeometryStable = useCallback(() => latestHandlersRef.current.handleUndoGeometry(), []);
  const onRedoGeometryStable = useCallback(() => latestHandlersRef.current.handleRedoGeometry(), []);
  const onResetGeometryToOriginalStable = useCallback(() => latestHandlersRef.current.handleResetGeometryToOriginal(), []);
  const onTogglePartMicroJointStable = useCallback((id) => latestHandlersRef.current.handleTogglePartMicroJoint(id), []);
  const onBatchSetMicroJointStable = useCallback((ids, on) => latestHandlersRef.current.handleBatchSetMicroJoint(ids, on), []);
  const onTogglePartBridgeCutStable = useCallback((id) => latestHandlersRef.current.handleTogglePartBridgeCut(id), []);
  const onBatchSetBridgeCutStable = useCallback((ids, on) => latestHandlersRef.current.handleBatchSetBridgeCut(ids, on), []);
  const onSetPartStartPointStable = useCallback((id, pt) => latestHandlersRef.current.handleSetPartStartPoint(id, pt), []);
  const onClearPartStartPointStable = useCallback((id) => latestHandlersRef.current.handleClearPartStartPoint(id), []);
  const onUpdateCustomRemnantRectsStable = useCallback((rects) => latestHandlersRef.current.handleUpdateCustomRemnantRects(rects), []);
  const onUpdateSheetConfigStable = useCallback((patch) => latestHandlersRef.current.handleUpdateActiveSheetConfig(patch), []);
  const onSelectRemnantModeStable = useCallback((mode) => latestHandlersRef.current.handleSelectRemnantMode(mode), []);
  const onResetCustomRemnantRectsStable = useCallback(() => latestHandlersRef.current.handleResetCustomRemnantRects(), []);
  const onResetMicroJointOverridesStable = useCallback(() => latestHandlersRef.current.handleResetMicroJointOverrides(), []);
  const onResetBridgeCutOverridesStable = useCallback(() => latestHandlersRef.current.handleResetBridgeCutOverrides(), []);
  const onOpenWorkshopSettingsStable = useCallback(() => setIsSettingsOpen(true), []);

  const busyDirAction = isOpeningDir || isSavingDir || isReconnectingDirs;

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="header-left">
          <div className="brand-mark" aria-hidden="true">
            <IconBrand className="ui-icon" />
          </div>
          <h1>Tối ưu đường cắt CNC</h1>
          {supportsDirectoryAccess && activeDirHandle && activeDirectoryName && (
            <span
              className="active-dir-header-chip"
              title={
                activeDirIsRootLoose
                  ? `Tệp lẻ trực tiếp ở thư mục gốc: ${activeDirectoryName}`
                  : `Thư mục đang mở: ${activeDirectoryName}`
              }
            >
              <IconFolder className="ui-icon-xs" />
              <strong>
                {activeDirIsRootLoose ? `${activeDirectoryName} (tệp lẻ)` : activeDirectoryName}
              </strong>
            </span>
          )}
        </div>

        <div className="header-center">
          <input
            ref={headerInputRef}
            type="file"
            accept=".cnc,.CNC"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files?.length) {
                handleUploadFiles(e.target.files);
                e.target.value = '';
              }
            }}
          />

          <button
            type="button"
            className="btn-secondary btn-header"
            onClick={() => headerInputRef.current?.click()}
            title="Chọn một hoặc nhiều tệp CNC từ máy tính"
          >
            <IconUpload className="ui-icon-sm" />
            <span>Nạp tệp CNC</span>
          </button>

          {supportsDirectoryAccess && (
            <div className="dir-popover-anchor" ref={dirMenuRef}>
              <button
                type="button"
                className={`btn-secondary btn-header ${
                  isDirMenuOpen ? 'btn-header-open' : ''
                } ${needsDirectoryReconnect ? 'btn-header-warn' : ''}`}
                aria-expanded={isDirMenuOpen}
                aria-haspopup="dialog"
                disabled={busyDirAction}
                onClick={() => setIsDirMenuOpen((v) => !v)}
                title="Mở thư mục lệnh sản xuất từ Thư mục gốc CNC, kết nối lại quyền, mở thư mục lẻ hoặc xem lại tệp đã tối ưu"
              >
                <IconFolder className="ui-icon-sm" />
                <span>{isOpeningDir ? 'Đang mở...' : 'Mở thư mục'}</span>
                {needsDirectoryReconnect && (
                  <i className="header-dot-warn" aria-hidden="true" />
                )}
              </button>

              {isDirMenuOpen && (
                <div
                  className="workbench-popover dir-popover"
                  role="dialog"
                  aria-label="Mở thư mục CNC"
                >
                  <div className="popover-head">
                    <span className="popover-title">Thư mục làm việc CNC</span>
                    {activeDirHandle && activeDirectoryName ? (
                      <span className="dir-popover-active-pill" title={activeDirectoryName}>
                        Đang mở: {activeDirIsRootLoose ? `${activeDirectoryName} (tệp lẻ)` : activeDirectoryName}
                      </span>
                    ) : null}
                  </div>

                  {/* 1. Kết nối lại thư mục CNC khi phiên mới cần cấp lại quyền */}
                  {needsDirectoryReconnect && (
                    <div className="dir-reconnect-card">
                      {cncRootHandle && cncRootName ? (
                        <span
                          className="dir-root-caption"
                          title={`Thư mục gốc CNC: ${cncRootName}`}
                        >
                          Gốc CNC: <strong>{cncRootName}</strong>
                        </span>
                      ) : null}
                      <button
                        type="button"
                        className="btn-dir-reconnect btn-dir-open"
                        disabled={busyDirAction}
                        onClick={handleReconnectWorkshopDirectories}
                        title="Xác nhận lại quyền đọc ghi một lần cho cả phiên làm việc"
                      >
                        <IconWarning className="ui-icon-sm" />
                        <span>
                          {isReconnectingDirs ? 'Đang kết nối lại...' : 'Kết nối lại thư mục CNC'}
                        </span>
                      </button>
                    </div>
                  )}

                  {/* 2. Danh sách LSX 1 chạm từ Thư mục gốc CNC có ô tìm mã */}
                  {!cncRootHandle ? (
                    <button
                      type="button"
                      className="btn-dir-root-pick btn-dir-open"
                      disabled={busyDirAction}
                      onClick={handlePickCncRootDirectory}
                      title="Chọn một lần thư mục cha chứa các thư mục lệnh sản xuất để mở nhanh một chạm"
                    >
                      <IconFolder className="ui-icon-sm" />
                      <span>Chọn thư mục gốc CNC</span>
                    </button>
                  ) : cncRootPermission === 'granted' ? (
                    <div className="cnc-root-browser">
                      <div className="cnc-root-header">
                        <span
                          className="cnc-root-title"
                          title={`Thư mục gốc CNC: ${cncRootName}`}
                        >
                          Gốc: <strong>{cncRootName}</strong>
                        </span>
                        <div className="cnc-root-header-actions">
                          <button
                            type="button"
                            className="btn-ghost btn-xs"
                            disabled={busyDirAction || isLoadingSubdirs}
                            onClick={handleRefreshCncSubdirectories}
                            title="Quét lại danh sách thư mục lệnh sản xuất mới"
                          >
                            <IconRefresh className="ui-icon-xs" />
                            <span>{isLoadingSubdirs ? '...' : 'Làm mới'}</span>
                          </button>
                          <button
                            type="button"
                            className="btn-ghost btn-xs"
                            disabled={busyDirAction}
                            onClick={handlePickCncRootDirectory}
                            title="Đổi sang Thư mục gốc CNC khác"
                          >
                            Đổi
                          </button>
                        </div>
                      </div>

                      {cncRootLooseCounts.total > 0 && (
                        <button
                          type="button"
                          className={`lsx-root-loose-btn ${
                            activeDirIsRootLoose ? 'lsx-subdir-btn-active' : ''
                          }`}
                          disabled={busyDirAction}
                          onClick={() => {
                            setIsDirMenuOpen(false);
                            handleOpenRootLooseFiles();
                          }}
                          title="Nạp các tệp .CNC lẻ nằm trực tiếp trong Thư mục gốc CNC (lọc bỏ *_Rebuild.CNC)"
                        >
                          <span className="lsx-subdir-name">Tệp lẻ ở thư mục gốc</span>
                          <span className="lsx-loose-badge mono">
                            {cncRootLooseCounts.original > 0
                              ? `${cncRootLooseCounts.original} mới`
                              : `${cncRootLooseCounts.rebuilt} đã tối ưu`}
                          </span>
                        </button>
                      )}

                      <div className="search-input-wrap">
                        <IconSearch className="search-input-icon" />
                        <input
                          type="search"
                          className="compact-search-input"
                          value={dirSubdirQuery}
                          onChange={(e) => setDirSubdirQuery(e.target.value)}
                          placeholder="Tìm mã lệnh sản xuất..."
                          aria-label="Tìm nhanh thư mục theo mã lệnh sản xuất"
                        />
                      </div>

                      {isLoadingSubdirs ? (
                        <p className="lsx-list-empty">Đang quét danh sách lệnh sản xuất...</p>
                      ) : filteredCncSubdirs.length === 0 ? (
                        <p className="lsx-list-empty">
                          {cncSubdirs.length === 0
                            ? 'Chưa có thư mục lệnh sản xuất nào'
                            : 'Không tìm thấy mã lệnh phù hợp'}
                        </p>
                      ) : (
                        <ul
                          className="lsx-subdir-list"
                          aria-label="Danh sách thư mục lệnh sản xuất"
                        >
                          {filteredCncSubdirs.map((sub) => {
                            const isCurrent =
                              Boolean(activeDirHandle) &&
                              !activeDirIsRootLoose &&
                              activeDirectoryName.toLowerCase() === sub.name.toLowerCase();
                            return (
                              <li key={sub.name}>
                                <button
                                  type="button"
                                  className={`lsx-subdir-btn ${
                                    isCurrent ? 'lsx-subdir-btn-active' : ''
                                  }`}
                                  disabled={busyDirAction}
                                  onClick={() => {
                                    setIsDirMenuOpen(false);
                                    handleOpenSubdirectory(sub);
                                  }}
                                  title={`Mở nhanh thư mục ${sub.name}`}
                                >
                                  <span className="lsx-subdir-name">{sub.name}</span>
                                  {isCurrent ? (
                                    <span className="lsx-subdir-dot" aria-hidden="true" />
                                  ) : null}
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  ) : null}

                  {/* 3. Mở thư mục lẻ & 4. Xem lại tệp đã tối ưu */}
                  <div className="dir-popover-footer">
                    <button
                      type="button"
                      className="btn-secondary btn-dir-open"
                      disabled={busyDirAction}
                      onClick={() => {
                        setIsDirMenuOpen(false);
                        handleOpenDirectory();
                      }}
                      title="Mở một thư mục cắt lẻ nằm ngoài Thư mục gốc CNC"
                    >
                      <IconFolder className="ui-icon-sm" />
                      <span>{isOpeningDir ? 'Đang quét thư mục...' : 'Mở thư mục lẻ'}</span>
                    </button>

                    {Boolean(activeDirHandle) && skippedRebuiltCount > 0 && (
                      <button
                        type="button"
                        className="btn-ghost btn-dir-open btn-view-rebuilt"
                        disabled={busyDirAction}
                        onClick={() => {
                          setIsDirMenuOpen(false);
                          handleViewRebuiltFiles();
                        }}
                        title="Mở xem mô phỏng các tệp đã tối ưu trong thư mục đang chọn"
                      >
                        <IconEye className="ui-icon-sm" />
                        <span>Xem lại tệp đã tối ưu ({skippedRebuiltCount})</span>
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {supportsDirectoryAccess && activeDirHandle ? (
            <button
              type="button"
              className={`btn-dir-overwrite btn-header ${
                blockingYOverflowSheets.length > 0 ? 'btn-header-warn' : ''
              }`}
              disabled={!canDownloadBatch || isSavingDir}
              onClick={handleRequestOverwriteDirectory}
              title={
                blockingYOverflowSheets.length > 0
                  ? buildOverwriteBlockedYMessage(blockingYOverflowSheets, { maxY: params.maxY })
                  : `Sao lưu bản gốc ra ngoài (${backupTargetPathPreview}) rồi ghi đè trực tiếp vào "${activeDirectoryName}"`
              }
            >
              <IconSave className="ui-icon-sm" />
              <span>{isSavingDir ? 'Đang lưu...' : 'Lưu đè thư mục'}</span>
              {blockingYOverflowSheets.length > 0 ? (
                <i className="header-dot-warn" aria-hidden="true" />
              ) : null}
            </button>
          ) : null}

          {supportsDirectoryAccess && needsDirectoryReconnect && (
            <button
              type="button"
              className="btn-dir-reconnect btn-header"
              disabled={busyDirAction}
              onClick={handleReconnectWorkshopDirectories}
              title="Xác nhận lại quyền đọc ghi một lần cho phiên làm việc hiện tại"
            >
              <IconWarning className="ui-icon-sm" />
              <span>{isReconnectingDirs ? 'Đang kết nối...' : 'Kết nối lại thư mục CNC'}</span>
            </button>
          )}
        </div>

        <div className="header-right">
          <button
            type="button"
            className="btn-ghost btn-header"
            onClick={() => setIsSettingsOpen(true)}
            title="Cài đặt khổ tôn, ngưỡng tôn thừa, khe an toàn, khung chữ L, Gap giữ phôi và thư mục sao lưu"
          >
            <IconSettings className="ui-icon-sm" />
            <span>Cài đặt xưởng</span>
          </button>

          <span className="header-divider" aria-hidden="true" />

          <button
            type="button"
            className="btn-secondary btn-header"
            disabled={!canDownloadBatch || isExportingBatch}
            onClick={handleDownloadBatchZip}
            title="Xuất tất cả các tấm đã nạp thành một gói nén tải về máy"
          >
            <IconDownload className="ui-icon-sm" />
            <span>
              {isExportingBatch
                ? 'Đang đóng gói...'
                : `Tải cả thư mục (${sheetsWithValidation.length})`}
            </span>
          </button>

          <button
            type="button"
            className="btn-primary btn-header"
            disabled={!canDownloadSingle}
            onClick={handleDownloadCnc}
            title="Tải tệp CNC đã tối ưu của tấm đang xem"
          >
            <IconDownload className="ui-icon-sm" />
            <span>Tải tệp CNC</span>
          </button>
        </div>
      </header>

      {/* Thông báo nổi góc trên phải Bản vẽ (không làm vỡ thanh đầu trang) */}
      {(noticeMsg || errorMsg) && (
        <div className="floating-toast-stack" role="status" aria-live="polite">
          {noticeMsg && (
            <div className="floating-toast floating-toast-ok">
              <span>{noticeMsg}</span>
              {supportsDirectoryAccess && activeDirHandle && skippedRebuiltCount > 0 && (
                <button
                  type="button"
                  className="btn-link-inline"
                  disabled={isOpeningDir || isSavingDir}
                  onClick={handleViewRebuiltFiles}
                >
                  Xem lại tệp đã tối ưu
                </button>
              )}
              <button
                type="button"
                className="btn-dismiss-msg"
                aria-label="Đóng thông báo"
                onClick={() => setNoticeMsg(null)}
              >
                <IconClose className="ui-icon-xs" />
              </button>
            </div>
          )}
          {errorMsg && (
            <div className="floating-toast floating-toast-err" role="alert">
              <IconWarning className="ui-icon-sm" />
              <span>{errorMsg}</span>
              <button
                type="button"
                className="btn-dismiss-msg"
                aria-label="Đóng cảnh báo lỗi"
                onClick={() => setErrorMsg(null)}
              >
                <IconClose className="ui-icon-xs" />
              </button>
            </div>
          )}
        </div>
      )}

      <main className={`workspace-grid ${isLeftCollapsed ? 'workspace-grid-left-collapsed' : ''}`}>
        {!isLeftCollapsed && (
          <SheetListPanel
            sheets={sheetsWithValidation}
            selectedId={selectedId}
            sheetConfigsById={sheetConfigsById}
            sampleFiles={FIXTURE_SAMPLE_NAMES}
            loadingSample={loadingSample}
            resetNonce={listResetNonce}
            onSelectSheet={onSelectSheetStable}
            onRemoveSheet={onRemoveSheetStable}
            onClearAllSheets={onClearAllSheetsStable}
            onUploadFiles={onUploadFilesStable}
            onLoadSample={onLoadSampleStable}
            onCollapse={onCollapseLeftStable}
          />
        )}

        <CadCanvasPanel
          sheet={canvasSheet}
          validation={canvasValidation}
          ripCutInfo={canvasRipCutInfo}
          activeProgram={activePlan?.program ?? null}
          activeModeLabel={activeModeLabel}
          microJoints={activePlan?.microJoints ?? EMPTY_ARRAY}
          bridges={activePlan?.bridges ?? EMPTY_ARRAY}
          remnantPlan={canvasRemnantPlan}
          activeMicroJointIds={canvasActiveMicroJointIds}
          activeBridgePartIds={canvasActiveBridgePartIds}
          customStartPoints={currentCustomStarts}
          sheetIndex={selectedSheetIndex}
          sheetCount={sheetsWithValidation.length}
          onSelectPrevSheet={onSelectPrevSheetStable}
          onSelectNextSheet={onSelectNextSheetStable}
          isLeftCollapsed={isLeftCollapsed}
          onExpandLeftPanel={onExpandLeftStable}
          isEdit2DMode={isEdit2DMode}
          onToggleEdit2DMode={onToggleEdit2DModeStable}
          hasUnsavedEdit2DChanges={hasUnsavedEdit2DChanges}
          onSaveEdit2DDraft={onSaveEdit2DDraftStable}
          showDraftRemnantRef={showDraftRemnantRef}
          onToggleDraftRemnantRef={setShowDraftRemnantRef}
          sheetRemnantMode={activeConfig.remnantMode}
          autoShiftRipCut={autoShiftRipCut}
          onToggleAutoShiftRipCut={setAutoShiftRipCut}
          canUndo={activeEditHistory.past.length > 0}
          canRedo={activeEditHistory.future.length > 0}
          undoCount={activeEditHistory.past.length}
          hasGeometryEdits={Boolean(canvasSheet?.hasGeometryEdits)}
          editBlockedNotice={editBlockedNotice}
          onDismissEditBlockedNotice={onDismissEditBlockedStable}
          onSelectionCountChange={setSelectedEditCount}
          onTranslateSelection={onTranslateSelectionStable}
          onRotateSelection={onRotateSelectionStable}
          onDeleteSelection={onDeleteSelectionStable}
          onDeleteAllStrayCuts={onDeleteAllStrayCutsStable}
          onUpdateRipCutX={onUpdateRipCutXStable}
          onUndoGeometry={onUndoGeometryStable}
          onRedoGeometry={onRedoGeometryStable}
          onResetGeometryToOriginal={onResetGeometryToOriginalStable}
          onTogglePartMicroJoint={onTogglePartMicroJointStable}
          onBatchSetMicroJoint={onBatchSetMicroJointStable}
          onTogglePartBridgeCut={onTogglePartBridgeCutStable}
          onBatchSetBridgeCut={onBatchSetBridgeCutStable}
          onSetPartStartPoint={onSetPartStartPointStable}
          onClearPartStartPoint={onClearPartStartPointStable}
          onUpdateCustomRemnantRects={onUpdateCustomRemnantRectsStable}
          params={params}
        />

        <ParametersPanel
          sheet={selectedSheet}
          validation={selectedSheet?.validation ?? null}
          ripCutInfo={adjustedResult?.ripCutInfo ?? null}
          comparison={comparison}
          remnantPlan={effectiveRemnantPlan}
          remnantTravelMetrics={
            activePlan?.remnantTravelMetrics ??
            comparison?.optimized?.remnantTravelMetrics ??
            null
          }
          activeConfig={activeConfig}
          onUpdateSheetConfig={onUpdateSheetConfigStable}
          hasCustomRemnantRects={Boolean(currentCustomRemnantRects?.length)}
          onSelectRemnantMode={onSelectRemnantModeStable}
          onResetCustomRemnantRects={onResetCustomRemnantRectsStable}
          activeMicroJointCount={activeMicroJointIds.size}
          hasMicroJointOverrides={Object.keys(currentSheetOverrides).length > 0}
          onResetMicroJointOverrides={onResetMicroJointOverridesStable}
          activeBridgePartCount={activeBridgePartIds.size}
          hasBridgeCutOverrides={Object.keys(currentBridgeOverrides).length > 0}
          onResetBridgeCutOverrides={onResetBridgeCutOverridesStable}
          hasGeometryEdits={Boolean(selectedSheet?.hasGeometryEdits)}
          onResetGeometryToOriginal={onResetGeometryToOriginalStable}
          onDeleteAllStrayCuts={onDeleteAllStrayCutsStable}
          params={params}
          onOpenWorkshopSettings={onOpenWorkshopSettingsStable}
        />
      </main>

      <WorkshopSettingsModal
        isOpen={isSettingsOpen}
        settings={params}
        onSave={handleSaveWorkshopSettings}
        onClose={() => setIsSettingsOpen(false)}
        supportsDirectoryAccess={supportsDirectoryAccess}
        cncRootName={cncRootName}
        cncRootNeedsReconnect={Boolean(cncRootHandle) && cncRootPermission !== 'granted'}
        onPickCncRootDirectory={handlePickCncRootDirectory}
        onClearCncRootDirectory={handleClearCncRootDirectory}
        backupRootName={backupRootName}
        backupRootNeedsReconnect={Boolean(backupRootHandle) && backupRootPermission !== 'granted'}
        onPickBackupRootDirectory={handlePickBackupRootDirectory}
        onClearBackupRootDirectory={handleClearBackupRootDirectory}
        onReconnectDirectories={handleReconnectWorkshopDirectories}
        isReconnectingDirs={isReconnectingDirs}
      />

      {pendingEditExitAction && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="confirm-exit-edit2d-title"
          onClick={() => setPendingEditExitAction(null)}
        >
          <div className="confirm-modal" onClick={(e) => e.stopPropagation()}>
            <div className="workshop-modal-header">
              <div>
                <h2 id="confirm-exit-edit2d-title">Chưa lưu thay đổi Chỉnh sửa 2D</h2>
                <p className="modal-subtitle">Tấm đang chỉnh: {selectedSheet?.name}</p>
              </div>
              <button
                type="button"
                className="btn-icon-remove"
                aria-label="Ở lại Chỉnh sửa 2D"
                onClick={() => setPendingEditExitAction(null)}
              >
                <IconClose className="ui-icon-sm" />
              </button>
            </div>
            <div className="confirm-modal-body">
              {pendingEditExitAction.type === 'clearAll' ? (
                <>
                  <p>
                    Tấm <strong>{selectedSheet?.name}</strong> đang có thay đổi bố trí 2D chưa lưu.
                    Bạn có chắc muốn xóa toàn bộ danh sách tấm đang mở không?
                  </p>
                  <p className="confirm-modal-note">
                    Chọn <strong>Xóa danh sách</strong> để bỏ các thay đổi chưa lưu và làm trống
                    toàn bộ danh sách, hoặc <strong>Ở lại</strong> để tiếp tục chỉnh sửa 2D.
                  </p>
                </>
              ) : (
                <>
                  <p>
                    Tấm <strong>{selectedSheet?.name}</strong> đang có thay đổi bố trí 2D chưa lưu.
                    Bạn muốn lưu lại trước khi{' '}
                    {pendingEditExitAction.type === 'selectSheet'
                      ? 'chuyển sang tấm khác'
                      : 'thoát về chế độ xem mô phỏng'}
                    ?
                  </p>
                  <p className="confirm-modal-note">
                    Chọn <strong>Lưu chỉnh sửa</strong> để chốt bố trí mới và tự tính lại toàn bộ
                    đường cắt, hoặc <strong>Bỏ thay đổi</strong> để giữ nguyên bố trí trước đó.
                  </p>
                </>
              )}
            </div>
            <div className="workshop-modal-footer">
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setPendingEditExitAction(null)}
              >
                Ở lại
              </button>
              <div className="modal-footer-right">
                {pendingEditExitAction.type === 'clearAll' ? (
                  <button
                    type="button"
                    className="btn-danger-solid btn-modal-action"
                    onClick={executeClearAllSheets}
                  >
                    Xóa danh sách
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="btn-danger-outline btn-modal-action"
                      onClick={() =>
                        handleDiscardEdit2DDraft({
                          nextSheetId:
                            pendingEditExitAction.type === 'selectSheet'
                              ? pendingEditExitAction.nextSheetId
                              : null,
                        })
                      }
                    >
                      Bỏ thay đổi
                    </button>
                    <button
                      type="button"
                      className="btn-save-edit2d btn-modal-action"
                      onClick={() =>
                        handleSaveEdit2DDraft({
                          nextSheetId:
                            pendingEditExitAction.type === 'selectSheet'
                              ? pendingEditExitAction.nextSheetId
                              : null,
                        })
                      }
                    >
                      Lưu chỉnh sửa
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {confirmOverwriteOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="confirm-overwrite-title"
          onClick={() => setConfirmOverwriteOpen(false)}
        >
          <div className="confirm-modal" onClick={(e) => e.stopPropagation()}>
            <div className="workshop-modal-header">
              <div>
                <h2 id="confirm-overwrite-title">Xác nhận lưu đè thư mục</h2>
                <p className="modal-subtitle">Thư mục cắt đang mở: {activeDirectoryName}</p>
              </div>
              <button
                type="button"
                className="btn-icon-remove"
                aria-label="Đóng hộp thoại xác nhận"
                onClick={() => setConfirmOverwriteOpen(false)}
              >
                <IconClose className="ui-icon-sm" />
              </button>
            </div>
            <div className="confirm-modal-body">
              <p>
                Lưu các tấm có thay đổi vào thư mục <strong>{activeDirectoryName}</strong> với hậu
                tố <code>_Rebuild.CNC</code>?
              </p>
              <p className="confirm-modal-note">
                Các tệp gốc chưa tối ưu sẽ được di chuyển nguyên tên sang{' '}
                <code>{backupTargetPathPreview}</code> (chỉ xóa tệp gốc khỏi thư mục cắt sau khi ghi
                xong cả 2 nơi, giữ sạch 100% thư mục cắt CNC).
              </p>
            </div>
            <div className="workshop-modal-footer">
              <span className="modal-subtitle">
                Tự động chốt các tấm đang tối ưu trước khi ghi
              </span>
              <div className="modal-footer-right">
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => setConfirmOverwriteOpen(false)}
                >
                  Hủy
                </button>
                <button
                  type="button"
                  className="btn-dir-overwrite"
                  onClick={handleConfirmOverwriteDirectory}
                >
                  Xác nhận lưu đè
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {saveProgressModal && (
        <div
          className="save-progress-backdrop"
          role="dialog"
          aria-modal="true"
          aria-busy="true"
          aria-labelledby="save-progress-title"
          aria-describedby="save-progress-hint"
          onPointerDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onMouseDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
        >
          <div className="save-progress-modal" onClick={(e) => e.stopPropagation()}>
            <div className="save-progress-spinner-wrap" aria-hidden="true">
              {SAVE_SPINNER_SVG}
            </div>
            <h2 id="save-progress-title" className="save-progress-title">
              {saveProgressModal.title}
            </h2>
            <p className="save-progress-counter mono">
              Đang xử lý <strong>{saveProgressModal.completed}</strong> trong{' '}
              <strong>{saveProgressModal.total}</strong> tấm
            </p>
            <div
              className="save-progress-track"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={Math.max(1, saveProgressModal.total)}
              aria-valuenow={Math.min(saveProgressModal.completed, saveProgressModal.total)}
            >
              <div
                className="save-progress-fill"
                style={{
                  width: `${
                    saveProgressModal.total > 0
                      ? Math.min(
                          100,
                          Math.round((saveProgressModal.completed / saveProgressModal.total) * 100),
                        )
                      : 0
                  }%`,
                }}
              />
            </div>
            {saveProgressModal.currentName ? (
              <p className="save-progress-file mono" title={saveProgressModal.currentName}>
                {saveProgressModal.currentName}
              </p>
            ) : null}
            <p id="save-progress-hint" className="save-progress-hint">
              Vui lòng chờ hoàn tất, không đóng trình duyệt hoặc thao tác trong lúc đang xử lý.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
