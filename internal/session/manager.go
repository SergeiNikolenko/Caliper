package session

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/SergeiNikolenko/Caliper/internal/formats"
)

const (
	MaxFilesPerSession = 16
	MaxFileBytes       = 64 << 20
	MaxSessionBytes    = 128 << 20
	MaxAssetBytes      = 32 << 20
	MinChunkBytes      = 64 << 10
	MaxChunkBytes      = 1 << 20
	DefaultChunkBytes  = 512 << 10
	InlineOpenMaxBytes = 1536 << 10
	MaxRecentFiles     = 24
	MaxClosedTabs      = 12
	MaxLiveSessions    = 64
	MaxLiveStateBytes  = 128 << 10
	closedSessionTTL   = 5 * time.Minute
	idleSessionTTL     = 7 * 24 * time.Hour
)

type pinnedFile struct {
	Path      string
	RootDir   string
	RelPath   string
	Dev       uint64
	Ino       uint64
	Size      int64
	ModTimeNs int64
}

var (
	reLeakURI              = regexp.MustCompile(`(?i)(?:^|[\s"'(:=,\[\{])(?:file|https?|ftp|sftp|ssh|ws|wss|smb|data|blob):`)
	reLeakWinPath          = regexp.MustCompile(`[A-Za-z]:[/\\]`)
	reLeakUNC              = regexp.MustCompile(`\\\\`)
	reLeakPosixPath        = regexp.MustCompile(`(?:^|[\s"'(:=,\[\{])/[A-Za-z0-9._~-]`)
	reLeakTraversal        = regexp.MustCompile(`(?:^|[\s"'(:=,\[\{])(?:\.\.?[/\\]|~[/\\])`)
	reLeakBackslash        = regexp.MustCompile(`[A-Za-z0-9._-]\\[A-Za-z0-9._-]`)
	reLeakHash64           = regexp.MustCompile(`\b[0-9a-fA-F]{64}\b`)
	reLeakSysPrefix        = regexp.MustCompile(`(?i)^(?:open|stat|lstat|read|readlink|chdir|mkdir|remove|rename|chmod|symlink|link|evalsymlinks|fopen)\s+`)
	approvedPublicPatterns = []*regexp.Regexp{
		regexp.MustCompile(`^(?:operation failed|file not found|file permission denied|path is not a regular file|could not open file safely|could not resolve file path|could not resolve document directory|could not open document directory root|could not inspect file|could not inspect file identity|could not read file|file size changed during inspection|file path must be non-empty and at most 4096 characters|authorized file was replaced by a symlink|authorized file is no longer accessible|authorized file failed regular-file or size (?:check|validation)|authorized file changed on disk; reload to read the updated version|companion file is not authorized|companion file budget exceeded|companion file failed validation|companion file changed during inspection|companion file changed or exceeded size limit while reading|could not inspect companion file(?: identity)?|openRequestId is already bound to different files or options|openRequestId belongs to a closed viewer|empty workspace cannot include file paths|provide at least one file path or open an empty workspace|session not found(?: or closed)?|sessionId and token are required|sessionId is required|sessionId and action are required|sessionId, token, and presentationId are required|invalid session token|session is closed|stale or missing presentationId|documentId is required|document not found(?: in session(?: for reload)?)?|negative offset|offset past end of file|unknown asset|asset is not accessible|unknown resource URI|workspace bundle not found|closed tab is no longer available to reopen|action\.type is required|open_files requires non-empty paths array|replace_file requires documentId|viewer closed|invalid open_viewer arguments|invalid recent_files arguments|invalid open_recent arguments|provide exactly one of file or example|provide path or example|unknown example(?:; use calibration-cube or dovetail-assembly)?|file metadata is required|file is not in Caliper recent files|unsupported file action|file is unavailable|file path invalid|file is not authorized for this workspace|authorized path is not a regular file|Finder and Open With require macOS|reveal in Finder failed|open default application failed|open with application failed|application is not registered for this file|application discovery failed|invalid application discovery result|icon read failed|invalid application icon|could not locate Caliper assets directory)\.?$`),
		regexp.MustCompile(`^(?:file exceeds \d+ MiB(?: per-file)? limit|companion file exceeds \d+ MiB limit|at most \d+ files per workspace|workspace exceeds \d+ MiB total limit|unsupported 3D file extension: \.[A-Za-z0-9]{1,12}|unsupported 3D format: [a-z0-9-]{1,24}|unknown tool: [a-z0-9_.-]{1,64})$`),
		regexp.MustCompile(`^(?:model contains non-finite (?:vertex coordinates|geometry values)|STL (?:file is too short|contains no (?:valid )?triangles|triangle count(?: \d+)? exceeds limit \d+)|ASCII STL contains invalid or non-finite vertex coordinates|invalid(?: or non-finite)? 3MF transform matrix|3MF archive (?:is empty|does not contain a \.model file|exceeds (?:decompressed size budget|maximum entry count \(\d+\)|expanded instance budget \(\d+\)|expanded triangle budget \(\d+\)))|invalid 3MF archive|3MF component nesting exceeds maximum depth \(\d+\)|3MF component cycle detected|OBJ contains invalid or non-finite vertex coordinates|glTF (?:node contains non-finite transform|accessor contains non-finite bounds|node hierarchy cycle detected|scene exceeds node visit budget|node matrix contains non-finite values)|invalid glTF JSON|GLB (?:header|JSON chunk header) truncated|invalid GLB (?:magic header|JSON chunk)|invalid PLY (?:header|element count)|unterminated PLY header|PLY (?:header missing format declaration|vertex element missing x/y/z properties|vertex line has fewer columns than declared|contains invalid or non-finite vertex coordinates)|invalid IGES (?:record length \(expected 80-column records\)|section marker|record sequence number|file: missing required Start/Global/Terminate sections)|missing IGES record sequence number|STEP file exceeds inspection size limit|file does not contain ISO-10303-21 STEP header|file does not contain valid G-code commands|G-code contains no printable extrusion moves|DXF file contains no (?:drawable|supported geometric) entities|invalid COLLADA \(\.dae\) file header|invalid VRML \(\.wrl\) header: expected #VRML V2\.0|invalid FBX header)\.?$`),
		regexp.MustCompile(`^(?:(?:cutlist CSV|CSV|Bazis (?:script|XML|panel)|furniture model|panel (?:name|block name|material name|edge banding|note)|project name|script|XML(?: file)?|Cutlist (?:CSV|panel)|Panel (?:name|block name|material name|edge banding|note)|Project name|Furniture model) [A-Za-z0-9 ,.;:()/_+-]{1,160}|Disallowed Bazis property write: [A-Za-z0-9_$]{1,64}|Bazis-Mebelshchik binary archive \(\.b3d/\.fr3d/\.f3d\) is encrypted\.[A-Za-z0-9 ,./()+\-]{1,180})\.?$`),
		regexp.MustCompile(`^(?:invalid (?:Blender \(\.blend\) file header|zstd-compressed Blender \(\.blend\) file|gzip-compressed Blender \(\.blend\) file|USDA file header|USDC binary header|USD file header|USDZ archive|Alembic \(\.abc\) header|OpenCASCADE B-Rep \(\.brep\) header|Rhino 3DM \(\.3dm\) header|AMF (?:archive|XML|header)|Binary G-code \(\.bgcode\) header|OFF (?:file header|element counts|vertex line)|3DS header|LightWave \(\.lwo\) header|KMZ archive|X3D (?:XML|header)|VTK header|MagicaVoxel \(\.vox\) header|PCD header|BVH motion capture header|DNA1 (?:section|struct table|struct type|struct layout|field))|DNA1 table exceeds limit|unterminated DNA1 string|corrupt (?:zstd-compressed Blender \(\.blend\) file|gzip-compressed Blender \(\.blend\) file|Blender \(\.blend\) block length|compressed Binary G-code block|Binary G-code (?:CRC32 checksum|block size|payload)|heatshrink backreference)|Blender \(\.blend\) (?:file exceeds decompressed size budget|file missing (?:SDNA schema|DNA1 block)|geometry exceeds (?:triangle|vertex|safety) budget|parsing timed out|file contains no mesh geometry)|Blender (?:conversion (?:timed out|failed|produced no geometry|produced invalid GLB)|sandbox is unavailable on macOS)|binary USD \(\.usdc/\.usdz\) requires CALIPER_ALLOW_BLENDER_CLI=1 with local Blender or ASCII \.usda/\.glb export|Alembic \(\.abc\) requires CALIPER_ALLOW_BLENDER_CLI=1 with local Blender or \.glb/\.fbx export|USDZ archive (?:exceeds (?:maximum entry count \(\d+\)|decompressed size budget)|contains no USD scene)|AMF (?:archive (?:exceeds (?:entry limit|decompressed size budget)|contains no XML payload)|geometry exceeds triangle budget|file contains no triangles)|unsupported Binary G-code (?:\(\.bgcode\) version|compression|encoding|checksum)|truncated (?:Binary G-code (?:block|block parameters|payload)|OFF vertex section|DNA1 block)|unknown Binary G-code block type|Binary G-code (?:exceeds decoded size budget|contains no printable extrusion moves)|OFF (?:file missing vertex/face counts|geometry exceeds triangle budget)|KMZ archive (?:exceeds (?:maximum entry count \(\d+\)|decompressed size budget)|contains no COLLADA model)|point cloud (?:contains invalid coordinates|exceeds vertex budget|contains no valid points))\.?$`),
		regexp.MustCompile(`^(?:No loaded model|No G-code toolpath (?:available for this model|loaded for active document)|No sliced G-code available for plate \d+|G-code layer request was (?:superseded|cancelled)|Active document is not loaded and rendered yet|Blocked unauthorized (?:or unresolved external resource|glTF (?:buffer|image) reference)|Embedded G-code entry not found|CAD WASM asset transport is unavailable|No tessellatable solid bodies found in CAD file|Model load aborted|[Oo]peration (?:failed|cancelled|timed out)|Tab synchronization failed|Closed tab is no longer available|Reload (?:failed|did not return updated document)|Document (?:exceeds 64 MiB limit|integrity verification failed)|Invalid or oversized document length|Workspace closed|MCP host is not connected|No active Caliper session|Session is not initialized|Could not (?:parse embedded G-code|parse 3D file|encode PNG image)|open_files did not provide documents|move_tab requires valid tabId and integer toIndex|mode must be inline or fullscreen|projection must be perspective or orthographic|set_camera requires finite 3-element position and target arrays|amount must be a finite number|Part not found: [A-Za-z0-9_.-]{1,64}|Plate not found: \d+|Tab not found: [A-Za-z0-9_.-]{1,64}|Unknown target documentId: [A-Za-z0-9_.-]{1,64}|Invalid view preset: [A-Za-z0-9_-]{1,32}|Invalid shading mode: [A-Za-z0-9_-]{1,32}|Unsupported action: [A-Za-z0-9_-]{1,48}|Unsupported 3D format: [A-Za-z0-9_-]{1,24}|Input exceeds safety limits|Permission denied|File not found|Path is not a regular file)\.?$`),
	}
)

func containsSensitiveLeak(msg string) bool {
	if strings.ContainsAny(msg, "\r\n\x00") {
		return true
	}
	return reLeakURI.MatchString(msg) ||
		reLeakWinPath.MatchString(msg) ||
		reLeakUNC.MatchString(msg) ||
		reLeakPosixPath.MatchString(msg) ||
		reLeakTraversal.MatchString(msg) ||
		reLeakBackslash.MatchString(msg) ||
		reLeakHash64.MatchString(msg) ||
		reLeakSysPrefix.MatchString(msg)
}

func isApprovedPublicError(msg string) bool {
	for _, re := range approvedPublicPatterns {
		if re.MatchString(msg) {
			return true
		}
	}
	return false
}

func classifyFallbackPublicError(msg string) string {
	low := strings.ToLower(msg)
	switch {
	case strings.Contains(low, "not authorized") || strings.Contains(low, "unauthorized") || strings.Contains(low, "blocked"):
		return "unauthorized resource access"
	case strings.Contains(low, "no such file") || strings.Contains(low, "enoent") || strings.Contains(low, "file not found"):
		return "file not found"
	case strings.Contains(low, "permission denied") || strings.Contains(low, "eacces") || strings.Contains(low, "eperm"):
		return "file permission denied"
	case strings.Contains(low, "is a directory") || strings.Contains(low, "eisdir") || strings.Contains(low, "not a regular file"):
		return "path is not a regular file"
	case strings.Contains(low, "exceed") || strings.Contains(low, "budget") || strings.Contains(low, "too large") || strings.Contains(low, "limit"):
		return "input exceeds safety limits"
	case strings.Contains(low, "timed out") || strings.Contains(low, "timeout"):
		return "operation timed out"
	case strings.Contains(low, "cancel") || strings.Contains(low, "abort"):
		return "operation cancelled"
	case strings.Contains(low, "invalid") || strings.Contains(low, "corrupt") || strings.Contains(low, "malformed") || strings.Contains(low, "truncat") || strings.Contains(low, "parse") || strings.Contains(low, "syntax") || strings.Contains(low, "unsupported"):
		return "could not parse 3D file"
	default:
		return "operation failed"
	}
}

func SanitizePublicError(msg string) string {
	msg = strings.TrimSpace(msg)
	if msg == "" {
		return "operation failed"
	}
	if len(msg) <= 512 && !containsSensitiveLeak(msg) && isApprovedPublicError(msg) {
		return msg
	}
	return classifyFallbackPublicError(msg)
}

func sanitizeDisplayMode(raw string) string {
	switch strings.ToLower(formats.SanitizeModelText(raw, 32)) {
	case "inline":
		return "inline"
	case "fullscreen":
		return "fullscreen"
	default:
		return ""
	}
}

var privateKeyReplacer = strings.NewReplacer("_", "", "-", "", " ", "")

func isPrivateStateKey(normKey string) bool {
	switch privateKeyReplacer.Replace(strings.ToLower(strings.TrimSpace(normKey))) {
	case "path", "filepath", "localpath", "sourcepath", "abspath", "fullpath",
		"dir", "directory", "rootdir", "url", "uri", "href",
		"sha256", "streamsha256", "streambytecount", "streamformat",
		"companions", "verifiedcompanions",
		"token", "sessiontoken", "viewertoken", "presentationid",
		"auth", "authorization", "cookie", "secret":
		return true
	}
	return false
}

func sanitizePublicState(in map[string]any) map[string]any {
	cp := cloneAnyMap(in)
	if cp == nil {
		return nil
	}
	const (
		maxStateDepth  = 8
		maxMapEntries  = 64
		maxSliceItems  = 256
		maxStringRunes = 256
	)
	var scrub func(v any, depth int) any
	scrub = func(v any, depth int) any {
		if depth > maxStateDepth {
			return nil
		}
		switch t := v.(type) {
		case map[string]any:
			keys := make([]string, 0, len(t))
			for k := range t {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			clean := make(map[string]any, min(len(keys), maxMapEntries))
			for _, k := range keys {
				if len(clean) >= maxMapEntries {
					break
				}
				cleanKey := formats.SanitizeModelText(k, 64)
				if cleanKey == "" || isPrivateStateKey(cleanKey) {
					continue
				}
				val := t[k]
				lk := strings.ToLower(cleanKey)
				if lk == "error" || lk == "lasterror" {
					if s, ok := val.(string); ok {
						clean[cleanKey] = SanitizePublicError(s)
						continue
					}
				}
				if lk == "displaymode" {
					if s, ok := val.(string); ok {
						if cleanDM := sanitizeDisplayMode(s); cleanDM != "" {
							clean[cleanKey] = cleanDM
						}
					}
					continue
				}
				if lk == "ready" && depth == 0 {
					if b, ok := val.(bool); ok {
						clean[cleanKey] = b
					}
					continue
				}
				clean[cleanKey] = scrub(val, depth+1)
			}
			return clean
		case []any:
			limit := min(len(t), maxSliceItems)
			out := make([]any, limit)
			for i := 0; i < limit; i++ {
				out[i] = scrub(t[i], depth+1)
			}
			return out
		case string:
			return formats.SanitizeModelText(t, maxStringRunes)
		default:
			return v
		}
	}
	cleaned, _ := scrub(cp, 0).(map[string]any)
	if cleaned == nil {
		return map[string]any{}
	}
	if encoded, err := json.Marshal(cleaned); err != nil || len(encoded) > MaxLiveStateBytes {
		fallback := map[string]any{"truncated": true}
		if ready, ok := cleaned["ready"].(bool); ok {
			fallback["ready"] = ready
		}
		if dm, ok := cleaned["displayMode"].(string); ok {
			if cleanDM := sanitizeDisplayMode(dm); cleanDM != "" {
				fallback["displayMode"] = cleanDM
			}
		}
		return fallback
	}
	return cleaned
}

type PublicDocument struct {
	ID        string           `json:"id"`
	Label     string           `json:"label"`
	Format    string           `json:"format"`
	ByteCount int64            `json:"byteCount"`
	Summary   *formats.Summary `json:"summary,omitempty"`
}

type Document struct {
	ID              string           `json:"id"`
	Label           string           `json:"label"`
	Path            string           `json:"path"`
	Format          string           `json:"format"`
	ByteCount       int64            `json:"byteCount"`
	SHA256          string           `json:"sha256"`
	StreamFormat    string           `json:"streamFormat,omitempty"`
	StreamByteCount int64            `json:"streamByteCount,omitempty"`
	StreamSHA256    string           `json:"streamSha256,omitempty"`
	ModTimeMs       int64            `json:"modTimeMs"`
	Summary         *formats.Summary `json:"summary,omitempty"`
	Companions      []string         `json:"companions,omitempty"`

	source         pinnedFile
	companionFiles map[string]pinnedFile
	companionBytes int64
	streamBytes    []byte
	inlineBytes    []byte
	needsRepin     bool
}

func (d Document) ToPublic() PublicDocument {
	return PublicDocument{
		ID:        d.ID,
		Label:     formats.SanitizeModelText(d.Label, 120),
		Format:    d.Format,
		ByteCount: d.ByteCount,
		Summary:   d.Summary.ToPublic(),
	}
}

func (d Document) totalBytes() int64 {
	return d.ByteCount + d.companionBytes + int64(len(d.streamBytes))
}

func cloneDoc(d Document) Document {
	cp := d
	if len(d.Companions) > 0 {
		cp.Companions = append([]string(nil), d.Companions...)
	}
	if len(d.companionFiles) > 0 {
		cp.companionFiles = make(map[string]pinnedFile, len(d.companionFiles))
		for k, v := range d.companionFiles {
			cp.companionFiles[k] = v
		}
	}
	return cp
}

func cloneDocs(docs []Document) []Document {
	if len(docs) == 0 {
		return []Document{}
	}
	out := make([]Document, len(docs))
	for i, d := range docs {
		out[i] = cloneDoc(d)
	}
	return out
}

func publicDocs(docs []Document) []PublicDocument {
	out := make([]PublicDocument, len(docs))
	for i, d := range docs {
		out[i] = d.ToPublic()
	}
	return out
}

type PendingAction struct {
	ActionID string         `json:"actionId"`
	Action   map[string]any `json:"action"`
	Created  time.Time      `json:"-"`
}

type ActionOutcome struct {
	ActionID string         `json:"actionId"`
	Result   map[string]any `json:"result,omitempty"`
	Error    string         `json:"error,omitempty"`
}

type RecentEntry struct {
	Path      string `json:"path"`
	Label     string `json:"label"`
	Format    string `json:"format"`
	ByteCount int64  `json:"byteCount"`
	OpenedAt  int64  `json:"openedAt"`
}

type TabSyncRequest struct {
	Order    []string `json:"order,omitempty"`
	CloseIDs []string `json:"closeIds,omitempty"`
	ReopenID string   `json:"reopenId,omitempty"`
}

type Session struct {
	SessionID      string
	Token          string
	PresentationID string
	Fingerprint    string
	Entrypoint     string
	DisplayMode    string
	Documents      []Document
	DocsVersion    uint64
	recentlyClosed []Document
	Closed         bool
	ClosedAt       time.Time
	State          map[string]any
	UpdatedAt      time.Time
	LastActivity   time.Time
	TotalBytes     int64

	pendingActions []*PendingAction
	waiters        map[string]chan ActionOutcome
}

type OpenOptions struct {
	Paths         []string
	Empty         bool
	DisplayMode   string
	Entrypoint    string
	OpenRequestID string
	FastOpen      bool
}

type OpenResult struct {
	SessionID       string
	Token           string
	PresentationID  string
	Reused          bool
	DisplayMode     string
	Entrypoint      string
	DocsVersion     uint64
	Documents       []Document
	PublicDocuments []PublicDocument
	InlineBytes     map[string]string
}

type ChunkResult struct {
	DataBase64 string `json:"dataBase64"`
	Offset     int64  `json:"offset"`
	ByteCount  int64  `json:"byteCount"`
	NextOffset *int64 `json:"nextOffset"`
}

type Manager struct {
	mu           sync.Mutex
	recentMu     sync.Mutex
	persistMu    sync.Mutex
	sessions     map[string]*Session
	assetsDir    string
	snapshotRoot string
	recentPath   string
	sessionsPath string
	allowedAsset map[string]string
	assetCache   map[string]pinnedFile
}

func NewManager(assetsDir, recentPath string) *Manager {
	effectiveAssets := assetsDir
	var snapshotRoot string
	var sessionsPath string
	if recentPath != "" {
		baseDir := filepath.Dir(recentPath)
		sessionsPath = filepath.Join(baseDir, "sessions.json")
		if snapDir, err := createAssetsSnapshot(assetsDir, filepath.Join(baseDir, "runtime-snapshots")); err == nil && snapDir != "" {
			effectiveAssets = snapDir
			snapshotRoot = snapDir
		}
	}
	allowed := map[string]string{
		"wasm/occt-import-js.js":           filepath.Join(effectiveAssets, "wasm", "occt-import-js.js"),
		"wasm/occt-import-js.wasm":         filepath.Join(effectiveAssets, "wasm", "occt-import-js.wasm"),
		"wasm/draco/draco_wasm_wrapper.js": filepath.Join(effectiveAssets, "wasm", "draco", "draco_wasm_wrapper.js"),
		"wasm/draco/draco_decoder.wasm":    filepath.Join(effectiveAssets, "wasm", "draco", "draco_decoder.wasm"),
		"wasm/rhino3dm/rhino3dm.js":        filepath.Join(effectiveAssets, "wasm", "rhino3dm", "rhino3dm.js"),
		"wasm/rhino3dm/rhino3dm.wasm":      filepath.Join(effectiveAssets, "wasm", "rhino3dm", "rhino3dm.wasm"),
		"wasm/exotic-loaders.js":           filepath.Join(effectiveAssets, "wasm", "exotic-loaders.js"),
	}
	m := &Manager{
		sessions:     make(map[string]*Session),
		assetsDir:    effectiveAssets,
		snapshotRoot: snapshotRoot,
		recentPath:   recentPath,
		sessionsPath: sessionsPath,
		allowedAsset: allowed,
		assetCache:   make(map[string]pinnedFile, len(allowed)),
	}
	m.loadPersistedSessions()
	return m
}

func (m *Manager) EffectiveAssetsDir() string {
	return m.assetsDir
}

func (m *Manager) Close() {
	if m.snapshotRoot != "" {
		_ = os.RemoveAll(m.snapshotRoot)
	}
}

func processAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

func cleanupOrphanSnapshots(baseDir string) {
	entries, err := os.ReadDir(baseDir)
	if err != nil {
		return
	}
	for _, e := range entries {
		if !e.IsDir() || !strings.HasPrefix(e.Name(), "pid-") {
			continue
		}
		rest := strings.TrimPrefix(e.Name(), "pid-")
		dash := strings.IndexByte(rest, '-')
		if dash <= 0 {
			continue
		}
		pid, err := strconv.Atoi(rest[:dash])
		if err != nil || pid <= 0 || !processAlive(pid) {
			_ = os.RemoveAll(filepath.Join(baseDir, e.Name()))
		}
	}
}

func copyDirFallback(src, dst string) error {
	return filepath.WalkDir(src, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, p)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o700)
		}
		if d.Type()&os.ModeSymlink != 0 {
			return nil
		}
		in, err := os.Open(p)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
		if err != nil {
			return err
		}
		_, copyErr := io.Copy(out, in)
		closeErr := out.Close()
		if copyErr != nil {
			return copyErr
		}
		return closeErr
	})
}

func cloneSubdir(src, dst string) error {
	if runtime.GOOS == "darwin" {
		if err := exec.Command("/bin/cp", "-cR", src, dst).Run(); err == nil {
			return nil
		}
	}
	return copyDirFallback(src, dst)
}

func createAssetsSnapshot(assetsDir, baseDir string) (string, error) {
	wasmSrc := filepath.Join(assetsDir, "wasm")
	exSrc := filepath.Join(assetsDir, "examples")
	wsSrc := filepath.Join(assetsDir, "workspace.html")
	hasWasm := false
	if info, err := os.Stat(wasmSrc); err == nil && info.IsDir() {
		hasWasm = true
	}
	hasEx := false
	if info, err := os.Stat(exSrc); err == nil && info.IsDir() {
		hasEx = true
	}
	hasWs := false
	if info, err := os.Stat(wsSrc); err == nil && info.Mode().IsRegular() {
		hasWs = true
	}
	if !hasWasm && !hasEx && !hasWs {
		return "", nil
	}
	if err := os.MkdirAll(baseDir, 0o700); err != nil {
		return "", err
	}
	cleanupOrphanSnapshots(baseDir)
	snapDir := filepath.Join(baseDir, fmt.Sprintf("pid-%d-%s", os.Getpid(), NewUUID()[:8]))
	if err := os.MkdirAll(snapDir, 0o700); err != nil {
		return "", err
	}
	if hasWasm {
		if err := cloneSubdir(wasmSrc, filepath.Join(snapDir, "wasm")); err != nil {
			_ = os.RemoveAll(snapDir)
			return "", err
		}
	}
	if hasEx {
		if err := cloneSubdir(exSrc, filepath.Join(snapDir, "examples")); err != nil {
			_ = os.RemoveAll(snapDir)
			return "", err
		}
	}
	if hasWs {
		if err := cloneSubdir(wsSrc, filepath.Join(snapDir, "workspace.html")); err != nil {
			_ = os.RemoveAll(snapDir)
			return "", err
		}
	}
	return snapDir, nil
}

type persistedDoc struct {
	ID              string   `json:"id"`
	Label           string   `json:"label"`
	Path            string   `json:"path"`
	Format          string   `json:"format"`
	ByteCount       int64    `json:"byteCount"`
	SHA256          string   `json:"sha256"`
	StreamFormat    string   `json:"streamFormat,omitempty"`
	StreamByteCount int64    `json:"streamByteCount,omitempty"`
	StreamSHA256    string   `json:"streamSha256,omitempty"`
	ModTimeMs       int64    `json:"modTimeMs"`
	Companions      []string `json:"companions,omitempty"`
}

type persistedSession struct {
	SessionID      string         `json:"sessionId"`
	Token          string         `json:"token"`
	PresentationID string         `json:"presentationId"`
	Fingerprint    string         `json:"fingerprint"`
	Entrypoint     string         `json:"entrypoint,omitempty"`
	DisplayMode    string         `json:"displayMode"`
	DocsVersion    uint64         `json:"docsVersion"`
	LastActivityMs int64          `json:"lastActivityMs"`
	Documents      []persistedDoc `json:"documents"`
}

func (m *Manager) loadPersistedSessions() {
	if m.sessionsPath == "" {
		return
	}
	data, err := os.ReadFile(m.sessionsPath)
	if err != nil {
		return
	}
	var stored []persistedSession
	if err := json.Unmarshal(data, &stored); err != nil {
		return
	}
	now := time.Now()
	for _, ps := range stored {
		if ps.SessionID == "" || ps.Token == "" || ps.PresentationID == "" {
			continue
		}
		lastAct := time.UnixMilli(ps.LastActivityMs)
		if ps.LastActivityMs <= 0 || now.Sub(lastAct) > idleSessionTTL {
			continue
		}
		docs := make([]Document, 0, len(ps.Documents))
		var total int64
		for _, pd := range ps.Documents {
			if pd.ID == "" || pd.Path == "" {
				continue
			}
			docs = append(docs, Document{
				ID:              pd.ID,
				Label:           pd.Label,
				Path:            pd.Path,
				Format:          pd.Format,
				ByteCount:       pd.ByteCount,
				SHA256:          pd.SHA256,
				StreamFormat:    pd.StreamFormat,
				StreamByteCount: pd.StreamByteCount,
				StreamSHA256:    pd.StreamSHA256,
				ModTimeMs:       pd.ModTimeMs,
				Companions:      append([]string(nil), pd.Companions...),
				needsRepin:      true,
			})
			total += pd.ByteCount + pd.StreamByteCount
		}
		ver := ps.DocsVersion
		if ver == 0 {
			ver = 1
		}
		m.sessions[ps.SessionID] = &Session{
			SessionID:      ps.SessionID,
			Token:          ps.Token,
			PresentationID: ps.PresentationID,
			Fingerprint:    ps.Fingerprint,
			Entrypoint:     ps.Entrypoint,
			DisplayMode:    ps.DisplayMode,
			Documents:      docs,
			DocsVersion:    ver,
			TotalBytes:     total,
			LastActivity:   lastAct,
			waiters:        make(map[string]chan ActionOutcome),
		}
	}
	m.pruneLocked(now)
}

func (m *Manager) snapshotPersistedLocked() []persistedSession {
	if m.sessionsPath == "" {
		return nil
	}
	out := make([]persistedSession, 0, len(m.sessions))
	for _, s := range m.sessions {
		if s.Closed {
			continue
		}
		docs := make([]persistedDoc, 0, len(s.Documents))
		for _, d := range s.Documents {
			docs = append(docs, persistedDoc{
				ID:              d.ID,
				Label:           d.Label,
				Path:            d.Path,
				Format:          d.Format,
				ByteCount:       d.ByteCount,
				SHA256:          d.SHA256,
				StreamFormat:    d.StreamFormat,
				StreamByteCount: d.StreamByteCount,
				StreamSHA256:    d.StreamSHA256,
				ModTimeMs:       d.ModTimeMs,
				Companions:      append([]string(nil), d.Companions...),
			})
		}
		out = append(out, persistedSession{
			SessionID:      s.SessionID,
			Token:          s.Token,
			PresentationID: s.PresentationID,
			Fingerprint:    s.Fingerprint,
			Entrypoint:     s.Entrypoint,
			DisplayMode:    s.DisplayMode,
			DocsVersion:    s.DocsVersion,
			LastActivityMs: s.LastActivity.UnixMilli(),
			Documents:      docs,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].LastActivityMs > out[j].LastActivityMs })
	if len(out) > MaxLiveSessions {
		out = out[:MaxLiveSessions]
	}
	return out
}

func (m *Manager) writePersistedSessions(items []persistedSession) {
	if m.sessionsPath == "" {
		return
	}
	m.persistMu.Lock()
	defer m.persistMu.Unlock()
	m.mu.Lock()
	items = m.snapshotPersistedLocked()
	m.mu.Unlock()
	_ = os.MkdirAll(filepath.Dir(m.sessionsPath), 0o700)
	data, err := json.Marshal(items)
	if err != nil {
		return
	}
	tmp := m.sessionsPath + ".tmp." + NewUUID()
	if err := os.WriteFile(tmp, data, 0o600); err == nil {
		_ = os.Rename(tmp, m.sessionsPath)
	}
}

func NewUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func secretEqual(a, b string) bool {
	if len(a) == 0 || len(a) != len(b) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func statIdentity(info os.FileInfo) (uint64, uint64, error) {
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		return 0, 0, errors.New("could not inspect file identity")
	}
	return uint64(st.Dev), uint64(st.Ino), nil
}

func pinAndHashFileWithInline(path string, maxBytes int64, allowSymlink bool, inlineLimit int64) (pinnedFile, string, []byte, error) {
	if strings.TrimSpace(path) == "" || len(path) > 4096 {
		return pinnedFile{}, "", nil, errors.New("file path must be non-empty and at most 4096 characters")
	}
	var real string
	var err error
	if allowSymlink {
		real, err = filepath.EvalSymlinks(path)
		if err != nil {
			return pinnedFile{}, "", nil, safeFSOpenError(err)
		}
		real, err = filepath.Abs(real)
		if err != nil {
			return pinnedFile{}, "", nil, errors.New("could not resolve file path")
		}
	} else {
		real, err = filepath.Abs(path)
		if err != nil {
			return pinnedFile{}, "", nil, errors.New("could not resolve file path")
		}
		linfo, err := os.Lstat(real)
		if err != nil {
			return pinnedFile{}, "", nil, safeFSOpenError(err)
		}
		if linfo.Mode()&os.ModeSymlink != 0 {
			return pinnedFile{}, "", nil, errors.New("authorized file was replaced by a symlink")
		}
	}

	f, err := os.OpenFile(real, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return pinnedFile{}, "", nil, safeFSOpenError(err)
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return pinnedFile{}, "", nil, errors.New("could not inspect file")
	}
	if !info.Mode().IsRegular() {
		return pinnedFile{}, "", nil, errors.New("path is not a regular file")
	}
	if info.Size() > maxBytes {
		return pinnedFile{}, "", nil, fmt.Errorf("file exceeds %d MiB limit", maxBytes>>20)
	}
	dev, ino, err := statIdentity(info)
	if err != nil {
		return pinnedFile{}, "", nil, err
	}

	h := sha256.New()
	var inlineData []byte
	if inlineLimit > 0 && info.Size() <= inlineLimit {
		raw, rerr := io.ReadAll(io.LimitReader(f, maxBytes+1))
		if rerr != nil {
			return pinnedFile{}, "", nil, rerr
		}
		if int64(len(raw)) > maxBytes || int64(len(raw)) != info.Size() {
			return pinnedFile{}, "", nil, errors.New("file size changed during inspection")
		}
		_, _ = h.Write(raw)
		inlineData = raw
	} else {
		n, cerr := io.Copy(h, io.LimitReader(f, maxBytes+1))
		if cerr != nil {
			return pinnedFile{}, "", nil, cerr
		}
		if n > maxBytes || n != info.Size() {
			return pinnedFile{}, "", nil, errors.New("file size changed during inspection")
		}
	}
	pf := pinnedFile{
		Path:      real,
		Dev:       dev,
		Ino:       ino,
		Size:      info.Size(),
		ModTimeNs: info.ModTime().UnixNano(),
	}
	return pf, hex.EncodeToString(h.Sum(nil)), inlineData, nil
}

func pinAndHashFile(path string, maxBytes int64, allowSymlink bool) (pinnedFile, string, error) {
	pf, digest, _, err := pinAndHashFileWithInline(path, maxBytes, allowSymlink, 0)
	return pf, digest, err
}

func needsFullInspectForFastOpen(path string) bool {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".blend", ".usdc", ".usdz", ".abc", ".bgcode",
		".obj", ".gltf", ".dae", ".wrl", ".3ds", ".lwo",
		".js", ".bscript", ".xml", ".bxml", ".csv":
		return true
	default:
		return false
	}
}

func canonicalizeModelPath(p string) (string, error) {
	if strings.TrimSpace(p) == "" || len(p) > 4096 {
		return "", errors.New("file path must be non-empty and at most 4096 characters")
	}
	if !formats.IsSupported(p) {
		return "", fmt.Errorf("unsupported 3D file extension: %s", filepath.Ext(p))
	}
	real, err := filepath.EvalSymlinks(p)
	if err != nil {
		return "", safeFSOpenError(err)
	}
	real, err = filepath.Abs(real)
	if err != nil {
		return "", errors.New("could not resolve file path")
	}
	info, err := os.Stat(real)
	if err != nil {
		return "", safeFSOpenError(err)
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("path is not a regular file")
	}
	if info.Size() > MaxFileBytes {
		return "", fmt.Errorf("file exceeds %d MiB per-file limit", MaxFileBytes>>20)
	}
	return real, nil
}

func buildDocumentWithOptions(ctx context.Context, path string, allowSymlink bool, fastOpen bool, inlineLimit int64) (Document, error) {
	if !formats.IsSupported(path) {
		return Document{}, fmt.Errorf("unsupported 3D file extension: %s", filepath.Ext(path))
	}
	if fastOpen && !needsFullInspectForFastOpen(path) {
		srcPin, digest, inlineData, err := pinAndHashFileWithInline(path, MaxFileBytes, allowSymlink, inlineLimit)
		if err != nil {
			return Document{}, err
		}
		return Document{
			ID:          NewUUID(),
			Label:       filepath.Base(srcPin.Path),
			Path:        srcPin.Path,
			Format:      formats.FormatOf(srcPin.Path),
			ByteCount:   srcPin.Size,
			SHA256:      digest,
			ModTimeMs:   srcPin.ModTimeNs / int64(time.Millisecond),
			source:      srcPin,
			inlineBytes: inlineData,
		}, nil
	}
	srcPin, digest, inlineData, err := pinAndHashFileWithInline(path, MaxFileBytes, allowSymlink, inlineLimit)
	if err != nil {
		return Document{}, err
	}
	summary, err := formats.InspectFileContext(ctx, srcPin.Path)
	if err != nil {
		return Document{}, err
	}
	if err := verifyPinnedUnchanged(srcPin, MaxFileBytes); err != nil {
		return Document{}, err
	}

	docDir := filepath.Dir(srcPin.Path)
	realDocDir, err := filepath.EvalSymlinks(docDir)
	if err != nil {
		return Document{}, errors.New("could not resolve document directory")
	}
	compRoot, err := os.OpenRoot(realDocDir)
	if err != nil {
		return Document{}, errors.New("could not open document directory root")
	}
	defer compRoot.Close()
	compFiles := make(map[string]pinnedFile, len(summary.VerifiedCompanions))
	validCompanions := make([]string, 0, len(summary.VerifiedCompanions))
	var compBytes int64
	for _, vc := range summary.VerifiedCompanions {
		if len(validCompanions) >= formats.MaxCompanionsPerDoc || compBytes+vc.Size > formats.MaxTotalCompanionBytes {
			return Document{}, errors.New("companion file budget exceeded")
		}
		relOS := filepath.FromSlash(vc.RelPath)
		f, err := compRoot.OpenFile(relOS, os.O_RDONLY|syscall.O_NONBLOCK, 0)
		if err != nil {
			return Document{}, errors.New("authorized companion file is no longer accessible")
		}
		info, statErr := f.Stat()
		_ = f.Close()
		if statErr != nil || !info.Mode().IsRegular() || info.Size() > formats.MaxCompanionFileBytes {
			return Document{}, errors.New("companion file failed validation")
		}
		dev, ino, idErr := statIdentity(info)
		if idErr != nil || dev != vc.Dev || ino != vc.Ino || info.Size() != vc.Size || info.ModTime().UnixNano() != vc.ModTimeNs {
			return Document{}, errors.New("companion file changed during inspection")
		}
		cPin := pinnedFile{
			Path:      filepath.Join(realDocDir, relOS),
			RootDir:   realDocDir,
			RelPath:   vc.RelPath,
			Dev:       vc.Dev,
			Ino:       vc.Ino,
			Size:      vc.Size,
			ModTimeNs: vc.ModTimeNs,
		}
		compBytes += cPin.Size
		compFiles[vc.RelPath] = cPin
		validCompanions = append(validCompanions, vc.RelPath)
	}
	sort.Strings(validCompanions)

	var streamBytes []byte
	var streamFmt, streamHash string
	var streamSize int64
	if len(summary.StreamBytes) > 0 {
		if int64(len(summary.StreamBytes)) > MaxFileBytes {
			return Document{}, fmt.Errorf("file exceeds %d MiB per-file limit", MaxFileBytes>>20)
		}
		streamBytes = summary.StreamBytes
		streamFmt = summary.StreamFormat
		streamSize = int64(len(streamBytes))
		sum := sha256.Sum256(streamBytes)
		streamHash = hex.EncodeToString(sum[:])
		summary.StreamBytes = nil
		if inlineLimit > 0 && streamSize <= inlineLimit {
			inlineData = streamBytes
		} else {
			inlineData = nil
		}
	}

	return Document{
		ID:              NewUUID(),
		Label:           filepath.Base(srcPin.Path),
		Path:            srcPin.Path,
		Format:          formats.FormatOf(srcPin.Path),
		ByteCount:       srcPin.Size,
		SHA256:          digest,
		StreamFormat:    streamFmt,
		StreamByteCount: streamSize,
		StreamSHA256:    streamHash,
		ModTimeMs:       srcPin.ModTimeNs / int64(time.Millisecond),
		Summary:         summary,
		Companions:      validCompanions,
		source:          srcPin,
		companionFiles:  compFiles,
		companionBytes:  compBytes,
		streamBytes:     streamBytes,
		inlineBytes:     inlineData,
	}, nil
}

func buildDocument(ctx context.Context, path string, allowSymlink bool) (Document, error) {
	return buildDocumentWithOptions(ctx, path, allowSymlink, false, 0)
}

func verifyPinnedUnchanged(pf pinnedFile, maxBytes int64) error {
	var f *os.File
	var err error
	if pf.RootDir != "" && pf.RelPath != "" {
		root, rerr := os.OpenRoot(pf.RootDir)
		if rerr != nil {
			return errors.New("authorized file is no longer accessible")
		}
		defer root.Close()
		f, err = root.OpenFile(filepath.FromSlash(pf.RelPath), os.O_RDONLY|syscall.O_NONBLOCK, 0)
	} else {
		f, err = os.OpenFile(pf.Path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	}
	if err != nil {
		return errors.New("authorized file is no longer accessible")
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() > maxBytes {
		return errors.New("authorized file failed regular-file or size check")
	}
	dev, ino, err := statIdentity(info)
	if err != nil {
		return err
	}
	if dev != pf.Dev || ino != pf.Ino || info.Size() != pf.Size || info.ModTime().UnixNano() != pf.ModTimeNs {
		return errors.New("authorized file changed on disk; reload to read the updated version")
	}
	return nil
}

func computeFingerprint(opts OpenOptions, canonPaths []string) string {
	payload, _ := json.Marshal(struct {
		Paths       []string `json:"paths"`
		Empty       bool     `json:"empty"`
		DisplayMode string   `json:"displayMode"`
	}{
		Paths:       canonPaths,
		Empty:       opts.Empty,
		DisplayMode: opts.DisplayMode,
	})
	sum := sha256.Sum256(payload)
	return hex.EncodeToString(sum[:])
}

func (m *Manager) pruneLocked(now time.Time) {
	for id, sess := range m.sessions {
		if sess.Closed && !sess.ClosedAt.IsZero() && now.Sub(sess.ClosedAt) > closedSessionTTL {
			delete(m.sessions, id)
			continue
		}
		if !sess.Closed && !sess.LastActivity.IsZero() && now.Sub(sess.LastActivity) > idleSessionTTL {
			sess.Closed = true
			sess.ClosedAt = now
			for aid, ch := range sess.waiters {
				select {
				case ch <- ActionOutcome{ActionID: aid, Error: "session expired"}:
				default:
				}
				delete(sess.waiters, aid)
			}
			delete(m.sessions, id)
		}
	}
	for len(m.sessions) > MaxLiveSessions {
		var victimID string
		var victimTime time.Time
		victimClosed := false
		for id, sess := range m.sessions {
			t := sess.LastActivity
			if victimID == "" || (sess.Closed && !victimClosed) || (sess.Closed == victimClosed && t.Before(victimTime)) {
				victimID = id
				victimTime = t
				victimClosed = sess.Closed
			}
		}
		if victimID == "" {
			break
		}
		if v := m.sessions[victimID]; v != nil {
			for aid, ch := range v.waiters {
				select {
				case ch <- ActionOutcome{ActionID: aid, Error: "session evicted"}:
				default:
				}
				delete(v.waiters, aid)
			}
		}
		delete(m.sessions, victimID)
	}
}

func (m *Manager) reuseSessionLocked(existing *Session, fp string) (*OpenResult, error) {
	if existing.Fingerprint != fp {
		return nil, errors.New("openRequestId is already bound to different files or options")
	}
	if existing.Closed {
		return nil, errors.New("openRequestId belongs to a closed viewer")
	}
	existing.PresentationID = NewUUID()
	existing.LastActivity = time.Now()
	docsCopy := cloneDocs(existing.Documents)
	return &OpenResult{
		SessionID:       existing.SessionID,
		Token:           existing.Token,
		PresentationID:  existing.PresentationID,
		Reused:          true,
		DisplayMode:     existing.DisplayMode,
		Entrypoint:      existing.Entrypoint,
		DocsVersion:     existing.DocsVersion,
		Documents:       docsCopy,
		PublicDocuments: publicDocs(docsCopy),
	}, nil
}

func (m *Manager) Open(opts OpenOptions) (*OpenResult, error) {
	return m.OpenContext(context.Background(), opts)
}

func (m *Manager) OpenContext(ctx context.Context, opts OpenOptions) (*OpenResult, error) {
	if cleanDM := sanitizeDisplayMode(opts.DisplayMode); cleanDM != "" {
		opts.DisplayMode = cleanDM
	} else {
		opts.DisplayMode = "fullscreen"
	}
	if opts.Empty && len(opts.Paths) > 0 {
		return nil, errors.New("empty workspace cannot include file paths")
	}
	if !opts.Empty && len(opts.Paths) == 0 {
		return nil, errors.New("provide at least one file path or open an empty workspace")
	}
	if len(opts.Paths) > MaxFilesPerSession {
		return nil, fmt.Errorf("at most %d files per workspace", MaxFilesPerSession)
	}

	canonPaths := make([]string, 0, len(opts.Paths))
	seen := make(map[string]bool)
	for _, p := range opts.Paths {
		real, err := canonicalizeModelPath(p)
		if err != nil {
			return nil, err
		}
		if !seen[real] {
			seen[real] = true
			canonPaths = append(canonPaths, real)
		}
	}

	fp := computeFingerprint(opts, canonPaths)
	reqIDKey := strings.ToLower(strings.TrimSpace(opts.OpenRequestID))

	if reqIDKey != "" {
		m.mu.Lock()
		m.pruneLocked(time.Now())
		if existing, ok := m.sessions[reqIDKey]; ok {
			res, err := m.reuseSessionLocked(existing, fp)
			var persisted []persistedSession
			if err == nil {
				persisted = m.snapshotPersistedLocked()
			}
			m.mu.Unlock()
			if err == nil {
				m.writePersistedSessions(persisted)
			}
			return res, err
		}
		m.mu.Unlock()
	}

	inlineLimit := int64(0)
	if opts.FastOpen && len(canonPaths) == 1 {
		inlineLimit = InlineOpenMaxBytes
	}
	docs := make([]Document, len(canonPaths))
	if len(canonPaths) <= 1 {
		for i, p := range canonPaths {
			doc, err := buildDocumentWithOptions(ctx, p, true, opts.FastOpen, inlineLimit)
			if err != nil {
				return nil, err
			}
			docs[i] = doc
		}
	} else {
		type buildRes struct {
			doc Document
			err error
		}
		results := make([]buildRes, len(canonPaths))
		sem := make(chan struct{}, min(4, len(canonPaths)))
		var wg sync.WaitGroup
		for i, p := range canonPaths {
			wg.Add(1)
			go func(idx int, path string) {
				defer wg.Done()
				sem <- struct{}{}
				defer func() { <-sem }()
				doc, err := buildDocumentWithOptions(ctx, path, true, opts.FastOpen, 0)
				results[idx] = buildRes{doc: doc, err: err}
			}(i, p)
		}
		wg.Wait()
		for i, r := range results {
			if r.err != nil {
				return nil, r.err
			}
			docs[i] = r.doc
		}
	}
	var totalBytes int64
	var inlineMap map[string]string
	for i := range docs {
		doc := &docs[i]
		totalBytes += doc.totalBytes()
		if totalBytes > MaxSessionBytes {
			return nil, fmt.Errorf("workspace exceeds %d MiB total limit", MaxSessionBytes>>20)
		}
		if len(doc.inlineBytes) > 0 {
			if inlineMap == nil {
				inlineMap = make(map[string]string, 1)
			}
			inlineMap[doc.ID] = base64.StdEncoding.EncodeToString(doc.inlineBytes)
			doc.inlineBytes = nil
		}
	}

	now := time.Now()
	m.mu.Lock()
	m.pruneLocked(now)
	if reqIDKey != "" {
		if existing, ok := m.sessions[reqIDKey]; ok {
			res, err := m.reuseSessionLocked(existing, fp)
			var persisted []persistedSession
			if err == nil {
				persisted = m.snapshotPersistedLocked()
			}
			m.mu.Unlock()
			if err == nil {
				m.writePersistedSessions(persisted)
			}
			return res, err
		}
	}
	sessionID := NewUUID()
	if reqIDKey != "" {
		sessionID = reqIDKey
	}
	sess := &Session{
		SessionID:      sessionID,
		Token:          NewUUID(),
		PresentationID: NewUUID(),
		Fingerprint:    fp,
		Entrypoint:     opts.Entrypoint,
		DisplayMode:    opts.DisplayMode,
		Documents:      docs,
		DocsVersion:    1,
		TotalBytes:     totalBytes,
		LastActivity:   now,
		waiters:        make(map[string]chan ActionOutcome),
	}
	m.sessions[sessionID] = sess
	docsCopy := cloneDocs(sess.Documents)
	res := &OpenResult{
		SessionID:       sess.SessionID,
		Token:           sess.Token,
		PresentationID:  sess.PresentationID,
		Reused:          false,
		DisplayMode:     sess.DisplayMode,
		Entrypoint:      sess.Entrypoint,
		DocsVersion:     sess.DocsVersion,
		Documents:       docsCopy,
		PublicDocuments: publicDocs(docsCopy),
		InlineBytes:     inlineMap,
	}
	persisted := m.snapshotPersistedLocked()
	m.mu.Unlock()
	m.writePersistedSessions(persisted)

	for _, doc := range docsCopy {
		m.recordRecent(doc)
	}
	return res, nil
}

func (m *Manager) AddFiles(sessionID string, paths []string) ([]Document, []Document, error) {
	return m.AddFilesContext(context.Background(), sessionID, paths)
}

func (m *Manager) AddFilesContext(ctx context.Context, sessionID string, paths []string) ([]Document, []Document, error) {
	m.mu.Lock()
	sess, ok := m.sessions[sessionID]
	if !ok || sess.Closed {
		m.mu.Unlock()
		return nil, nil, errors.New("session not found or closed")
	}
	existingByPath := make(map[string]Document, len(sess.Documents))
	for _, d := range sess.Documents {
		existingByPath[d.Path] = d
	}
	m.mu.Unlock()

	candidates := make([]Document, 0, len(paths))
	seenPath := make(map[string]bool)
	for _, p := range paths {
		real, err := canonicalizeModelPath(p)
		if err != nil {
			return nil, nil, err
		}
		if seenPath[real] {
			continue
		}
		seenPath[real] = true
		if ex, ok := existingByPath[real]; ok {
			candidates = append(candidates, ex)
			continue
		}
		doc, err := buildDocument(ctx, real, true)
		if err != nil {
			return nil, nil, err
		}
		candidates = append(candidates, doc)
	}

	m.mu.Lock()
	sess, ok = m.sessions[sessionID]
	if !ok || sess.Closed {
		m.mu.Unlock()
		return nil, nil, errors.New("session not found or closed")
	}
	currentByPath := make(map[string]Document, len(sess.Documents))
	for _, ex := range sess.Documents {
		currentByPath[ex.Path] = ex
	}
	toAppend := make([]Document, 0, len(candidates))
	var addedBytes int64
	matchedDocs := make([]Document, 0, len(candidates))
	for _, cand := range candidates {
		if ex, exists := currentByPath[cand.Path]; exists {
			matchedDocs = append(matchedDocs, cloneDoc(ex))
			continue
		}
		toAppend = append(toAppend, cand)
		addedBytes += cand.totalBytes()
		matchedDocs = append(matchedDocs, cloneDoc(cand))
	}
	if len(sess.Documents)+len(toAppend) > MaxFilesPerSession {
		m.mu.Unlock()
		return nil, nil, fmt.Errorf("at most %d files per workspace", MaxFilesPerSession)
	}
	if sess.TotalBytes+addedBytes > MaxSessionBytes {
		m.mu.Unlock()
		return nil, nil, fmt.Errorf("workspace exceeds %d MiB total limit", MaxSessionBytes>>20)
	}
	for _, doc := range toAppend {
		sess.Documents = append(sess.Documents, doc)
		sess.TotalBytes += doc.totalBytes()
		filteredClosed := sess.recentlyClosed[:0]
		for _, cd := range sess.recentlyClosed {
			if cd.Path != doc.Path {
				filteredClosed = append(filteredClosed, cd)
			}
		}
		sess.recentlyClosed = filteredClosed
	}
	if len(toAppend) > 0 {
		sess.DocsVersion++
	}
	sess.LastActivity = time.Now()
	allDocs := cloneDocs(sess.Documents)
	persisted := m.snapshotPersistedLocked()
	m.mu.Unlock()
	m.writePersistedSessions(persisted)

	for _, doc := range toAppend {
		m.recordRecent(doc)
	}
	return allDocs, matchedDocs, nil
}

func (m *Manager) ReplaceDocument(sessionID, targetDocID, newPath string, allowSymlink bool) (*Document, error) {
	return m.ReplaceDocumentContext(context.Background(), sessionID, targetDocID, newPath, allowSymlink)
}

func (m *Manager) ReplaceDocumentContext(ctx context.Context, sessionID, targetDocID, newPath string, allowSymlink bool) (*Document, error) {
	if targetDocID == "" {
		return nil, errors.New("documentId is required")
	}
	doc, err := buildDocument(ctx, newPath, allowSymlink)
	if err != nil {
		return nil, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	sess, ok := m.sessions[sessionID]
	if !ok || sess.Closed {
		return nil, errors.New("session not found or closed")
	}
	idx := -1
	for i, d := range sess.Documents {
		if d.ID == targetDocID {
			idx = i
			break
		}
	}
	if idx == -1 {
		return nil, errors.New("document not found in session")
	}
	old := sess.Documents[idx]
	nextTotal := sess.TotalBytes - old.totalBytes() + doc.totalBytes()
	if nextTotal > MaxSessionBytes {
		return nil, fmt.Errorf("workspace exceeds %d MiB total limit", MaxSessionBytes>>20)
	}
	doc.ID = old.ID
	sess.TotalBytes = nextTotal
	sess.Documents[idx] = doc
	sess.DocsVersion++
	sess.LastActivity = time.Now()
	out := cloneDoc(doc)
	m.mu.Unlock()
	m.writePersistedSessions(nil)
	m.mu.Lock()
	return &out, nil
}

func (m *Manager) ReloadDocument(sessionID, token, presentationID, docID string) (*Document, error) {
	return m.ReloadDocumentContext(context.Background(), sessionID, token, presentationID, docID)
}

func (m *Manager) ReloadDocumentContext(ctx context.Context, sessionID, token, presentationID, docID string) (*Document, error) {
	m.mu.Lock()
	sess, err := m.authorizeLocked(sessionID, token, presentationID)
	if err != nil {
		m.mu.Unlock()
		return nil, err
	}
	var existingPath string
	for _, d := range sess.Documents {
		if d.ID == docID {
			existingPath = d.Path
			break
		}
	}
	m.mu.Unlock()
	if existingPath == "" {
		return nil, errors.New("document not found in session")
	}
	return m.ReplaceDocumentContext(ctx, sessionID, docID, existingPath, false)
}

func (m *Manager) authorizeLocked(sessionID, token, presentationID string) (*Session, error) {
	if sessionID == "" || token == "" {
		return nil, errors.New("sessionId and token are required")
	}
	sess, ok := m.sessions[sessionID]
	if !ok {
		return nil, errors.New("session not found")
	}
	if !secretEqual(sess.Token, token) {
		return nil, errors.New("invalid session token")
	}
	if sess.Closed {
		return nil, errors.New("session is closed")
	}
	if presentationID == "" || !secretEqual(sess.PresentationID, presentationID) {
		return nil, errors.New("stale or missing presentationId")
	}
	sess.LastActivity = time.Now()
	return sess, nil
}

func (m *Manager) Authorize(sessionID, token, presentationID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, err := m.authorizeLocked(sessionID, token, presentationID)
	return err
}

func (m *Manager) IsPathAuthorized(sessionID, token, presentationID, canonicalPath string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	sess, err := m.authorizeLocked(sessionID, token, presentationID)
	if err != nil {
		return false
	}
	for _, d := range sess.Documents {
		if d.Path == canonicalPath {
			return true
		}
	}
	return false
}

func (m *Manager) DocumentPath(sessionID, token, presentationID, docID string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	sess, err := m.authorizeLocked(sessionID, token, presentationID)
	if err != nil {
		return "", err
	}
	for _, d := range sess.Documents {
		if d.ID == docID {
			return d.Path, nil
		}
	}
	return "", errors.New("document not found in session")
}

func clampChunk(chunkBytes int) int {
	if chunkBytes <= 0 {
		return DefaultChunkBytes
	}
	if chunkBytes < MinChunkBytes {
		return MinChunkBytes
	}
	if chunkBytes > MaxChunkBytes {
		return MaxChunkBytes
	}
	return chunkBytes
}

func readPinnedChunk(pf pinnedFile, maxBytes int64, offset int64, chunkBytes int) (*ChunkResult, error) {
	if offset < 0 {
		return nil, errors.New("negative offset")
	}
	var f *os.File
	var err error
	if pf.RootDir != "" && pf.RelPath != "" {
		root, rerr := os.OpenRoot(pf.RootDir)
		if rerr != nil {
			return nil, errors.New("authorized file is no longer accessible")
		}
		defer root.Close()
		f, err = root.OpenFile(filepath.FromSlash(pf.RelPath), os.O_RDONLY|syscall.O_NONBLOCK, 0)
	} else {
		f, err = os.OpenFile(pf.Path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	}
	if err != nil {
		return nil, errors.New("authorized file is no longer accessible")
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > maxBytes {
		return nil, errors.New("authorized file failed regular-file or size validation")
	}
	dev, ino, err := statIdentity(info)
	if err != nil {
		return nil, err
	}
	if dev != pf.Dev || ino != pf.Ino || info.Size() != pf.Size || info.ModTime().UnixNano() != pf.ModTimeNs {
		return nil, errors.New("authorized file changed on disk; reload to read the updated version")
	}
	total := info.Size()
	if offset > total {
		return nil, errors.New("offset past end of file")
	}
	size := clampChunk(chunkBytes)
	rem := total - offset
	if int64(size) > rem {
		size = int(rem)
	}
	buf := make([]byte, size)
	if size > 0 {
		if _, err := f.ReadAt(buf, offset); err != nil && !errors.Is(err, io.EOF) {
			return nil, err
		}
	}
	var nextOffset *int64
	if offset+int64(size) < total {
		n := offset + int64(size)
		nextOffset = &n
	}
	return &ChunkResult{
		DataBase64: base64.StdEncoding.EncodeToString(buf),
		Offset:     offset,
		ByteCount:  total,
		NextOffset: nextOffset,
	}, nil
}

func (m *Manager) ensureDocumentPinned(ctx context.Context, sessionID, token, presentationID, docID string) error {
	m.mu.Lock()
	sess, err := m.authorizeLocked(sessionID, token, presentationID)
	if err != nil {
		m.mu.Unlock()
		return err
	}
	var targetPath, expectedSHA string
	needs := false
	found := false
	for _, d := range sess.Documents {
		if d.ID == docID {
			found = true
			if d.needsRepin {
				needs = true
				targetPath = d.Path
				expectedSHA = d.SHA256
			}
			break
		}
	}
	m.mu.Unlock()
	if !found {
		return errors.New("document not found in session")
	}
	if !needs {
		return nil
	}
	rebuilt, err := buildDocumentWithOptions(ctx, targetPath, true, true, 0)
	if err != nil {
		return err
	}
	if expectedSHA != "" && rebuilt.SHA256 != expectedSHA {
		return errors.New("authorized file changed on disk; reload to read the updated version")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	sess, err = m.authorizeLocked(sessionID, token, presentationID)
	if err != nil {
		return err
	}
	for i := range sess.Documents {
		if sess.Documents[i].ID == docID {
			rebuilt.ID = docID
			sess.Documents[i] = rebuilt
			return nil
		}
	}
	return errors.New("document not found in session")
}

func (m *Manager) ReadSourceChunk(sessionID, token, presentationID, docID string, offset int64, chunkBytes int) (*ChunkResult, error) {
	if err := m.ensureDocumentPinned(context.Background(), sessionID, token, presentationID, docID); err != nil {
		return nil, err
	}
	m.mu.Lock()
	sess, err := m.authorizeLocked(sessionID, token, presentationID)
	if err != nil {
		m.mu.Unlock()
		return nil, err
	}
	var pf pinnedFile
	var streamData []byte
	found := false
	for _, d := range sess.Documents {
		if d.ID == docID {
			pf = d.source
			streamData = d.streamBytes
			found = true
			break
		}
	}
	m.mu.Unlock()
	if !found {
		return nil, errors.New("document not found in session")
	}
	if len(streamData) > 0 {
		if err := verifyPinnedUnchanged(pf, MaxFileBytes); err != nil {
			return nil, err
		}
		return readMemoryChunk(streamData, offset, chunkBytes)
	}
	return readPinnedChunk(pf, MaxFileBytes, offset, chunkBytes)
}

func readMemoryChunk(data []byte, offset int64, chunkBytes int) (*ChunkResult, error) {
	if offset < 0 {
		return nil, errors.New("negative offset")
	}
	total := int64(len(data))
	if offset > total {
		return nil, errors.New("offset past end of file")
	}
	size := clampChunk(chunkBytes)
	rem := total - offset
	if int64(size) > rem {
		size = int(rem)
	}
	var nextOffset *int64
	if offset+int64(size) < total {
		n := offset + int64(size)
		nextOffset = &n
	}
	return &ChunkResult{
		DataBase64: base64.StdEncoding.EncodeToString(data[offset : offset+int64(size)]),
		Offset:     offset,
		ByteCount:  total,
		NextOffset: nextOffset,
	}, nil
}

func (m *Manager) ReadCompanionChunk(sessionID, token, presentationID, docID, relPath string, offset int64, chunkBytes int) (*ChunkResult, error) {
	if err := m.ensureDocumentPinned(context.Background(), sessionID, token, presentationID, docID); err != nil {
		return nil, err
	}
	m.mu.Lock()
	sess, err := m.authorizeLocked(sessionID, token, presentationID)
	if err != nil {
		m.mu.Unlock()
		return nil, err
	}
	var pf pinnedFile
	foundDoc := false
	foundComp := false
	for i := range sess.Documents {
		if sess.Documents[i].ID == docID {
			foundDoc = true
			pf, foundComp = sess.Documents[i].companionFiles[relPath]
			break
		}
	}
	m.mu.Unlock()
	if !foundDoc {
		return nil, errors.New("document not found")
	}
	if !foundComp {
		return nil, errors.New("companion file is not authorized")
	}
	return readPinnedChunk(pf, formats.MaxCompanionFileBytes, offset, chunkBytes)
}

func (m *Manager) ReadAssetChunk(sessionID, token, presentationID, assetPath string, offset int64, chunkBytes int) (*ChunkResult, error) {
	m.mu.Lock()
	_, err := m.authorizeLocked(sessionID, token, presentationID)
	cached, hasCached := m.assetCache[assetPath]
	m.mu.Unlock()
	if err != nil {
		return nil, err
	}
	diskPath, ok := m.allowedAsset[assetPath]
	if !ok {
		return nil, errors.New("unknown asset")
	}
	if hasCached {
		if res, rerr := readPinnedChunk(cached, MaxAssetBytes, offset, chunkBytes); rerr == nil {
			return res, nil
		}
	}
	real, err := filepath.EvalSymlinks(diskPath)
	if err != nil {
		return nil, errors.New("asset is not accessible")
	}
	pf, _, err := pinAndHashFile(real, MaxAssetBytes, false)
	if err != nil {
		return nil, err
	}
	m.mu.Lock()
	m.assetCache[assetPath] = pf
	m.mu.Unlock()
	return readPinnedChunk(pf, MaxAssetBytes, offset, chunkBytes)
}

func (m *Manager) SyncTabs(sessionID, token, presentationID string, req TabSyncRequest) ([]Document, uint64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	sess, err := m.authorizeLocked(sessionID, token, presentationID)
	if err != nil {
		return nil, 0, err
	}

	if req.ReopenID != "" {
		foundIdx := -1
		for i, cd := range sess.recentlyClosed {
			if cd.ID == req.ReopenID {
				foundIdx = i
				break
			}
		}
		if foundIdx < 0 {
			return nil, sess.DocsVersion, errors.New("closed tab is no longer available to reopen")
		}
		doc := sess.recentlyClosed[foundIdx]
		if len(sess.Documents)+1 > MaxFilesPerSession {
			return nil, sess.DocsVersion, fmt.Errorf("at most %d files per workspace", MaxFilesPerSession)
		}
		if sess.TotalBytes+doc.totalBytes() > MaxSessionBytes {
			return nil, sess.DocsVersion, fmt.Errorf("workspace exceeds %d MiB total limit", MaxSessionBytes>>20)
		}
		sess.recentlyClosed = append(sess.recentlyClosed[:foundIdx], sess.recentlyClosed[foundIdx+1:]...)
		sess.Documents = append(sess.Documents, doc)
		sess.TotalBytes += doc.totalBytes()
	}

	if len(req.CloseIDs) > 0 {
		closeSet := make(map[string]bool, len(req.CloseIDs))
		for _, id := range req.CloseIDs {
			closeSet[id] = true
		}
		kept := make([]Document, 0, len(sess.Documents))
		for _, d := range sess.Documents {
			if closeSet[d.ID] {
				sess.TotalBytes -= d.totalBytes()
				if sess.TotalBytes < 0 {
					sess.TotalBytes = 0
				}
				sess.recentlyClosed = append([]Document{d}, sess.recentlyClosed...)
				if len(sess.recentlyClosed) > MaxClosedTabs {
					sess.recentlyClosed = sess.recentlyClosed[:MaxClosedTabs]
				}
			} else {
				kept = append(kept, d)
			}
		}
		sess.Documents = kept
	}

	if len(req.Order) > 0 {
		byID := make(map[string]Document, len(sess.Documents))
		for _, d := range sess.Documents {
			byID[d.ID] = d
		}
		reordered := make([]Document, 0, len(sess.Documents))
		placed := make(map[string]bool, len(sess.Documents))
		for _, id := range req.Order {
			if d, ok := byID[id]; ok && !placed[id] {
				reordered = append(reordered, d)
				placed[id] = true
			}
		}
		for _, d := range sess.Documents {
			if !placed[d.ID] {
				reordered = append(reordered, d)
			}
		}
		sess.Documents = reordered
	}

	sess.DocsVersion++
	docsOut := cloneDocs(sess.Documents)
	verOut := sess.DocsVersion
	m.mu.Unlock()
	m.writePersistedSessions(nil)
	m.mu.Lock()
	return docsOut, verOut, nil
}

type ExchangeReply struct {
	Closed      bool             `json:"closed,omitempty"`
	Stale       bool             `json:"stale,omitempty"`
	DocsVersion uint64           `json:"docsVersion,omitempty"`
	Documents   *[]Document      `json:"documents,omitempty"`
	Actions     []*PendingAction `json:"actions,omitempty"`
}

func cloneAnyMap(in map[string]any) map[string]any {
	if in == nil {
		return nil
	}
	raw, err := json.Marshal(in)
	if err != nil {
		return nil
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil
	}
	return out
}

func (m *Manager) ExchangeState(sessionID, token, presentationID string, closeFlag bool, state map[string]any, completed *ActionOutcome, knownDocsVersion *uint64) (*ExchangeReply, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.pruneLocked(time.Now())
	if sessionID == "" || token == "" {
		return nil, errors.New("sessionId and token are required")
	}
	sess, ok := m.sessions[sessionID]
	if !ok {
		return nil, errors.New("session not found")
	}
	if !secretEqual(sess.Token, token) {
		return nil, errors.New("invalid session token")
	}
	if presentationID == "" || !secretEqual(sess.PresentationID, presentationID) {
		return &ExchangeReply{Closed: true, Stale: true}, nil
	}
	if closeFlag {
		sess.Closed = true
		sess.ClosedAt = time.Now()
		for id, ch := range sess.waiters {
			select {
			case ch <- ActionOutcome{ActionID: id, Error: "viewer closed"}:
			default:
			}
			delete(sess.waiters, id)
		}
		sess.pendingActions = nil
		m.mu.Unlock()
		m.writePersistedSessions(nil)
		m.mu.Lock()
		return &ExchangeReply{Closed: true}, nil
	}
	if sess.Closed {
		return &ExchangeReply{Closed: true}, nil
	}
	now := time.Now()
	sess.LastActivity = now
	if state != nil {
		sess.State = sanitizePublicState(state)
		sess.UpdatedAt = now
		if dm, ok := state["displayMode"].(string); ok {
			if cleanDM := sanitizeDisplayMode(dm); cleanDM != "" {
				sess.DisplayMode = cleanDM
			}
		}
	}
	if completed != nil && completed.ActionID != "" {
		filtered := sess.pendingActions[:0]
		for _, a := range sess.pendingActions {
			if a.ActionID != completed.ActionID {
				filtered = append(filtered, a)
			}
		}
		sess.pendingActions = filtered
		if ch, ok := sess.waiters[completed.ActionID]; ok {
			select {
			case ch <- *completed:
			default:
			}
			delete(sess.waiters, completed.ActionID)
		}
	}
	actions := make([]*PendingAction, len(sess.pendingActions))
	copy(actions, sess.pendingActions)
	var docsPtr *[]Document
	if knownDocsVersion == nil || *knownDocsVersion != sess.DocsVersion {
		docs := cloneDocs(sess.Documents)
		docsPtr = &docs
	}
	return &ExchangeReply{
		DocsVersion: sess.DocsVersion,
		Documents:   docsPtr,
		Actions:     actions,
	}, nil
}

func (m *Manager) Observe(sessionID string) (map[string]any, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.pruneLocked(time.Now())
	sess, ok := m.sessions[sessionID]
	if !ok {
		return nil, errors.New("session not found")
	}
	mounted := !sess.UpdatedAt.IsZero() && time.Since(sess.UpdatedAt) < 15*time.Second
	status := "awaiting_mount"
	if sess.Closed {
		status = "closed"
	} else if mounted {
		if ready, _ := sess.State["ready"].(bool); ready {
			status = "ready"
		} else {
			status = "loading"
		}
	}
	dm := sanitizeDisplayMode(sess.DisplayMode)
	if dm == "" {
		dm = "fullscreen"
	}
	out := map[string]any{
		"sessionId":      sess.SessionID,
		"status":         status,
		"mounted":        mounted,
		"closed":         sess.Closed,
		"displayMode":    dm,
		"documentCount":  len(sess.Documents),
		"documents":      publicDocs(sess.Documents),
		"pendingActions": len(sess.pendingActions),
	}
	if sess.State != nil {
		out["live"] = sanitizePublicState(sess.State)
	}
	if !sess.UpdatedAt.IsZero() {
		out["updatedAt"] = sess.UpdatedAt.UTC().Format(time.RFC3339)
	}
	return out, nil
}

func (m *Manager) EnqueueAndWait(sessionID string, action map[string]any, waitMs int) (map[string]any, error) {
	return m.EnqueueAndWaitContext(context.Background(), sessionID, action, waitMs)
}

func (m *Manager) EnqueueAndWaitContext(ctx context.Context, sessionID string, action map[string]any, waitMs int) (map[string]any, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	actionType, _ := action["type"].(string)
	if actionType == "" {
		return nil, errors.New("action.type is required")
	}

	uiAction := cloneAnyMap(action)
	if uiAction == nil {
		uiAction = make(map[string]any)
	}

	switch actionType {
	case "open_files":
		rawPaths, _ := action["paths"].([]any)
		paths := make([]string, 0, len(rawPaths))
		for _, item := range rawPaths {
			if s, ok := item.(string); ok && s != "" {
				paths = append(paths, s)
			}
		}
		if len(paths) == 0 {
			return nil, errors.New("open_files requires non-empty paths array")
		}
		_, matchedDocs, err := m.AddFilesContext(ctx, sessionID, paths)
		if err != nil {
			return nil, err
		}
		docIDs := make([]string, 0, len(matchedDocs))
		for _, d := range matchedDocs {
			docIDs = append(docIDs, d.ID)
		}
		uiAction["documentIds"] = docIDs
		uiAction["documents"] = matchedDocs
		delete(uiAction, "paths")
	case "replace_file":
		p, _ := action["path"].(string)
		docID, _ := action["documentId"].(string)
		if docID == "" {
			return nil, errors.New("replace_file requires documentId")
		}
		doc, err := m.ReplaceDocumentContext(ctx, sessionID, docID, p, true)
		if err != nil {
			return nil, err
		}
		uiAction["documentId"] = doc.ID
		uiAction["document"] = doc
		delete(uiAction, "path")
	case "reload_file":
		docID, _ := action["documentId"].(string)
		m.mu.Lock()
		sess, ok := m.sessions[sessionID]
		var targetPath string
		if ok && !sess.Closed {
			if docID == "" && len(sess.Documents) == 1 {
				docID = sess.Documents[0].ID
				targetPath = sess.Documents[0].Path
			} else if docID != "" {
				for _, d := range sess.Documents {
					if d.ID == docID {
						targetPath = d.Path
						break
					}
				}
			}
		}
		m.mu.Unlock()
		if targetPath == "" {
			return nil, errors.New("document not found in session for reload")
		}
		doc, err := m.ReplaceDocumentContext(ctx, sessionID, docID, targetPath, false)
		if err != nil {
			return nil, err
		}
		uiAction["type"] = "replace_file"
		uiAction["documentId"] = doc.ID
		uiAction["document"] = doc
	}

	actionID := NewUUID()
	var ch chan ActionOutcome
	if waitMs > 0 {
		ch = make(chan ActionOutcome, 1)
	}

	m.mu.Lock()
	sess, ok := m.sessions[sessionID]
	if !ok || sess.Closed {
		m.mu.Unlock()
		return nil, errors.New("session not found or closed")
	}
	sess.LastActivity = time.Now()
	sess.pendingActions = append(sess.pendingActions, &PendingAction{
		ActionID: actionID,
		Action:   uiAction,
		Created:  time.Now(),
	})
	if ch != nil {
		sess.waiters[actionID] = ch
	}
	m.mu.Unlock()

	if ch == nil {
		return map[string]any{"status": "queued", "actionId": actionID, "sessionId": sessionID}, nil
	}

	timer := time.NewTimer(time.Duration(waitMs) * time.Millisecond)
	defer timer.Stop()

	select {
	case <-ctx.Done():
		m.mu.Lock()
		if sess, ok := m.sessions[sessionID]; ok {
			delete(sess.waiters, actionID)
		}
		m.mu.Unlock()
		return nil, errors.New("operation cancelled")
	case outcome := <-ch:
		if outcome.Error != "" {
			return map[string]any{
				"status":    "failed",
				"actionId":  actionID,
				"sessionId": sessionID,
				"error":     SanitizePublicError(outcome.Error),
				"result":    outcome.Result,
			}, nil
		}
		return map[string]any{
			"status":    "completed",
			"actionId":  actionID,
			"sessionId": sessionID,
			"result":    outcome.Result,
		}, nil
	case <-timer.C:
		m.mu.Lock()
		if sess, ok := m.sessions[sessionID]; ok {
			delete(sess.waiters, actionID)
		}
		m.mu.Unlock()
		return map[string]any{
			"status":    "queued",
			"actionId":  actionID,
			"sessionId": sessionID,
			"note":      "Action queued; viewer pane has not acknowledged yet (may be awaiting_mount until chat is visible).",
		}, nil
	}
}

func (m *Manager) recordRecent(doc Document) {
	if m.recentPath == "" {
		return
	}
	m.recentMu.Lock()
	defer m.recentMu.Unlock()
	entries := m.loadRecentUnlocked()
	filtered := make([]RecentEntry, 0, MaxRecentFiles)
	filtered = append(filtered, RecentEntry{
		Path:      doc.Path,
		Label:     doc.Label,
		Format:    doc.Format,
		ByteCount: doc.ByteCount,
		OpenedAt:  time.Now().UnixMilli(),
	})
	for _, e := range entries {
		if e.Path != doc.Path && len(filtered) < MaxRecentFiles {
			filtered = append(filtered, e)
		}
	}
	_ = os.MkdirAll(filepath.Dir(m.recentPath), 0o700)
	data, err := json.MarshalIndent(filtered, "", "  ")
	if err != nil {
		return
	}
	tmp := m.recentPath + ".tmp." + NewUUID()
	if err := os.WriteFile(tmp, data, 0o600); err == nil {
		_ = os.Rename(tmp, m.recentPath)
	}
}

func (m *Manager) loadRecentUnlocked() []RecentEntry {
	if m.recentPath == "" {
		return nil
	}
	data, err := os.ReadFile(m.recentPath)
	if err != nil {
		return nil
	}
	var entries []RecentEntry
	if err := json.Unmarshal(data, &entries); err != nil {
		return nil
	}
	return entries
}

func (m *Manager) RecentFilesAuthorized(sessionID, token, presentationID string) ([]RecentEntry, error) {
	if err := m.Authorize(sessionID, token, presentationID); err != nil {
		return nil, err
	}
	m.recentMu.Lock()
	entries := m.loadRecentUnlocked()
	m.recentMu.Unlock()
	valid := make([]RecentEntry, 0, len(entries))
	for _, e := range entries {
		if info, err := os.Stat(e.Path); err == nil && info.Mode().IsRegular() && formats.IsSupported(e.Path) {
			e.ByteCount = info.Size()
			valid = append(valid, e)
		}
	}
	sort.Slice(valid, func(i, j int) bool { return valid[i].OpenedAt > valid[j].OpenedAt })
	return valid, nil
}

func (m *Manager) IsRecentPathAuthorized(sessionID, token, presentationID, path string) (string, bool) {
	entries, err := m.RecentFilesAuthorized(sessionID, token, presentationID)
	if err != nil {
		return "", false
	}
	real, err := canonicalizeModelPath(path)
	if err != nil {
		return "", false
	}
	for _, e := range entries {
		if e.Path == real {
			return real, true
		}
	}
	return "", false
}

func safeFSOpenError(err error) error {
	switch {
	case errors.Is(err, os.ErrNotExist):
		return errors.New("file not found")
	case errors.Is(err, os.ErrPermission):
		return errors.New("file permission denied")
	default:
		return errors.New("could not open file safely")
	}
}
