import { describe, expect, it } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { encodeCursor, parseAnnouncementInput, parseListQuery } from '#domain/notifications/announcements.service.js';

const ORG = '11111111-1111-4111-8111-111111111111';

/** OCT-396: what a System Admin may send, checked before anything is written. */
describe('announcement input', () => {
  it('trims text, drops empty optional fields and defaults to INFO', () => {
    expect(parseAnnouncementInput({ title: ' Hi ', body: '  ', link: null, allOrganizations: true })).toEqual({
      title: 'Hi',
      body: null,
      link: null,
      severity: 'INFO',
      targets: 'ALL',
    });
  });

  it('dedupes named organizations, case-insensitively', () => {
    expect(parseAnnouncementInput({ title: 'Hi', organizationIds: [ORG, ORG.toUpperCase()] }).targets).toEqual([ORG]);
  });

  it('refuses more than 500 named organizations', () => {
    const ids = Array.from({ length: 501 }, (_, i) => `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`);
    expect(() => parseAnnouncementInput({ title: 'Hi', organizationIds: ids })).toThrow(BadRequestException);
  });

  it('refuses a body that is not an object', () => {
    for (const input of [null, 'hi', [1]]) expect(() => parseAnnouncementInput(input)).toThrow(BadRequestException);
  });
});

describe('announcement list query', () => {
  it('reads back the cursor it hands out', () => {
    const cursor = encodeCursor({ id: ORG, sentAt: '2026-12-02T10:00:00.123Z' });
    expect(parseListQuery({ cursor, limit: '5' })).toEqual({
      cursor: { id: ORG, createdAt: new Date('2026-12-02T10:00:00.123Z') },
      limit: 5,
    });
    expect(parseListQuery({})).toEqual({ cursor: null, limit: 30 });
  });

  it('refuses unknown fields, a bad limit or a bad cursor', () => {
    for (const query of [{ page: '2' }, { limit: '101' }, { limit: 'x' }, { cursor: 'abc' }])
      expect(() => parseListQuery(query)).toThrow(BadRequestException);
  });
});
