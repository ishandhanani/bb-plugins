package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"hash/maphash"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"sync/atomic"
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

// readDBBlocks reads a consistent snapshot of a live (or stopped) SQLite
// database in one read-only transaction and hands it to fn in blocks of
// blockSize. The transaction stays open for the whole scan, so fn must not
// wait on anything but the local disk. Pages sit at their exact byte offset
// (pgno-1)*pageSize, and SQLite's lock-byte page at 1 GiB is all zero.
//
// Where it can, it reads the database file directly and asks SQLite only for
// the pages the WAL has and the file does not yet (walOnly, scanFile).
// Reading every page through sqlite_dbpage costs an allocation the size of
// the page each, in the driver: 1.5 GB a pass for a 1.5 GB bb.db.
func readDBBlocks(dbPath string, blockSize int64, fn func(idx int, block []byte) error) (fileSize, pageSize, usedBlockSize int64, err error) {
	var files held
	defer files.close() // after the connection is closed
	var file *os.File
	before, _ := os.Stat(dbPath)
	db, err := openSQLite(dbPath, true)
	if err != nil {
		return 0, 0, 0, err
	}
	defer db.Close()

	// How far the checkpoints have got, read before the snapshot begins:
	// walOnly says why it has to be before.
	done := walBackfilled(dbPath, &files)

	tx, err := db.BeginTx(context.Background(), &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return 0, 0, 0, err
	}
	defer tx.Rollback()

	sh, err := shapeOf(tx, blockSize)
	if err == nil && underSnapshot != nil {
		underSnapshot() // the snapshot is a moment old; see the variable
	}
	if err != nil || sh.fileSize == 0 {
		return 0, sh.pageSize, sh.blockSize, err
	}
	// The snapshot is fixed by now (shapeOf read from the database), which
	// scanFile relies on. With many pages in the WAL, one query per page
	// is slower than the scan of all of them: after a VACUUM, say.
	inWAL, ok := walOnly(dbPath, sh.pageSize, done)
	if ok = ok && int64(len(inWAL)) <= sh.pageCount/16; ok {
		// The file SQLite opened, or none: a database can be replaced
		// by a rename between the two opens.
		var now fs.FileInfo
		if file, err = files.open(dbPath); err == nil {
			now, err = file.Stat()
		}
		ok = err == nil && os.SameFile(before, now)
	}
	if ok {
		err = scanFile(tx, file, sh, inWAL, fn)
	} else {
		err = scanPages(tx, sh, fn)
	}
	if err != nil {
		return 0, 0, 0, err
	}
	return sh.fileSize, sh.pageSize, sh.blockSize, nil
}

// underSnapshot is for tests: readDBBlocks calls it, when it is set, as soon
// as its snapshot is fixed and before it does anything else, which is where
// another connection's commits and checkpoints do the most harm.
var underSnapshot func()

// held is the descriptors a scan opens itself on the files SQLite holds
// locks on: the database file and the wal-index. They are closed together,
// after the SQLite connection. Closing any descriptor of a file drops every
// lock this process holds on that file, and with them gone in the middle of
// a scan another process is free to restart the log the snapshot reads, or
// to truncate the wal-index it has mapped. For the same reason no other
// connection of this process may be open on the database during a scan.
type held []*os.File

func (h *held) open(path string) (*os.File, error) {
	f, err := os.Open(path)
	if err == nil {
		*h = append(*h, f)
	}
	return f, err
}

// close has a pointer receiver for the sake of `defer files.close()`: with
// a value, the defer would keep the list as it was then, empty, and the
// descriptors would be closed by the garbage collector at some later time,
// under whatever scan was running by then.
func (h *held) close() {
	for _, f := range *h {
		f.Close()
	}
	*h = nil
}

// dbShape is the size of a database as one read transaction sees it.
type dbShape struct {
	pageSize, pageCount int64
	fileSize, blockSize int64
	numBlocks           int64
}

func (sh dbShape) blockLen(b int64) int64 {
	return min(sh.blockSize, sh.fileSize-b*sh.blockSize)
}

// shapeOf reads the shape and, by reading at all, fixes tx's snapshot.
func shapeOf(tx *sql.Tx, blockSize int64) (sh dbShape, err error) {
	if err := tx.QueryRow(`PRAGMA page_size`).Scan(&sh.pageSize); err != nil {
		return sh, fmt.Errorf("page_size: %w", err)
	}
	if err := tx.QueryRow(`PRAGMA page_count`).Scan(&sh.pageCount); err != nil {
		return sh, fmt.Errorf("page_count: %w", err)
	}
	sh.blockSize = max(blockSize, sh.pageSize)
	sh.fileSize = sh.pageCount * sh.pageSize
	sh.numBlocks = (sh.fileSize + sh.blockSize - 1) / sh.blockSize
	return sh, nil
}

// scanPages reads every page through sqlite_dbpage.
func scanPages(tx *sql.Tx, sh dbShape, fn func(idx int, block []byte) error) error {
	rows, err := tx.Query(`SELECT pgno, data FROM sqlite_dbpage ORDER BY pgno`)
	if err != nil {
		return fmt.Errorf("sqlite_dbpage: %w", err)
	}
	defer rows.Close()

	buf := make([]byte, sh.blockSize)
	cur := int64(0)
	for rows.Next() {
		var pgno int64
		// RawBytes: the page is copied into buf below, so database/sql
		// need not make a copy of its own for every row.
		var data sql.RawBytes
		if err := rows.Scan(&pgno, &data); err != nil {
			return err
		}
		if pgno <= 0 {
			continue
		}
		pageOff := (pgno - 1) * sh.pageSize
		if pageOff >= sh.fileSize {
			continue
		}
		blk := pageOff / sh.blockSize
		for cur < blk {
			if err := fn(int(cur), buf[:sh.blockLen(cur)]); err != nil {
				return err
			}
			clear(buf)
			cur++
		}
		copy(buf[pageOff%sh.blockSize:], data)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for cur < sh.numBlocks {
		if err := fn(int(cur), buf[:sh.blockLen(cur)]); err != nil {
			return err
		}
		clear(buf)
		cur++
	}
	return nil
}

// walOnly returns the pages scanFile must not take from the database file:
// those with a frame in the WAL that no checkpoint had copied into the file
// before the snapshot began. It is false when the WAL cannot be made sense
// of. Call it after the snapshot has begun, with what walBackfilled read
// before that.
//
// The WAL keeps every frame since the log last restarted, copied or not, and
// on a busy bb.db that is tens of megabytes of pages that are in the file
// as well. The wal-index says how far the copying has got (nBackfill), and
// a page whose last frame in the log is at or below that is left to the
// file.
//
// nBackfill does not say that every frame up to it is in the file. A
// checkpoint copies each page once, from the page's last frame in the log,
// and skips the page when that frame is past the point it may copy up to,
// or when the page is past the end of the database as it is by then; then
// it moves nBackfill over the frames it skipped. A reading taken while the
// snapshot is open is therefore no use: a commit that rewrites a page, or
// shrinks the database, followed by a checkpoint, moves nBackfill over a
// frame the snapshot still needs and the file does not have.
//
// A reading taken before the snapshot began is of checkpoints that had
// finished by then. If such a checkpoint skipped a page for a later frame,
// that frame is in the log, and the page's last frame as read here is above
// nBackfill. If it skipped a page past the end of the database, the
// snapshot, which is later, either does not have the page or sees a
// database that grew again, and growing writes the page: a later frame
// again. So a page whose last frame is at or below that reading is in the
// file as the snapshot sees it. A checkpoint that runs under the snapshot
// can write the page again only from a frame at or below the snapshot,
// which is the same frame.
func walOnly(dbPath string, pageSize int64, done backfill) (map[int64]uint32, bool) {
	last, salts, ok := walPages(dbPath+"-wal", pageSize)
	if !ok {
		return nil, false
	}
	// The same log as the one the reading was of: a log that restarted in
	// between numbers its frames from 1 again.
	if done.frames > 0 && done.salts == salts {
		for pgno, frame := range last {
			if frame <= done.frames {
				delete(last, pgno)
			}
		}
	}
	return last, true
}

// walPages returns each page that has a frame in the WAL at walPath with the
// number of its last frame, and the salts of the log's header. It is false
// when the file cannot be read or made sense of. A WAL that is absent or
// empty has no pages.
//
// Every frame that carries the header's salts counts, committed or not, so
// the set can only be too large, and a page in it is read through SQLite,
// which is always right. Frames of an earlier generation of the log, which
// carry other salts, were copied into the database file before the log was
// restarted.
func walPages(walPath string, pageSize int64) (last map[int64]uint32, salts [8]byte, ok bool) {
	f, err := os.Open(walPath)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, salts, true
	} else if err != nil {
		return nil, salts, false
	}
	defer f.Close() // SQLite takes no locks on the WAL file; see held
	// A read that fails is not the end of the file: taken for it, the pages
	// of the frames not read would come from the database file.
	var hdr [32]byte
	if n, err := f.ReadAt(hdr[:], 0); err != nil && err != io.EOF {
		return nil, salts, false
	} else if n == 0 {
		return nil, salts, true
	} else if n < len(hdr) {
		return nil, salts, false
	}
	if magic := binary.BigEndian.Uint32(hdr[0:]); magic != 0x377f0682 && magic != 0x377f0683 {
		return nil, salts, false
	}
	if int64(binary.BigEndian.Uint32(hdr[8:])) != pageSize {
		return nil, salts, false
	}
	copy(salts[:], hdr[16:24])
	last = map[int64]uint32{}
	var frame [24]byte
	for n, off := uint32(1), int64(len(hdr)); ; n, off = n+1, off+int64(len(frame))+pageSize {
		if got, err := f.ReadAt(frame[:], off); err != nil && err != io.EOF {
			return nil, salts, false
		} else if got < len(frame) {
			return last, salts, true
		}
		if bytes.Equal(frame[8:16], salts[:]) {
			last[int64(binary.BigEndian.Uint32(frame[0:]))] = n
		}
	}
}

// backfill is nBackfill of the wal-index, with the salts of the log it
// belongs to.
type backfill struct {
	salts  [8]byte
	frames uint32
}

// walBackfilled reads nBackfill for the database at dbPath: how far the
// checkpoints of the current log have got. Call it before the snapshot
// begins; see walOnly. It is zero, which leaves every page of the log to
// SQLite and is always safe, when there is no log or no index, when the two
// are not of one log, or when either cannot be read.
//
// The WAL's header is read first, for its salts, and the wal-index after
// it. The index is in the byte order of the machine that wrote it, this
// one. Its header is two copies of 48 bytes, with the log's salts, as the
// WAL file has them, at byte 32; nBackfill is the four bytes after the
// second copy. A log that restarts gets its new salts in the index first,
// then nBackfill is set to 0, and only the next commit writes the salts to
// the WAL file: with the file read first, salts that agree mean nBackfill
// is of that log. The index's descriptor goes to files and stays open:
// SQLite's locks are on that file.
func walBackfilled(dbPath string, files *held) (done backfill) {
	wal, err := os.Open(dbPath + "-wal")
	if err != nil {
		return backfill{}
	}
	var hdr [32]byte
	n, _ := wal.ReadAt(hdr[:], 0)
	wal.Close() // SQLite takes no locks on the WAL file; see held
	if n < len(hdr) {
		return backfill{}
	}
	f, err := files.open(dbPath + "-shm")
	if err != nil {
		return backfill{}
	}
	var idx [100]byte
	if n, _ := f.ReadAt(idx[:], 0); n < len(idx) || !bytes.Equal(idx[32:40], hdr[16:24]) {
		return backfill{}
	}
	copy(done.salts[:], hdr[16:24])
	done.frames = binary.NativeEndian.Uint32(idx[96:])
	return done
}

// scanFile reads the database file itself, one block per read into one
// buffer, and takes from SQLite only the pages in inWAL. tx must already
// hold its snapshot, and inWAL must have been read after that.
//
// Why the file is the snapshot for every other page: a checkpoint copies WAL
// frames into the file only up to the oldest snapshot still open, which is
// ours or older. A page with no frame at or below our snapshot is therefore
// not written while tx is open, and what the file holds for it is what the
// snapshot sees. A page with such a frame may be written, or not yet; it is
// in inWAL, because every frame the snapshot includes was in the log before
// the snapshot began, and inWAL was read after. (Unless a checkpoint had
// copied the page's last frame before the snapshot began: the file has it,
// and walOnly leaves the page out.) The log cannot be restarted
// under a snapshot that uses it, and if the snapshot uses none of it,
// checkpoints are shut out of the file for as long as tx is open. A
// database in rollback-journal mode has no WAL, and no writer can touch its
// file under a read transaction.
func scanFile(tx *sql.Tx, f *os.File, sh dbShape, inWAL map[int64]uint32, fn func(idx int, block []byte) error) error {
	page, err := tx.Prepare(`SELECT data FROM sqlite_dbpage WHERE pgno = ?`)
	if err != nil {
		return fmt.Errorf("sqlite_dbpage: %w", err)
	}
	defer page.Close()

	perBlock := sh.blockSize / sh.pageSize
	lockPage := 0x40000000/sh.pageSize + 1 // SQLite never uses it; sqlite_dbpage gives zeros
	buf := make([]byte, sh.blockSize)
	for b := int64(0); b < sh.numBlocks; b++ {
		blk := buf[:sh.blockLen(b)]
		// The file can end before the snapshot's database does: pages
		// added since the last checkpoint are in the WAL only.
		n, err := f.ReadAt(blk, b*sh.blockSize)
		if err != nil && err != io.EOF {
			return err
		}
		clear(blk[n:])
		for i := int64(0); i < int64(len(blk))/sh.pageSize; i++ {
			pgno, at := b*perBlock+i+1, blk[i*sh.pageSize:(i+1)*sh.pageSize]
			if pgno == lockPage {
				clear(at)
			} else if _, ok := inWAL[pgno]; ok {
				if err := readPage(page, pgno, at); err != nil {
					return fmt.Errorf("sqlite_dbpage %d: %w", pgno, err)
				}
			}
		}
		if err := fn(int(b), blk); err != nil {
			return err
		}
	}
	return nil
}

// readPage puts one page, as tx sees it, into at.
func readPage(page *sql.Stmt, pgno int64, at []byte) error {
	rows, err := page.Query(pgno)
	if err != nil {
		return err
	}
	defer rows.Close()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return err
		}
		return sql.ErrNoRows
	}
	// RawBytes: the page goes straight into at, with no copy made for the
	// caller on the way.
	var data sql.RawBytes
	if err := rows.Scan(&data); err != nil {
		return err
	}
	clear(at)
	copy(at, data)
	return rows.Close()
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

// syncBBDB scans bb.db (readDBBlocks) and packs only changed 64 KB blocks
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
	total = len(rec.Blocks)
	downloaded, hashes, err := s.restoreBlocks(ctx, dst, dst+".bbd-restore", rec.Blocks, rec.BlockSize, rec.FileSize, cachePath)
	if err != nil {
		return 0, total, err
	}
	s.bbRecipe, s.bbFast = rec, nil
	s.bbFP = statFP(dst) + "|" + statFP(dst+"-wal")
	_ = saveBlockHashCache(cachePath, &blockHashCache{
		fp: statFP(dst), blockSize: rec.BlockSize, fileSize: rec.FileSize, hashes: hashes,
	})
	return downloaded, total, nil
}

// errFetch marks a restore that failed because a block could not be fetched
// from the bucket, as opposed to one that could not be put in place here.
var errFetch = errors.New("fetch")

// restoreBlocks makes the SQLite database at dst the one blocks describe:
// fileSize bytes, cut every blockSize. It hashes the file that is there,
// fetches only the blocks that differ, writes each at its offset into a
// copy at out as it arrives, checks that copy and renames it into place. So
// a database that changed a little costs the blocks that changed, and no
// more of it is in memory at a time than the blocks in flight. It returns
// how many blocks it fetched and the hash of every block. cachePath, if
// given, is where the block hashes of dst were kept after the last restore.
func (s *Syncer) restoreBlocks(ctx context.Context, dst, out string, blocks []BlobRef, blockSize, fileSize int64, cachePath string) (downloaded int, hashes [][32]byte, err error) {
	name := filepath.Base(dst)
	localHashes, localSize, exists, err := hashRawFileBlocks(dst, blockSize, cachePath)
	if err != nil {
		return 0, nil, err
	}

	var need []int
	var wantRefs []BlobRef
	hashes = make([][32]byte, len(blocks))
	for i, blk := range blocks {
		var wantSHA [32]byte
		hex.Decode(wantSHA[:], []byte(blk.SHA))
		hashes[i] = wantSHA
		blkEnd := int64(i)*blockSize + blk.Size
		if exists && i < len(localHashes) && blkEnd <= localSize && localHashes[i] == wantSHA {
			continue
		}
		need = append(need, i)
		wantRefs = append(wantRefs, blk)
	}

	if len(need) == 0 && exists && localSize == fileSize {
		os.Remove(dst + "-wal")
		os.Remove(dst + "-shm")
		return 0, hashes, nil
	}

	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return 0, nil, err
	}
	for _, p := range []string{out, out + "-wal", out + "-shm"} {
		os.Remove(p)
	}
	if exists && len(need) < len(blocks) {
		if err := cloneOrCopy(dst, out); err != nil {
			return 0, nil, fmt.Errorf("stage %s copy: %w", name, err)
		}
	}
	f, err := os.OpenFile(out, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return 0, nil, err
	}
	if err := f.Truncate(fileSize); err != nil {
		f.Close()
		os.Remove(out)
		return 0, nil, err
	}
	// A block that could not be written here is this box's trouble. One
	// that could not be fetched is not: see errFetch.
	var wrote atomic.Pointer[error]
	err = FetchBlobs(ctx, s.b, wantRefs, packWorkers, func(i int, data []byte) error {
		off := int64(need[i]) * blockSize
		_, werr := f.WriteAt(data, off)
		if werr != nil {
			wrote.CompareAndSwap(nil, &werr)
		}
		return werr
	})
	if err != nil && wrote.Load() == nil {
		err = fmt.Errorf("%w: %w", errFetch, err)
	}
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(out)
		return 0, nil, fmt.Errorf("restore %s blocks: %w", name, err)
	}

	// Quick integrity check before swapping into place. SQLite opens the
	// copy for it and, for a database in WAL mode, makes a -wal and a -shm
	// beside it. They are not part of the database and would stay behind
	// under names the next upload pass takes for files of its own.
	err = quickCheckSQLite(out)
	os.Remove(out + "-wal")
	os.Remove(out + "-shm")
	if err != nil {
		os.Remove(out)
		return 0, nil, fmt.Errorf("restored %s failed quick_check: %w", name, err)
	}

	// A WAL left from this box's older copy would be replayed into the new
	// file and corrupt it.
	os.Remove(dst + "-wal")
	os.Remove(dst + "-shm")
	if err := os.Rename(out, dst); err != nil {
		os.Remove(out)
		return 0, nil, err
	}
	return len(need), hashes, nil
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
