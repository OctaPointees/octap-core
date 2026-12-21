# OctaP eKYC service

Checks that the person setting up an organization is who their CCCD says, for the onboarding flow's
verification step: it reads the card, checks that a live person is in front of the camera, and
compares them with the card's portrait. Python (FastAPI), CPU only, runs on staging's ECS cluster
(`infra/staging/ekyc.tf`).

**Only Core calls it.** It has no public address: apps send their photos to Core, Core sends them
here inside the VPC, and Core alone decides what the result means for the organization and stores
it. This service keeps nothing: images are processed in memory and dropped with the response, and
its logs carry no image, ID number or name.

Core calls it for business onboarding: the challenge, the photos, a verification status on the
organization, and the System Admin's review queue (`api/src/domain/identity/README.md`, "Business
onboarding and eKYC"). "What Core must do" below is what that does.

## How a verification works

1. **Challenge.** Core asks for one (`POST /v1/liveness/challenges`) and shows the person its
   actions: always `neutral` (look at the camera) first, then `turn_left`, `turn_right` and
   `smile` in a random order (`eyes_closed` is no longer asked). The app takes one photo per action.
2. **Card.** The app photographs the front and the back of the CCCD.
3. **Verify.** Core sends the challenge's token, the photos in the challenge's order, both sides of the
   card and what the person typed (`expectedNationalId`, `expectedFullName`) to
   `POST /v1/verifications`. The service:
   - reads the card: the **QR code** (`ID|old CMND|name|birth date|sex|address|issue date`; in a small
     photo, such as one sent through a chat app, also enlarged 2x and 1.5x up to 2400 px, as its
     modules are too small to find), then the back's **MRZ** (only fields whose ICAO check digit
     passes; a back photographed sideways or upside down is turned until it reads; fillers read as `K`,
     `<<` coming out `<K<`, are put back and a line made too long by them is cut back to 30), then
     **Vietnamese OCR** of the front if neither could be read. When
     the QR code and the MRZ disagree, it says so. The MRZ name has no check digit and is cut to its
     line's 30 characters, so it counts as disagreeing only beyond 2 OCR slips (a letter wrong, missing or
     extra), and the `<` fillers after it read as letters (`KHANH<<<<K`, `KHANHKKKK`) are dropped;
   - checks each photo: exactly one face, sharp and lit enough, the requested action done (turns are the
     person's own left and right; send `mirrored=true` if the app flipped the photos like a mirror),
     and the same person as in the neutral photo. A camera that flips its picture itself (some webcam
     drivers and virtual cameras) shows every turn the other way: when the challenge has turns both ways,
     every turn shows the other one and every other action is done, the turns count as done
     (`"mirrored": true` on those frames). One turn, or the same way twice, never passes like that;
   - runs **passive anti-spoofing** (two MiniFASNet models on the full photo) on the photos facing
     the camera: a printed photo, a screen or a mask scores low;
   - compares the neutral photo with the **card's portrait** (SFace cosine similarity).
4. **Result.** `status` is `passed`, `review` or `failed`, with `reasons`:

| Reason | Status | Meaning |
| --- | --- | --- |
| `challenge_invalid`, `challenge_expired` | failed | Token forged, changed, or older than 5 minutes |
| `frames_mismatch` | failed | Not one photo per action |
| `no_face`, `multiple_faces` | failed | A photo with no face, or more than one |
| `action_not_performed` | failed | A photo doesn't show its action (also: the same photo sent for every action) |
| `different_person_in_frames` | failed | Someone else in one of the photos |
| `spoof_suspected` | failed | Passive anti-spoofing below `EKYC_LIVE_THRESHOLD` |
| `face_mismatch` | failed | Selfie and portrait below `EKYC_FACE_REVIEW_THRESHOLD` |
| `national_id_mismatch` | failed | The card's ID isn't `expectedNationalId` |
| `face_match_uncertain` | review | Between the review and the match thresholds |
| `portrait_not_found` | review | No face found on the card's front |
| `id_unreadable`, `id_read_by_ocr_only`, `id_sources_disagree`, `id_expired` | review | The card couldn't be read reliably, or has expired |
| `name_mismatch`, `name_unreadable` | review | The card's name isn't `expectedFullName` (compared without diacritics) |

`review` is for the manual review in the onboarding flow: a System Admin looks at the documents.

## API

Every route but `/health` needs `Authorization: Bearer <EKYC_SERVICE_KEY>` (401 otherwise). Errors
are `{ "error": code, "message": text }`. Images: JPEG, PNG or WebP, up to 8 MB and 40 megapixels
(read from the file's header before decoding), at least 160 px a side; larger ones are scaled down to
1600 px. A request body larger than 8 images plus 1 MB (65 MB at the defaults) is refused with 413
`request_too_large` before it is read.

| Route | Body | Answer |
| --- | --- | --- |
| `GET /health` | | `{ "status": "ok" }` once the models are loaded |
| `POST /v1/liveness/challenges` | | `{ challengeId, actions, expiresAt, token }` |
| `POST /v1/selfie/check` | multipart `image`, `mirrored?` | `{ ok, faceFound, issues, liveScore, pose }`: feedback before the real capture |
| `POST /v1/id-cards/read` | multipart `front`, `back` | `{ idCard, portraitFound, readable, issues }`: the card alone, before a verification. `readable` is false when the card would give a reason of its own (`id_unreadable`, `id_read_by_ocr_only`, `id_sources_disagree`, `id_expired`, `portrait_not_found`), which `issues` lists, followed (unless expired) by hints why: `blurry`, `glare`, `rotated` |
| `POST /v1/certificates/read` | multipart `file`: a business registration certificate, PDF or a JPEG, PNG or WebP photo, up to 10 MB | `{ isCertificate, taxId, companyName, representatives, source }`. Kept for later: Core no longer calls it (since 2026-12-21 a System Admin checks every certificate) |
| `POST /v1/verifications` | multipart `token`, `frames` (repeated, in order), `front`, `back`, `mirrored?`, `expectedNationalId?`, `expectedFullName?` | `{ status, reasons, challengeId, liveness, faceMatch, idCard }` |

`idCard` is `{ nationalId, fullName, dateOfBirth, sex, expiryDate, issueDate, address, sources,
conflicts }` (dates ISO 8601, `sex` `M`/`F`, `sources` among `qr`, `mrz`, `ocr`).

A certificate is read from a PDF's text layer where a page has one (the PDF the national business
registration portal issues), else by Tesseract (Vietnamese) on the page rendered at 300 dpi (pypdfium2,
in memory), or on the photo (scaled to at most 3000 px). At most the first 4 pages. `taxId` is the
mã số doanh nghiệp (10 digits, or with a `-NNN` branch suffix); `representatives` are
`{ fullName, nationalId }` for each người đại diện theo pháp luật after that heading (an owner listed
before it is not one), `nationalId` the first 12-digit number in their entry, or null. `source` is
`pdf-text` or `ocr`. Anything it can't read is null or left out, never guessed: Core compares it with
the company and the person eKYC verified, and anything missing is a failed check.

A challenge token can be sent again until it expires. **Core must make it single use**: record each
`challengeId` it accepted and refuse one it has seen.

## What Core must do

- Keep `EKYC_SERVICE_KEY` (the same secret) and call `local.ekyc_url` (`terraform output ekyc_url`).
- Own the flow: issue the challenge, collect the photos, call `/v1/verifications`, refuse a reused
  `challengeId`, and store the outcome and reasons on the organization. Store the photos only if the
  manual review needs them, encrypted, with a retention limit: they are biometric data.
- Compare the card with the organization: a company passes only if the person is its legal
  representative (`expectedFullName` = the representative, `expectedNationalId` = their CCCD); a
  household business passes once its owner passes eKYC. Send `review` and `failed` to manual review.
- One CCCD per account: compare `idCard.nationalId` with the CCCDs already used (an HMAC of it, since
  stored CCCDs are encrypted with a random IV).

## Running it

```sh
docker build --target test ekyc                 # builds and runs the tests (the build fails if one does)
docker build -t octap-ekyc ekyc
docker run --rm -p 8080:8080 -e EKYC_SERVICE_KEY=dev-key octap-ekyc
curl localhost:8080/health
```

The image downloads its models while building (`models.lock`: URLs pinned to commits, sha256
checked) and exports MiniFASNet to ONNX in a build stage, so it carries no PyTorch.
`requirements.txt` pins every package; to change one, edit `requirements.in` and freeze again in
`python:3.12-slim-bookworm`.

Deploying to staging: `infra/README.md`, "The eKYC service".

## Settings

| Variable | Default | |
| --- | --- | --- |
| `EKYC_SERVICE_KEY` | (required) | The bearer Core sends; also signs challenges. Without it every route but `/health` answers 503 |
| `EKYC_FACE_MATCH_THRESHOLD` | 0.363 | SFace similarity for a match (OpenCV's published threshold) |
| `EKYC_FACE_REVIEW_THRESHOLD` | 0.30 | Below it: `face_mismatch`; between it and the match: `face_match_uncertain` |
| `EKYC_SAME_PERSON_THRESHOLD` | 0.30 | Every liveness photo against the neutral one |
| `EKYC_LIVE_THRESHOLD` | 0.60 | Passive anti-spoofing: lowest "real" probability accepted |
| `EKYC_TURN_THRESHOLD` | 0.25 | Nose offset from the eyes' middle, as a share of the eye distance, for a turn |
| `EKYC_NEUTRAL_THRESHOLD` | 0.12 | Largest offset still facing the camera |
| `EKYC_EYES_CLOSED_THRESHOLD`, `EKYC_SMILE_THRESHOLD` | 0.50 | MediaPipe blendshape scores |
| `EKYC_CHALLENGE_TTL_SECONDS` | 300 | How long a challenge is valid |
| `EKYC_CHALLENGE_ACTIONS` | 3 | Actions after `neutral` (1 to 4) |
| `EKYC_MAX_IMAGE_BYTES`, `EKYC_MAX_IMAGE_SIDE` | 8 MB, 1600 | Upload limit, downscaling |

## Known limits

- **Thresholds are defaults, not tuned.** They need a set of real captures (phones, light, real and
  spoofed attempts) before production.
- **Liveness uses still photos**, one per action, not video. A prepared set of photos of the person
  doing each action would pass the action check; the passive anti-spoofing and the random order are
  what stand against it. A video stream with timing checks would be stronger.
- **A card check that can't read a card takes time**: every fallback runs (QR on both sides, enlarged
  in a small photo, the MRZ turned each way, OCR), about 6 s on one vCPU, 9 s on half. Each Tesseract run stops after 10 s. Keep
  `OMP_THREAD_LIMIT=1` (the Dockerfile sets it): Tesseract's own threads on one vCPU double the time.
- **Accepting a mirrored camera costs some of the random order**: the two turns may come in either order
  when both are flipped. The neutral and smile frames, and passive anti-spoofing, still count.
- **The card photo hints are set on few photos.** `glare` is the largest patch of clipped white
  (every channel at least 250) over 0.2% of the photo: a light card in a bright photo is neither clipped
  nor one patch, so it doesn't count. `blurry` is a sharpness under 50 at 1600 px. Measure both again on
  a larger set of real photos.
- **Plain OCR is weak.** Cards read by OCR alone go to review. Cards without QR or MRZ (the old
  12-digit cards without a chip) usually end up there.
- **No document authenticity check**: it doesn't detect a forged card or check the chip (NFC), and it
  doesn't check a certificate's digital signature or that the registry issued it: it only reads it.
- **Certificates are read by layout labels** (`Mã số doanh nghiệp`, `Người đại diện theo pháp luật`,
  the name's `Họ và tên`, or `Họ, chữ đệm và tên` on the forms of Circular 68/2025/TT-BTC, in use since
  1/7/2025; for a private enterprise, `Chủ doanh nghiệp`). A certificate in another layout, or a poor
  photo, reads as nothing. An old 9-digit CMND is left empty. (Core no longer calls this reader: a
  System Admin checks every certificate, so none of this decides anything today.)
- One request at a time per task (the models aren't thread safe); ECS adds tasks for more.

## Reference

`FivesFromF/help_me_ai_face_poc` was read as a reference only; no code is copied from it. This
service differs where that proof of concept had gaps: 1:1 matching against the card instead of 1:N
search, active liveness, anti-spoofing on the full photo, card reading, and an internal API.
Model licences: `THIRD_PARTY_NOTICES.md`.
