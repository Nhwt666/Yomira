# Walkthrough — Yomira (UI Redesign, Hybrid OCR, Timeline Context & Stabilization BUG-01..BUG-13)

Phiên bản **Yomira** kế thừa toàn bộ nền tảng **Hybrid OCR (PP-OCRv5 ONNX WebGPU/WASM)**, **Auto Missing-Text Recovery**, **Bộ nhớ 4 lớp + Timeline Memory (IndexedDB v2)** và **Rendering Engine đa chế độ**, nay được nâng cấp thêm giao diện tối giản hiện đại (dark-glass), **đổi thương hiệu hiển thị sang Yomira** (giữ nguyên toàn bộ key lưu trữ/DOM/CLI để tương thích 100% nâng cấp từ ComicLens AI), **sửa triệt để thêm 4 lỗi review (`BUG-10` → `BUG-13`)** cùng **lỗi đồng nhất hash canvas 2D trên Chrome (`willReadFrequently`)**, và xác minh lại toàn diện bằng **156 / 156 automated tests** + **Chrome 159 thật từ gói ZIP giải nén (10 / 10 check PASS)**.

- **Kế hoạch kỹ thuật nguồn:** `docs/ocr-context-rendering-plan.md`
- **Tài liệu kiến trúc & kiểm thử:** `docs/ocr-architecture.md` · `docs/context-memory.md` · `docs/testing-guide.md`
- **Báo cáo Benchmark A/B/C:** `tools/phase5-verify/BENCHMARK-ABC.md` (`tools/phase5-verify/abc-results.json`)
- **Báo cáo Chrome 159 ZIP E2E mới nhất:** `tools/phase5-verify/e2e-v2-results.json`
- **Gói phát hành ZIP mới nhất (MV3, 0 CDN):** `dist/comiclens-ai-v1.0.0.zip` (`11,728.3 KiB` / `11.45 MiB`, SHA-256 `12e45d12fde7feb8e8b11d1dbfc2dfdea4620527b7d6c38e087e8ba87eaf697b`)
- **Cloudflare Worker Free Gateway (không deploy lại theo quy định):** `https://comiclens-guest-gateway.nhutlmao251.workers.dev` (Version `5d08a749-0e94-4f98-8481-0695618b086b`, gói **Workers Free $0**)

---

## 1. Đổi thương hiệu & Đơn giản hóa giao diện Yomira

- **Rebrand bề mặt hiển thị sang Yomira:** Cập nhật `manifest.json`, `src/popup/popup.html`, `src/popup/popup.css`, `src/popup/popup.js`, `src/content/floating-toolbar.js`, `src/content/content-main.js`, `src/content/page-scanner.js`, `src/background/service-worker.js` và `cli/comiclens.mjs`. Giữ nguyên toàn bộ key nội bộ (`ComicLensDB`, `comiclens_settings`, `#comiclens-toolbar-host`, `.comiclens-overlay-root`, các `#id` của popup và tên lệnh CLI) để không làm hỏng dữ liệu hoặc nâng cấp của người dùng.
- **Floating Toolbar tối giản (`src/content/floating-toolbar.js`):** Thu gọn từ bảng nhiều hàng dày nút xuống thẻ kính mờ `274px` chỉ hiện **2 nút thao tác chính (`Dịch trang` + `↻ Dịch lại`)**, **thanh chuyển 3 chế độ (`Bản gốc | Callout | Đè chữ`)** và dải trạng thái; các công cụ phụ (`Tạm dừng`, `Chọn ảnh`, `Chụp vùng`, `Glossary`, hướng đọc, văn phong, `SFX`, `Cuộn dịch`, telemetry) nằm gọn trong ngăn kéo **`⚙`** có thể bật/tắt.
- **Popup hiện đại (`src/popup/popup.css`):** Làm mới bảng màu dark-glass, tương phản cao và bố cục thẻ gọn hơn.

---

## 2. Kết quả sửa các lỗi mới (`BUG-10` → `BUG-13` & Chrome Canvas Cache)

| ID | Mức độ | Vấn đề gốc | Cách khắc phục đã triển khai | Kiểm chứng |
|---|---|---|---|---|
| **BUG-10** | P0 | `resolvePrePageContext()` dùng thẳng `snapshots[pageIndex - 1]` hoặc chương trước mà không kiểm tra `needsReview` / `invalidated` → ngữ cảnh hỏng tiếp tục truyền sang trang/chương sau | Thêm `isValidSnapshot()`, bỏ qua mọi snapshot `needsReview === true` hoặc `invalidated === true` cả trong cùng chương lẫn nối chương (`prevChapterState`), lùi về snapshot hợp lệ gần nhất và bật `missingContext: true` khi có khoảng trống (`src/core/context-memory.js`) | PASS (`tests/context-timeline.test.js`: `resolvePrePageContext NEVER reuses needsReview or invalidated snapshots`) |
| **BUG-11** | P0 | `forceRetranslate` chỉ vô hiệu hóa sự kiện *sau* trang hiện tại (`inclusive: false`), khiến quan hệ sai đã ghi trên chính trang đang dịch lại không bị xóa nếu lần dịch mới không còn bằng chứng | Truyền `replacePageAt: { chapterOrder, pageIndex }` khi `forceRetranslate` (`src/background/job-queue.js`); `commitTranslationCompletion()` (`src/background/cache-db.js`) nguyên tử hóa việc vô hiệu hóa các `RelationEvent` cũ của chính trang đó, bảo toàn sự kiện trang khác và khóa tay người dùng, rồi dựng lại `seriesMemory.relationships` trong cùng một IndexedDB transaction | PASS (`tests/context-timeline.test.js` + `tests/hybrid-integration.test.js`: quan hệ sai cũ bị xóa sạch khỏi IndexedDB sau dịch lại) |
| **BUG-12** | P1 | `hashPrePageContext()` chưa đưa danh sách nhân vật hiệu lực và quan hệ AI đã xác thực vào hash → thay đổi quan hệ không làm vô hiệu cache; cache-hit dùng `seriesMemory` thô thay vì trạng thái post-page | `hashPrePageContext()` băm tất định `effectiveCharacters`, `effectiveRelationships` (cả AI-verified lẫn khóa tay), `lockedTerms`, `sceneSummary`, `recentLines`, `missingContext`, `glossaryVersion` (đã sắp xếp, bỏ timestamp/eventId); nhánh cache-hit trong `job-queue.js` dùng `resolvePostPageTimelineState()` | PASS (`tests/context-timeline.test.js`: thay đổi quan hệ AI tạo hash mới, dữ liệu đảo thứ tự vẫn ra cùng hash) |
| **BUG-13** | P1 | Nhánh Webtoon `preSliced` thiếu `sampleRegionRgba`, làm `isLikelyBackgroundTexture()` bị bỏ qua trước bước dịch bù | Thêm `samplePreSlicedRegionRgba()` trong `src/background/image-pipeline.js` giải mã từng lát cắt tối thiểu theo vùng giao (`dispose()` ngay sau khi lấy pixel), nối vào `prepared.sampleRegionRgba` và gọi `await` bộ lọc họa tiết trước repair ở `job-queue.js` | PASS (`tests/ocr-cv.test.js` + `tests/hybrid-integration.test.js`: họa tiết sọc/screentone trên ảnh `preSliced` bị lọc, `0` request dịch bù) |
| **Canvas Hash** | P1 | Trên Chrome 159 thật, `canvas.getContext('2d')` (GPU Skia -> SHA-256 `68eba56b`) và `{ willReadFrequently: true }` (CPU Skia -> `8746eaf9`) cho byte JPEG khác nhau sau WebGPU/reload → làm miss cache khi F5 | Thống nhất `canvas.getContext('2d', { willReadFrequently: true })` trong `extractPagePayload()` và `encodeSliceAt()` (`src/content/page-scanner.js`) | PASS (**Chrome 159 E2E thật**: `reloadCacheHit.ok === true`, `extraTranslateRequests: 0` sau F5) |

---

## 3. Tóm tắt 9 lỗi đợt ổn định trước (`BUG-01` → `BUG-09`, giữ nguyên hiệu lực)

- **BUG-01 (`context-memory.js`):** Lọc nhân vật, tên, bí danh, vai trò, dữ kiện theo mốc `<= target`; không lộ danh tính tương lai khi quay lại chương cũ.
- **BUG-02 (`context-memory.js`, `job-queue.js`):** Tách `resolvePrePageTimelineState`, `resolveBeforeBubbleTimelineState`, `resolvePostPageTimelineState`; sự kiện cuối trang không rò lên đầu trang.
- **BUG-03 (`job-queue.js`, `content-main.js`):** Tách `DONE` / `PARTIAL` / `NEEDS_REVIEW` / `FAILED`; trang thiếu câu dịch bù không ghi `translationCache` hoàn chỉnh và không prefetch.
- **BUG-04 (`relationship-policy.js`, `context-memory.js`, `overlay-renderer.js`):** Lọc câu `lockedViolation` / `needsReview` khỏi `recentLines`/`sceneSummary`, hiển thị cảnh báo `⚠ Kiểm tra xưng hô`.
- **BUG-05 (`cache-db.js`, `job-queue.js`, `service-worker.js`):** Nối `expectedTimelineVersion` và `invalidateSeriesTimelineFrom()` trên commit/sửa Glossary/dịch lại.
- **BUG-06 & BUG-07 (`job-queue.js`):** Lưu `recoveredBubbles` và danh sách `requested`/`resolved`/`unresolved` theo từng `regionId` trong `repair_states` để không mất câu khi SW restart.
- **BUG-08 (`job-queue.js`):** Dừng gọi AI dịch bù nếu ghi checkpoint `repair_states` vào IndexedDB thất bại.
- **BUG-09 (`text-regions.js`, `image-pipeline.js`):** Thêm `isLikelyBackgroundTexture()` + `sampleRegionRgba()` chặn họa tiết/tóc/screentone trước khi tạo collage dịch bù.

---

## 4. Kết quả kiểm thử tự động & Chrome 159 ZIP E2E mới nhất

- **Automated tests (`npm run test:all`):** **156 / 156 PASS** (`136` extension + `20` Cloudflare Worker, `0` failed, exit code `0`).
- **Syntax & Security:** `49/49` file `.js`/`.mjs` trong `src`, `tests`, `worker`, `cli`, `scripts` đạt `node --check`; `0` mẫu `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`/`eval`/`new Function` trong `src/`.
- **Real Chrome 159 (`159.0.8154.112`) trên ZIP giải nén (`node tools/phase5-verify/e2e-v2-chrome.mjs`):** **10 / 10 check PASS** (`freshInstall`, `dbV1ToV2Upgrade`, `liveGuestJa`, `rapid20CycleMatrix`, `reloadCacheHit` với `extraTranslateRequests: 0`, `offlineModeSwitch`, `mixedPageMode2Simultaneous` với `2` Smart Mask + `1` Callout fallback + `repairs: []`, `multiTabCoexistence`, `swRestartPersistence`, `zeroConsoleErrors`), `Live /v1/translate calls: 2`, `0` console error trên SW / Popup / Reader / Tab 2.
- **Ảnh kiểm chứng trực quan vừa chụp:** `docs/images/mode2-smart-mask.png`, `docs/images/mode1-callout.png`, `docs/images/narrow-480-callout.png` (giao diện Yomira gọn gàng, không cắt chữ, không tràn ngang ở 480px).

---

## 5. Hạn chế còn tồn tại & Mức độ sẵn sàng

- Chưa chạy benchmark trên 40 trang truyện scan thực tế có bản quyền và chưa đo RAM đọc liên tục 50–100 trang.
- Chưa test trên Microsoft Edge (`msedge.exe` chưa cài trên máy Windows này).
- Chưa nghiệm thu bước đổi authorization code lấy token OpenRouter OAuth bằng tài khoản đăng nhập thật.
- **Mức độ sẵn sàng:** **Beta / Thử nghiệm giới hạn (Release Candidate)**; chưa gắn nhãn Stable `v1.0.0` cho tới khi hoàn thành benchmark truyện scan thật, đo RAM phiên dài, kiểm thử Edge và nghiệm thu OAuth sống.
