/**
 * Strips what a phone writes into a photo besides the picture: EXIF (which can hold the GPS position
 * where it was taken, the device and the time), XMP, IPTC and comments. Applied to every photo of a
 * CCCD, a certificate or a paper before Core keeps it (Hiếu's review of web #200, 2026-12-21). A JPEG
 * keeps its orientation, rewritten as the only EXIF entry, so a photo taken sideways still shows
 * upright. A PDF, or a file this doesn't recognise or can't walk, is returned unchanged.
 */
export function stripImageMetadata(mimetype: string, data: Buffer): Buffer {
  try {
    if (mimetype === 'image/jpeg') return stripJpeg(data);
    if (mimetype === 'image/png') return stripPng(data);
    if (mimetype === 'image/webp') return stripWebp(data);
  } catch {
    // A malformed file: left as sent (it was already checked by its first bytes and its size).
  }
  return data;
}

const JPEG_APP1 = 0xe1;
const JPEG_APP13 = 0xed;
const JPEG_COMMENT = 0xfe;
const JPEG_START_OF_SCAN = 0xda;

function stripJpeg(data: Buffer): Buffer {
  if (data[0] !== 0xff || data[1] !== 0xd8) return data;
  const kept: Buffer[] = [data.subarray(0, 2)];
  let orientation: number | null = null;
  let scanned = false;
  let at = 2;
  while (at + 4 <= data.length) {
    if (data[at] !== 0xff) return data;
    const marker = data[at + 1];
    // Fill bytes, and markers with no length.
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      kept.push(data.subarray(at, at + 2));
      at += 2;
      continue;
    }
    const length = data.readUInt16BE(at + 2);
    const end = at + 2 + length;
    if (length < 2 || end > data.length) return data;
    if (marker === JPEG_START_OF_SCAN) {
      kept.push(data.subarray(at));
      scanned = true;
      break;
    }
    const segment = data.subarray(at, end);
    if (marker === JPEG_APP1) orientation ??= exifOrientation(segment.subarray(4));
    else if (marker !== JPEG_APP13 && marker !== JPEG_COMMENT) kept.push(segment);
    at = end;
  }
  // No picture found: not a JPEG this can walk, so nothing is changed.
  if (!scanned) return data;
  if (orientation !== null && orientation !== 1) kept.splice(1, 0, orientationSegment(orientation));
  return Buffer.concat(kept);
}

/** The orientation (tag 0x0112) in IFD0 of an APP1 body that is EXIF, or null. */
function exifOrientation(body: Buffer): number | null {
  if (body.subarray(0, 6).toString('latin1') !== 'Exif\0\0') return null;
  const tiff = body.subarray(6);
  const little = tiff.subarray(0, 2).toString('latin1') === 'II';
  const u16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = (at: number) => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  const ifd = u32(4);
  const count = u16(ifd);
  for (let entry = 0; entry < count; entry += 1) {
    const at = ifd + 2 + entry * 12;
    if (u16(at) === 0x0112) {
      const value = u16(at + 8);
      return value >= 1 && value <= 8 ? value : null;
    }
  }
  return null;
}

/** An APP1 segment whose EXIF holds only the orientation. */
function orientationSegment(orientation: number): Buffer {
  const tiff = Buffer.alloc(26);
  tiff.write('II', 0, 'latin1');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4); // IFD0 right after the header.
  tiff.writeUInt16LE(1, 8); // One entry,
  tiff.writeUInt16LE(0x0112, 10); // the orientation,
  tiff.writeUInt16LE(3, 12); // a SHORT,
  tiff.writeUInt32LE(1, 14); // one of them,
  tiff.writeUInt16LE(orientation, 18);
  tiff.writeUInt32LE(0, 22); // and no next IFD.
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const header = Buffer.from([0xff, JPEG_APP1, 0, 0]);
  header.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([header, body]);
}

/** PNG chunks that carry text, EXIF or a time, none of which the picture needs. */
const PNG_DROPPED = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME']);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function stripPng(data: Buffer): Buffer {
  if (!data.subarray(0, 8).equals(PNG_SIGNATURE)) return data;
  const kept: Buffer[] = [data.subarray(0, 8)];
  let ended = false;
  let at = 8;
  while (at + 12 <= data.length) {
    const length = data.readUInt32BE(at);
    const end = at + 12 + length;
    if (end > data.length) return data;
    const type = data.subarray(at + 4, at + 8).toString('latin1');
    if (!PNG_DROPPED.has(type)) kept.push(data.subarray(at, end));
    at = end;
    if (type === 'IEND') {
      ended = true;
      break;
    }
  }
  // Cut short before its end: changed nowhere.
  return ended ? Buffer.concat(kept) : data;
}

/** VP8X flags: the file says it has EXIF (bit 3) and XMP (bit 2). */
const WEBP_EXIF_FLAG = 0x08;
const WEBP_XMP_FLAG = 0x04;

function stripWebp(data: Buffer): Buffer {
  const kept: Buffer[] = [];
  let at = 12;
  while (at + 8 <= data.length) {
    const type = data.subarray(at, at + 4).toString('latin1');
    const size = data.readUInt32LE(at + 4);
    const end = at + 8 + size + (size % 2);
    if (at + 8 + size > data.length) return data;
    if (type === 'VP8X') {
      const chunk = Buffer.from(data.subarray(at, Math.min(end, data.length)));
      chunk[8] &= ~(WEBP_EXIF_FLAG | WEBP_XMP_FLAG);
      kept.push(chunk);
    } else if (type !== 'EXIF' && type !== 'XMP ') kept.push(data.subarray(at, Math.min(end, data.length)));
    at = end;
  }
  // Every chunk walked to the end of the file, or it is not changed.
  if (kept.length === 0 || at < data.length) return data;
  const body = Buffer.concat(kept);
  const header = Buffer.from(data.subarray(0, 12));
  header.writeUInt32LE(body.length + 4, 4);
  return Buffer.concat([header, body]);
}
