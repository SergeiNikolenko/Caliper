//! Bounded JavaScript-subset lexer for Bazis-Mebelshchik furniture scripts.

use super::{
    MAX_BAZIS_SINGLE_STRING, MAX_BAZIS_SOURCE_BYTES, MAX_BAZIS_STRING_BYTES, MAX_BAZIS_TOKENS,
};
use crate::error::{FormatError, FormatResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokKind {
    Eof,
    Ident,
    Num,
    Str,
    Punct,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tok {
    pub kind: TokKind,
    pub val: String,
}

#[must_use]
pub fn detect_bazis_script(src: &str) -> bool {
    src.contains("AddVertPanel")
        || src.contains("AddHorizPanel")
        || src.contains("AddFrontPanel")
        || src.contains("AddPanel(")
        || src.contains("BeginBlock")
        || src.contains("ActiveMaterial")
}

#[allow(clippy::too_many_lines)]
pub fn lex_bazis_js(src: &str) -> FormatResult<Vec<Tok>> {
    if src.len() > MAX_BAZIS_SOURCE_BYTES {
        return Err(FormatError::from(format!(
            "Bazis script exceeds {} MiB source limit",
            MAX_BAZIS_SOURCE_BYTES >> 20
        )));
    }
    let bytes = src.as_bytes();
    let len = bytes.len();
    let mut toks = Vec::new();
    let mut str_bytes = 0_usize;
    let mut idx = 0_usize;

    while idx < len {
        if toks.len() >= MAX_BAZIS_TOKENS {
            return Err(FormatError::from(format!(
                "Bazis script exceeds token budget ({MAX_BAZIS_TOKENS})"
            )));
        }
        let ch = bytes[idx];
        if matches!(ch, b' ' | b'\t' | b'\r' | b'\n') {
            idx += 1;
            continue;
        }
        if ch == b'/' && idx + 1 < len && bytes[idx + 1] == b'/' {
            idx += 2;
            while idx < len && bytes[idx] != b'\n' {
                idx += 1;
            }
            continue;
        }
        if ch == b'/' && idx + 1 < len && bytes[idx + 1] == b'*' {
            idx += 2;
            while idx + 1 < len && !(bytes[idx] == b'*' && bytes[idx + 1] == b'/') {
                idx += 1;
            }
            idx = (idx + 2).min(len);
            continue;
        }
        if matches!(ch, b'"' | b'\'' | 0x60) {
            let quote = ch;
            idx += 1;
            let mut buf: Vec<u8> = Vec::new();
            while idx < len && bytes[idx] != quote {
                if bytes[idx] == b'\\' && idx + 1 < len {
                    idx += 1;
                    match bytes[idx] {
                        b'n' => buf.push(b'\n'),
                        b't' => buf.push(b'\t'),
                        other => buf.push(other),
                    }
                    idx += 1;
                    continue;
                }
                buf.push(bytes[idx]);
                if buf.len() > MAX_BAZIS_SINGLE_STRING {
                    return Err(FormatError::from(format!(
                        "Bazis script string literal exceeds {} KiB limit",
                        MAX_BAZIS_SINGLE_STRING >> 10
                    )));
                }
                idx += 1;
            }
            if idx < len {
                idx += 1;
            }
            let lit = String::from_utf8_lossy(&buf).into_owned();
            str_bytes = str_bytes.saturating_add(lit.len());
            if str_bytes > MAX_BAZIS_STRING_BYTES {
                return Err(FormatError::from(format!(
                    "Bazis script string budget exceeded ({} MiB)",
                    MAX_BAZIS_STRING_BYTES >> 20
                )));
            }
            toks.push(Tok {
                kind: TokKind::Str,
                val: lit,
            });
            continue;
        }
        if ch.is_ascii_digit() || (ch == b'.' && idx + 1 < len && bytes[idx + 1].is_ascii_digit()) {
            let start = idx;
            while idx < len
                && (bytes[idx].is_ascii_digit()
                    || bytes[idx] == b'.'
                    || bytes[idx] == b'e'
                    || bytes[idx] == b'E')
            {
                if (bytes[idx] == b'e' || bytes[idx] == b'E')
                    && idx + 1 < len
                    && (bytes[idx + 1] == b'+' || bytes[idx + 1] == b'-')
                {
                    idx += 2;
                    continue;
                }
                idx += 1;
            }
            toks.push(Tok {
                kind: TokKind::Num,
                val: String::from_utf8_lossy(&bytes[start..idx]).into_owned(),
            });
            continue;
        }
        if ch >= 0x80 || ch.is_ascii_alphabetic() || ch == b'_' || ch == b'$' {
            let start = idx;
            while idx < len {
                let byte = bytes[idx];
                if byte < 0x80 && !(byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'$') {
                    break;
                }
                idx += 1;
            }
            toks.push(Tok {
                kind: TokKind::Ident,
                val: String::from_utf8_lossy(&bytes[start..idx]).into_owned(),
            });
            continue;
        }
        if let Some(s3) = bytes.get(idx..idx + 3)
            && (s3 == b"===" || s3 == b"!==")
        {
            toks.push(Tok {
                kind: TokKind::Punct,
                val: String::from_utf8_lossy(s3).into_owned(),
            });
            idx += 3;
            continue;
        }
        if let Some(s2) = bytes.get(idx..idx + 2)
            && matches!(
                s2,
                b"=="
                    | b"!="
                    | b"<="
                    | b">="
                    | b"&&"
                    | b"||"
                    | b"++"
                    | b"--"
                    | b"+="
                    | b"-="
                    | b"*="
                    | b"/="
                    | b"=>"
            )
        {
            toks.push(Tok {
                kind: TokKind::Punct,
                val: String::from_utf8_lossy(s2).into_owned(),
            });
            idx += 2;
            continue;
        }
        toks.push(Tok {
            kind: TokKind::Punct,
            val: (ch as char).to_string(),
        });
        idx += 1;
    }
    toks.push(Tok {
        kind: TokKind::Eof,
        val: String::new(),
    });
    Ok(toks)
}
