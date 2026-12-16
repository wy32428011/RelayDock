// Package admin implements Phase 3 database user, role, and fine-grained privilege
// administration across MySQL/MariaDB, PostgreSQL, MSSQL, Oracle, MongoDB, and Redis ACL,
// with strict credential isolation (*** in preview/logs, memory-only password injection with clear()).
package admin

import (
	"context"

	"remoteinstaller.local/core/internal/dbms/driver"
)

// ConnResolver resolves a saved connection ID into a driver.ResolvedConfig.
type ConnResolver func(ctx context.Context, connectionID, databaseOverride, schemaOverride string, forceReadOnly bool) (driver.ResolvedConfig, error)

// UserInfo mirrors DbUserInfo in packages/protocol/index.ts.
type UserInfo struct {
	Name            string         `json:"name"`
	Host            string         `json:"host,omitempty"`
	Database        string         `json:"database,omitempty"`
	Kind            string         `json:"kind"` // always "user"
	Locked          bool           `json:"locked,omitempty"`
	Superuser       bool           `json:"superuser,omitempty"`
	CanLogin        *bool          `json:"canLogin,omitempty"`
	AuthPlugin      string         `json:"authPlugin,omitempty"`
	Roles           []string       `json:"roles,omitempty"`
	MaxConnections  *int64         `json:"maxConnections,omitempty"`
	PasswordExpired bool           `json:"passwordExpired,omitempty"`
	ValidUntil      string         `json:"validUntil,omitempty"`
	ACLRules        []string       `json:"aclRules,omitempty"`
	Extra           map[string]any `json:"extra,omitempty"`
}

// RoleInfo mirrors DbRoleInfo in packages/protocol/index.ts.
type RoleInfo struct {
	Name          string         `json:"name"`
	Host          string         `json:"host,omitempty"`
	Database      string         `json:"database,omitempty"`
	Kind          string         `json:"kind"` // always "role"
	Superuser     bool           `json:"superuser,omitempty"`
	Inherit       *bool          `json:"inherit,omitempty"`
	CanCreateDB   bool           `json:"canCreateDb,omitempty"`
	CanCreateRole bool           `json:"canCreateRole,omitempty"`
	Members       []string       `json:"members,omitempty"`
	MemberOf      []string       `json:"memberOf,omitempty"`
	Builtin       bool           `json:"builtin,omitempty"`
	Extra         map[string]any `json:"extra,omitempty"`
}

// PrivilegeGrant mirrors DbPrivilegeGrant.
type PrivilegeGrant struct {
	Scope           string   `json:"scope"`
	Database        string   `json:"database,omitempty"`
	Schema          string   `json:"schema,omitempty"`
	ObjectKind      string   `json:"objectKind,omitempty"`
	ObjectName      string   `json:"objectName,omitempty"`
	Columns         []string `json:"columns,omitempty"`
	Privileges      []string `json:"privileges"`
	WithGrantOption bool     `json:"withGrantOption,omitempty"`
	RawStatement    string   `json:"rawStatement,omitempty"`
}

// ChangeSpec mirrors DbAdminChangeSpec (intentionally contains NO password field).
type ChangeSpec struct {
	Action          string   `json:"action"`
	PrincipalName   string   `json:"principalName"`
	Host            string   `json:"host,omitempty"`
	PrincipalKind   string   `json:"principalKind,omitempty"` // "user" | "role"
	AuthPlugin      string   `json:"authPlugin,omitempty"`
	HasPassword     bool     `json:"hasPassword,omitempty"`
	Locked          *bool    `json:"locked,omitempty"`
	Superuser       *bool    `json:"superuser,omitempty"`
	CanLogin        *bool    `json:"canLogin,omitempty"`
	CanCreateDB     *bool    `json:"canCreateDb,omitempty"`
	CanCreateRole   *bool    `json:"canCreateRole,omitempty"`
	MaxConnections  *int64   `json:"maxConnections,omitempty"`
	ValidUntil      string   `json:"validUntil,omitempty"`
	Roles           []string `json:"roles,omitempty"`
	Scope           string   `json:"scope,omitempty"`
	Database        string   `json:"database,omitempty"`
	Schema          string   `json:"schema,omitempty"`
	ObjectKind      string   `json:"objectKind,omitempty"`
	ObjectName      string   `json:"objectName,omitempty"`
	Columns         []string `json:"columns,omitempty"`
	Privileges      []string `json:"privileges,omitempty"`
	WithGrantOption bool     `json:"withGrantOption,omitempty"`
	RedisACLRules   []string `json:"redisAclRules,omitempty"`
	SourceUser      string   `json:"sourceUser,omitempty"`
	SourceHost      string   `json:"sourceHost,omitempty"`
	CopyGrants      *bool    `json:"copyGrants,omitempty"`
	IfExists        bool     `json:"ifExists,omitempty"`
	IfNotExists     bool     `json:"ifNotExists,omitempty"`
}

// ListUsersResult mirrors db.admin.listUsers response.
type ListUsersResult struct {
	Users  []UserInfo `json:"users"`
	Engine string     `json:"engine"`
}

// ListRolesResult mirrors db.admin.listRoles response.
type ListRolesResult struct {
	Roles  []RoleInfo `json:"roles"`
	Engine string     `json:"engine"`
}

// InspectGrantsParams mirrors DbAdminInspectGrantsParams.
type InspectGrantsParams struct {
	ConnectionID  string `json:"connectionId"`
	PrincipalName string `json:"principalName"`
	Host          string `json:"host,omitempty"`
	PrincipalKind string `json:"principalKind,omitempty"`
}

// InspectGrantsResult mirrors DbAdminInspectGrantsResult.
type InspectGrantsResult struct {
	Principal           any              `json:"principal"`
	Grants              []PrivilegeGrant `json:"grants"`
	AvailablePrivileges []string         `json:"availablePrivileges"`
	RawCommands         []string         `json:"rawCommands,omitempty"`
}

// PreviewGrantDDLParams mirrors DbAdminPreviewGrantDDLParams.
type PreviewGrantDDLParams struct {
	ConnectionID string     `json:"connectionId"`
	Change       ChangeSpec `json:"change"`
}

// PreviewGrantDDLResult mirrors DbAdminPreviewGrantDDLResult.
type PreviewGrantDDLResult struct {
	Statements  []string `json:"statements"`
	Warnings    []string `json:"warnings"`
	Destructive bool     `json:"destructive"`
}

// ApplyGrantDDLParams mirrors DbAdminApplyGrantDDLParams.
type ApplyGrantDDLParams struct {
	ConnectionID string     `json:"connectionId"`
	Change       ChangeSpec `json:"change"`
	Password     string     `json:"password,omitempty"`
	Confirmed    bool       `json:"confirmed,omitempty"`
}

// ApplyGrantDDLResult mirrors DbAdminApplyGrantDDLResult.
type ApplyGrantDDLResult struct {
	Applied   int    `json:"applied"`
	Summary   string `json:"summary"`
	ElapsedMs int64  `json:"elapsedMs"`
}
