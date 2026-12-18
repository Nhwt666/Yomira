# Walkthrough — Yomira (Tokyo Ghoul Theme, 1-Command Installer, Hybrid OCR & BUG-01..BUG-13)

Phiên bản **Yomira (Tokyo Ghoul Edition)** kế thừa toàn bộ nền tảng **Hybrid OCR (PP-OCRv5 ONNX WebGPU/WASM)**, **Auto Missing-Text Recovery**, **Bộ nhớ 4 lớp + Timeline Memory (IndexedDB v2)** và **Rendering Engine đa chế độ**, nay được nâng cấp hoàn chỉnh với:
- **Theme Tokyo Ghoul** đồng bộ từ icon extension, Popup, Floating Toolbar gọn nhẹ cho tới Callout, SVG leader line, Status badge và Picker.
- **Trình cài đặt GitHub 1 lệnh không cần Node.js / Git** (`install.ps1` cho Windows PowerShell, `install.sh` cho macOS/Linux, `install.cmd` cho Windows CMD).
- **Sửa triệt để BUG-01 → BUG-13** cùng **lỗi đồng nhất hash canvas 2D trên Chrome (`willReadFrequently`)**, xác minh bởi **156 / 156 automated tests** và **Chrome 159 thật từ gói ZIP giải nén (10 / 10 check PASS)**.

- **Kế hoạch kỹ thuật nguồn:** `docs/ocr-context-rendering-plan.md`
- **Tài liệu kiến trúc & kiểm thử:** `docs/ocr-architecture.md` · `docs/context-memory.md` · `docs/testing-guide.md`
- **Báo cáo Benchmark A/B/C:** `tools/phase5-verify/BENCHMARK-ABC.md` (`tools/phase5-verify/abc-results.json`)
- **Báo cáo Chrome 159 ZIP E2E mới nhất:** `tools/phase5-verify/e2e-v2-results.json`
- **Gói phát hành ZIP mới nhất (MV3, 0 CDN):** `dist/comiclens-ai-v1.0.0.zip` (`11,744.5 KiB` / `11.47 MiB`, SHA-256 `09eef2c5315a23c2eda314be24d115e9ccf7e5821d4f7873e86c8b7347e7a916`)
- **Cloudflare Worker Free Gateway (không deploy lại theo quy định):** `https://comiclens-guest-gateway.nhutlmao251.workers.dev` (Version `5d08a749-0e94-4f98-8481-0695618b086b`, gói **Workers Free $0**)

---

## 1. Trình cài đặt 1 lệnh từ GitHub (Zero Node.js / Git)

- **`install.ps1` (Windows PowerShell):** Hỗ trợ chạy trực tiếp từ GitHub bằng `irm https://raw.githubusercontent.com/Nhwt666/Yomira/main/install.ps1 | iex` lẫn chạy cục bộ `.\install.ps1`. Tự động ưu tiên tải GitHub Release nếu có, fallback về archive `main.zip`, trích xuất sạch đúng `manifest.json`, `src/`, `assets/`, `LICENSE` vào `%LOCALAPPDATA%\Yomira\extension`, kiểm tra `ppocrv5_mobile_det.onnx`, copy đường dẫn vào Clipboard và mở sẵn `chrome://extensions` (hoặc Edge/Brave).
- **`install.sh` (macOS / Linux):** Chạy qua `curl -fsSL https://raw.githubusercontent.com/Nhwt666/Yomira/main/install.sh | bash` với cơ chế tải, xác minh tài nguyên OCR và copy clipboard tương đương.
- **`install.cmd` & `cli/comiclens.mjs`:** `install.cmd` gọi trực tiếp `install.ps1` không cần Node.js; `defaultInstallDir()` trong CLI đồng bộ thư mục đích sang `Yomira\extension`.
- **Test tự động:** `tests/ecosystem.test.js` xác minh chạy trực tiếp `install.ps1 -NoOpen -Offline` trên Windows kiểm tra đủ `manifest.json`, `service-worker.js`, `ppocrv5_mobile_det.onnx` và không copy `worker/` hay `tests/`.

---

## 2. Giao diện tối giản & Theme Tokyo Ghoul

- **Bộ icon mới (`assets/icons/icon-{16,48,128}.png`):** Viền đỏ Kakugan (`#e11d48`) trên nền đen obsidian (`#09070d`), bong bóng thoại trắng bạc Kaneki (`#f4f4f5`) với 2 thanh thoại đỏ thẫm và chấm đỏ Kakugan ở góc phải (`48px`/`128px`).
- **Floating Toolbar (`src/content/floating-toolbar.js`) & Popup (`src/popup/popup.css`):** Nền obsidian mờ (`#09070d` / `#07060a`), viền đỏ crimson mảnh, nút CTA chính gradient đỏ (`#e11d48 → #881337`), đèn trạng thái Kakugan phát sáng nhẹ, thu gọn nút phụ trong ngăn kéo `⚙`.
- **Overlay Renderer & Picker (`src/content/overlay-renderer.js`, `src/content/page-scanner.js`):** Khung Callout, dây nối SVG, badge số thứ tự ở chế độ 480px, badge trạng thái trên trang và khung chọn vùng đều dùng hệ màu crimson/obsidian; giữ riêng màu hổ phách `#fbbf24` / `#f59e0b` cho cảnh báo `⚠ Kiểm tra xưng hô` (`needsReview`) để không bị lẫn với màu theme.

---

## 3. Kết quả sửa lỗi gần nhất (`BUG-10` → `BUG-13` & Chrome Canvas Cache)

| ID | Mức độ | Vấn đề gốc | Cách khắc phục đã triển khai | Kiểm chứng |
|---|---|---|---|---|
| **BUG-10** | P0 | `resolvePrePageContext()` dùng thẳng `snapshots[pageIndex - 1]` hoặc chương trước mà không kiểm tra `needsReview` / `invalidated` | Thêm `isValidSnapshot()`, bỏ qua mọi snapshot `needsReview` hoặc `invalidated` trong cùng chương và nối chương, lùi về snapshot hợp lệ gần nhất và bật `missingContext: true` (`src/core/context-memory.js`) | PASS (`tests/context-timeline.test.js`) |
| **BUG-11** | P0 | `forceRetranslate` chỉ vô hiệu hóa sự kiện *sau* trang hiện tại, giữ lại quan hệ sai trên chính trang đang dịch lại | Truyền `replacePageAt` từ `job-queue.js` sang `commitTranslationCompletion()` (`cache-db.js`) để vô hiệu hóa `RelationEvent` cũ của chính trang đó và dựng lại `seriesMemory.relationships` trong cùng transaction | PASS (`tests/context-timeline.test.js` + `tests/hybrid-integration.test.js`) |
| **BUG-12** | P1 | `hashPrePageContext()` chưa đưa nhân vật/quan hệ AI đã xác thực vào hash; cache-hit dùng `seriesMemory` thô | `hashPrePageContext()` băm tất định `effectiveCharacters`, `effectiveRelationships`, `lockedTerms`, `sceneSummary`, `recentLines`, `missingContext`, `glossaryVersion` (đã sắp xếp, bỏ timestamp); cache-hit dùng `resolvePostPageTimelineState()` | PASS (`tests/context-timeline.test.js`) |
| **BUG-13** | P1 | Nhánh Webtoon `preSliced` thiếu `sampleRegionRgba`, bỏ qua `isLikelyBackgroundTexture()` trước bước dịch bù | Thêm `samplePreSlicedRegionRgba()` trong `image-pipeline.js`, nối vào `prepared.sampleRegionRgba` và gọi lọc họa tiết trước repair ở `job-queue.js` | PASS (`tests/ocr-cv.test.js` + `tests/hybrid-integration.test.js`) |
| **Canvas Hash** | P1 | `canvas.getContext('2d')` và `{ willReadFrequently: true }` cho byte JPEG khác nhau sau WebGPU/F5 gây miss cache | Thống nhất `canvas.getContext('2d', { willReadFrequently: true })` trong `extractPagePayload()` và `encodeSliceAt()` (`src/content/page-scanner.js`) | PASS (Chrome 159 E2E: `reloadCacheHit.ok === true`, `extraTranslateRequests: 0`) |

*(Toàn bộ 9 bản sửa `BUG-01` → `BUG-09` của đợt ổn định trước vẫn giữ nguyên hiệu lực và được kiểm thử đầy đủ.)*

---

## 4. Kết quả kiểm thử tự động & Chrome 159 ZIP E2E mới nhất

- **Automated tests (`npm run test:all`):** **156 / 156 PASS** (`136` extension + `20` Cloudflare Worker, `0` failed, exit code `0`).
- **Syntax & Security:** `49/49` file `.js`/`.mjs` đạt `node --check`; `0` mẫu `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`/`eval`/`new Function` trong `src/`.
- **Real Chrome 159 (`159.0.8154.112`) trên ZIP giải nén (`node tools/phase5-verify/e2e-v2-chrome.mjs`):** **10 / 10 check PASS** (`freshInstall`, `dbV1ToV2Upgrade`, `liveGuestJa`, `rapid20CycleMatrix`, `reloadCacheHit`, `offlineModeSwitch`, `mixedPageMode2Simultaneous`, `multiTabCoexistence`, `swRestartPersistence`, `zeroConsoleErrors`), `Live /v1/translate calls: 2`, `0` console error.
- **Ảnh kiểm chứng giao diện Tokyo Ghoul:** `docs/images/mode2-smart-mask.png`, `docs/images/mode1-callout.png`, `docs/images/narrow-480-callout.png`.

---

## 5. Hạn chế còn tồn tại & Mức độ sẵn sàng

- Chưa chạy benchmark trên 40 trang truyện scan thực tế có bản quyền và chưa đo RAM đọc liên tục 50–100 trang.
- Chưa test trên Microsoft Edge (`msedge.exe` chưa cài trên máy Windows này).
- Chưa nghiệm thu bước đổi authorization code lấy token OpenRouter OAuth bằng tài khoản đăng nhập thật.
- **Mức độ sẵn sàng:** **Beta / Thử nghiệm giới hạn (Release Candidate)**; chưa gắn nhãn Stable `v1.0.0` cho tới khi hoàn thành benchmark truyện scan thật, đo RAM phiên dài, kiểm thử Edge và nghiệm thu OAuth sống.
