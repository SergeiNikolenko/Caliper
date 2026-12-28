package macos

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const (
	actionTimeout     = 8 * time.Second
	discoveryCacheTTL = 60 * time.Second
	iconCacheTTL      = 10 * time.Minute
)

type AppTarget struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	AppPath  string `json:"appPath"`
	BundleID string `json:"bundleId,omitempty"`
	Rank     int    `json:"rank"`
}

type ActionRequest struct {
	Type     string `json:"type"`
	TargetID string `json:"targetId,omitempty"`
}

type ActionResult struct {
	OK        bool        `json:"ok,omitempty"`
	Supported bool        `json:"supported,omitempty"`
	Targets   []AppTarget `json:"targets,omitempty"`
	IconURL   string      `json:"iconUrl,omitempty"`
}

type Runner func(ctx context.Context, name string, args ...string) ([]byte, error)

type Bridge struct {
	platform string
	run      Runner

	mu             sync.Mutex
	discoveryCache map[string]cachedApps
	iconCache      map[string]cachedIcon
}

type cachedApps struct {
	targets   []AppTarget
	expiresAt time.Time
}

type cachedIcon struct {
	iconURL   string
	expiresAt time.Time
}

func NewBridge() *Bridge {
	return &Bridge{
		platform: runtime.GOOS,
		run: func(ctx context.Context, name string, args ...string) ([]byte, error) {
			return exec.CommandContext(ctx, name, args...).Output()
		},
		discoveryCache: make(map[string]cachedApps),
		iconCache:      make(map[string]cachedIcon),
	}
}

const discoverAppsJXA = `ObjC.import("AppKit"); function run(argv) {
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
}`

const readAppIconJXA = `ObjC.import("AppKit"); function run(argv) {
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
}`

func (b *Bridge) Execute(ctx context.Context, path string, req ActionRequest, authorize func(canonical string) bool) (*ActionResult, error) {
	switch req.Type {
	case "list_apps", "app_icon", "reveal", "open_default", "open_with":
	default:
		return nil, errors.New("unsupported file action")
	}

	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return nil, errors.New("file is unavailable")
	}
	real, err = filepath.Abs(real)
	if err != nil {
		return nil, errors.New("file path invalid")
	}
	if !authorize(real) {
		return nil, errors.New("file is not authorized for this workspace")
	}
	info, err := os.Stat(real)
	if err != nil || !info.Mode().IsRegular() {
		return nil, errors.New("authorized path is not a regular file")
	}

	if b.platform != "darwin" {
		if req.Type == "list_apps" {
			return &ActionResult{Targets: []AppTarget{}, Supported: false}, nil
		}
		return nil, errors.New("Finder and Open With require macOS")
	}

	ctx, cancel := context.WithTimeout(ctx, actionTimeout)
	defer cancel()

	extKey := strings.ToLower(strings.TrimPrefix(filepath.Ext(real), "."))

	switch req.Type {
	case "reveal":
		if _, err := b.run(ctx, "/usr/bin/open", "-R", real); err != nil {
			return nil, errors.New("reveal in Finder failed")
		}
		return &ActionResult{OK: true, Supported: true}, nil

	case "open_default":
		if _, err := b.run(ctx, "/usr/bin/open", real); err != nil {
			return nil, errors.New("open default application failed")
		}
		return &ActionResult{OK: true, Supported: true}, nil

	case "app_icon":
		if req.TargetID == "finder" || req.TargetID == "default" {
			url, err := b.loadIcon(ctx, real, extKey, req.TargetID)
			if err != nil {
				return nil, err
			}
			return &ActionResult{IconURL: url, Supported: true}, nil
		}
		targets, err := b.discoverApps(ctx, real, extKey)
		if err != nil {
			return nil, err
		}
		target := findTarget(targets, req.TargetID)
		if target == nil {
			return nil, errors.New("application is not registered for this file")
		}
		url, err := b.loadIcon(ctx, real, extKey, target.AppPath)
		if err != nil {
			return nil, err
		}
		return &ActionResult{IconURL: url, Supported: true}, nil

	case "list_apps":
		targets, err := b.discoverApps(ctx, real, extKey)
		if err != nil {
			return nil, err
		}
		return &ActionResult{Targets: targets, Supported: true}, nil

	case "open_with":
		targets, err := b.discoverApps(ctx, real, extKey)
		if err != nil {
			return nil, err
		}
		target := findTarget(targets, req.TargetID)
		if target == nil {
			return nil, errors.New("application is not registered for this file")
		}
		if _, err := b.run(ctx, "/usr/bin/open", "-a", target.AppPath, real); err != nil {
			return nil, errors.New("open with application failed")
		}
		return &ActionResult{OK: true, Supported: true}, nil
	}
	return nil, errors.New("unsupported file action")
}

func (b *Bridge) discoverApps(ctx context.Context, realPath, extKey string) ([]AppTarget, error) {
	now := time.Now()
	b.mu.Lock()
	if cached, ok := b.discoveryCache[extKey]; ok && cached.expiresAt.After(now) {
		b.mu.Unlock()
		return cached.targets, nil
	}
	b.mu.Unlock()

	out, err := b.run(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-e", discoverAppsJXA, realPath)
	if err != nil {
		return nil, errors.New("application discovery failed")
	}
	var raw []struct {
		AppPath  string `json:"appPath"`
		Name     string `json:"name"`
		BundleID string `json:"bundleId"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(string(out))), &raw); err != nil {
		return nil, errors.New("invalid application discovery result")
	}
	targets := make([]AppTarget, 0, len(raw))
	seen := make(map[string]bool)
	for _, app := range raw {
		if !strings.HasSuffix(app.AppPath, ".app") || app.Name == "" || seen[app.AppPath] {
			continue
		}
		seen[app.AppPath] = true
		sum := sha256.Sum256([]byte(app.AppPath))
		targets = append(targets, AppTarget{
			ID:       hex.EncodeToString(sum[:])[:24],
			Name:     strings.TrimSuffix(app.Name, ".app"),
			AppPath:  app.AppPath,
			BundleID: app.BundleID,
			Rank:     len(targets),
		})
	}
	b.mu.Lock()
	b.discoveryCache[extKey] = cachedApps{targets: targets, expiresAt: now.Add(discoveryCacheTTL)}
	b.mu.Unlock()
	return targets, nil
}

func (b *Bridge) loadIcon(ctx context.Context, realPath, extKey, target string) (string, error) {
	cacheKey := target
	if target == "default" {
		cacheKey = "default:" + extKey
	}
	now := time.Now()
	b.mu.Lock()
	if cached, ok := b.iconCache[cacheKey]; ok && cached.expiresAt.After(now) {
		b.mu.Unlock()
		return cached.iconURL, nil
	}
	b.mu.Unlock()

	out, err := b.run(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-e", readAppIconJXA, realPath, target)
	if err != nil {
		return "", errors.New("icon read failed")
	}
	png := strings.TrimSpace(string(out))
	if len(png) > 65536 || !strings.HasPrefix(png, "iVBORw0KGgo") {
		return "", errors.New("invalid application icon")
	}
	url := "data:image/png;base64," + png
	b.mu.Lock()
	b.iconCache[cacheKey] = cachedIcon{iconURL: url, expiresAt: now.Add(iconCacheTTL)}
	b.mu.Unlock()
	return url, nil
}

func findTarget(targets []AppTarget, id string) *AppTarget {
	for i := range targets {
		if targets[i].ID == id {
			return &targets[i]
		}
	}
	return nil
}
