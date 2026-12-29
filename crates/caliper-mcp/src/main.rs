//! Caliper MCP server binary entry point with Go-compatible CLI flags.

#![forbid(unsafe_code)]

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use caliper_mcp::dev_http::serve_dev_http;
use caliper_mcp::{
    CancelHandle, McpError, McpResult, SERVER_NAME, SERVER_VERSION, Server, resolve_assets_dir,
    serve_stdio,
};
use tokio::signal::unix::{SignalKind, signal};

struct CliArgs {
    stdio: bool,
    assets_dir: String,
    dev_http: String,
    version: bool,
    help: bool,
}

fn parse_bool_flag(raw: &str) -> McpResult<bool> {
    match raw.to_ascii_lowercase().as_str() {
        "1" | "t" | "true" => Ok(true),
        "0" | "f" | "false" => Ok(false),
        _ => Err(McpError::from(format!("invalid boolean value \"{raw}\""))),
    }
}

fn parse_args(args: std::env::Args) -> McpResult<CliArgs> {
    let mut out = CliArgs {
        stdio: true,
        assets_dir: String::new(),
        dev_http: String::new(),
        version: false,
        help: false,
    };
    let mut iter = args.into_iter();
    let _bin = iter.next();

    while let Some(arg) = iter.next() {
        if arg == "--" {
            break;
        }
        let Some(flag) = arg.strip_prefix("--").or_else(|| arg.strip_prefix('-')) else {
            continue;
        };
        let (name, inline_val) = match flag.split_once('=') {
            Some((k, v)) => (k, Some(v)),
            None => (flag, None),
        };
        match name {
            "h" | "help" => out.help = true,
            "version" => {
                out.version = match inline_val {
                    Some(v) => parse_bool_flag(v)?,
                    None => true,
                };
            }
            "stdio" => {
                out.stdio = match inline_val {
                    Some(v) => parse_bool_flag(v)?,
                    None => true,
                };
            }
            "assets-dir" => {
                let val = match inline_val {
                    Some(v) => v.to_owned(),
                    None => iter.next().ok_or_else(|| {
                        McpError::from("flag needs an argument: -assets-dir".to_owned())
                    })?,
                };
                out.assets_dir = val;
            }
            "dev-http" => {
                let val = match inline_val {
                    Some(v) => v.to_owned(),
                    None => iter.next().ok_or_else(|| {
                        McpError::from("flag needs an argument: -dev-http".to_owned())
                    })?,
                };
                out.dev_http = val;
            }
            other => {
                return Err(McpError::from(format!(
                    "flag provided but not defined: -{other}"
                )));
            }
        }
    }
    Ok(out)
}

fn default_recent_path() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")?;
    if home.is_empty() {
        return None;
    }
    Some(PathBuf::from(home).join(".codex/caliper/recent.json"))
}

fn main() -> ExitCode {
    let cli = match parse_args(std::env::args()) {
        Ok(args) => args,
        Err(err) => {
            eprintln!("caliper-mcp: {err}");
            return ExitCode::from(2);
        }
    };

    if cli.help {
        println!(
            "Usage of caliper-mcp:\n  -assets-dir string\n    \tpath to Caliper assets directory\n  -dev-http string\n    \toptional loopback HTTP address (only enabled in dev-http builds)\n  -stdio\n    \trun MCP server over stdio (default true)\n  -version\n    \tprint version and exit"
        );
        return ExitCode::SUCCESS;
    }

    if cli.version {
        println!("{SERVER_NAME} {SERVER_VERSION}");
        return ExitCode::SUCCESS;
    }

    let assets_dir = match resolve_assets_dir(&cli.assets_dir) {
        Ok(dir) => dir,
        Err(err) => {
            eprintln!("caliper-mcp: {err}");
            return ExitCode::FAILURE;
        }
    };

    let rt = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("caliper-mcp: failed to start runtime: {err}");
            return ExitCode::FAILURE;
        }
    };

    let srv = Arc::new(Server::new(&assets_dir, default_recent_path(), None));
    let cancel = CancelHandle::new();

    let res = rt.block_on(async {
        let sig_cancel = cancel.clone();
        tokio::spawn(async move {
            let mut sigint = signal(SignalKind::interrupt()).ok();
            let mut sigterm = signal(SignalKind::terminate()).ok();
            tokio::select! {
                () = async {
                    if let Some(ref mut s) = sigint {
                        let _ = s.recv().await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => {}
                () = async {
                    if let Some(ref mut s) = sigterm {
                        let _ = s.recv().await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => {}
            }
            sig_cancel.cancel();
        });

        if !cli.dev_http.is_empty() {
            serve_dev_http(Arc::clone(&srv), &cli.dev_http, cancel.clone()).await
        } else if cli.stdio {
            serve_stdio(
                Arc::clone(&srv),
                std::io::stdin(),
                std::io::stdout(),
                cancel.clone(),
            )
            .await
        } else {
            Ok(())
        }
    });

    srv.close();
    // Bounded teardown so orphaned blocking tasks or stalled pipes cannot hang process exit.
    rt.shutdown_timeout(Duration::from_millis(100));

    if let Err(err) = res {
        let label = if cli.dev_http.is_empty() {
            "caliper-mcp stdio"
        } else {
            "caliper-mcp dev-http"
        };
        eprintln!("{label}: {err}");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}
