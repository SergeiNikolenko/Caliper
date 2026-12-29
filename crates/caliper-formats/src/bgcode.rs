//! Prusa Binary G-code (.bgcode) decoder with CRC32, zlib/deflate, Heatshrink, and `MeatPack`.

use crate::error::{FormatError, FormatResult};
use std::fs;
use std::io::{Cursor, Read};
use std::path::Path;

use flate2::read::{DeflateDecoder, ZlibDecoder};

use crate::gcode::{expand_compacted_gcode_line, inspect_gcode_reader};
use crate::sanitize::{MAX_LINE_BYTES_4M, safe_inspect_io_error};
use crate::types::Summary;

const MAX_BGCODE_DECODED_BYTES: usize = 64 << 20;
const MAX_THUMBNAIL_BYTES: usize = 16 << 20;

const MEATPACK_STD_TABLE: [u8; 15] = *b"0123456789. \nGX";
const MEATPACK_NO_SPACE_TABLE: [u8; 15] = *b"0123456789.E\nGX";

fn decode_heatshrink(
    src: &[u8],
    window_bits: usize,
    lookahead_bits: usize,
    max_out: usize,
) -> FormatResult<Vec<u8>> {
    if !(4..=15).contains(&window_bits) || lookahead_bits < 3 || lookahead_bits >= window_bits {
        return Err(FormatError::from(
            "invalid heatshrink parameters".to_owned(),
        ));
    }
    let mut out = Vec::with_capacity(max_out.min(src.len().saturating_mul(4)));
    let mut bit_pos = 0usize;
    let total_bits = src.len().saturating_mul(8);
    let mut read_bits = |n: usize| -> Option<usize> {
        if bit_pos.saturating_add(n) > total_bits {
            return None;
        }
        let mut val = 0usize;
        for _ in 0..n {
            let b = (src[bit_pos >> 3] >> (7 - (bit_pos & 7))) & 1;
            val = (val << 1) | usize::from(b);
            bit_pos += 1;
        }
        Some(val)
    };
    while out.len() < max_out {
        let Some(tag) = read_bits(1) else { break };
        if tag == 1 {
            let Some(lit) = read_bits(8) else { break };
            out.push(lit as u8);
        } else {
            let (Some(idx), Some(cnt)) = (read_bits(window_bits), read_bits(lookahead_bits)) else {
                break;
            };
            let dist = idx + 1;
            let length = cnt + 1;
            if dist > out.len() {
                return Err(FormatError::from(
                    "corrupt heatshrink backreference".to_owned(),
                ));
            }
            if out.len().saturating_add(length) > max_out {
                return Err(FormatError::from(
                    "bgcode block exceeds decompressed size budget".to_owned(),
                ));
            }
            for _ in 0..length {
                let b = out[out.len() - dist];
                out.push(b);
            }
        }
    }
    Ok(out)
}

fn restore_meatpack_spaces(src: &[u8], max_out: usize) -> FormatResult<Vec<u8>> {
    if src.is_empty() {
        return Ok(Vec::new());
    }
    let mut out = Vec::with_capacity(max_out.min(src.len().saturating_add(src.len() / 8)));
    let body = src.strip_suffix(b"\n").unwrap_or(src);
    for raw_bytes in body.split(|&b| b == b'\n') {
        let raw_bytes = raw_bytes.strip_suffix(b"\r").unwrap_or(raw_bytes);
        if raw_bytes.len() > MAX_LINE_BYTES_4M {
            return Err(FormatError::from(
                "Binary G-code exceeds decoded size budget".to_owned(),
            ));
        }
        let (code_bytes, comment_bytes) = raw_bytes
            .iter()
            .position(|&b| b == b';')
            .and_then(|semi| raw_bytes.split_at_checked(semi))
            .unwrap_or((raw_bytes, &[]));
        if let Ok(code_str) = std::str::from_utf8(code_bytes) {
            let expanded = expand_compacted_gcode_line(code_str);
            let line_len = expanded.len().saturating_add(comment_bytes.len());
            if line_len > MAX_LINE_BYTES_4M
                || out.len().saturating_add(line_len).saturating_add(1) > max_out
            {
                return Err(FormatError::from(
                    "Binary G-code exceeds decoded size budget".to_owned(),
                ));
            }
            out.extend_from_slice(expanded.as_bytes());
            out.extend_from_slice(comment_bytes);
            out.push(b'\n');
        } else {
            if out.len().saturating_add(raw_bytes.len()).saturating_add(1) > max_out {
                return Err(FormatError::from(
                    "Binary G-code exceeds decoded size budget".to_owned(),
                ));
            }
            out.extend_from_slice(raw_bytes);
            out.push(b'\n');
        }
    }
    Ok(out)
}

#[derive(Clone, Copy)]
enum MeatpackMode {
    Standard,
    Modified,
}

fn decode_meatpack(src: &[u8], mode: MeatpackMode, max_out: usize) -> FormatResult<Vec<u8>> {
    let mut out = Vec::with_capacity(max_out.min(src.len().saturating_mul(2)));
    let mut packing = false;
    let mut no_spaces = false;
    let modified = matches!(mode, MeatpackMode::Modified);
    let mut used_no_spaces = modified;
    let mut full_char_count = 0usize;
    let mut i = 0usize;
    let emit = |out: &mut Vec<u8>, b: u8| -> FormatResult<()> {
        if out.len() >= max_out {
            return Err(FormatError::from(
                "bgcode exceeds decoded size budget".to_owned(),
            ));
        }
        out.push(b);
        Ok(())
    };
    while i < src.len() {
        if full_char_count > 0 {
            emit(&mut out, src[i])?;
            full_char_count -= 1;
            i += 1;
            continue;
        }
        if i + 2 < src.len() && src[i] == 0xFF && src[i + 1] == 0xFF {
            let cmd = src[i + 2];
            i += 3;
            match cmd {
                251 => packing = true,
                250 => packing = false,
                247 => {
                    no_spaces = true;
                    used_no_spaces = true;
                }
                246 => no_spaces = false,
                249 => {
                    packing = false;
                    no_spaces = false;
                }
                _ => {}
            }
            continue;
        }
        let b = src[i];
        i += 1;
        if !packing {
            emit(&mut out, b)?;
            continue;
        }
        let tbl = if no_spaces {
            &MEATPACK_NO_SPACE_TABLE
        } else {
            &MEATPACK_STD_TABLE
        };
        let lo = (b & 0x0F) as usize;
        let hi = ((b >> 4) & 0x0F) as usize;
        if lo == 0x0F && hi == 0x0F {
            full_char_count = 2;
            continue;
        }
        if lo == 0x0F {
            if i >= src.len() {
                break;
            }
            emit(&mut out, src[i])?;
            i += 1;
            emit(&mut out, tbl[hi])?;
            continue;
        }
        if hi == 0x0F {
            emit(&mut out, tbl[lo])?;
            if i < src.len() {
                emit(&mut out, src[i])?;
                i += 1;
            }
            continue;
        }
        emit(&mut out, tbl[lo])?;
        if modified && tbl[lo] == b'\n' && tbl[hi] == b'\n' {
            continue;
        }
        emit(&mut out, tbl[hi])?;
    }
    if used_no_spaces {
        return restore_meatpack_spaces(&out, max_out);
    }
    Ok(out)
}

fn decompress_zlib_or_flate(payload: &[u8], limit: usize) -> FormatResult<Vec<u8>> {
    let mut zbuf = Vec::new();
    let mut zr = ZlibDecoder::new(Cursor::new(payload)).take((limit as u64) + 1);
    if zr.read_to_end(&mut zbuf).is_ok() {
        return Ok(zbuf);
    }
    let mut fbuf = Vec::new();
    let mut fr = DeflateDecoder::new(Cursor::new(payload)).take((limit as u64) + 1);
    fr.read_to_end(&mut fbuf)
        .map_err(|_| FormatError::from("corrupt compressed Binary G-code block".to_owned()))?;
    Ok(fbuf)
}

pub fn inspect_bgcode(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let raw = fs::read(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    if raw.len() < 10 || &raw[..4] != b"GCDE" {
        return Err(FormatError::from(
            "invalid Binary G-code (.bgcode) header".to_owned(),
        ));
    }
    let ver = u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]);
    let checksum_type = u16::from_le_bytes([raw[8], raw[9]]);
    if ver == 0 || ver > 2 {
        return Err(FormatError::from(
            "unsupported Binary G-code (.bgcode) version".to_owned(),
        ));
    }
    let checksum_size = match checksum_type {
        0 => 0usize,
        1 => 4usize,
        _ => {
            return Err(FormatError::from(
                "unsupported Binary G-code checksum".to_owned(),
            ));
        }
    };

    let mut decoded = Vec::new();
    let mut off = 10usize;
    while off + 8 <= raw.len() {
        let block_start = off;
        let b_type = u16::from_le_bytes([raw[off], raw[off + 1]]);
        let comp = u16::from_le_bytes([raw[off + 2], raw[off + 3]]);
        let uncomp_u32 =
            u32::from_le_bytes([raw[off + 4], raw[off + 5], raw[off + 6], raw[off + 7]]);
        if (uncomp_u32 as usize) > MAX_BGCODE_DECODED_BYTES {
            return Err(FormatError::from(
                "Binary G-code exceeds decoded size budget".to_owned(),
            ));
        }
        let uncomp_size = uncomp_u32 as usize;
        off += 8;
        let mut data_size = uncomp_size;
        if comp != 0 {
            if off + 4 > raw.len() {
                return Err(FormatError::from(
                    "truncated Binary G-code block".to_owned(),
                ));
            }
            let data_u32 = u32::from_le_bytes([raw[off], raw[off + 1], raw[off + 2], raw[off + 3]]);
            if (data_u32 as usize) > MAX_BGCODE_DECODED_BYTES {
                return Err(FormatError::from(
                    "Binary G-code exceeds decoded size budget".to_owned(),
                ));
            }
            data_size = data_u32 as usize;
            off += 4;
        }
        let param_size = match b_type {
            0..=4 => 2usize,
            5 => 6usize,
            _ => {
                return Err(FormatError::from(
                    "unknown Binary G-code block type".to_owned(),
                ));
            }
        };
        if off + param_size > raw.len() {
            return Err(FormatError::from(
                "truncated Binary G-code block parameters".to_owned(),
            ));
        }
        let encoding = u16::from_le_bytes([raw[off], raw[off + 1]]);
        off += param_size;
        if off.saturating_add(data_size).saturating_add(checksum_size) > raw.len() {
            return Err(FormatError::from(
                "truncated Binary G-code payload".to_owned(),
            ));
        }
        let payload = &raw[off..off + data_size];
        if checksum_type == 1 {
            let c_off = off + data_size;
            let want_crc =
                u32::from_le_bytes([raw[c_off], raw[c_off + 1], raw[c_off + 2], raw[c_off + 3]]);
            let got_crc = crc32fast::hash(&raw[block_start..c_off]);
            if got_crc != want_crc {
                return Err(FormatError::from(
                    "corrupt Binary G-code CRC32 checksum".to_owned(),
                ));
            }
        }
        off += data_size + checksum_size;
        if b_type == 5 {
            if comp != 0 {
                if uncomp_size > MAX_THUMBNAIL_BYTES {
                    return Err(FormatError::from(
                        "Binary G-code exceeds decoded size budget".to_owned(),
                    ));
                }
                let thumb_n = match comp {
                    1 => decompress_zlib_or_flate(payload, uncomp_size)?.len(),
                    2 => decode_heatshrink(payload, 11, 4, uncomp_size + 1)?.len(),
                    3 => decode_heatshrink(payload, 12, 4, uncomp_size + 1)?.len(),
                    _ => {
                        return Err(FormatError::from(
                            "unsupported Binary G-code compression".to_owned(),
                        ));
                    }
                };
                if thumb_n != uncomp_size {
                    return Err(FormatError::from(
                        "corrupt Binary G-code block size".to_owned(),
                    ));
                }
            }
            continue;
        }
        if decoded.len().saturating_add(uncomp_size) > MAX_BGCODE_DECODED_BYTES {
            return Err(FormatError::from(
                "Binary G-code exceeds decoded size budget".to_owned(),
            ));
        }
        let rem = MAX_BGCODE_DECODED_BYTES - decoded.len();
        let mut block_bytes = match comp {
            0 => payload.to_vec(),
            1 => decompress_zlib_or_flate(payload, rem)?,
            2 => decode_heatshrink(payload, 11, 4, rem)?,
            3 => decode_heatshrink(payload, 12, 4, rem)?,
            _ => {
                return Err(FormatError::from(
                    "unsupported Binary G-code compression".to_owned(),
                ));
            }
        };
        if block_bytes.len() != uncomp_size {
            return Err(FormatError::from(
                "corrupt Binary G-code block size".to_owned(),
            ));
        }
        if b_type == 1 {
            block_bytes = match encoding {
                0 => block_bytes,
                1 => decode_meatpack(&block_bytes, MeatpackMode::Standard, rem)?,
                2 => decode_meatpack(&block_bytes, MeatpackMode::Modified, rem)?,
                _ => {
                    return Err(FormatError::from(
                        "unsupported Binary G-code encoding".to_owned(),
                    ));
                }
            };
            decoded.extend_from_slice(&block_bytes);
            if !block_bytes.is_empty() && block_bytes[block_bytes.len() - 1] != b'\n' {
                decoded.push(b'\n');
            }
        } else if !block_bytes.is_empty() {
            let body = block_bytes.strip_suffix(b"\n").unwrap_or(&block_bytes);
            for raw_bytes in body.split(|&b| b == b'\n') {
                let raw_bytes = raw_bytes.strip_suffix(b"\r").unwrap_or(raw_bytes);
                if raw_bytes.len() > MAX_LINE_BYTES_4M {
                    return Err(FormatError::from(
                        "Binary G-code exceeds decoded size budget".to_owned(),
                    ));
                }
                let line = raw_bytes.trim_ascii();
                if !line.is_empty() {
                    decoded.extend_from_slice(b"; ");
                    decoded.extend_from_slice(line);
                    decoded.push(b'\n');
                }
            }
        }
        if decoded.len() > MAX_BGCODE_DECODED_BYTES {
            return Err(FormatError::from(
                "Binary G-code exceeds decoded size budget".to_owned(),
            ));
        }
    }
    if decoded.is_empty() {
        return Err(FormatError::from(
            "Binary G-code contains no printable extrusion moves".to_owned(),
        ));
    }
    inspect_gcode_reader(Cursor::new(&decoded), s)?;
    "gcode".clone_into(&mut s.stream_format);
    s.stream_bytes = decoded;
    Ok(())
}
