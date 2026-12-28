//go:build caliper_dev_http

package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/SergeiNikolenko/Caliper/internal/mcp"
)

const qaCSP = "default-src 'none'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' blob:; worker-src blob:; child-src blob:; frame-src blob:; font-src 'self' data:;"

func buildDevHTTPHandler(srv *mcp.Server, expectedHost, ephemeralToken string) http.Handler {
	expectedOrigin := "http://" + expectedHost

	isValidHost := func(r *http.Request) bool {
		return r.Host == expectedHost
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if !isValidHost(r) {
			http.Error(w, "forbidden host", http.StatusForbidden)
			return
		}
		if r.URL.Path != "/" && r.URL.Path != "/index.html" {
			http.NotFound(w, r)
			return
		}
		var data []byte
		if cached := srv.WorkspaceHTML(); cached != "" {
			data = []byte(cached)
		} else {
			var err error
			data, err = os.ReadFile(filepath.Join(srv.AssetsDir(), "workspace.html"))
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
		}
		w.Header().Set("Content-Security-Policy", qaCSP)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(data)
	})
	mux.HandleFunc("/api/mcp", func(w http.ResponseWriter, r *http.Request) {
		if !isValidHost(r) {
			http.Error(w, "forbidden host", http.StatusForbidden)
			return
		}
		if r.Method != http.MethodPost {
			http.Error(w, "POST required", http.StatusMethodNotAllowed)
			return
		}
		origin := r.Header.Get("Origin")
		if origin != "" && origin != expectedOrigin {
			http.Error(w, "forbidden origin", http.StatusForbidden)
			return
		}
		ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
		if !strings.HasPrefix(ct, "application/json") {
			http.Error(w, "application/json required", http.StatusUnsupportedMediaType)
			return
		}
		gotTok := r.Header.Get("X-Caliper-Dev-Token")
		if len(gotTok) != len(ephemeralToken) || subtle.ConstantTimeCompare([]byte(gotTok), []byte(ephemeralToken)) != 1 {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		var req mcp.Request
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<20)).Decode(&req); err != nil {
			http.Error(w, "invalid JSON-RPC body", http.StatusBadRequest)
			return
		}
		resp := srv.HandleRequest(r.Context(), req)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		_ = json.NewEncoder(w).Encode(resp)
	})
	return mux
}

func serveDevHTTP(ctx context.Context, srv *mcp.Server, addr string) error {
	host, port, err := net.SplitHostPort(addr)
	if err != nil || (host != "127.0.0.1" && host != "localhost" && host != "::1") {
		return fmt.Errorf("dev-http must bind to loopback only, got %q", addr)
	}
	var tokBytes [32]byte
	if _, err := rand.Read(tokBytes[:]); err != nil {
		return err
	}
	ephemeralToken := hex.EncodeToString(tokBytes[:])
	expectedHost := net.JoinHostPort(host, port)
	expectedOrigin := "http://" + expectedHost
	httpSrv := &http.Server{
		Addr:              expectedHost,
		Handler:           buildDevHTTPHandler(srv, expectedHost, ephemeralToken),
		ReadHeaderTimeout: 10 * time.Second,
	}
	go func() {
		<-ctx.Done()
		shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(shutCtx)
	}()
	log.Printf("caliper dev-http listening on %s token=%s", expectedOrigin, ephemeralToken)
	if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		return err
	}
	return nil
}
