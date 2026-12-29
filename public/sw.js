/* Service Worker tối giản hỗ trợ cài đặt ứng dụng Windows, không lưu đệm cứng để luôn nhận bản cập nhật mới nhất. */

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request).catch(
        () =>
          new Response(
            '<!doctype html><html lang="vi"><meta charset="utf-8"><title>Mất kết nối mạng</title><body style="font-family:system-ui,sans-serif;background:#0f141b;color:#e6edf5;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div style="text-align:center;max-width:420px;padding:24px"><h1 style="font-size:18px;margin:0 0 8px">Không thể tải ứng dụng</h1><p style="color:#93a4b8;font-size:14px;margin:0">Vui lòng kiểm tra kết nối mạng rồi tải lại trang để dùng phiên bản mới nhất.</p></div></body></html>',
            {
              status: 503,
              headers: { 'Content-Type': 'text/html; charset=utf-8' },
            },
          ),
      ),
    );
  }
});
