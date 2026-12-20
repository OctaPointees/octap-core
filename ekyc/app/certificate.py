"""Reading a Vietnamese business registration certificate (Giấy chứng nhận đăng ký doanh nghiệp).

Core sends it as a PDF or a photo; this reads the company's tax ID (mã số doanh nghiệp), its name and
its legal representatives (người đại diện theo pháp luật), each with their personal ID number. Core
compares them with the company and with the person eKYC verified.

Where the text comes from, in order:

1. A PDF's own text layer (the certificate the national portal issues as a PDF has one): exact.
2. Tesseract (Vietnamese) on each page rendered at 300 dpi, or on the photo: for a scan or a photo.

Everything stays in memory and is dropped with the response. Nothing here keeps or logs what it read.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field

import numpy as np

from app.errors import ApiError

# Pages read at most: the representative is on the first two of the national form.
MAX_PAGES = 4
# A page with fewer letters than this in its text layer is a scan: it is read by OCR instead.
MIN_TEXT_LETTERS = 200
PDF_DPI = 300
# A photo of an A4 page needs more pixels than a card for Tesseract to read its small print.
MAX_PHOTO_SIDE = 3000

TAX_ID = re.compile(r"^\d{10}(-\d{3})?$")
# OCR mix-ups in fields that can only hold digits.
DIGIT_FIXES = str.maketrans({"O": "0", "Q": "0", "D": "0", "I": "1", "L": "1", "Z": "2", "S": "5", "B": "8"})


@dataclass
class Representative:
    full_name: str
    national_id: str | None


@dataclass
class CertificateReading:
    is_certificate: bool = False
    tax_id: str | None = None
    company_name: str | None = None
    representatives: list[Representative] = field(default_factory=list)
    source: str = "ocr"  # "pdf-text" or "ocr"

    def as_json(self) -> dict:
        return {
            "isCertificate": self.is_certificate,
            "taxId": self.tax_id,
            "companyName": self.company_name,
            "representatives": [{"fullName": r.full_name, "nationalId": r.national_id} for r in self.representatives],
            "source": self.source,
        }


def _fold(text: str) -> str:
    """Upper case without diacritics, one character for one, so positions match the original."""

    def one(c: str) -> str:
        if c in "Đđ":
            return "D"
        base = "".join(m for m in unicodedata.normalize("NFD", c) if unicodedata.category(m) != "Mn")
        return (base or c).upper()[:1] or c

    return "".join(one(c) for c in text)


def _tidy_name(value: str) -> str:
    return " ".join(re.sub(r"[^A-ZÀ-Ỹa-zà-ỹĐđ ]", " ", value).split())


# "Họ và tên" until 30/6/2025; "Họ, chữ đệm và tên" on the forms of Circular 68/2025/TT-BTC since.
NAME_LABEL = re.compile(r"\bHO\s*[,.]?\s*(CHU\s*DEM\s*)?(VA|,)?\s*TEN\b(\s*KHAI\s*SINH)?(\s*\([^)]*\))?\s*[:.]?")
# What may follow the name on its line.
AFTER_NAME = re.compile(r"GIOI\s*TINH|SINH\s*NGAY|NGAY\s*SINH|NGAY\s*,\s*THANG|QUOC\s*TICH|SO\s*DINH\s*DANH")
# A private enterprise (doanh nghiệp tư nhân) lists its owner, who is its legal representative (Law on
# Enterprises 2020, Art. 190), under this heading instead.
OWNER_HEADING = re.compile(r"^\W*(\d+\W*)?CHU\s+DOANH\s+NGHIEP\b")


def parse_certificate_text(text: str) -> CertificateReading:
    """What a certificate's text says. Fields that can't be read are left empty, never guessed."""
    text = unicodedata.normalize("NFC", text)
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    folded = [_fold(line) for line in lines]
    whole = " ".join(" ".join(line.split()) for line in folded)
    reading = CertificateReading()
    reading.is_certificate = "DANG KY DOANH NGHIEP" in whole and "MA SO DOANH NGHIEP" in whole

    tax = re.search(r"MA SO DOANH NGHIEP\s*[:.]?\s*([0-9OQDILZSB][0-9OQDILZSB \-]{8,18})", whole)
    if tax:
        candidate = re.sub(r"\s", "", tax.group(1).translate(DIGIT_FIXES)).strip("-")
        candidate = re.match(r"\d{10}(-\d{3})?", candidate)
        if candidate and TAX_ID.match(candidate.group(0)):
            reading.tax_id = candidate.group(0)

    for i, line in enumerate(folded):
        if "TEN CONG TY VIET BANG TIENG VIET" in " ".join(line.split()):
            after = lines[i].split(":", 1)[1].strip() if ":" in lines[i] else ""
            reading.company_name = " ".join((after or (lines[i + 1] if i + 1 < len(lines) else "")).split()) or None
            break

    start = next((i for i, line in enumerate(folded) if "DAI DIEN THEO PHAP LUAT" in " ".join(line.split())), None)
    if start is None and "DOANH NGHIEP TU NHAN" in whole:
        start = next((i for i, line in enumerate(folded) if OWNER_HEADING.search(line)), None)
    if start is None:
        return reading
    # Each "Họ và tên" after the heading starts one representative; their ID is the first 12-digit
    # number before the next one.
    current: tuple[str, list[str]] | None = None
    blocks: list[tuple[str, list[str]]] = []
    for i in range(start, len(lines)):
        label = NAME_LABEL.search(folded[i])
        if label:
            end = AFTER_NAME.search(folded[i], label.end())
            name = _tidy_name(lines[i][label.end() : end.start() if end else None])
            if not name and i + 1 < len(lines) and not NAME_LABEL.search(folded[i + 1]):
                name = _tidy_name(lines[i + 1])
            # The rest of the line may hold their ID number too.
            current = (name, [folded[i][end.start() :]] if end else [])
            blocks.append(current)
            continue
        if current:
            current[1].append(folded[i])
    for name, block in blocks:
        if len(name.replace(" ", "")) < 4:
            continue
        reading.representatives.append(Representative(full_name=name, national_id=_national_id(" ".join(block))))
    return reading


# A run of digits and the letters OCR mistakes for them, in groups split by a space or a dot.
NUMBER_RUN = re.compile(r"[0-9OQDILZSB]+(?:[ .][0-9OQDILZSB]+)*")


def _national_id(block: str) -> str | None:
    """The first 12-digit number in a representative's lines (upper case, no diacritics).

    A group of the number holds a real digit, or sits between two that do: so OCR's letters for
    digits are fixed inside a number, while a word next to it ("DIA CHI", which would read as "01A")
    is never glued on.
    """
    for run in NUMBER_RUN.finditer(block):
        groups = re.split(r"[ .]", run.group(0))
        real = [any(c.isdigit() for c in group) for group in groups]
        number: list[str] = []
        for i, group in enumerate(groups + [""]):
            inside = i < len(groups) and (real[i] or (0 < i < len(groups) - 1 and real[i - 1] and real[i + 1]))
            if inside:
                number.append(group)
                continue
            digits = "".join(number).translate(DIGIT_FIXES)
            if re.fullmatch(r"\d{12}", digits):
                return digits
            number = []
    return None


def _ocr(image: np.ndarray) -> str:
    import cv2
    import pytesseract

    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY) if image.ndim == 3 else image
    return pytesseract.image_to_string(gray, lang="vie", config="--psm 4")


def _pdf_text(data: bytes) -> tuple[str, str]:
    """The PDF's text: from its text layer where a page has one, else by OCR of the rendered page."""
    import pypdfium2 as pdfium

    try:
        pdf = pdfium.PdfDocument(data)
    except pdfium.PdfiumError:
        raise ApiError(400, "document_unreadable", "`file` is not a readable PDF.") from None
    texts: list[str] = []
    source = "pdf-text"
    try:
        for index in range(min(len(pdf), MAX_PAGES)):
            page = pdf[index]
            text = page.get_textpage().get_text_bounded()
            if sum(c.isalpha() for c in text) < MIN_TEXT_LETTERS:
                rendered = page.render(scale=PDF_DPI / 72).to_numpy()
                text = _ocr(np.ascontiguousarray(rendered[:, :, :3]))
                source = "ocr"
            texts.append(text)
    finally:
        pdf.close()
    return "\n".join(texts), source


def read_certificate(data: bytes, max_bytes: int) -> CertificateReading:
    """Reads a certificate sent as a PDF, or a JPEG, PNG or WebP photo."""
    if data[:5] == b"%PDF-":
        text, source = _pdf_text(data)
    else:
        from app.images import decode_image

        text, source = _ocr(decode_image(data, "file", max_bytes, MAX_PHOTO_SIDE)), "ocr"
    reading = parse_certificate_text(text)
    reading.source = source
    return reading
