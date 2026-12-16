package sqlutil

import (
	"io"
	"strings"
	"testing"
)

func TestSplitDialects(t *testing.T) {
	t.Run("MySQL DELIMITER and escapes", func(t *testing.T) {
		script := `
-- Leading comment with ; inside
SELECT 'a;b\'c';
DELIMITER //
CREATE PROCEDURE p1()
BEGIN
  SELECT 1;
  SELECT 'hello // world';
END //
DELIMITER ;
SELECT 2; # trailing comment ;
`
		stmts := Split("mysql", script)
		if len(stmts) != 3 {
			t.Fatalf("expected 3 statements, got %d: %#v", len(stmts), stmts)
		}
		if !strings.Contains(stmts[0].Text, `'a;b\'c'`) {
			t.Fatalf("unexpected stmt 0: %q", stmts[0].Text)
		}
		if !strings.HasPrefix(stmts[1].Text, "CREATE PROCEDURE p1()") || !strings.Contains(stmts[1].Text, "SELECT 1;") {
			t.Fatalf("unexpected stmt 1: %q", stmts[1].Text)
		}
		if stmts[2].Text != "SELECT 2" {
			t.Fatalf("unexpected stmt 2: %q", stmts[2].Text)
		}
	})

	t.Run("PostgreSQL dollar-quotes and nested block comments", func(t *testing.T) {
		script := `
/* outer /* nested ; comment */ still comment */
CREATE FUNCTION f() RETURNS text AS $body$
BEGIN
  RETURN 'a;b';
END;
$body$ LANGUAGE plpgsql;
SELECT $$hello; world$$, E'it\'s; ok';
`
		stmts := Split("postgresql", script)
		if len(stmts) != 2 {
			t.Fatalf("expected 2 statements, got %d: %#v", len(stmts), stmts)
		}
		if !strings.Contains(stmts[0].Text, "$body$") || !strings.Contains(stmts[0].Text, "LANGUAGE plpgsql") {
			t.Fatalf("unexpected stmt 0: %q", stmts[0].Text)
		}
		if !strings.Contains(stmts[1].Text, "$$hello; world$$") {
			t.Fatalf("unexpected stmt 1: %q", stmts[1].Text)
		}
	})

	t.Run("StreamScanner matches Split on large multi-statement input", func(t *testing.T) {
		script := "\xef\xbb\xbfCREATE TABLE t(id INT, v TEXT);\n" +
			"INSERT INTO t VALUES (1, 'line1;\nline2');\n" +
			"DELIMITER $$\nCREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END$$\nDELIMITER ;\n" +
			"SELECT * FROM t;\n"
		sc := NewStreamScanner(strings.NewReader(script), "mysql")
		var got []Statement
		for {
			st, err := sc.Next()
			if err == io.EOF {
				break
			}
			if err != nil {
				t.Fatal(err)
			}
			got = append(got, st)
		}
		if len(got) != 4 {
			t.Fatalf("expected 4 statements from StreamScanner, got %d: %#v", len(got), got)
		}
		if !strings.Contains(got[1].Text, "line1;\nline2") {
			t.Fatalf("multiline literal broken: %q", got[1].Text)
		}
		if !strings.Contains(got[2].Text, "CREATE TRIGGER tr") {
			t.Fatalf("trigger broken: %q", got[2].Text)
		}
	})

	t.Run("SQLite CREATE TRIGGER BEGIN...END with nested CASE...END and internal semicolons", func(t *testing.T) {
		script := `
CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, price REAL);
CREATE TRIGGER trg_items_audit AFTER INSERT ON items
BEGIN
  -- comment with END; and BEGIN inside
  UPDATE items SET name = 'item;tagged' WHERE id = NEW.id;
  /* block comment with END; CASE */
  INSERT INTO audit_log(msg)
    SELECT CASE
      WHEN NEW.price > 100 THEN 'high;tier'
      ELSE CASE WHEN NEW.price > 50 THEN 'mid' ELSE 'low' END
    END;
END;
INSERT INTO items VALUES (1, 'Keyboard', 199.5);
`
		for _, dialect := range []string{"sqlite", "sqlite3", ""} {
			stmts := Split(dialect, script)
			if len(stmts) != 3 {
				t.Fatalf("Split(%q) expected 3 statements, got %d: %#v", dialect, len(stmts), stmts)
			}
			if !strings.HasPrefix(stmts[0].Text, "CREATE TABLE items") {
				t.Fatalf("Split(%q) unexpected stmt 0: %q", dialect, stmts[0].Text)
			}
			if !strings.HasPrefix(stmts[1].Text, "CREATE TRIGGER trg_items_audit") ||
				!strings.Contains(stmts[1].Text, "UPDATE items SET name = 'item;tagged' WHERE id = NEW.id;") ||
				!strings.Contains(stmts[1].Text, "ELSE CASE WHEN NEW.price > 50 THEN 'mid' ELSE 'low' END") ||
				!strings.HasSuffix(stmts[1].Text, "END") {
				t.Fatalf("Split(%q) unexpected trigger stmt 1: %q", dialect, stmts[1].Text)
			}
			if stmts[2].Text != "INSERT INTO items VALUES (1, 'Keyboard', 199.5)" {
				t.Fatalf("Split(%q) unexpected stmt 2: %q", dialect, stmts[2].Text)
			}

			sc := NewStreamScanner(strings.NewReader(script), dialect)
			var streamed []Statement
			for {
				st, err := sc.Next()
				if err == io.EOF {
					break
				}
				if err != nil {
					t.Fatalf("StreamScanner(%q) error: %v", dialect, err)
				}
				streamed = append(streamed, st)
			}
			if len(streamed) != 3 {
				t.Fatalf("StreamScanner(%q) expected 3 statements, got %d: %#v", dialect, len(streamed), streamed)
			}
			for idx := range stmts {
				if streamed[idx].Text != stmts[idx].Text {
					t.Fatalf("StreamScanner(%q) mismatch at stmt %d:\ngot:  %q\nwant: %q", dialect, idx, streamed[idx].Text, stmts[idx].Text)
				}
			}
		}
	})

	t.Run("SQLite TEMP/TEMPORARY TRIGGER with WHEN CASE, quoted keywords, and normal transactions", func(t *testing.T) {
		script := `
CREATE TEMPORARY TRIGGER IF NOT EXISTS "begin" AFTER UPDATE OF "end" ON [items]
WHEN (CASE WHEN NEW.price > 0 THEN 1 ELSE 0 END) = 1
BEGIN
  UPDATE [items] SET "end" = 'END; BEGIN' WHERE id = NEW.id;
  INSERT INTO audit_log(tag) VALUES ('ok;done');
END;
CREATE TEMP TRIGGER trg_del AFTER DELETE ON items BEGIN DELETE FROM audit_log WHERE ref_id = OLD.id; END;
BEGIN TRANSACTION;
INSERT INTO items VALUES (2, 'Mouse', 45.0);
UPDATE items SET name = CASE WHEN id = 2 THEN 'Silent Mouse' ELSE name END;
COMMIT;
BEGIN IMMEDIATE;
DELETE FROM items WHERE id = 2;
ROLLBACK;
`
		stmts := Split("sqlite", script)
		if len(stmts) != 9 {
			t.Fatalf("Split(sqlite) expected 9 statements, got %d: %#v", len(stmts), stmts)
		}
		if !strings.HasPrefix(stmts[0].Text, `CREATE TEMPORARY TRIGGER IF NOT EXISTS "begin"`) || !strings.HasSuffix(stmts[0].Text, "END") {
			t.Fatalf("unexpected temp trigger 0: %q", stmts[0].Text)
		}
		if !strings.HasPrefix(stmts[1].Text, "CREATE TEMP TRIGGER trg_del") || !strings.HasSuffix(stmts[1].Text, "END") {
			t.Fatalf("unexpected temp trigger 1: %q", stmts[1].Text)
		}
		if stmts[2].Text != "BEGIN TRANSACTION" || stmts[5].Text != "COMMIT" || stmts[6].Text != "BEGIN IMMEDIATE" || stmts[8].Text != "ROLLBACK" {
			t.Fatalf("normal transaction splitting broken: %#v", stmts[2:])
		}

		sc := NewStreamScanner(strings.NewReader(script), "sqlite")
		var streamed []Statement
		for {
			st, err := sc.Next()
			if err == io.EOF {
				break
			}
			if err != nil {
				t.Fatalf("StreamScanner(sqlite) error: %v", err)
			}
			streamed = append(streamed, st)
		}
		if len(streamed) != len(stmts) {
			t.Fatalf("StreamScanner(sqlite) expected %d statements, got %d: %#v", len(stmts), len(streamed), streamed)
		}
		for idx := range stmts {
			if streamed[idx].Text != stmts[idx].Text {
				t.Fatalf("StreamScanner(sqlite) mismatch at stmt %d:\ngot:  %q\nwant: %q", idx, streamed[idx].Text, stmts[idx].Text)
			}
		}
	})

	t.Run("MSSQL bracket identifiers with escaped closing bracket", func(t *testing.T) {
		script := "CREATE TABLE [dbo].[my]]table;1] (id INT); SELECT * FROM [dbo].[my]]table;1];"
		stmts := Split("mssql", script)
		if len(stmts) != 2 {
			t.Fatalf("expected 2 MSSQL statements, got %d: %#v", len(stmts), stmts)
		}
		toks := SignificantTokens("mssql", stmts[0].Text)
		found := false
		for _, tok := range toks {
			if tok.Kind == TokIdent && tok.Text == "[my]]table;1]" {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("expected [my]]table;1] TokIdent in %#v", toks)
		}
	})
}

func TestDangerAndReadOnly(t *testing.T) {
	cases := []struct {
		dialect   string
		sql       string
		wantWrite bool
		wantDang  bool
	}{
		{"sqlite", "SELECT * FROM users WHERE id = 1", false, false},
		{"sqlite", "-- DROP TABLE users\nSELECT 'DELETE FROM users'", false, false},
		{"sqlite", "WITH c AS (SELECT 1) SELECT * FROM c", false, false},
		{"sqlite", "WITH c AS (SELECT 1) DELETE FROM users", true, true},
		{"sqlite", "DELETE FROM users WHERE id = 1", true, false},
		{"sqlite", "DELETE FROM users", true, true},
		{"sqlite", "UPDATE users SET a = (SELECT x FROM t WHERE y = 1)", true, true},
		{"sqlite", "UPDATE users SET a = 1 WHERE id = 2", true, false},
		{"mysql", "DROP TABLE orders", true, true},
		{"postgresql", "TRUNCATE TABLE logs", true, true},
		{"sqlite", "PRAGMA table_info('users')", false, false},
		{"sqlite", "PRAGMA foreign_keys = ON", true, false},
		{"redis", "FLUSHALL", true, true},
		{"redis", "FLUSHDB", true, true},
		{"redis", "SCAN 0 MATCH app:* COUNT 50", false, false},
	}
	for _, tc := range cases {
		stmts := Split(tc.dialect, tc.sql)
		if len(stmts) == 0 {
			t.Fatalf("no statements for %q", tc.sql)
		}
		if got := IsWriteStatement(tc.dialect, stmts[0].Text); got != tc.wantWrite {
			t.Errorf("IsWriteStatement(%s, %q) = %v, want %v", tc.dialect, tc.sql, got, tc.wantWrite)
		}
		findings := DetectDangerous(tc.dialect, stmts)
		if (len(findings) > 0) != tc.wantDang {
			t.Errorf("DetectDangerous(%s, %q) = %v, want dangerous=%v", tc.dialect, tc.sql, findings, tc.wantDang)
		}
	}
}

func TestFormatAndRedact(t *testing.T) {
	formatted := Format("postgresql", "select id, name from users where active = true and role = 'admin' order by id desc limit 10;", 2, true)
	if !strings.Contains(formatted, "SELECT id, name\nFROM users\nWHERE active = TRUE\n  AND role = 'admin'\nORDER BY id DESC\nLIMIT 10;") {
		t.Fatalf("unexpected formatted SQL:\n%s", formatted)
	}

	raw := "ALTER USER 'root'@'localhost' IDENTIFIED BY 'SuperSecret!123';\n" +
		"ALTER ROLE app WITH PASSWORD 'PgSecret#456';\n" +
		"mysql://admin:UriPass99@10.0.0.1:3306/prod\n" +
		"AUTH default RedisSecret789\n" +
		"CONFIG SET requirepass AnotherPass000\n"
	redacted := RedactSQL(raw)
	for _, leaked := range []string{"SuperSecret!123", "PgSecret#456", "UriPass99", "RedisSecret789", "AnotherPass000"} {
		if strings.Contains(redacted, leaked) {
			t.Fatalf("secret %q leaked in redacted output:\n%s", leaked, redacted)
		}
	}
	if !strings.Contains(redacted, "mysql://admin:[已脱敏]@10.0.0.1:3306/prod") {
		t.Fatalf("expected username preserved and password masked, got:\n%s", redacted)
	}
}
