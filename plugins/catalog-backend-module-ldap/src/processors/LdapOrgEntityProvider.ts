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
  readLdapDeltaEntities,
  readLdapOrg,
  sparseEntityForDn,
  UserTransformer,
} from '../ldap';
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

    if (event.operation === 'delete') {
      const kind = this.kindFromEvent(event);
      if (!kind) {
        logger.warn(
          `Ignoring delete for ${event.dn}; could not determine entity kind`,
        );
        return;
      }
      await this.connection.applyMutation({
        type: 'delta',
        added: [],
        removed: [
          {
            locationKey,
            entity: sparseEntityForDn(event.dn, kind),
          },
        ],
      });
      return;
    }

    const client = await LdapClient.create(
      this.options.logger,
      this.options.provider.target,
      this.options.provider.bind,
      this.options.provider.tls,
    );

    try {
      const { entities, missing } = await readLdapDeltaEntities(
        client,
        event.dn,
        {
          users: this.options.provider.users,
          groups: this.options.provider.groups,
          vendor: this.options.provider.vendor,
          userTransformer: this.options.userTransformer,
          groupTransformer: this.options.groupTransformer,
          kindHint: event.objectClass,
        },
      );

      const removed: Array<{ locationKey: string; entity: Entity }> = [];
      if (event.operation === 'rename' && event.previousDn) {
        const previousKind =
          this.kindFromEvent({ ...event, dn: event.previousDn }) ??
          this.kindFromEvent(event);
        if (previousKind) {
          removed.push({
            locationKey,
            entity: sparseEntityForDn(event.previousDn, previousKind),
          });
        }
      }

      if (missing || entities.length === 0) {
        // Entry gone between hint and read, or no longer matches the
        // configured filter — remove the target (and previous DN on rename).
        const kind = this.kindFromEvent(event);
        if (kind) {
          removed.push({
            locationKey,
            entity: sparseEntityForDn(event.dn, kind),
          });
        }
        if (removed.length > 0) {
          await this.connection.applyMutation({
            type: 'delta',
            added: [],
            removed,
          });
        }
        return;
      }

      await this.connection.applyMutation({
        type: 'delta',
        added: entities.map(entity => ({
          locationKey,
          entity: withLocations(this.options.id, entity),
        })),
        removed,
      });
    } finally {
      await client.unbind();
    }
  }

  private kindFromEvent(event: LdapChangeEvent): 'User' | 'Group' | undefined {
    if (event.objectClass === 'group') {
      return 'Group';
    }
    if (event.objectClass === 'user') {
      return 'User';
    }
    return this.guessKindFromDn(event.dn);
  }

  private guessKindFromDn(dn: string): 'User' | 'Group' | undefined {
    if (
      this.options.provider.users.some(cfg => dnBelongsUnderBase(dn, cfg.dn))
    ) {
      return 'User';
    }
    if (
      this.options.provider.groups.some(cfg => dnBelongsUnderBase(dn, cfg.dn))
    ) {
      return 'Group';
    }
    return undefined;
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

    // Create clients lazily for each refresh. ldapts can multiplex searches on
    // one connection by message ID, but OpenLDAP stores paged-results state on
    // the connection, so two concurrent paged searches
    // on the same bind can clobber each other. Separate clients keep those
    // searches isolated while still running in parallel.
    const [userClient, groupClient] = await createClients(
      this.options.logger,
      this.options.provider,
      !this.options.provider.disableParallelReads,
      signal,
    );

    try {
      const { users, groups } = await readLdapOrg(
        userClient,
        this.options.provider.users,
        this.options.provider.groups,
        this.options.provider.vendor,
        {
          groupClient,
          groupTransformer: this.options.groupTransformer,
          userTransformer: this.options.userTransformer,
          logger,
        },
      );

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

function dnBelongsUnderBase(dn: string, baseDn: string): boolean {
  const normalizedDn = dn.toLowerCase();
  const normalizedBase = baseDn.toLowerCase();
  return (
    normalizedDn === normalizedBase ||
    normalizedDn.endsWith(`,${normalizedBase}`)
  );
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
