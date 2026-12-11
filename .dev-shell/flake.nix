{
  description = "T3 Code custom frontend dev shell";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  };

  outputs = {self, ...} @ inputs: let
    supportedSystems = [
      "x86_64-linux"
      "aarch64-linux"
      "aarch64-darwin"
    ];

    forEachSupportedSystem = f:
      inputs.nixpkgs.lib.genAttrs supportedSystems (
        system:
          f {
            inherit system;
            pkgs = import inputs.nixpkgs {inherit system;};
          }
      );
  in {
    devShells = forEachSupportedSystem (
      {pkgs, ...}: {
        default = pkgs.mkShellNoCC {
          name = "t3code-custom-frontend";

          # Node only bootstraps vp. vp then runs the Node version pinned in
          # package.json (engines.node).
          packages = with pkgs; [
            nodejs_26
          ];

          shellHook = ''
            # Project-local npm "global" prefix, so vp stays out of the user profile.
            export npm_config_prefix="$PWD/.nix-store/npm-global"
            mkdir -p "$npm_config_prefix/bin"
            export PATH="$npm_config_prefix/bin:$PATH"

            # Keep in sync with the vite-plus entry in pnpm-workspace.yaml's catalog.
            if ! command -v vp >/dev/null 2>&1; then
              npm install -g vite-plus@1.9.0
            fi

            # vp delegates installs to pnpm. Keep in sync with packageManager in package.json.
            if ! command -v pnpm >/dev/null 2>&1; then
              # pnpm's install script sets up its native binary; without it macOS kills pnpm.
              npm install -g --allow-scripts=pnpm pnpm@12.26.0
            fi

            # A rebase or pull can move the lockfile past what node_modules holds, and the
            # pre-commit lint then fails on mismatched tool versions. Reinstall when that happens.
            if [ ! -f node_modules/.modules.yaml ] || [ pnpm-lock.yaml -nt node_modules/.modules.yaml ]; then
              pnpm install --frozen-lockfile >&2
            fi
          '';
        };
      }
    );
  };
}
