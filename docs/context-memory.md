# ComicLens AI — Bộ nhớ 4 lớp, Chính sách Quan hệ & Dòng thời gian

Tài liệu mô tả kiến trúc bộ nhớ ngữ cảnh và kiểm chứng xưng hô đã triển khai trong `src/core/{relationship-policy.js,prompt-builder.js,response-parser.js,context-memory.js}` và `src/background/cache-db.js`.

## 1. Bốn lớp bộ nhớ

1. **Character Memory (`seriesMemory.characters`):**
   - Khớp nhân vật theo `id` ổn định; lưu tên gốc, tên dịch, `aliases`, thông tin đã xác nhận.
   - Không tự gộp hai nhân vật chỉ vì trùng tên; không cho phép ID bịa đặt khi `knownCharacterIds` rỗng và trang không khai báo nhân vật mới có bằng chứng.
2. **Directional Relationship Memory (`seriesMemory.relationships`):**
   - Lưu có hướng độc lập `A → B` và `B → A` (`self`, `other`, `relationship`, `confidence`, `evidence`, `locked`).
   - Không bao giờ suy ngược `B → A` từ `A → B`; không bao giờ ghi đè mục người dùng đã khóa.
3. **Scene Memory (`createSceneMemory`):**
   - Lưu cảm xúc, giọng điệu tạm thời trong cảnh (cãi nhau, hồi tưởng, mỉa mai).
   - Cho phép câu hiện tại đổi giọng phù hợp tình huống (ví dụ cãi nhau ở chương 45 dùng `Tôi – cô`), nhưng **không ghi đè quan hệ lâu dài**.
4. **Timeline Memory (`RelationEvent` + `resolveTimelineStateAt`):**
   - Mỗi sự kiện quan hệ gắn tọa độ dòng thời gian `(seriesId, chapterOrder, pageIndex, bubbleOrder, version)` và `dedupKey`.
   - Khi đọc đầu trang `N`: nạp snapshot hợp lệ gần nhất trước `N` và chỉ replay các sự kiện `<= (chapterOrder, pageIndex, bubbleOrder)`.
   - Đọc lại chương 5 sau khi đã đọc chương 80 chỉ thấy trạng thái đến chương 5 (0 rò rỉ dữ kiện tương lai) và không làm thay đổi tiến độ chương 80.

## 2. Bộ lọc chứng cứ (`src/core/relationship-policy.js`)

`validateRelationshipUpdates(...)` phân loại mọi đề xuất thành 3 nhóm `{ sceneOnly, verifiedEvents, rejected }`:
- **`LISTENER_UNKNOWN` / `NO_DIRECT_DIALOGUE_EVIDENCE`:** Nếu thoại chỉ có `speaker: A, listener: unknown` (hoặc hai nhân vật chỉ cùng xuất hiện) mà `memory_update` đề xuất `A → B` → **từ chối tuyệt đối**, không đưa vào Rolling Context, `scene_summary`, Cache hay IndexedDB.
- **`TEMPORARY_EMOTION_SCENE_ONLY`:** Cảm xúc tức thời (giận dữ, cãi nhau, hồi tưởng) → đưa vào `sceneOnly`, giữ nguyên quan hệ dài hạn.
- **`REPAIR_COLLAGE_BLOCKED`:** Ảnh ghép dịch bù (`isRepair: true`) bị chặn phát sinh sự kiện quan hệ lâu dài.
- **Kiểm tra khóa người dùng (`checkLockedViolations`):** Nếu bản dịch mâu thuẫn với xưng hô/tên đã khóa, gắn cờ `lockedViolation` (`needsReview: true`, `verified: false`) để người đọc biết mà **không** tự thay chuỗi mù quáng bên trong trích dẫn, lời dẫn hay suy nghĩ.

## 3. IndexedDB v2 Migration & Tách Cache (`src/background/cache-db.js`)

- Nâng `DB_VERSION` từ `1 → 2` không mất dữ liệu (giữ nguyên `translationCache`, `jobs`, `seriesMemory`, `chapterProgress`, `meta`).
- Bổ sung 3 store mới: `relation_events` (index `seriesId`, `chapterKey`, `pairKey`, `dedupKey`), `geometry_cache` (`seriesId`, `imageHash`, `lastAccessAt`), `repair_states` (`jobId`, `seriesId`, `imageHash`).
- Tách khóa cache dịch (`buildCacheKey`) khỏi khóa hình học (`buildGeometryCacheKey`): đổi mode/font/zoom không gọi lại AI; dịch lại đổi văn phong có thể tái dùng hình học OCR.
- `commitTranslationCompletion` xác thực nguyên tử `jobId`, `dataEpoch`, `configVersion`, `glossaryVersion`, `timelineVersion` và chống nhân đôi sự kiện khi 2 tab dịch đồng thời qua `dedupKey`.
- `clearSeriesData` / `clearAllData` xóa trọn cả 3 store v2 liên quan.
