---
title: Chạy thử trên máy
description: Chạy demo voucher trên máy của bạn, rồi thử đăng nhập thật trên Sui Testnet.
---

Có hai ví dụ trong `octap-core` dùng các method public của SDK. Chạy cả hai từ thư mục gốc của repository sau khi [thiết lập workspace](/vi/get-started/installation/#làm-việc-từ-repository).

## Demo voucher

Demo này chạy trọn một lần nhận voucher trả phí với API thật và một database tạm. Bạn cần Docker. Enoki, Sui và chữ ký của khách hàng đều được giả lập, nên demo chỉ kiểm tra luồng của SDK, không phải giao dịch Testnet thật hay đăng nhập Google thật.

```sh
npm run demo:sdk:local
```

Demo đọc số dư, nhận voucher, chuyển bước ký cho khách, hoàn tất giao dịch, cho khách ký để dùng voucher, rồi kiểm tra trạng thái đã lưu. Đọc `scripts/sdk-voucher-demo.mjs` để xem phần backend của luồng này.

Để chạy cùng luồng với API của riêng bạn, đặt các biến sau trong shell. Demo dừng ở bước khách hàng ký, vì chỉ khách hàng mới ký được.

```sh
OCTAP_API_URL=… OCTAP_API_KEY=… OCTAP_DEMO_MEMBER_ID=… OCTAP_DEMO_VOUCHER_ID=… OCTAP_DEMO_RUN_ID=… \
  npm run demo:sdk
```

## Đăng nhập thật trên Testnet

`ts-sdks/examples/browser-auth` là một trang không dùng framework, cùng một server nhỏ đóng vai backend của bạn. Dùng ví dụ này để kiểm tra việc nhận voucher trả phí với tài khoản Google thật, điều mà test giả lập không kiểm tra được. Đây chỉ là công cụ chạy trên máy, không bao giờ đưa lên môi trường thật.

1. Chạy API, worker và indexer của Core với `ENOKI_API_KEY` đã đặt và `SUI_NETWORK=testnet`.
2. Chuẩn bị một tổ chức đang hoạt động và đã thiết lập chương trình, một API key có scope `read` và `write`, và một voucher trả phí đang hoạt động.
3. Đặt `CUSTOMER_GOOGLE_CLIENT_ID` và `CUSTOMER_TOKEN_SIGNING_KEY` cho Core. Đăng ký Google client đó trong Enoki portal, với origin của Core (`http://localhost:3000`) là authorized JavaScript origin. Sau đó thêm `http://localhost:4001` vào danh sách sign-in origins của tổ chức.
4. Khởi động ví dụ:

   ```sh
   npm run build
   OCTAP_API_KEY=… OCTAP_ORGANIZATION_ID=… OCTAP_VOUCHER_ID=… \
     node ts-sdks/examples/browser-auth/server.mjs
   ```

5. Mở `http://localhost:4001` và đăng nhập trong cửa sổ của OctaP. Trang hiển thị `memberId` và `suiAddress` của bạn. Tải lại trang để kiểm tra phiên đăng nhập được khôi phục.
6. Tích đủ điểm cho hội viên đó, và chờ lần tích điểm được xác nhận.
7. Bấm **Claim voucher**. Trang hiển thị lần nhận ở trạng thái `RESERVED`, kết quả hoàn tất, rồi lần nhận ở trạng thái `AVAILABLE`.

Đặt `OCTAP_EXAMPLE_RUN_ID` để bắt đầu một lần nhận mới thay vì tiếp tục lần trước.
