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

`signIn()` báo lỗi bằng các mã này. Với `renderSignInButton`, lỗi đăng nhập được gửi tới bạn qua tùy chọn `onError`.

| Mã | Ý nghĩa | Cần làm |
| --- | --- | --- |
| `sign-in-canceled` | Khách hàng đóng cửa sổ đăng nhập | Không cần làm gì. Nút vẫn hoạt động. |
| `popup-blocked` | Trình duyệt chặn cửa sổ đăng nhập | Gọi `signIn()` trong hàm xử lý sự kiện click |
| `provider-unavailable` | SDK chạy ngoài trình duyệt | Đăng nhập từ trình duyệt |
| `not-signed-in` | Không có khách hàng nào đang đăng nhập | Hiện nút đăng nhập |
| `session-expired` | Phiên ký đã quá `maxEpoch` | Đề nghị khách đăng nhập lại |
| `token-expired` | Token của khách hết hạn, sau tối đa một giờ | Đề nghị khách đăng nhập lại |
| `wrong-account` | Giao dịch thuộc về khách hàng khác | Đề nghị khách dùng đúng tài khoản đó |
| `invalid-claim` | Lượt nhận voucher không có gì để ký, hoặc bytes không hợp lệ | Kiểm tra trạng thái lượt nhận |
| `signing-timed-out` | Khách không trả lời hộp xác nhận của OctaP trong 5 phút. Chưa ký gì | Cho khách thử lại. |
| `signing-declined` | Khách bấm huỷ ở hộp xác nhận của OctaP. Chưa ký, chưa trừ gì | Cho khách thử lại. Số điểm đã giữ về lại trong vòng 30 phút. |
| `outcome-unknown` | Bước hoàn tất có thể đã tới chain | Đọc lại lượt nhận. Đừng tạo lại. |
| `api-error` | OctaP trả về lỗi, hoặc từ chối đăng nhập (403: origin của bạn không có trong danh sách sign-in origins) | Xem `status` và `message` |
| `network-error` | Không kết nối được tới OctaP | Thử lại sau |
| `timeout` | Request chạy quá lâu | Thử lại sau |
| `aborted` | `AbortSignal` của bạn đã hủy request | Không cần làm gì |
| `invalid-response` | Không đọc được response của OctaP | Báo cho OctaP |

:::note
`sign-in-canceled` xuất hiện khoảng một giây sau khi cửa sổ đăng nhập đóng mà chưa có kết quả.
:::
