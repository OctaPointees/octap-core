---
title: Kiểm tra một ngày đã niêm phong
description: Để kiểm toán viên đối chiếu dữ liệu điểm và nhật ký thao tác của một ngày với bản niêm phong trên Sui, không cần tài khoản OctaP và không phải tin OctaP.
---

Khi một kỳ kết thúc (mặc định là một ngày UTC), OctaP niêm phong dữ liệu điểm và nhật ký thao tác của từng tổ chức trong kỳ đó: ghi mã băm (hash) của dữ liệu kỳ lên Sui, nối chuỗi với kỳ trước. Sau đó kiểm toán viên kiểm tra được dữ liệu mình nhận có đúng là dữ liệu đã niêm phong hay không. Họ không cần tài khoản OctaP, và phép kiểm không tin gì từ OctaP ngoài chính dữ liệu trong file.

## 1. Owner tải dữ liệu của ngày

Trong console, Owner mở **Audit → Sealed records**, chọn một ngày đã niêm phong rồi bấm **Download for auditor**. File này là gói bằng chứng của ngày, giống hệt gói mà server lấy được qua `GET /v1/console/organizations/:organizationId/evidence/:periodId/bundle`. Owner gửi file cho kiểm toán viên.

## 2. Kiểm toán viên chạy một lệnh

Trên bất kỳ máy nào có Node.js 20 trở lên:

```bash
npx @octap/verify bundle.json
```

[`@octap/verify`](https://www.npmjs.com/package/@octap/verify) tính lại mọi hash từ dữ liệu trong file, rồi đọc bản niêm phong trực tiếp từ một full node Sui qua gRPC. Muốn đọc từ node do kiểm toán viên tự chạy hoặc tự chọn, thêm `--rpc <url>`.

## 3. Đọc kết quả

```text
✓ MATCH — <organizationId>, 2026-11-25T00:00:00.000Z → 2026-11-26T00:00:00.000Z
  sealed on-chain at 2026-11-26T00:05:12.000Z
  1520 ledger facts, 84 audit facts
  https://suiscan.xyz/<network>/tx/<digest>
```

| Mã thoát | Kết quả | Ý nghĩa |
| --- | --- | --- |
| `0` | **MATCH** | Dữ liệu trong file đúng là dữ liệu đã niêm phong. Kết quả ghi tổ chức, kỳ, thời điểm niêm phong, số bản ghi và link Suiscan tới bản niêm phong |
| `1` | **MISMATCH** | Có phần không khớp, và kết quả nói rõ phần nào (bảng dưới) |
| `2` | Không kiểm được | Không đọc được file, không đọc được bản niêm phong, hoặc gói ghi một mạng mà `@octap/verify` không hỗ trợ |

Khi không khớp, kết quả nêu phần sai lệch:

| Phần | Ý nghĩa |
| --- | --- |
| `ledger`, `audit` | Dữ liệu của phần đó không phải dữ liệu đã niêm phong: có bản ghi bị thêm, bớt hoặc sửa |
| `manifest` | Gói ghi một tổ chức khác, một kỳ khác hoặc một mắt xích khác trong chuỗi |
| `seal` | Không có bản niêm phong thật ở id mà gói đưa ra |

## Không cần công cụ nào của OctaP: từ Google Drive của Owner

Owner có thể kết nối Google Drive của mình ở trang **Audit**. Sau mỗi lần niêm phong, OctaP lưu kỳ đó vào tài khoản của chính Owner, mỗi ngày một thư mục:

| File | Là gì |
| --- | --- |
| `points.csv`, `activity.csv`, `vouchers.csv` | Dữ liệu, mở bằng Excel |
| `summary.json` | Bản tóm tắt đã niêm phong. SHA-256 của nó chính là `manifest_hash` của bản niêm phong |
| `points.jsonl`, `activity.jsonl`, `vouchers.jsonl` | Dữ liệu đúng như lúc niêm phong. SHA-256 của mỗi file là `sha256` của phần tương ứng trong `summary.json` (`ledger`, `audit`, `vouchers`) |
| `evidence.json` | Gói bằng chứng, cho `npx @octap/verify` |
| `README.txt` | Các bước dưới đây, kèm link tới bản niêm phong của ngày |

`history.json`, nằm cạnh các thư mục ngày, là toàn bộ lịch sử, cho `npx @octap/verify history history.json`.

Vì vậy phép kiểm không cần gì từ OctaP: không tài khoản, không công cụ, kể cả trang web OctaP.

1. Mở bản niêm phong trên một trang tra cứu Sui công khai (link có trong `README.txt`), ghi lại `manifest_hash` trong sự kiện `EvidenceSealed`.
2. Tính SHA-256 của `summary.json` bằng công cụ có sẵn trên máy: `shasum -a 256 summary.json` (Mac hoặc Linux), hoặc `Get-FileHash summary.json -Algorithm SHA256` (Windows PowerShell). Trang tra cứu có thể hiển thị hash dạng hex hoặc base64; `README.txt` có lệnh cho cả hai dạng.
3. Hai giá trị phải giống nhau. Sau đó kiểm từng file `.jsonl` với phần tương ứng trong `summary.json` theo cách tương tự.

File trong Drive mà ai đó đã sửa, kể cả OctaP, sẽ không còn ra đúng hash đã niêm phong. Google cũng lưu lịch sử thay đổi của mọi file.

## Phép kiểm chứng minh được gì, và không chứng minh được gì

- Chứng minh dữ liệu của một ngày đã niêm phong không bị sửa kể từ lúc niêm phong. Vì mỗi ngày nối chuỗi với ngày trước, cũng không thể tráo một ngày bằng ngày khác mà phép kiểm không phát hiện.
- Không chứng minh dữ liệu ghi vào ngay từ đầu là đúng. Nếu hệ thống của merchant khai sai số tiền đơn hàng, bản niêm phong ghi đúng con số sai đó.
- Dữ liệu ghi sau lần niêm phong gần nhất chưa được bảo vệ cho tới lần niêm phong kế tiếp.
- Đọc bản niêm phong cũ cần một full node còn giữ lịch sử đó. Full node công khai có thể xoá bớt giao dịch cũ; để tránh việc này, dùng archive node hoặc node của chính kiểm toán viên qua `--rpc`.

## Dùng trong code

Phép kiểm này cũng có dạng thư viện, ví dụ để đưa vào quy trình kiểm toán tự động:

```ts
import { suiSealReader, verifyBundle } from '@octap/verify';

const result = await verifyBundle(bundle, suiSealReader(bundle.seal.network));
if (result.result === 'MISMATCH') console.log(result.mismatched, result.reasons);
```
