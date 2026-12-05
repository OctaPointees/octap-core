---
title: OctapAuth
description: API đăng nhập, phiên và ký giao dịch của Browser SDK.
---

## createOctapAuth

```ts
import { createOctapAuth } from '@octap/browser-sdk';

const auth = createOctapAuth(options);
```

`new OctapAuth(options)` có tác dụng tương tự.

| Tùy chọn | Kiểu | Mô tả |
| --- | --- | --- |
| `organizationId` | `string` | **Bắt buộc.** Khách hàng đăng ký vào tổ chức này. |
| `apiBaseUrl` | `string` | URL của Core API. Mặc định là `https://api.octap.biz`. |
| `persistence` | `'session' \| 'memory'` | Nơi lưu phiên. Mặc định là `'session'`. |
| `timeoutMs` | `number` | Timeout của request. Mặc định 35 giây. Finalize chờ 90 giây. |
| `fetch` | `typeof fetch` | Thay thế `fetch` toàn cục. |

Phiên đã lưu gắn với tổ chức và URL API, nên đổi một trong hai sẽ không khôi phục được phiên.

## currentUser

Khách hàng đang đăng nhập, có ngay sau khi tải lại trang. `null` khi phiên hết hạn.

```ts
auth.currentUser: OctapUser | null
```

| Field | Kiểu | Mô tả |
| --- | --- | --- |
| `endUserId` | `string` | |
| `memberId` | `string` | `organizationEndUserId` của họ trong tổ chức của bạn |
| `suiAddress` | `string` | |

## onAuthStateChanged

Gọi listener với khách hàng hiện tại ngay sau khi đăng ký, rồi mỗi khi có thay đổi. Trả về hàm để hủy đăng ký.

```ts
auth.onAuthStateChanged(listener: (user: OctapUser | null) => void): () => void
```

## signIn

Mở cửa sổ đăng nhập của OctaP và trả về khách hàng sau khi họ đăng nhập bằng Google. Lần đăng nhập đầu tiên đăng ký họ vào tổ chức của bạn. Hãy gọi trong handler click, nếu không trình duyệt sẽ chặn cửa sổ. Gọi lại khi cửa sổ đang mở sẽ trả về cùng lần đăng nhập đó.

```ts
auth.signIn(options?: { signal?: AbortSignal }): Promise<OctapUser>
```

Origin của trang phải nằm trong sign-in origins của tổ chức, được đặt trong console. OctaP từ chối gửi kết quả đăng nhập cho trang khác, và khi đó `signIn` lỗi `api-error` với status 403. Nếu website gửi `Cross-Origin-Opener-Policy: same-origin`, hãy dùng `same-origin-allow-popups`, nếu không cửa sổ đăng nhập không báo kết quả về được.

Khách hàng mới, chưa có số điện thoại và chưa là thành viên ở doanh nghiệp nào, còn phải xác minh số điện thoại trong cửa sổ đó, bằng mã gửi qua SMS, trước khi `signIn` trả về. Khách đã xác minh số và lần đầu tham gia doanh nghiệp của bạn sẽ được hỏi một lần, trong cùng cửa sổ, có chia sẻ số với bạn không; trả lời thế nào cũng đăng nhập được. Không có đồng ý của khách thì console của bạn không hiện số của họ. Cửa sổ có tổng cộng 10 phút.

## renderSignInButton

Hiển thị một nút gọi `signIn()`. Nút không hiển thị khi khách đang đăng nhập, và xuất hiện lại khi họ đăng xuất hoặc phiên hết hạn.

```ts
auth.renderSignInButton(element: HTMLElement, options?: RenderOptions): void
```

| Tùy chọn | Kiểu | Mô tả |
| --- | --- | --- |
| `onError` | `(error: OctapAuthError) => void` | Lỗi đăng nhập, xảy ra bên ngoài mọi lệnh gọi bạn có thể await |
| `label` | `string` | Chữ trên nút. Mặc định là "Sign in with Google". |
| `className` | `string` | Class cho nút, để style giống trang của bạn |

## getIdToken

Trả về customer token để backend [xác minh](/vi/guides/verify-a-customer/). OctaP ký token này cho riêng tổ chức của bạn, có hiệu lực tối đa một giờ. Nếu đã hết hạn, khách hàng bị đăng xuất và lệnh này ném `token-expired`.

```ts
auth.getIdToken(): Promise<string>
```

## signAndFinalize

Ký một claim `RESERVED` và finalize. Voucher chưa thuộc về khách hàng cho đến khi lệnh này hoàn tất. Không bao giờ tự thử lại.

```ts
auth.signAndFinalize(claim: SignableClaim, options?: RequestOptions): Promise<FinalizedClaim>
```

`claim` cần `status`, `digest` và `transactionBytes`, do `claimVoucher` trên backend trả về. `options` nhận `signal` và `timeoutMs`.

Mọi lỗi trừ giới hạn tần suất đều trở thành `outcome-unknown`, vì response lỗi không chứng minh được giao dịch không lên chain. Giới hạn tần suất là lỗi duy nhất chứng minh chưa có gì được thực hiện, nên nó xuất hiện dưới dạng `api-error` với status 429.


## signAndFinalizeVoucherUse

Ký lượt dùng voucher của khách hàng và finalize. Hãy cho khách hàng thấy họ đang dùng gì trước: chữ ký này là thứ duy nhất đánh dấu được voucher của họ là đã dùng.

```ts
auth.signAndFinalizeVoucherUse(use: SignableVoucherUse, options?: RequestOptions): Promise<FinalizedVoucherUse>
```

`use` là kết quả `prepareVoucherUse` trả về trên server của bạn. Giống `signAndFinalize`, nó không bao giờ tự thử lại, và báo `outcome-unknown` khi chưa rõ kết quả. Nó thất bại với `invalid-claim` khi không có gì để ký.

## signTransaction

Trả về chữ ký zkLogin trên transaction bytes dạng base64, và không gửi gì. Từ chối bytes có người gửi không phải khách hàng đang đăng nhập.

```ts
auth.signTransaction(transactionBytes: string): Promise<string>
```

## sendPhoneCode

Gửi mã qua SMS tới số mà khách hàng đang đăng nhập muốn thêm, hoặc muốn đổi sang. `consent` phải là `true`: khách đã đồng ý, trên trang của bạn, chia sẻ số này với bạn. Đồng ý này chỉ dành cho doanh nghiệp của bạn; các doanh nghiệp khách đã chia sẻ số cũ sẽ thấy số mới, còn những doanh nghiệp khác thì không thấy số nào.

```ts
auth.sendPhoneCode(input: { phoneNumber: string; consent: boolean }, options?: RequestOptions): Promise<SentPhoneCode>
```

Hiện chỉ nhận số di động Việt Nam, ví dụ `0912 345 678`. Trả về `phoneNumber` theo dạng OctaP lưu (`+84…`), `expiresAt` và `resendAfter`. Lỗi `api-error` với status 409 khi số đã thuộc khách khác, và 429 khi chưa được gửi mã mới.

## confirmPhone

Xác nhận số bằng mã mà `sendPhoneCode` đã gửi. Số mới thay cho số cũ của khách.

```ts
auth.confirmPhone(input: { phoneNumber: string; code: string }, options?: RequestOptions): Promise<CustomerPhone>
```

Trả về `phoneNumber` và `phoneVerifiedAt`. Lỗi `api-error` với status 400 khi mã sai hoặc đã hết hạn.

## signOut

Kết thúc phiên trên trang này và bỏ mọi lần đăng nhập đang chạy. Nút xuất hiện lại.

```ts
auth.signOut(): Promise<void>
```

## Bảo mật phiên

Phiên giữ ephemeral signing key, proof và customer token cho đến khi hết hạn hoặc khi đăng xuất. Token của Google không bao giờ nằm trong phiên.

| `persistence` | Còn sau khi tải lại | Rủi ro |
| --- | --- | --- |
| `'session'` | Có, trong tab này | Mọi script trên trang của bạn đều đọc được `sessionStorage` |
| `'memory'` | Không, tải lại sẽ đăng xuất khách hàng | Ít bị lộ hơn, key chỉ nằm trong bộ nhớ |

Lỗi XSS trên trang dùng `'session'` cho phép kẻ tấn công ký thay khách hàng cho đến khi phiên hết hạn. Hãy dùng Content Security Policy chặt chẽ, và tránh script bên thứ ba trên các trang này. Private key không bao giờ được gửi đi: chỉ phần public của nó tới OctaP.
