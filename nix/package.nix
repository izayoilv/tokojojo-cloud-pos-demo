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
  librsvg,
  gdk-pixbuf,
  cairo,
  pango,
}:

let
  pname = "tokojojo-pos";
  version = "0.1.0-beta.1";

  pnpmDeps = fetchPnpmDeps {
    inherit pname version pnpm;
    src = ../.;
    fetcherVersion = 5;
    hash = "sha256-QUCVCEPBXhi5fD0kl5JX4OAPlu5JyKdfQbfm+Gfz64k=";
  };
in
rustPlatform.buildRustPackage {
  inherit pname version;

  src = ../.;

  cargoLock.lockFile = ../Cargo.lock;

  inherit pnpmDeps;

  buildFeatures = [ "custom-protocol" ];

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
    librsvg
    gdk-pixbuf
    cairo
    pango
  ];

  # Bundled SQLCipher 4.20.0 uses the Nix system OpenSSL 3.5.9 instead of
  # vendoring one.
  OPENSSL_NO_VENDOR = "1";
  OPENSSL_DIR = "${openssl.dev}";
  OPENSSL_LIB_DIR = "${openssl.out}/lib";

  doCheck = false;

  preBuild = ''
    # Some Nix build environments export this to force a system SQLCipher.
    # Remove it so libsqlite3-sys builds the bundled 4.20.0 amalgamation.
    unset LIBSQLITE3_SYS_USE_PKG_CONFIG

    pnpm --filter @tokojojo/pos build
    pnpm --filter @tokojojo/pos check:demo-bundle

    # The Tauri link does not carry libsqlite3-sys's native search path for
    # the bundled SQLCipher archive. Add every dependency output directory at
    # link time, after the archive has been built.
    cat > sqlcipher-linker.sh <<'EOF'
#!${stdenv.shell}
set -eu
build_root=$(cd "$(dirname "$0")" && pwd)
build_dir="$build_root/target/${stdenv.hostPlatform.config}/release/build"
if [ -d "$build_dir" ]; then
  for dir in "$build_dir"/libsqlite3-sys/*/out; do
    if [ -d "$dir" ]; then
      echo "sqlcipher-linker: -L$dir" >&2
      set -- "$@" "-L$dir"
    fi
  done
fi
exec cc "$@"
EOF
    chmod +x sqlcipher-linker.sh
    export RUSTFLAGS="''${RUSTFLAGS:-} -C linker=$PWD/sqlcipher-linker.sh"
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
