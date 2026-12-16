package ioengine

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"remoteinstaller.local/core/internal/dbms/driver"
)

func TestWaveR3NewFormatsRoundTrip(t *testing.T) {
	dir := t.TempDir()
	cols := []driver.QueryColumn{
		{Name: "id"},
		{Name: "name"},
		{Name: "note"},
	}
	rows := [][]any{
		{int64(1), "Alice", "hello|world"},
		{int64(2), "张伟", "line1\nline2"},
		{int64(3), "007", "key: #value"},
	}

	// 1. Fixed Width
	t.Run("fixed_width", func(t *testing.T) {
		fp := filepath.Join(dir, "sample.fwf")
		var buf bytes.Buffer
		w, err := NewTableWriter(&buf, WriterOptions{
			Format:        "fixed_width",
			IncludeHeader: true,
			FixedWidths:   []int{6, 10, 16},
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := w.WriteHeader(cols); err != nil {
			t.Fatal(err)
		}
		for _, r := range [][]any{
			{int64(1), "Alice", "Beijing"},
			{int64(2), "张伟", "Shanghai"},
		} {
			if err := w.WriteRow(r); err != nil {
				t.Fatal(err)
			}
		}
		if err := w.Finish(); err != nil {
			t.Fatal(err)
		}
		_ = w.Close()
		if err := os.WriteFile(fp, buf.Bytes(), 0600); err != nil {
			t.Fatal(err)
		}

		insp, err := InspectFile(InspectFileParams{
			FileToken:   fp,
			Format:      "fixed_width",
			FixedWidths: []int{6, 10, 16},
		})
		if err != nil {
			t.Fatal(err)
		}
		if len(insp.SampleLines) < 3 {
			t.Fatalf("expected >=3 raw sampleLines, got %d: %v", len(insp.SampleLines), insp.SampleLines)
		}
		if len(insp.Columns) != 3 || insp.Columns[1].Name != "name" {
			t.Fatalf("unexpected fixed_width columns: %+v", insp.Columns)
		}
		if len(insp.SampleRows) != 2 || insp.SampleRows[1][1] != "张伟" || insp.SampleRows[1][2] != "Shanghai" {
			t.Fatalf("unexpected fixed_width sampleRows: %+v", insp.SampleRows)
		}
	})

	// 2. Markdown GFM Table
	t.Run("markdown", func(t *testing.T) {
		fp := filepath.Join(dir, "table.md")
		var buf bytes.Buffer
		w, err := NewTableWriter(&buf, WriterOptions{Format: "markdown", IncludeHeader: true})
		if err != nil {
			t.Fatal(err)
		}
		if err := w.WriteHeader(cols); err != nil {
			t.Fatal(err)
		}
		for _, r := range rows {
			if err := w.WriteRow(r); err != nil {
				t.Fatal(err)
			}
		}
		if err := w.Finish(); err != nil {
			t.Fatal(err)
		}
		_ = w.Close()
		if err := os.WriteFile(fp, buf.Bytes(), 0600); err != nil {
			t.Fatal(err)
		}

		tr, fmtName, _, _, _, err := OpenTableReader(fp, ReaderOptions{})
		if err != nil {
			t.Fatal(err)
		}
		defer tr.Close()
		if fmtName != "markdown" {
			t.Fatalf("expected format markdown, got %s", fmtName)
		}
		var got [][]any
		for {
			r, err := tr.Next()
			if err != nil {
				break
			}
			got = append(got, r)
		}
		if len(got) != 3 {
			t.Fatalf("expected 3 markdown rows, got %d", len(got))
		}
		if got[0][2] != "hello|world" {
			t.Fatalf("expected unescaped pipe 'hello|world', got %q", got[0][2])
		}
		if got[1][2] != "line1\nline2" {
			t.Fatalf("expected unescaped <br> newline, got %q", got[1][2])
		}
	})

	// 3. YAML (pure Go)
	t.Run("yaml", func(t *testing.T) {
		fp := filepath.Join(dir, "items.yaml")
		var buf bytes.Buffer
		w, err := NewTableWriter(&buf, WriterOptions{Format: "yaml"})
		if err != nil {
			t.Fatal(err)
		}
		if err := w.WriteHeader(cols); err != nil {
			t.Fatal(err)
		}
		for _, r := range rows {
			if err := w.WriteRow(r); err != nil {
				t.Fatal(err)
			}
		}
		if err := w.Finish(); err != nil {
			t.Fatal(err)
		}
		_ = w.Close()
		if err := os.WriteFile(fp, buf.Bytes(), 0600); err != nil {
			t.Fatal(err)
		}

		tr, fmtName, _, _, _, err := OpenTableReader(fp, ReaderOptions{})
		if err != nil {
			t.Fatal(err)
		}
		defer tr.Close()
		if fmtName != "yaml" {
			t.Fatalf("expected yaml, got %s", fmtName)
		}
		var got [][]any
		for {
			r, err := tr.Next()
			if err != nil {
				break
			}
			got = append(got, r)
		}
		if len(got) != 3 {
			t.Fatalf("expected 3 yaml rows, got %d (raw:\n%s)", len(got), buf.String())
		}
		if got[2][1] != "007" || got[2][2] != "key: #value" {
			t.Fatalf("yaml scalar round-trip mismatch: %+v", got[2])
		}
		if got[1][2] != "line1\nline2" {
			t.Fatalf("yaml multiline scalar mismatch: %q", got[1][2])
		}
	})

	// 4. BSON
	t.Run("bson", func(t *testing.T) {
		fp := filepath.Join(dir, "docs.bson")
		var buf bytes.Buffer
		w, err := NewTableWriter(&buf, WriterOptions{Format: "bson"})
		if err != nil {
			t.Fatal(err)
		}
		if err := w.WriteHeader(cols); err != nil {
			t.Fatal(err)
		}
		for _, r := range rows {
			if err := w.WriteRow(r); err != nil {
				t.Fatal(err)
			}
		}
		if err := w.Finish(); err != nil {
			t.Fatal(err)
		}
		_ = w.Close()
		if err := os.WriteFile(fp, buf.Bytes(), 0600); err != nil {
			t.Fatal(err)
		}

		tr, fmtName, enc, _, _, err := OpenTableReader(fp, ReaderOptions{})
		if err != nil {
			t.Fatal(err)
		}
		defer tr.Close()
		if fmtName != "bson" || enc != "binary" {
			t.Fatalf("expected bson/binary, got %s/%s", fmtName, enc)
		}
		var got [][]any
		for {
			r, err := tr.Next()
			if err != nil {
				break
			}
			got = append(got, r)
		}
		if len(got) != 3 || got[1][1] != "张伟" || got[2][2] != "key: #value" {
			t.Fatalf("bson round-trip mismatch: %+v", got)
		}
	})

	// 5. RESP2
	t.Run("resp", func(t *testing.T) {
		fp := filepath.Join(dir, "cmds.resp")
		var buf bytes.Buffer
		w, err := NewTableWriter(&buf, WriterOptions{Format: "resp", TableName: "users"})
		if err != nil {
			t.Fatal(err)
		}
		if err := w.WriteHeader(cols); err != nil {
			t.Fatal(err)
		}
		for _, r := range rows {
			if err := w.WriteRow(r); err != nil {
				t.Fatal(err)
			}
		}
		if err := w.Finish(); err != nil {
			t.Fatal(err)
		}
		_ = w.Close()
		if err := os.WriteFile(fp, buf.Bytes(), 0600); err != nil {
			t.Fatal(err)
		}

		tr, fmtName, _, _, _, err := OpenTableReader(fp, ReaderOptions{})
		if err != nil {
			t.Fatal(err)
		}
		defer tr.Close()
		if fmtName != "resp" {
			t.Fatalf("expected resp, got %s", fmtName)
		}
		var got [][]any
		for {
			r, err := tr.Next()
			if err != nil {
				break
			}
			got = append(got, r)
		}
		if len(got) != 3 || got[0][0] != "HSET" || got[0][1] != "users:1" {
			t.Fatalf("resp round-trip mismatch: %+v", got)
		}
	})
}

func TestSQLTableWriterWriteModes(t *testing.T) {
	sqliteDrv, err := driver.Get("sqlite")
	if err != nil {
		t.Fatal(err)
	}
	mysqlDrv, err := driver.Get("mysql")
	if err != nil {
		t.Fatal(err)
	}
	pgDrv, err := driver.Get("postgresql")
	if err != nil {
		t.Fatal(err)
	}

	cols := []driver.QueryColumn{{Name: "id"}, {Name: "name"}}
	cases := []struct {
		name    string
		dialect driver.Dialect
		mode    string
		pks     []string
		want    string
	}{
		{"sqlite_replace", sqliteDrv.Dialect(), "replace", []string{"id"}, `INSERT OR REPLACE INTO "users"`},
		{"sqlite_ignore", sqliteDrv.Dialect(), "insert_ignore", nil, `INSERT OR IGNORE INTO "users"`},
		{"mysql_replace", mysqlDrv.Dialect(), "replace", []string{"id"}, "REPLACE INTO `users`"},
		{"mysql_ignore", mysqlDrv.Dialect(), "insert_ignore", nil, "INSERT IGNORE INTO `users`"},
		{"pg_replace", pgDrv.Dialect(), "replace", []string{"id"}, `ON CONFLICT ("id") DO UPDATE SET "name" = EXCLUDED."name"`},
		{"pg_ignore", pgDrv.Dialect(), "insert_ignore", nil, `ON CONFLICT DO NOTHING`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var buf bytes.Buffer
			w, err := NewTableWriter(&buf, WriterOptions{
				Format:         "sql",
				Dialect:        tc.dialect,
				TargetTableSQL: tc.dialect.QuoteIdent("users"),
				SQLWriteMode:   tc.mode,
				PrimaryKeys:    tc.pks,
			})
			if err != nil {
				t.Fatal(err)
			}
			if err := w.WriteHeader(cols); err != nil {
				t.Fatal(err)
			}
			if err := w.WriteRow([]any{int64(1), "Alice"}); err != nil {
				t.Fatal(err)
			}
			if err := w.Finish(); err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(buf.String(), tc.want) {
				t.Fatalf("expected SQL containing %q, got:\n%s", tc.want, buf.String())
			}
		})
	}
}
