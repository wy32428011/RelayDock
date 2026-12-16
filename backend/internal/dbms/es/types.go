// Package es implements RelayDock's pure-Go lightweight Elasticsearch console
// (cluster health, indices, mappings, tabular read-only search, and guarded REST requests).
package es

// ClusterHealthParams mirrors DbEsClusterHealthParams.
type ClusterHealthParams struct {
	ConnectionID string `json:"connectionId"`
}

// ClusterHealthResult mirrors DbEsClusterHealthResult.
type ClusterHealthResult struct {
	ClusterName         string `json:"clusterName"`
	Status              string `json:"status"` // green | yellow | red | unknown
	Version             string `json:"version,omitempty"`
	NumberOfNodes       int    `json:"numberOfNodes"`
	ActivePrimaryShards int    `json:"activePrimaryShards"`
	ActiveShards        int    `json:"activeShards"`
	RelocatingShards    int    `json:"relocatingShards"`
	InitializingShards  int    `json:"initializingShards"`
	UnassignedShards    int    `json:"unassignedShards"`
}

// IndexSummary mirrors DbEsIndexSummary.
type IndexSummary struct {
	Name           string   `json:"name"`
	Health         string   `json:"health"` // green | yellow | red | unknown
	Status         string   `json:"status"`
	UUID           string   `json:"uuid,omitempty"`
	PrimaryShards  int      `json:"primaryShards"`
	ReplicaShards  int      `json:"replicaShards"`
	DocsCount      int64    `json:"docsCount"`
	DocsDeleted    *int64   `json:"docsDeleted,omitempty"`
	StoreSizeBytes *int64   `json:"storeSizeBytes,omitempty"`
	StoreSize      string   `json:"storeSize,omitempty"`
	Aliases        []string `json:"aliases,omitempty"`
}

// ListIndicesParams mirrors DbEsListIndicesParams.
type ListIndicesParams struct {
	ConnectionID string `json:"connectionId"`
	Pattern      string `json:"pattern,omitempty"`
}

// ListIndicesResult mirrors DbEsListIndicesResult.
type ListIndicesResult struct {
	Indices []IndexSummary `json:"indices"`
}

// GetMappingParams mirrors DbEsGetMappingParams.
type GetMappingParams struct {
	ConnectionID string `json:"connectionId"`
	Index        string `json:"index"`
}

// GetMappingResult mirrors DbEsGetMappingResult.
type GetMappingResult struct {
	Index        string `json:"index"`
	MappingJSON  string `json:"mappingJson"`
	SettingsJSON string `json:"settingsJson,omitempty"`
}

// Hit mirrors DbEsHit.
type Hit struct {
	Index      string              `json:"index"`
	ID         string              `json:"id"`
	Score      *float64            `json:"score,omitempty"`
	Source     map[string]any      `json:"source"`
	SourceJSON string              `json:"sourceJson,omitempty"`
	Highlight  map[string][]string `json:"highlight,omitempty"`
}

// SearchParams mirrors DbEsSearchParams.
type SearchParams struct {
	ConnectionID string `json:"connectionId"`
	Index        string `json:"index"`
	QueryJSON    string `json:"queryJson,omitempty"`
	From         *int   `json:"from,omitempty"`
	Size         *int   `json:"size,omitempty"`
}

// SearchResult mirrors DbEsSearchResult.
type SearchResult struct {
	Total    int64    `json:"total"`
	TookMs   int64    `json:"tookMs"`
	TimedOut bool     `json:"timedOut"`
	Columns  []string `json:"columns"`
	Hits     []Hit    `json:"hits"`
}

// RequestParams mirrors DbEsRequestParams.
type RequestParams struct {
	ConnectionID string `json:"connectionId"`
	Method       string `json:"method"`
	Path         string `json:"path"`
	BodyJSON     string `json:"bodyJson,omitempty"`
	Confirmed    bool   `json:"confirmed,omitempty"`
}

// RequestResult mirrors DbEsRequestResult.
type RequestResult struct {
	StatusCode int    `json:"statusCode"`
	ElapsedMs  int64  `json:"elapsedMs"`
	BodyJSON   string `json:"bodyJson"`
	Truncated  bool   `json:"truncated"`
}
