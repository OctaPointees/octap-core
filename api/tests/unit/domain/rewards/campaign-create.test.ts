import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { parseCreate } from '#domain/rewards/campaigns.service.js';
import { PAST_DATE_GRACE_MS } from '#domain/rewards/voucher-validation.js';

const now = Date.parse('2026-12-13T10:00:00Z');
const at = (ms: number) => new Date(now + ms).toISOString();
const HOUR = 3_600_000;

describe('parseCreate: a campaign window is not in the past', () => {
  it('takes a window that starts now or later', () => {
    expect(parseCreate({ name: 'Tết', startsAt: at(HOUR), endsAt: at(48 * HOUR) }, now).startsAt).toEqual(
      new Date(now + HOUR),
    );
    // "Starts now" from a browser whose clock is a little behind.
    expect(() => parseCreate({ name: 'Now', startsAt: at(-PAST_DATE_GRACE_MS), endsAt: at(HOUR) }, now)).not.toThrow();
  });

  it('starts now when the start is left out, but never takes null for it', () => {
    expect(parseCreate({ name: 'Now', endsAt: at(HOUR) }, now)).toMatchObject({
      startsAt: new Date(now),
      endsAt: new Date(now + HOUR),
    });
    expect(() => parseCreate({ name: 'Over', endsAt: at(-HOUR) }, now)).toThrow('endsAt must be in the future');
    expect(() => parseCreate({ name: 'Null', startsAt: null, endsAt: at(HOUR) }, now)).toThrow(BadRequestException);
  });

  it('refuses a start in the past', () => {
    expect(() => parseCreate({ name: 'Late', startsAt: at(-HOUR), endsAt: at(48 * HOUR) }, now)).toThrow(
      new BadRequestException('startsAt cannot be in the past'),
    );
  });

  it('refuses a window that has already ended', () => {
    expect(() => parseCreate({ name: 'Last week', startsAt: at(-48 * HOUR), endsAt: at(-HOUR) }, now)).toThrow(
      new BadRequestException('endsAt must be in the future'),
    );
  });

  it('still says an end before the start first', () => {
    expect(() => parseCreate({ name: 'Backwards', startsAt: at(2 * HOUR), endsAt: at(HOUR) }, now)).toThrow(
      'endsAt must be after startsAt',
    );
  });
});
