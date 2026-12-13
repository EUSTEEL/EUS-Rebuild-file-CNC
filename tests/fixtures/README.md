# Thư mục Golden Test Fixtures (`tests/fixtures/`)

Chứa các file mẫu thật từ xưởng để khóa sai số bằng Golden Test trước khi sửa giao diện hoặc thay đổi thuật toán lõi:

- `cnc/` — File mẫu `.CNC` đầu vào/đầu ra chuẩn cho máy **SeYoung** và **Bodor**.
- `pdf/` — File mẫu `.PDF` xuất từ **CAMduct** để kiểm chứng tách trang theo loại tôn / độ dày.

> Lưu ý: Không đưa thông tin khách hàng nhạy cảm nếu chưa ẩn danh. Mọi thay đổi trong `src/core/` bắt buộc chạy qua bộ test đối chiếu với các file mẫu tại đây.
