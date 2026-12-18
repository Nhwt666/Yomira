# Walkthrough — Yomira (Tokyo Ghoul Theme, 1-Command Installer, Hybrid OCR & BUG-01..BUG-23)

Phiên bản **Yomira (Tokyo Ghoul Edition)** kế thừa toàn bộ nền tảng **Hybrid OCR (PP-OCRv5 ONNX WebGPU/WASM)**, **Auto Missing-Text Recovery**, **Bộ nhớ 4 lớp + Timeline Memory (IndexedDB v2)** và **Rendering Engine đa chế độ**, hoàn chỉnh thêm:
- **Theme Tokyo Ghoul** đồng bộ từ icon extension, Popup, Floating Toolbar gọn nhẹ (giới hạn chiều cao an toàn cho màn hình thấp) tới Callout, SVG leader line, Status badge và Picker.
- **Trình cài đặt GitHub 1 lệnh không cần Node.js / Git** (`install.ps1` cho Windows PowerShell, `install.sh` cho macOS/Linux, `install.cmd` cho Windows CMD).
- **Sửa triệt để BUG-01 → BUG-23**, xác minh bởi **165 / 165 automated tests** (`145` extension + `20` Cloudflare Worker).

- **Kế hoạch kỹ thuật nguồn:** `docs/ocr-context-rendering-plan.md`
- **Tài liệu kiến trúc & kiểm thử:** `docs/ocr-architecture.md` · `docs/context-memory.md` · `docs/testing-guide.md`
- **Báo cáo Benchmark A/B/C:** `tools/phase5-verify/BENCHMARK-ABC.md` (`tools/phase5-verify/abc-results.json`)
- **Báo cáo Chrome 159 ZIP E2E mới nhất (chưa chạy lại trong vòng sửa Glossary/Timeline f65f0a6):** `tools/phase5-verify/e2e-v2-results.json` (`11/11 PASS`)
- **Gói phát hành ZIP mới nhất (MV3, 0 CDN):** `dist/comiclens-ai-v1.0.0.zip` (`11,750.2 KiB` / `11.47 MiB`, SHA-256 `6f32f6ab394fb86bda0b0f1f334e644e4969ad4415bcfc8bb5dced656869c916`)
- **Cloudflare Worker Free Gateway (không deploy lại theo quy định):** `https://comiclens-guest-gateway.nhutlmao251.workers.dev` (Version `5d08a749-0e94-4f98-8481-0695618b086b`, gói **Workers Free $0**)

---

## 1. Kết quả sửa đợt ổn định Glossary & Timeline mới nhất (`BUG-19` → `BUG-23`)

| ID | Mức độ | Vấn đề gốc | Cách khắc phục đã triển khai | Kiểm chứng |
|---|---|---|---|---|
| **BUG-19** | P1 | Lưu Glossary từ tab cũ gửi toàn bộ bản sao mảng nhân vật/quan hệ → làm mất nhân vật mới (`C`) và quan hệ (`C->B`) vừa phát hiện ở Tab 2 / AI nền | Chuyển `FloatingToolbar._renderGlossaryDrawer()` sang gửi patch tối thiểu (`baseGlossaryVersion`, `updatedCharacters`, `removedCharacterIds`, `updatedRelationships`, `removedRelationshipKeys`); `content-main.js` chuyển tiếp patch; `diffGlossaryEdits()` & `applyUserGlossaryEdit()` gộp đúng phần thay đổi/xóa rõ ràng lên trạng thái mới nhất (giữ tương thích ngược mảng đầy đủ có `baseCharacterIds`/`baseRelationshipKeys`) | PASS (`tests/context-timeline.test.js`, `tests/rendering.test.js`, `tests/integration.test.js` Scenario 20) |
| **BUG-20** | P1 | Xưng hô do người dùng chỉnh tay nhưng chưa bật `locked` mất metadata thời gian và bị `resolveTimelineStateAt()` coi là `unverifiedLegacy` → mất khỏi prompt | Đóng dấu `source: 'user'` (và giữ `effectiveFrom` / `chapterOrder` nếu có) trong `applyUserGlossaryEdit()`; `resolveTimelineStateAt()` đưa `source: 'user'` vào `relMap` (vẫn cho phép AI event xác thực sau đó tiến hóa nếu `locked: false`, và luôn bảo vệ tuyệt đối nếu `locked: true`); `commitTranslationCompletion()` giữ lại `source: 'user'` khi rebuild `relationships` | PASS (`tests/context-timeline.test.js`: prompt chứa `newSelf`/`newOther`, Ch 21 AI event cập nhật bản mở khóa nhưng không ghi đè bản khóa) |
| **BUG-21** | P2 | `diffPageRelationEvents()` chỉ so trạng thái cuối trang mà bỏ qua `bubbleOrder`, khiến dịch lại đổi câu xác nhận tình cảm `2 → 9` giữ lại cả sự kiện `b2` cũ và rò sang câu `5` | `diffPageRelationEvents()` theo dõi thêm chuỗi `positionsChanged`/`positionChangedPairKeys` theo từng cặp; `job-queue.js` đặt `replacePageAt` khi `pageEventsChanged` nhưng chỉ invalidate trang sau khi trạng thái cuối trang (`relationsChanged`) hoặc `postContextChanged` thực sự đổi | PASS (`tests/hybrid-integration.test.js`: sự kiện trang 0 còn đúng `[9]`, trước câu 5 không có `anh/em`, sau câu 9 có `anh/em`, trang 1 `c03->c04` vẫn `verified`) |
| **BUG-22** | P2 | `SAVE_SERIES_GLOSSARY` tách 2 transaction rời (`updateSeriesMemory` rồi `invalidateSeriesTimelineFrom`) → rủi ro lệch DB nếu SW dừng giữa chừng | Gộp vào `commitUserGlossaryEdit()` (`src/background/cache-db.js`) dùng **một** transaction `readwrite` duy nhất trên `['seriesMemory', 'relation_events', 'chapterProgress']` — đọc mới nhất, diff, cập nhật, invalidate đúng `onlyPairKeys` và `txDone(tx)` rollback cả 3 bảng khi lỗi | PASS (`tests/context-timeline.test.js`: abort khi ghi `chapterProgress` rollback cả `seriesMemory`, `relation_events`, `chapterProgress`) |
| **BUG-23** | P3 | Hai nhánh `if/else` trùng lặp trong `FloatingToolbar._toggleOptions()` | Rút gọn bỏ nhánh dư, luôn đóng `drawer` và bỏ active `btnGlossary` khi toggle Options | PASS (`tests/rendering.test.js`) |

*(Toàn bộ bản sửa `BUG-01` → `BUG-18` từ các vòng trước giữ nguyên hiệu lực.)*

---

## 2. Kết quả kiểm thử tổng hợp

- **Automated tests (`npm run test:all`):** **165 / 165 PASS** (`145` extension + `20` Cloudflare Worker, `0` failed, `0` skipped, exit code `0`).
- **Syntax & Security:** `49/49` file `.js`/`.mjs` đạt `node --check`; `0` mẫu `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`/`eval`/`new Function` trong `src/`.
- **Real Chrome 159 (`159.0.8154.112`) trên ZIP giải nén (`e2e-v2-results.json` ở commit `f65f0a6`):** **11 / 11 check PASS** (`Live /v1/translate calls: 2`, `0` console error).

---

## 3. Hạn chế còn tồn tại & Mức độ sẵn sàng

- Chưa chạy lại Chrome 159 E2E sau vòng sửa Glossary/Timeline thuần túy này (không thay đổi OCR/gateway/renderer).
- Chưa chạy benchmark trên 40 trang truyện scan thực tế có bản quyền và chưa đo RAM đọc liên tục 50–100 trang.
- Chưa test trên Microsoft Edge (`msedge.exe` chưa cài trên máy Windows này).
- Chưa nghiệm thu bước đổi authorization code lấy token OpenRouter OAuth bằng tài khoản đăng nhập thật.
- **Mức độ sẵn sàng:** **Beta / Thử nghiệm giới hạn**; sẵn sàng dùng cá nhân, bạn bè, Closed Beta và Public Beta có ghi rõ giới hạn trước khi gắn nhãn Stable `v1.0.0`.
