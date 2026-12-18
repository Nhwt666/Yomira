# Hướng dẫn Kiểm thử & Benchmark — ComicLens AI

## 1. Kiểm thử tự động (Unit + Integration + Worker)

```bash
# Toàn bộ 138 tests (118 extension + 20 Cloudflare Worker)
npm run test:all

# Chạy riêng từng cụm
node --test tests/ocr-cv.test.js              # Hybrid OCR, SliceTransform, DBNet, text-regions, preSliced
node --test tests/context-timeline.test.js    # 4-layer memory, A->unknown block, Ch 5 rewind, DB v1->v2
node --test tests/rendering.test.js           # Mixed Smart Mask/Callout, 20-cycle, 480px/1280px, zoom
node --test tests/hybrid-integration.test.js  # JobQueue end-to-end, <=1 repair budget, flags rollback
npm run test:worker                           # Cloudflare Worker Free & SQLite DO QuotaManager
```

## 2. Kiểm tra cú pháp, Manifest & Đóng gói ZIP phát hành

```bash
npm run pack:release                          # Tạo dist/comiclens-ai-v1.0.0.zip + SHA256SUMS + manifest
node cli/comiclens.mjs doctor                 # Kiểm tra Gateway, Auto Models, Ollama/LM Studio, trình duyệt
node cli/comiclens.mjs install --dry-run      # Kiểm tra trình cài đặt 1 lệnh không sửa đĩa
```

## 3. Benchmark A / B / C & Kiểm thử Chrome 159 thực tế (trên gói ZIP đã giải nén)

```bash
# Benchmark đối chứng A (Baseline) / B (+PP-OCRv5 Chrome thật) / C (+Dịch bù)
node tools/phase5-verify/benchmark-abc.mjs

# Kiểm thử Chrome 159 E2E trên ZIP đã giải nén (WebGPU + CPU WASM fallback, DB v1->v2, 20-cycle, multi-tab)
node tools/phase5-verify/e2e-v2-chrome.mjs --artifacts <thư-mục-lưu-ảnh>
```
