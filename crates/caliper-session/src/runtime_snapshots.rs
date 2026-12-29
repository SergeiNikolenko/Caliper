//! Per-process runtime asset snapshots with orphan PID cleanup.

use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _};
use std::path::{Path, PathBuf};
use std::process::Command;

use rustix::io::Errno;
use rustix::process::{Pid, test_kill_process};

use crate::types::new_uuid;

/// Returns true if a POSIX process with the given PID is alive (including EPERM).
#[must_use]
pub fn process_alive(pid: i32) -> bool {
    let Some(raw_pid) = Pid::from_raw(pid) else {
        return false;
    };
    match test_kill_process(raw_pid) {
        Ok(()) => true,
        Err(err) => err == Errno::PERM,
    }
}

/// Removes stale runtime-snapshots/pid-<pid>-* directories whose owner PID is no longer alive.
pub fn cleanup_orphan_snapshots(base_dir: &Path) {
    let Ok(entries) = fs::read_dir(base_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_dir() {
            continue;
        }
        let name_os = entry.file_name();
        let Some(name) = name_os.to_str() else {
            continue;
        };
        let Some(rest) = name.strip_prefix("pid-") else {
            continue;
        };
        let Some((pid_str, _)) = rest.split_once('-') else {
            continue;
        };
        if pid_str.is_empty() {
            continue;
        }
        let alive = pid_str
            .parse::<i32>()
            .ok()
            .filter(|&pid| pid > 0)
            .is_some_and(process_alive);
        if !alive {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

fn create_dir_0700(path: &Path) -> io::Result<()> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)
}

fn copy_file_0600(src: &Path, dst: &Path) -> io::Result<()> {
    let mut input = File::open(src)?;
    let mut output = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .mode(0o600)
        .open(dst)?;
    io::copy(&mut input, &mut output)?;
    Ok(())
}

fn copy_path_fallback(src: &Path, dst: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(src)?;
    if meta.file_type().is_symlink() {
        return Ok(());
    }
    if meta.is_file() {
        if let Some(parent) = dst.parent() {
            create_dir_0700(parent)?;
        }
        return copy_file_0600(src, dst);
    }
    if meta.is_dir() {
        create_dir_0700(dst)?;
        for entry in fs::read_dir(src)? {
            let entry = entry?;
            let child_src = entry.path();
            let child_dst = dst.join(entry.file_name());
            copy_path_fallback(&child_src, &child_dst)?;
        }
    }
    Ok(())
}

fn clone_subdir(src: &Path, dst: &Path) -> io::Result<()> {
    if cfg!(target_os = "macos")
        && Command::new("/bin/cp")
            .arg("-cR")
            .arg(src)
            .arg(dst)
            .status()
            .is_ok_and(|st| st.success())
    {
        return Ok(());
    }
    copy_path_fallback(src, dst)
}

/// Clones runtime assets (wasm, examples, workspace.html) into an isolated per-PID snapshot dir.
pub(crate) fn create_assets_snapshot(
    assets_dir: &Path,
    base_dir: &Path,
) -> io::Result<Option<PathBuf>> {
    let wasm_src = assets_dir.join("wasm");
    let ex_src = assets_dir.join("examples");
    let ws_src = assets_dir.join("workspace.html");

    let has_wasm = fs::metadata(&wasm_src).is_ok_and(|m| m.is_dir());
    let has_ex = fs::metadata(&ex_src).is_ok_and(|m| m.is_dir());
    let has_ws = fs::metadata(&ws_src).is_ok_and(|m| m.is_file());
    if !has_wasm && !has_ex && !has_ws {
        return Ok(None);
    }

    create_dir_0700(base_dir)?;
    cleanup_orphan_snapshots(base_dir);

    let uuid_prefix = &new_uuid()[..8];
    let snap_dir = base_dir.join(format!("pid-{}-{uuid_prefix}", std::process::id()));
    create_dir_0700(&snap_dir)?;

    if has_wasm && let Err(err) = clone_subdir(&wasm_src, &snap_dir.join("wasm")) {
        let _ = fs::remove_dir_all(&snap_dir);
        return Err(err);
    }
    if has_ex && let Err(err) = clone_subdir(&ex_src, &snap_dir.join("examples")) {
        let _ = fs::remove_dir_all(&snap_dir);
        return Err(err);
    }
    if has_ws && let Err(err) = clone_subdir(&ws_src, &snap_dir.join("workspace.html")) {
        let _ = fs::remove_dir_all(&snap_dir);
        return Err(err);
    }

    Ok(Some(snap_dir))
}
