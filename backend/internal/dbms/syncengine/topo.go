package syncengine

import (
	"fmt"
	"slices"
	"strings"
)

// TopoSortTables orders tables via Kahn's algorithm so every referenced parent table
// appears before its child tables. Self-references are ignored. If foreign-key cycles exist,
// cyclic tables are appended deterministically and a clear Chinese warning is returned.
//
// deps maps childTable -> list of parentTables it depends on (references via FK).
func TopoSortTables(tables []string, deps map[string][]string) ([]string, []string) {
	if len(tables) == 0 {
		return []string{}, nil
	}

	// Preserve canonical table casing while matching case-insensitively.
	canonical := make(map[string]string, len(tables))
	unique := make([]string, 0, len(tables))
	for _, raw := range tables {
		name := strings.TrimSpace(raw)
		if name == "" {
			continue
		}
		key := strings.ToLower(name)
		if _, exists := canonical[key]; !exists {
			canonical[key] = name
			unique = append(unique, key)
		}
	}
	slices.Sort(unique)

	inDegree := make(map[string]int, len(unique))
	children := make(map[string][]string, len(unique))
	for _, k := range unique {
		inDegree[k] = 0
	}

	// Build directed edge parent -> child (parent must precede child).
	for childRaw, parentList := range deps {
		childKey := strings.ToLower(strings.TrimSpace(childRaw))
		if _, ok := canonical[childKey]; !ok {
			continue
		}
		seenParent := map[string]bool{}
		for _, parentRaw := range parentList {
			parentKey := strings.ToLower(strings.TrimSpace(parentRaw))
			if parentKey == "" || parentKey == childKey || seenParent[parentKey] {
				continue
			}
			if _, ok := canonical[parentKey]; !ok {
				continue
			}
			seenParent[parentKey] = true
			children[parentKey] = append(children[parentKey], childKey)
			inDegree[childKey]++
		}
	}
	for p := range children {
		slices.Sort(children[p])
	}

	ready := make([]string, 0, len(unique))
	for _, k := range unique {
		if inDegree[k] == 0 {
			ready = append(ready, k)
		}
	}
	slices.Sort(ready)

	orderKeys := make([]string, 0, len(unique))
	for len(ready) > 0 {
		cur := ready[0]
		ready = ready[1:]
		orderKeys = append(orderKeys, cur)
		for _, ch := range children[cur] {
			inDegree[ch]--
			if inDegree[ch] == 0 {
				ready = append(ready, ch)
			}
		}
		slices.Sort(ready)
	}

	var warnings []string
	if len(orderKeys) < len(unique) {
		placed := make(map[string]bool, len(orderKeys))
		for _, k := range orderKeys {
			placed[k] = true
		}
		var cyclic []string
		for _, k := range unique {
			if !placed[k] {
				cyclic = append(cyclic, canonical[k])
				orderKeys = append(orderKeys, k)
			}
		}
		warnings = append(warnings, fmt.Sprintf("检测到外键循环依赖（涉及表：%s），已按确定性顺序回退排列，执行时请注意延迟或临时关闭外键约束校验", strings.Join(cyclic, ", ")))
	}

	order := make([]string, len(orderKeys))
	for i, k := range orderKeys {
		order[i] = canonical[k]
	}
	return order, warnings
}
