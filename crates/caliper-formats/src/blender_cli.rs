//! Opt-in headless Blender CLI conversion with macOS Seatbelt sandboxing.

use crate::error::{FormatError, FormatResult};
use std::collections::HashSet;
use std::env;
use std::fmt::Write as _;
use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, LazyLock, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use regex::Regex;
use uuid::Uuid;

use crate::MAX_INSPECT_FILE_BYTES;
use crate::sanitize::safe_inspect_io_error;

const MAX_BLENDER_OUTPUT_BYTES: usize = 256 << 10;
const BLENDER_CLI_TIMEOUT: Duration = Duration::from_secs(30);

static RE_BLENDER_VER: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"Blender\s+([0-9]+\.[0-9]+(?:\.[0-9]+)?)").ok());

struct CountingSemaphore {
    state: Mutex<usize>,
    cv: Condvar,
}

struct SemPermit<'a>(&'a CountingSemaphore);

impl Drop for SemPermit<'_> {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.0.state.lock() {
            *guard += 1;
            self.0.cv.notify_one();
        }
    }
}

impl CountingSemaphore {
    const fn new(permits: usize) -> Self {
        Self {
            state: Mutex::new(permits),
            cv: Condvar::new(),
        }
    }

    fn acquire_until(
        &self,
        deadline: Instant,
        cancel: Option<&AtomicBool>,
        timeout_msg: &str,
    ) -> FormatResult<SemPermit<'_>> {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        loop {
            if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
                return Err(FormatError::from("operation cancelled".to_owned()));
            }
            if *guard > 0 {
                *guard -= 1;
                return Ok(SemPermit(self));
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(FormatError::message(timeout_msg));
            }
            let wait = (deadline - now).min(Duration::from_millis(25));
            let (next, _) = self
                .cv
                .wait_timeout(guard, wait)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard = next;
        }
    }
}

static BLENDER_SEM: CountingSemaphore = CountingSemaphore::new(1);
static NATIVE_BLEND_SEM: CountingSemaphore = CountingSemaphore::new(2);

pub(crate) fn acquire_native_blend_slot(
    deadline: Instant,
    cancel: Option<&AtomicBool>,
) -> FormatResult<impl Drop + 'static> {
    NATIVE_BLEND_SEM.acquire_until(deadline, cancel, "Blender (.blend) parsing timed out")
}

const BLENDER_EXPORT_SCRIPT: &str = r#"import bpy, os, sys
argv = sys.argv
if "--" not in argv:
    sys.exit(2)
args = argv[argv.index("--") + 1:]
mode, in_path, out_glb, allowed_dir = args[0], args[1], args[2], args[3]
allowed_real = os.path.realpath(allowed_dir)
def is_confined(raw_path):
    if not raw_path:
        return True
    try:
        abs_p = bpy.path.abspath(raw_path)
        real_p = os.path.realpath(abs_p)
        return real_p == allowed_real or real_p.startswith(allowed_real + os.sep)
    except Exception:
        return False
if mode == "blend":
    bpy.ops.wm.open_mainfile(filepath=in_path, load_ui=False, use_scripts=False)
else:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if mode == "usd":
        bpy.ops.wm.usd_import(filepath=in_path)
    elif mode == "abc":
        bpy.ops.wm.alembic_import(filepath=in_path)
    else:
        sys.exit(3)
for coll_name in ("images", "sounds", "fonts", "movieclips", "libraries", "cache_files", "volumes"):
    coll = getattr(bpy.data, coll_name, None)
    if coll is None:
        continue
    for item in list(coll):
        packed = getattr(item, "packed_file", None)
        fp = getattr(item, "filepath", "")
        if packed is None and fp and not is_confined(fp):
            try:
                item.filepath = ""
            except Exception:
                pass
            try:
                coll.remove(item)
            except Exception:
                pass
bpy.ops.export_scene.gltf(
    filepath=out_glb,
    export_format="GLB",
    export_apply=True,
    export_yup=(mode != "blend"),
    export_materials="EXPORT",
    export_lights=False,
    export_cameras=False,
)
"#;

fn is_executable_file(path: &Path) -> bool {
    fs::metadata(path).is_ok_and(|m| m.is_file() && (m.permissions().mode() & 0o111) != 0)
}

#[must_use]
pub fn find_blender_cli() -> Option<PathBuf> {
    if env::var("CALIPER_ALLOW_BLENDER_CLI").as_deref() != Ok("1")
        || env::var("CALIPER_DISABLE_BLENDER_CLI").as_deref() == Ok("1")
    {
        return None;
    }
    if let Ok(custom) = env::var("CALIPER_BLENDER_PATH") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_absolute() && is_executable_file(&p) {
                return Some(p);
            }
            return None;
        }
    }
    let candidates = [
        "/Applications/Blender.app/Contents/MacOS/Blender",
        "/opt/homebrew/bin/blender",
        "/usr/local/bin/blender",
        "/usr/bin/blender",
        "/snap/bin/blender",
    ];
    for c in candidates {
        let p = PathBuf::from(c);
        if is_executable_file(&p) {
            return Some(p);
        }
    }
    None
}

fn escape_seatbelt_path(p: &str) -> FormatResult<String> {
    if p.contains('\0') || p.contains('\r') || p.contains('\n') {
        return Err(FormatError::from(
            "invalid path for sandbox profile".to_owned(),
        ));
    }
    Ok(p.replace('\\', "\\\\").replace('"', "\\\""))
}

fn push_unique(dst: &mut Vec<String>, val: String) {
    if !val.is_empty() && !dst.contains(&val) {
        dst.push(val);
    }
}

fn resolve_blender_sandbox_paths_resolved(
    real_bin: &Path,
) -> (Vec<String>, Vec<String>, Vec<String>) {
    let mut exec_literals = Vec::new();
    let mut read_subpaths = Vec::new();
    let mut read_literals = Vec::new();
    let real_str = real_bin.to_string_lossy().into_owned();
    push_unique(&mut exec_literals, real_str.clone());
    let dir = real_bin.parent().unwrap_or_else(|| Path::new("/"));
    let mut cur = dir;
    while cur != Path::new("/") && cur != Path::new(".") {
        if cur.extension().is_some_and(|e| e == "app") {
            push_unique(&mut read_subpaths, cur.to_string_lossy().into_owned());
            return (exec_literals, read_subpaths, read_literals);
        }
        let Some(next) = cur.parent() else { break };
        cur = next;
    }
    let parent = dir.parent().unwrap_or_else(|| Path::new("/"));
    let dir_base = dir.file_name().and_then(|s| s.to_str()).unwrap_or("");
    let parent_base = parent.file_name().and_then(|s| s.to_str()).unwrap_or("");
    if real_str.contains("/Cellar/blender/") && dir_base == "bin" && parent != Path::new("/") {
        push_unique(&mut read_subpaths, parent.to_string_lossy().into_owned());
        return (exec_literals, read_subpaths, read_literals);
    }
    if dir_base.to_ascii_lowercase().starts_with("blender") && dir != Path::new("/") {
        push_unique(&mut read_subpaths, dir.to_string_lossy().into_owned());
        return (exec_literals, read_subpaths, read_literals);
    }
    if dir_base == "bin"
        && parent_base.to_ascii_lowercase().starts_with("blender")
        && parent != Path::new("/")
    {
        push_unique(&mut read_subpaths, parent.to_string_lossy().into_owned());
        return (exec_literals, read_subpaths, read_literals);
    }
    push_unique(&mut read_literals, real_str);
    for sub in [
        parent.join("share").join("blender"),
        parent.join("lib").join("blender"),
    ] {
        if fs::metadata(&sub).is_ok_and(|m| m.is_dir()) {
            push_unique(&mut read_subpaths, sub.to_string_lossy().into_owned());
        }
    }
    (exec_literals, read_subpaths, read_literals)
}

fn collect_parent_literals(paths: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for p in paths {
        let mut cur = Path::new(p).parent();
        while let Some(dir) = cur {
            if dir == Path::new("/") || dir == Path::new(".") || dir.as_os_str().is_empty() {
                break;
            }
            let s = dir.to_string_lossy().into_owned();
            if seen.insert(s.clone()) {
                out.push(s);
            }
            cur = dir.parent();
        }
    }
    out
}

fn build_mac_sandbox_profile_resolved(real_bin: &Path, tmp_dir: &Path) -> FormatResult<String> {
    let (exec_lits, read_subs, read_lits) = resolve_blender_sandbox_paths_resolved(real_bin);
    let tmp_str = tmp_dir.to_string_lossy();
    let t_esc = escape_seatbelt_path(&tmp_str)?;
    let mut exec_rules = String::new();
    for p in &exec_lits {
        let esc = escape_seatbelt_path(p)?;
        let _ = writeln!(exec_rules, "(allow process-exec (literal \"{esc}\"))");
    }
    let mut all_roots = vec![tmp_str.into_owned()];
    all_roots.extend(exec_lits.iter().cloned());
    all_roots.extend(read_subs.iter().cloned());
    all_roots.extend(read_lits.iter().cloned());
    let mut meta_ancestors = String::new();
    for anc in collect_parent_literals(&all_roots) {
        let esc = escape_seatbelt_path(&anc)?;
        let _ = writeln!(meta_ancestors, "  (literal \"{esc}\")");
    }
    let mut blender_read_rules = String::new();
    let mut blender_exec_map_rules = String::new();
    for p in &read_subs {
        let esc = escape_seatbelt_path(p)?;
        let _ = writeln!(blender_read_rules, "  (subpath \"{esc}\")");
        let _ = writeln!(blender_exec_map_rules, "  (subpath \"{esc}\")");
    }
    for p in &read_lits {
        let esc = escape_seatbelt_path(p)?;
        let _ = writeln!(blender_read_rules, "  (literal \"{esc}\")");
        let _ = writeln!(blender_exec_map_rules, "  (literal \"{esc}\")");
    }
    Ok(format!(
        r#"(version 1)
(deny default)
(import "system.sb")
(deny network*)
(deny appleevent-send)
(deny lsopen)
(deny process-exec)
{exec_rules}(allow process-fork)
(deny user-preference-read)
(allow iokit-open)
(deny file-read*)
(deny file-read-data)
(deny file-read-metadata)
(allow file-read-metadata
  (literal "/")
{meta_ancestors}{blender_read_rules}  (subpath "{t_esc}")
  (subpath "/System")
  (subpath "/usr/lib")
  (subpath "/usr/share/zoneinfo")
  (subpath "/usr/share/locale")
  (subpath "/Library/Frameworks")
  (subpath "/Library/GPUBundles")
  (subpath "/Library/Preferences/Logging")
  (subpath "/private/var/db")
  (subpath "/private/etc")
  (subpath "/dev")
)
(allow file-read-data
  (literal "/")
{blender_read_rules}  (subpath "{t_esc}")
  (subpath "/System/Library")
  (subpath "/System/Cryptexes")
  (subpath "/System/Volumes/Preboot/Cryptexes")
  (subpath "/usr/lib")
  (subpath "/private/var/db/dyld")
  (subpath "/Library/Frameworks")
  (subpath "/Library/GPUBundles")
  (subpath "/Library/Preferences/Logging")
  (subpath "/dev")
  (literal "/private/etc/localtime")
  (subpath "/private/var/db/timezone")
  (subpath "/usr/share/zoneinfo")
  (subpath "/usr/share/locale")
)
(allow file-map-executable
{blender_exec_map_rules}  (subpath "/System/Library")
  (subpath "/System/Cryptexes")
  (subpath "/System/Volumes/Preboot/Cryptexes")
  (subpath "/usr/lib")
  (subpath "/Library/Frameworks")
  (subpath "/Library/GPUBundles")
)
(deny file-write*)
(allow file-write*
  (subpath "{t_esc}")
  (literal "/dev/null")
  (literal "/dev/dtracehelper")
)
(deny mach-lookup
  (global-name "com.apple.pasteboard.1")
  (global-name "com.apple.coreservices.launchservicesd")
  (global-name "com.apple.lsd.mapdb")
  (global-name "com.apple.lsd.modifydb")
  (global-name "com.apple.applescript.appleevents")
  (global-name "com.apple.cfprefsd.daemon")
  (global-name "com.apple.cfprefsd.agent")
)
"#
    ))
}

fn copy_bounded_file_to_temp(src: &Path, dst: &Path, limit: u64) -> FormatResult<()> {
    let input = File::open(src).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(dst)
        .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let n = std::io::copy(&mut input.take(limit + 1), &mut output)
        .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    if n > limit {
        return Err(FormatError::from(format!(
            "file exceeds {} MiB limit",
            limit >> 20
        )));
    }
    Ok(())
}

struct TempDirGuard(PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn read_bounded_pipe(
    pipe: impl Read + Send + 'static,
    limit: usize,
) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut out = Vec::new();
        let mut reader = pipe;
        let mut chunk = [0u8; 4096];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if out.len() < limit {
                        let take = (limit - out.len()).min(n);
                        out.extend_from_slice(&chunk[..take]);
                    }
                }
            }
        }
        out
    })
}

#[derive(Debug)]
pub(crate) enum BlenderCliError {
    Fatal(String),
    Recoverable(String),
}

impl BlenderCliError {
    pub(crate) fn into_message(self) -> String {
        match self {
            Self::Fatal(msg) | Self::Recoverable(msg) => msg,
        }
    }
}

pub(crate) fn convert_with_blender_cli(
    path: &Path,
    mode: &str,
    cancel: Option<&AtomicBool>,
) -> Result<(Vec<u8>, String), BlenderCliError> {
    let bin = find_blender_cli()
        .ok_or_else(|| BlenderCliError::Recoverable("blender cli not available".to_owned()))?;
    let real_bin = fs::canonicalize(&bin)
        .map_err(|_| BlenderCliError::Recoverable("Blender conversion failed".to_owned()))?;
    if !is_executable_file(&real_bin) {
        return Err(BlenderCliError::Recoverable(
            "Blender conversion failed".to_owned(),
        ));
    }
    let abs_in = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let deadline = Instant::now() + BLENDER_CLI_TIMEOUT;
    let _permit = BLENDER_SEM
        .acquire_until(deadline, cancel, "Blender conversion timed out")
        .map_err(|e| BlenderCliError::Fatal(e.to_string()))?;

    let raw_tmp = env::temp_dir().join(format!("caliper-blender-{}", Uuid::new_v4()));
    fs::create_dir(&raw_tmp)
        .map_err(|e| BlenderCliError::Recoverable(safe_inspect_io_error(&e)))?;
    let _guard = TempDirGuard(raw_tmp.clone());
    fs::set_permissions(&raw_tmp, fs::Permissions::from_mode(0o700))
        .map_err(|_| BlenderCliError::Recoverable("Blender conversion failed".to_owned()))?;
    let tmp_dir = fs::canonicalize(&raw_tmp).unwrap_or(raw_tmp);

    let ext = abs_in.extension().and_then(|e| e.to_str()).map_or_else(
        || ".bin".to_owned(),
        |e| format!(".{}", e.to_ascii_lowercase()),
    );
    let staged_in = tmp_dir.join(format!("input{ext}"));
    copy_bounded_file_to_temp(&abs_in, &staged_in, MAX_INSPECT_FILE_BYTES)
        .map_err(|e| BlenderCliError::Recoverable(e.to_string()))?;
    let out_glb = tmp_dir.join("export.glb");

    let blender_args = [
        "--background",
        "--factory-startup",
        "--disable-autoexec",
        "--python-expr",
        BLENDER_EXPORT_SCRIPT,
        "--",
        mode,
        staged_in
            .to_str()
            .ok_or_else(|| BlenderCliError::Recoverable("Blender conversion failed".to_owned()))?,
        out_glb
            .to_str()
            .ok_or_else(|| BlenderCliError::Recoverable("Blender conversion failed".to_owned()))?,
        tmp_dir
            .to_str()
            .ok_or_else(|| BlenderCliError::Recoverable("Blender conversion failed".to_owned()))?,
    ];

    let mut cmd = if cfg!(target_os = "macos") {
        if fs::metadata("/usr/bin/sandbox-exec").is_err() {
            return Err(BlenderCliError::Fatal(
                "Blender sandbox is unavailable on macOS".to_owned(),
            ));
        }
        let profile = build_mac_sandbox_profile_resolved(&real_bin, &tmp_dir)
            .map_err(|_| BlenderCliError::Recoverable("Blender conversion failed".to_owned()))?;
        let mut c = Command::new("/usr/bin/sandbox-exec");
        c.arg("-p").arg(profile).arg(&real_bin).args(blender_args);
        c
    } else {
        let mut c = Command::new(&real_bin);
        c.args(blender_args);
        c
    };
    cmd.env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", &tmp_dir)
        .env("TMPDIR", &tmp_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|_| BlenderCliError::Recoverable("Blender conversion failed".to_owned()))?;
    let out_handle = child
        .stdout
        .take()
        .map(|p| read_bounded_pipe(p, MAX_BLENDER_OUTPUT_BYTES));
    let err_handle = child
        .stderr
        .take()
        .map(|p| read_bounded_pipe(p, MAX_BLENDER_OUTPUT_BYTES));

    let status = loop {
        if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(BlenderCliError::Fatal("operation cancelled".to_owned()));
        }
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(BlenderCliError::Fatal(
                        "Blender conversion timed out".to_owned(),
                    ));
                }
                thread::sleep(Duration::from_millis(15));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(BlenderCliError::Recoverable(
                    "Blender conversion failed".to_owned(),
                ));
            }
        }
    };

    let mut combined = out_handle.and_then(|h| h.join().ok()).unwrap_or_default();
    if let Some(err_bytes) = err_handle.and_then(|h| h.join().ok()) {
        let rem = MAX_BLENDER_OUTPUT_BYTES.saturating_sub(combined.len());
        combined.extend_from_slice(&err_bytes[..err_bytes.len().min(rem)]);
    }

    if !status.success() {
        return Err(BlenderCliError::Recoverable(
            "Blender conversion failed".to_owned(),
        ));
    }
    let glb_file = File::open(&out_glb).map_err(|_| {
        BlenderCliError::Recoverable("Blender conversion produced no geometry".to_owned())
    })?;
    let mut glb_bytes = Vec::new();
    glb_file
        .take(MAX_INSPECT_FILE_BYTES + 1)
        .read_to_end(&mut glb_bytes)
        .map_err(|e| BlenderCliError::Recoverable(safe_inspect_io_error(&e)))?;
    if (glb_bytes.len() as u64) > MAX_INSPECT_FILE_BYTES {
        return Err(BlenderCliError::Recoverable(format!(
            "file exceeds {} MiB limit",
            MAX_INSPECT_FILE_BYTES >> 20
        )));
    }
    if glb_bytes.len() < 20
        || u32::from_le_bytes([glb_bytes[0], glb_bytes[1], glb_bytes[2], glb_bytes[3]])
            != 0x4654_6C67
    {
        return Err(BlenderCliError::Recoverable(
            "Blender conversion produced invalid GLB".to_owned(),
        ));
    }
    let combined_str = String::from_utf8_lossy(&combined);
    let ver = RE_BLENDER_VER
        .as_ref()
        .and_then(|re| re.captures(&combined_str))
        .and_then(|cap| cap.get(1))
        .map_or_else(String::new, |m| m.as_str().to_owned());
    Ok((glb_bytes, ver))
}
