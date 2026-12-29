//! Root-confined companion file collector using safe rustix openat traversal.
//!
//! Intermediate components are opened with `O_DIRECTORY | O_NOFOLLOW` and leaf
//! files with `O_NOFOLLOW | O_NONBLOCK`, rejecting all symlinks inside the root.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::Read;
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};

use percent_encoding::percent_decode_str;
use rustix::fs::{CWD, Mode, OFlags, openat};
use rustix::io::Errno;

use crate::types::VerifiedCompanion;

pub const MAX_COMPANION_FILE_BYTES: u64 = 32 << 20;
pub const MAX_TOTAL_COMPANION_BYTES: u64 = 64 << 20;
pub const MAX_COMPANIONS_PER_DOC: usize = 64;
const MAX_REJECTED_COMPANION_REFS: usize = 4096;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CompanionError {
    Unauthorized,
    Message(String),
}

impl CompanionError {
    #[must_use]
    pub fn is_unauthorized(&self) -> bool {
        matches!(self, Self::Unauthorized)
    }

    #[must_use]
    pub fn into_message(self) -> String {
        match self {
            Self::Unauthorized => "companion file is not authorized".to_owned(),
            Self::Message(msg) => msg,
        }
    }
}

pub struct CompanionCollector {
    real_root: Option<PathBuf>,
    root_fd: Option<OwnedFd>,
    resolved_dirs: HashMap<PathBuf, PathBuf>,
    items: HashMap<String, u64>,
    verified: HashMap<String, VerifiedCompanion>,
    read_seen: HashSet<String>,
    rejected: HashSet<String>,
    total_bytes: u64,
    total_read_bytes: u64,
}

impl CompanionCollector {
    #[must_use]
    pub fn new(root_dir: &Path) -> Self {
        let real_root = std::fs::canonicalize(root_dir).ok();
        let root_fd = real_root.as_ref().and_then(|rr| {
            openat(
                CWD,
                rr,
                OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
                Mode::empty(),
            )
            .ok()
        });
        Self {
            real_root,
            root_fd,
            resolved_dirs: HashMap::new(),
            items: HashMap::new(),
            verified: HashMap::new(),
            read_seen: HashSet::new(),
            rejected: HashSet::new(),
            total_bytes: 0,
            total_read_bytes: 0,
        }
    }

    fn resolve_rel(&mut self, resolve_dir: &Path, raw_ref: &str) -> Option<(Vec<String>, String)> {
        let mut r = raw_ref.trim().to_owned();
        if r.is_empty() || r.starts_with("data:") || r.contains("://") || r.starts_with("//") {
            return None;
        }
        if let Ok(decoded) = percent_decode_str(&r).decode_utf8() {
            r = decoded.into_owned();
        }
        let normalized = r.replace('\\', "/");
        if normalized.starts_with('/') {
            return None;
        }
        let real_root = self.real_root.as_ref()?;
        self.root_fd.as_ref()?;
        let real_resolve = if let Some(cached) = self.resolved_dirs.get(resolve_dir) {
            cached.clone()
        } else {
            let rr =
                std::fs::canonicalize(resolve_dir).unwrap_or_else(|_| resolve_dir.to_path_buf());
            self.resolved_dirs
                .insert(resolve_dir.to_path_buf(), rr.clone());
            rr
        };
        let joined = clean_path(&real_resolve.join(&normalized));
        let rel = joined.strip_prefix(real_root).ok()?;
        let mut parts = Vec::new();
        for comp in rel.components() {
            match comp {
                Component::Normal(seg) => {
                    let s = seg.to_str()?;
                    if s.is_empty() || s.contains('\0') {
                        return None;
                    }
                    parts.push(s.to_owned());
                }
                Component::CurDir => {}
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
            }
        }
        if parts.is_empty() {
            return None;
        }
        let slash_rel = parts.join("/");
        Some((parts, slash_rel))
    }

    fn open_confined_file(&self, parts: &[String]) -> Result<Option<File>, CompanionError> {
        let root_fd = self.root_fd.as_ref().ok_or(CompanionError::Unauthorized)?;
        let Some((leaf, parents)) = parts.split_last() else {
            return Err(CompanionError::Unauthorized);
        };
        let mut owned_dir: Option<OwnedFd> = None;
        for seg in parents {
            let parent_fd = owned_dir
                .as_ref()
                .map_or_else(|| root_fd.as_fd(), AsFd::as_fd);
            match openat(
                parent_fd,
                seg.as_str(),
                OFlags::RDONLY
                    | OFlags::DIRECTORY
                    | OFlags::NOFOLLOW
                    | OFlags::NONBLOCK
                    | OFlags::CLOEXEC,
                Mode::empty(),
            ) {
                Ok(next) => owned_dir = Some(next),
                Err(Errno::NOENT) => return Ok(None),
                Err(_) => return Err(CompanionError::Unauthorized),
            }
        }
        let parent_fd = owned_dir
            .as_ref()
            .map_or_else(|| root_fd.as_fd(), AsFd::as_fd);
        match openat(
            parent_fd,
            leaf.as_str(),
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        ) {
            Ok(fd) => Ok(Some(File::from(fd))),
            Err(Errno::NOENT) => Ok(None),
            Err(_) => Err(CompanionError::Unauthorized),
        }
    }

    fn open_verified_rel(
        &mut self,
        parts: &[String],
        slash_rel: &str,
    ) -> Result<Option<(VerifiedCompanion, File)>, CompanionError> {
        let Some(file) = self.open_confined_file(parts)? else {
            return Ok(None);
        };
        let meta = file
            .metadata()
            .map_err(|_| CompanionError::Message("could not inspect companion file".to_owned()))?;
        if !meta.is_file() {
            return Err(CompanionError::Unauthorized);
        }
        let size = meta.size();
        if size > MAX_COMPANION_FILE_BYTES {
            return Err(CompanionError::Message(format!(
                "companion file exceeds {} MiB limit",
                MAX_COMPANION_FILE_BYTES >> 20
            )));
        }
        let real_root = self
            .real_root
            .as_ref()
            .ok_or(CompanionError::Unauthorized)?;
        let mut abs_path = real_root.clone();
        for seg in parts {
            abs_path.push(seg);
        }
        let mod_time_ns = meta
            .mtime()
            .saturating_mul(1_000_000_000)
            .saturating_add(meta.mtime_nsec());
        let vc = VerifiedCompanion {
            rel_path: slash_rel.to_owned(),
            abs_path: abs_path.to_string_lossy().into_owned(),
            dev: meta.dev(),
            ino: meta.ino(),
            size,
            mod_time_ns,
        };
        if let Some(prev) = self.verified.get(slash_rel) {
            if prev.dev != vc.dev
                || prev.ino != vc.ino
                || prev.size != vc.size
                || prev.mod_time_ns != vc.mod_time_ns
            {
                return Err(CompanionError::Message(
                    "companion file changed during inspection".to_owned(),
                ));
            }
            return Ok(Some((vc, file)));
        }
        if self.items.len() >= MAX_COMPANIONS_PER_DOC
            || self.total_bytes.saturating_add(size) > MAX_TOTAL_COMPANION_BYTES
        {
            return Err(CompanionError::Message(
                "companion file budget exceeded".to_owned(),
            ));
        }
        self.items.insert(slash_rel.to_owned(), size);
        self.verified.insert(slash_rel.to_owned(), vc.clone());
        self.total_bytes = self.total_bytes.saturating_add(size);
        Ok(Some((vc, file)))
    }

    pub fn add(&mut self, resolve_dir: &Path, raw_ref: &str) -> Option<String> {
        let (parts, slash_rel) = self.resolve_rel(resolve_dir, raw_ref)?;
        if self.verified.contains_key(&slash_rel) {
            return Some(slash_rel);
        }
        if self.rejected.contains(&slash_rel) || self.rejected.len() >= MAX_REJECTED_COMPANION_REFS
        {
            return None;
        }
        if let Ok(Some((vc, _file))) = self.open_verified_rel(&parts, &slash_rel) {
            Some(vc.rel_path)
        } else {
            self.rejected.insert(slash_rel);
            None
        }
    }

    pub fn read_authorized(
        &mut self,
        resolve_dir: &Path,
        raw_ref: &str,
    ) -> Result<Option<(String, Vec<u8>)>, CompanionError> {
        let Some((parts, slash_rel)) = self.resolve_rel(resolve_dir, raw_ref) else {
            return Ok(None);
        };
        if self.read_seen.contains(&slash_rel) {
            return Ok(None);
        }
        if self.rejected.contains(&slash_rel) || self.rejected.len() >= MAX_REJECTED_COMPANION_REFS
        {
            return Ok(None);
        }
        let (vc, file) = match self.open_verified_rel(&parts, &slash_rel) {
            Ok(Some(pair)) => pair,
            Ok(None) => {
                self.rejected.insert(slash_rel);
                return Ok(None);
            }
            Err(err) => {
                if err.is_unauthorized() {
                    self.rejected.insert(slash_rel);
                }
                return Err(err);
            }
        };
        if self.total_read_bytes.saturating_add(vc.size) > MAX_TOTAL_COMPANION_BYTES {
            return Err(CompanionError::Message(
                "companion file budget exceeded".to_owned(),
            ));
        }
        self.read_seen.insert(slash_rel.clone());
        let mut buf = Vec::with_capacity((vc.size as usize).min(MAX_COMPANION_FILE_BYTES as usize));
        file.take(MAX_COMPANION_FILE_BYTES + 1)
            .read_to_end(&mut buf)
            .map_err(|_| {
                CompanionError::Message(
                    "companion file changed or exceeded size limit while reading".to_owned(),
                )
            })?;
        if (buf.len() as u64) > MAX_COMPANION_FILE_BYTES || (buf.len() as u64) != vc.size {
            return Err(CompanionError::Message(
                "companion file changed or exceeded size limit while reading".to_owned(),
            ));
        }
        self.total_read_bytes = self.total_read_bytes.saturating_add(buf.len() as u64);
        Ok(Some((vc.rel_path, buf)))
    }

    #[must_use]
    pub fn list(&self) -> Vec<String> {
        let mut out: Vec<String> = self.items.keys().cloned().collect();
        out.sort();
        out
    }

    #[must_use]
    pub fn verified_list(&self) -> Vec<VerifiedCompanion> {
        let mut out: Vec<VerifiedCompanion> = self.verified.values().cloned().collect();
        out.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
        out
    }
}

fn clean_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                let _ = out.pop();
            }
            Component::Normal(seg) => out.push(seg),
        }
    }
    out
}
