package bi

import (
	"fmt"
	"math"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/rpc"
)

const (
	maxCalcExprBytes  = 2048
	maxCalcExprTokens = 256
	maxCalcExprDepth  = 32
	maxCalcFields     = 64
)

type calcTokKind int

const (
	ctEOF calcTokKind = iota
	ctNumber
	ctString
	ctIdent
	ctQuotedIdent
	ctLParen
	ctRParen
	ctComma
	ctPlus
	ctMinus
	ctStar
	ctSlash
	ctPercent
	ctEQ
	ctNEQ
	ctLT
	ctLTE
	ctGT
	ctGTE
	ctAnd
	ctOr
	ctNot
)

type calcToken struct {
	kind       calcTokKind
	text       string
	numVal     float64
	isInt      bool
	doubleQuot bool
}

var allowedCalcFunctions = map[string]struct{}{
	"abs":      {},
	"round":    {},
	"ceil":     {},
	"floor":    {},
	"coalesce": {},
	"nullif":   {},
	"if":       {},
	"concat":   {},
	"lower":    {},
	"upper":    {},
	"length":   {},
	"substr":   {},
}

func tokenizeCalcExpr(src string) ([]calcToken, error) {
	if len(src) > maxCalcExprBytes {
		return nil, rpc.Error("BAD_PARAMS", "计算字段表达式长度超出限制（最多 2048 字节）")
	}
	var tokens []calcToken
	i := 0
	n := len(src)

	push := func(tok calcToken) error {
		if len(tokens) >= maxCalcExprTokens {
			return rpc.Error("BAD_PARAMS", "计算字段表达式过于复杂（Token 数量超限）")
		}
		tokens = append(tokens, tok)
		return nil
	}

	for i < n {
		r, size := utf8.DecodeRuneInString(src[i:])
		if unicode.IsSpace(r) {
			i += size
			continue
		}
		if r == 0 || unicode.IsControl(r) {
			return nil, rpc.Error("BAD_PARAMS", "计算字段表达式包含非法控制字符")
		}

		// Two-character operators.
		if i+1 < n {
			two := src[i : i+2]
			switch two {
			case "==":
				if err := push(calcToken{kind: ctEQ, text: two}); err != nil {
					return nil, err
				}
				i += 2
				continue
			case "!=", "<>":
				if err := push(calcToken{kind: ctNEQ, text: two}); err != nil {
					return nil, err
				}
				i += 2
				continue
			case "<=":
				if err := push(calcToken{kind: ctLTE, text: two}); err != nil {
					return nil, err
				}
				i += 2
				continue
			case ">=":
				if err := push(calcToken{kind: ctGTE, text: two}); err != nil {
					return nil, err
				}
				i += 2
				continue
			case "&&":
				if err := push(calcToken{kind: ctAnd, text: two}); err != nil {
					return nil, err
				}
				i += 2
				continue
			case "||":
				if err := push(calcToken{kind: ctOr, text: two}); err != nil {
					return nil, err
				}
				i += 2
				continue
			}
		}

		switch src[i] {
		case '(':
			if err := push(calcToken{kind: ctLParen, text: "("}); err != nil {
				return nil, err
			}
			i++
			continue
		case ')':
			if err := push(calcToken{kind: ctRParen, text: ")"}); err != nil {
				return nil, err
			}
			i++
			continue
		case ',':
			if err := push(calcToken{kind: ctComma, text: ","}); err != nil {
				return nil, err
			}
			i++
			continue
		case '+':
			if err := push(calcToken{kind: ctPlus, text: "+"}); err != nil {
				return nil, err
			}
			i++
			continue
		case '-':
			if err := push(calcToken{kind: ctMinus, text: "-"}); err != nil {
				return nil, err
			}
			i++
			continue
		case '*':
			if err := push(calcToken{kind: ctStar, text: "*"}); err != nil {
				return nil, err
			}
			i++
			continue
		case '/':
			if err := push(calcToken{kind: ctSlash, text: "/"}); err != nil {
				return nil, err
			}
			i++
			continue
		case '%':
			if err := push(calcToken{kind: ctPercent, text: "%"}); err != nil {
				return nil, err
			}
			i++
			continue
		case '=':
			if err := push(calcToken{kind: ctEQ, text: "="}); err != nil {
				return nil, err
			}
			i++
			continue
		case '<':
			if err := push(calcToken{kind: ctLT, text: "<"}); err != nil {
				return nil, err
			}
			i++
			continue
		case '>':
			if err := push(calcToken{kind: ctGT, text: ">"}); err != nil {
				return nil, err
			}
			i++
			continue
		case '!':
			if err := push(calcToken{kind: ctNot, text: "!"}); err != nil {
				return nil, err
			}
			i++
			continue
		case '\'':
			s, nextIdx, err := scanQuotedCalcString(src, i, '\'')
			if err != nil {
				return nil, err
			}
			if err := push(calcToken{kind: ctString, text: s}); err != nil {
				return nil, err
			}
			i = nextIdx
			continue
		case '"':
			s, nextIdx, err := scanQuotedCalcString(src, i, '"')
			if err != nil {
				return nil, err
			}
			if err := push(calcToken{kind: ctString, text: s, doubleQuot: true}); err != nil {
				return nil, err
			}
			i = nextIdx
			continue
		case '`':
			s, nextIdx, err := scanQuotedCalcIdent(src, i, '`')
			if err != nil {
				return nil, err
			}
			if err := push(calcToken{kind: ctQuotedIdent, text: s}); err != nil {
				return nil, err
			}
			i = nextIdx
			continue
		case '[':
			s, nextIdx, err := scanQuotedCalcIdent(src, i, ']')
			if err != nil {
				return nil, err
			}
			if err := push(calcToken{kind: ctQuotedIdent, text: s}); err != nil {
				return nil, err
			}
			i = nextIdx
			continue
		}

		// Number literal.
		if (src[i] >= '0' && src[i] <= '9') || (src[i] == '.' && i+1 < n && src[i+1] >= '0' && src[i+1] <= '9') {
			start := i
			hasDot := false
			for i < n {
				ch := src[i]
				if ch >= '0' && ch <= '9' {
					i++
				} else if ch == '.' && !hasDot {
					hasDot = true
					i++
				} else {
					break
				}
			}
			rawNum := src[start:i]
			fv, err := strconv.ParseFloat(rawNum, 64)
			if err != nil || math.IsNaN(fv) || math.IsInf(fv, 0) {
				return nil, rpc.Error("BAD_PARAMS", fmt.Sprintf("计算字段数值字面量无效：%q", rawNum))
			}
			if err := push(calcToken{kind: ctNumber, text: rawNum, numVal: fv, isInt: !hasDot}); err != nil {
				return nil, err
			}
			continue
		}

		// Identifier or keyword (letters, underscore, CJK unicode letters).
		if unicode.IsLetter(r) || r == '_' {
			start := i
			for i < n {
				nr, nsz := utf8.DecodeRuneInString(src[i:])
				if unicode.IsLetter(nr) || unicode.IsDigit(nr) || nr == '_' {
					i += nsz
				} else {
					break
				}
			}
			word := src[start:i]
			switch strings.ToUpper(word) {
			case "AND":
				if err := push(calcToken{kind: ctAnd, text: word}); err != nil {
					return nil, err
				}
			case "OR":
				if err := push(calcToken{kind: ctOr, text: word}); err != nil {
					return nil, err
				}
			case "NOT":
				if err := push(calcToken{kind: ctNot, text: word}); err != nil {
					return nil, err
				}
			default:
				if err := push(calcToken{kind: ctIdent, text: word}); err != nil {
					return nil, err
				}
			}
			continue
		}

		return nil, rpc.Error("BAD_PARAMS", fmt.Sprintf("计算字段表达式包含不受支持的字符 %q", string(r)))
	}

	tokens = append(tokens, calcToken{kind: ctEOF})
	return tokens, nil
}

func scanQuotedCalcString(src string, start int, quote byte) (string, int, error) {
	var b strings.Builder
	i := start + 1
	for i < len(src) {
		ch := src[i]
		if ch == '\\' && i+1 < len(src) {
			next := src[i+1]
			switch next {
			case 'n':
				b.WriteByte('\n')
			case 't':
				b.WriteByte('\t')
			case 'r':
				b.WriteByte('\r')
			default:
				b.WriteByte(next)
			}
			i += 2
			continue
		}
		if ch == quote {
			if i+1 < len(src) && src[i+1] == quote {
				b.WriteByte(quote)
				i += 2
				continue
			}
			return b.String(), i + 1, nil
		}
		b.WriteByte(ch)
		i++
	}
	return "", 0, rpc.Error("BAD_PARAMS", "计算字段表达式存在未闭合的字符串字面量")
}

func scanQuotedCalcIdent(src string, start int, closeCh byte) (string, int, error) {
	var b strings.Builder
	i := start + 1
	for i < len(src) {
		if src[i] == closeCh {
			if i+1 < len(src) && src[i+1] == closeCh {
				b.WriteByte(closeCh)
				i += 2
				continue
			}
			name := strings.TrimSpace(b.String())
			if name == "" {
				return "", 0, rpc.Error("BAD_PARAMS", "计算字段表达式中的列引用不能为空")
			}
			return name, i + 1, nil
		}
		b.WriteByte(src[i])
		i++
	}
	return "", 0, rpc.Error("BAD_PARAMS", "计算字段表达式存在未闭合的列标识符")
}

type calcNode interface {
	eval(row []any, colIdx map[string]int) any
	collectCols(dst map[string]bool)
}

type calcLitNode struct {
	val        any
	doubleQuot bool // may resolve as column if present in row
}

func (n *calcLitNode) eval(row []any, colIdx map[string]int) any {
	if n.doubleQuot {
		if s, ok := n.val.(string); ok {
			if idx, exists := colIdx[strings.ToLower(s)]; exists && idx >= 0 && idx < len(row) {
				return row[idx]
			}
		}
	}
	return n.val
}

func (n *calcLitNode) collectCols(map[string]bool) {}

type calcColNode struct {
	name string
}

func (n *calcColNode) eval(row []any, colIdx map[string]int) any {
	idx, ok := colIdx[strings.ToLower(n.name)]
	if !ok || idx < 0 || idx >= len(row) {
		return nil
	}
	return row[idx]
}

func (n *calcColNode) collectCols(dst map[string]bool) {
	dst[strings.ToLower(n.name)] = true
}

type calcUnaryNode struct {
	op   calcTokKind
	expr calcNode
}

func (n *calcUnaryNode) eval(row []any, colIdx map[string]int) any {
	v := n.expr.eval(row, colIdx)
	switch n.op {
	case ctPlus:
		if f, ok := toFloat64(v); ok {
			return f
		}
		return nil
	case ctMinus:
		if f, ok := toFloat64(v); ok {
			return -f
		}
		return nil
	case ctNot:
		return !isTruthy(v)
	default:
		return nil
	}
}

func (n *calcUnaryNode) collectCols(dst map[string]bool) {
	n.expr.collectCols(dst)
}

type calcBinaryNode struct {
	op    calcTokKind
	left  calcNode
	right calcNode
}

func (n *calcBinaryNode) eval(row []any, colIdx map[string]int) any {
	switch n.op {
	case ctAnd:
		return isTruthy(n.left.eval(row, colIdx)) && isTruthy(n.right.eval(row, colIdx))
	case ctOr:
		return isTruthy(n.left.eval(row, colIdx)) || isTruthy(n.right.eval(row, colIdx))
	}

	lv := n.left.eval(row, colIdx)
	rv := n.right.eval(row, colIdx)

	switch n.op {
	case ctPlus:
		lf, okL := toFloat64(lv)
		rf, okR := toFloat64(rv)
		if okL && okR {
			return normalizeNumResult(lf + rf)
		}
		if lv == nil && rv == nil {
			return nil
		}
		return scalarToString(lv) + scalarToString(rv)
	case ctMinus:
		lf, okL := toFloat64(lv)
		rf, okR := toFloat64(rv)
		if !okL || !okR {
			return nil
		}
		return normalizeNumResult(lf - rf)
	case ctStar:
		lf, okL := toFloat64(lv)
		rf, okR := toFloat64(rv)
		if !okL || !okR {
			return nil
		}
		return normalizeNumResult(lf * rf)
	case ctSlash:
		lf, okL := toFloat64(lv)
		rf, okR := toFloat64(rv)
		if !okL || !okR || rf == 0 {
			return nil
		}
		return normalizeNumResult(lf / rf)
	case ctPercent:
		lf, okL := toFloat64(lv)
		rf, okR := toFloat64(rv)
		if !okL || !okR || rf == 0 {
			return nil
		}
		return normalizeNumResult(math.Mod(lf, rf))
	case ctEQ:
		if lv == nil && rv == nil {
			return true
		}
		if lv == nil || rv == nil {
			return false
		}
		return compareScalar(lv, rv) == 0
	case ctNEQ:
		if lv == nil && rv == nil {
			return false
		}
		if lv == nil || rv == nil {
			return true
		}
		return compareScalar(lv, rv) != 0
	case ctLT:
		if lv == nil || rv == nil {
			return false
		}
		return compareScalar(lv, rv) < 0
	case ctLTE:
		if lv == nil || rv == nil {
			return false
		}
		return compareScalar(lv, rv) <= 0
	case ctGT:
		if lv == nil || rv == nil {
			return false
		}
		return compareScalar(lv, rv) > 0
	case ctGTE:
		if lv == nil || rv == nil {
			return false
		}
		return compareScalar(lv, rv) >= 0
	default:
		return nil
	}
}

func (n *calcBinaryNode) collectCols(dst map[string]bool) {
	n.left.collectCols(dst)
	n.right.collectCols(dst)
}

type calcCallNode struct {
	name string
	args []calcNode
}

func (n *calcCallNode) eval(row []any, colIdx map[string]int) any {
	switch n.name {
	case "if":
		if len(n.args) < 2 {
			return nil
		}
		if isTruthy(n.args[0].eval(row, colIdx)) {
			return n.args[1].eval(row, colIdx)
		}
		if len(n.args) >= 3 {
			return n.args[2].eval(row, colIdx)
		}
		return nil

	case "coalesce":
		for _, a := range n.args {
			v := a.eval(row, colIdx)
			if v != nil {
				return v
			}
		}
		return nil

	case "nullif":
		if len(n.args) < 2 {
			return nil
		}
		a := n.args[0].eval(row, colIdx)
		if a == nil {
			return nil
		}
		b := n.args[1].eval(row, colIdx)
		if b != nil && compareScalar(a, b) == 0 {
			return nil
		}
		return a

	case "abs":
		if len(n.args) < 1 {
			return nil
		}
		if f, ok := toFloat64(n.args[0].eval(row, colIdx)); ok {
			return normalizeNumResult(math.Abs(f))
		}
		return nil

	case "round":
		if len(n.args) < 1 {
			return nil
		}
		f, ok := toFloat64(n.args[0].eval(row, colIdx))
		if !ok {
			return nil
		}
		digits := 0
		if len(n.args) >= 2 {
			if d, okD := toFloat64(n.args[1].eval(row, colIdx)); okD {
				digits = int(math.Trunc(d))
				if digits < 0 {
					digits = 0
				}
				if digits > 10 {
					digits = 10
				}
			}
		}
		pow := math.Pow(10, float64(digits))
		return normalizeNumResult(math.Round(f*pow) / pow)

	case "ceil":
		if len(n.args) < 1 {
			return nil
		}
		if f, ok := toFloat64(n.args[0].eval(row, colIdx)); ok {
			return normalizeNumResult(math.Ceil(f))
		}
		return nil

	case "floor":
		if len(n.args) < 1 {
			return nil
		}
		if f, ok := toFloat64(n.args[0].eval(row, colIdx)); ok {
			return normalizeNumResult(math.Floor(f))
		}
		return nil

	case "concat":
		var b strings.Builder
		for _, a := range n.args {
			v := a.eval(row, colIdx)
			if v != nil {
				b.WriteString(scalarToString(v))
			}
		}
		return b.String()

	case "lower":
		if len(n.args) < 1 {
			return nil
		}
		v := n.args[0].eval(row, colIdx)
		if v == nil {
			return nil
		}
		return strings.ToLower(scalarToString(v))

	case "upper":
		if len(n.args) < 1 {
			return nil
		}
		v := n.args[0].eval(row, colIdx)
		if v == nil {
			return nil
		}
		return strings.ToUpper(scalarToString(v))

	case "length":
		if len(n.args) < 1 {
			return nil
		}
		v := n.args[0].eval(row, colIdx)
		if v == nil {
			return nil
		}
		return int64(utf8.RuneCountInString(scalarToString(v)))

	case "substr":
		if len(n.args) < 2 {
			return nil
		}
		v := n.args[0].eval(row, colIdx)
		if v == nil {
			return nil
		}
		runes := []rune(scalarToString(v))
		startF, okStart := toFloat64(n.args[1].eval(row, colIdx))
		if !okStart {
			return nil
		}
		startPos := int(math.Trunc(startF))
		// SQL 1-based indexing (0 treated as 1; negative counts from end).
		var idx int
		if startPos > 0 {
			idx = startPos - 1
		} else if startPos < 0 {
			idx = len(runes) + startPos
			if idx < 0 {
				idx = 0
			}
		} else {
			idx = 0
		}
		if idx >= len(runes) {
			return ""
		}
		if len(n.args) >= 3 {
			lenF, okLen := toFloat64(n.args[2].eval(row, colIdx))
			if !okLen {
				return ""
			}
			take := int(math.Trunc(lenF))
			if take <= 0 {
				return ""
			}
			end := min(idx+take, len(runes))
			return string(runes[idx:end])
		}
		return string(runes[idx:])

	default:
		return nil
	}
}

func (n *calcCallNode) collectCols(dst map[string]bool) {
	for _, a := range n.args {
		a.collectCols(dst)
	}
}

func normalizeNumResult(f float64) any {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return nil
	}
	return f
}

func isTruthy(v any) bool {
	if v == nil {
		return false
	}
	switch x := v.(type) {
	case bool:
		return x
	case string:
		low := strings.ToLower(strings.TrimSpace(x))
		return low != "" && low != "false" && low != "0"
	default:
		if f, ok := toFloat64(v); ok {
			return f != 0
		}
		return true
	}
}

type calcParser struct {
	tokens []calcToken
	pos    int
	depth  int
}

func (p *calcParser) peek() calcToken {
	if p.pos >= len(p.tokens) {
		return calcToken{kind: ctEOF}
	}
	return p.tokens[p.pos]
}

func (p *calcParser) next() calcToken {
	tok := p.peek()
	if p.pos < len(p.tokens) {
		p.pos++
	}
	return tok
}

func (p *calcParser) enter() error {
	p.depth++
	if p.depth > maxCalcExprDepth {
		return rpc.Error("BAD_PARAMS", "计算字段表达式嵌套层级过深")
	}
	return nil
}

func (p *calcParser) leave() {
	p.depth--
}

func (p *calcParser) parseOr() (calcNode, error) {
	left, err := p.parseAnd()
	if err != nil {
		return nil, err
	}
	for p.peek().kind == ctOr {
		op := p.next().kind
		right, err := p.parseAnd()
		if err != nil {
			return nil, err
		}
		left = &calcBinaryNode{op: op, left: left, right: right}
	}
	return left, nil
}

func (p *calcParser) parseAnd() (calcNode, error) {
	left, err := p.parseEquality()
	if err != nil {
		return nil, err
	}
	for p.peek().kind == ctAnd {
		op := p.next().kind
		right, err := p.parseEquality()
		if err != nil {
			return nil, err
		}
		left = &calcBinaryNode{op: op, left: left, right: right}
	}
	return left, nil
}

func (p *calcParser) parseEquality() (calcNode, error) {
	left, err := p.parseComparison()
	if err != nil {
		return nil, err
	}
	for p.peek().kind == ctEQ || p.peek().kind == ctNEQ {
		op := p.next().kind
		right, err := p.parseComparison()
		if err != nil {
			return nil, err
		}
		left = &calcBinaryNode{op: op, left: left, right: right}
	}
	return left, nil
}

func (p *calcParser) parseComparison() (calcNode, error) {
	left, err := p.parseAdd()
	if err != nil {
		return nil, err
	}
	for {
		k := p.peek().kind
		if k != ctLT && k != ctLTE && k != ctGT && k != ctGTE {
			break
		}
		p.next()
		right, err := p.parseAdd()
		if err != nil {
			return nil, err
		}
		left = &calcBinaryNode{op: k, left: left, right: right}
	}
	return left, nil
}

func (p *calcParser) parseAdd() (calcNode, error) {
	left, err := p.parseMul()
	if err != nil {
		return nil, err
	}
	for p.peek().kind == ctPlus || p.peek().kind == ctMinus {
		op := p.next().kind
		right, err := p.parseMul()
		if err != nil {
			return nil, err
		}
		left = &calcBinaryNode{op: op, left: left, right: right}
	}
	return left, nil
}

func (p *calcParser) parseMul() (calcNode, error) {
	left, err := p.parseUnary()
	if err != nil {
		return nil, err
	}
	for p.peek().kind == ctStar || p.peek().kind == ctSlash || p.peek().kind == ctPercent {
		op := p.next().kind
		right, err := p.parseUnary()
		if err != nil {
			return nil, err
		}
		left = &calcBinaryNode{op: op, left: left, right: right}
	}
	return left, nil
}

func (p *calcParser) parseUnary() (calcNode, error) {
	if err := p.enter(); err != nil {
		return nil, err
	}
	defer p.leave()

	k := p.peek().kind
	if k == ctPlus || k == ctMinus || k == ctNot {
		p.next()
		expr, err := p.parseUnary()
		if err != nil {
			return nil, err
		}
		return &calcUnaryNode{op: k, expr: expr}, nil
	}
	return p.parsePrimary()
}

func (p *calcParser) parsePrimary() (calcNode, error) {
	tok := p.peek()
	switch tok.kind {
	case ctNumber:
		p.next()
		return &calcLitNode{val: tok.numVal}, nil

	case ctString:
		p.next()
		return &calcLitNode{val: tok.text, doubleQuot: tok.doubleQuot}, nil

	case ctQuotedIdent:
		p.next()
		return &calcColNode{name: tok.text}, nil

	case ctIdent:
		p.next()
		low := strings.ToLower(tok.text)
		// Function call
		if p.peek().kind == ctLParen {
			if _, ok := allowedCalcFunctions[low]; !ok {
				return nil, rpc.Error("BAD_PARAMS", fmt.Sprintf("计算字段不允许调用白名单外的函数：%s", tok.text))
			}
			p.next() // consume '('
			var args []calcNode
			if p.peek().kind != ctRParen {
				for {
					arg, err := p.parseOr()
					if err != nil {
						return nil, err
					}
					args = append(args, arg)
					if p.peek().kind != ctComma {
						break
					}
					p.next() // consume ','
				}
			}
			if p.peek().kind != ctRParen {
				return nil, rpc.Error("BAD_PARAMS", fmt.Sprintf("函数 %s 调用缺少右括号", tok.text))
			}
			p.next() // consume ')'
			if err := validateCalcFuncArity(low, len(args)); err != nil {
				return nil, err
			}
			return &calcCallNode{name: low, args: args}, nil
		}
		// Boolean / null literals
		switch low {
		case "true":
			return &calcLitNode{val: true}, nil
		case "false":
			return &calcLitNode{val: false}, nil
		case "null":
			return &calcLitNode{val: nil}, nil
		default:
			return &calcColNode{name: tok.text}, nil
		}

	case ctLParen:
		p.next()
		expr, err := p.parseOr()
		if err != nil {
			return nil, err
		}
		if p.peek().kind != ctRParen {
			return nil, rpc.Error("BAD_PARAMS", "计算字段表达式缺少匹配的右括号")
		}
		p.next()
		return expr, nil

	default:
		return nil, rpc.Error("BAD_PARAMS", fmt.Sprintf("计算字段表达式语法错误：意外的记号 %q", tok.text))
	}
}

func validateCalcFuncArity(fn string, argc int) error {
	switch fn {
	case "abs", "ceil", "floor", "lower", "upper", "length":
		if argc != 1 {
			return rpc.Error("BAD_PARAMS", fmt.Sprintf("函数 %s 需要 1 个参数", fn))
		}
	case "round":
		if argc < 1 || argc > 2 {
			return rpc.Error("BAD_PARAMS", "函数 round 需要 1 或 2 个参数")
		}
	case "substr":
		if argc < 2 || argc > 3 {
			return rpc.Error("BAD_PARAMS", "函数 substr 需要 2 或 3 个参数")
		}
	case "if":
		if argc < 2 || argc > 3 {
			return rpc.Error("BAD_PARAMS", "函数 if 需要 2 或 3 个参数")
		}
	case "nullif":
		if argc != 2 {
			return rpc.Error("BAD_PARAMS", "函数 nullif 需要 2 个参数")
		}
	case "coalesce", "concat":
		if argc < 1 || argc > 32 {
			return rpc.Error("BAD_PARAMS", fmt.Sprintf("函数 %s 至少需要 1 个参数", fn))
		}
	}
	return nil
}

// CompiledCalcExpr is a parsed, read-only BI calculated field expression AST.
type CompiledCalcExpr struct {
	root calcNode
	cols []string
}

// CompileCalcExpr parses and validates a calculated field expression without eval.
func CompileCalcExpr(expr string) (*CompiledCalcExpr, error) {
	trimmed := strings.TrimSpace(expr)
	if trimmed == "" {
		return nil, rpc.Error("BAD_PARAMS", "计算字段表达式不能为空")
	}
	tokens, err := tokenizeCalcExpr(trimmed)
	if err != nil {
		return nil, err
	}
	p := &calcParser{tokens: tokens}
	root, err := p.parseOr()
	if err != nil {
		return nil, err
	}
	if p.peek().kind != ctEOF {
		return nil, rpc.Error("BAD_PARAMS", fmt.Sprintf("计算字段表达式尾部存在无法解析的内容：%q", p.peek().text))
	}
	colSet := make(map[string]bool)
	root.collectCols(colSet)
	cols := make([]string, 0, len(colSet))
	for c := range colSet {
		cols = append(cols, c)
	}
	return &CompiledCalcExpr{root: root, cols: cols}, nil
}

// Eval evaluates the compiled expression against a single row.
func (c *CompiledCalcExpr) Eval(row []any, colIdx map[string]int) any {
	if c == nil || c.root == nil {
		return nil
	}
	return c.root.eval(row, colIdx)
}

// ReferencedColumns returns lowercased column names referenced by the expression.
func (c *CompiledCalcExpr) ReferencedColumns() []string {
	if c == nil {
		return nil
	}
	return c.cols
}

type compiledCalcField struct {
	field Field
	expr  *CompiledCalcExpr
}

func compileCalculatedFields(fields []Field) ([]compiledCalcField, error) {
	if len(fields) == 0 {
		return nil, nil
	}
	if len(fields) > maxCalcFields {
		return nil, rpc.Error("BAD_PARAMS", "计算字段数量超出限制（最多 64 个）")
	}
	out := make([]compiledCalcField, 0, len(fields))
	seen := make(map[string]int, len(fields))
	for _, f := range fields {
		exprText := strings.TrimSpace(f.Expression)
		if exprText == "" {
			continue
		}
		name := strings.TrimSpace(f.Name)
		if name == "" {
			return nil, rpc.Error("BAD_PARAMS", "计算字段名称不能为空")
		}
		compiled, err := CompileCalcExpr(exprText)
		if err != nil {
			return nil, err
		}
		f.Name = name
		f.Expression = exprText
		key := strings.ToLower(name)
		if prevIdx, exists := seen[key]; exists {
			out[prevIdx] = compiledCalcField{field: f, expr: compiled}
		} else {
			seen[key] = len(out)
			out = append(out, compiledCalcField{field: f, expr: compiled})
		}
	}
	return out, nil
}

// mergeCalculatedFields combines datasource-defined calculated fields with per-query overrides.
func mergeCalculatedFields(dsFields, queryFields []Field) []Field {
	var merged []Field
	seen := make(map[string]int)
	add := func(list []Field) {
		for _, f := range list {
			if strings.TrimSpace(f.Expression) == "" || strings.TrimSpace(f.Name) == "" {
				continue
			}
			k := strings.ToLower(strings.TrimSpace(f.Name))
			if idx, ok := seen[k]; ok {
				merged[idx] = f
			} else {
				seen[k] = len(merged)
				merged = append(merged, f)
			}
		}
	}
	add(dsFields)
	add(queryFields)
	return merged
}

// applyCalculatedFields evaluates compiled calculated fields over rows and appends/updates columns.
// When skipIfMissingInputs is true, fields referencing columns absent from the current projection
// (for example, raw columns omitted after SQL GROUP BY pushdown) are gracefully skipped.
func applyCalculatedFields(cols []driver.QueryColumn, rows [][]any, compiled []compiledCalcField, skipIfMissingInputs bool) ([]driver.QueryColumn, [][]any) {
	if len(compiled) == 0 {
		return cols, rows
	}

	outCols := append([]driver.QueryColumn(nil), cols...)
	outRows := make([][]any, len(rows))
	for i, r := range rows {
		cp := make([]any, len(r))
		copy(cp, r)
		outRows[i] = cp
	}

	colIdx := make(map[string]int, len(outCols)+len(compiled))
	for i, c := range outCols {
		colIdx[strings.ToLower(c.Name)] = i
	}

	for _, cf := range compiled {
		if skipIfMissingInputs {
			allPresent := true
			for _, ref := range cf.expr.ReferencedColumns() {
				if _, ok := colIdx[ref]; !ok {
					allPresent = false
					break
				}
			}
			if !allPresent {
				continue
			}
		}

		targetIdx, exists := colIdx[strings.ToLower(cf.field.Name)]
		vals := make([]any, len(outRows))
		for i, row := range outRows {
			vals[i] = cf.expr.Eval(row, colIdx)
		}

		canon, dbType := inferCalcColumnType(cf.field.DataType, vals)
		if exists {
			outCols[targetIdx].CanonicalType = canon
			outCols[targetIdx].DBType = dbType
			for i := range outRows {
				for len(outRows[i]) <= targetIdx {
					outRows[i] = append(outRows[i], nil)
				}
				outRows[i][targetIdx] = vals[i]
			}
		} else {
			newIdx := len(outCols)
			outCols = append(outCols, driver.QueryColumn{
				Name:          cf.field.Name,
				DBType:        dbType,
				CanonicalType: canon,
				Nullable:      true,
			})
			colIdx[strings.ToLower(cf.field.Name)] = newIdx
			for i := range outRows {
				for len(outRows[i]) < newIdx {
					outRows[i] = append(outRows[i], nil)
				}
				outRows[i] = append(outRows[i], vals[i])
			}
		}
	}

	return outCols, outRows
}

func inferCalcColumnType(declared string, vals []any) (canon string, dbType string) {
	d := strings.ToLower(strings.TrimSpace(declared))
	if d != "" && d != "unknown" {
		switch d {
		case "int", "uint":
			return d, "BIGINT"
		case "float", "decimal":
			return d, "DOUBLE"
		case "bool":
			return "bool", "BOOLEAN"
		case "string", "text":
			return d, "TEXT"
		default:
			return d, strings.ToUpper(d)
		}
	}
	for _, v := range vals {
		if v == nil {
			continue
		}
		switch v.(type) {
		case bool:
			return "bool", "BOOLEAN"
		case int, int64:
			return "int", "BIGINT"
		case float64:
			return "float", "DOUBLE"
		case string:
			return "string", "TEXT"
		}
	}
	return "float", "DOUBLE"
}
