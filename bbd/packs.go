package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"

	"github.com/klauspost/compress/zstd"
)

// BlobRef locates one zstd-compressed, content-addressed payload inside an
// immutable pack object in R2.
type BlobRef struct {
	SHA  string `json:"sha"`  // hex sha256 of uncompressed bytes
	Size int64  `json:"size"` // uncompressed byte length
	Pack string `json:"pack"` // e.g. "packs/e1-000001-9f3a61c2.pack"
	Off  int64  `json:"off"`  // byte offset inside pack
	ZLen int64  `json:"zlen"` // compressed byte length inside pack
}

const (
	packWorkers      = 8
	rangeCoalesceGap = 64 * 1024
	rangeMaxSpan     = 4 * 1024 * 1024
)

// taggedPackKey is the key a syncer gives a pack: the epoch, the pack's
// number in that epoch, and the syncer's own random tag. Packs are written
// with a plain PUT, so two writers that came to the same epoch and sequence
// number would replace each other's object; the manifest of the one that
// wins the manifest write would then point into the other's bytes. Two
// `bbd init` runs at once are that case. With the tag no two processes ever
// write the same key.
func taggedPackKey(epoch, seq int64, tag string) string {
	return fmt.Sprintf("packs/e%d-%06d-%s.pack", epoch, seq, tag)
}

// packMaxBytes is the size at which a pack is closed and uploaded. A pass
// with more than that to send writes several packs. One PutObject is capped
// at 5 GiB by R2 and S3 and restarts from byte 0 when it fails, and a first
// upload of a real ~/.bb is gigabytes; this bounds both what one request
// carries and what a failed one has to send again.
var packMaxBytes int64 = 256 << 20

// packObj is one pack object a PackWriter uploaded.
type packObj struct {
	Key  string
	Size int64
}

// PackWriter batches the new and changed blocks, files, and segments of one
// upload pass into immutable pack objects, deduplicating against any content
// hash already live in the bucket. A pack is uploaded when it reaches
// packMaxBytes and the next one is started; Finish uploads the last.
type PackWriter struct {
	ctx     context.Context
	b       *Bucket
	nextKey func() string // names the next pack, at its first blob
	tmpDir  string
	// known indexes the blobs already in the bucket, by SHA-256. It comes
	// from loadKnown on first use and then also holds what this pass adds.
	known     map[string]BlobRef
	loadKnown func() map[string]BlobRef

	key  string // of the pack being written
	f    *os.File
	off  int64
	full []fullPack // closed, not uploaded yet
	hold bool       // see Hold
	done []packObj

	// enc is the syncer's pair of encoders when it gave one, else own.
	enc  *packEncoders
	own  packEncoders
	zbuf []byte
}

// packEncoders are the two zstd encoders a PackWriter writes with: one for
// whole blocks, one for streams. Each holds megabytes of tables and history
// (18.5 MB the pair), so a Syncer keeps one pair for all its passes instead
// of every pass building them to write a 20 KB pack.
type packEncoders struct {
	block, stream *zstd.Encoder
}

func (e *packEncoders) open() (err error) {
	if e.block == nil {
		if e.block, err = zstd.NewWriter(nil, zstd.WithEncoderLevel(zstd.SpeedDefault), zstd.WithEncoderConcurrency(1)); err != nil {
			return err
		}
	}
	if e.stream == nil {
		e.stream, err = zstd.NewWriter(nil, zstd.WithEncoderLevel(zstd.SpeedDefault), zstd.WithEncoderConcurrency(1))
	}
	return err
}

func (e *packEncoders) close() {
	if e.block != nil {
		e.block.Close()
	}
	if e.stream != nil {
		e.stream.Close()
	}
	e.block, e.stream = nil, nil
}

// newPackWriter prepares a writer; nothing is created until the first blob
// that is not already in the bucket. loadKnown, when not nil, returns the
// blobs to deduplicate against.
func newPackWriter(ctx context.Context, b *Bucket, nextKey func() string, tmpDir string, loadKnown func() map[string]BlobRef) *PackWriter {
	return &PackWriter{ctx: ctx, b: b, nextKey: nextKey, tmpDir: tmpDir, loadKnown: loadKnown}
}

func (pw *PackWriter) lookup(sha string, size int64) (BlobRef, bool) {
	if pw.known == nil {
		if pw.loadKnown != nil {
			pw.known = pw.loadKnown()
		}
		if pw.known == nil {
			pw.known = map[string]BlobRef{}
		}
	}
	ref, ok := pw.known[sha]
	return ref, ok && ref.Size == size
}

func (pw *PackWriter) ensureOpen() error {
	if pw.f != nil {
		return nil
	}
	if pw.enc == nil {
		pw.enc = &pw.own
	}
	if err := pw.enc.open(); err != nil {
		return err
	}
	if err := os.MkdirAll(pw.tmpDir, 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(pw.tmpDir, "pack-*.bbd-tmp")
	if err != nil {
		return err
	}
	pw.f, pw.off, pw.key = f, 0, ""
	return nil
}

// fullPack is a pack that is complete on disk and waits for its PUT.
type fullPack struct {
	f    *os.File
	key  string
	size int64
}

// Hold makes packs that fill up wait on disk; Release uploads them and goes
// back to uploading each as it fills. For a caller that adds blobs while it
// holds something that must not wait on the network: the bb.db scan adds
// blocks from inside its read transaction.
func (pw *PackWriter) Hold() { pw.hold = true }

func (pw *PackWriter) Release() error {
	pw.hold = false
	return pw.upload()
}

// seal closes the open pack if it holds anything, and uploads it unless the
// writer is on hold.
func (pw *PackWriter) seal() error {
	if pw.f == nil {
		return nil
	}
	if pw.off == 0 {
		pw.f.Close()
		os.Remove(pw.f.Name())
	} else {
		pw.full = append(pw.full, fullPack{pw.f, pw.key, pw.off})
	}
	pw.f = nil
	if pw.hold {
		return nil
	}
	return pw.upload()
}

// upload sends every full pack, oldest first.
func (pw *PackWriter) upload() error {
	for len(pw.full) > 0 {
		p := pw.full[0]
		if _, err := p.f.Seek(0, io.SeekStart); err != nil {
			return err
		}
		if _, err := pw.b.Put(pw.ctx, p.key, p.f, p.size, "", false); err != nil {
			return fmt.Errorf("upload %s: %w", p.key, err)
		}
		p.f.Close()
		os.Remove(p.f.Name())
		pw.full = pw.full[1:]
		pw.done = append(pw.done, packObj{p.key, p.size})
	}
	return nil
}

// added records a blob written at [start, end) of the open pack and closes
// the pack once it is full.
func (pw *PackWriter) added(sha string, size, start, end int64) (BlobRef, error) {
	if pw.key == "" {
		// Named on its first blob, so a pass that only meets content the
		// bucket already has uses up no pack name.
		pw.key = pw.nextKey()
	}
	ref := BlobRef{SHA: sha, Size: size, Pack: pw.key, Off: start, ZLen: end - start}
	pw.known[sha] = ref
	pw.off = end
	if pw.off >= packMaxBytes {
		return ref, pw.seal()
	}
	return ref, nil
}

// AddBytes deduplicates raw by SHA-256 and, if new, appends a zstd frame to
// the pack.
func (pw *PackWriter) AddBytes(raw []byte) (BlobRef, error) {
	sum := sha256.Sum256(raw)
	return pw.AddHashed(hex.EncodeToString(sum[:]), raw)
}

// AddHashed is AddBytes for a caller that already has raw's SHA-256, in hex.
func (pw *PackWriter) AddHashed(sha string, raw []byte) (BlobRef, error) {
	if ref, ok := pw.lookup(sha, int64(len(raw))); ok {
		return ref, nil
	}
	if err := pw.ensureOpen(); err != nil {
		return BlobRef{}, err
	}
	pw.zbuf = pw.enc.block.EncodeAll(raw, pw.zbuf[:0])
	start := pw.off
	if _, err := pw.f.WriteAt(pw.zbuf, start); err != nil {
		return BlobRef{}, err
	}
	return pw.added(sha, int64(len(raw)), start, start+int64(len(pw.zbuf)))
}

// AddFrame appends a blob that is already a zstd frame, as fetched from
// another pack, without decoding it. ref says what the frame holds.
func (pw *PackWriter) AddFrame(ref BlobRef, frame []byte) (BlobRef, error) {
	if kept, ok := pw.lookup(ref.SHA, ref.Size); ok {
		return kept, nil
	}
	if err := pw.ensureOpen(); err != nil {
		return BlobRef{}, err
	}
	start := pw.off
	if _, err := pw.f.WriteAt(frame, start); err != nil {
		return BlobRef{}, err
	}
	return pw.added(ref.SHA, ref.Size, start, start+int64(len(frame)))
}

// AddReader streams r through SHA-256 and zstd in a single pass, rolling back
// the pack offset if the resulting hash is already present in known.
func (pw *PackWriter) AddReader(r io.Reader) (BlobRef, error) {
	if err := pw.ensureOpen(); err != nil {
		return BlobRef{}, err
	}
	start := pw.off
	if _, err := pw.f.Seek(start, io.SeekStart); err != nil {
		return BlobRef{}, err
	}
	h := sha256.New()
	pw.enc.stream.Reset(pw.f)
	n, err := io.Copy(io.MultiWriter(h, pw.enc.stream), r)
	if cerr := pw.enc.stream.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		pw.f.Truncate(start)
		return BlobRef{}, err
	}
	sha := hex.EncodeToString(h.Sum(nil))
	if ref, ok := pw.lookup(sha, n); ok {
		pw.f.Truncate(start)
		return ref, nil
	}
	end, err := pw.f.Seek(0, io.SeekCurrent)
	if err != nil {
		return BlobRef{}, err
	}
	return pw.added(sha, n, start, end)
}

// Finish uploads what is not uploaded yet and returns every pack this writer
// uploaded, in order.
func (pw *PackWriter) Finish() ([]packObj, error) {
	defer pw.Abort()
	pw.hold = false
	if err := pw.seal(); err != nil {
		return nil, err
	}
	return pw.done, nil
}

func (pw *PackWriter) Abort() {
	pw.own.close()
	for _, p := range pw.full {
		p.f.Close()
		os.Remove(p.f.Name())
	}
	pw.full = nil
	if pw.f != nil {
		pw.f.Close()
		os.Remove(pw.f.Name())
		pw.f = nil
	}
}

type fetchReq struct {
	idx int
	ref BlobRef
}

type rangeSpan struct {
	pack  string
	start int64
	end   int64 // exclusive
	items []fetchReq
}

func planSpans(refs []BlobRef) []rangeSpan {
	byPack := map[string][]fetchReq{}
	for i, r := range refs {
		byPack[r.Pack] = append(byPack[r.Pack], fetchReq{idx: i, ref: r})
	}
	packs := make([]string, 0, len(byPack))
	for p := range byPack {
		packs = append(packs, p)
	}
	sort.Strings(packs)

	var spans []rangeSpan
	for _, p := range packs {
		reqs := byPack[p]
		sort.Slice(reqs, func(i, j int) bool { return reqs[i].ref.Off < reqs[j].ref.Off })
		for _, rq := range reqs {
			rEnd := rq.ref.Off + rq.ref.ZLen
			if len(spans) > 0 {
				last := &spans[len(spans)-1]
				if last.pack == p && rq.ref.Off-last.end <= rangeCoalesceGap && max(last.end, rEnd)-last.start <= rangeMaxSpan {
					if rEnd > last.end {
						last.end = rEnd
					}
					last.items = append(last.items, rq)
					continue
				}
			}
			spans = append(spans, rangeSpan{pack: p, start: rq.ref.Off, end: rEnd, items: []fetchReq{rq}})
		}
	}
	return spans
}

// FetchBlobs downloads all refs in parallel using coalesced HTTP Range
// requests, verifies every SHA-256 after zstd decompression, and invokes
// onBlob(index, raw). onBlob may be called concurrently from up to workers
// goroutines.
func FetchBlobs(ctx context.Context, b *Bucket, refs []BlobRef, workers int, onBlob func(idx int, raw []byte) error) error {
	return fetchFrames(ctx, b, refs, workers, func(idx int, _, raw []byte) error { return onBlob(idx, raw) })
}

// fetchFrames is FetchBlobs for a caller that copies blobs between packs: on
// also gets the blob's zstd frame as the pack stores it. frame is valid only
// during the call.
func fetchFrames(ctx context.Context, b *Bucket, refs []BlobRef, workers int, on func(idx int, frame, raw []byte) error) error {
	if len(refs) == 0 {
		return nil
	}
	spans := planSpans(refs)
	if workers <= 0 {
		workers = packWorkers
	}
	if workers > len(spans) {
		workers = len(spans)
	}

	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	ch := make(chan rangeSpan)
	var (
		wg       sync.WaitGroup
		errMu    sync.Mutex
		firstErr error
	)
	setErr := func(err error) {
		errMu.Lock()
		if firstErr == nil {
			firstErr = err
			cancel()
		}
		errMu.Unlock()
	}

	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			dec, err := zstd.NewReader(nil, zstd.WithDecoderConcurrency(1))
			if err != nil {
				setErr(err)
				return
			}
			defer dec.Close()
			for sp := range ch {
				if ctx.Err() != nil {
					return
				}
				data, err := b.GetRange(ctx, sp.pack, sp.start, sp.end-1)
				if err != nil {
					setErr(fmt.Errorf("fetch %s [%d:%d]: %w", sp.pack, sp.start, sp.end, err))
					return
				}
				if int64(len(data)) != sp.end-sp.start {
					setErr(fmt.Errorf("short range read %s: got %d want %d", sp.pack, len(data), sp.end-sp.start))
					return
				}
				for _, it := range sp.items {
					relOff := it.ref.Off - sp.start
					zslice := data[relOff : relOff+it.ref.ZLen]
					raw, err := dec.DecodeAll(zslice, nil)
					if err != nil {
						setErr(fmt.Errorf("decompress %s@%d: %w", sp.pack, it.ref.Off, err))
						return
					}
					sum := sha256.Sum256(raw)
					if hex.EncodeToString(sum[:]) != it.ref.SHA {
						setErr(fmt.Errorf("hash mismatch for %s@%d", sp.pack, it.ref.Off))
						return
					}
					if err := on(it.idx, zslice, raw); err != nil {
						setErr(err)
						return
					}
				}
			}
		}()
	}

	for _, sp := range spans {
		select {
		case ch <- sp:
		case <-ctx.Done():
		}
	}
	close(ch)
	wg.Wait()
	if firstErr == nil {
		// Cancelled from outside: spans were skipped without an error of
		// their own, and the caller must not take the gaps for blobs.
		return ctx.Err()
	}
	return firstErr
}

// directLivePacks returns the sorted pack keys directly referenced by m's
// current bb.db and files/sessions (excluding PrevPacks).
func directLivePacks(m *Manifest) []string {
	if m == nil {
		return nil
	}
	seen := map[string]bool{}
	add := func(p string) {
		if p != "" {
			seen[p] = true
		}
	}
	if m.BBDB != nil {
		for _, ref := range m.BBDB.Recipe {
			add(ref.Pack)
		}
		for _, p := range m.BBDB.Packs {
			add(p)
		}
	}
	for _, ref := range m.FileChunks {
		add(ref.Pack)
	}
	for _, e := range m.Files {
		if e.Blob != nil {
			add(e.Blob.Pack)
		}
		for _, seg := range e.Segments {
			add(seg.Pack)
		}
	}
	out := make([]string, 0, len(seen))
	for p := range seen {
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}

// collectLivePacks returns every pack key referenced by m (including PrevPacks
// kept as a fallback from the previous tenure).
func collectLivePacks(m *Manifest, extra []string) map[string]bool {
	live := map[string]bool{}
	if m == nil {
		return live
	}
	for _, p := range directLivePacks(m) {
		live[p] = true
	}
	for _, p := range m.PrevPacks {
		if p != "" {
			live[p] = true
		}
	}
	for _, p := range extra {
		if p != "" {
			live[p] = true
		}
	}
	return live
}

// collectKnownBlobs indexes every live BlobRef in m (and bb.db recipe if
// loaded) by SHA-256 so PackWriter can deduplicate against existing packs.
func collectKnownBlobs(m *Manifest, recipe *BlockRecipe) map[string]BlobRef {
	known := map[string]BlobRef{}
	if m == nil {
		return known
	}
	if recipe != nil {
		for _, ref := range recipe.Blocks {
			if ref.SHA != "" && ref.Pack != "" {
				known[ref.SHA] = ref
			}
		}
	}
	if m.BBDB != nil {
		for _, ref := range m.BBDB.Recipe {
			known[ref.SHA] = ref
		}
	}
	for _, ref := range m.FileChunks {
		known[ref.SHA] = ref
	}
	for _, e := range m.Files {
		if e.Blob != nil && e.Blob.SHA != "" && e.Blob.Pack != "" {
			known[e.Blob.SHA] = *e.Blob
		}
		for _, seg := range e.Segments {
			if seg.SHA != "" && seg.Pack != "" {
				known[seg.SHA] = seg
			}
		}
	}
	return known
}

// prunePacks deletes packs under packs/ that m does not reference and that
// are older than minAge. m must be the manifest the bucket holds now. epoch
// is the caller's tenure: a pack from a later one belongs to an owner that
// took over since, whose manifest the caller has not seen, and is left alone.
func prunePacks(ctx context.Context, b *Bucket, m *Manifest, epoch int64, minAge time.Duration) (int, error) {
	objs, err := b.ListObjects(ctx, "packs/")
	if err != nil {
		return 0, err
	}
	live := collectLivePacks(m, nil)
	cutoff := time.Now().Add(-minAge)
	deleted := 0
	for _, o := range objs {
		if live[o.Key] {
			continue
		}
		var e int64
		if n, _ := fmt.Sscanf(o.Key, "packs/e%d-", &e); n == 1 && e > epoch {
			continue
		}
		if minAge > 0 && !o.LastModified.IsZero() && o.LastModified.After(cutoff) {
			continue
		}
		if err := b.Delete(ctx, o.Key); err != nil && !errors.Is(err, errNotFound) {
			return deleted, err
		}
		deleted++
	}
	return deleted, nil
}

// compactPacks repacks live blobs out of sparse or fragmented packs. A pack
// is sparse when more than half of its bytes are dead. Compaction runs once
// the sparse packs hold 32 MB of dead bytes between them, or once more than
// 100 packs are live; in that case packs under 4 MB are repacked as well.
func (s *Syncer) compactPacks(ctx context.Context, m *Manifest, etag *string, epoch int64, recipe *BlockRecipe) (bool, error) {
	if m == nil || len(m.PackSizes) == 0 {
		return false, nil
	}
	if err := staleEpoch(m, epoch); err != nil {
		return false, err
	}
	// Count live compressed bytes per pack (deduping identical pack offsets).
	type loc struct {
		pack string
		off  int64
	}
	seen := map[loc]bool{}
	liveBytes := map[string]int64{}
	countRef := func(r BlobRef) {
		if r.Pack == "" {
			return
		}
		k := loc{r.Pack, r.Off}
		if !seen[k] {
			seen[k] = true
			liveBytes[r.Pack] += r.ZLen
		}
	}
	if m.BBDB != nil {
		for _, ref := range m.BBDB.Recipe {
			countRef(ref)
		}
		if recipe == nil {
			var err error
			if recipe, err = fetchRecipe(ctx, s.b, m.BBDB); err != nil {
				return false, err
			}
			s.bbRecipe = recipe
		}
		for _, ref := range recipe.Blocks {
			countRef(ref)
		}
	}
	for _, ref := range m.FileChunks {
		countRef(ref)
	}
	for _, e := range m.Files {
		if e.Blob != nil {
			countRef(*e.Blob)
		}
		for _, seg := range e.Segments {
			countRef(seg)
		}
	}

	sparse := map[string]bool{}
	var deadTotal int64
	for p, sz := range m.PackSizes {
		lb := liveBytes[p]
		if lb == 0 {
			continue // GC handles completely dead packs
		}
		dead := sz - lb
		if dead > 0 && lb*2 < sz {
			sparse[p] = true
			deadTotal += dead
		}
	}
	tooMany := len(liveBytes) > 100
	if !tooMany && deadTotal < 32*1024*1024 {
		return false, nil
	}
	if tooMany {
		// Include small delta packs (<4 MB) so pack count collapses.
		for p, sz := range m.PackSizes {
			if liveBytes[p] > 0 && sz < 4*1024*1024 {
				sparse[p] = true
			}
		}
	}
	if len(sparse) < 2 {
		return false, nil
	}

	// Gather unique live BlobRefs stored in sparse packs.
	var toMove []BlobRef
	movedSHA := map[string]bool{}
	want := func(r BlobRef) {
		if sparse[r.Pack] && !movedSHA[r.SHA] {
			movedSHA[r.SHA] = true
			toMove = append(toMove, r)
		}
	}
	if recipe != nil {
		for _, ref := range recipe.Blocks {
			want(ref)
		}
	}
	for _, e := range m.Files {
		if e.Blob != nil {
			want(*e.Blob)
		}
		for _, seg := range e.Segments {
			want(seg)
		}
	}
	// File table and recipe chunks are not moved: a chunk in a sparse pack,
	// or one with a ref that moves, is encoded again below.
	var dirtyChunk [chunkCount]bool
	chunksMove := false
	for c, ref := range m.FileChunks {
		if sparse[ref.Pack] {
			dirtyChunk[c], chunksMove = true, true
		}
	}
	if m.BBDB != nil {
		for _, ref := range m.BBDB.Recipe {
			chunksMove = chunksMove || sparse[ref.Pack]
		}
	}
	if len(toMove) == 0 && !chunksMove {
		return false, nil
	}

	seq := max(m.PackSeq, s.packSeq)
	pw := newPackWriter(ctx, s.b, s.packNamer(epoch, &seq), filepath.Join(s.state, "tmp"), func() map[string]BlobRef {
		// A recipe chunk that encodes as before stays where it is, unless
		// its pack is one of those being emptied.
		stay := map[string]BlobRef{}
		if m.BBDB != nil {
			for _, ref := range m.BBDB.Recipe {
				if !sparse[ref.Pack] {
					stay[ref.SHA] = ref
				}
			}
		}
		return stay
	})
	pw.enc = &s.enc
	defer pw.Abort()

	// Every blob is a zstd frame of its own, so it moves as the bytes it
	// already is: checked against its SHA-256 on the way, not compressed
	// again, and written out as it arrives, so no more than the spans in
	// flight are in memory however much the sparse packs hold.
	remapped := make(map[string]BlobRef, len(toMove))
	var mu sync.Mutex
	if err := fetchFrames(ctx, s.b, toMove, packWorkers, func(i int, frame, _ []byte) error {
		mu.Lock()
		defer mu.Unlock()
		ref, err := pw.AddFrame(toMove[i], frame)
		if err != nil {
			return err
		}
		remapped[toMove[i].SHA] = ref
		return nil
	}); err != nil {
		return false, fmt.Errorf("compact: %w", err)
	}
	rewrite := func(r BlobRef) BlobRef {
		if nr, ok := remapped[r.SHA]; ok {
			return nr
		}
		return r
	}

	next := *m
	next.Files = make(map[string]Entry, len(m.Files))
	for k, e := range m.Files {
		moved := false
		if e.Blob != nil {
			nb := rewrite(*e.Blob)
			moved = nb != *e.Blob
			e.Blob = &nb
		}
		if len(e.Segments) > 0 {
			segs := make([]BlobRef, len(e.Segments))
			for i, seg := range e.Segments {
				segs[i] = rewrite(seg)
				moved = moved || segs[i] != seg
			}
			e.Segments = segs
		}
		if moved {
			dirtyChunk[fileChunkOf(k, e.Kind)] = true
		}
		next.Files[k] = e
	}
	var err error
	if next.FileChunks, err = packFileChunks(pw, next.Files, m.FileChunks, &dirtyChunk); err != nil {
		return false, err
	}
	var nr *BlockRecipe
	if m.BBDB != nil && recipe != nil {
		nr = &BlockRecipe{
			FileSize:  recipe.FileSize,
			BlockSize: recipe.BlockSize,
			PageSize:  recipe.PageSize,
			Blocks:    make([]BlobRef, len(recipe.Blocks)),
		}
		for i, ref := range recipe.Blocks {
			nr.Blocks[i] = rewrite(ref)
		}
		chunks, err := packRecipe(pw, nr)
		if err != nil {
			return false, err
		}
		next.BBDB = &BBDBManifest{FileSize: nr.FileSize, Recipe: chunks, Packs: recipePacks(nr)}
	}

	packs, err := pw.Finish()
	if err != nil {
		return false, err
	}
	next.Epoch = epoch
	next.PackSeq = seq
	next.UploadedAt = time.Now().UTC()
	next.PackSizes = make(map[string]int64, len(m.PackSizes)+1)
	live := collectLivePacks(&next, nil)
	for p, sz := range m.PackSizes {
		if live[p] {
			next.PackSizes[p] = sz
		}
	}
	var uploaded int64
	for _, p := range packs {
		next.PackSizes[p.Key] = p.Size
		uploaded += p.Size
	}

	ne, err := s.b.PutJSON(ctx, manifestKey, &next, *etag, false)
	if err != nil {
		return false, fmt.Errorf("compact write manifest: %w", err)
	}
	*m, *etag = next, ne
	if nr != nil {
		// Only now does the bucket hold the pack the remapped recipe names.
		s.bbRecipe = nr
	}
	s.log.Info("compacted packs", "repacked", len(sparse), "new_packs", len(packs), "bytes", uploaded)
	return true, nil
}
