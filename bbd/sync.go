package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash/maphash"
	"io"
	"io/fs"
	"log/slog"
	"maps"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Entry is one mirrored file or session in the manifest. Paths are relative
// to $HOME so the two boxes can disagree on where home is.
type Entry struct {
	Size     int64     `json:"size"`
	MTime    int64     `json:"mtime"` // unix ns
	SHA      string    `json:"sha256,omitempty"`
	Mode     uint32    `json:"mode,omitempty"`
	Kind     string    `json:"kind,omitempty"` // "", "sqlite", "append", "devin", "link"
	Link     string    `json:"link,omitempty"`
	Blob     *BlobRef  `json:"blob,omitempty"`
	Segments []BlobRef `json:"segments,omitempty"`
}

const (
	manifestKey      = "manifest.json"
	manifestVersion  = 4
	maxDeltaSegments = 32
	// fileChunkCount is how many chunks the file table is split into for
	// every entry but a session's (see hotChunkCount for those). It is
	// part of the manifest layout, as is the hash in fileChunkOf: an
	// entry is found, and replaced, in the chunk the two name. With either
	// changed, an updated entry would land in another chunk while its old
	// copy stayed behind, and loadFiles would merge the two in no set
	// order. Changing either needs a new manifestVersion.
	fileChunkCount = 256
	// hotChunkCount is how many further chunks hold the entries that change
	// on every pass while they are in use: session logs and Devin sessions.
	// A chunk is uploaded whole when one entry in it changes. Among the
	// other files, an active log took the 340 entries of its chunk along
	// on every pass (19 KB for one appended line at 88,000 files); here it
	// shares a chunk only with other sessions. Part of the layout too.
	hotChunkCount = 64
	chunkCount    = fileChunkCount + hotChunkCount
)

// Manifest is the root object of a snapshot. manifest.json itself stays
// small: the file table, which has one entry per mirrored file, lives in the
// packs as chunkCount content-addressed chunks (fileChunkCount of them for
// files, hotChunkCount more for session entries), and manifest.json holds
// only their refs. A pass therefore uploads the chunks whose entries changed
// and not the whole table (40 MB for the 88,000 files of a real ~/.bb).
type Manifest struct {
	Version    int           `json:"version"`
	Epoch      int64         `json:"epoch"`
	PackSeq    int64         `json:"pack_seq"`
	UploadedAt time.Time     `json:"uploaded_at"`
	BBDB       *BBDBManifest `json:"bb_db,omitempty"`
	// FileChunks maps a chunk number to the blob with that chunk's entries
	// (a JSON object, path -> Entry). A chunk with no entries has no ref.
	FileChunks map[int]BlobRef  `json:"file_chunks,omitempty"`
	PackSizes  map[string]int64 `json:"pack_sizes,omitempty"`

	// Files is the file table in memory: loadFiles fills it from
	// FileChunks, and Upload and compaction keep the two in step.
	Files map[string]Entry `json:"-"`
}

// fileChunkOf says which chunk an entry belongs to. It depends on the path
// and on whether the entry is of a kind that changes all the time, so adding
// or removing a file touches one chunk.
func fileChunkOf(rel, kind string) int {
	h := uint32(2166136261) // FNV-1a
	for i := 0; i < len(rel); i++ {
		h = (h ^ uint32(rel[i])) * 16777619
	}
	if kind == kindAppend || kind == kindDevin {
		return fileChunkCount + int(h%hotChunkCount)
	}
	return int(h % fileChunkCount)
}

// packFileChunks returns the chunk refs for files. A chunk for which dirty
// is false keeps its ref from prev; the others are encoded again and added
// to pw.
func packFileChunks(pw *PackWriter, files map[string]Entry, prev map[int]BlobRef, dirty *[chunkCount]bool) (map[int]BlobRef, error) {
	if *dirty == ([chunkCount]bool{}) && (len(prev) > 0 || len(files) == 0) {
		return prev, nil // the table did not change
	}
	out := make(map[int]BlobRef, len(prev))
	var parts [chunkCount]map[string]Entry
	for rel, e := range files {
		c := fileChunkOf(rel, e.Kind)
		if _, has := prev[c]; has && !dirty[c] {
			continue
		}
		if parts[c] == nil {
			parts[c] = map[string]Entry{}
		}
		parts[c][rel] = e
	}
	for c := range chunkCount {
		if ref, has := prev[c]; has && !dirty[c] {
			out[c] = ref
			continue
		}
		if len(parts[c]) == 0 {
			continue
		}
		raw, err := json.Marshal(parts[c]) // map keys are sorted, so equal chunks encode equal
		if err != nil {
			return nil, err
		}
		ref, err := pw.AddBytes(raw)
		if err != nil {
			return nil, err
		}
		out[c] = ref
	}
	return out, nil
}

// loadFiles fills m.Files from the chunks m.FileChunks names.
func loadFiles(ctx context.Context, b *Bucket, m *Manifest) error {
	m.Files = map[string]Entry{}
	refs := make([]BlobRef, 0, len(m.FileChunks))
	for _, ref := range m.FileChunks {
		refs = append(refs, ref)
	}
	var mu sync.Mutex
	return FetchBlobs(ctx, b, refs, packWorkers, func(_ int, raw []byte) error {
		var part map[string]Entry
		if err := json.Unmarshal(raw, &part); err != nil {
			return fmt.Errorf("decode file table chunk: %w", err)
		}
		mu.Lock()
		maps.Copy(m.Files, part)
		mu.Unlock()
		return nil
	})
}

// loadManifest reads manifest.json and its file table. A bucket with no
// manifest yet gives an empty one.
func loadManifest(ctx context.Context, b *Bucket) (*Manifest, string, error) {
	var m Manifest
	etag, err := b.GetJSON(ctx, manifestKey, &m)
	if errors.Is(err, errNotFound) {
		return &Manifest{Version: manifestVersion, Files: map[string]Entry{}}, "", nil
	}
	if err != nil {
		return nil, "", err
	}
	// A layout this bbd does not know would be half-understood on restore
	// and then overwritten by the next upload.
	if m.Version != manifestVersion {
		return nil, "", fmt.Errorf("manifest.json has layout version %d, this bbd reads version %d; use the same bbd on both boxes", m.Version, manifestVersion)
	}
	if err := loadFiles(ctx, b, &m); err != nil {
		return nil, "", fmt.Errorf("read file table: %w", err)
	}
	return &m, etag, nil
}

const (
	kindPlain  = ""
	kindSQLite = "sqlite"
	kindAppend = "append"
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
	FP      string             `json:"fp"`
	SHA     string             `json:"sha"`
	Applied []string           `json:"applied,omitempty"` // applied segment SHAs for devin
	DevinWM map[string]tableWM `json:"devin_wm,omitempty"`
	// Pending is the chain a manifest write in flight gives a Devin
	// session; see notePending.
	Pending []string `json:"pending,omitempty"`
}

// Syncer mirrors bb.db (as 64 KB content-addressed blocks), ~/.bb, and
// referenced agent sessions to immutable packfiles in the bucket.
type Syncer struct {
	home  string
	cut   int // see homeCut
	state string
	b     *Bucket
	log   *slog.Logger
	// cache maps rel -> fingerprint and hash from the last time we read the
	// item, so an unchanged file or session is never read again.
	cache map[string]cacheEnt
	// staged holds the cache entries for what the current pass packed. Those
	// bytes are in the bucket only once the pass's manifest is written, so
	// Upload merges staged into cache after that PUT and drops it otherwise.
	staged map[string]cacheEnt
	// cacheDirty says the cache in memory differs from cache.json, and
	// cacheSaved when cache.json was last written. devinDirty says a Devin
	// entry changed since devin.json was written.
	devinDirty bool
	cacheDirty bool
	cacheSaved time.Time

	// bb.db block recipe and dirty-check fingerprint of the last manifest
	// this box wrote or restored. Never ahead of the bucket.
	bbRecipe *BlockRecipe
	bbFP     string
	// bbFast[i] is an in-process hash of block i as bbRecipe has it. A scan
	// compares it first and pays for SHA-256 only on the blocks that
	// differ. It is a filter for clean blocks and nothing else: recipes and
	// packs stay keyed by SHA-256.
	bbFast []uint64
	bbSeed maphash.Seed

	// failed lists what the last Upload could not read. The bucket keeps
	// its older copy of each, which is right under a live bb and wrong for
	// the final pass before a release. unreadDirs are the paths among them
	// that could not be listed: what the manifest has below one is unknown
	// to this pass, not gone.
	failed     []string
	unreadDirs []string

	// enc is the pair of zstd encoders every pass of this syncer packs with.
	enc packEncoders

	// bbItems is how many items the last walk of ~/.bb found. present is
	// the set of local paths, kept between the passes that need one.
	bbItems int
	present map[string]struct{}

	// pending says some cache entry may carry a pending chain. Only a Devin
	// entry ever does, and only after a manifest write whose answer was
	// lost, so settlePending looks through the cache, one entry per
	// mirrored file, only when this is set.
	pending bool

	// tooLarge is the files a pass has warned it leaves out, with the size
	// each had then.
	tooLarge map[string]int64

	// devinSeen is what devinItems last answered, and devinKey the state
	// of sessions.db it answered for.
	devinKey  string
	devinSeen []item

	// devinFull is the Devin tables a pass has warned it cannot send as
	// deltas (devinTable.tracked).
	devinFull map[string]bool

	// packSeq is the highest pack sequence this process has handed out;
	// see packNamer. packTag is this syncer's part of every pack key it
	// writes; see taggedPackKey.
	packSeq int64
	packTag string
}

// homeCut is how much a walk cuts off the front of a path under home to get
// the path relative to home: home and the separator after it. The root
// directory already ends in its separator, and "." (what an empty home
// cleans to) is no part of the paths under it.
func homeCut(home string) int {
	switch {
	case home == ".":
		return 0
	case strings.HasSuffix(home, string(filepath.Separator)):
		return len(home)
	}
	return len(home) + 1
}

func newSyncer(home, state string, b *Bucket, log *slog.Logger) *Syncer {
	s := &Syncer{home: filepath.Clean(home), state: state, b: b, log: log, cache: map[string]cacheEnt{}, bbSeed: maphash.MakeSeed()}
	s.cut = homeCut(s.home)
	var tag [4]byte
	rand.Read(tag[:])
	s.packTag = hex.EncodeToString(tag[:])
	if f, err := os.ReadFile(filepath.Join(state, "cache.json")); err == nil {
		_ = json.Unmarshal(f, &s.cache)
	}
	// devin.json is the newer word on every Devin entry: it is written with
	// each delta, cache.json only now and then.
	if f, err := os.ReadFile(filepath.Join(state, "devin.json")); err == nil {
		var devin map[string]cacheEnt
		if json.Unmarshal(f, &devin) == nil {
			for rel := range s.cache {
				if isDevinRel(rel) {
					delete(s.cache, rel)
				}
			}
			maps.Copy(s.cache, devin)
		}
	}
	for _, ce := range s.cache {
		if len(ce.Pending) > 0 {
			s.pending = true
			break
		}
	}
	return s
}

func isDevinRel(rel string) bool { return strings.HasPrefix(rel, "@devin/") }

// saveCache writes the whole cache: cache.json, and devin.json beside it.
func (s *Syncer) saveCache() {
	b, _ := json.Marshal(s.cache)
	if err := writeFileAtomic(filepath.Join(s.state, "cache.json"), b, false); err != nil {
		s.log.Warn("save cache", "err", err)
	}
	if err := s.saveDevin(); err != nil {
		s.log.Warn("save devin cache", "err", err)
	}
	s.cacheDirty, s.cacheSaved = false, time.Now()
}

// saveDevin writes the Devin entries alone, to devin.json. They are a few
// hundred KB at most, where cache.json is 20 MB for a real ~/.bb, and unlike
// a file's fingerprint they must not wait: a Devin entry records which
// segments of the session's chain this box holds, and restore applies the
// rest. With the manifest ahead of the disk, an owner that died and later
// took the session back would apply a delta to rows it wrote itself, and a
// table without a unique key (Devin's prompt_history) would get them twice.
func (s *Syncer) saveDevin() error {
	return s.writeDevin(s.devinEntries())
}

// devinEntries picks the Devin entries out of the cache, which is one walk
// over an entry per mirrored file.
func (s *Syncer) devinEntries() map[string]cacheEnt {
	devin := map[string]cacheEnt{}
	for rel, ce := range s.cache {
		if isDevinRel(rel) {
			devin[rel] = ce
		}
	}
	return devin
}

func (s *Syncer) writeDevin(devin map[string]cacheEnt) error {
	b, _ := json.Marshal(devin)
	return writeFileAtomic(filepath.Join(s.state, "devin.json"), b, false)
}

// cacheSaveEvery bounds how often an upload pass writes cache.json for file
// entries. The file is about 230 bytes per mirrored file, 20 MB for a real
// ~/.bb, and a pass that changed one file would otherwise write all of it
// again every minute. For a file, what a crash loses is its fingerprint: it
// is read once more and found to be in the bucket already.
//
// A Devin entry is not covered by the interval; see saveDevin.
var cacheSaveEvery = 10 * time.Minute

// flushCache writes the cache now if it has unsaved entries.
func (s *Syncer) flushCache() {
	if s.cacheDirty {
		s.saveCache()
	}
}

// bbSkip says which parts of ~/.bb never sync via plain file mirroring:
// bb.db (synced as 64 KB blocks), per-box runtime state, and SQLite sidecars.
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
	// The last three are a restore's staging copy and what SQLite puts
	// beside it while it is checked: a take that is killed leaves them.
	return strings.HasSuffix(base, ".db-wal") || strings.HasSuffix(base, ".db-shm") ||
		strings.HasSuffix(base, ".db-journal") || strings.HasSuffix(base, ".bbd-tmp") ||
		strings.HasSuffix(base, ".bbd-tmp-wal") || strings.HasSuffix(base, ".bbd-tmp-shm")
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
	return fpOf(fi)
}

// fpOf is the change fingerprint of a file: size, mtime, and mode.
func fpOf(fi fs.FileInfo) string {
	b := make([]byte, 0, 40)
	b = strconv.AppendInt(b, fi.Size(), 10)
	b = append(b, ':')
	b = strconv.AppendInt(b, fi.ModTime().UnixNano(), 10)
	b = append(b, ':')
	b = strconv.AppendUint(b, uint64(fi.Mode()), 8)
	return string(b)
}

// unread records a path an upload pass could not read. "It is not there" is
// not such a case: files and directories vanish under a live bb all the
// time, and then they are simply gone.
func (s *Syncer) unread(rel string, err error) {
	if err == nil || errors.Is(err, fs.ErrNotExist) {
		return
	}
	s.failed = append(s.failed, rel+": "+err.Error())
	s.unreadDirs = append(s.unreadDirs, rel)
}

// underUnread says p is, or lies below, a path this pass could not read.
func (s *Syncer) underUnread(p string) bool {
	for _, dir := range s.unreadDirs {
		if p == dir || strings.HasPrefix(p, dir+"/") {
			return true
		}
	}
	return false
}

// walkPlain lists files under root (or root itself) as items keyed by their
// path relative to $HOME; root must lie under s.home. hint is how many items
// to expect. onErr, when not nil, is told each path that could not be read;
// the walk goes on without it.
func (s *Syncer) walkPlain(root string, hint int, onErr func(rel string, err error)) []item {
	out := make([]item, 0, hint)
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		// Every path the walk hands over starts with s.home in clean form,
		// so the relative path is what follows; see homeCut. filepath.Rel
		// cleans both paths again for every file.
		rel := filepath.ToSlash(p[s.cut:])
		if err != nil {
			// root itself, or a directory that could not be listed.
			if onErr != nil {
				onErr(rel, err)
			}
			return nil
		}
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
			if onErr != nil {
				onErr(rel, err)
			}
			return nil
		}
		it := item{rel: rel, abs: p, size: fi.Size(), mtime: fi.ModTime().UnixNano(), mode: uint32(fi.Mode().Perm())}
		switch {
		case fi.Mode()&fs.ModeSymlink != 0:
			// A link that is gone or unreadable by now is an item that
			// could not be read. With its error dropped it went up as a
			// link to "", which no take can make.
			link, err := os.Readlink(p)
			if err != nil {
				if onErr != nil {
					onErr(rel, err)
				}
				return nil
			}
			it.kind, it.link = kindLink, link
			it.fp = "link:" + it.link
		case !fi.Mode().IsRegular():
			return nil // sockets, fifos
		case strings.HasPrefix(rel, ".bb/") && strings.HasSuffix(p, ".db") && isSQLite(p):
			// The main file alone is not the database while a -wal is
			// live, so the fingerprint covers both.
			it.kind = kindSQLite
			it.fp = fpOf(fi) + "|" + statFP(p+"-wal")
		default:
			// fi is the lstat the walk already did; no second one.
			it.fp = fpOf(fi)
		}
		out = append(out, it)
		return nil
	})
	return out
}

func (s *Syncer) collect() ([]item, []string, error) {
	items := s.walkPlain(filepath.Join(s.home, ".bb"), s.bbItems, s.unread)
	s.bbItems = len(items)
	sess, missing, err := s.sessionItems()
	if err != nil {
		return nil, nil, err
	}
	return append(items, sess...), missing, nil
}

func hashFile(path string) (string, int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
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

// Upload syncs bb.db (as 64 KB content-addressed blocks), ~/.bb files, and
// referenced agent sessions into immutable pack objects (one, unless the
// pass has more than packMaxBytes to send) and atomically advances
// manifest.json via If-Match. check is polled between items and
// bb.db blocks; when it returns an error the pass ends with that error and
// writes no manifest.
func (s *Syncer) Upload(ctx context.Context, remote *Manifest, etag *string, epoch int64, check func() error) (int, error) {
	if err := staleEpoch(remote, epoch); err != nil {
		return 0, err
	}
	if remote.Files == nil {
		remote.Files = map[string]Entry{}
	}
	// Before this pass writes down a chain of its own: see settlePending.
	if err := s.settlePending(remote); err != nil {
		return 0, fmt.Errorf("save devin.json: %w", err)
	}
	// What is pending after that. The chains this pass notes itself are
	// pending only until its manifest write is answered.
	unsettled := s.pending
	seq := max(remote.PackSeq, s.packSeq)
	// The index of every live blob is built on the first Add, so a pass
	// that finds nothing to pack does not build it. By then syncBBDB has
	// loaded the committed recipe if it was not in memory.
	pw := newPackWriter(ctx, s.b, s.packNamer(epoch, &seq), filepath.Join(s.state, "tmp"), func() map[string]BlobRef {
		return collectKnownBlobs(remote, s.bbRecipe)
	})
	pw.enc = &s.enc
	defer pw.Abort()
	s.staged = map[string]cacheEnt{}
	s.failed, s.unreadDirs = nil, nil

	// 1. bb.db 64 KB block diff.
	bbManifest, bbNext, bbDirty, err := s.syncBBDB(ctx, remote.BBDB, pw, check)
	if err != nil {
		return 0, fmt.Errorf("sync bb.db: %w", err)
	}
	bbChanged := bbNext != nil

	// 2. ~/.bb files + referenced agent sessions (single-pass read + pack).
	items, missing, err := s.collect()
	if err != nil {
		return 0, err
	}
	// The pass changes remote.Files in place and remembers what it replaced.
	// Unless the manifest that carries the changes gets written, they are
	// taken back, so the table is never ahead of the bucket. A copy of the
	// table for every pass that changed one entry was 16 MB at 88,000 files.
	type was struct {
		e   Entry
		had bool
	}
	undo := map[string]was{}
	published := false
	defer func() {
		if published {
			return
		}
		for rel, w := range undo {
			if w.had {
				remote.Files[rel] = w.e
			} else {
				delete(remote.Files, rel)
			}
		}
	}()
	var dirtyChunk [chunkCount]bool
	touch := func(rel string) {
		if _, ok := undo[rel]; !ok {
			e, had := remote.Files[rel]
			undo[rel] = was{e, had}
			if had {
				dirtyChunk[fileChunkOf(rel, e.Kind)] = true
			}
		}
	}
	set := func(rel string, e Entry) {
		touch(rel)
		remote.Files[rel] = e
		dirtyChunk[fileChunkOf(rel, e.Kind)] = true
	}
	changedFiles := 0
	met := 0 // remote entries that have an item behind them
	total := len(remote.Files)

	for _, it := range items {
		// A stopped pass publishes nothing: the lease may already be
		// someone else's, and a half-read tree is not a state bb was in.
		if err := check(); err != nil {
			return 0, err
		}
		old, hasOld := remote.Files[it.rel]
		if hasOld {
			met++
		}
		ce, hasCache := s.cache[it.rel]

		// Fast path: fingerprint unchanged and remote already has this entry
		// with matching metadata.
		if hasOld && hasCache && ce.FP == it.fp && old.Kind == it.kind && old.Mode == it.mode && old.Link == it.link && entryHasContent(old) {
			continue
		}

		e, changed, err := s.packItem(it, old, hasOld, ce, pw)
		if err != nil {
			// Files vanish under a live bb all the time, and a busy SQLite
			// can refuse a read. Retry next pass and keep the bucket's copy.
			if errors.Is(err, errTooLarge) {
				// This one will not go away, and nothing waits for it: the
				// file stays on this box, where restore leaves it alone.
				// It is said once for a file and its size, not on every
				// pass for as long as the file is there.
				if size, said := s.tooLarge[it.rel]; said && size == it.size {
					s.log.Debug("skip", "path", it.rel, "err", err)
					continue
				}
				if s.tooLarge == nil {
					s.tooLarge = map[string]int64{}
				}
				s.tooLarge[it.rel] = it.size
				s.log.Warn("skip", "path", it.rel, "err", err)
				continue
			}
			s.log.Debug("skip", "path", it.rel, "err", err)
			s.failed = append(s.failed, it.rel+": "+err.Error())
			continue
		}
		if changed {
			set(it.rel, e)
			changedFiles++
		}
	}

	// What the manifest has and this box no longer does. Items are unique by
	// path, so when every remote entry was met above there is nothing to
	// look for, and the set of local paths is not built.
	// gone is the paths this pass takes out of the manifest. Their cache
	// entries go when the manifest is written, not before: until then the
	// bucket still has the entries they belong to.
	var gone []string
	if met < total {
		if s.present == nil {
			s.present = make(map[string]struct{}, len(items))
		}
		clear(s.present)
		for _, it := range items {
			s.present[it.rel] = struct{}{}
		}
		keepSession := sessionKeep(missing)
		for p := range remote.Files {
			if _, ok := s.present[p]; ok || keepSession(p) || s.underUnread(p) {
				continue
			}
			touch(p)
			delete(remote.Files, p)
			gone = append(gone, p)
		}
	}
	deleted := len(gone)
	if !bbChanged && changedFiles == 0 && deleted == 0 {
		// Everything read this pass matches what the bucket already has.
		s.commitStaged()
		return 0, nil
	}

	fileChunks, err := packFileChunks(pw, remote.Files, remote.FileChunks, &dirtyChunk)
	if err != nil {
		return 0, err
	}

	packs, err := pw.Finish()
	if err != nil {
		return 0, err
	}

	m := &Manifest{
		Version:    manifestVersion,
		Epoch:      epoch,
		PackSeq:    seq,
		UploadedAt: time.Now().UTC(),
		BBDB:       bbManifest,
		FileChunks: fileChunks,
		Files:      remote.Files,
	}
	live := collectLivePacks(m)
	m.PackSizes = make(map[string]int64, len(remote.PackSizes)+1)
	for p, sz := range remote.PackSizes {
		if live[p] {
			m.PackSizes[p] = sz
		}
	}
	var uploaded int64
	for _, p := range packs {
		m.PackSizes[p.Key] = p.Size
		uploaded += p.Size
	}

	// Without the intent on disk the manifest must not go out: see notePending.
	if err := s.notePending(); err != nil {
		return 0, fmt.Errorf("save devin.json before the manifest write: %w", err)
	}
	ne, err := s.b.PutJSON(ctx, manifestKey, m, *etag, *etag == "")
	if err != nil {
		return 0, fmt.Errorf("%w: %w", errManifestWrite, err)
	}
	*remote, *etag = *m, ne
	published = true
	if bbChanged {
		s.bbRecipe, s.bbFP, s.bbFast = bbNext.recipe, bbNext.fp, bbNext.fast
	}
	for _, p := range gone {
		if _, ok := s.cache[p]; ok {
			delete(s.cache, p)
			s.cacheDirty = true
			s.devinDirty = s.devinDirty || isDevinRel(p)
		}
	}
	s.commitStaged()
	s.pending = unsettled // the chains noted above are held now
	s.log.Info("uploaded", "bb_blocks", bbDirty, "files", changedFiles, "deleted", deleted, "packs", len(packs), "pack_bytes", uploaded)
	return bbDirty + changedFiles + deleted, nil
}

// errManifestWrite wraps what the manifest PUT of a pass returned. Unless
// that is errPrecondition, the write may have landed all the same.
var errManifestWrite = errors.New("write manifest")

// staleEpoch refuses to write over a manifest from a later tenure. A take
// stamps manifest.json with its epoch as it fences it. A box that read the
// manifest after that holds a current ETag, so the ETag alone would let it
// publish; the epoch says its lease is gone.
func staleEpoch(remote *Manifest, epoch int64) error {
	if remote.Epoch > epoch {
		return fmt.Errorf("%w: manifest.json is from epoch %d, this box holds epoch %d", errStop, remote.Epoch, epoch)
	}
	return nil
}

// packNamer returns the function a PackWriter calls for each pack it opens.
// Every pack gets the sequence number after *seq, which starts at the highest
// one the manifest or this process has used. A pass that failed after a pack
// PUT (or whose manifest PUT landed with the response lost) leaves an object
// under its key, so no key is ever handed out twice.
func (s *Syncer) packNamer(epoch int64, seq *int64) func() string {
	return func() string {
		*seq++
		s.packSeq = *seq
		return taggedPackKey(epoch, *seq, s.packTag)
	}
}

// notePending writes down, before the manifest PUT, the chain that PUT gives
// each Devin session this pass exported. The chain a box holds is saved
// right after the PUT, but a crash can fall between the two. Restore would
// then find the manifest one delta ahead of the disk and apply that delta to
// rows this box wrote itself. With the intent on disk first, restore counts
// a chain the manifest carries as held when it is either the saved one or
// the pending one; if the PUT never landed, the pending chain matches
// nothing and is ignored. An intent that cannot be written is an error, and
// the pass ends there.
func (s *Syncer) notePending() error {
	noted := false
	for rel, st := range s.staged {
		if len(st.Applied) > 0 {
			ce := s.cache[rel]
			ce.Pending = st.Applied
			s.cache[rel], noted = ce, true
		}
	}
	if !noted {
		return nil
	}
	s.pending = true
	return s.saveDevin()
}

// settlePending records as held a pending chain that did land. A manifest
// write whose answer was lost leaves the chain it published on record only
// as pending. The daemon then re-reads the manifest, and when the manifest
// carries exactly that chain, the write landed and its rows are this box's
// own. The pass about to run exports the session again and puts its own
// chain in Pending; with the old one gone from there and never in Applied,
// a stop before that pass's write would leave nothing to say that this box
// has those rows, and the take back would apply them a second time.
//
// The watermark of the chain went with the pass that failed, so the entry
// keeps none and the next segment is a full one.
func (s *Syncer) settlePending(remote *Manifest) error {
	if !s.pending {
		return nil
	}
	settled, left := false, false
	for rel, ce := range s.cache {
		if len(ce.Pending) == 0 {
			continue
		}
		if e, ok := remote.Files[rel]; !ok || !sameSegSHAs(e.Segments, ce.Pending) {
			left = true
			continue
		}
		ce.Applied, ce.Pending, ce.DevinWM = ce.Pending, nil, nil
		s.cache[rel], settled = ce, true
	}
	s.pending = left
	if !settled {
		return nil
	}
	return s.saveDevin()
}

// commitStaged makes the pass's cache entries real. Call it only when the
// bucket holds the bytes they describe.
func (s *Syncer) commitStaged() {
	for rel, ce := range s.staged {
		s.cache[rel] = ce
		s.cacheDirty = true
		s.devinDirty = s.devinDirty || isDevinRel(rel)
	}
	s.staged = nil
	// An idle pass leaves nothing dirty and writes nothing. File entries
	// wait for cacheSaveEvery; Devin entries go to devin.json at once.
	if s.cacheDirty && time.Since(s.cacheSaved) >= cacheSaveEvery {
		s.saveCache()
	} else if s.devinDirty {
		// If this fails, the pending chain notePending wrote still names
		// what the bucket holds.
		if err := s.saveDevin(); err != nil {
			s.log.Warn("save devin cache", "err", err)
		}
	}
	s.devinDirty = false
}

func entryHasContent(e Entry) bool {
	switch e.Kind {
	case kindLink:
		return true
	case kindAppend, kindDevin, kindSQLite:
		return len(e.Segments) > 0
	default:
		return e.Blob != nil && e.Blob.Pack != ""
	}
}

// maxItemBytes is the largest file bbd takes as one blob, which is how a
// plain file and a session log are sent. A blob sits in one pack, and a
// pack is one PUT, which R2 and S3 cap at 5 GiB. Past that the bucket
// refuses the pack, and with it every other change of the pass, again on
// each retry. SQLite databases (bb.db, a plugin's *.db) are sent as 64 KB
// blocks and are not under this limit.
//
// A larger file is left out of the pass and stays on the box that has it;
// see keptHere for the other half.
var maxItemBytes int64 = 4 << 30

// keptHere says fi, the file at an entry's path (nil when nothing is there),
// is one upload leaves out for its size. It was never in the bucket, so what
// the manifest says of its path, nothing or an older copy from before it
// grew, is not about this file: restore neither removes it nor writes over
// it. Removing it was how a hand-over and the take back lost the file.
func keptHere(fi fs.FileInfo) bool {
	return fi != nil && fi.Mode().IsRegular() && fi.Size() > maxItemBytes
}

var errTooLarge = errors.New("too large to sync")

func (s *Syncer) packItem(it item, old Entry, hasOld bool, ce cacheEnt, pw *PackWriter) (Entry, bool, error) {
	if (it.kind == kindPlain || it.kind == kindAppend) && it.size > maxItemBytes {
		return Entry{}, false, fmt.Errorf("%w: %d bytes, and one file may be at most %d", errTooLarge, it.size, maxItemBytes)
	}
	switch it.kind {
	case kindLink:
		sum := sha256.Sum256([]byte(it.link))
		sha := hex.EncodeToString(sum[:])
		e := Entry{MTime: it.mtime, SHA: sha, Mode: it.mode, Kind: kindLink, Link: it.link}
		s.staged[it.rel] = cacheEnt{FP: it.fp, SHA: sha}
		changed := !hasOld || old.Kind != kindLink || old.Link != e.Link
		return e, changed, nil

	case kindAppend:
		return s.packAppend(it, old, hasOld, pw)

	case kindDevin:
		return s.packDevin(it, old, hasOld, ce, pw)

	case kindSQLite:
		return s.packSQLite(it, old, hasOld, pw)

	default: // kindPlain
		r, err := os.Open(it.abs)
		if err != nil {
			return Entry{}, false, err
		}
		defer r.Close()
		ref, err := pw.AddReader(r)
		if err != nil {
			return Entry{}, false, err
		}
		e := Entry{Size: ref.Size, MTime: it.mtime, SHA: ref.SHA, Mode: it.mode, Kind: it.kind, Blob: &ref}
		s.staged[it.rel] = cacheEnt{FP: it.fp, SHA: ref.SHA}
		changed := !hasOld || old.SHA != e.SHA || old.Mode != e.Mode || old.Kind != e.Kind || old.Blob == nil
		return e, changed, nil
	}
}

// packSQLite sends a plugin's SQLite database the way bb.db is sent: read in
// one snapshot (readDBBlocks) and cut into 64 KB blocks, each a blob
// of its own. A block the bucket already has costs its hash and nothing
// more, so a pass uploads the blocks a write touched. The blocks are the
// entry's segments, in file order.
func (s *Syncer) packSQLite(it item, old Entry, hasOld bool, pw *PackWriter) (Entry, bool, error) {
	var segs []BlobRef
	pw.Hold() // the scan runs inside a read transaction; see syncBBDB
	size, _, _, err := readDBBlocks(it.abs, bbBlockSize, func(_ int, blk []byte) error {
		ref, err := pw.AddBytes(blk)
		segs = append(segs, ref)
		return err
	})
	if rerr := pw.Release(); err == nil {
		err = rerr
	}
	if err != nil {
		return Entry{}, false, err
	}
	e := Entry{Size: size, MTime: it.mtime, SHA: chainSHA(segs), Mode: it.mode, Kind: kindSQLite, Segments: segs}
	s.staged[it.rel] = cacheEnt{FP: it.fp, SHA: e.SHA}
	changed := !hasOld || old.SHA != e.SHA || old.Mode != e.Mode || old.Kind != e.Kind
	return e, changed, nil
}

// packAppend uploads only the trailing bytes of an append-only .jsonl file
// when its prefix still matches old.SHA. Falls back to a single fresh segment
// on truncation, rewrite, or after maxDeltaSegments.
func (s *Syncer) packAppend(it item, old Entry, hasOld bool, pw *PackWriter) (Entry, bool, error) {
	f, err := os.Open(it.abs)
	if err != nil {
		return Entry{}, false, err
	}
	defer f.Close()

	if hasOld && old.Kind == kindAppend && len(old.Segments) > 0 && len(old.Segments) < maxDeltaSegments && old.Size > 0 && it.size >= old.Size {
		h := sha256.New()
		n, err := io.CopyN(h, f, old.Size)
		if err == nil && n == old.Size && hex.EncodeToString(h.Sum(nil)) == old.SHA {
			if it.size == old.Size {
				// Content is identical (only mtime/mode changed).
				e := old
				e.MTime, e.Mode = it.mtime, it.mode
				s.staged[it.rel] = cacheEnt{FP: it.fp, SHA: e.SHA}
				return e, e.Mode != old.Mode, nil
			}
			// Stream only the appended suffix into pw while updating full SHA.
			ref, err := pw.AddReader(io.TeeReader(f, h))
			if err != nil {
				return Entry{}, false, err
			}
			fullSHA := hex.EncodeToString(h.Sum(nil))
			segs := append(append([]BlobRef(nil), old.Segments...), ref)
			e := Entry{
				Size:     old.Size + ref.Size,
				MTime:    it.mtime,
				SHA:      fullSHA,
				Mode:     it.mode,
				Kind:     kindAppend,
				Segments: segs,
			}
			s.staged[it.rel] = cacheEnt{FP: it.fp, SHA: e.SHA}
			return e, true, nil
		}
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			return Entry{}, false, err
		}
	}

	ref, err := pw.AddReader(f)
	if err != nil {
		return Entry{}, false, err
	}
	e := Entry{
		Size:     ref.Size,
		MTime:    it.mtime,
		SHA:      ref.SHA,
		Mode:     it.mode,
		Kind:     kindAppend,
		Segments: []BlobRef{ref},
	}
	s.staged[it.rel] = cacheEnt{FP: it.fp, SHA: e.SHA}
	// One fresh segment in place of several is a change too, even when the
	// bytes are the same: the blob just packed is only live if the manifest
	// names it.
	changed := !hasOld || old.SHA != e.SHA || old.Mode != e.Mode || old.Kind != e.Kind || len(old.Segments) != 1
	return e, changed, nil
}

// packDevin exports either a small incremental delta segment or a fresh full
// snapshot segment for one Devin session.
func (s *Syncer) packDevin(it item, old Entry, hasOld bool, ce cacheEnt, pw *PackWriter) (Entry, bool, error) {
	var prevWM map[string]tableWM
	canDelta := hasOld && old.Kind == kindDevin && len(old.Segments) > 0 && len(old.Segments) < maxDeltaSegments && len(ce.DevinWM) > 0 && sameSegSHAs(old.Segments, ce.Applied)
	if canDelta {
		prevWM = ce.DevinWM
	}

	var buf bytes.Buffer
	newWM, mode, err := s.exportDevinDelta(it.abs, prevWM, &buf)
	if err != nil {
		return Entry{}, false, err
	}
	ref, err := pw.AddBytes(buf.Bytes())
	if err != nil {
		return Entry{}, false, err
	}

	var segs []BlobRef
	var totalSize int64
	if mode == "delta" && canDelta {
		segs = append(append([]BlobRef(nil), old.Segments...), ref)
		totalSize = old.Size + ref.Size
	} else {
		segs = []BlobRef{ref}
		totalSize = ref.Size
	}
	sha := chainSHA(segs)
	applied := make([]string, len(segs))
	for i, seg := range segs {
		applied[i] = seg.SHA
	}
	e := Entry{
		Size:     totalSize,
		MTime:    it.mtime,
		SHA:      sha,
		Kind:     kindDevin,
		Segments: segs,
	}
	s.staged[it.rel] = cacheEnt{FP: it.fp, SHA: sha, Applied: applied, DevinWM: newWM}
	changed := !hasOld || old.SHA != e.SHA || old.Kind != kindDevin || len(old.Segments) != len(segs)
	return e, changed, nil
}

func chainSHA(segs []BlobRef) string {
	h := sha256.New()
	for _, seg := range segs {
		h.Write([]byte(seg.SHA))
		h.Write([]byte{';'})
	}
	return hex.EncodeToString(h.Sum(nil))
}

func sameSegSHAs(segs []BlobRef, applied []string) bool {
	if len(segs) != len(applied) {
		return false
	}
	for i := range segs {
		if segs[i].SHA != applied[i] {
			return false
		}
	}
	return true
}

func prefixSegMatch(segs []BlobRef, applied []string) int {
	if len(applied) == 0 || len(applied) > len(segs) {
		return 0
	}
	for i := range applied {
		if segs[i].SHA != applied[i] {
			return 0
		}
	}
	return len(applied)
}

// errPartialRestore is ApplyFiles's error when everything was fetched but
// some items could not be put in place. Each one is logged. Any other error
// from ApplyFiles means the tree was not restored.
var errPartialRestore = errors.New("items failed to restore")

// syncRoots are the only places Upload reads, so they are the only places a
// manifest may name.
var syncRoots = []string{".bb/", ".claude/projects/", ".codex/sessions/", ".codex/archived_sessions/", "@devin/"}

// checkManifestPath refuses a path that Upload could not have produced and
// that restore must therefore not write. files is the manifest's table. The
// manifest decides file contents, modes and symlink targets, so whoever can
// write the bucket could otherwise plant ~/.ssh or a systemd unit on the
// next take; the check also stops a damaged manifest early. A path passes
// when all of this holds:
//
//   - it is in clean relative form, with no parent component;
//   - it lies under one of syncRoots;
//   - it is a Devin session if and only if it lies under @devin/;
//   - under ~/.bb, neither it nor a directory above it is something bbSkip
//     keeps for one box alone (bin, logs, runtime, bb.db, ...);
//   - no directory above it is itself an entry. An entry is a file or a
//     symlink, never a directory, so the pair cannot come from a real tree,
//     and with a symlink as the upper entry the lower one would be written
//     through it to wherever it points.
//
// This is about what the manifest names. What is already on this box is
// ApplyFiles's part: it removes what the manifest dropped under ~/.bb before
// it writes, and it refuses to go through a directory that is a symlink
// here (linkedDir).
func checkManifestPath(p string, files map[string]Entry) error {
	if p != path.Clean(p) || !filepath.IsLocal(filepath.FromSlash(p)) {
		return fmt.Errorf("manifest path %q escapes home", p)
	}
	var root string
	for _, r := range syncRoots {
		if strings.HasPrefix(p, r) {
			root = r
			break
		}
	}
	if root == "" {
		return fmt.Errorf("manifest path %q is outside what bbd syncs", p)
	}
	// "@devin/<id>" names a session imported into sessions.db, never a file
	// under $HOME, and a Devin entry is never anything else.
	if (root == "@devin/") != (files[p].Kind == kindDevin) {
		return fmt.Errorf("manifest path %q has kind %q, which does not belong there", p, files[p].Kind)
	}
	// Every directory above p within the root, and then p itself.
	rel := p[len(root):]
	for i := 0; i <= len(rel); i++ {
		if i < len(rel) && rel[i] != '/' {
			continue
		}
		if root == ".bb/" && bbSkip(rel[:i]) {
			return fmt.Errorf("manifest path %q is outside what bbd syncs", p)
		}
		if _, ok := files[p[:len(root)+i]]; ok && i < len(rel) {
			return fmt.Errorf("manifest path %q lies under the entry %q", p, p[:len(root)+i])
		}
	}
	return nil
}

// checkManifest runs checkManifestPath over the whole file table. A take
// calls it before it writes anything, bb.db included.
func checkManifest(m *Manifest) error {
	for p := range m.Files {
		if err := checkManifestPath(p, m.Files); err != nil {
			return err
		}
	}
	return nil
}

type restorePlan struct {
	rel          string
	abs          string
	e            Entry
	matchedSegs  int   // for kindAppend / kindDevin
	matchedBytes int64 // for kindAppend
	refStart     int   // start index in batch refs
	refCount     int
}

// ApplyFiles restores ~/.bb files and referenced agent sessions: it fetches
// what differs in parallel via coalesced Range GETs, removes files in ~/.bb
// that are absent from the manifest, then writes files and symlinks and
// applies Devin deltas in transactions.
func (s *Syncer) ApplyFiles(ctx context.Context, m *Manifest) error {

	paths := make([]string, 0, len(m.Files))
	for p := range m.Files {
		paths = append(paths, p)
	}
	sort.Strings(paths)

	var (
		plans  []restorePlan
		refs   []BlobRef
		n      int
		failed int
	)

	if err := checkManifest(m); err != nil {
		return err
	}

	// Remove ~/.bb files the owner no longer has. This comes before anything
	// else looks at the tree: where the owner turned a file or a symlink
	// into a directory, or the reverse, the old entry here is in the way of
	// the new one.
	// A directory that cannot be listed may hold such files, and the walk
	// brings back none of them.
	var removed int
	unlisted := func(rel string, err error) {
		if errors.Is(err, fs.ErrNotExist) {
			return
		}
		s.log.Error("restore", "path", rel, "err", fmt.Errorf("not listed, so what is stale in it stays: %w", err))
		failed++
	}
	for _, it := range s.walkPlain(filepath.Join(s.home, ".bb"), len(m.Files), unlisted) {
		if _, ok := m.Files[it.rel]; ok {
			continue
		}
		if it.kind == kindPlain && it.size > maxItemBytes {
			s.log.Warn("restore", "path", it.rel, "note", "too large to have been synced; left as it is")
			continue
		}
		// A file that cannot be removed is a restore failure like one that
		// cannot be written: bb-app would start with it there, and the
		// next upload would publish it again.
		if err := os.Remove(it.abs); err != nil && !errors.Is(err, fs.ErrNotExist) {
			s.log.Error("restore", "path", it.rel, "err", err)
			failed++
			continue
		}
		if it.kind == kindSQLite {
			os.Remove(it.abs + "-wal")
			os.Remove(it.abs + "-shm")
		}
		delete(s.cache, it.rel)
		removed++
	}

	realDirs := map[string]bool{}
	for _, p := range paths {
		e := m.Files[p]
		abs := filepath.Join(s.home, filepath.FromSlash(p))
		// Nothing is read, changed, or written through a symlinked
		// directory: it would land wherever the link points, outside the
		// synced roots. Upload never walks into one, so the owner's tree has
		// a real directory there. Under ~/.bb the removal above has already
		// taken such a link away; this is for the session roots, where
		// nothing is removed and an earlier manifest may have left one.
		if dir := linkedDir(s.home, p, realDirs); dir != "" {
			s.log.Error("restore", "path", p, "err", "the directory "+dir+" is a symlink on this box; not writing through it")
			failed++
			continue
		}

		// One lstat of what is at the path now, for the size check here
		// and the fingerprint and file type the cases below go by.
		var fi fs.FileInfo
		fp := "-" // as statFP has it for a path with nothing there
		if e.Kind != kindDevin {
			if st, err := os.Lstat(abs); err == nil {
				fi, fp = st, fpOf(st)
			}
		}
		if e.Kind != kindSQLite && keptHere(fi) {
			s.log.Warn("restore", "path", p, "note", "the file here is too large to have been synced; left as it is")
			continue
		}

		switch e.Kind {
		case kindLink:
			if cur, err := os.Readlink(abs); err == nil && cur == e.Link {
				continue
			}
			plans = append(plans, restorePlan{rel: p, abs: abs, e: e})

		case kindDevin:
			c := s.cache[p]
			matched := max(prefixSegMatch(e.Segments, c.Applied), prefixSegMatch(e.Segments, c.Pending))
			if matched == len(e.Segments) && matched > 0 {
				continue
			}
			start := len(refs)
			refs = append(refs, e.Segments[matched:]...)
			plans = append(plans, restorePlan{
				rel: p, abs: abs, e: e,
				matchedSegs: matched, refStart: start, refCount: len(e.Segments) - matched,
			})

		case kindAppend:
			if c, ok := s.cache[p]; ok && c.FP == fp && c.SHA == e.SHA {
				continue
			}
			matched, matchedBytes, localSize := matchAppendPrefix(abs, e.Segments)
			// The file must end where the manifest's copy ends. A longer
			// one has bytes the owner never had (this box appended them
			// before it lost the lease); it is cut back below.
			if matched == len(e.Segments) && matchedBytes == e.Size && localSize == e.Size {
				if e.Mode != 0 {
					os.Chmod(abs, fs.FileMode(e.Mode))
				}
				s.cache[p] = cacheEnt{FP: statFP(abs), SHA: e.SHA}
				continue
			}
			start := len(refs)
			refs = append(refs, e.Segments[matched:]...)
			plans = append(plans, restorePlan{
				rel: p, abs: abs, e: e,
				matchedSegs: matched, matchedBytes: matchedBytes,
				refStart: start, refCount: len(e.Segments) - matched,
			})

		default: // kindPlain, kindSQLite
			if e.Kind == kindSQLite {
				fp += "|" + statFP(abs+"-wal")
			}
			if c, ok := s.cache[p]; ok && c.FP == fp && c.SHA == e.SHA {
				continue
			}
			// A symlink here is replaced, never followed: its target is
			// not ours to hash or chmod.
			if e.Kind == kindPlain && fi != nil && fi.Mode().IsRegular() {
				if sha, _, err := hashFile(abs); err == nil && sha == e.SHA {
					if e.Mode != 0 {
						os.Chmod(abs, fs.FileMode(e.Mode))
					}
					s.cache[p] = cacheEnt{FP: statFP(abs), SHA: e.SHA}
					continue
				}
			}
			if e.Kind == kindSQLite {
				// A database is its blocks in order, and is put in place
				// block by block, like bb.db.
				if len(e.Segments) == 0 {
					s.log.Error("restore", "path", p, "err", "the entry names no block")
					failed++
					continue
				}
				if err := s.restoreSQLite(ctx, restorePlan{rel: p, abs: abs, e: e}); err != nil {
					// Blocks that could not be fetched are no partial
					// restore, which --force accepts: the box would keep
					// its old copy and the next upload publish it. As
					// with every other item, that ends the restore.
					if errors.Is(err, errFetch) {
						s.saveCache()
						return fmt.Errorf("fetch blobs: %w", err)
					}
					s.log.Error("restore", "path", p, "err", err)
					failed++
					continue
				}
				n++
				continue
			}
			if e.Blob == nil {
				s.log.Error("restore", "path", p, "err", "the entry names no blob")
				failed++
				continue
			}
			start := len(refs)
			refs = append(refs, *e.Blob)
			plans = append(plans, restorePlan{
				rel: p, abs: abs, e: e, refStart: start, refCount: 1,
			})
		}
	}

	// Fetch what is needed across the packs in parallel, and put each item
	// in place from the fetch workers as soon as all of its blobs are here.
	// Holding every blob until the last one had arrived kept the whole tree
	// in memory at once, which is gigabytes on a first take.
	var (
		mu     sync.Mutex // the cache, the counters, parts, and left
		devin  sync.Mutex // one Devin import at a time; each takes sessions.db's write lock
		parts  = make([][]byte, len(refs))
		left   = make([]int, len(plans))
		planOf = make([]int, len(refs))
	)
	// devinEnts is the Devin entries of the cache, picked out once for the
	// whole restore: devin.json is written after every session imported, and
	// walking the cache for each made a take of n sessions walk it n times.
	var devinEnts map[string]cacheEnt
	apply := func(pl restorePlan, data [][]byte) {
		if pl.e.Kind == kindDevin {
			devin.Lock()
			defer devin.Unlock()
		}
		ce, err := s.applyPlan(pl, data)
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			s.log.Error("restore", "path", pl.rel, "err", err)
			failed++
			return
		}
		if ce != nil {
			s.cache[pl.rel] = *ce
			// The import is committed in sessions.db. The chain this box
			// now holds goes to disk with it and does not wait for the end
			// of the restore, which can be minutes away: a take killed in
			// between would apply the same delta again next time.
			if pl.e.Kind == kindDevin {
				if devinEnts == nil {
					devinEnts = s.devinEntries()
				}
				devinEnts[pl.rel] = *ce
				if err := s.writeDevin(devinEnts); err != nil {
					s.log.Warn("save devin cache", "err", err)
				}
			}
		}
		n++
	}
	for pi, pl := range plans {
		left[pi] = pl.refCount
		for r := pl.refStart; r < pl.refStart+pl.refCount; r++ {
			planOf[r] = pi
		}
		if pl.refCount == 0 { // a symlink: nothing to fetch
			apply(pl, nil)
		}
	}
	err := FetchBlobs(ctx, s.b, refs, packWorkers, func(i int, raw []byte) error {
		pi := planOf[i]
		pl := plans[pi]
		mu.Lock()
		parts[i] = raw
		left[pi]--
		ready := left[pi] == 0
		mu.Unlock()
		if !ready {
			return nil
		}
		data := parts[pl.refStart : pl.refStart+pl.refCount]
		apply(pl, data)
		mu.Lock()
		clear(data)
		mu.Unlock()
		return nil
	})
	s.saveCache()
	if err != nil {
		return fmt.Errorf("fetch blobs: %w", err)
	}
	s.log.Info("restored files", "changed", n, "removed", removed, "failed", failed)
	if failed > 0 {
		return fmt.Errorf("%d %w", failed, errPartialRestore)
	}
	return nil
}

// restoreSQLite puts a plugin's database in place from the blocks its entry
// names, the way bb.db is restored (restoreBlocks): only the blocks that
// differ from the file here are fetched, and each is written as it arrives.
func (s *Syncer) restoreSQLite(ctx context.Context, pl restorePlan) error {
	e := pl.e
	if err := os.MkdirAll(filepath.Dir(pl.abs), 0o755); err != nil {
		return err
	}
	if err := clearDir(pl.abs); err != nil {
		return err
	}
	// A symlink here is replaced, never followed: its target is not ours
	// to hash or to copy.
	if _, err := os.Lstat(pl.abs); err == nil && !isRegular(pl.abs) {
		if err := os.Remove(pl.abs); err != nil {
			return err
		}
	}
	var size int64
	for _, seg := range e.Segments {
		size += seg.Size
	}
	dir, base := filepath.Split(pl.abs)
	if _, _, err := s.restoreBlocks(ctx, pl.abs, filepath.Join(dir, "."+base+".bbd-tmp"), e.Segments, bbBlockSize, size, ""); err != nil {
		return err
	}
	if e.Mode != 0 {
		os.Chmod(pl.abs, fs.FileMode(e.Mode))
	}
	if e.MTime != 0 {
		t := time.Unix(0, e.MTime)
		os.Chtimes(pl.abs, t, t)
	}
	s.cache[pl.rel] = cacheEnt{FP: statFP(pl.abs) + "|" + statFP(pl.abs+"-wal"), SHA: e.SHA}
	return nil
}

// isRegular says abs is a regular file, not a symlink to one.
func isRegular(abs string) bool {
	fi, err := os.Lstat(abs)
	return err == nil && fi.Mode().IsRegular()
}

// linkedDir returns the first directory on rel's way down from its sync
// root that is a symlink on this box, or "" when there is none. The root
// itself is not looked at: where ~/.bb or ~/.claude lives is the box's own
// business. seen remembers the directories already found to be real ones.
func linkedDir(home, rel string, seen map[string]bool) string {
	start := 0
	for _, root := range syncRoots {
		if strings.HasPrefix(rel, root) {
			start = len(root)
			break
		}
	}
	for i := start; i < len(rel); i++ {
		if rel[i] != '/' || seen[rel[:i]] {
			continue
		}
		fi, err := os.Lstat(filepath.Join(home, filepath.FromSlash(rel[:i])))
		if err != nil {
			return "" // nothing there yet; restore makes real directories
		}
		if fi.Mode()&fs.ModeSymlink != 0 {
			return rel[:i]
		}
		seen[rel[:i]] = true
	}
	return ""
}

// matchAppendPrefix says how many of segs the file at abs already starts
// with, how many bytes that is, and how long the file is. A symlink at abs
// matches nothing: it is replaced, not read through.
func matchAppendPrefix(abs string, segs []BlobRef) (matched int, matchedBytes, size int64) {
	if !isRegular(abs) {
		return 0, 0, 0
	}
	f, err := os.Open(abs)
	if err != nil {
		return 0, 0, 0
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return 0, 0, 0
	}
	for _, seg := range segs {
		if matchedBytes+seg.Size > fi.Size() {
			break
		}
		h := sha256.New()
		n, err := io.CopyN(h, f, seg.Size)
		if err != nil || n != seg.Size || hex.EncodeToString(h.Sum(nil)) != seg.SHA {
			break
		}
		matched++
		matchedBytes += seg.Size
	}
	return matched, matchedBytes, fi.Size()
}

// clearDir makes room at abs for a file or symlink when this box still has
// a directory there. Only a directory tree with no files in it goes: restore
// has already removed what the manifest dropped, so whatever is left inside
// is not ours to delete.
func clearDir(abs string) error {
	if fi, err := os.Lstat(abs); err != nil || !fi.IsDir() {
		return nil
	}
	var dirs []string
	err := filepath.WalkDir(abs, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.IsDir() {
			return fmt.Errorf("%s is a directory here and still holds %s", abs, p)
		}
		dirs = append(dirs, p)
		return nil
	})
	if err != nil {
		return err
	}
	for i := len(dirs) - 1; i >= 0; i-- { // deepest first
		if err := os.Remove(dirs[i]); err != nil {
			return err
		}
	}
	return nil
}

// applyPlan puts one item in place from its blobs and returns the cache
// entry that now describes it (none for a symlink). It may run on several
// goroutines at once, so it does not touch the syncer's own maps.
func (s *Syncer) applyPlan(pl restorePlan, data [][]byte) (*cacheEnt, error) {
	e := pl.e
	if e.Kind != kindDevin {
		if err := os.MkdirAll(filepath.Dir(pl.abs), 0o755); err != nil {
			return nil, err
		}
		if err := clearDir(pl.abs); err != nil {
			return nil, err
		}
	}
	switch e.Kind {
	case kindLink:
		if err := os.Remove(pl.abs); err != nil && !os.IsNotExist(err) {
			return nil, err
		}
		return nil, os.Symlink(e.Link, pl.abs)

	case kindDevin:
		id := strings.TrimSuffix(strings.TrimPrefix(pl.rel, "@devin/"), ".jsonl")
		wm, err := s.importDevinSegments(id, data)
		if err != nil {
			return nil, err
		}
		applied := make([]string, len(e.Segments))
		for i, seg := range e.Segments {
			applied[i] = seg.SHA
		}
		return &cacheEnt{SHA: e.SHA, Applied: applied, DevinWM: wm}, nil

	case kindAppend:
		f, err := os.CreateTemp(filepath.Dir(pl.abs), ".*.bbd-tmp")
		if err != nil {
			return nil, err
		}
		tmp := f.Name()
		cleanup := true
		defer func() {
			if cleanup {
				f.Close()
				os.Remove(tmp)
			}
		}()
		h := sha256.New()
		if pl.matchedBytes > 0 {
			src, err := os.Open(pl.abs)
			if err != nil {
				return nil, err
			}
			_, cerr := io.CopyN(io.MultiWriter(f, h), src, pl.matchedBytes)
			src.Close()
			if cerr != nil {
				return nil, cerr
			}
		}
		for _, seg := range data {
			if _, err := io.MultiWriter(f, h).Write(seg); err != nil {
				return nil, err
			}
		}
		if err := f.Close(); err != nil {
			return nil, err
		}
		if e.SHA != "" && hex.EncodeToString(h.Sum(nil)) != e.SHA {
			return nil, fmt.Errorf("reassembled hash mismatch for %s", pl.rel)
		}
		if e.Mode != 0 {
			os.Chmod(tmp, fs.FileMode(e.Mode))
		}
		if e.MTime != 0 {
			t := time.Unix(0, e.MTime)
			os.Chtimes(tmp, t, t)
		}
		if err := os.Rename(tmp, pl.abs); err != nil {
			return nil, err
		}
		cleanup = false
		return &cacheEnt{FP: statFP(pl.abs), SHA: e.SHA}, nil

	default: // kindPlain; a database goes through restoreSQLite
		f, err := os.CreateTemp(filepath.Dir(pl.abs), ".*.bbd-tmp")
		if err != nil {
			return nil, err
		}
		tmp := f.Name()
		for _, part := range data {
			if _, err := f.Write(part); err != nil {
				f.Close()
				os.Remove(tmp)
				return nil, err
			}
		}
		if err := f.Close(); err != nil {
			os.Remove(tmp)
			return nil, err
		}
		if e.Mode != 0 {
			os.Chmod(tmp, fs.FileMode(e.Mode))
		}
		if e.MTime != 0 {
			t := time.Unix(0, e.MTime)
			os.Chtimes(tmp, t, t)
		}
		if err := os.Rename(tmp, pl.abs); err != nil {
			os.Remove(tmp)
			return nil, err
		}
		return &cacheEnt{FP: statFP(pl.abs), SHA: e.SHA}, nil
	}
}
