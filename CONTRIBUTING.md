# Đóng góp cho ComicLens AI

Cảm ơn bạn đã quan tâm đóng góp cho **ComicLens AI**! Dự án được thiết kế để cộng đồng có thể thêm nguồn Vision AI mới một cách chuẩn hóa, an toàn và không cần sửa lõi hàng đợi dịch.

## 1. Nguyên tắc bắt buộc khi đóng góp Provider mới

1. **Hợp pháp & tuân thủ ToS:** Chỉ chấp nhận API chính thức hoặc dịch vụ Open Source minh bạch. **Không chấp nhận** proxy cào cookie, tài khoản lậu hoặc công cụ vượt tường xác thực/CAPTCHA.
2. **An toàn truyền tải:** Cloud provider bắt buộc dùng `https://`; Local AI chỉ chấp nhận loopback (`127.0.0.1`, `localhost`, `[::1]`).
3. **Không đánh dấu `autoEligible: true` khi chưa kiểm chứng thực tế:** Mọi model muốn vào chế độ Auto phải có `verifiedAt` hợp lệ và vượt qua kiểm thử ảnh mẫu thật (`ja`/`ko`/`zh`/`en`) về OCR, tọa độ box và JSON schema.

## 2. Cách thêm một Provider cộng đồng (3 bước)

1. Mở [`src/core/community-providers.js`](src/core/community-providers.js) và thêm descriptor chuẩn:

```js
export const COMMUNITY_PROVIDERS = [
  {
    id: 'my_free_vision',
    name: 'My Open Vision Provider',
    category: 'personal_api', // 'free' | 'free_login' | 'personal_api' | 'local_ai'
    lane: 'byok',             // 'guest_free' | 'openrouter_oauth' | 'byok' | 'local_ai'
    provider: 'custom',       // 'guest_free' | 'openrouter_oauth' | 'gemini' | 'openrouter' | 'custom'
    authType: 'api_key',      // 'none' | 'oauth_pkce' | 'api_key'
    endpoint: 'https://api.example.com/v1/chat/completions',
    defaultModel: 'vision-model-id',
    supportsVision: true,
    supportsJsonSchema: true,
    status: 'active',
    verifiedAt: null,
    termsUrl: 'https://example.com/terms',
    notes: 'Mô tả ngắn điều kiện sử dụng và giới hạn miễn phí.'
  }
];
```

2. Chạy toàn bộ bộ kiểm thử tự động:

```bash
npm run test:all
```

3. Mở Pull Request kèm:
   - Link điều khoản dịch vụ (ToS) của provider.
   - Kết quả chạy thử ảnh mẫu thật (không dùng mock) nếu đề xuất bật `autoEligible: true`.
