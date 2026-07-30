const { getLogger } = require('andb-logger');
import { ParserService } from '../parser/parser.service';
import { SemanticMapper } from './utils/semantic-mapper';
import {
  IDiffOperation,
  ITableDiff,
  IObjectDiff,
  ISchemaDiff,
} from '../../common/interfaces/diff.interface';
import { IIntrospectionService } from '../../common/interfaces/driver.interface';
import { MysqlMigrator } from '../migrator/mysql/mysql.migrator';
import { PostgresMigrator } from '../migrator/postgres/postgres.migrator';
import { DialectTranslatorService } from '../parser/dialect-translator.service';

export class ComparatorService {
  private readonly logger = getLogger({ logName: 'ComparatorService' });
  /** Migrator instances — selected based on destDialect at call time */
  private readonly mysqlMigrator = new MysqlMigrator();
  private readonly postgresMigrator = new PostgresMigrator();
  private readonly translator = new DialectTranslatorService();
  private readonly TRIGGERS = 'TRIGGERS';
  private readonly TABLES = 'TABLES';

  constructor(
    private readonly parser: ParserService,
    private readonly storageService: any,
    private readonly configService: any,
  ) { }

  /**
   * Select the correct migrator for the destination dialect.
   * Falls back to MySQL migrator for unknown / same-engine scenarios.
   */
  private getMigrator(destDialect: string = 'mysql'): MysqlMigrator | PostgresMigrator {
    const d = (destDialect || 'mysql').toLowerCase();
    if (d === 'postgres' || d === 'postgresql') return this.postgresMigrator;
    return this.mysqlMigrator;
  }

  /**
   * Compare two CREATE TABLE statements and return differences
   */
  compareTables(
    srcDDL: string,
    destDDL: string,
    srcDialect: string = 'mysql',
    destDialect: string = 'mysql',
    strictColumnOrder: boolean = false,
  ): ITableDiff {
    // FAST PATH: Strict string match avoids all parsing overhead
    if (srcDDL === destDDL && srcDialect === destDialect) {
      const match = srcDDL.match(/CREATE TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:[`"\[])?([^`"\]\s(]+)/i);
      return {
        tableName: match ? match[1] : 'unknown',
        operations: [],
        hasChanges: false,
      };
    }

    const srcTable = this.parser.parseTableDetailed(srcDDL, srcDialect);
    const destTable = this.parser.parseTableDetailed(destDDL, destDialect);

    // Fallback if parsing fails: do literal comparison
    if (!srcTable || !destTable) {
      const isDiff = this.parser.normalize(srcDDL, { ignoreDefiner: true, ignoreWhitespace: true }) !==
        this.parser.normalize(destDDL, { ignoreDefiner: true, ignoreWhitespace: true });
      return {
        tableName: 'unknown',
        operations: isDiff ? [{ type: 'MODIFY', target: 'TABLE', name: 'structure' }] : [],
        hasChanges: isDiff
      };
    }

    const tableName = srcTable.tableName;
    const operations: IDiffOperation[] = [];

    // 1. Compare Columns
    const { alterColumns, missingColumns } = this.compareColumns(srcTable, destTable, srcDialect, destDialect, strictColumnOrder);

    // Convert logic results to IDiffOperations
    alterColumns.forEach((op) => {
      if (op.type === 'ADD') {
        operations.push({
          type: 'ADD',
          target: 'COLUMN',
          name: op.name,
          tableName,
          definition: op.def,
          warnings: op.warnings?.length ? op.warnings : undefined,
        });
      } else if (op.type === 'MODIFY') {
        operations.push({
          type: 'MODIFY',
          target: 'COLUMN',
          name: op.name,
          tableName,
          definition: op.def,
          warnings: op.warnings?.length ? op.warnings : undefined,
        });
      }
    });

    missingColumns.forEach((colName) => {
      operations.push({ type: 'DROP', target: 'COLUMN', name: colName, tableName });
    });

    // 2. Compare Indexes
    const indexOps = this.compareIndexes(srcTable, destTable);
    indexOps.forEach((op) => {
      operations.push({ ...op, tableName });
    });

    // 3. Compare Foreign Keys
    const fkOps = this.compareForeignKeys(srcTable, destTable);
    fkOps.forEach((op) => {
      operations.push({ ...op, tableName });
    });

    // 4. Compare Table-level Options
    const srcOpts = srcTable.options || {};
    const destOpts = destTable.options || {};
    const optionKeys = ['engine', 'charset', 'collation', 'comment'];
    optionKeys.forEach((key) => {
      if (SemanticMapper.shouldIgnoreProperty(key, srcDialect, destDialect)) return;
      const srcVal = srcOpts[key];
      const destVal = destOpts[key];
      
      let isChanged = false;
      if (key === 'comment') {
        const norm = (v: any) => String(v || '').trim().replace(/^['"`]|['"`]$/g, '');
        isChanged = norm(srcVal) !== norm(destVal);
      } else {
        isChanged = String(srcVal || '').toUpperCase().trim() !== String(destVal || '').toUpperCase().trim();
      }

      if (isChanged && srcVal !== undefined && srcVal !== null && srcVal !== '') {
        operations.push({
          type: 'MODIFY',
          target: 'OPTION',
          name: key,
          tableName,
          definition: String(srcVal),
        });
      }
    });

    // 5. Compare Partitioning
    const srcPartitions = srcTable.partitions;
    const destPartitions = destTable.partitions;
    if (srcPartitions || destPartitions) {
      const normPart = (v: any) => String(v || '').replace(/\s+/g, ' ').toUpperCase().trim();
      if (normPart(srcPartitions) !== normPart(destPartitions)) {
        operations.push({
          type: 'MODIFY',
          target: 'OPTION',
          name: 'partitions',
          tableName,
          definition: srcPartitions || '',
        });
      }
    }

    return {
      tableName,
      operations,
      hasChanges: operations.length > 0,
    };
  }

  /**
   * Normalize a definition for comparison
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private _normalizeDef(def: string, env?: string): string {
    if (!def) return '';

    // 0. Apply Domain Normalization (Variables/Schemas/etc)
    let processed: any = this._applyNormalization(def, env);

    if (typeof processed !== 'string') {
       processed = String(processed || '');
    }

    processed = processed.replace(/,$/, '').trim();

    // 1. Normalize Integer Types (MySQL 8.0 ignores display width)
    processed = processed.replace(/(TINYINT|SMALLINT|MEDIUMINT|INT|INTEGER|BIGINT)\(\d+\)/gi, '$1');

    // 2. Clear MySQL Version Comments
    processed = processed.replace(/\/\*!\d+\s*([^/]+)\*\//g, '$1');

    // 3. Remove default index algorithms added implicitly by MySQL
    processed = processed.replace(/ USING BTREE/ig, '');

    // 4. Remove truly implicit default collation (latin1_swedish_ci, utf8mb4_0900_ai_ci)
    // Other collations (utf8mb4_unicode_ci, utf8mb4_general_ci, etc.) are preserved as meaningful differences
    processed = processed.replace(/\s+COLLATE\s+(latin1_swedish_ci|utf8mb4_0900_ai_ci)/gi, '');
    const defaultCharsets = ['utf8mb4', 'utf8', 'latin1'];
    defaultCharsets.forEach(cs => {
      processed = processed.replace(new RegExp(`\\s+CHARACTER SET ${cs}`, 'gi'), '');
    });

    // 5. Normalize spacing and casing
    processed = processed.toUpperCase().replace(/\s+/g, ' ').trim();
    return processed;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private compareColumns(
    srcTable: any,
    destTable: any,
    srcDialect: string = 'mysql',
    destDialect: string = 'mysql',
    strictColumnOrder: boolean = false,
  ) {
    const alterColumns: { type: 'ADD' | 'MODIFY'; name: string; def: string; warnings?: string[] }[] = [];
    const missingColumns: string[] = [];
    // Track the last column that exists in BOTH src and dest, so AFTER `col`
    // always references a column the target database actually has.
    let prevExistingColumnName: string | null = null;

    // Check for ADD / MODIFY
    const srcColumnNames = Array.isArray(srcTable.columns) ? srcTable.columns.map((c: any) => c.name) : Object.keys(srcTable.columns);
    const destColumns = destTable.columns;

    for (const columnName of srcColumnNames) {
      const srcCol = Array.isArray(srcTable.columns) ? srcTable.columns.find((c: any) => c.name === columnName) : srcTable.columns[columnName];
      const destCol = Array.isArray(destColumns) ? (destColumns as any[]).find((c: any) => c.name === columnName) : destColumns[columnName];

      if (!destCol) {
        // ADD
        const rawColDef = typeof srcCol === 'string' ? srcCol : (srcCol.rawDefinition || srcCol.definition);
        const colWarnings: string[] = [];
        let colDef = rawColDef;
        // Cross-engine: translate column definition to dest dialect
        if (srcDialect !== destDialect && typeof srcCol !== 'string') {
          const translated = this._translateColumnDef(srcCol, srcDialect, destDialect);
          colDef = translated.definition || rawColDef;
          colWarnings.push(...translated.warnings);
        }
        let position = '';
        if (destDialect === 'mysql') {
          if (prevExistingColumnName) {
            position = `AFTER \`${prevExistingColumnName}\``;
          } else {
            const destColumnNames = Array.isArray(destColumns) ? destColumns.map((c: any) => c.name) : Object.keys(destColumns || {});
            if (destColumnNames.length > 0) {
              position = 'FIRST';
            }
          }
        }
        const def = `${colDef} ${position}`.trim();
        alterColumns.push({ type: 'ADD', name: columnName, def, warnings: colWarnings });
      } else {
          // Check MODIFY
          if (srcCol && destCol && typeof srcCol !== 'string' && typeof destCol !== 'string') {
            // Semantic structural comparison
            const properties = ['type', 'notNull', 'default', 'autoIncrement', 'unsigned', 'collate', 'comment'];
            let hasChange = false;
            const colWarnings: string[] = [];

            // UNSIGNED cross-engine warning (ignored in compare, but surfaces as warning)
            if (srcDialect !== destDialect && srcCol.unsigned) {
              colWarnings.push(
                `Column "${columnName}": MySQL UNSIGNED dropped in Postgres — integer range check lost. ` +
                `Consider CHECK ("${columnName}" >= 0) manually.`,
              );
            }

            for (const prop of properties) {
              if (SemanticMapper.shouldIgnoreProperty(prop, srcDialect, destDialect)) continue;
              if (!SemanticMapper.arePropertiesEqual(prop, srcCol[prop], destCol[prop], srcDialect, destDialect)) {
                hasChange = true;
                break;
              }
            }

          // Check for position shift in MySQL
          let positionChanged = false;
          let positionDef = '';
          if (destDialect === 'mysql') {
            const destColumnNames = Array.isArray(destColumns) ? destColumns.map((c: any) => c.name) : Object.keys(destColumns || {});
            const commonSrcNames = srcColumnNames.filter((name: string) => destColumnNames.includes(name));
            const commonDestNames = destColumnNames.filter((name: string) => srcColumnNames.includes(name));

            const srcIdx = commonSrcNames.indexOf(columnName);
            const destIdx = commonDestNames.indexOf(columnName);

            const srcPrev = srcIdx > 0 ? commonSrcNames[srcIdx - 1] : null;
            const destPrev = destIdx > 0 ? commonDestNames[destIdx - 1] : null;

            if (srcPrev !== destPrev) {
              positionChanged = true;
              if (srcPrev === null) {
                positionDef = 'FIRST';
              } else {
                positionDef = `AFTER \`${srcPrev}\``;
              }
            }
          }

          const hasPositionChange = strictColumnOrder && positionChanged;
          if (hasChange || hasPositionChange) {
            let def = srcCol.rawDefinition || srcCol.definition || '';
            // Cross-engine: translate column definition to dest dialect
            if (srcDialect !== destDialect) {
              const translated = this._translateColumnDef(srcCol, srcDialect, destDialect);
              def = translated.definition || def;
              if (translated.warnings.length > 0) {
                colWarnings.push(...translated.warnings);
              }
            }
            if (hasPositionChange && !def.toUpperCase().includes('FIRST') && !def.toUpperCase().includes('AFTER')) {
              def = `${def} ${positionDef}`.trim();
            }
            alterColumns.push({ type: 'MODIFY', name: columnName, def, warnings: colWarnings });
          }
        } else {
          // Fallback to string normalization
          const srcColumnDef = typeof srcCol === 'string' ? srcCol : (srcCol?.rawDefinition || srcCol?.definition || '');
          const destColumnDef = typeof destCol === 'string' ? destCol : (destCol?.rawDefinition || destCol?.definition || '');
          const normSrc = this._normalizeDef(srcColumnDef);
          const normDest = this._normalizeDef(destColumnDef);
          if (normSrc !== normDest) {
            alterColumns.push({ type: 'MODIFY', name: columnName, def: srcColumnDef });
          }
        }
      }
      if (destCol) {
        prevExistingColumnName = columnName;
      }
    }

    // Check for DROP
    const destColumnNames = Array.isArray(destTable.columns) ? destTable.columns.map((c: any) => c.name) : Object.keys(destTable.columns);
    for (const destColName of destColumnNames) {
      const srcHasCol = Array.isArray(srcTable.columns) ? srcTable.columns.find((c: any) => c.name === destColName) : srcTable.columns[destColName];
      if (!srcHasCol) {
        missingColumns.push(destColName);
      }
    }

    return { alterColumns, missingColumns };
  }

  /**
   * Normalize an index's structural identity (columns + type) for cross-dialect comparison.
   * Comparing raw `.definition` text breaks across engines: MySQL emits backtick-quoted
   * `KEY \`idx\` (\`col\`) USING BTREE` while Postgres has no `.definition` field at all
   * (see PostgresAstParser), causing every index to appear ADD+DROP even when identical.
   */
  private _indexSignature(idx: any): string {
    const cols = Array.isArray(idx?.columns)
      ? idx.columns
      : String(idx?.columns || '').split(',').map((c: string) => c.trim());
    const normalizedCols = cols.map((c: string) => c.replace(/[`"\[\]]/g, '').trim().toLowerCase());
    const type = (idx?.type || 'INDEX').toUpperCase();
    return `${type}(${normalizedCols.join(',')})`;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private compareIndexes(srcTable: any, destTable: any): IDiffOperation[] {
    const ops: IDiffOperation[] = [];

    const srcIndexes: any[] = Array.isArray(srcTable.indexes) ? srcTable.indexes : Object.values(srcTable.indexes || {});
    const destIndexes: any[] = Array.isArray(destTable.indexes) ? destTable.indexes : Object.values(destTable.indexes || {});

    // 1. Check for new or changed indexes
    for (const srcIdx of srcIndexes) {
      const indexName = typeof srcIdx === 'string' ? srcIdx : srcIdx.name;
      const srcDefText = (typeof srcIdx === 'string' ? srcIdx : (srcIdx.rawDefinition || srcIdx.definition || '')).toString().replace(/,$/, '').trim();
      const destIdx = destIndexes.find((i: any) => (typeof i === 'string' ? i : i.name) === indexName);

      if (!destIdx) {
        // ADD
        ops.push({ type: 'ADD', target: 'INDEX', name: indexName, definition: srcDefText });
      } else if (typeof srcIdx !== 'string' && typeof destIdx !== 'string') {
        // COMPARE structurally (dialect-agnostic): same columns + same index type
        if (this._indexSignature(srcIdx) !== this._indexSignature(destIdx)) {
          ops.push({ type: 'DROP', target: 'INDEX', name: indexName });
          ops.push({ type: 'ADD', target: 'INDEX', name: indexName, definition: srcDefText });
        }
      }
    }

    // 2. Check for deprecated indexes
    for (const destIdx of destIndexes) {
      const indexName = typeof destIdx === 'string' ? destIdx : destIdx.name;
      const srcHasIdx = srcIndexes.some((i: any) => (typeof i === 'string' ? i : i.name) === indexName);
      if (!srcHasIdx) {
        ops.push({ type: 'DROP', target: 'INDEX', name: indexName });
      }
    }

    return ops;
  }

  /**
   * Normalize a foreign key's structural identity for cross-dialect comparison.
   * Field names differ across parser adapters (MySQL: localColumns/referencedTable/
   * referencedColumns; Postgres: columns/refTable/refColumns), and only the MySQL
   * adapter populates `.definition` — comparing raw definition text always disagreed
   * for Postgres FKs, reporting every FK as changed.
   */
  private _fkSignature(fk: any): string {
    const localCols = (fk?.columns || fk?.localColumns || []);
    const normalizedLocalCols = (Array.isArray(localCols) ? localCols : String(localCols).split(','))
      .map((c: string) => c.replace(/[`"\[\]]/g, '').trim().toLowerCase());
    const refTable = String(fk?.refTable || fk?.referencedTable || '').replace(/[`"\[\]]/g, '').trim().toLowerCase();
    const refCols = (fk?.refColumns || fk?.referencedColumns || []);
    const normalizedRefCols = (Array.isArray(refCols) ? refCols : String(refCols).split(','))
      .map((c: string) => c.replace(/[`"\[\]]/g, '').trim().toLowerCase());
    const onDelete = String(fk?.onDelete || '').toUpperCase().trim();
    const onUpdate = String(fk?.onUpdate || '').toUpperCase().trim();
    return `(${normalizedLocalCols.join(',')})->${refTable}(${normalizedRefCols.join(',')})|DEL:${onDelete}|UPD:${onUpdate}`;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private compareForeignKeys(srcTable: any, destTable: any): IDiffOperation[] {
    const ops: IDiffOperation[] = [];

    const srcFKs: any[] = Array.isArray(srcTable.foreignKeys) ? srcTable.foreignKeys : Object.values(srcTable.foreignKeys || {});
    const destFKs: any[] = Array.isArray(destTable.foreignKeys) ? destTable.foreignKeys : Object.values(destTable.foreignKeys || {});

    // 1. Check for new or changed foreign keys
    for (const srcFK of srcFKs) {
      const fkName = typeof srcFK === 'string' ? srcFK : srcFK.name;
      const srcDefText = (typeof srcFK === 'string' ? srcFK : (srcFK.rawDefinition || srcFK.definition || '')).toString().replace(/,$/, '').trim();
      const destFK = destFKs.find((f: any) => (typeof f === 'string' ? f : f.name) === fkName);

      if (!destFK) {
        // ADD
        ops.push({ type: 'ADD', target: 'FOREIGN_KEY', name: fkName, definition: srcDefText });
      } else if (typeof srcFK !== 'string' && typeof destFK !== 'string') {
        // COMPARE structurally (dialect-agnostic): same local/referenced columns + ON DELETE/UPDATE
        if (this._fkSignature(srcFK) !== this._fkSignature(destFK)) {
          ops.push({ type: 'DROP', target: 'FOREIGN_KEY', name: fkName });
          ops.push({ type: 'ADD', target: 'FOREIGN_KEY', name: fkName, definition: srcDefText });
        }
      }
    }

    // 2. Check for deprecated foreign keys
    for (const destFK of destFKs) {
      const fkName = typeof destFK === 'string' ? destFK : destFK.name;
      const srcHasFK = srcFKs.some((f: any) => (typeof f === 'string' ? f : f.name) === fkName);
      if (!srcHasFK) {
        ops.push({ type: 'DROP', target: 'FOREIGN_KEY', name: fkName });
      }
    }

    return ops;
  }

  /**
   * Compare generic DDL objects (Views, Procedures, Functions, Events)
   */
  /**
   * Strip SQL comments (line comments and block comments) from DDL
   * for a consistent comparison baseline across all normalization passes.
   */
  private _stripSqlComments(ddl: string): string {
    if (!ddl) return '';
    // Remove block comments first (/* ... */)
    let result = ddl.replace(/\/\*[\s\S]*?\*\//g, '');
    // Remove line comments (-- to end of line)
    result = result.replace(/--[^\r\n]*/gm, '');
    return result;
  }

  /**
   * Compare generic DDL objects (Views, Procedures, Functions, Events)
   */
  compareGenericDDL(
    type: 'VIEW' | 'PROCEDURE' | 'FUNCTION' | 'EVENT',
    name: string,
    srcDDL: string,
    destDDL: string,
  ): IObjectDiff | null {
    if (!srcDDL && !destDDL) return null;

    if (srcDDL && !destDDL) {
      return { type, name, operation: 'CREATE', definition: srcDDL };
    }

    if (!srcDDL && destDDL) {
      return { type, name, operation: 'DROP' };
    }

    const cleanSrc = this._applyNormalization(this._unescapeHtml(srcDDL));
    const cleanDest = this._applyNormalization(this._unescapeHtml(destDDL));

    const normSrc = this.parser.normalizeRoutineDDL(cleanSrc);
    const normDest = this.parser.normalizeRoutineDDL(cleanDest);

    if (normSrc !== normDest) {
      return { type, name, operation: 'REPLACE', definition: srcDDL };
    }

    return null;
  }

  /**
   * Compare two TRIGGERS
   */
  compareTriggers(
    name: string,
    srcDDL: string,
    destDDL: string,
    srcDialect: string = 'mysql',
    destDialect: string = 'mysql',
  ): IObjectDiff | null {
    if (!srcDDL && !destDDL) return null;

    const srcTriggerMeta = srcDDL ? this.parser.parseTrigger(srcDDL) : null;
    const tableName = srcTriggerMeta?.tableName || undefined;
    const isCrossEngine = srcDialect !== destDialect;

    if (srcDDL && !destDDL) {
      // Trigger exists in source, missing in dest — CREATE
      if (isCrossEngine) {
        const { translated, requiresManualReview, warnings } =
          this.translator.translateTriggerBody(srcDDL, srcDialect, destDialect);
        return {
          type: 'TRIGGER', name, tableName,
          operation: 'CREATE',
          definition: translated,
          requiresManualReview,
          warnings: warnings.length ? warnings : undefined,
        };
      }
      return { type: 'TRIGGER', name, tableName, operation: 'CREATE', definition: srcDDL };
    }

    if (!srcDDL && destDDL) {
      // Missing in source — DROP
      const destMeta = this.parser.parseTrigger(destDDL);
      return { type: 'TRIGGER', name, tableName: destMeta?.tableName, operation: 'DROP' };
    }

    const destTrigger = this.parser.parseTrigger(destDDL!);

    if (!srcTriggerMeta || !destTrigger) {
      // Fallback to string compare
      return this.compareGenericDDL('TRIGGER' as any, name, srcDDL, destDDL);
    }

    const cleanSrc = this._applyNormalization(this._unescapeHtml(srcDDL));
    const cleanDest = this._applyNormalization(this._unescapeHtml(destDDL));

    // Specialized compare logic from Legacy
    const hasChanges =
      srcTriggerMeta.timing !== destTrigger.timing ||
      srcTriggerMeta.event !== destTrigger.event ||
      srcTriggerMeta.tableName !== destTrigger.tableName ||
      this.parser.normalizeRoutineDDL(cleanSrc) !==
      this.parser.normalizeRoutineDDL(cleanDest);

    if (hasChanges) {
      if (isCrossEngine) {
        const { translated, requiresManualReview, warnings } =
          this.translator.translateTriggerBody(srcDDL, srcDialect, destDialect);
        return {
          type: 'TRIGGER', name, tableName,
          operation: 'REPLACE',
          definition: translated,
          requiresManualReview,
          warnings: warnings.length ? warnings : undefined,
        };
      }
      return { type: 'TRIGGER', name, tableName, operation: 'REPLACE', definition: srcDDL };
    }

    return null;
  }

  /**
   * C3: race a promise against a timeout so a single hung DDL fetch can't
   * stall (or hang forever) an entire compareSchema chunk. Rejects with a
   * clear "timed out after Nms" error on timeout; otherwise resolves/rejects
   * exactly as `promise` would.
   */
  private async _withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      clearTimeout(timer!);
    }
  }

  /**
   * Compare full schema between source and destination
   */
  async compareSchema(
    src: IIntrospectionService,
    dest: IIntrospectionService,
    srcDbName: string,
    destDbName?: string,
    destEnv?: string,
  ): Promise<ISchemaDiff> {
    const targetDbName = destDbName || srcDbName;
    const diff: ISchemaDiff = {
      tables: {},
      droppedTables: [],
      objects: [],
      summary: {
        totalChanges: 0,
        tablesChanged: 0,
        objectsChanged: 0,
      },
      errors: [],
    };

    const ddlTimeoutMs = this.configService?.getCompareDdlTimeoutMs
      ? this.configService.getCompareDdlTimeoutMs()
      : 30000;

    // 1. Compare Tables
    const srcTables = await src.listTables(srcDbName);
    const destTables = await dest.listTables(targetDbName);

    // New or Change
    const chunkArray = <T>(arr: T[], size: number): T[][] =>
      arr.length > 0 ? [arr.slice(0, size), ...chunkArray(arr.slice(size), size)] : [];

    // C4: chunk size is configurable (default unchanged at 10).
    const chunkSize = this.configService?.getCompareChunkSize
      ? this.configService.getCompareChunkSize()
      : 10;
    const tableChunks = chunkArray(srcTables, chunkSize);
    if (srcTables.length > 1000) {
      this.logger.warn(`Comparing ${srcTables.length} tables in parallel chunks. Ensure DB connection pool can handle concurrent queries.`);
    }

    for (const chunk of tableChunks) {
      await Promise.allSettled(chunk.map(async (tableName) => {
        try {
          let srcDDL = await this._withTimeout(src.getTableDDL(srcDbName, tableName), ddlTimeoutMs, `getTableDDL(${tableName}) [source]`);
          let destDDL = await this._withTimeout(dest.getTableDDL(targetDbName, tableName), ddlTimeoutMs, `getTableDDL(${tableName}) [dest]`);

          srcDDL = this._applyNormalization(srcDDL, destEnv);
          destDDL = this._applyNormalization(destDDL, destEnv);

          const tableDiff = this.compareTables(srcDDL, destDDL);
          if (tableDiff.hasChanges) {
            diff.tables[tableName] = tableDiff;
            diff.summary.tablesChanged++;
            diff.summary.totalChanges += tableDiff.operations.length;
          }
        } catch (e: any) {
          this.logger.error(`Error comparing table ${tableName}:`, e);
          // C1: surface the failure on the diff itself, not just the log,
          // so callers can tell a fully-succeeded compare from one that
          // silently skipped some tables.
          diff.errors!.push({ scope: 'table', name: tableName, message: e?.message || String(e) });
        }
      }));
    }

    // Dropped
    for (const tableName of destTables) {
      if (!srcTables.includes(tableName)) {
        diff.droppedTables.push(tableName);
        diff.summary.totalChanges++;
      }
    }

    // 2. Compare Generic Objects
    const types: ('VIEW' | 'PROCEDURE' | 'FUNCTION' | 'EVENT')[] = [
      'VIEW',
      'PROCEDURE',
      'FUNCTION',
      'EVENT',
    ];

    // C2: a single failed DDL fetch/comparison here must not abort the
    // whole compareSchema call (and discard the table diffs already
    // computed above) — record it in diff.errors and move on instead.
    const genericScope = (type: 'VIEW' | 'PROCEDURE' | 'FUNCTION' | 'EVENT'):
      'view' | 'procedure' | 'function' | 'event' => type.toLowerCase() as any;

    for (const type of types) {
      let srcList: string[] = [];
      let destList: string[] = [];
      try {
        srcList = await this._listObjects(src, type, srcDbName);
        destList = await this._listObjects(dest, type, targetDbName);
      } catch (e: any) {
        this.logger.error(`Error listing ${type}s:`, e);
        diff.errors!.push({ scope: genericScope(type), name: `<list ${type}s>`, message: e?.message || String(e) });
        continue;
      }

      const allNames = new Set([...srcList, ...destList]);

      for (const name of allNames) {
        try {
          let srcDDL = srcList.includes(name)
            ? await this._withTimeout(this._getDDL(src, type, srcDbName, name), ddlTimeoutMs, `get${type}DDL(${name}) [source]`)
            : '';
          let destDDL = destList.includes(name)
            ? await this._withTimeout(this._getDDL(dest, type, targetDbName, name), ddlTimeoutMs, `get${type}DDL(${name}) [dest]`)
            : '';

          srcDDL = this._applyNormalization(srcDDL, destEnv);
          destDDL = this._applyNormalization(destDDL, destEnv);

          const objDiff = this.compareGenericDDL(type, name, srcDDL, destDDL);
          if (objDiff) {
            diff.objects.push(objDiff);
            diff.summary.objectsChanged++;
            diff.summary.totalChanges++;
          }
        } catch (e: any) {
          this.logger.error(`Error comparing ${type} ${name}:`, e);
          diff.errors!.push({ scope: genericScope(type), name, message: e?.message || String(e) });
        }
      }
    }

    // 3. Compare Triggers
    try {
      const srcTriggers = await src.listTriggers(srcDbName);
      const destTriggers = await dest.listTriggers(targetDbName);
      const allTriggers = new Set([...srcTriggers, ...destTriggers]);

      for (const name of allTriggers) {
        try {
          let srcDDL = srcTriggers.includes(name)
            ? await this._withTimeout(src.getTriggerDDL(srcDbName, name), ddlTimeoutMs, `getTriggerDDL(${name}) [source]`)
            : '';
          let destDDL = destTriggers.includes(name)
            ? await this._withTimeout(dest.getTriggerDDL(targetDbName, name), ddlTimeoutMs, `getTriggerDDL(${name}) [dest]`)
            : '';

          srcDDL = this._applyNormalization(srcDDL, destEnv);
          destDDL = this._applyNormalization(destDDL, destEnv);

          const objDiff = this.compareTriggers(name, srcDDL, destDDL);
          if (objDiff) {
            diff.objects.push(objDiff);
            diff.summary.objectsChanged++;
            diff.summary.totalChanges++;
          }
        } catch (e: any) {
          this.logger.error(`Error comparing trigger ${name}:`, e);
          diff.errors!.push({ scope: 'trigger', name, message: e?.message || String(e) });
        }
      }
    } catch (e: any) {
      this.logger.error(`Error listing triggers:`, e);
      diff.errors!.push({ scope: 'trigger', name: '<list triggers>', message: e?.message || String(e) });
    }

    return diff;
  }

  private async _listObjects(
    service: IIntrospectionService,
    type: string,
    dbName: string,
  ): Promise<string[]> {
    switch (type) {
      case 'VIEW':
        return service.listViews(dbName);
      case 'PROCEDURE':
        return service.listProcedures(dbName);
      case 'FUNCTION':
        return service.listFunctions(dbName);
      case 'EVENT':
        return service.listEvents(dbName);
      default:
        return [];
    }
  }

  private async _getDDL(
    service: IIntrospectionService,
    type: string,
    dbName: string,
    name: string,
  ): Promise<string> {
    switch (type) {
      case 'VIEW':
        return service.getViewDDL(dbName, name);
      case 'PROCEDURE':
        return service.getProcedureDDL(dbName, name);
      case 'FUNCTION':
        return service.getFunctionDDL(dbName, name);
      case 'EVENT':
        return service.getEventDDL(dbName, name);
      default:
        return '';
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  // OFFLINE COMPARE: Read from Storage (Rule #1)
  // Mirrors legacy: loadDDLContent → markNewDDL/markChangeDDL/markDeprecatedDDL
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Compare DDLs between two environments using STORAGE (offline).
   * This is the primary compare method for desktop/UI flow.
   * Legacy equivalent: compare() → reportDLLChange() → markNewDDL/markChangeDDL/markDeprecatedDDL
   */
  async compareFromStorage(
    srcEnv: string,
    destEnv: string,
    srcDbName: string,
    destDbName: string,
    ddlType: string,
    specificName?: string,
    srcDialect: string = 'mysql',
    destDialect: string = 'mysql',
    strictColumnOrder: boolean = false,
  ): Promise<any[]> {
    const storageType = ddlType.toUpperCase(); // 'TABLES', 'PROCEDURES', etc.

    // Load DDL lists from storage (like legacy loadDDLContent)
    const srcObjects: any[] = await this.storageService.getDDLObjects(srcEnv, srcDbName, storageType);
    const destObjects: any[] = await this.storageService.getDDLObjects(destEnv, destDbName, storageType);

    if (srcObjects.length === 0 && destObjects.length === 0) {
      this.logger.warn(`[Compare] No exported DDLs for ${storageType}. Run export first.`);
      return [];
    }

    // Build name → content maps (like legacy loadDDLContent)
    const srcMap = new Map<string, string>();
    for (const obj of srcObjects) srcMap.set(obj.name, obj.content || '');
    const destMap = new Map<string, string>();
    for (const obj of destObjects) destMap.set(obj.name, obj.name === 'OTE_DATA' ? '' : obj.content || ''); // Mock OTE handling

    // Filter to specific name if provided
    const srcNames = specificName ? [specificName].filter(n => srcMap.has(n)) : Array.from(srcMap.keys());
    const destNames = specificName ? [specificName].filter(n => destMap.has(n)) : Array.from(destMap.keys());
    const allNames = new Set([...srcNames, ...destNames]);

    const results: any[] = [];
    const singularType = storageType.replace(/S$/, ''); // TABLES → TABLE

    for (const name of allNames) {
      if (this.isSkipObject(name)) continue;

      let srcDDL = srcMap.get(name) || '';
      let destDDL = destMap.get(name) || '';

      // OTE Prefix Detection (Rule #1 parity)
      const isOTE = name.startsWith('OTE_') || srcDDL.includes('OTE_') || destDDL.includes('OTE_');

      // Apply domain normalization (Rule #1 parity)
      srcDDL = this._applyNormalization(srcDDL, destEnv);
      destDDL = this._applyNormalization(destDDL, destEnv);

      let status: string;
      let alterStatements: string[] = [];
      let diffSummary: string | null = null;

      if (srcDDL && !destDDL) {
        // NEW — exists in source, missing in target
        status = 'missing_in_target';
        alterStatements = [srcDDL];
        diffSummary = `[NEW] ${singularType} ${name}`;
      } else if (!srcDDL && destDDL) {
        // DEPRECATED — missing in source
        status = 'missing_in_source';
        alterStatements = [`DROP ${singularType} IF EXISTS \`${name}\`;`];
        diffSummary = `[DEPRECATED] ${singularType} ${name}`;
      } else {
        // BOTH EXIST — check for real changes
        const srcObj = srcObjects.find(o => o.name === name);
        const destObj = destObjects.find(o => o.name === name);
        let metaChanged = false;
        if (srcObj && destObj) {
          if (srcObj.schema_charset !== destObj.schema_charset ||
              srcObj.schema_collation !== destObj.schema_collation ||
              srcObj.ddl_charset !== destObj.ddl_charset ||
              srcObj.ddl_collation !== destObj.ddl_collation) {
            metaChanged = true;
          }
        }

        if (storageType === 'TABLES') {
          // For tables, always run the authoritative AST diff with proper dialects.
          // No string-gate here — compareTables has its own fast path for identical DDLs.
          const tableDiff = this.compareTables(srcDDL, destDDL, srcDialect, destDialect, strictColumnOrder);
          if (tableDiff.hasChanges || metaChanged) {
            status = 'different';
            alterStatements = this.getMigrator(destDialect).generateTableAlterSQL(tableDiff);
            const colCount = tableDiff.operations.filter(op => op.target === 'COLUMN').length;
            const idxCount = tableDiff.operations.filter(op => op.target === 'INDEX').length;
            diffSummary = `[UPDATED] ${name}: col=${colCount}, idx=${idxCount}`;
            if (metaChanged && alterStatements.length === 0) {
              diffSummary = `[UPDATED] ${name} (metadata changed)`;
            }
          } else {
            status = 'equal';
          }
        } else {
          // For routines/triggers: use string gate as fast pre-filter, then precise compare.
          const hasChange = metaChanged || this._hasRealChange(srcDDL, destDDL, storageType, strictColumnOrder);
          if (hasChange) {
            const objDiff = (storageType === 'TRIGGERS')
              ? this.compareTriggers(name, srcDDL, destDDL)
              : this.compareGenericDDL(singularType as any, name, srcDDL, destDDL);

            if (objDiff) {
              status = 'different';
              alterStatements = this.getMigrator(destDialect).generateObjectSQL(objDiff);
              diffSummary = `[UPDATED] ${name}`;
            } else {
              // String gate fired but precise normalization sees no diff — trust the
              // precise result (DEFINER / whitespace-only diff, or idempotency of patterns).
              status = 'equal';
            }
          } else {
            status = 'equal';
          }
        }
      }

      if (isOTE && status !== 'equal') {
        diffSummary = `[OTE] ${diffSummary || name}`;
      }

      if (status !== 'skip') {
        const result = {
          name, status,
          type: storageType,
          ddl: alterStatements,
          alterStatements,
          diffSummary,
          diff: { source: srcDDL || null, target: destDDL || null },
        };
        results.push(result);

        // Save comparison to storage (like legacy _saveComparison)
        await this.storageService.saveComparison({
          id: require('crypto').randomUUID(),
          source_env: srcEnv,
          target_env: destEnv,
          database_name: srcDbName,
          ddl_type: storageType,
          ddl_name: name,
          status: status,
          alter_statements: alterStatements.length ? JSON.stringify(alterStatements) : '',
        });
      }
    }

    // Summary log (Parity with legacy reportDLLChange summary)
    const counts = {
      new: results.filter(r => r.status === 'missing_in_target').length,
      updated: results.filter(r => r.status === 'different').length,
      deprecated: results.filter(r => r.status === 'missing_in_source').length,
      equal: results.filter(r => r.status === 'equal').length,
    };

    console.log(`\n📊 [${storageType}] Comparison Summary (${srcEnv} -> ${destEnv})`);
    console.table([
      { Status: 'NEW (Missing in Target)', Count: counts.new },
      { Status: 'UPDATED (Different Content)', Count: counts.updated },
      { Status: 'DEPRECATED (Missing in Source)', Count: counts.deprecated },
      { Status: 'EQUAL (No Change)', Count: counts.equal },
    ]);

    return results;
  }

  /**
   * Apply domain normalization patterns to DDL content.
   * Legacy: _applyNormalization
   */
  private _applyNormalization(content: string, env?: string): string {
    if (!content) return '';
    const norms = this.configService.getDomainNormalization(env);
    let result: any = content;
    for (const norm of norms) {
      // Use a more robust check than instanceof RegExp for IPC compatibility
      const pattern = norm?.pattern;
      if (pattern && (pattern instanceof RegExp || typeof pattern.test === 'function')) {
        const replacement = norm.replacement || '';
        if (typeof result === 'string') {
          result = result.replace(pattern, replacement);
        }
      }
    }
    return String(result || '');
  }

  private _unescapeHtml(s: string): string {
    if (!s) return '';
    return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  }

  /**
   * Translate a single parsed column definition from srcDialect to destDialect.
   * Wraps DialectTranslatorService.translateColumnDefinition with graceful fallback.
   */
  private _translateColumnDef(
    parsedCol: any,
    srcDialect: string,
    destDialect: string,
  ): { definition: string; warnings: string[] } {
    try {
      return this.translator.translateColumnDefinition(parsedCol, srcDialect, destDialect);
    } catch (err) {
      this.logger.warn(`[Translator] Failed to translate column "${parsedCol?.name}": ${(err as Error).message}`);
      return { definition: parsedCol?.rawDefinition || '', warnings: [] };
    }
  }

  /**
   * Literal Parity Methods for LEGACY_PARITY_MAP.md
   */

  async reportDLLChange(srcEnv: string, type: string, destEnv: string, specificName?: string) {
    const srcConn = this.configService.getConnection(srcEnv);
    const destConn = this.configService.getConnection(destEnv);
    return this.compareFromStorage(
      srcEnv,
      destEnv,
      srcConn?.config?.database || 'default',
      destConn?.config?.database || 'default',
      type,
      specificName,
    );
  }

  async reportTriggerChange(srcEnv: string, destEnv: string, specificName?: string) {
    const srcConn = this.configService.getConnection(srcEnv);
    const destConn = this.configService.getConnection(destEnv);
    return this.handleTriggerComparison(
      srcEnv,
      destEnv,
      srcConn?.config?.database || 'default',
      destConn?.config?.database || 'default',
      specificName,
    );
  }

  async loadDDLContent(srcEnv: string, destEnv: string, type: string, name?: string) {
    const srcConn = this.configService.getConnection(srcEnv);
    const destConn = this.configService.getConnection(destEnv);
    const srcLines = await this.storageService.getDDLObjects(srcEnv, srcConn?.config?.database || 'default', type);
    const destLines = await this.storageService.getDDLObjects(destEnv, destConn?.config?.database || 'default', type);
    return {
      srcLines: name ? srcLines.filter((l: any) => l.name === name) : srcLines,
      destLines: name ? destLines.filter((l: any) => l.name === name) : destLines,
    };
  }

  async _getDDLContent(env: string, type: string, name: string) {
    const conn = this.configService.getConnection(env);
    return this.storageService.getDDL(env, conn?.config?.database || 'default', type, name);
  }

  async checkDiffAndGenAlter(tableName: string, env: string) {
    // Legacy: compares storage vs storage for a single table
    const srcEnv = this.configService.getSourceEnv() || 'local';
    const conn = this.configService.getConnection(env);
    const db = conn?.config?.database || 'default';
    const results = await this.compareFromStorage(srcEnv, env, db, db, this.TABLES, tableName);
    return results[0]?.ddl || [];
  }

  async findDDLChanged2Migrate(srcEnv: string, type: string, destEnv: string) {
    const results = await this.reportDLLChange(srcEnv, type, destEnv);
    return results.filter((r) => r.status === 'different' || r.status === 'missing_in_target');
  }

  private _processUpdatedLines(results: any[]): any[] {
    return results.filter((r) => r.status === 'different');
  }

  private _processEqualLines(results: any[]): any[] {
    return results.filter((r) => r.status === 'equal');
  }

  /**
   * Check if an object should be skipped (system tables, etc.)
   * Legacy: isNotMigrateCondition
   */
  /**
   * Specialized trigger comparison (Structural + content)
   * Legacy: handleTriggerComparison
   */
  async handleTriggerComparison(
    srcEnv: string,
    destEnv: string,
    srcDbName: string,
    destDbName: string,
    specificName?: string,
  ): Promise<any[]> {
    const srcObjects = await this.storageService.getDDLObjects(srcEnv, srcDbName, this.TRIGGERS);
    const destObjects = await this.storageService.getDDLObjects(destEnv, destDbName, this.TRIGGERS);

    const srcTriggers = await this.parseTriggerList(srcObjects);
    const destTriggers = await this.parseTriggerList(destObjects);

    const triggerChanges = this.compareTriggerLists(srcTriggers, destTriggers);

    if (triggerChanges.length > 0) {
      this.logger.warn(`[Compare] Found ${triggerChanges.length} trigger structural changes/duplicates`);
    }

    return triggerChanges;
  }

  private async parseTriggerList(objects: any[]): Promise<any[]> {
    const list: any[] = [];
    for (const obj of objects) {
      const parsed = this.parser.parseTrigger(obj.content || '');
      if (parsed) list.push(parsed);
    }
    return list;
  }

  private compareTriggerLists(srcTriggers: any[], destTriggers: any[]): any[] {
    const triggerChanges: any[] = [];
    const duplicateWarnings: any[] = [];

    const srcDuplicates = this.findDuplicateTriggers(srcTriggers);
    if (srcDuplicates.length > 0)
      duplicateWarnings.push({ type: 'SOURCE', duplicates: srcDuplicates });

    const destDuplicates = this.findDuplicateTriggers(destTriggers);
    if (destDuplicates.length > 0)
      duplicateWarnings.push({ type: 'DESTINATION', duplicates: destDuplicates });

    for (const srcTrigger of srcTriggers) {
      const destTrigger = destTriggers.find((t) => t.triggerName === srcTrigger.triggerName);
      if (destTrigger) {
        const diff = this.compareTriggers(srcTrigger.triggerName, srcTrigger.definition, destTrigger.definition);
        if (diff) {
          triggerChanges.push({ triggerName: srcTrigger.triggerName, diff });
        }
      }
    }

    if (duplicateWarnings.length > 0) {
      this.logDuplicateTriggerWarnings(duplicateWarnings);
    }

    return triggerChanges;
  }

  private findDuplicateTriggers(triggers: any[]): any[] {
    const duplicates: any[] = [];
    const groups: Record<string, any[]> = {};

    for (const trigger of triggers) {
      const key = `${trigger.tableName}_${trigger.event}_${trigger.timing}`;
      if (!groups[key]) groups[key] = [];
      groups[key].push(trigger);
    }

    for (const [key, list] of Object.entries(groups)) {
      if (list.length > 1) {
        const [tableName, event, timing] = key.split('_');
        duplicates.push({
          tableName,
          event,
          timing,
          triggers: list.map((t) => t.triggerName),
          count: list.length,
        });
      }
    }
    return duplicates;
  }

  private logDuplicateTriggerWarnings(warnings: any[]) {
    for (const warning of warnings) {
      this.logger.warn(`⚠️ DUPLICATE TRIGGERS in ${warning.type}:`);
      for (const d of warning.duplicates) {
        this.logger.warn(`  Table: ${d.tableName}, Event: ${d.timing} ${d.event}, Found: ${d.triggers.join(', ')}`);
      }
    }
  }

  /**
   * Log word-level diff (Parity with legacy logDiff)
   */
  logDiff(src: string, dest: string) {
    this.logger.info('--- DIFF START ---');
    this.logger.info(`Source: ${src.substring(0, 100)}...`);
    this.logger.info(`Target: ${dest.substring(0, 100)}...`);
    // In a real terminal we'd use 'diff' or a library. For now, basic logging.
    this.logger.info('--- DIFF END ---');
  }

  private _logDetailedDiff(srcEnv: string, destEnv: string, type: string, name: string, src: string, dest: string) {
    this.logger.info(`Detailed Diff for ${type} "${name}" (${srcEnv} -> ${destEnv}):`);
    this.logDiff(src, dest);
  }

  /**
   * String-based pre-filter for routine/trigger DDL changes.
   * Tables are compared directly via compareTables() in compareFromStorage — no gate needed.
   */
  private _hasRealChange(src: string, dest: string, _type: string, _strictColumnOrder: boolean = false): boolean {
    const cleanRoutine = (text: string) => {
      let cleaned = this._unescapeHtml(text);
      cleaned = this._applyNormalization(cleaned);
      return this.parser.normalizeRoutineDDL(cleaned);
    };

    return cleanRoutine(src) !== cleanRoutine(dest);
  }

  /**
   * Compare two arbitrary DDL strings
   */
  async compareArbitraryDDL(srcDDL: string, destDDL: string, type?: string): Promise<any> {
    const detectedType = type || this.parser.detectObjectType(srcDDL);
    const storageType = (detectedType === 'TABLE' ? 'TABLES' :
      (detectedType === 'UNKNOWN' ? 'SQL' : detectedType + 'S')) as any;

    if (detectedType === 'TABLE') {
      const tableDiff = this.compareTables(srcDDL, destDDL);
      // Handle arbitrary table generation properly
      const alterStatements = tableDiff.hasChanges ? this.getMigrator('mysql').generateTableAlterSQL(tableDiff) : [];
      if (!tableDiff.hasChanges && srcDDL.trim() !== destDDL.trim()) {
        alterStatements.push(srcDDL);
      } else if (tableDiff.hasChanges && alterStatements.length === 0) {
        alterStatements.push(srcDDL);
      }

      return {
        name: tableDiff.tableName || 'arbitrary',
        status: tableDiff.hasChanges ? 'different' : (srcDDL.trim() !== destDDL.trim() ? 'different' : 'equal'),
        type: 'TABLES',
        alterStatements,
        diff: { source: srcDDL, target: destDDL }
      };
    }

    const diff = (detectedType === 'TRIGGER')
      ? this.compareTriggers('arbitrary', srcDDL, destDDL)
      : this.compareGenericDDL(detectedType as any, 'arbitrary', srcDDL, destDDL);

    const isDifferent = diff !== null || (srcDDL.trim() !== destDDL.trim() && detectedType === 'UNKNOWN');

    const result = {
      name: diff ? diff.name : 'arbitrary',
      status: isDifferent ? 'different' : (srcDDL && destDDL ? 'equal' : (!srcDDL && !destDDL ? 'missing' : (srcDDL ? 'missing_in_target' : 'missing_in_source'))),
      type: storageType,
      ddl: diff ? this.getMigrator('mysql').generateObjectSQL(diff) : (isDifferent ? [srcDDL] : []),
      alterStatements: diff ? this.getMigrator('mysql').generateObjectSQL(diff) : (isDifferent ? [srcDDL] : []),
      diff: { source: srcDDL || null, target: destDDL || null }
    };
    return result;
  }

  /**
   * Compare two specific objects from storage, possibly with different names/envs
   */
  async compareCustomSelection(
    src: { env: string; db: string; type: string; name: string },
    dest: { env: string; db: string; type: string; name: string }
  ): Promise<any> {
    const srcDDL = await this.storageService.getDDL(src.env, src.db, src.type, src.name);
    const destDDL = await this.storageService.getDDL(dest.env, dest.db, dest.type, dest.name);

    const result = await this.compareArbitraryDDL(srcDDL, destDDL, src.type.replace(/S$/, ''));

    // Override name to be more descriptive for custom selection
    result.name = `${src.name} vs ${dest.name}`;
    return result;
  }

  /**
   * Report table structure changes (Legacy parity)
   */
  async reportTableStructureChange(envName: string, tables: string[], specificName?: string) {
    // This in legacy generates the alter-columns.list and alter-indexes.list
    // In Framework, we return this as part of the compare result.
    this.logger.info(`Reporting structure changes for ${envName}...`);
  }

  /**
   * setupMigrationFolder (Legacy parity)
   */
  setupMigrationFolder(srcEnv: string, destEnv: string, dbName: string): string {
    const folder = `map-migrate/${srcEnv}-to-${destEnv}/${dbName}`;
    if (!fs.existsSync(folder)) {
      fs.mkdirSync(folder, { recursive: true });
    }
    return folder;
  }

  private isSkipObject(name: string): boolean {
    const skipList = ['information_schema', 'performance_schema', 'mysql', 'sys'];
    const lowerName = name.toLowerCase();
    
    if (skipList.includes(lowerName)) return true;

    // Check custom exclusion regex from config
    const condition = this.configService.getIsNotMigrateCondition();
    if (condition) {
      try {
        const regex = new RegExp(condition, 'i');
        if (regex.test(name)) {
          this.logger.info(`Skipping object by custom rule: ${name}`);
          return true;
        }
      } catch (err) {
        this.logger.error(`Invalid isNotMigrateCondition regex: ${condition}`);
      }
    }

    return false;
  }
}
import * as fs from 'fs';
