import { useMemo, useRef, useState } from 'react';
import {
  CNC_GUARDRAILS,
  adjustRipCut,
  compareCuttingModes,
  generateSeYoungCnc,
  parseSeYoungCnc,
  resolveActiveMicroJointIds,
  validateSheet,
} from './core/index.js';
import {
  buildRebuiltFilename,
  exportCncFile,
  loadSampleCncFile,
  readCncFiles,
} from './services/fileService.js';
import { SheetListPanel } from './components/SheetListPanel.jsx';
import { CadCanvasPanel } from './components/CadCanvasPanel.jsx';
import { ParametersPanel } from './components/ParametersPanel.jsx';
import './App.css';

const INITIAL_PARAMS = {
  maxY: CNC_GUARDRAILS.DEFAULT_MAX_Y_MM,
  actualSheetWidthMm: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.ACTUAL_SHEET_WIDTH_DEFAULT_MM,
  edgeSeekOffsetY: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.EDGE_SEEK_OFFSET_Y_MM,
  overcutMm: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.OVERCUT_MM,
  clampYToZero: CNC_GUARDRAILS.RIP_CUT_DEFAULTS.CLAMP_Y_TO_ZERO,
  safeCutEnabled: CNC_GUARDRAILS.SAFE_CUT_DEFAULT,
  holesFirst: true,
  microJointEnabled: CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.ENABLED,
  microJointMm: CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.DEFAULT_MM,
  smallPartMaxXMm: CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.AUTO_MAX_X_MM,
  smallPartBothLtMm: CNC_GUARDRAILS.MICRO_JOINT_DEFAULTS.AUTO_BOTH_LT_MM,
  bridgeCutEnabled: CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.ENABLED,
  bridgeMaxDistanceMm: CNC_GUARDRAILS.BRIDGE_CUT_DEFAULTS.MAX_DISTANCE_MM,
};

let sheetSeq = 1;

export function App() {
  const [rawSheets, setRawSheets] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  // Người dùng phải chọn tường minh chế độ cắt trong bảng so sánh
  const [selectedMode, setSelectedMode] = useState(null);
  const [params, setParams] = useState(INITIAL_PARAMS);
  const [microJointOverridesBySheet, setMicroJointOverridesBySheet] = useState({});
  const [customStartPointsBySheet, setCustomStartPointsBySheet] = useState({});
  const [loadingSample, setLoadingSample] = useState(null);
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
    setMicroJointOverridesBySheet((prev) => {
      if (!prev[id]) return prev;
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    setCustomStartPointsBySheet((prev) => {
      if (!prev[id]) return prev;
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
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

  const handleDownloadCnc = () => {
    if (!selectedSheet || !activePlan || !selectedMode) return;
    const outputText = generateSeYoungCnc(activePlan.program);
    exportCncFile(outputText, buildRebuiltFilename(selectedSheet.name));
  };

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="app-brand">
          <h1>Tối ưu đường cắt CNC</h1>
          <span className="phase-tag">Tối ưu 3 chế độ &amp; Mô phỏng 2D</span>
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
            className="btn-secondary"
            onClick={() => headerInputRef.current?.click()}
          >
            Nạp tệp .CNC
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
          onSelectSheet={setSelectedId}
          onRemoveSheet={handleRemoveSheet}
          onUploadFiles={handleUploadFiles}
          onLoadSample={handleLoadSample}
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
          activeMicroJointIds={activeMicroJointIds}
          customStartPoints={currentCustomStarts}
          onTogglePartMicroJoint={handleTogglePartMicroJoint}
          onSetPartStartPoint={handleSetPartStartPoint}
          onClearPartStartPoint={handleClearPartStartPoint}
          params={params}
        />
        <ParametersPanel
          sheet={selectedSheet}
          validation={selectedSheet?.validation ?? null}
          ripCutInfo={adjustedResult?.ripCutInfo ?? null}
          comparison={comparison}
          selectedMode={selectedMode}
          onSelectMode={setSelectedMode}
          activeMicroJointCount={activeMicroJointIds.size}
          hasMicroJointOverrides={Object.keys(currentSheetOverrides).length > 0}
          onResetMicroJointOverrides={handleResetMicroJointOverrides}
          params={params}
          onChangeParams={setParams}
          onDownloadCnc={handleDownloadCnc}
        />
      </main>
    </div>
  );
}

export default App;
