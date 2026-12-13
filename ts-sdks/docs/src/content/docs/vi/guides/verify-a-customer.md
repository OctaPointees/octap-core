---
title: Xác minh khách hàng
description: Kiểm tra trên backend xem request từ website thực sự thuộc về ai.
---

Website gửi token của khách hàng, và backend của bạn kiểm tra nó, giống `verifyIdToken` trong Firebase Admin. Hãy kiểm tra trước khi làm gì thay cho khách hàng, và đừng bao giờ tin member ID do frontend gửi lên.

## Trên website của bạn

```ts
const response = await fetch('/api/balance', {
  method: 'POST',
  headers: { authorization: `Bearer ${await auth.getIdToken()}` },
});
```

## Trên server của bạn

```ts
const token = request.headers.authorization?.replace(/^Bearer /, '') ?? '';
const { memberId, active, suiAddress } = await client.verifyCustomer(token);

if (!memberId || !active) {
  // Bị chặn, hoặc không còn là thành viên: các thao tác phần thưởng cho khách này sẽ bị từ chối.
} else {
  const balance = await client.getBalance(memberId);
}
```

Lệnh gọi cần scope `read` và không ghi dữ liệu nào. Token không hợp lệ, hết hạn, hoặc được cấp cho tổ chức khác với tổ chức của API key sẽ ném `OctaApiError` với status 401.

## Việc kiểm tra chứng minh điều gì

Nó chứng minh khách hàng là ai và đã đăng nhập tại website của bạn. OctaP ký token cho riêng tổ chức của bạn khi khách đăng nhập trên trang của OctaP, nên token mà khách đã đưa cho merchant khác bị từ chối ở đây, và token của bạn cũng bị từ chối ở merchant khác. Token của Google không bao giờ tới website hay backend của bạn.

Hãy dùng nó để quyết định hiển thị dữ liệu của ai và làm việc trên tài khoản nào. Mọi việc tiêu điểm vẫn cần chữ ký của khách hàng, và SDK bắt buộc điều đó.

## Token hết hạn

Token của khách hàng có hiệu lực tối đa một giờ. Khi `getIdToken` phát hiện token đã hết hạn, khách hàng bị đăng xuất, listener `onAuthStateChanged` nhận `null`, và nút đăng nhập xuất hiện lại.
