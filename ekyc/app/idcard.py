"""Reading a Vietnamese chip CCCD / Căn cước card from photos of its two sides.

Three sources, most reliable first:

1. The QR code (on the chip cards since 2021). Its text is `ID|old CMND|full name|DDMMYYYY birth
   date|sex|address|DDMMYYYY issue date`, so it carries the name with its diacritics.
2. The machine-readable zone (MRZ) on the back, three lines of 30 characters (ICAO 9303 TD1). Read
   with Tesseract, then checked with its check digits: a field whose check digit fails is dropped.
   It has the ID, birth date, sex, expiry date and the name without diacritics. The name has no check
   digit and is cut to fit its line, so it is compared with allowance for both (`mrz_name_agrees`).
   A back photographed sideways or upside down is turned until the MRZ reads.
3. Plain OCR of the front (Tesseract, Vietnamese), only for the 12-digit ID number and the name.
   The weakest source: a result from it alone is marked so, and leads to a review, not a pass.

Nothing here keeps or logs what it read.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import date

import cv2
import numpy as np
import pytesseract

from app.names import normalise_name

ID_PATTERN = re.compile(r"^\d{12}$")
MRZ_LINE = re.compile(r"^[A-Z0-9<]{8,32}$")
MRZ_LENGTH = 30
# OCR mix-ups in fields that can only hold digits.
DIGIT_FIXES = str.maketrans({"O": "0", "Q": "0", "D": "0", "I": "1", "L": "1", "Z": "2", "S": "5", "G": "6", "B": "8"})
# OCR slips allowed between the MRZ name and the card's name: the MRZ name has no check digit.
MRZ_NAME_SLIPS = 2
# The longest one Tesseract run may take. A hopeless photo otherwise costs tens of seconds per run on a
# small CPU, and Core waits for the whole verification.
TESSERACT_TIMEOUT_SECONDS = 10


@dataclass
class IdCardData:
    national_id: str | None = None
    full_name: str | None = None
    date_of_birth: str | None = None  # ISO 8601
    sex: str | None = None  # "M" or "F"
    expiry_date: str | None = None
    issue_date: str | None = None
    address: str | None = None


@dataclass
class IdCardResult:
    data: IdCardData = field(default_factory=IdCardData)
    sources: list[str] = field(default_factory=list)  # "qr", "mrz", "ocr"
    # Fields on which two sources disagree, e.g. ["nationalId"].
    conflicts: list[str] = field(default_factory=list)
    # Where `data.full_name` came from: an MRZ name is compared with allowance for OCR slips.
    name_source: str | None = None

    def as_json(self) -> dict:
        d = self.data
        return {
            "nationalId": d.national_id,
            "fullName": d.full_name,
            "dateOfBirth": d.date_of_birth,
            "sex": d.sex,
            "expiryDate": d.expiry_date,
            "issueDate": d.issue_date,
            "address": d.address,
            "sources": self.sources,
            "conflicts": self.conflicts,
        }


# --- QR ---------------------------------------------------------------------------------------


def _ddmmyyyy(value: str) -> str | None:
    value = value.strip()
    if not re.fullmatch(r"\d{8}", value):
        return None
    try:
        return date(int(value[4:]), int(value[2:4]), int(value[:2])).isoformat()
    except ValueError:
        return None


def parse_qr_text(text: str) -> IdCardData | None:
    parts = text.strip().split("|")
    if len(parts) < 6 or not ID_PATTERN.match(parts[0].strip()):
        return None
    sex = parts[4].strip().lower()
    return IdCardData(
        national_id=parts[0].strip(),
        full_name=" ".join(parts[2].split()) or None,
        date_of_birth=_ddmmyyyy(parts[3]),
        sex="M" if sex == "nam" else "F" if sex in ("nữ", "nu") else None,
        address=" ".join(parts[5].split()) or None,
        issue_date=_ddmmyyyy(parts[6]) if len(parts) > 6 else None,
    )


# Enlargements tried when the QR code isn't found at the photo's own size: in a small photo (a phone
# photo sent through a chat app comes out about 1100 px wide) its modules are 2-3 px, too few for the
# detector, though the code is sharp. A QR code has error correction: it reads right or not at all.
# An enlargement past QR_ENLARGED_MAX_SIDE is skipped: a large photo has pixels enough, and each try
# on a 3200 px image costs about a second.
QR_ENLARGEMENTS = (2.0, 1.5)
QR_ENLARGED_MAX_SIDE = 2400


def _decode_qr(image: np.ndarray) -> list[str]:
    texts: list[str] = []
    if hasattr(cv2, "wechat_qrcode_WeChatQRCode"):
        detector = cv2.wechat_qrcode_WeChatQRCode()
        longest = max(image.shape[:2])
        scales = [1.0, *(s for s in QR_ENLARGEMENTS if longest * s <= QR_ENLARGED_MAX_SIDE)]
        for scale in scales:
            candidate = image
            if scale != 1.0:
                candidate = cv2.resize(image, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
            found, _ = detector.detectAndDecode(candidate)
            texts.extend(t for t in found if t)
            if texts:
                break
    if not texts:
        detector = cv2.QRCodeDetector()
        for candidate in (image, cv2.resize(image, None, fx=2, fy=2, interpolation=cv2.INTER_CUBIC)):
            text, _, _ = detector.detectAndDecode(candidate)
            if text:
                texts.append(text)
                break
    return texts


def read_qr(image: np.ndarray) -> IdCardData | None:
    for text in _decode_qr(image):
        data = parse_qr_text(text)
        if data:
            return data
    return None


# --- MRZ --------------------------------------------------------------------------------------


def check_digit(value: str) -> str:
    weights = (7, 3, 1)
    total = 0
    for i, ch in enumerate(value):
        if ch.isdigit():
            v = int(ch)
        elif "A" <= ch <= "Z":
            v = ord(ch) - 55
        else:
            v = 0
        total += v * weights[i % 3]
    return str(total % 10)


def _yymmdd(value: str, future: bool) -> str | None:
    if not re.fullmatch(r"\d{6}", value):
        return None
    yy, mm, dd = int(value[:2]), int(value[2:4]), int(value[4:])
    this_year = date.today().year % 100
    if future:
        century = 2000
    else:
        century = 1900 if yy > this_year else 2000
    try:
        return date(century + yy, mm, dd).isoformat()
    except ValueError:
        return None


def parse_mrz(lines: list[str]) -> IdCardData | None:
    """Parses three TD1 lines. Only fields whose check digit passes are kept; None if nothing does."""
    if len(lines) != 3:
        return None
    l1, l2, l3 = (line.ljust(MRZ_LENGTH, "<")[:MRZ_LENGTH] for line in lines)
    if not l1.startswith(("ID", "I<", "IC")):
        return None
    data = IdCardData()
    document = l1[5:14].translate(DIGIT_FIXES)
    optional = l1[15:30].translate(DIGIT_FIXES)
    document_ok = check_digit(document) == l1[14].translate(DIGIT_FIXES)
    # Vietnamese cards put the 12-digit ID in the optional field; the document number is its last 9.
    candidate = optional[:12]
    if ID_PATTERN.match(candidate) and (document_ok and candidate.endswith(document)):
        data.national_id = candidate
    birth = l2[0:6].translate(DIGIT_FIXES)
    if check_digit(birth) == l2[6].translate(DIGIT_FIXES):
        data.date_of_birth = _yymmdd(birth, future=False)
    expiry = l2[8:14].translate(DIGIT_FIXES)
    if check_digit(expiry) == l2[14].translate(DIGIT_FIXES):
        data.expiry_date = _yymmdd(expiry, future=True)
    if l2[7] in ("M", "F"):
        data.sex = l2[7]
    surname, _, given = l3.partition("<<")
    name = " ".join(p for p in (surname.replace("<", " "), given.replace("<", " ")) if p.strip())
    name = _without_filler_noise(" ".join(name.split()))
    if name and re.fullmatch(r"[A-Z ]+", name):
        data.full_name = name
    if not (data.national_id or data.date_of_birth):
        return None
    return data


def _without_filler_noise(name: str) -> str:
    """The `<` fillers after the name, read as letters (mostly `K`): `KHANHKKKK`, `KHANH K`. No
    Vietnamese name has `KK` or a one-letter word, so a trailing run from `KK` on and a lone `K` go."""
    name = re.sub(r"K{2,}[A-Z]*$", "", name).strip()
    while name.endswith(" K"):
        name = name[:-2].rstrip()
    return name


def mrz_name_of(full_name: str) -> str:
    """A card's name as its MRZ prints it: `Nguyễn Văn An` is `NGUYEN<<VAN<AN`, cut to the line's 30
    characters, read back as `NGUYEN VAN AN`."""
    words = normalise_name(full_name).split()
    if not words:
        return ""
    line = (words[0] + "<<" + "<".join(words[1:]))[:MRZ_LENGTH]
    return " ".join(line.replace("<", " ").split())


def mrz_name_agrees(full_name: str, mrz_name: str) -> bool:
    """Whether a name read from the MRZ is `full_name` as the MRZ prints it (cut to fit), allowing
    `MRZ_NAME_SLIPS` OCR slips (a letter wrong, missing or extra; `parse_mrz` already dropped the fillers
    read as letters). Spaces don't count: OCR merges and splits words at the fillers."""
    expected = mrz_name_of(full_name).replace(" ", "")
    read = normalise_name(mrz_name).replace(" ", "")
    if not expected or not read:
        return False
    previous = list(range(len(read) + 1))
    for i, letter in enumerate(expected, start=1):
        current = [i] + [0] * len(read)
        for j, other in enumerate(read, start=1):
            current[j] = min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (letter != other))
        previous = current
    return previous[-1] <= MRZ_NAME_SLIPS


def repair_mrz_line(line: str) -> str:
    """Undoes Tesseract's commonest slip on the MRZ: fillers read as `K` (`<K<K<`; no Vietnamese card
    has a one-letter word or field between fillers), which also makes a line longer than 30, as a
    `<<` comes out `<K<`. A line still too long then loses fillers from its longest run, which carries
    nothing. A wrong repair can't pass: every field but the name has a check digit, and the name is
    compared with the QR code's."""
    previous = None
    while previous != line:
        previous, line = line, re.sub(r"<K<", "<<<", line)
    if len(line) > MRZ_LENGTH:
        runs = list(re.finditer(r"<{2,}", line))
        if runs:
            run = max(runs, key=lambda match: len(match.group()))
            extra = min(len(line) - MRZ_LENGTH, len(run.group()) - 1)
            line = line[: run.start()] + line[run.start() + extra :]
    return line


def find_mrz_lines(text: str) -> list[str] | None:
    """The three MRZ lines in OCR text, repaired (`repair_mrz_line`). Tesseract often drops trailing
    `<` fillers, so the second and third lines may come out short; parse_mrz pads them back to 30."""
    candidates = [repair_mrz_line(re.sub(r"\s+", "", line).upper()) for line in text.splitlines()]
    candidates = [c for c in candidates if MRZ_LINE.match(c)]
    for i in range(len(candidates) - 2):
        first = candidates[i]
        if first.startswith(("ID", "I<", "IC")) and len(first) >= 25 and len(candidates[i + 1]) >= 18:
            return candidates[i : i + 3]
    return None


def _ocr(image: np.ndarray, lang: str, config: str) -> str:
    try:
        return pytesseract.image_to_string(image, lang=lang, config=config, timeout=TESSERACT_TIMEOUT_SECONDS)
    except RuntimeError:  # pytesseract's timeout: read as nothing
        return ""


def _mrz_in(gray: np.ndarray, whole: bool) -> IdCardData | None:
    config = "--psm 6 -c tessedit_char_whitelist=ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789<"
    height = gray.shape[0]
    # The MRZ is the bottom third of the back; the whole image too in case the photo is loose.
    for region in (gray[int(height * 0.55) :], gray) if whole else (gray[int(height * 0.55) :],):
        region = cv2.resize(region, None, fx=2, fy=2, interpolation=cv2.INTER_CUBIC)
        region = cv2.threshold(region, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)[1]
        lines = find_mrz_lines(_ocr(region, "eng", config))
        if lines:
            data = parse_mrz(lines)
            if data:
                return data
    return None


def read_mrz(image: np.ndarray) -> IdCardData | None:
    """The MRZ, upright or turned: a card photographed sideways (a portrait photo) is tried turned a
    quarter each way, a landscape one upside down, at its bottom only: each try costs a Tesseract run."""
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    data = _mrz_in(gray, whole=True)
    if data:
        return data
    height, width = gray.shape[:2]
    turns = (cv2.ROTATE_90_COUNTERCLOCKWISE, cv2.ROTATE_90_CLOCKWISE) if height > width else (cv2.ROTATE_180,)
    for turn in turns:
        data = _mrz_in(cv2.rotate(gray, turn), whole=False)
        if data:
            return data
    return None


# --- Plain OCR --------------------------------------------------------------------------------

NAME_LABEL = re.compile(r"(họ\s*(và|,)?\s*tên|full\s*name)", re.IGNORECASE)


def parse_front_text(text: str) -> IdCardData | None:
    data = IdCardData()
    ids = re.findall(r"(?<!\d)\d{12}(?!\d)", re.sub(r"[ .]", "", text))
    if ids:
        data.national_id = ids[0]
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    for i, line in enumerate(lines):
        if NAME_LABEL.search(line):
            after = NAME_LABEL.split(line)[-1].strip(" :/")
            candidate = after if len(after) > 3 else (lines[i + 1] if i + 1 < len(lines) else "")
            candidate = re.sub(r"[^A-ZÀ-Ỹa-zà-ỹĐđ ]", "", candidate).strip()
            if candidate and candidate == candidate.upper():
                data.full_name = " ".join(candidate.split())
            break
    return data if (data.national_id or data.full_name) else None


def read_front_text(image: np.ndarray) -> IdCardData | None:
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    gray = cv2.resize(gray, None, fx=1.5, fy=1.5, interpolation=cv2.INTER_CUBIC)
    return parse_front_text(_ocr(gray, "vie", "--psm 4"))


# --- Combining --------------------------------------------------------------------------------


def combine(qr: IdCardData | None, mrz: IdCardData | None, ocr: IdCardData | None) -> IdCardResult:
    result = IdCardResult()
    if qr:
        result.sources.append("qr")
    if mrz:
        result.sources.append("mrz")
    if ocr and not (qr or mrz):
        result.sources.append("ocr")
    ocr = ocr if "ocr" in result.sources else None

    def pick(attr: str, *sources: IdCardData | None) -> str | None:
        for s in sources:
            value = getattr(s, attr) if s else None
            if value:
                return value
        return None

    d = result.data
    d.national_id = pick("national_id", qr, mrz, ocr)
    d.full_name = pick("full_name", qr, ocr, mrz)
    for name, source in (("qr", qr), ("ocr", ocr), ("mrz", mrz)):
        if source and source.full_name:
            result.name_source = name
            break
    d.date_of_birth = pick("date_of_birth", qr, mrz)
    d.sex = pick("sex", qr, mrz)
    d.expiry_date = pick("expiry_date", mrz)
    d.issue_date = pick("issue_date", qr)
    d.address = pick("address", qr)

    if qr and mrz:
        if qr.national_id and mrz.national_id and qr.national_id != mrz.national_id:
            result.conflicts.append("nationalId")
        if qr.date_of_birth and mrz.date_of_birth and qr.date_of_birth != mrz.date_of_birth:
            result.conflicts.append("dateOfBirth")
        # The MRZ name has no check digit: only a name that really differs is a disagreement.
        if qr.full_name and mrz.full_name and not mrz_name_agrees(qr.full_name, mrz.full_name):
            result.conflicts.append("fullName")
    return result


def read_id_card(front: np.ndarray, back: np.ndarray) -> IdCardResult:
    front_qr = read_qr(front)
    qr = front_qr or read_qr(back)
    # The MRZ is on the back. The front is tried too, for sides swapped, unless its QR code showed
    # it is the front: that saves the slowest runs when the back can't be read.
    mrz = read_mrz(back) or (None if front_qr else read_mrz(front))
    ocr = None if (qr or mrz) else read_front_text(front)
    return combine(qr, mrz, ocr)
