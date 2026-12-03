package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/pierrec/lz4/v4"
	"modernc.org/sqlite"
)

// Entry is one mirrored file in the manifest. Paths are relative to $HOME so
// the two boxes can disagree on where home is.
type Entry struct {
	Size  int64  `json:"size"`
	MTime int64  `json:"mtime"` // unix ns
	SHA   string `json:"sha256"`
	Mode  uint32 `json:"mode,omitempty"`
	Kind  string `json:"kind,omitempty"` // "", "sqlite", "devin", "link"
	Link  string `json:"link,omitempty"`
}

// blob is where an entry's bytes live. The content hash is in the key so a
// new upload never overwrites the bytes an older manifest points at; a crash
// or a stale owner mid-pass leaves a manifest that still verifies.
func (e Entry) blob(rel string) string {
	return "files/" + rel + "@" + e.SHA[:16] + ".lz4"
}

type Manifest struct {
	Epoch      int64            `json:"epoch"`
	UploadedAt time.Time        `json:"uploaded_at"`
	Files      map[string]Entry `json:"files"`
}

const manifestKey = "manifest.json"

const (
	kindPlain  = ""
	kindSQLite = "sqlite"
	kindDevin  = "devin"
	kindLink   = "link"
)

type item struct {
	rel   string
	abs   string // file path, or the session id for devin
	kind  string
	fp    string // cheap change fingerprint
	size  int64
	mtime int64
	mode  uint32
	link  string
}

type cacheEnt struct {
	FP   string `json:"fp"`
	SHA  string `json:"sha"`
	Size int64  `json:"size"`
}

// Syncer mirrors ~/.bb and referenced agent sessions to the bucket.
type Syncer struct {
	home  string
	state string
	b     *Bucket
	log   *slog.Logger
	// cache maps rel -> fingerprint and hash from the last time we read the
	// file, so an unchanged file is never read again.
	cache map[string]cacheEnt
	refs  refScan
}

func newSyncer(home, state string, b *Bucket, log *slog.Logger) *Syncer {
	s := &Syncer{home: home, state: state, b: b, log: log, cache: map[string]cacheEnt{}}
	if f, err := os.ReadFile(filepath.Join(state, "cache.json")); err == nil {
		_ = json.Unmarshal(f, &s.cache)
	}
	return s
}

func (s *Syncer) saveCache() {
	b, _ := json.Marshal(s.cache)
	if err := writeFileAtomic(filepath.Join(s.state, "cache.json"), b, 0o600); err != nil {
		s.log.Warn("save cache", "err", err)
	}
}

// --- what is in ~/.bb ----------------------------------------------------

// bbSkip says which parts of ~/.bb never sync: bb.db (Litestream has it),
// per-box runtime state, and SQLite sidecars (we copy dbs via backup).
func bbSkip(rel string) bool {
	top, rest, _ := strings.Cut(rel, "/")
	if rest == "" { // top-level entry
		switch top {
		case "logs", "runtime", "worktrees", "bin", ".config.json.lock", "config.json",
			"bb-app-runtime.json", "bb-app-update-shim.json", "desktop-browser-broker.json":
			return true
		}
		if strings.HasPrefix(top, "bb.db") || strings.HasPrefix(top, ".bb.db") || strings.HasPrefix(top, "daemon.lock") {
			return true
		}
	}
	base := filepath.Base(rel)
	return strings.HasSuffix(base, ".db-wal") || strings.HasSuffix(base, ".db-shm") ||
		strings.HasSuffix(base, ".db-journal") || strings.HasSuffix(base, ".bbd-tmp")
}

func isSQLite(path string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	h := make([]byte, 16)
	_, err = io.ReadFull(f, h)
	return err == nil && string(h) == "SQLite format 3\x00"
}

func statFP(path string) string {
	fi, err := os.Lstat(path)
	if err != nil {
		return "-"
	}
	return fmt.Sprintf("%d:%d:%o", fi.Size(), fi.ModTime().UnixNano(), fi.Mode())
}

// walkPlain lists files under root (or root itself) as items keyed by their
// path relative to $HOME.
func (s *Syncer) walkPlain(root string) []item {
	var out []item
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		rel, _ := filepath.Rel(s.home, p)
		rel = filepath.ToSlash(rel)
		if strings.HasPrefix(rel, ".bb/") && bbSkip(strings.TrimPrefix(rel, ".bb/")) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			return nil
		}
		fi, err := d.Info()
		if err != nil {
			return nil
		}
		it := item{rel: rel, abs: p, size: fi.Size(), mtime: fi.ModTime().UnixNano(), mode: uint32(fi.Mode().Perm())}
		switch {
		case fi.Mode()&fs.ModeSymlink != 0:
			it.kind, it.link = kindLink, mustReadlink(p)
			it.fp = "link:" + it.link
		case !fi.Mode().IsRegular():
			return nil // sockets, fifos
		case strings.HasPrefix(rel, ".bb/") && strings.HasSuffix(p, ".db") && isSQLite(p):
			// The main file alone is not the database while a -wal is
			// live, so the fingerprint covers both.
			it.kind = kindSQLite
			it.fp = statFP(p) + "|" + statFP(p+"-wal")
		default:
			it.fp = statFP(p)
		}
		out = append(out, it)
		return nil
	})
	return out
}

func mustReadlink(p string) string {
	l, _ := os.Readlink(p)
	return l
}

func (s *Syncer) collect() ([]item, []string, error) {
	items := s.walkPlain(filepath.Join(s.home, ".bb"))
	sess, missing, err := s.sessionItems()
	if err != nil {
		return nil, nil, err
	}
	return append(items, sess...), missing, nil
}

// --- reading items -------------------------------------------------------

// source opens the bytes an item stands for. SQLite files and Devin
// sessions are first written to a temp file: a live database must be copied
// through SQLite, never read off disk.
func (s *Syncer) source(it item) (io.ReadCloser, error) {
	switch it.kind {
	case kindPlain:
		return os.Open(it.abs)
	case kindSQLite:
		tmp := s.tmp()
		if err := backupSQLite(it.abs, tmp); err != nil {
			os.Remove(tmp)
			return nil, err
		}
		return tempFile(tmp)
	case kindDevin:
		tmp := s.tmp()
		f, err := os.Create(tmp)
		if err != nil {
			return nil, err
		}
		if err := s.exportDevin(it.abs, f); err != nil {
			f.Close()
			os.Remove(tmp)
			return nil, err
		}
		f.Close()
		return tempFile(tmp)
	}
	return nil, fmt.Errorf("no source for %s", it.kind)
}

type tmpReader struct{ *os.File }

func (t tmpReader) Close() error { t.File.Close(); return os.Remove(t.Name()) }

func tempFile(p string) (io.ReadCloser, error) {
	f, err := os.Open(p)
	if err != nil {
		os.Remove(p)
		return nil, err
	}
	return tmpReader{f}, nil
}

func (s *Syncer) tmp() string {
	os.MkdirAll(filepath.Join(s.state, "tmp"), 0o700)
	return filepath.Join(s.state, "tmp", fmt.Sprintf("%d.bbd-tmp", time.Now().UnixNano()))
}

// backupSQLite copies a live database with SQLite's online backup API, so
// the copy is a consistent snapshot that includes the WAL.
func backupSQLite(src, dst string) error {
	db, err := openSQLite(src, true)
	if err != nil {
		return err
	}
	defer db.Close()
	conn, err := db.Conn(context.Background())
	if err != nil {
		return err
	}
	defer conn.Close()
	return conn.Raw(func(dc any) error {
		bk, err := dc.(interface {
			NewBackup(string) (*sqlite.Backup, error)
		}).NewBackup(dst)
		if err != nil {
			return err
		}
		for {
			more, err := bk.Step(-1)
			if err != nil {
				bk.Finish()
				return err
			}
			if !more {
				return bk.Finish()
			}
		}
	})
}

// hashItem returns the item's sha256 and size, from cache when the
// fingerprint is unchanged.
func (s *Syncer) hashItem(it item) (string, int64, error) {
	if it.kind == kindLink {
		sum := sha256.Sum256([]byte(it.link))
		return hex.EncodeToString(sum[:]), 0, nil
	}
	if c, ok := s.cache[it.rel]; ok && c.FP == it.fp {
		return c.SHA, c.Size, nil
	}
	r, err := s.source(it)
	if err != nil {
		return "", 0, err
	}
	defer r.Close()
	h := sha256.New()
	n, err := io.Copy(h, r)
	if err != nil {
		return "", 0, err
	}
	sha := hex.EncodeToString(h.Sum(nil))
	s.cache[it.rel] = cacheEnt{FP: it.fp, SHA: sha, Size: n}
	return sha, n, nil
}

// --- the upload pass -----------------------------------------------------

// diffManifest says which local entries must be uploaded and which remote
// paths must go. keep lists remote paths to leave alone even though they
// are not local.
func diffManifest(local, remote map[string]Entry, keep func(string) bool) (put, del []string) {
	for p, l := range local {
		r, ok := remote[p]
		if !ok || r.SHA != l.SHA || r.Mode != l.Mode || r.Kind != l.Kind || r.Link != l.Link {
			put = append(put, p)
		}
	}
	for p := range remote {
		if _, ok := local[p]; !ok && !keep(p) {
			del = append(del, p)
		}
	}
	sort.Strings(put)
	sort.Strings(del)
	return put, del
}

// sessionKeep keeps remote session copies whose id we could not find here.
func sessionKeep(missing []string) func(string) bool {
	return func(p string) bool {
		if strings.HasPrefix(p, ".bb/") {
			return false
		}
		for _, id := range missing {
			if strings.Contains(p, id) {
				return true
			}
		}
		return false
	}
}

// Upload makes the bucket match this box. remote is the manifest we last
// wrote (or read); etag fences the manifest write so a box that lost the
// lease cannot replace the new owner's manifest. check runs between files so
// a long pass still renews the lease and notices a takeover.
func (s *Syncer) Upload(ctx context.Context, remote *Manifest, etag *string, epoch int64, check func() error) (int, error) {
	items, missing, err := s.collect()
	if err != nil {
		return 0, err
	}
	local := map[string]Entry{}
	byRel := map[string]item{}
	failed := map[string]bool{}
	for _, it := range items {
		// Hashing a big first pass takes a while; keep the lease fresh.
		if err := check(); err != nil {
			return 0, err
		}
		sha, size, err := s.hashItem(it)
		if err != nil {
			// Files vanish under a live bb all the time, and a busy SQLite
			// can refuse a backup. Either way retry next pass, and keep the
			// bucket's copy rather than deleting it over a hiccup.
			s.log.Debug("skip", "path", it.rel, "err", err)
			failed[it.rel] = true
			continue
		}
		local[it.rel] = Entry{Size: size, MTime: it.mtime, SHA: sha, Mode: it.mode, Kind: it.kind, Link: it.link}
		byRel[it.rel] = it
	}
	keepSession := sessionKeep(missing)
	put, del := diffManifest(local, remote.Files, func(p string) bool { return failed[p] || keepSession(p) })
	if len(put) == 0 && len(del) == 0 {
		s.saveCache()
		return 0, nil
	}
	var garbage []string
	next := map[string]Entry{}
	for k, v := range remote.Files {
		next[k] = v
	}
	var cerr error
	for _, p := range put {
		if cerr = check(); cerr != nil {
			break
		}
		e := local[p]
		if e.Kind != kindLink {
			if e, err = s.uploadBlob(ctx, byRel[p], e); err != nil {
				s.log.Warn("upload", "path", p, "err", err)
				continue
			}
		}
		if old, ok := next[p]; ok && old.Kind != kindLink && old.blob(p) != e.blob(p) {
			garbage = append(garbage, old.blob(p))
		}
		next[p] = e
	}
	if cerr == nil {
		for _, p := range del {
			if old := next[p]; old.Kind != kindLink {
				garbage = append(garbage, old.blob(p))
			}
			delete(next, p)
		}
	}
	m := &Manifest{Epoch: epoch, UploadedAt: time.Now().UTC(), Files: next}
	ne, err := s.b.PutJSON(ctx, manifestKey, m, *etag, *etag == "")
	if err != nil {
		return 0, fmt.Errorf("write manifest: %w", err)
	}
	*remote, *etag = *m, ne
	for _, g := range garbage {
		if err := s.b.Delete(ctx, g); err != nil && !errors.Is(err, errNotFound) {
			s.log.Warn("delete", "key", g, "err", err)
		}
	}
	s.saveCache()
	s.log.Info("uploaded", "files", len(put), "deleted", len(del))
	return len(put) + len(del), cerr
}

// uploadBlob streams the item through sha256 and lz4 into a temp file and
// uploads that, so memory stays flat for big files. The hash recorded is of
// the bytes actually uploaded, even if the file changed since hashItem.
func (s *Syncer) uploadBlob(ctx context.Context, it item, e Entry) (Entry, error) {
	r, err := s.source(it)
	if err != nil {
		return e, err
	}
	defer r.Close()
	tmp := s.tmp()
	f, err := os.Create(tmp)
	if err != nil {
		return e, err
	}
	defer os.Remove(tmp)
	defer f.Close()
	h := sha256.New()
	zw := lz4.NewWriter(f)
	n, err := io.Copy(io.MultiWriter(h, zw), r)
	if err == nil {
		err = zw.Close()
	}
	if err != nil {
		return e, err
	}
	e.SHA, e.Size = hex.EncodeToString(h.Sum(nil)), n
	if it.kind != kindDevin {
		s.cache[it.rel] = cacheEnt{FP: it.fp, SHA: e.SHA, Size: n}
	}
	zsize, _ := f.Seek(0, io.SeekEnd)
	f.Seek(0, io.SeekStart)
	_, err = s.b.Put(ctx, e.blob(it.rel), f, zsize, "", false)
	return e, err
}

// --- restore -------------------------------------------------------------

// Apply makes this box match the manifest: changed files are downloaded and
// verified, Devin sessions imported, and files in ~/.bb that the manifest
// does not list are removed. Agent session files elsewhere are only ever
// added or replaced, so this box's own sessions survive.
func (s *Syncer) Apply(ctx context.Context, m *Manifest) error {
	paths := make([]string, 0, len(m.Files))
	for p := range m.Files {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	var n, failed int
	for _, p := range paths {
		e := m.Files[p]
		if strings.Contains(p, "..") {
			return fmt.Errorf("manifest path %q escapes home", p)
		}
		changed, err := s.applyOne(ctx, p, e)
		if err != nil {
			s.log.Error("restore", "path", p, "err", err)
			failed++
			continue
		}
		if changed {
			n++
		}
	}
	// Remove ~/.bb files the owner no longer has.
	var removed int
	for _, it := range s.walkPlain(filepath.Join(s.home, ".bb")) {
		if _, ok := m.Files[it.rel]; ok {
			continue
		}
		os.Remove(it.abs)
		if it.kind == kindSQLite {
			os.Remove(it.abs + "-wal")
			os.Remove(it.abs + "-shm")
		}
		delete(s.cache, it.rel)
		removed++
	}
	s.saveCache()
	s.log.Info("restored files", "changed", n, "removed", removed, "failed", failed)
	if failed > 0 {
		return fmt.Errorf("%d files failed to restore", failed)
	}
	return nil
}

func (s *Syncer) applyOne(ctx context.Context, rel string, e Entry) (bool, error) {
	abs := filepath.Join(s.home, filepath.FromSlash(rel))
	switch e.Kind {
	case kindLink:
		if cur, err := os.Readlink(abs); err == nil && cur == e.Link {
			return false, nil
		}
		os.MkdirAll(filepath.Dir(abs), 0o755)
		os.Remove(abs)
		return true, os.Symlink(e.Link, abs)
	case kindDevin:
		id := strings.TrimSuffix(strings.TrimPrefix(rel, "@devin/"), ".jsonl")
		if c, ok := s.cache[rel]; ok && c.SHA == e.SHA {
			return false, nil
		}
		tmp, err := s.download(ctx, rel, e, filepath.Join(s.state, "tmp"))
		if err != nil {
			return false, err
		}
		defer os.Remove(tmp)
		f, err := os.Open(tmp)
		if err != nil {
			return false, err
		}
		defer f.Close()
		if err := s.importDevin(id, f); err != nil {
			return false, err
		}
		// Record the bundle hash so the next take skips it. The probe
		// fingerprint is recomputed on the first upload pass.
		s.cache[rel] = cacheEnt{SHA: e.SHA, Size: e.Size}
		return true, nil
	}
	fp := statFP(abs)
	if e.Kind == kindSQLite {
		fp += "|" + statFP(abs+"-wal")
	}
	if c, ok := s.cache[rel]; ok && c.FP == fp && c.SHA == e.SHA {
		return false, nil
	}
	if e.Kind == kindPlain {
		if sha, _, err := s.hashItem(item{rel: rel, abs: abs, fp: fp}); err == nil && sha == e.SHA {
			os.Chmod(abs, fs.FileMode(e.Mode))
			return false, nil
		}
	}
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		return false, err
	}
	tmp, err := s.download(ctx, rel, e, filepath.Dir(abs))
	if err != nil {
		return false, err
	}
	if e.Mode != 0 {
		os.Chmod(tmp, fs.FileMode(e.Mode))
	}
	if e.MTime != 0 {
		t := time.Unix(0, e.MTime)
		os.Chtimes(tmp, t, t)
	}
	if e.Kind == kindSQLite {
		// A leftover WAL from this box's older copy would be replayed
		// into the new file and corrupt it.
		os.Remove(abs + "-wal")
		os.Remove(abs + "-shm")
	}
	if err := os.Rename(tmp, abs); err != nil {
		os.Remove(tmp)
		return false, err
	}
	fp = statFP(abs)
	if e.Kind == kindSQLite {
		fp += "|" + statFP(abs+"-wal")
	}
	s.cache[rel] = cacheEnt{FP: fp, SHA: e.SHA, Size: e.Size}
	return true, nil
}

// download fetches a blob into dir, checking it against the manifest hash so
// a torn or foreign upload is caught here and not inside bb.
func (s *Syncer) download(ctx context.Context, rel string, e Entry, dir string) (string, error) {
	os.MkdirAll(dir, 0o700)
	body, _, err := s.b.Open(ctx, e.blob(rel))
	if err != nil {
		return "", err
	}
	defer body.Close()
	f, err := os.CreateTemp(dir, ".*.bbd-tmp")
	if err != nil {
		return "", err
	}
	h := sha256.New()
	_, err = io.Copy(io.MultiWriter(f, h), lz4.NewReader(body))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil && hex.EncodeToString(h.Sum(nil)) != e.SHA {
		err = fmt.Errorf("hash mismatch")
	}
	if err != nil {
		os.Remove(f.Name())
		return "", err
	}
	return f.Name(), nil
}
