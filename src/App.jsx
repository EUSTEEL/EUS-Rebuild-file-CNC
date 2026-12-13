import { useMemo, useRef, useState } from 'react';
import {
  CNC_GUARDRAILS,
  adjustRipCut,
  generateSeYoungCnc,
  parseSeYoungCnc,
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
};

let sheetSeq = 1;

export function App() {
  const [rawSheets, setRawSheets] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [params, setParams] = useState(INITIAL_PARAMS);
  const [loadingSample, setLoadingSample] = useState(null);
  const [errorMsg, setErrorMsg] = useState(null);
  const headerInputRef = useRef(null);

  const addParsedSheets = (filesData) => {
    if (!filesData.length) return;
    const created = filesData.map((file) => ({
      id: `sheet-${sheetSeq++}`,
      name: file.name,
      rawText: file.rawText,
      parsed: parseSeYoungCnc(file.rawText),
    }));
    setRawSheets((prev) => [...prev, ...created]);
    setSelectedId(created[0].id);
    setErrorMsg(null);
  };

  const handleUploadFiles = async (fileList) => {
    try {
      const loaded = await readCncFiles(fileList);
      if (loaded.length === 0) {
        setErrorMsg('Vui lòng chọn file có đuôi .CNC.');
        return;
      }
      addParsedSheets(loaded);
    } catch (err) {
      setErrorMsg(err?.message || 'Lỗi đọc file .CNC.');
    }
  };

  const handleLoadSample = async (filename) => {
    setLoadingSample(filename);
    setErrorMsg(null);
    try {
      const loaded = await loadSampleCncFile(filename);
      addParsedSheets([loaded]);
    } catch (err) {
      setErrorMsg(err?.message || `Không nạp được file mẫu ${filename}.`);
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

  const handleDownloadCnc = () => {
    if (!selectedSheet || !adjustedResult) return;
    const outputText = generateSeYoungCnc(adjustedResult.program);
    exportCncFile(outputText, buildRebuiltFilename(selectedSheet.name));
  };

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="app-brand">
          <h1>EUS-Rebuild-file-CNC</h1>
          <span className="phase-tag">Đợt 1 — Lõi SeYoung &amp; CAD 2D</span>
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
            Nạp file .CNC
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={!selectedSheet}
            onClick={handleDownloadCnc}
          >
            Tải .CNC đã sửa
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
          params={params}
        />
        <ParametersPanel
          sheet={selectedSheet}
          validation={selectedSheet?.validation ?? null}
          ripCutInfo={adjustedResult?.ripCutInfo ?? null}
          params={params}
          onChangeParams={setParams}
          onDownloadCnc={handleDownloadCnc}
        />
      </main>
    </div>
  );
}

export default App;
