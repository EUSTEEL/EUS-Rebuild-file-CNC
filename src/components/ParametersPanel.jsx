export function ParametersPanel() {
  return (
    <aside className="panel panel-right" aria-label="Bảng thông số">
      <div className="panel-header">
        <h2>Bảng thông số</h2>
      </div>
      <div className="panel-body params-list">
        <div className="param-field">
          <label htmlFor="machine-select">Dòng máy CNC</label>
          <select id="machine-select" defaultValue="" disabled>
            <option value="">-- Chưa chọn --</option>
          </select>
        </div>

        <div className="param-field">
          <label htmlFor="cut-mode-select">Chế độ cắt</label>
          <select id="cut-mode-select" defaultValue="" disabled>
            <option value="">-- Chưa chọn --</option>
          </select>
        </div>

        <div className="param-field">
          <label htmlFor="material-select">Loại tôn / Độ dày</label>
          <select id="material-select" defaultValue="" disabled>
            <option value="">-- Chưa chọn --</option>
          </select>
        </div>

        <div className="guardrail-note">
          <p className="note-title">Rào chắn kỹ thuật Đợt 0</p>
          <ul>
            <li>Tọa độ SeYoung: đúng 1 chữ số thập phân</li>
            <li>Khe tôn thừa tối thiểu: &gt;= 4mm</li>
            <li>Bước băm xương: 500mm</li>
            <li>Tách trang PDF CAMduct theo loại tôn</li>
          </ul>
        </div>
      </div>
    </aside>
  );
}
