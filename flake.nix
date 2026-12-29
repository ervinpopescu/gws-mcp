{
  description = "MCP server wrapping the Google Workspace CLI (gws)";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/23bf3288d87fd6d46b0f2ef6e7050b770839f5d6";
  };

  outputs =
    { nixpkgs, ... }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-darwin"
      ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
      packageJson = builtins.fromJSON (builtins.readFile ./package.json);

      mkGwsMcp =
        pkgs:
        pkgs.buildNpmPackage {
          pname = "gws-mcp";
          version = packageJson.version;

          src = pkgs.lib.fileset.toSource {
            root = ./.;
            fileset = pkgs.lib.fileset.unions [
              ./index.js
              ./package.json
              ./package-lock.json
              ./README.md
              ./LICENSE
            ];
          };

          npmDepsHash = "sha256-17vCs+jPAJGeky2FH5uJsNEdOVwSrDSQDPVYK6JnRRY=";
          dontNpmBuild = true;
          doCheck = false;

          nativeBuildInputs = [ pkgs.makeWrapper ];

          postFixup = ''
            wrapProgram "$out/bin/gws-mcp" \
              --suffix PATH : "${pkgs.lib.makeBinPath [ pkgs.gws ]}"
          '';

          meta = {
            description = packageJson.description;
            homepage = packageJson.homepage;
            license = pkgs.lib.licenses.gpl3Plus;
            mainProgram = "gws-mcp";
          };
        };

      mkNodeCheck =
        pkgs: name: fileset: command:
        let
          gwsMcp = mkGwsMcp pkgs;
        in
        pkgs.stdenv.mkDerivation {
          name = "gws-mcp-${name}";
          src = pkgs.lib.fileset.toSource {
            root = ./.;
            inherit fileset;
          };
          inherit (gwsMcp) npmDeps;
          nativeBuildInputs = [
            pkgs.nodejs
            pkgs.npmHooks.npmConfigHook
          ];
          doCheck = false;
          buildPhase = ''
            runHook preBuild
            ${command}
            runHook postBuild
          '';
          installPhase = ''
            runHook preInstall
            touch "$out"
            runHook postInstall
          '';
        };
    in
    {
      packages = forAllSystems (
        pkgs:
        let
          gwsMcp = mkGwsMcp pkgs;
        in
        {
          gws-mcp = gwsMcp;
          default = gwsMcp;
        }
      );

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = [
            pkgs.gws
            pkgs.nixfmt
            pkgs.nodejs
            pkgs.python3
          ];
        };
      });

      formatter = forAllSystems (pkgs: pkgs.nixfmt);

      checks = forAllSystems (pkgs: {
        typecheck = mkNodeCheck pkgs "typecheck" (pkgs.lib.fileset.unions [
          ./index.js
          ./package.json
          ./package-lock.json
          ./tsconfig.json
        ]) "npm run typecheck";

        test = mkNodeCheck pkgs "test" (pkgs.lib.fileset.unions [
          ./index.js
          ./package.json
          ./package-lock.json
          ./test
          ./bench
        ]) "npm test";

        test-python =
          pkgs.runCommand "gws-mcp-test-python"
            {
              nativeBuildInputs = [ pkgs.python3 ];
              src = pkgs.lib.fileset.toSource {
                root = ./.;
                fileset = ./skills/gws-docs;
              };
            }
            ''
              python3 -B -m unittest discover -s "$src/skills/gws-docs"
              touch "$out"
            '';

        fmt =
          pkgs.runCommand "gws-mcp-fmt"
            {
              nativeBuildInputs = [ pkgs.nixfmt ];
            }
            ''
              nixfmt --check ${./flake.nix}
              touch "$out"
            '';
      });
    };
}
