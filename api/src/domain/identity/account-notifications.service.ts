import { Injectable } from '@nestjs/common';
import type { AccountNotifications } from '@octap/contracts';
import { AccountNotificationsRepository } from '#infra/db/repositories/account-notifications.repository.js';

/**
 * The signed-in account's own notifications, outside any organization: its applications, identity
 * checks and documents, and the state of its organizations (`AccountNotificationsRepository`).
 */
@Injectable()
export class AccountNotificationsService {
  constructor(private readonly notifications: AccountNotificationsRepository) {}

  feed(userId: string): Promise<AccountNotifications> {
    return this.notifications.feed(userId);
  }

  markRead(userId: string): Promise<{ readAt: string }> {
    return this.notifications.markRead(userId);
  }
}
