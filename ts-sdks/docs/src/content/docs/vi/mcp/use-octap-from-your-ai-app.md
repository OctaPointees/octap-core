---
title: Dùng OctaP từ ứng dụng AI
description: Kết nối Claude, Cursor hoặc VS Code với tổ chức OctaP, hỏi bằng ngôn ngữ thường, dùng các lệnh slash có sẵn, và quản lý quyền MCP khi là Owner.
---

OctaP có một máy chủ MCP tại `https://mcp.octap.biz/mcp`. Ứng dụng AI hỗ trợ MCP, như Claude, Cursor hay VS Code, có thể kết nối tới đó. Khi đã kết nối, bạn hỏi về chương trình loyalty bằng ngôn ngữ thường, và nhờ làm các thay đổi hằng ngày, không cần mở dashboard.

- *"Chị Lan có bao nhiêu điểm, đang giữ voucher nào?"*
- *"Voucher nào đang chờ tôi duyệt?"*
- *"Tuần này chương trình chạy thế nào so với tuần trước?"*
- *"Tạo voucher giảm 10% cho tháng 12, 500 lượt, 200 điểm một lượt."*

Bạn đăng nhập bằng tài khoản Google dùng cho dashboard OctaP. Ứng dụng AI hành động thay bạn, trong một tổ chức, với vai trò của bạn ở đó (Owner hoặc Business Developer), trong một giờ. Nó chỉ thấy những gì bạn thấy trên dashboard.

## Kết nối ứng dụng

Chọn ứng dụng của bạn. Lần đầu dùng OctaP, ứng dụng sẽ mở trang đăng nhập Google. Nếu bạn thuộc nhiều tổ chức, trang đó hỏi bạn chọn tổ chức nào.

### Claude Code

Chạy một lần trong terminal:

```sh
claude mcp add --transport http octap https://mcp.octap.biz/mcp
```

Mở `claude`, gõ `/mcp`, chọn **octap**, rồi **Authenticate**.

### claude.ai và Claude Desktop

1. Mở **Settings → Connectors**.
2. Chọn **Add custom connector**.
3. Đặt tên `OctaP` và dán URL `https://mcp.octap.biz/mcp`.
4. Chọn **Connect** rồi đăng nhập.

Trong cuộc chat, mở menu công cụ và kiểm tra OctaP đang bật.

### Cursor

Thêm vào `~/.cursor/mcp.json`, hoặc `.cursor/mcp.json` trong project:

```json
{
  "mcpServers": {
    "octap": { "url": "https://mcp.octap.biz/mcp" }
  }
}
```

Mở **Settings → MCP** và chọn **Login** cạnh octap.

### VS Code (GitHub Copilot)

Thêm vào `.vscode/mcp.json` trong project:

```json
{
  "servers": {
    "octap": { "type": "http", "url": "https://mcp.octap.biz/mcp" }
  }
}
```

Chọn **Start** phía trên server trong file đó, rồi đăng nhập khi VS Code hỏi.

Dashboard OctaP có sẵn các lệnh này kèm nút sao chép: **Menu tài khoản → Connected MCP apps → Set up**.

## Cho phép thay đổi, hay chỉ đọc

Trên trang đăng nhập có ô **Also allow it to make changes**, mặc định không tích.

- **Không tích:** ứng dụng chỉ đọc.
- **Có tích:** ứng dụng còn chuẩn bị được thay đổi, như tạo voucher hay gửi lại webhook. Mọi thay đổi đều hiện cho bạn xem trước. Không có gì xảy ra cho tới khi bạn xác nhận trong chat.

Ứng dụng không bao giờ cộng, trừ hay hoàn điểm, và không bao giờ thấy secret của API key hay webhook. Mọi thay đổi đều nằm trong audit log dưới tên bạn.

Muốn đổi lựa chọn, hãy đăng nhập lại.

## Lệnh slash

OctaP cung cấp sẵn các hướng dẫn cho ứng dụng, gọi là prompt. Phần lớn ứng dụng hiện chúng thành lệnh slash:

- **Claude Code:** gõ `/mcp__octap__` rồi chọn, ví dụ `/mcp__octap__check_budget`.
- **claude.ai và Claude Desktop:** mở menu **+**, rồi chọn OctaP.
- **Cursor và VS Code:** gõ `/` trong chat.

| Lệnh | Ai dùng | Làm gì |
| --- | --- | --- |
| `find_customer` | Mọi người | Tìm khách theo tên, email, số điện thoại hoặc mã POS, và tóm tắt tình trạng |
| `summarize_member` | Mọi người | Số dư, hoạt động điểm gần đây và voucher của một thành viên |
| `check_member_transactions` | Mọi người | Giao dịch điểm đang chờ hoặc lỗi của một thành viên |
| `program_summary` | Mọi người | Chương trình chạy thế nào trong mấy ngày qua, so với kỳ trước |
| `draft_voucher` | Mọi người, khi cho phép thay đổi | Biến một câu thành voucher nháp, hỏi bạn trước khi tạo |
| `review_api_keys` | Mọi người | API key không dùng, cũ, hoặc có quyền ghi |
| `check_webhooks` | Mọi người | Webhook gửi lỗi, nhóm theo endpoint, kèm nguyên nhân có thể |
| `debug_integration` | Mọi người | Lệnh gọi API lỗi, nhóm theo nguyên nhân, kèm cách sửa có thể |
| `integrate_sdk` | Mọi người | Kiểm tra tích hợp từng bước và chỉ ra còn thiếu gì |
| `review_pending_vouchers` | Owner | Voucher đang chờ bạn duyệt, và cần kiểm tra gì trước |
| `decide_pending_vouchers` | Owner, khi cho phép thay đổi | Duyệt hoặc từ chối từng voucher đang chờ |
| `check_budget` | Owner | Ngân sách điểm còn lại, và có cần nạp thêm không |
| `review_console_access` | Owner | Nhân sự đang hoạt động, bị tạm khóa, và lời mời đang chờ |

Không cần lệnh cũng được: bạn luôn có thể hỏi trực tiếp. Danh sách tool đầy đủ ở [Tool và prompt MCP](/vi/mcp/tools-and-prompts/).

## Dành cho Owner: quản lý MCP của tổ chức

Mở **Menu tài khoản → Connected MCP apps** trên dashboard.

| Tab | Bạn làm được gì |
| --- | --- |
| **My apps** | Các kết nối của chính bạn, ở mọi tổ chức. Đăng xuất một hoặc tất cả. |
| **Team** | Kết nối của mọi người trong tổ chức này. Đăng xuất kết nối của bất kỳ ai. |
| **Activity** | Mọi lần gọi tool: lúc nào, ai, ứng dụng nào, tool nào, kết quả ra sao. Lọc theo người, tool hoặc kết quả. Phần tóm tắt cho thấy số lần gọi mỗi ngày, tỉ lệ lỗi và các tool dùng nhiều nhất. |
| **Settings** | Tắt MCP cho tổ chức, hoặc chỉ cho đọc. |

- **Tắt MCP:** mọi kết nối tới tổ chức bị đăng xuất ngay, và không ai đăng nhập được cho tới khi bạn bật lại.
- **Chỉ đọc:** mọi kết nối mất quyền thay đổi ở request kế tiếp, kể cả kết nối đã được cho phép. Bật lại quyền thay đổi thì các kết nối đó có lại quyền. Kết nối đăng nhập trong lúc đang chỉ đọc thì vẫn chỉ đọc.

Cả hai thiết lập đều được ghi vào audit log. Trợ lý trên dashboard là một phần của OctaP, nên không chịu ảnh hưởng của các thiết lập này.

## Khi có lỗi

| Bạn thấy gì | Vì sao | Cần làm gì |
| --- | --- | --- |
| *"MCP is turned off for this organization"* | Một Owner đã tắt MCP. | Nhờ Owner bật lại ở **Connected MCP apps → Settings**. |
| *"This MCP connection is read-only"* | Bạn không tích **Also allow it to make changes**, hoặc Owner đã đặt chỉ đọc. | Đăng nhập lại và tích ô đó. Nếu vẫn lỗi, hỏi Owner. |
| Ứng dụng đòi đăng nhập lại | Mỗi kết nối kéo dài một giờ. Hoặc bạn hay Owner đã đăng xuất nó. | Đăng nhập lại. |
| *"This Google account is not an Owner or Developer of any active organization"* | Tài khoản không thuộc đội ngũ của tổ chức nào đang hoạt động. | Dùng tài khoản bạn đăng nhập dashboard, hoặc nhờ Owner mời bạn. |
| Tool báo không tìm thấy | Id không tồn tại, hoặc thuộc tổ chức khác. | Kiểm tra bạn đang kết nối đúng tổ chức. |

Developer muốn tự chạy máy chủ, hoặc dùng API key qua stdio, xem [Kết nối MCP host](/vi/mcp/connect-an-mcp-host/).
