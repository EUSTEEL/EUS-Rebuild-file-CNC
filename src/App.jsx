import { SheetListPanel } from './components/SheetListPanel.jsx';
import { CadCanvasPanel } from './components/CadCanvasPanel.jsx';
import { ParametersPanel } from './components/ParametersPanel.jsx';
import './App.css';

export function App() {
  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="app-brand">
          <h1>EUS-Rebuild-file-CNC</h1>
          <span className="phase-tag">Đợt 0 — Khung kiến trúc</span>
        </div>
        <div className="header-actions">
          <button type="button" className="btn-primary" disabled>
            Nạp file .CNC / .PDF
          </button>
          <button type="button" className="btn-secondary" disabled>
            Xuất file kết quả
          </button>
        </div>
      </header>

      <main className="workspace-grid">
        <SheetListPanel />
        <CadCanvasPanel />
        <ParametersPanel />
      </main>
    </div>
  );
}

export default App;
