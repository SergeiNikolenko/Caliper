package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	"github.com/SergeiNikolenko/Caliper/internal/mcp"
)

func defaultRecentPath() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".codex", "caliper", "recent.json")
}

func main() {
	stdioMode := flag.Bool("stdio", true, "run MCP server over stdio")
	assetsFlag := flag.String("assets-dir", "", "path to Caliper assets directory")
	devHTTP := flag.String("dev-http", "", "optional loopback HTTP address (only enabled in caliper_dev_http builds)")
	versionFlag := flag.Bool("version", false, "print version and exit")
	flag.Parse()

	if *versionFlag {
		fmt.Printf("%s %s\n", mcp.ServerName, mcp.ServerVersion)
		return
	}

	assetsDir, err := mcp.ResolveAssetsDir(*assetsFlag)
	if err != nil {
		log.Fatalf("caliper-mcp: %v", err)
	}

	srv := mcp.NewServer(assetsDir, defaultRecentPath(), nil)
	defer srv.Close()
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	if *devHTTP != "" {
		if err := serveDevHTTP(ctx, srv, *devHTTP); err != nil {
			log.Fatalf("caliper-mcp dev-http: %v", err)
		}
		return
	}

	if *stdioMode {
		if err := srv.ServeStdio(ctx, os.Stdin, os.Stdout); err != nil {
			log.Fatalf("caliper-mcp stdio: %v", err)
		}
	}
}
