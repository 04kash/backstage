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

export interface Config {
  /**
   * Configuration for the OpenLDAP accesslog events module (PoC).
   */
  events?: {
    modules?: {
      /**
       * @visibility backend
       */
      ldapOpenldap?:
        | {
            /**
             * Multi-provider map. Keys are catalog LDAP provider ids.
             * @visibility backend
             */
            providers: {
              [providerId: string]: {
                /**
                 * @visibility backend
                 */
                target: string;
                /**
                 * @visibility backend
                 */
                bind: {
                  /**
                   * @visibility backend
                   */
                  dn: string;
                  /**
                   * @visibility secret
                   */
                  secret: string;
                };
                /**
                 * @visibility backend
                 */
                tls?: {
                  /**
                   * @visibility backend
                   */
                  rejectUnauthorized?: boolean;
                  /**
                   * @visibility backend
                   */
                  keys?: string;
                  /**
                   * @visibility backend
                   */
                  certs?: string;
                };
                /**
                 * @visibility backend
                 */
                accesslogDn?: string;
                /**
                 * @visibility backend
                 */
                userBaseDns?: string[];
                /**
                 * @visibility backend
                 */
                groupBaseDns?: string[];
                /**
                 * @visibility backend
                 */
                schedule?: {
                  /**
                   * @visibility backend
                   */
                  frequency?: string | { minutes?: number; seconds?: number };
                  /**
                   * @visibility backend
                   */
                  timeout?: string | { minutes?: number; seconds?: number };
                };
              };
            };
          }
        | {
            /**
             * Legacy single-provider shape.
             * @visibility backend
             */
            providerId: string;
            /**
             * @visibility backend
             */
            target: string;
            /**
             * @visibility backend
             */
            bind: {
              /**
               * @visibility backend
               */
              dn: string;
              /**
               * @visibility secret
               */
              secret: string;
            };
            /**
             * @visibility backend
             */
            tls?: {
              /**
               * @visibility backend
               */
              rejectUnauthorized?: boolean;
              /**
               * @visibility backend
               */
              keys?: string;
              /**
               * @visibility backend
               */
              certs?: string;
            };
            /**
             * @visibility backend
             */
            accesslogDn?: string;
            /**
             * @visibility backend
             */
            userBaseDns?: string[];
            /**
             * @visibility backend
             */
            groupBaseDns?: string[];
            /**
             * @visibility backend
             */
            schedule?: {
              /**
               * @visibility backend
               */
              frequency?: string | { minutes?: number; seconds?: number };
              /**
               * @visibility backend
               */
              timeout?: string | { minutes?: number; seconds?: number };
            };
          };
    };
  };
}
