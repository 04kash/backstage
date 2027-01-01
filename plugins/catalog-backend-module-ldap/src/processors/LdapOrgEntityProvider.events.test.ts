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
import { LDAP_DN_ANNOTATION, LDAP_UUID_ANNOTATION } from '../ldap';
import { LdapClient } from '../ldap';
import { readLdapDeltaEntry } from '../ldap/delta';
import { LdapOrgEntityProvider } from './LdapOrgEntityProvider';

jest.mock('../ldap/delta', () => ({
  ...jest.requireActual('../ldap/delta'),
  readLdapDeltaEntry: jest.fn(),
}));

const aliceDn = 'uid=alice,ou=people,dc=example,dc=org';
const aliceEntity = {
  apiVersion: 'backstage.io/v1beta1' as const,
  kind: 'User' as const,
  metadata: {
    name: 'alice',
    annotations: {
      [LDAP_DN_ANNOTATION]: aliceDn,
      [LDAP_UUID_ANNOTATION]: 'uuid-alice',
    },
  },
  spec: { profile: {}, memberOf: [] as string[] },
};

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

  async function createProvider() {
    const unbind = jest.fn();
    jest.spyOn(LdapClient, 'create').mockResolvedValue({
      unbind,
    } as unknown as LdapClient);

    const connection = { applyMutation: jest.fn(), refresh: jest.fn() };
    const logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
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
    return { provider, connection, logger, unbind };
  }

  it('forces full sync when the org mirror is empty', async () => {
    const { provider, connection, unbind } = await createProvider();

    (readLdapDeltaEntry as jest.Mock).mockResolvedValue({
      missing: false,
      update: {
        dn: aliceDn,
        kind: 'User',
        entity: aliceEntity,
        userMemberOf: [],
      },
    });

    const readSpy = jest
      .spyOn(provider, 'read')
      .mockResolvedValue(undefined as void);

    await provider.onEvent({
      topic: 'ldap.change',
      eventPayload: {
        operation: 'modify',
        providerId: 'default',
        dn: aliceDn,
        objectClass: 'user',
      },
    });

    expect(readSpy).toHaveBeenCalled();
    // Empty-mirror fallback must not open a delta LDAP client.
    expect(unbind).not.toHaveBeenCalled();
    expect(readLdapDeltaEntry).not.toHaveBeenCalled();
    expect(connection.applyMutation).not.toHaveBeenCalled();
  });

  it('applies a modify delta after the mirror is seeded', async () => {
    const { provider, connection, unbind } = await createProvider();

    (provider as any).orgMirror.replaceFromFullRead({
      users: [aliceEntity],
      userMemberOf: new Map([[aliceDn, new Set()]]),
      groups: [],
      groupMemberOf: new Map(),
      groupMember: new Map(),
    });
    await (provider as any).orgMirror.resolveChanged();

    const updated = {
      ...aliceEntity,
      metadata: {
        ...aliceEntity.metadata,
        annotations: {
          ...aliceEntity.metadata.annotations,
          'ldap/example': 'changed',
        },
      },
    };
    (readLdapDeltaEntry as jest.Mock).mockResolvedValue({
      missing: false,
      update: {
        dn: aliceDn,
        kind: 'User',
        entity: updated,
        userMemberOf: [],
      },
    });

    await provider.onEvent({
      topic: 'ldap.change',
      eventPayload: {
        operation: 'modify',
        providerId: 'default',
        dn: aliceDn,
        objectClass: 'user',
      },
    });

    expect(unbind).toHaveBeenCalled();
    expect(connection.applyMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'delta',
        added: expect.arrayContaining([
          expect.objectContaining({
            entity: expect.objectContaining({
              metadata: expect.objectContaining({ name: 'alice' }),
            }),
          }),
        ]),
        removed: [],
      }),
    );
  });

  it('removes catalog entities on filter miss', async () => {
    const { provider, connection, unbind } = await createProvider();

    (provider as any).orgMirror.replaceFromFullRead({
      users: [aliceEntity],
      userMemberOf: new Map([[aliceDn, new Set()]]),
      groups: [],
      groupMemberOf: new Map(),
      groupMember: new Map(),
    });
    await (provider as any).orgMirror.resolveChanged();

    (readLdapDeltaEntry as jest.Mock).mockResolvedValue({ missing: true });

    await provider.onEvent({
      topic: 'ldap.change',
      eventPayload: {
        operation: 'modify',
        providerId: 'default',
        dn: aliceDn,
        objectClass: 'user',
        entryId: 'uuid-alice',
      },
    });

    expect(unbind).toHaveBeenCalled();
    expect(connection.applyMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'delta',
        removed: [
          expect.objectContaining({
            entity: expect.objectContaining({
              kind: 'User',
              metadata: expect.objectContaining({ name: 'alice' }),
            }),
          }),
        ],
      }),
    );
  });

  it('forces full sync when deleting an unknown identity', async () => {
    const { provider, connection, logger } = await createProvider();

    // Seed mirror with a different user so emptiness is not the reason we fall back.
    (provider as any).orgMirror.replaceFromFullRead({
      users: [
        {
          ...aliceEntity,
          metadata: {
            ...aliceEntity.metadata,
            name: 'seed',
            annotations: {
              [LDAP_DN_ANNOTATION]: 'uid=seed,ou=people,dc=example,dc=org',
              [LDAP_UUID_ANNOTATION]: 'uuid-seed',
            },
          },
        },
      ],
      userMemberOf: new Map(),
      groups: [],
      groupMemberOf: new Map(),
      groupMember: new Map(),
    });

    const readSpy = jest
      .spyOn(provider, 'read')
      .mockResolvedValue(undefined as void);

    await provider.onEvent({
      topic: 'ldap.change',
      eventPayload: {
        operation: 'delete',
        providerId: 'default',
        dn: aliceDn,
        objectClass: 'user',
      },
    });

    expect(connection.applyMutation).not.toHaveBeenCalled();
    expect(readSpy).toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('No cached catalog identity'),
    );
  });

  it('ignores invalid event payloads', async () => {
    const { provider, connection } = await createProvider();
    await provider.onEvent({
      topic: 'ldap.change',
      eventPayload: { providerId: 'default' },
    });
    expect(connection.applyMutation).not.toHaveBeenCalled();
  });
});
