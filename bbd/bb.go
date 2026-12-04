package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// systemctl talks to the user's systemd. The binary is configurable so the
// end-to-end test can swap in a stub and never touch a real bb-app.
func (c *Config) systemctl(args ...string) ([]byte, error) {
	cmd := exec.Command(c.Systemctl, append([]string{"--user"}, args...)...)
	return cmd.CombinedOutput()
}

func (c *Config) bbActive() bool {
	_, err := c.systemctl("is-active", "--quiet", c.Unit)
	return err == nil
}

func (c *Config) startBB() error {
	if out, err := c.systemctl("start", c.Unit); err != nil {
		return fmt.Errorf("start %s: %v: %s", c.Unit, err, out)
	}
	return nil
}

func (c *Config) stopBB() error {
	if out, err := c.systemctl("stop", c.Unit); err != nil {
		return fmt.Errorf("stop %s: %v: %s", c.Unit, err, out)
	}
	return nil
}

// bbVersion reads the bb-app version this box would run. Both boxes must run
// the same one, since bb migrates bb.db on start and an older bb cannot read
// a newer schema.
func (c *Config) bbVersion() (string, error) {
	out, err := c.systemctl("cat", c.Unit)
	if err != nil {
		return "", fmt.Errorf("systemctl cat %s: %v", c.Unit, err)
	}
	return versionFromUnit(string(out))
}

func versionFromUnit(unit string) (string, error) {
	// As in systemd drop-ins: an empty ExecStart= drops every command
	// before it, and the last one that names bb-app.js is the one that runs.
	var js string
	for _, line := range strings.Split(unit, "\n") {
		v, ok := strings.CutPrefix(strings.TrimSpace(line), "ExecStart=")
		if !ok {
			continue
		}
		if strings.TrimSpace(v) == "" {
			js = ""
			continue
		}
		for _, f := range strings.Fields(v) {
			f = strings.Trim(f, `"'`) // systemd strips the quotes around an argument
			if strings.HasSuffix(f, "bb-app.js") {
				js = strings.TrimLeft(f, "-@:+!")
			}
		}
	}
	if js == "" {
		return "", fmt.Errorf("no bb-app.js in ExecStart")
	}
	// npm puts package.json one level above dist/bb-app.js; accept it
	// beside the script too.
	for dir := filepath.Dir(js); ; dir = filepath.Dir(dir) {
		b, err := os.ReadFile(filepath.Join(dir, "package.json"))
		if err == nil {
			var p struct{ Name, Version string }
			if json.Unmarshal(b, &p) == nil && p.Name == "bb-app" && p.Version != "" {
				return p.Version, nil
			}
		}
		if dir == filepath.Dir(dir) || strings.Count(js, "/")-strings.Count(dir, "/") >= 3 {
			break
		}
	}
	return "", fmt.Errorf("no bb-app package.json near %s", js)
}
