const { getLogger } = require('andb-logger');
import { ProjectConfigService } from '../config/project-config.service';
import { GitOrchestrator } from './git-orchestrator.service';
import { STORAGE_ENVIRONMENTS_DIR } from '../storage/strategy/base-storage.strategy';
import { ISafetyReport, SafetyLevel } from '../../common/interfaces/schema.interface';
import { ConnectionUtil } from '../../common/utils/connection.util';
import { retryWithBackoff } from '../../common/utils/retry';
import { ImpactAnalysisService } from '../safety/impact-analysis.service';

export class SchemaOrchestrator {
  private readonly logger = getLogger({ logName: 'SchemaOrchestrator' });
  private activeQuerySessions = new Map<string, any>();
  private readonly impactAnalysis = new ImpactAnalysisService();

  constructor(
    private readonly configService: ProjectConfigService,
    public readonly storageService: any,
    private driverFactory: any,
    private comparator: any,
    private exporter: any,
    private migrator: any,
    private semanticDiff: any,
    private readonly gitOrchestrator: GitOrchestrator,
    private readonly dependencySearch: any, // Using any for now to avoid complex type imports if not readily available
    private readonly parser: any,
  ) { }

  async exportSchema(payload: any) {
    const { env, db, name = null, type = null, onProgress, gitConfig } = payload;
    const result = await this.exporter.exportSchema(env, name, type, onProgress);

    if (gitConfig?.autoCommit) {
      await this.gitOrchestrator.gitSync({
        config: gitConfig,
        env,
        db: db || 'default',
        typeFilter: type,
        specificName: name,
        message: null
      });
    }

    return result;
  }

  async getSchemaObjects(payload: any) {
    const { connection, type } = payload;
    const driver = await this.getDriverFromConnection(connection);

    try {
      await driver.connect();
      const intro = driver.getIntrospectionService();
      const dbName = connection.database || connection.name || 'default';

      switch (type.toLowerCase()) {
        case 'tables':
          return await intro.listTables(dbName);
        case 'views':
          return await intro.listViews(dbName);
        case 'procedures':
          return await intro.listProcedures(dbName);
        case 'functions':
          return await intro.listFunctions(dbName);
        case 'triggers':
          return await intro.listTriggers(dbName);
        default:
          return [];
      }
    } finally {
      await driver.disconnect();
    }
  }

  async compareSchema(payload: any) {
    const { srcEnv, destEnv, type = 'tables', name: specificName, strictColumnOrder } = payload;

    const srcConn = this.configService.getConnection(srcEnv);
    const destConn = this.configService.getConnection(destEnv);
    const srcDbName = srcConn?.config?.database || 'default';
    const destDbName = destConn?.config?.database || 'default';

    const diff = await this.comparator.compareFromStorage(
      srcEnv, destEnv, srcDbName, destDbName, type, specificName, undefined, undefined, strictColumnOrder
    );

    // Phase 2: Enrich with Semantic Diffs for Tables
    if (type.toUpperCase() === 'TABLES' && diff.tables) {
      if (!srcConn || !destConn) {
        this.logger.warn(`Skipping semantic enrichment: Environment config not found for ${!srcConn ? srcEnv : destEnv}`);
        return diff;
      }

      const srcDriver = await this.driverFactory.create(srcConn.type, srcConn.config);
      const destDriver = await this.driverFactory.create(destConn.type, destConn.config);

      try {
        await srcDriver.connect();
        await destDriver.connect();
        const srcIntro = srcDriver.getIntrospectionService();
        const destIntro = destDriver.getIntrospectionService();

        for (const tableName in diff.tables) {
          const tableDiff = diff.tables[tableName];
          if (tableDiff.hasChanges) {
            const srcDDL = await srcIntro.getTableDDL(srcDbName, tableName);
            const destDDL = await destIntro.getTableDDL(destDbName, tableName);
            if (srcDDL && destDDL) {
              const semantic = await this.semanticDiff.compare(srcDDL, destDDL);
              (tableDiff as any).semantic = semantic;
            }
          }
        }
      } catch (err: any) {
        this.logger.warn(`Failed to enrich semantic diff: ${err.message}`);
      } finally {
        await srcDriver.disconnect();
        await destDriver.disconnect();
      }
    }

    return diff;
  }

  async semanticCompare(payload: any) {
    const { srcEnv, destEnv, type = 'TABLE', name } = payload;

    // For now, it mostly supports single table comparison via playground or explicit names
    // We get the DDLs from introspection
    const srcConn = this.configService.getConnection(srcEnv);
    const destConn = this.configService.getConnection(destEnv);

    if (!srcConn || !destConn) {
      throw new Error(`Environment config not found: ${!srcConn ? srcEnv : destEnv}`);
    }

    const srcDriver = await this.driverFactory.create(srcConn.type, srcConn.config);
    const destDriver = await this.driverFactory.create(destConn.type, destConn.config);

    try {
      await srcDriver.connect();
      await destDriver.connect();

      const srcIntro = srcDriver.getIntrospectionService();
      const destIntro = destDriver.getIntrospectionService();

      const srcDDL = await srcIntro.getObjectDDL(srcConn.config.database || 'default', type, name);
      const destDDL = await destIntro.getObjectDDL(destConn.config.database || 'default', type, name);

      if (!srcDDL || !destDDL) {
        throw new Error(`DDL not found for ${type} ${name}`);
      }

      return await this.semanticDiff.compare(srcDDL, destDDL);
    } finally {
      await srcDriver.disconnect();
      await destDriver.disconnect();
    }
  }

  async compareArbitraryDDL(payload: any) {
    const { srcDDL, destDDL, type } = payload;
    return await this.comparator.compareArbitraryDDL(srcDDL, destDDL, type);
  }

  async compareCustomSelection(payload: any) {
    const { src, dest } = payload;
    return await this.comparator.compareCustomSelection(src, dest);
  }

  async generate(payload: any) {
    const { srcEnv, destEnv, type, name } = payload;
    
    const srcConn = this.configService.getConnection(srcEnv);
    const destConn = this.configService.getConnection(destEnv);
    if (!destConn) throw new Error(`Destination connection ${destEnv} not found`);

    const srcDbName = srcConn?.config?.database || 'default';
    const destDbName = destConn.config?.database || 'default';

    const srcDialect = srcConn?.type || 'mysql';
    const destDialect = destConn.type || 'mysql';

    const diffResults = await this.comparator.compareFromStorage(srcEnv, destEnv, srcDbName, destDbName, type, name, srcDialect, destDialect);

    const ddlList: string[] = [];

    const itemDiff = diffResults.find((r: any) => r.name === name);
    if (itemDiff && itemDiff.alterStatements && itemDiff.alterStatements.length > 0) {
       let safetyReport: (ISafetyReport & { impact: any }) | null = null;
       try {
         safetyReport = await this.impactAnalysis.analyze(itemDiff.alterStatements, destDialect);
       } catch (err: any) {
         // Never let a safety-analysis failure block SQL preview generation --
         // the UI must treat a missing report as "unknown risk", not "safe".
         this.logger.warn(`Safety analysis failed for ${name}: ${err.message}`);
       }
       return {
         success: true,
         data: {
           sql: itemDiff.alterStatements.join('\n'),
           safetyLevel: safetyReport?.level ?? null,
           safetySummary: safetyReport?.summary ?? null,
           hasDestructive: safetyReport?.hasDestructive ?? null,
         },
       };
    }

    return { success: true, data: { sql: '-- No changes detected', safetyLevel: SafetyLevel.SAFE, safetySummary: null, hasDestructive: false } };
  }

  async migrateSchema(payload: any) {
    const { srcEnv, destEnv, objects, gitConfig, dryRun = false } = payload;
    const destConn = this.configService.getConnection(destEnv);
    if (!destConn) {
      throw new Error(`Connection not found for environment: ${destEnv}`);
    }

    if (destEnv.toLowerCase().endsWith('.sql')) {
      throw new Error(`Migration safety: Cannot execute migration into a static SQL file "${destEnv}".`);
    }

    let itemsToProcess = objects;
    
    // Support single item direct mode from options
    if (!Array.isArray(itemsToProcess) || itemsToProcess.length === 0) {
      if (payload.type && payload.name && payload.name !== 'batch') {
          itemsToProcess = [{ type: payload.type, name: payload.name, status: payload.status || 'UPDATED' }];
      } else {
          this.logger.info('No objects to migrate.');
          return { success: true, successful: [], failed: [], dryRun, safetyLevel: 'safe', totalStatements: 0 };
      }
    }

    const safeObjects = itemsToProcess;

    const srcConn = this.configService.getConnection(srcEnv);
    const srcDbName = srcConn?.config?.database || 'default';
    const destDbName = destConn?.config?.database || 'default';
    
    const dDestDriver = await this.driverFactory.create(destConn.type, destConn.config);
    const migratorDriver = dDestDriver.getMigrator();

    // Auto-generate DDL if missing
    for (const obj of safeObjects) {
       if (!obj.ddl) {
          const srcDialect = srcConn?.type || 'mysql';
          const destDialect = destConn.type || 'mysql';
          const diffResults = await this.comparator.compareFromStorage(srcEnv, destEnv, srcDbName, destDbName, obj.type, obj.name, srcDialect, destDialect);
          
          const itemDiff = diffResults.find((r: any) => r.name === obj.name);
          if (itemDiff && itemDiff.alterStatements && itemDiff.alterStatements.length > 0) {
             obj.ddl = itemDiff.alterStatements;
          }
       }
    }

    const allStatements = safeObjects.flatMap((obj: any) =>
      Array.isArray(obj.ddl) ? obj.ddl : (obj.ddl ? [obj.ddl] : [])
    );

    // 1. Safety Analysis
    const safetyReport = await this.migrator.getSafetyReport(allStatements);

    // 2. Dry Run Handler
    if (dryRun) {
      this.logger.info(`🔍 DRY RUN: Simulating migration for ${safeObjects.length} objects. Level: ${safetyReport.level}`);
      return {
        success: true,
        dryRun: true,
        safetyReport,
        totalStatements: allStatements.length,
        objects: safeObjects.map((obj: any) => ({
          name: obj.name,
          type: obj.type,
          status: obj.status,
          safetyLevel: this.migrator.getSafetyLevel(Array.isArray(obj.ddl) ? obj.ddl[0] : obj.ddl)
        }))
      };
    }

    // 3. Live Migration
    return await this.performLiveMigration(destEnv, destConn, safeObjects, safetyReport, payload);
  }

  /**
   * M2: There is deliberately NO transaction wrapper around this migration.
   * MySQL DDL statements (CREATE/ALTER/DROP TABLE, etc.) each trigger an
   * implicit commit — MySQL has no concept of a transactional DDL block, so
   * wrapping this in BEGIN/COMMIT would not actually make a multi-statement
   * object atomically rollback-able; it would just be misleading. Postgres
   * *does* support transactional DDL, but since this orchestrator runs
   * cross-dialect against whichever `destConn.type` is active, we do not
   * special-case it here. This is a known, largely unavoidable constraint
   * for MySQL targets — not an oversight — which is why M1 (partial-apply
   * tracking) and M4 (idempotent re-run) exist: a failed multi-statement
   * object can leave some of its statements applied, and a re-run needs to
   * be able to tell "0 of N ran" apart from "K of N ran" and skip work
   * that already succeeded.
   */
  private async performLiveMigration(
    destEnv: string,
    destConn: any,
    objects: any[],
    safetyReport: ISafetyReport,
    payload: any
  ) {
    const { summary: impactSummary } = safetyReport as any;
    const { gitConfig, force = false } = payload;
    const successful: any[] = [];
    const failed: any[] = [];
    const autoBackup = this.configService.getAutoBackup();
    const dbName = destConn.config.database || 'default';

    const historyId = await this.storageService.addMigrationHistory(
      destEnv,
      dbName,
      'SYNC',
      objects.map(o => ({ type: o.type, name: o.name, status: o.status }))
    );

    const executedSqlBlocks: string[] = [];
    const destDriver = await this.driverFactory.create(destConn.type, destConn.config);

    try {
      await destDriver.connect();
      const destIntro = destDriver.getIntrospectionService();

      // Final pre-flight validation
      this.migrator.validateMigration(destEnv, safetyReport, { force });

      await destDriver.query(this.migrator.disableForeignKeyChecks());

      // M5: FK checks must be re-enabled even if something throws before or
      // during the loop below (e.g. per-object validation errors that are
      // NOT caught by the per-object try/catch, such as checkSafety() or the
      // "no statements found" guard) — not only on the happy path.
      try {
        for (const obj of objects) {
          if (this.migrator.isNotMigrateCondition(obj.name)) {
            this.logger.info(`Skipping restricted object: ${obj.name}`);
            continue;
          }

          const statements = (Array.isArray(obj.ddl) ? obj.ddl : [obj.ddl]).filter(Boolean);
          if (statements.length === 0) {
            throw new Error(`No SQL statements found to execute for object: ${obj.name} (${obj.type})`);
          }

          // Individual safety check per object if needed, though global validation already ran
          this.migrator.checkSafety(statements, force);

          // Handle Auto-Backup
          if (autoBackup && this.requiresBackup(obj.status)) {
            await this.handleObjectBackup(destEnv, dbName, obj, destIntro, destConn.type);
          }

          // M1: track which statement we're on so a failure partway through
          // a multi-statement object is distinguishable from "0 of N ran".
          const totalStatements = statements.length;
          let statementIndex = 0;

          try {
            for (statementIndex = 0; statementIndex < statements.length; statementIndex++) {
              const statement = statements[statementIndex];
              if (statement) {
                const execTime = new Date().toLocaleString();
                try {
                  // M4: skip statements that a previous (partially-failed)
                  // run already applied, instead of erroring on "already
                  // exists". Conservative: only single-clause ADD COLUMN /
                  // CREATE TABLE / ADD INDEX statements are checked; reuses
                  // existing introspection (listTables/getTableDDL) + the
                  // parser rather than hand-rolling new existence SQL.
                  const alreadyApplied = await this._isStatementAlreadyApplied(destIntro, dbName, destConn.type, statement);
                  if (alreadyApplied) {
                    this.logger.info(`[Migrate] Skipping already-applied statement for ${obj.name} (idempotent re-run)`);
                    executedSqlBlocks.push(
                      `-- ==================================================\n` +
                      `-- Executed at: ${execTime}\n` +
                      `-- Object: ${obj.name} (${obj.type})\n` +
                      `-- Status: SKIPPED (already applied)\n` +
                      `-- ==================================================\n` +
                      `${statement.trim()}${statement.trim().endsWith(';') ? '' : ';'}`
                    );
                    continue;
                  }

                  // M3: only retry transient/connection-style failures
                  // (ECONNRESET/ETIMEDOUT/PROTOCOL_CONNECTION_LOST/etc, see
                  // src/common/utils/retry.ts) — real SQL errors (syntax,
                  // constraint, duplicate object) are NOT retried and fail
                  // immediately, same as before.
                  await retryWithBackoff(() => destDriver.query(statement), {
                    label: `statement ${statementIndex + 1}/${totalStatements} for ${obj.name}`,
                  });
                  executedSqlBlocks.push(
                    `-- ==================================================\n` +
                    `-- Executed at: ${execTime}\n` +
                    `-- Object: ${obj.name} (${obj.type})\n` +
                    `-- Status: SUCCESS\n` +
                    `-- ==================================================\n` +
                    `${statement.trim()}${statement.trim().endsWith(';') ? '' : ';'}`
                  );
                } catch (err: any) {
                  executedSqlBlocks.push(
                    `-- ==================================================\n` +
                    `-- Executed at: ${execTime}\n` +
                    `-- Object: ${obj.name} (${obj.type})\n` +
                    `-- Status: FAILED\n` +
                    `-- Error: ${err.message}\n` +
                    `-- ==================================================\n` +
                    `/* FAILED COMMAND:\n${statement.trim()}\n*/`
                  );
                  throw err;
                }
              }
            }
            successful.push(obj);

            // Auto-Sync to Storage
            // Ensure the local storage export is updated immediately so the comparison UI reflects 'EQUAL'
            try {
               // Normalized type for storage (e.g. procedures -> PROCEDURES, tables -> TABLES)
               const storageType = obj.type.toUpperCase();
               const isDrop = obj.status === 'DEPRECATED' || obj.status === 'deprecated' || obj.status === 'missing_in_source';

               if (isDrop) {
                  // Remove from storage to reflect drop
                  await this.storageService.deleteDDL(destEnv, dbName, storageType, obj.name, destConn.type);
                  this.logger.info(`Auto-synced (DELETE) storage for ${storageType} ${obj.name}`);
               } else {
                  let newDdl = await destIntro.getObjectDDL(dbName, obj.type, obj.name);
                  if (newDdl) {
                     // Normalize: Uppercase keywords so it matches what ExporterService does natively before saving
                     newDdl = this.parser.uppercaseKeywords(newDdl);

                     await this.storageService.saveDDL(destEnv, dbName, storageType, obj.name, newDdl, destConn.type);
                     this.logger.info(`Auto-synced (UPSERT) storage for ${storageType} ${obj.name}`);
                  } else {
                     this.logger.warn(`Could not fetch new DDL for ${obj.name} after migration to update storage.`);
                  }
               }
            } catch (syncErr: any) {
               this.logger.warn(`Failed to auto-sync DDL to storage post-migration for ${obj.name}: ${syncErr.message}`);
            }

          } catch (err: any) {
            failed.push({
              ...obj,
              error: err.message,
              statementIndex,
              totalStatements,
              partiallyApplied: statementIndex > 0,
            });
            this.logger.error(`Migration failed for ${obj.name}: ${err.message}`);
          }
        }
      } finally {
        await destDriver.query(this.migrator.enableForeignKeyChecks());
      }

      // Write executed SQL trace history file to the vault
      let relPath: string | undefined = undefined;
      if (executedSqlBlocks.length > 0 && historyId) {
        const dbType = (destConn.type || 'mysql').toLowerCase();
        const baseRelPath = `${STORAGE_ENVIRONMENTS_DIR}/${destEnv}/${dbType}/${dbName}/.history/migration_${historyId}.sql`;
        relPath = this.storageService.strategy?._getScopedPath(baseRelPath) || baseRelPath;
        const fullContent = executedSqlBlocks.join('\n\n');
        try {
          this.storageService.strategy?._writeSqlFile(relPath, fullContent);
        } catch (writeErr: any) {
          this.logger.error(`Failed to write migration history file: ${writeErr.message}`);
        }
      }

      // Update SQLite history record status and path
      if (historyId) {
        const finalStatus = failed.length > 0 ? 'FAILED' : 'SUCCESS';
        const errorMsg = failed.length > 0 ? failed.map(f => `${f.name}: ${f.error}`).join('; ') : undefined;
        await this.storageService.updateMigrationStatus(historyId, finalStatus, errorMsg, relPath);
      }

      // Git Sync
      if (gitConfig?.autoCommit) {
        await this.handleGitSync(destEnv, dbName, successful, failed, gitConfig);
      }

      return {
        success: failed.length === 0,
        successful,
        failed,
        dryRun: false,
        safetyLevel: safetyReport.level,
        impact: impactSummary
      };
    } finally {
      await destDriver.disconnect();
    }
  }

  /**
   * M4: lightweight idempotency pre-check for the most common duplicate-
   * object failure modes, so a re-run after a partial failure can skip
   * statements that a previous run already applied instead of erroring on
   * "already exists" / "duplicate column" / "duplicate key name".
   *
   * Reuses existing introspection (listTables/getTableDDL) + ParserService —
   * does not hand-roll new existence-check SQL. Scoped to MySQL/Postgres
   * (where table-DDL introspection is mature); other dialects (e.g. SQLite)
   * always return false here, meaning "not confirmed applied — execute as
   * normal", which is the safe default.
   *
   * Deliberately conservative: only matches a single-clause statement
   * (`ALTER TABLE ... ADD COLUMN x` / `ADD INDEX x` / `CREATE TABLE x`).
   * Multi-clause ALTER TABLE statements (several ADD clauses joined by
   * commas, as generated by MysqlMigrator.generateTableAlterSQL for
   * multi-column diffs) are NOT parsed clause-by-clause here — some clauses
   * could already be applied while others aren't, and guessing wrong could
   * silently skip work that still needs to run. Those fall through and
   * execute normally, same as before this change.
   */
  private async _isStatementAlreadyApplied(
    destIntro: any,
    dbName: string,
    dbType: string,
    statement: string,
  ): Promise<boolean> {
    const dialect = (dbType || '').toLowerCase();
    if (dialect !== 'mysql' && dialect !== 'postgres' && dialect !== 'postgresql') return false;

    const sql = (statement || '').trim();
    // Bail out on multi-clause ALTER TABLE statements (e.g. "ADD COLUMN a\n  , ADD COLUMN b").
    if (/\n\s*,/.test(sql)) return false;

    try {
      // CREATE TABLE <name>
      let m = sql.match(/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?([^"`\]\s(]+)/i);
      if (m) {
        const tables: string[] = await destIntro.listTables(dbName);
        return tables.includes(m[1]);
      }

      // ALTER TABLE <table> ADD [UNIQUE] INDEX|KEY <name>  (checked before ADD COLUMN)
      m = sql.match(/^ALTER\s+TABLE\s+["`[]?([^"`\]\s]+)["`\]]?\s+ADD\s+(?:UNIQUE\s+)?(?:INDEX|KEY)\s+["`[]?([^"`\]\s(]+)/i);
      if (m) {
        const [, tableName, indexName] = m;
        const ddl = await destIntro.getTableDDL(dbName, tableName);
        if (!ddl) return false;
        const parsed = this.parser.parseTableDetailed(ddl);
        const indexes: any[] = Array.isArray(parsed?.indexes) ? parsed.indexes : Object.values(parsed?.indexes || {});
        return indexes.some((i: any) => (typeof i === 'string' ? i : i?.name)?.toLowerCase() === indexName.toLowerCase());
      }

      // ALTER TABLE <table> ADD [COLUMN] <name>  (not INDEX/KEY/UNIQUE/CONSTRAINT/PRIMARY/FOREIGN)
      m = sql.match(/^ALTER\s+TABLE\s+["`[]?([^"`\]\s]+)["`\]]?\s+ADD\s+(?:COLUMN\s+)?(?!(?:INDEX|KEY|UNIQUE|CONSTRAINT|PRIMARY|FOREIGN)\b)["`[]?([^"`\]\s]+)/i);
      if (m) {
        const [, tableName, columnName] = m;
        const ddl = await destIntro.getTableDDL(dbName, tableName);
        if (!ddl) return false;
        const parsed = this.parser.parseTableDetailed(ddl);
        const columns: string[] = Array.isArray(parsed?.columns)
          ? parsed.columns.map((c: any) => c.name)
          : Object.keys(parsed?.columns || {});
        return columns.some((c: string) => c.toLowerCase() === columnName.toLowerCase());
      }
    } catch (e: any) {
      this.logger.warn(`[Migrate] Idempotency pre-check failed, proceeding with normal execution: ${e.message}`);
    }

    return false;
  }

  private requiresBackup(status: string): boolean {
    const statuses = ['UPDATED', 'DEPRECATED', 'different', 'modified', 'missing_in_source'];
    return statuses.includes(status);
  }

  private async handleObjectBackup(env: string, db: string, obj: any, intro: any, databaseType: string = 'mysql') {
    try {
      const currentDdl = await intro.getObjectDDL(db, obj.type, obj.name);
      if (currentDdl) {
        await this.storageService.saveSnapshot(
          env,
          db,
          obj.type,
          obj.name,
          currentDdl,
          'PRE_MIGRATE',
          databaseType
        );
        this.logger.info(`Auto-backup created for ${obj.type} ${obj.name}`);
      }
    } catch (e: any) {
      this.logger.warn(`Failed to create auto-backup for ${obj.name}: ${e.message}`);
    }
  }

  private async handleGitSync(env: string, db: string, successful: any[], failed: any[], config: any) {
    const status = failed.length > 0 ? 'ALERT' : 'SUCCESS';
    const failSummary = failed.length > 0 ? ` [FAILED: ${failed.length} objects]` : '';
    const message = `${status.toLowerCase()}(migrate): applied ${successful.length} objects to ${env}${failSummary}`;

    try {
      await this.gitOrchestrator.gitSync({
        config,
        env,
        db,
        message
      });
    } catch (e: any) {
      this.logger.error(`Git sync failed: ${e.message}`);
    }
  }

  async isTableExists(env: string, tableName: string): Promise<boolean> {
    const conn = this.configService.getConnection(env);
    if (!conn) {
      throw new Error(`Connection not found for environment: ${env}`);
    }
    const driver = await this.driverFactory.create(conn.type, conn.config);
    try {
      await driver.connect();
      const intro = driver.getIntrospectionService();
      const tables = await intro.listTables(conn.config.database || 'default');
      return tables.includes(tableName);
    } finally {
      await driver.disconnect();
    }
  }

  public async getDriverFromConnection(connection: any) {
    const { type, config } = ConnectionUtil.resolve(connection);
    return await this.driverFactory.create(type, config);
  }

  async getSchemaNormalized(payload: any) {
    const { env, db = 'default' } = payload;
    const conn = this.configService.getConnection(env);
    if (!conn) throw new Error(`Connection not found: ${env}`);

    const driver = await this.driverFactory.create(conn.type, conn.config);
    try {
      await driver.connect();
      const intro = driver.getIntrospectionService();
      const tables = await intro.listTables(db);

      const result: Record<string, any> = { tables: {} };

      for (const table of tables) {
        const ddl = await intro.getTableDDL(db, table);
        if (ddl) {
          result.tables[table] = {
            name: table,
            ddl: ddl.trim(),
          };
        }
      }
      return result;
    } finally {
      await driver.disconnect();
    }
  }

  async searchDependencies(payload: any) {
    const { connection, query, flags } = payload;
    const dbName = connection.database || connection.name || 'default';
    
    // We search locally in SQLite as per user's request
    return await this.dependencySearch.searchLocal(
      this.storageService,
      connection.environment,
      dbName,
      query,
      flags
    );
  }

  async createSnapshot(payload: any) {
    const { env, db, type, name } = payload;
    const conn = this.configService.getConnection(env || payload.sourceConfig?.env);
    
    if (!conn) throw new Error('Source connection required for snapshot');
    const driver = await this.driverFactory.create(conn.type, conn.config);
    try {
      await driver.connect();
      const intro = driver.getIntrospectionService();
      
      const dbName = db || conn.config?.database;
      const ddl = await intro.getObjectDDL(dbName, type, name);
      
      if (ddl) {
        await this.storageService.saveSnapshot(
          env || payload.sourceConfig?.env,
          dbName,
          type.toLowerCase(),
          name,
          ddl,
          'MANUAL_SNAPSHOT',
          conn.type
        );
        return { success: true, message: `Snapshot created for ${type} ${name}` };
      }
      throw new Error(`Could not generate DDL for ${type} ${name}`);
    } finally {
      await driver.disconnect();
    }
  }

  // --- Table Inspector (AI DBA Super Mode) ---

  async getTableStats(payload: any) {
    const { connection } = payload;
    const driver = await this.getDriverFromConnection(connection);

    try {
      await driver.connect();
      const intro = driver.getIntrospectionService();
      const dbName = connection.database || connection.name || 'default';
      return await intro.getTableStats(dbName);
    } finally {
      await driver.disconnect();
    }
  }

  async getServerInfo(payload: any) {
    const { connection } = payload;
    const driver = await this.getDriverFromConnection(connection);

    try {
      await driver.connect();
      const intro = driver.getIntrospectionService();
      return await intro.getServerInfo();
    } finally {
      await driver.disconnect();
    }
  }

  async getFKGraph(payload: any) {
    const { connection } = payload;
    const driver = await this.getDriverFromConnection(connection);

    try {
      await driver.connect();
      const intro = driver.getIntrospectionService();
      const dbName = connection.database || connection.name || 'default';
      return await intro.getFKGraph(dbName);
    } finally {
      await driver.disconnect();
    }
  }

  async getObjectDDL(payload: any) {
    const { connection, objectType, objectName } = payload;
    const driver = await this.getDriverFromConnection(connection);

    try {
      await driver.connect();
      const introspection = driver.getIntrospectionService();
      const dbName = connection.database || connection.name || 'default';

      switch (objectType) {
        case 'table':
          return await introspection.getTableDDL(dbName, objectName);
        case 'view':
          return await introspection.getViewDDL(dbName, objectName);
        case 'procedure':
          return await introspection.getProcedureDDL(dbName, objectName);
        case 'function':
          return await introspection.getFunctionDDL(dbName, objectName);
        case 'trigger':
          return await introspection.getTriggerDDL(dbName, objectName);
        case 'event':
          return await introspection.getEventDDL(dbName, objectName);
        default:
          return await introspection.getObjectDDL(dbName, objectType, objectName);
      }
    } finally {
      await driver.disconnect();
    }
  }

  async getDBStatus(payload: any) {
    const { connection } = payload;
    const driver = await this.getDriverFromConnection(connection);

    try {
      await driver.connect();
      const monitoring = (driver as any).getMonitoringService();
      
      const [version, status, processList, connections] = await Promise.all([
        monitoring.getVersion(),
        monitoring.getStatus(),
        monitoring.getProcessList(),
        monitoring.getConnections(),
      ]);

      return {
        version,
        status,
        activeProcesses: processList,
        connections,
      };
    } finally {
      await driver.disconnect();
    }
  }

  async testConnection(payload: any) {
    const { connection } = payload;
    const driver = await this.getDriverFromConnection(connection);

    try {
      await driver.connect();
      const intro = driver.getIntrospectionService();
      const serverInfo = await intro.getServerInfo();
      return {
        success: true,
        message: 'Connection successful',
        serverInfo,
      };
    } finally {
      await driver.disconnect();
    }
  }

  async executeQuery(payload: any) {
    const { connection, sql, params = [], sessionId } = payload;
    let driver: any;
    let isNewSession = false;

    if (sessionId) {
      if (this.activeQuerySessions.has(sessionId)) {
        driver = this.activeQuerySessions.get(sessionId);
      } else {
        driver = await this.getDriverFromConnection(connection);
        await driver.connect();
        this.activeQuerySessions.set(sessionId, driver);
        isNewSession = true;
      }
    } else {
      driver = await this.getDriverFromConnection(connection);
      await driver.connect();
    }

    // Handle Autocommit toggles on stateful sessions
    if (payload.autocommit !== undefined) {
      try {
        await driver.query(`SET autocommit = ${payload.autocommit ? 1 : 0};`);
      } catch (e) {
        // ignore if not supported by driver
      }
    } else if (isNewSession && payload.autocommit === false) {
      try {
        await driver.query('SET autocommit = 0;');
      } catch (e) {
        // ignore
      }
    }

    try {
      let rows: any;
      let fields: string[] | undefined;

      if ((driver as any).connection?.query) {
        // mysql2
        const [r, f] = await (driver as any).connection.query(sql, params);
        rows = r;
        fields = f ? f.map((x: any) => x.name) : undefined;
      } else if ((driver as any).client?.query) {
        // pg
        const result = await (driver as any).client.query(sql, params);
        rows = result.rows;
        fields = result.fields ? result.fields.map((x: any) => x.name) : undefined;
      } else {
        rows = await driver.query(sql, params);
      }

      return {
        success: true,
        data: { rows, fields },
      };
    } catch (err: any) {
      this.logger.error(`Query execution failed: ${err.message}`);
      return {
        success: false,
        error: err.message,
      };
    } finally {
      if (!sessionId) {
        await driver.disconnect();
      }
    }
  }

  async closeQuerySession(payload: any) {
    const { sessionId } = payload;
    if (sessionId && this.activeQuerySessions.has(sessionId)) {
      const driver = this.activeQuerySessions.get(sessionId);
      try {
        await driver.disconnect();
      } catch (err) {
        // ignore
      }
      this.activeQuerySessions.delete(sessionId);
    }
    return { success: true };
  }

  async cancelQuery(payload: any) {
    const { sessionId, connection } = payload;
    if (sessionId && this.activeQuerySessions.has(sessionId)) {
      const driver = this.activeQuerySessions.get(sessionId);
      const threadId = typeof driver.getThreadId === 'function' ? driver.getThreadId() : undefined;
      
      this.logger.info(`[CancelQuery] Cancelling query for session: ${sessionId}, threadId: ${threadId}`);
      
      try {
        if (typeof driver.destroy === 'function') {
          await driver.destroy();
        } else {
          await driver.disconnect();
        }
      } catch (err) {
        // ignore
      }
      
      this.activeQuerySessions.delete(sessionId);

      if (threadId && connection) {
        try {
          const killDriver = await this.getDriverFromConnection(connection);
          await killDriver.connect();
          await killDriver.query(`KILL QUERY ${threadId}`);
          await killDriver.disconnect();
        } catch (killErr: any) {
          this.logger.warn(`Failed to execute KILL QUERY: ${killErr.message}`);
        }
      }
    }
    return { success: true };
  }

  async monitorPulse(payload: any) {
    const { connection } = payload;
    const driver = await this.getDriverFromConnection(connection);
    try {
      await driver.connect();
      const monitoring = (driver as any).getMonitoringService();
      if (monitoring && typeof monitoring.getPulse === 'function') {
        return await monitoring.getPulse();
      }
      return { threadsRunning: 0, lockWaits: 0, queriesPerSec: 0, activeConnections: 0, maxConnections: 151, uptimeSeconds: 0 };
    } finally {
      await driver.disconnect();
    }
  }

  async monitorSnapshot(payload: any) {
    const { connection } = payload;
    const driver = await this.getDriverFromConnection(connection);
    try {
      await driver.connect();
      const monitoring = (driver as any).getMonitoringService();

      // Use merged getFullSnapshot if available (single connection, pulse + processlist + lockTree)
      if (monitoring && typeof monitoring.getFullSnapshot === 'function') {
        const snapshot = await monitoring.getFullSnapshot();
        return {
          pulse: snapshot.pulse,
          lockTree: snapshot.lockTree || [],
          processList: snapshot.processList || [],
        };
      }

      // Fallback: separate calls (legacy drivers)
      const processList = await monitoring.getProcessList();

      let lockTree: any[] = [];
      try {
        const trx = await monitoring.getTransactions();
        if (Array.isArray(trx)) {
          lockTree = trx.map((t: any) => ({
            id: t.trx_id,
            state: t.trx_state,
            started: t.trx_started,
            query: t.trx_query,
            threadId: t.trx_mysql_thread_id
          }));
        }
      } catch (e) {
        // Fallback if transaction schema inaccessible
      }

      return {
        lockTree,
        processList: Array.isArray(processList) ? processList.map((p: any) => ({
          id: p.Id ?? p.id ?? p.ID ?? 0,
          user: p.User ?? p.user ?? '',
          host: p.Host ?? p.host ?? '',
          db: p.Db ?? p.db ?? '',
          command: p.Command ?? p.command ?? '',
          time: p.Time ?? p.time ?? 0,
          state: p.State ?? p.state ?? '',
          info: p.Info ?? p.info ?? ''
        })) : []
      };
    } finally {
      await driver.disconnect();
    }
  }


  async monitorKill(payload: any) {
    const { connection, threadId } = payload;
    if (!threadId) throw new Error('threadId is required for monitor-kill');
    const driver = await this.getDriverFromConnection(connection);
    try {
      await driver.connect();
      const monitoring = (driver as any).getMonitoringService();
      if (monitoring && typeof monitoring.killThread === 'function') {
        await monitoring.killThread(parseInt(threadId, 10));
      } else {
        await driver.query(`KILL ${parseInt(threadId, 10)}`);
      }
      return { success: true };
    } finally {
      await driver.disconnect();
    }
  }
}
