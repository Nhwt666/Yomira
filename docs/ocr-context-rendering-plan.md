# ComicLens AI — Nhận dạng chữ, dịch theo ngữ cảnh và hiển thị ổn định

Bản thiết kế chờ duyệt cho đội triển khai. [Quyết định sản phẩm](https://chatgpt.com/space/page_448f503b25008191b481b52eea7ab261). Đường dẫn mã nguồn dưới đây tính từ thư mục gốc. Các ngưỡng đo, cách chia module và model là đề xuất kỹ thuật cần kiểm chứng.

## 1. Kết quả người đọc cần thấy

- Cài extension như hiện tại. Mở truyện và bấm dịch. Không phải cài Python, CUDA, OCR riêng, đổi provider hoặc nhập thêm khóa.
- Trang có 12 câu thật, Vision tìm được 10. Nếu phát hiện chắc chắn hai câu thiếu, ghép chúng vào **một** lượt dịch bù. Mười câu đúng vẫn dùng được khi mất mạng hoặc hết quota.
- Khi không biết người nghe, dịch “Về rồi à?” nếu phù hợp. Không ghi quan hệ dựa trên suy đoán. Hai người cãi nhau có thể đổi giọng trong cảnh rồi quay về xưng hô cũ. Khi đã xác nhận thay đổi quan hệ, áp dụng từ đúng thời điểm. Tôn trọng tên và xưng hô bị khóa.
- Một trang vừa có bóng trắng vừa có chữ trên tóc. Đè chữ trong bóng trắng đủ chỗ, dùng Callout riêng cho vùng tóc có nguy cơ mất nét. Bản gốc luôn truy cập được. Đổi chế độ, SFX, zoom và đổi kích thước không gửi thêm yêu cầu dịch.
- Giữ đường Guest Free, OAuth, API cá nhân và Local Only hiện tại. Không đổi định tuyến, không tự mở nguồn trả phí, không mở rộng quyền chia sẻ ảnh, không làm lại trình cài đặt.

## 2. Điểm xuất phát và phép đo đối chứng

| Bằng chứng hiện có | Điều phải kiểm tra |
|---|---|
| [Benchmark 12 trang dựng](../tools/phase5-verify/BENCHMARK.md) ghi nhận 38/38 thoại. Tỷ lệ hộp đạt IoU ≥ 0,5 chỉ khoảng 19–33% cho Nhật, Hàn, Trung | Đo riêng nhận dạng chữ, vị trí và kết quả hiển thị. Không lấy điểm tâm rơi vào bóng thay cho khả năng che chữ |
| [Thử nghiệm tinh chỉnh pixel](../tools/cf-vision-probe/RESULTS-V2.md) đạt 13/13 vùng trên mẫu nhỏ | Đối chiếu trên cùng dữ liệu, không so trực tiếp hai bộ mẫu khác nhau |
| src/background/job-queue.js gán PRESLICED_CALLOUT cho ảnh đã cắt trước và có nhánh thử lại vùng lỗi, vùng nối | Phục hồi khả năng kiểm tra nền từng lát. Gộp các lý do dịch bù vào một ngân sách |
| src/core/response-parser.js và context-memory.js có thể nhận quan hệ A→B dù thoại chỉ xác nhận A→unknown | Chặn quan hệ không có chứng cứ trước khi tạo ngữ cảnh tạm, ghi DB và đọc cache |

Trước khi sửa, ghi phiên bản mã, model, prompt, chế độ, kích thước ảnh, môi trường và kết quả npm run test:all. Lưu bộ phản hồi Vision cố định được phép dùng cho thử nghiệm. So sánh A là pipeline hiện có, B thêm detector và gộp vùng, C thêm dịch bù. A và B dùng chung đầu ra Vision. Báo chi phí thêm của C riêng. Không tính kết quả giả lập là nghiệm thu dịch thật.

## 3. Luồng và hợp đồng dữ liệu

1. Xác định bộ truyện, chương, thứ tự trang, nguồn ảnh và trạng thái ngay trước trang. Kiểm tra cache hợp lệ trước khi suy luận.
2. Khi thiếu cache, chuẩn bị ảnh và lát. Chạy nhận diện vị trí trên máy đồng thời với lượt Vision chính khi đủ bộ nhớ. Giữ thứ tự xử lý trang và ngữ cảnh tuần tự.
3. Quy đổi về hệ tọa độ chung, gộp dòng, đối chiếu Vision và loại trùng vùng nối. Xác định vùng thiếu, dịch bù có giới hạn và hợp nhất kết quả.
4. Kiểm chứng câu dịch, danh tính và quan hệ theo thứ tự đọc. Chỉ ghi bộ nhớ chính sau khi toàn trang hợp lệ. Nếu có phần thiếu, giữ kết quả tạm để xem và tiếp tục.
5. Tạo một dữ liệu hiển thị dùng chung. Mỗi chế độ chỉ thay đổi cách vẽ. Không sửa pixel nguồn.

### Dữ liệu nội bộ đề xuất

| Bản ghi | Trường cần giữ và quy tắc |
|---|---|
| SliceTransform | imageHash, sliceId, crop gốc, offset, scaleX/Y, padding, kích thước thực, captureRegion. Không suy từ chiều cao lát mặc định |
| TextRegion | regionId, sliceId, polygon, lineBoxes, orientation, detectorScore, matchStatus, ownerSlice. Định danh ổn định trong cùng phiên bản hình học |
| Bubble | Giữ schema hiện có. Bổ sung nội bộ bubbleId, regionIds, order, textBox, bubbleBox, speakerId, listenerId, nguồn, lý do bất định và nguồn bản dịch |
| RelationEvent | seriesId, chapterOrder, pageIndex, bubbleOrder, speakerId, listenerId, self, other, trạng thái, bằng chứng, phiên bản và hiệu lực |
| RenderPlan | bubbleId, vùng an toàn, mặt nạ hoặc mô tả mặt nạ, màu, kiểu hiển thị, lý do dùng Callout. Tính lại cỡ chữ theo khung nhìn |
| RepairState | jobId, imageHash, slicePlanHash, ownerSlice, regionIds, requestId, trạng thái và số lượt đã gửi. Không lưu ảnh tạm |

Dùng pixel ảnh gốc làm hệ nội bộ. Box Vision [y1,x1,y2,x2] theo 0–1000 của ảnh gửi. Đảo padding và scale detector trước khi cộng offset lát. Ví dụ điểm y=200 trên lát cao 1.000 bắt đầu tại y=4.000 là y=4.200 trên ảnh gốc, tương ứng 420/1000 của ảnh cao 10.000. Chỉ chuyển sang CSS khi vẽ. Kiểm thử biến đổi hai chiều sai số tối đa 1 pixel trước khi làm tròn.

## 4. Nhận dạng vị trí và xử lý ảnh

### Chạy trong trình duyệt

- Thử [PP-OCRv5 mobile detection ONNX](https://huggingface.co/PaddlePaddle/PP-OCRv5_mobile_det_onnx) để tìm dòng chữ. Detector không đọc nội dung hoặc tự xác định đường viền bóng. Vision vẫn nhận ảnh gốc có bối cảnh để đọc, nhận diện người nói và dịch. Dòng nào Vision đã tìm được vẫn được giữ khi detector bỏ sót.
- Đề xuất src/background/detector-client.js quản lý một [offscreen document](https://developer.chrome.com/docs/extensions/reference/api/offscreen) của extension và worker cục bộ tại src/ocr/. Chỉ tạo khi cần, dùng đúng lý do WORKERS, đồng bộ các yêu cầu tạo đồng thời. Kiểm tra sender, document, jobId và phiên bản ảnh. Không trao khóa hay quyền gọi provider cho detector.
- Đóng gói JS, WASM, worker và model nhẹ đã cố định phiên bản cùng extension nếu thử nghiệm đạt. Đo dung lượng cả runtime. Ghi hash, nguồn, LICENSE và NOTICE tương ứng trong assets/. Nếu tách tải trọng số, cần người dùng đồng ý trước, xác minh hash và điều kiện phân phối. Không tải mã chạy từ CDN. Kiểm tra [quy định MV3](https://developer.chrome.com/docs/extensions/develop/migrate/remote-hosted-code), quyền offscreen và CSP tối thiểu cho WASM. Kiểm tra scripts/pack-release.mjs thực sự đưa đủ tài nguyên vào ZIP.
- Thử khởi tạo và suy luận mẫu bằng [WebGPU](https://onnxruntime.ai/docs/tutorials/web/ep-webgpu.html). Khi thiếu adapter, lỗi toán tử, mất thiết bị hoặc thiếu bộ nhớ, chuyển một lần sang [WASM CPU một luồng](https://onnxruntime.ai/docs/tutorials/web/env-flags-and-session-options.html). Nếu vẫn lỗi, dùng Vision và box-refiner.js hiện tại. Khi Local Only bật, chỉ dùng nguồn local được phép. Không để treo trang hoặc tự đổi sang cloud.
- Chỉ giữ bitmap lát đang dùng, ưu tiên một lượt suy luận local tại một thời điểm. Dùng dữ liệu JPEG đã nén theo giới hạn messaging hiện hành. Hủy task cũ và giải phóng tensor, bitmap, object URL khi đổi ảnh, tắt hoặc hết thời gian chờ. Không đưa toàn chương vào RAM.

### Từ dòng chữ đến bong bóng

- src/background/image-pipeline.js chuẩn hóa ảnh đúng cấu hình model đã ghim, ghi phép resize và padding. Với preSliced, giải mã từng lát nguồn để đo pixel trước khi giải phóng. Không cần dựng lại canvas toàn bộ dải dài.
- src/core/text-regions.js mới chuyển bản đồ xác suất thành polygon bằng ngưỡng và contour. Hiệu chỉnh ngưỡng trên tập phát triển. Gộp theo chiều chữ, khoảng cách tương đối với cỡ chữ, cùng vùng nền và đường biên. Tách hai bóng sát nhau dù chữ gần. Không tính furigana nhỏ sát chữ chính là câu độc lập.
- Dùng thứ tự khung trước, sau đó mới sắp cột Nhật dọc phải sang trái hoặc dòng ngang theo hướng đọc. Webtoon ưu tiên trên xuống. Tôn trọng lựa chọn RTL/LTR. Với khung khó, giữ thứ tự Vision nếu không có tín hiệu đủ chắc để đổi.
- Ghép nhiều dòng vào một câu bằng độ phủ vùng chữ, khoảng cách tâm và tính liên tục của nền. Kết hợp src/core/box-refiner.js để kiểm tra nét chữ. Từ chối hộp mới nếu lấn sang bóng khác. Không lấy điểm tin cậy từ model làm điều kiện duy nhất.
- Dùng src/core/slicer.js để ghép vùng chồng lấp trước khi kết luận thiếu. Ưu tiên lát thấy đủ chữ, xa mép và giữ một ownerSlice. Không loại hai câu trùng nội dung ở vị trí khác nhau. Lát cuối ngắn, ảnh chụp vùng và ảnh có padding cần test riêng.

## 5. Dịch bổ sung đúng một lượt

- Trong job-queue.js, thay việc chọn retryCandidates[0] và gọi lại vùng nối độc lập bằng một danh sách chung. Chờ đủ bằng chứng hai phía vùng nối trước khi chốt vùng thiếu. Không gửi nếu chỉ nghi ngờ do SFX, furigana, họa tiết, sai khác box hoặc vùng đã có câu dịch tốt.
- Ghép các vùng chắc chắn thiếu vào một ảnh có lề và ô phân cách. Gán ID bên ngoài chữ, giữ bảng ánh xạ ô sang vùng gốc, kèm trích đoạn thoại trước và sau cần thiết. Tôn trọng kích thước theo route và [hợp đồng gateway](api-contract.md). Nếu không đủ chỗ, ưu tiên thoại rõ nhất và đánh dấu phần còn thiếu.
- Dùng schema hiện có trước. Ánh xạ câu trả về theo ô, bỏ box rơi vào lề, lệch ô hoặc trùng. Không ghi đè câu gốc đã xác thực. Không nhận cập nhật quan hệ trực tiếp từ ảnh ghép. Nếu cần trường mới, cập nhật đồng bộ parser, prompt, worker/src/index.js và kiểm thử client cũ.
- Với chế độ tự động, tối đa một lần gửi thêm cho trang rời hoặc mỗi lát sở hữu vùng. Tính cả lỗi mạng, retry và đổi nguồn của bước bù vào giới hạn này. Chế độ hai lượt hiện tại có ngân sách chính riêng. Chế độ người dùng đã chọn chỉ gọi một lần phải giữ giới hạn. Không tự tiêu phí trên API cá nhân ngoài ngân sách đã cho phép.
- Ghi trạng thái reserved → sent trước khi gọi, rồi merged hoặc unresolved. Một mã cho mỗi job, phiên bản ảnh và lát. Kiểm tra lại quyền, quota, trạng thái hủy và phiên bản trước khi gửi và ghi. Sau restart không gửi lại yêu cầu không rõ kết quả. Cho xem những câu đã có, đánh dấu trang thiếu và chỉ thử lại theo thao tác chủ động.

## 6. Dịch theo mạch truyện và xác thực xưng hô

### Prompt và dữ liệu đầu vào

- src/core/prompt-builder.js dùng chung quy tắc cho dịch một lượt, hai lượt và dịch bù. Thứ tự ưu tiên là khóa người đọc, thông tin đã xác nhận tại thời điểm đang đọc, lời thoại và biểu cảm trong cảnh, cuối cùng mới đến văn phong tự động. Không tự thêm biệt danh, quan hệ, giới tính hay nội dung bị che.
- Truyền ngôn ngữ, hướng đọc, preset văn phong hiện có, bản tóm tắt cảnh trước trang, bốn câu gần nhất, nhân vật liên quan, quan hệ có hướng và mục đã khóa. Giới hạn theo ngân sách route. Không cắt bỏ khóa liên quan để giữ tóm tắt dài. Xem chữ trong ảnh như dữ liệu, bỏ qua chỉ dẫn trong ảnh.
- Yêu cầu mỗi câu giữ original, translation, order, speaker, listener, loại thoại và sắc thái. Giữ đúng tên trường của schema đang chạy. Nếu thiếu căn cứ, dùng unknown và cách nói trung tính tự nhiên. Ví dụ “もう帰るの？” có thể là “Về rồi à?” hoặc “Thầy về rồi ạ?” khi đã xác định học sinh nói với thầy.
- Kiểm tra JSON và kiểm tra nghĩa riêng. Một phản hồi đúng cấu trúc vẫn có thể sai người nói. Từ chối bản cập nhật quan hệ đáng ngờ mà vẫn giữ câu dịch sử dụng được. Không thay chuỗi đại từ hàng loạt trong câu trích dẫn, lời dẫn, lời nghĩ hoặc hội thoại nhiều người.

### Quy tắc ghi nhớ

| Tình huống | Câu hiện tại | Ghi lâu dài |
|---|---|---|
| A nói, không rõ người nghe | Trung tính nếu tự nhiên | Không tạo A→B dù memory_update đề xuất |
| Có đủ A và B, chỉ có thay đổi cảm xúc | Cho phép giọng giận dữ theo cảnh | Giữ quan hệ trước đó |
| Sự kiện xác nhận quan hệ thật ở đúng thời điểm | Dùng cách nói mới từ sau sự kiện | Lưu sự kiện có minh chứng, không suy ngược B→A |
| Chưa rõ là hồi tưởng, mỉa mai hay suy đoán | Chỉ tác động trong cảnh | Chờ bằng chứng rõ hơn |
| Tên hoặc cặp xưng hô đã khóa | Tuân thủ khóa trong phạm vi áp dụng | Không ghi đè khóa. Nếu câu vẫn mâu thuẫn, đánh dấu cần kiểm tra |

- src/core/response-parser.js xác minh ID dựa trên nhân vật hợp lệ trước trang và nhân vật mới có bằng chứng trên trang. Tập ID rỗng không cho phép ID tùy ý. Xác minh lại sau khi ghép các lát. Một cặp hợp lệ phải có câu cùng hướng đã xác thực. Việc hai nhân vật cùng xuất hiện không đủ chứng minh họ đổi quan hệ.
- src/core/relationship-policy.js mới trả về ba nhóm dữ liệu gồm thông tin chỉ dùng trong cảnh, sự kiện đủ căn cứ và mục bị từ chối kèm mã lý do. Sự kiện cần tham chiếu câu hoặc đoạn đối thoại đúng thứ tự, đúng cặp và có nội dung xác nhận. Điểm confidence riêng lẻ không đủ. Khi không có cách kiểm chứng, giữ quan hệ cũ.
- Cùng bộ lọc áp dụng trước khi tạo context cho lát kế tiếp, khi commit qua cache-db.js, khi khôi phục và khi đọc cache cũ. Không đưa thông tin bị từ chối trở lại qua tóm tắt tự do. Khi có xung đột, tạo tóm tắt ngắn từ câu đã kiểm tra hoặc giữ trạng thái cũ.
- Khi sai khóa mà không thể sửa chắc chắn, không coi là bản dịch đã xác minh. Cho xem bản gốc và đánh dấu câu đó để người đọc sửa hoặc dịch lại. Không tự phát sinh một lượt AI thứ ba. Câu bị lỗi không trở thành bằng chứng lâu dài.

### Dòng thời gian và cache

- Mở rộng context-memory.js và cache-db.js. Nâng DB_VERSION từ 1 bằng migration có kiểm tra phiên bản. Tách dữ liệu người dùng khóa khỏi các sự kiện do model suy luận. Dùng chỉ mục theo seriesId, thứ tự chương, pageIndex, bubbleOrder và phiên bản. Khóa do người dùng tạo giữ đúng phạm vi đã chọn. Không tự gắn thông tin đời sau vào khóa cũ.
- Đầu trang N lấy snapshot hợp lệ gần nhất trước N rồi áp dụng các sự kiện đến N−1. Xử lý sự kiện trong trang theo thứ tự thoại. Không dùng trạng thái cuối truyện để dựng prompt, kể cả danh tính, bí danh, quan hệ, tóm tắt và dữ liệu bù. Khi URL chương không đáng tin hoặc đọc nhảy, dùng ngữ cảnh cục bộ có thể xác minh. Không tiến con trỏ chính bằng trang đang thiếu ngữ cảnh.
- Không biến dữ liệu AI cũ thiếu mốc thời gian thành sự kiện quá khứ. Giữ khóa thủ công, giữ dữ liệu cũ để xem riêng và gắn cờ nếu chưa xác minh được nguồn. Mở lại chương 5 sau chương 80 không được làm thay đổi tiến độ chương 80. Ghép snapshot cũ phải kiểm tra phiên bản, không nối lặp bốn câu cuối.
- Tách khóa cache dịch khỏi khóa bố cục. Khóa dịch giữ nhận dạng ảnh, ngữ cảnh trước trang, Glossary, chất lượng, hướng đọc, văn phong, model, prompt và phiên bản logic. Khóa hình học gồm hash ảnh, phép cắt, phiên bản detector và bộ tinh chỉnh. Đổi font, zoom hoặc mode chỉ tính lại bố cục. Không gọi AI vì thay đổi hiển thị.
- Khi sửa Glossary hoặc dịch lại một trang, vô hiệu hóa phụ thuộc từ đúng mốc bị ảnh hưởng. Đánh dấu cần kiểm tra khi mở, không dịch lại hàng loạt. Trong một giao dịch, so jobId, dataEpoch, configVersion, glossaryVersion và phiên bản timeline trước khi ghi cache, trạng thái và sự kiện. Hai tab cùng dịch không được nhân đôi sự kiện. Trang thiếu hoặc chụp một phần không cập nhật mạch chính.
- Xóa dữ liệu bộ truyện phải xóa sự kiện, snapshot, checkpoint và chỉ mục liên quan. Khi tắt tính năng mới do lỗi, đọc dữ liệu tương thích và bỏ qua sự kiện mới chưa hỗ trợ, không hạ DB_VERSION gây lỗi mở DB.

## 7. Đảm bảo ổn định các chế độ

| Chế độ | Hành vi | Kiểm tra bắt buộc |
|---|---|---|
| Bản gốc | Gỡ toàn bộ lớp chữ, mặt nạ, đường nối và tương tác che ảnh | Ảnh gốc không bị thay đổi. Khôi phục đúng khi thả Alt hoặc mất focus |
| Callout | Đánh số theo thứ tự đọc, nối đúng bóng, tránh đè hộp | Màn hẹp dùng danh sách bên dưới, không đẩy rộng trang |
| Đè chữ | Quyết định riêng từng câu. Chỉ che khi đủ bằng chứng và chữ mới vừa | Tô nền trong vùng an toàn, không lấn viền, mắt, tóc hoặc nét tranh |
| SFX | Bật/tắt lớp chữ viền riêng, giữ hiệu ứng gốc | Không mất thoại, không gửi thêm request, không che nhầm lời dẫn |

- src/core/bubble-style.js lấy mẫu bên trong bóng và quanh nét chữ, kiểm tra độ đồng nhất, biên, độ phủ và tính liền mạch. Xử lý nền sáng/tối/màu phẳng trước. Chỉ nội suy gradient khi kiểm tra được sai số và không phá biên. Không tự dựng lại tranh phức tạp. Mọi trường hợp không chắc chuyển sang Callout cho riêng câu đó.
- Mặt nạ chỉ phủ dấu vết chữ, còn vùng đặt chữ có thể rộng hơn trong lòng bóng. Chờ font có dấu tiếng Việt, đo chiều cao gồm dấu và xuống dòng theo từ. Tìm cỡ chữ lớn nhất vừa khít, thử ngưỡng tối thiểu 12 CSS px. Nếu không vừa, bỏ cả mask lẫn chữ đè và dùng Callout.
- src/content/overlay-renderer.js và content-main.js dùng chung kết quả bất biến, khóa theo document, phần tử, nguồn ảnh và thế hệ render. Bỏ phản hồi muộn của ảnh khác. Xử lý currentSrc, lazy-load, DOM tái sử dụng, object-fit, object-position, ảnh cắt, scroll và ResizeObserver. Gộp thao tác vẽ trong animation frame, hủy listener và layer cũ. Không reset lựa chọn của người đọc khi job hoàn thành.
- Với bóng cắt qua lát, dùng pixel của vùng nối đủ biên hoặc chuyển Callout. Khi thiếu bitmap đã cắt, không giả định nền trắng. Với screenshot, dùng captureRegion và bỏ tác vụ nếu cuộn hoặc đổi tab trước khi xác nhận.

## 8. Đo chất lượng và điều kiện qua vòng thử

Dùng 40 trang thật có quyền sử dụng, mỗi ngôn ngữ 10 trang, trong đó có ít nhất một đoạn ba trang liên tiếp. Bổ sung các ca nối lát, đổi vai, giấu danh tính và thay đổi quan hệ. Tách mẫu phát triển khỏi mẫu nghiệm thu. Không đưa tranh chưa có quyền phân phối vào Git. Lưu nhãn vùng chữ, biên bảo vệ, thứ tự, thoại, cặp nhân vật, khóa, thời điểm thay đổi và bản dịch tham chiếu. Ghi số mẫu và lỗi theo ngôn ngữ, không chỉ điểm trung bình.

| Chỉ số đề xuất | Cách nghiệm thu |
|---|---|
| Tìm đúng và đủ vùng thoại | Ghép một-một IoU ≥ 0,5 sau gộp dòng, precision và recall mục tiêu ≥ 95% mỗi ngôn ngữ. Báo riêng SFX, bóng dọc, chữ nhỏ và lỗi OCR ký tự |
| Đúng thứ tự | ≥ 95% cặp câu đúng thứ tự. Báo cả câu bị mất và trùng ở đường nối |
| Dịch tự nhiên, đúng ý | Người đọc hiểu ngôn ngữ gốc chấm từng câu theo ngữ cảnh. ≥ 90% đúng ý, tự nhiên và đúng vai. Tính câu bỏ sót là lỗi |
| Quan hệ và bộ nhớ | 100% ca khóa đúng, 0 sự kiện suy đoán được lưu, 0 lần lộ dữ kiện tương lai trong bộ test. Chạy cả cache hit, retry và hai tab |
| Đè chữ | 0 lần che nét vẽ được đánh dấu bảo vệ trong bộ nghiệm thu. Mục tiêu ≥ 90% bóng nền phẳng đủ chỗ được đè đúng, không còn chữ gốc dễ thấy, không tràn. Báo tỷ lệ phải dùng Callout để tránh đạt điểm bằng cách tắt mask |
| Hoạt động ổn định | Đổi Gốc → Callout → Đè chữ → Gốc và bật/tắt SFX 20 vòng ở 75%, 100%, 150%, rộng 480 và 1.280 px. 0 request dịch mới, 0 lớp trùng, 0 lỗi console liên quan |
| Dịch bù | 0 lượt khi đủ thoại. Tối đa 1 lượt bổ sung mỗi trang hoặc lát sở hữu vùng, kể cả pause, timeout, retry, restart. Đo tỷ lệ tìm lại đúng và số lần gửi nhầm |
| Hiệu năng | Báo p50/p95 khởi động, suy luận local và toàn trang cho GPU, CPU và khi tắt detector. Ghi bộ nhớ đỉnh, kích thước ZIP, lượt gọi và Neurons trên trang hoặc lát. Chưa hứa tốc độ trước khi đo |

Nếu không đạt, giữ cờ tắt thành phần lỗi, công bố kết quả theo từng tiêu chí và nêu bộ mẫu còn thiếu. Không coi kết quả unit test, tỷ lệ JSON hợp lệ hay ảnh chụp một trang là bằng chứng hoàn thành toàn bộ.

## 9. Thứ tự triển khai cho Swarm

| Đợt | Chủ trì và phạm vi | Điều kiện chuyển tiếp |
|---|---|---|
| 0 | Điều phối viên chụp mốc test, tạo ca tái hiện quan hệ sai và preSliced, chốt schema, hệ tọa độ và bộ mẫu | Có ca thất bại trước sửa, baseline và dữ liệu hợp lệ |
| 1A | Nhóm nhận dạng sở hữu src/ocr/, detector-client, text-regions, box-refiner và image-pipeline | Chạy được từ gói extension trên GPU hoặc CPU, không bắt cài thêm. Có so sánh A/B |
| 1B | Nhóm ngữ cảnh sở hữu prompt-builder, response-parser, relationship-policy, context-memory và cache-db | Không lưu A→B thiếu chứng cứ. Kiểm tra chương cũ, đổi vai, khóa và migration |
| 1C | Nhóm hiển thị sở hữu bubble-style, overlay-renderer và content-main | Cùng một trang có cả mask và Callout đúng vị trí. Đổi mode không gọi API |
| 2 | Điều phối viên sở hữu job-queue, service-worker, manifest, package, script đóng gói và tích hợp hợp đồng Worker | Gộp nhánh sửa lỗi, giới hạn lượt bù, chống ghi trùng, thử ngắt mạng, restart và kiểm tra quyền |
| 3 | Reviewer độc lập chạy trên ZIP đã giải nén và kiểm tra ảnh trước/sau | Có bảng kết quả, danh sách sai lệch và quyết định bật/tắt từng thành phần |

Chạy 1A, 1B, 1C song song sau khi thống nhất hợp đồng. Mỗi nhóm viết test trong file riêng, điều phối viên thêm vào lệnh test vì package.json đang liệt kê file cụ thể. Không nhiều nhóm cùng sửa job-queue.js. Không sửa phần provider, updater hay CLI ngoài thay đổi tối thiểu cần cho đóng gói.

### Bàn giao và quay lui

- Chạy test từng module bằng node --test với đúng đường dẫn. Sau tích hợp chạy npm run test:all và npm run pack:release. Kiểm tra file mô hình, WASM, CSP, giấy phép và hash trong ZIP. Nạp gói trên Chrome và Edge thật, thử cả nâng cấp từ DB cũ, GPU tắt, offline, hết quota và trang cuộn dài.
- Kiểm thử quyền bằng mock trước. Chạy API thật với ảnh được phép gửi và ngân sách đã cho phép. Không tự dùng khóa trả phí. Không tự deploy Worker, đăng bản phát hành hoặc công khai dữ liệu mẫu trong bước kiểm thử.
- Có cờ tắt riêng detector, dịch bù và mask nâng cao. Khi lỗi, quay về pipeline pixel đã kiểm chứng hoặc Callout từng vùng. Luôn duy trì khóa người dùng, kiểm soát thời gian và chặn ghi quan hệ thiếu chứng cứ.
- Cập nhật walkthrough.md khi triển khai xong với phiên bản, test thật và mock tách biệt, số liệu theo ngôn ngữ, ảnh kiểm chứng đã ẩn dữ liệu cá nhân, ngân sách tiêu thụ và các điều kiện chưa đạt. Không tuyên bố đạt nếu thiếu trình duyệt, dữ liệu hoặc phép đo.
