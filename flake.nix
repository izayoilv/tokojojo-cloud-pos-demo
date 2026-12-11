{
  description = "TokoJojo POS desktop application";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";
    rust-overlay = {
      url = "github:oxalica/rust-overlay";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    {
      self,
      nixpkgs,
      rust-overlay,
    }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs {
        inherit system;
        overlays = [ (import rust-overlay) ];
      };
      rustToolchain = pkgs.rust-bin.stable."1.100.1".default;
      rustPlatform = pkgs.makeRustPlatform {
        cargo = rustToolchain;
        rustc = rustToolchain;
      };
      tokojojo-pos = pkgs.callPackage ./nix/package.nix {
        inherit rustPlatform;
        pnpm = pkgs.pnpm_12;
        nodejs = pkgs.nodejs_26;
      };
    in
    {
      packages.${system} = {
        inherit tokojojo-pos;
        default = tokojojo-pos;
      };

      checks.${system}.tokojojo-pos = tokojojo-pos;
    };
}
