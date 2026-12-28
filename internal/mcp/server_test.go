package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func serverTestRepo(t *testing.T, rel string) string {
	t.Helper()
	p, err := filepath.Abs(filepath.Join("..", "..", rel))
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func callReq(t *testing.T, srv *Server, method string, params any) *Response {
	t.Helper()
	raw, err := json.Marshal(params)
	if err != nil {
		t.Fatal(err)
	}
	return srv.HandleRequest(context.Background(), Request{
		JSONRPC: "2.0",
		ID:      json.RawMessage("1"),
		Method:  method,
		Params:  raw,
	})
}

func TestServerPrivacyAndAuthAndHandoff(t *testing.T) {
	assetsDir := serverTestRepo(t, "plugin/assets")
	srv := NewServer(assetsDir, filepath.Join(t.TempDir(), "recent.json"), nil)

	// 1. open_viewer keeps path/sha256/companions out of model-visible content and structuredContent.
	openResp := callReq(t, srv, "tools/call", map[string]any{
		"name":      "caliper.open_viewer",
		"arguments": map[string]any{"example": "dovetail-assembly"},
	})
	if openResp.Error != nil {
		t.Fatalf("open_viewer RPC error: %+v", openResp.Error)
	}
	resMap := openResp.Result.(map[string]any)
	scRaw, _ := json.Marshal(resMap["structuredContent"])
	scStr := string(scRaw)
	if strings.Contains(scStr, "dovetail-assembly.3mf") && strings.Contains(scStr, "/Users/") {
		t.Fatalf("structuredContent leaked absolute file path: %s", scStr)
	}
	if strings.Contains(scStr, `"sha256"`) || strings.Contains(scStr, `"companions"`) || strings.Contains(scStr, `"path"`) {
		t.Fatalf("structuredContent leaked private document fields: %s", scStr)
	}
	meta := resMap["_meta"].(map[string]any)
	sessMeta := meta["session"].(map[string]any)
	sessID := sessMeta["sessionId"].(string)
	token := sessMeta["token"].(string)
	presID := sessMeta["presentationId"].(string)

	// Private _meta.documents carries the full descriptors for the widget.
	metaRaw, _ := json.Marshal(meta["documents"])
	if !strings.Contains(string(metaRaw), `"sha256"`) {
		t.Fatalf("_meta.documents missing private descriptor fields: %s", string(metaRaw))
	}

	// 2. recent_files rejects unauthenticated calls and succeeds with active session.
	unauthRecent := callReq(t, srv, "tools/call", map[string]any{
		"name":      "caliper.recent_files",
		"arguments": map[string]any{},
	})
	if !unauthRecent.Result.(map[string]any)["isError"].(bool) {
		t.Fatal("unauthenticated recent_files must return isError=true")
	}
	authRecent := callReq(t, srv, "tools/call", map[string]any{
		"name": "caliper.recent_files",
		"arguments": map[string]any{
			"sessionId":      sessID,
			"token":          token,
			"presentationId": presID,
		},
	})
	if _, isErr := authRecent.Result.(map[string]any)["isError"]; isErr {
		t.Fatalf("authenticated recent_files failed: %+v", authRecent.Result)
	}

	// 3. open_file two-step handoff without and with openai/resource.path.
	step1 := callReq(t, srv, "tools/call", map[string]any{
		"name":      "caliper.open_file",
		"arguments": map[string]any{"file": map[string]any{"name": "cube.stl", "resourceUri": "file:///tmp/cube.stl"}},
	})
	step1SC := step1.Result.(map[string]any)["structuredContent"].(map[string]any)
	if step1SC["fileInput"] == nil {
		t.Fatalf("expected fileInput handoff response, got %+v", step1.Result)
	}
	step2 := callReq(t, srv, "tools/call", map[string]any{
		"name":      "caliper.open_file",
		"arguments": map[string]any{"file": map[string]any{"name": "calibration-cube.stl", "resourceUri": "file:///x"}},
		"_meta":     map[string]any{"openai/resource": map[string]any{"path": serverTestRepo(t, "plugin/assets/examples/calibration-cube.stl")}},
	})
	if step2.Result.(map[string]any)["_meta"].(map[string]any)["session"] == nil {
		t.Fatalf("expected session after host injected path, got %+v", step2.Result)
	}

	// 4. observe_viewer does not leak absolute paths or hashes.
	obsResp := callReq(t, srv, "tools/call", map[string]any{
		"name":      "caliper.observe_viewer",
		"arguments": map[string]any{"sessionId": sessID},
	})
	obsJSON, _ := json.Marshal(obsResp.Result.(map[string]any)["structuredContent"])
	if strings.Contains(string(obsJSON), `"sha256"`) || strings.Contains(string(obsJSON), `"path"`) {
		t.Fatalf("observe_viewer leaked private fields: %s", string(obsJSON))
	}

	// 5. marshalResponseBytes emits structured -32603 fallback instead of silently dropping on NaN.
	badBytes := marshalResponseBytes(&Response{
		JSONRPC: "2.0",
		ID:      json.RawMessage("99"),
		Result:  map[string]any{"bad": math.NaN()},
	})
	var decoded Response
	if err := json.Unmarshal(bytes.TrimSpace(badBytes), &decoded); err != nil {
		t.Fatalf("fallback response is not valid JSON: %v (%s)", err, string(badBytes))
	}
	if decoded.Error == nil || decoded.Error.Code != -32603 || string(decoded.ID) != "99" {
		t.Fatalf("expected -32603 fallback with id=99, got %+v", decoded)
	}

	// 6. Missing-file errors never expose absolute filesystem paths.
	missingResp := callReq(t, srv, "tools/call", map[string]any{
		"name":      "caliper.open_viewer",
		"arguments": map[string]any{"file": "/Users/private-user/secret-dir/missing.stl"},
	})
	missingJSON, _ := json.Marshal(missingResp.Result)
	if strings.Contains(string(missingJSON), "/Users/") || strings.Contains(string(missingJSON), "private-user") {
		t.Fatalf("missing-file error leaked local path: %s", string(missingJSON))
	}
}

func TestServeStdioCancelsOnContextAndExitsOnEOF(t *testing.T) {
	assetsDir := serverTestRepo(t, "plugin/assets")
	srv := NewServer(assetsDir, filepath.Join(t.TempDir(), "recent.json"), nil)

	// 1. Context cancellation (SIGINT/SIGTERM) exits ServeStdio promptly even while stdin stays open
	pr, pw := io.Pipe()
	defer pw.Close()
	var out bytes.Buffer
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- srv.ServeStdio(ctx, pr, &out)
	}()
	time.Sleep(30 * time.Millisecond)
	start := time.Now()
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("ServeStdio returned error on cancel: %v", err)
		}
		if time.Since(start) > 500*time.Millisecond {
			t.Fatalf("ServeStdio took too long to exit on cancel: %v", time.Since(start))
		}
	case <-time.After(1 * time.Second):
		t.Fatal("ServeStdio hung after context cancellation")
	}

	// 2. Stdin EOF with a long-waiting control_viewer call cancels and exits within bounded grace period
	openResp := callReq(t, srv, "tools/call", map[string]any{"name": "caliper.open_tab", "arguments": map[string]any{}})
	sessID := openResp.Result.(map[string]any)["_meta"].(map[string]any)["session"].(map[string]any)["sessionId"].(string)
	reqLine, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      7,
		"method":  "tools/call",
		"params": map[string]any{
			"name": "caliper.control_viewer",
			"arguments": map[string]any{
				"sessionId": sessID,
				"waitMs":    30000,
				"action":    map[string]any{"type": "fit_view"},
			},
		},
	})
	var out2 bytes.Buffer
	start = time.Now()
	if err := srv.ServeStdio(context.Background(), bytes.NewReader(append(reqLine, '\n')), &out2); err != nil {
		t.Fatalf("ServeStdio EOF returned error: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 4*time.Second {
		t.Fatalf("ServeStdio EOF waited too long for stuck request: %v", elapsed)
	}
}

func TestResourceReadSurvivesDeletedAssetsDirAndOpenFileInlinesSmallFiles(t *testing.T) {
	tmp := t.TempDir()
	assetsCopy := filepath.Join(tmp, "assets")
	if err := os.MkdirAll(filepath.Join(assetsCopy, "examples"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(assetsCopy, "workspace.html"), []byte("<!doctype html><html><body>ok</body></html>"), 0o600); err != nil {
		t.Fatal(err)
	}
	cubeBytes, err := os.ReadFile(serverTestRepo(t, "plugin/assets/examples/calibration-cube.stl"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(assetsCopy, "examples", "calibration-cube.stl"), cubeBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	srv := NewServer(assetsCopy, filepath.Join(tmp, "state", "recent.json"), nil)
	defer srv.Close()

	if err := os.RemoveAll(assetsCopy); err != nil {
		t.Fatal(err)
	}
	resResp := callReq(t, srv, "resources/read", map[string]any{"uri": WorkspaceURI})
	if resResp.Error != nil {
		t.Fatalf("resources/read failed after assets dir removal: %+v", resResp.Error)
	}
	exResp := callReq(t, srv, "tools/call", map[string]any{
		"name":      "caliper.open_viewer",
		"arguments": map[string]any{"example": "calibration-cube"},
	})
	if exResp.Error != nil || exResp.Result.(map[string]any)["isError"] == true {
		t.Fatalf("bundled example failed after assets dir removal: %+v", exResp)
	}

	openFileResp := callReq(t, srv, "tools/call", map[string]any{
		"name":      "caliper.open_file",
		"arguments": map[string]any{"file": map[string]any{"name": "calibration-cube.stl", "resourceUri": "file:///x"}},
		"_meta":     map[string]any{"openai/resource": map[string]any{"path": serverTestRepo(t, "plugin/assets/examples/calibration-cube.stl")}},
	})
	resMap := openFileResp.Result.(map[string]any)
	meta := resMap["_meta"].(map[string]any)
	if meta["inlineBytes"] == nil {
		t.Fatalf("expected private _meta.inlineBytes on small open_file, got %+v", meta)
	}
	scJSON, _ := json.Marshal(resMap["structuredContent"])
	if strings.Contains(string(scJSON), "inlineBytes") {
		t.Fatalf("structuredContent must never contain inlineBytes")
	}
}
