package datagen

import (
	"fmt"
	"math/rand/v2"
	"regexp/syntax"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/rpc"
)

const (
	regexMaxPatternLen  = 256
	regexMaxDepth       = 24
	regexMaxRepeat      = 16
	regexMaxOutputBytes = 256
	regexMaxSteps       = 1500
	regexDeadline       = 50 * time.Millisecond
)

type compiledRegexGen struct {
	ast *syntax.Regexp
}

func compileRegexGen(pattern string) (*compiledRegexGen, error) {
	pattern = strings.TrimSpace(pattern)
	if pattern == "" {
		return nil, rpc.Error("BAD_PARAMS", "regex 生成器需要提供非空的正则表达式 pattern")
	}
	if len(pattern) > regexMaxPatternLen {
		return nil, rpc.Error("BAD_PARAMS", fmt.Sprintf("regex pattern 长度不能超过 %d 字节", regexMaxPatternLen))
	}
	ast, err := syntax.Parse(pattern, syntax.Perl)
	if err != nil {
		return nil, rpc.Error("BAD_PARAMS", "regex pattern 语法无效："+err.Error())
	}
	if nodes := countASTNodes(ast, 0); nodes > 256 {
		return nil, rpc.Error("BAD_PARAMS", "regex pattern 过于复杂，请简化表达式（防 ReDoS 保护）")
	}
	return &compiledRegexGen{ast: ast}, nil
}

func countASTNodes(re *syntax.Regexp, depth int) int {
	if re == nil || depth > regexMaxDepth {
		return 1000
	}
	n := 1
	for _, sub := range re.Sub {
		n += countASTNodes(sub, depth+1)
		if n > 512 {
			return n
		}
	}
	return n
}

func (g *compiledRegexGen) generate(rng *rand.Rand) (string, error) {
	var b strings.Builder
	steps := 0
	deadline := time.Now().Add(regexDeadline)
	if err := g.walk(g.ast, rng, &b, 0, &steps, deadline); err != nil {
		return "", err
	}
	return b.String(), nil
}

func (g *compiledRegexGen) walk(re *syntax.Regexp, rng *rand.Rand, out *strings.Builder, depth int, steps *int, deadline time.Time) error {
	if re == nil {
		return nil
	}
	*steps++
	if *steps > regexMaxSteps || depth > regexMaxDepth {
		return rpc.Error("BAD_PARAMS", "regex 生成超过安全步数/深度上限，请简化表达式")
	}
	if *steps%64 == 0 && time.Now().After(deadline) {
		return rpc.Error("BAD_PARAMS", "regex 生成超过时间上限，请简化表达式")
	}
	if out.Len() >= regexMaxOutputBytes {
		return nil
	}

	switch re.Op {
	case syntax.OpNoMatch:
		return nil
	case syntax.OpEmptyMatch, syntax.OpBeginLine, syntax.OpEndLine, syntax.OpBeginText, syntax.OpEndText, syntax.OpWordBoundary, syntax.OpNoWordBoundary:
		return nil
	case syntax.OpLiteral:
		for _, r := range re.Rune {
			if out.Len() >= regexMaxOutputBytes {
				break
			}
			out.WriteRune(r)
		}
		return nil
	case syntax.OpCharClass:
		if r, ok := pickFromCharClass(re.Rune, rng); ok {
			out.WriteRune(r)
		}
		return nil
	case syntax.OpAnyCharNotNL, syntax.OpAnyChar:
		const printable = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-"
		out.WriteByte(printable[rng.IntN(len(printable))])
		return nil
	case syntax.OpCapture:
		if len(re.Sub) > 0 {
			return g.walk(re.Sub[0], rng, out, depth+1, steps, deadline)
		}
		return nil
	case syntax.OpConcat:
		for _, sub := range re.Sub {
			if err := g.walk(sub, rng, out, depth+1, steps, deadline); err != nil {
				return err
			}
			if out.Len() >= regexMaxOutputBytes {
				break
			}
		}
		return nil
	case syntax.OpAlternate:
		if len(re.Sub) == 0 {
			return nil
		}
		chosen := re.Sub[rng.IntN(len(re.Sub))]
		return g.walk(chosen, rng, out, depth+1, steps, deadline)
	case syntax.OpQuest:
		if len(re.Sub) > 0 && rng.IntN(2) == 1 {
			return g.walk(re.Sub[0], rng, out, depth+1, steps, deadline)
		}
		return nil
	case syntax.OpStar:
		if len(re.Sub) == 0 {
			return nil
		}
		cnt := rng.IntN(5) // bounded 0..4
		for i := 0; i < cnt && out.Len() < regexMaxOutputBytes; i++ {
			if err := g.walk(re.Sub[0], rng, out, depth+1, steps, deadline); err != nil {
				return err
			}
		}
		return nil
	case syntax.OpPlus:
		if len(re.Sub) == 0 {
			return nil
		}
		cnt := 1 + rng.IntN(5) // bounded 1..5
		for i := 0; i < cnt && out.Len() < regexMaxOutputBytes; i++ {
			if err := g.walk(re.Sub[0], rng, out, depth+1, steps, deadline); err != nil {
				return err
			}
		}
		return nil
	case syntax.OpRepeat:
		if len(re.Sub) == 0 {
			return nil
		}
		lo := re.Min
		if lo < 0 {
			lo = 0
		}
		if lo > regexMaxRepeat {
			lo = regexMaxRepeat
		}
		hi := re.Max
		if hi < 0 || hi > regexMaxRepeat {
			hi = max(lo, min(lo+4, regexMaxRepeat))
		}
		if hi < lo {
			hi = lo
		}
		cnt := lo
		if hi > lo {
			cnt += rng.IntN(hi - lo + 1)
		}
		for i := 0; i < cnt && out.Len() < regexMaxOutputBytes; i++ {
			if err := g.walk(re.Sub[0], rng, out, depth+1, steps, deadline); err != nil {
				return err
			}
		}
		return nil
	}
	return nil
}

func pickFromCharClass(ranges []rune, rng *rand.Rand) (rune, bool) {
	if len(ranges) < 2 {
		return 0, false
	}
	// Restrict huge Unicode ranges (like negated classes) to printable ASCII for realistic DB values.
	type span struct {
		lo, hi rune
		size   int64
	}
	var spans []span
	var total int64
	for i := 0; i+1 < len(ranges); i += 2 {
		lo, hi := ranges[i], ranges[i+1]
		if hi < 0x20 {
			continue
		}
		if lo < 0x20 {
			lo = 0x20
		}
		if hi > 0x7e && lo <= 0x7e {
			hi = 0x7e
		}
		if lo > hi {
			continue
		}
		sz := int64(hi-lo) + 1
		if sz > 256 {
			hi = lo + 255
			sz = 256
		}
		spans = append(spans, span{lo: lo, hi: hi, size: sz})
		total += sz
	}
	if total <= 0 {
		// Fallback to original first rune
		return ranges[0], true
	}
	pick := rng.Int64N(total)
	for _, sp := range spans {
		if pick < sp.size {
			return sp.lo + rune(pick), true
		}
		pick -= sp.size
	}
	return spans[0].lo, true
}
