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

**Công ty**: do người đại diện theo pháp luật xác minh, bằng chính tài khoản của họ. Bạn phải là người có tên trên giấy chứng nhận.

1. Tải lên **Business registration certificate** (giấy chứng nhận đăng ký doanh nghiệp, PDF hoặc ảnh, tối đa 10 MB), nhập mã số thuế, họ tên và số CCCD của người đại diện đúng như in trên giấy, rồi bấm **Send the certificate**.
2. Chụp CCCD và kiểm tra bằng camera như trên.
3. OctaP xác nhận giấy chứng nhận, rồi công ty được xác minh.

Trước khi kiểm tra, OctaP xin sự đồng ý của bạn; bạn có thể rút lại sau trên cùng trang đó. Nếu danh tính của bạn đã được xác minh trước đây, hộ kinh doanh mới của bạn được xác minh ngay, còn công ty có giấy chứng nhận ghi tên bạn thì không cần kiểm tra camera lại.

## Kết quả

| Trạng thái | Ý nghĩa |
| --- | --- |
| **Not verified** | Chưa xác minh. Lần thử không đạt sẽ hiện lý do, cách khắc phục và số lần thử còn lại. |
| In review | OctaP xem xét thủ công: kiểm tra tự động không kết luận được, đã hết lượt thử, hoặc đây là công ty. |
| **Verified** | Sẵn sàng dùng. Bạn là Owner. |
| Not accepted | OctaP từ chối. Quyết định này là cuối cùng. |

Khi đã xác minh, organization nhận một license dùng thử miễn phí. Xem [Gói và thanh toán](/vi/console/billing/).

## Việc đầu tiên

Dashboard hiện một danh sách việc cần làm:

1. **Set your points rules** trong **Settings › Loyalty program**. OctaP duyệt bước này một lần. Xem [Chương trình và ngân sách](/vi/console/program-and-budget/).
2. **Create an API key** cho server của bạn. Xem [Kết nối hệ thống](/vi/console/connect-your-systems/).
3. Thêm website cửa hàng vào **Customer sign-in** để khách đăng ký được. Xem [Thành viên](/vi/console/members/#đăng-nhập-của-khách-hàng).
4. **Choose a plan** trước khi hết hạn dùng thử.
