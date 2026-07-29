import { ParserService } from './parser.service';
import { ParsedColumn } from './interfaces/parsed-table.interface';

/** Result of translating a single column definition to a target dialect */
export interface TranslatedColumnDef {
  /** Column definition text in dest dialect (no column name prefix) */
  definition: string;
  /** Human-readable warnings (UNSIGNED range loss, ENUM fallback, etc.) */
  warnings: string[];
}

/** Result of translating a trigger/procedure body */
export interface TranslatedBody {
  translated: string;
  requiresManualReview: boolean;
  warnings: string[];
}

export class DialectTranslatorService {
  constructor(private readonly parser: ParserService = new ParserService()) {}

  /**
   * Translate DDL from source dialect to target dialect
   */
  translateTable(sourceDDL: string, fromDialect: string = 'mysql', toDialect: string = 'postgres'): string {
    if (!sourceDDL) return '';
    
    const parsed = this.parser.parseTableDetailed(sourceDDL, fromDialect);
    if (!parsed) {
      throw new Error(`Failed to parse source DDL for translation.`);
    }

    const targetDialect = toDialect.toLowerCase();
    if (targetDialect === 'postgres' || targetDialect === 'postgresql') {
      return this.toPostgres(parsed);
    } else if (targetDialect === 'sqlite') {
      return this.toSqlite(parsed);
    } else if (['mssql', 'sqlserver', 'oracle', 'mariadb', 'snowflake', 'clickhouse'].includes(targetDialect)) {
      throw new Error(`Dialect translation to target "${toDialect}" is under development (Coming Soon).`);
    }

    throw new Error(`Unsupported target dialect: "${toDialect}"`);
  }

  /**
   * Translate a single parsed column to the target dialect.
   * Returns the column type/constraints portion (without the column name).
   * Used by ComparatorService when generating ADD/MODIFY COLUMN definitions
   * for cross-engine migrations.
   */
  translateColumnDefinition(
    parsedCol: ParsedColumn,
    srcDialect: string,
    destDialect: string,
  ): TranslatedColumnDef {
    const warnings: string[] = [];
    const src = srcDialect.toLowerCase();
    const dest = destDialect.toLowerCase();

    if (src === dest) {
      // No translation needed — return rawDefinition as-is
      return { definition: parsedCol.rawDefinition || '', warnings };
    }

    const isToPostgres = dest === 'postgres' || dest === 'postgresql';
    const isToMySQL = dest === 'mysql' || dest === 'mariadb';

    if (isToPostgres) {
      return this._colToPostgres(parsedCol, warnings);
    } else if (isToMySQL) {
      return this._colToMySQL(parsedCol, warnings);
    }

    // Unsupported target — return source definition with a warning
    warnings.push(`Unsupported target dialect "${destDialect}" — column definition kept as source dialect text.`);
    return { definition: parsedCol.rawDefinition || '', warnings };
  }

  /**
   * Best-effort translation of a trigger/procedure body from one dialect to another.
   * Simple cases: translate common function equivalents.
   * Complex cases (cursors, DECLARE, nested BEGIN/END, session vars): 
   *   set requiresManualReview = true and return scaffold.
   */
  translateTriggerBody(
    body: string,
    fromDialect: string,
    toDialect: string,
  ): TranslatedBody {
    const warnings: string[] = [];
    const from = fromDialect.toLowerCase();
    const to = toDialect.toLowerCase();

    if (from === to) {
      return { translated: body, requiresManualReview: false, warnings };
    }

    const isFromMySQL = from === 'mysql' || from === 'mariadb';
    const isToPostgres = to === 'postgres' || to === 'postgresql';

    if (isFromMySQL && isToPostgres) {
      return this._mysqlBodyToPostgres(body, warnings);
    }

    // Unsupported direction — scaffold only
    warnings.push(`Trigger body translation from "${fromDialect}" to "${toDialect}" is not supported. Manual porting required.`);
    return {
      translated: this._scaffold(body, `Translation from "${fromDialect}" to "${toDialect}" not supported`),
      requiresManualReview: true,
      warnings,
    };
  }

  // ═══════════════════════════════════════════════════════════════════
  // PRIVATE: Column translation
  // ═══════════════════════════════════════════════════════════════════

  private _colToPostgres(col: ParsedColumn, warnings: string[]): TranslatedColumnDef {
    const pgType = this.mapTypeToPostgres(col.dataType, !!col.autoIncrement);
    const parts: string[] = [pgType];

    // UNSIGNED warning — Postgres has no UNSIGNED; range is silently larger
    if (col.unsigned) {
      warnings.push(
        `Column "${col.name}": MySQL UNSIGNED dropped (no Postgres equivalent). ` +
        `Consider adding CHECK ("${col.name}" >= 0) manually to preserve range semantics.`,
      );
    }

    // ENUM fallback warning
    const upperType = (col.dataType || '').toUpperCase();
    if (upperType.startsWith('ENUM') || upperType.startsWith('SET')) {
      warnings.push(
        `Column "${col.name}": MySQL ${upperType} mapped to VARCHAR(255) with CHECK constraint. ` +
        `Consider using a native Postgres enum type or a lookup table instead.`,
      );
    }

    // Nullability — not added for SERIAL types (they handle their own constraints)
    if (!pgType.toUpperCase().includes('SERIAL')) {
      if (!col.nullable) parts.push('NOT NULL');
      if (col.defaultValue !== null && col.defaultValue !== undefined) {
        parts.push(`DEFAULT ${this.mapDefaultValueToPostgres(String(col.defaultValue), pgType)}`);
      }
    } else {
      // SERIAL columns: keep NOT NULL (SERIAL is implicitly NOT NULL in PG)
      if (!col.nullable) parts.push('NOT NULL');
    }

    return { definition: parts.join(' '), warnings };
  }

  private _colToMySQL(col: ParsedColumn, warnings: string[]): TranslatedColumnDef {
    const mysqlType = this.mapTypeToMySQL(col.dataType, !!col.autoIncrement);
    const parts: string[] = [mysqlType];

    if (!col.nullable) parts.push('NOT NULL');

    if (col.autoIncrement) {
      parts.push('AUTO_INCREMENT');
    } else if (col.defaultValue !== null && col.defaultValue !== undefined) {
      parts.push(`DEFAULT ${this._mapDefaultValueToMySQL(String(col.defaultValue), mysqlType)}`);
    }

    if (col.comment) {
      parts.push(`COMMENT '${String(col.comment).replace(/'/g, "''")}'`);
    }

    return { definition: parts.join(' '), warnings };
  }

  // ═══════════════════════════════════════════════════════════════════
  // PRIVATE: Trigger body translation (MySQL → Postgres)
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Heuristics to detect whether a MySQL trigger body is too complex
   * to be reliably auto-translated. Any of these patterns → requiresManualReview.
   */
  private _isComplexMysqlBody(body: string): { complex: boolean; reasons: string[] } {
    const reasons: string[] = [];

    // Multiple BEGIN...END blocks (nested)
    const beginCount = (body.match(/\bBEGIN\b/gi) || []).length;
    if (beginCount > 1) reasons.push('nested BEGIN...END blocks');

    // DECLARE (cursors or variables)
    if (/\bDECLARE\b/i.test(body)) reasons.push('DECLARE statements (variables/cursors)');

    // Session variables (@var)
    if (/@[a-zA-Z_][a-zA-Z0-9_]*/i.test(body)) reasons.push('session variables (@var)');

    // DELIMITER keyword (raw dump artifact)
    if (/\bDELIMITER\b/i.test(body)) reasons.push('DELIMITER keyword');

    // MySQL error handling
    if (/\b(SIGNAL|RESIGNAL|GET DIAGNOSTICS)\b/i.test(body)) {
      reasons.push('MySQL error handling (SIGNAL/RESIGNAL/GET DIAGNOSTICS)');
    }

    // Complex IF with multiple branches
    const ifCount = (body.match(/\bIF\s*\(/gi) || []).length;
    if (ifCount > 2) reasons.push('multiple IF() calls (may need CASE WHEN)');

    // CALL to stored procedures
    if (/\bCALL\b/i.test(body)) reasons.push('CALL to stored procedure');

    return { complex: reasons.length > 0, reasons };
  }

  private _mysqlBodyToPostgres(body: string, warnings: string[]): TranslatedBody {
    const { complex, reasons } = this._isComplexMysqlBody(body);

    if (complex) {
      warnings.push(...reasons.map(r => `Trigger body requires manual review: ${r}`));
      return {
        translated: this._scaffold(body, 'Complex MySQL trigger body — auto-translation skipped:\n-- ' + reasons.join('\n-- ')),
        requiresManualReview: true,
        warnings,
      };
    }

    // Simple body — attempt best-effort translation
    let translated = body;

    // Function mappings: MySQL → Postgres equivalents
    translated = this._translateMysqlFunctions(translated, warnings);

    // Identifier quoting: backticks → double-quotes
    translated = translated.replace(/`([^`]+)`/g, '"$1"');

    // OLD/NEW record references stay the same (Postgres triggers also use OLD/NEW)

    // Remove MySQL-specific DELIMITER artifacts
    translated = translated.replace(/^\s*DELIMITER\s+\S+\s*/gim, '');

    return { translated, requiresManualReview: false, warnings };
  }

  private _translateMysqlFunctions(body: string, warnings: string[]): string {
    let result = body;

    // IFNULL(a, b) → COALESCE(a, b)
    result = result.replace(/\bIFNULL\s*\(/gi, 'COALESCE(');

    // ISNULL(a) → (a IS NULL)
    result = result.replace(/\bISNULL\s*\(([^)]+)\)/gi, '($1 IS NULL)');

    // IF(cond, a, b) → CASE WHEN cond THEN a ELSE b END
    // Simple single-level IF only (complex IFs caught by heuristic above)
    result = result.replace(/\bIF\s*\(([^,]+),\s*([^,]+),\s*([^)]+)\)/gi,
      (_, cond, a, b) => `CASE WHEN ${cond.trim()} THEN ${a.trim()} ELSE ${b.trim()} END`);

    // NOW() stays NOW() — both MySQL and Postgres support it

    // UNIX_TIMESTAMP() → EXTRACT(EPOCH FROM ...)
    if (/\bUNIX_TIMESTAMP\s*\(/i.test(result)) {
      result = result.replace(/\bUNIX_TIMESTAMP\s*\(([^)]*)\)/gi,
        (_, arg) => arg.trim() ? `EXTRACT(EPOCH FROM ${arg.trim()})` : `EXTRACT(EPOCH FROM NOW())`);
      warnings.push('UNIX_TIMESTAMP() translated to EXTRACT(EPOCH FROM ...) — verify precision if needed.');
    }

    // DATE_FORMAT(expr, fmt) → TO_CHAR(expr, fmt) — format strings differ!
    if (/\bDATE_FORMAT\s*\(/i.test(result)) {
      result = result.replace(/\bDATE_FORMAT\s*\(/gi, 'TO_CHAR(');
      warnings.push(
        'DATE_FORMAT() translated to TO_CHAR() — MySQL format strings (e.g. %Y-%m-%d) differ from ' +
        'Postgres format strings (YYYY-MM-DD). Review format arguments manually.',
      );
    }

    // GROUP_CONCAT(...) → STRING_AGG(... , ',')
    if (/\bGROUP_CONCAT\s*\(/i.test(result)) {
      result = result.replace(/\bGROUP_CONCAT\s*\(([^)]+)\)/gi,
        (_, args) => `STRING_AGG(${args.trim()}, ',')`);
      warnings.push('GROUP_CONCAT() translated to STRING_AGG() — verify separator and ORDER BY if used.');
    }

    // CONCAT_WS(sep, ...) stays CONCAT_WS — Postgres supports it since v9

    return result;
  }

  private _scaffold(originalBody: string, reason: string): string {
    const lines = originalBody.split('\n').map(l => `-- ${l}`).join('\n');
    return (
      `-- ⚠️  REQUIRES MANUAL REVIEW\n` +
      `-- ${reason}\n` +
      `-- Original body (commented out — do NOT apply as-is):\n` +
      lines
    );
  }

  // ═══════════════════════════════════════════════════════════════════
  // PRIVATE: Table-level builders (used by translateTable())
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Compile parsed table representation into PostgreSQL syntax
   */
  private toPostgres(parsed: any): string {
    const lines: string[] = [];
    const tableName = parsed.tableName;
    const postTableStatements: string[] = [];

    // Header
    lines.push(`CREATE TABLE "${tableName}" (`);

    const definitions: string[] = [];

    // Columns
    for (const col of parsed.columns) {
      const upperType = col.type.toUpperCase();
      const isEnum = upperType.startsWith('ENUM') || (col.definition && col.definition.toUpperCase().startsWith('ENUM'));
      const isSet = upperType.startsWith('SET') || (col.definition && col.definition.toUpperCase().startsWith('SET'));

      let pgType = this.mapTypeToPostgres(col.type, col.autoIncrement);
      if (isEnum || isSet) pgType = 'VARCHAR(255)';

      let colDef = `  "${col.name}" ${pgType}`;

      // Default & Nullability
      if (!pgType.includes('SERIAL')) {
        if (col.notNull) {
          colDef += ' NOT NULL';
        }
        if (col.default !== null && col.default !== undefined) {
          colDef += ` DEFAULT ${this.mapDefaultValueToPostgres(col.default, pgType)}`;
        }
      } else {
        if (col.notNull) {
          colDef += ' NOT NULL';
        }
      }

      // Check Constraint for ENUM/SET fallback
      if (isEnum || isSet) {
        const defStr = col.definition || '';
        const match = defStr.match(/\(([^)]+)\)/);
        if (match) {
          const values = match[1];
          colDef += ` CHECK ("${col.name}" IN (${values}))`;
        }
      }

      definitions.push(colDef);
    }

    // Primary Key
    const pkCols = parsed.columns.filter((c: any) => c.pk).map((c: any) => `"${c.name}"`);
    if (pkCols.length > 0) {
      definitions.push(`  CONSTRAINT "${tableName}_pkey" PRIMARY KEY (${pkCols.join(', ')})`);
    }

    // Foreign Keys
    if (Array.isArray(parsed.foreignKeys)) {
      for (const fk of parsed.foreignKeys) {
        const name = fk.name || `${tableName}_${fk.columns[0]}_fkey`;
        const localCols = fk.columns.map((c: string) => `"${c}"`).join(', ');
        const refCols = fk.referencedColumns.map((c: string) => `"${c}"`).join(', ');
        let fkDef = `  CONSTRAINT "${name}" FOREIGN KEY (${localCols}) REFERENCES "${fk.referencedTable}" (${refCols})`;
        if (fk.onDelete) fkDef += ` ON DELETE ${fk.onDelete.toUpperCase()}`;
        if (fk.onUpdate) fkDef += ` ON UPDATE ${fk.onUpdate.toUpperCase()}`;
        definitions.push(fkDef);
      }
    }

    lines.push(definitions.join(',\n'));
    lines.push(');');

    // Separate CREATE INDEX statements (PostgreSQL standard)
    if (Array.isArray(parsed.indexes)) {
      for (const idx of parsed.indexes) {
        if (idx.type === 'PRIMARY') continue;

        const idxName = idx.name || `${tableName}_${idx.columns.join('_')}_idx`;
        const isUnique = idx.type === 'UNIQUE';
        const cols = idx.columns.map((c: string) => `"${c}"`).join(', ');
        
        const uniqueKeyword = isUnique ? 'UNIQUE ' : '';
        postTableStatements.push(`CREATE ${uniqueKeyword}INDEX "${idxName}" ON "${tableName}" (${cols});`);
      }
    }

    // Comments translation (PostgreSQL standard uses separate COMMENT ON statements)
    for (const col of parsed.columns) {
      if (col.comment) {
        const escapedComment = col.comment.replace(/'/g, "''");
        postTableStatements.push(`COMMENT ON COLUMN "${tableName}"."${col.name}" IS '${escapedComment}';`);
      }
    }

    let result = lines.join('\n');
    if (postTableStatements.length > 0) {
      result += '\n\n' + postTableStatements.join('\n');
    }

    return result;
  }

  /**
   * Compile parsed table representation into SQLite syntax
   */
  private toSqlite(parsed: any): string {
    const lines: string[] = [];
    const tableName = parsed.tableName;
    lines.push(`CREATE TABLE "${tableName}" (`);

    const definitions: string[] = [];

    // Columns
    for (const col of parsed.columns) {
      let sqliteType = this.mapTypeToSqlite(col.type, col.autoIncrement);
      let colDef = `  "${col.name}" ${sqliteType}`;

      if (col.pk && col.autoIncrement) {
        colDef += ' PRIMARY KEY AUTOINCREMENT';
      } else {
        if (col.notNull) colDef += ' NOT NULL';
        if (col.default !== null && col.default !== undefined) {
          colDef += ` DEFAULT ${col.default}`;
        }
      }

      definitions.push(colDef);
    }

    // PK Constraint if not autoIncrement PK
    const pkCols = parsed.columns.filter((c: any) => c.pk);
    const hasAutoPk = pkCols.some((c: any) => c.autoIncrement);
    if (pkCols.length > 0 && !hasAutoPk) {
      const pkNames = pkCols.map((c: any) => `"${c.name}"`).join(', ');
      definitions.push(`  PRIMARY KEY (${pkNames})`);
    }

    lines.push(definitions.join(',\n'));
    lines.push(');');

    return lines.join('\n');
  }

  // ═══════════════════════════════════════════════════════════════════
  // Type maps (public so ComparatorService can use them directly)
  // ═══════════════════════════════════════════════════════════════════

  mapTypeToPostgres(type: string, autoIncrement: boolean): string {
    const upper = type.toUpperCase().split('(')[0].trim();
    if (autoIncrement) {
      if (upper === 'BIGINT') return 'BIGSERIAL';
      return 'SERIAL';
    }

    const typeMap: Record<string, string> = {
      'TINYINT': 'BOOLEAN',
      'INT': 'INTEGER',
      'INTEGER': 'INTEGER',
      'BIGINT': 'BIGINT',
      'SMALLINT': 'SMALLINT',
      'MEDIUMINT': 'INTEGER',
      
      'VARCHAR': 'VARCHAR',
      'CHAR': 'CHAR',
      'TEXT': 'TEXT',
      'TINYTEXT': 'TEXT',
      'MEDIUMTEXT': 'TEXT',
      'LONGTEXT': 'TEXT',

      'DOUBLE': 'DOUBLE PRECISION',
      'FLOAT': 'REAL',
      'DECIMAL': 'NUMERIC',

      'DATETIME': 'TIMESTAMP WITHOUT TIME ZONE',
      'TIMESTAMP': 'TIMESTAMP WITH TIME ZONE',
      
      'BLOB': 'BYTEA',
      'LONGBLOB': 'BYTEA',
      'MEDIUMBLOB': 'BYTEA',
      'TINYBLOB': 'BYTEA',

      'JSON': 'JSONB',
    };

    let baseType = typeMap[upper] || upper;
    
    // Preserve length/scale if applicable
    const match = type.match(/\(([^)]+)\)/);
    if (match && !['TINYINT', 'INT', 'INTEGER', 'BIGINT', 'SMALLINT', 'MEDIUMINT', 'BLOB', 'JSON', 'TEXT', 'ENUM', 'SET'].includes(upper)) {
      baseType += `(${match[1]})`;
    }

    if (upper === 'ENUM' || upper === 'SET') {
      return 'VARCHAR(255)';
    }

    return baseType;
  }

  /**
   * Map Postgres types back to MySQL equivalents (Postgres → MySQL direction).
   */
  mapTypeToMySQL(type: string, autoIncrement: boolean): string {
    const upper = type.toUpperCase().split('(')[0].trim();

    if (autoIncrement) {
      if (upper === 'BIGINT' || upper === 'BIGSERIAL') return 'BIGINT';
      if (upper === 'SMALLINT' || upper === 'SMALLSERIAL') return 'SMALLINT';
      return 'INT';
    }

    const typeMap: Record<string, string> = {
      // Postgres verbose / alias → MySQL
      'CHARACTER VARYING': 'VARCHAR',
      'CHARACTER': 'CHAR',
      'BPCHAR': 'CHAR',
      'INTEGER': 'INT',
      'INT2': 'SMALLINT',
      'INT4': 'INT',
      'INT8': 'BIGINT',
      'BOOLEAN': 'TINYINT(1)',
      'BOOL': 'TINYINT(1)',
      'DOUBLE PRECISION': 'DOUBLE',
      'FLOAT4': 'FLOAT',
      'FLOAT8': 'DOUBLE',
      'REAL': 'FLOAT',
      'NUMERIC': 'DECIMAL',
      'TIMESTAMPTZ': 'DATETIME',
      'TIMESTAMP WITH TIME ZONE': 'DATETIME',
      'TIMESTAMP WITHOUT TIME ZONE': 'DATETIME',
      'JSONB': 'JSON',
      'BYTEA': 'LONGBLOB',
    };

    const mapped = typeMap[upper];
    if (mapped) return mapped;

    // Preserve length/scale for types that carry it
    const match = type.match(/\(([^)]+)\)/);
    if (match && !['BYTEA', 'JSONB', 'JSON', 'TEXT', 'BOOLEAN'].includes(upper)) {
      return `${upper}(${match[1]})`;
    }

    return upper;
  }

  private mapTypeToSqlite(type: string, autoIncrement: boolean): string {
    const upper = type.toUpperCase().split('(')[0].trim();
    if (autoIncrement) {
      return 'INTEGER'; // SQLite requirement for AUTOINCREMENT
    }

    const typeMap: Record<string, string> = {
      'TINYINT': 'INTEGER',
      'INT': 'INTEGER',
      'INTEGER': 'INTEGER',
      'BIGINT': 'INTEGER',
      'SMALLINT': 'INTEGER',
      'MEDIUMINT': 'INTEGER',
      
      'VARCHAR': 'TEXT',
      'CHAR': 'TEXT',
      'TEXT': 'TEXT',
      'LONGTEXT': 'TEXT',

      'DOUBLE': 'REAL',
      'FLOAT': 'REAL',
      'DECIMAL': 'NUMERIC',

      'DATETIME': 'TEXT',
      'TIMESTAMP': 'TEXT',
    };

    return typeMap[upper] || 'TEXT';
  }

  mapDefaultValueToPostgres(val: string, pgType: string): string {
    const upper = String(val).toUpperCase().trim();
    if (upper === 'NULL') {
      return 'NULL';
    }
    if (upper === 'CURRENT_TIMESTAMP' || upper === 'CURRENT_TIMESTAMP()' || upper === 'NOW()' || upper === 'NOW') {
      return 'CURRENT_TIMESTAMP';
    }
    if (upper === 'TRUE' || upper === 'FALSE') {
      return upper;
    }
    // MySQL bit literals
    if (/^b'0'$/i.test(val)) return 'FALSE';
    if (/^b'1'$/i.test(val)) return 'TRUE';

    if (val.startsWith("'") && val.endsWith("'")) {
      return val;
    }
    const upperPgType = pgType.toUpperCase();
    const isNumericType = ['INTEGER', 'BIGINT', 'SMALLINT', 'NUMERIC', 'REAL', 'DOUBLE PRECISION', 'SERIAL', 'BIGSERIAL'].some(t => upperPgType.includes(t));
    if (isNumericType) {
      if (!isNaN(Number(val))) {
        return val;
      }
    }
    const escaped = val.replace(/'/g, "''");
    return `'${escaped}'`;
  }

  private _mapDefaultValueToMySQL(val: string, mysqlType: string): string {
    const upper = String(val).toUpperCase().trim();
    if (upper === 'NULL') return 'NULL';
    if (upper === 'CURRENT_TIMESTAMP' || upper === 'NOW()' || upper === 'NOW') return 'CURRENT_TIMESTAMP';
    if (upper === 'TRUE') return '1';
    if (upper === 'FALSE') return '0';
    // Strip Postgres type cast
    const stripped = val.replace(/::[a-z_ ]+$/i, '').trim();
    if (stripped.startsWith("'") && stripped.endsWith("'")) return stripped;
    if (!isNaN(Number(stripped))) return stripped;
    return `'${stripped.replace(/'/g, "''")}'`;
  }
}
