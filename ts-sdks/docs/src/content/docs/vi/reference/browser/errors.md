---
title: Lỗi
description: Các mã lỗi mà Browser SDK báo, và cách xử lý từng mã.
---

Mọi lỗi đều là `OctapAuthError` có `code`. Lỗi API còn có `status` và `body`.

```ts
import { OctapAuthError } from '@octap/browser-sdk';

try {
  await auth.signAndFinalize(claim);
} catch (error) {
  if (error instanceof OctapAuthError && error.code === 'outcome-unknown') {
    await refreshClaimFromBackend();
  }
}
```

`signIn()` reject với các lỗi này. Với `renderSignInButton`, lỗi đăng nhập đến với bạn qua tùy chọn `onError`.

| Mã | Ý nghĩa | Cần làm |
| --- | --- | --- |
| `sign-in-canceled` | Khách hàng đóng cửa sổ đăng nhập | Không cần làm gì. Nút vẫn hoạt động. |
| `popup-blocked` | Trình duyệt chặn cửa sổ đăng nhập | Gọi `signIn()` trong handler click |
| `provider-unavailable` | SDK chạy ngoài trình duyệt | Đăng nhập từ trình duyệt |
| `not-signed-in` | Không có khách hàng nào đang đăng nhập | Hiển thị nút |
| `session-expired` | Phiên ký đã quá `maxEpoch` | Yêu cầu họ đăng nhập lại |
| `token-expired` | Customer token hết hạn, sau tối đa một giờ | Yêu cầu họ đăng nhập lại |
| `wrong-account` | Giao dịch thuộc về khách hàng khác | Yêu cầu họ dùng đúng tài khoản |
| `invalid-claim` | Claim không có gì để ký, hoặc bytes không hợp lệ | Kiểm tra trạng thái claim |
| `outcome-unknown` | Finalize có thể đã tới chain | Đọc claim. Đừng tạo lại. |
| `api-error` | OctaP trả về lỗi, hoặc từ chối đăng nhập (403: origin không nằm trong sign-in origins) | Xem `status` và `message` |
| `network-error` | Không kết nối được tới OctaP | Thử lại sau |
| `timeout` | Request mất quá nhiều thời gian | Thử lại sau |
| `aborted` | `AbortSignal` của bạn được kích hoạt | Không cần làm gì |
| `invalid-response` | Không đọc được response của OctaP | Báo lại |

:::note
`sign-in-canceled` xuất hiện khoảng một giây sau khi cửa sổ đăng nhập đóng mà chưa có kết quả.
:::
