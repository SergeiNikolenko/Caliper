//! Text sanitization, numeric rounding, and safe filesystem error mapping.

use std::io::{self, BufRead};

use crate::error::{FormatError, FormatResult};

pub(crate) const MAX_PUBLIC_LABEL_RUNES: usize = 120;
pub(crate) const MAX_LINE_BYTES_1M: usize = 1 << 20;
pub(crate) const MAX_LINE_BYTES_2M: usize = 2 << 20;
pub(crate) const MAX_LINE_BYTES_4M: usize = 4 << 20;

#[must_use]
pub fn is_finite(v: f64) -> bool {
    v.is_finite()
}

pub(crate) fn ensure_finite_all(vals: &[f64]) -> FormatResult<()> {
    if vals.iter().all(|&v| v.is_finite()) {
        Ok(())
    } else {
        Err(FormatError::from(
            "model contains non-finite geometry values".to_owned(),
        ))
    }
}

pub(crate) fn read_capped_line_bytes(
    reader: &mut dyn BufRead,
    raw: &mut Vec<u8>,
    max_bytes: usize,
) -> io::Result<usize> {
    raw.clear();
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Ok(raw.len());
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            if raw.len().saturating_add(pos) > max_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("line exceeds {max_bytes}-byte limit"),
                ));
            }
            raw.extend_from_slice(&available[..=pos]);
            reader.consume(pos + 1);
            return Ok(raw.len());
        }
        let avail_len = available.len();
        if raw.len().saturating_add(avail_len) > max_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("line exceeds {max_bytes}-byte limit"),
            ));
        }
        raw.extend_from_slice(available);
        reader.consume(avail_len);
    }
}

pub(crate) fn read_lossy_line_capped(
    reader: &mut dyn BufRead,
    raw: &mut Vec<u8>,
    out: &mut String,
    max_bytes: usize,
) -> io::Result<usize> {
    out.clear();
    let n = read_capped_line_bytes(reader, raw, max_bytes)?;
    if n == 0 {
        return Ok(0);
    }
    match std::str::from_utf8(raw) {
        Ok(s) => out.push_str(s),
        Err(_) => out.push_str(&String::from_utf8_lossy(raw)),
    }
    Ok(n)
}

#[must_use]
pub fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

#[must_use]
pub fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

#[must_use]
pub fn sanitize_model_text(raw: &str, max_runes: usize) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let limit = if max_runes == 0 {
        MAX_PUBLIC_LABEL_RUNES
    } else {
        max_runes
    };
    let mut out = String::with_capacity(raw.len().min(limit));
    let mut count = 0usize;
    let mut last_space = true;
    for ch in raw.chars() {
        let cp = ch as u32;
        let is_stripped = cp < 0x20
            || cp == 0x7f
            || (0x80..=0x9f).contains(&cp)
            || cp == 0x00ad
            || cp == 0x034f
            || cp == 0x061c
            || cp == 0x180e
            || (0x200b..=0x200f).contains(&cp)
            || (0x202a..=0x202e).contains(&cp)
            || (0x2060..=0x206f).contains(&cp)
            || cp == 0xfeff;
        if is_stripped {
            if !last_space {
                if count >= limit {
                    break;
                }
                out.push(' ');
                count += 1;
                last_space = true;
            }
            continue;
        }
        if ch == ' ' || ch == '\t' {
            if last_space {
                continue;
            }
            if count >= limit {
                break;
            }
            out.push(' ');
            count += 1;
            last_space = true;
            continue;
        }
        if count >= limit {
            break;
        }
        out.push(ch);
        count += 1;
        last_space = false;
    }
    out.trim().to_owned()
}

#[must_use]
pub fn safe_inspect_io_error(err: &io::Error) -> String {
    match err.kind() {
        io::ErrorKind::NotFound => "file not found".to_owned(),
        io::ErrorKind::PermissionDenied => "file permission denied".to_owned(),
        _ => "could not read file".to_owned(),
    }
}
