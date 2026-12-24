---
title: Tool và prompt MCP
description: Danh sách các tool đọc và ghi, phân quyền theo persona, tham số đầu vào/ra và prompt dựng sẵn của @octap/mcp.
---

Các tool trong `@octap/mcp` chỉ đọc, trừ khi người dùng đã đăng nhập cho phép thay đổi (xem [tool ghi](#tool-ghi-serve-http-chỉ-khi-người-dùng-cho-phép-thay-đổi)). Mỗi tool đều khai báo output schema và trả về dữ liệu có cấu trúc kèm JSON text.

## Phạm vi theo chế độ & persona

- **Local stdio (`octap-mcp` dùng API key):** cung cấp 3 tool thành viên (`get_member_balance`, `list_member_transactions`, `list_member_vouchers`) và 2 tool tài liệu (`search_docs`, `read_doc`).
- **Remote HTTP (`octap-mcp serve-http` đăng nhập Google Console):** cung cấp tool và prompt tùy theo persona của người dùng trong organization đang kết nối.

| Persona | Tools | Prompts |
| --- | --- | --- |
| **Business Developer** | 42 tool (`get_connection`, `get_organization`, `get_sign_in_origins`, `find_member`, `get_member`, `get_member_balance`, `list_member_transactions`, `list_member_vouchers`, `list_vouchers`, `get_voucher`, `list_voucher_batches`, `get_voucher_batch`, `list_campaigns`, `get_campaign`, `get_program`, `get_budget`, `list_api_keys`, `list_webhook_endpoints`, `list_webhook_deliveries`, `list_transactions`, `get_program_analytics`, `search_request_logs`, `get_request_log`, `get_api_errors`, `get_api_usage`, `get_program_insights`, `get_voucher_performance`, `get_campaign_performance`, `get_member_segments`, `get_member_summary`, `top_members`, `list_member_segment`, `get_members`, `get_membership`, `get_member_level`, `preview_voucher_plan`, `export_csv`, `get_export`, `search_docs`, `read_doc`, `get_audit_log`, `trace_key`) | `find_customer`, `check_member_transactions`, `summarize_member`, `review_api_keys`, `check_webhooks`, `integrate_sdk` |
| **Business Owner** | Toàn bộ 42 tool của Developer + 7 tool của Owner (`get_refund_policy`, `get_refund_policy_history`, `list_staff`, `list_invitations`, `list_mcp_tool_calls`, `list_sealed_records`, `verify_sealed_record`) | Toàn bộ 6 prompt của Developer + 3 prompt của Owner (`review_pending_vouchers`, `check_budget`, `review_console_access`) |

Core luôn kiểm tra lại organization, quy tắc ghi và persona trên mỗi HTTP request.

---

## Nhóm tool thành viên (stdio & `serve-http`)

### `get_member_balance`

| Đầu vào | Kiểu | Ghi chú |
| --- | --- | --- |
| `memberId` | UUID | Bắt buộc (tự động ẩn nếu cấu hình `resolveMemberId`) |

Trả về `confirmedBalance`, `pendingEarn`, `pendingRedemption`, `lifetimeEarned`, `lifetimeRedeemed`, `asOfCheckpoint`, `observedAt` và `stale`. Tương ứng với [`getBalance`](/vi/reference/node/credits/).

### `list_member_transactions`

| Đầu vào | Kiểu | Ghi chú |
| --- | --- | --- |
| `memberId` | UUID | Bắt buộc (ẩn nếu đặt `resolveMemberId`) |
| `limit` | 1–50 | Mặc định `20` |
| `cursor` | string | Truyền `nextCursor` từ trang trước |

Trả về `{ transactions, nextCursor }`, mới nhất trước. Mỗi giao dịch gồm `transactionId`, `type`, `status`, `pointsAmount` (`null` nếu đang chờ xác nhận), `estimatedPoints`, `purchaseAmount`, `blockchainDigest`, `createdAt` và `updatedAt`. Xem [Các giá trị trạng thái](/vi/reference/status-values/).

### `list_member_vouchers`

| Đầu vào | Kiểu | Ghi chú |
| --- | --- | --- |
| `memberId` | UUID | Bắt buộc (ẩn nếu đặt `resolveMemberId`) |
| `limit` | 1–50 | Mặc định `20` |
| `cursor` | string | Truyền `nextCursor` từ trang trước |

Trả về các voucher thành viên đang giữ gồm `ownershipId`, `voucherId`, `title`, `status`, `claimedAt`, `redeemedAt` và `expiresAt`. **Không bao giờ trả về mã serial.**

---

## Nhóm tool Console (chỉ có ở `serve-http`)

### Phiên kết nối & organization

| Tool | Persona | Đầu vào | Dữ liệu trả về |
| --- | --- | --- | --- |
| `get_connection` | Developer, Owner | Không | Organization đang kết nối (`id`, `name`, `slug`), persona, user đăng nhập, thời điểm hết hạn token `expiresAt`, múi giờ, đơn vị tiền tệ và giờ hiện tại `now` |
| `get_organization` | Developer, Owner | Không | Tên hiển thị & tên pháp lý, `organizationType`, `status`, `voucherApprovalRequired`, `logoUrl` (không lộ mã số thuế/giấy tờ) |
| `get_sign_in_origins` | Developer, Owner | Không | Các origin web được nhận phiên đăng nhập của khách (trang không có trong danh sách bị 403 khi đăng nhập). Chỉ đọc: danh sách chỉ đổi được trên console |
| `get_budget` | Developer, Owner | Không | Ngân sách điểm còn lại, tỷ lệ đã dùng, cảnh báo sắp cạn, shard thấp nhất, các lần nạp gần đây |
| `list_api_keys` | Developer, Owner | Không | `name`, `keyPrefix`, `scopes`, `status`, `environment` (`LIVE` hoặc `SANDBOX`), `createdAt`, `lastUsedAt` (không lộ raw key hay hash) |

### Thành viên

| Tool | Persona | Đầu vào | Dữ liệu trả về |
| --- | --- | --- | --- |
| `find_member` | Developer, Owner | `query` (tên/email/SĐT), `status`, `levelId` (lấy từ `get_membership`), `limit` (1–50), `cursor` | Danh sách thành viên phân trang (`items`, `nextCursor`), kèm hạng thành viên của từng người, và `memberId` để gọi các tool khác |
| `get_member` | Developer, Owner | `memberId` (UUID), tùy chọn lấy kèm giao dịch & voucher | Hồ sơ thành viên, trạng thái, số dư điểm và tùy chọn giao dịch/voucher (ẩn mã serial) |
| `get_membership` | Developer, Owner | Không | Các hạng thành viên: chế độ (`OFF`, `OCTAP`, `OWN_CODE`), quy tắc và đơn vị của nó (điểm, tiền theo đơn vị tiền tệ của tổ chức, số lần mua), cách khách bị hạ hạng, và mỗi hạng với mức cần đạt, điểm thưởng thêm và số khách đang giữ |
| `get_member_level` | Developer, Owner | `memberIds` (1–20 UUID), `includeHistory` (chỉ với một thành viên) | Hạng của từng thành viên và còn cách hạng kế tiếp bao xa, ai gần nhất đứng đầu; với một thành viên, kèm các lần đổi hạng gần nhất (ai đổi và lý do, không bao giờ có user id) |

### Voucher & batch

| Tool | Persona | Đầu vào | Dữ liệu trả về |
| --- | --- | --- | --- |
| `list_vouchers` | Developer, Owner | Tùy chọn `status` (vd: `PENDING_APPROVAL`, `DRAFT`, `ACTIVE`), từ khóa, `limit`, `cursor` | Danh mục phần thưởng kèm trạng thái, giá điểm, mức giảm, tồn kho và thời hạn |
| `get_voucher` | Developer, Owner | `voucherId` (UUID) | Chi tiết đầy đủ của voucher, yêu cầu duyệt mới nhất và lý do từ chối (nếu có) |
| `list_voucher_batches` | Developer, Owner | Tùy chọn `limit`, `cursor` | Các batch đã import kèm thống kê số lượng theo trạng thái |
| `get_voucher_batch` | Developer, Owner | `batchId` (UUID) | Chi tiết một batch và các voucher bên trong |
| `list_campaigns` | Developer, Owner | Tùy chọn `status`, `live`, `includeArchived` | Các chiến dịch với thời gian chạy, hệ số nhân điểm (`multiplier`), hệ số đang có hiệu lực hay không, và đã kết thúc (`over`) hay chưa |
| `get_campaign` | Developer, Owner | `campaignId` (UUID) | Một chiến dịch và các voucher thuộc chiến dịch |
| `get_program` | Developer, Owner | Không | Tỷ lệ tích điểm, thời hạn của điểm, và quy tắc on-chain có khớp hay không |

### Webhook, quản trị & nhân sự

| Tool | Persona | Đầu vào | Dữ liệu trả về |
| --- | --- | --- | --- |
| `get_refund_policy` | Owner | Không | Chính sách hoàn điểm hiện tại (`version`, `allowUnused`, `allowExpired`, `allowRedeemed`, `restockUnused`, `refundWindowDays`, `reason`) |
| `get_refund_policy_history` | Owner | Tùy chọn `beforeVersion`, `limit` | Các phiên bản chính sách trước đây, mới nhất trước, kèm `nextBeforeVersion` |
| `list_webhook_endpoints` | Developer, Owner | Không | Danh sách endpoint (`id`, `url` đã lược bỏ query string, `description`, `status`, `createdAt`; ẩn signing secret) |
| `list_webhook_deliveries` | Developer, Owner | Tùy chọn `status` (`PENDING`, `DELIVERED`, `DEAD_LETTER`), `endpointId`, `limit`, `cursor` | Các lượt gửi gần đây kèm số lần thử, `lastResponseStatus`, `lastError` và `nextAttemptAt` |
| `list_staff` | Owner | Không | Nhân sự có quyền vào Console (`name`, `email`, `persona`, `status`: active hoặc suspended) |
| `list_invitations` | Owner | Không | Lời mời vào Console (`email`, `role`, `status`, `expiresAt`; ẩn token/link mời) |

### Thống kê chương trình & tích hợp

| Tool | Persona | Trả lời câu hỏi |
| --- | --- | --- |
| `list_transactions` | Developer, Owner | Giao dịch điểm của cả tổ chức, lọc theo loại, trạng thái, thành viên hoặc khoảng ngày, có phân trang |
| `get_program_analytics` | Developer, Owner | Điểm phát, tiêu và đảo; thành viên hoạt động/đã đăng ký; voucher được nhận, dùng và hết hạn; xu hướng theo ngày |
| `top_members` | Developer, Owner | Thành viên có nhiều điểm được phát hoặc đã tiêu, nhiều giao dịch, hoặc số dư cao nhất |
| `list_member_segment` | Developer, Owner | Thành viên có điểm nhưng chưa từng tiêu, không hoạt động, và mới tham gia, kèm tổng số |
| `preview_voucher_plan` | Developer, Owner | Kiểm tra một kế hoạch voucher mà không tạo gì: mọi quy tắc Core sẽ từ chối, chi phí tối đa so với ngân sách (nếu có), số thành viên trong một nhóm đã đủ điểm để đổi, và số voucher thường được dùng, theo lịch sử của tổ chức |
| `search_request_logs`, `get_request_log` | Developer, Owner | Các lời gọi API theo thời gian, trạng thái, route hoặc môi trường của key (`SANDBOX`, `LIVE`), và một lời gọi theo request id |
| `get_api_errors` | Developer, Owner | Các lời gọi lỗi, nhóm theo route, mã trạng thái và lỗi; `environment` chỉ lấy lời gọi từ key sandbox hoặc live |
| `get_api_usage` | Developer, Owner | Số request, tỉ lệ lỗi và độ trễ theo nhóm, route và API key |
| `get_audit_log` | Developer, Owner | Ai đã làm gì, mới nhất trước. Owner đọc toàn bộ; Business Developer chỉ thấy mục về API key, webhook endpoint, delivery và lần reset sandbox (Core lọc) |
| `trace_key` | Developer, Owner | Lần một sự việc từ một khoá duy nhất (request id, transaction id, id bản voucher, serial, Sui digest hoặc mã đơn): lời gọi API và key đứng sau mỗi lần ghi lên chain, trạng thái trên chain, ngày niêm phong chứa nó, và mọi lần gửi webhook. Nếu khớp nhiều kết quả, tool trả về danh sách để chọn |
| `list_sealed_records` | Owner | Chỉ Owner: các ngày OctaP đã niêm phong trên Sui, mỗi ngày có bao nhiêu giao dịch, mục audit và lần ghi voucher, và đã lưu trữ trên Walrus chưa |
| `verify_sealed_record` | Owner | Chỉ Owner: Core tính lại một ngày đã niêm phong từ dữ liệu hiện có và so với bản niêm phong OctaP lưu (không đọc từ Sui), cho biết còn khớp không và phần nào khác; muốn kiểm tra trên chain thì dùng `@octap/verify` |

### Tài liệu cho developer

| Tool | Persona | Trả lời điều gì |
| --- | --- | --- |
| `search_docs` | Developer, Owner (và stdio) | Các trang phù hợp nhất trong tài liệu này, kèm đoạn trích và URL; `locale` là `en` hoặc `vi` |
| `read_doc` | Developer, Owner (và stdio) | Một trang dạng Markdown theo đường dẫn (ví dụ `guides/receive-webhooks`). Mỗi trang cũng là một resource, `octap://docs/<path>` (`octap://docs/vi/<path>` cho tiếng Việt) |

## Tool ghi (`serve-http`, chỉ khi người dùng cho phép thay đổi)

Khi host xin scope `mcp:write`, trang đăng nhập của Core hiện ô **Also allow it to make changes** (mặc định không chọn). Chỉ khi người dùng chọn ô này thì các tool dưới đây mới xuất hiện; nếu không, kết nối vẫn chỉ đọc và Core từ chối mọi thao tác ghi.

Mỗi thay đổi gồm hai bước. Tool tương ứng chỉ **chuẩn bị** thay đổi và trả về bản tóm tắt cùng `confirmationId`; chưa có gì thay đổi. **`confirm_change`** thực hiện thay đổi sau khi người dùng đồng ý. Mỗi xác nhận chỉ dùng được một lần, cho đúng request đó, trong 5 phút; gọi lại với cùng id sẽ nhận lại kết quả lần đầu, không thay đổi hai lần. Core kiểm tra lại persona khi ghi và lưu vào audit log dưới tên người dùng.

| Tool | Chuẩn bị | Owner | Developer |
| --- | --- | --- | --- |
| `create_voucher` | Một voucher nháp mới | ✅ | ✅ |
| `update_voucher` | Sửa trường (Developer: chỉ bản nháp) | ✅ | ✅ |
| `submit_voucher` | Gửi bản nháp cho Owner duyệt | — | ✅ |
| `withdraw_voucher` | Rút voucher đang chờ duyệt về nháp | ✅ | ✅ |
| `activate_voucher` | Phát hành bản nháp, hoặc mở lại voucher đang tạm dừng | ✅ | khi Core cho phép |
| `pause_voucher` | Tạm dừng nhận mới | ✅ | — |
| `approve_voucher`, `reject_voucher` | Duyệt hoặc từ chối voucher đang chờ | ✅ | — |
| `import_vouchers` | Tối đa 100 voucher thành một lô nháp; mã đã tồn tại được báo lại, không bị ghi đè | ✅ | ✅ |
| `activate_voucher_batch` | Phát hành các voucher nháp/đang chờ của lô, đúng như người dùng đã xem | ✅ | ✅ (gửi Owner duyệt khi bật duyệt) |
| `pause_voucher_batch`, `resume_voucher_batch` | Tạm dừng hoặc mở lại việc nhận voucher của lô | ✅ | — |
| `archive_voucher_batch` | Cất lô đi; voucher đang chạy vẫn chạy | ✅ | ✅ |
| `create_campaign` | Một chiến dịch nháp mới: thời gian chạy (không có `startsAt` thì bắt đầu khi người dùng xác nhận), có hoặc không có hệ số nhân điểm | ✅ | ✅ |
| `activate_campaign`, `pause_campaign`, `resume_campaign` | Duyệt, tạm dừng hoặc tiếp tục một chiến dịch (kết thúc hoặc cất chỉ làm trong console) | ✅ | — |
| `activate_campaign_vouchers`, `archive_campaign_vouchers` | Các voucher của chiến dịch, như một lô; bị từ chối khi chiến dịch đã kết thúc | ✅ | ✅ |
| `pause_campaign_vouchers`, `resume_campaign_vouchers` | Dừng hoặc mở lại việc nhận voucher của chiến dịch | ✅ | — |
| `update_member_details` | Metadata của thành viên | ✅ | — |
| `rename_api_key`, `revoke_api_key` | Theo tiền tố khóa; không bao giờ tạo khóa mới (bí mật sẽ lộ vào hội thoại) | ✅ | ✅ khóa chỉ đọc |
| `set_refund_policy` | Phiên bản chính sách hoàn mới, chỉ hiện các thay đổi | ✅ | — |
| `set_voucher_approval_required` | Bật/tắt Owner duyệt voucher của Developer | ✅ | — |
| `update_organization_display` | Tên hiển thị hoặc logo (thông tin pháp lý đi qua System Admin) | ✅ | — |
| `enable_webhook_endpoint`, `disable_webhook_endpoint` | Bật/tắt gửi sự kiện tới endpoint; không bao giờ đăng ký hay xoay secret | ✅ | — |
| `replay_webhook_delivery` | Gửi lại một lần giao thất bại | ✅ | ✅ |
| `set_webhook_endpoint_events` | Chọn endpoint nhận những loại sự kiện nào, hoặc mọi loại | ✅ | — |
| `replay_webhook_deliveries` | Gửi lại mọi lần giao thất bại của một endpoint kể từ một thời điểm | ✅ | ✅ |
| `send_test_webhook` | Gửi sự kiện `webhook.test` kèm lời nhắn tới một endpoint, chỉ thử một lần | ✅ | ✅ |
| `sandbox_earn` | Cộng điểm thử cho một thành viên trên sổ sandbox, dưới một key sandbox có quyền ghi. Không có gì thật thay đổi | ✅ | ✅ |
| `sandbox_redeem` | Dùng điểm thử của thành viên để giảm giá, giữ và chốt ngay một lần | ✅ | ✅ |
| `reset_sandbox` | Xóa mọi số dư và giao dịch sandbox; được ghi vào nhật ký kiểm toán | ✅ | ✅ |
| `confirm_change` | Thực hiện thay đổi đã chuẩn bị | ✅ | ✅ |

---

## Prompt dựng sẵn (`serve-http`)

Các MCP host có thể hiển thị trực tiếp các prompt sau cho người dùng:

| Prompt | Persona | Tham số | Mục đích |
| --- | --- | --- | --- |
| `find_customer` | Developer, Owner | `who` (tên, email hoặc SĐT) | Tìm khách hàng và tóm tắt trạng thái |
| `summarize_member` | Developer, Owner | `memberId` | Tóm tắt số dư, lịch sử điểm gần đây và voucher đang giữ |
| `check_member_transactions` | Developer, Owner | `memberId` | Tìm các giao dịch điểm đang `PENDING` hoặc lỗi để debug tích hợp |
| `review_api_keys` | Developer, Owner | Không | Phát hiện API key chưa từng dùng, cũ hoặc có quyền ghi |
| `review_pending_vouchers` | Owner | Không | Liệt kê các voucher chờ Owner duyệt và những điểm cần kiểm tra trước khi duyệt |
| `check_budget` | Owner | Không | Kiểm tra ngân sách điểm còn lại và có cần nạp thêm hay không |
| `check_webhooks` | Developer, Owner | Không | Nhóm các webhook delivery lỗi/đang retry theo endpoint và gợi ý nguyên nhân |
| `review_console_access` | Owner | Không | Rà soát danh sách Owner, Business Developer, tài khoản bị tạm ngưng và lời mời đang chờ |
| `draft_voucher` | Developer, Owner (cần `mcp:write`) | `description` | Tạo voucher nháp từ một câu mô tả, xác nhận trước khi tạo |
| `program_summary` | Developer, Owner | `days` (tùy chọn, mặc định 7) | Chương trình hoạt động thế nào, so với kỳ trước |
| `debug_integration` | Developer, Owner | Không | Các lời gọi API lỗi, nhóm theo nguyên nhân, kèm cách sửa |
| `integrate_sdk` | Developer, Owner | Không | Kiểm tra tích hợp từng bước (API key, request đầu tiên, chương trình, webhook endpoint, một lần gửi) và cho biết còn thiếu gì, ai cần làm, và nên đọc trang tài liệu nào |
| `decide_pending_vouchers` | Owner (cần `mcp:write`) | Không | Duyệt hoặc từ chối từng voucher đang chờ, xác nhận từng cái |
