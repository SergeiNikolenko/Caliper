package formats

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/klauspost/compress/zstd"
)

const (
	maxDecompressedBlendBytes = 128 << 20
	maxBlendBlocks            = 300_000
	maxBlendMeshes            = 8_192
	maxBlendVertices          = 2_000_000
	maxBlendTriangles         = 2_000_000
	maxBlendCornerVisits      = 6_000_000
	maxBlendTotalLayers       = 65_536
	maxBlendWorkUnits         = 16_000_000
	maxBlendObjects           = 4096
	maxBlendGLBBinBytes       = 56 << 20
	maxDNAArrayElems          = 1_000_000
	maxDNAStructBytes         = 16 << 20
	maxDNABytes               = 16 << 20
	maxDNANames               = 65_536
	maxDNATypes               = 16_384
	maxDNAStructs             = 16_384
	maxDNATotalFields         = 131_072
	maxDNANameBytes           = 256
	maxDNACustomLayers        = 4096
	maxBlendAttrNameBytes     = 256
	maxSharedDataBlockUses    = 8
	maxBlenderOutputBytes     = 256 << 10
	blenderCLITimeout         = 30 * time.Second
	nativeBlendTimeout        = 10 * time.Second
)

var (
	reBlenderVer   = regexp.MustCompile(`Blender\s+([0-9]+\.[0-9]+(?:\.[0-9]+)?)`)
	blenderSem     = make(chan struct{}, 1)
	nativeBlendSem = make(chan struct{}, 2)
)

type limitedBuffer struct {
	buf   bytes.Buffer
	limit int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	origLen := len(p)
	if b.buf.Len() < b.limit {
		rem := b.limit - b.buf.Len()
		if len(p) > rem {
			p = p[:rem]
		}
		_, _ = b.buf.Write(p)
	}
	return origLen, nil
}

func findBlenderCLI() string {
	if os.Getenv("CALIPER_ALLOW_BLENDER_CLI") != "1" || os.Getenv("CALIPER_DISABLE_BLENDER_CLI") == "1" {
		return ""
	}
	if custom := strings.TrimSpace(os.Getenv("CALIPER_BLENDER_PATH")); custom != "" && filepath.IsAbs(custom) {
		if info, err := os.Stat(custom); err == nil && info.Mode().IsRegular() && info.Mode()&0111 != 0 {
			return custom
		}
		return ""
	}
	candidates := []string{
		"/Applications/Blender.app/Contents/MacOS/Blender",
		"/opt/homebrew/bin/blender",
		"/usr/local/bin/blender",
		"/usr/bin/blender",
		"/snap/bin/blender",
	}
	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && info.Mode().IsRegular() && info.Mode()&0111 != 0 {
			return c
		}
	}
	return ""
}

const blenderExportScript = `import bpy, os, sys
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
`

func escapeSeatbeltPath(p string) (string, error) {
	if strings.ContainsAny(p, "\x00\r\n") {
		return "", errors.New("invalid path for sandbox profile")
	}
	escaped := strings.ReplaceAll(p, `\`, `\\`)
	escaped = strings.ReplaceAll(escaped, `"`, `\"`)
	return escaped, nil
}

func resolveBlenderExecutablePath(binPath string) string {
	absBin, err := filepath.Abs(binPath)
	if err != nil {
		absBin = binPath
	}
	if realBin, rerr := filepath.EvalSymlinks(absBin); rerr == nil {
		if realAbs, aerr := filepath.Abs(realBin); aerr == nil {
			return realAbs
		}
		return realBin
	}
	return absBin
}

func resolveBlenderSandboxPathsResolved(realBin string) (execLiterals []string, readSubpaths []string, readLiterals []string) {
	addUnique := func(dst []string, p string) []string {
		if p == "" {
			return dst
		}
		for _, x := range dst {
			if x == p {
				return dst
			}
		}
		return append(dst, p)
	}
	execLiterals = addUnique(execLiterals, realBin)
	dir := filepath.Dir(realBin)
	for cur := dir; cur != "/" && cur != "."; cur = filepath.Dir(cur) {
		if strings.HasSuffix(cur, ".app") {
			return execLiterals, []string{cur}, nil
		}
	}
	parent := filepath.Dir(dir)
	if strings.Contains(realBin, "/Cellar/blender/") && filepath.Base(dir) == "bin" && parent != "/" && parent != "." {
		return execLiterals, []string{parent}, nil
	}
	if strings.HasPrefix(strings.ToLower(filepath.Base(dir)), "blender") && dir != "/" {
		return execLiterals, []string{dir}, nil
	}
	if filepath.Base(dir) == "bin" && strings.HasPrefix(strings.ToLower(filepath.Base(parent)), "blender") && parent != "/" {
		return execLiterals, []string{parent}, nil
	}
	readLiterals = addUnique(readLiterals, realBin)
	for _, sub := range []string{
		filepath.Join(parent, "share", "blender"),
		filepath.Join(parent, "lib", "blender"),
	} {
		if info, serr := os.Stat(sub); serr == nil && info.IsDir() {
			readSubpaths = addUnique(readSubpaths, sub)
		}
	}
	return execLiterals, readSubpaths, readLiterals
}

func resolveBlenderSandboxPaths(binPath string) (execLiterals []string, readSubpaths []string, readLiterals []string) {
	return resolveBlenderSandboxPathsResolved(resolveBlenderExecutablePath(binPath))
}

func collectParentLiterals(paths []string) []string {
	seen := make(map[string]bool)
	var out []string
	for _, p := range paths {
		cur := filepath.Dir(p)
		for cur != "" && cur != "/" && cur != "." {
			if !seen[cur] {
				seen[cur] = true
				out = append(out, cur)
			}
			next := filepath.Dir(cur)
			if next == cur {
				break
			}
			cur = next
		}
	}
	return out
}

func buildMacSandboxProfile(binPath, tmpDir string) (string, error) {
	return buildMacSandboxProfileResolved(resolveBlenderExecutablePath(binPath), tmpDir)
}

func buildMacSandboxProfileResolved(realBin, tmpDir string) (string, error) {
	execLits, readSubs, readLits := resolveBlenderSandboxPathsResolved(realBin)
	tEsc, err := escapeSeatbeltPath(tmpDir)
	if err != nil {
		return "", err
	}
	var execRules strings.Builder
	for _, p := range execLits {
		esc, perr := escapeSeatbeltPath(p)
		if perr != nil {
			return "", perr
		}
		fmt.Fprintf(&execRules, "(allow process-exec (literal \"%s\"))\n", esc)
	}
	allRoots := append([]string{tmpDir}, execLits...)
	allRoots = append(allRoots, readSubs...)
	allRoots = append(allRoots, readLits...)
	var metaAncestors strings.Builder
	for _, anc := range collectParentLiterals(allRoots) {
		esc, perr := escapeSeatbeltPath(anc)
		if perr != nil {
			return "", perr
		}
		fmt.Fprintf(&metaAncestors, "  (literal \"%s\")\n", esc)
	}
	var blenderReadRules strings.Builder
	var blenderExecMapRules strings.Builder
	for _, p := range readSubs {
		esc, perr := escapeSeatbeltPath(p)
		if perr != nil {
			return "", perr
		}
		fmt.Fprintf(&blenderReadRules, "  (subpath \"%s\")\n", esc)
		fmt.Fprintf(&blenderExecMapRules, "  (subpath \"%s\")\n", esc)
	}
	for _, p := range readLits {
		esc, perr := escapeSeatbeltPath(p)
		if perr != nil {
			return "", perr
		}
		fmt.Fprintf(&blenderReadRules, "  (literal \"%s\")\n", esc)
		fmt.Fprintf(&blenderExecMapRules, "  (literal \"%s\")\n", esc)
	}
	return fmt.Sprintf(`(version 1)
(deny default)
(import "system.sb")
(deny network*)
(deny appleevent-send)
(deny lsopen)
(deny process-exec)
%s(allow process-fork)
(deny user-preference-read)
(allow iokit-open)
(deny file-read*)
(deny file-read-data)
(deny file-read-metadata)
(allow file-read-metadata
  (literal "/")
%s%s  (subpath "%s")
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
%s  (subpath "%s")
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
%s  (subpath "/System/Library")
  (subpath "/System/Cryptexes")
  (subpath "/System/Volumes/Preboot/Cryptexes")
  (subpath "/usr/lib")
  (subpath "/Library/Frameworks")
  (subpath "/Library/GPUBundles")
)
(deny file-write*)
(allow file-write*
  (subpath "%s")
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
`, execRules.String(), metaAncestors.String(), blenderReadRules.String(), tEsc, blenderReadRules.String(), tEsc, blenderExecMapRules.String(), tEsc), nil
}

func copyBoundedFileToTemp(srcPath, dstPath string, limit int64) error {
	in, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	n, copyErr := io.Copy(out, io.LimitReader(in, limit+1))
	closeErr := out.Close()
	if copyErr != nil {
		return copyErr
	}
	if closeErr != nil {
		return closeErr
	}
	if n > limit {
		return fmt.Errorf("file exceeds %d MiB limit", limit>>20)
	}
	return nil
}

func convertWithBlenderCLI(parentCtx context.Context, path, mode string) ([]byte, string, error) {
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	bin := findBlenderCLI()
	if bin == "" {
		return nil, "", errors.New("blender cli not available")
	}
	realBin, err := filepath.EvalSymlinks(bin)
	if err != nil {
		return nil, "", errors.New("Blender conversion failed")
	}
	realBin, err = filepath.Abs(realBin)
	if err != nil {
		return nil, "", errors.New("Blender conversion failed")
	}
	if info, serr := os.Stat(realBin); serr != nil || !info.Mode().IsRegular() || info.Mode()&0111 == 0 {
		return nil, "", errors.New("Blender conversion failed")
	}
	absIn, err := filepath.Abs(path)
	if err != nil {
		return nil, "", err
	}
	if realIn, rerr := filepath.EvalSymlinks(absIn); rerr == nil {
		absIn = realIn
	}

	ctx, cancel := context.WithTimeout(parentCtx, blenderCLITimeout)
	defer cancel()

	select {
	case blenderSem <- struct{}{}:
		defer func() { <-blenderSem }()
	case <-ctx.Done():
		if !errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, "", errors.New("operation cancelled")
		}
		return nil, "", errors.New("Blender conversion timed out")
	}

	tmpDir, err := os.MkdirTemp("", "caliper-blender-*")
	if err != nil {
		return nil, "", err
	}
	if realTmp, rerr := filepath.EvalSymlinks(tmpDir); rerr == nil {
		tmpDir = realTmp
	}
	defer func() {
		_ = os.RemoveAll(tmpDir)
	}()
	if err := os.Chmod(tmpDir, 0o700); err != nil {
		return nil, "", errors.New("Blender conversion failed")
	}
	ext := strings.ToLower(filepath.Ext(absIn))
	if ext == "" {
		ext = ".bin"
	}
	stagedIn := filepath.Join(tmpDir, "input"+ext)
	if err := copyBoundedFileToTemp(absIn, stagedIn, maxInspectFileBytes); err != nil {
		return nil, "", err
	}
	outGlb := filepath.Join(tmpDir, "export.glb")

	blenderArgs := []string{
		"--background",
		"--factory-startup",
		"--disable-autoexec",
		"--python-expr", blenderExportScript,
		"--", mode, stagedIn, outGlb, tmpDir,
	}

	var cmd *exec.Cmd
	if runtime.GOOS == "darwin" {
		if _, serr := os.Stat("/usr/bin/sandbox-exec"); serr != nil {
			return nil, "", errors.New("Blender sandbox is unavailable on macOS")
		}
		profile, perr := buildMacSandboxProfileResolved(realBin, tmpDir)
		if perr != nil {
			return nil, "", errors.New("Blender conversion failed")
		}
		sbArgs := append([]string{"-p", profile, realBin}, blenderArgs...)
		cmd = exec.CommandContext(ctx, "/usr/bin/sandbox-exec", sbArgs...)
	} else {
		cmd = exec.CommandContext(ctx, realBin, blenderArgs...)
	}
	cmd.WaitDelay = 3 * time.Second
	cmd.Env = []string{
		"PATH=/usr/bin:/bin",
		"HOME=" + tmpDir,
		"TMPDIR=" + tmpDir,
	}
	outBuf := &limitedBuffer{limit: maxBlenderOutputBytes}
	cmd.Stdout = outBuf
	cmd.Stderr = outBuf
	runErr := cmd.Run()
	if ctx.Err() != nil {
		if !errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, "", errors.New("operation cancelled")
		}
		return nil, "", errors.New("Blender conversion timed out")
	}
	if runErr != nil {
		return nil, "", errors.New("Blender conversion failed")
	}
	f, err := os.Open(outGlb)
	if err != nil {
		return nil, "", errors.New("Blender conversion produced no geometry")
	}
	defer f.Close()
	glbBytes, err := io.ReadAll(io.LimitReader(f, maxInspectFileBytes+1))
	if err != nil {
		return nil, "", err
	}
	if int64(len(glbBytes)) > maxInspectFileBytes {
		return nil, "", fmt.Errorf("file exceeds %d MiB limit", maxInspectFileBytes>>20)
	}
	if len(glbBytes) < 20 || binary.LittleEndian.Uint32(glbBytes[0:4]) != 0x46546C67 {
		return nil, "", errors.New("Blender conversion produced invalid GLB")
	}
	ver := ""
	if m := reBlenderVer.FindSubmatch(outBuf.buf.Bytes()); len(m) > 1 {
		ver = string(m[1])
	}
	return glbBytes, ver, nil
}

type ctxReader struct {
	ctx context.Context
	r   io.Reader
}

func (cr *ctxReader) Read(p []byte) (int, error) {
	if err := cr.ctx.Err(); err != nil {
		return 0, err
	}
	if len(p) > 64<<10 {
		p = p[:64<<10]
	}
	return cr.r.Read(p)
}

func readAllBoundedContext(ctx context.Context, r io.Reader, limit int64) ([]byte, error) {
	var out bytes.Buffer
	buf := make([]byte, 32<<10)
	for {
		if err := ctx.Err(); err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				return nil, errors.New("Blender (.blend) parsing timed out")
			}
			return nil, errors.New("operation cancelled")
		}
		n, err := r.Read(buf)
		if n > 0 {
			if int64(out.Len())+int64(n) > limit {
				return nil, errors.New("Blender (.blend) file exceeds decompressed size budget")
			}
			_, _ = out.Write(buf[:n])
		}
		if err == io.EOF {
			return out.Bytes(), nil
		}
		if err != nil {
			return nil, err
		}
	}
}

func decompressBlendBytes(ctx context.Context, raw []byte) ([]byte, error) {
	if len(raw) < 12 {
		return nil, errors.New("invalid Blender (.blend) file header")
	}
	if raw[0] == 0x28 && raw[1] == 0xb5 && raw[2] == 0x2f && raw[3] == 0xfd {
		dec, err := zstd.NewReader(&ctxReader{ctx: ctx, r: bytes.NewReader(raw)}, zstd.WithDecoderConcurrency(1), zstd.WithDecoderMaxMemory(maxDecompressedBlendBytes))
		if err != nil {
			return nil, errors.New("invalid zstd-compressed Blender (.blend) file")
		}
		defer dec.Close()
		out, err := readAllBoundedContext(ctx, dec, maxDecompressedBlendBytes)
		if err != nil {
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				return nil, errors.New("Blender (.blend) parsing timed out")
			}
			if ctx.Err() != nil {
				return nil, errors.New("operation cancelled")
			}
			if strings.Contains(err.Error(), "exceeds decompressed size budget") {
				return nil, err
			}
			return nil, errors.New("corrupt zstd-compressed Blender (.blend) file")
		}
		return out, nil
	}
	if raw[0] == 0x1f && raw[1] == 0x8b {
		gz, err := gzip.NewReader(&ctxReader{ctx: ctx, r: bytes.NewReader(raw)})
		if err != nil {
			return nil, errors.New("invalid gzip-compressed Blender (.blend) file")
		}
		defer gz.Close()
		out, err := readAllBoundedContext(ctx, gz, maxDecompressedBlendBytes)
		if err != nil {
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				return nil, errors.New("Blender (.blend) parsing timed out")
			}
			if ctx.Err() != nil {
				return nil, errors.New("operation cancelled")
			}
			if strings.Contains(err.Error(), "exceeds decompressed size budget") {
				return nil, err
			}
			return nil, errors.New("corrupt gzip-compressed Blender (.blend) file")
		}
		return out, nil
	}
	return raw, nil
}

func validateBlendHeader(data []byte) (headerSize int, ptrSize int, bo binary.ByteOrder, bhead8 bool, ver string, err error) {
	if len(data) < 12 || !bytes.HasPrefix(data, []byte("BLENDER")) {
		return 0, 0, nil, false, "", errors.New("invalid Blender (.blend) file header")
	}
	if len(data) >= 17 && data[7] >= '0' && data[7] <= '9' && data[8] >= '0' && data[8] <= '9' {
		hLen, convErr := strconv.Atoi(string(data[7:9]))
		if convErr != nil || hLen < 17 || hLen > 64 || len(data) < hLen {
			return 0, 0, nil, false, "", errors.New("invalid Blender (.blend) file header")
		}
		ptrSize = 8
		if data[9] == '_' {
			ptrSize = 4
		}
		bo = binary.LittleEndian
		if data[12] == 'V' {
			bo = binary.BigEndian
		}
		vRaw := string(data[13:hLen])
		if len(vRaw) >= 4 {
			maj, _ := strconv.Atoi(vRaw[:2])
			minV, _ := strconv.Atoi(vRaw[2:4])
			ver = fmt.Sprintf("%d.%d", maj, minV)
		}
		return hLen, ptrSize, bo, true, ver, nil
	}
	switch data[7] {
	case '-':
		ptrSize = 8
	case '_':
		ptrSize = 4
	default:
		return 0, 0, nil, false, "", errors.New("invalid Blender (.blend) file header")
	}
	switch data[8] {
	case 'v':
		bo = binary.LittleEndian
	case 'V':
		bo = binary.BigEndian
	default:
		return 0, 0, nil, false, "", errors.New("invalid Blender (.blend) file header")
	}
	vRaw := string(data[9:12])
	if len(vRaw) == 3 && vRaw[0] >= '0' && vRaw[0] <= '9' {
		ver = fmt.Sprintf("%c.%s", vRaw[0], strings.TrimLeft(vRaw[1:], "0"))
		if strings.HasSuffix(ver, ".") {
			ver += "0"
		}
	}
	return 12, ptrSize, bo, false, ver, nil
}

type blendBlock struct {
	code   string
	sdnaNr int
	old    uint64
	nr     int
	data   []byte
}

type dnaField struct {
	typeName string
	baseName string
	offset   int
	size     int
	isPtr    bool
	elemSize int
	count    int
}

type dnaStruct struct {
	name   string
	size   int
	fields map[string]dnaField
}

type blendDNA struct {
	structs []dnaStruct
	byName  map[string]*dnaStruct
	ptrSize int
	bo      binary.ByteOrder
}

type blendBudget struct {
	ctx       context.Context
	work      int
	nextCheck int
}

func (b *blendBudget) checkCtx() error {
	if err := b.ctx.Err(); err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return errors.New("Blender (.blend) parsing timed out")
		}
		return errors.New("operation cancelled")
	}
	return nil
}

func (b *blendBudget) charge(cost int) error {
	if cost < 0 || b.work > maxBlendWorkUnits-cost {
		return errors.New("Blender (.blend) geometry exceeds safety budget")
	}
	b.work += cost
	if b.work >= b.nextCheck {
		b.nextCheck = b.work + 2048
		if err := b.checkCtx(); err != nil {
			return err
		}
	}
	return nil
}

type parsedDNAName struct {
	parsed bool
	base   string
	isPtr  bool
	count  int
}

func parseDNANameOnce(raw string) (parsedDNAName, error) {
	if len(raw) > maxDNANameBytes {
		return parsedDNAName{}, errors.New("invalid DNA1 field")
	}
	s := strings.TrimSpace(raw)
	var isPtr bool
	if strings.HasPrefix(s, "(*") {
		isPtr = true
		if idx := strings.Index(s, ")"); idx > 2 {
			s = s[2:idx]
		}
	}
	for strings.HasPrefix(s, "*") {
		isPtr = true
		s = s[1:]
	}
	count := 1
	var base string
	if idx := strings.IndexByte(s, '['); idx >= 0 {
		base = s[:idx]
		rest := s[idx:]
		for len(rest) > 0 {
			l := strings.IndexByte(rest, '[')
			r := strings.IndexByte(rest, ']')
			if l < 0 || r <= l {
				break
			}
			dim, convErr := strconv.Atoi(strings.TrimSpace(rest[l+1 : r]))
			if convErr != nil || dim <= 0 || dim > maxDNAArrayElems || count > maxDNAArrayElems/dim {
				return parsedDNAName{}, errors.New("invalid DNA1 field")
			}
			count *= dim
			rest = rest[r+1:]
		}
	} else {
		base = s
	}
	return parsedDNAName{parsed: true, base: base, isPtr: isPtr, count: count}, nil
}

func parseDNAFieldSpec(raw string, typeLen, ptrSize int) (base string, isPtr bool, elemSize int, count int, err error) {
	if typeLen < 0 || typeLen > maxDNAStructBytes || (ptrSize != 4 && ptrSize != 8) {
		return "", false, 0, 0, errors.New("invalid DNA1 field")
	}
	pn, perr := parseDNANameOnce(raw)
	if perr != nil {
		return "", false, 0, 0, perr
	}
	if pn.isPtr {
		elemSize = ptrSize
	} else {
		elemSize = typeLen
	}
	if elemSize <= 0 || elemSize > maxDNAStructBytes {
		return "", false, 0, 0, errors.New("invalid DNA1 field")
	}
	if pn.count > maxDNAStructBytes/elemSize {
		return "", false, 0, 0, errors.New("invalid DNA1 field")
	}
	return pn.base, pn.isPtr, elemSize, pn.count, nil
}

func parseBlendDNA(dna []byte, ptrSize int, bo binary.ByteOrder, budget *blendBudget) (*blendDNA, error) {
	if len(dna) < 16 || string(dna[:4]) != "SDNA" {
		return nil, errors.New("Blender (.blend) file missing SDNA schema")
	}
	if len(dna) > maxDNABytes {
		return nil, errors.New("DNA1 table exceeds limit")
	}
	if budget == nil {
		budget = &blendBudget{ctx: context.Background()}
	}
	pos := 4
	readU32 := func() (uint32, error) {
		if pos+4 > len(dna) {
			return 0, errors.New("truncated DNA1 block")
		}
		v := bo.Uint32(dna[pos : pos+4])
		pos += 4
		return v, nil
	}
	readU16 := func() (uint16, error) {
		if pos+2 > len(dna) {
			return 0, errors.New("truncated DNA1 block")
		}
		v := bo.Uint16(dna[pos : pos+2])
		pos += 2
		return v, nil
	}
	align4 := func() { pos = (pos + 3) &^ 3 }
	readTag := func(want string) error {
		if pos+4 > len(dna) || string(dna[pos:pos+4]) != want {
			return errors.New("invalid DNA1 section")
		}
		pos += 4
		return nil
	}
	readCStrings := func(n uint32, maxCount uint32) ([]string, error) {
		if n > maxCount {
			return nil, errors.New("DNA1 table exceeds limit")
		}
		out := make([]string, 0, n)
		for i := uint32(0); i < n; i++ {
			if err := budget.charge(1); err != nil {
				return nil, err
			}
			if pos >= len(dna) {
				return nil, errors.New("unterminated DNA1 string")
			}
			end := min(len(dna), pos+maxDNANameBytes+1)
			z := bytes.IndexByte(dna[pos:end], 0)
			if z < 0 {
				if end < len(dna) {
					return nil, errors.New("invalid DNA1 field")
				}
				return nil, errors.New("unterminated DNA1 string")
			}
			out = append(out, string(dna[pos:pos+z]))
			pos += z + 1
		}
		align4()
		return out, nil
	}

	if err := readTag("NAME"); err != nil {
		return nil, err
	}
	nNames, err := readU32()
	if err != nil {
		return nil, err
	}
	names, err := readCStrings(nNames, maxDNANames)
	if err != nil {
		return nil, err
	}
	if err := readTag("TYPE"); err != nil {
		return nil, err
	}
	nTypes, err := readU32()
	if err != nil {
		return nil, err
	}
	types, err := readCStrings(nTypes, maxDNATypes)
	if err != nil {
		return nil, err
	}
	if err := readTag("TLEN"); err != nil {
		return nil, err
	}
	tlens := make([]int, len(types))
	for i := range tlens {
		if err := budget.charge(1); err != nil {
			return nil, err
		}
		v, err := readU16()
		if err != nil {
			return nil, err
		}
		tlens[i] = int(v)
	}
	align4()
	if err := readTag("STRC"); err != nil {
		return nil, err
	}
	nStrc, err := readU32()
	if err != nil || nStrc > maxDNAStructs {
		return nil, errors.New("invalid DNA1 struct table")
	}
	parsedNames := make([]parsedDNAName, len(names))
	result := &blendDNA{
		structs: make([]dnaStruct, nStrc),
		byName:  make(map[string]*dnaStruct, nStrc),
		ptrSize: ptrSize,
		bo:      bo,
	}
	totalFields := 0
	for i := uint32(0); i < nStrc; i++ {
		if err := budget.charge(1); err != nil {
			return nil, err
		}
		tIdx, err := readU16()
		if err != nil || int(tIdx) >= len(types) {
			return nil, errors.New("invalid DNA1 struct type")
		}
		nFields, err := readU16()
		if err != nil {
			return nil, err
		}
		if totalFields+int(nFields) > maxDNATotalFields {
			return nil, errors.New("DNA1 table exceeds limit")
		}
		totalFields += int(nFields)
		sSize := tlens[tIdx]
		if sSize < 0 || sSize > maxDNAStructBytes {
			return nil, errors.New("invalid DNA1 struct type")
		}
		s := dnaStruct{
			name:   types[tIdx],
			size:   sSize,
			fields: make(map[string]dnaField, nFields),
		}
		off := 0
		for f := uint16(0); f < nFields; f++ {
			if err := budget.charge(1); err != nil {
				return nil, err
			}
			ft, err1 := readU16()
			fn, err2 := readU16()
			if err1 != nil || err2 != nil || int(ft) >= len(types) || int(fn) >= len(names) {
				return nil, errors.New("invalid DNA1 field")
			}
			pn := parsedNames[fn]
			if !pn.parsed {
				var perr error
				pn, perr = parseDNANameOnce(names[fn])
				if perr != nil {
					return nil, perr
				}
				parsedNames[fn] = pn
			}
			var elemSize int
			if pn.isPtr {
				elemSize = ptrSize
			} else {
				elemSize = tlens[ft]
			}
			if elemSize <= 0 || elemSize > maxDNAStructBytes || pn.count > maxDNAStructBytes/elemSize {
				return nil, errors.New("invalid DNA1 field")
			}
			sz := elemSize * pn.count
			if off < 0 || sz < 0 || off > s.size || s.size-off < sz {
				return nil, errors.New("invalid DNA1 field")
			}
			s.fields[pn.base] = dnaField{
				typeName: types[ft],
				baseName: pn.base,
				offset:   off,
				size:     sz,
				isPtr:    pn.isPtr,
				elemSize: elemSize,
				count:    pn.count,
			}
			off += sz
		}
		if off != s.size {
			return nil, errors.New("invalid DNA1 struct layout")
		}
		result.structs[i] = s
	}
	for i := range result.structs {
		result.byName[result.structs[i].name] = &result.structs[i]
	}
	return result, nil
}

func validSliceRange(bufLen, offset, size int) bool {
	return offset >= 0 && size >= 0 && offset <= bufLen && bufLen-offset >= size
}

func (d *blendDNA) readPtr(buf []byte, st *dnaStruct, field string) uint64 {
	if st == nil {
		return 0
	}
	f, ok := st.fields[field]
	if !ok || !validSliceRange(len(buf), f.offset, d.ptrSize) {
		return 0
	}
	if d.ptrSize == 8 {
		return d.bo.Uint64(buf[f.offset : f.offset+8])
	}
	return uint64(d.bo.Uint32(buf[f.offset : f.offset+4]))
}

func (d *blendDNA) readInt(buf []byte, st *dnaStruct, field string) (int, bool) {
	if st == nil {
		return 0, false
	}
	f, ok := st.fields[field]
	if !ok || f.elemSize <= 0 || !validSliceRange(len(buf), f.offset, f.elemSize) {
		return 0, false
	}
	switch f.elemSize {
	case 1:
		return int(int8(buf[f.offset])), true
	case 2:
		return int(int16(d.bo.Uint16(buf[f.offset : f.offset+2]))), true
	case 4:
		return int(int32(d.bo.Uint32(buf[f.offset : f.offset+4]))), true
	case 8:
		return int(int64(d.bo.Uint64(buf[f.offset : f.offset+8]))), true
	default:
		return 0, false
	}
}

func (d *blendDNA) readFloat32(buf []byte, st *dnaStruct, field string, idx int) (float32, bool) {
	if st == nil {
		return 0, false
	}
	f, ok := st.fields[field]
	if !ok || idx < 0 || idx >= f.count || f.elemSize != 4 || f.offset < 0 || f.offset > len(buf) {
		return 0, false
	}
	if idx > (len(buf)-f.offset)/4-1 {
		return 0, false
	}
	off := f.offset + idx*4
	if !validSliceRange(len(buf), off, 4) {
		return 0, false
	}
	return math.Float32frombits(d.bo.Uint32(buf[off : off+4])), true
}

func (d *blendDNA) readCString(buf []byte, st *dnaStruct, field string) string {
	if st == nil {
		return ""
	}
	f, ok := st.fields[field]
	if !ok || f.offset < 0 || f.size <= 0 || f.offset >= len(buf) {
		return ""
	}
	avail := len(buf) - f.offset
	span := min(avail, f.size)
	slice := buf[f.offset : f.offset+span]
	if z := bytes.IndexByte(slice, 0); z >= 0 {
		slice = slice[:z]
	}
	return strings.TrimSpace(string(slice))
}

func (d *blendDNA) readIDName(buf []byte, st *dnaStruct) string {
	if st == nil {
		return ""
	}
	f, ok := st.fields["id"]
	if !ok || f.offset < 0 || f.offset >= len(buf) {
		return ""
	}
	idSt := d.byName["ID"]
	if idSt == nil {
		return ""
	}
	name := d.readCString(buf[f.offset:], idSt, "name")
	if len(name) > 2 {
		return name[2:]
	}
	return name
}

func readRawCStringBounded(b []byte, maxBytes int) string {
	if len(b) > maxBytes {
		b = b[:maxBytes]
	}
	if z := bytes.IndexByte(b, 0); z >= 0 {
		b = b[:z]
	}
	return strings.TrimSpace(string(b))
}

type blendMaterial struct {
	name      string
	color     [3]float32
	metallic  float32
	roughness float32
}

type blendMeshData struct {
	name    string
	verts   [][3]float32
	indices []uint32
	matPtr  uint64
}

type glbMeshInput struct {
	name      string
	positions []float32
	indices   []uint32
	matIndex  int
}

func parseBlendNativeToGLB(path string) ([]byte, string, error) {
	return parseBlendNativeToGLBContext(context.Background(), path)
}

func parseBlendNativeToGLBContext(parentCtx context.Context, path string) ([]byte, string, error) {
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	ctx, cancel := context.WithTimeout(parentCtx, nativeBlendTimeout)
	defer cancel()

	select {
	case nativeBlendSem <- struct{}{}:
		defer func() { <-nativeBlendSem }()
	case <-ctx.Done():
		if !errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, "", errors.New("operation cancelled")
		}
		return nil, "", errors.New("Blender (.blend) parsing timed out")
	}
	budget := &blendBudget{ctx: ctx}

	f, err := os.Open(path)
	if err != nil {
		return nil, "", err
	}
	raw, readErr := readAllBoundedContext(ctx, f, maxInspectFileBytes)
	_ = f.Close()
	if readErr != nil {
		return nil, "", readErr
	}
	data, err := decompressBlendBytes(ctx, raw)
	if err != nil {
		return nil, "", err
	}
	hdrSize, ptrSize, bo, bhead8, ver, err := validateBlendHeader(data)
	if err != nil {
		return nil, "", err
	}
	checkWork := budget.charge

	byOld := make(map[uint64]*blendBlock, 1024)
	var blocks []*blendBlock
	var dnaRaw []byte
	off := hdrSize
	bheadSize := 16 + ptrSize
	if bhead8 {
		bheadSize = 32
	}
	for off+bheadSize <= len(data) && len(blocks) < maxBlendBlocks {
		if err := checkWork(1); err != nil {
			return nil, "", err
		}
		var code string
		var blen int64
		var old uint64
		var sdna, nr int
		if bhead8 {
			code = string(bytes.TrimRight(data[off:off+4], "\x00"))
			sdna = int(int32(bo.Uint32(data[off+4 : off+8])))
			old = bo.Uint64(data[off+8 : off+16])
			blen = int64(bo.Uint64(data[off+16 : off+24]))
			nr = int(int64(bo.Uint64(data[off+24 : off+32])))
		} else {
			code = string(bytes.TrimRight(data[off:off+4], "\x00"))
			blen = int64(int32(bo.Uint32(data[off+4 : off+8])))
			if ptrSize == 8 {
				old = bo.Uint64(data[off+8 : off+16])
				sdna = int(int32(bo.Uint32(data[off+16 : off+20])))
				nr = int(int32(bo.Uint32(data[off+20 : off+24])))
			} else {
				old = uint64(bo.Uint32(data[off+8 : off+12]))
				sdna = int(int32(bo.Uint32(data[off+12 : off+16])))
				nr = int(int32(bo.Uint32(data[off+16 : off+20])))
			}
		}
		off += bheadSize
		if code == "ENDB" {
			break
		}
		if blen < 0 || blen > maxDecompressedBlendBytes || int64(len(data)-off) < blen {
			return nil, "", errors.New("corrupt Blender (.blend) block length")
		}
		blk := &blendBlock{
			code:   code,
			sdnaNr: sdna,
			old:    old,
			nr:     nr,
			data:   data[off : off+int(blen)],
		}
		off += int(blen)
		blocks = append(blocks, blk)
		if old != 0 {
			byOld[old] = blk
		}
		if code == "DNA1" {
			dnaRaw = blk.data
		}
	}
	if len(dnaRaw) == 0 {
		return nil, "", errors.New("Blender (.blend) file missing DNA1 block")
	}
	dna, err := parseBlendDNA(dnaRaw, ptrSize, bo, budget)
	if err != nil {
		return nil, "", err
	}

	matSt := dna.byName["Material"]
	meshSt := dna.byName["Mesh"]
	obSt := dna.byName["Object"]
	cdSt := dna.byName["CustomData"]
	cdLayerSt := dna.byName["CustomDataLayer"]
	attrStorageSt := dna.byName["AttributeStorage"]
	attrSt := dna.byName["Attribute"]
	attrArrSt := dna.byName["AttributeArray"]
	mvertSt := dna.byName["MVert"]
	mpolySt := dna.byName["MPoly"]
	mloopSt := dna.byName["MLoop"]

	materials := make(map[uint64]blendMaterial)
	for _, blk := range blocks {
		if blk.code != "MA" || matSt == nil {
			continue
		}
		if err := checkWork(1); err != nil {
			return nil, "", err
		}
		r, _ := dna.readFloat32(blk.data, matSt, "r", 0)
		g, _ := dna.readFloat32(blk.data, matSt, "g", 0)
		b, _ := dna.readFloat32(blk.data, matSt, "b", 0)
		met, _ := dna.readFloat32(blk.data, matSt, "metallic", 0)
		rough, okR := dna.readFloat32(blk.data, matSt, "roughness", 0)
		if !okR || rough <= 0 {
			rough = 0.55
		}
		if r == 0 && g == 0 && b == 0 {
			r, g, b = 0.72, 0.74, 0.78
		}
		name := dna.readIDName(blk.data, matSt)
		if name == "" {
			name = "Material"
		}
		materials[blk.old] = blendMaterial{
			name:      name,
			color:     [3]float32{clampF32(r, 0, 1), clampF32(g, 0, 1), clampF32(b, 0, 1)},
			metallic:  clampF32(met, 0, 1),
			roughness: clampF32(rough, 0.05, 1),
		}
	}

	totalLayersScanned := 0
	findCustomDataLayer := func(meshBuf []byte, lookup func(uint64) (*blendBlock, error), cdField, wantName string, wantType int) ([]byte, error) {
		if meshSt == nil || cdSt == nil || cdLayerSt == nil || cdLayerSt.size <= 0 || cdSt.size <= 0 {
			return nil, nil
		}
		f, ok := meshSt.fields[cdField]
		if !ok || !validSliceRange(len(meshBuf), f.offset, cdSt.size) {
			return nil, nil
		}
		cdBuf := meshBuf[f.offset : f.offset+cdSt.size]
		layersPtr := dna.readPtr(cdBuf, cdSt, "layers")
		totLayer, _ := dna.readInt(cdBuf, cdSt, "totlayer")
		layersBlk, err := lookup(layersPtr)
		if err != nil {
			return nil, err
		}
		if layersBlk == nil || totLayer <= 0 {
			return nil, nil
		}
		limit := min(totLayer, maxDNACustomLayers)
		for i := 0; i < limit && (i+1)*cdLayerSt.size <= len(layersBlk.data); i++ {
			totalLayersScanned++
			if totalLayersScanned > maxBlendTotalLayers {
				return nil, errors.New("Blender (.blend) geometry exceeds safety budget")
			}
			if err := checkWork(1); err != nil {
				return nil, err
			}
			item := layersBlk.data[i*cdLayerSt.size : (i+1)*cdLayerSt.size]
			lName := dna.readCString(item, cdLayerSt, "name")
			lType, _ := dna.readInt(item, cdLayerSt, "type")
			if (wantName != "" && lName == wantName) || (wantType >= 0 && lType == wantType) {
				dataPtr := dna.readPtr(item, cdLayerSt, "data")
				db, lerr := lookup(dataPtr)
				if lerr != nil {
					return nil, lerr
				}
				if db != nil {
					return db.data, nil
				}
			}
		}
		return nil, nil
	}

	findAttrStorageData := func(meshBuf []byte, lookup func(uint64) (*blendBlock, error), wantName string) ([]byte, error) {
		if meshSt == nil || attrStorageSt == nil || attrSt == nil || attrArrSt == nil || attrSt.size <= 0 || attrStorageSt.size <= 0 {
			return nil, nil
		}
		f, ok := meshSt.fields["attribute_storage"]
		if !ok || !validSliceRange(len(meshBuf), f.offset, attrStorageSt.size) {
			return nil, nil
		}
		stBuf := meshBuf[f.offset : f.offset+attrStorageSt.size]
		attrsPtr := dna.readPtr(stBuf, attrStorageSt, "dna_attributes")
		numAttrs, _ := dna.readInt(stBuf, attrStorageSt, "dna_attributes_num")
		attrsBlk, err := lookup(attrsPtr)
		if err != nil {
			return nil, err
		}
		if attrsBlk == nil || numAttrs <= 0 {
			return nil, nil
		}
		limit := min(numAttrs, maxDNACustomLayers)
		for i := 0; i < limit && (i+1)*attrSt.size <= len(attrsBlk.data); i++ {
			totalLayersScanned++
			if totalLayersScanned > maxBlendTotalLayers {
				return nil, errors.New("Blender (.blend) geometry exceeds safety budget")
			}
			if err := checkWork(1); err != nil {
				return nil, err
			}
			item := attrsBlk.data[i*attrSt.size : (i+1)*attrSt.size]
			namePtr := dna.readPtr(item, attrSt, "name")
			nameBlk, lerr := lookup(namePtr)
			if lerr != nil {
				return nil, lerr
			}
			if nameBlk == nil {
				continue
			}
			if readRawCStringBounded(nameBlk.data, maxBlendAttrNameBytes) != wantName {
				continue
			}
			storageType, _ := dna.readInt(item, attrSt, "storage_type")
			if storageType != 0 {
				continue
			}
			arrPtr := dna.readPtr(item, attrSt, "data")
			arrBlk, lerr := lookup(arrPtr)
			if lerr != nil {
				return nil, lerr
			}
			if arrBlk == nil || len(arrBlk.data) < attrArrSt.size {
				continue
			}
			rawPtr := dna.readPtr(arrBlk.data, attrArrSt, "data")
			rawBlk, lerr := lookup(rawPtr)
			if lerr != nil {
				return nil, lerr
			}
			if rawBlk != nil {
				return rawBlk.data, nil
			}
		}
		return nil, nil
	}

	meshes := make(map[uint64]*blendMeshData)
	totalUniqueVerts := 0
	totalUniqueTris := 0
	totalCornerVisits := 0
	totalCornerReads := 0
	parsedMeshes := 0
	sharedDataUses := make(map[uint64]int)
	for blkIdx, blk := range blocks {
		if blk.code != "ME" || meshSt == nil {
			continue
		}
		if err := budget.checkCtx(); err != nil {
			return nil, "", err
		}
		parsedMeshes++
		if parsedMeshes > maxBlendMeshes {
			return nil, "", errors.New("Blender (.blend) geometry exceeds safety budget")
		}
		if err := checkWork(1); err != nil {
			return nil, "", err
		}
		localData := make(map[uint64]*blendBlock, 16)
		for j := blkIdx + 1; j < len(blocks) && blocks[j].code == "DATA"; j++ {
			if err := checkWork(1); err != nil {
				return nil, "", err
			}
			if blocks[j].old != 0 {
				localData[blocks[j].old] = blocks[j]
			}
		}
		lookupLocal := func(ptr uint64) (*blendBlock, error) {
			if ptr == 0 {
				return nil, nil
			}
			if b := localData[ptr]; b != nil {
				return b, nil
			}
			if b := byOld[ptr]; b != nil {
				sharedDataUses[ptr]++
				if sharedDataUses[ptr] > maxSharedDataBlockUses {
					return nil, errors.New("Blender (.blend) geometry exceeds safety budget")
				}
				return b, nil
			}
			return nil, nil
		}
		totVert, _ := dna.readInt(blk.data, meshSt, "totvert")
		totPoly, _ := dna.readInt(blk.data, meshSt, "totpoly")
		totLoop, _ := dna.readInt(blk.data, meshSt, "totloop")
		if totVert <= 0 || totPoly < 0 || totLoop < 0 {
			continue
		}
		if totVert > maxBlendVertices || totalUniqueVerts+totVert > maxBlendVertices {
			return nil, "", errors.New("Blender (.blend) geometry exceeds vertex budget")
		}
		if totPoly > maxBlendTriangles || totLoop > maxBlendCornerVisits {
			return nil, "", errors.New("Blender (.blend) geometry exceeds triangle budget")
		}
		if totPoly == 0 || totLoop == 0 {
			continue
		}
		if totalCornerReads+totLoop > maxBlendCornerVisits {
			return nil, "", errors.New("Blender (.blend) geometry exceeds safety budget")
		}
		if err := checkWork(totVert + totLoop); err != nil {
			return nil, "", err
		}
		totalUniqueVerts += totVert
		totalCornerReads += totLoop

		verts := make([][3]float32, 0, totVert)
		posRaw, err := findAttrStorageData(blk.data, lookupLocal, "position")
		if err != nil {
			return nil, "", err
		}
		if posRaw == nil {
			posRaw, err = findCustomDataLayer(blk.data, lookupLocal, "vdata", "position", -1)
			if err != nil {
				return nil, "", err
			}
		}
		if posRaw != nil && len(posRaw)/12 >= totVert {
			for i := 0; i < totVert; i++ {
				x := math.Float32frombits(bo.Uint32(posRaw[i*12 : i*12+4]))
				y := math.Float32frombits(bo.Uint32(posRaw[i*12+4 : i*12+8]))
				z := math.Float32frombits(bo.Uint32(posRaw[i*12+8 : i*12+12]))
				if !isFinite(float64(x)) || !isFinite(float64(y)) || !isFinite(float64(z)) {
					return nil, "", errors.New("model contains non-finite vertex coordinates")
				}
				verts = append(verts, [3]float32{x, y, z})
			}
		} else if mvertSt != nil && mvertSt.size > 0 {
			mvPtr := dna.readPtr(blk.data, meshSt, "mvert")
			mvBlk, err := lookupLocal(mvPtr)
			if err != nil {
				return nil, "", err
			}
			if mvBlk != nil && len(mvBlk.data)/mvertSt.size >= totVert {
				for i := 0; i < totVert; i++ {
					item := mvBlk.data[i*mvertSt.size : (i+1)*mvertSt.size]
					x, _ := dna.readFloat32(item, mvertSt, "co", 0)
					y, _ := dna.readFloat32(item, mvertSt, "co", 1)
					z, _ := dna.readFloat32(item, mvertSt, "co", 2)
					if !isFinite(float64(x)) || !isFinite(float64(y)) || !isFinite(float64(z)) {
						return nil, "", errors.New("model contains non-finite vertex coordinates")
					}
					verts = append(verts, [3]float32{x, y, z})
				}
			}
		}
		if len(verts) == 0 {
			continue
		}

		var cornerVerts []int32
		cvRaw, err := findAttrStorageData(blk.data, lookupLocal, ".corner_vert")
		if err != nil {
			return nil, "", err
		}
		if cvRaw == nil {
			cvRaw, err = findCustomDataLayer(blk.data, lookupLocal, "ldata", ".corner_vert", -1)
			if err != nil {
				return nil, "", err
			}
		}
		if cvRaw != nil && len(cvRaw)/4 >= totLoop {
			cornerVerts = make([]int32, totLoop)
			for i := 0; i < totLoop; i++ {
				cornerVerts[i] = int32(bo.Uint32(cvRaw[i*4 : i*4+4]))
			}
		} else if mloopSt != nil && mloopSt.size > 0 {
			mlPtr := dna.readPtr(blk.data, meshSt, "mloop")
			mlBlk, err := lookupLocal(mlPtr)
			if err != nil {
				return nil, "", err
			}
			if mlBlk != nil && len(mlBlk.data)/mloopSt.size >= totLoop {
				cornerVerts = make([]int32, totLoop)
				if vf, ok := mloopSt.fields["v"]; ok && vf.elemSize == 4 && validSliceRange(mloopSt.size, vf.offset, 4) {
					for i := 0; i < totLoop; i++ {
						p := i*mloopSt.size + vf.offset
						cornerVerts[i] = int32(bo.Uint32(mlBlk.data[p : p+4]))
					}
				} else {
					for i := 0; i < totLoop; i++ {
						vIdx, _ := dna.readInt(mlBlk.data[i*mloopSt.size:(i+1)*mloopSt.size], mloopSt, "v")
						cornerVerts[i] = int32(vIdx)
					}
				}
			}
		}

		var indices []uint32
		addPoly := func(start, count int) error {
			totalCornerVisits++
			if totalCornerVisits > maxBlendCornerVisits {
				return errors.New("Blender (.blend) geometry exceeds triangle budget")
			}
			if err := checkWork(1); err != nil {
				return err
			}
			if count < 3 || start < 0 || start > len(cornerVerts) || len(cornerVerts)-start < count {
				return nil
			}
			if totalCornerVisits+count > maxBlendCornerVisits {
				return errors.New("Blender (.blend) geometry exceeds triangle budget")
			}
			if err := checkWork(count); err != nil {
				return err
			}
			totalCornerVisits += count - 1
			i0 := cornerVerts[start]
			if i0 < 0 || int(i0) >= len(verts) {
				return nil
			}
			for k := 1; k+1 < count; k++ {
				ia := cornerVerts[start+k]
				ib := cornerVerts[start+k+1]
				if ia < 0 || int(ia) >= len(verts) || ib < 0 || int(ib) >= len(verts) {
					continue
				}
				totalUniqueTris++
				if totalUniqueTris > maxBlendTriangles {
					return errors.New("Blender (.blend) geometry exceeds triangle budget")
				}
				indices = append(indices, uint32(i0), uint32(ia), uint32(ib))
			}
			return nil
		}
		polyOffPtr := dna.readPtr(blk.data, meshSt, "poly_offset_indices")
		if polyOffPtr == 0 {
			polyOffPtr = dna.readPtr(blk.data, meshSt, "face_offset_indices")
		}
		poBlk, err := lookupLocal(polyOffPtr)
		if err != nil {
			return nil, "", err
		}
		if poBlk != nil && totPoly > 0 && len(poBlk.data)/4 >= totPoly+1 {
			for p := 0; p < totPoly; p++ {
				s0 := int(int32(bo.Uint32(poBlk.data[p*4 : p*4+4])))
				s1 := int(int32(bo.Uint32(poBlk.data[(p+1)*4 : (p+1)*4+4])))
				if err := addPoly(s0, s1-s0); err != nil {
					return nil, "", err
				}
			}
		} else if mpolySt != nil && mpolySt.size > 0 && totPoly > 0 {
			mpPtr := dna.readPtr(blk.data, meshSt, "mpoly")
			mpBlk, err := lookupLocal(mpPtr)
			if err != nil {
				return nil, "", err
			}
			if mpBlk != nil && len(mpBlk.data)/mpolySt.size >= totPoly {
				for p := 0; p < totPoly; p++ {
					item := mpBlk.data[p*mpolySt.size : (p+1)*mpolySt.size]
					ls, _ := dna.readInt(item, mpolySt, "loopstart")
					tl, _ := dna.readInt(item, mpolySt, "totloop")
					if err := addPoly(ls, tl); err != nil {
						return nil, "", err
					}
				}
			}
		}
		if len(indices) == 0 {
			continue
		}
		var matPtr uint64
		if matArrPtr := dna.readPtr(blk.data, meshSt, "mat"); matArrPtr != 0 {
			maBlk, err := lookupLocal(matArrPtr)
			if err != nil {
				return nil, "", err
			}
			if maBlk != nil && len(maBlk.data) >= ptrSize {
				if ptrSize == 8 {
					matPtr = bo.Uint64(maBlk.data[:8])
				} else {
					matPtr = uint64(bo.Uint32(maBlk.data[:4]))
				}
			}
		}
		mName := dna.readIDName(blk.data, meshSt)
		if mName == "" {
			mName = "Mesh"
		}
		meshes[blk.old] = &blendMeshData{
			name:    mName,
			verts:   verts,
			indices: indices,
			matPtr:  matPtr,
		}
	}

	var matList []blendMaterial
	matIndexByPtr := make(map[uint64]int)
	resolveMatIndex := func(ptr uint64) int {
		if ptr == 0 {
			return -1
		}
		if idx, ok := matIndexByPtr[ptr]; ok {
			return idx
		}
		m, ok := materials[ptr]
		if !ok {
			return -1
		}
		idx := len(matList)
		matList = append(matList, m)
		matIndexByPtr[ptr] = idx
		return idx
	}

	var glbMeshes []glbMeshInput
	var emittedVerts int
	var emittedTris int
	var emittedBinBytes int64
	reserveMeshBudget := func(vCount, idxCount int) error {
		if vCount <= 0 || idxCount <= 0 {
			return nil
		}
		if emittedVerts+vCount > maxBlendVertices {
			return errors.New("Blender (.blend) geometry exceeds vertex budget")
		}
		tris := idxCount / 3
		if emittedTris+tris > maxBlendTriangles {
			return errors.New("Blender (.blend) geometry exceeds triangle budget")
		}
		binNeed := int64(vCount)*12 + int64(idxCount)*4 + 16
		if emittedBinBytes+binNeed > maxBlendGLBBinBytes {
			return fmt.Errorf("file exceeds %d MiB limit", maxInspectFileBytes>>20)
		}
		emittedVerts += vCount
		emittedTris += tris
		emittedBinBytes += binNeed
		return nil
	}

	usedMesh := make(map[uint64]bool)
	if obSt != nil {
		for _, blk := range blocks {
			if blk.code != "OB" || len(glbMeshes) >= maxBlendObjects {
				continue
			}
			if err := budget.checkCtx(); err != nil {
				return nil, "", err
			}
			obType, _ := dna.readInt(blk.data, obSt, "type")
			if obType != 1 {
				continue
			}
			dataPtr := dna.readPtr(blk.data, obSt, "data")
			md, ok := meshes[dataPtr]
			if !ok {
				continue
			}
			usedMesh[dataPtr] = true
			if err := reserveMeshBudget(len(md.verts), len(md.indices)); err != nil {
				return nil, "", err
			}
			if err := checkWork(len(md.verts)); err != nil {
				return nil, "", err
			}
			xform := readBlenderObjectMatrix(dna, blk.data, obSt)
			pos := make([]float32, len(md.verts)*3)
			for i, v := range md.verts {
				w := applyMat4(xform, vec3{float64(v[0]), float64(v[1]), float64(v[2])})
				if !isFiniteVec3(w) {
					return nil, "", errors.New("model contains non-finite vertex coordinates")
				}
				pos[i*3+0] = float32(w[0])
				pos[i*3+1] = float32(w[1])
				pos[i*3+2] = float32(w[2])
			}
			obName := dna.readIDName(blk.data, obSt)
			if obName == "" {
				obName = md.name
			}
			glbMeshes = append(glbMeshes, glbMeshInput{
				name:      obName,
				positions: pos,
				indices:   md.indices,
				matIndex:  resolveMatIndex(md.matPtr),
			})
		}
	}
	for ptr, md := range meshes {
		if usedMesh[ptr] || len(glbMeshes) >= maxBlendObjects {
			continue
		}
		if err := budget.checkCtx(); err != nil {
			return nil, "", err
		}
		if err := reserveMeshBudget(len(md.verts), len(md.indices)); err != nil {
			return nil, "", err
		}
		if err := checkWork(len(md.verts)); err != nil {
			return nil, "", err
		}
		pos := make([]float32, len(md.verts)*3)
		for i, v := range md.verts {
			pos[i*3+0] = v[0]
			pos[i*3+1] = v[1]
			pos[i*3+2] = v[2]
		}
		glbMeshes = append(glbMeshes, glbMeshInput{
			name:      md.name,
			positions: pos,
			indices:   md.indices,
			matIndex:  resolveMatIndex(md.matPtr),
		})
	}
	if len(glbMeshes) == 0 {
		return nil, "", errors.New("Blender (.blend) file contains no mesh geometry")
	}
	glbBytes, err := encodeMeshesToGLB(glbMeshes, matList)
	if err != nil {
		return nil, "", err
	}
	return glbBytes, ver, nil
}

func readBlenderObjectMatrix(dna *blendDNA, buf []byte, obSt *dnaStruct) mat4 {
	for _, field := range []string{"object_to_world", "obmat"} {
		if f, ok := obSt.fields[field]; ok && f.count >= 16 && f.elemSize == 4 {
			var m mat4
			allZero := true
			okAll := true
			for i := 0; i < 16; i++ {
				v, okF := dna.readFloat32(buf, obSt, field, i)
				if !okF || !isFinite(float64(v)) {
					okAll = false
					break
				}
				if v != 0 {
					allZero = false
				}
				m[i] = float64(v)
			}
			if okAll && !allZero {
				return m
			}
		}
	}
	lx, _ := dna.readFloat32(buf, obSt, "loc", 0)
	ly, _ := dna.readFloat32(buf, obSt, "loc", 1)
	lz, _ := dna.readFloat32(buf, obSt, "loc", 2)
	sx, okS := dna.readFloat32(buf, obSt, "scale", 0)
	sy, _ := dna.readFloat32(buf, obSt, "scale", 1)
	sz, _ := dna.readFloat32(buf, obSt, "scale", 2)
	if !okS {
		sx, okS = dna.readFloat32(buf, obSt, "size", 0)
		sy, _ = dna.readFloat32(buf, obSt, "size", 1)
		sz, _ = dna.readFloat32(buf, obSt, "size", 2)
	}
	if !okS || (sx == 0 && sy == 0 && sz == 0) {
		sx, sy, sz = 1, 1, 1
	}
	if rotMode, okRM := dna.readInt(buf, obSt, "rotmode"); okRM && rotMode == 0 {
		qw, okQ := dna.readFloat32(buf, obSt, "quat", 0)
		qx, _ := dna.readFloat32(buf, obSt, "quat", 1)
		qy, _ := dna.readFloat32(buf, obSt, "quat", 2)
		qz, _ := dna.readFloat32(buf, obSt, "quat", 3)
		if okQ {
			n := math.Sqrt(float64(qw*qw + qx*qx + qy*qy + qz*qz))
			if n > 1e-8 && isFinite(n) {
				w, x, y, z := float64(qw)/n, float64(qx)/n, float64(qy)/n, float64(qz)/n
				return mat4{
					(1 - 2*(y*y+z*z)) * float64(sx), (2 * (x*y + w*z)) * float64(sx), (2 * (x*z - w*y)) * float64(sx), 0,
					(2 * (x*y - w*z)) * float64(sy), (1 - 2*(x*x+z*z)) * float64(sy), (2 * (y*z + w*x)) * float64(sy), 0,
					(2 * (x*z + w*y)) * float64(sz), (2 * (y*z - w*x)) * float64(sz), (1 - 2*(x*x+y*y)) * float64(sz), 0,
					float64(lx), float64(ly), float64(lz), 1,
				}
			}
		}
	}
	rx, _ := dna.readFloat32(buf, obSt, "rot", 0)
	ry, _ := dna.readFloat32(buf, obSt, "rot", 1)
	rz, _ := dna.readFloat32(buf, obSt, "rot", 2)
	cx, snx := math.Cos(float64(rx)), math.Sin(float64(rx))
	cy, sny := math.Cos(float64(ry)), math.Sin(float64(ry))
	cz, snz := math.Cos(float64(rz)), math.Sin(float64(rz))
	return mat4{
		(cy * cz) * float64(sx), (cy * snz) * float64(sx), (-sny) * float64(sx), 0,
		(snx*sny*cz - cx*snz) * float64(sy), (snx*sny*snz + cx*cz) * float64(sy), (snx * cy) * float64(sy), 0,
		(cx*sny*cz + snx*snz) * float64(sz), (cx*sny*snz - snx*cz) * float64(sz), (cx * cy) * float64(sz), 0,
		float64(lx), float64(ly), float64(lz), 1,
	}
}

func clampF32(v, lo, hi float32) float32 {
	if math.IsNaN(float64(v)) || v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func encodeMeshesToGLB(meshes []glbMeshInput, mats []blendMaterial) ([]byte, error) {
	var binBuf bytes.Buffer
	type bvJSON struct {
		Buffer     int `json:"buffer"`
		ByteOffset int `json:"byteOffset"`
		ByteLength int `json:"byteLength"`
		Target     int `json:"target,omitempty"`
	}
	type accJSON struct {
		BufferView    int       `json:"bufferView"`
		ComponentType int       `json:"componentType"`
		Count         int       `json:"count"`
		Type          string    `json:"type"`
		Min           []float64 `json:"min,omitempty"`
		Max           []float64 `json:"max,omitempty"`
	}
	var bufferViews []bvJSON
	var accessors []accJSON
	var gltfMeshes []map[string]any
	var gltfNodes []map[string]any
	var rootNodes []int
	var gltfMats []map[string]any
	for _, m := range mats {
		gltfMats = append(gltfMats, map[string]any{
			"name": m.name,
			"pbrMetallicRoughness": map[string]any{
				"baseColorFactor": []float32{m.color[0], m.color[1], m.color[2], 1.0},
				"metallicFactor":  m.metallic,
				"roughnessFactor": m.roughness,
			},
		})
	}

	pad4 := func() {
		for binBuf.Len()%4 != 0 {
			binBuf.WriteByte(0)
		}
	}

	for i, m := range meshes {
		if len(m.positions) == 0 || len(m.indices) == 0 {
			continue
		}
		pad4()
		posOff := binBuf.Len()
		minV := [3]float64{math.Inf(1), math.Inf(1), math.Inf(1)}
		maxV := [3]float64{math.Inf(-1), math.Inf(-1), math.Inf(-1)}
		for vi := 0; vi < len(m.positions); vi += 3 {
			for a := 0; a < 3; a++ {
				v := m.positions[vi+a]
				var b [4]byte
				binary.LittleEndian.PutUint32(b[:], math.Float32bits(v))
				binBuf.Write(b[:])
				if float64(v) < minV[a] {
					minV[a] = float64(v)
				}
				if float64(v) > maxV[a] {
					maxV[a] = float64(v)
				}
			}
		}
		posBV := len(bufferViews)
		bufferViews = append(bufferViews, bvJSON{Buffer: 0, ByteOffset: posOff, ByteLength: len(m.positions) * 4, Target: 34962})
		posAcc := len(accessors)
		accessors = append(accessors, accJSON{
			BufferView:    posBV,
			ComponentType: 5126,
			Count:         len(m.positions) / 3,
			Type:          "VEC3",
			Min:           []float64{minV[0], minV[1], minV[2]},
			Max:           []float64{maxV[0], maxV[1], maxV[2]},
		})

		pad4()
		idxOff := binBuf.Len()
		for _, idx := range m.indices {
			var b [4]byte
			binary.LittleEndian.PutUint32(b[:], idx)
			binBuf.Write(b[:])
		}
		idxBV := len(bufferViews)
		bufferViews = append(bufferViews, bvJSON{Buffer: 0, ByteOffset: idxOff, ByteLength: len(m.indices) * 4, Target: 34963})
		idxAcc := len(accessors)
		accessors = append(accessors, accJSON{
			BufferView:    idxBV,
			ComponentType: 5125,
			Count:         len(m.indices),
			Type:          "SCALAR",
		})

		prim := map[string]any{
			"attributes": map[string]int{"POSITION": posAcc},
			"indices":    idxAcc,
			"mode":       4,
		}
		if m.matIndex >= 0 && m.matIndex < len(gltfMats) {
			prim["material"] = m.matIndex
		}
		meshIdx := len(gltfMeshes)
		name := m.name
		if name == "" {
			name = fmt.Sprintf("Object %d", i+1)
		}
		gltfMeshes = append(gltfMeshes, map[string]any{
			"name":       name,
			"primitives": []map[string]any{prim},
		})
		nodeIdx := len(gltfNodes)
		gltfNodes = append(gltfNodes, map[string]any{
			"name": name,
			"mesh": meshIdx,
		})
		rootNodes = append(rootNodes, nodeIdx)
	}
	pad4()

	doc := map[string]any{
		"asset":       map[string]string{"version": "2.0", "generator": "Caliper Native Blender Reader"},
		"scene":       0,
		"scenes":      []map[string]any{{"nodes": rootNodes}},
		"nodes":       gltfNodes,
		"meshes":      gltfMeshes,
		"bufferViews": bufferViews,
		"accessors":   accessors,
		"buffers":     []map[string]any{{"byteLength": binBuf.Len()}},
	}
	if len(gltfMats) > 0 {
		doc["materials"] = gltfMats
	}
	jsonBytes, err := json.Marshal(doc)
	if err != nil {
		return nil, err
	}
	for len(jsonBytes)%4 != 0 {
		jsonBytes = append(jsonBytes, ' ')
	}
	totalLen := 12 + 8 + len(jsonBytes) + 8 + binBuf.Len()
	if int64(totalLen) > maxInspectFileBytes {
		return nil, fmt.Errorf("file exceeds %d MiB limit", maxInspectFileBytes>>20)
	}
	var out bytes.Buffer
	out.Grow(totalLen)
	_ = binary.Write(&out, binary.LittleEndian, uint32(0x46546C67))
	_ = binary.Write(&out, binary.LittleEndian, uint32(2))
	_ = binary.Write(&out, binary.LittleEndian, uint32(totalLen))
	_ = binary.Write(&out, binary.LittleEndian, uint32(len(jsonBytes)))
	_ = binary.Write(&out, binary.LittleEndian, uint32(0x4E4F534A))
	out.Write(jsonBytes)
	_ = binary.Write(&out, binary.LittleEndian, uint32(binBuf.Len()))
	_ = binary.Write(&out, binary.LittleEndian, uint32(0x004E4942))
	out.Write(binBuf.Bytes())
	return out.Bytes(), nil
}

func inspectBlend(ctx context.Context, path string, s *Summary) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	probe, readErr := io.ReadAll(io.LimitReader(f, 64<<10))
	_ = f.Close()
	if readErr != nil {
		return readErr
	}
	if len(probe) < 12 {
		return errors.New("invalid Blender (.blend) file header")
	}
	isZstd := probe[0] == 0x28 && probe[1] == 0xb5 && probe[2] == 0x2f && probe[3] == 0xfd
	isGzip := probe[0] == 0x1f && probe[1] == 0x8b
	if !isZstd && !isGzip && !bytes.HasPrefix(probe, []byte("BLENDER")) {
		return errors.New("invalid Blender (.blend) file header")
	}

	var glbBytes []byte
	var ver string
	modeLabel := "Blender Native SDNA"
	if findBlenderCLI() != "" {
		cliGLB, cliVer, cliErr := convertWithBlenderCLI(ctx, path, "blend")
		if cliErr == nil {
			glbBytes = cliGLB
			ver = cliVer
			modeLabel = "Blender CLI"
		} else if strings.Contains(cliErr.Error(), "timed out") || strings.Contains(cliErr.Error(), "sandbox") || strings.Contains(cliErr.Error(), "cancelled") {
			return cliErr
		}
	}
	if len(glbBytes) == 0 {
		nativeGLB, natVer, natErr := parseBlendNativeToGLBContext(ctx, path)
		if natErr != nil {
			return natErr
		}
		glbBytes = nativeGLB
		ver = natVer
	}

	if err := inspectGLBBytes(glbBytes, s); err != nil {
		return err
	}
	schema := modeLabel
	if ver != "" {
		schema = fmt.Sprintf("Blender %s (%s)", ver, strings.TrimPrefix(modeLabel, "Blender "))
	}
	s.CAD = &CADMetadata{Schema: schema, SolidCount: len(s.Parts), Provisional: false}
	s.StreamFormat = "glb"
	s.StreamBytes = glbBytes
	return nil
}
