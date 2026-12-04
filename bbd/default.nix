# Build with `nix-build` here, or from a flake: `import ./bbd { inherit pkgs; }`.
{ pkgs ? import <nixpkgs> { } }:

pkgs.buildGoModule {
  pname = "bbd";
  version = "0.1.0";
  src = pkgs.lib.cleanSource ./.;
  vendorHash = "sha256-G2jehVOUWwVhIJrG80cPDUI//yjnfyALBBXxnDGiYiY=";
  # Pure Go (modernc SQLite): no cgo, so the binary is static.
  env.CGO_ENABLED = "0";
  ldflags = [ "-s" "-w" ];
  meta.mainProgram = "bbd";
}
