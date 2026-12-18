# Walkthrough — Yomira (Tokyo Ghoul Theme, 1-Command Installer, Hybrid OCR & BUG-01..BUG-18)

Phiên bản **Yomira (Tokyo Ghoul Edition)** kế thừa toàn bộ nền tảng **Hybrid OCR (PP-OCRv5 ONNX WebGPU/WASM)**, **Auto Missing-Text Recovery**, **Bộ nhớ 4 lớp + Timeline Memory (IndexedDB v2)** và **Rendering Engine đa chế độ**, hoàn chỉnh thêm:
- **Theme Tokyo Ghoul** đồng bộ từ icon extension, Popup, Floating Toolbar gọn nhẹ (giới hạn chiều cao an toàn cho màn hình thấp) tới Callout, SVG leader line, Status badge và Picker.
- **Trình cài đặt GitHub 1 lệnh không cần Node.js / Git** (`install.ps1` cho Windows PowerShell, `install.sh` cho macOS/Linux, `install.cmd` cho Windows CMD).
- **Sửa triệt để BUG-01 → BUG-18**, xác minh bởi **160 / 160 automated tests** và **Chrome 159 thật từ gói ZIP giải nén (11 / 11 check PASS)**.

- **Kế hoạch kỹ thuật nguồn:** `docs/ocr-context-rendering-plan.md`
- **Tài liệu kiến trúc & kiểm thử:** `docs/ocr-architecture.md` · `docs/context-memory.md` · `docs/testing-guide.md`
- **Báo cáo Benchmark A/B/C:** `tools/phase5-verify/BENCHMARK-ABC.md` (`tools/phase5-verify/abc-results.json`)
- **Báo cáo Chrome 159 ZIP E2E mới nhất:** `tools/phase5-verify/e2e-v2-results.json`
- **Gói phát hành ZIP mới nhất (MV3, 0 CDN):** `dist/comiclens-ai-v1.0.0.zip` (`11,747.4 KiB` / `11.47 MiB`, SHA-256 `cdd8bfaff7facbc3dbc404b77c711a601e885b25c9b3c71a824961a1dc35d39b`)
- **Cloudflare Worker Free Gateway (không deploy lại theo quy định):** `https://comiclens-guest-gateway.nhutlmao251.workers.dev` (Version `5d08a749-0e94-4f98-8481-0695618b086b`, gói **Workers Free $0**)

---

## 1. Kết quả sửa đợt ổn định bộ nhớ & E2E mới nhất (`BUG-14` → `BUG-18`)

| ID | Mức độ | Vấn đề gốc | Cách khắc phục đã triển khai | Kiểm chứng |
|---|---|---|---|---|
| **BUG-14** | P0 | Lưu Glossary (kể cả khi không đổi dữ liệu hoặc khóa nhân vật) làm mất `revealedAt` trên bí danh / `nameHistory` → lộ bí danh Chương 80 ngược vào Chương 5 | `applyUserGlossaryEdit()` (`src/core/context-memory.js`) bảo toàn `firstSeen`, `nameHistory`, dated `aliases`, `roleHistory`, `facts` từ bản ghi cũ; `resolveCharacterAtTarget()` kiểm tra từng mục theo `Boolean(entry.locked)` thay vì cờ khóa nhân vật chung; bỏ qua no-op save | PASS (`tests/context-timeline.test.js`: prompt Ch 5 trước & sau lưu/khóa đều có `Secret80 === false`) |
| **BUG-15** | P0 | Dịch lại trang có kết quả giống hệt vẫn kích hoạt `invalidateDownstreamFrom` quá rộng, vô hiệu hóa quan hệ của cặp nhân vật khác ở trang sau | Thêm `diffPageRelationEvents()` so sánh cặp quan hệ chuẩn hóa cũ/mới; `job-queue.js` chỉ đặt `replacePageAt` và `onlyPairKeys` khi quan hệ thực sự đổi; `cache-db.js` chỉ vô hiệu hóa đúng các cặp thuộc `onlyPairKeys` | PASS (`tests/hybrid-integration.test.js`: dịch lại trang 0 giống hệt → trang 1 `c03->c04` vẫn `verified`; đổi `c01->c02` chỉ invalidate `c01->c02`, giữ nguyên `c03->c04`) |
| **BUG-16** | P1 | Mở lại trang từ cache khi `RelationEvent` đã bị vô hiệu hóa không tái xác thực/khôi phục event về `verified` | Lưu `verifiedRelationEvents` tóm gọn trên `cacheEntry`; khi cache hit, `job-queue.js` tái kiểm tra qua `revalidateMergedPage()` với Glossary/khóa hiện tại và truyền `restoreFromCache: true` cho `commitTranslationCompletion()` (`cache-db.js`) chỉ khôi phục cặp chưa khóa & chưa active | PASS (`tests/hybrid-integration.test.js`: `fromCache === true`, `0` AI call, `c03->c04` khôi phục về `verified`) |
| **BUG-17** | P1 | Lưu Glossary gửi toàn bộ mảng `relationships` khiến background coi mọi cặp là đã chỉnh sửa dù người dùng chỉ đổi tên nhân vật hoặc không sửa gì | Thêm `diffGlossaryEdits()` (`context-memory.js`) so sánh từng phần; `SAVE_SERIES_GLOSSARY` (`service-worker.js`) bỏ qua ghi DB khi không có thay đổi và chỉ truyền `changedRelationships + removedRelationships` vào `onlyPairKeys` | PASS (`tests/context-timeline.test.js`: sửa mỗi tên `c01` → `0` quan hệ bị invalidate, `timelineVersion` không tăng) |
| **BUG-18 & Viewport** | P2 | E2E Mixed Page từng cho phép `1..2` request; khung công cụ cố định dưới phải có thể tràn mép trên ở màn hình laptop thấp khi mở cả Options & Glossary | Siết chặt `mixedPageMode2Simultaneous` yêu cầu đúng `mixedCalls === 1`, `repairs === 0`, `masks === 2`, `callouts === 1`, `geoRegions === 3`; thêm `max-height: calc(100vh - 24px)` cho `.cl-shell`/`.cl-bar`, tự đóng Options khi mở Glossary (`floating-toolbar.js`) và thêm check `1280×540` vào E2E | PASS (`tests/rendering.test.js` + **Chrome 159 E2E**: `11/11 PASS`, `top: 65.5px >= 0`) |

---

## 2. Trình cài đặt 1 lệnh & Theme Tokyo Ghoul

- **Cài đặt 1 lệnh không cần Node.js / Git:** [install.ps1](../../install.ps1), [install.sh](../../install.sh), [install.cmd](../../install.cmd), [cli/comiclens.mjs](../../cli/comiclens.mjs).
- **Theme Tokyo Ghoul (Obsidian Black + Kakugan Crimson + Silver-White):** [assets/icons/icon-{16,48,128}.png](../../assets/icons/icon-128.png), [src/popup/popup.css](../../src/popup/popup.css), [src/content/floating-toolbar.js](../../src/content/floating-toolbar.js), [src/content/overlay-renderer.js](../../src/content/overlay-renderer.js), [src/content/page-scanner.js](../../src/content/page-scanner.js).

---

## 3. Kết quả kiểm thử tổng hợp

- **Automated tests (`npm run test:all`):** **160 / 160 PASS** (`140` extension + `20` Cloudflare Worker, `0` failed, `0` skipped, exit code `0`).
- **Syntax & Security:** `49/49` file `.js`/`.mjs` đạt `node --check`; `0` mẫu `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`/`eval`/`new Function` trong `src/`.
- **Real Chrome 159 (`159.0.8154.112`) trên ZIP giải nén (`node tools/phase5-verify/e2e-v2-chrome.mjs`):** **11 / 11 check PASS** (`freshInstall`, `dbV1ToV2Upgrade`, `liveGuestJa`, `rapid20CycleMatrix`, `reloadCacheHit`, `offlineModeSwitch`, `mixedPageMode2Simultaneous`, `shortViewportToolbarClamp`, `multiTabCoexistence`, `swRestartPersistence`, `zeroConsoleErrors`), `Live /v1/translate calls: 2`, `0` console error.

---

## 4. Hạn chế còn tồn tại & Mức độ sẵn sàng

- Chưa chạy benchmark trên 40 trang truyện scan thực tế có bản quyền và chưa đo RAM đọc liên tục 50–100 trang.
- Chưa test trên Microsoft Edge (`msedge.exe` chưa cài trên máy Windows này).
- Chưa nghiệm thu bước đổi authorization code lấy token OpenRouter OAuth bằng tài khoản đăng nhập thật.
- **Mức độ sẵn sàng:** **Beta / Thử nghiệm giới hạn**; sẵn sàng dùng cá nhân, bạn bè và public GitHub repo để thu thập phản hồi truyện thực tế trước khi gắn nhãn Stable `v1.0.0`.
