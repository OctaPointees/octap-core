---
title: Các giá trị trạng thái
description: Ý nghĩa của từng trạng thái giao dịch, voucher và webhook.
---

## Trạng thái giao dịch

`LoyaltyTxStatus`, trên các lần tích điểm, đổi điểm và trong lịch sử.

| Trạng thái | Ý nghĩa |
| --- | --- |
| `PENDING` | Đã nhận và đang chờ chain, hoặc chờ chữ ký của khách hàng |
| `CONFIRMED` | Chain đã xác nhận |
| `FAILED` | Chắc chắn thất bại, và mọi khoản điểm đang giữ đã được trả lại |
| `REVERSED` | Đã xác nhận, rồi sau đó được hoàn |

## Loại giao dịch

`LoyaltyTxType`: `EARN`, `REDEEM`, `REVERSAL`, `TRANSFER`, `EXPIRY` hoặc `ADJUSTMENT`.

## Trạng thái voucher của khách

`VoucherOwnershipStatus`, trên các lượt nhận voucher và voucher của thành viên.

| Trạng thái | Ý nghĩa | Tiếp theo |
| --- | --- | --- |
| `RESERVED` | Đang chờ chain, khách hàng chưa sở hữu | Nhận voucher trả phí: khách ký rồi hoàn tất. Được tặng hoặc nhận miễn phí: chờ. |
| `AVAILABLE` | Đã sở hữu và sẵn sàng dùng | Chuẩn bị một lượt dùng để khách hàng ký |
| `REDEEMED` | Đã dùng | Không có |
| `EXPIRED` | Đã quá hạn | Không có |
| `CANCELLED` | Thất bại, bị bỏ dở hoặc đã hoàn điểm | Có thể nhận lại với một idempotency key mới |

## Trạng thái voucher

`VoucherStatus`, trong danh mục.

| Trạng thái | Ý nghĩa |
| --- | --- |
| `DRAFT` | Chưa mở cho khách |
| `PENDING_APPROVAL` | Đang chờ Owner duyệt, khi tổ chức bật yêu cầu duyệt. Không sửa hay nhận được. Được duyệt thì voucher được phát hành và thành `ACTIVE`; bị từ chối hoặc rút lại thì về `DRAFT`. |
| `ARCHIVED` | Bản nháp (hoặc voucher đang chờ duyệt) của một lô đã lưu trữ. Chưa từng phát hành, không sửa, gửi duyệt hay nhận được. Nhập lại `code` của nó trong một lô mới thì nó thành `DRAFT` ở lô đó. |
| `ACTIVE` | Khách nhận được |
| `PAUSED` | Tạm dừng cho nhận |
| `EXPIRED` | Đã qua ngày kết thúc |
| `DEPLETED` | Hết tồn kho. Một lần hoàn điểm có trả lại tồn kho sẽ đưa nó về `ACTIVE`. |

## Trạng thái webhook

| Kiểu | Giá trị |
| --- | --- |
| `WebhookEndpointStatus` | `ACTIVE`, `DISABLED` |
| `WebhookDeliveryStatus` | `PENDING`, `DELIVERED`, `DEAD_LETTER` |
