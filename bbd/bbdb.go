package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"hash/maphash"
	"io"
	"os"
	"path/filepath"
	"sort"
)

const (
	bbBlockSize = 64 * 1024
	recipeMagic = "BBD1"
	cacheMagic  = "BBH1"
)

// BBDBManifest is the pointer stored inside manifest.json for bb.db. Recipe
// names the block recipe's chunks in order. Packs lists every unique pack
// referenced by the block recipe so GC does not have to download the recipe
// to know which packs are live.
type BBDBManifest struct {
	FileSize int64     `json:"file_size"`
	Recipe   []BlobRef `json:"recipe"`
	Packs    []string  `json:"packs"`
}

// recipeChunkBlocks is how many block refs one recipe chunk holds. The
// recipe lists every block of bb.db (1.2 MB for a 1.5 GB db). Stored as one
// blob, all of it was uploaded again by every pass that changed one block;
// in chunks, only the chunks with a changed ref are.
var recipeChunkBlocks = 256

// packRecipe adds r to pw in chunks and returns their refs in order. A chunk
// whose refs did not change encodes to the bytes it had last time, so pw
// finds it in the bucket and writes nothing. The file size is left out of
// the chunks (it is in BBDBManifest), or a growing bb.db would change them
// all.
func packRecipe(pw *PackWriter, r *BlockRecipe) ([]BlobRef, error) {
	var refs []BlobRef
	for i := 0; i == 0 || i < len(r.Blocks); i += recipeChunkBlocks {
		part := &BlockRecipe{
			BlockSize: r.BlockSize,
			PageSize:  r.PageSize,
			Blocks:    r.Blocks[i:min(i+recipeChunkBlocks, len(r.Blocks))],
		}
		raw, err := encodeRecipe(part)
		if err != nil {
			return nil, err
		}
		ref, err := pw.AddBytes(raw)
		if err != nil {
			return nil, err
		}
		refs = append(refs, ref)
	}
	return refs, nil
}

// fetchRecipe reads the block recipe bm names.
func fetchRecipe(ctx context.Context, b *Bucket, bm *BBDBManifest) (*BlockRecipe, error) {
	parts := make([]*BlockRecipe, len(bm.Recipe))
	err := FetchBlobs(ctx, b, bm.Recipe, packWorkers, func(i int, raw []byte) error {
		part, err := decodeRecipe(raw)
		parts[i] = part
		return err
	})
	if err != nil {
		return nil, fmt.Errorf("read bb.db recipe: %w", err)
	}
	rec := &BlockRecipe{FileSize: bm.FileSize}
	for _, part := range parts {
		rec.BlockSize, rec.PageSize = part.BlockSize, part.PageSize
		rec.Blocks = append(rec.Blocks, part.Blocks...)
	}
	return rec, nil
}

// BlockRecipe is the ordered list of content-addressed 64 KB blocks that make
// up bb.db. Stored zstd-compressed inside a packfile.
type BlockRecipe struct {
	FileSize  int64
	BlockSize int64
	PageSize  int64
	Blocks    []BlobRef
}

func recipePacks(r *BlockRecipe) []string {
	seen := map[string]bool{}
	var out []string
	for _, b := range r.Blocks {
		if b.Pack != "" && !seen[b.Pack] {
			seen[b.Pack] = true
			out = append(out, b.Pack)
		}
	}
	sort.Strings(out)
	return out
}

func encodeRecipe(r *BlockRecipe) ([]byte, error) {
	packs := recipePacks(r)
	packIdx := make(map[string]uint32, len(packs))
	for i, p := range packs {
		packIdx[p] = uint32(i)
	}
	var buf bytes.Buffer
	buf.Grow(64 + len(r.Blocks)*52)
	buf.WriteString(recipeMagic)
	binary.Write(&buf, binary.LittleEndian, uint64(r.FileSize))
	binary.Write(&buf, binary.LittleEndian, uint64(r.BlockSize))
	binary.Write(&buf, binary.LittleEndian, uint64(r.PageSize))
	binary.Write(&buf, binary.LittleEndian, uint32(len(packs)))
	for _, p := range packs {
		binary.Write(&buf, binary.LittleEndian, uint16(len(p)))
		buf.WriteString(p)
	}
	binary.Write(&buf, binary.LittleEndian, uint32(len(r.Blocks)))
	var rawSHA [32]byte
	for _, b := range r.Blocks {
		if _, err := hex.Decode(rawSHA[:], []byte(b.SHA)); err != nil {
			return nil, fmt.Errorf("bad block sha %q: %w", b.SHA, err)
		}
		buf.Write(rawSHA[:])
		binary.Write(&buf, binary.LittleEndian, packIdx[b.Pack])
		binary.Write(&buf, binary.LittleEndian, uint64(b.Off))
		binary.Write(&buf, binary.LittleEndian, uint32(b.ZLen))
		binary.Write(&buf, binary.LittleEndian, uint32(b.Size))
	}
	return buf.Bytes(), nil
}

func decodeRecipe(data []byte) (*BlockRecipe, error) {
	rd := bytes.NewReader(data)
	magic := make([]byte, 4)
	if _, err := io.ReadFull(rd, magic); err != nil || string(magic) != recipeMagic {
		return nil, fmt.Errorf("invalid bb.db recipe magic")
	}
	var fsz, bsz, psz uint64
	var nPacks uint32
	if err := binary.Read(rd, binary.LittleEndian, &fsz); err != nil {
		return nil, err
	}
	if err := binary.Read(rd, binary.LittleEndian, &bsz); err != nil {
		return nil, err
	}
	if err := binary.Read(rd, binary.LittleEndian, &psz); err != nil {
		return nil, err
	}
	if err := binary.Read(rd, binary.LittleEndian, &nPacks); err != nil {
		return nil, err
	}
	packs := make([]string, nPacks)
	for i := range packs {
		var l uint16
		if err := binary.Read(rd, binary.LittleEndian, &l); err != nil {
			return nil, err
		}
		pb := make([]byte, l)
		if _, err := io.ReadFull(rd, pb); err != nil {
			return nil, err
		}
		packs[i] = string(pb)
	}
	var nBlocks uint32
	if err := binary.Read(rd, binary.LittleEndian, &nBlocks); err != nil {
		return nil, err
	}
	blocks := make([]BlobRef, nBlocks)
	var rawSHA [32]byte
	for i := range blocks {
		if _, err := io.ReadFull(rd, rawSHA[:]); err != nil {
			return nil, err
		}
		var pi, zlen, rsz uint32
		var off uint64
		if err := binary.Read(rd, binary.LittleEndian, &pi); err != nil {
			return nil, err
		}
		if err := binary.Read(rd, binary.LittleEndian, &off); err != nil {
			return nil, err
		}
		if err := binary.Read(rd, binary.LittleEndian, &zlen); err != nil {
			return nil, err
		}
		if err := binary.Read(rd, binary.LittleEndian, &rsz); err != nil {
			return nil, err
		}
		if int(pi) >= len(packs) {
			return nil, fmt.Errorf("recipe pack index %d out of range", pi)
		}
		blocks[i] = BlobRef{
			SHA:  hex.EncodeToString(rawSHA[:]),
			Size: int64(rsz),
			Pack: packs[pi],
			Off:  int64(off),
			ZLen: int64(zlen),
		}
	}
	return &BlockRecipe{
		FileSize:  int64(fsz),
		BlockSize: int64(bsz),
		PageSize:  int64(psz),
		Blocks:    blocks,
	}, nil
}

// readDBBlocks reads a consistent snapshot of a live (or stopped) WAL SQLite
// database via sqlite_dbpage in one read-only transaction, which stays open
// for the whole scan (about 1 s for a 1.5 GB db), so fn must not wait on
// anything but the local disk. Pages are
// placed at their exact byte offset (pgno-1)*pageSize so sparse gaps such as
// SQLite's 1 GiB lock-byte page stay zero-filled at the right offset.
func readDBBlocks(dbPath string, blockSize int64, fn func(idx int, block []byte) error) (fileSize, pageSize, usedBlockSize int64, err error) {
	db, err := openSQLite(dbPath, true)
	if err != nil {
		return 0, 0, 0, err
	}
	defer db.Close()

	tx, err := db.BeginTx(context.Background(), &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return 0, 0, 0, err
	}
	defer tx.Rollback()

	var pageCount int64
	if err := tx.QueryRow(`PRAGMA page_size`).Scan(&pageSize); err != nil {
		return 0, 0, 0, fmt.Errorf("page_size: %w", err)
	}
	if err := tx.QueryRow(`PRAGMA page_count`).Scan(&pageCount); err != nil {
		return 0, 0, 0, fmt.Errorf("page_count: %w", err)
	}
	if blockSize < pageSize {
		blockSize = pageSize
	}
	fileSize = pageCount * pageSize
	if fileSize == 0 {
		return 0, pageSize, blockSize, nil
	}
	numBlocks := (fileSize + blockSize - 1) / blockSize

	rows, err := tx.Query(`SELECT pgno, data FROM sqlite_dbpage ORDER BY pgno`)
	if err != nil {
		return 0, 0, 0, fmt.Errorf("sqlite_dbpage: %w", err)
	}
	defer rows.Close()

	blockLen := func(b int64) int64 {
		rem := fileSize - b*blockSize
		if rem < blockSize {
			return rem
		}
		return blockSize
	}

	buf := make([]byte, blockSize)
	cur := int64(0)
	for rows.Next() {
		var pgno int64
		// RawBytes: the page is copied into buf below, so database/sql
		// need not make a copy of its own for every row.
		var data sql.RawBytes
		if err := rows.Scan(&pgno, &data); err != nil {
			return 0, 0, 0, err
		}
		if pgno <= 0 {
			continue
		}
		pageOff := (pgno - 1) * pageSize
		if pageOff >= fileSize {
			continue
		}
		blk := pageOff / blockSize
		for cur < blk {
			if err := fn(int(cur), buf[:blockLen(cur)]); err != nil {
				return 0, 0, 0, err
			}
			clear(buf)
			cur++
		}
		copy(buf[pageOff%blockSize:], data)
	}
	if err := rows.Err(); err != nil {
		return 0, 0, 0, err
	}
	for cur < numBlocks {
		if err := fn(int(cur), buf[:blockLen(cur)]); err != nil {
			return 0, 0, 0, err
		}
		clear(buf)
		cur++
	}
	return fileSize, pageSize, blockSize, nil
}

// Local raw block-hash cache so restore avoids re-scanning an unchanged local
// bb.db on disk.
type blockHashCache struct {
	fp        string
	blockSize int64
	fileSize  int64
	hashes    [][32]byte
}

func loadBlockHashCache(path string) *blockHashCache {
	data, err := os.ReadFile(path)
	if err != nil || len(data) < 4 {
		return nil
	}
	rd := bytes.NewReader(data)
	magic := make([]byte, 4)
	if _, err := io.ReadFull(rd, magic); err != nil || string(magic) != cacheMagic {
		return nil
	}
	var fpLen uint16
	if err := binary.Read(rd, binary.LittleEndian, &fpLen); err != nil {
		return nil
	}
	fpb := make([]byte, fpLen)
	if _, err := io.ReadFull(rd, fpb); err != nil {
		return nil
	}
	var bsz, fsz uint64
	var n uint32
	if err := binary.Read(rd, binary.LittleEndian, &bsz); err != nil {
		return nil
	}
	if err := binary.Read(rd, binary.LittleEndian, &fsz); err != nil {
		return nil
	}
	if err := binary.Read(rd, binary.LittleEndian, &n); err != nil {
		return nil
	}
	hashes := make([][32]byte, n)
	for i := range hashes {
		if _, err := io.ReadFull(rd, hashes[i][:]); err != nil {
			return nil
		}
	}
	return &blockHashCache{fp: string(fpb), blockSize: int64(bsz), fileSize: int64(fsz), hashes: hashes}
}

func saveBlockHashCache(path string, c *blockHashCache) error {
	var buf bytes.Buffer
	buf.Grow(32 + len(c.fp) + len(c.hashes)*32)
	buf.WriteString(cacheMagic)
	binary.Write(&buf, binary.LittleEndian, uint16(len(c.fp)))
	buf.WriteString(c.fp)
	binary.Write(&buf, binary.LittleEndian, uint64(c.blockSize))
	binary.Write(&buf, binary.LittleEndian, uint64(c.fileSize))
	binary.Write(&buf, binary.LittleEndian, uint32(len(c.hashes)))
	for i := range c.hashes {
		buf.Write(c.hashes[i][:])
	}
	return writeFileAtomic(path, buf.Bytes(), 0o600, false)
}

// hashRawFileBlocks hashes the raw on-disk bytes of path in blockSize chunks
// (ignoring any -wal sidecar). Used during restore to determine which 64 KB
// blocks already match the remote recipe.
func hashRawFileBlocks(path string, blockSize int64, cachePath string) (hashes [][32]byte, fileSize int64, exists bool, err error) {
	fi, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, 0, false, nil
		}
		return nil, 0, false, err
	}
	fp := statFP(path)
	if cachePath != "" {
		if c := loadBlockHashCache(cachePath); c != nil && c.fp == fp && c.blockSize == blockSize && c.fileSize == fi.Size() {
			return c.hashes, c.fileSize, true, nil
		}
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, 0, false, err
	}
	defer f.Close()

	fileSize = fi.Size()
	nBlocks := (fileSize + blockSize - 1) / blockSize
	hashes = make([][32]byte, 0, nBlocks)
	buf := make([]byte, blockSize)
	for {
		n, rerr := io.ReadFull(f, buf)
		if n > 0 {
			hashes = append(hashes, sha256.Sum256(buf[:n]))
		}
		if rerr == io.EOF || rerr == io.ErrUnexpectedEOF {
			break
		}
		if rerr != nil {
			return nil, 0, false, rerr
		}
	}
	return hashes, fileSize, true, nil
}

// forgetBBDB drops the block recipe, fingerprint and fast hashes, so that the
// next scan reads the recipe of the manifest it is given and compares
// against that. A scan against a recipe the manifest does not have would
// upload again what the bucket holds, and could reuse a block ref that the
// manifest no longer keeps alive.
func (s *Syncer) forgetBBDB() {
	s.bbRecipe, s.bbFP, s.bbFast = nil, "", nil
}

// bbScan is what one scan of bb.db leaves for the next: the block recipe,
// the stat fingerprint it was read at, and a fast hash per block.
type bbScan struct {
	recipe *BlockRecipe
	fp     string
	fast   []uint64
}

// syncBBDB scans bb.db via sqlite_dbpage and packs only changed 64 KB blocks
// into pw. When bb.db changed it returns the new BBDBManifest together with
// the state that goes with it; the caller installs that state on the syncer
// only after the manifest is written, because until then the blocks it names
// are not in the bucket. An unchanged bb.db returns a nil state.
func (s *Syncer) syncBBDB(ctx context.Context, prev *BBDBManifest, pw *PackWriter, check func() error) (bm *BBDBManifest, next *bbScan, dirty int, err error) {
	dbPath := filepath.Join(s.home, ".bb", "bb.db")
	if _, err := os.Stat(dbPath); err != nil {
		return prev, nil, 0, fmt.Errorf("stat bb.db: %w", err)
	}
	fp := statFP(dbPath) + "|" + statFP(dbPath+"-wal")
	if prev != nil && s.bbRecipe != nil && s.bbFP == fp {
		return prev, nil, 0, nil
	}
	// Ensure previous recipe is loaded so unchanged blocks reuse their BlobRefs.
	if prev != nil && s.bbRecipe == nil && len(prev.Recipe) > 0 {
		cur, err := fetchRecipe(ctx, s.b, prev)
		if err != nil {
			return prev, nil, 0, err
		}
		s.bbRecipe, s.bbFast = cur, nil
	}

	var blocks []BlobRef
	var fast []uint64
	prevRec, prevFast := s.bbRecipe, s.bbFast
	// The scan runs inside bb.db's read transaction. A pack that fills up
	// meanwhile (a first pass, or the one after a VACUUM) waits on disk, so
	// that the snapshot is not held open across an upload.
	pw.Hold()
	fileSize, pageSize, usedBlockSize, err := readDBBlocks(dbPath, bbBlockSize, func(idx int, blk []byte) error {
		if idx&255 == 0 {
			if err := check(); err != nil {
				return err
			}
		}
		h := maphash.Bytes(s.bbSeed, blk)
		fast = append(fast, h)
		known := prevRec != nil && idx < len(prevRec.Blocks) && prevRec.Blocks[idx].Size == int64(len(blk))
		if known && idx < len(prevFast) && prevFast[idx] == h {
			blocks = append(blocks, prevRec.Blocks[idx])
			return nil
		}
		sum := sha256.Sum256(blk)
		sha := hex.EncodeToString(sum[:])
		if known && prevRec.Blocks[idx].SHA == sha {
			blocks = append(blocks, prevRec.Blocks[idx])
			return nil
		}
		ref, err := pw.AddHashed(sha, blk) // hashed once, above
		if err != nil {
			return err
		}
		blocks = append(blocks, ref)
		dirty++
		return nil
	})
	if rerr := pw.Release(); err == nil {
		err = rerr
	}
	if err != nil {
		return prev, nil, 0, err
	}
	if dirty == 0 && prev != nil && prevRec != nil && prev.FileSize == fileSize && len(blocks) == len(prevRec.Blocks) {
		// Every block matches the recipe the bucket has.
		s.bbFP, s.bbFast = fp, fast
		return prev, nil, 0, nil
	}

	newRec := &BlockRecipe{
		FileSize:  fileSize,
		BlockSize: usedBlockSize,
		PageSize:  pageSize,
		Blocks:    blocks,
	}
	chunks, err := packRecipe(pw, newRec)
	if err != nil {
		return prev, nil, 0, err
	}
	bm = &BBDBManifest{FileSize: fileSize, Recipe: chunks, Packs: recipePacks(newRec)}
	return bm, &bbScan{recipe: newRec, fp: fp, fast: fast}, dirty, nil
}

// restoreBBDB patches the local bb.db incrementally so only blocks that differ
// from bm's recipe are downloaded from R2. bb-app must be stopped.
func (s *Syncer) restoreBBDB(ctx context.Context, bm *BBDBManifest) (downloaded, total int, err error) {
	if bm == nil || len(bm.Recipe) == 0 {
		return 0, 0, fmt.Errorf("manifest has no bb.db snapshot")
	}
	rec, err := fetchRecipe(ctx, s.b, bm)
	if err != nil {
		return 0, 0, err
	}

	dst := filepath.Join(s.home, ".bb", "bb.db")
	cachePath := filepath.Join(s.state, "bb-blocks.bin")
	localHashes, localSize, exists, err := hashRawFileBlocks(dst, rec.BlockSize, cachePath)
	if err != nil {
		return 0, 0, err
	}

	total = len(rec.Blocks)
	var need []int
	var wantRefs []BlobRef
	newHashes := make([][32]byte, total)
	for i, blk := range rec.Blocks {
		var wantSHA [32]byte
		hex.Decode(wantSHA[:], []byte(blk.SHA))
		newHashes[i] = wantSHA
		blkEnd := int64(i)*rec.BlockSize + blk.Size
		if exists && i < len(localHashes) && blkEnd <= localSize && localHashes[i] == wantSHA {
			continue
		}
		need = append(need, i)
		wantRefs = append(wantRefs, blk)
	}

	if len(need) == 0 && exists && localSize == rec.FileSize {
		os.Remove(dst + "-wal")
		os.Remove(dst + "-shm")
		s.bbRecipe, s.bbFast = rec, nil
		s.bbFP = statFP(dst) + "|" + statFP(dst+"-wal")
		_ = saveBlockHashCache(cachePath, &blockHashCache{
			fp: statFP(dst), blockSize: rec.BlockSize, fileSize: rec.FileSize, hashes: newHashes,
		})
		return 0, total, nil
	}

	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return 0, total, err
	}
	out := dst + ".bbd-restore"
	for _, p := range []string{out, out + "-wal", out + "-shm"} {
		os.Remove(p)
	}
	if exists && len(need) < total {
		if err := cloneOrCopy(dst, out); err != nil {
			return 0, total, fmt.Errorf("stage bb.db copy: %w", err)
		}
	}
	f, err := os.OpenFile(out, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return 0, total, err
	}
	if err := f.Truncate(rec.FileSize); err != nil {
		f.Close()
		os.Remove(out)
		return 0, total, err
	}
	err = FetchBlobs(ctx, s.b, wantRefs, packWorkers, func(i int, data []byte) error {
		off := int64(need[i]) * rec.BlockSize
		_, werr := f.WriteAt(data, off)
		return werr
	})
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(out)
		return 0, total, fmt.Errorf("restore bb.db blocks: %w", err)
	}

	// Quick integrity check before swapping into place.
	if err := quickCheckSQLite(out); err != nil {
		os.Remove(out)
		return 0, total, fmt.Errorf("restored bb.db failed quick_check: %w", err)
	}

	// Remove any stale WAL/SHM from this box's older tenure before swapping.
	os.Remove(dst + "-wal")
	os.Remove(dst + "-shm")
	if err := os.Rename(out, dst); err != nil {
		os.Remove(out)
		return 0, total, err
	}
	s.bbRecipe, s.bbFast = rec, nil
	s.bbFP = statFP(dst) + "|" + statFP(dst+"-wal")
	_ = saveBlockHashCache(cachePath, &blockHashCache{
		fp: statFP(dst), blockSize: rec.BlockSize, fileSize: rec.FileSize, hashes: newHashes,
	})
	return len(need), total, nil
}

func quickCheckSQLite(path string) error {
	db, err := openSQLite(path, true)
	if err != nil {
		return err
	}
	defer db.Close()
	var res string
	if err := db.QueryRow(`PRAGMA quick_check`).Scan(&res); err != nil {
		return err
	}
	if res != "ok" {
		return fmt.Errorf("quick_check: %s", res)
	}
	return nil
}
