export class SemanticMapper {
  /**
   * Normalize database types to a generic internal representation.
   * Both src and dest types are normalized to the same canonical form
   * so that equivalent types across dialects compare as equal.
   */
  static normalizeType(type: string, dialect?: string): string {
    if (!type) return 'UNKNOWN';
    const up = type.toUpperCase().split('(')[0].trim();

    // Mapping for generic types — covers both MySQL and Postgres aliases
    const typeMap: Record<string, string> = {
      // ── Integer family ──────────────────────────────────────────
      'TINYINT': 'BOOLEAN',     // MySQL TINYINT(1) semantic = Postgres BOOLEAN
      'SMALLINT': 'SMALLINT',
      'MEDIUMINT': 'INTEGER',   // MySQL-only, maps to INTEGER
      'INT': 'INTEGER',
      'INTEGER': 'INTEGER',
      'BIGINT': 'BIGINT',
      // Postgres serial / identity types (auto-increment wrapper)
      'SERIAL': 'INTEGER',
      'BIGSERIAL': 'BIGINT',
      'SMALLSERIAL': 'SMALLINT',
      // Postgres int aliases
      'INT2': 'SMALLINT',
      'INT4': 'INTEGER',
      'INT8': 'BIGINT',

      // ── Boolean ─────────────────────────────────────────────────
      'BOOLEAN': 'BOOLEAN',
      'BOOL': 'BOOLEAN',

      // ── String family ───────────────────────────────────────────
      'VARCHAR': 'STRING',
      'CHARACTER VARYING': 'STRING', // Postgres verbose form of VARCHAR
      'CHAR': 'STRING',
      'CHARACTER': 'STRING',         // Postgres verbose form of CHAR
      'BPCHAR': 'STRING',            // Postgres internal alias for blank-padded CHAR
      'TEXT': 'STRING',
      'TINYTEXT': 'STRING',
      'MEDIUMTEXT': 'STRING',
      'LONGTEXT': 'STRING',

      // ── Numeric family ──────────────────────────────────────────
      'DECIMAL': 'NUMBER',
      'NUMERIC': 'NUMBER',
      'FLOAT': 'NUMBER',
      'FLOAT4': 'NUMBER',            // Postgres alias for REAL
      'FLOAT8': 'NUMBER',            // Postgres alias for DOUBLE PRECISION
      'DOUBLE': 'NUMBER',
      'DOUBLE PRECISION': 'NUMBER',  // Postgres verbose form of DOUBLE
      'REAL': 'NUMBER',

      // ── Timestamp / date ────────────────────────────────────────
      'DATETIME': 'TIMESTAMP',
      'TIMESTAMP': 'TIMESTAMP',
      'TIMESTAMP WITH TIME ZONE': 'TIMESTAMP',
      'TIMESTAMP WITHOUT TIME ZONE': 'TIMESTAMP',
      'TIMESTAMPTZ': 'TIMESTAMP',    // Postgres shorthand with TZ
      'DATE': 'DATE',
      'TIME': 'TIME',
      'TIMETZ': 'TIME',

      // ── JSON ─────────────────────────────────────────────────────
      'JSON': 'JSON',
      'JSONB': 'JSON',               // Postgres binary JSON — semantic equivalent for compare

      // ── Binary ───────────────────────────────────────────────────
      'BLOB': 'BINARY',
      'TINYBLOB': 'BINARY',
      'MEDIUMBLOB': 'BINARY',
      'LONGBLOB': 'BINARY',
      'BYTEA': 'BINARY',             // Postgres binary type
      'VARBINARY': 'BINARY',

      // ── UUID ─────────────────────────────────────────────────────
      'UUID': 'UUID',
    };

    return typeMap[up] || up;
  }

  /**
   * Check if two column properties are semantically equal across engines
   */
  static arePropertiesEqual(prop: string, val1: any, val2: any, srcDialect: string, destDialect: string): boolean {
    const isNullOrEmpty = (v: any) => v === null || v === undefined || String(v).trim() === '' || String(v).toLowerCase() === 'null';

    if (prop === 'type') {
      if (srcDialect === destDialect) {
        const normType = (v: any) => {
          return String(isNullOrEmpty(v) ? '' : v)
            .toUpperCase()
            .replace(/\s+/g, ' ')
            .replace(/(TINYINT|SMALLINT|MEDIUMINT|INT|INTEGER|BIGINT)\(\d+\)/gi, '$1')
            .replace(/,\s*/g, ',')
            .trim();
        };
        return normType(val1) === normType(val2);
      }
      return this.normalizeType(val1, srcDialect) === this.normalizeType(val2, destDialect);
    }

    if (prop === 'collate') {
      const defaultCollations = ['latin1_swedish_ci', 'utf8mb4_0900_ai_ci'];
      const c1 = val1 ? String(val1).toLowerCase().trim() : null;
      const c2 = val2 ? String(val2).toLowerCase().trim() : null;
      if (!c1 && defaultCollations.includes(c2 || '')) return true;
      if (!c2 && defaultCollations.includes(c1 || '')) return true;
      return c1 === c2;
    }

    if (prop === 'autoIncrement') {
      // MySQL AUTO_INCREMENT is semantically equivalent to Postgres SERIAL / GENERATED AS IDENTITY
      return !!val1 === !!val2;
    }

    if (prop === 'default' || prop === 'defaultValue') {
      if (isNullOrEmpty(val1) && isNullOrEmpty(val2)) return true;
      if (isNullOrEmpty(val1) || isNullOrEmpty(val2)) return false;

      const normDefault = (v: any) => {
        let s = String(v).trim()
          .replace(/::[a-z_ ]+$/i, ''); // strip postgres type casts (e.g. '5'::integer)

        // MySQL bit literals: b'0' → FALSE, b'1' → TRUE
        // Must test before stripping quotes because the form is b'<value>'
        if (/^b'0'$/i.test(s)) return 'FALSE';
        if (/^b'1'$/i.test(s)) return 'TRUE';

        // Strip outer quotes after bit literal check
        s = s.replace(/^['\"`]|['\"`]$/g, '');

        // Postgres boolean text literals (normalize to canonical form)
        const sl = s.toLowerCase();
        if (sl === 'false' || sl === 'f' || sl === 'no' || sl === 'off') return 'FALSE';
        if (sl === 'true' || sl === 't' || sl === 'yes' || sl === 'on') return 'TRUE';

        if (s.toLowerCase().endsWith('()')) {
          s = s.slice(0, -2);
        }

        const upper = s.toUpperCase();
        if (upper === 'NOW' || upper === 'CURRENT_TIMESTAMP') return 'CURRENT_TIMESTAMP';
        return upper;
      };

      return normDefault(val1) === normDefault(val2);
    }

    if (prop === 'comment') {
      const normComment = (v: any) => {
        if (isNullOrEmpty(v)) return '';
        return String(v).trim().replace(/^['\"`]|['\"`]$/g, '');
      };
      return normComment(val1) === normComment(val2);
    }

    // Default to strict equality
    return val1 === val2;
  }

  /**
   * Ignore list for engine-specific noise in cross-engine compare.
   * NOTE: 'comment' is intentionally NOT in this list — comment drift is tracked
   * so users can see when column documentation diverges across engines.
   */
  static shouldIgnoreProperty(prop: string, srcDialect: string, destDialect: string): boolean {
    if (srcDialect === destDialect) return false;

    const noise = [
      'unsigned',
      'zerofill',
      'charset',
      'collate',
      'engine',
      'rowFormat',
      'onUpdate', // MySQL-specific ON UPDATE CURRENT_TIMESTAMP has no Postgres equiv
    ];

    return noise.includes(prop);
  }
}
