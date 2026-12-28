//go:build caliper_dev_http

package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/SergeiNikolenko/Caliper/internal/mcp"
)

func TestDevHTTPTrustBoundary(t *testing.T) {
	assetsDir, err := filepath.Abs(filepath.Join("..", "..", "plugin", "assets"))
	if err != nil {
		t.Fatal(err)
	}
	srv := mcp.NewServer(assetsDir, filepath.Join(t.TempDir(), "recent.json"), nil)
	handler := buildDevHTTPHandler(srv, "127.0.0.1:4179", "secret-test-token")

	// 1. HTML sets strict CSP and rejects wrong Host.
	badHost := httptest.NewRequest(http.MethodGet, "http://evil.example/", nil)
	badHost.Host = "evil.example"
	rw := httptest.NewRecorder()
	handler.ServeHTTP(rw, badHost)
	if rw.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for bad Host, got %d", rw.Code)
	}

	okRoot := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:4179/", nil)
	okRoot.Host = "127.0.0.1:4179"
	rw = httptest.NewRecorder()
	handler.ServeHTTP(rw, okRoot)
	if rw.Code != http.StatusOK || !strings.Contains(rw.Header().Get("Content-Security-Policy"), "default-src 'none'") {
		t.Fatalf("expected 200 with strict CSP, got %d csp=%q", rw.Code, rw.Header().Get("Content-Security-Policy"))
	}

	body := []byte(`{"jsonrpc":"2.0","id":1,"method":"ping"}`)

	// 2. Reject missing token.
	noTok := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:4179/api/mcp", bytes.NewReader(body))
	noTok.Host = "127.0.0.1:4179"
	noTok.Header.Set("Content-Type", "application/json")
	rw = httptest.NewRecorder()
	handler.ServeHTTP(rw, noTok)
	if rw.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", rw.Code)
	}

	// 3. Reject cross-origin Origin.
	badOrigin := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:4179/api/mcp", bytes.NewReader(body))
	badOrigin.Host = "127.0.0.1:4179"
	badOrigin.Header.Set("Origin", "https://evil.example")
	badOrigin.Header.Set("Content-Type", "application/json")
	badOrigin.Header.Set("X-Caliper-Dev-Token", "secret-test-token")
	rw = httptest.NewRecorder()
	handler.ServeHTTP(rw, badOrigin)
	if rw.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-origin, got %d", rw.Code)
	}

	// 4. Reject non-JSON Content-Type.
	badCT := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:4179/api/mcp", bytes.NewReader(body))
	badCT.Host = "127.0.0.1:4179"
	badCT.Header.Set("Content-Type", "text/plain")
	badCT.Header.Set("X-Caliper-Dev-Token", "secret-test-token")
	rw = httptest.NewRecorder()
	handler.ServeHTTP(rw, badCT)
	if rw.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("expected 415 for text/plain, got %d", rw.Code)
	}

	// 5. Valid same-origin JSON + token succeeds.
	okPost := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:4179/api/mcp", bytes.NewReader(body))
	okPost.Host = "127.0.0.1:4179"
	okPost.Header.Set("Origin", "http://127.0.0.1:4179")
	okPost.Header.Set("Content-Type", "application/json")
	okPost.Header.Set("X-Caliper-Dev-Token", "secret-test-token")
	rw = httptest.NewRecorder()
	handler.ServeHTTP(rw, okPost)
	if rw.Code != http.StatusOK {
		t.Fatalf("expected 200 for valid dev-http request, got %d: %s", rw.Code, rw.Body.String())
	}
}
