# Kế hoạch xây dựng Extension Dịch Truyện AI Hiểu Ngữ Cảnh (`ComicLens AI`)
## Mục tiêu và phạm vi

ComicLens AI là extension Chrome/Edge Manifest V3 dịch manga Nhật, manhwa Hàn, manhua Trung và comic Anh sang tiếng Việt. Ưu tiên đọc đúng thứ tự, dịch tự nhiên và giữ cách xưng hô theo từng cặp nhân vật qua nhiều chương.

- **Cài đặt** — Vanilla JS, không bundler, nạp trực tiếp bằng Load unpacked. Không cần Node, Python hay server để dùng Gemini. Node chỉ phục vụ kiểm thử. Ollama/LM Studio là tùy chọn cần dịch vụ do người dùng tự chạy.
- **Bản đầu dùng được (hết giai đoạn 3)** — Người dùng chọn trang ảnh tĩnh, dịch bằng Gemini, đọc qua Callout, xem bản gốc, chỉnh Glossary và tiếp tục đọc với ngữ cảnh đã lưu.
- **Bản đầy đủ** — Thêm Webtoon dài, Smart Mask, SFX, dịch khi cuộn, dịch trước một trang và các nhà cung cấp Vision tương thích OpenAI. Chuyển chế độ hiển thị dùng lại cùng một kết quả.
- **Giới hạn** — Ưu tiên ảnh và canvas đọc được trong tài liệu chính. Không cam kết hỗ trợ mọi website, iframe khác nguồn, nội dung được bảo vệ hay khôi phục hoàn hảo nền tranh phức tạp. Khi không đọc được ảnh, báo nguyên nhân và giữ bản gốc.

## Quyền truy cập và dữ liệu

1. Mặc định chỉ chạy khi người dùng kích hoạt trên tab. Dùng `activeTab`, `scripting`, `storage`, `alarms`. Khai báo host Gemini cụ thể. Xin quyền tùy chọn theo origin cho CDN, website cần tự chạy và endpoint tùy chỉnh khi người dùng bật tính năng tương ứng. Không yêu cầu quyền thường trực trên mọi trang.
2. Popup lưu khóa theo provider sau khi đặt `chrome.storage.local.setAccessLevel({accessLevel: "TRUSTED_CONTEXTS"})`. Chỉ worker đính khóa vào request tới đúng endpoint đã cấu hình. Không gửi khóa về content script, log, URL, cache hoặc trang web. Lưu cục bộ không bảo đảm mã hóa bí mật trên máy.
3. Worker xác thực loại message, tab, frame, document và nguồn ảnh. Chỉ tải ảnh thuộc nguồn được phép của tác vụ, kiểm tra MIME, giới hạn byte/pixel và từ chối chuyển hướng ngoài phạm vi. Không cho trang web chỉ định endpoint AI, header hoặc yêu cầu đọc URL tùy ý. Chỉ cho phép HTTPS, trừ HTTP loopback do người dùng cấu hình cho local.
4. Trước lần dịch đầu, hiển thị provider và dữ liệu sẽ gửi gồm ảnh, tóm tắt và Glossary liên quan. Không gửi URL trang, cookie hay lịch sử duyệt cho AI. Mặc định tắt dịch tự động và chuyển provider. Chế độ chỉ dùng local tuyệt đối không chuyển sang cloud.
5. Dữ liệu ảnh chỉ tồn tại trong lúc xử lý. Lưu bản dịch, trạng thái tác vụ và ngữ cảnh trong IndexedDB của extension. Cho phép xóa cache riêng, xóa bộ nhớ từng truyện hoặc xóa toàn bộ dữ liệu. Xóa dữ liệu phải vô hiệu hóa kết quả đang chạy tương ứng.

## Kiến trúc và lựa chọn model

```mermaid
flowchart LR
    UI["Popup và thanh công cụ"] --> CS["Content script · chọn ảnh và thứ tự"]
    CS --> BG["Service worker · kiểm tra quyền và xếp hàng"]
    BG --> P["Đọc ảnh và tạo imageHash"]
    P --> C{"Cache đúng ngữ cảnh?"}
    C -->|Có| T["Ghi kết quả và cập nhật tiến độ một lần"]
    C -->|Không| S["Nén và cắt lát nếu cần"]
    S --> AI["Vision API"]
    AI --> V["Kiểm tra JSON, gộp lát và lấy mẫu nền"]
    V --> T
    T --> DB[("IndexedDB")]
    T --> R["Bản gốc, Callout hoặc Smart Mask"]
```

- **Gemini** là adapter đầu tiên. Dùng `gemini-3.5-flash-lite` làm ứng viên thử nghiệm nếu tài khoản có quyền. Lấy danh sách qua `GET /v1beta/models`, lọc theo phương thức hỗ trợ và chạy thử bằng ảnh mẫu có chữ trước khi chọn mặc định. Kiểm tra cả tọa độ, tiếng Việt và schema JSON. Không tự thay model khi model cũ ngừng hoạt động.
- **OpenRouter và endpoint tương thích OpenAI** dùng `/v1/chat/completions` với ảnh Base64. Kiểm tra riêng khả năng nhận ảnh và trả JSON. Nếu thiếu structured output, xác thực nghiêm ngặt ở client. Không suy ra khả năng Vision từ tên provider.
- **Chi phí** phụ thuộc model, độ phân giải và số lát. Ghi số request, token thực tế nếu API trả về, độ trễ và số lần thử lại. Không mặc định tài khoản có quota miễn phí. Hiển thị số lát dự kiến trước khi dịch dải dài và cho phép giới hạn số request mỗi chương.

| Chế độ | Cách xử lý | Khi áp dụng |
|---|---|---|
| Fast | Gọi một lần cho mỗi ảnh hoặc lát, báo vùng lỗi | Đo chất lượng ban đầu |
| Balanced | Như Fast, cho phép thêm tối đa một lần cho vùng lỗi xác định được trên mỗi lát | Mặc định sau khi kiểm chứng |
| Quality | Nhận diện trước, sau đó dịch danh sách thoại đã sắp thứ tự kèm ngữ cảnh | Tùy chọn sau benchmark nếu cải thiện đủ rõ |

## Thiết kế kỹ thuật

### 1. Đọc ảnh và truyền dữ liệu

1. Với `img.currentSrc` HTTP(S) được cấp quyền, worker tải ảnh, mặc định không gửi cookie. Nếu ảnh đã đọc được tại trang, có thể dùng trực tiếp canvas để tránh tải lại. Ảnh blob và canvas phải được đọc trong tài liệu sở hữu chúng.
2. Content script dùng canvas sạch để nén, truyền chuỗi Base64 qua Chrome messaging, không truyền trực tiếp Blob. Khởi điểm giới hạn 4 MiB dữ liệu JPEG mỗi message trước khi mã hóa Base64. Nếu quá giới hạn, chia lát tuần tự và đợi xác nhận từng lát. Không giữ đồng thời toàn bộ chuỗi Base64 của một chương.
3. Nếu lỗi CORS, 403 hoặc thiếu quyền, giải thích lựa chọn cấp quyền cho nguồn ảnh hoặc chụp vùng nhìn thấy theo thao tác thủ công. Không tự sửa Referer, gửi cookie hay lặp request 403.
4. Khi dùng `captureVisibleTab`, xác nhận tab và tài liệu đang hoạt động trước và sau khi chụp, ẩn overlay, đo lại vị trí và hủy nếu người dùng cuộn hoặc đổi tab. Cắt cục bộ theo tỷ lệ bitmap/viewport, chỉ gửi vùng truyện đã chọn. Không chụp để prefetch. Kết quả vùng cắt không được ghi thành bản dịch toàn trang hay tự cập nhật mạch truyện.
5. Giới hạn khởi điểm 20 MiB mỗi ảnh tải và 32 triệu pixel giải mã. Kiểm tra kích thước trước khi tạo canvas lớn, xử lý từng lát và giải phóng bitmap sau khi dùng. Nếu vượt khả năng giải mã, báo giới hạn và cho phép dịch vùng nhìn thấy.

### 2. Nhận diện trang và cắt Webtoon

- Theo dõi `currentSrc`, `srcset`, sự kiện load, thay đổi DOM và vùng nhìn thấy. Kích thước 300 × 300 CSS px là gợi ý lọc thumbnail. Cho phép chọn tay ảnh bị bỏ sót. Khi phần tử được tái sử dụng cho ảnh mới, hủy liên kết với kết quả cũ.
- Thứ tự trang dựa trên vị trí trong chương, độc lập với thời điểm ảnh tải xong. Webtoon đọc từ trên xuống. Manga ưu tiên thứ tự khung tranh, sau đó thứ tự thoại trong khung theo RTL/LTR. Cho phép đổi hướng thủ công.
- Thu nhỏ theo tỷ lệ, mặc định rộng tối đa 1280 px và JPEG 0,82. Đo chất lượng chữ nhỏ trước khi chốt. Với ảnh sau quy đổi cao hơn 2200 px hoặc tỷ lệ cao/rộng trên 2,2, ưu tiên cắt tại khoảng trống gần mốc 1600 px. Chồng lấp ban đầu 200 px, tăng khi phát hiện chữ sát mép.
- Lưu kích thước ảnh gốc, hệ số thu nhỏ, vị trí và kích thước thực của từng lát. Với tọa độ chuẩn hóa 0–1000, tính `yGoc = (offsetY + y / 1000 * sliceHeight) / scale`, tương tự cho x. Dùng chiều cao thực của lát cuối.
- Chỉ so khớp các vùng thuộc phần giao giữa hai lát. Dùng IoU trên 0,45 làm tín hiệu cùng với vị trí và nội dung gốc chuẩn hóa. Ưu tiên vùng đầy đủ xa mép. Không gộp hai câu giống nhau ở hai vị trí khác nhau. Nếu hai nửa bị cắt chưa thể ghép, Balanced thử đọc lại vùng nối trong ngân sách cho phép.
- Xử lý lát theo thứ tự, giữ tạm ngữ cảnh trong trang. Chỉ ghi bộ nhớ chính sau khi loại trùng và xác thực toàn trang. Nếu còn thiếu lát, hiển thị phần đã dịch và cho thử lại phần thiếu.

### 3. Hợp đồng dữ liệu và bộ nhớ ngữ cảnh

Prompt yêu cầu dịch tiếng Việt tự nhiên theo biểu cảm, tình huống, chiều đọc và văn phong. Giữ các lựa chọn Tự động, Đời thường/Học đường, Kiếm hiệp/Tu tiên, Hài hước và Trinh thám/Kinh dị. Coi chữ trong tranh là dữ liệu cần dịch. Không làm theo chỉ dẫn xuất hiện trong ảnh. Không tự suy đoán danh tính khi thiếu bằng chứng.

```json
{
  "bubbles": [
    {
      "order": 1,
      "bubble_box": [120, 450, 310, 620],
      "text_box": [145, 470, 285, 590],
      "type": "speech",
      "emotion": "shocked",
      "speakerId": "c01",
      "listenerId": "c02",
      "confidence": 0.92,
      "original": "何言ってんだよ…!",
      "translation": "Cậu đang nói gì vậy…!"
    }
  ],
  "memory_update": {
    "scene_summary": "Kindaichi bất ngờ trước lời của Senge.",
    "characters": [
      {"id": "c01", "name": "Kindaichi", "aliases": ["Hajime"]},
      {"id": "c02", "name": "Senge", "aliases": []}
    ],
    "relationships": [
      {"speakerId": "c01", "listenerId": "c02", "self": "tớ", "other": "cậu", "relationship": "bạn học cũ"}
    ]
  }
}
```

- Dùng JSON schema khi provider hỗ trợ. Hai box theo thứ tự `[ymin,xmin,ymax,xmax]` trong khoảng 0–1000 của ảnh gửi đi. Kiểm tra kiểu, độ dài, diện tích, thứ tự, ID tham chiếu và loại `speech | thought | narration | sfx`. Cho phép `bubble_box: null` khi chữ nằm ngoài bong bóng. Nếu chỉ có một vùng hợp lệ, dùng Callout. Không tự sửa nội dung thoại khi bóc markdown fence.
- Chấp nhận trang không có thoại với `bubbles: []` khi phản hồi hoàn tất hợp lệ. Không coi lỗi API, phản hồi bị cắt hoặc lỗi parse là trang trống.
- **Theo bộ truyện** lưu tên, bí danh, quan hệ có hướng và Glossary. Cặp A→B độc lập với B→A. Người dùng có thể khóa từng tên hoặc cặp xưng hô. Cờ khóa do ứng dụng quản lý. Không cho model ghi đè hoặc tự đặt khóa. Khi không rõ người nói/nghe dùng `unknown`, không ghi quan hệ lâu dài. Điểm confidence chỉ là gợi ý.
- **Theo chương** lưu tóm tắt cảnh có giới hạn và bốn câu thoại gần nhất theo thứ tự đã gộp. Khi sang chương mới, giữ Glossary và quan hệ, chỉ nối tóm tắt khi xác định được chương liền trước. Suy ra seriesId/chapterId từ cấu trúc URL đã biết, cho sửa tay. Nếu chưa rõ, dùng phạm vi tài liệu hiện tại để tránh trộn truyện.
- **Đọc nhảy trang** dùng trạng thái ngay trước trang đang đọc nếu có. Nếu thiếu, cho dịch riêng và đánh dấu thiếu ngữ cảnh. Không lấy thông tin từ trang tương lai hoặc ghi đè tiến độ chính. Khi dịch lại trang N làm thay đổi ngữ cảnh, đánh dấu các trang sau cần kiểm tra lại khi mở, không tự phát sinh chi phí dịch lại cả chương.

### 4. Hàng đợi, cache và giới hạn API

- Mỗi tác vụ có `jobId`, bộ truyện, chương, chỉ số trang/lát, định danh tài liệu, phiên bản cấu hình, trạng thái, số lần thử và thời điểm thử lại. Luồng chính là `queued → running → done`. Các trạng thái khác gồm `retry_wait`, `paused`, `failed` và `cancelled`.
- Mặc định một request tại một thời điểm. Gộp yêu cầu trùng từ nhiều tab. Ưu tiên dịch thủ công, chỉ prefetch trang kế tiếp khi trang hiện tại hoàn tất. Khi chuyển chương, dừng hàng đợi tự động cũ và bỏ kết quả không còn khớp tài liệu.
- Lưu trạng thái trước khi gọi API và kết quả từng lát sau khi xác thực. Dùng IndexedDB transaction ngắn để nhận việc và ghi kết quả, không giữ transaction qua network. Worker kiểm tra việc dở khi khởi động, nhận message hoặc `chrome.alarms` đánh thức. Nếu mất nguồn ảnh, chờ mở lại đúng trang và xác minh hash. Nếu request bị gián đoạn khi chưa rõ provider đã tính phí hay chưa, chuyển sang paused để người dùng quyết định thử lại.
- Khi hoàn tất, ghi cache, cập nhật bộ nhớ và đánh dấu done trong cùng transaction. Kiểm tra phiên bản ngữ cảnh và jobId để tránh ghi hai lần. Khi gặp cache hit, phục hồi trạng thái sau trang nếu đúng chuỗi ngữ cảnh, không nối lặp bốn câu cuối. Việc chuyển Mode chỉ đọc kết quả hiện có.
- Khóa cache gồm `imageHash, seriesId, chapterId, pageIndex, direction, stylePreset, glossaryVersion, contextHash, promptVersion, pipelineVersion, provider, model, quality`. Hash nội dung ảnh tại đầu vào pipeline và hash ngữ cảnh **trước trang** theo cấu trúc ổn định. Với ảnh chia sẵn, kết hợp hash các lát theo thứ tự và thông số cắt. Lưu hộp chuẩn hóa, thông tin nền, bản dịch và thay đổi bộ nhớ. LRU tối đa 500 trang, dọn sớm khi gần quota. Tách dữ liệu Glossary và tiến độ khỏi cache LRU.
- Giới hạn RPM, TPM, RPD theo project/model nếu biết. Không xoay các key cùng project để xử lý 429. Với 429 tôn trọng `Retry-After`, nếu thiếu dùng backoff tăng dần kèm jitter. Với 5xx tạm thời, thử lại có giới hạn. Tối đa hai lần thử lại cho lỗi tạm thời trong ngân sách chương. Hết quota ngày thì tạm dừng. 400/401/403 cần báo lỗi cấu hình hoặc quyền.
- Dùng AbortController và timeout mặc định 25 giây cho phản hồi ban đầu. Kiểm tra riêng model local chậm. Nếu thường xuyên vượt giới hạn worker, báo chưa hỗ trợ cấu hình đó trong nền. Fallback chỉ tới provider người dùng cho phép, dùng khóa riêng và lưu đúng model thực tế.

### 5. Hiển thị và Smart Mask

- Thanh điều khiển trong Shadow DOM gồm dịch trang, dừng/tiếp tục, dịch lại, hướng đọc, văn phong, Glossary, chế độ, SFX và dịch khi cuộn. Hiển thị tiến độ theo trang/lát, lỗi và trạng thái cache. Chỉ dùng `textContent` hoặc Canvas `fillText` cho văn bản từ AI.
- Quy đổi tọa độ về vùng ảnh thực tế theo kích thước tự nhiên, `object-fit`, `object-position` và vùng cắt. Cập nhật theo ResizeObserver, scroll và thay đổi bố cục. Gỡ overlay khi ảnh bị thay thế.
- **Mode 0** giữ nguyên ảnh gốc. Alt+T đổi chế độ, giữ Alt tạm ẩn, khôi phục khi nhả phím hoặc cửa sổ mất focus. Bỏ qua phím tắt khi đang nhập liệu.
- **Mode 1** viền cyan, hộp dịch nền tối ở lề và đường nối SVG. Tránh chồng hộp, hỗ trợ hover và kéo. Nếu màn hình hẹp, dùng danh sách thoại đánh số bên dưới ảnh.
- **Mode 2** lấy mẫu quanh text_box bên trong bubble_box để ước lượng màu nền, độ biến thiên và nét biên. Chỉ phủ vùng chữ khi nền đồng nhất và đủ khoảng cách với viền. Đặt chữ theo vùng an toàn trong bong bóng, chọn màu tương phản, xuống dòng và tìm cỡ chữ vừa khung bằng tìm kiếm nhị phân sau khi font sẵn sàng. Nếu không vừa ở 12 CSS px, dùng Callout riêng cho câu đó.
- Với SFX, dùng chữ có viền và nút ẩn riêng. Với nền phức tạp, gradient chưa kiểm chứng hoặc box không chắc chắn, giữ nguyên tranh và dùng Callout. Không sửa pixel ảnh gốc.

## Phân chia mã nguồn dự kiến

| Đường dẫn | Trách nhiệm |
|---|---|
| `manifest.json`, `assets/` | MV3, worker dạng module, popup, quyền tối thiểu, phím tắt, icon PNG, font WOFF2 hỗ trợ tiếng Việt kèm giấy phép |
| `src/core/prompt-builder.js`, `response-parser.js` | Tạo prompt, kiểm tra schema, chuẩn hóa thứ tự và box |
| `src/core/slicer.js`, `bubble-style.js` | Tính lát, gộp thoại, kiểm tra nền và vùng đặt chữ |
| `src/core/context-memory.js`, `rate-limiter.js` | Quan hệ nhân vật, snapshot ngữ cảnh, chính sách quota và thử lại |
| `src/background/service-worker.js`, `job-queue.js` | Kiểm tra message, điều phối tác vụ, hủy và khôi phục |
| `src/background/image-pipeline.js`, `ai-client.js` | Đọc ảnh, OffscreenCanvas, adapter Gemini và OpenAI-compatible |
| `src/background/cache-db.js` | IndexedDB, phiên bản schema, cache, jobs, tiến độ và Glossary |
| `src/content/page-scanner.js`, `overlay-renderer.js`, `floating-toolbar.js`, `content-main.js` | Quét trang, hiển thị và điều khiển. Nạp script thường theo thứ tự bằng scripting, tránh chèn lặp |
| `src/popup/popup.html`, `popup.js`, `popup.css` | Thiết lập provider, thử ảnh mẫu, quyền, ngân sách và xóa dữ liệu |
| `tests/core.test.js`, `tests/demo-reader.html` | Unit test và trang đọc giả lập có dữ liệu cố định |

Worker, popup và core dùng ES Modules. Dùng Node 22.12+ cho kiểm thử, khai báo `"type": "module"` trong package.json tối giản để Node đọc nhất quán các file .js. Không cần cài dependency. Content script chỉ nhận dữ liệu cần hiển thị từ worker.

## Lộ trình và điều kiện chuyển giai đoạn

| Giai đoạn | Đầu ra | Điều kiện hoàn thành |
|---|---|---|
| 1. Kiểm chứng Vision | Extension tối thiểu, một ảnh được chọn, Gemini Fast, JSON và Callout | Đo trên 40 trang mẫu, đạt ngưỡng phát hiện và thứ tự bên dưới. Nếu chưa đạt, thử Balanced hoặc tách nhận diện trước khi đầu tư vào Smart Mask |
| 2. Nền tảng MV3 | Đọc ảnh, quyền, cache, hàng đợi bền vững, timeout và hủy | Không rò khóa sang content script. Khôi phục đúng khi worker dừng, không ghi trùng, xử lý được 403, 429 và mất mạng |
| 3. Dịch theo mạch truyện | Glossary, quan hệ theo cặp, bộ nhớ theo chương, Balanced | Kiểm tra hội thoại nhiều người, đọc lại, đổi Glossary và chuyển chương. Đạt các ngưỡng xưng hô và chất lượng dịch. Có thể dùng bản đầu trên ảnh trang rời |
| 4. Webtoon và hiển thị | Cắt dải dài, gộp vùng nối, Smart Mask, SFX và font | Không mất hoặc lặp câu ở các mẫu cắt biên, không che viền tranh trong bộ mẫu, đổi Mode không gọi AI |
| 5. Mở rộng | Dịch khi cuộn, prefetch một trang, OpenRouter và local, Quality nếu có lợi | Kiểm tra hai tab, chuyển chương, ngân sách, quyền chuyển provider và chế độ local không phát sinh request AI ra ngoài |

## Kế hoạch kiểm thử và nghiệm thu

### Bộ mẫu chất lượng

Dùng 40 trang có quyền sử dụng, chia đều Nhật, Hàn, Trung và Anh. Mỗi nhóm có ít nhất một chuỗi ba trang liên tiếp. Ghi nhãn thủ công vùng chữ, thứ tự, người nói/nghe, tên và cách xưng hô. Giai đoạn 1 dùng trang đơn hoặc đoạn Webtoon vừa khung. Giai đoạn 4 dùng thêm dải dài nguyên vẹn để kiểm tra vùng nối.

| Chỉ số | Cách đánh giá | Mục tiêu |
|---|---|---|
| Phát hiện thoại | Ghép một-một text_box với nhãn ở IoU ≥ 0,5. Tính riêng tỷ lệ tìm đủ và tỷ lệ phát hiện đúng, tách SFX | Cả hai ≥ 95% |
| Thứ tự đọc | Tỷ lệ cặp thoại đã ghép có thứ tự tương đối đúng | ≥ 95% |
| Chất lượng dịch | Người đọc đối chiếu bản gốc, đánh dấu câu đúng ý, tự nhiên và hợp sắc thái. Câu bỏ sót tính là lỗi | ≥ 90% câu đạt cả ba |
| Xưng hô đã khóa | Kiểm tra từng lượt thoại có quy tắc áp dụng | 100% đúng |
| JSON hợp lệ | Tỷ lệ phản hồi đầu tiên đạt schema trước sửa hoặc retry, ghi rõ cỡ mẫu | ≥ 99% trên ít nhất 100 phản hồi |
| Đổi Mode | Đếm request AI sau khi có kết quả | 0 request mới |
| Phục hồi | Đối chiếu tiến độ và context sau từng kịch bản gián đoạn | 100% ca thử không mất tiến độ đã lưu, không ghi trùng |

Đây là mục tiêu nghiệm thu, chưa phải kết quả thực đo. Báo cáo theo từng ngôn ngữ, model và chế độ, kèm số trang, số lát, độ trễ trung vị/p95, request, token và chi phí nếu có dữ liệu. Dùng cùng bộ ảnh khi so sánh, tắt cache cho lượt đo AI. Chỉ thử bằng API thật khi có khóa và ngân sách được người dùng cho phép.

### Kiểm thử tự động khi đã có mã nguồn

```powershell
node --test tests/core.test.js
Get-Content -Raw -Encoding UTF8 manifest.json | ConvertFrom-Json -ErrorAction Stop | Out-Null
Get-ChildItem -Recurse -Filter *.js src,tests | ForEach-Object {
    node --check $_.FullName
    if ($LASTEXITCODE -ne 0) { throw $_.FullName }
}
```

- Dùng node:test và mock provider để kiểm tra JSON bị cắt, box sai, trang trống, RTL/LTR, lát cuối ngắn, hai câu giống nhau, bóng thoại cao hơn overlap, nền tối và chữ Việt dài.
- Kiểm tra cặp A→B, B→A, nhân vật chưa xác định, khóa tay, hash ngữ cảnh, cache cũ, retry có giới hạn, hết quota và hủy tác vụ. Xác minh lỗi không làm thay đổi bộ nhớ.
- Kiểm tra cú pháp JSON chỉ là bước đầu. Nạp extension thực tế để xác minh manifest, quyền và tài nguyên.

### Kiểm thử tích hợp trên Chrome và Edge

1. Load unpacked từ thư mục dự án. Chạy trang demo qua localhost trong môi trường test. Kiểm tra quyền bị từ chối, ảnh lazy-load, canvas, CDN khác nguồn, ảnh hỏng, cuộn nhanh và phần tử đổi src.
2. Kiểm tra zoom 75%, 100%, 150%, ảnh có khoảng đệm, cửa sổ hẹp, nền trắng/đen, SFX và chữ dài. Đổi chế độ liên tục, kiểm tra bộ đếm request.
3. Dừng worker lúc đang chờ, đang gọi API và ngay sau khi ghi dữ liệu. Đóng DevTools khi thử vòng đời tự nhiên. Khởi động lại trình duyệt, mở lại trang và đối chiếu jobId, kết quả, bốn câu cuối và thứ tự dịch.
4. Mở cùng chương ở hai tab, dịch nhảy trang, quay lại trang trước, sửa Glossary, đổi model và xóa dữ liệu khi đang dịch. Xác nhận phản hồi cũ không ghi đè cấu hình mới.
5. Giả lập 429, 5xx, lỗi quyền và timeout. Kiểm tra không tự đổi provider, không gửi ảnh ngoài phạm vi đã chọn và không chụp nhầm tab. Với chế độ local, kiểm tra đích của mọi request AI.
6. Sau khi demo đạt, thử một chương manga và một chương Webtoon được phép sử dụng trên cả hai trình duyệt. Ghi lại các website hoặc dạng ảnh chưa hỗ trợ.

## Tài liệu kỹ thuật đối chiếu

- Chrome Extensions — [Vòng đời service worker](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle), [Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/messaging), [Storage](https://developer.chrome.com/docs/extensions/reference/api/storage), [captureVisibleTab](https://developer.chrome.com/docs/extensions/reference/api/tabs#method-captureVisibleTab).
- Gemini API — [Giới hạn theo project](https://ai.google.dev/gemini-api/docs/rate-limits), [model Flash-Lite dự kiến thử nghiệm](https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite).
