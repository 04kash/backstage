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

import { LoggerService } from '@backstage/backend-plugin-api';
import { ConfigReader } from '@backstage/config';
import { EventsService } from '@backstage/plugin-events-node';
import { LdapClient } from '../ldap';
import { readLdapDeltaEntities } from '../ldap/delta';
import { LdapOrgEntityProvider } from './LdapOrgEntityProvider';

jest.mock('../ldap/delta', () => ({
  ...jest.requireActual('../ldap/delta'),
  readLdapDeltaEntities: jest.fn(),
}));

describe('LdapOrgEntityProvider events', () => {
  const config = new ConfigReader({
    catalog: {
      providers: {
        ldapOrg: {
          default: {
            target: 'ldap://ldap.example.com',
            users: {
              dn: 'ou=people,dc=example,dc=org',
              options: { filter: '(uid=*)' },
            },
            groups: {
              dn: 'ou=groups,dc=example,dc=org',
              options: { filter: '(cn=*)' },
            },
            schedule: {
              frequency: { hours: 1 },
              timeout: { minutes: 15 },
            },
          },
        },
      },
    },
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('applies a delta mutation for modify events', async () => {
    const unbind = jest.fn();
    jest.spyOn(LdapClient, 'create').mockResolvedValue({
      unbind,
    } as unknown as LdapClient);
    (readLdapDeltaEntities as jest.Mock).mockResolvedValue({
      missing: false,
      entities: [
        {
          apiVersion: 'backstage.io/v1beta1',
          kind: 'User',
          metadata: {
            name: 'alice',
            annotations: {
              'backstage.io/ldap-dn': 'uid=alice,ou=people,dc=example,dc=org',
            },
          },
          spec: { profile: {}, memberOf: [] },
        },
      ],
    });

    const connection = { applyMutation: jest.fn(), refresh: jest.fn() };
    const logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      child: jest.fn().mockReturnThis(),
    } as unknown as LoggerService;
    const events = {
      subscribe: jest.fn(),
      publish: jest.fn(),
    } as unknown as EventsService;

    const [provider] = LdapOrgEntityProvider.fromConfig(config, {
      logger,
      events,
      schedule: 'manual',
    });
    await provider.connect(connection);

    expect(events.subscribe).toHaveBeenCalledWith(
      expect.objectContaining({
        topics: ['ldap.change'],
      }),
    );

    await provider.onEvent({
      topic: 'ldap.change',
      eventPayload: {
        operation: 'modify',
        providerId: 'default',
        dn: 'uid=alice,ou=people,dc=example,dc=org',
        objectClass: 'user',
      },
    });

    expect(connection.applyMutation).toHaveBeenCalledWith({
      type: 'delta',
      added: [
        expect.objectContaining({
          locationKey: 'ldap-org-provider:default',
          entity: expect.objectContaining({
            kind: 'User',
            metadata: expect.objectContaining({ name: 'alice' }),
          }),
        }),
      ],
      removed: [],
    });
    expect(unbind).toHaveBeenCalled();
  });

  it('removes entities on delete events', async () => {
    const connection = { applyMutation: jest.fn(), refresh: jest.fn() };
    const logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      child: jest.fn().mockReturnThis(),
    } as unknown as LoggerService;

    const [provider] = LdapOrgEntityProvider.fromConfig(config, {
      logger,
      schedule: 'manual',
    });
    await provider.connect(connection);

    await provider.onEvent({
      topic: 'ldap.change',
      eventPayload: {
        operation: 'delete',
        providerId: 'default',
        dn: 'uid=bob,ou=people,dc=example,dc=org',
        objectClass: 'user',
      },
    });

    expect(connection.applyMutation).toHaveBeenCalledWith({
      type: 'delta',
      added: [],
      removed: [
        expect.objectContaining({
          locationKey: 'ldap-org-provider:default',
          entity: expect.objectContaining({
            kind: 'User',
            metadata: expect.objectContaining({ name: 'bob' }),
          }),
        }),
      ],
    });
  });

  it('removes the previous DN and adds the new entity on rename', async () => {
    const unbind = jest.fn();
    jest.spyOn(LdapClient, 'create').mockResolvedValue({
      unbind,
    } as unknown as LdapClient);
    (readLdapDeltaEntities as jest.Mock).mockResolvedValue({
      missing: false,
      entities: [
        {
          apiVersion: 'backstage.io/v1beta1',
          kind: 'User',
          metadata: {
            name: 'alice.smith',
            annotations: {
              'backstage.io/ldap-dn':
                'uid=alice.smith,ou=people,dc=example,dc=org',
            },
          },
          spec: { profile: {}, memberOf: [] },
        },
      ],
    });

    const connection = { applyMutation: jest.fn(), refresh: jest.fn() };
    const logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      child: jest.fn().mockReturnThis(),
    } as unknown as LoggerService;

    const [provider] = LdapOrgEntityProvider.fromConfig(config, {
      logger,
      schedule: 'manual',
    });
    await provider.connect(connection);

    await provider.onEvent({
      topic: 'ldap.change',
      eventPayload: {
        operation: 'rename',
        providerId: 'default',
        dn: 'uid=alice.smith,ou=people,dc=example,dc=org',
        previousDn: 'uid=alice,ou=people,dc=example,dc=org',
        objectClass: 'user',
      },
    });

    expect(connection.applyMutation).toHaveBeenCalledWith({
      type: 'delta',
      added: [
        expect.objectContaining({
          entity: expect.objectContaining({
            metadata: expect.objectContaining({ name: 'alice.smith' }),
          }),
        }),
      ],
      removed: [
        expect.objectContaining({
          entity: expect.objectContaining({
            kind: 'User',
            metadata: expect.objectContaining({ name: 'alice' }),
          }),
        }),
      ],
    });
  });

  it('forces a full sync after repeated event failures', async () => {
    const unbind = jest.fn();
    jest.spyOn(LdapClient, 'create').mockResolvedValue({
      unbind,
    } as unknown as LdapClient);
    (readLdapDeltaEntities as jest.Mock).mockRejectedValue(
      new Error('ldap unavailable'),
    );

    const connection = { applyMutation: jest.fn(), refresh: jest.fn() };
    const logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      child: jest.fn().mockReturnThis(),
    } as unknown as LoggerService;

    const [provider] = LdapOrgEntityProvider.fromConfig(config, {
      logger,
      schedule: 'manual',
    });
    await provider.connect(connection);

    const readSpy = jest
      .spyOn(provider, 'read')
      .mockResolvedValue(undefined as void);

    const failingEvent = {
      topic: 'ldap.change',
      eventPayload: {
        operation: 'modify',
        providerId: 'default',
        dn: 'uid=alice,ou=people,dc=example,dc=org',
        objectClass: 'user',
      },
    };

    await provider.onEvent(failingEvent);
    await provider.onEvent(failingEvent);
    expect(readSpy).not.toHaveBeenCalled();

    await provider.onEvent(failingEvent);
    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Forcing a full LDAP sync'),
    );
  });

  it('ignores invalid event payloads', async () => {
    const connection = { applyMutation: jest.fn(), refresh: jest.fn() };
    const logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      child: jest.fn().mockReturnThis(),
    } as unknown as LoggerService;

    const [provider] = LdapOrgEntityProvider.fromConfig(config, {
      logger,
      schedule: 'manual',
    });
    await provider.connect(connection);

    await provider.onEvent({
      topic: 'ldap.change',
      eventPayload: { providerId: 'default' },
    });

    expect(connection.applyMutation).not.toHaveBeenCalled();
  });
});
