//! Blender (.blend) decompression, header validation, and SDNA (DNA1) schema parser.

use crate::error::{FormatError, FormatResult};
use std::io::{Cursor, Read};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use flate2::read::GzDecoder;
use memchr::memchr;
use rustc_hash::FxHashMap;

pub const MAX_DECOMPRESSED_BLEND_BYTES: usize = 128 << 20;
pub const MAX_BLEND_BLOCKS: usize = 300_000;
pub const MAX_BLEND_WORK_UNITS: usize = 16_000_000;
const MAX_DNA_ARRAY_ELEMS: usize = 1_000_000;
const MAX_DNA_STRUCT_BYTES: usize = 16 << 20;
const MAX_DNA_BYTES: usize = 16 << 20;
const MAX_DNA_NAMES: usize = 65_536;
const MAX_DNA_TYPES: usize = 16_384;
const MAX_DNA_STRUCTS: usize = 16_384;
const MAX_DNA_TOTAL_FIELDS: usize = 131_072;
const MAX_DNA_NAME_BYTES: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Endian {
    Little,
    Big,
}

impl Endian {
    #[must_use]
    pub fn u16(self, b: &[u8]) -> u16 {
        let arr = [b[0], b[1]];
        match self {
            Self::Little => u16::from_le_bytes(arr),
            Self::Big => u16::from_be_bytes(arr),
        }
    }

    #[must_use]
    pub fn u32(self, b: &[u8]) -> u32 {
        let arr = [b[0], b[1], b[2], b[3]];
        match self {
            Self::Little => u32::from_le_bytes(arr),
            Self::Big => u32::from_be_bytes(arr),
        }
    }

    #[must_use]
    pub fn u64(self, b: &[u8]) -> u64 {
        let arr = [b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]];
        match self {
            Self::Little => u64::from_le_bytes(arr),
            Self::Big => u64::from_be_bytes(arr),
        }
    }
}

pub struct BlendBudget<'a> {
    deadline: Instant,
    cancel: Option<&'a AtomicBool>,
    work: usize,
    next_check: usize,
}

impl<'a> BlendBudget<'a> {
    #[must_use]
    pub fn new(deadline: Instant, cancel: Option<&'a AtomicBool>) -> Self {
        Self {
            deadline,
            cancel,
            work: 0,
            next_check: 0,
        }
    }

    pub fn check_ctx(&self) -> FormatResult<()> {
        if self.cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
            return Err(FormatError::from("operation cancelled".to_owned()));
        }
        if Instant::now() >= self.deadline {
            return Err(FormatError::from(
                "Blender (.blend) parsing timed out".to_owned(),
            ));
        }
        Ok(())
    }

    pub fn charge(&mut self, cost: usize) -> FormatResult<()> {
        if cost > MAX_BLEND_WORK_UNITS.saturating_sub(self.work) {
            return Err(FormatError::from(
                "Blender (.blend) geometry exceeds safety budget".to_owned(),
            ));
        }
        self.work += cost;
        if self.work >= self.next_check {
            self.next_check = self.work.saturating_add(2048);
            self.check_ctx()?;
        }
        Ok(())
    }
}

pub(crate) enum BoundedReadError {
    Cancelled,
    TimedOut,
    ExceedsBudget,
    Corrupt,
}

impl BoundedReadError {
    pub(crate) fn into_message(self, corrupt_msg: &'static str) -> String {
        match self {
            Self::Cancelled => "operation cancelled".to_owned(),
            Self::TimedOut => "Blender (.blend) parsing timed out".to_owned(),
            Self::ExceedsBudget => {
                "Blender (.blend) file exceeds decompressed size budget".to_owned()
            }
            Self::Corrupt => corrupt_msg.to_owned(),
        }
    }
}

pub(crate) fn read_all_bounded_ctx(
    mut reader: impl Read,
    limit: usize,
    deadline: Instant,
    cancel: Option<&AtomicBool>,
) -> Result<Vec<u8>, BoundedReadError> {
    let mut out = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
            return Err(BoundedReadError::Cancelled);
        }
        if Instant::now() >= deadline {
            return Err(BoundedReadError::TimedOut);
        }
        let n = reader
            .read(&mut chunk)
            .map_err(|_| BoundedReadError::Corrupt)?;
        if n == 0 {
            break;
        }
        if out.len().saturating_add(n) > limit {
            return Err(BoundedReadError::ExceedsBudget);
        }
        out.extend_from_slice(&chunk[..n]);
    }
    Ok(out)
}

pub(crate) fn decompress_blend_bytes(
    raw: Vec<u8>,
    deadline: Instant,
    cancel: Option<&AtomicBool>,
) -> FormatResult<Vec<u8>> {
    if raw.len() < 12 {
        return Err(FormatError::from(
            "invalid Blender (.blend) file header".to_owned(),
        ));
    }
    if raw[0] == 0x28 && raw[1] == 0xb5 && raw[2] == 0x2f && raw[3] == 0xfd {
        let dec = zstd::stream::read::Decoder::new(Cursor::new(&raw)).map_err(|_| {
            FormatError::from("invalid zstd-compressed Blender (.blend) file".to_owned())
        })?;
        return read_all_bounded_ctx(dec, MAX_DECOMPRESSED_BLEND_BYTES, deadline, cancel).map_err(
            |err| {
                FormatError::from(err.into_message("corrupt zstd-compressed Blender (.blend) file"))
            },
        );
    }
    if raw[0] == 0x1f && raw[1] == 0x8b {
        let gz = GzDecoder::new(Cursor::new(&raw));
        return read_all_bounded_ctx(gz, MAX_DECOMPRESSED_BLEND_BYTES, deadline, cancel).map_err(
            |err| {
                FormatError::from(err.into_message("corrupt gzip-compressed Blender (.blend) file"))
            },
        );
    }
    Ok(raw)
}

pub struct BlendHeader {
    pub header_size: usize,
    pub ptr_size: usize,
    pub endian: Endian,
    pub bhead8: bool,
    pub version: String,
}

pub fn validate_blend_header(data: &[u8]) -> FormatResult<BlendHeader> {
    if data.len() < 12 || !data.starts_with(b"BLENDER") {
        return Err(FormatError::from(
            "invalid Blender (.blend) file header".to_owned(),
        ));
    }
    if data.len() >= 17 && data[7].is_ascii_digit() && data[8].is_ascii_digit() {
        let h_len = std::str::from_utf8(&data[7..9])
            .ok()
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(0);
        if !(17..=64).contains(&h_len) || data.len() < h_len {
            return Err(FormatError::from(
                "invalid Blender (.blend) file header".to_owned(),
            ));
        }
        let ptr_size = if data[9] == b'_' { 4 } else { 8 };
        let endian = if data[12] == b'V' {
            Endian::Big
        } else {
            Endian::Little
        };
        let v_bytes = &data[13..h_len];
        let version = if v_bytes.len() >= 4 {
            let maj = std::str::from_utf8(&v_bytes[..2])
                .ok()
                .and_then(|s| s.parse::<u32>().ok())
                .unwrap_or(0);
            let min_v = std::str::from_utf8(&v_bytes[2..4])
                .ok()
                .and_then(|s| s.parse::<u32>().ok())
                .unwrap_or(0);
            format!("{maj}.{min_v}")
        } else {
            String::new()
        };
        return Ok(BlendHeader {
            header_size: h_len,
            ptr_size,
            endian,
            bhead8: true,
            version,
        });
    }
    let ptr_size = match data[7] {
        b'-' => 8,
        b'_' => 4,
        _ => {
            return Err(FormatError::from(
                "invalid Blender (.blend) file header".to_owned(),
            ));
        }
    };
    let endian = match data[8] {
        b'v' => Endian::Little,
        b'V' => Endian::Big,
        _ => {
            return Err(FormatError::from(
                "invalid Blender (.blend) file header".to_owned(),
            ));
        }
    };
    let mut version = String::new();
    if data[9].is_ascii_digit()
        && let Ok(minor_str) = std::str::from_utf8(&data[10..12])
    {
        let minor = minor_str.trim_start_matches('0');
        let minor_disp = if minor.is_empty() { "0" } else { minor };
        version = format!("{}.{minor_disp}", char::from(data[9]));
    }
    Ok(BlendHeader {
        header_size: 12,
        ptr_size,
        endian,
        bhead8: false,
        version,
    })
}

pub struct BlendBlock<'a> {
    pub code: [u8; 4],
    pub code_len: usize,
    pub old: u64,
    pub data: &'a [u8],
}

impl BlendBlock<'_> {
    #[must_use]
    pub fn code_str(&self) -> &[u8] {
        &self.code[..self.code_len]
    }
}

#[derive(Clone)]
pub struct DnaField {
    pub offset: usize,
    pub size: usize,
    pub elem_size: usize,
    pub count: usize,
}

pub struct DnaStruct {
    pub size: usize,
    pub fields: FxHashMap<String, DnaField>,
}

pub struct BlendDna {
    pub structs: Vec<DnaStruct>,
    pub by_name: FxHashMap<String, usize>,
    pub ptr_size: usize,
    pub endian: Endian,
}

#[derive(Clone, Default)]
struct ParsedDnaName {
    parsed: bool,
    base: String,
    is_ptr: bool,
    count: usize,
}

fn parse_dna_name_once(raw: &str) -> FormatResult<ParsedDnaName> {
    if raw.len() > MAX_DNA_NAME_BYTES {
        return Err(FormatError::from("invalid DNA1 field".to_owned()));
    }
    let mut s = raw.trim();
    let mut is_ptr = false;
    if let Some(after) = s.strip_prefix("(*") {
        is_ptr = true;
        if let Some(idx) = after.find(')') {
            s = &after[..idx];
        }
    }
    while let Some(rest) = s.strip_prefix('*') {
        is_ptr = true;
        s = rest;
    }
    let mut count = 1usize;
    let base = if let Some(idx) = s.find('[') {
        let mut rest = &s[idx..];
        while !rest.is_empty() {
            let Some(l) = rest.find('[') else { break };
            let Some(r) = rest.find(']') else { break };
            if r <= l {
                break;
            }
            let dim = rest[l + 1..r]
                .trim()
                .parse::<usize>()
                .map_err(|_| FormatError::from("invalid DNA1 field".to_owned()))?;
            if dim == 0 || dim > MAX_DNA_ARRAY_ELEMS || count > MAX_DNA_ARRAY_ELEMS / dim {
                return Err(FormatError::from("invalid DNA1 field".to_owned()));
            }
            count *= dim;
            rest = &rest[r + 1..];
        }
        s[..idx].to_owned()
    } else {
        s.to_owned()
    };
    Ok(ParsedDnaName {
        parsed: true,
        base,
        is_ptr,
        count,
    })
}

pub fn parse_blend_dna(
    dna: &[u8],
    ptr_size: usize,
    endian: Endian,
    budget: &mut BlendBudget<'_>,
) -> FormatResult<BlendDna> {
    if dna.len() < 16 || &dna[..4] != b"SDNA" {
        return Err(FormatError::from(
            "Blender (.blend) file missing SDNA schema".to_owned(),
        ));
    }
    if dna.len() > MAX_DNA_BYTES {
        return Err(FormatError::from("DNA1 table exceeds limit".to_owned()));
    }
    let mut pos = 4usize;
    let read_u32 = |pos: &mut usize| -> FormatResult<u32> {
        if *pos + 4 > dna.len() {
            return Err(FormatError::from("truncated DNA1 block".to_owned()));
        }
        let v = endian.u32(&dna[*pos..*pos + 4]);
        *pos += 4;
        Ok(v)
    };
    let read_u16 = |pos: &mut usize| -> FormatResult<u16> {
        if *pos + 2 > dna.len() {
            return Err(FormatError::from("truncated DNA1 block".to_owned()));
        }
        let v = endian.u16(&dna[*pos..*pos + 2]);
        *pos += 2;
        Ok(v)
    };
    let align4 = |pos: &mut usize| {
        *pos = (*pos + 3) & !3;
    };
    let read_tag = |pos: &mut usize, want: &[u8; 4]| -> FormatResult<()> {
        if *pos + 4 > dna.len() || &dna[*pos..*pos + 4] != want {
            return Err(FormatError::from("invalid DNA1 section".to_owned()));
        }
        *pos += 4;
        Ok(())
    };
    let read_cstrings = |pos: &mut usize,
                         n: usize,
                         max_count: usize,
                         budget: &mut BlendBudget<'_>|
     -> FormatResult<Vec<String>> {
        if n > max_count {
            return Err(FormatError::from("DNA1 table exceeds limit".to_owned()));
        }
        let mut out = Vec::with_capacity(n);
        for _ in 0..n {
            budget.charge(1)?;
            if *pos >= dna.len() {
                return Err(FormatError::from("unterminated DNA1 string".to_owned()));
            }
            let end = dna.len().min(*pos + MAX_DNA_NAME_BYTES + 1);
            let Some(z) = memchr(0, &dna[*pos..end]) else {
                if end < dna.len() {
                    return Err(FormatError::from("invalid DNA1 field".to_owned()));
                }
                return Err(FormatError::from("unterminated DNA1 string".to_owned()));
            };
            out.push(String::from_utf8_lossy(&dna[*pos..*pos + z]).into_owned());
            *pos += z + 1;
        }
        align4(pos);
        Ok(out)
    };

    read_tag(&mut pos, b"NAME")?;
    let n_names = read_u32(&mut pos)? as usize;
    let names = read_cstrings(&mut pos, n_names, MAX_DNA_NAMES, budget)?;
    read_tag(&mut pos, b"TYPE")?;
    let n_types = read_u32(&mut pos)? as usize;
    let types = read_cstrings(&mut pos, n_types, MAX_DNA_TYPES, budget)?;
    read_tag(&mut pos, b"TLEN")?;
    let mut tlens = Vec::with_capacity(types.len());
    for _ in 0..types.len() {
        budget.charge(1)?;
        tlens.push(usize::from(read_u16(&mut pos)?));
    }
    align4(&mut pos);
    read_tag(&mut pos, b"STRC")?;
    let n_strc = read_u32(&mut pos)? as usize;
    if n_strc > MAX_DNA_STRUCTS {
        return Err(FormatError::from("invalid DNA1 struct table".to_owned()));
    }
    let mut parsed_names = vec![ParsedDnaName::default(); names.len()];
    let mut structs = Vec::with_capacity(n_strc);
    let mut by_name = FxHashMap::default();
    by_name.reserve(n_strc);
    let mut total_fields = 0usize;
    for i in 0..n_strc {
        budget.charge(1)?;
        let t_idx = usize::from(read_u16(&mut pos)?);
        if t_idx >= types.len() {
            return Err(FormatError::from("invalid DNA1 struct type".to_owned()));
        }
        let n_fields = usize::from(read_u16(&mut pos)?);
        if total_fields.saturating_add(n_fields) > MAX_DNA_TOTAL_FIELDS {
            return Err(FormatError::from("DNA1 table exceeds limit".to_owned()));
        }
        total_fields += n_fields;
        let s_size = tlens[t_idx];
        if s_size > MAX_DNA_STRUCT_BYTES {
            return Err(FormatError::from("invalid DNA1 struct type".to_owned()));
        }
        let mut fields = FxHashMap::default();
        fields.reserve(n_fields);
        let mut off = 0usize;
        for _ in 0..n_fields {
            budget.charge(1)?;
            let ft = usize::from(read_u16(&mut pos)?);
            let fn_idx = usize::from(read_u16(&mut pos)?);
            if ft >= types.len() || fn_idx >= names.len() {
                return Err(FormatError::from("invalid DNA1 field".to_owned()));
            }
            if !parsed_names[fn_idx].parsed {
                parsed_names[fn_idx] = parse_dna_name_once(&names[fn_idx])?;
            }
            let pn = &parsed_names[fn_idx];
            let elem_size = if pn.is_ptr { ptr_size } else { tlens[ft] };
            if elem_size == 0
                || elem_size > MAX_DNA_STRUCT_BYTES
                || pn.count > MAX_DNA_STRUCT_BYTES / elem_size
            {
                return Err(FormatError::from("invalid DNA1 field".to_owned()));
            }
            let sz = elem_size * pn.count;
            if off > s_size || s_size - off < sz {
                return Err(FormatError::from("invalid DNA1 field".to_owned()));
            }
            fields.insert(
                pn.base.clone(),
                DnaField {
                    offset: off,
                    size: sz,
                    elem_size,
                    count: pn.count,
                },
            );
            off += sz;
        }
        if off != s_size {
            return Err(FormatError::from("invalid DNA1 struct layout".to_owned()));
        }
        by_name.insert(types[t_idx].clone(), i);
        structs.push(DnaStruct {
            size: s_size,
            fields,
        });
    }
    Ok(BlendDna {
        structs,
        by_name,
        ptr_size,
        endian,
    })
}

#[must_use]
pub fn valid_slice_range(buf_len: usize, offset: usize, size: usize) -> bool {
    offset <= buf_len && buf_len - offset >= size
}

impl BlendDna {
    #[must_use]
    pub fn struct_by_name(&self, name: &str) -> Option<&DnaStruct> {
        self.by_name
            .get(name)
            .and_then(|&idx| self.structs.get(idx))
    }

    #[must_use]
    pub fn read_ptr(&self, buf: &[u8], st: Option<&DnaStruct>, field: &str) -> u64 {
        let Some(st) = st else { return 0 };
        let Some(f) = st.fields.get(field) else {
            return 0;
        };
        if !valid_slice_range(buf.len(), f.offset, self.ptr_size) {
            return 0;
        }
        if self.ptr_size == 8 {
            self.endian.u64(&buf[f.offset..f.offset + 8])
        } else {
            u64::from(self.endian.u32(&buf[f.offset..f.offset + 4]))
        }
    }

    #[must_use]
    pub fn read_int(&self, buf: &[u8], st: Option<&DnaStruct>, field: &str) -> Option<i64> {
        let st = st?;
        let f = st.fields.get(field)?;
        if f.elem_size == 0 || !valid_slice_range(buf.len(), f.offset, f.elem_size) {
            return None;
        }
        match f.elem_size {
            1 => Some(i64::from(buf[f.offset] as i8)),
            2 => Some(i64::from(
                self.endian.u16(&buf[f.offset..f.offset + 2]) as i16
            )),
            4 => Some(i64::from(
                self.endian.u32(&buf[f.offset..f.offset + 4]) as i32
            )),
            8 => Some(self.endian.u64(&buf[f.offset..f.offset + 8]) as i64),
            _ => None,
        }
    }

    #[must_use]
    pub fn read_f32(
        &self,
        buf: &[u8],
        st: Option<&DnaStruct>,
        field: &str,
        idx: usize,
    ) -> Option<f32> {
        let st = st?;
        let f = st.fields.get(field)?;
        if idx >= f.count || f.elem_size != 4 || f.offset > buf.len() {
            return None;
        }
        let off = f.offset.checked_add(idx.checked_mul(4)?)?;
        if !valid_slice_range(buf.len(), off, 4) {
            return None;
        }
        Some(f32::from_bits(self.endian.u32(&buf[off..off + 4])))
    }

    #[must_use]
    pub fn read_cstring(buf: &[u8], st: Option<&DnaStruct>, field: &str) -> String {
        let Some(st) = st else { return String::new() };
        let Some(f) = st.fields.get(field) else {
            return String::new();
        };
        if f.size == 0 || f.offset >= buf.len() {
            return String::new();
        }
        let span = (buf.len() - f.offset).min(f.size);
        let slice = &buf[f.offset..f.offset + span];
        let end = memchr(0, slice).unwrap_or(slice.len());
        String::from_utf8_lossy(&slice[..end]).trim().to_owned()
    }

    #[must_use]
    pub fn read_id_name(&self, buf: &[u8], st: Option<&DnaStruct>) -> String {
        let Some(st) = st else { return String::new() };
        let Some(f) = st.fields.get("id") else {
            return String::new();
        };
        if f.offset >= buf.len() {
            return String::new();
        }
        let id_st = self.struct_by_name("ID");
        let name = Self::read_cstring(&buf[f.offset..], id_st, "name");
        if name.len() > 2 && name.is_char_boundary(2) {
            name[2..].to_owned()
        } else {
            name
        }
    }
}

#[must_use]
pub fn read_raw_cstring_bounded(b: &[u8], max_bytes: usize) -> String {
    let slice = &b[..b.len().min(max_bytes)];
    let end = memchr(0, slice).unwrap_or(slice.len());
    String::from_utf8_lossy(&slice[..end]).trim().to_owned()
}
