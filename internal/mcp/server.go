package mcp

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/SergeiNikolenko/Caliper/internal/formats"
	"github.com/SergeiNikolenko/Caliper/internal/macos"
	"github.com/SergeiNikolenko/Caliper/internal/session"
)

const (
	ServerName        = "caliper"
	ServerTitle       = "Caliper"
	ServerVersion     = "0.1.4"
	WorkspaceURI      = "ui://caliper/workspace-v1.html"
	ResourceMimeType  = "text/html;profile=mcp-app"
	maxStdioLineBytes = 16 << 20
)

var bundledExamples = map[string]string{
	"calibration-cube":  "calibration-cube.stl",
	"dovetail-assembly": "dovetail-assembly.3mf",
}

type Request struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type Response struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  any             `json:"result,omitempty"`
	Error   *RPCError       `json:"error,omitempty"`
}

type RPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type Server struct {
	manager       *session.Manager
	macBridge     *macos.Bridge
	assetsDir     string
	iconURI       string
	workspaceHTML string
}

func NewServer(assetsDir, recentPath string, macBridge *macos.Bridge) *Server {
	if macBridge == nil {
		macBridge = macos.NewBridge()
	}
	iconURI := ""
	if svg, err := os.ReadFile(filepath.Join(assetsDir, "composer-icon.svg")); err == nil && len(svg) > 0 {
		iconURI = "data:image/svg+xml;base64," + base64.StdEncoding.EncodeToString(svg)
	}
	workspaceHTML := ""
	if html, err := os.ReadFile(filepath.Join(assetsDir, "workspace.html")); err == nil && len(html) > 0 {
		workspaceHTML = string(html)
	}
	return &Server{
		manager:       session.NewManager(assetsDir, recentPath),
		macBridge:     macBridge,
		assetsDir:     assetsDir,
		iconURI:       iconURI,
		workspaceHTML: workspaceHTML,
	}
}

func (s *Server) AssetsDir() string { return s.manager.EffectiveAssetsDir() }

func (s *Server) WorkspaceHTML() string { return s.workspaceHTML }

func (s *Server) Close() {
	if s.manager != nil {
		s.manager.Close()
	}
}

func (s *Server) icons() []map[string]any {
	if s.iconURI == "" {
		return nil
	}
	return []map[string]any{{
		"src":      s.iconURI,
		"mimeType": "image/svg+xml",
		"sizes":    []string{"any"},
	}}
}

func marshalResponseBytes(resp *Response) []byte {
	data, err := json.Marshal(resp)
	if err != nil {
		fallback := &Response{
			JSONRPC: "2.0",
			ID:      resp.ID,
			Error: &RPCError{
				Code:    -32603,
				Message: fmt.Sprintf("response serialization failed: %v", err),
			},
		}
		data, err = json.Marshal(fallback)
		if err != nil {
			data = []byte(`{"jsonrpc":"2.0","error":{"code":-32603,"message":"response serialization failed"}}`)
		}
	}
	return append(data, '\n')
}

func (s *Server) ServeStdio(ctx context.Context, r io.Reader, w io.Writer) error {

	serveCtx, serveCancel := context.WithCancel(ctx)
	defer serveCancel()

	var writeMu sync.Mutex
	var wg sync.WaitGroup

	writeResp := func(resp *Response) {
		if resp == nil {
			return
		}
		data := marshalResponseBytes(resp)
		writeMu.Lock()
		_, werr := w.Write(data)
		writeMu.Unlock()
		if werr != nil {
			serveCancel()
		}
	}

	type scanItem struct {
		line string
		err  error
		eof  bool
	}
	lines := make(chan scanItem)
	go func() {
		defer close(lines)
		scanner := bufio.NewScanner(r)
		scanner.Buffer(make([]byte, 64*1024), maxStdioLineBytes)
		for scanner.Scan() {
			select {
			case lines <- scanItem{line: scanner.Text()}:
			case <-serveCtx.Done():
				return
			}
		}
		if err := scanner.Err(); err != nil {
			select {
			case lines <- scanItem{err: err}:
			case <-serveCtx.Done():
			}
			return
		}
		select {
		case lines <- scanItem{eof: true}:
		case <-serveCtx.Done():
		}
	}()

	var scanErr error
	cancelled := false
loop:
	for {
		select {
		case <-serveCtx.Done():
			cancelled = true
			break loop
		case item, ok := <-lines:
			if !ok || item.eof {
				break loop
			}
			if item.err != nil {
				scanErr = item.err
				break loop
			}
			line := strings.TrimSpace(item.line)
			if line == "" {
				continue
			}
			var req Request
			if err := json.Unmarshal([]byte(line), &req); err != nil {
				writeResp(&Response{
					JSONRPC: "2.0",
					Error:   &RPCError{Code: -32700, Message: "parse error"},
				})
				continue
			}
			if len(req.ID) == 0 || string(req.ID) == "null" {
				continue
			}
			wg.Add(1)
			go func(rq Request) {
				defer wg.Done()
				defer func() {
					if rec := recover(); rec != nil {
						writeResp(&Response{
							JSONRPC: "2.0",
							ID:      rq.ID,
							Error:   &RPCError{Code: -32603, Message: "operation failed"},
						})
					}
				}()
				writeResp(s.HandleRequest(serveCtx, rq))
			}(req)
		}
	}

	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()

	if cancelled {
		serveCancel()
		select {
		case <-done:
		case <-time.After(1 * time.Second):
		}
		return nil
	}

	select {
	case <-done:
		return scanErr
	case <-ctx.Done():
		serveCancel()
		select {
		case <-done:
		case <-time.After(500 * time.Millisecond):
		}
		return nil
	case <-time.After(2 * time.Second):
		serveCancel()
		select {
		case <-done:
		case <-time.After(500 * time.Millisecond):
		}
		return scanErr
	}
}

func (s *Server) HandleRequest(ctx context.Context, req Request) *Response {
	resp := &Response{JSONRPC: "2.0", ID: req.ID}
	switch req.Method {
	case "initialize":
		resp.Result = s.handleInitialize(req.Params)
	case "ping":
		resp.Result = map[string]any{}
	case "tools/list":
		resp.Result = map[string]any{"tools": s.toolDefinitions()}
	case "resources/list":
		resp.Result = map[string]any{"resources": s.resourceDefinitions()}
	case "resources/templates/list":
		resp.Result = map[string]any{"resourceTemplates": []any{}}
	case "resources/read":
		res, err := s.handleResourceRead(req.Params)
		if err != nil {
			resp.Error = &RPCError{Code: -32602, Message: err.Error()}
		} else {
			resp.Result = res
		}
	case "tools/call":
		res, rpcErr := s.handleToolCall(ctx, req.Params)
		if rpcErr != nil {
			resp.Error = rpcErr
		} else {
			resp.Result = res
		}
	default:
		resp.Error = &RPCError{Code: -32601, Message: fmt.Sprintf("method not found: %s", req.Method)}
	}
	return resp
}

func (s *Server) handleInitialize(raw json.RawMessage) map[string]any {
	var params struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	_ = json.Unmarshal(raw, &params)
	proto := params.ProtocolVersion
	if proto == "" {
		proto = "2025-11-25"
	}
	serverInfo := map[string]any{
		"name":    ServerName,
		"title":   ServerTitle,
		"version": ServerVersion,
	}
	if icons := s.icons(); icons != nil {
		serverInfo["icons"] = icons
	}
	return map[string]any{
		"protocolVersion": proto,
		"capabilities": map[string]any{
			"tools":     map[string]any{"listChanged": true},
			"resources": map[string]any{"listChanged": true},
		},
		"serverInfo":   serverInfo,
		"instructions": "Use Caliper for local 3D, CAD, Blender, USD, 3D-printing, scan, voxel, and furniture models (.blend, .stl, .3mf, .amf, .gcode, .bgcode, .obj, .glb, .gltf, .vrm, .usdz, .usd, .usda, .usdc, .abc, .ply, .step, .stp, .iges, .igs, .brep, .3dm, .dxf, .dae, .kmz, .wrl, .x3d, .fbx, .3ds, .lwo, .off, .vtk, .vox, .pcd, .pts, .bvh, and Bazis-Mebelshchik .js/.bscript/.xml/.bxml/.csv). In Codex Desktop, prefer opening workspace files as native Codex system tabs via open_in_codex (one file per system tab, using Caliper file entrypoint with zero duplicate tab bars). Use caliper.open_viewer when programmatic observation/control/capture (caliper.observe_viewer, caliper.control_viewer), bundled examples, or side-by-side two-model comparison is needed. Binary geometry streams privately to the UI outside model context.",
	}
}

func (s *Server) resourceDefinitions() []map[string]any {
	return []map[string]any{{
		"uri":         WorkspaceURI,
		"name":        "caliper-workspace",
		"title":       "Caliper",
		"description": "Interactive local 3D, CAD, Blender, USD, 3D-printing, scan, voxel, and Bazis furniture viewer workspace.",
		"mimeType":    ResourceMimeType,
	}}
}

func (s *Server) handleResourceRead(raw json.RawMessage) (map[string]any, error) {
	var params struct {
		URI string `json:"uri"`
	}
	if err := json.Unmarshal(raw, &params); err != nil || params.URI != WorkspaceURI {
		return nil, errors.New("unknown resource URI")
	}
	htmlText := s.workspaceHTML
	if htmlText == "" {
		htmlPath := filepath.Join(s.assetsDir, "workspace.html")
		data, err := os.ReadFile(htmlPath)
		if err != nil {
			return nil, errors.New("workspace bundle not found")
		}
		htmlText = string(data)
	}
	return map[string]any{
		"contents": []map[string]any{{
			"uri":      WorkspaceURI,
			"mimeType": ResourceMimeType,
			"text":     htmlText,
			"_meta": map[string]any{
				"ui": map[string]any{
					"csp": map[string]any{
						"connectDomains":  []string{"blob:"},
						"resourceDomains": []string{"blob:", "data:"},
						"frameDomains":    []string{"blob:"},
					},
					"permissions": map[string]any{
						"clipboardWrite": map[string]any{},
					},
					"prefersBorder": false,
				},
				"openai/ui": map[string]any{
					"availableDisplayModes": []string{"inline", "fullscreen"},
					"preferredDisplayMode":  "fullscreen",
				},
			},
		}},
	}, nil
}

func (s *Server) toolDefinitions() []map[string]any {
	baseAnn := map[string]any{"destructiveHint": false, "openWorldHint": false, "readOnlyHint": false, "idempotentHint": false}
	readAnn := map[string]any{"destructiveHint": false, "openWorldHint": false, "readOnlyHint": true, "idempotentHint": true}
	icons := s.icons()

	withIcons := func(def map[string]any) map[string]any {
		if icons != nil {
			def["icons"] = icons
		}
		return def
	}

	return []map[string]any{
		withIcons(map[string]any{
			"name":        "caliper.open_viewer",
			"title":       "Caliper",
			"description": "Open one or more local 3D, CAD, Blender, USD, 3D-printing, scan, voxel, or Bazis-Mebelshchik furniture files (.blend, .stl, .3mf, .amf, .gcode, .bgcode, .obj, .glb, .gltf, .vrm, .usdz, .usd, .usda, .usdc, .abc, .ply, .step, .stp, .iges, .igs, .brep, .3dm, .dxf, .dae, .kmz, .wrl, .x3d, .fbx, .3ds, .lwo, .off, .vtk, .vox, .pcd, .pts, .bvh, .js/.bscript, .xml/.bxml, .csv) or a bundled example (calibration-cube, dovetail-assembly) in the Caliper side pane inside Codex. Returns geometry metrics, manifold checks, 3D-print bed/material/layer/filament consumption metadata, and furniture materials/edge-banding/cutlist summaries while streaming binary meshes privately to the UI.",
			"annotations": baseAnn,
			"_meta": map[string]any{
				"ui":             map[string]any{"resourceUri": WorkspaceURI},
				"ui/resourceUri": WorkspaceURI,
			},
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"file":            map[string]any{"type": "string", "minLength": 1, "description": "Absolute local path to a 3D file."},
					"additionalFiles": map[string]any{"type": "array", "maxItems": 15, "items": map[string]any{"type": "string", "minLength": 1}, "description": "Optional additional 3D files to open as sibling tabs."},
					"example":         map[string]any{"type": "string", "enum": []string{"calibration-cube", "dovetail-assembly"}, "description": "Bundled sample 3D model when no local file is provided."},
					"displayMode":     map[string]any{"type": "string", "enum": []string{"inline", "fullscreen"}, "description": "Defaults to fullscreen (side pane)."},
					"openRequestId":   map[string]any{"type": "string", "description": "Optional UUID v4 for idempotent retries."},
				},
			},
		}),
		withIcons(map[string]any{
			"name":        "caliper.open_file",
			"title":       "Caliper",
			"description": "Codex file viewer entrypoint for 3D models. Models should call caliper.open_viewer instead.",
			"annotations": baseAnn,
			"_meta": map[string]any{
				"ui":             map[string]any{"resourceUri": WorkspaceURI, "visibility": []string{"app"}},
				"ui/resourceUri": WorkspaceURI,
				"openai/ui": map[string]any{
					"entrypoints": []map[string]any{{
						"type":       "file",
						"extensions": formats.FileEntrypointExtensions,
					}},
				},
			},
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"file": map[string]any{
						"type": "object",
						"properties": map[string]any{
							"name":        map[string]any{"type": "string", "minLength": 1},
							"resourceUri": map[string]any{"type": "string", "minLength": 1},
						},
						"required": []string{"name", "resourceUri"},
					},
				},
				"required": []string{"file"},
			},
		}),
		withIcons(map[string]any{
			"name":        "caliper.open_tab",
			"title":       "3D Workspace",
			"description": "Codex thread tab entrypoint that opens an empty Caliper 3D workspace.",
			"annotations": baseAnn,
			"_meta": map[string]any{
				"ui":             map[string]any{"resourceUri": WorkspaceURI, "visibility": []string{"app"}},
				"ui/resourceUri": WorkspaceURI,
				"openai/ui":      map[string]any{"entrypoints": []map[string]any{{"type": "thread"}}},
			},
			"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
		}),
		withIcons(map[string]any{
			"name":        "caliper.open_app",
			"title":       "Caliper",
			"description": "Codex sidebar app entrypoint that opens Caliper.",
			"annotations": baseAnn,
			"_meta": map[string]any{
				"ui":             map[string]any{"resourceUri": WorkspaceURI, "visibility": []string{"app"}},
				"ui/resourceUri": WorkspaceURI,
				"openai/ui":      map[string]any{"entrypoints": []map[string]any{{"type": "global"}}},
			},
			"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
		}),
		{
			"name":        "caliper.observe_viewer",
			"title":       "Observe Caliper Viewer",
			"description": "Read live mounted status, active tab, geometry counts, camera, clipping planes, shading mode, and measurements for a Caliper session.",
			"annotations": readAnn,
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"sessionId": map[string]any{"type": "string", "minLength": 1},
				},
				"required": []string{"sessionId"},
			},
		},
		{
			"name":        "caliper.control_viewer",
			"title":       "Control Caliper Viewer",
			"description": "Control a mounted Caliper 3D workspace: open_files, replace_file, reload_file, activate_tab, close_tab, close_other_tabs, close_all_tabs, move_tab, set_display_mode, set_view_preset, set_camera, reset_camera, fit_view, set_projection, set_shading, set_overlays, set_section, set_explode, set_part_visibility, select_part, set_plate, set_view_mode, set_layer, set_gcode_options, or capture_scene (explicitly returns a PNG image to the conversation).",
			"annotations": baseAnn,
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"sessionId": map[string]any{"type": "string", "minLength": 1},
					"waitMs":    map[string]any{"type": "integer", "minimum": 0, "maximum": 30000},
					"action": map[string]any{
						"type": "object",
						"properties": map[string]any{
							"type": map[string]any{
								"type": "string",
								"enum": []string{
									"open_files", "replace_file", "reload_file", "activate_tab", "close_tab",
									"close_other_tabs", "close_all_tabs", "move_tab", "set_display_mode",
									"set_view_preset", "set_camera", "reset_camera", "fit_view",
									"set_projection", "set_shading", "set_overlays", "set_section",
									"set_explode", "set_part_visibility", "select_part", "set_plate", "set_view_mode", "set_layer", "set_gcode_options", "capture_scene",
								},
							},
						},
						"required":             []string{"type"},
						"additionalProperties": true,
					},
				},
				"required": []string{"sessionId", "action"},
			},
		},
		{
			"name":        "caliper.viewer_exchange",
			"title":       "Exchange Caliper State",
			"description": "Private app transport for chunked binary models, companion textures/materials, lazy WASM assets, hot reload, tab synchronization, heartbeats, action acknowledgements, and macOS file actions.",
			"annotations": baseAnn,
			"_meta":       map[string]any{"ui": map[string]any{"visibility": []string{"app"}}},
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"sessionId":      map[string]any{"type": "string"},
					"token":          map[string]any{"type": "string"},
					"presentationId": map[string]any{"type": "string"},
					"close":          map[string]any{"type": "boolean"},
					"source":         map[string]any{"type": "boolean"},
					"companion":      map[string]any{"type": "string"},
					"asset":          map[string]any{"type": "string"},
					"reload":         map[string]any{"type": "boolean"},
					"documentId":     map[string]any{"type": "string"},
					"offset":         map[string]any{"type": "integer", "minimum": 0},
					"chunkBytes":     map[string]any{"type": "integer", "minimum": 65536, "maximum": 1048576},
					"state":          map[string]any{"type": "object"},
					"completed":      map[string]any{"type": "object"},
					"tabSync":        map[string]any{"type": "object"},
					"fileAction":     map[string]any{"type": "object"},
				},
				"required": []string{"sessionId", "token", "presentationId"},
			},
		},
		{
			"name":        "caliper.recent_files",
			"title":       "Recent 3D Files",
			"description": "Private start-page transport returning recently opened local 3D models for an active Caliper session.",
			"annotations": readAnn,
			"_meta":       map[string]any{"ui": map[string]any{"visibility": []string{"app"}}},
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"sessionId":      map[string]any{"type": "string"},
					"token":          map[string]any{"type": "string"},
					"presentationId": map[string]any{"type": "string"},
				},
				"required": []string{"sessionId", "token", "presentationId"},
			},
		},
		{
			"name":        "caliper.open_recent",
			"title":       "Open Recent or Example 3D File",
			"description": "Private start-page transport that authorizes and adds a recorded recent file or bundled example into the active session.",
			"annotations": baseAnn,
			"_meta":       map[string]any{"ui": map[string]any{"visibility": []string{"app"}}},
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"sessionId":      map[string]any{"type": "string"},
					"token":          map[string]any{"type": "string"},
					"presentationId": map[string]any{"type": "string"},
					"path":           map[string]any{"type": "string"},
					"example":        map[string]any{"type": "string", "enum": []string{"calibration-cube", "dovetail-assembly"}},
				},
				"required": []string{"sessionId", "token", "presentationId"},
			},
		},
	}
}

func toolError(msg string) map[string]any {
	return map[string]any{
		"isError": true,
		"content": []map[string]any{{"type": "text", "text": session.SanitizePublicError(msg)}},
	}
}

func (s *Server) openToolResult(res *session.OpenResult) map[string]any {
	public := map[string]any{
		"sessionId":            res.SessionID,
		"reused":               res.Reused,
		"displayMode":          res.DisplayMode,
		"requestedDisplayMode": res.DisplayMode,
		"documents":            res.PublicDocuments,
	}
	if res.Entrypoint != "" {
		public["entrypoint"] = res.Entrypoint
	}
	summaryJSON, err := json.Marshal(public)
	if err != nil {
		return toolError(fmt.Sprintf("could not encode viewer summary: %v", err))
	}
	meta := map[string]any{
		"session": map[string]any{
			"sessionId":      res.SessionID,
			"token":          res.Token,
			"presentationId": res.PresentationID,
			"docsVersion":    res.DocsVersion,
		},
		"documents": res.Documents,
	}
	if len(res.InlineBytes) > 0 {
		meta["inlineBytes"] = res.InlineBytes
	}
	return map[string]any{
		"content": []map[string]any{{
			"type":        "text",
			"text":        string(summaryJSON),
			"annotations": map[string]any{"audience": []string{"assistant"}},
		}},
		"structuredContent": public,
		"_meta":             meta,
	}
}

func (s *Server) handleToolCall(ctx context.Context, raw json.RawMessage) (map[string]any, *RPCError) {
	var params struct {
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
		Meta      map[string]any  `json:"_meta"`
	}
	if err := json.Unmarshal(raw, &params); err != nil {
		return nil, &RPCError{Code: -32602, Message: "invalid tools/call params"}
	}

	switch params.Name {
	case "caliper.open_viewer":
		var args struct {
			File            string   `json:"file"`
			AdditionalFiles []string `json:"additionalFiles"`
			Example         string   `json:"example"`
			DisplayMode     string   `json:"displayMode"`
			OpenRequestID   string   `json:"openRequestId"`
		}
		if err := json.Unmarshal(params.Arguments, &args); err != nil {
			return toolError("invalid open_viewer arguments"), nil
		}
		if (args.File == "" && args.Example == "") || (args.File != "" && args.Example != "") {
			return toolError("provide exactly one of file or example"), nil
		}
		paths := make([]string, 0, 1+len(args.AdditionalFiles))
		if args.Example != "" {
			exFile, ok := bundledExamples[args.Example]
			if !ok {
				return toolError("unknown example; use calibration-cube or dovetail-assembly"), nil
			}
			paths = append(paths, filepath.Join(s.manager.EffectiveAssetsDir(), "examples", exFile))
		} else {
			paths = append(paths, args.File)
		}
		paths = append(paths, args.AdditionalFiles...)
		res, err := s.manager.OpenContext(ctx, session.OpenOptions{
			Paths:         paths,
			DisplayMode:   args.DisplayMode,
			OpenRequestID: args.OpenRequestID,
		})
		if err != nil {
			return toolError(err.Error()), nil
		}
		return s.openToolResult(res), nil

	case "caliper.open_file":
		var args struct {
			File struct {
				Name        string `json:"name"`
				ResourceURI string `json:"resourceUri"`
			} `json:"file"`
		}
		if err := json.Unmarshal(params.Arguments, &args); err != nil || args.File.Name == "" {
			return toolError("file metadata is required"), nil
		}
		var hostPath string
		if resMeta, ok := params.Meta["openai/resource"].(map[string]any); ok {
			if p, ok := resMeta["path"].(string); ok && filepath.IsAbs(p) {
				hostPath = p
			}
		}
		if hostPath == "" {
			return map[string]any{
				"content": []map[string]any{{"type": "text", "text": fmt.Sprintf("Opening %s in Caliper.", args.File.Name)}},
				"structuredContent": map[string]any{
					"fileInput": map[string]any{
						"name":        args.File.Name,
						"resourceUri": args.File.ResourceURI,
					},
				},
			}, nil
		}
		res, err := s.manager.OpenContext(ctx, session.OpenOptions{
			Paths:       []string{hostPath},
			DisplayMode: "fullscreen",
			Entrypoint:  "file",
			FastOpen:    true,
		})
		if err != nil {
			return toolError(err.Error()), nil
		}
		return s.openToolResult(res), nil

	case "caliper.open_tab", "caliper.open_app":
		entry := "thread"
		if params.Name == "caliper.open_app" {
			entry = "global"
		}
		res, err := s.manager.OpenContext(ctx, session.OpenOptions{
			Empty:       true,
			DisplayMode: "fullscreen",
			Entrypoint:  entry,
		})
		if err != nil {
			return toolError(err.Error()), nil
		}
		return s.openToolResult(res), nil

	case "caliper.observe_viewer":
		var args struct {
			SessionID string `json:"sessionId"`
		}
		if err := json.Unmarshal(params.Arguments, &args); err != nil || args.SessionID == "" {
			return toolError("sessionId is required"), nil
		}
		obs, err := s.manager.Observe(args.SessionID)
		if err != nil {
			return toolError(err.Error()), nil
		}
		encoded, err := json.Marshal(obs)
		if err != nil {
			return toolError(fmt.Sprintf("could not encode observation: %v", err)), nil
		}
		return map[string]any{
			"content":           []map[string]any{{"type": "text", "text": string(encoded)}},
			"structuredContent": obs,
		}, nil

	case "caliper.control_viewer":
		var args struct {
			SessionID string         `json:"sessionId"`
			WaitMs    *int           `json:"waitMs"`
			Action    map[string]any `json:"action"`
		}
		if err := json.Unmarshal(params.Arguments, &args); err != nil || args.SessionID == "" || args.Action == nil {
			return toolError("sessionId and action are required"), nil
		}
		waitMs := 12000
		if t, _ := args.Action["type"].(string); t == "capture_scene" {
			waitMs = 25000
		}
		if args.WaitMs != nil {
			waitMs = *args.WaitMs
		}
		out, err := s.manager.EnqueueAndWaitContext(ctx, args.SessionID, args.Action, waitMs)
		if err != nil {
			return toolError(err.Error()), nil
		}
		if resMap, ok := out["result"].(map[string]any); ok {
			if imgB64, ok := resMap["imageBase64"].(string); ok && imgB64 != "" {
				delete(resMap, "imageBase64")
				encoded, err := json.Marshal(out)
				if err != nil {
					return toolError(fmt.Sprintf("could not encode capture result: %v", err)), nil
				}
				return map[string]any{
					"content": []map[string]any{
						{"type": "text", "text": string(encoded)},
						{"type": "image", "data": imgB64, "mimeType": "image/png"},
					},
					"structuredContent": out,
				}, nil
			}
		}
		encoded, err := json.Marshal(out)
		if err != nil {
			return toolError(fmt.Sprintf("could not encode control result: %v", err)), nil
		}
		resp := map[string]any{
			"content":           []map[string]any{{"type": "text", "text": string(encoded)}},
			"structuredContent": out,
		}
		if out["status"] == "failed" {
			resp["isError"] = true
		}
		return resp, nil

	case "caliper.viewer_exchange":
		return s.handleExchange(ctx, params.Arguments), nil

	case "caliper.recent_files":
		var args struct {
			SessionID      string `json:"sessionId"`
			Token          string `json:"token"`
			PresentationID string `json:"presentationId"`
		}
		if err := json.Unmarshal(params.Arguments, &args); err != nil {
			return toolError("invalid recent_files arguments"), nil
		}
		files, err := s.manager.RecentFilesAuthorized(args.SessionID, args.Token, args.PresentationID)
		if err != nil {
			return toolError(err.Error()), nil
		}
		return map[string]any{
			"content": []any{},
			"_meta":   map[string]any{"payload": map[string]any{"files": files}},
		}, nil

	case "caliper.open_recent":
		var args struct {
			SessionID      string `json:"sessionId"`
			Token          string `json:"token"`
			PresentationID string `json:"presentationId"`
			Path           string `json:"path"`
			Example        string `json:"example"`
		}
		if err := json.Unmarshal(params.Arguments, &args); err != nil {
			return toolError("invalid open_recent arguments"), nil
		}
		if err := s.manager.Authorize(args.SessionID, args.Token, args.PresentationID); err != nil {
			return toolError(err.Error()), nil
		}
		var targetPath string
		if args.Example != "" {
			exFile, ok := bundledExamples[args.Example]
			if !ok {
				return toolError("unknown example"), nil
			}
			targetPath = filepath.Join(s.manager.EffectiveAssetsDir(), "examples", exFile)
		} else if args.Path != "" {
			real, ok := s.manager.IsRecentPathAuthorized(args.SessionID, args.Token, args.PresentationID, args.Path)
			if !ok {
				return toolError("file is not in Caliper recent files"), nil
			}
			targetPath = real
		} else {
			return toolError("provide path or example"), nil
		}
		docs, added, err := s.manager.AddFilesContext(ctx, args.SessionID, []string{targetPath})
		if err != nil {
			return toolError(err.Error()), nil
		}
		return map[string]any{
			"content": []any{},
			"_meta": map[string]any{
				"payload": map[string]any{
					"documents": docs,
					"added":     added,
				},
			},
		}, nil

	default:
		return nil, &RPCError{Code: -32602, Message: fmt.Sprintf("unknown tool: %s", params.Name)}
	}
}

func (s *Server) handleExchange(ctx context.Context, raw json.RawMessage) map[string]any {
	var args struct {
		SessionID      string                  `json:"sessionId"`
		Token          string                  `json:"token"`
		PresentationID string                  `json:"presentationId"`
		Close          bool                    `json:"close"`
		Source         bool                    `json:"source"`
		Companion      string                  `json:"companion"`
		Asset          string                  `json:"asset"`
		Reload         bool                    `json:"reload"`
		DocumentID     string                  `json:"documentId"`
		Offset         int64                   `json:"offset"`
		ChunkBytes     int                     `json:"chunkBytes"`
		State          map[string]any          `json:"state"`
		Completed      *session.ActionOutcome  `json:"completed"`
		TabSync        *session.TabSyncRequest `json:"tabSync"`
		KnownDocsVer   *uint64                 `json:"knownDocsVersion"`
		FileAction     *struct {
			Type       string `json:"type"`
			DocumentID string `json:"documentId"`
			TargetID   string `json:"targetId"`
		} `json:"fileAction"`
	}
	if err := json.Unmarshal(raw, &args); err != nil || args.SessionID == "" || args.Token == "" || args.PresentationID == "" {
		return toolError("sessionId, token, and presentationId are required")
	}

	privateOK := func(payload any) map[string]any {
		return map[string]any{
			"content": []any{},
			"_meta":   map[string]any{"payload": payload},
		}
	}

	if args.Source {
		chunk, err := s.manager.ReadSourceChunk(args.SessionID, args.Token, args.PresentationID, args.DocumentID, args.Offset, args.ChunkBytes)
		if err != nil {
			return toolError(err.Error())
		}
		return privateOK(chunk)
	}
	if args.Companion != "" {
		chunk, err := s.manager.ReadCompanionChunk(args.SessionID, args.Token, args.PresentationID, args.DocumentID, args.Companion, args.Offset, args.ChunkBytes)
		if err != nil {
			return toolError(err.Error())
		}
		return privateOK(chunk)
	}
	if args.Asset != "" {
		chunk, err := s.manager.ReadAssetChunk(args.SessionID, args.Token, args.PresentationID, args.Asset, args.Offset, args.ChunkBytes)
		if err != nil {
			return toolError(err.Error())
		}
		return privateOK(chunk)
	}
	if args.Reload {
		doc, err := s.manager.ReloadDocumentContext(ctx, args.SessionID, args.Token, args.PresentationID, args.DocumentID)
		if err != nil {
			return toolError(err.Error())
		}
		return privateOK(map[string]any{"document": doc})
	}
	if args.TabSync != nil {
		docs, docsVer, err := s.manager.SyncTabs(args.SessionID, args.Token, args.PresentationID, *args.TabSync)
		if err != nil {
			return toolError(err.Error())
		}
		return privateOK(map[string]any{"documents": docs, "docsVersion": docsVer})
	}
	if args.FileAction != nil {
		docPath, err := s.manager.DocumentPath(args.SessionID, args.Token, args.PresentationID, args.FileAction.DocumentID)
		if err != nil {
			return toolError(err.Error())
		}
		auth := func(canonical string) bool {
			return s.manager.IsPathAuthorized(args.SessionID, args.Token, args.PresentationID, canonical)
		}
		actRes, err := s.macBridge.Execute(ctx, docPath, macos.ActionRequest{
			Type:     args.FileAction.Type,
			TargetID: args.FileAction.TargetID,
		}, auth)
		if err != nil {
			return toolError(err.Error())
		}
		return privateOK(actRes)
	}

	reply, err := s.manager.ExchangeState(args.SessionID, args.Token, args.PresentationID, args.Close, args.State, args.Completed, args.KnownDocsVer)
	if err != nil {
		return toolError(err.Error())
	}
	return privateOK(reply)
}

func ResolveAssetsDir(explicit string) (string, error) {
	if explicit != "" {
		return filepath.Abs(explicit)
	}
	if envDir := strings.TrimSpace(os.Getenv("CALIPER_ASSETS_DIR")); envDir != "" {
		if info, err := os.Stat(envDir); err == nil && info.IsDir() {
			return filepath.Abs(envDir)
		}
	}
	if exe, err := os.Executable(); err == nil {
		if real, err := filepath.EvalSymlinks(exe); err == nil {
			exe = real
		}
		candidate := filepath.Join(filepath.Dir(exe), "..", "assets")
		if info, err := os.Stat(candidate); err == nil && info.IsDir() {
			return candidate, nil
		}
	}
	cwd, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for _, rel := range []string{"assets", filepath.Join("plugin", "assets")} {
		candidate := filepath.Join(cwd, rel)
		if info, err := os.Stat(candidate); err == nil && info.IsDir() {
			return candidate, nil
		}
	}
	return "", errors.New("could not locate Caliper assets directory")
}
