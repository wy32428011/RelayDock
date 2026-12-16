package admin

import (
	"errors"
	"strings"
	"testing"

	"remoteinstaller.local/core/internal/rpc"
)

func TestBuildPlanAllDialectsAndStrictPasswordRedaction(t *testing.T) {
	const secret = "S3cr3t!Pass#2026"

	// SQLite must always return DB_ADMIN_UNSUPPORTED
	_, err := BuildPlan("sqlite", ChangeSpec{Action: "create_user", PrincipalName: "alice"}, secret)
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "DB_ADMIN_UNSUPPORTED" {
		t.Fatalf("expected DB_ADMIN_UNSUPPORTED for sqlite, got %v", err)
	}

	cases := []struct {
		engine       string
		spec         ChangeSpec
		wantPreview  string
		wantExecPart string
		destructive  bool
	}{
		{
			engine: "mysql",
			spec: ChangeSpec{
				Action:        "create_user",
				PrincipalName: "app_ro",
				Host:          "10.0.%",
				HasPassword:   true,
				AuthPlugin:    "caching_sha2_password",
				Roles:         []string{"r_reader"},
			},
			wantPreview:  "IDENTIFIED WITH caching_sha2_password BY '***'",
			wantExecPart: "IDENTIFIED WITH caching_sha2_password BY '" + secret + "'",
		},
		{
			engine: "mysql",
			spec: ChangeSpec{
				Action:        "grant",
				PrincipalName: "app_ro",
				Host:          "%",
				Scope:         "database",
				Database:      "app_prod",
				Privileges:    []string{"SELECT", "SHOW VIEW"},
			},
			wantPreview:  "GRANT SELECT, SHOW VIEW ON `app_prod`.* TO 'app_ro'@'%'",
			wantExecPart: "GRANT SELECT, SHOW VIEW ON `app_prod`.* TO 'app_ro'@'%'",
		},
		{
			engine: "mysql",
			spec: ChangeSpec{
				Action:        "drop_user",
				PrincipalName: "old_user",
				Host:          "%",
				IfExists:      true,
			},
			wantPreview:  "DROP USER IF EXISTS 'old_user'@'%'",
			wantExecPart: "DROP USER IF EXISTS 'old_user'@'%'",
			destructive:  true,
		},
		{
			engine: "postgresql",
			spec: ChangeSpec{
				Action:        "set_password",
				PrincipalName: "analyst",
				HasPassword:   true,
			},
			wantPreview:  `ALTER ROLE "analyst" WITH PASSWORD '***'`,
			wantExecPart: `ALTER ROLE "analyst" WITH PASSWORD '` + secret + `'`,
		},
		{
			engine: "postgresql",
			spec: ChangeSpec{
				Action:        "revoke",
				PrincipalName: "analyst",
				Scope:         "table",
				Schema:        "public",
				ObjectName:    "orders",
				Privileges:    []string{"DELETE", "UPDATE"},
			},
			wantPreview:  `REVOKE DELETE, UPDATE ON TABLE "public"."orders" FROM "analyst"`,
			wantExecPart: `REVOKE DELETE, UPDATE ON TABLE "public"."orders" FROM "analyst"`,
			destructive:  true,
		},
		{
			engine: "mssql",
			spec: ChangeSpec{
				Action:        "create_user",
				PrincipalName: "svc_etl",
				HasPassword:   true,
			},
			wantPreview:  "CREATE LOGIN [svc_etl] WITH PASSWORD = '***'",
			wantExecPart: "CREATE LOGIN [svc_etl] WITH PASSWORD = '" + secret + "'",
		},
		{
			engine: "oracle",
			spec: ChangeSpec{
				Action:        "set_password",
				PrincipalName: "REPORTING",
				HasPassword:   true,
			},
			wantPreview:  `ALTER USER "REPORTING" IDENTIFIED BY '***'`,
			wantExecPart: `ALTER USER "REPORTING" IDENTIFIED BY '` + secret + `'`,
		},
		{
			engine: "mongodb",
			spec: ChangeSpec{
				Action:        "create_user",
				PrincipalName: "mongo_app",
				Database:      "analytics",
				HasPassword:   true,
				Roles:         []string{"readWrite"},
			},
			wantPreview: `"pwd":"***"`,
		},
		{
			engine: "redis",
			spec: ChangeSpec{
				Action:        "redis_acl_set",
				PrincipalName: "cache_ro",
				HasPassword:   true,
				RedisACLRules: []string{"on", "~cache:*", "+@read", "-@dangerous"},
			},
			wantPreview: "ACL SETUSER cache_ro resetpass >*** on ~cache:* +@read -@dangerous",
		},
		{
			engine: "redis",
			spec: ChangeSpec{
				Action:        "redis_acl_del",
				PrincipalName: "cache_ro",
			},
			wantPreview: "ACL DELUSER cache_ro",
			destructive: true,
		},
	}

	for _, tc := range cases {
		plan, err := BuildPlan(tc.engine, tc.spec, secret)
		if err != nil {
			t.Fatalf("%s/%s failed: %v", tc.engine, tc.spec.Action, err)
		}
		if plan.Destructive != tc.destructive {
			t.Fatalf("%s/%s destructive=%v want %v", tc.engine, tc.spec.Action, plan.Destructive, tc.destructive)
		}
		joinedPreview := strings.Join(plan.PreviewStatements, "\n")
		if strings.Contains(joinedPreview, secret) {
			t.Fatalf("%s/%s LEAKED plaintext secret into PreviewStatements: %s", tc.engine, tc.spec.Action, joinedPreview)
		}
		if !strings.Contains(joinedPreview, tc.wantPreview) {
			t.Fatalf("%s/%s preview mismatch:\ngot:  %s\nwant: %s", tc.engine, tc.spec.Action, joinedPreview, tc.wantPreview)
		}
		if tc.wantExecPart != "" {
			joinedExec := strings.Join(plan.SQLStatements, "\n")
			if !strings.Contains(joinedExec, tc.wantExecPart) {
				t.Fatalf("%s/%s exec SQL mismatch:\ngot:  %s\nwant: %s", tc.engine, tc.spec.Action, joinedExec, tc.wantExecPart)
			}
		}
	}

	// Verify Redis ACL LIST line redacts password hashes
	u, ok := parseRedisACLListLine("user alice on #5e884898da28047151d0e56f8dc6292773603d0d6aabbdd62a11ef721d1542d8 ~app:* +@read")
	if !ok || u.Name != "alice" {
		t.Fatalf("failed to parse Redis ACL LIST line: %+v", u)
	}
	joinedRules := strings.Join(u.ACLRules, " ")
	if strings.Contains(joinedRules, "5e884898") || !strings.Contains(joinedRules, "#***") {
		t.Fatalf("expected password hash to be redacted in ACLRules, got %q", joinedRules)
	}

	// Empty alter_user (no password/locked/roles) MUST return BAD_PARAMS across MSSQL/Oracle/MongoDB/MySQL/PG
	for _, eng := range []string{"mysql", "postgresql", "mssql", "oracle", "mongodb"} {
		_, err := BuildPlan(eng, ChangeSpec{Action: "alter_user", PrincipalName: "alice"}, "")
		var f *rpc.Fault
		if !errors.As(err, &f) || f.Code != "BAD_PARAMS" {
			t.Fatalf("%s empty alter_user expected BAD_PARAMS, got %v", eng, err)
		}
	}
}

func TestColumnLevelGrantAndRevoke(t *testing.T) {
	cases := []struct {
		engine string
		spec   ChangeSpec
		want   string
	}{
		{
			engine: "mysql",
			spec: ChangeSpec{
				Action: "grant", PrincipalName: "analyst", Host: "%",
				Scope: "column", Database: "crm", ObjectName: "users",
				Privileges: []string{"SELECT", "UPDATE"}, Columns: []string{"email", "phone"},
			},
			want: "GRANT SELECT (`email`, `phone`), UPDATE (`email`, `phone`) ON `crm`.`users` TO 'analyst'@'%'",
		},
		{
			engine: "tidb",
			spec: ChangeSpec{
				Action: "revoke", PrincipalName: "analyst", Host: "%",
				Scope: "column", Database: "crm", ObjectName: "users",
				Privileges: []string{"UPDATE"}, Columns: []string{"phone"},
			},
			want: "REVOKE UPDATE (`phone`) ON `crm`.`users` FROM 'analyst'@'%'",
		},
		{
			engine: "postgresql",
			spec: ChangeSpec{
				Action: "grant", PrincipalName: "analyst",
				Scope: "column", Schema: "public", ObjectName: "users",
				Privileges: []string{"SELECT"}, Columns: []string{"email", "phone"},
			},
			want: `GRANT SELECT ("email", "phone") ON TABLE "public"."users" TO "analyst"`,
		},
		{
			engine: "kingbase",
			spec: ChangeSpec{
				Action: "revoke", PrincipalName: "analyst",
				Scope: "column", Schema: "public", ObjectName: "users",
				Privileges: []string{"SELECT"}, Columns: []string{"email"},
			},
			want: `REVOKE SELECT ("email") ON TABLE "public"."users" FROM "analyst"`,
		},
		{
			engine: "mssql",
			spec: ChangeSpec{
				Action: "grant", PrincipalName: "analyst",
				Scope: "column", Schema: "dbo", ObjectName: "users",
				Privileges: []string{"SELECT"}, Columns: []string{"email"},
			},
			want: `GRANT SELECT ([email]) ON [dbo].[users] TO [analyst]`,
		},
		{
			engine: "oracle",
			spec: ChangeSpec{
				Action: "grant", PrincipalName: "ANALYST",
				Scope: "column", Schema: "CRM", ObjectName: "USERS",
				Privileges: []string{"UPDATE"}, Columns: []string{"EMAIL"},
			},
			want: `GRANT UPDATE ("EMAIL") ON "CRM"."USERS" TO "ANALYST"`,
		},
	}

	for _, tc := range cases {
		plan, err := BuildPlan(tc.engine, tc.spec, "")
		if err != nil {
			t.Fatalf("%s column-level %s failed: %v", tc.engine, tc.spec.Action, err)
		}
		got := strings.Join(plan.PreviewStatements, "\n")
		if got != tc.want {
			t.Fatalf("%s column-level %s mismatch:\ngot:  %s\nwant: %s", tc.engine, tc.spec.Action, got, tc.want)
		}
	}
}
