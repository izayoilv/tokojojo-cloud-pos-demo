{
  lib,
  stdenv,
  fetchPnpmDeps,
  pnpm,
  pnpmConfigHook,
  nodejs,
  rustPlatform,
  pkg-config,
  wrapGAppsHook3,
  webkitgtk_4_1,
  gtk3,
  libsoup_3,
  glib,
  glib-networking,
  openssl,
  sqlcipher,
  librsvg,
  gdk-pixbuf,
  cairo,
  pango,
}:

let
  pname = "tokojojo-pos";
  version = "0.1.0";

  pnpmDeps = fetchPnpmDeps {
    inherit pname version pnpm;
    src = ../.;
    fetcherVersion = 5;
    hash = "sha256-BfnySmT9iGkWlVSQYhB+aay6mzDm5ekpX6OwoQFNE5c=";
  };
in
rustPlatform.buildRustPackage {
  inherit pname version;

  src = ../.;

  cargoLock.lockFile = ../Cargo.lock;

  inherit pnpmDeps;

  nativeBuildInputs = [
    nodejs
    pnpm
    pnpmConfigHook
    pkg-config
    wrapGAppsHook3
  ];

  buildInputs = [
    webkitgtk_4_1
    gtk3
    libsoup_3
    glib
    glib-networking
    openssl
    sqlcipher
    librsvg
    gdk-pixbuf
    cairo
    pango
  ];

  # Use the Nix SQLCipher 4.20.0 (the same amalgamation version as the Rust
  # feature) so the binary links system SQLCipher and Nix OpenSSL.
  OPENSSL_NO_VENDOR = "1";
  OPENSSL_DIR = "${openssl.dev}";
  OPENSSL_LIB_DIR = "${openssl.out}/lib";
  LIBSQLITE3_SYS_USE_PKG_CONFIG = "1";

  doCheck = false;

  preBuild = ''
    pnpm --filter @tokojojo/pos build
    pnpm --filter @tokojojo/pos check:demo-bundle
  '';

  installPhase = ''
    runHook preInstall
    install -Dm755 "target/${stdenv.hostPlatform.config}/release/tokojojo-pos" "$out/bin/tokojojo-pos"
    runHook postInstall
  '';

  meta = {
    description = "TokoJojo offline-capable POS";
    homepage = "https://github.com/izayoilv/tokojojo-cloud-pos-demo";
    license = lib.licenses.mit;
    mainProgram = "tokojojo-pos";
    platforms = lib.platforms.linux;
  };
}
