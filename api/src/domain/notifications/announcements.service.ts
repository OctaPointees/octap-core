import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import {
  ANNOUNCEMENT_BODY_MAX,
  ANNOUNCEMENT_SEVERITIES,
  ANNOUNCEMENT_TARGETS_MAX,
  ANNOUNCEMENT_TITLE_MAX,
  type Announcement,
  type AnnouncementPage,
  type AnnouncementSeverity,
} from '@octap/contracts';
import {
  AnnouncementsRepository,
  type AnnouncementCursor,
  type NewAnnouncement,
} from '#infra/db/repositories/announcements.repository.js';

const CREATE_KEYS = ['title', 'body', 'link', 'severity', 'organizationIds', 'allOrganizations'];
const LIST_KEYS = ['cursor', 'limit'];
const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const unknownKeys = (input: Record<string, unknown>, allowed: string[]) =>
  Object.keys(input).filter((key) => !allowed.includes(key));

/** Text that may be left out: trimmed, `null` when empty, refused past `max` characters. */
function optionalText(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new BadRequestException(`${field} must be text`);
  const text = value.trim();
  if (text.length > max) throw new BadRequestException(`${field} must be at most ${max} characters`);
  return text || null;
}

/** The body of `POST /v1/platform/announcements`, checked, without who sends it. */
export function parseAnnouncementInput(input: unknown): Omit<NewAnnouncement, 'createdById'> {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    throw new BadRequestException('The body must be a JSON object');
  const body = input as Record<string, unknown>;
  const unknown = unknownKeys(body, CREATE_KEYS);
  if (unknown.length) throw new BadRequestException(`Unsupported fields: ${unknown.join(', ')}`);

  const title = optionalText(body.title, 'title', ANNOUNCEMENT_TITLE_MAX);
  if (!title) throw new BadRequestException('title is required');
  const text = optionalText(body.body, 'body', ANNOUNCEMENT_BODY_MAX);

  const link = optionalText(body.link, 'link', 2000);
  if (link) {
    let url: URL;
    try {
      url = new URL(link);
    } catch {
      throw new BadRequestException('link must be a URL');
    }
    if (url.protocol !== 'https:') throw new BadRequestException('link must be an https URL');
  }

  const severity = (body.severity ?? 'INFO') as AnnouncementSeverity;
  if (!ANNOUNCEMENT_SEVERITIES.includes(severity))
    throw new BadRequestException(`severity must be one of ${ANNOUNCEMENT_SEVERITIES.join(', ')}`);

  const all = body.allOrganizations;
  if (all !== undefined && typeof all !== 'boolean')
    throw new BadRequestException('allOrganizations must be a boolean');
  const ids = body.organizationIds;
  if (all === true) {
    if (ids !== undefined) throw new BadRequestException('Send to organizationIds or allOrganizations, not both');
    return { title, body: text, link, severity, targets: 'ALL' };
  }
  if (!Array.isArray(ids) || ids.length === 0)
    throw new BadRequestException('Give organizationIds (one or more), or allOrganizations: true');
  if (!ids.every((id) => typeof id === 'string' && UUID.test(id)))
    throw new BadRequestException('organizationIds must be organization ids');
  const targets = [...new Set((ids as string[]).map((id) => id.toLowerCase()))];
  if (targets.length > ANNOUNCEMENT_TARGETS_MAX)
    throw new BadRequestException(
      `At most ${ANNOUNCEMENT_TARGETS_MAX} organizationIds; send to allOrganizations to reach more`,
    );
  return { title, body: text, link, severity, targets };
}

/** Encodes where the next page starts. Opaque to clients. */
export const encodeCursor = (announcement: Pick<Announcement, 'id' | 'sentAt'>) =>
  Buffer.from(`${announcement.sentAt}|${announcement.id}`).toString('base64url');

/** The query of `GET /v1/platform/announcements`, checked. */
export function parseListQuery(input: Record<string, unknown>): { cursor: AnnouncementCursor | null; limit: number } {
  const unknown = unknownKeys(input, LIST_KEYS);
  if (unknown.length) throw new BadRequestException(`Unsupported query fields: ${unknown.join(', ')}`);
  const limit = input.limit === undefined ? DEFAULT_LIMIT : Number(input.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT)
    throw new BadRequestException(`limit must be 1–${MAX_LIMIT}`);
  if (input.cursor === undefined) return { cursor: null, limit };
  const [sentAt, id] =
    typeof input.cursor === 'string' ? Buffer.from(input.cursor, 'base64url').toString().split('|') : [];
  const createdAt = new Date(sentAt ?? '');
  if (!id || !UUID.test(id) || Number.isNaN(createdAt.getTime())) throw new BadRequestException('cursor is not valid');
  return { cursor: { createdAt, id }, limit };
}

/**
 * Platform announcements (OCT-396): a System Admin tells organizations something, and every active
 * member of each sees it as a `platform.announcement` notification. The controller lets only System
 * Admins in.
 */
@Injectable()
export class AnnouncementsService {
  constructor(private readonly announcements: AnnouncementsRepository) {}

  async send(input: unknown, systemUserId: string): Promise<Announcement> {
    const parsed = parseAnnouncementInput(input);
    const result = await this.announcements.create({ ...parsed, createdById: systemUserId });
    if (!('refused' in result)) return result;
    switch (result.refused) {
      case 'UNKNOWN_ORGANIZATIONS':
        throw new NotFoundException(`No organization with id ${result.organizationIds.join(', ')}`);
      case 'INACTIVE_ORGANIZATIONS':
        throw new ConflictException(`Not active, so their members can't read it: ${result.organizationIds.join(', ')}`);
      case 'NO_ACTIVE_ORGANIZATIONS':
        throw new ConflictException('There is no active organization to send it to');
    }
    return result satisfies never;
  }

  async list(query: Record<string, unknown>): Promise<AnnouncementPage> {
    const { cursor, limit } = parseListQuery(query);
    // One more than asked, to tell whether there's a next page.
    const rows = await this.announcements.list(cursor, limit + 1);
    const items = rows.slice(0, limit);
    return { items, nextCursor: rows.length > limit ? encodeCursor(items[items.length - 1]) : null };
  }
}
