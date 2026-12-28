const RE_LEAK_URI = /(?:^|[\s"'(:=,\[\{])(?:file|https?|ftp|sftp|ssh|ws|wss|smb|data|blob):/i;
const RE_LEAK_WIN_PATH = /[A-Za-z]:[/\\]/;
const RE_LEAK_UNC = /\\\\/;
const RE_LEAK_POSIX_PATH = /(?:^|[\s"'(:=,\[\{])\/[A-Za-z0-9._~-]/;
const RE_LEAK_TRAVERSAL = /(?:^|[\s"'(:=,\[\{])(?:\.\.?[/\\]|~[/\\])/;
const RE_LEAK_BACKSLASH = /[A-Za-z0-9._-]\\[A-Za-z0-9._-]/;
const RE_LEAK_HASH64 = /\b[0-9a-fA-F]{64}\b/;
const RE_LEAK_SYS_PREFIX = /^(?:open|stat|lstat|read|readlink|chdir|mkdir|remove|rename|chmod|symlink|link|evalsymlinks|fopen)\s+/i;

const APPROVED_PUBLIC_PATTERNS: RegExp[] = [
  /^(?:Operation (?:failed|cancelled|timed out)|File not found|Permission denied|Path is not a regular file|Input exceeds safety limits|No loaded model|No G-code toolpath (?:available for this model|loaded for active document)|No sliced G-code available for plate \d+|G-code layer request was (?:superseded|cancelled)|Active document is not loaded and rendered yet|Blocked unauthorized (?:or unresolved external resource|glTF (?:buffer|image) reference)|Embedded G-code entry not found|CAD WASM asset transport is unavailable|No tessellatable solid bodies found in CAD file|Model load aborted|Tab synchronization failed|Closed tab is no longer available|Reload (?:failed|did not return updated document)|Action failed|Document (?:exceeds 64 MiB limit|integrity verification failed)|Invalid or oversized document length|Workspace closed|MCP host is not connected|No active Caliper session|Session is not initialized|Host does not support sharing context to chat|Export artifact is empty or exceeds the 16 MiB limit|Host denied or cancelled file export|Turntable video capture is not supported in this WebView|Could not (?:parse embedded G-code|parse 3D file|encode PNG image)|open_files did not provide documents|move_tab requires valid tabId and integer toIndex|mode must be inline or fullscreen|projection must be perspective or orthographic|set_camera requires finite 3-element position and target arrays|amount must be a finite number|Invalid XML document|XML contains no Bazis \/ furniture panels|Model contains non-finite vertex coordinates|Invalid or non-finite 3MF transform matrix|3MF archive (?:is empty|does not contain a \.model file|exceeds (?:expanded instance budget \(\d+\)|expanded triangle budget \(\d+\)))|3MF component nesting exceeds maximum depth \(\d+\)|STL (?:file is too short|contains no (?:valid )?triangles|triangle count(?: \d+)? exceeds limit \d+)|G-code contains no printable extrusion moves|DXF file contains no supported geometric entities|Local QA server rejected request \(HTTP \d{3}\)|Resource exceeds \d+ MiB limit|Chunk exceeds declared (?:document|companion|asset|resource) length|Part not found: [A-Za-z0-9_.-]{1,64}|Plate not found: \d+|Tab not found: [A-Za-z0-9_.-]{1,64}|Unknown target documentId: [A-Za-z0-9_.-]{1,64}|Invalid view preset: [A-Za-z0-9_-]{1,32}|Invalid shading mode: [A-Za-z0-9_-]{1,32}|Unsupported action: [A-Za-z0-9_-]{1,48}|Unsupported 3D format: [A-Za-z0-9_-]{1,24}|[A-Za-z0-9_-]{1,24} contains non-finite vertex coordinates)\.?$/,
  /^(?:(?:cutlist CSV|CSV|Bazis (?:script|XML|panel)|furniture model|panel (?:name|block name|material name|edge banding|note)|project name|script|XML(?: file)?|Cutlist (?:CSV|panel)|Panel (?:name|block name|material name|edge banding|note)|Project name|Furniture model) [A-Za-z0-9 ,.;:()/_+-]{1,160}|Disallowed Bazis property write: [A-Za-z0-9_$]{1,64}|Bazis-Mebelshchik binary archive \(\.b3d\/\.fr3d\/\.f3d\) is encrypted\.[A-Za-z0-9 ,./()+\-]{1,180})\.?$/,
  /^(?:Invalid (?:OFF file header|OFF element counts|OFF vertex line|X3D XML|USDA file header|Rhino 3DM \(\.3dm\) file)|Truncated OFF vertex section|OFF geometry exceeds triangle budget|Point cloud (?:exceeds vertex budget|contains no valid points)|X3D file contains no renderable geometry|(?:KMZ|AMF|USDZ) archive (?:exceeds (?:maximum entry count \(\d+\)|decompressed size budget)|contains no (?:COLLADA model|XML payload|USD scene))|binary USD \(\.usdc\/\.usdz\) requires CALIPER_ALLOW_BLENDER_CLI=1 with local Blender or ASCII \.usda\/\.glb export|Alembic \(\.abc\) requires CALIPER_ALLOW_BLENDER_CLI=1 with local Blender or \.glb\/\.fbx export|Rhino 3DM (?:decoding timed out|worker error|file contains no renderable meshes)|MagicaVoxel file contains no voxel chunks|BVH file contains no skeleton joints|(?:BLEND|ABC|BGCODE) files require Codex so the local Caliper server can convert them)\.?$/,
  /^(?:operation failed|file not found|file permission denied|path is not a regular file|could not open file safely|could not resolve file path|could not resolve document directory|could not open document directory root|could not inspect file|could not inspect file identity|could not read file|file size changed during inspection|file path must be non-empty and at most 4096 characters|authorized file was replaced by a symlink|authorized file is no longer accessible|authorized file failed regular-file or size (?:check|validation)|authorized file changed on disk; reload to read the updated version|companion file is not authorized|companion file budget exceeded|companion file failed validation|companion file changed during inspection|companion file changed or exceeded size limit while reading|could not inspect companion file(?: identity)?|session not found(?: or closed)?|invalid session token|session is closed|stale or missing presentationId|document not found(?: in session(?: for reload)?)?|closed tab is no longer available to reopen|viewer closed|file is not in Caliper recent files|file exceeds \d+ MiB(?: per-file)? limit|companion file exceeds \d+ MiB limit|at most \d+ files per workspace|workspace exceeds \d+ MiB total limit|unsupported 3D file extension: \.[A-Za-z0-9]{1,12}|unsupported 3D format: [a-z0-9-]{1,24})\.?$/,
];

function containsSensitiveLeak(msg: string): boolean {
  if (msg.includes('\n') || msg.includes('\r') || msg.includes('\0')) return true;
  return (
    RE_LEAK_URI.test(msg) ||
    RE_LEAK_WIN_PATH.test(msg) ||
    RE_LEAK_UNC.test(msg) ||
    RE_LEAK_POSIX_PATH.test(msg) ||
    RE_LEAK_TRAVERSAL.test(msg) ||
    RE_LEAK_BACKSLASH.test(msg) ||
    RE_LEAK_HASH64.test(msg) ||
    RE_LEAK_SYS_PREFIX.test(msg)
  );
}

function isApprovedPublicError(msg: string): boolean {
  return APPROVED_PUBLIC_PATTERNS.some((re) => re.test(msg));
}

function classifyFallbackPublicError(msg: string): string {
  const low = msg.toLowerCase();
  if (low.includes('not authorized') || low.includes('unauthorized') || low.includes('blocked')) {
    return 'Blocked unauthorized external resource.';
  }
  if (low.includes('no such file') || low.includes('enoent') || low.includes('file not found')) {
    return 'File not found.';
  }
  if (low.includes('permission denied') || low.includes('eacces') || low.includes('eperm')) {
    return 'Permission denied.';
  }
  if (low.includes('is a directory') || low.includes('eisdir') || low.includes('not a regular file')) {
    return 'Path is not a regular file.';
  }
  if (low.includes('exceed') || low.includes('budget') || low.includes('too large') || low.includes('limit')) {
    return 'Input exceeds safety limits.';
  }
  if (low.includes('timed out') || low.includes('timeout')) {
    return 'Operation timed out.';
  }
  if (low.includes('cancel') || low.includes('abort')) {
    return 'Operation cancelled.';
  }
  if (
    low.includes('invalid') || low.includes('corrupt') || low.includes('malformed') ||
    low.includes('truncat') || low.includes('parse') || low.includes('syntax') || low.includes('unsupported')
  ) {
    return 'Could not parse 3D file.';
  }
  return 'Operation failed.';
}

export function sanitizePublicError(raw: string): string {
  const msg = raw.trim();
  if (!msg) return 'Operation failed.';
  if (msg.length <= 512 && !containsSensitiveLeak(msg) && isApprovedPublicError(msg)) {
    return msg;
  }
  return classifyFallbackPublicError(msg);
}
