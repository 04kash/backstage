/*
 * Copyright 2021 The Backstage Authors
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
  ANNOTATION_LOCATION,
  ANNOTATION_ORIGIN_LOCATION,
  Entity,
} from '@backstage/catalog-model';
import { Config } from '@backstage/config';
import {
  EntityProvider,
  EntityProviderConnection,
} from '@backstage/plugin-catalog-node';
import { EventParams, EventsService } from '@backstage/plugin-events-node';
import { randomUUID } from 'node:crypto';
import {
  GroupTransformer,
  LdapClient,
  LdapProviderConfig,
  LDAP_CHANGE_TOPIC,
  LDAP_DN_ANNOTATION,
  LdapChangeEvent,
  readLdapDeltaEntry,
  readLdapGroups,
  readLdapUsers,
  sparseEntityForIdentity,
  UserTransformer,
} from '../ldap';
import { LdapOrgMirror } from '../ldap/orgMirror';
import {
  LoggerService,
  SchedulerService,
  SchedulerServiceTaskRunner,
} from '@backstage/backend-plugin-api';
import { readLdapLegacyConfig, readProviderConfigs } from '../ldap';

/**
 * Options for {@link LdapOrgEntityProvider}.
 *
 * @public
 */
export type LdapOrgEntityProviderOptions =
  | LdapOrgEntityProviderLegacyOptions
  | {
      /**
       * The logger to use.
       */
      logger: LoggerService;

      /**
       * The refresh schedule to use.
       *
       * @remarks
       *
       * If you pass in 'manual', you are responsible for calling the `read` method
       * manually at some interval.
       *
       * But more commonly you will pass in the result of
       * {@link @backstage/backend-plugin-api#SchedulerService.createScheduledTaskRunner}
       * to enable automatic scheduling of tasks.
       */
      schedule?: 'manual' | SchedulerServiceTaskRunner;

      /**
       * Scheduler used to schedule refreshes based on
       * the schedule config.
       */
      scheduler?: SchedulerService;

      /**
       * The function that transforms a user entry in msgraph to an entity.
       * Optionally, you can pass separate transformers per provider ID.
       */
      userTransformer?: UserTransformer | Record<string, UserTransformer>;

      /**
       * The function that transforms a group entry in msgraph to an entity.
       * Optionally, you can pass separate transformers per provider ID.
       */
      groupTransformer?: GroupTransformer | Record<string, GroupTransformer>;

      /**
       * Passing EventsService enables event-based delta updates from LDAP
       * change hints (for example OpenLDAP accesslog).
       */
      events?: EventsService;
    };

/**
 * Options for {@link LdapOrgEntityProvider}.
 *
 * @public
 * @deprecated This interface exists for backwards compatibility only and will be removed in the future.
 */
export interface LdapOrgEntityProviderLegacyOptions {
  /**
   * A unique, stable identifier for this provider.
   *
   * @example "production"
   */
  id: string;

  /**
   * The target that this provider should consume.
   *
   * Should exactly match the "target" field of one of the "ldap.providers"
   * configuration entries.
   *
   * @example "ldaps://ds-read.example.net"
   */
  target: string;

  /**
   * The logger to use.
   */
  logger: LoggerService;

  /**
   * The refresh schedule to use.
   *
   * @remarks
   *
   * If you pass in 'manual', you are responsible for calling the `read` method
   * manually at some interval.
   *
   * But more commonly you will pass in the result of
   * {@link @backstage/backend-plugin-api#SchedulerService.createScheduledTaskRunner}
   * to enable automatic scheduling of tasks.
   */
  schedule: 'manual' | SchedulerServiceTaskRunner;

  /**
   * The function that transforms a user entry in LDAP to an entity.
   */
  userTransformer?: UserTransformer;

  /**
   * The function that transforms a group entry in LDAP to an entity.
   */
  groupTransformer?: GroupTransformer;
}

/**
 * Reads user and group entries out of an LDAP service, and provides them as
 * User and Group entities for the catalog.
 *
 * @remarks
 *
 * Add an instance of this class to your catalog builder, and then periodically
 * call the {@link LdapOrgEntityProvider.read} method.
 *
 * @public
 */
export class LdapOrgEntityProvider implements EntityProvider {
  private connection?: EntityProviderConnection;
  private scheduleFn?: () => Promise<void>;
  private consecutiveEventFailures = 0;
  private static readonly EVENT_FAILURE_FULL_SYNC_THRESHOLD = 3;
  private eventChain: Promise<void> = Promise.resolve();
  private readonly orgMirror = new LdapOrgMirror();

  static fromConfig(
    configRoot: Config,
    options: LdapOrgEntityProviderOptions,
  ): LdapOrgEntityProvider[] {
    if ('id' in options) {
      return [LdapOrgEntityProvider.fromLegacyConfig(configRoot, options)];
    }

    if (!options.schedule && !options.scheduler) {
      throw new Error('Either schedule or scheduler must be provided.');
    }

    function getTransformer<T extends Function>(
      id: string,
      transformers?: T | Record<string, T>,
    ): T | undefined {
      if (['undefined', 'function'].includes(typeof transformers)) {
        return transformers as T;
      }

      return (transformers as Record<string, T>)[id];
    }

    return readProviderConfigs(configRoot).map(providerConfig => {
      if (!options.schedule && !providerConfig.schedule) {
        throw new Error(
          `No schedule provided neither via code nor config for LdapOrgEntityProvider:${providerConfig.id}.`,
        );
      }

      const taskRunner =
        options.schedule ??
        options.scheduler!.createScheduledTaskRunner(providerConfig.schedule!);

      const provider = new LdapOrgEntityProvider({
        id: providerConfig.id,
        provider: providerConfig,
        logger: options.logger,
        events: options.events,
        userTransformer: getTransformer(
          providerConfig.id,
          options.userTransformer,
        ),
        groupTransformer: getTransformer(
          providerConfig.id,
          options.groupTransformer,
        ),
      });

      if (taskRunner !== 'manual') {
        provider.schedule(taskRunner);
      }

      return provider;
    });
  }

  static fromLegacyConfig(
    configRoot: Config,
    options: LdapOrgEntityProviderLegacyOptions,
  ): LdapOrgEntityProvider {
    // TODO(freben): Deprecate the old catalog.processors.ldapOrg config
    const config =
      configRoot.getOptionalConfig('ldap') ||
      configRoot.getOptionalConfig('catalog.processors.ldapOrg');
    const providers = config ? readLdapLegacyConfig(config) : [];
    const provider = providers.find(p => options.target === p.target);
    if (!provider) {
      throw new TypeError(
        `There is no LDAP configuration that matches "${options.target}". Please add a configuration entry for it under "ldap.providers".`,
      );
    }

    const logger = options.logger.child({
      target: options.target,
    });

    const result = new LdapOrgEntityProvider({
      id: options.id,
      provider,
      userTransformer: options.userTransformer,
      groupTransformer: options.groupTransformer,
      logger,
    });

    if (options.schedule !== 'manual') {
      result.schedule(options.schedule);
    }

    return result;
  }

  constructor(
    private options: {
      id: string;
      provider: LdapProviderConfig;
      logger: LoggerService;
      events?: EventsService;
      userTransformer?: UserTransformer;
      groupTransformer?: GroupTransformer;
    },
  ) {}

  /** {@inheritdoc @backstage/plugin-catalog-node#EntityProvider.getProviderName} */
  getProviderName() {
    return `LdapOrgEntityProvider:${this.options.id}`;
  }

  /** {@inheritdoc @backstage/plugin-catalog-node#EntityProvider.connect} */
  async connect(connection: EntityProviderConnection) {
    this.connection = connection;
    await this.options.events?.subscribe({
      id: this.getProviderName(),
      topics: [LDAP_CHANGE_TOPIC],
      onEvent: params => this.onEvent(params),
    });
    await this.scheduleFn?.();
  }

  /** @internal */
  async onEvent(params: EventParams): Promise<void> {
    if (!this.connection) {
      throw new Error('Not initialized');
    }

    const event = this.parseChangeEvent(params.eventPayload);
    if (!event || event.providerId !== this.options.id) {
      return;
    }

    // Serialize per provider so older reqStart cannot race newer state.
    const run = this.eventChain.then(() => this.handleOrderedEvent(event));
    this.eventChain = run.catch(() => undefined);
    await run;
  }

  private async handleOrderedEvent(event: LdapChangeEvent): Promise<void> {
    const logger = this.options.logger.child({
      class: LdapOrgEntityProvider.prototype.constructor.name,
      dn: event.dn,
      operation: event.operation,
    });

    try {
      await this.processChangeEvent(event, logger);
      this.consecutiveEventFailures = 0;
    } catch (error) {
      this.consecutiveEventFailures += 1;
      logger.error(
        `Failed to process LDAP change event for ${event.dn} ` +
          `(${this.consecutiveEventFailures} consecutive failure(s))`,
        error as Error,
      );

      if (
        this.consecutiveEventFailures >=
        LdapOrgEntityProvider.EVENT_FAILURE_FULL_SYNC_THRESHOLD
      ) {
        logger.warn(
          'Forcing a full LDAP sync after repeated event processing failures',
        );
        this.consecutiveEventFailures = 0;
        await this.read({ logger });
      }
    }
  }

  private parseChangeEvent(payload: unknown): LdapChangeEvent | undefined {
    if (!payload || typeof payload !== 'object') {
      return undefined;
    }
    const event = payload as Partial<LdapChangeEvent>;
    if (
      typeof event.providerId !== 'string' ||
      typeof event.dn !== 'string' ||
      !event.dn ||
      (event.operation !== 'add' &&
        event.operation !== 'modify' &&
        event.operation !== 'delete' &&
        event.operation !== 'rename')
    ) {
      return undefined;
    }
    return event as LdapChangeEvent;
  }

  private async processChangeEvent(
    event: LdapChangeEvent,
    logger: LoggerService,
  ): Promise<void> {
    if (!this.connection) {
      throw new Error('Not initialized');
    }

    logger.info(`Processing LDAP change event for ${event.dn}`);
    const locationKey = `ldap-org-provider:${this.options.id}`;
    const removed: Array<{ locationKey: string; entity: Entity }> = [];
    const forceIncludeDns = [event.dn];

    // Deltas need a seeded mirror so resolveOrgRelations matches full sync.
    if (this.orgMirror.isEmpty()) {
      logger.warn(
        'Org mirror is empty; running a full LDAP sync before applying events',
      );
      await this.read({ logger });
      return;
    }

    if (event.operation === 'delete') {
      const removal = this.orgMirror.removalEntity(event.dn, event.entryId);
      if (!removal) {
        logger.warn(
          `No cached catalog identity for LDAP DN ${event.dn}; forcing full sync`,
        );
        await this.read({ logger });
        return;
      }
      removed.push({ locationKey, entity: removal });
      this.orgMirror.removeDn(event.dn);
    } else {
      const client = await LdapClient.create(
        this.options.logger,
        this.options.provider.target,
        this.options.provider.bind,
        this.options.provider.tls,
      );
      try {
        const deltaOptions = {
          users: this.options.provider.users,
          groups: this.options.provider.groups,
          vendor: this.options.provider.vendor,
          userTransformer: this.options.userTransformer,
          groupTransformer: this.options.groupTransformer,
          kindHint: event.objectClass,
        };

        if (event.operation === 'rename' && event.previousDn) {
          const previousRemoval = this.orgMirror.removalEntity(
            event.previousDn,
            event.entryId,
          );
          if (!previousRemoval) {
            logger.warn(
              `No cached catalog identity for previous DN ${event.previousDn}; forcing full sync`,
            );
            await this.read({ logger });
            return;
          }
          removed.push({ locationKey, entity: previousRemoval });
          this.orgMirror.removeDn(event.previousDn);
          forceIncludeDns.push(event.previousDn);
        }

        const result = await readLdapDeltaEntry(client, event.dn, deltaOptions);
        if (result.missing) {
          // Filter drift or gone between hint and read.
          const removal = this.orgMirror.removalEntity(event.dn, event.entryId);
          if (!removal) {
            logger.warn(
              `No cached catalog identity for missing/filter-miss DN ${event.dn}; forcing full sync`,
            );
            await this.read({ logger });
            return;
          }
          removed.push({ locationKey, entity: removal });
          this.orgMirror.removeDn(event.dn);
        } else {
          const previous = this.orgMirror.upsertEntry(result.update);
          if (
            previous &&
            previous.name !== result.update.entity.metadata.name
          ) {
            removed.push({
              locationKey,
              entity: sparseEntityForIdentity(
                previous.kind,
                previous.name,
                result.update.dn,
              ),
            });
          }
          forceIncludeDns.push(result.update.dn);
        }
      } finally {
        await client.unbind();
      }
    }

    const { changed } = await this.orgMirror.resolveChanged({
      forceIncludeDns,
    });

    await this.connection.applyMutation({
      type: 'delta',
      added: changed.map(entity => ({
        locationKey,
        entity: withLocations(this.options.id, entity),
      })),
      removed,
    });
  }

  /**
   * Runs one single complete ingestion. This is only necessary if you use
   * manual scheduling.
   */
  async read(options?: { logger?: LoggerService; signal?: AbortSignal }) {
    if (!this.connection) {
      throw new Error('Not initialized');
    }

    const signal = options?.signal;
    signal?.throwIfAborted();

    const logger = options?.logger ?? this.options.logger;
    const { markReadComplete } = trackProgress(logger);

    const [userClient, groupClient] = await createClients(
      this.options.logger,
      this.options.provider,
      !this.options.provider.disableParallelReads,
      signal,
    );

    try {
      let usersResult: Awaited<ReturnType<typeof readLdapUsers>>;
      let groupsResult: Awaited<ReturnType<typeof readLdapGroups>>;
      if (userClient === groupClient) {
        usersResult = await readLdapUsers(
          userClient,
          this.options.provider.users,
          this.options.provider.vendor,
          { transformer: this.options.userTransformer },
        );
        groupsResult = await readLdapGroups(
          groupClient,
          this.options.provider.groups,
          this.options.provider.vendor,
          { transformer: this.options.groupTransformer },
        );
      } else {
        const [usersRead, groupsRead] = await Promise.allSettled([
          readLdapUsers(
            userClient,
            this.options.provider.users,
            this.options.provider.vendor,
            { transformer: this.options.userTransformer },
          ),
          readLdapGroups(
            groupClient,
            this.options.provider.groups,
            this.options.provider.vendor,
            { transformer: this.options.groupTransformer },
          ),
        ]);
        if (usersRead.status === 'rejected') {
          throw usersRead.reason;
        }
        if (groupsRead.status === 'rejected') {
          throw groupsRead.reason;
        }
        usersResult = usersRead.value;
        groupsResult = groupsRead.value;
      }

      this.orgMirror.replaceFromFullRead({
        users: usersResult.users,
        userMemberOf: usersResult.userMemberOf,
        groups: groupsResult.groups,
        groupMemberOf: groupsResult.groupMemberOf,
        groupMember: groupsResult.groupMember,
      });
      const { users, groups } = await this.orgMirror.resolveChanged();

      const { markCommitComplete } = markReadComplete({ users, groups });

      signal?.throwIfAborted();
      await this.connection.applyMutation({
        type: 'full',
        entities: [...users, ...groups].map(entity => ({
          locationKey: `ldap-org-provider:${this.options.id}`,
          entity: withLocations(this.options.id, entity),
        })),
      });

      markCommitComplete();
    } finally {
      const clients =
        userClient === groupClient ? [userClient] : [userClient, groupClient];
      await Promise.allSettled(clients.map(client => client.unbind()));
    }
  }

  private schedule(taskRunner: SchedulerServiceTaskRunner) {
    this.scheduleFn = async () => {
      const id = `${this.getProviderName()}:refresh`;
      await taskRunner.run({
        id,
        fn: async signal => {
          const logger = this.options.logger.child({
            class: LdapOrgEntityProvider.prototype.constructor.name,
            taskId: id,
            taskInstanceId: randomUUID(),
          });

          try {
            await this.read({ logger, signal });
          } catch (error) {
            logger.error(
              `${this.getProviderName()} refresh failed, ${error}`,
              error,
            );
          }
        },
      });
    };
  }
}

async function createClients(
  logger: LoggerService,
  provider: LdapProviderConfig,
  parallelReads: boolean,
  signal?: AbortSignal,
): Promise<[LdapClient, LdapClient]> {
  const create = () =>
    LdapClient.create(logger, provider.target, provider.bind, provider.tls, {
      signal,
    });

  if (!parallelReads) {
    const client = await create();
    return [client, client];
  }

  const results = await Promise.allSettled([create(), create()]);
  const [userClient, groupClient] = results;

  if (userClient.status === 'rejected' || groupClient.status === 'rejected') {
    await Promise.allSettled(
      results
        .filter(
          (result): result is PromiseFulfilledResult<LdapClient> =>
            result.status === 'fulfilled',
        )
        .map(result => result.value.unbind()),
    );

    if (userClient.status === 'rejected') {
      throw userClient.reason;
    }
    if (groupClient.status === 'rejected') {
      throw groupClient.reason;
    }
    throw new Error('Failed to create LDAP client pair');
  }

  return [userClient.value, groupClient.value];
}

// Helps wrap the timing and logging behaviors
function trackProgress(logger: LoggerService) {
  let timestamp = Date.now();
  let summary: string;

  logger.info('Reading LDAP users and groups');

  function markReadComplete(read: { users: unknown[]; groups: unknown[] }) {
    summary = `${read.users.length} LDAP users and ${read.groups.length} LDAP groups`;
    const readDuration = ((Date.now() - timestamp) / 1000).toFixed(1);
    timestamp = Date.now();
    logger.info(`Read ${summary} in ${readDuration} seconds. Committing...`);
    return { markCommitComplete };
  }

  function markCommitComplete() {
    const commitDuration = ((Date.now() - timestamp) / 1000).toFixed(1);
    logger.info(`Committed ${summary} in ${commitDuration} seconds.`);
  }

  return { markReadComplete };
}

// Makes sure that emitted entities have a proper location based on their DN
function withLocations(providerId: string, entity: Entity): Entity {
  const dn =
    entity.metadata.annotations?.[LDAP_DN_ANNOTATION] || entity.metadata.name;
  const location = `ldap://${providerId}/${encodeURIComponent(dn)}`;
  return {
    ...entity,
    metadata: {
      ...entity.metadata,
      annotations: {
        [ANNOTATION_LOCATION]: location,
        [ANNOTATION_ORIGIN_LOCATION]: location,
        ...entity.metadata.annotations,
      },
    },
  };
}
