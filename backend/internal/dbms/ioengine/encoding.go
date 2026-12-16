// Package ioengine provides pure-Go, zero-CGO streaming file encoding detection,
// import file inspection, and multi-format streaming table readers and writers
// (CSV, TSV, TXT, XLSX, JSON, NDJSON, XML, HTML, SQL).
package ioengine

import (
	"bytes"
	"io"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/encoding"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/unicode"
	"golang.org/x/text/transform"

	"remoteinstaller.local/core/internal/rpc"
)

const StreamBufSize = 64 * 1024

// DetectAndDecodeReader peeks up to 32 KiB from r, detects UTF-8 / UTF-8 BOM /
// UTF-16 LE / UTF-16 BE / GB18030 / GBK (or applies explicitEncoding), and returns
// a streaming UTF-8 io.Reader along with the detected encoding identifier.
func DetectAndDecodeReader(r io.Reader, explicitEncoding string) (io.Reader, string, error) {
	const peekLimit = 32 * 1024
	sample := make([]byte, peekLimit)
	n, err := io.ReadFull(r, sample)
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return nil, "", err
	}
	sample = sample[:n]

	// Detect BOM first
	bomEnc := ""
	stripBOM := 0
	switch {
	case len(sample) >= 3 && sample[0] == 0xEF && sample[1] == 0xBB && sample[2] == 0xBF:
		bomEnc = "utf-8-bom"
		stripBOM = 3
	case len(sample) >= 2 && sample[0] == 0xFF && sample[1] == 0xFE:
		bomEnc = "utf-16le"
		stripBOM = 2
	case len(sample) >= 2 && sample[0] == 0xFE && sample[1] == 0xFF:
		bomEnc = "utf-16be"
		stripBOM = 2
	}

	encName := normalizeEncodingName(explicitEncoding)
	if encName == "" || encName == "auto" {
		if bomEnc != "" {
			encName = bomEnc
		} else {
			encName = detectEncodingFromSample(sample)
		}
	} else if bomEnc == "utf-8-bom" && (encName == "utf-8" || encName == "utf-8-bom") {
		stripBOM = 3
	} else if bomEnc == "utf-16le" && encName == "utf-16le" {
		stripBOM = 2
	} else if bomEnc == "utf-16be" && encName == "utf-16be" {
		stripBOM = 2
	} else {
		stripBOM = 0
	}

	restored := io.MultiReader(bytes.NewReader(sample[stripBOM:]), r)
	dec, err := decoderForEncoding(encName)
	if err != nil {
		return nil, "", err
	}
	if dec == nil {
		return restored, encName, nil
	}
	return transform.NewReader(restored, dec), encName, nil
}

// WrapEncodedWriter wraps w to encode UTF-8 output into the requested encoding
// (utf-8, utf-8-bom, gbk, gb18030, utf-16le, utf-16be).
func WrapEncodedWriter(w io.Writer, encodingName string) (io.Writer, error) {
	encName := normalizeEncodingName(encodingName)
	if encName == "" || encName == "auto" || encName == "utf-8" {
		return w, nil
	}
	switch encName {
	case "utf-8-bom":
		if _, err := w.Write([]byte{0xEF, 0xBB, 0xBF}); err != nil {
			return nil, err
		}
		return w, nil
	case "gbk":
		return transform.NewWriter(w, simplifiedchinese.GBK.NewEncoder()), nil
	case "gb18030":
		return transform.NewWriter(w, simplifiedchinese.GB18030.NewEncoder()), nil
	case "utf-16le":
		if _, err := w.Write([]byte{0xFF, 0xFE}); err != nil {
			return nil, err
		}
		return transform.NewWriter(w, unicode.UTF16(unicode.LittleEndian, unicode.IgnoreBOM).NewEncoder()), nil
	case "utf-16be":
		if _, err := w.Write([]byte{0xFE, 0xFF}); err != nil {
			return nil, err
		}
		return transform.NewWriter(w, unicode.UTF16(unicode.BigEndian, unicode.IgnoreBOM).NewEncoder()), nil
	default:
		return nil, rpc.Error("BAD_PARAMS", "不支持的字符编码："+encodingName)
	}
}

func normalizeEncodingName(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.ReplaceAll(s, "_", "-")
	switch s {
	case "", "auto":
		return "auto"
	case "utf8", "utf-8":
		return "utf-8"
	case "utf8-bom", "utf-8-bom":
		return "utf-8-bom"
	case "gbk", "cp936":
		return "gbk"
	case "gb18030", "gb2312":
		return "gb18030"
	case "utf16", "utf-16", "utf16le", "utf-16le":
		return "utf-16le"
	case "utf16be", "utf-16be":
		return "utf-16be"
	default:
		return s
	}
}

func decoderForEncoding(encName string) (*encoding.Decoder, error) {
	switch encName {
	case "", "utf-8", "utf-8-bom":
		return nil, nil
	case "gbk":
		return simplifiedchinese.GBK.NewDecoder(), nil
	case "gb18030":
		return simplifiedchinese.GB18030.NewDecoder(), nil
	case "utf-16le":
		return unicode.UTF16(unicode.LittleEndian, unicode.IgnoreBOM).NewDecoder(), nil
	case "utf-16be":
		return unicode.UTF16(unicode.BigEndian, unicode.IgnoreBOM).NewDecoder(), nil
	default:
		return nil, rpc.Error("BAD_PARAMS", "不支持的文件字符编码："+encName)
	}
}

func detectEncodingFromSample(sample []byte) string {
	if len(sample) == 0 {
		return "utf-8"
	}

	// Check UTF-16 heuristic via null-byte cadence on ASCII/BMP text
	if len(sample) >= 4 {
		evenNulls, oddNulls := 0, 0
		checkLen := min(len(sample), 4096)
		for i := 0; i < checkLen; i++ {
			if sample[i] == 0 {
				if i%2 == 0 {
					evenNulls++
				} else {
					oddNulls++
				}
			}
		}
		if oddNulls > checkLen/8 && evenNulls < oddNulls/4 {
			return "utf-16le"
		}
		if evenNulls > checkLen/8 && oddNulls < evenNulls/4 {
			return "utf-16be"
		}
	}

	// Trim up to 3 trailing bytes that might be a split multi-byte UTF-8 sequence at peek boundary
	trimmed := sample
	for trim := 0; trim < 4 && len(trimmed) > 0; trim++ {
		if utf8.Valid(trimmed) {
			return "utf-8"
		}
		trimmed = trimmed[:len(trimmed)-1]
	}

	// Check if valid GB18030 (superset of GBK / GB2312)
	if decoded, _, err := transform.Bytes(simplifiedchinese.GB18030.NewDecoder(), sample); err == nil && utf8.Valid(decoded) {
		return "gb18030"
	}
	return "utf-8"
}
