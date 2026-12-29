//! macOS Finder, Open With, and application icon actions for Caliper.

#![forbid(unsafe_code)]

use std::collections::{HashMap, HashSet};
use std::io::Read as _;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};

const ACTION_TIMEOUT: Duration = Duration::from_secs(8);
const DISCOVERY_CACHE_TTL: Duration = Duration::from_secs(60);
const ICON_CACHE_TTL: Duration = Duration::from_secs(600);
const MAX_RUNNER_OUTPUT_BYTES: u64 = 4 << 20;

const DISCOVER_APPS_JXA: &str = r#"ObjC.import("AppKit"); function run(argv) {
  const urls = $.NSWorkspace.sharedWorkspace.URLsForApplicationsToOpenURL($.NSURL.fileURLWithPath(argv[0]));
  const apps = [];
  for (let i = 0; i < Math.min(Number(urls.count), 40); i++) {
    const url = urls.objectAtIndex(i);
    const bundle = $.NSBundle.bundleWithURL(url);
    apps.push({
      appPath: ObjC.unwrap(url.path),
      name: ObjC.unwrap($.NSFileManager.defaultManager.displayNameAtPath(url.path)),
      bundleId: ObjC.unwrap(bundle.bundleIdentifier) || ""
    });
  }
  return JSON.stringify(apps);
}"#;

const READ_APP_ICON_JXA: &str = r#"ObjC.import("AppKit"); function run(argv) {
  const workspace = $.NSWorkspace.sharedWorkspace;
  let path = argv[1];
  if (path === "finder") {
    path = "/System/Library/CoreServices/Finder.app";
  } else if (path === "default") {
    const defUrl = workspace.URLForApplicationToOpenURL($.NSURL.fileURLWithPath(argv[0]));
    if (!defUrl) throw new Error("No default application.");
    path = ObjC.unwrap(defUrl.path);
  }
  const bundle = $.NSBundle.bundleWithPath(path);
  const iconName = bundle ? ObjC.unwrap(bundle.objectForInfoDictionaryKey("CFBundleIconFile")) : null;
  const resource = iconName ? bundle.pathForResourceOfType(String(iconName).replace(/\.icns$/i, ""), "icns") : null;
  const icon = resource && ObjC.unwrap(resource) ? $.NSImage.alloc.initWithContentsOfFile(resource) : workspace.iconForFile(path);
  const bitmap = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
    null, 64, 64, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0
  );
  $.NSGraphicsContext.saveGraphicsState;
  $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(bitmap));
  $.NSColor.clearColor.set;
  $.NSRectFillUsingOperation($.NSMakeRect(0, 0, 64, 64), $.NSCompositingOperationClear);
  icon.drawInRectFromRectOperationFraction($.NSMakeRect(0, 0, 64, 64), $.NSZeroRect, $.NSCompositingOperationSourceOver, 1);
  $.NSGraphicsContext.restoreGraphicsState;
  return ObjC.unwrap(bitmap.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({})).base64EncodedStringWithOptions(0));
}"#;

/// Result alias for macOS system actions.
pub type MacOsResult<T> = Result<T, MacOsError>;

/// Structured error returned by macOS host integration helpers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MacOsError {
    /// Action is unavailable on non-macOS hosts.
    UnsupportedPlatform,
    /// Action failed validation, authorization, or command execution.
    Message(String),
}

impl MacOsError {
    #[must_use]
    pub fn as_str(&self) -> &str {
        match self {
            Self::UnsupportedPlatform => "macOS action is only supported on macOS",
            Self::Message(msg) => msg.as_str(),
        }
    }
}

impl std::fmt::Display for MacOsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

impl std::error::Error for MacOsError {}

impl From<String> for MacOsError {
    fn from(msg: String) -> Self {
        Self::Message(msg)
    }
}

impl From<&'static str> for MacOsError {
    fn from(msg: &'static str) -> Self {
        Self::Message(msg.to_owned())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AppTarget {
    pub id: String,
    pub name: String,
    #[serde(rename = "appPath")]
    pub app_path: String,
    #[serde(rename = "bundleId", default, skip_serializing_if = "String::is_empty")]
    pub bundle_id: String,
    pub rank: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ActionRequest {
    #[serde(rename = "type", default)]
    pub action_type: String,
    #[serde(rename = "targetId", default, skip_serializing_if = "String::is_empty")]
    pub target_id: String,
}

#[allow(clippy::trivially_copy_pass_by_ref)]
fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ActionResult {
    #[serde(default, skip_serializing_if = "is_false")]
    pub ok: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub supported: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub targets: Vec<AppTarget>,
    #[serde(rename = "iconUrl", default, skip_serializing_if = "String::is_empty")]
    pub icon_url: String,
}

/// Pluggable OS command runner for macOS JXA and open invocations.
pub(crate) trait CommandRunner: Send + Sync {
    fn run(
        &self,
        program: &str,
        args: &[&str],
        timeout: Duration,
        cancel: Option<&AtomicBool>,
    ) -> MacOsResult<Vec<u8>>;
}

/// Production command runner with bounded stdout capture and hard timeout/cancel kill.
#[derive(Debug, Default)]
pub(crate) struct SystemRunner;

impl CommandRunner for SystemRunner {
    fn run(
        &self,
        program: &str,
        args: &[&str],
        timeout: Duration,
        cancel: Option<&AtomicBool>,
    ) -> MacOsResult<Vec<u8>> {
        let mut child = Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|err| MacOsError::from(format!("failed to launch {program}: {err}")))?;

        let stdout_handle = child.stdout.take().map(|stdout| {
            std::thread::spawn(move || {
                let mut buf = Vec::new();
                let _ = stdout.take(MAX_RUNNER_OUTPUT_BYTES).read_to_end(&mut buf);
                buf
            })
        });

        let deadline = Instant::now() + timeout;
        let status = loop {
            if cancel.is_some_and(|flag| flag.load(Ordering::Relaxed)) {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(handle) = stdout_handle {
                    let _ = handle.join();
                }
                return Err(MacOsError::from("operation cancelled".to_owned()));
            }
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) => {
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        if let Some(handle) = stdout_handle {
                            let _ = handle.join();
                        }
                        return Err(MacOsError::from("command timed out".to_owned()));
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(err) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    if let Some(handle) = stdout_handle {
                        let _ = handle.join();
                    }
                    return Err(MacOsError::from(format!("wait failed: {err}")));
                }
            }
        };

        let out = stdout_handle
            .and_then(|handle| handle.join().ok())
            .unwrap_or_default();

        if !status.success() {
            return Err(MacOsError::from(format!(
                "command exited with status {status}"
            )));
        }
        Ok(out)
    }
}

struct CachedApps {
    targets: Vec<AppTarget>,
    expires_at: Instant,
}

struct CachedIcon {
    icon_url: String,
    expires_at: Instant,
}

/// Bridge for macOS Finder / Open With / icon queries with TTL caches.
pub struct Bridge {
    platform: &'static str,
    runner: Arc<dyn CommandRunner>,
    discovery_cache: Mutex<HashMap<String, CachedApps>>,
    icon_cache: Mutex<HashMap<String, CachedIcon>>,
}

impl Default for Bridge {
    fn default() -> Self {
        Self::new()
    }
}

impl Bridge {
    /// Creates a production bridge bound to the current host platform.
    #[must_use]
    pub(crate) fn new() -> Self {
        let platform = if cfg!(target_os = "macos") {
            "darwin"
        } else {
            std::env::consts::OS
        };
        Self::with_platform_and_runner(platform, Arc::new(SystemRunner))
    }

    /// Creates a bridge with an explicit platform tag and command runner (for tests).
    #[must_use]
    pub(crate) fn with_platform_and_runner(
        platform: &'static str,
        runner: Arc<dyn CommandRunner>,
    ) -> Self {
        Self {
            platform,
            runner,
            discovery_cache: Mutex::new(HashMap::new()),
            icon_cache: Mutex::new(HashMap::new()),
        }
    }

    /// Executes an authorized macOS file action on the target path.
    pub fn execute<F>(
        &self,
        path: &Path,
        req: &ActionRequest,
        authorize: F,
        cancel: Option<&AtomicBool>,
    ) -> MacOsResult<ActionResult>
    where
        F: FnOnce(&str) -> bool,
    {
        match req.action_type.as_str() {
            "list_apps" | "app_icon" | "reveal" | "open_default" | "open_with" => {}
            _ => return Err(MacOsError::from("unsupported file action".to_owned())),
        }

        let canonical = std::fs::canonicalize(path)
            .map_err(|_| MacOsError::from("file is unavailable".to_owned()))?;
        let real_str = canonical
            .to_str()
            .ok_or_else(|| MacOsError::from("file path invalid".to_owned()))?;

        if !authorize(real_str) {
            return Err(MacOsError::from(
                "file is not authorized for this workspace".to_owned(),
            ));
        }

        let meta = std::fs::metadata(&canonical)
            .map_err(|_| MacOsError::from("authorized path is not a regular file".to_owned()))?;
        if !meta.is_file() {
            return Err(MacOsError::from(
                "authorized path is not a regular file".to_owned(),
            ));
        }

        if self.platform != "darwin" {
            if req.action_type == "list_apps" {
                return Ok(ActionResult {
                    supported: false,
                    targets: Vec::new(),
                    ..ActionResult::default()
                });
            }
            return Err(MacOsError::from(
                "Finder and Open With require macOS".to_owned(),
            ));
        }

        let ext_key = canonical
            .extension()
            .and_then(|ext| ext.to_str())
            .map_or_else(String::new, str::to_ascii_lowercase);

        match req.action_type.as_str() {
            "reveal" => {
                self.runner
                    .run("/usr/bin/open", &["-R", real_str], ACTION_TIMEOUT, cancel)
                    .map_err(|_| MacOsError::from("reveal in Finder failed".to_owned()))?;
                Ok(ActionResult {
                    ok: true,
                    supported: true,
                    ..ActionResult::default()
                })
            }
            "open_default" => {
                self.runner
                    .run("/usr/bin/open", &[real_str], ACTION_TIMEOUT, cancel)
                    .map_err(|_| MacOsError::from("open default application failed".to_owned()))?;
                Ok(ActionResult {
                    ok: true,
                    supported: true,
                    ..ActionResult::default()
                })
            }
            "app_icon" => {
                if req.target_id == "finder" || req.target_id == "default" {
                    let url = self.load_icon(real_str, &ext_key, &req.target_id, cancel)?;
                    return Ok(ActionResult {
                        icon_url: url,
                        supported: true,
                        ..ActionResult::default()
                    });
                }
                let targets = self.discover_apps(real_str, &ext_key, cancel)?;
                let target = find_target(&targets, &req.target_id).ok_or_else(|| {
                    MacOsError::from("application is not registered for this file".to_owned())
                })?;
                let url = self.load_icon(real_str, &ext_key, &target.app_path, cancel)?;
                Ok(ActionResult {
                    icon_url: url,
                    supported: true,
                    ..ActionResult::default()
                })
            }
            "list_apps" => {
                let targets = self.discover_apps(real_str, &ext_key, cancel)?;
                Ok(ActionResult {
                    targets,
                    supported: true,
                    ..ActionResult::default()
                })
            }
            "open_with" => {
                let targets = self.discover_apps(real_str, &ext_key, cancel)?;
                let target = find_target(&targets, &req.target_id).ok_or_else(|| {
                    MacOsError::from("application is not registered for this file".to_owned())
                })?;
                self.runner
                    .run(
                        "/usr/bin/open",
                        &["-a", &target.app_path, real_str],
                        ACTION_TIMEOUT,
                        cancel,
                    )
                    .map_err(|_| MacOsError::from("open with application failed".to_owned()))?;
                Ok(ActionResult {
                    ok: true,
                    supported: true,
                    ..ActionResult::default()
                })
            }
            _ => Err(MacOsError::from("unsupported file action".to_owned())),
        }
    }

    fn discover_apps(
        &self,
        real_path: &str,
        ext_key: &str,
        cancel: Option<&AtomicBool>,
    ) -> MacOsResult<Vec<AppTarget>> {
        let now = Instant::now();
        {
            let cache = self.discovery_cache.lock();
            if let Some(cached) = cache.get(ext_key)
                && cached.expires_at > now
            {
                return Ok(cached.targets.clone());
            }
        }

        let out = self
            .runner
            .run(
                "/usr/bin/osascript",
                &["-l", "JavaScript", "-e", DISCOVER_APPS_JXA, real_path],
                ACTION_TIMEOUT,
                cancel,
            )
            .map_err(|_| MacOsError::from("application discovery failed".to_owned()))?;

        let trimmed = String::from_utf8_lossy(&out);
        let raw: Vec<RawApp> = serde_json::from_str(trimmed.trim())
            .map_err(|_| MacOsError::from("invalid application discovery result".to_owned()))?;

        let mut targets = Vec::with_capacity(raw.len());
        let mut seen = HashSet::new();
        for app in raw {
            let is_app_bundle = Path::new(&app.app_path)
                .extension()
                .is_some_and(|ext| ext == "app");
            if !is_app_bundle || app.name.is_empty() || !seen.insert(app.app_path.clone()) {
                continue;
            }
            let sum = Sha256::digest(app.app_path.as_bytes());
            let id = hex::encode(sum)[..24].to_owned();
            let display_name = app
                .name
                .strip_suffix(".app")
                .unwrap_or(&app.name)
                .to_owned();
            let rank = targets.len();
            targets.push(AppTarget {
                id,
                name: display_name,
                app_path: app.app_path,
                bundle_id: app.bundle_id,
                rank,
            });
        }

        self.discovery_cache.lock().insert(
            ext_key.to_owned(),
            CachedApps {
                targets: targets.clone(),
                expires_at: now + DISCOVERY_CACHE_TTL,
            },
        );
        Ok(targets)
    }

    fn load_icon(
        &self,
        real_path: &str,
        ext_key: &str,
        target: &str,
        cancel: Option<&AtomicBool>,
    ) -> MacOsResult<String> {
        let cache_key = if target == "default" {
            format!("default:{ext_key}")
        } else {
            target.to_owned()
        };
        let now = Instant::now();
        {
            let cache = self.icon_cache.lock();
            if let Some(cached) = cache.get(&cache_key)
                && cached.expires_at > now
            {
                return Ok(cached.icon_url.clone());
            }
        }

        let out = self
            .runner
            .run(
                "/usr/bin/osascript",
                &[
                    "-l",
                    "JavaScript",
                    "-e",
                    READ_APP_ICON_JXA,
                    real_path,
                    target,
                ],
                ACTION_TIMEOUT,
                cancel,
            )
            .map_err(|_| MacOsError::from("icon read failed".to_owned()))?;

        let raw_png = String::from_utf8_lossy(&out);
        let png = raw_png.trim();
        if png.len() > 65_536 || !png.starts_with("iVBORw0KGgo") {
            return Err(MacOsError::from("invalid application icon".to_owned()));
        }
        let url = format!("data:image/png;base64,{png}");
        self.icon_cache.lock().insert(
            cache_key,
            CachedIcon {
                icon_url: url.clone(),
                expires_at: now + ICON_CACHE_TTL,
            },
        );
        Ok(url)
    }
}

#[derive(Deserialize)]
struct RawApp {
    #[serde(rename = "appPath", default)]
    app_path: String,
    #[serde(default)]
    name: String,
    #[serde(rename = "bundleId", default)]
    bundle_id: String,
}

fn find_target<'a>(targets: &'a [AppTarget], id: &str) -> Option<&'a AppTarget> {
    targets.iter().find(|target| target.id == id)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct MockRunner {
        calls: Mutex<Vec<Vec<String>>>,
        icon_payload: String,
    }

    impl CommandRunner for MockRunner {
        fn run(
            &self,
            program: &str,
            args: &[&str],
            _timeout: Duration,
            _cancel: Option<&AtomicBool>,
        ) -> MacOsResult<Vec<u8>> {
            let mut argv = vec![program.to_owned()];
            argv.extend(args.iter().map(|s| (*s).to_owned()));
            self.calls.lock().push(argv);
            if program == "/usr/bin/osascript" {
                if args.len() >= 5 && args[3] == DISCOVER_APPS_JXA {
                    return Ok(br#"[{"appPath":"/Applications/BambuStudio.app","name":"BambuStudio.app","bundleId":"com.bambulab.bambu-studio"},{"appPath":"/Applications/BambuStudio.app","name":"BambuStudio.app","bundleId":"dup"},{"appPath":"/usr/bin/ignore","name":"ignore","bundleId":""}]"#.to_vec());
                }
                return Ok(self.icon_payload.as_bytes().to_vec());
            }
            Ok(Vec::new())
        }
    }

    #[test]
    fn authorization_and_mocked_actions() -> MacOsResult<()> {
        let dir = std::env::temp_dir().join(format!("caliper-macos-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let file_path = dir.join("part.stl");
        std::fs::write(&file_path, b"solid test\nendsolid test\n").map_err(|e| e.to_string())?;

        let runner = Arc::new(MockRunner {
            calls: Mutex::new(Vec::new()),
            icon_payload: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB".to_owned(),
        });
        let bridge = Bridge::with_platform_and_runner(
            "darwin",
            Arc::clone(&runner) as Arc<dyn CommandRunner>,
        );

        assert!(
            bridge
                .execute(
                    &file_path,
                    &ActionRequest {
                        action_type: "reveal".to_owned(),
                        target_id: String::new(),
                    },
                    |_| false,
                    None,
                )
                .is_err()
        );

        assert!(
            bridge
                .execute(
                    &file_path,
                    &ActionRequest {
                        action_type: "delete".to_owned(),
                        target_id: String::new(),
                    },
                    |_| true,
                    None,
                )
                .is_err()
        );

        let res = bridge.execute(
            &file_path,
            &ActionRequest {
                action_type: "list_apps".to_owned(),
                target_id: String::new(),
            },
            |_| true,
            None,
        )?;
        assert!(res.supported);
        assert_eq!(res.targets.len(), 1);
        assert_eq!(res.targets[0].name, "BambuStudio");
        assert_eq!(res.targets[0].id.len(), 24);
        assert_eq!(res.targets[0].rank, 0);

        // Cached second discovery should not invoke osascript again
        let calls_before = runner.calls.lock().len();
        let res2 = bridge.execute(
            &file_path,
            &ActionRequest {
                action_type: "list_apps".to_owned(),
                target_id: String::new(),
            },
            |_| true,
            None,
        )?;
        assert_eq!(res2.targets, res.targets);
        assert_eq!(runner.calls.lock().len(), calls_before);

        bridge.execute(
            &file_path,
            &ActionRequest {
                action_type: "open_with".to_owned(),
                target_id: res.targets[0].id.clone(),
            },
            |_| true,
            None,
        )?;

        assert!(
            bridge
                .execute(
                    &file_path,
                    &ActionRequest {
                        action_type: "open_with".to_owned(),
                        target_id: "bogus".to_owned(),
                    },
                    |_| true,
                    None,
                )
                .is_err()
        );

        let icon = bridge.execute(
            &file_path,
            &ActionRequest {
                action_type: "app_icon".to_owned(),
                target_id: "finder".to_owned(),
            },
            |_| true,
            None,
        )?;
        assert!(
            icon.icon_url
                .starts_with("data:image/png;base64,iVBORw0KGgo")
        );

        let app_icon = bridge.execute(
            &file_path,
            &ActionRequest {
                action_type: "app_icon".to_owned(),
                target_id: res.targets[0].id.clone(),
            },
            |_| true,
            None,
        )?;
        assert!(
            app_icon
                .icon_url
                .starts_with("data:image/png;base64,iVBORw0KGgo")
        );

        bridge.execute(
            &file_path,
            &ActionRequest {
                action_type: "reveal".to_owned(),
                target_id: String::new(),
            },
            |_| true,
            None,
        )?;
        bridge.execute(
            &file_path,
            &ActionRequest {
                action_type: "open_default".to_owned(),
                target_id: String::new(),
            },
            |_| true,
            None,
        )?;

        let linux_bridge = Bridge::with_platform_and_runner(
            "linux",
            Arc::clone(&runner) as Arc<dyn CommandRunner>,
        );
        let linux_list = linux_bridge.execute(
            &file_path,
            &ActionRequest {
                action_type: "list_apps".to_owned(),
                target_id: String::new(),
            },
            |_| true,
            None,
        )?;
        assert!(!linux_list.supported);
        assert_eq!(linux_list.targets.len(), 0);
        assert!(
            linux_bridge
                .execute(
                    &file_path,
                    &ActionRequest {
                        action_type: "reveal".to_owned(),
                        target_id: String::new(),
                    },
                    |_| true,
                    None,
                )
                .is_err()
        );

        let bad_runner = Arc::new(MockRunner {
            calls: Mutex::new(Vec::new()),
            icon_payload: "not-a-png".to_owned(),
        });
        let bad_bridge = Bridge::with_platform_and_runner("darwin", bad_runner);
        assert!(
            bad_bridge
                .execute(
                    &file_path,
                    &ActionRequest {
                        action_type: "app_icon".to_owned(),
                        target_id: "default".to_owned(),
                    },
                    |_| true,
                    None,
                )
                .is_err()
        );

        let _ = std::fs::remove_dir_all(&dir);
        Ok(())
    }
}
