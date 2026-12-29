import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import type {
  AppTarget,
  DocumentDescriptor,
  ModelContextPayload,
  PendingHostAction,
  RecentFileEntry,
  SessionAuth,
} from '../types';
import {
  AnnotationImageUploadError,
  buildDraftModelContext,
  type AnnotationBatchPayload,
} from '../components/annotationContext';

const MAX_COMPANION_BYTES = 32 * 1024 * 1024;
const MAX_ASSET_BYTES = 32 * 1024 * 1024;
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
const MAX_EXPORT_BYTES = 16 * 1024 * 1024;

export interface HostBootstrap {
  session: SessionAuth | null;
  documents: DocumentDescriptor[];
  displayMode: 'inline' | 'fullscreen';
  canToggleDisplayMode: boolean;
  theme: 'light' | 'dark';
  entrypoint?: string;
  error?: string;
}

interface ChunkReply {
  dataBase64: string;
  offset: number;
  byteCount: number;
  nextOffset: number | null;
}

export function decodeBase64(b64: string): Uint8Array {
  const u8 = Uint8Array as unknown as { fromBase64?: (input: string) => Uint8Array };
  if (typeof u8.fromBase64 === 'function') return u8.fromBase64(b64);
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function encodeBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256FallbackHex(bytes: Uint8Array): string {
  const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000);
  const bitLenLo = (bytes.length * 8) >>> 0;
  const padLen = ((bytes.length + 9 + 63) & ~63);
  const buf = new Uint8Array(padLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(padLen - 8, bitLenHi, false);
  view.setUint32(padLen - 4, bitLenLo, false);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((x) => x.toString(16).padStart(8, '0')).join('');
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function') {
    const buf = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
    return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return sha256FallbackHex(bytes);
}

function resolveInitialTheme(candidate?: string): 'light' | 'dark' {
  if (candidate === 'light' || candidate === 'dark') return candidate;
  const param = new URLSearchParams(window.location.search).get('theme');
  if (param === 'light' || param === 'dark') return param;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export class CaliperBridge {
  private app: App | null = null;
  private devMode = false;
  private devToken = '';
  private devRpcId = 1;
  private session: SessionAuth | null = null;
  private knownDocsVersion: number | null = null;
  private closed = false;
  private hostDisplayMode: 'inline' | 'fullscreen' = 'inline';
  private hostAvailableModes?: string[];
  private sourceCache = new Map<string, Promise<Uint8Array>>();
  private assetCache = new Map<string, Promise<Uint8Array>>();
  private downloadUrls = new Set<string>();
  private themeListener?: (theme: 'light' | 'dark') => void;
  private displayModeListener?: (mode: 'inline' | 'fullscreen', canToggle: boolean) => void;
  private lastInlineHeight = 0;
  private onPageHideBound?: (ev: PageTransitionEvent) => void;
  private annotationBatches: AnnotationBatchPayload[] = [];
  private annotationPending = false;
  private lastContextSignature = '';
  private contextQueue: Promise<void> = Promise.resolve();
  private fileInputSeed: { name?: string; resourceUri?: string } | null = null;
  private recoveringSession = false;
  private docIdAlias = new Map<string, string>();

  public static isFatalSessionError(message: string): boolean {
    const low = message.toLowerCase();
    return low.includes('session not found')
      || low.includes('session is closed')
      || low.includes('stale or missing presentationid')
      || low.includes('invalid session token');
  }

  public isConnectedSession(): boolean {
    return this.session !== null && !this.closed;
  }

  public getSession(): SessionAuth | null {
    return this.session;
  }

  public canPublishModelContext(): boolean {
    return Boolean(this.app?.getHostCapabilities()?.updateModelContext);
  }

  public canPublishModelContextImage(): boolean {
    const cap = this.app?.getHostCapabilities()?.updateModelContext as { image?: boolean } | boolean | undefined;
    return Boolean(typeof cap === 'object' && cap?.image);
  }

  public getAnnotationDraftCount(): number {
    return this.annotationBatches.reduce((sum, b) => sum + b.itemCount, 0);
  }

  public ownsAnnotationContext(): boolean {
    return this.annotationPending || this.annotationBatches.length > 0;
  }

  public onThemeChange(fn: (theme: 'light' | 'dark') => void): void {
    this.themeListener = fn;
  }

  public onDisplayModeChange(fn: (mode: 'inline' | 'fullscreen', canToggle: boolean) => void): void {
    this.displayModeListener = fn;
  }

  private computeCanToggle(): boolean {
    const target = this.hostDisplayMode === 'inline' ? 'fullscreen' : 'inline';
    return !(target === 'inline' && Array.isArray(this.hostAvailableModes) && !this.hostAvailableModes.includes('inline'));
  }

  private applyHostContext(ctx?: ReturnType<App['getHostContext']>): void {
    if (!ctx) return;
    if (ctx.theme === 'light' || ctx.theme === 'dark') {
      applyDocumentTheme(ctx.theme);
      document.documentElement.dataset.theme = ctx.theme;
      this.themeListener?.(ctx.theme);
    }
    const bottom = ctx.safeAreaInsets?.bottom;
    if (typeof bottom === 'number' && Number.isFinite(bottom)) {
      document.documentElement.style.setProperty('--host-bottom', bottom + 'px');
    } else if (ctx.displayMode === 'inline' && this.hostDisplayMode === 'fullscreen') {
      document.documentElement.style.removeProperty('--host-bottom');
    }
    if (ctx.styles?.variables) {
      applyHostStyleVariables(ctx.styles.variables);
    }
    if (typeof ctx.styles?.css?.fonts === 'string' && ctx.styles.css.fonts.trim()) {
      applyHostFonts(ctx.styles.css.fonts);
    }
    if (ctx.displayMode === 'inline' || ctx.displayMode === 'fullscreen') {
      this.hostDisplayMode = ctx.displayMode;
    }
    if (Array.isArray(ctx.availableDisplayModes)) {
      this.hostAvailableModes = ctx.availableDisplayModes;
    }
    this.displayModeListener?.(this.hostDisplayMode, this.computeCanToggle());
  }

  public async connect(): Promise<HostBootstrap> {
    const params = new URLSearchParams(window.location.search);
    const initialTheme = resolveInitialTheme();
    document.documentElement.dataset.theme = initialTheme;

    if (params.get('dev') === '1') {
      this.devMode = true;
      this.devToken = params.get('token') || '';
      const files = params.getAll('file').filter(Boolean);
      const example = params.get('example');
      const modeParam = params.get('mode') === 'inline' ? 'inline' : 'fullscreen';
      this.hostDisplayMode = modeParam;
      this.hostAvailableModes = ['inline', 'fullscreen'];
      const res = files.length > 0
        ? await this.callTool('caliper.open_viewer', {
            file: files[0],
            additionalFiles: files.slice(1),
            displayMode: modeParam,
          })
        : example
          ? await this.callTool('caliper.open_viewer', { example, displayMode: modeParam })
          : await this.callTool('caliper.open_app', {});
      return this.parseBootstrapResult(res, initialTheme, modeParam, true);
    }

    if (window.parent === window) {
      this.hostDisplayMode = 'fullscreen';
      return {
        session: null,
        documents: [],
        displayMode: 'fullscreen',
        canToggleDisplayMode: false,
        theme: initialTheme,
      };
    }

    const app = new App({ name: 'caliper-workspace', version: '0.2.1' }, {}, { autoResize: false });
    this.app = app;

    app.onhostcontextchanged = (ctx) => this.applyHostContext(ctx);
    app.onteardown = async () => {
      await this.closeSession();
      return {};
    };
    this.onPageHideBound = (ev: PageTransitionEvent) => {
      if (!ev.persisted) void this.closeSession();
    };
    window.addEventListener('pagehide', this.onPageHideBound);

    let started = false;
    const toolResultPromise = new Promise<Record<string, unknown>>((resolve) => {
      app.ontoolresult = async (raw) => {
        if (started) return;
        let result = raw as unknown as Record<string, unknown>;
        const structured = (result.structuredContent || {}) as Record<string, unknown>;
        const meta = (result._meta || {}) as Record<string, unknown>;
        const fileInput = structured.fileInput as { name?: string; resourceUri?: string } | undefined;
        if (!meta.session && fileInput) {
          this.fileInputSeed = fileInput;
          try {
            result = (await app.callServerTool({
              name: 'caliper.open_file',
              arguments: { file: fileInput },
            })) as unknown as Record<string, unknown>;
          } catch (err) {
            result = {
              isError: true,
              content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
            };
          }
          const nextMeta = (result._meta || {}) as Record<string, unknown>;
          if (!nextMeta.session && !result.isError) {
            result = {
              isError: true,
              content: [{ type: 'text', text: `Codex did not share the path of ${fileInput.name || 'the selected file'}.` }],
            };
          }
        }
        started = true;
        resolve(result);
      };
    });

    await app.connect();
    const hostCtx = app.getHostContext();
    this.hostDisplayMode = hostCtx?.displayMode === 'fullscreen' ? 'fullscreen' : 'inline';
    this.applyHostContext(hostCtx);
    if (!started) {
      void app.sendSizeChanged({ height: 320 }).catch(() => {});
    }

    const firstResult = await toolResultPromise;
    const boot = this.parseBootstrapResult(
      firstResult,
      resolveInitialTheme(app.getHostContext()?.theme),
      this.hostDisplayMode,
      this.computeCanToggle(),
    );

    if (boot.session && !boot.error && !boot.entrypoint) {
      const structured = (firstResult.structuredContent || {}) as { requestedDisplayMode?: string; displayMode?: string };
      const requested = structured.requestedDisplayMode || structured.displayMode;
      if (
        (requested === 'fullscreen' || requested === 'inline') &&
        requested !== this.hostDisplayMode &&
        this.computeCanToggle()
      ) {
        try {
          const resolved = await this.requestDisplayMode(requested);
          boot.displayMode = resolved;
          boot.canToggleDisplayMode = this.computeCanToggle();
        } catch {
        }
      }
    }
    return boot;
  }

  private parseBootstrapResult(
    result: Record<string, unknown>,
    theme: 'light' | 'dark',
    hostDisplayMode: 'inline' | 'fullscreen',
    canToggleDisplayMode: boolean,
  ): HostBootstrap {
    if (result.isError) {
      const content = Array.isArray(result.content) ? result.content : [];
      const textItem = content.find((c) => typeof c === 'object' && c !== null && (c as { type?: string }).type === 'text') as { text?: string } | undefined;
      return {
        session: null,
        documents: [],
        displayMode: hostDisplayMode,
        canToggleDisplayMode,
        theme,
        error: textItem?.text || 'Could not open 3D workspace.',
      };
    }
    const meta = (result._meta || {}) as {
      session?: SessionAuth;
      documents?: DocumentDescriptor[];
      inlineBytes?: Record<string, string>;
    };
    const structured = (result.structuredContent || {}) as {
      documents?: DocumentDescriptor[];
      displayMode?: 'inline' | 'fullscreen';
      entrypoint?: string;
    };
    if (!meta.session || !meta.session.sessionId || !meta.session.token || !meta.session.presentationId) {
      return {
        session: null,
        documents: [],
        displayMode: hostDisplayMode,
        canToggleDisplayMode,
        theme,
        error: 'Caliper did not receive an authorized viewer session from the host.',
      };
    }
    this.session = meta.session;
    this.knownDocsVersion = typeof meta.session.docsVersion === 'number' ? meta.session.docsVersion : null;
    const docs = Array.isArray(meta.documents)
      ? meta.documents
      : (Array.isArray(structured.documents) ? structured.documents : []);
    if (meta.inlineBytes && typeof meta.inlineBytes === 'object') {
      for (const doc of docs) {
        const b64 = meta.inlineBytes[doc.id];
        if (typeof b64 === 'string' && b64.length > 0) {
          const targetBytes = typeof doc.streamByteCount === 'number' && doc.streamByteCount > 0 ? doc.streamByteCount : doc.byteCount;
          const targetSha = doc.streamSha256 || doc.sha256;
          const cacheKey = `${doc.id}:${targetSha || targetBytes}`;
          this.sourceCache.set(cacheKey, Promise.resolve(decodeBase64(b64)));
        }
      }
    }
    return {
      session: this.session,
      documents: docs,
      displayMode: hostDisplayMode,
      canToggleDisplayMode,
      theme,
      entrypoint: structured.entrypoint,
    };
  }

  public async callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.devMode) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.devToken) headers['X-Caliper-Dev-Token'] = this.devToken;
      const resp = await fetch('/api/mcp', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: this.devRpcId++,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
      if (!resp.ok) {
        throw new Error(`Local QA server rejected request (HTTP ${resp.status}).`);
      }
      const body = (await resp.json()) as { result?: Record<string, unknown>; error?: { message: string } };
      if (body.error) throw new Error(body.error.message);
      return body.result || {};
    }
    if (!this.app) throw new Error('MCP host is not connected.');
    return (await this.app.callServerTool({ name, arguments: args })) as unknown as Record<string, unknown>;
  }

  private async recoverFileSession(): Promise<boolean> {
    if (!this.app || !this.fileInputSeed || this.recoveringSession || this.closed) return false;
    this.recoveringSession = true;
    try {
      const res = (await this.app.callServerTool({
        name: 'caliper.open_file',
        arguments: { file: this.fileInputSeed },
      })) as unknown as Record<string, unknown>;
      if (res.isError) return false;
      const meta = (res._meta || {}) as {
        session?: SessionAuth;
        documents?: DocumentDescriptor[];
        inlineBytes?: Record<string, string>;
      };
      if (!meta.session?.sessionId || !meta.session.token || !meta.session.presentationId) return false;
      this.session = meta.session;
      this.knownDocsVersion = typeof meta.session.docsVersion === 'number' ? meta.session.docsVersion : null;
      const nextDoc = Array.isArray(meta.documents) ? meta.documents[0] : undefined;
      if (nextDoc) {
        this.docIdAlias.set('*', nextDoc.id);
        const b64 = meta.inlineBytes?.[nextDoc.id];
        if (typeof b64 === 'string' && b64.length > 0) {
          const targetBytes = typeof nextDoc.streamByteCount === 'number' && nextDoc.streamByteCount > 0 ? nextDoc.streamByteCount : nextDoc.byteCount;
          const targetSha = nextDoc.streamSha256 || nextDoc.sha256;
          this.sourceCache.set(`${nextDoc.id}:${targetSha || targetBytes}`, Promise.resolve(decodeBase64(b64)));
        }
      }
      return true;
    } catch {
      return false;
    } finally {
      this.recoveringSession = false;
    }
  }

  private async exchange(payload: Record<string, unknown>, allowRecover = true): Promise<Record<string, unknown>> {
    if (!this.session) throw new Error('No active Caliper session.');
    let effectivePayload = payload;
    const mappedDoc = this.docIdAlias.get('*');
    if (mappedDoc && typeof payload.documentId === 'string') {
      effectivePayload = { ...payload, documentId: mappedDoc };
    }
    const res = await this.callTool('caliper.viewer_exchange', {
      sessionId: this.session.sessionId,
      token: this.session.token,
      presentationId: this.session.presentationId,
      ...effectivePayload,
    });
    if (res.isError) {
      const content = Array.isArray(res.content) ? res.content : [];
      const msg = (content[0] as { text?: string } | undefined)?.text || 'Exchange request failed.';
      if (allowRecover && CaliperBridge.isFatalSessionError(msg) && await this.recoverFileSession()) {
        return this.exchange(payload, false);
      }
      throw new Error(msg);
    }
    const meta = (res._meta || {}) as { payload?: Record<string, unknown> };
    return meta.payload || {};
  }

  public evictDocumentCache(docId: string): void {
    const prefix = `${docId}:`;
    for (const k of this.sourceCache.keys()) {
      if (k.startsWith(prefix)) this.sourceCache.delete(k);
    }
  }

  public async readDocumentBytes(doc: DocumentDescriptor): Promise<Uint8Array> {
    if (doc.localBytes) return doc.localBytes;
    const targetBytes = typeof doc.streamByteCount === 'number' && doc.streamByteCount > 0 ? doc.streamByteCount : doc.byteCount;
    const targetSha = doc.streamSha256 || doc.sha256;
    if (targetBytes > MAX_SOURCE_BYTES) {
      throw new Error('Document exceeds 64 MiB limit.');
    }
    const cacheKey = `${doc.id}:${targetSha || targetBytes}`;
    const cached = this.sourceCache.get(cacheKey);
    if (cached) return cached;
    this.evictDocumentCache(doc.id);
    const task = this.streamChunks(
      (offset, chunkBytes) => this.exchange({ source: true, documentId: doc.id, offset, chunkBytes }),
      targetBytes,
      targetSha,
    ).catch((err) => {
      this.sourceCache.delete(cacheKey);
      throw err;
    });
    this.sourceCache.set(cacheKey, task);
    return task;
  }

  public async readCompanion(docId: string, relPath: string): Promise<Uint8Array> {
    return this.streamUnknownSizeChunks(
      (offset, chunkBytes) => this.exchange({ companion: relPath, documentId: docId, offset, chunkBytes }),
      MAX_COMPANION_BYTES,
    );
  }

  public evictAsset(assetPath: string): void {
    this.assetCache.delete(assetPath);
  }

  public async readAsset(assetPath: string, signal?: AbortSignal): Promise<Uint8Array> {
    if (signal?.aborted) throw new DOMException('Model load aborted.', 'AbortError');
    const cached = this.assetCache.get(assetPath);
    if (cached) return cached;
    const task = new Promise<Uint8Array>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.assetCache.get(assetPath) === task) this.assetCache.delete(assetPath);
        reject(err);
      };
      const onAbort = () => fail(new DOMException('Model load aborted.', 'AbortError'));
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => fail(new Error('Operation timed out.')), 30_000);
      this.streamUnknownSizeChunks(
        (offset, chunkBytes) => this.exchange({ asset: assetPath, offset, chunkBytes }),
        MAX_ASSET_BYTES,
        signal,
      ).then(
        (res) => { if (!settled) { settled = true; cleanup(); resolve(res); } },
        fail,
      );
    });
    this.assetCache.set(assetPath, task);
    return task;
  }

  private async writeChunkAt(
    fetchChunk: (offset: number, chunkBytes: number) => Promise<Record<string, unknown>>,
    offset: number,
    chunkBytes: number,
    out: Uint8Array,
    label: string,
  ): Promise<void> {
    if (this.closed) throw new Error('Workspace closed.');
    const part = (await fetchChunk(offset, chunkBytes)) as unknown as ChunkReply;
    const decoded = decodeBase64(part.dataBase64);
    if (offset + decoded.byteLength > out.byteLength) {
      throw new Error(`Chunk exceeds declared ${label} length.`);
    }
    out.set(decoded, offset);
  }

  private async streamChunks(
    fetchChunk: (offset: number, chunkBytes: number) => Promise<Record<string, unknown>>,
    byteCount: number,
    expectedSha256?: string,
  ): Promise<Uint8Array> {
    if (byteCount < 0 || byteCount > MAX_SOURCE_BYTES) {
      throw new Error('Invalid or oversized document length.');
    }
    const chunkBytes = 512 * 1024;
    const totalChunks = Math.max(1, Math.ceil(byteCount / chunkBytes));
    const out = new Uint8Array(byteCount);
    let nextIdx = 0;
    const workers = Math.min(totalChunks, 6);
    await Promise.all(Array.from({ length: workers }, async () => {
      while (nextIdx < totalChunks) {
        const idx = nextIdx++;
        await this.writeChunkAt(fetchChunk, idx * chunkBytes, chunkBytes, out, 'document');
      }
    }));
    if (expectedSha256) {
      const actual = await sha256Hex(out);
      if (actual !== expectedSha256) {
        throw new Error('Document integrity verification failed.');
      }
    }
    return out;
  }

  private async streamUnknownSizeChunks(
    fetchChunk: (offset: number, chunkBytes: number) => Promise<Record<string, unknown>>,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    if (signal?.aborted) throw new DOMException('Model load aborted.', 'AbortError');
    const chunkBytes = 512 * 1024;
    const first = (await fetchChunk(0, chunkBytes)) as unknown as ChunkReply;
    if (signal?.aborted) throw new DOMException('Model load aborted.', 'AbortError');
    const firstBytes = decodeBase64(first.dataBase64);
    if (first.byteCount < 0 || first.byteCount > maxBytes || firstBytes.byteLength > maxBytes) {
      throw new Error(`Resource exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
    }
    if (first.nextOffset == null || first.byteCount <= firstBytes.length) {
      return firstBytes;
    }
    const out = new Uint8Array(first.byteCount);
    out.set(firstBytes, 0);
    const offsets: number[] = [];
    for (let off = first.nextOffset; off < first.byteCount; off += chunkBytes) {
      offsets.push(off);
    }
    let idx = 0;
    const workers = Math.min(offsets.length, 6);
    await Promise.all(Array.from({ length: workers }, async () => {
      while (idx < offsets.length) {
        if (signal?.aborted) throw new DOMException('Model load aborted.', 'AbortError');
        const off = offsets[idx++];
        await this.writeChunkAt(fetchChunk, off, chunkBytes, out, 'resource');
      }
    }));
    return out;
  }

  public async reloadDocument(documentId: string): Promise<DocumentDescriptor> {
    this.evictDocumentCache(documentId);
    const reply = await this.exchange({ reload: true, documentId });
    const doc = reply.document as DocumentDescriptor;
    if (!doc) throw new Error('Reload did not return updated document.');
    return doc;
  }

  public acknowledgeDocsVersion(version: number | undefined): void {
    if (typeof version === 'number' && (this.knownDocsVersion === null || version >= this.knownDocsVersion)) {
      this.knownDocsVersion = version;
    }
  }

  public canApplyDocsVersion(version: number | undefined, allowEqual: boolean): boolean {
    if (typeof version !== 'number' || this.knownDocsVersion === null) return true;
    return allowEqual ? version >= this.knownDocsVersion : version > this.knownDocsVersion;
  }

  public async syncTabs(
    tabSync: { order?: string[]; closeIds?: string[]; reopenId?: string },
  ): Promise<{ documents: DocumentDescriptor[] | null; docsVersion?: number }> {
    if (!this.session || this.closed) return { documents: null };
    const reply = await this.exchange({ tabSync });
    return {
      documents: Array.isArray(reply.documents) ? (reply.documents as DocumentDescriptor[]) : null,
      docsVersion: typeof reply.docsVersion === 'number' ? reply.docsVersion : undefined,
    };
  }

  public async sendState(
    state: Record<string, unknown>,
    completed?: { actionId: string; result?: Record<string, unknown>; error?: string },
    forceDocs = false,
  ): Promise<{ closed?: boolean; documents?: DocumentDescriptor[]; docsVersion?: number; actions?: PendingHostAction[] }> {
    if (!this.session || this.closed) return {};
    const reply = await this.exchange({
      state,
      ...(completed ? { completed } : {}),
      ...(!forceDocs && this.knownDocsVersion !== null ? { knownDocsVersion: this.knownDocsVersion } : {}),
    });
    if (reply.closed) this.closed = true;
    return {
      closed: Boolean(reply.closed),
      documents: Array.isArray(reply.documents) ? (reply.documents as DocumentDescriptor[]) : undefined,
      docsVersion: typeof reply.docsVersion === 'number' ? reply.docsVersion : undefined,
      actions: Array.isArray(reply.actions) ? (reply.actions as PendingHostAction[]) : undefined,
    };
  }

  public async listRecentFiles(): Promise<RecentFileEntry[]> {
    if (!this.session || this.closed) return [];
    try {
      const res = await this.callTool('caliper.recent_files', {
        sessionId: this.session.sessionId,
        token: this.session.token,
        presentationId: this.session.presentationId,
      });
      if (res.isError) return [];
      const meta = (res._meta || {}) as { payload?: { files?: RecentFileEntry[] } };
      return Array.isArray(meta.payload?.files) ? meta.payload!.files! : [];
    } catch {
      return [];
    }
  }

  public async openRecentOrExample(opts: { path?: string; example?: 'calibration-cube' | 'dovetail-assembly' }): Promise<{ documents: DocumentDescriptor[]; added: DocumentDescriptor[] }> {
    if (!this.session) throw new Error('Session is not initialized.');
    const res = await this.callTool('caliper.open_recent', {
      sessionId: this.session.sessionId,
      token: this.session.token,
      presentationId: this.session.presentationId,
      ...opts,
    });
    if (res.isError) {
      const msg = ((res.content as Array<{ text?: string }>)?.[0]?.text) || 'Could not open file.';
      throw new Error(msg);
    }
    const meta = (res._meta || {}) as { payload?: { documents?: DocumentDescriptor[]; added?: DocumentDescriptor[] } };
    return {
      documents: Array.isArray(meta.payload?.documents) ? meta.payload!.documents! : [],
      added: Array.isArray(meta.payload?.added) ? meta.payload!.added! : [],
    };
  }

  public async listOpenWithApps(documentId: string): Promise<{ supported: boolean; targets: AppTarget[] }> {
    if (!this.session) return { supported: false, targets: [] };
    try {
      const reply = await this.exchange({ fileAction: { type: 'list_apps', documentId } });
      return {
        supported: Boolean(reply.supported),
        targets: Array.isArray(reply.targets) ? (reply.targets as AppTarget[]) : [],
      };
    } catch {
      return { supported: false, targets: [] };
    }
  }

  public async loadAppIcon(documentId: string, targetId: string): Promise<string | null> {
    if (!this.session) return null;
    try {
      const reply = await this.exchange({ fileAction: { type: 'app_icon', documentId, targetId } });
      return typeof reply.iconUrl === 'string' ? reply.iconUrl : null;
    } catch {
      return null;
    }
  }

  public async runFileAction(documentId: string, type: 'reveal' | 'open_default' | 'open_with', targetId?: string): Promise<void> {
    await this.exchange({ fileAction: { type, documentId, ...(targetId ? { targetId } : {}) } });
  }

  public async requestDisplayMode(mode: 'inline' | 'fullscreen'): Promise<'inline' | 'fullscreen'> {
    if (this.devMode) {
      this.applyHostContext({ displayMode: mode });
      return mode;
    }
    if (!this.app) return mode;
    const res = await this.app.requestDisplayMode({ mode });
    const resolved = res.mode === 'inline' ? 'inline' : 'fullscreen';
    this.applyHostContext({ displayMode: resolved });
    return resolved;
  }

  public sendInlineHeight(height: number): void {
    if (!this.app || this.hostDisplayMode !== 'inline' || height === this.lastInlineHeight) return;
    this.lastInlineHeight = height;
    void this.app.sendSizeChanged({ height }).catch(() => { this.lastInlineHeight = 0; });
  }

  public async publishModelContext(payload: string | ModelContextPayload): Promise<void> {
    if (!this.app || !this.app.getHostCapabilities()?.updateModelContext) {
      throw new Error('Host does not support sharing context to chat.');
    }
    const resolved: ModelContextPayload = typeof payload === 'string'
      ? { content: [{ type: 'text', text: payload, annotations: { audience: ['assistant'] } }] }
      : payload;
    await this.app.updateModelContext(resolved as Parameters<App['updateModelContext']>[0]);
  }

  public syncSelectionContext(payload: ModelContextPayload | null): void {
    if (!this.app || !this.app.getHostCapabilities()?.updateModelContext) return;
    if (this.ownsAnnotationContext() || this.closed) return;
    const next: ModelContextPayload = payload ?? { content: [] };
    const sig = JSON.stringify(next);
    if (sig === this.lastContextSignature) return;
    const run = this.contextQueue.then(async () => {
      if (this.closed || this.ownsAnnotationContext()) return;
      await this.app!.updateModelContext(next as Parameters<App['updateModelContext']>[0]);
      if (this.closed) {
        await this.app!.updateModelContext({ content: [] }).catch(() => {});
        return;
      }
      this.lastContextSignature = sig;
    }).catch(() => {});
    this.contextQueue = run;
  }

  public async addAnnotationBatch(batch: AnnotationBatchPayload): Promise<number> {
    if (this.annotationPending) {
      throw new Error('The draft is being updated. Try again shortly.');
    }
    if (this.closed) {
      throw new Error('The workspace is closed.');
    }
    const cap = this.app?.getHostCapabilities()?.updateModelContext as { image?: boolean } | boolean | undefined;
    if (!this.app || !cap) {
      throw new Error('This chat cannot attach annotations. Your comments are saved.');
    }
    if (batch.image && !(typeof cap === 'object' && cap.image)) {
      throw new AnnotationImageUploadError();
    }
    this.annotationPending = true;
    try {
      await this.contextQueue;
      if (this.closed) throw new Error('The workspace is closed.');
      const nextBatches = [...this.annotationBatches, batch];
      const payload = buildDraftModelContext(nextBatches);
      try {
        const res = await this.app.updateModelContext(payload as Parameters<App['updateModelContext']>[0]) as { isError?: boolean } | undefined;
        if (res?.isError) {
          throw new Error('The chat could not update the draft. Your comments are saved.');
        }
      } catch (err) {
        if (batch.image) throw new AnnotationImageUploadError(err);
        throw err;
      }
      this.annotationBatches = nextBatches;
      this.lastContextSignature = JSON.stringify(payload);
      return this.getAnnotationDraftCount();
    } finally {
      this.annotationPending = false;
    }
  }

  public async clearAnnotationDraft(): Promise<void> {
    if (this.annotationPending) {
      throw new Error('The draft is being updated. Try again shortly.');
    }
    if (!this.app || !this.app.getHostCapabilities()?.updateModelContext) {
      this.annotationBatches = [];
      return;
    }
    this.annotationPending = true;
    try {
      await this.contextQueue;
      await this.app.updateModelContext({ content: [] });
      this.annotationBatches = [];
      this.lastContextSignature = JSON.stringify({ content: [] });
    } finally {
      this.annotationPending = false;
    }
  }

  public async downloadArtifact(fileName: string, mimeType: string, bytes: Uint8Array): Promise<'host' | 'browser'> {
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_EXPORT_BYTES) {
      throw new Error('Export artifact is empty or exceeds the 16 MiB limit.');
    }
    const safeName = String(fileName || 'caliper-export').replace(/[^a-zA-Z0-9._-]/gu, '_').slice(0, 100) || 'caliper-export';
    if (this.app && this.app.getHostCapabilities()?.downloadFile) {
      const res = await this.app.downloadFile({
        contents: [{
          type: 'resource',
          resource: {
            uri: `file:///${safeName}`,
            mimeType,
            blob: encodeBase64(bytes),
          },
        }],
      });
      if (res.isError) {
        throw new Error('Host denied or cancelled file export.');
      }
      return 'host';
    }
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mimeType }));
    this.downloadUrls.add(url);
    const a = document.createElement('a');
    a.href = url;
    a.download = safeName;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => {
      if (this.downloadUrls.delete(url)) URL.revokeObjectURL(url);
    }, 60_000);
    return 'browser';
  }

  public async closeSession(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.sourceCache.clear();
    this.assetCache.clear();
    for (const url of this.downloadUrls) URL.revokeObjectURL(url);
    this.downloadUrls.clear();
    if (this.onPageHideBound) {
      window.removeEventListener('pagehide', this.onPageHideBound);
      this.onPageHideBound = undefined;
    }
    this.annotationBatches = [];
    if (this.app && this.app.getHostCapabilities()?.updateModelContext) {
      await this.app.updateModelContext({ content: [] }).catch(() => {});
    }
    if (this.session && (this.app || this.devMode)) {
      await this.exchange({ close: true }).catch(() => {});
    }
  }

  public dispose(): void {
    void this.closeSession();
  }
}
