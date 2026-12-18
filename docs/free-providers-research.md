# Nghiên cứu & Kiểm chứng thực tế các nguồn Free Vision AI Open Source (2026-12)

Báo cáo này ghi nhận kết quả khảo sát và **kiểm chứng HTTP/API thật (0 mock)** đối với các repo Open Source và API Vision miễn phí cho ComicLens AI, tuân thủ nghiêm điều khoản sử dụng (ToS) và nguyên tắc không lách xác thực / không dùng proxy cào cookie.

## 1. Bảng tổng hợp kiểm chứng thực tế

| Nguồn / Repo Open Source | Cần API Key? | Hỗ trợ Vision (`image_url`) | Kết quả kiểm chứng thật (`2026-12-18`) | Điều kiện & Giới hạn | Quyết định tích hợp |
|---|---|---|---|---|---|
| **Cloudflare Workers AI Free** *(ComicLens Guest Gateway)* | **Không** (cài là dùng) | ✅ Có | **LIVE PASS ($0):** `@cf/google/gemma-4-26b-a4b-it` (~27 Neurons/trang) + `@cf/qwen/qwen3.8-27b` (~290 Neurons/trang). DeepSeek v4.1 & Inkling bị chặn Free (`Error 5035`). | 10.000 Neurons/ngày toàn pool (trần mềm 8.500), phân bổ động + `conserve` | **⭐ Nguồn Free mặc định #1 (Auto)** |
| **OpenRouter OAuth (`:free`)** | **Không cần dán key** (1-click OAuth PKCE) | ✅ Có (**7 model `$0`**) | **LIVE CATALOG PASS:** `google/gemma-4-31b-it:free`, `google/gemma-4-26b-a4b-it:free`, `nvidia/nemotron-3.5-super-vl:free`, `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free`, `openrouter/free`. | Giới hạn RPM/ngày theo tài khoản miễn phí OpenRouter (không cần thẻ tín dụng) | **🔵 Free Login (#2 sau Guest)** |
| **Pollinations.ai** (`pollinations/pollinations`, MIT) | **Có (Free key, không cần thẻ)** | ✅ Có (`392` model trên `gen.pollinations.ai/v1/models`) | **LIVE PROBE:** Text-only ẩn danh `200`, nhưng **Vision ẩn danh trả `401`** (*"A valid API key is required. Get one at enter.pollinations.ai/keys"*); endpoint cũ `text.pollinations.ai` chỉ hỗ trợ `input_modalities: ["text"]`. | Cần khóa miễn phí tại `enter.pollinations.ai/keys`, chuẩn OpenAI `/v1/chat/completions` | **🟣 Preset sẵn trong Provider Registry (`pollinations`)**, KHÔNG gắn nhãn "không cần key" |
| **Google AI Studio (Gemini Free Tier)** | Có (Free key, không cần thẻ) | ✅ Rất mạnh | Hoạt động ổn định (`gemini-3.5-flash-lite` / Flash), có schema JSON native. | RPM/RPD theo project; Google có thể dùng dữ liệu Free Tier để cải thiện mô hình | **🟣 Built-in Personal API (`gemini`)** |
| **GroqCloud** | Có (Free key, không cần thẻ) | Hạn chế theo vòng đời model | Chuẩn OpenAI-compatible (`/openai/v1/chat/completions`). | ToS ghi rõ dành cho developer/doanh nghiệp (`not for consumer use`), RPM/TPD chặt | **🟣 Preset cộng đồng tùy chọn (`groq`)** trong Registry |
| **Ollama / LM Studio (Local AI)** | **Không** | ✅ Có (Gemma 4 / Qwen VL / LLaVA local) | Chạy hoàn toàn trên `127.0.0.1` / `localhost`, tương thích `localOnly: true`. | Cần máy có RAM/VRAM chạy model cục bộ | **💻 Built-in Local AI (`ollama`, `lm_studio`)** |
| **GitHub Models** | — | — | **Đã ngừng chương trình miễn phí (Retired 2026).** | Không còn khả dụng | ❌ Loại trừ |
| **Hugging Face Inference** | — | — | Đã chuyển sang Inference Providers trả phí/credit (`PRO $9/tháng` hoặc nạp credit). | Không còn gói API Vision miễn phí không thẻ | ❌ Loại trừ |
| **Puter.js** | Cần đăng nhập Puter | Có | Mô hình "User-Pays" bắt buộc mở popup đăng nhập Puter + tải remote script ngoài CSP MV3. | Không phù hợp extension MV3 chạy nền không lộ script ngoài | ❌ Không tích hợp trực tiếp |
| **`gpt4free` (`g4f`) & proxy cào tài khoản** | Không | Chập chờn | Vi phạm điều khoản dịch vụ (ToS), dễ gãy, rủi ro rò rỉ ảnh truyện qua proxy không rõ nguồn gốc. | Trái nguyên tắc an toàn & minh bạch | ❌ Tuyệt đối loại trừ |

## 2. Kết luận kiến trúc cho ComicLens AI Open Source

Không tồn tại một API Vision miễn phí hợp pháp, ổn định, **hoàn toàn không cần key hay đăng nhập** nào ngoài các hạ tầng có giới hạn tài nguyên dùng chung như **Cloudflare Workers AI Free** (tự host Worker $0) hoặc chạy **Local AI**. Vì vậy, chiến lược bền vững nhất của ComicLens AI là:
1. **Mặc định dùng ngay (0 key):** Cloudflare Free Guest Gateway (`Gemma 4 26B` + `Qwen 3.8 27B`) với quota động công bằng + cho phép cộng đồng đóng góp thêm Gateway/Provider chuẩn hóa qua `src/core/provider-registry.js`.
2. **Nâng cấp 1 bấm không cần copy key:** OpenRouter OAuth PKCE dùng ngay 7 model `:free` Vision chính chủ.
3. **Tùy chọn mở rộng (1 bấm chọn preset):** Gemini Free Tier, Pollinations.ai (MIT, free key), Groq, OpenAI-compatible & Local AI (Ollama / LM Studio).
