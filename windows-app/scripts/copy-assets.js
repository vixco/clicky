// Copies non-TS renderer assets (.html, .css) from src/ into dist/, preserving
// the directory structure, so the compiled app can load them with the same
// relative paths used in source.

const fs = require("fs");
const path = require("path");

const projectRoot = path.join(__dirname, "..");
const srcDir = path.join(projectRoot, "src");
const distDir = path.join(projectRoot, "dist");

const ASSET_EXTENSIONS = new Set([".html", ".css", ".ps1"]);
// (.ps1 covers recognizer.ps1 + input-server.ps1)

function copyAssetsRecursively(currentDir) {
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const sourcePath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      copyAssetsRecursively(sourcePath);
      continue;
    }
    if (!ASSET_EXTENSIONS.has(path.extname(entry.name))) continue;

    const relativePath = path.relative(srcDir, sourcePath);
    const destinationPath = path.join(distDir, relativePath);
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    fs.copyFileSync(sourcePath, destinationPath);
    console.log(`copied ${relativePath}`);
  }
}

if (!fs.existsSync(distDir)) {
  fs.mkdirSync(distDir, { recursive: true });
}
copyAssetsRecursively(srcDir);
