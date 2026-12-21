import { describe, expect, it } from 'vitest';
import { stripImageMetadata } from '#domain/identity/image-metadata.js';

const segment = (marker: number, body: Buffer) => {
  const header = Buffer.from([0xff, marker, 0, 0]);
  header.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([header, body]);
};

/** An EXIF APP1 body with IFD0 holding the orientation and a GPS pointer, in either byte order. */
const exif = (orientation: number, little = true) => {
  const tiff = Buffer.alloc(38);
  const u16 = (value: number, at: number) => (little ? tiff.writeUInt16LE(value, at) : tiff.writeUInt16BE(value, at));
  const u32 = (value: number, at: number) => (little ? tiff.writeUInt32LE(value, at) : tiff.writeUInt32BE(value, at));
  tiff.write(little ? 'II' : 'MM', 0, 'latin1');
  u16(42, 2);
  u32(8, 4);
  u16(2, 8);
  u16(0x8825, 10); // GPS IFD pointer: where the photo was taken.
  u16(4, 12);
  u32(1, 14);
  u32(1234, 18);
  u16(0x0112, 22);
  u16(3, 24);
  u32(1, 26);
  u16(orientation, 30);
  u32(0, 34);
  return Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
};

const SOI = Buffer.from([0xff, 0xd8]);
const scan = Buffer.concat([segment(0xda, Buffer.from([1, 2, 3])), Buffer.from([9, 9, 0xff, 0xd9])]);
const quantization = segment(0xdb, Buffer.from('tables'));
const icc = segment(0xe2, Buffer.from('ICC_PROFILE'));

describe('stripImageMetadata', () => {
  it('drops a JPEG’s EXIF, XMP, IPTC and comments, keeping its orientation and the picture', () => {
    const jpeg = Buffer.concat([
      SOI,
      segment(0xe1, exif(6)),
      segment(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>')),
      segment(0xed, Buffer.from('Photoshop 3.0')),
      segment(0xfe, Buffer.from('a comment')),
      icc,
      quantization,
      Buffer.from([0xff, 0xff]), // A fill byte.
      scan,
    ]);
    const out = stripImageMetadata('image/jpeg', jpeg);
    expect(out.includes(Buffer.from('xmpmeta'))).toBe(false);
    expect(out.includes(Buffer.from('Photoshop'))).toBe(false);
    expect(out.includes(Buffer.from('a comment'))).toBe(false);
    expect(out.includes(Buffer.from([0x25, 0x88]))).toBe(false); // No GPS pointer left.
    expect(out.includes(icc)).toBe(true);
    expect(out.includes(quantization)).toBe(true);
    expect(out.subarray(out.length - scan.length).equals(scan)).toBe(true);
    // Rotated by 90°: the only EXIF left says so.
    const app1 = out.subarray(2, 2 + 4 + 6 + 26);
    expect(app1.subarray(0, 2).equals(Buffer.from([0xff, 0xe1]))).toBe(true);
    expect(app1.readUInt16LE(4 + 6 + 18)).toBe(6);
  });

  it('reads a big-endian orientation, and writes none for an upright photo or a JPEG without EXIF', () => {
    const turned = stripImageMetadata('image/jpeg', Buffer.concat([SOI, segment(0xe1, exif(8, false)), scan]));
    expect(turned.readUInt16LE(2 + 4 + 6 + 18)).toBe(8);
    const upright = Buffer.concat([SOI, segment(0xe1, exif(1)), quantization, scan]);
    expect(stripImageMetadata('image/jpeg', upright).equals(Buffer.concat([SOI, quantization, scan]))).toBe(true);
    const plain = Buffer.concat([SOI, quantization, Buffer.from([0xff, 0xd0]), scan]);
    expect(stripImageMetadata('image/jpeg', plain).equals(plain)).toBe(true);
  });

  it('leaves a malformed JPEG, a PDF and an unknown type as sent', () => {
    const cut = Buffer.concat([SOI, Buffer.from([0xff, 0xe1, 0x40, 0x00, 1, 2])]);
    expect(stripImageMetadata('image/jpeg', cut)).toBe(cut);
    const notJpeg = Buffer.from('not a jpeg');
    expect(stripImageMetadata('image/jpeg', notJpeg)).toBe(notJpeg);
    const garbage = Buffer.concat([SOI, Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04])]);
    expect(stripImageMetadata('image/jpeg', garbage)).toBe(garbage);
    const noPicture = Buffer.concat([SOI, segment(0xe1, exif(6)), quantization]);
    expect(stripImageMetadata('image/jpeg', noPicture)).toBe(noPicture);
    const pdf = Buffer.from('%PDF-1.7 /Author (someone)');
    expect(stripImageMetadata('application/pdf', pdf)).toBe(pdf);
    // An EXIF whose IFD points past its end throws while read: the photo stays as sent.
    const broken = Buffer.concat([
      SOI,
      segment(0xe1, Buffer.concat([Buffer.from('Exif\0\0II*\0', 'latin1'), Buffer.from([0xff, 0xff, 0, 0])])),
      scan,
    ]);
    expect(stripImageMetadata('image/jpeg', broken)).toBe(broken);
  });

  const chunk = (type: string, body: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length);
    return Buffer.concat([length, Buffer.from(type, 'latin1'), body, Buffer.alloc(4)]);
  };
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  it('drops a PNG’s EXIF, text and time chunks', () => {
    const header = chunk('IHDR', Buffer.alloc(13));
    const pixels = chunk('IDAT', Buffer.from('pixels'));
    const end = chunk('IEND', Buffer.alloc(0));
    const png = Buffer.concat([
      PNG,
      header,
      chunk('eXIf', exif(1).subarray(6)),
      chunk('tEXt', Buffer.from('Comment\0where')),
      chunk('iTXt', Buffer.from('XML:com.adobe.xmp')),
      chunk('tIME', Buffer.alloc(7)),
      pixels,
      end,
    ]);
    expect(stripImageMetadata('image/png', png).equals(Buffer.concat([PNG, header, pixels, end]))).toBe(true);
    // Cut short, or no PNG at all: left as sent, never truncated.
    const cut = Buffer.concat([PNG, header.subarray(0, 10)]);
    expect(stripImageMetadata('image/png', cut)).toBe(cut);
    const short = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]);
    expect(stripImageMetadata('image/png', short)).toBe(short);
    const lying = Buffer.concat([PNG, chunk('IHDR', Buffer.alloc(13)).fill(0xff, 0, 4)]);
    expect(stripImageMetadata('image/png', lying)).toBe(lying);
  });

  const riff = (chunks: Buffer[]) => {
    const body = Buffer.concat(chunks);
    const header = Buffer.from('RIFF\0\0\0\0WEBP', 'latin1');
    header.writeUInt32LE(body.length + 4, 4);
    return Buffer.concat([header, body]);
  };
  const webpChunk = (type: string, body: Buffer) => {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(body.length);
    return Buffer.concat([
      Buffer.from(type, 'latin1'),
      size,
      body,
      body.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0),
    ]);
  };

  it('drops a WebP’s EXIF and XMP chunks, and clears their flags', () => {
    const flags = Buffer.alloc(10);
    flags[0] = 0x08 | 0x04 | 0x10; // EXIF, XMP and alpha.
    const image = webpChunk('VP8 ', Buffer.from('frame'));
    const webp = riff([
      webpChunk('VP8X', flags),
      image,
      webpChunk('EXIF', exif(6).subarray(6)),
      webpChunk('XMP ', Buffer.from('<x:xmpmeta/>')),
    ]);
    const out = stripImageMetadata('image/webp', webp);
    const kept = Buffer.from(flags);
    kept[0] = 0x10;
    expect(out.equals(riff([webpChunk('VP8X', kept), image]))).toBe(true);
    const short = Buffer.from('RIFF0000WEBPVP8 ');
    expect(stripImageMetadata('image/webp', short)).toBe(short);
    const lying = riff([webpChunk('VP8 ', Buffer.from('frame'))]);
    lying.writeUInt32LE(999, 16);
    expect(stripImageMetadata('image/webp', lying)).toBe(lying);
  });
});
