import { SemanticMapper } from './semantic-mapper';

describe('SemanticMapper', () => {
  // ─────────────────────────────────────────────────────────────────────────
  // normalizeType — cross-dialect type aliases
  // ─────────────────────────────────────────────────────────────────────────
  describe('normalizeType', () => {
    describe('Integer family', () => {
      it.each([
        ['INT', 'INTEGER'],
        ['INTEGER', 'INTEGER'],
        ['MEDIUMINT', 'INTEGER'],
        ['BIGINT', 'BIGINT'],
        ['SMALLINT', 'SMALLINT'],
        ['TINYINT', 'BOOLEAN'],
        // Postgres aliases
        ['INT2', 'SMALLINT'],
        ['INT4', 'INTEGER'],
        ['INT8', 'BIGINT'],
        // Postgres serial types
        ['SERIAL', 'INTEGER'],
        ['BIGSERIAL', 'BIGINT'],
        ['SMALLSERIAL', 'SMALLINT'],
        // Width stripped
        ['INT(11)', 'INTEGER'],
        ['BIGINT(20)', 'BIGINT'],
      ])('%s → %s', (input, expected) => {
        expect(SemanticMapper.normalizeType(input)).toBe(expected);
      });
    });

    describe('String family — MySQL ↔ Postgres aliases', () => {
      it.each([
        ['VARCHAR', 'STRING'],
        ['CHARACTER VARYING', 'STRING'],   // Postgres verbose VARCHAR
        ['CHAR', 'STRING'],
        ['CHARACTER', 'STRING'],            // Postgres verbose CHAR
        ['BPCHAR', 'STRING'],              // Postgres internal blank-padded CHAR
        ['TEXT', 'STRING'],
        ['LONGTEXT', 'STRING'],
        ['MEDIUMTEXT', 'STRING'],
        ['TINYTEXT', 'STRING'],
      ])('%s → %s', (input, expected) => {
        expect(SemanticMapper.normalizeType(input)).toBe(expected);
      });
    });

    describe('Numeric family — Postgres verbose forms', () => {
      it.each([
        ['DOUBLE', 'NUMBER'],
        ['DOUBLE PRECISION', 'NUMBER'],    // Postgres verbose DOUBLE
        ['FLOAT', 'NUMBER'],
        ['FLOAT4', 'NUMBER'],              // Postgres alias for REAL
        ['FLOAT8', 'NUMBER'],              // Postgres alias for DOUBLE PRECISION
        ['REAL', 'NUMBER'],
        ['DECIMAL', 'NUMBER'],
        ['NUMERIC', 'NUMBER'],
      ])('%s → %s', (input, expected) => {
        expect(SemanticMapper.normalizeType(input)).toBe(expected);
      });
    });

    describe('Timestamp family', () => {
      it.each([
        ['DATETIME', 'TIMESTAMP'],
        ['TIMESTAMP', 'TIMESTAMP'],
        ['TIMESTAMPTZ', 'TIMESTAMP'],                    // Postgres shorthand
        ['TIMESTAMP WITH TIME ZONE', 'TIMESTAMP'],
        ['TIMESTAMP WITHOUT TIME ZONE', 'TIMESTAMP'],
      ])('%s → %s', (input, expected) => {
        expect(SemanticMapper.normalizeType(input)).toBe(expected);
      });
    });

    describe('JSON family', () => {
      it.each([
        ['JSON', 'JSON'],
        ['JSONB', 'JSON'],   // Postgres binary JSON — semantic equivalent
      ])('%s → %s', (input, expected) => {
        expect(SemanticMapper.normalizeType(input)).toBe(expected);
      });
    });

    describe('Binary family', () => {
      it.each([
        ['BLOB', 'BINARY'],
        ['LONGBLOB', 'BINARY'],
        ['BYTEA', 'BINARY'],   // Postgres binary
      ])('%s → %s', (input, expected) => {
        expect(SemanticMapper.normalizeType(input)).toBe(expected);
      });
    });

    describe('Cross-engine round-trip equivalence', () => {
      const crossEnginePairs: [string, string][] = [
        ['VARCHAR(255)', 'CHARACTER VARYING(255)'],
        ['INT', 'INTEGER'],
        ['BIGINT', 'BIGINT'],
        ['DOUBLE', 'DOUBLE PRECISION'],
        ['DATETIME', 'TIMESTAMP WITHOUT TIME ZONE'],
        ['DATETIME', 'TIMESTAMP WITH TIME ZONE'],
        ['JSON', 'JSONB'],
        ['BLOB', 'BYTEA'],
        ['SMALLINT', 'INT2'],
      ];

      it.each(crossEnginePairs)('MySQL %s ≡ Postgres %s', (mysql, pg) => {
        expect(SemanticMapper.normalizeType(mysql, 'mysql')).toBe(
          SemanticMapper.normalizeType(pg, 'postgres'),
        );
      });
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // arePropertiesEqual — cross-engine semantic equality
  // ─────────────────────────────────────────────────────────────────────────
  describe('arePropertiesEqual', () => {
    describe('type — cross-engine equivalence', () => {
      it('VARCHAR(255) == CHARACTER VARYING(255) cross-engine', () => {
        expect(SemanticMapper.arePropertiesEqual('type', 'VARCHAR(255)', 'CHARACTER VARYING(255)', 'mysql', 'postgres')).toBe(true);
      });

      it('INT == INTEGER cross-engine', () => {
        expect(SemanticMapper.arePropertiesEqual('type', 'INT', 'INTEGER', 'mysql', 'postgres')).toBe(true);
      });

      it('DOUBLE == DOUBLE PRECISION cross-engine', () => {
        expect(SemanticMapper.arePropertiesEqual('type', 'DOUBLE', 'DOUBLE PRECISION', 'mysql', 'postgres')).toBe(true);
      });

      it('DATETIME == TIMESTAMP cross-engine', () => {
        expect(SemanticMapper.arePropertiesEqual('type', 'DATETIME', 'TIMESTAMP', 'mysql', 'postgres')).toBe(true);
      });

      it('JSON == JSONB cross-engine', () => {
        expect(SemanticMapper.arePropertiesEqual('type', 'JSON', 'JSONB', 'mysql', 'postgres')).toBe(true);
      });

      it('BIGINT vs INT should differ cross-engine', () => {
        expect(SemanticMapper.arePropertiesEqual('type', 'BIGINT', 'INTEGER', 'mysql', 'postgres')).toBe(false);
      });

      it('same-engine: BIGINT == BIGINT(20) (display-width stripped)', () => {
        expect(SemanticMapper.arePropertiesEqual('type', 'BIGINT', 'BIGINT(20)', 'mysql', 'mysql')).toBe(true);
      });
    });

    describe('autoIncrement — cross-engine equivalence', () => {
      it('MySQL AUTO_INCREMENT == Postgres IDENTITY (both true)', () => {
        expect(SemanticMapper.arePropertiesEqual('autoIncrement', true, true, 'mysql', 'postgres')).toBe(true);
      });

      it('MySQL no auto-inc == Postgres no auto-inc (both false)', () => {
        expect(SemanticMapper.arePropertiesEqual('autoIncrement', false, false, 'mysql', 'postgres')).toBe(true);
      });

      it('MySQL AUTO_INCREMENT != Postgres regular column', () => {
        expect(SemanticMapper.arePropertiesEqual('autoIncrement', true, false, 'mysql', 'postgres')).toBe(false);
      });
    });

    describe('default — MySQL bit literals ↔ Postgres boolean', () => {
      it("MySQL b'0' == Postgres false", () => {
        expect(SemanticMapper.arePropertiesEqual('default', "b'0'", 'false', 'mysql', 'postgres')).toBe(true);
      });

      it("MySQL b'1' == Postgres true", () => {
        expect(SemanticMapper.arePropertiesEqual('default', "b'1'", 'true', 'mysql', 'postgres')).toBe(true);
      });

      it("MySQL b'0' == Postgres FALSE (uppercase)", () => {
        expect(SemanticMapper.arePropertiesEqual('default', "b'0'", 'FALSE', 'mysql', 'postgres')).toBe(true);
      });

      it('CURRENT_TIMESTAMP == NOW() cross-engine', () => {
        expect(SemanticMapper.arePropertiesEqual('default', 'CURRENT_TIMESTAMP', 'NOW()', 'mysql', 'postgres')).toBe(true);
      });

      it("Postgres '5'::integer == MySQL 5 numeric", () => {
        expect(SemanticMapper.arePropertiesEqual('default', '5', "'5'::integer", 'mysql', 'postgres')).toBe(true);
      });

      it('null default == empty default', () => {
        expect(SemanticMapper.arePropertiesEqual('default', null, '', 'mysql', 'postgres')).toBe(true);
      });

      it('different non-null defaults are not equal', () => {
        expect(SemanticMapper.arePropertiesEqual('default', '1', '2', 'mysql', 'postgres')).toBe(false);
      });
    });

    describe('comment — tracked (not ignored)', () => {
      it('same comment is equal', () => {
        expect(SemanticMapper.arePropertiesEqual('comment', 'user id', 'user id', 'mysql', 'postgres')).toBe(true);
      });

      it('different comment is not equal — drift is tracked', () => {
        expect(SemanticMapper.arePropertiesEqual('comment', 'user id', 'account id', 'mysql', 'postgres')).toBe(false);
      });

      it('MySQL has comment, Postgres has none — detected as drift', () => {
        expect(SemanticMapper.arePropertiesEqual('comment', 'user id', null, 'mysql', 'postgres')).toBe(false);
      });
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // shouldIgnoreProperty
  // ─────────────────────────────────────────────────────────────────────────
  describe('shouldIgnoreProperty', () => {
    describe('cross-engine — noise properties ignored', () => {
      it.each(['unsigned', 'zerofill', 'charset', 'collate', 'engine', 'rowFormat', 'onUpdate'])(
        'ignores %s cross-engine',
        (prop) => {
          expect(SemanticMapper.shouldIgnoreProperty(prop, 'mysql', 'postgres')).toBe(true);
        },
      );
    });

    describe('cross-engine — meaningful properties NOT ignored', () => {
      it.each(['type', 'notNull', 'default', 'autoIncrement', 'comment'])(
        'does NOT ignore %s cross-engine',
        (prop) => {
          expect(SemanticMapper.shouldIgnoreProperty(prop, 'mysql', 'postgres')).toBe(false);
        },
      );
    });

    describe('same-engine — nothing ignored', () => {
      it.each(['unsigned', 'collate', 'comment', 'engine'])(
        'does NOT ignore %s same-engine',
        (prop) => {
          expect(SemanticMapper.shouldIgnoreProperty(prop, 'mysql', 'mysql')).toBe(false);
        },
      );
    });
  });
});
