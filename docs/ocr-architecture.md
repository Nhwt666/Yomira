# ComicLens AI — Kiến trúc Hybrid OCR & Auto Missing-Text Recovery

Tài liệu tóm tắt kiến trúc triển khai thực tế của hệ thống nhận dạng chữ lai (Hybrid OCR) theo thiết kế tại [ocr-context-rendering-plan.md](ocr-context-rendering-plan.md).

## 1. Luồng xử lý tổng thể

```text
Ảnh trang / Lát Webtoon / preSliced
  ├──► Local Text Detection (Offscreen Document -> OCR Worker -> PP-OCRv5 Mobile Det ONNX)
  │       • Ưu tiên WebGPU (p50 ~84 ms trên Chrome 159)
  │       • Tự fallback 1 lần sang WASM CPU đơn luồng (p50 ~512 ms)
  │       • Nếu lỗi hoàn toàn -> trả null, lùi an toàn về Vision + box-refiner.js
  │       • Cache hình học riêng (geometry_cache) theo imageHash + slicePlan + detectorVersion
  └──► Vision AI (Cloudflare Free / OpenRouter / BYOK / Local AI — song song)
          ↓
  Quy đổi tọa độ về pixel ảnh gốc qua SliceTransform (sai số <= 1 px hai chiều)
          ↓
  text-regions.js: gộp dòng (dọc RTL / ngang LTR), lọc furigana, tách bóng sát nhau,
                   khử trùng vùng nối theo ownerSlice, đối chiếu 1-1 Vision <-> Detector
          ↓
  Auto Missing-Text Recovery (nếu phát hiện vùng thoại thực sự thiếu):
  • Loại trừ SFX, furigana, nhiễu, vùng đã khớp
  • Ghép các vùng thiếu vào 1 ảnh collage có viền + nhãn R1..Rn ngoài chữ
  • RepairState (reserved -> sent -> merged|unresolved) lưu IndexedDB trước khi gọi
  • Tối đa 1 request bổ sung / trang rời hoặc / ownerSlice (0 ở chế độ fast hoặc khi đủ)
  • Không ghi đè thoại đã xác thực; không nhận cập nhật quan hệ từ ảnh ghép
          ↓
  box-refiner.js + image-pipeline.js (giải mã từng lát cho preSliced, giải phóng bitmap ngay)
          ↓
  bubble-style.js -> RenderPlan (Mode 0 / Mode 1 Callout / Mode 2 Smart Mask / SFX)
```

## 2. Thành phần & Đóng gói MV3 (Zero CDN)

| Thành phần | Đường dẫn | Giấy phép / Ghi chú |
|---|---|---|
| Shared Contract & `SliceTransform` | `src/core/pipeline-contract.js` | Hệ tọa độ pixel ảnh gốc ↔ detector ↔ `0..1000`, `PIPELINE_FLAGS` |
| DBNet Preprocess & Postprocess | `src/ocr/ppocr-postprocess.js` | BGR NCHW, threshold + connected-components + convex hull + Vatti unclip |
| Offscreen & Worker Runtime | `src/ocr/{offscreen.html,offscreen.js,ocr-worker.js}` | `ort.env.wasm.wasmPaths = { wasm: WASM_URL }`, `numThreads = 1`, `proxy = false` |
| Background Client | `src/background/detector-client.js` | Tuần tự hóa `chrome.offscreen` (`WORKERS`), xác thực sender/jobId/imageVersion, không truyền API key |
| Region Grouping & Diff | `src/core/text-regions.js` | Gộp dòng dọc/ngang, lọc furigana, tách bóng sát nhau, `reconcileVisionWithRegions` |
| Vendored Model & Runtime | `assets/ocr/` | `ppocrv5_mobile_det.onnx` (`4.83 MB`, Apache-2.0), `ort.webgpu.bundle.min.mjs` (`122 KB`, MIT), `ort-wasm-simd-threaded.asyncify.wasm` (`28.7 MB`, MIT), `LICENSE.txt`, `NOTICE.txt`, `MANIFEST.json` |
| CSP & Permissions | `manifest.json` | `"offscreen"`, `"script-src 'self' 'wasm-unsafe-eval'; object-src 'self'"` |

## 3. Cơ chế quay lui an toàn (`pipelineFlags`)

Mọi thành phần mới có thể bật/tắt độc lập qua `settings.pipelineFlags` (`DEFAULT_PIPELINE_FLAGS`):
- `enableLocalDetector`: tắt detector cục bộ → chạy thuần Vision + `box-refiner.js`.
- `enableMissingTextRecovery`: tắt bước dịch bù collage → giữ nguyên đầu ra lượt dịch chính.
- `enableEnhancedMask`: tắt nội suy nền gradient → chỉ dùng mặt nạ nền phẳng + Callout fallback.
- `enableTimelineMemory`: giữ đọc tương thích dữ liệu cũ mà không hạ `DB_VERSION`.
