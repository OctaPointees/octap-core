---
title: Thiết lập doanh nghiệp
description: Đăng nhập, tạo organization, xác minh doanh nghiệp, và thiết lập chương trình tích điểm.
---

## Tạo organization

1. Mở console và bấm **Sign in with Google**.
2. Bấm **Create an organization**.
3. **Step 1: Choose the type of organization**: chọn **Individual / Household business** (cá nhân, hộ kinh doanh) hoặc **Company (registered legal entity)** (công ty).
4. **Step 2: Organization information**:
   - tên và slug của organization;
   - **Website**, một trang https có nội dung;
   - **Your terms of use (URL)**, đường dẫn điều khoản sử dụng, cùng tên miền với website;
   - **What your business does**, mô tả doanh nghiệp, tối đa 1000 ký tự;
   - hộ kinh doanh nhập **CCCD number** của chủ hộ; công ty nhập **Tax ID (MST)** rồi bấm **Look up**. Tên pháp lý và địa chỉ được lấy từ cơ sở dữ liệu quốc gia về đăng ký doanh nghiệp, không gõ tay được.
5. **Step 3: Verify your phone number**: nhập số di động Việt Nam, bấm **Send code**, rồi nhập mã 6 số nhận qua SMS. Mỗi số điện thoại chỉ thuộc một tài khoản OctaP.
6. **Step 4: Your name**, ghi đúng như trên CCCD.
7. Ở **Review and finish**, tích **I agree to the OctaP Terms** và bấm **Create organization**.

Organization được tạo ngay, ở trạng thái **Not verified**, và chỉ mở được trang xác minh cho tới khi xác minh xong. Mỗi tài khoản giữ tối đa 5 organization, tính cả những cái đang chờ duyệt.

## Xác minh doanh nghiệp

Mở organization và bấm **Verify organization**.

**Hộ kinh doanh**: do chủ hộ xác minh.

1. **Step 1: Whose identity**: kiểm tra số CCCD và tích **I am the owner of this business, and the CCCD is mine.**
2. **Step 2: Both sides of the CCCD**: chụp rõ mặt trước và mặt sau, mỗi ảnh tối đa 8 MB.
3. **Step 3: Camera check**: bấm **Start camera check** và làm theo các động tác được yêu cầu, như quay đầu hoặc mỉm cười.

**Công ty**: do một người đại diện theo pháp luật của công ty xác minh, bằng chính tài khoản của họ, qua hai bước.

1. **Danh tính của bạn**: nhập số CCCD của chính bạn, tích **The CCCD is mine.**, rồi chụp CCCD và kiểm tra bằng camera như trên.
2. **Giấy chứng nhận đăng ký doanh nghiệp**: tải lên (PDF hoặc ảnh, tối đa 10 MB) và bấm **Send the certificate**. Không cần nhập gì: OctaP đọc giấy, kiểm tra mã số thuế đúng là của công ty này và giấy ghi bạn là người đại diện theo pháp luật, kèm số CCCD của bạn. Nếu khớp, công ty được xác minh ngay. Nếu giấy ghi tên bạn nhưng không có số CCCD 12 số (giấy cũ ghi CMND 9 số), quản trị viên OctaP sẽ kiểm tra thủ công và không tính lượt thử. Doanh nghiệp tư nhân do chủ doanh nghiệp xác minh.

Trước khi kiểm tra, OctaP xin sự đồng ý của bạn; bạn có thể rút lại sau trên cùng trang đó. Nếu danh tính của bạn đã được xác minh trước đây, hộ kinh doanh mới của bạn được xác minh ngay, còn công ty thì chuyển thẳng sang bước giấy chứng nhận.

Mỗi organization có 5 lượt thử. Giấy chứng nhận không khớp tính là một lượt, kèm lý do:

| Lý do | Cách khắc phục |
| --- | --- |
| Không đọc được giấy chứng nhận | Tải lên bản rõ nét và đầy đủ: file PDF từ cổng đăng ký doanh nghiệp quốc gia, hoặc ảnh chụp thẳng từng trang, đủ sáng. |
| Mã số thuế không phải của công ty này | Tải lên giấy chứng nhận của đúng công ty đã đăng ký, hoặc sửa mã số thuế của organization. |
| Giấy không ghi bạn là người đại diện theo pháp luật | Nếu bạn được người đại diện theo pháp luật uỷ quyền, xem phần dưới. |

## Nếu bạn được người đại diện theo pháp luật uỷ quyền

OctaP chỉ tự động xác minh công ty cho người đại diện theo pháp luật có tên trên giấy chứng nhận. Nếu bạn làm thay công ty theo giấy uỷ quyền, hãy gửi giấy tờ ngay trên trang xác minh, quản trị viên OctaP sẽ kiểm tra thủ công:

1. Xác minh danh tính của chính bạn trước (bước 1 ở trên): giấy uỷ quyền phải ghi tên và số CCCD của bạn.
2. Trên trang xác minh, bấm **Tôi không phải người đại diện theo pháp luật: tôi được uỷ quyền**.
3. Tải lên, mỗi giấy là một file PDF hoặc ảnh rõ nét (tối đa 10 MB):
   - **giấy chứng nhận đăng ký doanh nghiệp**;
   - **giấy uỷ quyền** có chữ ký của một người đại diện theo pháp luật có tên trên giấy chứng nhận (và dấu công ty nếu công ty dùng con dấu). Giấy uỷ quyền cho bạn “đăng ký và quản trị tài khoản OctaP” của công ty, ghi tên và số CCCD của bạn, ký trong vòng 12 tháng, và ghi rõ người đại diện đồng ý để OctaP xử lý thông tin và CCCD của họ;
   - **mặt trước** và **mặt sau** CCCD của người đại diện theo pháp luật đó.

   Rồi nhập họ tên và số CCCD của người đại diện đúng như trên thẻ, và bấm **Gửi để xét duyệt**. [Mẫu giấy uỷ quyền](/templates/octap-giay-uy-quyen-letter-of-authorization.docx) (Word, tiếng Việt và tiếng Anh) có đủ các nội dung trên; giấy của bạn cũng được nếu có cùng nội dung.
4. Organization ở trạng thái **In review** cho đến khi OctaP quyết định, và bạn sẽ được thông báo. Nếu OctaP chấp nhận, công ty được xác minh. Nếu không, trang sẽ hiện lý do: hãy gửi lại giấy tờ đã sửa theo cách trên. Gửi giấy tờ không tính vào 5 lượt thử của bạn.

Khi đã hết 5 lượt thử, hãy gửi email CCCD của bạn, và với công ty là giấy chứng nhận đăng ký doanh nghiệp, kèm mã tổ chức tới địa chỉ trang hiển thị.

## Kết quả

| Trạng thái | Ý nghĩa |
| --- | --- |
| **Not verified** | Chưa xác minh. Lần thử không đạt sẽ hiện lý do, cách khắc phục và số lần thử còn lại. Khi hết lượt, OctaP quyết định thủ công dựa trên giấy tờ bạn gửi qua email. Giấy uỷ quyền bị từ chối sẽ hiện lý do ở đây. |
| In review | OctaP kiểm tra thủ công: giấy tờ của người được uỷ quyền, giấy chứng nhận không ghi số CCCD của bạn, hoặc kiểm tra đã đạt nhưng một tài khoản OctaP khác đã dùng mã số thuế hoặc CCCD này. |
| **Verified** | Sẵn sàng dùng. Bạn là Owner. |
| Not accepted | OctaP từ chối. Quyết định này là cuối cùng. |

Khi đã xác minh, organization nhận một license dùng thử miễn phí. Xem [Gói và thanh toán](/vi/console/billing/).

## Việc đầu tiên

Dashboard hiện một danh sách việc cần làm:

1. **Set your points rules** trong **Loyalty program**. OctaP duyệt bước này một lần. Xem [Chương trình và ngân sách](/vi/console/program-and-budget/).
2. **Create an API key** cho server của bạn. Xem [Kết nối hệ thống](/vi/console/connect-your-systems/).
3. Thêm website cửa hàng vào **Customer sign-in** để khách đăng ký được. Xem [Thành viên](/vi/console/members/#đăng-nhập-của-khách-hàng).
4. **Choose a plan** trước khi hết hạn dùng thử.
