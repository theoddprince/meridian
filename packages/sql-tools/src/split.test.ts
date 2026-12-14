import { describe, expect, it } from 'vitest'
import { splitStatements, statementAt } from './split'

const texts = (sql: string, engine: Parameters<typeof splitStatements>[1], fine = false): string[] =>
  splitStatements(sql, engine, { fine }).map((s) => s.text)

describe('splitStatements', () => {
  it('splits on semicolons outside strings, identifiers and comments', () => {
    const sql = `SELECT 'a;b' AS "x;y" FROM t; -- c;d
      /* e; f */ SELECT 2;`
    expect(texts(sql, 'postgres')).toEqual([`SELECT 'a;b' AS "x;y" FROM t`, 'SELECT 2'])
  })

  it('keeps ranges that point into the source', () => {
    const sql = '  SELECT 1;\n\nSELECT 2'
    for (const s of splitStatements(sql, 'sqlite')) expect(sql.slice(s.start, s.end)).toBe(s.text)
  })

  it('handles a last statement without delimiter and drops comment-only statements', () => {
    expect(texts('SELECT 1; -- done\n/* nothing */', 'mysql')).toEqual(['SELECT 1'])
    expect(texts('SELECT 1;\nSELECT 2', 'mysql')).toEqual(['SELECT 1', 'SELECT 2'])
  })

  describe('PostgreSQL', () => {
    it('does not split inside dollar-quoted bodies', () => {
      const fn = `CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $body$
BEGIN
  RAISE NOTICE 'hi; there';
  RETURN 1;
END;
$body$`
      expect(texts(`${fn};\nDO $$ BEGIN PERFORM 1; END $$;\nSELECT $1::int`, 'postgres')).toEqual([
        fn,
        'DO $$ BEGIN PERFORM 1; END $$',
        'SELECT $1::int'
      ])
    })

    it('handles E-strings with backslash escapes and nested comments', () => {
      expect(texts(`SELECT E'it\\'s; ok'; /* a /* b; */ c; */ SELECT 2`, 'postgres')).toEqual([
        `SELECT E'it\\'s; ok'`,
        'SELECT 2'
      ])
    })

    it('treats BEGIN; as a transaction, not a block', () => {
      expect(texts('BEGIN;\nUPDATE t SET a = 1;\nCOMMIT;', 'postgres')).toEqual([
        'BEGIN',
        'UPDATE t SET a = 1',
        'COMMIT'
      ])
    })

    it('keeps BEGIN ATOMIC bodies whole', () => {
      const fn = `CREATE FUNCTION f(a int) RETURNS int LANGUAGE sql BEGIN ATOMIC
  SELECT a + 1;
END`
      expect(texts(`${fn};\nSELECT 1;`, 'postgres')).toEqual([fn, 'SELECT 1'])
    })
  })

  describe('Oracle', () => {
    it('strips the semicolon from SQL statements', () => {
      expect(texts('SELECT * FROM dual;\nSELECT 1 FROM dual;', 'oracle')).toEqual([
        'SELECT * FROM dual',
        'SELECT 1 FROM dual'
      ])
    })

    it('keeps PL/SQL units whole until a slash line', () => {
      const proc = `CREATE OR REPLACE PROCEDURE p IS
BEGIN
  NULL;
END;`
      const block = `DECLARE
  x NUMBER := 1;
BEGIN
  DBMS_OUTPUT.PUT_LINE(x);
END;`
      const sql = `${proc}\n/\n${block}\n/\nSELECT 1 FROM dual;`
      expect(texts(sql, 'oracle')).toEqual([proc, block, 'SELECT 1 FROM dual'])
    })

    it('treats package specs, bodies, types and triggers as PL/SQL', () => {
      for (const head of [
        'CREATE PACKAGE pkg AS PROCEDURE a; END pkg;',
        'CREATE OR REPLACE EDITIONABLE PACKAGE BODY pkg AS PROCEDURE a IS BEGIN NULL; END; END pkg;',
        'CREATE OR REPLACE TYPE t AS OBJECT (a NUMBER);',
        'CREATE OR REPLACE TRIGGER trg BEFORE INSERT ON t FOR EACH ROW BEGIN :NEW.a := 1; END;'
      ]) {
        expect(texts(`${head}\n/\nSELECT 1 FROM dual`, 'oracle')).toEqual([head, 'SELECT 1 FROM dual'])
      }
    })

    it('runs a final PL/SQL block without a slash', () => {
      expect(texts('BEGIN\n  NULL;\nEND;', 'oracle')).toEqual(['BEGIN\n  NULL;\nEND;'])
    })

    it('ignores q-quoted strings and does not mistake a view for PL/SQL', () => {
      expect(
        texts(`SELECT q'[a;b]' FROM dual;\nCREATE OR REPLACE FORCE VIEW v AS SELECT 1 x FROM dual;`, 'oracle')
      ).toEqual([`SELECT q'[a;b]' FROM dual`, 'CREATE OR REPLACE FORCE VIEW v AS SELECT 1 x FROM dual'])
    })

    it('marks SQL*Plus commands as skipped and converts EXEC', () => {
      const r = splitStatements(
        'SET SERVEROUTPUT ON\nPROMPT hello\nEXEC dbms_output.put_line(1);\nSET TRANSACTION READ ONLY;',
        'oracle'
      )
      expect(r.map((s) => [s.text, s.skipped])).toEqual([
        ['SET SERVEROUTPUT ON', 'SQL*Plus command'],
        ['PROMPT hello', 'SQL*Plus command'],
        ['BEGIN dbms_output.put_line(1); END;', undefined],
        ['SET TRANSACTION READ ONLY', undefined]
      ])
    })
  })

  describe('SQL Server', () => {
    it('splits batches on GO only', () => {
      const sql = `DECLARE @x int = 1;
SELECT @x;
GO
CREATE PROCEDURE p AS
BEGIN
  SELECT 1;
  SELECT 2;
END
go 2
SELECT 3`
      expect(texts(sql, 'mssql')).toEqual([
        'DECLARE @x int = 1;\nSELECT @x;',
        'CREATE PROCEDURE p AS\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND',
        'SELECT 3'
      ])
    })

    it('handles bracketed identifiers', () => {
      expect(texts('SELECT [a;b] FROM t\nGO', 'mssql')).toEqual(['SELECT [a;b] FROM t'])
    })
  })

  describe('MySQL', () => {
    it('honours DELIMITER', () => {
      const sql = `DELIMITER //
CREATE PROCEDURE p()
BEGIN
  SELECT 1;
END //
DELIMITER ;
CALL p();`
      expect(texts(sql, 'mysql')).toEqual(['CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\nEND', 'CALL p()'])
    })

    it('keeps BEGIN … END bodies whole without DELIMITER, including IF and CASE', () => {
      const proc = `CREATE DEFINER=\`root\`@\`%\` PROCEDURE p(x INT)
BEGIN
  IF x > 0 THEN SELECT 1; END IF;
  CASE x WHEN 1 THEN SELECT 'one'; ELSE SELECT 'other'; END CASE;
  SELECT CASE WHEN x = 2 THEN 'two' END;
END`
      expect(texts(`${proc};\nSELECT 2;`, 'mysql')).toEqual([proc, 'SELECT 2'])
    })

    it('treats # as a comment and backslash escapes in strings', () => {
      expect(texts(`SELECT 'a\\';b'; # x;y\nSELECT 2`, 'mysql')).toEqual([`SELECT 'a\\';b'`, 'SELECT 2'])
    })
  })

  describe('SQLite', () => {
    it('keeps trigger bodies whole', () => {
      const trg = `CREATE TRIGGER t AFTER INSERT ON a BEGIN
  INSERT INTO log VALUES (CASE WHEN new.x > 0 THEN 1 ELSE 0 END);
  UPDATE b SET n = n + 1;
END`
      expect(texts(`${trg};\nSELECT 1;`, 'sqlite')).toEqual([trg, 'SELECT 1'])
    })

    it('treats BEGIN IMMEDIATE as a transaction', () => {
      expect(texts('BEGIN IMMEDIATE;\nSELECT 1;\nCOMMIT;', 'sqlite')).toEqual(['BEGIN IMMEDIATE', 'SELECT 1', 'COMMIT'])
    })
  })

  it('splits on blank lines in fine mode only', () => {
    const sql = 'SELECT 1\nFROM t\n\nSELECT 2'
    expect(texts(sql, 'postgres')).toEqual([sql])
    expect(texts(sql, 'postgres', true)).toEqual(['SELECT 1\nFROM t', 'SELECT 2'])
  })
})

describe('statementAt', () => {
  const at = (sql: string, marker: string, engine: Parameters<typeof statementAt>[2]): string | undefined => {
    const offset = sql.indexOf(marker)
    return statementAt(sql.replace(marker, ''), offset, engine)?.text
  }

  it('finds the statement under the cursor', () => {
    expect(at('SELECT 1;\nSELECT |2;\nSELECT 3;', '|', 'postgres')).toBe('SELECT 2')
  })

  it('uses the statement on the same line when the cursor is after its delimiter', () => {
    expect(at('SELECT 1;  |\n\nSELECT 2;', '|', 'postgres')).toBe('SELECT 1')
  })

  it('uses blank lines as boundaries', () => {
    expect(at('SELECT a\nFROM t\n\nSELECT b\nFROM |u\n\nSELECT c', '|', 'mysql')).toBe('SELECT b\nFROM u')
  })

  it('returns nothing on an empty line between statements', () => {
    expect(at('SELECT 1;\n\n|\n\nSELECT 2;', '|', 'postgres')).toBeUndefined()
  })

  it('keeps a PL/SQL block with blank lines whole', () => {
    const block = 'BEGIN\n  NULL;\n\n  NULL;\nEND;'
    expect(at(`${block.replace('END', 'E|ND')}\n/\nSELECT 1 FROM dual;`, '|', 'oracle')).toBe(block)
  })

  it('splits a T-SQL batch by statement unless it declares variables or defines a module', () => {
    expect(at('SELECT 1;\nSELECT |2;\nGO', '|', 'mssql')).toBe('SELECT 2')
    expect(at('DECLARE @a int = 1;\nSELECT |@a;\nGO', '|', 'mssql')).toBe('DECLARE @a int = 1;\nSELECT @a;')
    expect(at('CREATE PROC p AS\nSELECT 1;\n\nSELECT |2;\nGO', '|', 'mssql')).toBe(
      'CREATE PROC p AS\nSELECT 1;\n\nSELECT 2;'
    )
  })

  it('keeps T-SQL IF … BEGIN … END together', () => {
    const sql = 'IF 1 = 1\nBEGIN\n  SELECT 1;\n  SELECT |2;\nEND;\nSELECT 3;'
    expect(at(sql, '|', 'mssql')).toBe('IF 1 = 1\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND')
  })
})
