package macos

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestBridgeAuthorizationAndMockedActions(t *testing.T) {
	tmp := t.TempDir()
	f := filepath.Join(tmp, "part.stl")
	if err := os.WriteFile(f, []byte("solid test\nendsolid test\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	var calls [][]string
	b := &Bridge{
		platform: "darwin",
		run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			calls = append(calls, append([]string{name}, args...))
			if name == "/usr/bin/osascript" {
				return []byte(`[{"appPath":"/Applications/BambuStudio.app","name":"BambuStudio.app","bundleId":"com.bambulab.bambu-studio"}]`), nil
			}
			return nil, nil
		},
		discoveryCache: make(map[string]cachedApps),
		iconCache:      make(map[string]cachedIcon),
	}

	if _, err := b.Execute(context.Background(), f, ActionRequest{Type: "reveal"}, func(string) bool { return false }); err == nil {
		t.Fatal("expected unauthorized error")
	}
	auth := func(string) bool { return true }
	res, err := b.Execute(context.Background(), f, ActionRequest{Type: "list_apps"}, auth)
	if err != nil || !res.Supported || len(res.Targets) != 1 || res.Targets[0].Name != "BambuStudio" {
		t.Fatalf("unexpected list_apps result: %+v err=%v", res, err)
	}
	if _, err := b.Execute(context.Background(), f, ActionRequest{Type: "open_with", TargetID: res.Targets[0].ID}, auth); err != nil {
		t.Fatalf("open_with failed: %v", err)
	}
	if _, err := b.Execute(context.Background(), f, ActionRequest{Type: "open_with", TargetID: "bogus"}, auth); err == nil {
		t.Fatal("expected error for unregistered target")
	}
}
