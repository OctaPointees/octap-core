"""Logic that needs no model: the card parsers, challenges, names and the decision."""

from __future__ import annotations

import time

import numpy as np
import pytest

from app import challenge
from app.antispoof import scaled_box
from app.config import load_settings
from app.idcard import (
    IdCardData,
    IdCardResult,
    check_digit,
    combine,
    find_mrz_lines,
    mrz_name_agrees,
    mrz_name_of,
    parse_front_text,
    parse_mrz,
    parse_qr_text,
)
from app.images import glare_share
from app.landmarks import FaceShape
from app.names import normalise_name
from app.pipeline import action_performed, card_reasons, decide, mirrored_camera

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


def test_parse_mrz_drops_fillers_read_as_letters():
    for line3 in ("NGUYEN<<VAN<AN<<<<K<<<<<<<<<<", "NGUYEN<<VAN<ANKKKK<<<<<<<<<<<<", "NGUYEN<<VAN<AN<<KKERKRKK<<<<<<"):
        lines = td1_lines()
        lines[2] = line3
        assert parse_mrz(lines).full_name == "NGUYEN VAN AN", line3


def test_mrz_name_of_cuts_to_the_line():
    assert mrz_name_of("Nguyễn Văn An") == "NGUYEN VAN AN"
    # TON<<NU<HOANG<PHUONG<THAO<NGUYEN is 32 characters: the line keeps 30.
    assert mrz_name_of("Tôn Nữ Hoàng Phương Thảo Nguyên") == "TON NU HOANG PHUONG THAO NGUY"


@pytest.mark.parametrize(
    ("mrz", "agrees"),
    [
        ("MAI NGUYEN DUY KHANH", True),
        ("MAI NGUYEN DUY KMANH", True),  # one letter misread
        ("MAIKKNGUYEN DUY KHANH", True),  # the `<<` read as letters
        ("MAINGUYEN DUYKHANH", True),  # words merged at the fillers
        ("MAI NGUYEN DUY", False),  # a name left out
        ("TRAN THI BINH", False),
    ],
)
def test_mrz_name_agrees_allows_ocr_slips_only(mrz, agrees):
    assert mrz_name_agrees("Mai Nguyễn Duy Khánh", mrz) is agrees


def test_mrz_name_agrees_with_a_name_cut_to_fit():
    assert mrz_name_agrees("Tôn Nữ Hoàng Phương Thảo Nguyên", "TON NU HOANG PHUONG THAO NGUY")


def test_combine_takes_an_mrz_name_slip_for_no_disagreement():
    qr = IdCardData(national_id=NATIONAL_ID, full_name="Nguyễn Văn An", date_of_birth="1999-01-02")
    slipped = IdCardData(national_id=NATIONAL_ID, full_name="NGUYEN VAM AN", date_of_birth="1999-01-02")
    other = IdCardData(national_id=NATIONAL_ID, full_name="TRAN THI BINH", date_of_birth="1999-01-02")
    assert combine(qr, slipped, None).conflicts == []
    assert combine(qr, other, None).conflicts == ["fullName"]
    assert combine(qr, slipped, None).name_source == "qr"
    assert combine(None, slipped, None).name_source == "mrz"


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


def test_card_reasons_compare_an_mrz_name_with_allowance():
    card = IdCardResult(
        data=IdCardData(national_id=NATIONAL_ID, full_name="NGUYEN VAM AN"), sources=["mrz"], name_source="mrz"
    )
    assert card_reasons(card, NATIONAL_ID, "Nguyễn Văn An") == []
    assert card_reasons(card, NATIONAL_ID, "Trần Thị Bình") == ["name_mismatch"]


LEFT, RIGHT = FaceShape(yaw=0.35, eyes_closed=0.0, smile=0.0), FaceShape(yaw=-0.35, eyes_closed=0.0, smile=0.0)
FRONT, SMILE = FaceShape(yaw=0.0, eyes_closed=0.0, smile=0.0), FaceShape(yaw=0.0, eyes_closed=0.0, smile=0.8)
ACTIONS = ["neutral", "turn_left", "smile", "turn_right"]


def test_mirrored_camera_when_every_turn_shows_the_other_way():
    s = load_settings()
    assert mirrored_camera(ACTIONS, [FRONT, RIGHT, SMILE, LEFT], s)


@pytest.mark.parametrize(
    ("actions", "shapes"),
    [
        (ACTIONS, [FRONT, LEFT, SMILE, RIGHT]),  # done as asked: nothing to excuse
        (ACTIONS, [FRONT, RIGHT, SMILE, RIGHT]),  # the same way twice
        (ACTIONS, [FRONT, RIGHT, FRONT, LEFT]),  # the smile not done
        (ACTIONS, [FRONT, RIGHT, SMILE, None]),  # a frame without a face
        (["neutral", "turn_left", "smile"], [FRONT, RIGHT, SMILE]),  # one turn: its direction must count
    ],
)
def test_not_a_mirrored_camera(actions, shapes):
    assert not mirrored_camera(actions, shapes, load_settings())


def test_glare_share():
    image = np.full((100, 100, 3), 120, dtype=np.uint8)
    assert glare_share(image) == 0.0
    image[:10, :10] = 255
    assert glare_share(image) == pytest.approx(0.01)


def test_scaled_box_stays_inside_the_image():
    x1, y1, x2, y2 = scaled_box(640, 480, (500, 10, 120, 120), 4.0)
    assert 0 <= x1 < x2 <= 639 and 0 <= y1 < y2 <= 479
