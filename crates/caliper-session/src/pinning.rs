//! File path canonicalization, fd-pinned hashing/reading, and document construction.

use crate::error::{SessionError, SessionResult};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, Read as _};
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::fs::{FileExt as _, MetadataExt as _};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::AtomicBool;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use caliper_formats::{
    MAX_COMPANION_FILE_BYTES, MAX_COMPANIONS_PER_DOC, MAX_TOTAL_COMPANION_BYTES, format_of,
    inspect_file_with_cancel, is_supported, lowercase_ext,
};
use rustix::fs::{Mode, OFlags, open, openat};
use rustix::io::Errno;
use sha2::{Digest as _, Sha256};

use crate::types::{
    ChunkResult, DEFAULT_CHUNK_BYTES, Document, MAX_CHUNK_BYTES, MAX_FILE_BYTES, MIN_CHUNK_BYTES,
    PinnedFile, new_uuid,
};

#[must_use]
pub(crate) fn safe_fs_open_error(err: &io::Error) -> String {
    match err.kind() {
        io::ErrorKind::NotFound => "file not found".to_owned(),
        io::ErrorKind::PermissionDenied => "file permission denied".to_owned(),
        _ => "could not open file safely".to_owned(),
    }
}

fn safe_errno_open_error(err: Errno) -> String {
    if err == Errno::NOENT {
        "file not found".to_owned()
    } else if err == Errno::ACCESS || err == Errno::PERM {
        "file permission denied".to_owned()
    } else {
        "could not open file safely".to_owned()
    }
}

fn stat_identity(meta: &fs::Metadata) -> (u64, u64, u64, i64) {
    let mod_time_ns = meta
        .mtime()
        .saturating_mul(1_000_000_000)
        .saturating_add(meta.mtime_nsec());
    (meta.dev(), meta.ino(), meta.size(), mod_time_ns)
}

fn resolve_abs_path(path: &Path) -> SessionResult<PathBuf> {
    if path.is_absolute() {
        return Ok(clean_lexical(path));
    }
    let cwd = std::env::current_dir()
        .map_err(|_| SessionError::from("could not resolve file path".to_owned()))?;
    Ok(clean_lexical(&cwd.join(path)))
}

fn clean_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn open_nofollow_regular(path: &Path) -> Result<File, Errno> {
    open(
        path,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map(File::from)
}

pub(crate) fn open_confined_rel(root_dir: &str, rel_path: &str) -> SessionResult<File> {
    let root_fd = open(
        Path::new(root_dir),
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(|_| SessionError::from("authorized file is no longer accessible".to_owned()))?;
    let parts: Vec<&str> = rel_path
        .split('/')
        .filter(|seg| !seg.is_empty() && *seg != ".")
        .collect();
    if parts.is_empty() || parts.contains(&"..") {
        return Err(SessionError::from(
            "authorized file is no longer accessible".to_owned(),
        ));
    }
    let Some((leaf, parents)) = parts.split_last() else {
        return Err(SessionError::from(
            "authorized file is no longer accessible".to_owned(),
        ));
    };
    let mut owned_dir: Option<OwnedFd> = None;
    for seg in parents {
        let parent_fd = owned_dir
            .as_ref()
            .map_or_else(|| root_fd.as_fd(), AsFd::as_fd);
        let next = openat(
            parent_fd,
            *seg,
            OFlags::RDONLY
                | OFlags::DIRECTORY
                | OFlags::NOFOLLOW
                | OFlags::NONBLOCK
                | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(|_| SessionError::from("authorized file is no longer accessible".to_owned()))?;
        owned_dir = Some(next);
    }
    let parent_fd = owned_dir
        .as_ref()
        .map_or_else(|| root_fd.as_fd(), AsFd::as_fd);
    let fd = openat(
        parent_fd,
        *leaf,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(|_| SessionError::from("authorized file is no longer accessible".to_owned()))?;
    Ok(File::from(fd))
}

fn open_pinned_file(pf: &PinnedFile) -> SessionResult<File> {
    if !pf.root_dir.is_empty() && !pf.rel_path.is_empty() {
        open_confined_rel(&pf.root_dir, &pf.rel_path)
    } else {
        open_nofollow_regular(Path::new(&pf.path))
            .map_err(|_| SessionError::from("authorized file is no longer accessible".to_owned()))
    }
}

#[derive(Clone, Copy)]
pub(crate) enum SymlinkPolicy {
    Forbid,
    Allow,
}

#[derive(Clone, Copy)]
pub(crate) enum InspectMode {
    Full,
    FastOpen,
}

/// Validates, pins, hashes, and optionally buffers inline bytes for a regular file.
pub(crate) fn pin_and_hash_file_with_inline(
    path: &str,
    max_bytes: u64,
    symlink_policy: SymlinkPolicy,
    inline_limit: u64,
) -> SessionResult<(PinnedFile, String, Vec<u8>)> {
    if path.trim().is_empty() || path.len() > 4096 {
        return Err(SessionError::from(
            "file path must be non-empty and at most 4096 characters".to_owned(),
        ));
    }
    let real_buf = if matches!(symlink_policy, SymlinkPolicy::Allow) {
        fs::canonicalize(path).map_err(|err| SessionError::from(safe_fs_open_error(&err)))?
    } else {
        let abs = resolve_abs_path(Path::new(path))?;
        let lmeta = fs::symlink_metadata(&abs)
            .map_err(|err| SessionError::from(safe_fs_open_error(&err)))?;
        if lmeta.file_type().is_symlink() {
            return Err(SessionError::from(
                "authorized file was replaced by a symlink".to_owned(),
            ));
        }
        abs
    };
    let real_str = real_buf
        .to_str()
        .ok_or_else(|| SessionError::from("could not resolve file path".to_owned()))?
        .to_owned();

    let mut file = open_nofollow_regular(&real_buf).map_err(|err| {
        if err == Errno::LOOP && matches!(symlink_policy, SymlinkPolicy::Forbid) {
            "authorized file was replaced by a symlink".to_owned()
        } else {
            safe_errno_open_error(err)
        }
    })?;

    let meta = file
        .metadata()
        .map_err(|_| SessionError::from("could not inspect file".to_owned()))?;
    if !meta.is_file() {
        return Err(SessionError::from("path is not a regular file".to_owned()));
    }
    let (dev, ino, size, mod_time_ns) = stat_identity(&meta);
    if size > max_bytes {
        return Err(SessionError::from(format!(
            "file exceeds {} MiB limit",
            max_bytes >> 20
        )));
    }

    let mut hasher = Sha256::new();
    let mut inline_data = Vec::new();
    if inline_limit > 0 && size <= inline_limit {
        let mut raw = Vec::with_capacity(size as usize);
        file.by_ref()
            .take(max_bytes.saturating_add(1))
            .read_to_end(&mut raw)
            .map_err(|_| SessionError::from("could not read file".to_owned()))?;
        if raw.len() as u64 > max_bytes || raw.len() as u64 != size {
            return Err(SessionError::from(
                "file size changed during inspection".to_owned(),
            ));
        }
        hasher.update(&raw);
        inline_data = raw;
    } else {
        let mut buf = vec![0u8; 64 * 1024];
        let mut total = 0u64;
        let mut limited = file.take(max_bytes.saturating_add(1));
        loop {
            let read_len = limited
                .read(&mut buf)
                .map_err(|_| SessionError::from("could not read file".to_owned()))?;
            if read_len == 0 {
                break;
            }
            hasher.update(&buf[..read_len]);
            total = total.saturating_add(read_len as u64);
        }
        if total > max_bytes || total != size {
            return Err(SessionError::from(
                "file size changed during inspection".to_owned(),
            ));
        }
    }

    let pf = PinnedFile {
        path: real_str,
        root_dir: String::new(),
        rel_path: String::new(),
        dev,
        ino,
        size,
        mod_time_ns,
    };
    Ok((pf, hex::encode(hasher.finalize()), inline_data))
}

/// Validates, pins, and hashes a regular file without buffering inline bytes.
pub(crate) fn pin_and_hash_file(
    path: &str,
    max_bytes: u64,
    symlink_policy: SymlinkPolicy,
) -> SessionResult<(PinnedFile, String)> {
    let (pf, digest, _) = pin_and_hash_file_with_inline(path, max_bytes, symlink_policy, 0)?;
    Ok((pf, digest))
}

#[must_use]
pub fn needs_full_inspect_for_fast_open(path: &str) -> bool {
    matches!(
        lowercase_ext(Path::new(path)).as_str(),
        ".blend"
            | ".usdc"
            | ".usdz"
            | ".abc"
            | ".bgcode"
            | ".obj"
            | ".gltf"
            | ".dae"
            | ".wrl"
            | ".3ds"
            | ".lwo"
            | ".js"
            | ".bscript"
            | ".xml"
            | ".bxml"
            | ".csv"
    )
}

/// Validates a model path, resolves symlinks, and checks regular-file and size constraints.
pub(crate) fn canonicalize_model_path(raw: &str) -> SessionResult<String> {
    if raw.trim().is_empty() || raw.len() > 4096 {
        return Err(SessionError::from(
            "file path must be non-empty and at most 4096 characters".to_owned(),
        ));
    }
    if !is_supported(raw) {
        let ext = Path::new(raw)
            .extension()
            .and_then(|e| e.to_str())
            .map_or_else(String::new, |e| format!(".{e}"));
        return Err(SessionError::from(format!(
            "unsupported 3D file extension: {ext}"
        )));
    }
    let real = fs::canonicalize(raw).map_err(|err| SessionError::from(safe_fs_open_error(&err)))?;
    let real_str = real
        .to_str()
        .ok_or_else(|| SessionError::from("could not resolve file path".to_owned()))?
        .to_owned();
    let meta = fs::metadata(&real).map_err(|err| SessionError::from(safe_fs_open_error(&err)))?;
    if !meta.is_file() {
        return Err(SessionError::from("path is not a regular file".to_owned()));
    }
    if meta.size() > MAX_FILE_BYTES {
        return Err(SessionError::from(format!(
            "file exceeds {} MiB per-file limit",
            MAX_FILE_BYTES >> 20
        )));
    }
    Ok(real_str)
}

/// Verifies that a previously pinned file still matches its device, inode, size, and mtime.
pub fn verify_pinned_unchanged(pf: &PinnedFile, max_bytes: u64) -> SessionResult<()> {
    let file = open_pinned_file(pf)?;
    let meta = file
        .metadata()
        .map_err(|_| SessionError::from("could not inspect file".to_owned()))?;
    if !meta.is_file() || meta.size() > max_bytes {
        return Err(SessionError::from(
            "authorized file failed regular-file or size check".to_owned(),
        ));
    }
    let (dev, ino, size, mod_time_ns) = stat_identity(&meta);
    if dev != pf.dev || ino != pf.ino || size != pf.size || mod_time_ns != pf.mod_time_ns {
        return Err(SessionError::from(
            "authorized file changed on disk; reload to read the updated version".to_owned(),
        ));
    }
    Ok(())
}

/// Builds a pinned Document, inspecting geometry/companions unless fast-open bypasses it.
pub(crate) fn build_document_with_options(
    path: &str,
    symlink_policy: SymlinkPolicy,
    inspect_mode: InspectMode,
    inline_limit: u64,
    cancel: Option<&AtomicBool>,
) -> SessionResult<Document> {
    if !is_supported(path) {
        let ext = Path::new(path)
            .extension()
            .and_then(|e| e.to_str())
            .map_or_else(String::new, |e| format!(".{e}"));
        return Err(SessionError::from(format!(
            "unsupported 3D file extension: {ext}"
        )));
    }

    if matches!(inspect_mode, InspectMode::FastOpen) && !needs_full_inspect_for_fast_open(path) {
        let (src_pin, digest, inline_data) =
            pin_and_hash_file_with_inline(path, MAX_FILE_BYTES, symlink_policy, inline_limit)?;
        let label = Path::new(&src_pin.path)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_owned();
        return Ok(Document {
            id: new_uuid(),
            label,
            format: format_of(&src_pin.path),
            byte_count: src_pin.size,
            sha256: digest,
            stream_format: String::new(),
            stream_byte_count: 0,
            stream_sha256: String::new(),
            mod_time_ms: src_pin.mod_time_ns / 1_000_000,
            summary: None,
            companions: Vec::new(),
            path: src_pin.path.clone(),
            source: src_pin,
            companion_files: HashMap::new(),
            companion_bytes: 0,
            stream_bytes: Vec::new(),
            inline_bytes: inline_data,
            needs_repin: false,
        });
    }

    let (src_pin, digest, mut inline_data) =
        pin_and_hash_file_with_inline(path, MAX_FILE_BYTES, symlink_policy, inline_limit)?;
    let mut summary = inspect_file_with_cancel(&src_pin.path, cancel)?;
    verify_pinned_unchanged(&src_pin, MAX_FILE_BYTES)?;

    let doc_dir = Path::new(&src_pin.path)
        .parent()
        .unwrap_or_else(|| Path::new("."));
    let real_doc_dir = fs::canonicalize(doc_dir)
        .map_err(|_| SessionError::from("could not resolve document directory".to_owned()))?;
    let real_doc_dir_str = real_doc_dir
        .to_str()
        .ok_or_else(|| SessionError::from("could not resolve document directory".to_owned()))?
        .to_owned();

    let _root_check = open(
        &real_doc_dir,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(|_| SessionError::from("could not open document directory root".to_owned()))?;

    let mut comp_files = HashMap::with_capacity(summary.verified_companions.len());
    let mut valid_companions = Vec::with_capacity(summary.verified_companions.len());
    let mut comp_bytes = 0u64;

    for vc in &summary.verified_companions {
        if valid_companions.len() >= MAX_COMPANIONS_PER_DOC
            || comp_bytes.saturating_add(vc.size) > MAX_TOTAL_COMPANION_BYTES
        {
            return Err(SessionError::from(
                "companion file budget exceeded".to_owned(),
            ));
        }
        let comp_file = open_confined_rel(&real_doc_dir_str, &vc.rel_path).map_err(|_| {
            SessionError::from("authorized companion file is no longer accessible".to_owned())
        })?;
        let meta = comp_file
            .metadata()
            .map_err(|_| SessionError::from("companion file failed validation".to_owned()))?;
        if !meta.is_file() || meta.size() > MAX_COMPANION_FILE_BYTES {
            return Err(SessionError::from(
                "companion file failed validation".to_owned(),
            ));
        }
        let (dev, ino, size, mod_time_ns) = stat_identity(&meta);
        if dev != vc.dev || ino != vc.ino || size != vc.size || mod_time_ns != vc.mod_time_ns {
            return Err(SessionError::from(
                "companion file changed during inspection".to_owned(),
            ));
        }
        let mut full_path = real_doc_dir.clone();
        for seg in vc.rel_path.split('/') {
            full_path.push(seg);
        }
        let c_pin = PinnedFile {
            path: full_path.to_string_lossy().into_owned(),
            root_dir: real_doc_dir_str.clone(),
            rel_path: vc.rel_path.clone(),
            dev: vc.dev,
            ino: vc.ino,
            size: vc.size,
            mod_time_ns: vc.mod_time_ns,
        };
        comp_bytes = comp_bytes.saturating_add(c_pin.size);
        comp_files.insert(vc.rel_path.clone(), c_pin);
        valid_companions.push(vc.rel_path.clone());
    }
    valid_companions.sort();

    let mut stream_bytes = Vec::new();
    let mut stream_fmt = String::new();
    let mut stream_hash = String::new();
    let mut stream_size = 0u64;
    if !summary.stream_bytes.is_empty() {
        let raw_stream = std::mem::take(&mut summary.stream_bytes);
        if raw_stream.len() as u64 > MAX_FILE_BYTES {
            return Err(SessionError::from(format!(
                "file exceeds {} MiB per-file limit",
                MAX_FILE_BYTES >> 20
            )));
        }
        stream_fmt.clone_from(&summary.stream_format);
        stream_size = raw_stream.len() as u64;
        stream_hash = hex::encode(Sha256::digest(&raw_stream));
        if inline_limit > 0 && stream_size <= inline_limit {
            inline_data.clone_from(&raw_stream);
        } else {
            inline_data.clear();
        }
        stream_bytes = raw_stream;
    }

    let label = Path::new(&src_pin.path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_owned();

    Ok(Document {
        id: new_uuid(),
        label,
        format: format_of(&src_pin.path),
        byte_count: src_pin.size,
        sha256: digest,
        stream_format: stream_fmt,
        stream_byte_count: stream_size,
        stream_sha256: stream_hash,
        mod_time_ms: src_pin.mod_time_ns / 1_000_000,
        summary: Some(summary),
        companions: valid_companions,
        path: src_pin.path.clone(),
        source: src_pin,
        companion_files: comp_files,
        companion_bytes: comp_bytes,
        stream_bytes,
        inline_bytes: inline_data,
        needs_repin: false,
    })
}

pub(crate) fn build_document(
    path: &str,
    symlink_policy: SymlinkPolicy,
    cancel: Option<&AtomicBool>,
) -> SessionResult<Document> {
    build_document_with_options(path, symlink_policy, InspectMode::Full, 0, cancel)
}

#[must_use]
pub fn clamp_chunk(chunk_bytes: usize) -> usize {
    if chunk_bytes == 0 {
        DEFAULT_CHUNK_BYTES
    } else {
        chunk_bytes.clamp(MIN_CHUNK_BYTES, MAX_CHUNK_BYTES)
    }
}

/// Reads a verified chunk from a pinned file on disk.
pub fn read_pinned_chunk(
    pf: &PinnedFile,
    max_bytes: u64,
    offset: i64,
    chunk_bytes: usize,
) -> SessionResult<ChunkResult> {
    if offset < 0 {
        return Err(SessionError::from("negative offset".to_owned()));
    }
    let uoffset = offset as u64;
    let file = open_pinned_file(pf)?;
    let meta = file
        .metadata()
        .map_err(|_| SessionError::from("could not inspect file".to_owned()))?;
    if !meta.is_file() || meta.size() > max_bytes {
        return Err(SessionError::from(
            "authorized file failed regular-file or size validation".to_owned(),
        ));
    }
    let (dev, ino, total, mod_time_ns) = stat_identity(&meta);
    if dev != pf.dev || ino != pf.ino || total != pf.size || mod_time_ns != pf.mod_time_ns {
        return Err(SessionError::from(
            "authorized file changed on disk; reload to read the updated version".to_owned(),
        ));
    }
    if uoffset > total {
        return Err(SessionError::from("offset past end of file".to_owned()));
    }
    let clamped = clamp_chunk(chunk_bytes) as u64;
    let rem = total - uoffset;
    let size = clamped.min(rem) as usize;
    let mut buf = vec![0u8; size];
    let mut filled = 0usize;
    while filled < size {
        let got = file
            .read_at(&mut buf[filled..], uoffset + filled as u64)
            .map_err(|_| SessionError::from("could not read file".to_owned()))?;
        if got == 0 {
            buf.truncate(filled);
            break;
        }
        filled += got;
    }
    let end_off = uoffset + buf.len() as u64;
    let next_offset = (end_off < total).then_some(end_off);
    Ok(ChunkResult {
        data_base64: BASE64.encode(&buf),
        offset: uoffset,
        byte_count: total,
        next_offset,
    })
}

/// Reads a chunk from an in-memory derived stream (such as converted GLB or binary G-code).
pub fn read_memory_chunk(
    data: &[u8],
    offset: i64,
    chunk_bytes: usize,
) -> SessionResult<ChunkResult> {
    if offset < 0 {
        return Err(SessionError::from("negative offset".to_owned()));
    }
    let uoffset = offset as u64;
    let total = data.len() as u64;
    if uoffset > total {
        return Err(SessionError::from("offset past end of file".to_owned()));
    }
    let clamped = clamp_chunk(chunk_bytes) as u64;
    let rem = total - uoffset;
    let size = clamped.min(rem) as usize;
    let start = uoffset as usize;
    let slice = &data[start..start + size];
    let end_off = uoffset + size as u64;
    let next_offset = (end_off < total).then_some(end_off);
    Ok(ChunkResult {
        data_base64: BASE64.encode(slice),
        offset: uoffset,
        byte_count: total,
        next_offset,
    })
}
