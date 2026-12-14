---
title: Bắt đầu nhanh cho frontend
description: Thêm đăng nhập Google vào website và cho backend biết chắc khách hàng là ai.
---

Thêm đăng nhập giống như khi bạn thêm Firebase Auth. Bạn không phải xử lý OAuth nonce, ephemeral key, zero-knowledge proof hay Enoki.

Bạn cần ID tổ chức của bạn, và origin của website phải có trong danh sách sign-in origins của tổ chức trong console (`https://shop.example`, thêm `http://localhost:3000` khi phát triển). Bạn không phải cấu hình Google client: khách hàng đăng nhập trên trang của chính OctaP.

## 1. Tạo đối tượng auth

```ts title="auth.ts"
import { createOctapAuth } from '@octap/browser-sdk';

export const auth = createOctapAuth({ organizationId: 'your-organization-id' });
```

ID tổ chức không phải bí mật. API key vẫn nằm trên server của bạn. Chỉ đặt `apiBaseUrl` khi cần gọi một Core khác `https://api.octap.biz`, ví dụ Core chạy trên máy bạn.

## 2. Hiển thị nút đăng nhập

```html
<div id="sign-in"></div>
```

```ts
auth.renderSignInButton(document.getElementById('sign-in'), {
  onError: (error) => showMessage(error.message),
});
```

Nút mở cửa sổ đăng nhập của OctaP, nơi khách hàng đăng nhập bằng Google. Khi đăng nhập, khách hàng cũng được đăng ký vào tổ chức của bạn. Nút không hiển thị khi khách đang đăng nhập, và xuất hiện lại khi họ đăng xuất hoặc phiên hết hạn.

Nếu muốn dùng nút của riêng bạn, hãy gọi `auth.signIn()` ngay trong hàm xử lý click của nút. Trình duyệt chặn cửa sổ mở theo cách khác.

## 3. Theo dõi khách hàng đã đăng nhập

```ts
auth.onAuthStateChanged((user) => {
  if (user) {
    // { endUserId, memberId, suiAddress }
    showAccount(user.memberId);
  } else {
    showSignedOut();
  }
});
```

Listener cũng chạy một lần khi tải trang, sau khi phiên đăng nhập được khôi phục. `auth.currentUser` cho cùng giá trị đó vào bất kỳ lúc nào.

## 4. Gọi backend của bạn

Gửi token của khách hàng tới backend, và [xác minh ở đó](/vi/guides/verify-a-customer/). Không bao giờ tin một member ID do frontend tự gửi lên.

```ts
const response = await fetch('/api/balance', {
  method: 'POST',
  headers: { authorization: `Bearer ${await auth.getIdToken()}` },
});
```

Các lệnh đọc số dư, lịch sử và voucher cần API key của bạn, nên chúng chạy trên backend qua `@octap/sdk`. Browser SDK không có các lệnh này.

## 5. Đăng xuất

```ts
await auth.signOut();
```

## Bước tiếp theo

- [Nhận voucher trả phí](/vi/guides/claim-a-paid-voucher/), khách hàng ký trên chính thiết bị này
- [Tham chiếu OctapAuth](/vi/reference/browser/octap-auth/), gồm nơi lưu phiên và rủi ro đi kèm
