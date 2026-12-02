/**
 * Platform announcements (OCT-396): a System Admin tells organizations something themselves, such as
 * planned maintenance or new prices. Each one reaches every active member of the organizations it was
 * sent to as a `platform.announcement` notification (in-app only, never a webhook). A sent
 * announcement is never edited or deleted: a correction is a new one.
 */

/** How urgent an announcement is. */
export type AnnouncementSeverity = 'INFO' | 'WARNING';
export const ANNOUNCEMENT_SEVERITIES: readonly AnnouncementSeverity[] = ['INFO', 'WARNING'];

export const ANNOUNCEMENT_TITLE_MAX = 120;
export const ANNOUNCEMENT_BODY_MAX = 1000;
/** Organizations one announcement may name; to reach more, send it to all. */
export const ANNOUNCEMENT_TARGETS_MAX = 500;

/**
 * `POST /v1/platform/announcements`. Exactly one target: `organizationIds` (one or more) or
 * `allOrganizations: true`, which means every organization that is active when it's sent.
 */
export interface CreateAnnouncementInput {
  /** 1–120 characters. */
  title: string;
  /** At most 1000 characters. */
  body?: string | null;
  /** An https URL. */
  link?: string | null;
  /** Default `INFO`. */
  severity?: AnnouncementSeverity;
  organizationIds?: string[];
  allOrganizations?: boolean;
}

/** A sent announcement, as the platform's list shows it. */
export interface Announcement {
  id: string;
  title: string;
  body: string | null;
  link: string | null;
  severity: AnnouncementSeverity;
  /** Whether it went to every active organization. */
  allOrganizations: boolean;
  /** How many organizations it reached. */
  targetCount: number;
  /** The System Admin who sent it. */
  sentBy: { id: string; name: string | null };
  sentAt: string;
}

/** `GET /v1/platform/announcements`: newest first. `limit` 1–100, default 30. */
export interface AnnouncementListQuery {
  /** The `nextCursor` of the previous page. */
  cursor?: string;
  limit?: number;
}

export interface AnnouncementPage {
  items: Announcement[];
  /** Pass as `cursor` for the next, older page; `null` once there is no more. */
  nextCursor: string | null;
}
