export function CadCanvasPanel() {
  return (
    <section className="panel panel-center" aria-label="Canvas CAD 2D và Mô phỏng">
      <div className="panel-header">
        <h2>Canvas CAD 2D + Mô phỏng</h2>
        <div className="sim-toolbar">
          <button type="button" className="btn-ghost" disabled>
            Phát mô phỏng
          </button>
          <button type="button" className="btn-ghost" disabled>
            Đặt lại góc nhìn
          </button>
        </div>
      </div>
      <div className="canvas-stage">
        <div className="canvas-placeholder">
          <p className="empty-title">Khung xem bản vẽ CAD 2D</p>
          <p className="empty-hint">
            Sẵn sàng hiển thị biên dạng cắt, tôn thừa (&gt;= 4mm), đường băm xương 500mm
            và mô phỏng đường chạy dao ở các đợt tiếp theo.
          </p>
        </div>
      </div>
      <div className="panel-footer">
        <span>Quãng đường cắt: —</span>
        <span>Chạy không tải: —</span>
        <span>So sánh chế độ: Chưa chạy</span>
      </div>
    </section>
  );
}
