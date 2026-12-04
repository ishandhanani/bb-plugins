//go:build linux

package main

import (
	"io"
	"os"

	"golang.org/x/sys/unix"
)

// cloneOrCopy stages a copy of src at dst, using a CoW reflink (FICLONE) on
// filesystems that support it (Btrfs, XFS) and falling back to a plain copy.
func cloneOrCopy(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_TRUNC|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	if err := unix.IoctlFileClone(int(out.Fd()), int(in.Fd())); err == nil {
		return out.Close()
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		os.Remove(dst)
		return err
	}
	return out.Close()
}
