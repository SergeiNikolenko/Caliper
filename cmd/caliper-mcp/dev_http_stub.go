//go:build !caliper_dev_http

package main

import (
	"context"
	"errors"

	"github.com/SergeiNikolenko/Caliper/internal/mcp"
)

func serveDevHTTP(_ context.Context, _ *mcp.Server, _ string) error {
	return errors.New("dev-http is disabled in production builds; rebuild with -tags caliper_dev_http for local QA")
}
