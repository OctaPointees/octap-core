"""Logic that needs no model: the card parsers, challenges, names and the decision."""

from __future__ import annotations

import time

import pytest

from app import challenge
from app.antispoof import scaled_box
from app.config import load_settings
from app.idcard import IdCardData, check_digit, combine, find_mrz_lines, parse_front_text, parse_mrz, parse_qr_text
from app.landmarks import FaceShape
from app.names import normalise_name
from app.pipeline import action_performed, card_reasons, decide

# A made-up card: ID 001099012345, born 1999-01-02, expires 2039-01-02.
NATIONAL_ID = "001099012345"


def td1_lines(national_id: str = NATIONAL_ID, birth: str = "990102", expiry: str = "390102") -> list[str]:
    document = national_id[-9:]
    line1 = f"IDVNM{document}{check_digit(document)}{national_id}<<"
    line1 = line1 + check_digit(line1[5:30]) if len(line1) < 30 else line1[:30]
    line2 = f"{birth}{check_digit(birth)}M{expiry}{check_digit(expiry)}VNM"
    line2 = (line2 + "<" * 30)[:29] + "0"
    line3 = ("NGUYEN<<VAN<AN" + "<" * 30)[:30]
    return [line1[:30], line2, line3]


def test_check_digit_matches_icao_example():
    # ICAO 9303's specimen document number.
    assert check_digit("L898902C3") == "6"
    assert check_digit("740812") == "2"


def test_parse_mrz_reads_a_valid_td1():
    data = parse_mrz(td1_lines())
    assert data is not None
    assert data.national_id == NATIONAL_ID
    assert data.date_of_birth == "1999-01-02"
    assert data.expiry_date == "2039-01-02"
    assert data.sex == "M"
    assert data.full_name == "NGUYEN VAN AN"


def test_parse_mrz_fixes_letter_for_digit_mixups():
    lines = td1_lines()
    lines[1] = lines[1].replace("990102", "99O1O2", 1)
    assert parse_mrz(lines).date_of_birth == "1999-01-02"


def test_parse_mrz_drops_a_field_whose_check_digit_fails():
    lines = td1_lines()
    lines[0] = lines[0][:14] + str((int(lines[0][14]) + 1) % 10) + lines[0][15:]
    data = parse_mrz(lines)
    assert data is not None and data.national_id is None
    assert data.date_of_birth == "1999-01-02"


def test_find_mrz_lines_in_noisy_ocr_text():
    lines = td1_lines()
    text = "CĂN CƯỚC\nsome noise\n" + "\n".join(" ".join(line) for line in lines) + "\n"
    assert find_mrz_lines(text) == lines


def test_find_mrz_lines_when_ocr_drops_fillers():
    # What Tesseract returned for a photographed card back: the name line lost its trailing `<`.
    text = "IDVNM0990123459001099012345<<4\n9901029M3901027VNM<<<<<<<<<<<Q\nNGUYEN<<VAN<AN<<<<<<<\n"
    lines = find_mrz_lines(text)
    assert lines is not None
    data = parse_mrz(lines)
    assert data.national_id == NATIONAL_ID and data.full_name == "NGUYEN VAN AN"


def test_parse_qr_text():
    text = f"{NATIONAL_ID}|123456789|Nguyễn Văn An|02011999|Nam|Số 1, Phường 2, Hà Nội|15062021"
    data = parse_qr_text(text)
    assert data.national_id == NATIONAL_ID
    assert data.full_name == "Nguyễn Văn An"
    assert data.date_of_birth == "1999-01-02"
    assert data.sex == "M"
    assert data.issue_date == "2021-06-15"


@pytest.mark.parametrize("text", ["", "not|a|card", "12345|x|y|z|w|v"])
def test_parse_qr_text_refuses_other_codes(text):
    assert parse_qr_text(text) is None


def test_parse_front_text():
    text = "CĂN CƯỚC CÔNG DÂN\nSố / No.: 001 099 012 345\nHọ và tên / Full name:\nNGUYỄN VĂN AN\n"
    data = parse_front_text(text)
    assert data.national_id == NATIONAL_ID
    assert data.full_name == "NGUYỄN VĂN AN"


def test_combine_prefers_qr_and_flags_disagreements():
    qr = IdCardData(national_id=NATIONAL_ID, full_name="Nguyễn Văn An", date_of_birth="1999-01-02")
    mrz = IdCardData(national_id="001099012346", full_name="NGUYEN VAN AN", date_of_birth="1999-01-02")
    result = combine(qr, mrz, None)
    assert result.data.national_id == NATIONAL_ID
    assert result.data.full_name == "Nguyễn Văn An"
    assert result.sources == ["qr", "mrz"]
    assert result.conflicts == ["nationalId"]


def test_normalise_name():
    assert normalise_name("  Nguyễn Văn  Đức ") == "NGUYEN VAN DUC"


def test_challenge_round_trip_and_tampering():
    issued = challenge.issue("k", 60, 3)
    assert issued["actions"][0] == challenge.NEUTRAL and len(issued["actions"]) == 4
    assert sorted(issued["actions"][1:]) == ["smile", "turn_left", "turn_right"]
    assert challenge.verify("k", issued["token"])["id"] == issued["challengeId"]
    with pytest.raises(challenge.ChallengeError, match="challenge_invalid"):
        challenge.verify("other-key", issued["token"])
    body, _, signature = issued["token"].partition(".")
    with pytest.raises(challenge.ChallengeError, match="challenge_invalid"):
        challenge.verify("k", body[:-2] + "AA." + signature)


def test_challenge_expires():
    issued = challenge.issue("k", 60, 2, now=time.time() - 120)
    with pytest.raises(challenge.ChallengeError, match="challenge_expired"):
        challenge.verify("k", issued["token"])


def test_actions():
    s = load_settings()
    assert action_performed("neutral", FaceShape(yaw=0.02, eyes_closed=0.1, smile=0.0), s)
    assert not action_performed("neutral", FaceShape(yaw=0.3, eyes_closed=0.1, smile=0.0), s)
    assert action_performed("turn_left", FaceShape(yaw=0.35, eyes_closed=0.0, smile=0.0), s)
    assert not action_performed("turn_left", FaceShape(yaw=-0.35, eyes_closed=0.0, smile=0.0), s)
    assert action_performed("turn_right", FaceShape(yaw=-0.35, eyes_closed=0.0, smile=0.0), s)
    assert action_performed("eyes_closed", FaceShape(yaw=0.0, eyes_closed=0.8, smile=0.0), s)
    assert action_performed("smile", FaceShape(yaw=0.0, eyes_closed=0.0, smile=0.7), s)
    assert not action_performed("dance", FaceShape(yaw=0.0, eyes_closed=0.0, smile=0.0), s)


def test_card_reasons_and_decision():
    from app.idcard import IdCardResult

    card = IdCardResult(data=IdCardData(national_id=NATIONAL_ID, full_name="Nguyễn Văn An"), sources=["qr"])
    assert card_reasons(card, NATIONAL_ID, "NGUYEN VAN AN") == []
    assert card_reasons(card, "001099099999", None) == ["national_id_mismatch"]
    assert card_reasons(card, None, "Tran Thi B") == ["name_mismatch"]
    assert decide([]) == "passed"
    assert decide(["name_mismatch"]) == "review"
    assert decide(["name_mismatch", "face_mismatch"]) == "failed"


def test_scaled_box_stays_inside_the_image():
    x1, y1, x2, y2 = scaled_box(640, 480, (500, 10, 120, 120), 4.0)
    assert 0 <= x1 < x2 <= 639 and 0 <= y1 < y2 <= 479
