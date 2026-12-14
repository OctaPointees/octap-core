---
title: Kết nối hệ thống
description: API key, webhook, Request log, MCP apps và Assistant, nhìn từ phía console.
---

## API keys

1. Mở **API keys** và bấm **Create key**.
2. Nhập **Key name**, chọn **Environment** (**Live** là thật, **Sandbox** là thử) và **Access** (**Read only** chỉ đọc, hoặc **Read and write** đọc và ghi). Không đổi được môi trường sau này.
3. Bấm **Create key** và nhập [mã xác nhận qua email](/vi/console/team-and-security/#mã-xác-nhận-qua-email).
4. Sao chép key, tích **I've stored this key somewhere safe**, rồi đóng. Key chỉ hiện một lần.

Chỉ giữ key trên server, không bao giờ đặt trong trình duyệt hay ứng dụng di động. Điểm của key sandbox là dữ liệu thử riêng, và key sandbox cần gói của bạn có **Sandbox keys**. **Rename** chỉ đổi tên hiển thị; **Revoke** vô hiệu key từ lệnh gọi kế tiếp và không hoàn tác được. **View calls** mở các lệnh gọi của key trong Request log.

**Ai làm được:** Business Developer tạo key sandbox và key thật chỉ đọc, và chỉ quản lý được các key đó. Chỉ Owner tạo được key thật có quyền ghi.

Quyền và mã nguồn: [API key và scope](/vi/concepts/api-keys-and-scopes/), [Quickstart cho backend](/vi/get-started/backend-quickstart/).

## Webhooks

**Ai làm được:** Owner thêm và sửa endpoint. Business Developer xem lần gửi, gửi thử và gửi lại lần lỗi. Gói của bạn phải có **Webhooks**.

1. Mở **Webhooks** và bấm **Add endpoint**.
2. Nhập **Endpoint URL**, chọn **Events** (tất cả, hoặc **Only the events I choose**), rồi nhập mã xác nhận qua email.

Mỗi endpoint có **Deliveries**, **Send test** và **Edit**, và trong menu thêm có **Resend failed**, **New secret** (cần mã qua email) và **Turn off**. OctaP tự tắt endpoint sau 72 giờ gửi lỗi liên tục; hãy sửa server, rồi bấm **Turn on**. Cách nhận và kiểm tra sự kiện: [Nhận webhook](/vi/guides/receive-webhooks/).

## Request log

**Request log** hiện mọi lệnh gọi mà server của bạn thực hiện bằng API key, cả thật lẫn sandbox, lưu 30 ngày: số lệnh gọi theo thời gian, lỗi, các endpoint và key được gọi nhiều nhất. Lọc theo route, trạng thái, method, môi trường hoặc key. Mở một lệnh gọi và bấm **Trace this call** để xem nó đã làm gì.

**Ai làm được:** Owner và Business Developer.

## MCP apps và Assistant

**MCP apps** liệt kê các ứng dụng AI, như Claude, Cursor hay VS Code, thay bạn thao tác trong OctaP. Mỗi ứng dụng hoạt động dưới danh nghĩa của bạn, trong một organization, tối đa một giờ.

| Tab | Ai | Nội dung |
| --- | --- | --- |
| **My apps** | Mọi người | Ứng dụng bạn đã kết nối; **Sign out** từng cái hoặc tất cả. |
| **Set up** | Mọi người | Cách kết nối một ứng dụng. |
| **People** | Owner | Kết nối của mọi người. |
| **Activity** | Owner | Mọi yêu cầu do ứng dụng AI gửi, lưu 365 ngày. |
| **Settings** | Owner | **Allow AI apps** (cho phép ứng dụng AI), và **Allow changes** (tắt thì mọi kết nối chỉ được đọc). |

Ứng dụng AI không bao giờ làm thay đổi điểm thật: điểm chỉ thay đổi trong sandbox. Những thay đổi cần mã qua email không làm được qua ứng dụng AI. Gói của bạn phải có **MCP apps**, và **Assistant** nếu muốn chat ngay trong console.

- [Dùng OctaP với Claude](/vi/business/use-octap-with-claude/)
- [Dùng Assistant trong console](/vi/business/use-the-console-assistant/)
- [Kết nối MCP host](/vi/mcp/connect-an-mcp-host/)
