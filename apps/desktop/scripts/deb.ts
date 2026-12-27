// Packs the built app as a .deb, in dist/desktop: `bun run deb`, after `electrobun build --env=stable`.
import { chmod, copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import pkg from "../../daemon/package.json" with { type: "json" };

const here = new URL("..", import.meta.url).pathname;
const arch = process.arch === "arm64" ? "arm64" : "x64";
const debArch = arch === "arm64" ? "arm64" : "amd64";
const root = join(here, "build", "deb");
const out = join(here, "..", "..", "dist", "desktop");
const app = join(root, "opt", "devpit-agents");
await rm(root, { recursive: true, force: true });
await mkdir(app, { recursive: true });
await mkdir(out, { recursive: true });

function run(...cmd: string[]): void {
  const ran = Bun.spawnSync(cmd, { stdout: "inherit", stderr: "inherit" });
  if (!ran.success) throw new Error(`${cmd[0]} failed`);
}
/** A file of the package's, readable by all whatever this account's umask. */
async function put(path: string, text: string, mode = 0o644): Promise<void> {
  await mkdir(join(root, path, ".."), { recursive: true });
  await writeFile(join(root, path), text);
  await chmod(join(root, path), mode);
}

const packed = join(here, "artifacts", `stable-linux-${arch}-devpit-agents.tar.zst`);
const tar = join(here, "build", "app.tar");
await Bun.write(tar, Bun.zstdDecompressSync(await Bun.file(packed).bytes()));
run("tar", "-xf", tar, "-C", app, "--strip-components=1", "--no-same-owner");
await rm(tar);

// What it writes names the page with its token: nowhere to be kept.
await put(
  "usr/bin/devpit-agents",
  '#!/bin/sh\nexec /opt/devpit-agents/bin/launcher "$@" >/dev/null 2>&1\n',
  0o755,
);
await put(
  "usr/share/applications/devpit-agents.desktop",
  `[Desktop Entry]
Type=Application
Name=devpit Agents
Comment=Your agents, on this computer
Comment[pt_BR]=Seus agentes, neste computador
Exec=devpit-agents
Icon=devpit-agents
Categories=Development;
`,
);
const icons = join(root, "usr/share/icons/hicolor/256x256/apps");
await mkdir(icons, { recursive: true });
await copyFile(join(here, "assets", "icon.png"), join(icons, "devpit-agents.png"));
const size = Bun.spawnSync(["du", "-sk", "--exclude=DEBIAN", root]).stdout.toString();
await put(
  "DEBIAN/control",
  `Package: devpit-agents
Version: ${pkg.version}
Architecture: ${debArch}
Maintainer: devpit <noreply@devpit.app>
Installed-Size: ${Number.parseInt(size, 10)}
Depends: libgtk-3-0t64 | libgtk-3-0, libwebkit2gtk-4.1-0, libayatana-appindicator3-1, librsvg2-2, libglib2.0-bin, xdg-utils, curl, ca-certificates, openssh-client, tmux, git
Section: devel
Priority: optional
Homepage: https://agents.devpit.app
Description: devpit Agents on this computer
 A window with this computer's pairing and settings, and a tray icon with how
 its node is. It installs the node in your own account the first time.
`,
);
run("chmod", "-R", "u=rwX,go=rX", root);
// One name in every release, so that a link to the latest one holds.
const deb = join(out, `devpit-agents-linux-${arch}.deb`);
run("dpkg-deb", "--root-owner-group", "-Zxz", "--build", root, deb);
console.log(deb);
