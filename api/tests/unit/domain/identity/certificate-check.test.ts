import { describe, expect, it } from 'vitest';
import { certificateCheck } from '#infra/db/repositories/organization-verifications.repository.js';

const reading = {
  isCertificate: true,
  taxId: '0312345678',
  companyName: 'CÔNG TY TNHH AN',
  representatives: [
    { fullName: 'TRẦN THỊ BÌNH', nationalId: '079200005678' },
    { fullName: 'NGUYỄN VĂN AN', nationalId: '079200001234' },
  ],
};
const person = { fullName: 'NGUYỄN VĂN AN', nationalId: '079200001234' };

describe('a business registration certificate against the company and the person', () => {
  it('passes when the tax ID is the company’s and any legal representative is the person', () => {
    expect(certificateCheck(reading, '0312345678', person)).toEqual({
      reasons: [],
      representativeName: 'NGUYỄN VĂN AN',
      byHand: false,
    });
    // As the register prints a branch's, case aside; and a name written without diacritics.
    expect(
      certificateCheck({ ...reading, taxId: '0312345678-001' }, '0312345678-001', {
        ...person,
        fullName: 'Nguyen Van An',
      }).reasons,
    ).toEqual([]);
  });

  it('fails what it could not read, and says nothing more', () => {
    for (const unread of [
      { ...reading, isCertificate: false },
      { ...reading, taxId: null },
      { ...reading, representatives: [] },
    ])
      expect(certificateCheck(unread, '0312345678', person)).toEqual({
        reasons: ['certificate_unreadable'],
        representativeName: null,
        byHand: false,
      });
  });

  it('fails another company’s certificate, or one that doesn’t name the person', () => {
    expect(certificateCheck(reading, '0100109106', person).reasons).toEqual(['tax_id_mismatch']);
    expect(certificateCheck(reading, null, person).reasons).toEqual(['tax_id_mismatch']);
    // Their CCCD under another name, another CCCD under their name, or no CCCD read at all.
    expect(certificateCheck(reading, '0312345678', { ...person, fullName: 'LÊ VĂN CƯỜNG' }).reasons).toEqual([
      'not_legal_representative',
    ]);
    expect(certificateCheck(reading, '0312345678', { ...person, nationalId: '079200009999' }).reasons).toEqual([
      'not_legal_representative',
    ]);
    expect(certificateCheck(reading, '0100109106', { ...person, nationalId: '079200009999' }).reasons).toEqual([
      'tax_id_mismatch',
      'not_legal_representative',
    ]);
  });

  it('leaves one that names the person with no CCCD to compare to a System Admin', () => {
    // Issued under their old 9-digit CMND, or a number OCR couldn't read.
    const noIds = { ...reading, representatives: reading.representatives.map((r) => ({ ...r, nationalId: null })) };
    expect(certificateCheck(noIds, '0312345678', person)).toEqual({
      reasons: [],
      representativeName: 'NGUYỄN VĂN AN',
      byHand: true,
    });
    // Not another company's, nor someone else's, nor a person whose name eKYC didn't give.
    expect(certificateCheck(noIds, '0100109106', person)).toMatchObject({
      reasons: ['tax_id_mismatch', 'not_legal_representative'],
      byHand: false,
    });
    for (const fullName of ['LÊ VĂN CƯỜNG', null])
      expect(certificateCheck(noIds, '0312345678', { ...person, fullName })).toEqual({
        reasons: ['not_legal_representative'],
        representativeName: null,
        byHand: false,
      });
  });
});
