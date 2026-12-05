// bbd keeps one person's bb state on whichever of two boxes they are using.
// A lease object in R2 names the box that runs bb; that box syncs bb.db as
// content-addressed 64 KB blocks, ~/.bb files, and incremental agent session
// deltas into immutable zstd packfiles. `bbd take` on the other box asks for
// the lease, patches only changed blocks and segments, and starts bb there.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// Config comes from the environment so a systemd unit can set it in one
// place; every value has a default that fits the two real boxes.
type Config struct {
	Home, Host, State string
	Bucket, Prefix    string
	Region            string
	Systemctl, Unit   string
	Op, OpItem        string
	OpFieldKeyID      string
	OpFieldSecret     string
	OpFieldEndpoint   string
	OpTokenFile       string
	Renew, Poll       time.Duration
	UploadEvery       time.Duration
	TakeWait, Stale   time.Duration
}

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func envDur(k string, def time.Duration) time.Duration {
	if v := os.Getenv(k); v != "" {
		// Zero and below are refused too: every one of these is an
		// interval or a limit, and a ticker panics on one that is not positive.
		if d, err := time.ParseDuration(v); err == nil && d > 0 {
			return d
		}
		fmt.Fprintf(os.Stderr, "bbd: bad %s=%q, using %s\n", k, v, def)
	}
	return def
}

func loadConfig() *Config {
	home, _ := os.UserHomeDir()
	home = env("BBD_HOME", home)
	host, _ := os.Hostname()
	host, _, _ = strings.Cut(host, ".")
	c := &Config{
		Home:            home,
		Host:            env("BBD_HOST", host),
		State:           env("BBD_STATE_DIR", filepath.Join(home, ".local", "state", "bbd")),
		Bucket:          env("BBD_BUCKET", "bbd"),
		Prefix:          env("BBD_PREFIX", "bbd"),
		Region:          env("BBD_REGION", "auto"),
		Systemctl:       env("BBD_SYSTEMCTL", "systemctl"),
		Unit:            env("BBD_UNIT", "bb-app.service"),
		Op:              env("BBD_OP", "op"),
		OpItem:          env("BBD_OP_ITEM", "op://ssh/bbd-r2"),
		OpFieldKeyID:    env("BBD_OP_FIELD_KEY_ID", "access-key-id"),
		OpFieldSecret:   env("BBD_OP_FIELD_SECRET", "secret-access-key"),
		OpFieldEndpoint: env("BBD_OP_FIELD_ENDPOINT", "endpoint"),
		OpTokenFile:     env("BBD_OP_TOKEN_FILE", filepath.Join(home, ".config", "op", "ssh-agent-token")),
		Renew:           envDur("BBD_RENEW", 10*time.Second),
		Poll:            envDur("BBD_POLL", 30*time.Second),
		UploadEvery:     envDur("BBD_UPLOAD_EVERY", time.Minute),
		TakeWait:        envDur("BBD_TAKE_WAIT", 2*time.Minute),
		Stale:           envDur("BBD_STALE", 2*time.Minute),
	}
	return c
}

const usage = `usage: bbd <command>

  run              daemon: own bb while holding the lease, else keep it stopped
  take [--force]   move bb to this box
  status           show the lease and this box's state
  init             first upload from the box with the real state (refused once a lease exists)
`

// parseArgs checks the command line before anything else runs, so a typo
// gets the usage text and not an error from reading credentials. --force
// belongs to take alone.
func parseArgs(args []string) (cmd string, force bool, err error) {
	if len(args) == 0 {
		return "", false, errors.New("no command")
	}
	cmd = args[0]
	fs := flag.NewFlagSet(cmd, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	switch cmd {
	case "take":
		fs.BoolVar(&force, "force", false, "take without waiting for the owner to release")
	case "run", "status", "init":
	default:
		return "", false, fmt.Errorf("unknown command %q", cmd)
	}
	if err := fs.Parse(args[1:]); err != nil {
		return "", false, fmt.Errorf("%s: %w", cmd, err)
	}
	if fs.NArg() > 0 {
		return "", false, fmt.Errorf("%s: unexpected argument %q", cmd, fs.Arg(0))
	}
	return cmd, force, nil
}

func main() {
	cmd, force, err := parseArgs(os.Args[1:])
	if err != nil {
		if len(os.Args) > 1 {
			fmt.Fprintln(os.Stderr, "bbd:", err)
		}
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}

	cfg := loadConfig()
	level := slog.LevelInfo
	if os.Getenv("BBD_DEBUG") != "" {
		level = slog.LevelDebug
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: level}))
	slog.SetDefault(log)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	if cmd == "run" {
		fenceStandby(cfg, log)
	}
	cr, err := loadCreds(cfg)
	if err != nil {
		fail(err)
	}
	d := newDaemon(cfg, newBucket(cfg, cr), log)
	switch cmd {
	case "run":
		err = d.Run(ctx)
	case "take":
		err = d.Take(ctx, force)
	case "status":
		err = d.Status(ctx)
	case "init":
		err = d.Init(ctx)
	}
	if err != nil {
		fail(err)
	}
}

// fenceStandby stops bb-app at daemon start on a box that is not known to
// hold the lease. bb-app's own unit may be enabled and up since boot, and the daemon
// loop only gets to stop it after the credentials are read and the lease is
// fetched. When either fails (no network yet, op missing, an expired token)
// bbd exits and is restarted, and without this bb-app would run on the
// standby's stale state, automations included, for as long as that lasts.
func fenceStandby(cfg *Config, log *slog.Logger) {
	// A box that held the lease when it was last seen in this boot is left
	// alone, so that restarting bbd does not take bb-app down. After a
	// reboot that memory proves nothing: the other box may have taken over
	// while this one was off, so bb-app stays stopped until a tick has read
	// the lease and starts it again.
	// A boot id that cannot be read is the same empty string in every boot,
	// and proves nothing either.
	if loc := loadLocal(cfg.State); loc.Held && loc.Boot != "" && loc.Boot == bootID() {
		return
	}
	if err := cfg.stopBB(); err != nil {
		log.Warn("stop bb-app on a box without the lease", "err", err)
	}
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, "bbd:", err)
	os.Exit(1)
}
