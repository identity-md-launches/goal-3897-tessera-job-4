/** Public persistence API. The host owns the store and issues capability handles. */
export * from "./contracts.js";
export { createPgSqlClient, type PgSqlClientOptions } from "./pg-client.js";
export type { PersistenceLimits } from "./limits.js";

import type {
  ArchiveApi, AuthzApi, JcsApi, LimitsApi, MemoryStoreApi, OperationsApi, PostgresApi,
} from "./contracts.js";
import * as archive from "./export.js";
import * as authz from "./authz.js";
import * as jcs from "./jcs.js";
import * as limits from "./limits.js";
import * as memory from "./memory-store.js";
import * as operations from "./operations.js";
import * as postgres from "./postgres/index.js";

// Check each implementation against its port while retaining its concrete signatures.
export const { canonicalize, canonicalBytes, canonicalDigest, parseCanonical, sha256Hex } = jcs satisfies JcsApi;
export const {
  DEFAULT_LIMITS, resolveLimits, measureCanonicalBytes, checkJsonText,
  checkWriteRequest, checkRecordSize, checkValidationRecords,
} = limits satisfies LimitsApi;
export const { createAuthorizer } = authz satisfies AuthzApi;
export const { createMemoryStore } = memory satisfies MemoryStoreApi;
export const { MIGRATIONS, openPostgresStore } = postgres satisfies PostgresApi;
export const { createOperations, requestDigest } = operations satisfies OperationsApi;
export const {
  createArchiveService, readArchive, readArchiveDir, writeArchiveDir,
} = archive satisfies ArchiveApi;
export { discover, prepareDiscovery } from "./discovery.js";
