# Walkthrough — ComicLens AI (Hybrid OCR, Timeline Context & Stabilization BUG-01..BUG-09)

Toàn bộ kiến trúc **Hybrid OCR (PP-OCRv5 ONNX WebGPU/WASM)**, **Auto Missing-Text Recovery**, **Bộ nhớ 4 lớp + Timeline Memory (IndexedDB v2)**, **Rendering Engine đa chế độ** và đợt ổn định **sửa triệt để cả 9 lỗi review độc lập (`BUG-01` → `BUG-09`)** qua 4 phase (Phase A → Phase D) đã được triển khai, kiểm chứng bằng **150/150 automated tests** (kiểm tra cả giá trị trả về lẫn trạng thái IndexedDB thực tế) và xác minh trực tiếp trên **Google Chrome 159 thật từ gói ZIP đã giải nén (10/10 check PASS)**.

- **Kế hoạch kỹ thuật nguồn:** `docs/ocr-context-rendering-plan.md`
- **Tài liệu kiến trúc & kiểm thử:** `docs/ocr-architecture.md` · `docs/context-memory.md` · `docs/testing-guide.md`
- **Báo cáo Benchmark A/B/C:** `tools/phase5-verify/BENCHMARK-ABC.md` (`tools/phase5-verify/abc-results.json`)
- **Báo cáo Chrome 159 ZIP E2E mới nhất:** `tools/phase5-verify/e2e-v2-results.json`
- **Gói phát hành ZIP mới nhất (MV3, 0 CDN):** `dist/comiclens-ai-v1.0.0.zip` (`11,725.0 KiB` / `11.45 MiB`, SHA-256 `a8e7ed5d1d79443a3803fc31ec212cc472bf3b3c673e905c735c9ff58d33a96f`)
- **Cloudflare Worker Free Gateway (không deploy lại theo quy định):** `https://comiclens-guest-gateway.nhutlmao251.workers.dev` (Version `5d08a749-0e94-4f98-8481-0695618b086b`, gói **Workers Free $0**)

---

## 1. Kết quả sửa toàn bộ 9 lỗi đợt ổn định (Phase A → Phase D)

| ID | Mức độ | Vấn đề gốc | Cách khắc phục đã triển khai | Kiểm chứng |
|---|---|---|---|---|
| **BUG-01** | P0 | `resolveTimelineStateAt()` giữ nguyên `characters` toàn truyện → lộ tên thật/bí danh/vai trò tương lai vào chương cũ | Bổ sung lịch sử gắn mốc thời gian (`firstSeen`, `nameHistory`, `aliases: [{ value, revealedAt }]`, `roleHistory`, `facts`) trong `src/core/context-memory.js`; truyền `timelinePoint` từ `job-queue.js` → `cache-db.js` → `mergeSeriesMemory()`; lọc chặt `<= target` trước khi build prompt | PASS (`tests/context-timeline.test.js`: `Future alias in ch5 prompt === false`) |
| **BUG-02** | P0 | `resolveTimelineStateAt()` mặc định `bubbleOrder = MAX_SAFE_INTEGER` → sự kiện cuối trang rò vào đầu trang khi dịch lại | Đổi mặc định `bubbleOrder = 0`, tách `resolvePrePageTimelineState`, `resolveBeforeBubbleTimelineState`, `resolvePostPageTimelineState`; nối `resolvePrePageTimelineState` trong `job-queue.js`; `relationship-policy.js` gắn `bubbleOrder` đúng câu thoại đầu tiên dùng cặp đại từ mới | PASS (`tests/context-timeline.test.js`: `same page future event count === 0`) |
| **BUG-03** | P0 | Dịch bù thất bại vẫn ghi `translationCache`, tăng `chapterProgress`, `partialWarning = ""` và vẫn prefetch trang sau | Tách `pageStatus` (`DONE` / `PARTIAL` / `NEEDS_REVIEW` / `FAILED`), yêu cầu `isCompletePage = !isPartialCapture && failedSlices === 0 && !unresolvedMissingText && !hasLockedViolations`; khi `PARTIAL` giữ câu đã dịch, không ghi cache/tiến độ, chặn `translatedKeys` & prefetch trong `content-main.js` | PASS (`tests/hybrid-integration.test.js` + `tests/rendering.test.js`, kiểm tra trực tiếp IndexedDB `translationCache === null`, `chapterProgress === null`) |
| **BUG-04** | P0 | Câu vi phạm khóa xưng hô (`lockedViolation` / `needsReview`) vẫn vào `recentLines`, cache và không hiện cảnh báo UI | Lọc ở cả 4 tầng: `sanitizeSceneSummary` (`relationship-policy.js`), `buildPostPageSnapshot` (`context-memory.js`), `pageStatus = 'NEEDS_REVIEW'` + không ghi cache/progress (`job-queue.js`), viền cam + huy hiệu `⚠ Kiểm tra xưng hô` ở Mode 1 Callout, Narrow List và Mode 2 Smart Mask (`overlay-renderer.js`) | PASS (`tests/context-timeline.test.js` + `tests/hybrid-integration.test.js` + `tests/rendering.test.js`) |
| **BUG-05** | P1 | `expectedTimelineVersion` chưa truyền từ `job-queue.js`, và `invalidateTimelineFrom()` chưa nối luồng production | Truyền `expectedTimelineVersion` vào `commitTranslationCompletion`; thêm `invalidateSeriesTimelineFrom()` nguyên tử trong `cache-db.js`, nối vào `SAVE_SERIES_GLOSSARY` (`service-worker.js`) và `forceRetranslate` (`job-queue.js`) | PASS (`tests/context-timeline.test.js` + `tests/hybrid-integration.test.js`: hủy `TIMELINE_VERSION_CHANGED` + vô hiệu hóa event/snapshot sau) |
| **BUG-06** | P1 | SW restart sau khi ghi `status: 'merged'` nhưng trước commit trang làm mất câu dịch bù | Lưu `recoveredBubbles` (JSON, 0 ảnh raw) trong `repair_states`, đọc `listRepairStatesForJob()` và rehydrate câu đã bù khi khôi phục job mà không gọi lại AI; thu gọn `recoveredBubbles: []` sau commit sạch | PASS (`tests/hybrid-integration.test.js`: `0` AI call sau restart, giữ đủ 2 thoại) |
| **BUG-07** | P1 | Biến boolean `repairMergedAny` đánh dấu `'merged'` dù mới bù được 1/3 vùng thiếu | Theo dõi theo từng `regionId`: `{ requested, resolved, unresolved, recoveredBubbles }`; chỉ `'merged'` khi `unresolved.length === 0`, ngược lại `'partial'` / `'unresolved'` và `pageStatus = 'PARTIAL'` | PASS (`tests/hybrid-integration.test.js`: 1/3 phục hồi → `status: 'partial'`, `resolved: 1`, `unresolved: 2`, `cache === null`) |
| **BUG-08** | P1 | `putRepairState(...).catch(() => {})` nuốt lỗi IndexedDB rồi vẫn gọi API dịch bù | Bọc `try/catch` bắt buộc quanh `putRepairState(reservedState)` và `putRepairState(sentState)`: nếu ghi thất bại thì hủy bước dịch bù **trước** khi gọi AI / `recordRequest` và trả `PARTIAL` | PASS (`tests/hybrid-integration.test.js`: `QuotaExceededError` → `apiCalls === 1`, `0` request dịch bù) |
| **BUG-09** | P2 | PP-OCRv5 nhận nhầm họa tiết sọc/tóc/screentone thành chữ, gọi thêm dịch bù giả (`#3`) | Bổ sung `isLikelyBackgroundTexture()` trong `src/core/text-regions.js` (tự tương quan hồi đỉnh `maxLag=32`, mật độ cạnh từng phía viền ngoài) + `sampleRegionRgba()` trong `src/background/image-pipeline.js` lọc trước khi tạo collage dịch bù | PASS (`tests/ocr-cv.test.js` + **Chrome 159 E2E thật**: `0` Callout `#3` giả, `translateCallsTotal: 2`, `repairs: []`) |
| **Bonus UI** | P2 | CSS `zoom: 1.5` gây nhân đôi tọa độ overlay & tràn ngang khi có `<meta name="viewport">` | Hiệu chuẩn `getDocumentCssZoom()` trong `src/content/overlay-renderer.js` + thêm `<meta name="viewport">` vào harness 480px | PASS (Chrome 159 E2E 20 vòng across `1280px (75%/100%/150%)` & `480px`: `0` tràn ngang) |

---

## 2. Kết quả kiểm thử tự động & Chrome 159 ZIP E2E

- **Automated tests (`npm run test:all`):** **150 / 150 PASS** (`130` extension + `20` Cloudflare Worker, `0` failed, exit code `0`).
- **Syntax & Security:** `48/48` file JS/MJS đạt `node --check`; `0` mẫu `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`/`eval`/`new Function` trong `src/`.
- **Real Chrome 159 (`159.0.8154.112`) trên ZIP giải nén:** **10 / 10 check PASS** (`freshInstall`, `dbV1ToV2Upgrade`, `liveGuestJa`, `rapid20CycleMatrix`, `reloadCacheHit`, `offlineModeSwitch`, `mixedPageMode2Simultaneous`, `multiTabCoexistence`, `swRestartPersistence`, `zeroConsoleErrors`), `Live /v1/translate calls: 2`, `0` console error trên SW / Popup / Reader / Tab 2.

---

## 3. Hạn chế còn tồn tại & Mức độ sẵn sàng

- Chưa chạy benchmark trên 40 trang truyện scan thực tế có bản quyền và chưa đo RAM đọc liên tục 50–100 trang.
- Chưa test trên Microsoft Edge (`msedge.exe` chưa cài trên máy Windows này).
- Chưa nghiệm thu bước đổi token OpenRouter OAuth bằng tài khoản đăng nhập thật.
- **Mức độ sẵn sàng:** **Public Beta / Release Candidate (RC)**; toàn bộ 9 lỗi review (`BUG-01` → `BUG-09`) đã được đóng hoàn chỉnh và xác minh bằng test trạng thái DB + Chrome 159 thật.
