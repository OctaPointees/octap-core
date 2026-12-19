"""Reading a business registration certificate's text: no model and no Tesseract needed."""

from __future__ import annotations

from app.certificate import parse_certificate_text

# A made-up certificate, laid out as the national form (Circular 01/2021/TT-BKHĐT) prints it.
CERTIFICATE = """
SỞ KẾ HOẠCH VÀ ĐẦU TƯ THÀNH PHỐ HÀ NỘI
PHÒNG ĐĂNG KÝ KINH DOANH
GIẤY CHỨNG NHẬN ĐĂNG KÝ DOANH NGHIỆP
CÔNG TY TRÁCH NHIỆM HỮU HẠN MỘT THÀNH VIÊN
Mã số doanh nghiệp: 0100109106
Đăng ký lần đầu: ngày 02 tháng 01 năm 2020
1. Tên công ty
Tên công ty viết bằng tiếng Việt: CÔNG TY TNHH AN
Tên công ty viết bằng tiếng nước ngoài: AN COMPANY LIMITED
2. Địa chỉ trụ sở chính
1 Lê Lợi, Phường Hoàn Kiếm, Thành phố Hà Nội
3. Vốn điều lệ: 1.000.000.000 đồng
4. Thông tin về chủ sở hữu
Họ và tên: LÊ VĂN CHỦ Giới tính: Nam
Số giấy tờ pháp lý của cá nhân: 001090000001
5. Người đại diện theo pháp luật của công ty
* Họ và tên: NGUYỄN VĂN AN Giới tính: Nam
Chức danh: Giám đốc
Sinh ngày: 02/01/1990 Dân tộc: Kinh Quốc tịch: Việt Nam
Loại giấy tờ pháp lý của cá nhân: Căn cước công dân
Số giấy tờ pháp lý của cá nhân: 079 200 001 234
Ngày cấp: 10/05/2021 Nơi cấp: Cục Cảnh sát QLHC về TTXH
* Họ và tên: TRẦN THỊ BÌNH Giới tính: Nữ
Chức danh: Phó Giám đốc
Số giấy tờ pháp lý của cá nhân: 079200005678
"""


def test_reads_the_tax_id_the_name_and_every_legal_representative():
    reading = parse_certificate_text(CERTIFICATE)
    assert reading.is_certificate
    assert reading.tax_id == "0100109106"
    assert reading.company_name == "CÔNG TY TNHH AN"
    # The owner is not a legal representative: only names after the heading count.
    assert [(r.full_name, r.national_id) for r in reading.representatives] == [
        ("NGUYỄN VĂN AN", "079200001234"),
        ("TRẦN THỊ BÌNH", "079200005678"),
    ]


def test_fixes_ocr_letter_for_digit_mixups_in_numbers():
    text = CERTIFICATE.replace("0100109106", "O1OO1O91O6").replace("079200005678", "O792OOOO5678")
    reading = parse_certificate_text(text)
    assert reading.tax_id == "0100109106"
    assert reading.representatives[1].national_id == "079200005678"


def test_never_glues_the_next_line_onto_the_number():
    # "Địa chỉ" folds to "DIA CHI", which reads as "01A" once OCR's letters are fixed.
    text = CERTIFICATE.replace(
        "Số giấy tờ pháp lý của cá nhân: 079200005678",
        "Số định danh cá nhân: 079200005678\nĐịa chỉ liên lạc: Số 1 Lê Lợi, Quận 1",
    ).replace("079 200 001 234", "O79 2OO OOI 234")
    reading = parse_certificate_text(text)
    assert [r.national_id for r in reading.representatives] == ["079200001234", "079200005678"]


def test_reads_ocr_text_without_diacritics_and_a_name_on_the_next_line():
    text = """GIAY CHUNG NHAN DANG KY DOANH NGHIEP
Ma so doanh nghiep: 0312345678-001
NGUOI DAI DIEN THEO PHAP LUAT
Ho va ten:
NGUYEN VAN AN
So giay to phap ly cua ca nhan: 079200001234"""
    reading = parse_certificate_text(text)
    assert reading.is_certificate
    assert reading.tax_id == "0312345678-001"
    assert [(r.full_name, r.national_id) for r in reading.representatives] == [("NGUYEN VAN AN", "079200001234")]


def test_leaves_what_it_cannot_read_empty():
    reading = parse_certificate_text("HÓA ĐƠN GIÁ TRỊ GIA TĂNG\nMã số thuế: 0100109106")
    assert not reading.is_certificate
    assert reading.tax_id is None
    assert reading.representatives == []

    # A representative without a readable ID number is kept, with none.
    text = CERTIFICATE.replace("079 200 001 234", "079 2?? ??? 234")
    assert parse_certificate_text(text).representatives[0].national_id is None


def test_as_json_is_what_core_reads():
    assert parse_certificate_text(CERTIFICATE).as_json()["representatives"][0] == {
        "fullName": "NGUYỄN VĂN AN",
        "nationalId": "079200001234",
    }
