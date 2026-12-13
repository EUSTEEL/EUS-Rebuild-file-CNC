export function SheetListPanel() {
  return (
    <aside className="panel panel-left" aria-label="Danh sách tấm">
      <div className="panel-header">
        <h2>Danh sách tấm</h2>
        <span className="badge">0 tấm</span>
      </div>
      <div className="panel-body">
        <div className="empty-box">
          <p className="empty-title">Chưa có file đầu vào</p>
          <p className="empty-hint">
            Khu vực hiển thị danh sách tấm từ file <code>.CNC</code> (SeYoung/Bodor)
            hoặc nhóm trang <code>.PDF</code> CAMduct theo loại tôn.
          </p>
        </div>
      </div>
    </aside>
  );
}
