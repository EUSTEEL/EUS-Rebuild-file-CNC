import { useMemo, useRef, useState } from 'react';
import {
  CNC_GUARDRAILS,
  adjustRipCut,
  compareCuttingModes,
  computeRemnantPlan,
  generateSeYoungCnc,
  optimizeCuttingPath,
  parseSeYoungCnc,
  resolveActiveMicroJointIds,
  validateSheet,
} from './core/index.js';
import {
  buildBatchZipFilename,
  buildRebuiltFilename,
  exportBatchCncZip,
  exportCncFile,
  loadSampleCncFile,
  readCncFiles,
} from './services/fileService.js';
import {
  loadWorkshopSettings,
  saveWorkshopSettings,
} from './services/settingsService.js';
import { SheetListPanel } from './components/SheetListPanel.jsx';
import { CadCanvasPanel } from './components/CadCanvasPanel.jsx';
import { ParametersPanel } from './components/ParametersPanel.jsx';
import { WorkshopSettingsModal } from './components/WorkshopSettingsModal.jsx';
import './App.css';

function createInitialParams() {
  const workshop = loadWorkshopSettings();
  return {
    ...workshop,
    safeCutEnabled: CNC_GUARDRAILS.SAFE_CUT_DEFAULT,
    holesFirst: true,
    microJointEnabled: CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.ENABLED,
    bridgeCutEnabled: CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.ENABLED,
    remnantMode: CNC_GUARDRAILS.REMNANT_DEFAULTS.MODE,
    remnantRoundCorners: CNC_GUARDRAILS.REMNANT_DEFAULTS.ROUND_CORNERS,
  };
}

let sheetSeq = 1;

export function App() {
  const [rawSheets, setRawSheets] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  // Người dùng phải chọn tường minh chế độ cắt trong bảng so sánh
  const [selectedMode, setSelectedMode] = useState(null);
  const [params, setParams] = useState(() => createInitialParams());
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [microJointOverridesBySheet, setMicroJointOverridesBySheet] = useState({});
  const [customStartPointsBySheet, setCustomStartPointsBySheet] = useState({});
  const [remnantModeBySheet, setRemnantModeBySheet] = useState({});
  const [customRemnantRectsBySheet, setCustomRemnantRectsBySheet] = useState({});
  const [loadingSample, setLoadingSample] = useState(null);
  const [isExportingBatch, setIsExportingBatch] = useState(false);
  const [errorMsg, setErrorMsg] = useState(null);
  const headerInputRef = useRef(null);

  const addParsedSheets = (filesData) => {
    if (!filesData.length) return;

    const existingMap = new Map(
      rawSheets.map((s) => [(s.name || '').trim().toLowerCase(), s]),
    );
    const prepared = filesData.map((file) => {
      const key = (file.name || '').trim().toLowerCase();
      const existing = existingMap.get(key);
      return {
        id: existing ? existing.id : `sheet-${sheetSeq++}`,
        name: file.name,
        rawText: file.rawText,
        parsed: parseSeYoungCnc(file.rawText),
      };
    });

    setRawSheets((prev) => {
      const next = [...prev];
      for (const item of prepared) {
        const key = (item.name || '').trim().toLowerCase();
        const idx = next.findIndex((s) => (s.name || '').trim().toLowerCase() === key);
        const entry = {
          id: item.id,
          name: item.name,
          rawText: item.rawText,
          parsed: item.parsed,
        };
        if (idx !== -1) {
          next[idx] = { ...entry, id: next[idx].id };
        } else {
          next.push(entry);
        }
      }
      return next;
    });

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
      addParsedSheets(loaded);
    } catch (err) {
      setErrorMsg(err?.message || 'Lỗi đọc tệp .CNC.');
    }
  };

  const handleLoadSample = async (filename) => {
    setLoadingSample(filename);
    setErrorMsg(null);
    try {
      const loaded = await loadSampleCncFile(filename);
      addParsedSheets([loaded]);
    } catch (err) {
      setErrorMsg(err?.message || `Không nạp được tệp mẫu ${filename}.`);
    } finally {
      setLoadingSample(null);
    }
  };

  const handleRemoveSheet = (id) => {
    setRawSheets((prev) => {
      const next = prev.filter((s) => s.id !== id);
      if (selectedId === id) {
        setSelectedId(next[0]?.id ?? null);
      }
      return next;
    });
    const cleanupSheetMap = (setter) => {
      setter((prev) => {
        if (!prev[id]) return prev;
        const copy = { ...prev };
        delete copy[id];
        return copy;
      });
    };
    cleanupSheetMap(setMicroJointOverridesBySheet);
    cleanupSheetMap(setCustomStartPointsBySheet);
    cleanupSheetMap(setRemnantModeBySheet);
    cleanupSheetMap(setCustomRemnantRectsBySheet);
  };

  const handleSaveWorkshopSettings = (nextWorkshop) => {
    const saved = saveWorkshopSettings(nextWorkshop);
    setParams((prev) => ({
      ...prev,
      ...saved,
    }));
  };

  const sheetsWithValidation = useMemo(
    () =>
      rawSheets.map((s) => ({
        ...s,
        validation: validateSheet(s.parsed, {
          maxY: params.maxY,
          maxX: CNC_GUARDRAILS.DEFAULT_MAX_X_MM,
          excludeRipCutFromYCheck: true,
        }),
      })),
    [rawSheets, params.maxY],
  );

  const selectedSheet = useMemo(
    () => sheetsWithValidation.find((s) => s.id === selectedId) ?? null,
    [sheetsWithValidation, selectedId],
  );

  const currentSheetOverrides = useMemo(
    () => (selectedSheet ? microJointOverridesBySheet[selectedSheet.id] ?? {} : {}),
    [selectedSheet, microJointOverridesBySheet],
  );

  const currentCustomStarts = useMemo(
    () => (selectedSheet ? customStartPointsBySheet[selectedSheet.id] ?? {} : {}),
    [selectedSheet, customStartPointsBySheet],
  );

  const currentRemnantMode = selectedSheet
    ? remnantModeBySheet[selectedSheet.id] ?? params.remnantMode
    : params.remnantMode;

  const currentCustomRemnantRects = useMemo(
    () => (selectedSheet ? customRemnantRectsBySheet[selectedSheet.id] ?? null : null),
    [selectedSheet, customRemnantRectsBySheet],
  );

  const adjustedResult = useMemo(() => {
    if (!selectedSheet) return null;
    return adjustRipCut(selectedSheet.parsed, {
      actualSheetWidthMm: params.actualSheetWidthMm,
      edgeSeekOffsetY: params.edgeSeekOffsetY,
      overcutMm: params.overcutMm,
      clampYToZero: params.clampYToZero,
    });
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
      microJointEnabled: params.microJointEnabled,
      smallPartMaxXMm: params.smallPartMaxXMm,
      smallPartBothLtMm: params.smallPartBothLtMm,
      microJointOverrides: currentSheetOverrides,
    });
  }, [
    selectedSheet,
    params.microJointEnabled,
    params.smallPartMaxXMm,
    params.smallPartBothLtMm,
    currentSheetOverrides,
  ]);

  const remnantPlan = useMemo(() => {
    if (!adjustedResult) return null;
    return computeRemnantPlan(adjustedResult.program, {
      remnantMode: currentRemnantMode,
      maxY: params.maxY,
      actualSheetWidthMm: params.actualSheetWidthMm,
      edgeSeekOffsetY: params.edgeSeekOffsetY,
      overcutMm: params.overcutMm,
      clampYToZero: params.clampYToZero,
      clearanceMm: params.remnantClearanceMm,
      minRectXMm: params.remnantMinXMm,
      minRectYMm: params.remnantMinYMm,
      maxSegmentLengthMm: params.remnantMaxSegmentLengthMm,
      chopStepMm: params.skeletonChopStepMm,
      roundCorners: params.remnantRoundCorners,
      customRects: currentCustomRemnantRects,
    });
  }, [
    adjustedResult,
    currentRemnantMode,
    params.maxY,
    params.actualSheetWidthMm,
    params.edgeSeekOffsetY,
    params.overcutMm,
    params.clampYToZero,
    params.remnantClearanceMm,
    params.remnantMinXMm,
    params.remnantMinYMm,
    params.remnantMaxSegmentLengthMm,
    params.skeletonChopStepMm,
    params.remnantRoundCorners,
    currentCustomRemnantRects,
  ]);

  const comparison = useMemo(() => {
    if (!adjustedResult) return null;
    return compareCuttingModes(adjustedResult.program, {
      safeCutEnabled: params.safeCutEnabled,
      holesFirst: params.holesFirst,
      microJointEnabled: params.microJointEnabled,
      microJointMm: params.microJointMm,
      smallPartMaxXMm: params.smallPartMaxXMm,
      smallPartBothLtMm: params.smallPartBothLtMm,
      microJointOverrides: currentSheetOverrides,
      bridgeCutEnabled: params.bridgeCutEnabled,
      bridgeMaxDistanceMm: params.bridgeMaxDistanceMm,
      customStartPoints: currentCustomStarts,
      remnantPlan,
    });
  }, [
    adjustedResult,
    params.safeCutEnabled,
    params.holesFirst,
    params.microJointEnabled,
    params.microJointMm,
    params.smallPartMaxXMm,
    params.smallPartBothLtMm,
    currentSheetOverrides,
    params.bridgeCutEnabled,
    params.bridgeMaxDistanceMm,
    currentCustomStarts,
    remnantPlan,
  ]);

  const activePlan = useMemo(() => {
    if (!comparison) return null;
    if (!selectedMode || selectedMode === 'original') {
      return comparison.original;
    }
    return comparison.modes[selectedMode] ?? comparison.original;
  }, [comparison, selectedMode]);

  const activeModeLabel = useMemo(() => {
    if (!comparison) return null;
    if (!selectedMode) return 'Đang xem: Tệp gốc (chưa chọn chế độ)';
    const row = comparison.comparisonRows.find((r) => r.id === selectedMode);
    return row ? row.shortLabel : null;
  }, [comparison, selectedMode]);

  const handleTogglePartMicroJoint = (partId) => {
    if (!selectedSheet) return;
    const currentlyActive = activeMicroJointIds.has(partId);
    if (!params.microJointEnabled && !currentlyActive) {
      setParams((prev) => ({ ...prev, microJointEnabled: true }));
    }
    setMicroJointOverridesBySheet((prev) => ({
      ...prev,
      [selectedSheet.id]: {
        ...(prev[selectedSheet.id] ?? {}),
        [partId]: !currentlyActive,
      },
    }));
  };

  const handleResetMicroJointOverrides = () => {
    if (!selectedSheet) return;
    setMicroJointOverridesBySheet((prev) => {
      const copy = { ...prev };
      delete copy[selectedSheet.id];
      return copy;
    });
  };

  const handleSetPartStartPoint = (partId, point) => {
    if (!selectedSheet || !point) return;
    setCustomStartPointsBySheet((prev) => ({
      ...prev,
      [selectedSheet.id]: {
        ...(prev[selectedSheet.id] ?? {}),
        [partId]: { x: point.x, y: point.y },
      },
    }));
  };

  const handleClearPartStartPoint = (partId) => {
    if (!selectedSheet) return;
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
      setRemnantModeBySheet((prev) => ({
        ...prev,
        [selectedSheet.id]: modeId,
      }));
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
    if (!selectedSheet) return;
    setCustomRemnantRectsBySheet((prev) => ({
      ...prev,
      [selectedSheet.id]: nextRects,
    }));
  };

  const handleResetCustomRemnantRects = () => {
    if (!selectedSheet) return;
    setCustomRemnantRectsBySheet((prev) => {
      if (!prev[selectedSheet.id]) return prev;
      const copy = { ...prev };
      delete copy[selectedSheet.id];
      return copy;
    });
  };

  const handleDownloadCnc = () => {
    if (!selectedSheet || !activePlan || !selectedMode) return;
    const outputText = generateSeYoungCnc(activePlan.program);
    exportCncFile(outputText, buildRebuiltFilename(selectedSheet.name));
  };

  const handleDownloadBatchZip = async () => {
    if (!sheetsWithValidation.length || !selectedMode || isExportingBatch) return;
    setIsExportingBatch(true);
    setErrorMsg(null);
    try {
      const entries = sheetsWithValidation.map((sheetItem) => {
        const adj = adjustRipCut(sheetItem.parsed, {
          actualSheetWidthMm: params.actualSheetWidthMm,
          edgeSeekOffsetY: params.edgeSeekOffsetY,
          overcutMm: params.overcutMm,
          clampYToZero: params.clampYToZero,
        });

        let finalProgram = adj.program;
        if (selectedMode !== 'original') {
          const sheetRemnantMode =
            remnantModeBySheet[sheetItem.id] ?? params.remnantMode;
          const sheetRemnantPlan = computeRemnantPlan(adj.program, {
            remnantMode: sheetRemnantMode,
            maxY: params.maxY,
            actualSheetWidthMm: params.actualSheetWidthMm,
            edgeSeekOffsetY: params.edgeSeekOffsetY,
            overcutMm: params.overcutMm,
            clampYToZero: params.clampYToZero,
            clearanceMm: params.remnantClearanceMm,
            minRectXMm: params.remnantMinXMm,
            minRectYMm: params.remnantMinYMm,
            maxSegmentLengthMm: params.remnantMaxSegmentLengthMm,
            chopStepMm: params.skeletonChopStepMm,
            roundCorners: params.remnantRoundCorners,
            customRects: customRemnantRectsBySheet[sheetItem.id] ?? null,
          });

          const opt = optimizeCuttingPath(adj.program, {
            mode: selectedMode,
            safeCutEnabled: params.safeCutEnabled,
            holesFirst: params.holesFirst,
            microJointEnabled: params.microJointEnabled,
            microJointMm: params.microJointMm,
            smallPartMaxXMm: params.smallPartMaxXMm,
            smallPartBothLtMm: params.smallPartBothLtMm,
            microJointOverrides: microJointOverridesBySheet[sheetItem.id] ?? {},
            bridgeCutEnabled: params.bridgeCutEnabled,
            bridgeMaxDistanceMm: params.bridgeMaxDistanceMm,
            customStartPoints: customStartPointsBySheet[sheetItem.id] ?? {},
            remnantPlan: sheetRemnantPlan,
          });
          finalProgram = opt.program;
        }

        return {
          filename: buildRebuiltFilename(sheetItem.name),
          content: generateSeYoungCnc(finalProgram),
        };
      });

      await exportBatchCncZip(entries, buildBatchZipFilename(entries.length));
    } catch (err) {
      setErrorMsg(err?.message || 'Lỗi khi đóng gói tệp .ZIP hàng loạt.');
    } finally {
      setIsExportingBatch(false);
    }
  };

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="app-brand">
          <h1>Tối ưu đường cắt CNC</h1>
          <span className="phase-tag">Đồng bộ chu trình · Tôn thừa 2 tầng · Soi lỗi CAMduct</span>
          {errorMsg && <span className="header-error">{errorMsg}</span>}
        </div>
        <div className="header-actions">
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
            className="btn-ghost"
            onClick={() => setIsSettingsOpen(true)}
            title="Cài đặt tập trung khổ tôn, ngưỡng tôn thừa, khe an toàn, băm xương và Gap giữ phôi"
          >
            Cài đặt xưởng
          </button>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => headerInputRef.current?.click()}
          >
            Nạp tệp .CNC
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={!sheetsWithValidation.length || !selectedMode || isExportingBatch}
            onClick={handleDownloadBatchZip}
            title="Xuất tất cả các tấm đã nạp thành 1 gói nén .ZIP"
          >
            {isExportingBatch
              ? 'Đang nén .ZIP...'
              : `Tải hàng loạt (${sheetsWithValidation.length} tấm .ZIP)`}
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={!selectedSheet || !selectedMode}
            onClick={handleDownloadCnc}
          >
            Tải tệp .CNC đã tối ưu
          </button>
        </div>
      </header>

      <main className="workspace-grid">
        <SheetListPanel
          sheets={sheetsWithValidation}
          selectedId={selectedId}
          remnantModeBySheet={remnantModeBySheet}
          defaultRemnantMode={params.remnantMode}
          selectedMode={selectedMode}
          isExportingBatch={isExportingBatch}
          onSelectSheet={setSelectedId}
          onRemoveSheet={handleRemoveSheet}
          onUploadFiles={handleUploadFiles}
          onLoadSample={handleLoadSample}
          onDownloadBatchZip={handleDownloadBatchZip}
          loadingSample={loadingSample}
        />
        <CadCanvasPanel
          sheet={selectedSheet}
          validation={selectedSheet?.validation ?? null}
          ripCutInfo={adjustedResult?.ripCutInfo ?? null}
          activeProgram={activePlan?.program ?? null}
          activeModeLabel={activeModeLabel}
          microJoints={activePlan?.microJoints ?? []}
          bridges={activePlan?.bridges ?? []}
          remnantPlan={remnantPlan}
          activeMicroJointIds={activeMicroJointIds}
          customStartPoints={currentCustomStarts}
          onTogglePartMicroJoint={handleTogglePartMicroJoint}
          onSetPartStartPoint={handleSetPartStartPoint}
          onClearPartStartPoint={handleClearPartStartPoint}
          onUpdateCustomRemnantRects={handleUpdateCustomRemnantRects}
          params={params}
        />
        <ParametersPanel
          sheet={selectedSheet}
          validation={selectedSheet?.validation ?? null}
          ripCutInfo={adjustedResult?.ripCutInfo ?? null}
          comparison={comparison}
          remnantPlan={remnantPlan}
          remnantTravelMetrics={
            activePlan?.remnantTravelMetrics ??
            comparison?.modes?.shortest_free?.remnantTravelMetrics ??
            null
          }
          currentRemnantMode={currentRemnantMode}
          hasCustomRemnantRects={Boolean(currentCustomRemnantRects?.length)}
          onSelectRemnantMode={handleSelectRemnantMode}
          onResetCustomRemnantRects={handleResetCustomRemnantRects}
          selectedMode={selectedMode}
          onSelectMode={setSelectedMode}
          activeMicroJointCount={activeMicroJointIds.size}
          hasMicroJointOverrides={Object.keys(currentSheetOverrides).length > 0}
          onResetMicroJointOverrides={handleResetMicroJointOverrides}
          params={params}
          onChangeParams={setParams}
          onOpenWorkshopSettings={() => setIsSettingsOpen(true)}
          sheetCount={sheetsWithValidation.length}
          isExportingBatch={isExportingBatch}
          onDownloadCnc={handleDownloadCnc}
          onDownloadBatchZip={handleDownloadBatchZip}
        />
      </main>

      <WorkshopSettingsModal
        isOpen={isSettingsOpen}
        settings={params}
        onSave={handleSaveWorkshopSettings}
        onClose={() => setIsSettingsOpen(false)}
      />
    </div>
  );
}

export default App;
