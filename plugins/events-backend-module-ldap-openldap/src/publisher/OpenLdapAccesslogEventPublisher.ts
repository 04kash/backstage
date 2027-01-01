/*
 * Copyright 2026 The Backstage Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import {
  LoggerService,
  SchedulerService,
  SchedulerServiceTaskScheduleDefinition,
  readSchedulerServiceTaskScheduleDefinitionFromConfig,
} from '@backstage/backend-plugin-api';
import { Config } from '@backstage/config';
import { EventsService } from '@backstage/plugin-events-node';
import { Client } from 'ldapts';
import { mapAccesslogEntry } from '../accesslog/mapAccesslogEntry';
import { LDAP_CHANGE_TOPIC } from '../types';

/** @public */
export type OpenLdapAccesslogEventPublisherConfig = {
  providerId: string;
  target: string;
  bind: { dn: string; secret: string };
  accesslogDn: string;
  userBaseDns: string[];
  groupBaseDns: string[];
  schedule: SchedulerServiceTaskScheduleDefinition;
};

/**
 * Polls OpenLDAP cn=accesslog and publishes ldap.change hints.
 *
 * Cursor is in-memory for the PoC. Production must persist it so any replica
 * can resume without replaying or skipping changes.
 *
 * @public
 */
export class OpenLdapAccesslogEventPublisher {
  private cursor: string | undefined;

  static fromConfig(env: {
    config: Config;
    events: EventsService;
    logger: LoggerService;
    scheduler: SchedulerService;
  }): OpenLdapAccesslogEventPublisher | undefined {
    const root = env.config.getOptionalConfig('events.modules.ldapOpenldap');
    if (!root) {
      return undefined;
    }

    const scheduleConfig = root.getOptionalConfig('schedule');
    const schedule = scheduleConfig
      ? readSchedulerServiceTaskScheduleDefinitionFromConfig(scheduleConfig)
      : {
          frequency: { seconds: 5 },
          timeout: { seconds: 30 },
        };

    return new OpenLdapAccesslogEventPublisher(
      env.logger,
      env.events,
      env.scheduler,
      {
        providerId: root.getString('providerId'),
        target: root.getString('target'),
        bind: {
          dn: root.getString('bind.dn'),
          secret: root.getString('bind.secret'),
        },
        accesslogDn: root.getOptionalString('accesslogDn') ?? 'cn=accesslog',
        userBaseDns: root.getOptionalStringArray('userBaseDns') ?? [],
        groupBaseDns: root.getOptionalStringArray('groupBaseDns') ?? [],
        schedule,
      },
    );
  }

  private constructor(
    private readonly logger: LoggerService,
    private readonly events: EventsService,
    private readonly scheduler: SchedulerService,
    private readonly config: OpenLdapAccesslogEventPublisherConfig,
  ) {}

  async start(): Promise<void> {
    const id = `events.ldapOpenldap.accesslog:${this.config.providerId}`;
    const logger = this.logger.child({
      class: OpenLdapAccesslogEventPublisher.prototype.constructor.name,
      taskId: id,
    });

    await this.scheduler.scheduleTask({
      id,
      frequency: this.config.schedule.frequency,
      timeout: this.config.schedule.timeout,
      scope: 'local',
      fn: async () => {
        try {
          await this.pollOnce();
        } catch (error) {
          logger.error('Failed to poll OpenLDAP accesslog', error as Error);
        }
      },
    });
  }

  /** Exposed for tests. */
  async pollOnce(): Promise<number> {
    const client = new Client({ url: this.config.target });
    try {
      await client.bind(this.config.bind.dn, this.config.bind.secret);

      // First poll: jump to "now" so we never page the entire historical
      // accesslog (which can exceed LDAP size limits on busy directories).
      if (!this.cursor) {
        this.cursor = this.generalizedTimeNow();
        this.logger.info(
          `Bootstrapped OpenLDAP accesslog cursor at ${this.cursor}`,
        );
        return 0;
      }

      // Prefer reqType over objectClass=auditWrite: some OpenLDAP builds expose
      // only the concrete classes (auditAdd/auditModify/...) on accesslog rows.
      const filter = `(&(reqType=*)(reqResult=0)(reqStart>=${this.escapeFilterValue(
        this.cursor,
      )}))`;

      const { searchEntries } = await client.search(this.config.accesslogDn, {
        scope: 'sub',
        filter,
        // OpenLDAP defaults to sizelimit 500; request unlimited and page.
        sizeLimit: 0,
        attributes: [
          'objectClass',
          'reqDN',
          'reqType',
          'reqStart',
          'reqResult',
          'reqEntryUUID',
          'entryUUID',
          'reqNewRDN',
          'reqNewSuperior',
          'reqDeleteOldRDN',
        ],
        paged: {
          pageSize: 200,
        },
      });

      // Stable order by reqStart then DN of the audit entry itself.
      const ordered = [...searchEntries].sort((a, b) => {
        const aStart = String(a.reqStart ?? '');
        const bStart = String(b.reqStart ?? '');
        if (aStart === bStart) {
          return String(a.dn).localeCompare(String(b.dn));
        }
        return aStart.localeCompare(bStart);
      });

      let published = 0;
      for (const entry of ordered) {
        const reqStart = String(entry.reqStart ?? '');
        // Inclusive filter can re-fetch the cursor row; skip exact match.
        if (this.cursor && reqStart === this.cursor) {
          continue;
        }

        const event = mapAccesslogEntry(entry, {
          providerId: this.config.providerId,
          userBaseDns: this.config.userBaseDns,
          groupBaseDns: this.config.groupBaseDns,
        });
        if (!event) {
          if (reqStart) {
            this.cursor = reqStart;
          }
          continue;
        }

        await this.events.publish({
          topic: LDAP_CHANGE_TOPIC,
          eventPayload: event,
        });
        published += 1;
        if (reqStart) {
          this.cursor = reqStart;
        }
      }

      if (published > 0) {
        this.logger.info(
          `Published ${published} OpenLDAP accesslog change event(s); cursor=${this.cursor}`,
        );
      }

      return published;
    } finally {
      try {
        await client.unbind();
      } catch {
        // ignore
      }
    }
  }

  /** @internal */
  setCursorForTests(cursor: string | undefined) {
    this.cursor = cursor;
  }

  private escapeFilterValue(value: string): string {
    return value
      .replace(/\\/g, '\\5c')
      .replace(/\*/g, '\\2a')
      .replace(/\(/g, '\\28')
      .replace(/\)/g, '\\29')
      .replace(/\0/g, '\\00');
  }

  private generalizedTimeNow(offsetMs = 0): string {
    const d = new Date(Date.now() + offsetMs);
    const pad = (n: number, w = 2) => String(n).padStart(w, '0');
    // OpenLDAP accesslog reqStart fractional seconds behave like per-second
    // sequence counters (e.g. .000062Z), not wall-clock milliseconds. A
    // millisecond suffix from Date can sort after same-second audit rows and
    // cause the inclusive cursor filter to miss them — pin to .000000Z.
    return (
      `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
      `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(
        d.getUTCSeconds(),
      )}.000000Z`
    );
  }
}
